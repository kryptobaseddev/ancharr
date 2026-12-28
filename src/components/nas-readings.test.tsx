import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import { describe, expect, it } from "vitest";
import { ProviderReadings } from "#/components/connections";
import { sampleArchive } from "#/components/hub-data";
import {
	diskTemperatureC,
	formatStorageBytes,
	matchDiskForBay,
	readingCapacity,
	StoragePanel,
} from "#/components/hub-panels";
import {
	NAS_STALE_AFTER_MS,
	NasReadings,
	nasFreshness,
} from "#/components/nas-readings";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";

const now = Date.parse("2026-01-10T12:00:00.000Z");
const at = (minutesAgo: number) =>
	new Date(now - minutesAgo * 60_000).toISOString();
const inspect = () => undefined;

function nasItems(exported: string | undefined): ReadingItem[] {
	const labels = (type: string) => ({
		...(exported && { exported }),
		type,
	});
	return [
		{
			id: "synology:drive:sata1",
			name: "sata1",
			kind: "drive",
			status: "Healthy",
			detail: "ST4000VN008 · 34 °C",
			labels: labels("drive"),
		},
		{
			id: "synology:drive:sata2",
			name: "sata2",
			kind: "drive",
			status: "Warning",
			labels: labels("drive"),
		},
		{
			id: "synology:storage:md2",
			name: "md2",
			kind: "drive",
			status: "Degraded",
			detail: "raid5 · 1 of 4 devices degraded",
			progress: 58,
			labels: labels("storage"),
		},
		{
			id: "synology:volume:/volume1",
			name: "/volume1",
			kind: "drive",
			status: "Healthy",
			labels: labels("volume"),
		},
		{
			id: "synology:collector:smart",
			name: "smart collector",
			kind: "missing",
			status: "Not collected",
			detail: "permission denied",
			labels: labels("collector"),
		},
	];
}

const synology = (exported = at(5), items = nasItems(exported)): Provider => ({
	id: "provider-archive",
	driver: "synology",
	name: "Archive NAS",
	baseUrl: "http://192.0.2.61:8080",
	updatedAt: at(60),
	reading: {
		ok: true,
		checkedAt: at(2),
		detail: "Read 5 items",
		items,
	},
});

const ugreen: Provider = {
	id: "provider-media",
	driver: "ugreen",
	name: "Media NAS",
	baseUrl: "http://192.0.2.42:8080",
	updatedAt: at(60),
	reading: {
		ok: true,
		checkedAt: at(1),
		detail: "Read 1 item",
		items: [
			{
				id: "ugreen:volume:vol1",
				name: "Volume 1",
				kind: "drive",
				status: "Ready volume",
				detail: "Usage only · health not exported by UGOS Pro",
				progress: 58,
				labels: { exported: at(20), freshness: "Stale export", type: "volume" },
			},
		],
	},
};

describe("nasFreshness", () => {
	it("compares labels.exported with now and flags stale, future and missing times", () => {
		expect(nasFreshness(nasItems(at(5)), now).state).toBe("fresh");
		expect(
			nasFreshness(
				nasItems(new Date(now - NAS_STALE_AFTER_MS - 1).toISOString()),
				now,
			).state,
		).toBe("stale");
		expect(nasFreshness(nasItems(at(-10)), now).state).toBe("future");
		expect(nasFreshness(nasItems(undefined), now).state).toBe("missing");
		expect(nasFreshness(nasItems("not a date"), now).state).toBe("missing");
	});
});

describe("NasReadings", () => {
	it("shows a normalized crashed disk as Crashed with the DSM conflict in its detail", () => {
		const [first, ...rest] = nasItems(at(5));
		const crashed = synology(at(5), [
			{
				...first,
				id: "synology:disk:sata1",
				status: "Crashed",
				detail:
					"DSM also reported “Healthy”. Check the disk in DSM. · ST4000VN008",
			},
			...rest,
		]);
		const html = renderToStaticMarkup(
			<NasReadings sources={[crashed]} inspect={inspect} now={now} />,
		);
		expect(html).toContain('aria-label="Disk sata1, Crashed"');
		expect(html).not.toContain("health Healthy");
		expect(html).toMatch(/border-\(--ancharr-warning\)/);
	});

	it("shows v2 disks, pools, volumes and failed collectors by source, without bays", () => {
		const html = renderToStaticMarkup(
			<NasReadings sources={[synology()]} inspect={inspect} now={now} />,
		);
		expect(html).toContain('data-nas-source="provider-archive"');
		expect(html).toContain('data-nas-disk="sata1"');
		expect(html).toContain("34 °C");
		expect(html).toContain('aria-label="Disk sata1, Healthy, 34 °C"');
		expect(html).toContain('aria-label="Disk sata2, Warning"');
		expect(html).toContain('data-nas-storage="md2"');
		expect(html).toContain("Degraded");
		expect(html).toContain("58% used");
		expect(html).toContain("Usage not in export");
		expect(html).toContain('data-nas-collector="smart collector"');
		expect(html).toContain("permission denied");
		expect(html).toContain('data-nas-freshness="fresh"');
		expect(html).toContain("Exported 5 min ago");
		expect(html).toContain("Checked by Ancharr");
		expect(html).not.toMatch(/Bay |SMART|°C<\/strong>/);
	});

	it("shows used of total next to percentage with a bar only when both bytes are reported", () => {
		const withCapacity = synology(at(5), [
			{
				id: "synology:drive:Drive 1",
				name: "Drive 1",
				kind: "drive",
				status: "Healthy",
				labels: { exported: at(5), type: "drive", temperatureC: "0" },
			},
			{
				id: "synology:drive:Drive 2",
				name: "Drive 2",
				kind: "drive",
				status: "Healthy",
				labels: { exported: at(5), type: "drive" },
			},
			{
				id: "synology:storage:Pool 1",
				name: "Pool 1",
				kind: "drive",
				status: "Normal",
				progress: 58,
				labels: {
					exported: at(5),
					type: "storage",
					usedBytes: "18400000000000",
					totalBytes: "32000000000000",
				},
			},
			{
				id: "synology:volume:/volume2",
				name: "/volume2",
				kind: "drive",
				status: "Normal",
				progress: 40,
				labels: {
					exported: at(5),
					type: "volume",
					totalBytes: "16000000000000",
				},
			},
		]);
		const html = renderToStaticMarkup(
			<NasReadings sources={[withCapacity]} inspect={inspect} now={now} />,
		);
		expect(html).toContain("18.4 TB of 32 TB");
		expect(html).toContain("58% used");
		expect(html).toContain("width:58%");
		expect(html).toContain("40% used");
		expect(html).not.toContain("of 16 TB");
		expect(html).toContain('aria-label="Disk Drive 1, Healthy, 0 °C"');
		expect(html).toContain("0 °C");
		expect(html).toContain('aria-label="Disk Drive 2, Healthy"');
	});

	it("recomputes freshness for v1 exports and warns on stale, future or missing times", () => {
		const stale = renderToStaticMarkup(
			<NasReadings sources={[ugreen]} inspect={inspect} now={now} />,
		);
		expect(stale).toContain('data-nas-freshness="stale"');
		expect(stale).toContain("Stale export · exported 20 min ago");
		expect(stale).toContain("Usage only · health not exported by UGOS Pro");
		expect(stale).not.toContain("data-nas-disk");

		const future = renderToStaticMarkup(
			<NasReadings sources={[synology(at(-30))]} inspect={inspect} now={now} />,
		);
		expect(future).toContain('data-nas-freshness="future"');
		expect(future).toContain("ahead of this device");

		const missing = renderToStaticMarkup(
			<NasReadings
				sources={[synology(at(5), nasItems(undefined))]}
				inspect={inspect}
				now={now}
			/>,
		);
		expect(missing).toContain('data-nas-freshness="missing"');
		expect(missing).toContain("Export time missing");
	});
});

type Model = Parameters<typeof ProviderReadings>[0]["model"];

it("devices view shows NAS detail once beside unchanged Tailscale rows and no empty state", async () => {
	const tailscale: Provider = {
		id: "provider-tailnet",
		driver: "tailscale",
		name: "Tailnet",
		baseUrl: "https://api.tailscale.com",
		updatedAt: at(60),
		reading: {
			ok: true,
			checkedAt: at(3),
			detail: "Read 1 node",
			items: [
				{
					id: "tailscale:node:laptop",
					name: "laptop",
					kind: "device",
					status: "Online",
				},
			],
		},
	};
	const pending: Provider = {
		...ugreen,
		id: "provider-new",
		name: "New NAS",
		reading: undefined,
	};
	const model = {
		sample: false,
		failed: false,
		busy: false,
		isAdmin: false,
		notice: "",
		providers: [synology(), tailscale, pending],
	} as unknown as Model;
	const view = (
		<ProviderReadings view="devices" model={model} inspect={inspect} />
	);
	const loading = renderToStaticMarkup(view);
	expect(loading).toContain("Tailnet · Online");
	expect(loading).toContain("Loading storage details…");
	expect(loading).toContain('aria-busy="true"');
	expect(loading).toContain('aria-live="polite"');

	const { prelude } = await prerender(view);
	const html = (await new Response(prelude).text()).replaceAll("<!-- -->", "");
	expect(html).not.toContain("Loading storage details…");
	expect(html).toContain("Tailnet · Online");
	expect(html).toContain('data-nas-source="provider-archive"');
	expect(html).not.toContain("Archive NAS · Healthy");
	expect(html).toContain("Not checked yet · New NAS");
	expect(html).not.toContain("No matching items");
	expect(html.match(/data-nas-disk="sata1"/g)).toHaveLength(1);
});

it("shows a truncated Beszel inventory in the devices view", () => {
	const checkedAt = at(1);
	const model: Model = {
		sample: false,
		failed: false,
		busy: false,
		isAdmin: false,
		notice: "",
		canSave: false,
		signInOrigin: undefined,
		userId: undefined,
		load: async () => undefined,
		change: async () => false,
		providers: [
			{
				id: "beszel",
				name: "Beszel",
				driver: "beszel",
				baseUrl: "http://192.0.2.10:8090",
				updatedAt: checkedAt,
				reading: {
					ok: true,
					checkedAt,
					detail: "Partial inventory",
					items: [
						{
							id: "beszel:status",
							name: "System inventory",
							kind: "service",
							status: "Partial",
							detail:
								"More than 200 Beszel systems reported; list is incomplete",
							labels: { truncated: "true" },
						},
					],
				},
			},
		],
	};
	const html = renderToStaticMarkup(
		<ProviderReadings view="devices" model={model} inspect={inspect} />,
	);
	expect(html).toContain("System inventory");
	expect(html).toContain("Beszel · Partial");
	expect(html).toContain("list is incomplete");
});

it("lists Beszel computers on Devices, not among DNS and mesh names", () => {
	const checkedAt = at(1);
	const model: Model = {
		sample: false,
		failed: false,
		busy: false,
		isAdmin: false,
		notice: "",
		canSave: false,
		signInOrigin: undefined,
		userId: undefined,
		load: async () => undefined,
		change: async () => false,
		providers: [
			{
				id: "beszel",
				name: "Beszel",
				driver: "beszel",
				baseUrl: "http://192.0.2.10:8090",
				updatedAt: checkedAt,
				reading: {
					ok: true,
					checkedAt,
					detail: "1 item reported.",
					items: [
						{
							id: "system:s1",
							name: "Backup box",
							kind: "device",
							status: "online",
						},
					],
				},
			},
		],
	};
	const show = (view: "devices" | "network") =>
		renderToStaticMarkup(
			<ProviderReadings view={view} model={model} inspect={inspect} />,
		);
	expect(show("devices")).toContain("Backup box");
	expect(show("network")).not.toContain("Backup box");
});

describe("storage capacity and drive-bay temperature helpers and StoragePanel", () => {
	it("formats byte counts and rejects incomplete or inconsistent capacity labels", () => {
		expect(formatStorageBytes(0)).toBe("0 B");
		expect(formatStorageBytes(750)).toBe("750 B");
		expect(formatStorageBytes(4_800_000_000_000)).toBe("4.8 TB");
		expect(formatStorageBytes(16_000_000_000_000)).toBe("16 TB");
		expect(formatStorageBytes(18_400_000_000_000)).toBe("18.4 TB");
		expect(formatStorageBytes(999_990_000_000)).toBe("1 TB");

		expect(
			readingCapacity({
				labels: { usedBytes: "4800000000000", totalBytes: "16000000000000" },
			}),
		).toEqual({
			usedBytes: 4_800_000_000_000,
			totalBytes: 16_000_000_000_000,
			percent: 30,
			text: "4.8 TB of 16 TB",
		});
		expect(
			readingCapacity({ labels: { totalBytes: "16000000000000" } }),
		).toBeUndefined();
		expect(
			readingCapacity({ labels: { usedBytes: "0", totalBytes: "0" } }),
		).toBeUndefined();
		expect(
			readingCapacity({ labels: { usedBytes: "2000", totalBytes: "1000" } }),
		).toBeUndefined();

		expect(diskTemperatureC({ labels: { temperatureC: "35" } })).toBe(35);
		expect(diskTemperatureC({ labels: { temperatureC: "0" } })).toBe(0);
		expect(diskTemperatureC({ detail: "ST4000VN008 · 37 °C" })).toBe(37);
		expect(diskTemperatureC({ detail: "ST4000VN008" })).toBeUndefined();
	});

	it("matches drive bays only by explicit device path or unique numbered slot, never by index", () => {
		const disks: ReadingItem[] = [
			{
				id: "synology:drive:Drive 1",
				name: "Drive 1",
				kind: "drive",
				status: "Healthy",
				labels: { type: "drive", temperatureC: "34" },
			},
			{
				id: "synology:drive:sda",
				name: "sda",
				kind: "drive",
				status: "Healthy",
				labels: { type: "drive", temperatureC: "39" },
			},
		];
		expect(matchDiskForBay({ bay: "01" }, disks)?.name).toBe("Drive 1");
		expect(matchDiskForBay({ bay: "02" }, disks)).toBeUndefined();
		expect(matchDiskForBay({ bay: "02", dev: "/dev/sda" }, disks)?.name).toBe(
			"sda",
		);
	});

	it("renders reported used of total, bar and bay temperatures on signed-in StoragePanel and omits unreported values", () => {
		const nasHost = sampleArchive.inventory.hosts?.[0];
		expect(nasHost).toBeDefined();
		if (!nasHost) return;
		const reported: Provider = {
			id: "provider-nas",
			driver: "synology",
			name: "Media Export",
			baseUrl: "http://192.168.1.42:8080",
			updatedAt: at(10),
			reading: {
				ok: true,
				checkedAt: at(1),
				detail: "Read",
				items: [
					{
						id: "synology:disk:Drive 1",
						name: "Drive 1",
						kind: "drive",
						status: "Healthy",
						labels: { exported: at(2), type: "drive", temperatureC: "35" },
					},
					{
						id: "synology:disk:Drive 2",
						name: "Drive 2",
						kind: "drive",
						status: "Healthy",
						labels: { exported: at(2), type: "drive" },
					},
					{
						id: "synology:storage:Volume 1",
						name: "Volume 1",
						kind: "drive",
						status: "Normal",
						progress: 58,
						labels: {
							exported: at(2),
							type: "storage",
							usedBytes: "18400000000000",
							totalBytes: "32000000000000",
						},
					},
				],
			},
		};
		const withReadings = renderToStaticMarkup(
			<StoragePanel
				host={nasHost}
				sample={false}
				providers={[reported]}
				inspect={inspect}
				select={() => undefined}
			/>,
		);
		expect(withReadings).toContain("18.4 TB of 32 TB");
		expect(withReadings).toContain("58%");
		expect(withReadings).toContain("width:58%");
		expect(withReadings).toContain('aria-label="Bay 01, healthy, 35 °C"');
		expect(withReadings).toContain("<strong>35°</strong>");
		expect(withReadings).toContain('aria-label="Bay 02, healthy"');
		expect(withReadings.match(/<strong>\d+°<\/strong>/g)).toHaveLength(1);

		const withoutReadings = renderToStaticMarkup(
			<StoragePanel
				host={nasHost}
				sample={false}
				providers={[]}
				inspect={inspect}
				select={() => undefined}
			/>,
		);
		expect(withoutReadings).not.toContain("hub-meter");
		expect(withoutReadings).not.toContain(" of ");
		expect(withoutReadings).not.toContain("°");
		expect(withoutReadings).toContain("Media · 32 TB · healthy");
	});
});

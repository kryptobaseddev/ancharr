import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
	DeviceDetail,
	deriveDeviceDetailModel,
	deviceDetailHash,
	parseDevicesHash,
	resolveDeviceReturn,
} from "#/components/device-detail";
import type { Provider } from "#/lib/adapters/providers";
import { homeKinds } from "#/lib/discovery/self-description";
import { parseKnowledgeArchive } from "#/lib/kb/archive";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import {
	acceptsNasReadings,
	isNasRole,
	isStorageRole,
} from "#/lib/match-providers";
import { Route as DeviceDetailRoute } from "#/routes/_hub.devices.$deviceId";
import { Route as IndexRoute } from "#/routes/_hub.index";
import {
	deviceDetailLinkOptions,
	parseDeviceDetailSource,
	resolveHubLocation,
} from "./hub-navigation";

const now = Date.parse("2026-01-10T12:00:00.000Z");
const at = (minutesAgo: number) =>
	new Date(now - minutesAgo * 60_000).toISOString();

const syntheticArchive = parseKnowledgeArchive({
	version: 1,
	inventory: {
		domain: "lab.example",
		network: {
			subnet: "192.0.2.0/24",
			dns: {
				primary: "192.0.2.11",
				provider: "Technitium",
				wildcardTarget: "192.0.2.10",
			},
		},
		hosts: [
			{
				id: "media-nas",
				name: "Media NAS",
				role: "Storage and Docker",
				os: "UGREEN NASync DXP8800 Plus",
				ip: "192.0.2.42",
				aliasIps: ["192.0.2.43"],
				status: "online",
				url: "https://nas.lab.example",
				volumes: [
					{
						name: "Media",
						raid: "RAID 6",
						filesystem: "btrfs",
						capacity: "32 TB",
						state: "healthy",
					},
				],
				drives: Array.from({ length: 8 }, (_, index) => ({
					bay: String(index + 1).padStart(2, "0"),
					model: "NAS HDD",
					size: "6 TB",
					serial: `SYN-0${index + 1}`,
					pool: "Media",
					status: "healthy",
				})),
			},
			{
				id: "archive-nas",
				name: "Archive NAS",
				role: "Synology NAS",
				os: "Synology DS923+",
				ip: "192.0.2.61",
				status: "online",
				url: "https://archive.lab.example",
				volumes: [
					{
						name: "Archive",
						raid: "SHR",
						capacity: "16 TB",
						state: "healthy",
					},
				],
				drives: Array.from({ length: 4 }, (_, index) => ({
					bay: String(index + 1).padStart(2, "0"),
					model: "Archive HDD",
					size: "4 TB",
					serial: `ARC-0${index + 1}`,
					pool: "Archive",
					status: "healthy",
				})),
			},
			{
				id: "direct-nas",
				name: "Direct NAS",
				role: "NAS / Compute Node",
				os: "Linux NAS",
				ip: "192.0.2.70",
				status: "online",
				url: "https://192.0.2.70:9443",
				volumes: [
					{
						name: "LocalPool",
						raid: "RAID 1",
						capacity: "8 TB",
						state: "healthy",
					},
				],
				drives: [
					{ bay: "01", model: "Drive A", status: "healthy" },
					{ bay: "02", model: "Drive B", status: "healthy" },
				],
			},
			{
				id: "planned-nas",
				name: "Backup NAS",
				role: "Backup storage",
				ip: "192.0.2.80",
				status: "planned",
			},
			{
				id: "warn-nas",
				name: "Faulty NAS",
				role: "Storage",
				os: "Synology DS923+",
				ip: "192.0.2.90",
				status: "warning",
				statusNote: "Bay 04 removed",
				volumes: [
					{
						name: "Vault",
						raid: "RAID 5",
						capacity: "12 TB",
						state: "degraded",
						note: "Mirror before rebuild",
					},
				],
				drives: [
					{ bay: "01", status: "healthy" },
					{ bay: "04", status: "removed", serial: "FAULT-04" },
				],
			},
			{
				id: "router-only",
				name: "Gateway",
				role: "Router",
				ip: "192.0.2.1",
				status: "online",
			},
		],
		services: [
			{
				id: "plex",
				name: "Plex",
				category: "Media",
				host: "media-nas",
				container: "plex",
				ip: "192.0.2.42",
				port: 32400,
				domain: "plex.lab.example",
				url: "https://plex.lab.example",
			},
			{
				id: "sonarr",
				name: "Sonarr",
				category: "Automation",
				host: "media-nas",
				container: "sonarr",
				ip: "192.0.2.42",
				port: 8989,
				domain: "tv.lab.example",
				url: "https://tv.lab.example",
			},
		],
		links: [{ from: "router-only", to: "media-nas", label: "10GbE LAN" }],
	},
	facts: [],
});

const hosts = syntheticArchive.inventory.hosts ?? [];
const byId = (id: string) => hosts.find((h) => h.id === id);

const noop = () => undefined;

/** Boxes and words the page once showed for things nobody knows. */
const emptyBoxes =
	/Storage and drives|Host telemetry|CPU|Docker Engine<|No recorded|No drive|No storage|Unavailable|Direct LAN|LAN only ·|No live health/;

const synologyFresh: Provider = {
	id: "provider-syno-archive",
	driver: "synology",
	name: "Archive Export",
	baseUrl: "http://192.0.2.61:8080",
	updatedAt: at(10),
	reading: {
		ok: true,
		checkedAt: at(2),
		detail: "Read 2 items",
		items: [
			{
				id: "synology:drive:sata1",
				name: "sata1",
				kind: "drive",
				status: "Healthy",
				detail: "Archive HDD · 34 °C",
				labels: { exported: at(4), type: "drive", temperatureC: "34" },
			},
			{
				id: "synology:drive:sata2",
				name: "sata2",
				kind: "drive",
				status: "Healthy",
				labels: { exported: at(4), type: "drive" },
			},
			{
				id: "synology:storage:md2",
				name: "md2",
				kind: "drive",
				status: "Healthy",
				progress: 30,
				labels: {
					exported: at(4),
					type: "storage",
					usedBytes: "4800000000000",
					totalBytes: "16000000000000",
				},
			},
		],
	},
};

const synologyWarning: Provider = {
	id: "provider-syno-warn",
	driver: "synology",
	name: "Faulty Export",
	baseUrl: "http://192.0.2.90:8080",
	updatedAt: at(30),
	reading: {
		ok: true,
		checkedAt: at(2),
		detail: "Read 2 items",
		items: [
			{
				id: "synology:storage:md2",
				name: "md2",
				kind: "drive",
				status: "Degraded",
				progress: 82,
				labels: { exported: at(25), type: "storage" },
			},
			{
				id: "synology:collector:smart",
				name: "smart collector",
				kind: "missing",
				status: "Not collected",
				detail: "permission denied",
				labels: { exported: at(25), type: "collector" },
			},
		],
	},
};

const synologyFailed: Provider = {
	id: "provider-syno-failed",
	driver: "synology",
	name: "Unreachable Export",
	baseUrl: "http://192.0.2.90:8080",
	updatedAt: at(30),
	reading: {
		ok: false,
		checkedAt: at(3),
		detail: "Connection refused",
		items: [],
	},
};

it("keeps a Homebridge address distinct from NAS and compute readings", () => {
	const model = deriveDeviceDetailModel({
		host: {
			id: "bridge",
			name: "Lights",
			role: "Homebridge",
			ip: "192.0.2.61",
			url: "https://lights.lab.example",
		},
		inventory: {},
		sample: false,
		providers: [
			synologyFresh,
			{
				...synologyFresh,
				driver: "docker",
				reading: {
					ok: true,
					checkedAt: at(1),
					detail: "",
					items: [],
					vitals: { cpu: 45 },
				},
			},
		],
		now,
	});
	expect(model.matchedNasProviders).toEqual([]);
	expect(model.hasStorage).toBe(false);
	expect(model.connector).toBeUndefined();
	expect(model.vitals).toBeUndefined();
	expect(model.variant).toBe("direct");
});

it("never applies NAS readings to a non-storage home kind at the same address", () => {
	for (const role of homeKinds) {
		const model = deriveDeviceDetailModel({
			host: { id: "home-device", name: "Home device", role, ip: "192.0.2.61" },
			inventory: {},
			sample: false,
			providers: [synologyFresh],
			now,
		});
		// A NAS is often saved as a server or a computer.
		const canBeNas = ["NAS", "Server", "Computer"].includes(role);
		expect(model.matchedNasProviders, role).toEqual(
			canBeNas ? [synologyFresh] : [],
		);
		if (canBeNas) continue;
		expect(model.hasStorage).toBe(false);
		expect(model.variant).toBe("direct");
	}
});

it("refuses NAS readings for roles that name another kind of device", () => {
	const matched = (role: unknown, driver: "synology" | "ugreen" = "synology") =>
		deriveDeviceDetailModel({
			host: { id: "x", name: "X", role, ip: "192.0.2.61" } as Parameters<
				typeof deriveDeviceDetailModel
			>[0]["host"],
			inventory: {},
			sample: false,
			providers: [{ ...synologyFresh, driver }],
			now,
		}).matchedNasProviders.length;
	for (const role of [
		"Router",
		"DNS",
		"DNS server",
		"Switch",
		"Laptop",
		"Synology router",
		"Synology Wi-Fi router",
		"Storage switch",
		"storage-switch",
		"Non-storage server",
		"Not a NAS",
		"Storage network",
		"storage_network",
		"NAS network",
		" nas - NETWORK ",
		"Not a Synology NAS",
		"not_a_synology-nas",
		"Not a Synology DS920+ NAS",
		"Not a UGREEN NAS",
		"Not a UGREEN NASync",
		"No QNAP storage",
		"Not a Synology",
		"Not an Unraid NAS",
		"not_an_unraid-nas",
		"Not a TrueNAS NAS",
		"Not a True NAS",
		"Not a FreeNAS NAS",
		"Not an OpenMediaVault NAS",
		"Not a NAS storage server",
		"Homebridge on NAS",
		"  ROUTER ",
		"Private proxy",
		"Network\tappliance",
		"Peripheral",
		"Network printer",
	])
		expect([role, matched(role)]).toEqual([role, 0]);
	for (const role of [
		"NAS",
		"  synology\tnas ",
		"Synology",
		"UGREEN NASync",
		"UGREEN",
		"Storage and Docker",
		"NAS / Compute Node",
		"File-server",
		"NAS and DNS server",
		"DSM",
		"UGREEN NAS",
		"NAS network storage",
		"Non-Synology NAS",
		"Unraid NAS",
		"TrueNAS NAS",
		"Non-Unraid NAS",
		"Synology NAS, not an Unraid NAS",
		"UGREEN NAS, not a Synology NAS",
		"Not a Synology but a UGREEN NAS",
		// Nothing contradicts the address for these.
		UNKNOWN_KIND,
		"Server",
		"Computer",
		"Mini PC",
		"Home network",
		"  ",
	])
		expect([role, matched(role), matched(role, "ugreen")]).toEqual([
			role,
			1,
			1,
		]);
	// A NAS saved as a server or a computer keeps address readings, without counting as storage by role alone.
	for (const role of ["Server", "Computer"]) {
		expect(isStorageRole(role)).toBe(false);
		expect(isNasRole(role)).toBe(false);
	}
	for (const role of [undefined, null, 7])
		expect(acceptsNasReadings(role as never)).toBe(true);
});

it("shows processor, memory and temperature only from a connection at the device's own address", () => {
	const host = {
		id: "box",
		name: "Box",
		role: "NAS",
		ip: "192.0.2.61",
	} as Parameters<typeof deriveDeviceDetailModel>[0]["host"];
	const docker = (baseUrl: string, checkedAt: string, ok = true): Provider => ({
		id: baseUrl,
		driver: "docker",
		name: "Docker",
		baseUrl,
		updatedAt: at(10),
		reading: {
			ok,
			checkedAt,
			detail: "",
			items: [],
			vitals: { cpu: 21.4, temperature: 41 },
		},
	});
	const vitals = (...providers: Provider[]) =>
		deriveDeviceDetailModel({
			host,
			inventory: {} as Parameters<
				typeof deriveDeviceDetailModel
			>[0]["inventory"],
			providers,
			sample: false,
			now: Date.parse(at(0)),
		}).vitals;
	expect(vitals(docker("http://192.0.2.61:2380", at(2)))).toEqual({
		values: [
			["CPU", "21%"],
			["Temperature", "41 °C"],
		],
		at: at(2),
		source: "The machine Ancharr runs on, through Docker",
		old: false,
	});
	expect(vitals(docker("http://192.0.2.61:2380", at(60 * 48)))?.old).toBe(true);
	expect(vitals(docker("http://192.0.2.62:2380", at(2)))).toBeUndefined();
	expect(
		vitals(docker("http://192.0.2.61:2380", at(2), false)),
	).toBeUndefined();
	expect(vitals(synologyFresh)).toBeUndefined();
});

it("shows Beszel vitals only for one reporter at the device's own address", () => {
	const host = {
		id: "ugreen",
		name: "UGREEN Vault",
		role: "NAS",
		os: "UGREEN NASync",
		ip: "192.0.2.71",
		aliasIps: ["192.0.2.72"],
		url: "https://vault.lab.example",
	};
	const system = (
		name: string,
		reportedHost: string,
		labels: Record<string, string> = {},
	) => ({
		id: `system:${name}`,
		name,
		kind: "device" as const,
		status: "online",
		labels: {
			host: reportedHost,
			cpu: "21%",
			memory: "42%",
			temperature: "41°C",
			...labels,
		},
	});
	const reporter = (
		name: string,
		items: ReturnType<typeof system>[],
		checkedAt = at(2),
		ok = true,
	): Provider => ({
		id: name,
		driver: "beszel",
		name,
		baseUrl: "http://192.0.2.20:8090",
		updatedAt: at(3),
		reading: { ok, checkedAt, detail: "", items },
	});
	const vitals = (providers: Provider[], hosts = [host], selected = host) =>
		deriveDeviceDetailModel({
			host: selected,
			inventory: { hosts },
			providers,
			sample: false,
			now,
		}).vitals;
	expect(vitals([reporter("Home Beszel", [system("agent", host.ip)])])).toEqual(
		{
			values: [
				["CPU", "21%"],
				["Memory", "42%"],
				["Temperature", "41 °C"],
			],
			at: at(2),
			source: "Home Beszel · agent",
			old: false,
		},
	);
	expect(
		vitals([reporter("Alias", [system("agent", "192.0.2.72")])]),
	).toBeDefined();
	// Another computer can have the same name.
	expect(
		vitals([reporter("Same name", [system(host.name, "agent.internal")])]),
	).toBeUndefined();
	// That name may lead to the proxy in front of the NAS.
	expect(
		vitals([reporter("Owner URL", [system("agent", "vault.lab.example")])]),
	).toBeUndefined();
	for (const status of ["offline", "paused"])
		expect(
			vitals([reporter("Off", [{ ...system("agent", host.ip), status }])]),
		).toBeUndefined();
	expect(vitals([])).toBeUndefined();
	expect(
		vitals([reporter("Missing", [system("agent", "192.0.2.99")])]),
	).toBeUndefined();
	expect(
		vitals([
			reporter("Missing values", [
				system("agent", host.ip, { cpu: "", memory: "", temperature: "" }),
			]),
		]),
	).toBeUndefined();
	expect(
		vitals([
			reporter("First", [system("agent", host.ip)]),
			reporter("Second", [system(host.name, "192.0.2.72")]),
		]),
	).toBeUndefined();
	const twin = { ...host, id: "twin" };
	expect(
		vitals(
			[reporter("Ambiguous address", [system("agent", host.ip)])],
			[host, twin],
			twin,
		),
	).toBeUndefined();
	expect(
		vitals([reporter("Old", [system("agent", host.ip)], at(60 * 48))])?.old,
	).toBe(true);
	expect(
		vitals([reporter("Failed", [system("agent", host.ip)], at(2), false)]),
	).toBeUndefined();
	expect(
		vitals(
			[reporter("Linux host", [system("agent", host.ip)])],
			[{ ...host, os: "Linux" }],
			{ ...host, os: "Linux" },
		),
	).toBeDefined();
});

describe("device detail hash helpers", () => {
	it("parses devices list, encoded device IDs, source params, malformed encodings and other routes", () => {
		expect(parseDevicesHash("#devices")).toEqual({ isDevices: true });
		expect(parseDevicesHash("devices/")).toEqual({ isDevices: true });
		expect(parseDevicesHash("#devices/media-nas")).toEqual({
			isDevices: true,
			deviceId: "media-nas",
			from: "devices",
		});
		expect(parseDevicesHash(`#${deviceDetailHash("nas 1/a")}`)).toEqual({
			isDevices: true,
			deviceId: "nas 1/a",
			from: "devices",
		});
		expect(
			parseDevicesHash(`#${deviceDetailHash("media-nas", "overview")}`),
		).toEqual({
			isDevices: true,
			deviceId: "media-nas",
			from: "overview",
		});
		expect(
			parseDevicesHash(`#${deviceDetailHash("archive-nas", "onboarding")}`),
		).toEqual({
			isDevices: true,
			deviceId: "archive-nas",
			from: "onboarding",
		});
		expect(
			parseDevicesHash(`#${deviceDetailHash("media-nas", "network")}`),
		).toEqual({
			isDevices: true,
			deviceId: "media-nas",
			from: "network",
		});
		expect(parseDevicesHash("#devices/media-nas?from=unknown")).toEqual({
			isDevices: true,
			deviceId: "media-nas",
			from: "devices",
		});
		expect(parseDevicesHash("#devices/%E0%A4%A")).toEqual({
			isDevices: true,
			deviceId: "%E0%A4%A",
			from: "devices",
		});
		expect(parseDevicesHash("#network")).toEqual({ isDevices: false });
	});

	it("preserves source-aware mockup return destinations for Devices list vs Overview vs wizard completion", () => {
		// Opening from #devices or direct URL returns to #devices across all variants.
		for (const variant of ["ugreen", "synology", "direct"] as const) {
			expect(resolveDeviceReturn("devices", variant)).toEqual({
				page: "devices",
				label: "Devices",
				ariaLabel: "Back to devices",
			});
		}
		// Opening from #overview (Screen 14 -> 15) returns to Overview.
		expect(resolveDeviceReturn("overview", "ugreen")).toEqual({
			page: "overview",
			label: "Overview",
			ariaLabel: "Back to overview",
		});
		// Opening from #network (Screen 25 -> 15) returns to Network.
		expect(resolveDeviceReturn("network", "ugreen")).toEqual({
			page: "network",
			label: "Network",
			ariaLabel: "Back to network",
		});
		// Opening from AddDevice completion receipt (Screens 10/11 -> 15 vs 13 -> 16 & 12 -> 17):
		// Screen 15 returns to Overview (14); Screens 16 and 17 return to Home lab (01, #overview).
		expect(resolveDeviceReturn("onboarding", "ugreen")).toEqual({
			page: "overview",
			label: "Overview",
			ariaLabel: "Back to overview",
		});
		expect(resolveDeviceReturn("onboarding", "synology")).toEqual({
			page: "overview",
			label: "Home lab",
			ariaLabel: "Back to home lab",
		});
		expect(resolveDeviceReturn("onboarding", "direct")).toEqual({
			page: "overview",
			label: "Home lab",
			ariaLabel: "Back to home lab",
		});

		const synoFromWizard = renderToStaticMarkup(
			<DeviceDetail
				host={byId("archive-nas")}
				from="onboarding"
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
				now={now}
			/>,
		);
		expect(synoFromWizard).toContain('data-device-return="overview"');
		expect(synoFromWizard).toContain('aria-label="Back to home lab"');

		const directFromWizard = renderToStaticMarkup(
			<DeviceDetail
				host={byId("direct-nas")}
				from="onboarding"
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
				now={now}
			/>,
		);
		expect(directFromWizard).toContain('data-device-return="overview"');
		expect(directFromWizard).toContain('aria-label="Back to home lab"');

		const ugreenFromWizard = renderToStaticMarkup(
			<DeviceDetail
				host={byId("media-nas")}
				from="onboarding"
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
				now={now}
			/>,
		);
		expect(ugreenFromWizard).toContain('data-device-return="overview"');
		expect(ugreenFromWizard).toContain('aria-label="Back to overview"');

		const synoFromDevices = renderToStaticMarkup(
			<DeviceDetail
				host={byId("archive-nas")}
				from="devices"
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
				now={now}
			/>,
		);
		expect(synoFromDevices).toContain('data-device-return="devices"');
		expect(synoFromDevices).toContain('aria-label="Back to devices"');
	});
});

describe("device detail Router path", () => {
	it("shares one mounted Hub layout between the normal page and typed detail", () => {
		const generated = readFileSync(
			new URL("../routeTree.gen.ts", import.meta.url),
			"utf8",
		);
		expect(generated).toMatch(
			/const HubIndexRoute = HubIndexRouteImport\.update\(\{[\s\S]*?getParentRoute: \(\) => HubRoute,/,
		);
		expect(generated).toMatch(
			/const HubDevicesDeviceIdRoute = HubDevicesDeviceIdRouteImport\.update\(\{[\s\S]*?getParentRoute: \(\) => HubRoute,/,
		);
		expect(IndexRoute.options.component).toBeUndefined();
		expect(DeviceDetailRoute.options.component).toBeUndefined();
	});

	it("uses a client-only typed route and preserves source-aware returns", () => {
		expect(DeviceDetailRoute.options.ssr).toBe(false);
		expect(DeviceDetailRoute.options.loader).toBeUndefined();
		expect(deviceDetailLinkOptions("nas 1/a", "network")).toEqual({
			to: "/devices/$deviceId",
			params: { deviceId: "nas 1/a" },
			search: { from: "network" },
			hash: "",
		});

		const route = resolveHubLocation({
			pathname: "/devices/nas%201%2Fa",
			hash: "",
			search: "?from=network",
		});
		expect(parseDevicesHash(route)).toEqual({
			isDevices: true,
			deviceId: "nas 1/a",
			from: "network",
		});
	});

	it("keeps legacy hashes authoritative and defaults other locations safely", () => {
		expect(
			resolveHubLocation({
				pathname: "/devices/ignored",
				hash: "#devices/media-nas?from=onboarding",
				search: "?from=network",
			}),
		).toBe("devices/media-nas?from=onboarding");
		expect(resolveHubLocation({ pathname: "/", hash: "", search: "" })).toBe(
			"overview",
		);
		expect(parseDeviceDetailSource("unknown")).toBe("devices");
		expect(parseDeviceDetailSource(undefined)).toBe("devices");
	});
});

describe("DeviceDetail states (Screens 15, 16, 17)", () => {
	it("renders empty states for missing device IDs, empty inventories and hosts without storage", () => {
		const missingHtml = renderToStaticMarkup(
			<DeviceDetail
				host={undefined}
				requestedId="missing-host"
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={false}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
			/>,
		);
		expect(missingHtml).toContain('data-device-state="empty"');
		expect(missingHtml).toContain("Device not found");
		expect(missingHtml).toContain("missing-host");
		expect(missingHtml).toContain("Back to devices");

		const emptyInventoryHtml = renderToStaticMarkup(
			<DeviceDetail
				host={undefined}
				requestedId="any"
				inventory={{ hosts: [], services: [], links: [] }}
				sample={false}
				isAdmin={false}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
			/>,
		);
		expect(emptyInventoryHtml).toContain("No devices recorded");

		const routerHtml = renderToStaticMarkup(
			<DeviceDetail
				host={byId("router-only")}
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={false}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
			/>,
		);
		// What is known, and no empty box for what a router does not have.
		expect(routerHtml).toContain("Recorded details");
		expect(routerHtml).toContain("192.0.2.1");
		expect(routerHtml).not.toMatch(emptyBoxes);
	});

	it("renders planned state without write actions or invented telemetry", () => {
		const html = renderToStaticMarkup(
			<DeviceDetail
				host={byId("planned-nas")}
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onConnections={noop}
				onSelectService={noop}
				onAddService={noop}
				onSetupRoute={noop}
				onTagNas={noop}
			/>,
		);
		expect(html).toContain('data-device-state="planned"');
		expect(html).toContain("Planned device");
		expect(html).not.toMatch(emptyBoxes);
		expect(html).not.toContain("Next step");
		expect(html).not.toContain("Add service");
		expect(html).not.toContain("Set up private route");
		expect(html).not.toContain("Tag NAS with Tailscale");
	});

	it("renders Screen 15 (UGREEN), Screen 16 (Synology) and Screen 17 (Direct access) with everything they know", () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		// Screen 15: UGREEN / private route + Docker Engine + 8 bays
		const ugreenHtml = renderToStaticMarkup(
			<DeviceDetail
				host={byId("media-nas")}
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onConnections={noop}
				onSelectService={noop}
				onAddService={noop}
				onSetupRoute={noop}
				onTagNas={noop}
				now={now}
			/>,
		);
		expect(ugreenHtml).toContain('data-device-variant="ugreen"');
		expect(ugreenHtml).toContain('data-device-state="available"');
		expect(ugreenHtml).toContain("8 bays");
		expect(ugreenHtml).toContain("nas.lab.example");
		expect(ugreenHtml).toContain("Private route · Technitium");
		expect(ugreenHtml).toContain("Docker Engine");
		expect(ugreenHtml).toContain("2 recorded containers");
		expect(ugreenHtml).not.toMatch(/Host telemetry|Unavailable/);
		expect(ugreenHtml).toContain("Recorded services (2)");
		expect(ugreenHtml).toContain("Add service");
		expect(ugreenHtml).toContain("Set up private route (optional)");
		expect(ugreenHtml).toContain("Tag NAS with Tailscale (optional)");

		// Screen 16: Synology / 4 bays + matched saved Synology export + freshness
		const synoHtml = renderToStaticMarkup(
			<DeviceDetail
				host={byId("archive-nas")}
				inventory={syntheticArchive.inventory}
				providers={[synologyFresh]}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onConnections={noop}
				onSelectService={noop}
				onAddService={noop}
				now={now}
			/>,
		);
		expect(synoHtml).toContain('data-device-variant="synology"');
		expect(synoHtml).toContain("4 bays");
		expect(synoHtml).toContain("archive.lab.example");
		expect(synoHtml).toContain("Synology connector");
		expect(synoHtml).toContain("Exported 4 min ago");
		expect(synoHtml).toContain('data-nas-source="provider-syno-archive"');
		expect(synoHtml).toContain("4.8 TB of 16 TB");
		expect(synoHtml).toContain("30% used");
		expect(synoHtml).toContain('aria-label="Bay 01, healthy, 34 °C"');
		expect(synoHtml).toContain("<strong>34°</strong>");
		expect(synoHtml).toContain('aria-label="Bay 02, healthy"');
		expect(synoHtml.match(/<strong>\d+°<\/strong>/g)).toHaveLength(1);

		// Screen 17: Direct access / raw IP HTTPS URL
		const directHtml = renderToStaticMarkup(
			<DeviceDetail
				host={byId("direct-nas")}
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
				onAddService={noop}
				now={now}
			/>,
		);
		expect(directHtml).toContain('data-device-variant="direct"');
		expect(directHtml).toContain("Direct HTTPS");
		expect(directHtml).toContain("LAN only · Port 9443");
		expect(directHtml).toContain("2 bays");
		expect(directHtml).not.toContain("°");
		expect(directHtml).not.toContain(" of ");

		// Strictly read-only: never contacts any provider.
		expect(fetchSpy).not.toHaveBeenCalled();
		fetchSpy.mockRestore();
	});

	it("surfaces KB storage warnings, stale exports, failed collectors and failed checks", () => {
		const html = renderToStaticMarkup(
			<DeviceDetail
				host={byId("warn-nas")}
				inventory={syntheticArchive.inventory}
				providers={[synologyWarning, synologyFailed]}
				sample={false}
				isAdmin={false}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
				now={now}
			/>,
		);
		expect(html).toContain('data-device-state="warning"');
		expect(html).toContain("Check storage");
		expect(html).toContain("degraded");
		expect(html).toContain("Mirror before rebuild");
		expect(html).toContain('aria-label="Bay 04, removed"');
		expect(html).toContain('data-nas-freshness="stale"');
		expect(html).toContain("Stale export · exported 25 min ago");
		expect(html).toContain('data-nas-collector="smart collector"');
		expect(html).toContain("permission denied");
		expect(html).toContain("Unreachable Export · Last export check failed");
		expect(html).toContain("Connection refused");
	});

	it("preserves member read-only permissions and sample isolation from private providers", () => {
		const memberHtml = renderToStaticMarkup(
			<DeviceDetail
				host={byId("media-nas")}
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={false}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onConnections={noop}
				onSelectService={noop}
				onAddService={noop}
				onSetupRoute={noop}
				onTagNas={noop}
				now={now}
			/>,
		);
		expect(memberHtml).not.toContain("Add service");
		expect(memberHtml).not.toContain("Set up private route");
		expect(memberHtml).not.toContain("Tag NAS with Tailscale");

		// Even if private providers were passed accidentally, sample mode ignores them completely.
		const archiveHost = byId("archive-nas");
		expect(archiveHost).toBeDefined();
		if (!archiveHost) return;
		const sampleModel = deriveDeviceDetailModel({
			host: archiveHost,
			inventory: syntheticArchive.inventory,
			providers: [synologyFresh, synologyWarning],
			sample: true,
			now,
		});
		expect(sampleModel.matchedNasProviders).toEqual([]);
		expect(sampleModel.collectorWarnings).toEqual([]);
		expect(sampleModel.connector?.subtitle).toBe("Sample · No live connection");
	});
});

describe("what connected servers know about a device", () => {
	const known = {
		mac: "a4:ae:11:00:00:01",
		randomMac: false,
		addresses: ["192.0.2.1"],
		name: "gateway.lan",
		maker: "Example Networks",
		observations: [
			{ source: "Pi-hole", name: "gateway.lan", ip: "192.0.2.1", at: at(2) },
			{
				source: "Technitium",
				name: "router",
				ip: "192.0.2.1",
				at: at(9),
				leased: true as const,
			},
			{ source: "Router", ip: "192.0.2.1", at: null },
			{ source: "Pi-hole", name: "other", ip: "192.0.2.9", at: at(2) },
		],
	};
	const show = (more: object, seen: object = {}) =>
		renderToStaticMarkup(
			<DeviceDetail
				host={{ ...byId("router-only"), ...more } as never}
				known={{ ...known, ...seen }}
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={false}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onSelectService={noop}
			/>,
		);

	it("fills the MAC address and the maker, and names every source", () => {
		const html = show({});
		expect(html).toContain("<dt>MAC address</dt><dd>a4:ae:11:00:00:01</dd>");
		expect(html).toContain("Example Networks (a hint from the MAC address");
		expect(html).toMatch(
			/<dt>Last seen by<\/dt><dd>Pi-hole, .*\nTechnitium as router, has kept this address since .*\nRouter, time not known<\/dd>/,
		);
		// It stands apart from what is recorded.
		expect(html.indexOf("From your network")).toBeGreaterThan(
			html.indexOf("Recorded details"),
		);
		expect(html.indexOf("<dt>MAC address")).toBeGreaterThan(
			html.indexOf("From your network"),
		);
		expect(show({}, { randomMac: true })).toContain("made up by the device");
	});

	it("quotes the device itself, apart from who saw it", () => {
		const html = show(
			{},
			{
				observations: [
					...known.observations,
					{
						source: "The device itself",
						by: "device",
						ip: "192.0.2.1",
						at: at(2),
						kind: "Router or access point",
						product: "Example R1",
					},
				],
			},
		);
		expect(html).toMatch(
			/<dt>In its own words<\/dt><dd>Says it is a router or access point \(Example R1\), asked .* \(not confirmed\)<\/dd>/,
		);
		expect(html).not.toContain("The device itself");
		expect(show({})).not.toContain("In its own words");
		// The heading says "From your network", which this name is not.
		expect(show({}, { name: "office", ownName: true })).toContain(
			"<dd>office (name the device gives itself, not confirmed)</dd>",
		);
		expect(show({})).toContain("<dt>Known as</dt><dd>gateway.lan</dd>");
	});

	it("never replaces what the owner wrote", () => {
		const same = show({
			mac: "A4-AE-11-00-00-01",
			hardware: { Manufacturer: "My own box" },
		});
		expect(same).toContain("<dd>A4-AE-11-00-00-01</dd>");
		expect(same).not.toContain("Example Networks");
		expect(same).not.toContain("not the one in your records");
		const other = show({ mac: "00:11:22:33:44:55" });
		expect(other).toContain("<dt>MAC address</dt><dd>00:11:22:33:44:55</dd>");
		expect(other).toContain("not the one in your records");
		// A long label leaves a phone no room for the value.
		expect(other).toContain("<dt>MAC address</dt><dd>a4:ae:11:00:00:01</dd>");
		// The maker belongs to the other MAC address.
		expect(other).not.toContain("Example Networks");
	});
});

describe("a device shows only what fits it", () => {
	const page = (more: object, props: object = {}) =>
		renderToStaticMarkup(
			<DeviceDetail
				host={{ id: "x", name: "Box", ip: "192.0.2.24", ...more } as never}
				inventory={syntheticArchive.inventory}
				sample={false}
				isAdmin={true}
				inspect={noop}
				onBack={noop}
				onNetwork={noop}
				onContainers={noop}
				onNotifications={noop}
				onConnections={noop}
				onSelectService={noop}
				onAddService={noop}
				onSetupRoute={noop}
				onTagNas={noop}
				onKindSaved={async () => undefined}
				onUnauthorized={noop}
				now={now}
				{...props}
			/>,
		);
	const steps = (html: string) => html.split("Next step").length - 1;

	it("shows a printer with its facts and no empty boxes", () => {
		const html = page({ role: "Printer", mac: "00:11:22:33:44:55" });
		expect(html).not.toMatch(emptyBoxes);
		expect(html).toContain("00:11:22:33:44:55");
		expect(html).toContain("<dt>Kind</dt><dd>Printer<");
		expect(steps(html)).toBe(0);
		// A private route needs a web page to lead to.
		expect(html).not.toContain("Set up private route");
	});

	it("says that a kind is not known, and offers one step to an administrator", () => {
		const html = page({ role: UNKNOWN_KIND, name: "printer-nas" });
		expect(html).toContain("Kind not known");
		expect(html).not.toContain("<dt>Kind</dt>");
		expect(html).not.toContain("Server");
		expect(html).not.toMatch(emptyBoxes);
		expect(steps(html)).toBe(1);
		expect(html).toContain("Say what it is");
		const member = page({ role: UNKNOWN_KIND }, { isAdmin: false });
		expect(member).toContain("Kind not known");
		expect(steps(member)).toBe(0);
		expect(member).not.toContain("Say what it is");
		expect(page({ role: UNKNOWN_KIND }, { sample: true })).not.toContain(
			"Say what it is",
		);
	});

	it("lets only an administrator change a kind that is recorded", () => {
		const change = 'aria-label="Change kind"';
		for (const role of ["NAS / Compute Node", "Server", "Media thing"]) {
			expect(page({ role })).toContain(change);
			expect(page({ role })).not.toContain("What is this?");
			const member = page({ role }, { isAdmin: false });
			expect(member).toContain(`<dt>Kind</dt><dd>${role}</dd>`);
			expect(member).not.toContain(change);
			expect(page({ role }, { sample: true })).not.toContain(change);
		}
		expect(page({ role: UNKNOWN_KIND })).not.toContain(change);
	});

	it("says the status once", () => {
		const said = (status?: string, more: object = {}) =>
			page({ role: "NAS", status, ...more })
				.toLowerCase()
				.split(status ?? "recorded<").length - 1;
		expect(said("unverified")).toBe(1);
		expect(said()).toBe(1);
		// The pill warns about the storage, so the status stands beside the address.
		const volumes = [{ name: "Volume 1", state: "degraded" }];
		expect(page({ role: "NAS", status: "online", volumes })).toMatch(
			/ · online<.*>Check storage</s,
		);
	});

	it("labels missing drive readings when a recorded volume has no bay data", () => {
		const html = page({
			role: "NAS",
			volumes: [{ name: "Volume 1", capacity: "10 TB", state: "healthy" }],
		});
		expect(html).toContain(
			"No drive details yet. They appear after a storage connection reports them.",
		);
		expect(html).not.toContain('aria-label="Bay ');
	});

	it("offers to connect a NAS nothing reads yet, and stops once it is connected", () => {
		const html = page({ role: "NAS" });
		expect(html).not.toMatch(emptyBoxes);
		expect(steps(html)).toBe(1);
		expect(html).toContain("Connect this NAS");
		expect(html).toContain("Tag NAS with Tailscale (optional)");
		expect(html).not.toContain("Storage and drives");
		const connected = page(
			{ role: "NAS", ip: "192.0.2.61" },
			{ providers: [synologyFresh] },
		);
		expect(steps(connected)).toBe(0);
		expect(connected).toContain("Tag NAS");
		expect(connected).toContain("Storage and drives");
		expect(connected).toContain("30% used");
		expect(connected).toContain("Exported 4 min ago");
	});

	it("calls only a storage problem a storage problem", () => {
		const html = page({ role: "Printer", status: "offline" });
		expect(html).toContain('data-device-state="warning"');
		expect(html).toMatch(/class="hub-status warn[^"]*">offline</);
		expect(html).not.toMatch(/storage/i);
	});
});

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
import { parseKnowledgeArchive } from "#/lib/kb/archive";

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
				labels: { exported: at(4), type: "drive" },
			},
			{
				id: "synology:storage:md2",
				name: "md2",
				kind: "drive",
				status: "Healthy",
				progress: 30,
				labels: { exported: at(4), type: "storage" },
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
		expect(synoFromWizard).toContain("<span>Home lab</span>");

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
		expect(routerHtml).toContain("No drive bays recorded");
		expect(routerHtml).toContain("No storage volumes recorded");
		expect(routerHtml).toContain("Direct LAN");
		expect(routerHtml).toContain("LAN only · 192.0.2.1");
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
		expect(html).toContain("Planned · Monitoring not active");
		expect(html).toContain("Unavailable");
		expect(html).not.toContain("Add service");
		expect(html).not.toContain("Set up private route");
		expect(html).not.toContain("Tag NAS with Tailscale");
	});

	it("renders Screen 15 (UGREEN), Screen 16 (Synology) and Screen 17 (Direct access) with honest unavailable telemetry", () => {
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
		expect(ugreenHtml).toContain("Health and storage");
		expect(ugreenHtml).toContain("CPU");
		expect(ugreenHtml).toContain("Memory");
		expect(ugreenHtml).toContain("Temperature");
		expect(ugreenHtml).toContain("I/O");
		expect(ugreenHtml).toContain("Unavailable");
		expect(ugreenHtml).not.toMatch(/21%|42%|41°C|18 MB\/s/);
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
		expect(synoHtml).toContain("30% used");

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
		expect(sampleModel.connector.subtitle).toBe("Sample · No live connection");
	});
});

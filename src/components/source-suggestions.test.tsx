import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { driverLabels, type Provider } from "#/lib/adapters/providers";
import { parseKnowledgeArchive } from "#/lib/kb/archive";
import { SourceSuggestions, SUGGESTIONS_PAGE_SIZE } from "./source-suggestions";
import {
	buildSourceSuggestions,
	filterSourceSuggestions,
	hashDismissKey,
	MAX_DUPLICATES_PER_ITEM,
	readingFreshness,
	readingStaleAfterMs,
	suggestionFields,
} from "./source-suggestions-model";

const NOW = Date.parse("2030-01-02T12:00:00Z");
const FRESH = "2030-01-02T11:15:00Z";
const STALE = "2029-12-30T10:00:00Z";
const FUTURE_SKEW = "2030-01-02T12:06:00Z";
const WITHIN_SKEW = "2030-01-02T12:02:00Z";

/** Focused synthetic RFC 5737 / .example inventory fixture for suggestion tests. */
const syntheticInventory = parseKnowledgeArchive({
	version: 1,
	inventory: {
		owner: "Fixture",
		domain: "lab.example",
		hosts: [
			{
				id: "nas",
				name: "Media NAS",
				role: "Storage and Docker",
				ip: "192.0.2.42",
				aliasIps: ["198.51.100.42"],
				status: "online",
				url: "https://nas.lab.example",
			},
			{
				id: "gateway",
				name: "Gateway",
				role: "Reverse proxy",
				ip: "192.0.2.10",
				status: "online",
			},
			{
				id: "planned-nas",
				name: "Incoming NAS",
				role: "Storage",
				ip: "192.0.2.99",
				status: "planned",
			},
		],
		services: [
			{
				id: "plex",
				name: "Plex",
				category: "Media",
				host: "nas",
				ip: "192.0.2.42",
				port: 32400,
				domain: "plex.lab.example",
				url: "https://plex.lab.example",
				container: "plex",
			},
			{
				id: "jellyfin",
				name: "Jellyfin",
				category: "Media",
				host: "nas",
				ip: "192.0.2.42",
				port: 8096,
				url: "http://192.0.2.42:8096",
				container: "jellyfin",
			},
		],
	},
	facts: [],
}).inventory;

/** Focused synthetic saved provider readings across network, media, compute and smart home. */
const syntheticProviders: Provider[] = [
	{
		id: "docker-primary",
		driver: "docker",
		name: "Primary Docker",
		baseUrl: "http://192.0.2.42:2375",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			trigger: "manual",
			detail: "3 containers",
			items: [
				{
					id: "container:jellyfin",
					name: "jellyfin",
					kind: "container",
					status: "running",
					detail: "Up 4 days",
					labels: {
						state: "running",
						health: "healthy",
						image: "jellyfin/jellyfin:latest",
						ports: "8096:8096",
					},
				},
				{
					id: "container:bazarr",
					name: "bazarr",
					kind: "container",
					status: "running",
					detail: "Up 2 days",
					labels: {
						state: "running",
						image: "linuxserver/bazarr",
						ports: "6767:6767",
					},
				},
				{
					id: "container:multi",
					name: "multi-app",
					kind: "container",
					status: "running",
					labels: {
						state: "running",
						ports: "8080:80,8443:443",
					},
				},
			],
		},
	},
	{
		id: "docker-secondary",
		driver: "docker",
		name: "Backup Docker",
		baseUrl: "http://192.0.2.43:2375",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			trigger: "scheduled",
			detail: "1 container",
			items: [
				{
					id: "container:bazarr-dup",
					name: "bazarr",
					kind: "container",
					status: "running",
					labels: {
						state: "running",
						ports: "6767:6767",
					},
				},
			],
		},
	},
	{
		id: "tailscale-main",
		driver: "tailscale",
		name: "Tailnet",
		baseUrl: "https://api.tailscale.com",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "2 nodes",
			items: [
				{
					id: "node:nas",
					name: "nas",
					kind: "device",
					status: "online",
					detail: "100.64.0.12 · linux",
				},
				{
					id: "node:laptop",
					name: "travel-box",
					kind: "device",
					status: "offline",
					detail: "100.64.0.44 · macos",
				},
			],
		},
	},
	{
		id: "pihole-lan",
		driver: "pihole",
		name: "LAN Pi-hole",
		baseUrl: "http://192.0.2.11",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "2 local records",
			items: [
				{
					id: "host:nas.lab.example",
					name: "nas.lab.example",
					kind: "dns",
					status: "local",
					detail: "198.51.100.42",
				},
				{
					id: "cname:tv.lab.example",
					name: "tv.lab.example",
					kind: "dns",
					status: "local",
					detail: "CNAME plex.lab.example",
				},
			],
		},
	},
	{
		id: "npm-gateway",
		driver: "npm",
		name: "Home Proxy",
		baseUrl: "https://192.0.2.10:81",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "2 proxy hosts",
			items: [
				{
					id: "proxy:1",
					name: "radarr.lab.example",
					kind: "route",
					status: "online",
					detail: "http://192.0.2.42:7878",
					labels: { tls: "on" },
				},
				{
					id: "proxy:2",
					name: "mystery.lab.example, alt.lab.example",
					kind: "route",
					status: "online",
					detail: "http://mystery-box:9000",
					labels: { tls: "off" },
				},
			],
		},
	},
	{
		id: "caddy-edge",
		driver: "caddy",
		name: "Edge Caddy",
		baseUrl: "http://192.0.2.10:2019",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "1 route",
			items: [
				{
					id: "route:srv0:0",
					name: "books.lab.example",
					kind: "route",
					status: "configured",
					detail: ":443",
					labels: { server: "srv0" },
				},
			],
		},
	},
	{
		id: "tech-dns",
		driver: "technitium",
		name: "Core DNS",
		baseUrl: "http://192.0.2.12:5380",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "1 zone",
			items: [
				{
					id: "zone:lab.example",
					name: "lab.example",
					kind: "dns",
					status: "active",
					detail: "Primary · Unsigned",
				},
			],
		},
	},
	{
		id: "plex-alias",
		driver: "plex",
		name: "Alias Plex",
		baseUrl: "http://198.51.100.42:32400",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "1 stream",
			items: [
				{
					id: "plex:stream:1",
					name: "Example Film",
					kind: "stream",
					status: "Playing",
				},
			],
		},
	},
	{
		id: "radarr-main",
		driver: "radarr",
		name: "Radarr",
		baseUrl: "http://192.0.2.42:7878",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "Queue checked",
			items: [
				{
					id: "radarr:missing:total",
					name: "Missing monitored items",
					kind: "missing",
					status: "3 missing",
				},
			],
		},
	},
	{
		id: "ha-main",
		driver: "home-assistant",
		name: "Home Assistant",
		baseUrl: "http://192.0.2.50:8123",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "2 entity groups",
			items: [
				{
					id: "home-assistant:light",
					name: "Light",
					kind: "service",
					status: "6 entities",
					detail: "2 active",
				},
				{
					id: "home-assistant:scene",
					name: "Scene",
					kind: "scene",
					status: "3 entities",
					detail: "0 active",
				},
			],
		},
	},
	{
		id: "synology-export",
		driver: "synology",
		name: "Archive NAS",
		baseUrl: "http://192.0.2.42:9100",
		updatedAt: FRESH,
		reading: {
			ok: true,
			checkedAt: FRESH,
			detail: "4 drives exported",
			items: [
				{
					id: "disk:1",
					name: "Drive 1",
					kind: "drive",
					status: "Normal",
				},
			],
		},
	},
	{
		id: "stale-docker",
		driver: "docker",
		name: "Stale Docker",
		baseUrl: "http://192.0.2.60:2375",
		updatedAt: STALE,
		reading: {
			ok: true,
			checkedAt: STALE,
			detail: "1 container",
			items: [
				{
					id: "container:old",
					name: "sonarr",
					kind: "container",
					status: "running",
					labels: { state: "running", ports: "8989:8989" },
				},
			],
		},
	},
	{
		id: "failed-sonarr",
		driver: "sonarr",
		name: "Offline Sonarr",
		baseUrl: "http://192.0.2.42:8989",
		updatedAt: FRESH,
		reading: {
			ok: false,
			checkedAt: FRESH,
			detail: "Connection refused",
			items: [],
		},
	},
	{
		id: "pending-overseerr",
		driver: "overseerr",
		name: "Unchecked Overseerr",
		baseUrl: "http://192.0.2.42:5055",
		updatedAt: FRESH,
	},
];

describe("source-suggestions-model", () => {
	it("derives attributed suggestions with safe observed drafts and alias matching across all 4 domains", () => {
		const report = buildSourceSuggestions(
			syntheticProviders,
			syntheticInventory,
			NOW,
		);

		expect(report.counts.byDomain.network).toBeGreaterThanOrEqual(6);
		expect(report.counts.byDomain.media).toBe(2);
		expect(report.counts.byDomain.compute).toBe(6);
		expect(report.counts.byDomain["smart-home"]).toBe(1);

		const byId = (id: string) =>
			report.suggestions.find((item) => item.id === id);

		// Docker container matching recorded service is flagged as inventory match and carries a review draft without AddService Docker auto-link.
		const jellyfin = byId("docker:docker-primary:container:jellyfin");
		expect(jellyfin).toMatchObject({
			domain: "compute",
			kind: "service",
			inInventory: true,
			identity: "uncertain",
			dockerSuggestion: undefined,
		});
		expect(jellyfin?.serviceDraft).toMatchObject({
			name: "jellyfin",
			container: "jellyfin",
			port: "8096",
		});
		expect(jellyfin?.serviceDraft?.hostId).toBeUndefined();

		// Unlinked fresh Docker container carries validated AddService prefill and flags cross-source duplicate.
		const bazarr = byId("docker:docker-primary:container:bazarr");
		expect(bazarr).toMatchObject({
			inInventory: false,
			duplicateCount: 1,
			dockerSuggestion: {
				container: "bazarr",
				name: "bazarr",
				port: "6767",
				sourceName: "Primary Docker",
			},
		});
		expect(bazarr?.duplicates).toEqual([
			expect.objectContaining({
				id: "docker:docker-secondary:container:bazarr-dup",
				sourceName: "Backup Docker",
				reason: "Same container (bazarr)",
			}),
		]);

		// Multi-port Docker container leaves port blank and explains uncertainty.
		const multi = byId("docker:docker-primary:container:multi");
		expect(multi?.dockerSuggestion?.port).toBe("");
		expect(multi?.serviceDraft?.port).toBeUndefined();

		// Tailscale node never infers LAN IP from Tailnet address.
		const tailscaleNas = byId("tailscale:tailscale-main:node:nas");
		expect(tailscaleNas?.deviceDraft).toMatchObject({
			name: "nas",
		});
		expect(tailscaleNas?.deviceDraft?.ip).toBeUndefined();
		expect(tailscaleNas?.matchedHosts[0]).toMatchObject({
			certainty: "possible",
			record: { id: "nas" },
		});

		// Pi-hole DNS A record on host alias IP matches Media NAS via alias and passes observed IPv4 + zone label.
		const piholeNas = byId("pihole:pihole-lan:host:nas.lab.example");
		expect(piholeNas?.matchedHosts[0]).toMatchObject({
			certainty: "exact",
			record: { id: "nas" },
			reason: "Alias IP match (198.51.100.42)",
		});
		expect(piholeNas?.deviceDraft).toMatchObject({
			name: "nas",
			ip: "198.51.100.42",
			label: "nas",
		});

		// NPM proxy route matching recorded host IP identifies exactHost, populates serviceDraft, and links duplicate with Radarr by endpoint.
		const npmRadarr = byId("npm:npm-gateway:proxy:1");
		expect(npmRadarr).toMatchObject({
			domain: "network",
			kind: "service",
			identity: "matched",
			exactHost: { id: "nas" },
			duplicateCount: 1,
			serviceDraft: {
				name: "radarr",
				hostId: "nas",
				port: "7878",
				scheme: "http",
				label: "radarr",
			},
		});
		expect(npmRadarr?.duplicates).toEqual([
			expect.objectContaining({
				id: "media:radarr-main:service",
				sourceName: "Radarr",
				reason: "Same endpoint (192.0.2.42:7878)",
			}),
		]);

		// Multi-domain NPM route with unmatched upstream omits hostId and zone label so admin chooses.
		const npmMystery = byId("npm:npm-gateway:proxy:2");
		expect(npmMystery?.serviceDraft?.hostId).toBeUndefined();
		expect(npmMystery?.serviceDraft?.label).toBeUndefined();

		// Media Plex connection on host alias IP matches both Media NAS (exact alias IP) and recorded Plex (alias endpoint).
		const plexAlias = byId("media:plex-alias:service");
		expect(plexAlias?.exactHost?.id).toBe("nas");
		expect(plexAlias?.matchedServices[0]).toMatchObject({
			certainty: "possible",
			record: { id: "plex" },
		});
		expect(plexAlias?.matchedServices[0]?.reason).toContain("alias endpoint");

		// Home Assistant summarizes entity domains only without inferring individual devices/rooms.
		const ha = byId("home-assistant:ha-main:service");
		expect(ha?.serviceDraft).toMatchObject({
			name: "Home Assistant",
			category: "Smart home",
			hostId: undefined,
			port: "8123",
			scheme: "http",
		});

		// Synology export keeps ip blank and selects synology profile hint without assuming export IP.
		const nasExport = byId("nas:synology-export:device");
		expect(nasExport?.deviceDraft).toMatchObject({
			name: "Archive NAS",
			profile: "synology",
		});
		expect(nasExport?.deviceDraft?.ip).toBeUndefined();
	});

	it("uses only explicit Traefik upstream evidence instead of router entry points", () => {
		const provider: Provider = {
			id: "traefik-edge",
			driver: "traefik",
			name: "Traefik",
			baseUrl: "http://192.0.2.10:8080",
			updatedAt: FRESH,
			reading: {
				ok: true,
				checkedAt: FRESH,
				detail: "",
				items: [
					{
						id: "route:unknown",
						name: "unknown.lab.example",
						kind: "route",
						status: "enabled",
						detail: "web, websecure",
						labels: { tls: "on" },
					},
					{
						id: "route:known",
						name: "known.lab.example",
						kind: "route",
						status: "enabled",
						detail: "web",
						labels: {
							tls: "on",
							upstream: "http://192.0.2.42:8096",
						},
					},
				],
			},
		};
		const { suggestions } = buildSourceSuggestions(
			[provider],
			syntheticInventory,
			NOW,
		);
		const unknown = suggestions.find((item) =>
			item.id.endsWith("route:unknown"),
		);
		expect(unknown).toMatchObject({
			summary: "Proxy route (enabled) · TLS on",
			observed: { detail: undefined },
			serviceDraft: {
				note: "From saved check of Traefik (Traefik): route unknown.lab.example.",
			},
		});
		expect(JSON.stringify(unknown)).not.toContain("websecure");
		expect(
			suggestions.find((item) => item.id.endsWith("route:known")),
		).toMatchObject({
			summary: "Proxy route (enabled) · http://192.0.2.42:8096 · TLS on",
			observed: { detail: "http://192.0.2.42:8096" },
			serviceDraft: {
				note: "From saved check of Traefik (Traefik): route known.lab.example → http://192.0.2.42:8096.",
			},
		});
	});

	it("respects 2x schedule freshness, 24h fallback, and +/-5m clock skew (matching b102a33)", () => {
		const scheduled15: Pick<Provider, "schedule"> = {
			schedule: { intervalMinutes: 15, nextAt: FRESH, failures: 0 },
		};
		expect(readingStaleAfterMs(scheduled15)).toBe(30 * 60_000);
		expect(readingStaleAfterMs({})).toBe(24 * 60 * 60_000);

		const at = (offsetMs: number) => new Date(NOW - offsetMs).toISOString();
		expect(
			readingFreshness(
				{
					...scheduled15,
					reading: {
						ok: true,
						checkedAt: at(25 * 60_000),
						detail: "",
						items: [],
					},
				},
				NOW,
			),
		).toBe("fresh");
		expect(
			readingFreshness(
				{
					...scheduled15,
					reading: {
						ok: true,
						checkedAt: at(31 * 60_000),
						detail: "",
						items: [],
					},
				},
				NOW,
			),
		).toBe("stale");
		expect(
			readingFreshness(
				{
					reading: { ok: true, checkedAt: WITHIN_SKEW, detail: "", items: [] },
				},
				NOW,
			),
		).toBe("fresh");
		expect(
			readingFreshness(
				{
					reading: { ok: true, checkedAt: FUTURE_SKEW, detail: "", items: [] },
				},
				NOW,
			),
		).toBe("clock-skew");

		const scheduledStaleDocker: Provider = {
			id: "sched-docker",
			driver: "docker",
			name: "Scheduled Docker",
			baseUrl: "http://192.0.2.70:2375",
			updatedAt: at(35 * 60_000),
			schedule: { intervalMinutes: 15, nextAt: at(5 * 60_000), failures: 1 },
			reading: {
				ok: true,
				checkedAt: at(35 * 60_000),
				trigger: "scheduled",
				detail: "1 container",
				items: [
					{
						id: "container:c1",
						name: "lidarr",
						kind: "container",
						status: "running",
						labels: { state: "running", ports: "8686:8686" },
					},
				],
			},
		};
		const skewedRadarr: Provider = {
			id: "skew-radarr",
			driver: "radarr",
			name: "Skewed Radarr",
			baseUrl: "http://192.0.2.99:7878",
			updatedAt: FUTURE_SKEW,
			reading: {
				ok: true,
				checkedAt: FUTURE_SKEW,
				detail: "Clock skewed",
				items: [],
			},
		};

		const report = buildSourceSuggestions(
			[scheduledStaleDocker, skewedRadarr],
			syntheticInventory,
			NOW,
		);
		const lidarr = report.suggestions.find(
			(item) => item.id === "docker:sched-docker:container:c1",
		);
		expect(lidarr).toMatchObject({
			freshness: "stale",
			stale: true,
			dockerSuggestion: undefined,
			serviceDraft: undefined,
		});
		const skewed = report.suggestions.find(
			(item) => item.id === "media:skew-radarr:service",
		);
		expect(skewed).toMatchObject({
			freshness: "clock-skew",
			stale: true,
			exactHost: undefined,
			serviceDraft: undefined,
		});
		expect(
			report.sources.find((s) => s.providerId === "skew-radarr")?.state,
		).toBe("clock-skew");
	});

	it("does not merge unrelated sources that only share a loose name", () => {
		const unrelated: Provider[] = [
			{
				id: "dock-a",
				driver: "docker",
				name: "Docker A",
				baseUrl: "http://192.0.2.101:2375",
				updatedAt: FRESH,
				reading: {
					ok: true,
					checkedAt: FRESH,
					detail: "",
					items: [
						{
							id: "container:media",
							name: "media",
							kind: "container",
							status: "running",
							labels: { state: "running" },
						},
					],
				},
			},
			{
				id: "ts-a",
				driver: "tailscale",
				name: "Tailnet",
				baseUrl: "https://api.tailscale.com",
				updatedAt: FRESH,
				reading: {
					ok: true,
					checkedAt: FRESH,
					detail: "",
					items: [
						{
							id: "node:media",
							name: "media",
							kind: "device",
							status: "online",
							detail: "100.64.0.88 · linux",
						},
					],
				},
			},
			{
				id: "caddy-a",
				driver: "caddy",
				name: "Caddy Alpha",
				baseUrl: "http://192.0.2.102:2019",
				updatedAt: FRESH,
				reading: {
					ok: true,
					checkedAt: FRESH,
					detail: "",
					items: [
						{
							id: "route:0",
							name: "media.alpha.example",
							kind: "route",
							status: "configured",
						},
					],
				},
			},
			{
				id: "caddy-b",
				driver: "caddy",
				name: "Caddy Beta",
				baseUrl: "http://192.0.2.103:2019",
				updatedAt: FRESH,
				reading: {
					ok: true,
					checkedAt: FRESH,
					detail: "",
					items: [
						{
							id: "route:0",
							name: "media.beta.example",
							kind: "route",
							status: "configured",
						},
					],
				},
			},
		];

		const report = buildSourceSuggestions(unrelated, syntheticInventory, NOW);
		expect(report.suggestions).toHaveLength(4);
		for (const item of report.suggestions) {
			expect(item.duplicateCount).toBe(0);
			expect(item.duplicates).toEqual([]);
		}
	});

	it("handles a large synthetic dataset with O(n) indexed duplicates and bounded duplicate detail", () => {
		// 200 unique Docker containers + 40 proxy routes colliding on one shared domain.
		const manyContainers = Array.from({ length: 200 }, (_, i) => ({
			id: `container:svc-${i}`,
			name: `service-${i}`,
			kind: "container" as const,
			status: "running",
			labels: {
				state: "running",
				ports: `${10000 + i}:${10000 + i}`,
			},
		}));
		const collidingRoutes = Array.from({ length: 40 }, (_, i) => ({
			id: `proxy:${i}`,
			name: "shared.lab.example",
			kind: "route" as const,
			status: "online",
			detail: `http://192.0.2.42:${20000 + i}`,
		}));

		const largeProviders: Provider[] = [
			{
				id: "npm-big",
				driver: "npm",
				name: "Large Proxy",
				baseUrl: "https://192.0.2.10:81",
				updatedAt: FRESH,
				reading: {
					ok: true,
					checkedAt: FRESH,
					detail: "40 routes",
					items: collidingRoutes,
				},
			},
			{
				id: "dock-big",
				driver: "docker",
				name: "Large Docker",
				baseUrl: "http://192.0.2.42:2375",
				updatedAt: FRESH,
				reading: {
					ok: true,
					checkedAt: FRESH,
					detail: "200 containers",
					items: manyContainers,
				},
			},
		];

		const report = buildSourceSuggestions(
			largeProviders,
			syntheticInventory,
			NOW,
		);
		expect(report.suggestions).toHaveLength(240);
		expect(
			report.sources.find((s) => s.providerId === "dock-big")?.truncated,
		).toBe(true);

		const firstShared = report.suggestions.find(
			(item) => item.id === "npm:npm-big:proxy:0",
		);
		expect(firstShared?.duplicateCount).toBe(39);
		expect(firstShared?.duplicates).toHaveLength(MAX_DUPLICATES_PER_ITEM);
		if (firstShared) {
			const fields = Object.fromEntries(suggestionFields(firstShared));
			expect(fields["Other source sightings"]).toContain(
				`+${39 - MAX_DUPLICATES_PER_ITEM} more matching source sightings`,
			);
		}

		// UI bounds initial DOM output to SUGGESTIONS_PAGE_SIZE with an explicit Show more control.
		const html = renderToStaticMarkup(
			<SourceSuggestions
				userId="admin-1"
				isAdmin
				providers={largeProviders}
				inventory={syntheticInventory}
				now={NOW}
				onInspect={() => {}}
				onReviewService={() => {}}
			/>,
		);
		const renderedItems = html.match(/data-suggestion-item="/g) ?? [];
		expect(renderedItems).toHaveLength(SUGGESTIONS_PAGE_SIZE);
		expect(html).toContain(
			`Showing ${SUGGESTIONS_PAGE_SIZE} of 240 matching suggestions.`,
		);
		expect(html).toContain(
			`Show more (${240 - SUGGESTIONS_PAGE_SIZE} remaining)`,
		);
		expect(html).toContain(`+${39 - MAX_DUPLICATES_PER_ITEM} more`);
	});

	it("filters by domain, view, search query, and opaque dismissal keys", () => {
		const report = buildSourceSuggestions(
			syntheticProviders,
			syntheticInventory,
			NOW,
		);
		const bazarr = report.suggestions.find(
			(item) => item.id === "docker:docker-primary:container:bazarr",
		);
		expect(bazarr).toBeDefined();
		if (!bazarr) return;

		expect(bazarr.dismissKey).toMatch(/^[0-9a-f]{16}$/);
		expect(hashDismissKey(bazarr.id)).toBe(bazarr.dismissKey);
		expect(bazarr.dismissKey).not.toContain("bazarr");

		const dismissedKeys = new Set([bazarr.dismissKey]);
		expect(
			filterSourceSuggestions(report.suggestions, {
				domain: "all",
				view: "active",
				query: "",
				dismissedKeys,
			}).some((item) => item.id === bazarr.id),
		).toBe(false);
		expect(
			filterSourceSuggestions(report.suggestions, {
				domain: "all",
				view: "dismissed",
				query: "",
				dismissedKeys,
			}).map((item) => item.id),
		).toEqual([bazarr.id]);
	});
});

describe("SourceSuggestions UI", () => {
	const noop = () => {};

	it("fails closed when isAdmin is omitted, false, or in sample mode", () => {
		const omittedAdmin = renderToStaticMarkup(
			<SourceSuggestions
				providers={syntheticProviders}
				inventory={syntheticInventory}
				now={NOW}
				onInspect={noop}
			/>,
		);
		expect(omittedAdmin).toBe("");

		const sampleHtml = renderToStaticMarkup(
			<SourceSuggestions
				providers={syntheticProviders}
				inventory={syntheticInventory}
				sample
				isAdmin
				now={NOW}
				onInspect={noop}
			/>,
		);
		expect(sampleHtml).toBe("");

		const memberHtml = renderToStaticMarkup(
			<SourceSuggestions
				providers={syntheticProviders}
				inventory={syntheticInventory}
				sample={false}
				isAdmin={false}
				now={NOW}
				onInspect={noop}
			/>,
		);
		expect(memberHtml).toBe("");
	});

	it("renders provenance, last seen, matches, duplicates, clock-skew/stale refresh, and dismissal controls for admins", () => {
		const skewedProvider: Provider = {
			id: "skew-ha",
			driver: "home-assistant",
			name: "Skewed Home",
			baseUrl: "http://192.0.2.55:8123",
			updatedAt: FUTURE_SKEW,
			reading: {
				ok: true,
				checkedAt: FUTURE_SKEW,
				detail: "Clock skewed",
				items: [],
			},
		};
		const providers = [...syntheticProviders, skewedProvider];
		const report = buildSourceSuggestions(providers, syntheticInventory, NOW);
		const dismissedItem = report.suggestions.find(
			(item) => item.id === "caddy:caddy-edge:route:srv0:0",
		);

		const html = renderToStaticMarkup(
			<SourceSuggestions
				userId="admin-1"
				isAdmin
				providers={providers}
				inventory={syntheticInventory}
				now={NOW}
				initialDismissedKeys={dismissedItem ? [dismissedItem.dismissKey] : []}
				onInspect={noop}
				onInspectHost={noop}
				onInspectService={noop}
				onReviewDevice={noop}
				onReviewService={noop}
				onRefreshProvider={noop}
				onReloadConnections={noop}
			/>,
		);

		expect(html).toContain("Suggestions from connected sources");
		expect(html).toContain("No network scan or auto-save");
		expect(html).toContain(`dateTime="${FRESH}"`);
		expect(html).toContain("Primary Docker");
		expect(html).toContain("Home Assistant");
		expect(html).toContain("Duplicate across 2 sources");
		expect(html).toContain("Uncertain identity");
		expect(html).toContain("Matches inventory");
		expect(html).toContain("Check time is unclear");
		expect(html).toContain("Link in Add Service");
		expect(html).toContain("Review in Add Device");
		expect(html).toContain("Refresh source to review");
		expect(html).toContain("Unavailable · Check failed");
		expect(html).toContain("Not checked");
		expect(html).toContain("Dismissed (1)");
		expect(html).not.toContain(
			'data-suggestion-item="caddy:caddy-edge:route:srv0:0"',
		);
		expect(html).toContain(
			'data-suggestion-refresh="docker:stale-docker:container:old"',
		);
		expect(html).not.toContain(
			'data-suggestion-review="docker:stale-docker:container:old"',
		);
		expect(html).toContain(
			'data-suggestion-refresh="home-assistant:skew-ha:service"',
		);
		expect(html).not.toContain(
			'data-suggestion-review="home-assistant:skew-ha:service"',
		);
	});

	it("renders an alert when saved connections fail to load", () => {
		const failedHtml = renderToStaticMarkup(
			<SourceSuggestions
				isAdmin
				providers={[]}
				inventory={syntheticInventory}
				failed
				notice="Could not load connections."
				now={NOW}
				onInspect={noop}
				onReloadConnections={noop}
			/>,
		);
		expect(failedHtml).toContain('role="alert"');
		expect(failedHtml).toContain("Suggestions unavailable");
		expect(failedHtml).toContain("Reload connections");
	});
});

describe("minimal schema-valid readings", () => {
	const kinds = [
		"stream",
		"transfer",
		"request",
		"service",
		"container",
		"device",
		"drive",
		"dns",
		"route",
		"scene",
		"room",
		"missing",
		"upcoming",
	] as const;
	const providerFor = (
		driver: string,
		index: number,
		items: Provider["reading"] extends infer R
			? R extends { items: infer I }
				? I
				: never
			: never,
	): Provider =>
		({
			id: `p${index}`,
			driver,
			name: `Source ${index}`,
			baseUrl: `http://192.0.2.${index + 1}:80`,
			updatedAt: FRESH,
			reading: { ok: true, checkedAt: FRESH, detail: "ok", items },
		}) as Provider;

	it("never throws for any driver when items carry no detail or labels", () => {
		Object.keys(driverLabels).forEach((driver, index) => {
			const items = kinds.map((kind, k) => ({
				id: `${kind}${k}`,
				name: `${kind} ${k}`,
				kind,
				status: "ok",
			}));
			expect(() =>
				buildSourceSuggestions(
					[providerFor(driver, index, items)],
					syntheticInventory,
					NOW,
				),
			).not.toThrow();
		});
	});

	it("keeps Caddy and NPM routes without a domain in the report", () => {
		const routes = [
			providerFor("caddy", 0, [
				{
					id: "route:srv0:0",
					name: "srv0 route 1",
					kind: "route",
					status: "configured",
				},
			]),
			providerFor("npm", 1, [
				{
					id: "proxy:7",
					name: "Proxy host 7",
					kind: "route",
					status: "online",
				},
			]),
		];
		const report = buildSourceSuggestions(routes, syntheticInventory, NOW);
		expect(report.sources).toHaveLength(2);
	});

	it("builds 200 items from every driver quickly", () => {
		const providers = Object.keys(driverLabels).map((driver, index) =>
			providerFor(
				driver,
				index,
				Array.from({ length: 200 }, (_, i) => ({
					id: `i${i}`,
					name: `item ${i % 40}`,
					kind: kinds[i % kinds.length],
					status: "ok",
					detail: `192.0.2.${i % 200}:${1000 + i}`,
				})),
			),
		);
		const started = performance.now();
		const report = buildSourceSuggestions(providers, syntheticInventory, NOW);
		const elapsed = performance.now() - started;
		console.info(
			`source suggestions: ${providers.length} providers x 200 items in ${elapsed.toFixed(1)} ms, ${report.suggestions.length} suggestions`,
		);
		expect(elapsed).toBeLessThan(1000);
	});
});

it("does not call Bazarr's missing subtitles a library in a draft", () => {
	const suggestions = buildSourceSuggestions(
		[
			{
				id: "bazarr",
				driver: "bazarr",
				name: "Subtitles",
				baseUrl: "http://192.0.2.42:6767",
				updatedAt: FRESH,
				reading: {
					ok: true,
					checkedAt: FRESH,
					trigger: "manual",
					detail: "",
					items: [
						{
							id: "bazarr:status",
							name: "Bazarr",
							kind: "service",
							status: "Ready",
						},
						{
							id: "bazarr:wanted:movies",
							name: "Movie subtitles",
							kind: "library",
							status: "7 missing",
						},
					],
				},
			},
		],
		syntheticInventory,
		NOW,
	);
	const text = JSON.stringify(suggestions);
	expect(text).toContain("Confirmed check · 1 service");
	expect(text).not.toMatch(/librar/i);
});

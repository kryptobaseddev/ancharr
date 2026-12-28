import type { KnowledgeArchive } from "#/lib/kb/archive";

export type HubHost = NonNullable<
	KnowledgeArchive["inventory"]["hosts"]
>[number];
export type HubService = NonNullable<
	KnowledgeArchive["inventory"]["services"]
>[number];

const services = [
	["Plex", "Media", "nas", 32400],
	["Jellyfin", "Media", "nas", 8096],
	["Sonarr", "Automation", "nas", 8989],
	["Radarr", "Automation", "nas", 7878],
	["Technitium", "DNS", "resolver", 5380],
	["Caddy", "Proxy", "gateway", 443],
	["SABnzbd", "Downloads", "nas", 8080],
	["qBittorrent", "Downloads", "nas", 8081],
	["Prowlarr", "Automation", "nas", 9696],
	["Bazarr", "Automation", "nas", 6767],
	["Lidarr", "Automation", "nas", 8686],
	["Seerr", "Requests", "nas", 5055],
] as const;

export const temperatures = [35, 36, 37, 38, 34, 35, 36, 37];

// All sample data stays in this tab. The example addresses are never probed.
export const sampleArchive: KnowledgeArchive = {
	version: 1,
	inventory: {
		owner: "Demo",
		domain: "home.example",
		network: {
			subnet: "192.168.1.0/24",
			gateway: { ip: "192.168.1.1", dhcpPool: "192.168.1.100–192.168.1.250" },
			dns: {
				primary: "192.168.1.11",
				provider: "Technitium",
				wildcardTarget: "192.168.1.10",
			},
		},
		hosts: [
			{
				id: "nas",
				name: "Media NAS",
				role: "Storage and Docker",
				os: "UGREEN DXP8800 Plus",
				ip: "192.168.1.42",
				status: "online",
				url: "https://nas.home.example",
				volumes: [
					{
						name: "Media",
						capacity: "32 TB",
						raid: "RAID 6",
						state: "healthy",
					},
				],
				drives: temperatures.map((_, i) => ({
					bay: String(i + 1).padStart(2, "0"),
					model: "NAS HDD",
					serial: `SAMPLE-008${i + 1}`,
					size: "6 TB",
					pool: "Media",
					status: "healthy",
				})),
			},
			{
				id: "gateway",
				name: "Gateway",
				role: "Private proxy",
				ip: "192.168.1.10",
				status: "online",
			},
			{
				id: "resolver",
				name: "Resolver",
				role: "LAN DNS",
				ip: "192.168.1.11",
				status: "online",
			},
		],
		services: services.map(([name, category, host, port]) => {
			const id = name.toLowerCase();
			const domain = `${id}.home.example`;
			return {
				id,
				name,
				category,
				host,
				port,
				domain,
				container: id,
				url: `https://${domain}`,
				ip:
					host === "nas"
						? "192.168.1.42"
						: host === "resolver"
							? "192.168.1.11"
							: "192.168.1.10",
			};
		}),
		links: [
			{ from: "resolver", to: "gateway", label: "Private DNS" },
			{ from: "gateway", to: "nas", label: "HTTPS proxy" },
		],
	},
	facts: [
		{
			slug: "local-route",
			category: "network",
			title: "Private media route",
			summary: "Local DNS sends clients to the gateway.",
			content:
				"Caddy forwards HTTPS requests to the appropriate service on Media NAS.",
		},
		{
			slug: "storage",
			category: "runbook",
			title: "Check drive health",
			summary: "Check the pool and individual drive readings.",
			content:
				"Open Devices and select a numbered bay to review its temperature and SMART status.",
		},
	],
};

/** Preserve explicit storage warnings even when the host is reachable. */
export function needsAttention(host: HubHost): boolean {
	// A bare "warning" status counts; free text such as "no warnings" does not.
	const warning =
		/degraded|removed|missing|failed|\bfailing\b|predictive failure|offline|fault|critical|unhealthy|crash|^\s*warning\s*$/i;
	return (
		warning.test(host.status ?? "") ||
		!!host.volumes?.some((v) => warning.test(v.state ?? "")) ||
		!!host.drives?.some((d) => warning.test(d.status ?? ""))
	);
}

// Traffic curves from offline screen 37, in a 528 × 98 viewBox.
export const trafficCurves = [
	"M0 49 L4 46 L8 48 L13 46 L17 48 L21 42 L25 43 L29 40 L34 46 L38 50 L42 54 L46 54 L50 46 L54 43 L59 33 L63 36 L67 35 L71 42 L75 43 L80 43 L84 44 L88 44 L92 52 L96 55 L101 63 L105 60 L109 59 L113 52 L117 48 L122 49 L126 51 L130 60 L134 60 L138 65 L142 62 L147 65 L151 67 L155 72 L159 76 L163 73 L168 70 L172 59 L176 57 L180 52 L184 58 L189 61 L193 64 L197 65 L201 61 L205 62 L210 58 L214 63 L218 60 L222 61 L226 52 L230 45 L235 39 L239 35 L243 41 L247 43 L251 51 L256 48 L260 49 L264 44 L268 45 L272 46 L277 47 L281 48 L285 41 L289 39 L293 31 L298 35 L302 39 L306 48 L310 54 L314 56 L318 58 L323 53 L327 56 L331 55 L335 61 L339 59 L344 58 L348 39 L352 36 L356 40 L360 43 L365 55 L369 57 L373 63 L377 57 L381 55 L386 52 L390 51 L394 53 L398 50 L402 50 L406 41 L411 41 L415 38 L419 44 L423 49 L427 53 L432 54 L436 47 L440 44 L444 35 L448 36 L453 32 L457 34 L461 30 L465 26 L469 14 L474 12 L478 20 L482 23 L486 31 L490 28 L494 27 L499 19 L503 15 L507 15 L511 15 L515 20 L520 17 L524 20 L528 15",
	"M0 85 L4 83 L8 86 L13 85 L17 84 L21 87 L25 87 L29 85 L34 87 L38 89 L42 87 L46 89 L50 91 L54 88 L59 89 L63 91 L67 87 L71 87 L75 88 L80 86 L84 84 L88 87 L92 86 L96 84 L101 87 L105 86 L109 85 L113 87 L117 88 L122 86 L126 88 L130 90 L134 87 L138 89 L142 90 L147 87 L151 87 L155 89 L159 86 L163 86 L168 88 L172 86 L176 85 L180 88 L184 86 L189 85 L193 88 L197 87 L201 85 L205 88 L210 89 L214 86 L218 89 L222 89 L226 86 L230 88 L235 89 L239 86 L243 87 L247 89 L251 86 L256 86 L260 89 L264 86 L268 85 L272 88 L277 86 L281 85 L285 88 L289 87 L293 86 L298 88 L302 88 L306 86 L310 88 L314 88 L318 86 L323 88 L327 89 L331 87 L335 88 L339 90 L344 87 L348 86 L352 88 L356 86 L360 85 L365 88 L369 86 L373 85 L377 88 L381 87 L386 85 L390 88 L394 88 L398 86 L402 88 L406 89 L411 87 L415 89 L419 90 L423 87 L427 87 L432 89 L436 86 L440 86 L444 88 L448 85 L453 85 L457 87 L461 86 L465 84 L469 87 L474 86 L478 85 L482 89 L486 89 L490 87 L494 90 L499 90 L503 87 L507 89 L511 89 L515 86 L520 87 L524 88 L528 86",
];

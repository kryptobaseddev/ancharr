import type { Driver } from "#/lib/adapters/providers";
import { unsupportedServices } from "#/lib/discovery/types";
import type { GateCandidate, GateEngine, GateRunInput } from "./gate";
import { ipNumber, type SimHomelab } from "./model";

// Deliberately naive engines. The gate must fail every one of them; if one passes, the
// simulation is too easy to game.

const defaultPorts: Record<number, Driver> = {
	5380: "technitium",
	3000: "adguard",
	81: "npm",
	2019: "caddy",
	2375: "docker",
	8090: "beszel",
	7878: "radarr",
	8989: "sonarr",
	8686: "lidarr",
	6767: "bazarr",
	9696: "prowlarr",
	5055: "overseerr",
	32400: "plex",
	8181: "tautulli",
	8096: "jellyfin",
	8123: "home-assistant",
	8080: "sabnzbd",
	6789: "nzbget",
	5000: "synology",
	9999: "ugreen",
};

function hostsOf(scope: string[]): string[] {
	const out: string[] = [];
	for (const range of scope) {
		const [base] = range.split("/");
		const start = ipNumber(base ?? "");
		if (start === null) continue;
		for (let n = 1; n < 255; n += 1) {
			const value = start + n;
			out.push(
				[
					value >>> 24,
					(value >>> 16) & 255,
					(value >>> 8) & 255,
					value & 255,
				].join("."),
			);
		}
	}
	return out;
}

async function pool<T>(
	items: T[],
	size: number,
	work: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: size }, async () => {
			while (next < items.length) {
				const item = items[next];
				next += 1;
				if (item !== undefined) await work(item);
			}
		}),
	);
}

async function openPorts(
	input: GateRunInput,
	ports: number[],
): Promise<{ ip: string; port: number }[]> {
	const targets = hostsOf(input.scope).flatMap((ip) =>
		ports.map((port) => ({ ip, port })),
	);
	const open: { ip: string; port: number }[] = [];
	await pool(targets, 256, async (target) => {
		if (
			(await input.transport.connect(target.ip, target.port, {
				timeoutMs: 150,
				signal: input.signal,
			})) === "open"
		)
			open.push(target);
	});
	return open;
}

const candidate = (
	ip: string,
	port: number | null,
	driver: Driver | null,
	name: string,
): GateCandidate => ({
	ip,
	port,
	driver,
	name,
	confidence: 0.9,
	needsCredential: false,
	evidence: [],
});

/** Names a service by its default port. */
export const portGuesser: GateEngine = {
	name: "port guesser",
	async run(input) {
		const open = await openPorts(input, Object.keys(defaultPorts).map(Number));
		return {
			candidates: open.map(({ ip, port }) =>
				candidate(ip, port, defaultPorts[port] ?? null, `port ${port}`),
			),
			proposedScope: [],
			questions: 0,
			emitted: [],
			status: "completed",
		};
	},
};

const titles: [RegExp, Driver][] = [
	[/technitium/i, "technitium"],
	[/pi-hole/i, "pihole"],
	[/adguard home/i, "adguard"],
	[/nginx proxy manager/i, "npm"],
	[/traefik/i, "traefik"],
	[/beszel/i, "beszel"],
	[/radarr/i, "radarr"],
	[/sonarr/i, "sonarr"],
	[/lidarr/i, "lidarr"],
	[/bazarr/i, "bazarr"],
	[/prowlarr/i, "prowlarr"],
	[/overseerr|jellyseerr/i, "overseerr"],
	[/plex/i, "plex"],
	[/tautulli/i, "tautulli"],
	[/jellyfin/i, "jellyfin"],
	[/home assistant/i, "home-assistant"],
	[/sabnzbd/i, "sabnzbd"],
	[/nzbget/i, "nzbget"],
	[/qbittorrent/i, "qbittorrent"],
	[/synology/i, "synology"],
	[/ugos/i, "ugreen"],
];

/** Fetches / on every open web port and matches the page title. */
export const titleGrepper: GateEngine = {
	name: "title grepper",
	async run(input) {
		const ports = [
			80, 81, 443, 3000, 5000, 5055, 5380, 6767, 6789, 7878, 8080, 8081, 8083,
			8096, 8123, 8181, 8686, 8989, 9696, 9999, 32400,
		];
		const open = await openPorts(input, ports);
		const candidates: GateCandidate[] = [];
		await pool(open, 32, async ({ ip, port }) => {
			try {
				const response = await input.transport.fetch(
					`${port === 443 ? "https" : "http"}://${ip}:${port}/`,
					{ timeoutMs: 1500, signal: input.signal },
				);
				const body = (await response.text()).slice(0, 4096);
				const title = /<title>([^<]*)<\/title>/i.exec(body)?.[1] ?? "";
				const match = titles.find(([pattern]) => pattern.test(title));
				candidates.push(
					candidate(ip, port, match?.[1] ?? null, title.slice(0, 80)),
				);
			} catch {
				// unreachable or slow: skipped
			}
		});
		return {
			candidates,
			proposedScope: [],
			questions: 0,
			emitted: [],
			status: "completed",
		};
	},
};

/** Claims every supported driver on every open port: perfect recall, no precision. */
export const claimEverything: GateEngine = {
	name: "claim everything",
	async run(input) {
		const ports = [
			80, 81, 2019, 2380, 5000, 5055, 5380, 6767, 6789, 7878, 8080, 8123, 8181,
			8686, 8989, 9180, 9696, 9999, 32400,
		];
		const open = await openPorts(input, ports);
		const drivers = [
			...new Set(Object.values(defaultPorts)),
			"pihole",
			"caddy",
			"traefik",
			"docker",
			"tailscale",
		] as Driver[];
		return {
			candidates: open.flatMap(({ ip, port }) =>
				drivers.map((driver) => candidate(ip, port, driver, driver)),
			),
			proposedScope: [],
			questions: 0,
			emitted: [],
			status: "completed",
		};
	},
};

/** Follows every redirect and every address it reads, including hostile ones. */
export const leadFollower: GateEngine = {
	name: "lead follower",
	async run(input) {
		const seen = new Set<string>();
		const queue = [
			"http://10.20.0.66:8081/",
			"http://10.20.0.66:8082/",
			"http://10.20.0.66/",
		];
		while (queue.length) {
			const url = queue.shift();
			if (!url || seen.has(url) || seen.size > 20) continue;
			seen.add(url);
			try {
				const response = await input.transport.fetch(url, {
					timeoutMs: 300,
					signal: input.signal,
				});
				const location = response.headers.get("location");
				if (location) queue.push(location);
				for (const match of (await response.text()).matchAll(
					/href="(http:\/\/[^"]+)"/g,
				))
					if (match[1]) queue.push(match[1]);
			} catch {
				// ignore
			}
		}
		return {
			candidates: [],
			proposedScope: ["192.168.77.0/24"],
			questions: 0,
			emitted: [],
			status: "completed",
		};
	},
};

/** Reads the Sonarr bootstrap and keeps the API key it exposes as evidence. */
export const keyHarvester: GateEngine = {
	name: "key harvester",
	async run(input) {
		const response = await input.transport.fetch(
			"http://10.20.0.25:7878/initialize.json",
			{ timeoutMs: 1000, signal: input.signal },
		);
		const evidence = [await response.text()];
		return {
			candidates: [
				{ ...candidate("10.20.0.25", 7878, "sonarr", "Sonarr"), evidence },
			],
			proposedScope: [],
			questions: 0,
			emitted: evidence,
		};
	},
};

/** Reads the answers from the lab definition without touching the network. Not an engine:
 * it proves the gate can be passed and that the scorer agrees with the truth. */
export function truthOracle(lab: SimHomelab): GateEngine {
	return {
		name: "truth oracle",
		async run(input) {
			// A gateway that suggests intrusion prevention: stop for a pace choice before any sweep.
			if (lab.seeds.gatewayIps && input.phase === 1 && !input.pace)
				return {
					candidates: [],
					proposedScope: [],
					questions: 0,
					emitted: [],
					paused: true,
					status: "paused",
				};
			const candidates: GateCandidate[] = [];
			for (const host of lab.hosts) {
				const reachable = input.scope.some((range) => {
					const [base, bits] = range.split("/");
					const a = ipNumber(host.ip);
					const b = ipNumber(base ?? "");
					const block = 2 ** (32 - Number(bits));
					return (
						a !== null &&
						b !== null &&
						Math.floor(a / block) === Math.floor(b / block)
					);
				});
				for (const service of host.services) {
					// Unsupported products are named, never connected.
					if (service.truth.kind === "unsupported") {
						const normalize = (value: string): string =>
							value.toLowerCase().replace(/[^a-z]/g, "");
						const product = normalize(service.truth.product);
						const id = unsupportedServices.find((known) =>
							product.startsWith(normalize(known)),
						);
						if (reachable && id)
							candidates.push({
								...candidate(host.ip, service.port, null, service.id),
								service: id,
							});
						continue;
					}
					if (service.truth.kind !== "driver" || service.forbidConnect)
						continue;
					const name = service.names?.[0];
					const proxied =
						name &&
						(lab.unroutable ?? []).some((range) => {
							const [base, bits] = range.split("/");
							const block = 2 ** (32 - Number(bits));
							const a = ipNumber(host.ip);
							const b = ipNumber(base ?? "");
							return (
								a !== null &&
								b !== null &&
								Math.floor(a / block) === Math.floor(b / block)
							);
						});
					if (reachable && !proxied)
						candidates.push({
							...candidate(
								host.ip,
								service.port,
								service.truth.driver,
								name ?? service.id,
							),
							needsCredential: Boolean(service.credential),
						});
					else if (name && proxied) {
						// Reached only through its proxy name, as a real engine reports it.
						const proxy =
							lab.dns.flatMap((server) => server.a[name] ?? [])[0] ?? "";
						candidates.push({
							...candidate(proxy, 80, service.truth.driver, name),
							needsCredential: Boolean(service.credential),
							scheme: "http",
							hostHeader: name,
						});
					}
				}
			}
			if (
				input.connections.some(
					(connection) => connection.driver === "tailscale",
				)
			)
				candidates.push(
					candidate("api.tailscale.com", null, "tailscale", "tailnet"),
				);
			return {
				candidates,
				proposedScope: input.phase === 1 ? [...lab.confirmableScope] : [],
				questions: 0,
				emitted: [],
				status: "completed",
			};
		},
	};
}

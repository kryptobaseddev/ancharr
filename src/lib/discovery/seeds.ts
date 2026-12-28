import type { Driver, Provider, ReadingItem } from "#/lib/adapters/providers";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import { isIpv4, leadHost, parseRange, slash24 } from "./scope";
import { untrusted } from "./text";
import {
	type Cidr,
	type DiscoverySeed,
	type SeedSource,
	textLimits,
	type UntrustedText,
} from "./types";

export interface SeedInput {
	/** BETTER_AUTH_URL; its hostname counts when it is, or resolves to, a private address. */
	authUrl?: string;
	/** The owner's browser address, only when a trusted proxy forwarded it. */
	browserAddress?: string;
	networkProfile?: { zone?: string; ingress?: string };
	/** Configured DNS resolvers. */
	resolvers?: readonly string[];
	/** Base URLs of saved connections. */
	connections?: readonly string[];
	/** Addresses or hostnames the owner typed. */
	hints?: readonly string[];
}

function hostOf(url: string): { host: string; port?: number } | null {
	try {
		const parsed = new URL(url);
		const host = leadHost(parsed.hostname);
		if (!host) return null;
		const port = Number(parsed.port) || undefined;
		return { host, ...(port && { port }) };
	} catch {
		return null;
	}
}

/**
 * Seeds from what the hub already knows. The container's own interfaces are never read:
 * on a Docker bridge they show the bridge subnet, not the LAN.
 */
export function gatherSeeds(input: SeedInput): DiscoverySeed[] {
	const seeds: DiscoverySeed[] = [];
	const add = (host: string | undefined, source: SeedSource, port?: number) => {
		const clean = host ? leadHost(host) : null;
		if (!clean) return;
		if (seeds.some((s) => s.host === clean && s.port === port)) return;
		seeds.push({ host: clean, source, ...(port && { port }) });
	};
	if (input.authUrl) {
		const target = hostOf(input.authUrl);
		if (target) add(target.host, "auth-url", target.port);
	}
	if (input.browserAddress && isPrivateIpv4(input.browserAddress))
		add(input.browserAddress, "browser");
	if (input.networkProfile?.ingress)
		add(input.networkProfile.ingress, "network-profile");
	for (const resolver of input.resolvers ?? [])
		if (isPrivateIpv4(resolver)) add(resolver, "resolver", 53);
	for (const url of input.connections ?? []) {
		const target = hostOf(url);
		if (target) add(target.host, "connection", target.port);
	}
	for (const hint of input.hints ?? []) {
		const target = hint.includes("://") ? hostOf(hint) : { host: hint };
		if (target) add(target.host, "owner-hint", target.port);
	}
	return seeds;
}

/**
 * Ranges to show on the Start screen: the /24 around each private seed address, first seen
 * first. Suggestions only: none is scanned until the owner confirms it.
 */
export function suggestRanges(seeds: readonly DiscoverySeed[]): Cidr[] {
	const ranges: Cidr[] = [];
	for (const seed of seeds) {
		const range = slash24(seed.host);
		if (range && !ranges.includes(range)) ranges.push(range);
	}
	return ranges;
}

/** A target a saved connection pointed at, with what that connection said about it. */
export interface ConnectionLead extends DiscoverySeed {
	source: "connection";
	reason: string;
	/** What the connection calls the target. Network text, never an instruction. */
	name?: UntrustedText;
	/** How a proxy talks to this upstream. */
	scheme?: "http" | "https";
	/** For a proxy route: whether visitors get HTTPS. */
	tls?: boolean;
}

/** A saved connection as lead crawling needs it; never its credentials. */
export type LeadConnection = Pick<
	Provider,
	"id" | "driver" | "baseUrl" | "address" | "reading"
>;

/** Where a connection really goes: its pinned address, else the host in its URL. */
export function connectionAddress(
	connection: Pick<Provider, "baseUrl" | "address">,
): string | undefined {
	return connection.address ?? hostOf(connection.baseUrl)?.host;
}

/** A subnet a Tailscale device offers. A question for the owner, never a scan by itself. */
export interface AdvertisedRange {
	cidr: Cidr;
	connectionId: string;
	/** False while the route waits for approval in the tailnet. */
	enabled: boolean;
}

export interface ProxyUpstream {
	scheme: "http" | "https";
	host: string;
	port: number;
}

/** Where a proxy route forwards to: NPM writes it as the detail, Caddy as a label. */
export function routeUpstream(item: ReadingItem): ProxyUpstream | null {
	const match = /^(https?):\/\/([^/:\s]+):(\d{1,5})$/i.exec(
		item.labels?.upstream ?? item.detail ?? "",
	);
	const host = match?.[2].toLowerCase() ?? "";
	const port = Number(match?.[3]);
	if (!match || port < 1 || port > 65535) return null;
	// Also a container's bare name, which is no DNS name and never looked up.
	if (/^[\d.]+$/.test(host) ? !isIpv4(host) : !/^\w[\w.-]{0,252}$/.test(host))
		return null;
	return { scheme: match[1].toLowerCase() as "http" | "https", host, port };
}

/** Valid host names of a proxy route, wildcards kept as written ("*.media.home.arpa"). */
export function routeNames(item: ReadingItem): string[] {
	return item.name.split(/,\s*/).flatMap((raw) => {
		const wildcard = raw.startsWith("*.");
		const host = leadHost(wildcard ? raw.slice(2) : raw);
		return host?.includes(".") ? [wildcard ? `*.${host}` : host] : [];
	});
}

/** DNS and proxy rule: "*.zone" covers every name below the zone. */
export function nameCovers(pattern: string, name: string): boolean {
	return pattern.startsWith("*.")
		? name.endsWith(pattern.slice(1))
		: pattern === name;
}

/** The "public:private" pairs publishedPorts writes for a container. */
export function containerPorts(
	item: ReadingItem,
): { published: number; internal: number }[] {
	return (item.labels?.ports ?? "").split(",").flatMap((pair) => {
		const [published, internal] = pair.split(":").map(Number);
		return published > 0 && published < 65536 && internal > 0
			? [{ published, internal }]
			: [];
	});
}

/** A container's addresses on its own networks. */
export const containerAddresses = (item: ReadingItem): string[] =>
	(item.labels?.addresses ?? "").split(",").filter(isIpv4);

const label = (value: string) => untrusted(value, textLimits.title);

/** The ports in a Caddy server's listen list, such as ":443, :80"; 443 when it gives none. */
function caddyPorts(listen = ""): number[] {
	const ports = listen
		.split(",")
		.map((entry) => Number(/:(\d{1,5})$/.exec(entry.trim())?.[1]))
		.filter((port) => port > 0 && port < 65536);
	return ports.length > 0 ? [...new Set(ports)] : [443];
}

/**
 * Targets in one connection's reading: proxy routes give names and upstreams, DNS records give
 * names and addresses, containers give published ports on the Docker host, Tailscale gives
 * device addresses. The engine resolves, pins and scope-checks each one.
 */
export function leadsFromReading(
	driver: Driver,
	items: readonly ReadingItem[],
	connectionHost?: string,
	containers: ReturnType<typeof containersOnHost> = () => [],
): ConnectionLead[] {
	const leads: ConnectionLead[] = [];
	const add = (
		host: string | undefined,
		port: number | undefined,
		reason: string,
		about: Pick<ConnectionLead, "name" | "scheme" | "tls" | "upstream"> = {},
	): void => {
		const clean = host ? leadHost(host) : null;
		if (!clean) return;
		if (leads.some((l) => l.host === clean && l.port === port)) return;
		leads.push({
			host: clean,
			source: "connection",
			reason,
			...(port && { port }),
			...about,
		});
	};
	for (const item of items.slice(0, 2000)) {
		if (item.kind === "route") {
			const names = routeNames(item);
			const upstream = routeUpstream(item);
			const tls = item.labels?.tls === "on";
			const about = upstream && {
				...(names[0] && { name: label(names[0]) }),
				scheme: upstream.scheme,
				tls,
			};
			const matches = upstream ? containers(upstream.host) : [];
			// A container is reached at its published port. Unpublished, only the proxy may reach it:
			// its own address still tells the owner which network its name leads into.
			const published = matches.flatMap(({ dockerHost, item: container }) =>
				containerPorts(container)
					.filter(({ internal }) => internal === upstream?.port)
					.map(({ published: port }) => ({ dockerHost, port })),
			);
			if (about)
				for (const { dockerHost, port } of published)
					add(dockerHost, port, `${driver} upstream container`, about);
			if (about && published.length === 0)
				for (const host of upstream.host.includes(".")
					? [upstream.host]
					: matches.flatMap((m) => containerAddresses(m.item)))
					add(host, upstream.port, `${driver} upstream`, about);
			if (item.status === "disabled") continue;
			// Not a target: it tells the engine where names it finds under the wildcard lead.
			for (const host of names.filter((n) => n.startsWith("*.")))
				if (upstream && !leads.some((l) => l.host === host))
					leads.push({
						host,
						source: "connection",
						reason: `${driver} wildcard route`,
						upstream: upstream.host,
					});
			// Only the ports the proxy serves: the name means nothing on the host's other ports.
			const ports =
				driver === "caddy" ? caddyPorts(item.detail) : [tls ? 443 : 80];
			for (const name of names.filter((n) => !n.startsWith("*.")))
				for (const port of ports)
					add(name, port, `${driver} route name`, {
						tls: tls && port !== 80,
						...(upstream && { upstream: upstream.host }),
					});
		} else if (item.kind === "dns") {
			if (
				item.id.startsWith("zone:") ||
				item.status === "disabled" ||
				item.labels?.exception === "true"
			)
				continue;
			// Other record types say nothing about an IPv4 address.
			if (!["A", "CNAME", undefined].includes(item.labels?.type)) continue;
			if (isIpv4(item.detail ?? ""))
				add(item.detail, undefined, `${driver} DNS record`, {
					name: label(item.name),
				});
			// The name may be a proxy's virtual host, which only answers on the web ports.
			if (item.name.includes("."))
				for (const port of [443, 80])
					add(item.name, port, `${driver} DNS name`);
		} else if (item.kind === "container" && connectionHost) {
			for (const { published } of containerPorts(item))
				add(connectionHost, published, `${driver} published port`, {
					name: label(item.name),
				});
		} else if (item.kind === "device" && driver === "tailscale") {
			// A tailnet address is contacted only if the owner confirmed the Tailscale range.
			add((item.detail ?? "").split(" · ")[0], undefined, `${driver} device`, {
				name: label(item.name),
			});
		}
	}
	return leads;
}

/**
 * Containers by name and by bridge address, on one Docker host only. Every Docker host has its
 * own 172.17.0.2, so a proxy's upstream means a container on the proxy's own host and nothing
 * about any other. hostAddresses are the addresses of that host.
 */
export function containersOnHost(
	connections: readonly LeadConnection[],
	hostAddresses: readonly (string | undefined)[],
): (host: string) => { dockerHost: string; item: ReadingItem }[] {
	const index = new Map<string, { dockerHost: string; item: ReadingItem }[]>();
	for (const connection of connections) {
		const dockerHost = connectionAddress(connection);
		if (connection.driver !== "docker" || !connection.reading?.ok) continue;
		if (!dockerHost || !hostAddresses.includes(dockerHost)) continue;
		for (const item of connection.reading.items) {
			if (item.kind !== "container") continue;
			const keys = [
				item.name.toLowerCase(),
				...(item.labels?.addresses ?? "").split(",").filter(Boolean),
			];
			for (const key of keys)
				index.set(key, [...(index.get(key) ?? []), { dockerHost, item }]);
		}
	}
	return (host) => index.get(host.toLowerCase()) ?? [];
}

/**
 * Every upstream a proxied name forwards to, as the proxy readings give them. A container with
 * a published port counts as the proxy's own Docker host, where that port is reachable. The
 * engine never probes a name when any of them is out of scope, however it learned the name, so
 * a DNS record for it must carry the same upstreams as the routes.
 */
function upstreamsByName(
	connections: readonly LeadConnection[],
): (name: string) => string | string[] | undefined {
	const known = connections.flatMap((connection) => {
		const { reading } = connection;
		const containers = containersOnHost(connections, [
			connectionAddress(connection),
		]);
		return (reading?.ok ? reading.items : []).flatMap((item) => {
			if (item.kind !== "route" || item.status === "disabled") return [];
			const target = routeUpstream(item);
			if (!target) return [];
			const matches = containers(target.host);
			const published = matches.find((c) =>
				containerPorts(c.item).some((p) => p.internal === target.port),
			);
			const addresses = matches.flatMap((c) => containerAddresses(c.item));
			const upstreams = published
				? [published.dockerHost]
				: target.host === "localhost"
					? ["127.0.0.1"]
					: isIpv4(target.host) || addresses.length === 0
						? [target.host]
						: addresses;
			return routeNames(item).flatMap((pattern) =>
				upstreams.map((upstream) => ({ pattern, upstream })),
			);
		});
	});
	return (name) => {
		const all = [
			...new Set(
				known
					.filter(({ pattern }) => nameCovers(pattern, name))
					.map(({ upstream }) => upstream),
			),
		];
		return all.length > 1 ? all : all[0];
	};
}

/**
 * Every new target the saved connections point at, each with the connection it came from.
 * A proxy upstream that is a container becomes the Docker host and its published port; an
 * unpublished one its own address, so that the owner can allow the network it is in.
 */
export function leadsFromConnections(connections: readonly LeadConnection[]): {
	leads: (ConnectionLead & { connectionId: string })[];
	ranges: AdvertisedRange[];
} {
	const upstreamOf = upstreamsByName(connections);
	const leads: (ConnectionLead & { connectionId: string })[] = [];
	const ranges: AdvertisedRange[] = [];
	for (const connection of connections) {
		const { id: connectionId, driver, reading } = connection;
		if (!reading?.ok) continue;
		const host = connectionAddress(connection);
		const containers = containersOnHost(connections, [host]);
		for (const lead of leadsFromReading(
			driver,
			reading.items,
			host,
			containers,
		)) {
			const upstream = upstreamOf(lead.host) ?? lead.upstream;
			leads.push({ ...lead, ...(upstream && { upstream }), connectionId });
		}
		if (driver !== "tailscale") continue;
		for (const item of reading.items)
			for (const key of ["routes", "unapproved"] as const)
				for (const cidr of (item.labels?.[key] ?? "").split(",")) {
					const known = ranges.some(
						(r) => r.cidr === cidr && r.connectionId === connectionId,
					);
					if (parseRange(cidr) && !known)
						ranges.push({ cidr, connectionId, enabled: key === "routes" });
				}
	}
	return { leads, ranges };
}

/**
 * Radarr or Sonarr servers from an Overseerr settings reply. That reply also holds their API
 * keys, so it is read only with the owner's consent; nothing but address and name leaves here.
 */
export function arrServerLeads(
	driver: "radarr" | "sonarr",
	settings: unknown,
	connectionId: string,
): (ConnectionLead & { connectionId: string })[] {
	if (!Array.isArray(settings)) return [];
	return settings.slice(0, 20).flatMap((server) => {
		if (!server || typeof server !== "object") return [];
		const { hostname, port, useSsl, name } = server as Record<string, unknown>;
		const host = typeof hostname === "string" ? leadHost(hostname) : null;
		if (!host || !Number.isInteger(port)) return [];
		if (Number(port) < 1 || Number(port) > 65535) return [];
		return [
			{
				host,
				port: Number(port),
				source: "connection" as const,
				reason: `overseerr ${driver} server`,
				scheme: useSsl === true ? ("https" as const) : ("http" as const),
				...(typeof name === "string" && { name: label(name) }),
				connectionId,
			},
		];
	});
}

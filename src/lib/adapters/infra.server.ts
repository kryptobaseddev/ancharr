import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { macAddress } from "#/lib/discovery/identity";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import { readDockerStats } from "./docker-stats.server";
import { readOwnHost } from "./host-vitals.server";
import { readNas } from "./nas.server";
import type { ProviderReader, ProviderRequest } from "./provider-fetch.server";
import {
	maxSeenDevices,
	type ReadingItem,
	type SeenAddress,
	type SeenDevice,
} from "./providers";

// Bound every reading so a large tailnet or zone list cannot flood the hub UI.
export const maxItems = 200;
const json = (body: unknown): RequestInit => ({
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify(body),
});
const bearer = (token?: string): RequestInit =>
	token ? { headers: { Authorization: `Bearer ${token}` } } : {};
const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string =>
	typeof value === "string" ? value : "";
const clip = (items: ReadingItem[]): ReadingItem[] => items.slice(0, maxItems);

/** An id the registry keeps. A cut one ends in a hash of the whole, so two long ones stay apart. */
function boundedId(id: string): string {
	if (id.length <= nameMax) return id;
	const hash = createHash("sha256").update(id).digest("hex").slice(0, 12);
	return `${id.slice(0, nameMax - hash.length - 1)}#${hash}`;
}

/** Join whole values up to a length the registry keeps; an oversized value would drop the item. */
function joinWithin(values: string[], max: number, separator = ","): string {
	let out = "";
	for (const value of values) {
		const next = out ? `${out}${separator}${value}` : value;
		if (value && next.length <= max) out = next;
	}
	return out;
}
const labelMax = 120;
const nameMax = 160;

function need(value: string | undefined, what: string): string {
	if (!value) throw new Error(`${what} is not configured`);
	return value;
}

/** One device as a server lists it, or none without a usable address. */
function seenDevice(
	mac: unknown,
	addresses: SeenAddress[],
	maker = "",
): SeenDevice[] {
	const usable = addresses
		.filter(({ ip }) => isIP(ip) && !/^(127\.|::1$|0\.0\.0\.0$|::$)/.test(ip))
		.slice(0, 8)
		.map(({ name, ...address }) => ({
			...address,
			...(name && { name: name.slice(0, nameMax) }),
		}));
	if (!usable.length) return [];
	const known = macAddress(mac);
	return [
		{
			...(known && { mac: known }),
			addresses: usable,
			...(maker && { maker: maker.slice(0, labelMax) }),
		},
	];
}

/** A device list is extra: a server that refuses it or has none still gives its other readings. */
async function handDevices(
	onDevices: OnDevices,
	read: () => Promise<SeenDevice[]>,
): Promise<void> {
	if (!onDevices) return;
	try {
		onDevices((await read()).slice(0, maxSeenDevices));
	} catch {
		// Refused or not offered: nothing is known about devices here.
	}
}
type OnDevices = Parameters<ProviderReader>[2];

/** Zones whose records are read in one check; the rest are listed as not read. */
const maxRecordZones = 10;

/**
 * Records that show a name exists or is answered elsewhere, besides A and CNAME: IPv6 only,
 * handed to another server, or computed by the server. Each with the field that says where to.
 */
const otherRecords: Record<string, string> = {
	AAAA: "ipAddress",
	NS: "nameServer",
	DNAME: "dname",
	ANAME: "aname",
	FWD: "forwarder",
	APP: "appName",
};

/** The records of one zone that say where names lead, or null when they could not be read. */
async function technitiumRecords(
	zone: string,
	token: string | undefined,
	request: ProviderRequest,
): Promise<ReadingItem[] | null> {
	try {
		const query = new URLSearchParams({ domain: zone, zone, listZone: "true" });
		const data = record(
			await request(`/api/zones/records/get?${query}`, bearer(token)),
		);
		const records = record(data.response).records;
		if (data.status !== "ok" || !Array.isArray(records)) return null;
		return records.map(record).flatMap((entry): ReadingItem[] => {
			const type = text(entry.type);
			const name = text(entry.name);
			const data = record(entry.rData);
			const field = { A: "ipAddress", CNAME: "cname", ...otherRecords }[type];
			if (!field || entry.disabled === true) return [];
			// Every zone names its own servers; only a name below it is handed on.
			if (type === "NS" && name.toLowerCase() === zone.toLowerCase()) return [];
			const value = text(data[field]) || (type in otherRecords ? "?" : "");
			const id = boundedId(`record:${type}:${name}:${value}`);
			if (!name || !value) return [];
			return [
				{
					id,
					name,
					kind: "dns",
					status: "active",
					detail: type === "A" ? value : `${type} ${value}`.slice(0, 240),
					labels: { type },
				},
			];
		});
	} catch {
		return null;
	}
}

/**
 * Technitium, Authorization: Bearer <API token>: GET /api/zones/list (Zones: View), then
 * GET /api/zones/records/get per zone (Zone: View). A zone whose records are missing or cut
 * says so in its labels, so nobody reads silence as "no such name". The devices come from
 * GET /api/dhcp/leases/list (DhcpServer: View); without DHCP or that right there are none.
 */
async function technitium(
	token: string | undefined,
	request: ProviderRequest,
	onDevices: OnDevices,
) {
	const data = record(
		await request("/api/zones/list", bearer(need(token, "API token"))),
	);
	if (data.status !== "ok") throw new Error("Technitium refused the request");
	const zones = list(record(data.response).zones)
		.map(record)
		.filter((zone) => !zone.internal)
		.slice(0, maxItems)
		.map((zone) => {
			const name = text(zone.name) || ".";
			const status = zone.disabled
				? "disabled"
				: zone.isExpired
					? "expired"
					: zone.syncFailed
						? "sync failed"
						: "active";
			const detail = [text(zone.type), text(zone.dnssecStatus)]
				.filter(Boolean)
				.join(" · ");
			return { name, status, detail };
		});
	const readable = zones
		.filter((zone) => zone.status === "active" && zone.name !== ".")
		.slice(0, maxRecordZones);
	const read = new Map(
		await Promise.all(
			readable.map(
				async (zone) =>
					[
						zone.name,
						await technitiumRecords(zone.name, token, request),
					] as const,
			),
		),
	);
	const records = [...read.values()].flatMap((items) => items ?? []);
	// Private addresses first: they are what a cut list must not lose.
	const lan = (item: ReadingItem) => isPrivateIpv4(item.detail ?? "");
	const ordered = [
		...records.filter(lan),
		...records.filter((item) => !lan(item)),
	];
	const cut = zones.length + ordered.length > maxItems;
	const items = clip([
		...zones.map(({ name, status, detail }): ReadingItem => {
			const coverage = !read.get(name)
				? "unavailable"
				: cut
					? "partial"
					: "read";
			return {
				id: `zone:${name}`,
				name,
				kind: "dns",
				status,
				detail,
				labels: { records: coverage },
			};
		}),
		...ordered,
	]);
	await handDevices(onDevices, async () => {
		const leases = record(
			await request("/api/dhcp/leases/list", bearer(token)),
		);
		if (leases.status !== "ok") throw new Error("No DHCP leases");
		const all = list(record(leases.response).leases)
			.map(record)
			.filter(({ leaseExpires }) => {
				const ends = leaseTime(leaseExpires);
				return !ends || Date.parse(ends) > Date.now();
			})
			.map((lease) => ({
				mac: macAddress(lease.hardwareAddress),
				ip: text(lease.address),
				name: text(lease.hostName),
				at: leaseTime(lease.leaseObtained),
			}));
		return all.flatMap(({ mac, ...lease }) =>
			// Of two leases for one device only the later one says where it is.
			all.every(
				(other) =>
					!mac ||
					other.mac !== mac ||
					other.ip === lease.ip ||
					(lease.at && other.at && other.at < lease.at),
			)
				? seenDevice(mac, [{ ...lease, leased: true }])
				: [],
		);
	});
	return items;
}

/**
 * When a lease was given, which renewing does not change, or when it ends. Technitium writes ISO time today. Older
 * versions wrote local time in the server's own format, which cannot be told apart: not known.
 */
function leaseTime(value: unknown): string | undefined {
	const at = /^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/.test(text(value))
		? Date.parse(text(value))
		: Number.NaN;
	return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

/** The devices of Pi-hole's network table; it lists ten unless told how many. */
async function piholeDevices(
	request: ProviderRequest,
	session: RequestInit,
): Promise<SeenDevice[]> {
	const body = record(
		await request(
			`/api/network/devices?max_devices=${maxSeenDevices}&max_addresses=8`,
			session,
		),
	);
	if (!Array.isArray(body.devices)) throw new Error("No device list");
	return body.devices
		.map(record)
		.map((device) => {
			// Each address with its own time and name: the others can be old ones or, behind a
			// repeater, another device's. One without a time can be months old.
			const addresses = list(device.ips)
				.map(record)
				.flatMap(({ ip, name, lastSeen }) =>
					typeof lastSeen === "number" &&
					lastSeen > 0 &&
					lastSeen < 100_000_000_000
						? [
								{
									ip: text(ip),
									name: text(name),
									at: new Date(lastSeen * 1000).toISOString(),
								},
							]
						: [],
				)
				.sort((a, b) => b.at.localeCompare(a.at));
			return { device, addresses };
		})
		.sort((a, b) =>
			(b.addresses[0]?.at ?? "").localeCompare(a.addresses[0]?.at ?? ""),
		)
		.flatMap(({ device, addresses }) =>
			// Without a MAC address, hwaddr reads "ip-" and the address.
			seenDevice(device.hwaddr, addresses, text(device.macVendor)),
		);
}

/**
 * Pi-hole v6: POST /api/auth, GET /api/config/dns/{hosts,cnameRecords} and
 * /api/network/devices, DELETE /api/auth.
 */
async function pihole(
	password: string | undefined,
	request: ProviderRequest,
	onDevices: OnDevices,
) {
	const auth = record(
		record(
			await request(
				"/api/auth",
				json({ password: need(password, "Password") }),
			),
		).session,
	);
	if (auth.valid !== true || !text(auth.sid))
		throw new Error(
			"Pi-hole rejected the password (use an app password if 2FA is on)",
		);
	const session = { headers: { "X-FTL-SID": text(auth.sid) } };
	try {
		const dns = (element: string) =>
			request(`/api/config/dns/${element}`, session).then(
				(body) => record(record(record(body).config).dns)[element],
			);
		const [hosts, cnames] = await Promise.all([
			dns("hosts"),
			dns("cnameRecords"),
		]);
		const items: ReadingItem[] = [];
		for (const line of list(hosts).map(text)) {
			const [ip, ...names] = line.trim().split(/\s+/);
			for (const name of names)
				items.push({
					id: `host:${name}`,
					name,
					kind: "dns",
					status: "local",
					detail: ip,
				});
		}
		for (const line of list(cnames).map(text)) {
			const [name, target] = line.split(",");
			if (name && target)
				items.push({
					id: `cname:${name}`,
					name,
					kind: "dns",
					status: "local",
					detail: `CNAME ${target}`,
				});
		}
		await handDevices(onDevices, () => piholeDevices(request, session));
		return clip(items);
	} finally {
		// Pi-hole allows few concurrent sessions, so always release this one.
		await request("/api/auth", { method: "DELETE", ...session }).catch(
			() => undefined,
		);
	}
}

/** NGINX Proxy Manager: POST /api/tokens, then GET /api/nginx/proxy-hosts. */
async function npm(
	identity: string | undefined,
	secret: string | undefined,
	request: ProviderRequest,
) {
	const token = text(
		record(
			await request(
				"/api/tokens",
				json({
					identity: need(identity, "Email"),
					secret: need(secret, "Password"),
				}),
			),
		).token,
	);
	if (!token)
		throw new Error(
			"NGINX Proxy Manager did not issue a token (2FA accounts are not supported)",
		);
	const hosts = list(
		await request("/api/nginx/proxy-hosts", bearer(token)),
	).map(record);
	// Names only, for the owner to recognize; without expand no clients or passwords are listed.
	const accessLists = hosts.some((host) => Number(host.access_list_id) > 0)
		? await request("/api/nginx/access-lists", bearer(token)).then(
				(lists) =>
					new Map(
						list(lists)
							.map(record)
							.map((entry) => [Number(entry.id), text(entry.name)]),
					),
				() => new Map<number, string>(),
			)
		: new Map<number, string>();
	return clip(
		hosts.map((host): ReadingItem => {
			const accessList = accessLists
				.get(Number(host.access_list_id))
				?.slice(0, labelMax);
			const domains = list(host.domain_names).map(text).filter(Boolean);
			const shown = joinWithin(domains, nameMax, ", ");
			return {
				id: `proxy:${String(host.id)}`,
				name: shown || `Proxy host ${String(host.id)}`,
				kind: "route",
				status: !host.enabled
					? "disabled"
					: record(host.meta).nginx_online === false
						? "error"
						: "online",
				detail: `${text(host.forward_scheme) || "http"}://${text(host.forward_host)}:${String(host.forward_port)}`,
				labels: {
					tls: Number(host.certificate_id) > 0 ? "on" : "off",
					...(Number(host.certificate_id) > 0 && {
						certificateId: String(host.certificate_id),
					}),
					...(Number(host.access_list_id) > 0 && {
						accessListId: String(host.access_list_id),
					}),
					...(accessList && { accessList }),
					// Locations and lines of the owner's own may lead to other devices.
					...unreadOf(
						domains,
						shown,
						list(host.locations).length > 0 ||
							/_pass\b/.test(text(host.advanced_config)),
					),
				},
			};
		}),
	);
}

/** The static reverse_proxy upstreams under a route, subroutes too. Null for one that is not static. */
function caddyUpstreams(route: unknown, depth = 0): (string | null)[] {
	if (depth > 5) return [null];
	const found: (string | null)[] = [];
	for (const handler of list(record(route).handle).map(record)) {
		if (handler.handler === "reverse_proxy") {
			const scheme = record(handler.transport).tls ? "https" : "http";
			if (handler.dynamic_upstreams) found.push(null);
			for (const upstream of list(handler.upstreams).map(record)) {
				const dial = /^(?:tcp\/)?([\w.-]+):(\d{1,5})$/.exec(
					text(upstream.dial),
				);
				found.push(
					dial && dial[1].length < 90
						? `${scheme}://${dial[1]}:${dial[2]}`
						: null,
				);
			}
		}
		for (const inner of list(handler.routes))
			found.push(...caddyUpstreams(inner, depth + 1));
	}
	return found;
}

/** What a route's item leaves out: names that did not fit, or devices beside its upstream. */
const unreadOf = (names: string[], shown: string, more: boolean) =>
	names.length && shown.split(", ").length < names.length
		? { unread: "names" }
		: more
			? { unread: "upstreams" }
			: undefined;

/** Caddy admin API: GET /config/apps/http/servers (read-only export, no credentials). */
async function caddy(request: ProviderRequest) {
	const items: ReadingItem[] = [];
	for (const [server, value] of Object.entries(
		record(await request("/config/apps/http/servers")),
	)) {
		const config = record(value);
		const listen = list(config.listen).map(text).join(", ");
		list(config.routes).forEach((route, index) => {
			const hosts = list(record(route).match).flatMap((m) =>
				list(record(m).host).map(text),
			);
			const upstreams = [...new Set(caddyUpstreams(route))];
			const upstream = upstreams.find((found) => found !== null);
			const shown = joinWithin(hosts, nameMax, ", ");
			// Caddy serves host-matched routes on :443 over HTTPS unless that is turned off.
			const tls =
				hosts.length > 0 &&
				list(config.listen).some((entry) => /:443$/.test(text(entry))) &&
				record(config.automatic_https).disable !== true;
			items.push({
				id: `route:${server}:${index}`,
				name: shown || `${server} route ${index + 1}`,
				kind: "route",
				status: "configured",
				detail: listen,
				labels: {
					server,
					...(hosts.length > 0 && { tls: tls ? "on" : "off" }),
					...(upstream && { upstream }),
					...unreadOf(
						hosts,
						shown,
						upstreams.length > 1 || upstreams.includes(null),
					),
				},
			});
		});
	}
	return clip(items);
}

/**
 * Tailscale: GET /api/v2/tailnet/-/devices?fields=all (devices:core:read; all adds the subnet
 * routes). Never calls a device write.
 */
async function tailscale(
	token: string | undefined,
	request: ProviderRequest,
	now: number,
) {
	const body = record(
		await request(
			"/api/v2/tailnet/-/devices?fields=all",
			bearer(need(token, "API token")),
		),
	);
	return clip(
		list(body.devices)
			.map(record)
			.map((device): ReadingItem => {
				const expires = Date.parse(text(device.expires));
				const seen = Date.parse(text(device.lastSeen));
				const online =
					typeof device.connectedToControl === "boolean"
						? device.connectedToControl
						: now - seen < 10 * 60_000;
				const advertised = list(device.advertisedRoutes).map(text);
				const enabled = new Set(list(device.enabledRoutes).map(text));
				const labels = {
					routes: joinWithin(
						advertised.filter((route) => enabled.has(route)),
						labelMax,
					),
					unapproved: joinWithin(
						advertised.filter((route) => !enabled.has(route)),
						labelMax,
					),
					tags: joinWithin(list(device.tags).map(text), labelMax),
					expires: device.keyExpiryDisabled
						? ""
						: text(device.expires).slice(0, 40),
					external: device.isExternal === true ? "yes" : "",
				};
				const known = Object.entries(labels).filter(([, value]) => value);
				return {
					id: `node:${text(device.nodeId) || text(device.id)}`,
					name: text(device.hostname) || text(device.name),
					kind: "device",
					status: !device.authorized
						? "awaiting approval"
						: !device.keyExpiryDisabled && expires < now
							? "key expired"
							: online
								? "online"
								: "offline",
					detail: [list(device.addresses).map(text)[0], text(device.os)]
						.filter(Boolean)
						.join(" · "),
					...(known.length > 0 && { labels: Object.fromEntries(known) }),
				};
			}),
	);
}

const dockerStates = [
	"created",
	"running",
	"paused",
	"restarting",
	"removing",
	"exited",
	"dead",
];
const dockerHealth = ["healthy", "unhealthy", "starting"];
const ipv4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** Eight 16-bit groups for a well-formed IPv6 address (embedded IPv4 allowed), else undefined. */
function ipv6Groups(ip: string): number[] | undefined {
	let value = ip.toLowerCase();
	const tail = /:(\d+\.\d+\.\d+\.\d+)$/.exec(value)?.[1];
	if (tail) {
		if (!ipv4.test(tail)) return;
		const [a, b, c, d] = tail.split(".").map(Number);
		value = `${value.slice(0, -tail.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const halves = value.split("::");
	if (halves.length > 2) return;
	const parts = halves.map((half) => (half ? half.split(":") : []));
	if (parts.flat().some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return;
	const missing = 8 - parts.flat().length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return;
	return [
		...parts[0],
		...Array(halves.length === 2 ? missing : 0).fill("0"),
		...(parts[1] ?? []),
	].map((group) => Number.parseInt(group, 16));
}

/** Only a genuine, non-loopback binding address Docker supplied (wildcards included). */
function publicBinding(ip: string): boolean {
	if (ipv4.test(ip)) return !ip.startsWith("127.");
	const groups = ipv6Groups(ip);
	if (!groups) return false;
	const head = groups.slice(0, 5).every((g) => g === 0);
	const loop = head && groups[5] === 0 && groups[6] === 0 && groups[7] === 1;
	const mapped = head && groups[5] === 0xffff && groups[6] >> 8 === 127;
	return !loop && !mapped;
}
const isPort = (value: unknown): value is number =>
	Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65535;

/** Published TCP host:internal pairs only; UDP, internal-only, loopback and malformed bindings are dropped. */
export function publishedPorts(ports: unknown): string {
	const pairs = new Set<string>();
	for (const port of list(ports).map(record)) {
		if (
			port.Type !== "tcp" ||
			!isPort(port.PublicPort) ||
			!isPort(port.PrivatePort)
		)
			continue;
		if (!publicBinding(text(port.IP))) continue;
		pairs.add(`${port.PublicPort}:${port.PrivatePort}`);
	}
	return [...pairs].slice(0, 8).join(",");
}

/** Docker connector (read-only socket proxy): container list, version and bounded one-shot stats. */
async function docker(
	token: string | undefined,
	request: ProviderRequest,
	onVitals: Parameters<ProviderReader>[3],
) {
	const auth = bearer(token);
	const [answer, own] = await Promise.all([
		request("/containers/json?all=1", auth),
		readOwnHost(),
	]);
	const containers = list(answer).map(record);
	const stats = await readDockerStats(containers, request, auth);
	// Ancharr's own container in this list proves that this is the machine it can read.
	if (own && containers.some(({ Id }) => text(Id) === own.container))
		onVitals?.(own.vitals);
	return clip([
		...containers.map((container): ReadingItem => {
			const reported = text(record(container.Health).Status);
			// Health comes from the engine's healthcheck: the Health field, else the Status suffix.
			const health = dockerHealth.includes(reported)
				? reported
				: (
						/\((healthy|unhealthy|health: starting)\)/.exec(
							text(container.Status),
						)?.[1] ?? ""
					).replace("health: ", "");
			const state = text(container.State);
			const image = text(container.Image);
			const ports = publishedPorts(container.Ports);
			// Its own network addresses: a proxy upstream may name one of these.
			const addresses = joinWithin(
				Object.values(record(record(container.NetworkSettings).Networks))
					.map((network) => text(record(network).IPAddress))
					.filter(isPrivateIpv4),
				labelMax,
			);
			const id = text(container.Id);
			const stack = text(
				record(container.Labels)["com.docker.compose.project"],
			).slice(0, labelMax);
			const usage = stats.get(id);
			return {
				id: `container:${id.slice(0, 12)}`,
				name:
					text(list(container.Names)[0]).replace(/^\//, "") ||
					text(container.Id).slice(0, 12),
				kind: "container",
				status: health || state || "unknown",
				detail: text(container.Status).slice(0, 120),
				labels: {
					...(/^[\w][\w./:@-]{0,119}$/.test(image) && { image }),
					...(dockerStates.includes(state) && { state }),
					...(health && { health }),
					...(ports && { ports }),
					...(addresses && { addresses }),
					...(stack && { stack }),
					...(usage?.cpu !== undefined && { cpu: usage.cpu.toFixed(1) }),
					...(usage?.memory !== undefined && {
						memory: usage.memory.toFixed(1),
					}),
					...(usage?.memoryBytes !== undefined && {
						memoryBytes: String(usage.memoryBytes),
					}),
				},
			};
		}),
	]);
}

/** Read-only status for the network and compute connections an admin configured. */
export const readInfra: ProviderReader = async (
	config,
	request,
	onDevices,
	onVitals,
) => {
	switch (config.driver) {
		case "technitium":
			return technitium(config.token, request, onDevices);
		case "pihole":
			return pihole(config.token, request, onDevices);
		case "npm":
			return npm(config.identity, config.token, request);
		case "caddy":
			return caddy(request);
		case "tailscale":
			return tailscale(config.token, request, Date.now());
		case "docker":
			return docker(config.token, request, onVitals);
		case "synology":
		case "ugreen":
			return readNas(config, request, onDevices, onVitals);
		default:
			throw new Error("Unsupported infrastructure driver");
	}
};

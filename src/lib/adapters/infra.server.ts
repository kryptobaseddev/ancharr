import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { macAddress } from "#/lib/discovery/identity";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import { readDockerStats } from "./docker-stats.server";
import { assertDistinctDockerReadToken } from "./docker-token.server";
import { readOwnHost } from "./host-vitals.server";
import { readNas } from "./nas.server";
import {
	ProviderError,
	type ProviderReader,
	type ProviderRequest,
} from "./provider-fetch.server";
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
const basic = (identity: string, token: string): RequestInit => ({
	headers: {
		Authorization: `Basic ${Buffer.from(`${identity}:${token}`).toString("base64")}`,
	},
});
const explained =
	(reasons: Record<string, string>) =>
	(error: unknown): never => {
		if (error instanceof ProviderError) {
			const match = Object.entries(reasons).find(([needle]) =>
				error.message.includes(needle),
			);
			if (match) throw new ProviderError(error.status, match[1]);
		}
		throw error;
	};
const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string =>
	typeof value === "string" ? value : "";
const clip = (items: ReadingItem[]): ReadingItem[] => items.slice(0, maxItems);
function records(value: unknown, provider: string): Record<string, unknown>[] {
	if (
		!Array.isArray(value) ||
		value.some(
			(item) => !item || typeof item !== "object" || Array.isArray(item),
		)
	)
		throw new ProviderError(502, `${provider} returned an invalid response`);
	return value.map(record);
}
function partialReading(
	items: ReadingItem[],
	id: string,
	name: string,
	provider: string,
): ReadingItem[] {
	if (items.length <= maxItems) return items;
	return [
		{
			id,
			name,
			kind: "service",
			status: "Partial",
			detail: `More than ${maxItems} ${provider} items reported; list is incomplete`,
			labels: { truncated: "true" },
		},
		...items.slice(0, maxItems - 1),
	];
}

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
export function seenDevice(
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
	const devices = records(body.devices, "Tailscale");
	return partialReading(
		devices.map((device): ReadingItem => {
			const id = text(device.nodeId) || text(device.id);
			if (
				!/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
				typeof device.authorized !== "boolean"
			)
				throw new ProviderError(502, "Tailscale returned an invalid device");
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
				id: `node:${id}`,
				name: text(device.hostname) || text(device.name) || id,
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
		"tailscale:truncated",
		"Tailnet devices",
		"Tailscale",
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
	assertDistinctDockerReadToken(token);
	const auth = bearer(token);
	const [answer, own] = await Promise.all([
		request("/containers/json?all=1", auth),
		readOwnHost(),
	]);
	const containers = records(answer, "Docker");
	if (
		containers.some(
			(container) =>
				!/^[0-9a-f]{12,64}$/i.test(text(container.Id)) ||
				typeof container.State !== "string" ||
				typeof container.Status !== "string",
		)
	)
		throw new ProviderError(502, "Docker returned an invalid container list");
	const stats = await readDockerStats(containers, request, auth);
	// Ancharr's own container in this list proves that this is the machine it can read.
	if (own && containers.some(({ Id }) => text(Id) === own.container))
		onVitals?.(own.vitals);
	return partialReading(
		[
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
		],
		"docker:truncated",
		"Docker containers",
		"Docker",
	);
}

/**
 * AdGuard Home OpenAPI (/control): HTTP Basic Auth on GET /control/status,
 * GET /control/filtering/status, GET /control/rewrite/settings (v0.107.68+, 404 on older releases),
 * GET /control/rewrite/list and, when DHCP is on, GET /control/dhcp/status.
 * Calls stay serial after status so rejected Basic Auth cannot multiply rate-limited failures.
 */
async function adguard(
	identity: string | undefined,
	token: string | undefined,
	request: ProviderRequest,
	onDevices: OnDevices,
) {
	const auth = basic(need(identity, "Username"), need(token, "Password"));
	const adguardAuth =
		"AdGuard Home refused the username or password. Correct them here. After five wrong tries it blocks sign-in for 15 minutes by default.";
	const explain = explained({
		"HTTP 401": adguardAuth,
		"HTTP 403": adguardAuth,
		"HTTP 404":
			"This address does not answer like AdGuard Home. Save the address and port of its web console, without a path.",
	});
	const rawStatus = await request("/control/status", auth).catch(explain);
	const status = record(rawStatus);
	if (
		typeof status.running !== "boolean" &&
		typeof status.protection_enabled !== "boolean" &&
		typeof status.version !== "string"
	) {
		throw new Error("Invalid AdGuard Home response");
	}
	const filtering = record(
		await request("/control/filtering/status", auth).catch(explain),
	);
	if (typeof filtering.enabled !== "boolean")
		throw new Error("Invalid AdGuard Home response");
	const rawRewrites = await request("/control/rewrite/list", auth).catch(
		explain,
	);
	const rawRewriteSettings = await request(
		"/control/rewrite/settings",
		auth,
	).catch((error: unknown) => {
		// Older AdGuard Home releases (before /control/rewrite/settings existed) return 404.
		if (error instanceof ProviderError && error.message.includes("HTTP 404"))
			return null;
		return explain(error);
	});
	if (!Array.isArray(rawRewrites)) {
		throw new Error("Invalid AdGuard Home response");
	}
	const filteringEnabled = filtering.enabled;
	const rewritesEnabled =
		rawRewriteSettings === null
			? true
			: record(rawRewriteSettings).enabled !== false;
	const rewritesApplicable = filteringEnabled && rewritesEnabled;
	const rewrites = rewritesApplicable
		? rawRewrites.map(record).flatMap((entry): ReadingItem[] => {
				if (entry.enabled === false) return [];
				const domain = text(entry.domain).trim();
				const answer = text(entry.answer).trim();
				if (!domain || !answer) return [];
				const upper = answer.toUpperCase();
				// These entries preserve matching upstream records and act as exact-name exceptions to wildcards.
				if (upper === "A" || upper === "AAAA") {
					return [
						{
							id: boundedId(`rewrite:${domain}:${upper}`),
							name: domain.slice(0, nameMax),
							kind: "dns",
							status: "exception",
							detail: `Preserve upstream ${upper} records`,
							labels: { type: upper, exception: "true" },
						},
					];
				}
				if (
					domain.replace(/\.$/, "").toLowerCase() ===
					answer.replace(/\.$/, "").toLowerCase()
				) {
					return [
						{
							id: boundedId(`rewrite:${domain}:CNAME-exception`),
							name: domain.slice(0, nameMax),
							kind: "dns",
							status: "exception",
							detail: "Pass CNAME requests through to upstream",
							labels: { type: "CNAME", exception: "true" },
						},
					];
				}
				const ipVersion = isIP(answer);
				const type = ipVersion === 4 ? "A" : ipVersion === 6 ? "AAAA" : "CNAME";
				const detail =
					type === "A"
						? answer
						: type === "AAAA"
							? `AAAA ${answer}`.slice(0, 240)
							: `CNAME ${answer}`.slice(0, 240);
				return [
					{
						id: boundedId(`rewrite:${domain}:${answer}`),
						name: domain.slice(0, nameMax),
						kind: "dns",
						status: "local",
						detail,
						labels: { type },
					},
				];
			})
		: [];
	const activeRewriteCount = rewrites.filter(
		(item) => item.labels?.exception !== "true",
	).length;
	const version = text(status.version).trim();
	const summary: ReadingItem = {
		id: "adguard:status",
		name: "DNS protection",
		kind: "service",
		status:
			status.running === false
				? "Stopped"
				: status.protection_enabled === false
					? "Paused"
					: "Active",
		detail: [
			version ? (version.startsWith("v") ? version : `v${version}`) : "",
			rewritesApplicable
				? `${activeRewriteCount} ${activeRewriteCount === 1 ? "rewrite" : "rewrites"}`
				: filteringEnabled
					? "rewrites off"
					: "filtering off",
		]
			.filter(Boolean)
			.join(" · "),
		...(!rewritesApplicable && { labels: { rewrites: "disabled" } }),
	};
	const lan = (item: ReadingItem) => isPrivateIpv4(item.detail ?? "");
	const exceptions = rewrites.filter(
		(item) => item.labels?.exception === "true",
	);
	const resolved = rewrites.filter((item) => item.labels?.exception !== "true");
	const ordered = [
		...exceptions,
		...resolved.filter(lan),
		...resolved.filter((item) => !lan(item)),
	];
	await handDevices(onDevices, async () => {
		const dhcp = record(await request("/control/dhcp/status", auth));
		if (dhcp.enabled !== true) return [];
		const dynamic = list(dhcp.leases)
			.map(record)
			.filter(({ expires }) => {
				const ends = leaseTime(expires);
				return !ends || Date.parse(ends) > Date.now();
			});
		const combined = [...list(dhcp.static_leases).map(record), ...dynamic];
		return combined.flatMap((lease) =>
			seenDevice(lease.mac, [
				{
					ip: text(lease.ip),
					name: text(lease.hostname),
					leased: true,
				},
			]),
		);
	});
	return clip([summary, ...ordered]);
}

/**
 * Parse Traefik Host(...) rules per doc.traefik.io/traefik/routing/routers/#rule.
 * Only Host() terms joined by || have a complete host list; every other rule marks
 * every extracted host incomplete. Negated hosts are never claimed as positive names.
 */
const traefikHostArgument = '(?:`[^`]+`|"[^"]+")';
const traefikHostTerm = String.raw`Host\s*\(\s*${traefikHostArgument}(?:\s*,\s*${traefikHostArgument})*\s*\)`;
const traefikHostsOnly = new RegExp(
	String.raw`^\s*${traefikHostTerm}(?:\s*\|\|\s*${traefikHostTerm})*\s*$`,
);
function traefikRuleHosts(rule: string): {
	hosts: string[];
	incomplete: boolean;
} {
	const hosts: string[] = [];
	let incomplete = !traefikHostsOnly.test(rule);
	const groupNegated: boolean[] = [];
	let pendingNot = false;
	let i = 0;
	const isIdent = (ch: string) => /[A-Za-z0-9_]/.test(ch);
	const skipString = (quote: string) => {
		i += 1;
		while (i < rule.length) {
			if (quote === '"' && rule[i] === "\\") {
				i += 2;
				continue;
			}
			if (rule[i] === quote) {
				i += 1;
				break;
			}
			i += 1;
		}
	};
	while (i < rule.length) {
		const ch = rule[i];
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}
		if (ch === "`" || ch === '"') {
			skipString(ch);
			pendingNot = false;
			continue;
		}
		if (ch === "!") {
			pendingNot = !pendingNot;
			i += 1;
			continue;
		}
		if (ch === "(") {
			groupNegated.push(pendingNot);
			pendingNot = false;
			i += 1;
			continue;
		}
		if (ch === ")") {
			groupNegated.pop();
			pendingNot = false;
			i += 1;
			continue;
		}
		if (isIdent(ch)) {
			const start = i;
			while (i < rule.length && isIdent(rule[i])) i += 1;
			const name = rule.slice(start, i);
			let j = i;
			while (j < rule.length && /\s/.test(rule[j])) j += 1;
			if (rule[j] === "(") {
				const argStart = j + 1;
				let argEnd = argStart;
				let quote: string | null = null;
				while (argEnd < rule.length) {
					const c = rule[argEnd];
					if (quote) {
						if (quote === '"' && c === "\\") {
							argEnd += 2;
							continue;
						}
						if (c === quote) quote = null;
					} else if (c === "`" || c === '"') {
						quote = c;
					} else if (c === ")") {
						break;
					}
					argEnd += 1;
				}
				const negated = pendingNot || groupNegated.some((inverted) => inverted);
				if (name === "HostRegexp") {
					incomplete = true;
				} else if (name === "Host") {
					if (negated) {
						incomplete = true;
					} else if (argEnd < rule.length) {
						const args = rule.slice(argStart, argEnd);
						for (const token of args.matchAll(/`([^`]+)`|"([^"]+)"/g)) {
							const host = (token[1] ?? token[2] ?? "").trim().toLowerCase();
							if (host && host.length <= 253 && !hosts.includes(host))
								hosts.push(host);
						}
					}
				}
				i = argEnd < rule.length ? argEnd + 1 : rule.length;
			}
			pendingNot = false;
			continue;
		}
		pendingNot = false;
		i += 1;
	}
	return { hosts, incomplete };
}

/** Whether a Traefik pagination response header indicates more pages beyond page 1. */
function traefikHasNextPage(headers: Headers): boolean {
	const raw = headers.get("x-next-page")?.trim() ?? "";
	return /^[1-9]\d*$/.test(raw) && Number(raw) > 1;
}

/** Normalize one static Traefik load-balancer server URL, or null when malformed. */
function traefikUpstream(raw: string): string | null {
	try {
		const parsed = new URL(raw.trim());
		if (
			(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
			parsed.username ||
			parsed.password
		)
			return null;
		const host = parsed.hostname.toLowerCase();
		if (!host || host.length >= 90) return null;
		const scheme = parsed.protocol === "https:" ? "https" : "http";
		const port = Number(parsed.port) || (scheme === "https" ? 443 : 80);
		return port >= 1 && port <= 65535 ? `${scheme}://${host}:${port}` : null;
	} catch {
		return null;
	}
}

/**
 * Traefik Operations API (doc.traefik.io/traefik/operations/api/):
 * GET /api/http/routers and GET /api/http/services with per_page=201 and X-Next-Page inspection,
 * optionally with HTTP Basic Auth middleware.
 */
async function traefik(
	identity: string | undefined,
	token: string | undefined,
	request: ProviderRequest,
) {
	const auth =
		identity !== undefined || token !== undefined
			? basic(need(identity, "Username"), need(token, "Password"))
			: {};
	const traefikAuth =
		"Traefik refused the request. If your Traefik API uses Basic Auth middleware, enter its username and password and save them here.";
	const explain = explained({
		"HTTP 401": traefikAuth,
		"HTTP 403": traefikAuth,
		"HTTP 404":
			"This address does not answer like the Traefik API. Enable the read-only API on a private address and save its origin without a path.",
	});
	const pageLimit = maxItems + 1;
	let routersNextPage = false;
	let servicesNextPage = false;
	const [rawRouters, rawServices] = await Promise.all([
		request(`/api/http/routers?per_page=${pageLimit}`, {
			...auth,
			onHeaders: (headers) => {
				if (traefikHasNextPage(headers)) routersNextPage = true;
			},
		}).catch(explain),
		request(`/api/http/services?per_page=${pageLimit}`, {
			...auth,
			onHeaders: (headers) => {
				if (traefikHasNextPage(headers)) servicesNextPage = true;
			},
		}).catch(explain),
	]);
	if (!Array.isArray(rawRouters) || !Array.isArray(rawServices)) {
		throw new Error("Invalid Traefik response");
	}
	const routersTruncated = routersNextPage || rawRouters.length > maxItems;
	const servicesTruncated = servicesNextPage || rawServices.length > maxItems;
	const services = new Map<
		string,
		{ upstreams: (string | null)[]; more: boolean }
	>();
	for (const svc of rawServices.map(record)) {
		const name = text(svc.name);
		if (!name) continue;
		const servers = list(record(svc.loadBalancer).servers).map(record);
		const upstreams = [
			...new Set(servers.map((server) => traefikUpstream(text(server.url)))),
		];
		const more = Boolean(svc.weighted || svc.mirroring) || upstreams.length > 1;
		services.set(name, { upstreams, more });
	}
	const items: ReadingItem[] = [];
	rawRouters
		.slice(0, maxItems)
		.map(record)
		.forEach((router, index) => {
			const provider = text(router.provider);
			if (provider === "internal") return;
			const routerName = text(router.name) || `Traefik route ${index + 1}`;
			const { hosts, incomplete } = traefikRuleHosts(text(router.rule));
			const shown = joinWithin(hosts, nameMax, ", ");
			const serviceRef = text(router.service);
			const serviceKey =
				serviceRef.includes("@") || !provider
					? serviceRef
					: `${serviceRef}@${provider}`;
			const resolved = services.get(serviceKey) ?? services.get(serviceRef);
			const upstreams = resolved?.upstreams ?? [];
			const upstream = upstreams.find((entry) => entry !== null);
			const entryPoints = list(router.entryPoints).map(text).filter(Boolean);
			const entryPointsText = joinWithin(entryPoints, labelMax, ", ");
			const tls =
				router.tls !== undefined && router.tls !== null && router.tls !== false;
			const state = text(router.status).toLowerCase();
			const status =
				state === "disabled"
					? "disabled"
					: state === "warning" || list(router.error).length > 0
						? "error"
						: "online";
			const unread = incomplete
				? { unread: "names" }
				: unreadOf(
						hosts,
						shown,
						Boolean(resolved?.more) ||
							upstreams.includes(null) ||
							(servicesTruncated && Boolean(serviceRef) && !resolved),
					);
			const truncated = routersTruncated || servicesTruncated;
			items.push({
				id: boundedId(`route:${routerName}`),
				name: shown || routerName.slice(0, nameMax),
				kind: "route",
				status,
				detail: upstream || entryPointsText || undefined,
				labels: {
					tls: tls ? "on" : "off",
					...(upstream && { upstream }),
					...(provider && { provider: provider.slice(0, labelMax) }),
					...(entryPointsText && { entryPoints: entryPointsText }),
					...unread,
					...(truncated && { truncated: "true" }),
				},
			});
		});
	if (items.length === 0 && (routersTruncated || servicesTruncated)) {
		return [
			{
				id: "traefik:truncated",
				name: "Traefik routes",
				kind: "service" as const,
				status: "Partial",
				detail:
					"More than 200 Traefik routers or services reported; list is incomplete",
				labels: { truncated: "true" },
			},
		];
	}
	return clip(items);
}

const finiteIn = (
	value: unknown,
	min: number,
	max: number,
): number | undefined =>
	typeof value === "number" &&
	Number.isFinite(value) &&
	value >= min &&
	value <= max
		? Math.round(value)
		: undefined;

const beszelStatuses: Record<string, string> = {
	up: "online",
	down: "offline",
	paused: "paused",
	pending: "pending",
};

interface BeszelNetworkRate {
	upload: number;
	download: number;
	at: string;
}

interface BeszelNetworkHistory {
	upload: string;
	download: string;
	at: string;
}

const networkHistoryMinutes = 60;
const networkHistoryGap = 255;
const encodeNetworkRate = (value: number) =>
	value === 0
		? 0
		: Math.min(254, Math.max(1, Math.round(Math.log2(value + 1) * 7)));
const encodeNetworkHistory = (values: Uint8Array) =>
	Array.from(values, (value) => value.toString(16).padStart(2, "0")).join("");

function beszelBandwidth(entry: Record<string, unknown>) {
	const stats = record(entry.stats);
	const bandwidth = list(stats.b);
	// Older agents report MiB, often as a fraction.
	const legacy = (value: unknown) => networkRate(value, 10_000, 1024 * 1024);
	const upload = networkRate(bandwidth[0], 10_000_000_000) ?? legacy(stats.ns);
	const download =
		networkRate(bandwidth[1], 10_000_000_000) ?? legacy(stats.nr);
	return upload === undefined || download === undefined
		? undefined
		: { upload, download };
}

const networkRate = (
	value: unknown,
	max: number,
	scale = 1,
): number | undefined =>
	typeof value === "number" &&
	Number.isFinite(value) &&
	value >= 0 &&
	value <= max
		? Math.round(value * scale)
		: undefined;

/** One bounded PocketBase query: its access rule already limits it to the systems this user may read. */
async function beszelNetworkRates(
	systems: Record<string, unknown>[],
	request: ProviderRequest,
	token: string,
): Promise<{
	latest: Map<string, BeszelNetworkRate>;
	history: Map<string, BeszelNetworkHistory>;
}> {
	const empty = () => ({
		latest: new Map<string, BeszelNetworkRate>(),
		history: new Map<string, BeszelNetworkHistory>(),
	});
	const ids = systems
		.map((system) => text(system.id))
		.filter((id) => /^[\w-]{1,64}$/.test(id));
	if (!ids.length) return empty();
	// An hour of every computer, up to the most PocketBase gives in one answer.
	const perPage = Math.min(
		500,
		Math.max(maxItems, ids.length * (networkHistoryMinutes + 1)),
	);
	const query = new URLSearchParams({
		perPage: String(perPage),
		sort: "-created",
		fields: "system,stats.b,stats.ns,stats.nr,created,type",
		filter: 'type="1m"',
	});
	try {
		const body = record(
			await request(
				`/api/collections/system_stats/records?${query}`,
				bearer(token),
			),
		);
		if (!Array.isArray(body.items)) throw new Error("Invalid Beszel response");
		const entries = body.items.slice(0, perPage).map(record);
		const latest = new Map<string, BeszelNetworkRate>();
		const newest = new Map<string, number>();
		for (const entry of entries) {
			const id = text(entry.system);
			if (!ids.includes(id) || text(entry.type) !== "1m") continue;
			const created = Date.parse(text(entry.created).replace(" ", "T"));
			if (!Number.isFinite(created)) continue;
			const newestAt = newest.get(id);
			if (newestAt !== undefined && newestAt >= created) continue;
			newest.set(id, created);
			latest.delete(id);
			const bandwidth = beszelBandwidth(entry);
			if (!bandwidth) continue;
			latest.set(id, {
				...bandwidth,
				at: new Date(created).toISOString(),
			});
		}

		const history = new Map<string, BeszelNetworkHistory>();
		const end = Math.max(...newest.values());
		if (!Number.isFinite(end)) return { latest, history };
		const endMinute = Math.floor(end / 60_000);
		const startMinute = endMinute - networkHistoryMinutes + 1;
		const series = new Map<
			string,
			{ upload: Uint8Array; download: Uint8Array; next: number }
		>();
		// Newest first, so each record knows the one that followed it.
		for (const entry of entries) {
			const id = text(entry.system);
			const created = Date.parse(text(entry.created).replace(" ", "T"));
			if (
				!ids.includes(id) ||
				text(entry.type) !== "1m" ||
				!Number.isFinite(created)
			)
				continue;
			const bandwidth = beszelBandwidth(entry);
			if (!bandwidth) continue;
			const values = series.get(id) ?? {
				upload: new Uint8Array(networkHistoryMinutes).fill(networkHistoryGap),
				download: new Uint8Array(networkHistoryMinutes).fill(networkHistoryGap),
				next: end,
			};
			const minute = Math.floor(created / 60_000);
			// Records drift over a minute's edge: one holds until the next, never over a real gap.
			const last =
				values.next - created <= 90_000
					? Math.floor(values.next / 60_000)
					: minute;
			for (let at = Math.max(minute, startMinute); at <= last; at++) {
				const index = at - startMinute;
				if (values.upload[index] !== networkHistoryGap) continue;
				values.upload[index] = encodeNetworkRate(bandwidth.upload);
				values.download[index] = encodeNetworkRate(bandwidth.download);
			}
			values.next = created;
			series.set(id, values);
		}
		const at = new Date(endMinute * 60_000).toISOString();
		for (const [id, values] of series) {
			if (values.upload.every((value) => value === networkHistoryGap)) continue;
			history.set(id, {
				upload: encodeNetworkHistory(values.upload),
				download: encodeNetworkHistory(values.download),
				at,
			});
		}
		return { latest, history };
	} catch {
		return empty();
	}
}

/**
 * Beszel REST API (beszel.dev/guide/rest-api, PocketBase):
 * POST /api/collections/users/auth-with-password (least-privilege readonly user),
 * then GET /api/collections/systems/records with Authorization: Bearer <token>.
 * In Beszel system.Info (internal/entities/system/system.go), `t` is CPU threads and `dt` is DashboardTemp.
 * Beszel v0.21.2 system.Stats uses `b` for [sent, received] bytes/second; its network chart
 * falls back to legacy `ns`/`nr` MiB/second. See agent/network.go and system/charts/network-charts.tsx.
 */
async function beszel(
	identity: string | undefined,
	token: string | undefined,
	request: ProviderRequest,
) {
	const email = need(identity, "Email");
	const password = need(token, "Password");
	const authFailed =
		"Beszel refused the sign-in. Check the email and password of your read-only Beszel user, then save them here.";
	const wrongAddress =
		"This address does not answer like Beszel. Save the address and port of your Beszel hub, without a path.";
	const auth = record(
		await request(
			"/api/collections/users/auth-with-password",
			json({ identity: email, password }),
		).catch(
			explained({
				"HTTP 400": authFailed,
				"HTTP 401": authFailed,
				"HTTP 403": authFailed,
				"HTTP 404": wrongAddress,
			}),
		),
	);
	const authToken = text(auth.token);
	if (!authToken) {
		throw new Error(
			"Beszel did not issue a token. Check the email and password of your read-only Beszel user.",
		);
	}
	const body = record(
		await request(
			`/api/collections/systems/records?perPage=${maxItems}&fields=id,name,host,port,status,info`,
			bearer(authToken),
		).catch(
			explained({
				"HTTP 401": authFailed,
				"HTTP 403":
					"Beszel refused access to systems. Share the monitored systems with your read-only Beszel user.",
				"HTTP 404": wrongAddress,
			}),
		),
	);
	if (
		!Array.isArray(body.items) ||
		(typeof body.totalPages === "number" &&
			(!Number.isInteger(body.totalPages) || body.totalPages < 0))
	) {
		throw new Error("Invalid Beszel response");
	}
	const rawSystems = body.items.map(record);
	const networkRates = await beszelNetworkRates(rawSystems, request, authToken);
	const systems = rawSystems.map((system, index): ReadingItem => {
		const id = text(system.id);
		const host = text(system.host).trim();
		const name = (
			text(system.name).trim() ||
			host ||
			`System ${index + 1}`
		).slice(0, nameMax);
		const info = record(system.info);
		const cpu = finiteIn(info.cpu, 0, 100);
		const memory = finiteIn(info.mp, 0, 100);
		const disk = finiteIn(info.dp, 0, 100);
		// Beszel system.Info.DashboardTemp (`dt`): 0 or absent means no temperature sensor reported.
		// Never read `info.t`, which is CPU thread count (`Threads`).
		const temperature =
			typeof info.dt === "number" && info.dt > 0
				? finiteIn(info.dt, 1, 150)
				: undefined;
		const agent = text(info.v).trim();
		const detail = [
			host,
			cpu !== undefined ? `CPU ${cpu}%` : "",
			memory !== undefined ? `Mem ${memory}%` : "",
			disk !== undefined ? `Disk ${disk}%` : "",
			temperature !== undefined ? `${temperature}°C` : "",
		]
			.filter(Boolean)
			.join(" · ")
			.slice(0, 240);
		const network = networkRates.latest.get(id);
		const history = networkRates.history.get(id);
		const labels: Record<string, string> = {
			...(host && { host: host.slice(0, labelMax) }),
			...(cpu !== undefined && { cpu: `${cpu}%` }),
			...(memory !== undefined && { memory: `${memory}%` }),
			...(disk !== undefined && { disk: `${disk}%` }),
			...(temperature !== undefined && {
				temperature: `${temperature}°C`,
			}),
			...(agent && { agent: agent.slice(0, labelMax) }),
			...(network && {
				networkUploadBytesPerSecond: String(network.upload),
				networkDownloadBytesPerSecond: String(network.download),
				networkAt: network.at,
			}),
			...(history && {
				networkUploadHistory: history.upload,
				networkDownloadHistory: history.download,
				networkHistoryAt: history.at,
			}),
		};
		return {
			id: boundedId(`system:${id || name}`),
			name,
			kind: "device",
			status: beszelStatuses[text(system.status).toLowerCase()] ?? "unknown",
			...(detail && { detail }),
			...(Object.keys(labels).length > 0 && { labels }),
		};
	});
	const incomplete =
		body.items.length > maxItems ||
		(typeof body.totalPages === "number" && body.totalPages > 1);
	return clip([
		...(incomplete
			? [
					{
						id: "beszel:status",
						name: "System inventory",
						kind: "service",
						status: "Partial",
						detail: `More than ${maxItems} Beszel systems reported; list is incomplete`,
						labels: { truncated: "true" },
					} satisfies ReadingItem,
				]
			: []),
		...systems,
	]);
}

/**
 * OPNsense: GET /api/diagnostics/interface/get_arp, the devices heard from in the last minutes. A user with only
 * the privilege "Diagnostics: ARP Table" may read it. The DHCP lease lists are not read: the privilege for those
 * can also change the DHCP server.
 */
async function opnsense(
	key: string | undefined,
	secret: string | undefined,
	request: ProviderRequest,
	onDevices: OnDevices,
): Promise<ReadingItem[]> {
	const auth = basic(need(key, "API key"), need(secret, "API secret"));
	const path = "/api/diagnostics/interface/get_arp";
	const table = await request(path, auth).catch(
		explained({
			"HTTP 401": "OPNsense refused the API key or secret",
			"HTTP 403":
				'This key may not read the device list. In OPNsense, give its user the privilege "Diagnostics: ARP Table".',
		}),
	);
	if (!Array.isArray(table)) throw new Error("Invalid OPNsense response");
	const at = new Date().toISOString();
	await handDevices(onDevices, async () => {
		// Asked again with names, which OPNsense looks up one by one: slow or refused, the plain list stays.
		const named = await request(`${path}?resolve=yes`, auth).catch(() => table);
		return (Array.isArray(named) ? named : table)
			.map(record)
			.flatMap((entry) =>
				// A permanent entry is typed in or OPNsense's own: it says nothing about who is here. A public
				// address is the internet provider's.
				entry.expired === true ||
				entry.permanent === true ||
				!isPrivateIpv4(text(entry.ip))
					? []
					: seenDevice(
							entry.mac,
							[{ ip: text(entry.ip), name: text(entry.hostname), at }],
							text(entry.manufacturer),
						),
			);
	});
	return [
		{
			id: "opnsense:status",
			name: "OPNsense",
			kind: "service",
			status: "Ready",
		},
	];
}

/**
 * A name somebody typed, such as "Living room TV", written like a host name: only those are fit for a record.
 */
export const asHostName = (name: string): string =>
	name
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.replace(/[^a-z0-9.-]+/gi, "-")
		.replace(/^[.-]+|[.-]+$/g, "");

/** Sites whose devices are read in one check, and pages of 200 clients per site. */
const maxUnifiSites = 5;
const unifiPages = 2;

/**
 * UniFi Network's own API, read with GET only: sites, connected clients and UniFi's own devices. A UniFi OS
 * console serves it under /proxy/network; a controller without UniFi OS is asked at the root.
 */
async function unifi(
	key: string | undefined,
	request: ProviderRequest,
	onDevices: OnDevices,
): Promise<ReadingItem[]> {
	const auth = { headers: { "X-API-KEY": need(key, "API key") } };
	const refused = {
		"HTTP 401": "UniFi refused the API key",
		"HTTP 403": "UniFi refused the API key",
	};
	const sitesAt = (base: string) =>
		request(`${base}/v1/sites?offset=0&limit=200`, auth);
	let base = "/proxy/network/integration";
	const answer = record(
		await sitesAt(base)
			.catch((error: unknown) => {
				if (
					!(error instanceof ProviderError) ||
					!/HTTP 404$|redirect rejected$/.test(error.message)
				)
					throw error;
				base = "/integration";
				return sitesAt(base);
			})
			.catch(
				explained({
					...refused,
					"HTTP 404":
						"UniFi Network's API was not found here. Use the address of your UniFi console and update UniFi Network.",
				}),
			),
	);
	if (!Array.isArray(answer.data)) throw new Error("Invalid UniFi response");
	const sites = answer.data
		.map(record)
		.filter(({ id }) => /^[\w-]{1,64}$/.test(text(id)));
	const at = new Date().toISOString();
	const rows = async (path: string, pages: number) => {
		const all: Record<string, unknown>[] = [];
		for (let page = 0; page < pages; page += 1) {
			const body = record(
				await request(
					`${base}/v1/sites/${path}?offset=${all.length}&limit=200`,
					auth,
				).catch(explained(refused)),
			);
			const data = list(body.data).map(record);
			all.push(...data);
			if (!data.length || all.length >= Number(body.totalCount)) break;
		}
		return all;
	};
	// Unlike elsewhere the devices are the point here, so a list that is refused fails the check.
	if (onDevices) {
		const seen: SeenDevice[] = [];
		const network = (ip: string) => ip.slice(0, ip.lastIndexOf("."));
		const toDevice = (row: Record<string, unknown>, maker?: string) =>
			seenDevice(
				row.macAddress,
				[{ ip: text(row.ipAddress), name: asHostName(text(row.name)), at }],
				maker,
			);
		for (const { id } of sites.slice(0, maxUnifiSites)) {
			const own = await rows(`${text(id)}/devices`, 1);
			// Someone connected through a VPN is not at this address on the network.
			const clients = (await rows(`${text(id)}/clients`, unifiPages)).filter(
				({ type, ipAddress }) =>
					type !== "VPN" &&
					type !== "TELEPORT" &&
					isPrivateIpv4(text(ipAddress)),
			);
			// A gateway can be listed at its internet address, which would hide where it is at home. Behind
			// another router that is private too, so equipment counts only in a network with clients.
			const home = new Set(clients.map((row) => network(text(row.ipAddress))));
			seen.push(
				...own
					.filter(
						({ state, ipAddress }) =>
							state === "ONLINE" && home.has(network(text(ipAddress))),
					)
					.flatMap((row) => toDevice(row, "Ubiquiti")),
				...clients.flatMap((row) => toDevice(row)),
			);
		}
		onDevices(seen.slice(0, maxSeenDevices));
	}
	return clip(
		sites.map(({ id, name }) => ({
			id: `unifi:site:${text(id)}`,
			name: text(name).slice(0, nameMax) || "UniFi site",
			kind: "service",
			status: "Ready",
		})),
	);
}

/** Read-only status for the network and compute connections an admin configured. */
export const readInfra: ProviderReader = async (
	config,
	request,
	onDevices,
	onVitals,
	onBackups,
) => {
	switch (config.driver) {
		case "technitium":
			return technitium(config.token, request, onDevices);
		case "pihole":
			return pihole(config.token, request, onDevices);
		case "adguard":
			return adguard(config.identity, config.token, request, onDevices);
		case "npm":
			return npm(config.identity, config.token, request);
		case "caddy":
			return caddy(request);
		case "traefik":
			return traefik(config.identity, config.token, request);
		case "tailscale":
			return tailscale(config.token, request, Date.now());
		case "docker":
			return docker(config.token, request, onVitals);
		case "beszel":
			return beszel(config.identity, config.token, request);
		case "unifi":
			return unifi(config.token, request, onDevices);
		case "opnsense":
			return opnsense(config.identity, config.token, request, onDevices);
		case "synology":
		case "ugreen":
			return readNas(config, request, onDevices, onVitals, onBackups);
		default:
			throw new Error("Unsupported infrastructure driver");
	}
};

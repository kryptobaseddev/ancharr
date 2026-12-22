import { readNas } from "./nas.server";
import type { ProviderReader, ProviderRequest } from "./provider-fetch.server";
import type { ReadingItem } from "./providers";

// Bound every reading so a large tailnet or zone list cannot flood the hub UI.
const maxItems = 200;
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

function need(value: string | undefined, what: string): string {
	if (!value) throw new Error(`${what} is not configured`);
	return value;
}

/** Technitium: GET /api/zones/list (Zones: View), Authorization: Bearer <API token>. */
async function technitium(token: string | undefined, request: ProviderRequest) {
	const data = record(
		await request("/api/zones/list", bearer(need(token, "API token"))),
	);
	if (data.status !== "ok") throw new Error("Technitium refused the request");
	return clip(
		list(record(data.response).zones)
			.map(record)
			.filter((zone) => !zone.internal)
			.map((zone): ReadingItem => {
				const name = text(zone.name) || ".";
				return {
					id: `zone:${name}`,
					name,
					kind: "dns",
					status: zone.disabled
						? "disabled"
						: zone.isExpired
							? "expired"
							: zone.syncFailed
								? "sync failed"
								: "active",
					detail: [text(zone.type), text(zone.dnssecStatus)]
						.filter(Boolean)
						.join(" · "),
				};
			}),
	);
}

/** Pi-hole v6: POST /api/auth, GET /api/config/dns/{hosts,cnameRecords}, DELETE /api/auth. */
async function pihole(password: string | undefined, request: ProviderRequest) {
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
	return clip(
		list(await request("/api/nginx/proxy-hosts", bearer(token)))
			.map(record)
			.map((host): ReadingItem => {
				const domains = list(host.domain_names).map(text).filter(Boolean);
				return {
					id: `proxy:${String(host.id)}`,
					name: domains.join(", ") || `Proxy host ${String(host.id)}`,
					kind: "route",
					status: !host.enabled
						? "disabled"
						: record(host.meta).nginx_online === false
							? "error"
							: "online",
					detail: `${text(host.forward_scheme) || "http"}://${text(host.forward_host)}:${String(host.forward_port)}`,
					labels: { tls: Number(host.certificate_id) > 0 ? "on" : "off" },
				};
			}),
	);
}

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
			items.push({
				id: `route:${server}:${index}`,
				name: hosts.join(", ") || `${server} route ${index + 1}`,
				kind: "route",
				status: "configured",
				detail: listen,
				labels: { server },
			});
		});
	}
	return clip(items);
}

/** Tailscale: GET /api/v2/tailnet/-/devices (devices:core:read). Never calls a device write. */
async function tailscale(
	token: string | undefined,
	request: ProviderRequest,
	now: number,
) {
	const body = record(
		await request(
			"/api/v2/tailnet/-/devices",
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

/** Docker connector (read-only socket proxy): GET /containers/json?all=1. */
async function docker(token: string | undefined, request: ProviderRequest) {
	return clip(
		list(await request("/containers/json?all=1", bearer(token)))
			.map(record)
			.map((container): ReadingItem => {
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
				return {
					id: `container:${text(container.Id).slice(0, 12)}`,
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
					},
				};
			}),
	);
}

/** Read-only status for the network and compute connections an admin configured. */
export const readInfra: ProviderReader = async (config, request) => {
	switch (config.driver) {
		case "technitium":
			return technitium(config.token, request);
		case "pihole":
			return pihole(config.token, request);
		case "npm":
			return npm(config.identity, config.token, request);
		case "caddy":
			return caddy(request);
		case "tailscale":
			return tailscale(config.token, request, Date.now());
		case "docker":
			return docker(config.token, request);
		case "synology":
		case "ugreen":
			return readNas(config, request);
		default:
			throw new Error("Unsupported infrastructure driver");
	}
};

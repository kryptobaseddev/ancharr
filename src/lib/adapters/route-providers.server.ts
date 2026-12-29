import { createHash, randomBytes } from "node:crypto";
import type { OriginPin } from "./named-origin";
import { connectionOrigin } from "./pinned-fetch.server";
import {
	createProviderRequest,
	type ProviderConfig,
	ProviderError,
	type ProviderRequest,
	validateProviderOrigin,
} from "./provider-fetch.server";

/** One approved private route: an exact Technitium A record and, optionally, one NPM proxy host or one Caddy route. */
export interface RouteSpec {
	zone: string;
	fqdn: string;
	recordIp: string;
	upstream: { ip: string; port: number; scheme: "http" | "https" };
	dns: ProviderConfig;
	proxy?: {
		config: ProviderConfig;
		accessListId: number;
		certificateId: number;
	};
	/** Instead of `proxy`: the owner's own Caddy admin endpoint, HTTPS with a bearer token. */
	caddy?: {
		config: ProviderConfig;
		/**
		 * The origin of the saved, read-only connection the owner declared this endpoint for. It is
		 * read as a cross-check that can only refuse, and never gets the key. Nothing read from two
		 * addresses proves that they reach one Caddy: the endpoint is where a route is read and
		 * written because the owner says so.
		 */
		saved: string;
		/** Discovery's address and certificate binding for a saved connection named by DNS. */
		pin?: OriginPin;
		/** Asked right before the write: why this endpoint may no longer be contacted, if so. */
		refused?: () => string | null;
	};
}

/** Secret-free summary of the remote state a route would touch. */
export interface RouteInspection {
	dns: "create" | "matching" | "conflict";
	proxy: "off" | "create" | "matching" | "conflict";
	reason?: string;
	fingerprint: string;
}

type Step = (name: string, status: string, resourceId?: string) => void;
type Outcome = {
	status: "succeeded" | "failed" | "unverified";
	guidance: string;
};
type Part<S extends string> = { state: S; reason?: string; snapshot: unknown };
type ProxyPart = Part<RouteInspection["proxy"]> & {
	hostId?: number;
	/** Caddy: the server a route goes to, and the Etag of the apps as read. */
	server?: string;
	etag?: string;
	/** Caddy: the id of the route that is there, which each attempt makes anew. */
	routeId?: string;
	/** Caddy: the saved connection does not show what the endpoint shows. */
	split?: true;
};

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string =>
	typeof value === "string" ? value : "";
const lower = (value: unknown): string => text(value).trim().toLowerCase();
/** Fail closed: a malformed provider answer is never read as "nothing there". */
function strictList(value: unknown, what: string): unknown[] {
	if (!Array.isArray(value))
		throw new ProviderError(502, `${what} response was malformed`);
	return value;
}
const malformed = (what: string) =>
	new ProviderError(502, `${what} response was malformed`);
/** Credentials travel only in the Authorization header, never in a URL or form body. */
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Deterministic JSON so the fingerprint only changes when relevant state changes. */
function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
function hostname(value: unknown, what: string): string {
	const name = text(value);
	if (
		!name ||
		name.length > 253 ||
		name !== name.toLowerCase() ||
		!name.split(".").every((label) => LABEL.test(label))
	)
		throw new ProviderError(
			400,
			`${what} must be a lowercase DNS name without wildcards`,
		);
	return name;
}

/** Reuses the transport's RFC 1918 rule; the input must already be canonical dotted IPv4. */
function privateIp(value: unknown, what: string): string {
	const ip = text(value);
	let origin = "";
	try {
		origin = validateProviderOrigin("technitium", `http://${ip}`);
	} catch {
		// uniform error below
	}
	if (origin !== `http://${ip}`)
		throw new ProviderError(
			400,
			`${what} must be a private RFC 1918 IPv4 address`,
		);
	return ip;
}

function positiveId(value: unknown, what: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 1)
		throw new ProviderError(400, `${what} must be an existing positive id`);
	return value as number;
}

function validate(spec: RouteSpec) {
	const zone = hostname(spec.zone, "Zone");
	const fqdn = hostname(spec.fqdn, "Hostname");
	if (!fqdn.endsWith(`.${zone}`))
		throw new ProviderError(400, "Hostname must be inside the zone");
	privateIp(spec.recordIp, "DNS record address");
	privateIp(spec.upstream?.ip, "Upstream address");
	const { port, scheme } = spec.upstream;
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new ProviderError(400, "Upstream port must be 1-65535");
	if (scheme !== "http" && scheme !== "https")
		throw new ProviderError(400, "Upstream scheme must be http or https");
	if (spec.dns?.driver !== "technitium" || !spec.dns.token)
		throw new ProviderError(
			400,
			"DNS must be a Technitium connection with an API token",
		);
	const dnsOrigin = validateProviderOrigin("technitium", spec.dns.baseUrl);
	let proxyOrigin: string | undefined;
	if (spec.proxy) {
		const { config } = spec.proxy;
		if (config?.driver !== "npm" || !config.identity || !config.token)
			throw new ProviderError(
				400,
				"Proxy must be an NGINX Proxy Manager connection with credentials",
			);
		proxyOrigin = validateProviderOrigin("npm", config.baseUrl);
		positiveId(spec.proxy.accessListId, "Access list");
		positiveId(spec.proxy.certificateId, "Certificate");
	}
	let caddyOrigin: string | undefined;
	if (spec.caddy) {
		const { config } = spec.caddy;
		if (spec.proxy || config?.driver !== "caddy" || !config.token)
			throw new ProviderError(
				400,
				"Proxy must be one Caddy admin endpoint with a token",
			);
		caddyOrigin = validateProviderOrigin("caddy", config.baseUrl);
		// The token and the route travel only where the certificate was checked.
		if (!caddyOrigin.startsWith("https://"))
			throw new ProviderError(400, "Caddy admin endpoint must use HTTPS");
		const savedOrigin = connectionOrigin(
			"caddy",
			text(spec.caddy.saved),
			spec.caddy.pin,
		);
		if (savedOrigin === caddyOrigin)
			throw new ProviderError(
				400,
				"The saved Caddy connection must be an origin of its own",
			);
		return { dnsOrigin, proxyOrigin, caddyOrigin, savedOrigin };
	}
	return { dnsOrigin, proxyOrigin, caddyOrigin, savedOrigin: undefined };
}

// ---------------------------------------------------------------- Technitium

/** DNSSEC records describe a set; they neither block nor satisfy the exact A check. */
const DNSSEC_TYPES = new Set(["RRSIG", "NSEC", "NSEC3", "NSEC3PARAM"]);
const DELEGATING_TYPES = new Set(["NS", "DNAME", "CNAME"]);

async function technitiumGet(
	request: ProviderRequest,
	token: string,
	params: Record<string, string>,
): Promise<Record<string, unknown>> {
	const body = record(
		await request(`/api/zones/records/get?${new URLSearchParams(params)}`, {
			headers: bearer(token),
		}),
	);
	if (body.status !== "ok")
		throw new ProviderError(502, "Technitium refused the request");
	return record(body.response);
}

/** Exact-name records only (listZone=false); wildcard answers are never substituted. */
async function readDns(
	spec: RouteSpec,
	request: ProviderRequest,
): Promise<Part<RouteInspection["dns"]>> {
	const token = spec.dns.token as string;
	const exact = (response: Record<string, unknown>, name: string) =>
		strictList(response.records, "Technitium records")
			.map((value) => {
				const item = record(value);
				if (
					typeof item.name !== "string" ||
					typeof item.type !== "string" ||
					(item.disabled !== undefined && typeof item.disabled !== "boolean") ||
					!item.rData ||
					typeof item.rData !== "object"
				)
					throw malformed("Technitium record");
				if (
					item.type === "A" &&
					typeof record(item.rData).ipAddress !== "string"
				)
					throw malformed("Technitium A record");
				return item;
			})
			.filter(
				(item) =>
					lower(item.name) === name && !DNSSEC_TYPES.has(text(item.type)),
			)
			.map((item) => ({
				type: text(item.type),
				disabled: item.disabled === true,
				rData: record(item.rData),
			}))
			.sort((a, b) => stable(a).localeCompare(stable(b)));

	const at = await technitiumGet(request, token, {
		domain: spec.fqdn,
		zone: spec.zone,
		listZone: "false",
	});
	const zoneInfo = record(at.zone);
	const zone = {
		name: lower(zoneInfo.name),
		type: text(zoneInfo.type),
		disabled: zoneInfo.disabled === true,
		internal: zoneInfo.internal === true,
	};
	const records = exact(at, spec.fqdn);
	const parents: { name: string; records: ReturnType<typeof exact> }[] = [];
	const labels = spec.fqdn.slice(0, -(spec.zone.length + 1)).split(".");
	for (let i = 1; i < labels.length; i++) {
		const name = `${labels.slice(i).join(".")}.${spec.zone}`;
		const response = await technitiumGet(request, token, {
			domain: name,
			zone: spec.zone,
			listZone: "false",
		});
		parents.push({ name, records: exact(response, name) });
	}
	const snapshot = { zone, records, parents };
	const conflict = (reason: string) => ({
		state: "conflict" as const,
		reason,
		snapshot,
	});

	if (zone.name !== spec.zone)
		return conflict(`Technitium zone ${spec.zone} was not found`);
	if (zone.type !== "Primary" || zone.internal)
		return conflict(`Technitium zone ${spec.zone} is not a primary zone`);
	if (zone.disabled)
		return conflict(`Technitium zone ${spec.zone} is disabled`);
	const delegated = parents.find((parent) =>
		parent.records.some((item) => DELEGATING_TYPES.has(item.type)),
	);
	if (delegated)
		return conflict(
			`${delegated.name} is delegated or aliased, so ${spec.fqdn} cannot be added here`,
		);
	if (records.length === 0) return { state: "create", snapshot };
	const [only] = records;
	if (
		records.length === 1 &&
		only.type === "A" &&
		!only.disabled &&
		text(only.rData.ipAddress) === spec.recordIp
	)
		return { state: "matching", snapshot };
	return conflict(
		`${spec.fqdn} already has DNS records (${records.map((item) => item.type).join(", ")}); nothing will be overwritten`,
	);
}

// ------------------------------------------------------- NGINX Proxy Manager

const escapeRegex = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** nginx server_name semantics: exact, "*." or "." prefix (any depth), other "*", or regex. */
function serverNameCovers(pattern: unknown, fqdn: string): boolean {
	const name = lower(pattern).replace(/\.$/, "");
	if (!name) return false;
	if (name.startsWith("~")) return true; // a regex name cannot be proven disjoint
	if (name.startsWith("."))
		return fqdn === name.slice(1) || fqdn.endsWith(name);
	if (!name.includes("*")) return name === fqdn;
	return new RegExp(`^${name.split("*").map(escapeRegex).join(".*")}$`).test(
		fqdn,
	);
}

/** TLS name matching: exact, or a wildcard covering exactly one leftmost label. */
function certificateCovers(pattern: unknown, fqdn: string): boolean {
	const name = lower(pattern);
	if (name === fqdn) return true;
	if (!name.startsWith("*.") || !fqdn.endsWith(name.slice(1))) return false;
	const label = fqdn.slice(0, fqdn.length - name.length + 1);
	return label.length > 0 && !label.includes(".");
}

const RFC1918: [number, number][] = [
	[0x0a000000, 8],
	[0xac100000, 12],
	[0xc0a80000, 16],
];
/** True only when the whole client range lies inside one RFC 1918 block (IPv4 only). */
function lanOnly(address: unknown): boolean {
	const match =
		/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(
			text(address).trim(),
		);
	if (!match) return false;
	const octets = match.slice(1, 5).map(Number);
	const prefix = match[5] === undefined ? 32 : Number(match[5]);
	if (
		octets.some((octet, i) => octet > 255 || String(octet) !== match[i + 1]) ||
		prefix > 32 ||
		(match[5] !== undefined && String(prefix) !== match[5])
	)
		return false;
	const ip =
		((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>>
		0;
	return RFC1918.some(
		([base, bits]) =>
			prefix >= bits && (ip & (~0 << (32 - bits))) >>> 0 === base,
	);
}

const isNotFound = (error: unknown) =>
	error instanceof ProviderError && error.message.endsWith("HTTP 404");

interface NpmSession {
	read: (path: string) => Promise<unknown>;
	create: (body: unknown) => Promise<unknown>;
}

/** POST /api/tokens once per session; reads use a GET-only transport, the create a POST-only one. */
function npmSession(
	config: ProviderConfig,
	origin: string,
	fetchImpl?: typeof fetch,
): NpmSession {
	const post = createProviderRequest(origin, {
		fetchImpl,
		allowedMethods: ["POST"],
	});
	const get = createProviderRequest(origin, {
		fetchImpl,
		allowedMethods: ["GET"],
	});
	let token: Promise<string> | undefined;
	const session = () => {
		token ??= post("/api/tokens", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ identity: config.identity, secret: config.token }),
		}).then((body) => {
			const value = text(record(body).token);
			if (!value)
				throw new ProviderError(
					502,
					"NGINX Proxy Manager did not issue a token (2FA accounts are not supported)",
				);
			return value;
		});
		return token;
	};
	return {
		read: async (path) => get(path, { headers: bearer(await session()) }),
		create: async (body) =>
			post("/api/nginx/proxy-hosts", {
				method: "POST",
				headers: {
					...bearer(await session()),
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			}),
	};
}

/** Every NPM host type whose server_name could already answer for the FQDN. */
const HOST_LISTS = [
	["proxy host", "/api/nginx/proxy-hosts"],
	["redirection host", "/api/nginx/redirection-hosts"],
	["404 host", "/api/nginx/dead-hosts"],
] as const;

async function readProxy(
	spec: RouteSpec,
	npm: NpmSession,
	now: number,
): Promise<ProxyPart> {
	const proxy = spec.proxy;
	if (!proxy) return { state: "off", snapshot: null };
	const users: Record<string, unknown>[] = [];
	for (const [kind, path] of HOST_LISTS) {
		for (const value of strictList(await npm.read(path), `NPM ${kind} list`)) {
			const host = record(value);
			const names = strictList(host.domain_names, `NPM ${kind}`);
			if (
				!Number.isSafeInteger(host.id) ||
				names.length === 0 ||
				!names.every((name) => typeof name === "string")
			)
				throw malformed(`NPM ${kind}`);
			if (!names.some((name) => serverNameCovers(name, spec.fqdn))) continue;
			const advanced = text(host.advanced_config);
			users.push({
				kind,
				id: host.id,
				domain_names: list(host.domain_names).map(lower).sort(),
				forward_scheme: host.forward_scheme,
				forward_host: host.forward_host,
				forward_port: host.forward_port,
				certificate_id: host.certificate_id,
				access_list_id: host.access_list_id,
				ssl_forced: host.ssl_forced,
				enabled: host.enabled,
				locations: list(host.locations).length,
				advanced: createHash("sha256").update(advanced).digest("hex"),
				advancedEmpty: advanced.trim() === "",
				nginx_online: record(host.meta).nginx_online,
			});
		}
	}

	// NPM list order is not semantic; sort so the fingerprint only tracks content.
	users.sort((a, b) =>
		stable([a.kind, a.id]).localeCompare(stable([b.kind, b.id])),
	);
	let certificate: Record<string, unknown> | undefined;
	let accessList: Record<string, unknown> | undefined;
	try {
		certificate = record(
			await npm.read(`/api/nginx/certificates/${proxy.certificateId}`),
		);
	} catch (error) {
		if (!isNotFound(error)) throw error;
	}
	try {
		accessList = record(
			await npm.read(
				`/api/nginx/access-lists/${proxy.accessListId}?expand=clients,items`,
			),
		);
	} catch (error) {
		if (!isNotFound(error)) throw error;
	}
	const cert = certificate && {
		id: certificate.id,
		domain_names: list(certificate.domain_names).map(lower).sort(),
		expires_on: text(certificate.expires_on),
	};
	const rawClients = accessList?.clients;
	const wellFormed =
		!!accessList &&
		Array.isArray(rawClients) &&
		Array.isArray(accessList.items) &&
		typeof accessList.satisfy_any === "boolean" &&
		rawClients.every(
			(client) =>
				typeof record(client).directive === "string" &&
				typeof record(client).address === "string",
		);
	const clients = list(rawClients)
		.map(record)
		.map((client) => ({
			directive: lower(client.directive),
			address: lower(client.address),
		}));
	const acl = accessList && {
		id: accessList.id,
		satisfy_any: accessList.satisfy_any,
		items: Array.isArray(accessList.items) ? accessList.items.length : null,
		clients,
		wellFormed,
	};
	const snapshot = {
		users,
		certificate: cert ?? null,
		accessList: acl ?? null,
	};
	const conflict = (reason: string): ProxyPart => ({
		state: "conflict",
		reason,
		snapshot,
	});

	if (!cert || cert.id !== proxy.certificateId)
		return conflict(
			`Certificate #${proxy.certificateId} was not found; certificates are never issued automatically`,
		);
	if (!cert.domain_names.some((name) => certificateCovers(name, spec.fqdn)))
		return conflict(
			`Certificate #${proxy.certificateId} does not cover ${spec.fqdn}`,
		);
	const expires = Date.parse(cert.expires_on);
	if (!Number.isFinite(expires) || expires <= now)
		return conflict(
			`Certificate #${proxy.certificateId} is expired or has no expiry date`,
		);
	if (!acl || acl.id !== proxy.accessListId)
		return conflict(`Access list #${proxy.accessListId} was not found`);
	// NPM appends deny all to every nonempty client list in templates/_access.conf.
	const allows = clients.filter((client) => client.directive === "allow");
	if (
		!acl.wellFormed ||
		acl.items === null ||
		allows.length === 0 ||
		!allows.every((client) => lanOnly(client.address)) ||
		clients.some(
			(client) =>
				client.directive !== "allow" &&
				(client.directive !== "deny" || client.address !== "all"),
		) ||
		(acl.items > 0 && acl.satisfy_any !== false)
	)
		return conflict(
			`Access list #${proxy.accessListId} is not strictly LAN-only (RFC 1918 allow rules, no password-or-IP bypass)`,
		);

	if (users.length === 0) return { state: "create", snapshot };
	const [host] = users;
	if (
		users.length === 1 &&
		host.kind === "proxy host" &&
		stable(host.domain_names) === stable([spec.fqdn]) &&
		host.forward_scheme === spec.upstream.scheme &&
		host.forward_host === spec.upstream.ip &&
		host.forward_port === spec.upstream.port &&
		host.certificate_id === proxy.certificateId &&
		host.access_list_id === proxy.accessListId &&
		host.ssl_forced === true &&
		host.enabled === true &&
		host.locations === 0 &&
		host.advancedEmpty === true &&
		host.nginx_online === true
	)
		return { state: "matching", snapshot, hostId: Number(host.id) };
	return conflict(
		`${spec.fqdn} is already served by NGINX Proxy Manager ${users.map((user) => `${String(user.kind)} #${String(user.id)}`).join(", ")}; nothing will be overwritten`,
	);
}

// --------------------------------------------------------------------- Caddy

const CADDY_APPS = "/config/apps";
const LAN_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
/** Caddy's own strong Etag for that path: the path and a hash of what it holds. */
const CADDY_ETAG = /^"\/config\/apps [0-9a-f]{1,64}"$/;
const CADDY_NAME = /^[\w-]{1,64}$/;
/** The id every attempt gives its route: random, so only that attempt's route carries it. */
const CADDY_ROUTE_ID = /^ancharr-route-[0-9a-f]{32}$/;

/**
 * The one route Ancharr adds. It takes every request for this exact name and ends it there:
 * private client addresses go to the one fixed upstream, every other client gets 403, and no
 * later route is reached.
 */
const caddyRoute = (spec: RouteSpec) => ({
	match: [{ host: [spec.fqdn] }],
	handle: [
		{
			handler: "subroute",
			routes: [
				{
					match: [{ remote_ip: { ranges: LAN_RANGES } }],
					handle: [
						{
							handler: "reverse_proxy",
							upstreams: [
								{ dial: `${spec.upstream.ip}:${spec.upstream.port}` },
							],
						},
					],
					terminal: true,
				},
				{
					handle: [{ handler: "static_response", status_code: 403 }],
					terminal: true,
				},
			],
		},
	],
	terminal: true,
});

/** Readable, but not something a route can safely be added to: reported as a conflict. */
class CaddyUnsupported extends Error {}
const unsupported = (reason: string): never => {
	throw new CaddyUnsupported(reason);
};

/** Fail closed: a part of Caddy's config that is not the documented shape is never read as empty. */
function plain(value: unknown, what: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw malformed(what);
	return value as Record<string, unknown>;
}
function strings(value: unknown, what: string): string[] {
	const items = strictList(value, what);
	if (!items.every((item) => typeof item === "string")) throw malformed(what);
	return items as string[];
}
/** A list that may be left out, and is a list when it is there. */
const optionalList = (value: unknown, what: string): unknown[] =>
	value === undefined ? [] : strictList(value, what);

/** Matchers that can name a host without a host list, so nothing shows which names they take. */
const OPAQUE_MATCHERS = [
	"expression",
	"header",
	"header_regexp",
	"not",
	"vars",
	"vars_regexp",
];

/**
 * Reads a route list strictly, with the routes nested in its handlers, and says whether a route
 * in it could answer for the name. gated: the list sits beneath a route that only other names
 * reach, so only its shape is read.
 */
function caddyRoutesName(
	routes: unknown,
	fqdn: string,
	gated: boolean,
	depth = 0,
): boolean {
	if (depth > 8) throw malformed("Caddy route nesting");
	let named = false;
	for (const value of strictList(routes, "Caddy routes")) {
		const route = plain(value, "Caddy route");
		const sets = optionalList(route.match, "Caddy matchers");
		let childGated = gated || sets.length > 0;
		if (!gated && sets.length === 0) named = true;
		for (const set of sets) {
			const matcher = plain(set, "Caddy matcher");
			const hosts =
				matcher.host === undefined
					? []
					: strings(matcher.host, "Caddy host matcher");
			if (gated) continue;
			if (OPAQUE_MATCHERS.some((key) => key in matcher))
				unsupported(
					"Caddy has a route whose matcher can name any host, so Ancharr cannot tell that the name is free",
				);
			if (
				hosts.length === 0 ||
				hosts.some((host) => caddyHostCovers(host, fqdn))
			) {
				named = true;
				childGated = false;
			}
		}
		if (caddyHandlersName(route.handle, fqdn, childGated, depth)) named = true;
	}
	return named;
}

/** A placeholder cannot be proven to be another name. */
const caddyHostCovers = (host: string, fqdn: string) =>
	host.includes("{") || serverNameCovers(host, fqdn);

function caddyHandlersName(
	handlers: unknown,
	fqdn: string,
	gated: boolean,
	depth: number,
): boolean {
	let named = false;
	for (const value of optionalList(handlers, "Caddy handlers")) {
		const handler = plain(value, "Caddy handler");
		if (typeof handler.handler !== "string") throw malformed("Caddy handler");
		if (handler.handler === "invoke")
			unsupported(
				"Caddy has a route that invokes a named route, which Ancharr does not follow",
			);
		// Whatever a handler holds, a "routes" in it is a route list.
		const walk = (inner: unknown) => {
			if (Array.isArray(inner)) for (const item of inner) walk(item);
			else if (inner && typeof inner === "object")
				for (const [key, item] of Object.entries(inner))
					if (key !== "routes") walk(item);
					else if (caddyRoutesName(item, fqdn, gated, depth + 1)) named = true;
		};
		walk(handler);
	}
	return named;
}

/** One listener address as Caddy writes it: [network/]host:port[-port]. Null for anything else. */
function caddyListener(address: string) {
	const match =
		/^(?:([a-z0-9]+)\/)?(\[[0-9a-f:.]*\]|[^\s:/[\]]*):(\d{1,5})(?:-(\d{1,5}))?$/i.exec(
			address,
		);
	if (!match) return null;
	const from = Number(match[3]);
	return {
		network: (match[1] ?? "tcp").toLowerCase(),
		host: match[2].toLowerCase(),
		from,
		to: match[4] === undefined ? from : Number(match[4]),
	};
}

/** Caddy's own rule for a policy subject: the name, or the name with its first labels as "*". */
function caddySubjectIs(subject: string, fqdn: string): boolean {
	const labels = fqdn.split(".");
	return (
		subject === fqdn ||
		labels.some(
			(_, i) =>
				[...labels.slice(0, i + 1).fill("*"), ...labels.slice(i + 1)].join(
					".",
				) === subject,
		)
	);
}

/**
 * Who would issue the name's certificate. Caddy applies the first policy whose subjects match,
 * and without one asks a public authority, which publishes the name. Only what decides this is
 * kept: a policy can hold the key of a DNS or certificate service.
 */
function caddyIssuer(apps: Record<string, unknown>, fqdn: string) {
	const tls = apps.tls == null ? {} : plain(apps.tls, "Caddy TLS app");
	const automation =
		tls.automation == null
			? {}
			: plain(tls.automation, "Caddy certificate automation");
	const policies =
		automation.policies == null
			? []
			: strictList(automation.policies, "Caddy certificate policies");
	for (const [index, value] of policies.entries()) {
		const policy = plain(value, "Caddy certificate policy");
		if ("subjects_raw" in policy)
			unsupported(
				"A Caddy certificate policy names its subjects in a way Ancharr cannot read",
			);
		const subjects = (
			policy.subjects === undefined
				? []
				: strings(policy.subjects, "Caddy certificate policy subjects")
		).map((subject) => subject.toLowerCase());
		if (
			subjects.length > 0 &&
			!subjects.some((subject) => caddySubjectIs(subject, fqdn))
		) {
			if (subjects.some((subject) => caddyHostCovers(subject, fqdn)))
				unsupported(
					`A Caddy certificate policy may or may not apply to ${fqdn}, so who issues its certificate cannot be told`,
				);
			continue;
		}
		const issuers = optionalList(
			policy.issuers,
			"Caddy certificate issuers",
		).map((issuer) => {
			const { module } = plain(issuer, "Caddy certificate issuer");
			if (typeof module !== "string")
				throw malformed("Caddy certificate issuer");
			return module;
		});
		for (const key of ["get_certificate", "managers"])
			if (optionalList(policy[key], "Caddy certificate managers").length > 0)
				unsupported(
					`Caddy fetches the certificate of ${fqdn} from a certificate manager, which Ancharr cannot check`,
				);
		return {
			policy: index,
			subjects,
			issuers,
			local:
				issuers.length > 0 && issuers.every((module) => module === "internal"),
		};
	}
	return null;
}

/** What a Caddy server on port 443 may not have: each makes the new route more than it says. */
const UNPROVABLE_SERVER_KEYS: Record<string, string> = {
	automatic_https: "changes how certificates are handled",
	errors: "has error routes that would also answer for the name",
	listener_wrappers: "takes client addresses from a listener wrapper",
	named_routes: "has named routes",
	packet_conn_wrappers: "rewrites packet connection peer addresses",
	tls_connection_policies: "has TLS connection policies Ancharr cannot inspect",
	trusted_proxies:
		"trusts proxies, so a client address is not the client's own",
};

/** The state of the route in Caddy's apps as read, from nothing but that one answer. */
function caddyState(
	spec: RouteSpec,
	apps: Record<string, unknown>,
	etag: string,
): ProxyPart {
	if (!CADDY_ETAG.test(etag))
		unsupported(
			"The Caddy admin endpoint returned no strong Etag for its apps, so a change cannot be bound to what was read",
		);
	const http = plain(apps.http, "Caddy HTTP app");
	if (http.http_port === 443) unsupported("Caddy's HTTP port must not be 443");
	if (http.https_port !== undefined && http.https_port !== 443)
		unsupported("Caddy's HTTPS port is not 443");
	const servers = plain(http.servers, "Caddy servers");
	const names = Object.keys(servers).sort();
	if (!names.every((name) => CADDY_NAME.test(name)))
		unsupported("Caddy has a server whose name Ancharr cannot address safely");

	const wanted = stable(caddyRoute(spec));
	const users: { server: string; own: boolean }[] = [];
	const https: string[] = [];
	let open = true;
	let routeId: string | undefined;
	for (const name of names) {
		const server = plain(servers[name], "Caddy server");
		const listeners = strings(server.listen, "Caddy listen list").map(
			(address) =>
				caddyListener(address) ??
				unsupported("Caddy has a listener address Ancharr cannot read"),
		);
		if (!listeners.some(({ from, to }) => from <= 443 && 443 <= to)) {
			// On another port the name may not be in use at all, on any route Caddy could run.
			const lists = [
				server.routes ?? [],
				...Object.values(
					server.named_routes === undefined
						? {}
						: plain(server.named_routes, "Caddy named routes"),
				).map((route) => [route]),
				...(server.errors === undefined
					? []
					: [plain(server.errors, "Caddy error routes").routes ?? []]),
			];
			if (
				lists
					.map((list) => caddyRoutesName(list, spec.fqdn, false))
					.some(Boolean)
			)
				users.push({ server: name, own: false });
			continue;
		}
		https.push(name);
		if (https.length > 1) continue;
		for (const [key, why] of Object.entries(UNPROVABLE_SERVER_KEYS))
			if (server[key] !== undefined)
				unsupported(
					`Caddy server ${name} ${why}, so a route limited to private addresses cannot be proven there`,
				);
		if (
			!listeners.every(
				({ network, host, from, to }) =>
					network === "tcp" &&
					from === 443 &&
					to === 443 &&
					["", "0.0.0.0", "[::]", spec.recordIp].includes(host),
			)
		)
			unsupported(
				`Caddy server ${name} must listen only on TCP port 443, on every address or on ${spec.recordIp}`,
			);
		if (server.routes === undefined)
			unsupported(`Caddy server ${name} has no route list to add to`);
		for (const value of strictList(server.routes, "Caddy routes")) {
			const route = plain(value, "Caddy route");
			const hosts = optionalList(route.match, "Caddy matchers").map((set) => {
				const { host } = plain(set, "Caddy matcher");
				return host === undefined ? [] : strings(host, "Caddy host matcher");
			});
			// Every way into a route must name its hosts, or the route answers every name.
			if (hosts.length === 0 || hosts.some((list) => list.length === 0))
				open = false;
			if (hosts.flat().some((host) => caddyHostCovers(host, spec.fqdn))) {
				const { "@id": id, ...rest } = route;
				const own =
					typeof id === "string" &&
					CADDY_ROUTE_ID.test(id) &&
					stable(rest) === wanted;
				if (own) routeId = id;
				users.push({ server: name, own });
			}
			// Beneath a route for other names nothing is reached by this one: only its shape is read.
			caddyHandlersName(route.handle, spec.fqdn, true, 0);
		}
	}
	const [server] = https;
	if (https.length !== 1)
		unsupported("Caddy must have exactly one server that listens on port 443");
	const issuer = caddyIssuer(apps, spec.fqdn);

	const snapshot = { server, open, users, issuer };
	const conflict = (reason: string): ProxyPart => ({
		state: "conflict",
		reason,
		snapshot,
	});
	// A route already there counts as this one only where a new one could be added safely too.
	if (!open)
		return conflict(
			`Caddy server ${server} has a route that answers every name, so a route for ${spec.fqdn} is not safe there`,
		);
	if (!issuer?.local)
		return conflict(
			`Caddy has no certificate policy that issues ${spec.fqdn} from its own local authority only; no certificate is requested from a public authority`,
		);
	if (users.length === 1 && users[0].own && users[0].server === server)
		return { state: "matching", snapshot, server, etag, routeId };
	if (users.length > 0)
		return conflict(
			`${spec.fqdn} is already served by Caddy (${[...new Set(users.map((user) => user.server))].join(", ")}); nothing will be overwritten`,
		);
	return { state: "create", snapshot, server, etag };
}

interface CaddySession {
	/** GET /config/apps, the one read: its Etag then covers the servers and the certificate policies. */
	read: (onHeaders: (headers: Headers) => void) => Promise<unknown>;
	/** The servers as the saved, read-only connection shows them. It is never sent the key. */
	shown: () => Promise<unknown>;
	append: (server: string, etag: string, route: unknown) => Promise<void>;
}

/**
 * Reads use a GET-only transport and the one write a POST-only one. The key goes out only after
 * the endpoint has answered a missing and a wrong key with 401 and a Bearer challenge, for the
 * read and for a change. An address that refuses everyone for another reason never sees it.
 * Then a change bound to a state Caddy is not in must come back as 412 from Caddy itself: the
 * key decides on changes too, and If-Match is passed on. The change asked for names a server
 * that does not exist, so nothing changes wherever it ends up.
 */
function caddySession(
	config: ProviderConfig,
	origin: string,
	saved: string,
	fetchImpl?: typeof fetch,
): CaddySession {
	const send = fetchImpl ?? fetch;
	const mirror = createProviderRequest(saved, {
		fetchImpl,
		allowedMethods: ["GET"],
	});
	const key = `Bearer ${config.token}`;
	const nowhere = `${CADDY_APPS}/http/servers/ancharr-probe-${randomBytes(8).toString("hex")}/routes`;
	const get = createProviderRequest(origin, {
		fetchImpl,
		allowedMethods: ["GET"],
	});
	const post = createProviderRequest(origin, {
		allowedMethods: ["POST"],
		// Caddy answers an accepted change with an empty body, which is not JSON.
		fetchImpl: async (input, init) => {
			const reply = await send(input, init);
			if (!reply.ok) return reply;
			await reply.body?.cancel();
			return new Response("null");
		},
	});
	const probe = async (method: "GET" | "POST", authorization?: string) => {
		let seen: { status: number; challenge: string } | undefined;
		await createProviderRequest(origin, {
			allowedMethods: [method],
			fetchImpl: async (input, init) => {
				const reply = await send(input, init);
				seen = {
					status: reply.status,
					challenge: reply.headers.get("www-authenticate") ?? "",
				};
				return reply;
			},
		})(method === "GET" ? CADDY_APPS : nowhere, {
			method,
			headers: {
				...(authorization && { Authorization: authorization }),
				...(method === "POST" && {
					"Content-Type": "application/json",
					"If-Match": `"${CADDY_APPS} ${"0".repeat(16)}"`,
				}),
			},
			body: method === "POST" ? "[]" : undefined,
		}).catch(() => undefined);
		return seen;
	};
	const prove = async () => {
		for (const method of ["GET", "POST"] as const)
			for (const authorization of [
				undefined,
				`Bearer ${randomBytes(32).toString("base64url")}`,
			]) {
				const seen = await probe(method, authorization);
				if (seen?.status !== 401 || !/^bearer\b/i.test(seen.challenge))
					throw new ProviderError(
						502,
						"Caddy admin endpoint must answer a missing or wrong key with HTTP 401 and a Bearer challenge, for reads and for changes",
					);
			}
		if ((await probe("POST", key))?.status !== 412)
			throw new ProviderError(
				502,
				"Caddy admin endpoint must pass If-Match on to Caddy, which refuses a change bound to another state with HTTP 412",
			);
	};
	let proven: Promise<void> | undefined;
	const authenticated = () => {
		proven ??= prove();
		return proven;
	};
	return {
		read: async (onHeaders) => {
			await authenticated();
			return get(CADDY_APPS, { headers: { Authorization: key }, onHeaders });
		},
		shown: () => mirror(`${CADDY_APPS}/http/servers`),
		// If-Match makes Caddy refuse the change unless its apps are exactly as last read.
		append: async (server, etag, route) => {
			await authenticated();
			await post(`${CADDY_APPS}/http/servers/${server}/routes`, {
				method: "POST",
				headers: {
					Authorization: key,
					"Content-Type": "application/json",
					"If-Match": etag,
				},
				body: JSON.stringify(route),
			});
		},
	};
}

function caddyHasRouteId(value: unknown, routeId: string, depth = 0): boolean {
	if (depth > 32) throw malformed("Caddy config nesting");
	if (Array.isArray(value))
		return value.some((item) => caddyHasRouteId(item, routeId, depth + 1));
	if (!value || typeof value !== "object") return false;
	const object = value as Record<string, unknown>;
	if (object["@id"] === routeId) return true;
	return Object.values(object).some((item) =>
		caddyHasRouteId(item, routeId, depth + 1),
	);
}

async function readCaddy(
	spec: RouteSpec,
	caddy: CaddySession,
	attemptId?: string,
): Promise<ProxyPart> {
	const refused = (reason: string, routeId?: string): ProxyPart => ({
		state: "conflict",
		reason,
		snapshot: { unsupported: reason },
		...(routeId && { routeId }),
	});
	if (spec.upstream.scheme !== "http")
		return refused("Caddy routes are supported for plain HTTP upstreams only");
	let etag = "";
	const apps = plain(
		await caddy.read((headers) => {
			etag = headers.get("etag") ?? "";
		}),
		"Caddy apps",
	);
	const routeId =
		attemptId && caddyHasRouteId(apps, attemptId) ? attemptId : undefined;
	const servers = plain(
		plain(apps.http, "Caddy HTTP app").servers,
		"Caddy servers",
	);
	// A cross-check that can only refuse. The endpoint alone decides and is written to: the owner
	// declared it for this saved connection, and no reading proves that both reach one Caddy.
	const shown = plain(
		await caddy.shown(),
		"Caddy servers of the saved connection",
	);
	if (stable(shown) !== stable(servers))
		return {
			...refused(
				"The Caddy admin endpoint does not show the same servers as the saved Caddy connection it was declared for",
				routeId,
			),
			split: true,
		};
	try {
		const state = caddyState(spec, apps, etag);
		return routeId ? { ...state, routeId } : state;
	} catch (error) {
		if (error instanceof CaddyUnsupported)
			return refused(error.message, routeId);
		throw error;
	}
}

// ----------------------------------------------------------------- Inspect

function connect(spec: RouteSpec, fetchImpl?: typeof fetch) {
	const origins = validate(spec);
	return {
		origins,
		dnsRead: createProviderRequest(origins.dnsOrigin, {
			fetchImpl,
			allowedMethods: ["GET"],
		}),
		dnsWrite: createProviderRequest(origins.dnsOrigin, {
			fetchImpl,
			allowedMethods: ["POST"],
		}),
		npm:
			spec.proxy && origins.proxyOrigin
				? npmSession(spec.proxy.config, origins.proxyOrigin, fetchImpl)
				: undefined,
		caddy:
			spec.caddy && origins.caddyOrigin && origins.savedOrigin
				? caddySession(
						spec.caddy.config,
						origins.caddyOrigin,
						origins.savedOrigin,
						fetchImpl,
					)
				: undefined,
	};
}
type Connection = ReturnType<typeof connect>;

async function observe(spec: RouteSpec, link: Connection) {
	const dns = await readDns(spec, link.dnsRead);
	const proxy: ProxyPart = link.npm
		? await readProxy(spec, link.npm, Date.now())
		: link.caddy
			? await readCaddy(spec, link.caddy)
			: { state: "off", snapshot: null };
	const intent = {
		zone: spec.zone,
		fqdn: spec.fqdn,
		recordIp: spec.recordIp,
		upstream: spec.upstream,
		...link.origins,
		accessListId: spec.proxy?.accessListId,
		certificateId: spec.proxy?.certificateId,
	};
	const reason = [dns.reason, proxy.reason].filter(Boolean).join("; ");
	const inspection: RouteInspection = {
		dns: dns.state,
		proxy: proxy.state,
		...(reason ? { reason } : {}),
		fingerprint: createHash("sha256")
			.update(
				stable({
					intent,
					dns: [dns.state, dns.snapshot],
					proxy: [proxy.state, proxy.snapshot],
				}),
			)
			.digest("hex"),
	};
	return { inspection, dns, proxy };
}

/** Read-only: Technitium GETs plus NPM token auth and GETs, or Caddy GETs. Never writes to a provider. */
export async function inspectRouteProviders(
	spec: RouteSpec,
	fetchImpl?: typeof fetch,
): Promise<RouteInspection> {
	return (await observe(spec, connect(spec, fetchImpl))).inspection;
}

// ----------------------------------------------------------------- Choices

/** Whether this Technitium server hosts the zone. Read-only: one GET. */
export async function technitiumHostsZone(
	config: ProviderConfig,
	zone: string,
	fetchImpl?: typeof fetch,
): Promise<boolean> {
	const request = createProviderRequest(config.baseUrl, {
		fetchImpl,
		allowedMethods: ["GET"],
	});
	try {
		await technitiumGet(request, config.token as string, {
			domain: zone,
			zone,
			listZone: "false",
		});
		return true;
	} catch (error) {
		if (error instanceof ProviderError && error.status === 502) return false;
		throw error;
	}
}

export interface NpmChoices {
	certificates: {
		id: number;
		name: string;
		domains: string[];
		expiresOn: string;
	}[];
	accessLists: { id: number; name: string }[];
	/** Existing proxy hosts: their names and what they use. */
	hosts: { domains: string[]; certificateId: number; accessListId: number }[];
}

/** NPM's certificates, access lists and proxy hosts, for the owner's plan card. Read-only. */
export async function readNpmChoices(
	config: ProviderConfig,
	fetchImpl?: typeof fetch,
): Promise<NpmChoices> {
	const npm = npmSession(config, config.baseUrl, fetchImpl);
	const id = (value: unknown): number =>
		Number.isSafeInteger(value) ? (value as number) : 0;
	const certificates = strictList(
		await npm.read("/api/nginx/certificates"),
		"NPM certificates",
	)
		.map(record)
		.map((c) => ({
			id: id(c.id),
			name: text(c.nice_name) || list(c.domain_names).map(lower).join(", "),
			domains: list(c.domain_names).map(lower),
			expiresOn: text(c.expires_on),
		}))
		.filter((c) => c.id > 0);
	const accessLists = strictList(
		await npm.read("/api/nginx/access-lists"),
		"NPM access lists",
	)
		.map(record)
		.map((a) => ({ id: id(a.id), name: text(a.name) }))
		.filter((a) => a.id > 0);
	const hosts = strictList(
		await npm.read("/api/nginx/proxy-hosts"),
		"NPM proxy hosts",
	)
		.map(record)
		.map((h) => ({
			domains: list(h.domain_names).map(lower),
			certificateId: id(h.certificate_id),
			accessListId: id(h.access_list_id),
		}));
	return { certificates, accessLists, hosts };
}

/** A certificate name covers the FQDN: exact, or a one-label wildcard. */
export function coversName(pattern: string, fqdn: string): boolean {
	return certificateCovers(pattern, fqdn);
}

/**
 * The certificates that fit a name, and the certificate and access list to use without asking.
 * Those are picked only when every existing private route in this zone uses the same one;
 * otherwise an admin page could inherit a permissive list unnoticed.
 */
export function npmDefaults(
	npm: NpmChoices,
	{ zone, fqdn }: { zone: string; fqdn: string },
	now = Date.now(),
): {
	certificates: NpmChoices["certificates"];
	certificateId?: number;
	accessListId?: number;
} {
	const certificates = npm.certificates.filter(
		(c) =>
			Date.parse(c.expiresOn) > now &&
			c.domains.some((d) => coversName(d, fqdn)),
	);
	const inZone = npm.hosts.filter((h) =>
		h.domains.some((d) => d === zone || d.endsWith(`.${zone}`)),
	);
	const shared = (values: number[], offered: { id: number }[]) =>
		values.length > 0 &&
		values.every((v) => v === values[0]) &&
		offered.some(({ id }) => id === values[0])
			? values[0]
			: undefined;
	return {
		certificates,
		certificateId: shared(
			inZone.map((h) => h.certificateId),
			certificates,
		),
		accessListId: shared(
			inZone.map((h) => h.accessListId),
			npm.accessLists,
		),
	};
}

// ------------------------------------------------------------------- Apply

/**
 * A definite refusal means the provider answered "no"; anything else may have landed. A request
 * timeout (408) is no such answer: whoever sent it gave up waiting, and says nothing about what
 * became of the change.
 */
const definite = (error: unknown) =>
	error instanceof ProviderError &&
	(error.status === 400 ||
		error.status === 409 ||
		(/HTTP 4\d\d$/.test(error.message) && !error.message.endsWith("HTTP 408")));

async function safeRead<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read();
	} catch {
		return undefined;
	}
}

/**
 * Applies only the approved creates. Re-reads state and requires the approved fingerprint,
 * re-reads again right before each write, writes each change once (no retry, overwrite or
 * delete) and verifies by readback. Uncertain outcomes are reported, never repaired.
 */
export async function applyRouteProviders(
	spec: RouteSpec,
	before: RouteInspection,
	step: Step,
	fetchImpl?: typeof fetch,
): Promise<Outcome> {
	const failed = (guidance: string): Outcome => ({
		status: "failed",
		guidance,
	});
	const proxyName = spec.caddy ? "Caddy" : "NGINX Proxy Manager";
	const untouched = `Nothing was changed on Technitium or ${proxyName}.`;
	const done: string[] = [];

	step("recheck", "running");
	let link: Connection;
	let current: Awaited<ReturnType<typeof observe>>;
	try {
		link = connect(spec, fetchImpl);
		current = await observe(spec, link);
	} catch (error) {
		step("recheck", "failed");
		const why =
			error instanceof ProviderError && error.status === 400
				? error.message
				: "Could not re-read provider state";
		return failed(`${why}. ${untouched}`);
	}
	const now = current.inspection;
	if (now.fingerprint !== before.fingerprint) {
		step("recheck", "failed");
		return failed(
			`Provider state changed since this plan was approved. ${untouched} Inspect again and re-approve.`,
		);
	}
	if (now.dns === "conflict" || now.proxy === "conflict") {
		step("recheck", "failed");
		return failed(
			`${now.reason ?? "Conflicting provider state"}. ${untouched}`,
		);
	}
	step("recheck", "succeeded");

	const dnsId = `technitium:${spec.zone}/${spec.fqdn}/A/${spec.recordIp}`;
	const dnsUndo = `To undo the DNS change, delete only the A record ${spec.fqdn} -> ${spec.recordIp} in Technitium zone ${spec.zone} (Zones > ${spec.zone} > ${spec.fqdn} > Delete).`;
	const proxy = spec.proxy;
	const npm = link.npm;
	let hostId = current.proxy.hostId;

	/** The id of the Caddy route this attempt writes, if it writes one. No other route has it. */
	const routeId = `ancharr-route-${randomBytes(16).toString("hex")}`;
	let wroteRoute = false;

	/** Success is only reported after both sides are re-read and still match together. */
	const finish = async (): Promise<Outcome> => {
		const final = await safeRead(() => observe(spec, link));
		const proxyOk = proxy
			? final?.proxy.state === "matching" && final.proxy.hostId === hostId
			: spec.caddy
				? final?.proxy.state === "matching" &&
					final.proxy.server === current.proxy.server &&
					(!wroteRoute || final.proxy.routeId === routeId)
				: final?.proxy.state === "off";
		if (final?.dns.state === "matching" && proxyOk) {
			step("verify", "succeeded");
			return {
				status: "succeeded",
				guidance: [
					"Verified by final readback of DNS and proxy.",
					...done,
				].join(" "),
			};
		}
		step("verify", "unverified");
		return {
			status: "unverified",
			guidance: [
				spec.caddy
					? `The final re-check of ${spec.fqdn} did not confirm the DNS record and the Caddy route together. Inspect Technitium zone ${spec.zone} and Caddy's routes manually; nothing was retried or removed.`
					: `The final re-check of ${spec.fqdn} did not confirm the DNS record and proxy host together. Inspect Technitium zone ${spec.zone} and NGINX Proxy Manager Hosts > Proxy Hosts manually; nothing was retried or removed.`,
				...done,
			].join(" "),
		};
	};
	const notOurs =
		"A matching entry seen afterwards does not prove this attempt created it, so do not delete anything unless you confirm this attempt created it.";

	// A Caddy route comes before the DNS record: no name is made until the route has been read
	// back from the endpoint under the id only this attempt uses, and the saved connection the
	// endpoint was declared for shows the same servers.
	const caddy = link.caddy;
	if (spec.caddy && caddy) {
		const server = current.proxy.server;
		const caddyId = `caddy-route:${server}/${spec.fqdn}`;
		if (now.proxy === "matching") step("proxy", "skipped", caddyId);
		else {
			const fresh = await safeRead(() => readCaddy(spec, caddy));
			if (
				!server ||
				!fresh?.etag ||
				fresh.state !== "create" ||
				fresh.server !== server ||
				stable(fresh.snapshot) !== stable(current.proxy.snapshot)
			) {
				step("proxy", "failed");
				return failed(
					`Caddy state changed or could not be re-read just before writing. ${untouched}`,
				);
			}
			// Asked with nothing awaited before the write, so a refusal made meanwhile still stops it.
			const stopped = spec.caddy.refused?.();
			if (stopped) {
				step("proxy", "failed");
				return failed(`${stopped}. ${untouched}`);
			}
			step("proxy", "running");
			let writeError: unknown;
			let accepted = false;
			try {
				await caddy.append(server, fresh.etag, {
					"@id": routeId,
					...caddyRoute(spec),
				});
				accepted = true;
			} catch (error) {
				writeError = error;
			}
			const readback = await safeRead(() => readCaddy(spec, caddy, routeId));
			const routeUndo = `delete only the Caddy route with @id ${routeId} (${spec.fqdn} to ${spec.upstream.ip}:${spec.upstream.port}) in server ${server}, on the Caddy the admin endpoint reaches`;
			if (
				accepted &&
				readback?.state === "matching" &&
				readback.server === server &&
				readback.routeId === routeId
			) {
				wroteRoute = true;
				step("proxy", "succeeded", caddyId);
				done.push(`To undo the proxy change, ${routeUndo}.`);
			} else if (accepted && readback?.split) {
				// The endpoint took the route and the saved connection does not show the same.
				step("proxy", "unverified", caddyId);
				return {
					status: "unverified",
					guidance: `The Caddy admin endpoint accepted the route for ${spec.fqdn}, but the saved Caddy connection it was declared for does not show the same servers. Ancharr cannot tell why and created no DNS record. To undo, ${routeUndo}.`,
				};
			} else if (
				definite(writeError) &&
				readback &&
				!readback.split &&
				readback.routeId !== routeId
			) {
				// Caddy said no, and an exact @id search independent of route classification found nothing.
				step("proxy", "failed");
				return failed(
					`Caddy refused the route for ${spec.fqdn}, as it does when its configuration is no longer what was read; no route was created. ${untouched}`,
				);
			} else {
				step("proxy", "unverified");
				return {
					status: "unverified",
					guidance: `The Caddy write for ${spec.fqdn} could not be confirmed and was not retried. Look in Caddy for a route with @id ${routeId}, which only this attempt used, before trying again. No DNS change was attempted.`,
				};
			}
		}
	}
	/** What stands before the DNS write: nothing, or the Caddy route this attempt just added. */
	const sofar = () =>
		done.length
			? `The Caddy route was created and left in place. ${done.join(" ")}`
			: untouched;

	if (now.dns === "matching") step("dns", "skipped", dnsId);
	else {
		const fresh = await safeRead(() => readDns(spec, link.dnsRead));
		if (!fresh || stable(fresh.snapshot) !== stable(current.dns.snapshot)) {
			step("dns", "failed");
			return failed(
				`DNS state changed or could not be re-read just before writing. ${sofar()}`,
			);
		}
		step("dns", "running");
		let writeError: unknown;
		let accepted = false;
		try {
			const body = record(
				await link.dnsWrite("/api/zones/records/add", {
					method: "POST",
					headers: {
						...bearer(spec.dns.token as string),
						"Content-Type": "application/x-www-form-urlencoded",
					},
					body: new URLSearchParams({
						domain: spec.fqdn,
						zone: spec.zone,
						type: "A",
						ipAddress: spec.recordIp,
						overwrite: "false",
						ptr: "false",
						createPtrZone: "false",
					}).toString(),
				}),
			);
			if (body.status === "ok") accepted = true;
			else writeError = new ProviderError(409, "Technitium refused the record");
		} catch (error) {
			writeError = error;
		}
		const readback = await safeRead(() => readDns(spec, link.dnsRead));
		if (accepted && readback?.state === "matching") {
			step("dns", "succeeded", dnsId);
			done.push(dnsUndo);
		} else if (definite(writeError) && readback?.state === "create") {
			step("dns", "failed");
			return failed(
				`Technitium rejected the A record for ${spec.fqdn}. ${sofar()}`,
			);
		} else {
			step("dns", "unverified", dnsId);
			return {
				status: "unverified",
				guidance: `The Technitium write for ${spec.fqdn} could not be confirmed and was not retried. Inspect Technitium zone ${spec.zone} for ${spec.fqdn} manually before trying again. ${notOurs} ${done.length ? sofar() : "No proxy change was attempted."}`,
			};
		}
	}

	if (spec.caddy) return finish();
	const partial = done.length
		? ` The DNS record was created and left in place. ${dnsUndo}`
		: "";
	if (!proxy || !npm) {
		step("proxy", "skipped");
		return finish();
	}
	if (now.proxy === "matching") {
		step("proxy", "skipped", `npm-proxy-host:${hostId}`);
		return finish();
	}

	const fresh = await safeRead(() => readProxy(spec, npm, Date.now()));
	if (
		!fresh ||
		fresh.state !== "create" ||
		stable(fresh.snapshot) !== stable(current.proxy.snapshot)
	) {
		step("proxy", "failed");
		return failed(
			`NGINX Proxy Manager state changed or could not be re-read just before writing; no proxy host was created.${partial}`,
		);
	}
	step("proxy", "running");
	let writeError: unknown;
	let createdId: number | undefined;
	try {
		const created = record(
			await npm.create({
				domain_names: [spec.fqdn],
				forward_scheme: spec.upstream.scheme,
				forward_host: spec.upstream.ip,
				forward_port: spec.upstream.port,
				certificate_id: proxy.certificateId,
				access_list_id: proxy.accessListId,
				ssl_forced: true,
				http2_support: true,
				hsts_enabled: false,
				hsts_subdomains: false,
				block_exploits: true,
				caching_enabled: false,
				allow_websocket_upgrade: true,
				advanced_config: "",
				locations: [],
				enabled: true,
			}),
		);
		if (Number.isSafeInteger(created.id) && (created.id as number) > 0)
			createdId = created.id as number;
	} catch (error) {
		writeError = error;
	}
	const readback = await safeRead(() => readProxy(spec, npm, Date.now()));
	if (
		createdId !== undefined &&
		readback?.state === "matching" &&
		readback.hostId === createdId
	) {
		hostId = createdId;
		step("proxy", "succeeded", `npm-proxy-host:${createdId}`);
		done.push(
			`To undo the proxy change, delete only NGINX Proxy Manager proxy host #${createdId} (${spec.fqdn}) under Hosts > Proxy Hosts.`,
		);
		return finish();
	}
	if (definite(writeError) && readback?.state === "create") {
		step("proxy", "failed");
		return failed(
			`NGINX Proxy Manager rejected the proxy host for ${spec.fqdn}; no proxy host was created.${partial}`,
		);
	}
	step("proxy", "unverified");
	return {
		status: "unverified",
		guidance: `The NGINX Proxy Manager write for ${spec.fqdn} could not be confirmed and was not retried. Inspect Hosts > Proxy Hosts for ${spec.fqdn} manually before trying again. ${notOurs}${partial}`,
	};
}

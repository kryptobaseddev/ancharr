import { createHash } from "node:crypto";
import {
	createProviderRequest,
	type ProviderConfig,
	ProviderError,
	type ProviderRequest,
	validateProviderOrigin,
} from "./provider-fetch.server";

/** One approved private route: an exact Technitium A record and, optionally, one NPM proxy host. */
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
type ProxyPart = Part<RouteInspection["proxy"]> & { hostId?: number };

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
	return { dnsOrigin, proxyOrigin };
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
	};
}
type Connection = ReturnType<typeof connect>;

async function observe(spec: RouteSpec, link: Connection) {
	const dns = await readDns(spec, link.dnsRead);
	const proxy: ProxyPart = link.npm
		? await readProxy(spec, link.npm, Date.now())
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

/** Read-only: Technitium GETs plus NPM token auth and GETs. Never writes to either provider. */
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

/** A definite refusal means the provider answered "no"; anything else may have landed. */
const definite = (error: unknown) =>
	error instanceof ProviderError &&
	(error.status === 400 ||
		error.status === 409 ||
		/HTTP 4\d\d$/.test(error.message));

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
	const untouched = "Nothing was changed on Technitium or NGINX Proxy Manager.";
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

	/** Success is only reported after both sides are re-read and still match together. */
	const finish = async (): Promise<Outcome> => {
		const final = await safeRead(() => observe(spec, link));
		const proxyOk = proxy
			? final?.proxy.state === "matching" && final.proxy.hostId === hostId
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
				`The final re-check of ${spec.fqdn} did not confirm the DNS record and proxy host together. Inspect Technitium zone ${spec.zone} and NGINX Proxy Manager Hosts > Proxy Hosts manually; nothing was retried or removed.`,
				...done,
			].join(" "),
		};
	};
	const notOurs =
		"A matching entry seen afterwards does not prove this attempt created it, so do not delete anything unless you confirm this attempt created it.";

	if (now.dns === "matching") step("dns", "skipped", dnsId);
	else {
		const fresh = await safeRead(() => readDns(spec, link.dnsRead));
		if (!fresh || stable(fresh.snapshot) !== stable(current.dns.snapshot)) {
			step("dns", "failed");
			return failed(
				`DNS state changed or could not be re-read just before writing. ${untouched}`,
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
				`Technitium rejected the A record for ${spec.fqdn}. ${untouched}`,
			);
		} else {
			step("dns", "unverified", dnsId);
			return {
				status: "unverified",
				guidance: `The Technitium write for ${spec.fqdn} could not be confirmed and was not retried. Inspect Technitium zone ${spec.zone} for ${spec.fqdn} manually before trying again. ${notOurs} No proxy change was attempted.`,
			};
		}
	}

	if (!proxy || !npm) {
		step("proxy", "skipped");
		return finish();
	}
	if (now.proxy === "matching") {
		step("proxy", "skipped", `npm-proxy-host:${hostId}`);
		return finish();
	}
	const partial = done.length
		? ` The DNS record was created and left in place. ${dnsUndo}`
		: "";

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

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { currentOrganization, db, HOME_ORGANIZATION } from "#/db";
import { providers as providersTable } from "#/db/schema";
import { dockerRestartTokenConflict } from "#/lib/adapters/docker-token.server";
import { plainOrigin } from "#/lib/adapters/named-origin";
import {
	connectionOrigin,
	directHttpFetch,
	trustedPinnedFetch,
} from "#/lib/adapters/pinned-fetch.server";
import {
	type ProviderConfig,
	validateProviderOrigin,
} from "#/lib/adapters/provider-fetch.server";
import type { Driver } from "#/lib/adapters/providers";
import {
	openSavedConnection,
	parseStoredConfig,
	savedCredentialCarries,
} from "#/lib/adapters/registry.server";
import type {
	NpmChoices,
	RouteInspection,
	RouteSpec,
} from "#/lib/adapters/route-providers.server";
import {
	auditUserId,
	signedInRequest,
	signedInUserId,
} from "#/lib/audit-context.server";
import { isStillAdmin } from "#/lib/auth.server";
import { connectionRefusal } from "#/lib/discovery/approved-scope.server";
import { assertSafeKnowledge } from "#/lib/kb/archive";
import {
	ensureKnowledgeBaseLoaded,
	isOwnRouteFact,
	privateRouteFactSlug,
	readKnowledgeSnapshotFromDb,
	recordVerifiedRoute,
} from "#/lib/kb/engine.server";
import { isPrivateIpv4, zonePattern } from "#/lib/kb/network-profile";
import { accountAccess } from "#/lib/organization.server";
import type { ActingOwner } from "#/lib/owner-proof.server";
import {
	type ActionActor,
	ActionFailure,
	auditAction,
	checkApproval,
	claimAction,
	previewSeenAt,
	proposeAction,
	recordRunningStep,
	settleAction,
	type WritePlan,
} from "./journal.server";

/** Registry name of the private route write; approvals are routed here by this name. */
export const PRIVATE_ROUTE_ACTION = "provision_private_route";
const VERSION = 1;

const providerId = z.string().trim().min(1).max(128);
const npmId = z.int().positive().max(2_147_483_647);

/** IDs and a single label only: no address, URL, zone, command or proxy config is accepted. */
export const routePreviewInputSchema = z.strictObject({
	targetType: z.enum(["host", "service"]),
	targetId: z.string().regex(/^[\w.-]{1,128}$/),
	label: z
		.string()
		.regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
		.describe("Single lowercase DNS label under the inventory zone"),
	dnsProviderId: providerId,
	proxy: z
		.strictObject({
			providerId,
			// Both for NGINX Proxy Manager, neither for Caddy.
			accessListId: npmId.optional(),
			certificateId: npmId.optional(),
		})
		.optional(),
});
type PreviewInput = z.output<typeof routePreviewInputSchema>;

export const provisionRouteInputSchema = z.strictObject({
	...routePreviewInputSchema.shape,
	revision: z.string().regex(/^[0-9a-f]{64}$/),
});
/**
 * What a proposal stores: also what the server itself read for it, which the review list shows.
 * Plans filed from the form before that was kept have none.
 */
const storedRouteSchema = provisionRouteInputSchema.extend({
	shown: z
		.strictObject({
			name: z.string(),
			recordIp: z.string(),
			upstream: z.string(),
			dns: z.string(),
			proxy: z.string(),
		})
		.optional(),
});
type StoredRoute = z.output<typeof storedRouteSchema>;

type Apply = (
	spec: RouteSpec,
	before: RouteInspection,
	step: (name: string, status: string, resourceId?: string) => void,
	fetchImpl?: typeof fetch,
) => Promise<{
	status: "succeeded" | "failed" | "unverified";
	guidance: string;
}>;

/** Injected adapter and transport for synthetic tests; production loads the route adapter. */
export interface PrivateRouteDeps {
	fetchImpl?: typeof fetch;
	inspectRoute?: (
		spec: RouteSpec,
		fetchImpl?: typeof fetch,
	) => Promise<RouteInspection>;
	applyRoute?: Apply;
}

const driver = () => import("#/lib/adapters/route-providers.server");

async function loadInspect(deps?: PrivateRouteDeps) {
	return deps?.inspectRoute ?? (await driver()).inspectRouteProviders;
}

async function loadApply(deps?: PrivateRouteDeps): Promise<Apply> {
	return deps?.applyRoute ?? (await driver()).applyRouteProviders;
}

/** Fail closed unless this runs inside an authorized signed-in admin request. */
/** The administrator themselves, or the one whose chat the assistant is previewing for. */
function requireSignedIn(actor: ActionActor = "ui") {
	if (!(actor === "hub-ai" ? auditUserId() : signedInUserId()))
		throw new ActionFailure(403, "Admin role required");
}

async function requireAdmin(): Promise<void> {
	const request = signedInRequest();
	if (
		!request ||
		!(await isStillAdmin(request.session)) ||
		request.ended ||
		request.organization !== currentOrganization() ||
		!accountAccess(request.userId)?.canManage
	)
		throw new ActionFailure(403, "Admin role required");
}

function digest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
	const parsed = schema.safeParse(raw);
	if (!parsed.success) throw new ActionFailure(400, "Invalid action input");
	return parsed.data;
}

/** Public text from an adapter, dropped when it looks like it carries a secret. */
function safeText(value: unknown, fallback: string, max = 2000): string {
	if (typeof value !== "string" || !value.trim()) return fallback;
	const text = value.slice(0, max);
	try {
		assertSafeKnowledge(text);
		return text;
	} catch {
		return fallback;
	}
}

const driverNames: Partial<Record<Driver, string>> = {
	technitium: "Technitium DNS",
	npm: "NGINX Proxy Manager",
	caddy: "Caddy",
};

/** Owner-saved private connection; the address is never caller-supplied. */
function loadConnection(id: string, driver: "technitium" | "npm") {
	const name = driverNames[driver];
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, id))
		.get();
	if (!row || row.driver !== driver)
		throw new ActionFailure(404, `${name} connection not found`);
	if (!row.enabled)
		throw new ActionFailure(409, `${name} connection is turned off`);
	let origin: string;
	try {
		origin = validateProviderOrigin(driver, row.baseUrl);
	} catch {
		throw new ActionFailure(409, `${name} connection address is not allowed`);
	}
	const { credentialsEnc, pin } = parseStoredConfig(row.configJson);
	const refusal = connectionRefusal(origin, pin?.address);
	if (refusal) throw new ActionFailure(409, refusal);
	if (!credentialsEnc)
		throw new ActionFailure(409, `${name} connection has no saved credentials`);
	return {
		id: row.id,
		driver,
		origin,
		credentialsEnc,
		// Binds the exact connection and sealed credential, never the opened value.
		fingerprint: digest([row.id, row.driver, row.baseUrl, credentialsEnc]),
	};
}

const CADDY_TOKEN = /^[A-Za-z0-9._~+/-]{32,512}=*$/;

/**
 * The owner's saved Caddy connection, written through the one admin endpoint the owner set on
 * this server and declared for exactly this connection: a separate HTTPS endpoint on the same
 * device, with a key that is never saved, shown or part of a plan. Without all of it there is
 * no Caddy route.
 *
 * Ancharr cannot prove that two addresses reach one Caddy, and does not claim it. The endpoint
 * is where a route is read and written because the owner says so.
 */
function loadCaddy(id: string) {
	const name = driverNames.caddy;
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, id))
		.get();
	if (!row || row.driver !== "caddy")
		throw new ActionFailure(404, `${name} connection not found`);
	if (!row.enabled)
		throw new ActionFailure(409, `${name} connection is turned off`);
	// The endpoint and its key are this installation's own, which only the home organization runs.
	const home = currentOrganization() === HOME_ORGANIZATION;
	const raw = home
		? process.env.ANCHARR_CADDY_ROUTE_ENDPOINT?.trim()
		: undefined;
	const token = home
		? process.env.ANCHARR_CADDY_ROUTE_TOKEN?.trim()
		: undefined;
	const declared = home
		? process.env.ANCHARR_CADDY_ROUTE_CONNECTION?.trim()
		: undefined;
	if (!raw || !token || !declared)
		throw new ActionFailure(
			409,
			"Caddy routes are off until the owner sets ANCHARR_CADDY_ROUTE_ENDPOINT, ANCHARR_CADDY_ROUTE_TOKEN and ANCHARR_CADDY_ROUTE_CONNECTION",
		);
	const { pin } = parseStoredConfig(row.configJson);
	let origin: string;
	let saved: string;
	try {
		origin = validateProviderOrigin("caddy", raw);
		// A connection saved by name goes to the address a scan pinned for it.
		saved = connectionOrigin("caddy", row.baseUrl, pin);
	} catch {
		throw new ActionFailure(409, `${name} connection address is not allowed`);
	}
	if (
		!origin.startsWith("https://") ||
		!CADDY_TOKEN.test(token) ||
		process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0"
	)
		throw new ActionFailure(
			409,
			"Caddy routes need an HTTPS admin endpoint, certificate checks left on and a key of at least 32 characters",
		);
	// Which saved connection the endpoint stands for is the owner's statement, never a guess from
	// addresses: with two Caddy connections on one device, only the one named here gets a route.
	if (plainOrigin(declared) !== saved)
		throw new ActionFailure(
			409,
			"ANCHARR_CADDY_ROUTE_CONNECTION does not name this Caddy connection, so the admin endpoint is not declared for it",
		);
	const endpointUrl = new URL(origin);
	const savedUrl = new URL(saved);
	const endpointPort = endpointUrl.port || "443";
	const savedPort =
		savedUrl.port || (savedUrl.protocol === "https:" ? "443" : "80");
	if (
		origin === saved ||
		endpointUrl.hostname !== (pin?.address ?? savedUrl.hostname) ||
		endpointPort === savedPort
	)
		throw new ActionFailure(
			409,
			"ANCHARR_CADDY_ROUTE_ENDPOINT must be a separate endpoint on the device of this Caddy connection",
		);
	// Asked here and again right before the write: either address may be put out of bounds meanwhile.
	const refused = () =>
		connectionRefusal(saved, pin?.address) ?? connectionRefusal(origin);
	const refusal = refused();
	if (refusal) throw new ActionFailure(409, refusal);
	// A key saved for Docker or a plain HTTP connection travels unprotected, so it may not be this one.
	let reused: boolean;
	try {
		reused = savedCredentialCarries(token);
	} catch {
		throw new ActionFailure(
			409,
			"Saved connection credentials are unavailable",
		);
	}
	if (reused)
		throw new ActionFailure(
			409,
			"ANCHARR_CADDY_ROUTE_TOKEN must differ from every key saved for a Docker or plain HTTP connection",
		);
	for (const [name, other] of [
		["ANCHARR_DOCKER_RESTART_TOKEN", process.env.ANCHARR_DOCKER_RESTART_TOKEN],
		["ANCHARR_TAILSCALE_TAG_TOKEN", process.env.ANCHARR_TAILSCALE_TAG_TOKEN],
	] as const) {
		const otherToken = other?.trim();
		if (
			dockerRestartTokenConflict(token, otherToken) ||
			dockerRestartTokenConflict(otherToken, token)
		)
			throw new ActionFailure(
				409,
				`ANCHARR_CADDY_ROUTE_TOKEN must differ from ${name}`,
			);
	}
	return {
		id: row.id,
		driver: "caddy" as const,
		origin,
		/** The read-only connection the owner declared the endpoint for: a cross-check, no proof. */
		saved,
		token,
		pin,
		refused,
		// Binds the saved connection, its certificate pin and the endpoint, never the key.
		fingerprint: digest([row.id, row.driver, row.baseUrl, origin, pin ?? null]),
	};
}
type Connection = ReturnType<typeof loadConnection | typeof loadCaddy>;

function openConfig(connection: Connection): ProviderConfig {
	if (connection.driver === "caddy")
		return {
			driver: "caddy",
			baseUrl: connection.origin,
			token: connection.token,
		};
	let credentials: { identity?: string; token?: string };
	try {
		credentials = openSavedConnection(connection.id).credentials;
	} catch {
		throw new ActionFailure(
			409,
			"Saved connection credentials are unavailable",
		);
	}
	if (
		!credentials.token ||
		(connection.driver === "npm" && !credentials.identity)
	)
		throw new ActionFailure(
			409,
			"Saved connection credentials are unavailable",
		);
	return {
		driver: connection.driver,
		baseUrl: connection.origin,
		...credentials,
	};
}

/** Requests to these connections only over what each was confirmed for; tests pass their own. */
function fetchFor(
	connections: readonly (Connection | undefined)[],
	fetchImpl?: typeof fetch,
): typeof fetch | undefined {
	if (fetchImpl) return fetchImpl;
	const own = new Map(
		connections.flatMap((c): [string, typeof fetch][] => {
			if (!c) return [];
			if (c.driver !== "caddy")
				return [[c.origin, openSavedConnection(c.id).fetchImpl ?? fetch]];
			return [
				// A pinned endpoint must present a Node-trusted certificate with the recorded key;
				// otherwise Node checks the certificate without a key pin.
				[
					c.origin,
					c.pin?.tlsKeySha256
						? trustedPinnedFetch(c.origin, c.pin)
						: directHttpFetch(c.origin),
				],
				// The saved connection itself, read as a cross-check that can only refuse. Caddy's
				// admin API refuses what the ordinary fetch adds to a request.
				[
					c.saved,
					openSavedConnection(c.id).fetchImpl ?? directHttpFetch(c.saved),
				],
			];
		}),
	);
	return (input, init) => {
		const { origin } = new URL(input instanceof Request ? input.url : input);
		const send = own.get(origin);
		// Plain fetch would skip a pin, so an origin that is not one of these is refused.
		if (!send) throw new Error("Not a connection of this route");
		return send(input, init);
	};
}

function endpoint(raw: string | null | undefined) {
	try {
		const url = new URL(raw ?? "");
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		const scheme = url.protocol === "https:" ? "https" : "http";
		return {
			hostname: url.hostname.toLowerCase(),
			scheme: scheme as "http" | "https",
			port: url.port ? Number(url.port) : scheme === "https" ? 443 : 80,
		};
	} catch {
		return null;
	}
}

/**
 * Everything the route depends on, from trusted local state only. Synchronous so the
 * claim can re-derive it under the SQLite write lock.
 */
function derive(input: PreviewInput) {
	const snap = readKnowledgeSnapshotFromDb();
	const zone = (snap.network?.domain ?? "").toLowerCase();
	if (!zonePattern.test(zone))
		throw new ActionFailure(409, "Inventory has no private zone");
	const fqdn = `${input.label}.${zone}`;

	let target: {
		type: "host" | "service";
		id: string;
		hostId: string;
		ip: string;
		port: number;
		scheme: "http" | "https";
	};
	if (input.targetType === "host") {
		const host = snap.hosts.find((h) => h.id === input.targetId);
		if (!host || host.status === "planned")
			throw new ActionFailure(404, "Recorded host not found");
		const admin = endpoint(host.adminUrl);
		if (!admin || admin.hostname !== host.ip)
			throw new ActionFailure(
				409,
				"Host has no recorded admin address on its own IP",
			);
		target = {
			type: "host",
			id: host.id,
			hostId: host.id,
			ip: host.ip,
			port: admin.port,
			scheme: admin.scheme,
		};
	} else {
		const service = snap.services.find((s) => s.id === input.targetId);
		const host = service?.hostId
			? snap.hosts.find((h) => h.id === service.hostId)
			: undefined;
		if (!service || !host || host.status === "planned")
			throw new ActionFailure(404, "Recorded service not found");
		if (service.ip !== host.ip && !host.aliasIps.includes(service.ip))
			throw new ActionFailure(
				409,
				"Service address does not belong to its host",
			);
		const recorded = endpoint(service.url);
		if (!recorded)
			throw new ActionFailure(409, "Service has no recorded HTTP address");
		target = {
			type: "service",
			id: service.id,
			hostId: host.id,
			ip: service.ip,
			port: service.port,
			scheme: recorded.scheme,
		};
	}
	// Upstream is a fixed RFC 1918 IP and port, never a URL that could redirect elsewhere.
	if (!isPrivateIpv4(target.ip))
		throw new ActionFailure(
			409,
			"Upstream must be a private RFC 1918 IPv4 address",
		);

	// Collisions across service names, service URLs and recorded host route facts.
	const routeSlug = privateRouteFactSlug(fqdn);
	const isTarget = (type: "host" | "service", id: string | null) =>
		target.type === type && target.id === id;
	let conflict: string | undefined;
	for (const s of snap.services) {
		const named =
			s.domain?.toLowerCase() === fqdn || endpoint(s.url)?.hostname === fqdn;
		if (named && !isTarget("service", s.id))
			conflict = `${fqdn} is already recorded for service ${s.id}`;
	}
	const routeFacts = snap.facts.filter((f) => f.slug === routeSlug);
	const own =
		target.type === "service"
			? snap.services.find((s) => s.id === target.id)?.domain?.toLowerCase()
			: undefined;
	if (own && own !== fqdn)
		conflict = `Service already has the name ${own}; Ancharr will not replace it`;

	const dnsConnection = loadConnection(input.dnsProviderId, "technitium");
	let recordIp = target.ip;
	let proxyConnection: Connection | undefined;
	let ingress: string | null = null;
	if (input.proxy) {
		ingress = snap.network?.wildcardTarget ?? null;
		if (!ingress || !isPrivateIpv4(ingress))
			throw new ActionFailure(409, "Inventory has no private ingress address");
		const { providerId, accessListId, certificateId } = input.proxy;
		const caddy =
			db
				.select({ driver: providersTable.driver })
				.from(providersTable)
				.where(eq(providersTable.id, providerId))
				.get()?.driver === "caddy";
		// NGINX Proxy Manager takes an existing access list and certificate; Caddy takes neither.
		if (
			caddy
				? accessListId !== undefined || certificateId !== undefined
				: accessListId === undefined || certificateId === undefined
		)
			throw new ActionFailure(400, "Invalid action input");
		proxyConnection = caddy
			? loadCaddy(providerId)
			: loadConnection(providerId, "npm");
		if (new URL(proxyConnection.origin).hostname !== ingress)
			throw new ActionFailure(
				409,
				"Proxy connection is not the inventory ingress",
			);
		recordIp = ingress;
	}
	// Only a fact identical to the one Ancharr writes for this exact route may share the slug.
	for (const f of routeFacts)
		if (
			!isOwnRouteFact(f, {
				targetType: target.type,
				targetId: target.id,
				fqdn,
				recordIp,
				upstream: `${target.scheme}://${target.ip}:${target.port}`,
				proxied: Boolean(input.proxy),
			})
		)
			conflict = `${fqdn} is already recorded in a knowledge base fact`;

	const normalized: PreviewInput = {
		targetType: input.targetType,
		targetId: input.targetId,
		label: input.label,
		dnsProviderId: input.dnsProviderId,
		...(input.proxy && {
			proxy: {
				providerId: input.proxy.providerId,
				...(input.proxy.accessListId !== undefined && {
					accessListId: input.proxy.accessListId,
					certificateId: input.proxy.certificateId,
				}),
			},
		}),
	};
	return {
		input: normalized,
		zone,
		fqdn,
		recordIp,
		ingress,
		target,
		upstream: { ip: target.ip, port: target.port, scheme: target.scheme },
		dnsConnection,
		proxyConnection,
		conflict,
		ownDomain: own ?? null,
	};
}
type Derived = ReturnType<typeof derive>;

const inspectionSchema = z.object({
	dns: z.enum(["create", "matching", "conflict"]),
	proxy: z.enum(["off", "create", "matching", "conflict"]),
	reason: z.string().optional(),
	fingerprint: z.string().min(1).max(256),
});

function normalizeInspection(raw: unknown, d: Derived): RouteInspection {
	const parsed = inspectionSchema.safeParse(raw);
	if (!parsed.success || (parsed.data.proxy === "off") !== !d.input.proxy)
		throw new ActionFailure(502, "Route check returned an unexpected result");
	const { dns, proxy, fingerprint } = parsed.data;
	const reason = parsed.data.reason
		? safeText(parsed.data.reason, "The provider reported a conflict", 240)
		: undefined;
	return { dns, proxy, fingerprint, ...(reason && { reason }) };
}

function canApply(d: Derived, inspection: RouteInspection | null) {
	if (d.conflict || !inspection) return false;
	const { dns, proxy } = inspection;
	if (dns === "conflict" || proxy === "conflict") return false;
	return dns === "create" || proxy === "create";
}

/** Local half of the revision: preview, target, connections and collision state. */
function localMaterial(d: Derived) {
	const { inspection: _inspection, ...local } = material(d, null);
	return local;
}

/** Revision material: normalized preview, sanitized target, providers, inventory and live state. */
function material(d: Derived, inspection: RouteInspection | null) {
	return {
		input: d.input,
		target: d.target,
		zone: d.zone,
		fqdn: d.fqdn,
		recordIp: d.recordIp,
		upstream: d.upstream,
		providers: {
			dns: d.dnsConnection.fingerprint,
			proxy: d.proxyConnection?.fingerprint ?? null,
		},
		inventory: {
			ingress: d.ingress,
			conflict: d.conflict ?? null,
			ownDomain: d.ownDomain,
		},
		inspection: inspection
			? {
					dns: inspection.dns,
					proxy: inspection.proxy,
					fingerprint: inspection.fingerprint,
				}
			: null,
	};
}

function spec(d: Derived): RouteSpec {
	const { proxy } = d.input;
	const via = d.proxyConnection;
	return {
		zone: d.zone,
		fqdn: d.fqdn,
		recordIp: d.recordIp,
		upstream: d.upstream,
		dns: openConfig(d.dnsConnection),
		...(proxy &&
			via &&
			(via.driver === "caddy"
				? {
						caddy: {
							config: openConfig(via),
							saved: via.saved,
							pin: via.pin,
							refused: via.refused,
						},
					}
				: {
						proxy: {
							config: openConfig(via),
							// derive refused a route without both; the adapter refuses 0.
							accessListId: proxy.accessListId ?? 0,
							certificateId: proxy.certificateId ?? 0,
						},
					})),
	};
}

function upstreamText(d: Derived) {
	return `${d.upstream.scheme}://${d.upstream.ip}:${d.upstream.port}`;
}

async function inspectLive(d: Derived, deps?: PrivateRouteDeps) {
	if (d.conflict) return null;
	const routeSpec = spec(d);
	const inspect = await loadInspect(deps);
	let raw: unknown;
	try {
		raw = await inspect(
			routeSpec,
			fetchFor([d.dnsConnection, d.proxyConnection], deps?.fetchImpl),
		);
	} catch {
		throw new ActionFailure(
			502,
			"Could not check the DNS or proxy connection; try again",
		);
	}
	return normalizeInspection(raw, d);
}

async function buildPreview(input: PreviewInput, deps?: PrivateRouteDeps) {
	await ensureKnowledgeBaseLoaded();
	const d = derive(input);
	const inspection = await inspectLive(d, deps);
	const ok = canApply(d, inspection);
	const reason =
		d.conflict ??
		inspection?.reason ??
		(!ok ? "This route already exists" : undefined);
	const preview = {
		input: d.input,
		fqdn: d.fqdn,
		recordIp: d.recordIp,
		upstream: upstreamText(d),
		zone: d.zone,
		dns: inspection?.dns ?? "conflict",
		proxy: inspection?.proxy ?? (d.input.proxy ? "conflict" : "off"),
		canApply: ok,
		...(reason && { reason }),
		revision: digest(material(d, inspection)),
	};
	return { preview, d, inspection };
}

/** Admin UI preview. Reads only: local inventory plus one read-only provider inspection. */
export async function previewPrivateRoute(
	raw: unknown,
	deps?: PrivateRouteDeps,
	actor: ActionActor = "ui",
) {
	requireSignedIn(actor);
	const input = parse(routePreviewInputSchema, raw);
	const { preview } = await buildPreview(input, deps);
	auditAction(actor, "route.preview", "ok", `route:${preview.fqdn}`);
	return { preview };
}

function plan(
	input: StoredRoute,
	d: Derived,
	inspection: RouteInspection | null,
	actor: ActionActor,
): WritePlan {
	return {
		action: PRIVATE_ROUTE_ACTION,
		version: VERSION,
		actor,
		target: `route:${d.fqdn}`,
		input,
		current: material(d, inspection),
		execute() {
			// Remote effects never run inside the SQLite approval transaction.
			throw new ActionFailure(500, "Remote action needs a claimed approval");
		},
	};
}

/** What the owner can pick for a route: DNS servers that host the zone, and NPM's lists. */
export interface RouteChoices {
	zone: string;
	fqdn: string;
	dns: { id: string; name: string; authoritative: boolean }[];
	proxies: {
		id: string;
		name: string;
		choices: NpmChoices;
	}[];
}

/**
 * Read-only reads for the setup plan card, inside the signed-in owner's request: which saved
 * Technitium servers host the zone, and each saved NPM's certificates, access lists and hosts.
 * A connection that cannot be read is left out.
 */
export async function privateRouteChoices(
	label: string,
	fetchImpl?: typeof fetch,
): Promise<RouteChoices> {
	requireSignedIn();
	const snap = readKnowledgeSnapshotFromDb();
	const zone = (snap.network?.domain ?? "").toLowerCase();
	if (!zonePattern.test(zone))
		throw new ActionFailure(409, "Inventory has no private zone");
	const fqdn = `${label}.${zone}`;
	const { technitiumHostsZone, readNpmChoices } = await driver();
	const rows = db.select().from(providersTable).all();
	const choices: RouteChoices = { zone, fqdn, dns: [], proxies: [] };
	for (const row of rows) {
		if (row.driver !== "technitium" && row.driver !== "npm") continue;
		try {
			const connection = loadConnection(row.id, row.driver);
			const config = openConfig(connection);
			const own = fetchFor([connection], fetchImpl);
			if (row.driver === "technitium")
				choices.dns.push({
					id: row.id,
					name: row.name,
					authoritative: await technitiumHostsZone(config, zone, own),
				});
			else
				choices.proxies.push({
					id: row.id,
					name: row.name,
					choices: await readNpmChoices(config, own),
				});
		} catch {
			// Unreadable now: not offered.
		}
	}
	return choices;
}

/** A route that needs no choice from the owner, and in plain words what stands in the way. */
export interface RouteSuggestion {
	dns?: { id: string; name: string };
	https?: {
		providerId: string;
		name: string;
		/** The proxy's own address, which the private name then points to. */
		address: string;
		certificate: { id: number; name: string };
		accessList: { id: number; name: string };
	};
	/** Why there is no name, or no HTTPS, to offer. */
	problem?: string;
}

/**
 * What one confirmation can set up for a new name. Reads only. It proposes nothing: the review
 * shows it, and every step is previewed, planned and approved by its own rules afterwards.
 */
export async function suggestPrivateRoute(
	raw: unknown,
	deps?: PrivateRouteDeps,
): Promise<RouteSuggestion> {
	requireSignedIn();
	const { label } = parse(
		z.strictObject({ label: routePreviewInputSchema.shape.label }),
		raw,
	);
	await ensureKnowledgeBaseLoaded();
	const found = await privateRouteChoices(label, deps?.fetchImpl);
	const hosting = found.dns.filter((d) => d.authoritative);
	if (hosting.length !== 1)
		return {
			problem: hosting.length
				? `More than one saved Technitium connection hosts ${found.zone}. Choose one in route setup.`
				: `No saved Technitium connection that answers hosts ${found.zone}.`,
		};
	const dns = { id: hosting[0].id, name: hosting[0].name };
	const ingress = readKnowledgeSnapshotFromDb().network?.wildcardTarget;
	if (!ingress || !isPrivateIpv4(ingress))
		return { dns, problem: "No private address of your proxy is recorded." };
	const atIngress = found.proxies.filter(
		({ id }) => new URL(loadConnection(id, "npm").origin).hostname === ingress,
	);
	if (atIngress.length !== 1)
		return {
			dns,
			problem: atIngress.length
				? `More than one saved NGINX Proxy Manager connection uses ${ingress}. Choose one in route setup.`
				: `No saved NGINX Proxy Manager connection answers at ${ingress}.`,
		};
	const [proxy] = atIngress;
	const { npmDefaults } = await driver();
	const { certificates, certificateId, accessListId } = npmDefaults(
		proxy.choices,
		found,
	);
	const certificate = certificates.find(({ id }) => id === certificateId);
	const accessList = proxy.choices.accessLists.find(
		({ id }) => id === accessListId,
	);
	if (!certificate || !accessList)
		return {
			dns,
			problem: `Your existing private routes do not show which ${certificate ? "access list" : "certificate"} to use, so choose it in route setup.`,
		};
	return {
		dns,
		https: {
			providerId: proxy.id,
			name: proxy.name,
			address: ingress,
			certificate: { id: certificate.id, name: certificate.name },
			accessList,
		},
	};
}

/** Store a pending plan bound to the exact preview revision. For the owner's own session only. */
export async function proposePrivateRoute(
	raw: unknown,
	actor: ActionActor,
	deps?: PrivateRouteDeps,
) {
	if (actor === "mcp") throw new ActionFailure(404, "Unknown action");
	requireSignedIn(actor);
	const input = parse(provisionRouteInputSchema, raw);
	const { revision, ...previewInput } = input;
	try {
		const { preview, d, inspection } = await buildPreview(previewInput, deps);
		if (preview.revision !== revision)
			throw new ActionFailure(
				409,
				"Route changed since the preview; preview it again",
			);
		if (!preview.canApply)
			throw new ActionFailure(409, preview.reason ?? "Route cannot be applied");
		const { fqdn: name, recordIp, upstream, dns, proxy } = preview;
		const stored = {
			...input,
			shown: { name, recordIp, upstream, dns, proxy },
		};
		const job = proposeAction(plan(stored, d, inspection, actor));
		// The action registry records the assistant's own calls.
		if (actor === "ui") auditAction(actor, PRIVATE_ROUTE_ACTION, "ok", job.id);
		return { job };
	} catch (error) {
		if (actor === "ui") auditAction(actor, PRIVATE_ROUTE_ACTION, "denied");
		throw error;
	}
}

/**
 * What the plan's stored preview found in place, for its approval card. It contacts nothing;
 * approval checks the providers again. Null when the route only creates.
 */
export function routeInForce(raw: unknown, proposedAt?: Date) {
	const { shown } = parse(storedRouteSchema, raw);
	const seenAt = previewSeenAt(proposedAt);
	if (!shown) throw new ActionFailure(409, "The plan holds no preview");
	const { dns, proxy, recordIp, upstream } = shown;
	if (dns !== "matching" && proxy !== "matching") return null;
	const found = (state: string, value: string) =>
		state === "matching" ? `${value}, as planned` : "None";
	return {
		addressRecord: found(dns, recordIp),
		...(proxy !== "off" && { proxyHost: found(proxy, upstream) }),
		seenAt,
	};
}

function refuse(): never {
	throw new ActionFailure(409, "Plan is no longer pending");
}

// The server build loads its code more than once, so the set is shared through the global object.
const writesKey = Symbol.for("ancharr.caddy-route-writes");
const writesHolder = globalThis as { [writesKey]?: Set<string> };
writesHolder[writesKey] ??= new Set();
/** The Caddy endpoints an approval is writing to right now. */
const caddyWrites = writesHolder[writesKey];

const stepToken = /^[\w.:-]{1,64}$/;
const resourceToken = /^[\w.:/-]{1,256}$/;

function manualGuidance(d: Derived) {
	const proxy = !d.input.proxy
		? ""
		: d.proxyConnection?.driver === "caddy"
			? ` In Caddy, look for a route for ${d.fqdn} forwarding to ${upstreamText(d)}.`
			: ` In NGINX Proxy Manager, look for a proxy host ${d.fqdn} forwarding to ${upstreamText(d)}.`;
	return `Outcome unknown. In Technitium DNS, open zone ${d.zone} and look for an A record ${d.fqdn} pointing to ${d.recordIp}.${proxy} Ancharr will not retry this change. To undo it, remove only entries that match these exact values.`;
}

/**
 * Two-phase approval: the plan hash first, then a fresh local and live recheck, a one-shot
 * claim in SQLite, a single adapter apply with read-back, then settle. Never retried; doubt is
 * recorded as unverified.
 */
export async function approvePrivateRoute(
	id: string,
	planHash: string,
	job: { inputJson: string; status: string },
	acting: ActingOwner,
	deps?: PrivateRouteDeps,
) {
	requireSignedIn();
	// A settled job replays its receipt without touching any provider.
	if (job.status !== "pending") {
		const claim = claimAction(id, planHash, refuse);
		if ("replay" in claim) return claim.replay;
		refuse();
	}
	// A wrong, decided or expired approval is refused before any provider is read for it.
	const open = checkApproval(id, planHash);
	if ("replay" in open) return open.replay;
	const parsed = storedRouteSchema.safeParse(JSON.parse(job.inputJson));
	if (!parsed.success) throw new ActionFailure(409, "Approval does not match");
	const input = parsed.data;
	const { revision: _revision, shown: _shown, ...previewInput } = input;

	// 1. Fresh recheck outside any transaction. A failed read leaves the plan pending.
	await ensureKnowledgeBaseLoaded();
	const d = derive(previewInput);
	const before = await inspectLive(d, deps);

	// Load the adapter before the claim so a load failure leaves the plan pending.
	const apply = await loadApply(deps);

	// Asked again after the waits above: the session, role, organization or open request may be gone.
	await requireAdmin();
	// One write to a Caddy at a time, before either provider is changed.
	const held =
		d.proxyConnection?.driver === "caddy"
			? d.proxyConnection.origin
			: undefined;
	if (held && caddyWrites.has(held))
		throw new ActionFailure(
			409,
			"Another route is being written to this Caddy; approve again when it has finished",
		);
	if (held) caddyWrites.add(held);
	try {
		return await claimAndApply({
			id,
			planHash,
			input,
			previewInput,
			before,
			apply,
			acting,
			deps,
		});
	} finally {
		if (held) caddyWrites.delete(held);
	}
}

/** Steps 2 to 4 of an approval. Nothing is awaited before the claim. */
async function claimAndApply({
	id,
	planHash,
	input,
	previewInput,
	before,
	apply,
	acting,
	deps,
}: {
	id: string;
	planHash: string;
	input: StoredRoute;
	previewInput: PreviewInput;
	before: RouteInspection | null;
	apply: Apply;
	acting: ActingOwner;
	deps?: PrivateRouteDeps;
}) {
	// 2. One-shot claim: inventory and connections are re-derived under the write lock.
	let claimedPlan: Derived | undefined;
	let claimedSpec: RouteSpec | undefined;
	const claim = claimAction(id, planHash, (name, storedInput, actor) => {
		if (name !== PRIVATE_ROUTE_ACTION || actor === "mcp")
			throw new ActionFailure(409, "Approval does not match");
		if (JSON.stringify(storedInput) !== JSON.stringify(input))
			throw new ActionFailure(409, "Approval does not match");
		const fresh = derive(previewInput);
		if (!canApply(fresh, before)) throw new ActionFailure(409, "Route changed");
		const freshSpec = spec(fresh);
		claimedPlan = fresh;
		claimedSpec = freshSpec;
		return plan(input, fresh, before, actor);
	});
	if ("replay" in claim) return claim.replay;
	if (!before || !claimedPlan || !claimedSpec) refuse();
	const d = claimedPlan;
	const routeSpec = claimedSpec;

	// 3. Exactly one adapter apply. It rechecks before writes and never overwrites or deletes.
	// A step that cannot be journaled throws, so the adapter stops before any untraced write.
	const step = (name: string, status: string, resourceId?: string) => {
		const valid = stepToken.test(name) && stepToken.test(status);
		recordRunningStep(
			id,
			valid ? `route.${name}` : "route.step",
			valid ? status : "unknown",
			resourceId && resourceToken.test(resourceId) ? resourceId : undefined,
		);
	};
	const claimed = digest(localMaterial(d));
	let status: "succeeded" | "failed" | "unverified";
	let guidance: string;
	try {
		const outcome = await apply(
			routeSpec,
			before,
			step,
			fetchFor([d.dnsConnection, d.proxyConnection], deps?.fetchImpl),
		);
		status =
			outcome?.status === "succeeded" || outcome?.status === "failed"
				? outcome.status
				: "unverified";
		guidance = safeText(outcome?.guidance, manualGuidance(d));
	} catch {
		status = "unverified";
		guidance = manualGuidance(d);
	}

	// 4. Record to the KB only what the adapter verified by read-back.
	let kbRecorded = false;
	if (status === "succeeded") {
		try {
			await recordVerifiedRoute(
				{
					targetType: d.target.type,
					targetId: d.target.id,
					fqdn: d.fqdn,
					recordIp: d.recordIp,
					upstream: upstreamText(d),
					proxied: Boolean(d.input.proxy),
				},
				() => {
					// Atomic with the KB write: the target, connections and collisions are unchanged.
					if (digest(localMaterial(derive(previewInput))) !== claimed)
						throw new Error("Route target changed during apply");
				},
				acting,
			);
			kbRecorded = true;
		} catch {
			status = "unverified";
			guidance = `${guidance} The provider changes were verified, but the target, its connections or the knowledge base changed meanwhile, so Ancharr did not record ${d.fqdn}; check the route and record it by hand.`;
		}
	}
	return settleAction(id, {
		status,
		applied: status === "succeeded" ? "accepted" : "unknown",
		resourceId: `route:${d.fqdn}`,
		result: {
			targetType: d.target.type,
			targetId: d.target.id,
			fqdn: d.fqdn,
			recordIp: d.recordIp,
			upstream: upstreamText(d),
			zone: d.zone,
			dns: before.dns,
			proxy: before.proxy,
			outcome: status,
			guidance,
			kbRecorded,
			...(status === "succeeded" && { verifiedAt: new Date().toISOString() }),
		},
	});
}

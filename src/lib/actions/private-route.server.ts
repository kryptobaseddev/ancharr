import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "#/db";
import { providers as providersTable } from "#/db/schema";
import {
	type ProviderConfig,
	validateProviderOrigin,
} from "#/lib/adapters/provider-fetch.server";
import type { Driver } from "#/lib/adapters/providers";
import {
	decodeCredentials,
	parseStoredConfig,
} from "#/lib/adapters/registry.server";
import type {
	RouteInspection,
	RouteSpec,
} from "#/lib/adapters/route-providers.server";
import { auditUserId } from "#/lib/audit-context.server";
import { assertSafeKnowledge } from "#/lib/kb/archive";
import {
	ensureKnowledgeBaseLoaded,
	isOwnRouteFact,
	privateRouteFactSlug,
	readKnowledgeSnapshotFromDb,
	recordVerifiedRoute,
} from "#/lib/kb/engine.server";
import {
	type ActionActor,
	ActionFailure,
	auditAction,
	claimAction,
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
			accessListId: npmId,
			certificateId: npmId,
		})
		.optional(),
});
type PreviewInput = z.output<typeof routePreviewInputSchema>;

export const provisionRouteInputSchema = z.strictObject({
	...routePreviewInputSchema.shape,
	revision: z.string().regex(/^[0-9a-f]{64}$/),
});
type ProvisionInput = z.output<typeof provisionRouteInputSchema>;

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
function requireSignedIn() {
	if (!auditUserId()) throw new ActionFailure(403, "Admin role required");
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
	const { credentialsEnc } = parseStoredConfig(row.configJson);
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
type Connection = ReturnType<typeof loadConnection>;

function openConfig(connection: Connection): ProviderConfig {
	let credentials: { identity?: string; token?: string };
	try {
		credentials = decodeCredentials(connection.id, connection.credentialsEnc);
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

/** Canonical RFC 1918 IPv4 literal, using the shared provider address rule. */
function privateIpv4(value: string | null | undefined): string | null {
	if (!value || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return null;
	try {
		return new URL(validateProviderOrigin("npm", `http://${value}`))
			.hostname === value
			? value
			: null;
	} catch {
		return null;
	}
}

const zonePattern =
	/^(?=.{1,190}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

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
	if (!privateIpv4(target.ip))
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
		ingress = privateIpv4(snap.network?.wildcardTarget);
		if (!ingress)
			throw new ActionFailure(409, "Inventory has no private ingress address");
		proxyConnection = loadConnection(input.proxy.providerId, "npm");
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
				accessListId: input.proxy.accessListId,
				certificateId: input.proxy.certificateId,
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
	return {
		zone: d.zone,
		fqdn: d.fqdn,
		recordIp: d.recordIp,
		upstream: d.upstream,
		dns: openConfig(d.dnsConnection),
		...(d.input.proxy &&
			d.proxyConnection && {
				proxy: {
					config: openConfig(d.proxyConnection),
					accessListId: d.input.proxy.accessListId,
					certificateId: d.input.proxy.certificateId,
				},
			}),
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
		raw = await inspect(routeSpec, deps?.fetchImpl);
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
) {
	requireSignedIn();
	const input = parse(routePreviewInputSchema, raw);
	const { preview } = await buildPreview(input, deps);
	auditAction("ui", "route.preview", "ok", `route:${preview.fqdn}`);
	return { preview };
}

function plan(
	input: ProvisionInput,
	d: Derived,
	inspection: RouteInspection | null,
): WritePlan {
	return {
		action: PRIVATE_ROUTE_ACTION,
		version: VERSION,
		actor: "ui",
		target: `route:${d.fqdn}`,
		input,
		current: material(d, inspection),
		execute() {
			// Remote effects never run inside the SQLite approval transaction.
			throw new ActionFailure(500, "Remote action needs a claimed approval");
		},
	};
}

/** Store a pending plan bound to the exact preview revision. Admin UI only. */
export async function proposePrivateRoute(
	raw: unknown,
	actor: ActionActor,
	deps?: PrivateRouteDeps,
) {
	if (actor !== "ui") throw new ActionFailure(404, "Unknown action");
	requireSignedIn();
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
		const job = proposeAction(plan(input, d, inspection));
		auditAction(actor, PRIVATE_ROUTE_ACTION, "ok", job.id);
		return { job };
	} catch (error) {
		auditAction(actor, PRIVATE_ROUTE_ACTION, "denied");
		throw error;
	}
}

function refuse(): never {
	throw new ActionFailure(409, "Plan is no longer pending");
}

const stepToken = /^[\w.:-]{1,64}$/;
const resourceToken = /^[\w.:/-]{1,256}$/;

function manualGuidance(d: Derived) {
	const proxy = d.input.proxy
		? ` In NGINX Proxy Manager, look for a proxy host ${d.fqdn} forwarding to ${upstreamText(d)}.`
		: "";
	return `Outcome unknown. In Technitium DNS, open zone ${d.zone} and look for an A record ${d.fqdn} pointing to ${d.recordIp}.${proxy} Ancharr will not retry this change. To undo it, remove only entries that match these exact values.`;
}

/**
 * Two-phase approval: fresh local and live recheck, one-shot claim in SQLite, a single
 * adapter apply with read-back, then settle. Never retried; doubt is recorded as unverified.
 */
export async function approvePrivateRoute(
	id: string,
	planHash: string,
	job: { inputJson: string; status: string },
	deps?: PrivateRouteDeps,
) {
	requireSignedIn();
	// A settled job replays its receipt without touching any provider.
	if (job.status !== "pending") {
		const claim = claimAction(id, planHash, refuse);
		if ("replay" in claim) return claim.replay;
		refuse();
	}
	const parsed = provisionRouteInputSchema.safeParse(JSON.parse(job.inputJson));
	if (!parsed.success) throw new ActionFailure(409, "Approval does not match");
	const input = parsed.data;
	const { revision: _revision, ...previewInput } = input;

	// 1. Fresh recheck outside any transaction. A failed read leaves the plan pending.
	await ensureKnowledgeBaseLoaded();
	const d = derive(previewInput);
	const routeSpec = d.conflict ? null : spec(d);
	const before = await inspectLive(d, deps);

	// Load the adapter before the claim so a load failure leaves the plan pending.
	const apply = await loadApply(deps);

	// 2. One-shot claim: inventory and connections are re-derived under the write lock.
	const claim = claimAction(id, planHash, (name, storedInput, actor) => {
		if (name !== PRIVATE_ROUTE_ACTION || actor !== "ui")
			throw new ActionFailure(409, "Approval does not match");
		if (JSON.stringify(storedInput) !== JSON.stringify(input))
			throw new ActionFailure(409, "Approval does not match");
		const fresh = derive(previewInput);
		if (!canApply(fresh, before)) throw new ActionFailure(409, "Route changed");
		return plan(input, fresh, before);
	});
	if ("replay" in claim) return claim.replay;
	if (!before || !routeSpec) refuse();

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
		const outcome = await apply(routeSpec, before, step, deps?.fetchImpl);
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
			recordVerifiedRoute(
				{
					targetType: d.target.type,
					targetId: d.target.id,
					fqdn: d.fqdn,
					recordIp: d.recordIp,
					upstream: upstreamText(d),
					proxied: Boolean(d.input.proxy),
				},
				"ui",
				() => {
					// Atomic with the KB write: the target, connections and collisions are unchanged.
					if (digest(localMaterial(derive(previewInput))) !== claimed)
						throw new Error("Route target changed during apply");
				},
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

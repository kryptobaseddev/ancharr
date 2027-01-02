import { createHash } from "node:crypto";
import { and, eq, gte, ne, or } from "drizzle-orm";
import { z } from "zod";

import { currentOrganization, db, HOME_ORGANIZATION } from "#/db";
import { jobSteps, jobs, providers as providersTable } from "#/db/schema";
import { dockerRestartTokenConflict } from "#/lib/adapters/docker-token.server";
import { validateProviderOrigin } from "#/lib/adapters/provider-fetch.server";
import {
	decodeCredentials,
	parseStoredConfig,
	savedTailscaleTagCredentialConflict,
} from "#/lib/adapters/registry.server";
import {
	auditUserId,
	mayActNow,
	signedInRequest,
	signedInUserId,
} from "#/lib/audit-context.server";
import { isStillAdmin } from "#/lib/auth.server";
import {
	ensureKnowledgeBaseLoaded,
	readKnowledgeSnapshotFromDb,
} from "#/lib/kb/engine.server";
import { isNasRole } from "#/lib/match-providers";
import { accountAccess } from "#/lib/organization.server";
import { hasMasterKey } from "#/lib/secrets.server";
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

/** Registry name of the one Tailscale write; approvals are routed here by this name. */
export const TAILSCALE_TAG_ACTION = "tag_tailscale_nas";
/** The only tag Ancharr ever writes. Never caller supplied. */
export const NAS_TAG = "tag:nas";
const VERSION = 1;
const ORIGIN = "https://api.tailscale.com";
const TIMEOUT_MS = 5_000;
const MAX_BYTES = 256 * 1024;
/** Longest a claimed write may block another approval; one write and two reads take at most ~15 s. */
const WRITE_LOCK_MS = 2 * 60_000;

/** The host-installed write token belongs only to the home organization and requires TLS verification. */
export function tailscaleTaggingEnabled(): boolean {
	return (
		currentOrganization() === HOME_ORGANIZATION &&
		process.env.ANCHARR_TAILSCALE_TAGGING === "true" &&
		process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0"
	);
}

/** Whether the admin UI may offer tagging: flag, TLS checks, dedicated write key, and sealed read credentials. */
export function tailscaleTaggingAvailable(): boolean {
	return (
		tailscaleTaggingEnabled() &&
		process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" &&
		Boolean(process.env.ANCHARR_TAILSCALE_TAG_TOKEN?.trim()) &&
		hasMasterKey()
	);
}

const ids = {
	providerId: z.string().trim().min(1).max(128),
	hostId: z.string().regex(/^[\w.-]{1,128}$/),
	// Official preferred device identifier, for example "n292kg92CNTRL".
	nodeId: z.string().regex(/^[A-Za-z0-9]{1,64}$/),
};

/** IDs only: no URL, method, transport or tag is accepted. */
export const tailscaleTagPreviewInputSchema = z.strictObject(ids);
type PreviewInput = z.output<typeof tailscaleTagPreviewInputSchema>;

export const tailscaleTagInputSchema = z.strictObject({
	...ids,
	revision: z.string().regex(/^[0-9a-f]{64}$/),
	acknowledgeOwnership: z.literal(true),
	confirmName: z.string().min(1).max(253),
});

/** The assistant may propose a preview. Only the owner types the name and accepts the effects. */
export const tailscaleTagProposalSchema = z.strictObject({
	...ids,
	revision: z.string().regex(/^[0-9a-f]{64}$/),
});
/** What the server itself read when it made the plan, for the owner to see before approving. */
const shownSchema = z.strictObject({
	device: z.string(),
	replacesUser: z.string(),
	tag: z.literal(NAS_TAG),
});
/** What a plan stores. Those filed from the form before the preview was kept have none. */
const storedSchema = z.union([
	tailscaleTagInputSchema.extend({ shown: shownSchema.optional() }),
	tailscaleTagProposalSchema.extend({ shown: shownSchema }),
]);
type TagInput = z.output<typeof storedSchema>;

/** The owner's typed confirmation of a proposal the assistant made. */
export const tailscaleTagConfirmSchema = tailscaleTagInputSchema.pick({
	acknowledgeOwnership: true,
	confirmName: true,
});

/** Injected transport for synthetic tests. Production uses global fetch to the fixed origin only. */
export interface TailscaleTagDeps {
	tailscaleFetch?: typeof fetch;
}

function requireEnabled() {
	if (!tailscaleTaggingAvailable())
		throw new ActionFailure(404, "Unknown action");
}

/** The administrator themselves, or the one whose chat the assistant is previewing for. */
function requireSignedIn(actor: ActionActor = "ui"): string {
	const userId = actor === "hub-ai" ? auditUserId() : signedInUserId();
	if (!userId) throw new ActionFailure(403, "Admin role required");
	return userId;
}

/** Revalidate the real request owner and current organization immediately before a write. */
async function requireTagAdmin(): Promise<void> {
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

/** Recorded NAS host from local inventory only; no hostname or IP matching against the tailnet. */
function loadHost(hostId: string) {
	const host = readKnowledgeSnapshotFromDb().hosts.find((h) => h.id === hostId);
	if (!host || host.status === "planned")
		throw new ActionFailure(404, "Recorded host not found");
	if (!isNasRole(host.role))
		throw new ActionFailure(409, "Host is not recorded as a NAS");
	return { id: host.id, name: host.name, ip: host.ip, role: host.role };
}

/** Owner-saved Tailscale connection whose last reading listed this exact node. */
function loadConnection(providerId: string, nodeId: string) {
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, providerId))
		.get();
	if (!row || row.driver !== "tailscale")
		throw new ActionFailure(404, "Tailscale connection not found");
	if (!row.enabled)
		throw new ActionFailure(409, "Tailscale connection is turned off");
	try {
		if (validateProviderOrigin("tailscale", row.baseUrl) !== ORIGIN)
			throw new Error();
	} catch {
		throw new ActionFailure(409, "Tailscale connection address is not allowed");
	}
	const { credentialsEnc, reading } = parseStoredConfig(row.configJson);
	if (!credentialsEnc)
		throw new ActionFailure(
			409,
			"Tailscale connection has no saved credentials",
		);
	if (
		!reading?.ok ||
		!reading.items.some((item) => item.id === `node:${nodeId}`)
	)
		throw new ActionFailure(
			409,
			"Node is not in this connection's latest check; run Check and pick it again",
		);
	return {
		id: row.id,
		credentialsEnc,
		// Binds the exact connection and sealed credential, never the opened value.
		fingerprint: digest([row.id, row.driver, row.baseUrl, credentialsEnc]),
	};
}
type Connection = ReturnType<typeof loadConnection>;

function openToken(connection: Connection): string {
	try {
		const { token } = decodeCredentials(
			connection.id,
			connection.credentialsEnc,
		);
		if (token) return token;
	} catch {
		// fall through to a public message
	}
	throw new ActionFailure(409, "Saved connection credentials are unavailable");
}

/** A separately configured, server-only key keeps the saved inventory key read-only. */
function openTagToken(readToken: string): string {
	const token =
		currentOrganization() === HOME_ORGANIZATION
			? process.env.ANCHARR_TAILSCALE_TAG_TOKEN?.trim()
			: undefined;
	const reusedHostToken = [
		process.env.ANCHARR_DOCKER_RESTART_TOKEN,
		process.env.ANCHARR_CADDY_ROUTE_TOKEN,
	].some(
		(other) =>
			dockerRestartTokenConflict(token, other) ||
			dockerRestartTokenConflict(other, token),
	);
	let reusedSavedToken = false;
	if (token) {
		try {
			reusedSavedToken = savedTailscaleTagCredentialConflict(token) !== null;
		} catch {
			throw new ActionFailure(
				409,
				"Saved connection credentials are unavailable",
			);
		}
	}
	const reusedReadToken =
		token === readToken.trim() ||
		Boolean(
			dockerRestartTokenConflict(readToken, token) ||
				dockerRestartTokenConflict(token, readToken),
		);
	if (!token || reusedReadToken || reusedHostToken || reusedSavedToken)
		throw new ActionFailure(
			409,
			"Tailscale tagging requires a dedicated write token distinct from the saved credentials of every organization and other host write tokens",
		);
	return token;
}

function tagTokenFingerprint(): string {
	return digest(process.env.ANCHARR_TAILSCALE_TAG_TOKEN?.trim() ?? "");
}

const text = (max: number) => z.string().max(max);
/** Documented Device fields only. `tags` is omitted for untagged personal devices. */
const deviceSchema = z.looseObject({
	id: text(64).optional(),
	nodeId: text(64),
	name: text(253).default(""),
	hostname: text(253).default(""),
	user: text(320).default(""),
	os: text(64).default(""),
	tags: z.array(text(128)).max(64).optional(),
	authorized: z.boolean().default(false),
	isExternal: z.boolean().default(false),
	isEphemeral: z.boolean().default(false),
	keyExpiryDisabled: z.boolean().default(false),
	expires: text(64).optional(),
	addresses: z.array(text(64)).max(16).default([]),
	lastSeen: text(64).optional(),
});
type Device = z.output<typeof deviceSchema>;

class TransportError extends Error {
	constructor(readonly status: number | null) {
		super("Tailscale request failed");
	}
}

async function send(
	method: "GET" | "POST",
	path: string,
	token: string,
	deps?: TailscaleTagDeps,
	body?: string,
): Promise<{ status: number; text: string }> {
	const fetchImpl = deps?.tailscaleFetch ?? fetch;
	let response: Response;
	try {
		response = await fetchImpl(`${ORIGIN}${path}`, {
			method,
			headers: {
				accept: "application/json",
				authorization: `Bearer ${token}`,
				...(body && { "content-type": "application/json" }),
			},
			body,
			redirect: "error",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	} catch {
		throw new TransportError(null);
	}
	const reader = response.body?.getReader();
	let raw = "";
	if (reader) {
		const decoder = new TextDecoder();
		let bytes = 0;
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				bytes += value.byteLength;
				if (bytes > MAX_BYTES) {
					await reader.cancel();
					throw new TransportError(response.status);
				}
				raw += decoder.decode(value, { stream: true });
			}
		} catch {
			throw new TransportError(response.status);
		}
	}
	return { status: response.status, text: raw };
}

/** Read-only: GET /api/v2/device/{nodeId} (devices:core:read). */
async function readDevice(
	nodeId: string,
	token: string,
	deps?: TailscaleTagDeps,
): Promise<Device> {
	let res: { status: number; text: string };
	try {
		res = await send("GET", `/api/v2/device/${nodeId}`, token, deps);
	} catch {
		throw new ActionFailure(
			502,
			"Could not read the Tailscale device; try again",
		);
	}
	if (res.status === 404)
		throw new ActionFailure(404, "Tailscale device not found");
	if (res.status !== 200)
		throw new ActionFailure(
			502,
			"Could not read the Tailscale device; try again",
		);
	let parsed: Device;
	try {
		parsed = deviceSchema.parse(JSON.parse(res.text));
	} catch {
		throw new ActionFailure(502, "Tailscale returned an unexpected device");
	}
	if (parsed.nodeId !== nodeId)
		throw new ActionFailure(502, "Tailscale returned a different device");
	return parsed;
}

/** Stable identity and state only: no lastSeen, heartbeat or address order. */
function nodeState(device: Device, now = Date.now()) {
	const expires = device.expires ?? null;
	const expired =
		!device.keyExpiryDisabled && (!expires || !(Date.parse(expires) > now));
	return {
		nodeId: device.nodeId,
		id: device.id ?? null,
		name: device.name,
		hostname: device.hostname,
		user: device.user,
		os: device.os,
		tags: [...(device.tags ?? [])].sort(),
		authorized: device.authorized,
		isExternal: device.isExternal,
		isEphemeral: device.isEphemeral,
		keyExpiryDisabled: device.keyExpiryDisabled,
		expires,
		expired,
	};
}
type NodeState = ReturnType<typeof nodeState>;

function refusal(node: NodeState): string | undefined {
	if (node.isExternal)
		return "Shared-in devices cannot be tagged from this tailnet";
	if (node.tags.length)
		return "Device already has tags; Ancharr never replaces tags";
	// Tagged devices report the "tagged-devices" sentinel instead of a person.
	if (!node.user.trim() || /^tagged-devices(?:@|$)/i.test(node.user.trim()))
		return "Device has no owning user";
	if (!node.authorized) return "Device is not authorized in the tailnet";
	if (node.expired) return "Device key has expired; re-authenticate it first";
	if (node.isEphemeral) return "Ephemeral devices cannot be tagged as a NAS";
	if (!node.name) return "Device has no name to confirm";
	return undefined;
}

function local(input: PreviewInput, actor: ActionActor = "ui") {
	const userId = requireSignedIn(actor);
	return {
		actor: userId,
		host: loadHost(input.hostId),
		connection: loadConnection(input.providerId, input.nodeId),
	};
}
type Local = ReturnType<typeof local>;

function material(l: Local, node: NodeState) {
	return {
		actor: l.actor,
		host: l.host,
		provider: l.connection.fingerprint,
		writeCredential: tagTokenFingerprint(),
		node,
		tag: NAS_TAG,
	};
}

async function buildPreview(
	input: PreviewInput,
	deps?: TailscaleTagDeps,
	actor?: ActionActor,
) {
	await ensureKnowledgeBaseLoaded();
	const l = local(input, actor);
	const token = openToken(l.connection);
	openTagToken(token);
	const device = await readDevice(input.nodeId, token, deps);
	requireEnabled();
	const node = nodeState(device);
	const reason = refusal(node);
	const preview = {
		input: {
			providerId: input.providerId,
			hostId: input.hostId,
			nodeId: input.nodeId,
		},
		host: l.host,
		node: {
			nodeId: node.nodeId,
			name: node.name,
			hostname: node.hostname,
			os: node.os,
			user: node.user,
			tags: node.tags,
			authorized: node.authorized,
			isExternal: node.isExternal,
			keyExpiryDisabled: node.keyExpiryDisabled,
			expires: node.expires,
			// Display only; not part of the revision.
			addresses: [...device.addresses].sort(),
			lastSeen: device.lastSeen ?? null,
		},
		tag: NAS_TAG,
		confirmName: node.name,
		effects: [
			`Replaces the device's user identity (${node.user || "none"}) with ${NAS_TAG}; tag owners then own it`,
			"Access follows your tailnet policy for tag:nas; this cannot be undone by removing all tags",
			"Key expiry stays as it is until the device re-authenticates",
			"No ACL, route, DNS, key or other device change",
			"Tailscale has no conditional write: do not edit this device elsewhere until Ancharr reports the result",
		],
		canApply: !reason,
		...(reason && { reason }),
		revision: digest(material(l, node)),
	};
	return { preview, l, node };
}

/** Admin UI preview: local inventory plus one read-only device GET. */
export async function previewTailscaleTag(
	raw: unknown,
	deps?: TailscaleTagDeps,
	actor: ActionActor = "ui",
) {
	requireEnabled();
	requireSignedIn(actor);
	const input = parse(tailscaleTagPreviewInputSchema, raw);
	const { preview } = await buildPreview(input, deps, actor);
	auditAction(
		actor,
		"tailscale.tag.preview",
		"ok",
		`tailscale-node:${input.nodeId}`,
	);
	return { preview };
}

function plan(
	input: TagInput,
	l: Local,
	node: NodeState,
	actor: ActionActor,
): WritePlan {
	return {
		action: TAILSCALE_TAG_ACTION,
		version: VERSION,
		actor,
		target: `tailscale-node:${input.nodeId}`,
		input,
		current: material(l, node),
		execute() {
			throw new ActionFailure(500, "Remote action needs a claimed approval");
		},
	};
}

/**
 * Store a pending plan bound to the preview revision. The owner's own plan carries the ownership
 * acknowledgement and typed name; the assistant's waits for them until the owner approves it.
 */
export async function proposeTailscaleTag(
	raw: unknown,
	actor: ActionActor,
	deps?: TailscaleTagDeps,
) {
	requireEnabled();
	if (actor === "mcp") throw new ActionFailure(404, "Unknown action");
	requireSignedIn(actor);
	const confirmed = actor === "ui" ? parse(tailscaleTagInputSchema, raw) : null;
	const input = confirmed ?? parse(tailscaleTagProposalSchema, raw);
	try {
		const { preview, l, node } = await buildPreview(input, deps, actor);
		if (preview.revision !== input.revision)
			throw new ActionFailure(
				409,
				"Device changed since the preview; preview it again",
			);
		if (!preview.canApply)
			throw new ActionFailure(409, preview.reason ?? "Device cannot be tagged");
		if (confirmed && confirmed.confirmName !== node.name)
			throw new ActionFailure(409, "Typed device name does not match");
		if (actor === "hub-ai") {
			if (!(await mayActNow()))
				throw new ActionFailure(403, "Admin role required");
		} else {
			await requireTagAdmin();
		}
		const shown = {
			device: node.name,
			replacesUser: node.user,
			tag: NAS_TAG,
		} as const;
		const stored: TagInput = { ...input, shown };
		const job = proposeAction(plan(stored, l, node, actor));
		// The action registry records the assistant's own calls.
		if (actor === "ui") auditAction(actor, TAILSCALE_TAG_ACTION, "ok", job.id);
		return { job };
	} catch (error) {
		if (actor === "ui") auditAction(actor, TAILSCALE_TAG_ACTION, "denied");
		throw error;
	}
}

/**
 * Whose device the plan's stored preview found, for its approval card. It contacts nothing;
 * approval reads the device again. Only an untagged device can be proposed.
 */
export function tagInForce(raw: unknown, proposedAt?: Date) {
	const { shown } = parse(storedSchema, raw);
	if (!shown) throw new ActionFailure(409, "The plan holds no preview");
	return {
		user: shown.replacesUser,
		tags: [],
		seenAt: previewSeenAt(proposedAt),
	};
}

/**
 * A receipt for the tagging form, which accepts only a plan with exactly the values it sent. The
 * stored preview stays in the plan and its hash, and the review list shows it.
 */
export function receiptForForm<
	T extends { action: string; actor: ActionActor; input: unknown },
>(job: T): T {
	if (job.action !== TAILSCALE_TAG_ACTION || job.actor !== "ui") return job;
	const { shown: _shown, ...input } = job.input as TagInput;
	return { ...job, input };
}

function refuse(): never {
	throw new ActionFailure(409, "Plan is no longer pending");
}

/**
 * Another approval for the same node overlaps this one: it was claimed or settled after this
 * approval's fresh read began (its write may postdate that read), or it is still running and was
 * claimed within the write lock window. A crashed attempt stops blocking after that window.
 */
function busy(id: string, target: string, readAt: Date) {
	const lockSince = new Date(Date.now() - WRITE_LOCK_MS);
	return Boolean(
		db
			.select({ id: jobs.id })
			.from(jobSteps)
			.innerJoin(jobs, eq(jobSteps.jobId, jobs.id))
			.where(
				and(
					eq(jobs.action, TAILSCALE_TAG_ACTION),
					eq(jobs.target, target),
					ne(jobs.id, id),
					or(
						// Settled after this read began: our read may predate its write.
						and(eq(jobSteps.name, "verify"), gte(jobSteps.createdAt, readAt)),
						and(
							eq(jobSteps.name, "approval"),
							eq(jobSteps.status, "approved"),
							or(
								gte(jobSteps.createdAt, readAt),
								and(
									eq(jobs.status, "running"),
									gte(jobSteps.createdAt, lockSince),
								),
							),
						),
					),
				),
			)
			.get(),
	);
}

function guidance(name: string, nodeId: string) {
	return `Outcome unknown. In the Tailscale admin console, open Machines, find ${name} (ID ${nodeId}) and check its tags. Ancharr will not retry. If it shows only ${NAS_TAG}, the device is tagged, though Ancharr cannot tell whether this attempt or another edit did it. Preview again before any new attempt.`;
}

/**
 * Fresh recheck, one-shot claim serialized per node, a single POST of exactly [tag:nas]
 * with no retries, then a read-back. Tailscale has no conditional write, so a change made
 * elsewhere between the final read and the POST cannot be excluded or detected; the
 * read-back shows only the resulting state.
 */
export async function approveTailscaleTag(
	id: string,
	planHash: string,
	job: { inputJson: string; status: string },
	deps?: TailscaleTagDeps,
	confirm?: z.output<typeof tailscaleTagConfirmSchema>,
) {
	requireSignedIn();
	if (job.status !== "pending") {
		const claim = claimAction(id, planHash, refuse);
		if ("replay" in claim) return claim.replay;
		refuse();
	}
	requireEnabled();
	// A wrong, decided or expired approval is refused before any provider is read for it.
	const open = checkApproval(id, planHash);
	if ("replay" in open) return open.replay;
	const parsed = storedSchema.safeParse(JSON.parse(job.inputJson));
	if (!parsed.success) throw new ActionFailure(409, "Approval does not match");
	const input = parsed.data;
	const confirmed = "confirmName" in input ? input : confirm;
	if (
		!confirmed?.acknowledgeOwnership ||
		(input.shown && confirmed.confirmName !== input.shown.device)
	)
		throw new ActionFailure(400, "Type the device name to confirm this change");
	const target = `tailscale-node:${input.nodeId}`;

	// 1. Fresh read outside any transaction. A failed read leaves the plan pending.
	await ensureKnowledgeBaseLoaded();
	const l = local(input);
	const token = openToken(l.connection);
	const tagToken = openTagToken(token);
	const readAt = new Date();
	const before = nodeState(await readDevice(input.nodeId, token, deps));
	await requireTagAdmin();
	requireEnabled();

	// 2. One-shot claim under the SQLite write lock, re-deriving local state.
	const claim = claimAction(id, planHash, (name, storedInput, actor) => {
		if (name !== TAILSCALE_TAG_ACTION || actor === "mcp")
			throw new ActionFailure(409, "Approval does not match");
		if (JSON.stringify(storedInput) !== JSON.stringify(input))
			throw new ActionFailure(409, "Approval does not match");
		if (busy(id, target, readAt))
			throw new ActionFailure(
				409,
				"Another change for this device was just attempted",
			);
		if (refusal(before) || confirmed.confirmName !== before.name)
			throw new ActionFailure(409, "Device changed");
		return plan(input, local(input), before, actor);
	});
	if ("replay" in claim) return claim.replay;

	const step = (name: string, status: string) =>
		recordRunningStep(id, `tailscale.${name}`, status, target);

	// 3. Exactly one write. Journaled first so a crash leaves a traced, unknown outcome.
	step("write", "sending");
	let write: "accepted" | "rejected" | "unknown";
	try {
		const res = await send(
			"POST",
			`/api/v2/device/${input.nodeId}/tags`,
			tagToken,
			deps,
			JSON.stringify({ tags: [NAS_TAG] }),
		);
		write =
			res.status === 200 || res.status === 204
				? "accepted"
				: res.status >= 400 && res.status < 500 && res.status !== 408
					? "rejected"
					: "unknown";
	} catch {
		write = "unknown";
	}
	step("write", write);

	// 4. Read-back decides the outcome.
	const after: NodeState | null = await readDevice(input.nodeId, token, deps)
		.then((device) => nodeState(device))
		.catch(() => null);
	// Same device as before: stable nodeId, legacy id and name must all still match.
	const same =
		after !== null &&
		after.nodeId === before.nodeId &&
		after.id === before.id &&
		after.name === before.name;
	const tagged = same && after.tags.length === 1 && after.tags[0] === NAS_TAG;
	const untouched = same && after.tags.length === 0;
	step("readback", tagged ? "tagged" : untouched ? "untagged" : "unknown");

	const status: "succeeded" | "failed" | "unverified" =
		write === "accepted" && tagged
			? "succeeded"
			: write === "rejected" && untouched
				? "failed"
				: "unverified";
	const text =
		status === "succeeded"
			? `Read-back confirms ${before.name} now has only ${NAS_TAG}.`
			: status === "failed"
				? `Tailscale refused the change and ${before.name} is still untagged. Check that ${NAS_TAG} exists in tagOwners and that the saved key may set it.`
				: guidance(before.name, input.nodeId);
	return settleAction(id, {
		status,
		applied: write,
		resourceId: target,
		result: {
			providerId: input.providerId,
			hostId: input.hostId,
			nodeId: input.nodeId,
			nodeName: before.name,
			previousUser: before.user,
			tag: NAS_TAG,
			outcome: status,
			guidance: text,
			...(status === "succeeded" && { verifiedAt: new Date().toISOString() }),
		},
	});
}

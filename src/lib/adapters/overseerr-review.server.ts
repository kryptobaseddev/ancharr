import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { providers as providersTable, providerWriteGrants } from "#/db/schema";
import {
	type ActionActor,
	ActionFailure,
	auditAction,
	claimAction,
	settleAction,
	type WritePlan,
} from "#/lib/actions/journal.server";
import { connectionRefusal } from "#/lib/discovery/approved-scope.server";
import { connectionOrigin } from "./pinned-fetch.server";
import { createProviderRequest, ProviderError } from "./provider-fetch.server";
import { requesterLabel } from "./providers";
import {
	listPublicProviders,
	openSavedConnection,
	parseStoredConfig,
} from "./registry.server";
import { upstreamsOf } from "./upstreams.server";

/** Registry name of the only Overseerr write; approvals are routed here by this name. */
export const OVERSEERR_REVIEW_ACTION = "overseerr_review_request";
const CAPABILITY = "overseerr.requests.review";

/** Overseerr MediaRequestStatus (server/constants/media.ts). */
const requestStatus: Record<number, string> = {
	1: "pending",
	2: "approved",
	3: "declined",
	4: "failed",
	5: "completed",
};
const PENDING = 1;
const targetStatus = { approve: [2, 5], decline: [3] } as const;

/** No address, path, credential or permission input: only a saved connection ID and exact request ID. */
export const overseerrReviewInputSchema = z.strictObject({
	providerId: z
		.string()
		.trim()
		.min(1)
		.max(128)
		.describe(
			"ID of a saved Overseerr connection from overseerr_list_requests",
		),
	requestId: z
		.int()
		.positive()
		.max(2_147_483_647)
		.describe("Exact pending Overseerr request ID"),
	decision: z.enum(["approve", "decline"]),
});
type ReviewInput = z.output<typeof overseerrReviewInputSchema>;

/** Injected transport for synthetic tests; production uses the platform fetch. */
export interface OverseerrReviewDeps {
	fetchImpl?: typeof fetch;
}

const liveRequestSchema = z.object({
	id: z.number(),
	status: z.number(),
	media: z
		.object({
			mediaType: z.enum(["movie", "tv"]).optional(),
			tmdbId: z.number().optional(),
		})
		.optional(),
});
type Identity = { mediaType: "movie" | "tv"; tmdbId: number };

function liveIdentity(
	media: z.output<typeof liveRequestSchema>["media"],
): Identity | null {
	const { mediaType, tmdbId } = media ?? {};
	return mediaType &&
		tmdbId !== undefined &&
		Number.isSafeInteger(tmdbId) &&
		tmdbId > 0
		? { mediaType, tmdbId }
		: null;
}

function readingIdentity(
	labels: Record<string, string> | undefined,
): Identity | null {
	const mediaType = labels?.mediaType;
	const tmdbId = Number(labels?.tmdbId);
	return (mediaType === "movie" || mediaType === "tv") &&
		/^\d{1,10}$/.test(labels?.tmdbId ?? "") &&
		Number.isSafeInteger(tmdbId) &&
		tmdbId > 0
		? { mediaType, tmdbId }
		: null;
}

type ProviderRow = typeof providersTable.$inferSelect;

function fingerprint(
	row: ProviderRow,
	stored: ReturnType<typeof parseStoredConfig>,
) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				row.id,
				row.driver,
				row.baseUrl,
				stored.credentialsEnc ?? null,
				// Only for a pinned connection, so a permission given to another one stays valid.
				...(stored.pin
					? [stored.pin.address, stored.pin.tlsKeySha256 ?? null]
					: []),
			]),
		)
		.digest("hex");
}

/** Resolve an owner-saved private Overseerr connection; never accepts a caller-supplied address. */
function loadConnection(providerId: string) {
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, providerId))
		.get();
	if (!row || row.driver !== "overseerr")
		throw new ActionFailure(404, "Overseerr connection not found");
	const stored = parseStoredConfig(row.configJson);
	let origin: string;
	try {
		origin = connectionOrigin("overseerr", row.baseUrl, stored.pin);
	} catch {
		throw new ActionFailure(409, "Overseerr connection address is not allowed");
	}
	const upstreams =
		(stored.pin && upstreamsOf(origin, stored.pin, listPublicProviders())) ??
		[];
	const refusal = connectionRefusal(origin, stored.pin?.address, upstreams);
	if (refusal) throw new ActionFailure(409, refusal);
	if (!stored.credentialsEnc)
		throw new ActionFailure(409, "Overseerr connection has no saved API key");
	return {
		row,
		origin,
		stored,
		fingerprint: fingerprint(row, stored),
	};
}
type Connection = ReturnType<typeof loadConnection>;

function reviewsEnabled(connection: Connection): boolean {
	const grant = db
		.select()
		.from(providerWriteGrants)
		.where(eq(providerWriteGrants.providerId, connection.row.id))
		.get();
	return (
		grant?.capability === CAPABILITY &&
		grant.fingerprint === connection.fingerprint
	);
}

function requireReviews(connection: Connection) {
	if (!reviewsEnabled(connection))
		throw new ActionFailure(
			409,
			"Request reviews are off for this Overseerr connection",
		);
}

function readingItemId(requestId: number) {
	return `overseerr:request:${requestId}`;
}

function plan(
	input: ReviewInput,
	connection: Connection,
	identity: Identity,
): Pick<WritePlan, "current" | "execute" | "target"> {
	return {
		target: `overseerr:${input.providerId}:request:${input.requestId}`,
		// The revision binds the exact connection, credential and pending state.
		current: {
			providerId: connection.row.id,
			fingerprint: connection.fingerprint,
			requestId: input.requestId,
			mediaType: identity.mediaType,
			tmdbId: identity.tmdbId,
			status: "pending",
		},
		execute() {
			// Remote effects never run inside the SQLite approval transaction.
			throw new ActionFailure(500, "Remote action needs a claimed approval");
		},
	};
}

/** Propose-time check against the last confirmed reading only. No provider call is made. */
export function prepareOverseerrReview(
	input: ReviewInput,
	_actor: ActionActor,
): Pick<WritePlan, "current" | "execute" | "target"> {
	const connection = loadConnection(input.providerId);
	requireReviews(connection);
	const listed = connection.stored.reading?.ok
		? connection.stored.reading.items.find(
				(item) =>
					item.kind === "request" && item.id === readingItemId(input.requestId),
			)
		: undefined;
	if (!listed)
		throw new ActionFailure(
			409,
			"Request is not pending in the last check; select Check and try again",
		);
	// The exact media identity the admin reviews is bound into the plan revision.
	const identity = readingIdentity(listed.labels);
	if (!identity)
		throw new ActionFailure(
			409,
			"Request has no media identity yet; select Check on the Overseerr connection and try again",
		);
	return plan(input, connection, identity);
}

/**
 * Every saved Overseerr connection with its opt-in state, plus pending requests from saved
 * readings. Connections are listed even when the last check failed or found nothing, so an
 * admin can always revoke reviews. No provider calls are made. Only the admin's own page is told
 * who asked: AI and agent keys are not.
 */
export async function listOverseerrRequests(
	_input?: unknown,
	actor?: ActionActor,
) {
	const rows = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.driver, "overseerr"))
		.all();
	const connections = rows.map((row) => {
		const reading = parseStoredConfig(row.configJson).reading;
		let enabled = false;
		try {
			enabled = reviewsEnabled(loadConnection(row.id));
		} catch {
			enabled = false;
		}
		return {
			providerId: row.id,
			providerName: row.name,
			reviewsEnabled: enabled,
			lastCheck: reading ? (reading.ok ? "ok" : "failed") : "unchecked",
			checkedAt: reading?.checkedAt ?? null,
		} as const;
	});
	const requests = rows.flatMap((row) => {
		const reading = parseStoredConfig(row.configJson).reading;
		if (!reading?.ok) return [];
		const enabled =
			connections.find((entry) => entry.providerId === row.id)
				?.reviewsEnabled ?? false;
		return reading.items.flatMap((item) => {
			const match = /^overseerr:request:(\d{1,10})$/.exec(item.id);
			if (item.kind !== "request" || !match) return [];
			return [
				{
					providerId: row.id,
					providerName: row.name,
					requestId: Number(match[1]),
					name: item.name,
					detail: item.detail ?? "",
					...(actor === "ui" &&
						item.labels?.[requesterLabel] && {
							requestedBy: item.labels[requesterLabel],
						}),
					tmdbId: readingIdentity(item.labels)?.tmdbId ?? null,
					checkedAt: reading.checkedAt,
					reviewsEnabled: enabled,
				},
			];
		});
	});
	return { connections, requests };
}

export const overseerrRequestRows = z.object({
	connections: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			reviewsEnabled: z.boolean(),
			lastCheck: z.enum(["ok", "failed", "unchecked"]),
			checkedAt: z.string().nullable(),
		}),
	),
	requests: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			requestId: z.number(),
			name: z.string(),
			detail: z.string(),
			requestedBy: z.string().optional(),
			tmdbId: z.number().nullable(),
			checkedAt: z.string(),
			reviewsEnabled: z.boolean(),
		}),
	),
});

/** Human admin opt-in, off by default. Never exposed to AI or MCP. */
export function setOverseerrReviewAccess(
	providerId: string,
	enabled: boolean,
	adminId: string,
) {
	const result = db.transaction(
		(tx) => {
			// Revoking needs only an existing Overseerr row; granting needs a usable connection.
			const row = tx
				.select({ driver: providersTable.driver })
				.from(providersTable)
				.where(eq(providersTable.id, providerId))
				.get();
			if (row?.driver !== "overseerr")
				throw new ActionFailure(404, "Overseerr connection not found");
			const connection = enabled ? loadConnection(providerId) : null;
			tx.delete(providerWriteGrants)
				.where(eq(providerWriteGrants.providerId, providerId))
				.run();
			if (connection)
				tx.insert(providerWriteGrants)
					.values({
						providerId,
						capability: CAPABILITY,
						fingerprint: connection.fingerprint,
						grantedBy: adminId,
						grantedAt: new Date(),
					})
					.run();
			return { providerId, reviewsEnabled: enabled };
		},
		{ behavior: "immediate" },
	);
	auditAction(
		"ui",
		enabled ? "overseerr.reviews.enable" : "overseerr.reviews.disable",
		"ok",
		providerId,
	);
	return result;
}

function refuse(): never {
	throw new ActionFailure(409, "Plan is no longer pending");
}

function replayOrReject(claim: ReturnType<typeof claimAction>) {
	if ("replay" in claim) return claim.replay;
	// Unreachable for non-pending jobs: claimAction rejects them before resolving.
	throw new ActionFailure(409, "Plan is no longer pending");
}

/**
 * Two-phase approval: fresh GET, one-shot claim in SQLite, one POST, final GET, settle.
 * Never retries the POST; any doubt is recorded as unverified rather than success.
 */
export async function approveOverseerrReview(
	id: string,
	planHash: string,
	job: { inputJson: string; status: string },
	deps?: OverseerrReviewDeps,
) {
	// A verified job replays its receipt without touching the provider again.
	if (job.status !== "pending")
		return replayOrReject(claimAction(id, planHash, refuse));
	const parsed = overseerrReviewInputSchema.safeParse(
		JSON.parse(job.inputJson),
	);
	if (!parsed.success) throw new ActionFailure(409, "Approval does not match");
	const input = parsed.data;

	// 1. Fresh recheck outside any transaction. A failed read leaves the plan pending.
	const connection = loadConnection(input.providerId);
	requireReviews(connection);
	let saved: ReturnType<typeof openSavedConnection>;
	try {
		saved = openSavedConnection(connection.row.id, {
			fetchImpl: deps?.fetchImpl,
		});
	} catch {
		throw new ActionFailure(409, "Saved Overseerr API key is unavailable");
	}
	const { token } = saved.credentials;
	if (!token)
		throw new ActionFailure(409, "Saved Overseerr API key is unavailable");
	const headers = { "X-Api-Key": token };
	const fetchImpl = saved.fetchImpl ?? fetch;
	const read = createProviderRequest(connection.origin, {
		fetchImpl,
		allowedMethods: ["GET"],
	});
	const path = `/api/v1/request/${input.requestId}`;
	async function readLive() {
		try {
			const live = liveRequestSchema.safeParse(await read(path, { headers }));
			return live.success && live.data.id === input.requestId
				? live.data
				: null;
		} catch {
			return null;
		}
	}
	const before = await readLive();
	if (before === null)
		throw new ActionFailure(502, "Could not recheck the request; try again");
	const liveMedia = liveIdentity(before.media);

	// 2. One-shot claim. Connection, grant and live state are re-verified under the write lock.
	const claim = claimAction(id, planHash, (name, storedInput, actor) => {
		if (name !== OVERSEERR_REVIEW_ACTION)
			throw new ActionFailure(409, "Approval does not match");
		let current: Connection;
		try {
			current = loadConnection(input.providerId);
			requireReviews(current);
		} catch {
			throw new ActionFailure(409, "Connection changed");
		}
		if (
			current.fingerprint !== connection.fingerprint ||
			before.status !== PENDING ||
			!liveMedia ||
			JSON.stringify(storedInput) !== JSON.stringify(input)
		)
			throw new ActionFailure(409, "Request changed");
		return {
			action: OVERSEERR_REVIEW_ACTION,
			version: 1,
			actor,
			input,
			// A different live title yields a different revision, so the plan goes stale.
			...plan(input, current, liveMedia),
		};
	});
	if ("replay" in claim) return claim.replay;

	// 3. Exactly one outbound write, to a server-built path on the saved origin.
	let httpStatus: number | undefined;
	const write = createProviderRequest(connection.origin, {
		fetchImpl: async (...args) => {
			const response = await fetchImpl(...args);
			httpStatus = response.status;
			return response;
		},
		allowedMethods: ["POST"],
	});
	let applied: "accepted" | "rejected" | "unknown";
	try {
		await write(`${path}/${input.decision}`, { method: "POST", headers });
		applied = "accepted";
	} catch (error) {
		applied =
			error instanceof ProviderError &&
			httpStatus !== undefined &&
			httpStatus >= 400 &&
			httpStatus < 500
				? "rejected"
				: "unknown";
	}

	// 4. Final verification read; success only when Overseerr reports the target state.
	const live = await readLive();
	const after = live?.status ?? null;
	const reached =
		after !== null &&
		(targetStatus[input.decision] as readonly number[]).includes(after);
	const status = reached
		? "succeeded"
		: after === PENDING && applied === "rejected"
			? "failed"
			: after === 4
				? "failed"
				: "unverified";
	return settleAction(id, {
		status,
		applied,
		resourceId: `overseerr:request:${input.requestId}`,
		result: {
			providerId: input.providerId,
			requestId: input.requestId,
			decision: input.decision,
			mediaType: liveMedia?.mediaType ?? null,
			tmdbId: liveMedia?.tmdbId ?? null,
			applied,
			observed:
				after === null ? "unreadable" : (requestStatus[after] ?? "unknown"),
			verifiedAt: new Date().toISOString(),
		},
	});
}

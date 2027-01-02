import { createHash, randomUUID } from "node:crypto";
import {
	and,
	asc,
	count,
	desc,
	eq,
	gt,
	gte,
	inArray,
	lte,
	ne,
	sql,
} from "drizzle-orm";

import { db } from "#/db";
import { auditLog, jobSteps, jobs } from "#/db/schema";
import {
	adminChatEnded,
	auditUserId,
	inAdminChat,
	inOwnerForm,
} from "#/lib/audit-context.server";
import { assertSafeKnowledge } from "#/lib/kb/archive";
import { broadcastPushEvent, sendPushEvent } from "#/lib/push.server";
import { type Change, needsOwner } from "./watching";

type Job = typeof jobs.$inferSelect;
export type ActionActor = Job["actor"];

/** Only server-generated operations can reach the SQLite writer. */
export interface WritePlan {
	action: string;
	version: number;
	actor: ActionActor;
	target: string;
	input: unknown;
	current: unknown;
	execute: (verified: (resourceId: string, result: unknown) => void) => void;
	/** What the change does, for a plan the assistant may apply by itself. */
	change?: Change;
	/** Issuing MCP key, set by the server from the authenticated principal, never from input. */
	issuer?: string;
	/** How long the owner may take to decide. Only for plans bound to the exact records they change. */
	expiresInMs?: number;
}

/** Errors with public messages and no rejected inputs. */
export class ActionFailure extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** Record identity and outcome only. Callers supply known registry names. */
export function auditAction(
	actor: ActionActor,
	action: string,
	outcome: "ok" | "denied" | "error",
	target?: string,
): void {
	db.insert(auditLog)
		.values({ actor, action, outcome, target, userId: auditUserId() })
		.run();
}

/** How many proposals the assistant may file for one person in one organization in a day. */
export const PROPOSALS_PER_DAY = 100;
const CHAT_PROPOSAL = "actions.propose";

/**
 * What the assistant filed in this person's chats in the last day, decided or not. Each organization
 * has its own database. Forms a person sends and Ancharr's own background work are not counted.
 */
export function proposedToday(userId: string | null, now = Date.now()): number {
	if (!userId) return 0;
	const filed = db
		.select({ total: count() })
		.from(auditLog)
		.where(
			and(
				eq(auditLog.action, CHAT_PROPOSAL),
				eq(auditLog.actor, "hub-ai"),
				eq(auditLog.userId, userId),
				gte(auditLog.createdAt, new Date(now - 24 * 60 * 60_000)),
			),
		)
		.get();
	return filed?.total ?? 0;
}

const PER_USER_ACTIONS = new Set([
	"notification_preferences_set",
	"setup_guide_set",
]);

/** Whose per-user plan this is: the administrator whose chat filed it. Null when nobody is known. */
function personOf(jobId: string, action: string): string | null {
	const proposed = db
		.select({ userId: auditLog.userId })
		.from(auditLog)
		.where(
			and(
				eq(auditLog.target, jobId),
				eq(auditLog.action, action),
				eq(auditLog.outcome, "ok"),
			),
		)
		.orderBy(asc(auditLog.id))
		.get();
	return proposed?.userId ?? null;
}

/** Per-user plans stay visible only to the administrator whose chat filed them. */
export function proposalVisibleToOwner(job: { id: string; action: string }) {
	if (!PER_USER_ACTIONS.has(job.action)) return true;
	const person = personOf(job.id, job.action);
	return person !== null && person === auditUserId();
}

/** Push that an action finished: to every administrator, or for a per-user one to its person only. */
function pushActionStatus({ id, action }: { id: string; action: string }) {
	const person = PER_USER_ACTIONS.has(action)
		? personOf(id, action)
		: undefined;
	if (person === null) return;
	void (
		person === undefined
			? broadcastPushEvent("action-status")
			: sendPushEvent(person, "action-status")
	).catch(() => undefined);
}

function digest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Deduplication is per issuing key; rows without one keep the original key, so old approvals still match. */
function idempotencyOf(
	operation: ReturnType<typeof identity>,
	issuer: string | null | undefined,
) {
	return issuer ? digest({ operation, issuer }) : digest(operation);
}

function identity(plan: WritePlan) {
	const { action, version, actor, target, input, current } = plan;
	return {
		action,
		version,
		actor,
		target,
		inputJson: JSON.stringify(input),
		revision: digest(current),
	};
}

function receipt(row: Job, steps: (typeof jobSteps.$inferSelect)[]) {
	const {
		inputJson,
		resultJson,
		idempotencyKey: _key,
		agentKeyId: _issuer,
		...details
	} = row;
	return {
		...details,
		input: JSON.parse(inputJson) as unknown,
		result: resultJson ? (JSON.parse(resultJson) as unknown) : null,
		steps,
	};
}

function jobReceipt(row: Job) {
	return receipt(
		row,
		db
			.select()
			.from(jobSteps)
			.where(eq(jobSteps.jobId, row.id))
			.orderBy(jobSteps.id)
			.all(),
	);
}

function step(
	jobId: string,
	name: string,
	status: string,
	resourceId?: string,
) {
	db.insert(jobSteps)
		.values({ jobId, name, status, resourceId, createdAt: new Date() })
		.run();
}

function closeJob(id: string, status: "expired" | "stale" | "failed") {
	db.update(jobs).set({ status }).where(eq(jobs.id, id)).run();
	step(id, "approval", status);
	return new ActionFailure(
		status === "failed" ? 500 : 409,
		status === "failed"
			? "Action could not be verified"
			: "Plan changed or expired",
	);
}

/**
 * The one way the journal records a declined proposal: the job fails with result
 * {rejected:true, by} and an approval step "rejected". by says who: the owner, or a setup undo
 * withdrawing what its run proposed. Only the owner's own decline holds identical proposals off for
 * a day. Only a pending job, and with an actor only that actor's.
 */
function decline(
	id: string,
	by: "owner" | "undo",
	actor?: ActionActor,
): Job | undefined {
	const closed = db
		.update(jobs)
		.set({
			status: "failed",
			resultJson: JSON.stringify({ rejected: true, by }),
		})
		.where(
			and(
				eq(jobs.id, id),
				eq(jobs.status, "pending"),
				actor ? eq(jobs.actor, actor) : undefined,
			),
		)
		.returning()
		.get();
	if (closed) step(id, "approval", "rejected");
	return closed;
}

/**
 * The owner declines a proposal still pending: the journal records it as rejected, and it can
 * never be approved after. Audited like an approval.
 */
export function rejectAction(
	id: string,
	planHash: string,
	approver: ActionActor,
) {
	const result = db.transaction(
		() => {
			const row = db.select().from(jobs).where(eq(jobs.id, id)).get();
			if (!row || planHash !== row.planHash)
				return new ActionFailure(409, "Approval does not match");
			if (row.status !== "pending" || row.expiresAt.getTime() <= Date.now())
				return new ActionFailure(409, "Plan is no longer pending");
			return jobReceipt(decline(id, "owner") as Job);
		},
		{ behavior: "immediate" },
	);
	auditAction(
		approver,
		"actions.reject",
		result instanceof ActionFailure ? "denied" : "ok",
		id,
	);
	if (result instanceof ActionFailure) throw result;
	return result;
}

/**
 * A setup undo withdraws a proposal of its run nobody has decided: it reads as declined and can
 * never be approved after, but a new run may propose the same again. Run it inside the caller's
 * transaction.
 */
export function rejectPending(id: string, actor: ActionActor): boolean {
	return Boolean(decline(id, "undo", actor));
}

function expire() {
	db.update(jobs)
		.set({ status: "expired" })
		.where(and(eq(jobs.status, "pending"), lte(jobs.expiresAt, new Date())))
		.run();
}

/**
 * Everything that waits for approval, and the newest 100 others. The owner alone gets job arguments
 * and the hash needed for approval.
 */
export function listJobs() {
	expire();
	const waiting = db
		.select()
		.from(jobs)
		.where(eq(jobs.status, "pending"))
		.all();
	const history = db
		.select()
		.from(jobs)
		.where(ne(jobs.status, "pending"))
		.orderBy(desc(jobs.createdAt))
		.limit(100)
		.all();
	const rows = [...waiting, ...history].sort(
		(a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
	);
	const steps = db
		.select()
		.from(jobSteps)
		.where(
			inArray(
				jobSteps.jobId,
				rows.map((row) => row.id),
			),
		)
		.orderBy(jobSteps.id)
		.all();
	return rows.map((row) =>
		receipt(
			row,
			steps.filter((s) => s.jobId === row.id),
		),
	);
}

/**
 * Status of proposals the caller already holds references to. A caller passes the random IDs it
 * got back when proposing and sees only those made by the same actor: no listing, no targets, no
 * arguments, results, plan hash or revision, so nothing here can approve, replay or reveal input.
 * Another person's per-user proposal is left out just like an unknown ID.
 */
export function readProposalStatus(
	actor: ActionActor,
	ids: readonly string[],
	issuer?: string,
) {
	expire();
	// An MCP caller sees only proposals its own key issued; without a key id it sees none.
	if (actor === "mcp" && !issuer) return [];
	const rows = ids.length
		? db
				.select({
					id: jobs.id,
					action: jobs.action,
					status: jobs.status,
					createdAt: jobs.createdAt,
					expiresAt: jobs.expiresAt,
				})
				.from(jobs)
				.where(
					and(
						eq(jobs.actor, actor),
						inArray(jobs.id, [...ids]),
						actor === "mcp" && issuer ? eq(jobs.agentKeyId, issuer) : undefined,
					),
				)
				.all()
				.filter(proposalVisibleToOwner)
		: [];
	const steps = rows.length
		? db
				.select({
					jobId: jobSteps.jobId,
					name: jobSteps.name,
					status: jobSteps.status,
				})
				.from(jobSteps)
				.where(
					inArray(
						jobSteps.jobId,
						rows.map((row) => row.id),
					),
				)
				.orderBy(jobSteps.id)
				.all()
		: [];
	return ids.flatMap((id) => {
		const row = rows.find((entry) => entry.id === id);
		return row
			? [
					{
						...row,
						createdAt: row.createdAt.toISOString(),
						expiresAt: row.expiresAt.toISOString(),
						steps: steps
							.filter((step) => step.jobId === row.id)
							.map(({ name, status }) => ({ name, status })),
					},
				]
			: [];
	});
}

/** Duplicate proposals share a single short-lived approval. */
/** How long an identical proposal is refused after the owner declined it. */
const DECLINE_HOLD_MS = 24 * 60 * 60_000;

/**
 * When the owner last declined a proposal with this key, within the day it holds. A withdrawal by
 * a setup undo is not the owner's no to the thing itself, so it never counts. A stamp ahead of the
 * clock is written down as now, once, so a corrected clock never holds a proposal off for longer
 * than a day.
 */
function ownerDeclined(idempotencyKey: string, except?: string): Date | null {
	const found = db
		.select({ id: jobSteps.id, at: jobSteps.createdAt })
		.from(jobs)
		.innerJoin(jobSteps, eq(jobSteps.jobId, jobs.id))
		.where(
			and(
				eq(jobs.idempotencyKey, idempotencyKey),
				except ? ne(jobs.id, except) : undefined,
				eq(jobs.status, "failed"),
				sql`coalesce(json_extract(${jobs.resultJson}, '$.by'), 'owner') = 'owner'`,
				inArray(jobSteps.name, ["approval", "akb"]),
				eq(jobSteps.status, "rejected"),
				gt(jobSteps.createdAt, new Date(Date.now() - DECLINE_HOLD_MS)),
			),
		)
		.orderBy(desc(jobSteps.createdAt))
		.get();
	if (!found) return null;
	const now = new Date();
	if (found.at <= now) return found.at;
	db.update(jobSteps)
		.set({ createdAt: now })
		.where(eq(jobSteps.id, found.id))
		.run();
	return now;
}

/** For the assistant's answer: when the owner declined the same proposal earlier today, if they did. */
export function declinedEarlier(jobId: string): string | null {
	const row = db
		.select({ key: jobs.idempotencyKey })
		.from(jobs)
		.where(eq(jobs.id, jobId))
		.get();
	return row ? (ownerDeclined(row.key, jobId)?.toISOString() ?? null) : null;
}

/** How long a plan waits, unless it says otherwise. */
const PLAN_LIFE_MS = 5 * 60_000;

/**
 * When the preview stored in a plan was read. Throws when that is not known or too long ago, so an
 * old preview never passes for what is in force now.
 */
export function previewSeenAt(proposedAt: Date | undefined): string {
	if (!proposedAt || Date.now() - proposedAt.getTime() > PLAN_LIFE_MS)
		throw new ActionFailure(409, "The preview is too old");
	return proposedAt.toISOString();
}

export function proposeAction(plan: WritePlan) {
	assertSafeKnowledge(plan.input);
	// A tool call left running has nobody to answer, and would pass the daily limit uncounted.
	if (plan.actor === "hub-ai" && adminChatEnded())
		throw new ActionFailure(409, "This chat request has ended. Ask again.");
	const result = db.transaction(
		() => {
			expire();
			const operation = identity(plan);
			const idempotencyKey = idempotencyOf(operation, plan.issuer);
			const previous = db
				.select()
				.from(jobs)
				.where(
					and(
						eq(jobs.idempotencyKey, idempotencyKey),
						eq(jobs.status, "pending"),
					),
				)
				.get();
			if (previous) return jobReceipt(previous);
			// Told no, an assistant does not ask the same again for a day, unless an administrator
			// asks for it again in their own chat or sends its form again themselves.
			const declined = ownerDeclined(idempotencyKey);
			// Returned, not thrown, so a stamp written down as now above is kept.
			if (declined && !inAdminChat() && !inOwnerForm())
				return new ActionFailure(
					409,
					`The owner declined this on ${declined.toISOString()}. Do not propose it again before ${new Date(declined.getTime() + DECLINE_HOLD_MS).toISOString()}.`,
				);
			// Counted under the write lock, so two plans filed at once cannot both take the last place.
			const chat = plan.actor === "hub-ai" && inAdminChat() && !inOwnerForm();
			if (chat && proposedToday(auditUserId()) >= PROPOSALS_PER_DAY)
				throw new ActionFailure(
					409,
					`You put ${PROPOSALS_PER_DAY} proposals before the owner in the last day, which is the limit. Tell them, and wait for their decisions`,
				);
			const id = randomUUID();
			const createdAt = new Date();
			const expiresAt = new Date(
				createdAt.getTime() + (plan.expiresInMs ?? PLAN_LIFE_MS),
			);
			const planHash = digest({ id, operation, expiresAt });
			const row = db
				.insert(jobs)
				.values({
					...operation,
					id,
					createdAt,
					expiresAt,
					planHash,
					idempotencyKey,
					agentKeyId: plan.issuer ?? null,
				})
				.returning()
				.get();
			step(id, "preview", "pending");
			if (chat) auditAction("hub-ai", CHAT_PROPOSAL, "ok", id);
			return jobReceipt(row);
		},
		{ behavior: "immediate" },
	);
	if (result instanceof ActionFailure) throw result;
	return result;
}

export const waitsForOwner = "This change waits for the owner's approval";

/** Rebuild the plan under the same SQLite write lock that consumes the approval. */
export function approveAction(
	id: string,
	planHash: string,
	resolve: (name: string, input: unknown, actor: ActionActor) => WritePlan,
	/** Who approves: the signed-in owner ("ui"), or "hub-ai" for what the assistant may do by itself. */
	approver: ActionActor,
) {
	let transitioned = false;
	const result = db.transaction(
		() => {
			const row = db.select().from(jobs).where(eq(jobs.id, id)).get();
			if (!row || planHash !== row.planHash)
				return new ActionFailure(409, "Approval does not match");
			if (row.status === "succeeded") return jobReceipt(row);
			if (row.status !== "pending")
				return new ActionFailure(409, "Plan is no longer pending");
			const close = (status: "expired" | "stale" | "failed") =>
				closeJob(id, status);
			const { expiresAt } = row;
			if (expiresAt.getTime() <= Date.now()) return close("expired");
			try {
				const plan = resolve(row.action, JSON.parse(row.inputJson), row.actor);
				const operation = identity(plan);
				if (
					operation.target !== row.target ||
					operation.revision !== row.revision ||
					operation.version !== row.version ||
					digest({ id, operation, expiresAt }) !== planHash ||
					idempotencyOf(operation, row.agentKeyId) !== row.idempotencyKey
				)
					return close("stale");
				// Judged here, on the state this very transaction writes to, for every caller.
				// What the owner declined within the day waits for them again, whoever asks.
				if (
					approver !== "ui" &&
					(!plan.change ||
						needsOwner(plan.change) ||
						ownerDeclined(row.idempotencyKey, id))
				)
					return new ActionFailure(409, waitsForOwner);
				// A savepoint rolls back the write and receipts together if read-back fails.
				return db.transaction(() => {
					step(id, "approval", "approved");
					let completed: Job | undefined;
					plan.execute((resourceId, result) => {
						assertSafeKnowledge(result);
						step(id, "apply", "succeeded", resourceId);
						step(id, "verify", "succeeded", resourceId);
						completed = db
							.update(jobs)
							.set({ status: "succeeded", resultJson: JSON.stringify(result) })
							.where(eq(jobs.id, id))
							.returning()
							.get();
					});
					if (!completed) throw new Error("Missing read-back");
					transitioned = true;
					return jobReceipt(completed);
				});
			} catch (error) {
				if (error instanceof ActionFailure && error.status === 409)
					return close("stale");
				return close("failed");
			}
		},
		{ behavior: "immediate" },
	);
	auditAction(
		approver,
		"actions.approve",
		result instanceof ActionFailure
			? result.status === 500
				? "error"
				: "denied"
			: "ok",
		id,
	);
	if (result instanceof ActionFailure) throw result;
	// A push says something needs attention. What the assistant did by itself does not.
	if (transitioned && approver === "ui") pushActionStatus(result);
	return result;
}

/** Action name and arguments of a stored proposal, used only to route its approval. */
export function readJob(id: string) {
	return db
		.select({
			action: jobs.action,
			target: jobs.target,
			inputJson: jobs.inputJson,
			status: jobs.status,
			actor: jobs.actor,
			resultJson: jobs.resultJson,
		})
		.from(jobs)
		.where(eq(jobs.id, id))
		.get();
}

/** The stored job this approval is for, if it can still be decided. Run it inside a transaction. */
function openApproval(
	id: string,
	planHash: string,
): ActionFailure | { replay: ReturnType<typeof jobReceipt> } | { row: Job } {
	const row = db.select().from(jobs).where(eq(jobs.id, id)).get();
	if (!row || planHash !== row.planHash)
		return new ActionFailure(409, "Approval does not match");
	if (row.status === "succeeded") return { replay: jobReceipt(row) };
	if (row.status !== "pending")
		return new ActionFailure(409, "Plan is no longer pending");
	if (row.expiresAt.getTime() <= Date.now()) return closeJob(id, "expired");
	return { row };
}

function refuseApproval(id: string, failure: ActionFailure): never {
	auditAction(
		"ui",
		"actions.approve",
		failure.status === 500 ? "error" : "denied",
		id,
	);
	throw failure;
}

/**
 * Refuse a wrong, decided or expired approval before anything is read for it. It consumes nothing:
 * claimAction checks all of this again.
 */
export function checkApproval(id: string, planHash: string) {
	const result = db.transaction(() => openApproval(id, planHash), {
		behavior: "immediate",
	});
	if (result instanceof ActionFailure) return refuseApproval(id, result);
	if ("replay" in result) return result;
	const { action, actor, inputJson } = result.row;
	return { pending: { action, actor, inputJson } };
}

/**
 * Consume an approval for an effect outside SQLite. Checks the same hash, expiry and revision as
 * approveAction against a plan rebuilt from freshly fetched state, then moves the job to running.
 * No awaits happen here; the caller performs the single outbound call and then settles the job.
 * A job left running (crash, lost response) is never retried: its outcome stays unknown.
 */
export function claimAction(
	id: string,
	planHash: string,
	resolve: (name: string, input: unknown, actor: ActionActor) => WritePlan,
):
	| { claimed: ReturnType<typeof jobReceipt> }
	| { replay: ReturnType<typeof jobReceipt> } {
	const result = db.transaction(
		() => {
			const open = openApproval(id, planHash);
			if (open instanceof ActionFailure || "replay" in open) return open;
			const { row } = open;
			const { expiresAt } = row;
			try {
				const operation = identity(
					resolve(row.action, JSON.parse(row.inputJson), row.actor),
				);
				if (
					operation.target !== row.target ||
					operation.revision !== row.revision ||
					operation.version !== row.version ||
					digest({ id, operation, expiresAt }) !== planHash ||
					idempotencyOf(operation, row.agentKeyId) !== row.idempotencyKey
				)
					return closeJob(id, "stale");
			} catch (error) {
				return closeJob(
					id,
					error instanceof ActionFailure && error.status === 409
						? "stale"
						: "failed",
				);
			}
			const claimed = db
				.update(jobs)
				.set({ status: "running" })
				.where(and(eq(jobs.id, id), eq(jobs.status, "pending")))
				.returning()
				.get();
			if (!claimed) return new ActionFailure(409, "Plan is no longer pending");
			step(id, "approval", "approved");
			step(id, "apply", "running", row.target);
			return { claimed: jobReceipt(claimed) };
		},
		{ behavior: "immediate" },
	);
	if (result instanceof ActionFailure) return refuseApproval(id, result);
	return result;
}

/** Journal one sub-step of a claimed remote effect; refused once the job is no longer running. */
export function recordRunningStep(
	jobId: string,
	name: string,
	status: string,
	resourceId?: string,
): void {
	db.transaction(
		() => {
			const row = db
				.select({ status: jobs.status })
				.from(jobs)
				.where(eq(jobs.id, jobId))
				.get();
			if (row?.status !== "running")
				throw new ActionFailure(409, "Job is not running");
			step(jobId, name, status, resourceId);
		},
		{ behavior: "immediate" },
	);
}

/**
 * Note on a pending proposal which notes nobody confirmed stand behind it. From a tool call the
 * hub saw the assistant read them; with a form the page named them, which the step says.
 */
export function recordNotes(id: string, slugs: readonly string[]): void {
	const told = db
		.select({ id: jobSteps.id })
		.from(jobSteps)
		.where(and(eq(jobSteps.jobId, id), eq(jobSteps.name, "notes")))
		.get();
	const more = slugs.length - 20;
	if (slugs.length && !told)
		step(
			id,
			"notes",
			inOwnerForm() ? "form" : "unconfirmed",
			slugs.slice(0, 20).join(", ") + (more > 0 ? ` and ${more} more` : ""),
		);
}

/** Record that the owner undid a finished change, once. The work shares the transaction. */
export function recordUndo(id: string, work: () => void = () => undefined) {
	const undone = db.transaction(
		() => {
			const row = db.select().from(jobs).where(eq(jobs.id, id)).get();
			const before = db
				.select({ id: jobSteps.id })
				.from(jobSteps)
				.where(and(eq(jobSteps.jobId, id), eq(jobSteps.name, "undo")))
				.get();
			if (row?.status !== "succeeded" || before)
				throw new ActionFailure(409, "This change is already undone");
			work();
			step(id, "undo", "succeeded");
			return jobReceipt(row);
		},
		{ behavior: "immediate" },
	);
	auditAction("ui", "actions.undo", "ok", id);
	return undone;
}

/** Record the outcome of a claimed remote effect exactly once, from its final read-back. */
export function settleAction(
	id: string,
	outcome: {
		status: "succeeded" | "failed" | "unverified";
		applied: "accepted" | "rejected" | "unknown";
		resourceId: string;
		result: unknown;
	},
	/** Who approved: the owner ("ui"), or "hub-ai" for what the assistant may do by itself. */
	approver: ActionActor = "ui",
	/** "failed" too when proof arrives late that the effect took place after all. */
	from: readonly ("running" | "failed")[] = ["running"],
) {
	assertSafeKnowledge(outcome.result);
	const settled = db.transaction(
		() => {
			const row = db
				.update(jobs)
				.set({
					status: outcome.status,
					resultJson: JSON.stringify(outcome.result),
				})
				.where(and(eq(jobs.id, id), inArray(jobs.status, [...from])))
				.returning()
				.get();
			if (!row) throw new ActionFailure(409, "Job is not running");
			step(id, "apply", outcome.applied, outcome.resourceId);
			step(id, "verify", outcome.status, outcome.resourceId);
			return jobReceipt(row);
		},
		{ behavior: "immediate" },
	);
	auditAction(
		approver,
		"actions.approve",
		outcome.status === "succeeded" ? "ok" : "error",
		id,
	);
	if (approver !== "ui") return settled;
	// Once per job: only the running -> settled transition above reaches this line.
	// The fixed event text claims attention, never success.
	pushActionStatus(settled);
	return settled;
}

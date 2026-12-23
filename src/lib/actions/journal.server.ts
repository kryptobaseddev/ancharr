import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lte } from "drizzle-orm";

import { db } from "#/db";
import { auditLog, jobSteps, jobs } from "#/db/schema";
import { auditUserId } from "#/lib/audit-context.server";
import { assertSafeKnowledge } from "#/lib/kb/archive";
import { broadcastPushEvent } from "#/lib/push.server";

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
	/** Issuing MCP key, set by the server from the authenticated principal, never from input. */
	issuer?: string;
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

function expire() {
	db.update(jobs)
		.set({ status: "expired" })
		.where(and(eq(jobs.status, "pending"), lte(jobs.expiresAt, new Date())))
		.run();
}

/** The owner alone gets job arguments and the hash needed for approval. */
export function listJobs() {
	expire();
	const rows = db
		.select()
		.from(jobs)
		.orderBy(desc(jobs.createdAt))
		.limit(100)
		.all();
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
export function proposeAction(plan: WritePlan) {
	assertSafeKnowledge(plan.input);
	return db.transaction(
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
			const id = randomUUID();
			const createdAt = new Date();
			const expiresAt = new Date(createdAt.getTime() + 5 * 60_000);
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
			return jobReceipt(row);
		},
		{ behavior: "immediate" },
	);
}

/** Rebuild the plan under the same SQLite write lock that consumes the approval. */
export function approveAction(
	id: string,
	planHash: string,
	resolve: (name: string, input: unknown, actor: ActionActor) => WritePlan,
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
				// A savepoint rolls back the write and receipts together if read-back or mirroring fails.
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
		"ui",
		"actions.approve",
		result instanceof ActionFailure
			? result.status === 500
				? "error"
				: "denied"
			: "ok",
		id,
	);
	if (result instanceof ActionFailure) throw result;
	if (transitioned) {
		void broadcastPushEvent("action-status").catch(() => undefined);
	}
	return result;
}

/** Action name and arguments of a stored proposal, used only to route its approval. */
export function readJob(id: string) {
	return db
		.select({
			action: jobs.action,
			inputJson: jobs.inputJson,
			status: jobs.status,
		})
		.from(jobs)
		.where(eq(jobs.id, id))
		.get();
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
			const row = db.select().from(jobs).where(eq(jobs.id, id)).get();
			if (!row || planHash !== row.planHash)
				return new ActionFailure(409, "Approval does not match");
			if (row.status === "succeeded") return { replay: jobReceipt(row) };
			if (row.status !== "pending")
				return new ActionFailure(409, "Plan is no longer pending");
			const { expiresAt } = row;
			if (expiresAt.getTime() <= Date.now()) return closeJob(id, "expired");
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
	if (result instanceof ActionFailure) {
		auditAction(
			"ui",
			"actions.approve",
			result.status === 500 ? "error" : "denied",
			id,
		);
		throw result;
	}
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

/** Record the outcome of a claimed remote effect exactly once, from its final read-back. */
export function settleAction(
	id: string,
	outcome: {
		status: "succeeded" | "failed" | "unverified";
		applied: "accepted" | "rejected" | "unknown";
		resourceId: string;
		result: unknown;
	},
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
				.where(and(eq(jobs.id, id), eq(jobs.status, "running")))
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
		"ui",
		"actions.approve",
		outcome.status === "succeeded" ? "ok" : "error",
		id,
	);
	// Once per job: only the running -> settled transition above reaches this line.
	// The fixed event text claims attention, never success.
	void broadcastPushEvent("action-status").catch(() => undefined);
	return settled;
}

import { and, asc, eq, gte, ne, or } from "drizzle-orm";
import { db, onDatabaseOpen, sqlite } from "#/db";
import { auditLog, jobSteps, jobs } from "#/db/schema";
import {
	readJob,
	recordRunningStep,
	settleAction,
} from "#/lib/actions/journal.server";
import { CHAT_RUN } from "../unconfirmed";
import { hubAiActor, publishingAgent } from "./actors.server";
import { findChange } from "./changes.server";
import { withPrimary } from "./runtime.server";

export const SAVE_ENTRY_ACTION = "kb_save";
export const PREFERENCE_NOTE_ACTION = "preference_note";
const step = "save";
const runOf = (jobId: string) => `${CHAT_RUN}${jobId}`;
const leaseMs = 60_000;

onDatabaseOpen((sqlite) =>
	sqlite.exec(
		"CREATE TABLE IF NOT EXISTS kb_saves (job_id TEXT PRIMARY KEY, until INTEGER NOT NULL)",
	),
);

function beating(id: string) {
	const row = sqlite
		.prepare<[string], { until: number }>(
			"SELECT until FROM kb_saves WHERE job_id = ?",
		)
		.get(id);
	const left = (row?.until ?? 0) - Date.now();
	// A longer lease than any process takes was set by a clock that was wrong.
	return left > 0 && left <= 2 * leaseMs;
}

/**
 * Close one save by what AKB holds under this job's own run or its approved proposal, whatever the
 * process saw of it. AKB decides over the journal: a save counted as failed is corrected once its
 * write turns up. Only an approved proposal that AKB no longer holds leaves it unverified.
 */
async function settle(id: string) {
	// Only a proposal filed in AKB has its change there as the detail of its audit row.
	const proposal = db
		.select({ userId: auditLog.userId })
		.from(auditLog)
		.where(
			and(
				eq(auditLog.target, id),
				eq(auditLog.action, SAVE_ENTRY_ACTION),
				eq(auditLog.actor, "hub-ai"),
				eq(auditLog.outcome, "ok"),
				ne(auditLog.detail, ""),
			),
		)
		.orderBy(asc(auditLog.id))
		.get();
	const { own, approved } = await withPrimary(async ({ kb }) => ({
		own: await findChange(
			kb,
			publishingAgent("chat").id,
			`${runOf(id)}:${step}`,
		),
		approved:
			proposal &&
			(await findChange(kb, hubAiActor(proposal.userId ?? undefined).id, id)),
	}));
	const [change, runId] =
		approved?.status === "published" ? [approved, id] : [own, runOf(id)];
	const published = change?.status === "published";
	const rejected = approved?.status === "rejected";
	const { target = "", status } = readJob(id) ?? {};
	// Only proof of the write corrects a failure, such as the owner's own decline.
	if (status !== "running" && !(status === "failed" && published)) return;
	// A new proposal of the same is held off by this step, which the crash may have cut off.
	if (rejected && !hasRejection(id))
		recordRunningStep(id, "akb", "rejected", approved.id);
	settleAction(
		id,
		{
			resourceId: target,
			...(published
				? {
						status: "succeeded",
						applied: "accepted",
						result: {
							ref: target,
							created: change.ops.some(({ op }) => op === "create"),
							undo: { kind: "knowledge", runId },
						},
					}
				: proposal && !approved
					? { status: "unverified", applied: "unknown", result: null }
					: {
							status: "failed",
							applied: "rejected",
							result: rejected
								? { rejected: true }
								: { error: "Nothing was saved" },
						}),
		},
		// The owner decided a proposal. What the assistant saved by itself in the past was its own.
		proposal ? "ui" : "hub-ai",
		["running", "failed"],
	);
}

function hasRejection(id: string) {
	return Boolean(
		db
			.select({ id: jobSteps.id })
			.from(jobSteps)
			.where(
				and(
					eq(jobSteps.jobId, id),
					eq(jobSteps.name, "akb"),
					eq(jobSteps.status, "rejected"),
				),
			)
			.get(),
	);
}

/**
 * Finish what a process that died left open, and correct what was counted as failed too early.
 * A save another process still works on is looked at again once its lease has run out.
 */
export async function settleOpenSaves(): Promise<void> {
	const open = db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				eq(jobs.action, SAVE_ENTRY_ACTION),
				eq(jobs.actor, "hub-ai"),
				or(
					eq(jobs.status, "running"),
					and(
						eq(jobs.status, "failed"),
						gte(jobs.createdAt, new Date(Date.now() - 24 * 60 * 60_000)),
					),
				),
			),
		)
		.all();
	for (const { id } of open) if (!beating(id)) await settle(id);
	if (open.some(({ id }) => beating(id)))
		setTimeout(
			() => void settleOpenSaves().catch(() => undefined),
			leaseMs,
		).unref();
}

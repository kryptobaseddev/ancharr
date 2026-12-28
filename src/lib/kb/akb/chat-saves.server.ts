import { and, eq, gte, inArray, or } from "drizzle-orm";
import { db, onDatabaseOpen, sqlite } from "#/db";
import { jobs } from "#/db/schema";
import {
	ActionFailure,
	claimAction,
	proposeAction,
	readJob,
	settleAction,
	type WritePlan,
} from "#/lib/actions/journal.server";
import { mayActNow } from "#/lib/audit-context.server";
import { CHAT_RUN } from "../unconfirmed";
import { publishingAgent } from "./actors.server";
import { type AgentChanges, writeAgentKnowledge } from "./agent-lane.server";
import { findChange } from "./changes.server";
import { withPrimary } from "./runtime.server";

export const SAVE_ENTRY_ACTION = "kb_save";
export const PREFERENCE_NOTE_ACTION = "preference_note";
export const NOTES_PER_DAY = 100;
const step = "save";
const runOf = (jobId: string) => `${CHAT_RUN}${jobId}`;
const leaseMs = 60_000;

onDatabaseOpen((sqlite) =>
	sqlite.exec(
		"CREATE TABLE IF NOT EXISTS kb_saves (job_id TEXT PRIMARY KEY, until INTEGER NOT NULL)",
	),
);

/** A process works on this save. It says so again until it is done; when it stops, it died. */
function beat(id: string) {
	sqlite
		.prepare("INSERT OR REPLACE INTO kb_saves (job_id, until) VALUES (?, ?)")
		.run(id, Date.now() + leaseMs);
}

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

/** New notes the assistant saved from chats in the last day. Changing its own does not count. */
export function newNotesToday(now = Date.now()): number {
	return db
		.select({
			action: jobs.action,
			target: jobs.target,
			resultJson: jobs.resultJson,
		})
		.from(jobs)
		.where(
			and(
				inArray(jobs.action, [SAVE_ENTRY_ACTION, PREFERENCE_NOTE_ACTION]),
				eq(jobs.actor, "hub-ai"),
				eq(jobs.status, "succeeded"),
				gte(jobs.createdAt, new Date(now - 24 * 60 * 60_000)),
			),
		)
		.all()
		.filter(
			({ action, target, resultJson }) =>
				action === PREFERENCE_NOTE_ACTION ||
				(target.startsWith("fact:") &&
					(JSON.parse(resultJson ?? "null") as { created?: boolean } | null)
						?.created),
		).length;
}

/**
 * Close one save by what AKB holds under this job's own run, whatever the process saw of it. AKB
 * decides over the journal: a save counted as failed is corrected once its write turns up.
 */
async function settle(id: string) {
	const change = await withPrimary(({ kb }) =>
		findChange(kb, publishingAgent("chat").id, `${runOf(id)}:${step}`),
	);
	const published = change?.status === "published";
	const { target = "", status } = readJob(id) ?? {};
	if (status === (published ? "succeeded" : "failed")) return published;
	settleAction(
		id,
		{
			status: published ? "succeeded" : "failed",
			applied: published ? "accepted" : "rejected",
			resourceId: target,
			result: published
				? {
						ref: target,
						created: change.ops.some(({ op }) => op === "create"),
						undo: { kind: "knowledge", runId: runOf(id) },
					}
				: { error: "Nothing was saved" },
		},
		"hub-ai",
		published ? ["running", "failed"] : ["running"],
	);
	return published;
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

/**
 * Save one entry the assistant may save by itself. The journal has it before the knowledge base
 * does, and its job id names the write, so a process that dies in between loses neither the entry
 * nor its undo. Returns null, with nothing written, when the entry waits for the owner or nobody
 * who may decide is asking any more.
 */
export async function saveFromChat(
	plan: WritePlan,
	changes: AgentChanges,
	ranges: readonly string[],
) {
	const write = { agent: "chat" as const, step, changes, scope: { ranges } };
	const preview = await writeAgentKnowledge({
		...write,
		runId: runOf("preview"),
		dryRun: true,
	});
	const [{ outcome }] = preview.entries;
	if (outcome === "unchanged")
		throw new ActionFailure(409, "Nothing would change");
	if (outcome === "held") return null;
	await settleOpenSaves();
	if (!(await mayActNow())) return null;
	// Filed and claimed in one transaction, so no save is ever left waiting for an approval.
	const job = sqlite
		.transaction(() => {
			const filed = proposeAction(plan);
			claimAction(filed.id, filed.planHash, () => plan);
			beat(filed.id);
			return filed;
		})
		.immediate();
	const beats = setInterval(() => beat(job.id), leaseMs / 4);
	try {
		let failure: unknown;
		await writeAgentKnowledge({ ...write, runId: runOf(job.id) }).catch(
			(error: unknown) => {
				failure = error;
			},
		);
		if (await settle(job.id)) return { ...job, status: "succeeded" as const };
		throw (
			failure ??
			new ActionFailure(409, "This entry changed meanwhile. Nothing was saved")
		);
	} finally {
		clearInterval(beats);
		sqlite.prepare("DELETE FROM kb_saves WHERE job_id = ?").run(job.id);
	}
}

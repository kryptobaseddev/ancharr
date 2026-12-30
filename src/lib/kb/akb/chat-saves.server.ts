import { and, eq, gte, inArray, or } from "drizzle-orm";
import { db, onDatabaseOpen, sqlite } from "#/db";
import { jobs } from "#/db/schema";
import { readJob, settleAction } from "#/lib/actions/journal.server";
import { CHAT_RUN } from "../unconfirmed";
import { publishingAgent } from "./actors.server";
import { findChange } from "./changes.server";
import { withPrimary } from "./runtime.server";

export const SAVE_ENTRY_ACTION = "kb_save";
export const PREFERENCE_NOTE_ACTION = "preference_note";
/** How many knowledge entries and noticed preferences the assistant may put before the owner in a day. */
export const PROPOSALS_PER_DAY = 100;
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
 * What the assistant filed for the knowledge base in the last day, decided or not. Every one is a
 * row in the journal and a card for the owner, so their number is bounded whatever becomes of them.
 */
export function proposedToday(now = Date.now()): number {
	return db
		.select({ id: jobs.id })
		.from(jobs)
		.where(
			and(
				inArray(jobs.action, [SAVE_ENTRY_ACTION, PREFERENCE_NOTE_ACTION]),
				eq(jobs.actor, "hub-ai"),
				gte(jobs.createdAt, new Date(now - 24 * 60 * 60_000)),
			),
		)
		.all().length;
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

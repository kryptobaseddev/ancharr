import {
	ActionFailure,
	auditAction,
	listJobs,
} from "#/lib/actions/journal.server";
import type { AuthSession } from "#/lib/better-auth.server";
import {
	type UndoEntry,
	undoAgentKnowledge,
	undoRefusal,
} from "#/lib/kb/akb/agent-undo.server";
import { recordOwnerAnswer } from "#/lib/kb/akb/memory.server";
import { exportKnowledgeBase } from "#/lib/kb/engine.server";
import { approveProposal, rejectPrimaryProposal } from "#/lib/mcp/tools";
import { proveOwner, takeProof } from "#/lib/owner-proof.server";
import { applyMerge } from "./answers.server";
import { keepLabel, memoryId } from "./change.server";
import { spoken } from "./naming.server";
import {
	addEvent,
	answerRun,
	closeQuestion,
	decline,
	eventsOf,
	findRun,
	forgetRemoved,
	isDeclined,
	markUndone,
	openQuestions,
	readQuestion,
	recordAnswer,
	type StoredQuestion,
	saveWatch,
	undecline,
	withdrawQuestion,
	writeState,
} from "./store.server";
import { maxDailyTokens, type WatchMode } from "./types";

/**
 * What the owner does with the curator's work. Only the HTTP handler calls this, with the session
 * it authorized; a background pass or a model never can, because it holds no session.
 */

/** Records changed under a proposal. Nothing was saved; the next look asks again if need be. */
function askAnew(question: StoredQuestion): never {
	withdrawQuestion(question);
	throw new ActionFailure(
		409,
		"The records changed since you saw this. Ancharr asks again after its next look.",
	);
}

async function merge(question: StoredQuestion, session: AuthSession) {
	const acting = takeProof(proveOwner(session, "approve"), "approve");
	if (!(await applyMerge(question, acting, answerRun(question.hash))))
		askAnew(question);
}

/**
 * The owner answers a question on its card. Behind it stands a normal proposal, which they could
 * as well decide in the approvals list. The hash is the one of the change they were shown.
 */
export async function answerCurator(
	answer: { key: string; choice: "apply" | "keep"; hash: string },
	session: AuthSession,
	now = new Date(),
): Promise<void> {
	const question = openQuestions().find(({ key }) => key === answer.key);
	if (!question)
		throw new ActionFailure(409, "That question is no longer open");
	if (question.hash !== answer.hash)
		throw new ActionFailure(
			409,
			"The records changed since you saw this. Review it again.",
		);
	const { key, jobId, title } = question;
	const job = jobId ? listJobs().find(({ id }) => id === jobId) : undefined;
	if (jobId && !job) return askAnew(question);
	if (answer.choice === "keep") {
		// The step that can be refused comes first, so a refused answer leaves nothing behind.
		if (job)
			await rejectPrimaryProposal(
				job.id,
				job.planHash,
				proveOwner(session, "approve"),
			);
		const remembered = recordOwnerAnswer(
			{ questionId: memoryId(key), question: title, answer: keepLabel },
			proveOwner(session, "answer"),
		);
		// With the proposal rejected the answer stands. The mark below keeps it without the memory.
		await (job
			? remembered.catch(() =>
					console.error("[ancharr] An answer was not saved to memory"),
				)
			: remembered);
		decline(key, now);
	} else if (job) {
		const done = await approveProposal(
			job.id,
			job.planHash,
			proveOwner(session, "approve"),
		).catch((error: unknown) => {
			// Refused before the proposal was touched, or withdrawn with a reason of its own.
			const untouched =
				!readQuestion(key) || openQuestions().some((q) => q.key === key);
			if (error instanceof ActionFailure && error.status === 409 && !untouched)
				return askAnew(question);
			throw error;
		});
		if (done.status !== "succeeded")
			throw new ActionFailure(409, "The change could not be saved");
	} else await merge(question, session);
	if (answer.choice === "apply") recordAnswer(question, now);
	closeQuestion(key);
	auditAction("ui", `curator.${answer.choice}`, "ok", key.slice(0, 128));
}

/**
 * Undo what one run wrote. The curator then leaves those differences alone, or its next look would
 * bring the same change back.
 */
export async function undoCurator(
	runId: string,
	session: AuthSession,
	now = new Date(),
): Promise<{ entries: UndoEntry[]; text: string }> {
	const run = findRun(runId);
	if (!run) throw new ActionFailure(404, "Unknown curator run");
	if (run.status === "running")
		throw new ActionFailure(
			409,
			"The curator is still working. Try again soon.",
		);
	if (run.job === "answer") {
		// All of it or nothing: a record somebody changed since would be left half merged.
		const entries = await undoAgentKnowledge(
			{ runId, whole: true },
			proveOwner(session, "undo"),
		);
		const refusal = undoRefusal(entries);
		if (refusal) throw new ActionFailure(409, refusal);
		// The question is answered with no after all.
		for (const { driftKey } of eventsOf(runId)) decline(driftKey, now);
		markUndone(runId, now);
		const text = "You undid your answer. The records are as they were.";
		noteUndo(runId, now, text);
		return { entries, text };
	}
	// Declined first: a crash after the undo must not let the next look repeat it.
	const marks = eventsOf(runId).flatMap(({ level, driftKey }) =>
		// A device taken back this way is remembered like any other the owner removed.
		level === "did" && !driftKey.startsWith("new:") && !isDeclined(driftKey)
			? [driftKey]
			: [],
	);
	for (const key of marks) decline(key, now);
	const names = await recordNames();
	let entries: UndoEntry[];
	try {
		entries = await undoAgentKnowledge({ runId }, proveOwner(session, "undo"));
		if (entries.length && entries.every(({ status }) => status !== "undone"))
			throw new ActionFailure(
				409,
				`Nothing was undone. ${whyKept(entries, names)}`,
			);
	} catch (error) {
		// Refused, so the curator's work stands and it goes on as before.
		undecline(marks);
		throw error;
	}
	const kept = entries.filter(({ status }) => status !== "undone");
	const text = kept.length
		? `${entries.length - kept.length} of ${entries.length} undone. ${whyKept(kept, names)}`
		: "Undone.";
	markUndone(runId, now);
	noteUndo(runId, now, `You undid a curator run. ${text}`);
	return { entries, text };
}

/** What Ancharr calls each record now, by reference. */
async function recordNames(): Promise<Map<string, string>> {
	const { inventory, facts } = spoken(await exportKnowledgeBase());
	return new Map([
		...(inventory.hosts ?? []).map((h) => [`host:${h.id}`, h.name] as const),
		...(inventory.services ?? []).map(
			(s) => [`service:${s.id}`, s.name] as const,
		),
		...facts.map((f) => [`fact:${f.slug}`, `the note ${f.slug}`] as const),
	]);
}

const keptBecause: Record<string, string> = {
	changed: "it changed since",
	removed: "it was removed later",
	needed: "something still uses it",
};

function whyKept(
	kept: readonly UndoEntry[],
	names: ReadonlyMap<string, string>,
): string {
	const shown = kept
		.slice(0, 3)
		.map(
			({ ref, status, removedLater }) =>
				`${names.get(ref) ?? ref}, because ${keptBecause[removedLater ? "removed" : status] ?? "it could not be undone"}`,
		);
	const more = kept.length - shown.length;
	return `Kept: ${shown.join("; ")}${more ? `; and ${more} more` : ""}.`;
}

function noteUndo(runId: string, at: Date, text: string): void {
	addEvent({
		runId,
		at,
		level: "changed",
		driftKey: `undo:${runId}`,
		step: null,
		text,
		reported: [],
	});
}

/** The owner has read the summary up to here. */
export function markSeen(now = new Date()): void {
	writeState("seen", now.toISOString());
}

/** The owner decides whether a device is expected to be always on. */
export async function setWatch(hostId: string, mode: WatchMode): Promise<void> {
	const { inventory } = await exportKnowledgeBase();
	if (!inventory.hosts?.some(({ id }) => id === hostId))
		throw new ActionFailure(404, "Unknown device");
	saveWatch(hostId, mode);
	auditAction("ui", "curator.watch", "ok", `${hostId}:${mode}`);
}

export function setDailyTokens(limit: number): void {
	if (!Number.isInteger(limit) || limit < 0 || limit > maxDailyTokens)
		throw new ActionFailure(400, "Choose a limit between 0 and 1,000,000");
	writeState("daily-tokens", limit);
	auditAction("ui", "curator.tokens", "ok", String(limit));
}

/** The owner wants a device they removed to be recorded when it is seen again. */
export function recordAgain(hostId: string): void {
	if (!forgetRemoved(hostId))
		throw new ActionFailure(404, "That device is not in the list any more");
	auditAction("ui", "curator.record_again", "ok", hostId);
}

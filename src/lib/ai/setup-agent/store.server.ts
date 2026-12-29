import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { onDatabaseOpen, sqlite } from "#/db";
import { rejectPending } from "#/lib/actions/journal.server";
import type { Driver } from "#/lib/adapters/providers";
import { AGENT_CHANGE_ACTION } from "#/lib/kb/akb/agent-lane.server";
import {
	type BudgetUsage,
	type ChangeKind,
	type ExternalPlanItem,
	type ExternalSystem,
	type PauseReason,
	type PlanOptions,
	type QuestionChoice,
	type QuestionKind,
	type RunStatus,
	type RunView,
	type SetupBudget,
	type SetupChange,
	type SetupEvent,
	type SetupEventType,
	type SetupPace,
	type SetupPhase,
	type SetupQuestion,
	type SetupRun,
	type SetupRunSummary,
	type SetupScope,
	setupPhases,
	type WorkItem,
	type WorkKind,
	type WorkStatus,
	waitsForOwnerDecision,
} from "./types";

/**
 * Durable state of setup runs. Everything a run needs to continue after a restart or a
 * closed tab lives here: phase cursor, work list, questions, events, budgets and the undo ledger.
 */
onDatabaseOpen((sqlite) => {
	sqlite.exec(`
  CREATE TABLE IF NOT EXISTS setup_runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    status TEXT NOT NULL,
    phase TEXT NOT NULL,
    pause_reason TEXT,
    scope_json TEXT NOT NULL,
    budget_json TEXT NOT NULL,
    usage_json TEXT NOT NULL,
    model INTEGER NOT NULL DEFAULT 0,
    pace TEXT NOT NULL DEFAULT 'normal',
    pace_confirmed INTEGER NOT NULL DEFAULT 0,
    progress_json TEXT,
    phase_state_json TEXT NOT NULL DEFAULT '{}',
    lease_owner TEXT,
    lease_until INTEGER,
    active_since INTEGER,
    progress_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS setup_runs_status ON setup_runs (status);
  CREATE TABLE IF NOT EXISTS setup_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    phase TEXT NOT NULL,
    text TEXT NOT NULL,
    data_json TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS setup_events_run ON setup_events (run_id, seq);
  CREATE TABLE IF NOT EXISTS setup_work (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    ip TEXT,
    port INTEGER,
    driver TEXT,
    label TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0,
    detail_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    UNIQUE (run_id, key)
  );
  CREATE TABLE IF NOT EXISTS setup_questions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    batch INTEGER NOT NULL,
    kind TEXT NOT NULL,
    prompt TEXT NOT NULL,
    choices_json TEXT NOT NULL,
    allow_text INTEGER NOT NULL,
    text_purpose TEXT,
    work_id TEXT,
    status TEXT NOT NULL,
    answer_json TEXT,
    credential_json TEXT,
    reported_json TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (run_id, key)
  );
  CREATE TABLE IF NOT EXISTS setup_changes (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    job_id TEXT,
    status TEXT NOT NULL,
    at INTEGER NOT NULL,
    UNIQUE (run_id, kind, target),
    UNIQUE (run_id, seq)
  );
  CREATE TABLE IF NOT EXISTS setup_credentials (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    work_id TEXT NOT NULL,
    question_id TEXT,
    driver TEXT NOT NULL,
    base_url TEXT NOT NULL,
    tls_key TEXT,
    source TEXT NOT NULL,
    sealed TEXT,
    created_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS setup_plans (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    system TEXT NOT NULL,
    summary TEXT NOT NULL,
    action TEXT,
    input_json TEXT NOT NULL DEFAULT 'null',
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    revision TEXT,
    previewed_at INTEGER,
    status TEXT NOT NULL,
    reason TEXT,
    options_json TEXT,
    UNIQUE (run_id, key)
  );
  CREATE TABLE IF NOT EXISTS setup_observations (
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    ip TEXT NOT NULL,
    PRIMARY KEY (run_id, id)
  );
  CREATE TABLE IF NOT EXISTS setup_discoveries (
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    discovery_run TEXT NOT NULL,
    PRIMARY KEY (run_id, discovery_run)
  );
  -- Phases an owner's answer or key still has to reach.
  CREATE TABLE IF NOT EXISTS setup_revisits (
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    phase TEXT NOT NULL,
    PRIMARY KEY (run_id, phase)
  );
  CREATE TABLE IF NOT EXISTS setup_steer (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0
  );
`);

	// Columns added after the tables first shipped on this branch, for databases created before them.
	for (const [table, column, type] of [
		["setup_runs", "pace_confirmed", "INTEGER NOT NULL DEFAULT 0"],
		["setup_runs", "progress_at", "INTEGER"],
		["setup_questions", "text_purpose", "TEXT"],
		["setup_plans", "options_json", "TEXT"],
		["setup_runs", "undo_owner", "TEXT"],
		["setup_runs", "undo_until", "INTEGER"],
		["setup_runs", "undo_from", "TEXT"],
		["setup_runs", "undo_change", "TEXT"],
		["setup_plans", "job_id", "TEXT"],
	] as const) {
		const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all() as {
			name: string;
		}[];
		if (!columns.some((c) => c.name === column))
			sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
	}
});

type Row = Record<string, unknown>;
const text = (value: unknown): string => String(value);
const json = <T>(value: unknown, fallback: T): T => {
	if (typeof value !== "string") return fallback;
	try {
		return JSON.parse(value) as T;
	} catch {
		return fallback;
	}
};
const iso = (value: unknown): string => new Date(Number(value)).toISOString();

/**
 * Write fencing. The runner holding a run's lease marks its async context; every write it makes
 * to that run checks, inside the same transaction, that the run is still running and the lease
 * is still its own. A runner that lost the lease (another process took over, or the owner paused,
 * cancelled or undid the run) can then change nothing. Owner requests carry no mark.
 */
const holder = new AsyncLocalStorage<{ runId: string; owner: string }>();

export class LeaseLost extends Error {
	constructor() {
		super("This runner no longer holds the run");
	}
}

/** A run may record at most this many changes, so a very large home cannot run away. */
export const MAX_CHANGES = 2000;

export class ChangeCapReached extends Error {
	constructor() {
		super("The run reached its change limit");
	}
}

export function asLeaseHolder<T>(
	runId: string,
	owner: string,
	work: () => T,
): T {
	return holder.run({ runId, owner }, work);
}

function fence(runId: string): void {
	const mark = holder.getStore();
	if (!mark || mark.runId !== runId) return;
	const row = sqlite
		.prepare("SELECT status, lease_owner FROM setup_runs WHERE id = ?")
		.get(runId) as Row | undefined;
	if (!row || row.status !== "running" || row.lease_owner !== mark.owner)
		throw new LeaseLost();
}

function guarded<T>(runId: string, work: () => T): T {
	return sqlite
		.transaction(() => {
			fence(runId);
			return work();
		})
		.immediate();
}

/** Real progress only: a host scanned, a phase done, a work item or change, an owner action. */
function progressed(runId: string): void {
	sqlite
		.prepare("UPDATE setup_runs SET progress_at = ? WHERE id = ?")
		.run(Date.now(), runId);
}

/** Throws LeaseLost when the calling runner may no longer write to this run. */
export function checkLease(runId: string): void {
	guarded(runId, () => undefined);
}

function toRun(row: Row): SetupRun {
	return {
		id: text(row.id),
		userId: text(row.user_id),
		status: text(row.status) as RunStatus,
		phase: text(row.phase) as SetupPhase,
		pauseReason: (row.pause_reason as PauseReason | null) ?? null,
		scope: json(row.scope_json, {
			ranges: [],
			ownerConfirmedWide: false,
			confirmedAt: {},
		}),
		budget: json<SetupBudget>(row.budget_json, {
			maxSteps: 0,
			maxTokens: 0,
			maxDurationMs: 0,
		}),
		usage: json<BudgetUsage>(row.usage_json, {
			steps: 0,
			tokens: 0,
			activeMs: 0,
		}),
		model: row.model === 1,
		pace: row.pace === "slow" ? "slow" : "normal",
		paceConfirmed: row.pace_confirmed === 1,
		progressAt: row.progress_at == null ? null : iso(row.progress_at),
		createdAt: iso(row.created_at),
		updatedAt: iso(row.updated_at),
		finishedAt: row.finished_at == null ? null : iso(row.finished_at),
		error: (row.error as string | null) ?? null,
	};
}

interface NewRun {
	userId: string;
	ranges: string[];
	ownerConfirmedWide: boolean;
	budget: SetupBudget;
	pace?: SetupPace;
	now?: number;
}

/** Create a run only while no other run is active, in one transaction. Null when one is. */
export function createRunIfIdle(input: NewRun): SetupRun | null {
	return sqlite
		.transaction(() => (activeRun() ? null : createRun(input)))
		.immediate();
}

export function createRun(input: NewRun): SetupRun {
	const id = randomUUID();
	const now = input.now ?? Date.now();
	sqlite
		.prepare(
			`INSERT INTO setup_runs (id, user_id, status, phase, pace, scope_json, budget_json, usage_json, active_since, progress_at, created_at, updated_at)
       VALUES (?, ?, 'running', 'orient', ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			id,
			input.userId,
			input.pace ?? "normal",
			JSON.stringify({
				ranges: input.ranges,
				ownerConfirmedWide: input.ownerConfirmedWide,
				confirmedAt: Object.fromEntries(
					input.ranges.map((cidr) => [cidr, new Date(now).toISOString()]),
				),
			}),
			JSON.stringify(input.budget),
			JSON.stringify({ steps: 0, tokens: 0, activeMs: 0 }),
			now,
			now,
			now,
			now,
		);
	const run = readRun(id);
	if (!run) throw new Error("Setup run read-back failed");
	return run;
}

export function readRun(id: string): SetupRun | null {
	const row = sqlite.prepare("SELECT * FROM setup_runs WHERE id = ?").get(id) as
		| Row
		| undefined;
	return row ? toRun(row) : null;
}

export function latestRun(userId?: string): SetupRun | null {
	const row = (
		userId
			? sqlite
					.prepare(
						"SELECT * FROM setup_runs WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
					)
					.get(userId)
			: sqlite
					.prepare(
						"SELECT * FROM setup_runs ORDER BY created_at DESC, rowid DESC LIMIT 1",
					)
					.get()
	) as Row | undefined;
	return row ? toRun(row) : null;
}

/** At most one run is active at a time across the hub. */
export function activeRun(): SetupRun | null {
	const row = sqlite
		.prepare(
			"SELECT * FROM setup_runs WHERE status IN ('running', 'paused', 'undoing') ORDER BY created_at DESC LIMIT 1",
		)
		.get() as Row | undefined;
	return row ? toRun(row) : null;
}

export function readPhaseState(runId: string): Record<string, unknown> {
	const row = sqlite
		.prepare("SELECT phase_state_json FROM setup_runs WHERE id = ?")
		.get(runId) as Row | undefined;
	return json(row?.phase_state_json, {});
}

export function writePhaseState(
	runId: string,
	state: Record<string, unknown>,
): void {
	guarded(runId, () =>
		sqlite
			.prepare(
				"UPDATE setup_runs SET phase_state_json = ?, updated_at = ? WHERE id = ?",
			)
			.run(JSON.stringify(state), Date.now(), runId),
	);
}

/** Move the phase cursor; the state of the finished phase is cleared. */
export function setPhase(runId: string, phase: SetupPhase): void {
	if (!setupPhases.includes(phase)) throw new Error("Unknown phase");
	guarded(runId, () => {
		sqlite
			.prepare(
				"UPDATE setup_runs SET phase = ?, phase_state_json = '{}', updated_at = ? WHERE id = ?",
			)
			.run(phase, Date.now(), runId);
		progressed(runId);
	});
}

/**
 * Status transitions. Active time accrues only while running, so pausing stops the clock.
 * Returns false when the run was not in one of the allowed source states.
 */
export function transition(
	runId: string,
	from: RunStatus[],
	to: RunStatus,
	extra: {
		pauseReason?: PauseReason | null;
		/** Why the run is now where it is; a reason for an earlier state goes with that state. */
		error?: string | null;
		now?: number;
		/** Written in the same transaction, so a runner can say why it stopped. */
		event?: {
			type: SetupEventType;
			phase: SetupPhase;
			text: string;
			data?: Record<string, unknown>;
		};
	} = {},
): boolean {
	const now = extra.now ?? Date.now();
	return sqlite
		.transaction(() => {
			// A runner moves only a run it still holds; owner requests carry no mark.
			fence(runId);
			const row = sqlite
				.prepare("SELECT * FROM setup_runs WHERE id = ?")
				.get(runId) as Row | undefined;
			if (!row || !from.includes(text(row.status) as RunStatus)) return false;
			const usage = json<BudgetUsage>(row.usage_json, {
				steps: 0,
				tokens: 0,
				activeMs: 0,
			});
			usage.activeMs += workedMs(row, now);
			const terminal =
				to === "cancelled" ||
				to === "completed" ||
				to === "failed" ||
				to === "undone";
			sqlite
				.prepare(
					`UPDATE setup_runs SET status = ?, pause_reason = ?, error = ?, usage_json = ?,
             active_since = ?, updated_at = ?, finished_at = ? WHERE id = ?`,
				)
				.run(
					to,
					to === "paused" ? (extra.pauseReason ?? "owner") : null,
					extra.error ?? null,
					JSON.stringify(usage),
					to === "running" ? now : null,
					now,
					terminal ? now : null,
					runId,
				);
			// The lease stays with its runner until it lets go, so undo and cancel can wait for that.
			if (extra.event)
				insertEvent(
					runId,
					extra.event.type,
					extra.event.phase,
					extra.event.text,
					extra.event.data ?? {},
				);
			if (to === "running") progressed(runId);
			// A key nobody used is not kept once the run ends; whole-run undo removes all credential rows of the run.
			if (to === "undone")
				sqlite
					.prepare("DELETE FROM setup_credentials WHERE run_id = ?")
					.run(runId);
			else if (terminal)
				sqlite
					.prepare(
						"UPDATE setup_credentials SET sealed = NULL WHERE run_id = ? AND used_at IS NULL",
					)
					.run(runId);
			return true;
		})
		.immediate();
}

/**
 * Time a running run worked since its usage was last added up. A lease that ran out ends it: the
 * hub was off or asleep after that, and that is no work.
 */
function workedMs(row: Row, now: number): number {
	if (row.status !== "running" || row.active_since == null) return 0;
	const until =
		row.lease_owner != null && row.lease_until != null
			? Math.min(now, Number(row.lease_until))
			: now;
	return Math.max(0, until - Number(row.active_since));
}

/** Current usage including the running stretch that has not been folded in yet. */
export function liveUsage(run: SetupRun, now = Date.now()): BudgetUsage {
	const row = sqlite
		.prepare(
			"SELECT status, active_since, lease_owner, lease_until FROM setup_runs WHERE id = ?",
		)
		.get(run.id) as Row | undefined;
	return {
		...run.usage,
		activeMs:
			run.usage.activeMs +
			(row && run.status === "running" ? workedMs(row, now) : 0),
	};
}

export function addUsage(runId: string, steps: number, tokens: number): void {
	guarded(runId, () => {
		{
			const row = sqlite
				.prepare("SELECT usage_json FROM setup_runs WHERE id = ?")
				.get(runId) as Row | undefined;
			if (!row) return;
			const usage = json<BudgetUsage>(row.usage_json, {
				steps: 0,
				tokens: 0,
				activeMs: 0,
			});
			usage.steps += steps;
			usage.tokens += tokens;
			sqlite
				.prepare(
					"UPDATE setup_runs SET usage_json = ?, updated_at = ? WHERE id = ?",
				)
				.run(JSON.stringify(usage), Date.now(), runId);
		}
	});
}

/** A new budget, unless the run has ended (cancelled, failed or undone): false then. */
export function setBudget(runId: string, budget: SetupBudget): boolean {
	return (
		sqlite
			.prepare(
				"UPDATE setup_runs SET budget_json = ?, updated_at = ? WHERE id = ? AND status NOT IN ('cancelled', 'failed', 'undoing', 'undone')",
			)
			.run(JSON.stringify(budget), Date.now(), runId).changes === 1
	);
}

/**
 * The owner's resume, all or nothing: the run must still be paused, then the work that goes with
 * it (such as approving ranges) runs, the pace is set and the run moves to running, in one
 * transaction. A refused resume changes nothing; a throw in before rolls everything back.
 */
export function resumeRun(
	runId: string,
	pace?: SetupPace,
	before?: () => void,
): boolean {
	return sqlite
		.transaction(() => {
			const row = sqlite
				.prepare("SELECT status, pause_reason FROM setup_runs WHERE id = ?")
				.get(runId) as Row | undefined;
			if (row?.status !== "paused") return false;
			before?.();
			if (pace) setPace(runId, pace, row.pause_reason === "ips");
			return transition(runId, ["paused"], "running");
		})
		.immediate();
}

export function setModelAvailable(runId: string, model: boolean): void {
	guarded(runId, () =>
		sqlite
			.prepare("UPDATE setup_runs SET model = ? WHERE id = ?")
			.run(model ? 1 : 0, runId),
	);
}

/** Widen scope only after the owner confirmed it; the caller has validated the ranges. */
export function setScope(runId: string, scope: SetupScope): void {
	sqlite
		.prepare(
			"UPDATE setup_runs SET scope_json = ?, updated_at = ? WHERE id = ?",
		)
		.run(JSON.stringify(scope), Date.now(), runId);
}

/**
 * Claim a running run for one runner process. A lease that a crashed or restarted process
 * left behind expires, so another process (or the same one after restart) takes over.
 */
export function claimLease(
	runId: string,
	owner: string,
	ttlMs: number,
	now = Date.now(),
): boolean {
	return sqlite
		.transaction(() => {
			const row = sqlite
				.prepare(
					"SELECT status, active_since, lease_owner, lease_until, usage_json FROM setup_runs WHERE id = ?",
				)
				.get(runId) as Row | undefined;
			if (row?.status !== "running") return false;
			const free = row.lease_owner == null || Number(row.lease_until) < now;
			if (!free && row.lease_owner !== owner) return false;
			sqlite
				.prepare(
					"UPDATE setup_runs SET lease_owner = ?, lease_until = ? WHERE id = ?",
				)
				.run(owner, now + ttlMs, runId);
			// Work starts now. What was done under a lease that ran out counts up to its end.
			if (free)
				addUp(
					runId,
					row,
					row.lease_owner == null ? 0 : workedMs(row, now),
					now,
				);
			return true;
		})
		.immediate();
}

function addUp(
	runId: string,
	row: Row,
	worked: number,
	since: number | null,
): void {
	const usage = json<BudgetUsage>(row.usage_json, {
		steps: 0,
		tokens: 0,
		activeMs: 0,
	});
	sqlite
		.prepare(
			"UPDATE setup_runs SET usage_json = ?, active_since = ? WHERE id = ?",
		)
		.run(
			JSON.stringify({ ...usage, activeMs: usage.activeMs + worked }),
			since,
			runId,
		);
}

/**
 * Wait until no runner holds the run: the holder let go, or its lease ran out because its
 * process died. Works across module copies and processes, since it reads only the database.
 */
export async function leaseReleased(
	runId: string,
	timeoutMs: number,
): Promise<boolean> {
	const until = Date.now() + timeoutMs;
	for (;;) {
		const row = sqlite
			.prepare("SELECT lease_owner, lease_until FROM setup_runs WHERE id = ?")
			.get(runId) as Row | undefined;
		if (
			!row ||
			row.lease_owner == null ||
			Number(row.lease_until ?? 0) < Date.now()
		)
			return true;
		if (Date.now() >= until) return false;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

export function releaseLease(runId: string, owner: string): void {
	sqlite
		.transaction(() => {
			const row = sqlite
				.prepare("SELECT * FROM setup_runs WHERE id = ? AND lease_owner = ?")
				.get(runId, owner) as Row | undefined;
			if (!row) return;
			// Still running: the hub stops. The time until another runner takes it is no work.
			if (row.status === "running")
				addUp(runId, row, workedMs(row, Date.now()), null);
			sqlite
				.prepare(
					"UPDATE setup_runs SET lease_owner = NULL, lease_until = NULL WHERE id = ?",
				)
				.run(runId);
		})
		.immediate();
}

/** How long an undo's claim lasts without a heartbeat; a dead undo is taken over after it. */
export const UNDO_CLAIM_MS = 30_000;

/**
 * The owner's undo holds its own claim, renewed while it works, so two undo requests never run
 * together and a dead one is taken over only once its claim expired. The status before the undo
 * is kept, so a single-change undo puts the run back as it was.
 */
export function claimUndo(
	runId: string,
	owner: string,
	ms: number,
	now = Date.now(),
	/** The one change the owner asked to undo; null for the whole run. */
	changeId: string | null = null,
): "claimed" | "running" | "busy" | "undone" | "missing" | "applying" {
	return sqlite
		.transaction(() => {
			const row = sqlite
				.prepare("SELECT status, undo_until FROM setup_runs WHERE id = ?")
				.get(runId) as Row | undefined;
			if (!row) return "missing" as const;
			const status = text(row.status);
			if (status === "undone") return "undone" as const;
			if (status === "running") return "running" as const;
			if (status === "undoing" && Number(row.undo_until ?? 0) >= now)
				return "busy" as const;
			// Checked in the same transaction that claims: no plan item starts once undo holds it.
			if (applyingPlan(runId)) return "applying" as const;
			sqlite
				.prepare(
					`UPDATE setup_runs SET status = 'undoing',
             undo_from = CASE WHEN status = 'undoing' THEN undo_from ELSE status END,
             undo_owner = ?, undo_until = ?, undo_change = ?, updated_at = ? WHERE id = ?`,
				)
				.run(owner, now + ms, changeId, now, runId);
			return "claimed" as const;
		})
		.immediate();
}

/** Thrown inside an undo whose claim another request has taken: it stops at once. */
export class UndoLost extends Error {}

/** Whether this claimant still holds the run's undo. Call inside the compensating transaction. */
export function holdsUndo(runId: string, owner: string): boolean {
	return Boolean(
		sqlite
			.prepare(
				"SELECT 1 FROM setup_runs WHERE id = ? AND status = 'undoing' AND undo_owner = ?",
			)
			.get(runId, owner),
	);
}

/** True while a change to another system is being made for this run. */
export function applyingPlan(runId: string): boolean {
	return Boolean(
		sqlite
			.prepare(
				"SELECT 1 FROM setup_plans WHERE run_id = ? AND status = 'applying'",
			)
			.get(runId),
	);
}

export function renewUndo(runId: string, owner: string, ms: number): boolean {
	return (
		sqlite
			.prepare(
				"UPDATE setup_runs SET undo_until = ? WHERE id = ? AND status = 'undoing' AND undo_owner = ?",
			)
			.run(Date.now() + ms, runId, owner).changes === 1
	);
}

/** End the undo: a whole-run undo finishes the run as undone; otherwise it returns as it was. */
export function finishUndo(
	runId: string,
	owner: string,
	whole: boolean,
	event?: { phase: SetupPhase; text: string },
): boolean {
	return sqlite
		.transaction(() => {
			const now = Date.now();
			const moved = sqlite
				.prepare(
					`UPDATE setup_runs SET status = CASE WHEN ? THEN 'undone' ELSE COALESCE(undo_from, 'paused') END,
             undo_owner = NULL, undo_until = NULL, updated_at = ?,
             finished_at = CASE WHEN ? THEN ? ELSE finished_at END
           WHERE id = ? AND status = 'undoing' AND undo_owner = ?`,
				)
				.run(whole ? 1 : 0, now, whole ? 1 : 0, now, runId, owner);
			if (moved.changes !== 1) return false;
			if (whole)
				sqlite
					.prepare("DELETE FROM setup_credentials WHERE run_id = ?")
					.run(runId);
			if (event) insertEvent(runId, "status", event.phase, event.text, {});
			return true;
		})
		.immediate();
}

export function runnableRunIds(): string[] {
	return (
		sqlite
			.prepare(
				"SELECT id FROM setup_runs WHERE status = 'running' ORDER BY created_at",
			)
			.all() as Row[]
	).map((row) => text(row.id));
}

// Events

const EVENT_TEXT_MAX = 500;

export function appendEvent(
	runId: string,
	type: SetupEventType,
	phase: SetupPhase,
	message: string,
	data: Record<string, unknown> = {},
): void {
	guarded(runId, () => insertEvent(runId, type, phase, message, data));
}

function insertEvent(
	runId: string,
	type: SetupEventType,
	phase: SetupPhase,
	message: string,
	data: Record<string, unknown>,
): void {
	sqlite
		.prepare(
			"INSERT INTO setup_events (run_id, type, phase, text, data_json, at) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run(
			runId,
			type,
			phase,
			// Never ends in the middle of an address or a name.
			message.length > EVENT_TEXT_MAX
				? `${message.slice(0, EVENT_TEXT_MAX - 1).replace(/\s+\S*$/, "")}…`
				: message,
			JSON.stringify(data),
			Date.now(),
		);
}

export function readEvents(
	runId: string,
	after = 0,
	limit = 500,
): SetupEvent[] {
	return (
		sqlite
			.prepare(
				"SELECT * FROM setup_events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?",
			)
			.all(runId, after, limit) as Row[]
	).map((row) => ({
		seq: Number(row.seq),
		runId: text(row.run_id),
		type: text(row.type) as SetupEventType,
		phase: text(row.phase) as SetupPhase,
		text: text(row.text),
		data: json(row.data_json, {}),
		at: iso(row.at),
	}));
}

// Work list

function toWork(row: Row): WorkItem {
	return {
		id: text(row.id),
		runId: text(row.run_id),
		kind: text(row.kind) as WorkKind,
		status: text(row.status) as WorkStatus,
		ip: (row.ip as string | null) ?? null,
		port: row.port == null ? null : Number(row.port),
		driver: (row.driver as Driver | null) ?? null,
		label: text(row.label),
		confidence: Number(row.confidence),
		detail: json(row.detail_json, {}),
		updatedAt: iso(row.updated_at),
	};
}

/** Insert a work item once per key; a second call returns the existing item unchanged. */
export function upsertWork(
	runId: string,
	key: string,
	item: {
		kind: WorkKind;
		ip: string | null;
		port: number | null;
		driver: Driver | null;
		label: string;
		confidence: number;
		detail?: Record<string, unknown>;
	},
): { item: WorkItem; created: boolean } {
	return guarded(runId, () => insertWork(runId, key, item));
}

function insertWork(
	runId: string,
	key: string,
	item: Parameters<typeof upsertWork>[2],
): { item: WorkItem; created: boolean } {
	const existing = sqlite
		.prepare("SELECT * FROM setup_work WHERE run_id = ? AND key = ?")
		.get(runId, key) as Row | undefined;
	if (existing) return { item: toWork(existing), created: false };
	const id = randomUUID();
	progressed(runId);
	sqlite
		.prepare(
			`INSERT INTO setup_work (id, run_id, key, kind, status, ip, port, driver, label, confidence, detail_json, updated_at)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			id,
			runId,
			key,
			item.kind,
			item.ip,
			item.port,
			item.driver,
			item.label.slice(0, 200),
			item.confidence,
			JSON.stringify(item.detail ?? {}),
			Date.now(),
		);
	return { item: readWork(id) as WorkItem, created: true };
}

export function readWork(id: string): WorkItem | null {
	const row = sqlite.prepare("SELECT * FROM setup_work WHERE id = ?").get(id) as
		| Row
		| undefined;
	return row ? toWork(row) : null;
}

export function listWork(runId: string, kind?: WorkKind): WorkItem[] {
	return (
		(kind
			? sqlite
					.prepare(
						"SELECT * FROM setup_work WHERE run_id = ? AND kind = ? ORDER BY rowid",
					)
					.all(runId, kind)
			: sqlite
					.prepare("SELECT * FROM setup_work WHERE run_id = ? ORDER BY rowid")
					.all(runId)) as Row[]
	).map(toWork);
}

export function updateWork(
	id: string,
	change: {
		status?: WorkStatus;
		driver?: Driver | null;
		label?: string;
		confidence?: number;
		detail?: Record<string, unknown>;
	},
): WorkItem | null {
	const current = readWork(id);
	if (!current) return null;
	return guarded(current.runId, () => {
		if (change.status && change.status !== current.status)
			progressed(current.runId);
		sqlite
			.prepare(
				"UPDATE setup_work SET status = ?, driver = ?, label = ?, confidence = ?, detail_json = ?, updated_at = ? WHERE id = ?",
			)
			.run(
				change.status ?? current.status,
				change.driver === undefined ? current.driver : change.driver,
				(change.label ?? current.label).slice(0, 200),
				change.confidence ?? current.confidence,
				JSON.stringify(
					change.detail
						? { ...current.detail, ...change.detail }
						: current.detail,
				),
				Date.now(),
				id,
			);
		return readWork(id);
	});
}

// Questions

function toQuestion(row: Row): SetupQuestion {
	return {
		id: text(row.id),
		runId: text(row.run_id),
		batch: Number(row.batch),
		kind: text(row.kind) as QuestionKind,
		prompt: text(row.prompt),
		choices: json<QuestionChoice[]>(row.choices_json, []),
		allowText: row.allow_text === 1,
		textPurpose: (row.text_purpose as string | null) ?? null,
		workId: (row.work_id as string | null) ?? null,
		status: text(row.status) as SetupQuestion["status"],
		answer: json(row.answer_json, null),
		reported: json(row.reported_json, null),
		credential: json(row.credential_json, null),
		createdAt: iso(row.created_at),
	};
}

/** Questions asked in the same phase share a batch so the owner answers them together. */
export function askQuestion(
	runId: string,
	key: string,
	question: {
		batch: number;
		kind: QuestionKind;
		prompt: string;
		choices: QuestionChoice[];
		allowText: boolean;
		/** Fixed server label for the free text. Without one, no free text is accepted. */
		textPurpose?: string | null;
		workId: string | null;
		reported?: SetupQuestion["reported"];
		credential?: SetupQuestion["credential"];
	},
): { question: SetupQuestion; created: boolean } {
	return guarded(runId, () => insertQuestion(runId, key, question));
}

/** At most this many questions wait at once in a run; key cards are not counted. */
export const MAX_OPEN_QUESTIONS = 12;
/** A model adds at most this many questions in a run. */
export const MAX_MODEL_QUESTIONS = 3;

/** The run already has as many open questions as the owner should face at once. */
export class QuestionLimit extends Error {
	constructor() {
		super("Enough questions are waiting for the owner already.");
	}
}

function insertQuestion(
	runId: string,
	key: string,
	question: Parameters<typeof askQuestion>[2],
): { question: SetupQuestion; created: boolean } {
	const existing = sqlite
		.prepare("SELECT * FROM setup_questions WHERE run_id = ? AND key = ?")
		.get(runId, key) as Row | undefined;
	if (existing) return { question: toQuestion(existing), created: false };
	if (question.kind !== "credential") {
		const { open, model } = sqlite
			.prepare(
				"SELECT SUM(status = 'open') AS open, SUM(key LIKE 'model:%') AS model FROM setup_questions WHERE run_id = ? AND kind <> 'credential'",
			)
			.get(runId) as { open: number | null; model: number | null };
		if (
			(open ?? 0) >= MAX_OPEN_QUESTIONS ||
			(key.startsWith("model:") && (model ?? 0) >= MAX_MODEL_QUESTIONS)
		)
			throw new QuestionLimit();
	}
	const id = randomUUID();
	sqlite
		.prepare(
			`INSERT INTO setup_questions (id, run_id, key, batch, kind, prompt, choices_json, allow_text, text_purpose, work_id, status, reported_json, credential_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
		)
		.run(
			id,
			runId,
			key,
			question.batch,
			question.kind,
			question.prompt.slice(0, 600),
			JSON.stringify(question.choices),
			question.allowText && question.textPurpose ? 1 : 0,
			question.allowText && question.textPurpose ? question.textPurpose : null,
			question.workId,
			question.reported ? JSON.stringify(question.reported) : null,
			question.credential ? JSON.stringify(question.credential) : null,
			Date.now(),
		);
	return { question: readQuestion(id) as SetupQuestion, created: true };
}

export function readQuestion(id: string): SetupQuestion | null {
	const row = sqlite
		.prepare("SELECT * FROM setup_questions WHERE id = ?")
		.get(id) as Row | undefined;
	return row ? toQuestion(row) : null;
}

/** The stable key a question was asked under, which memory uses as its question id. */
export function questionKey(id: string): string | null {
	const row = sqlite
		.prepare("SELECT key FROM setup_questions WHERE id = ?")
		.get(id) as Row | undefined;
	return row ? text(row.key) : null;
}

/** The keys of this run's questions that start with prefix. */
export function questionKeysLike(runId: string, prefix: string): string[] {
	return (
		sqlite
			.prepare(
				"SELECT key FROM setup_questions WHERE run_id = ? AND substr(key, 1, ?) = ?",
			)
			.all(runId, prefix.length, prefix) as { key: string }[]
	).map((row) => row.key);
}

export function questionByKey(
	runId: string,
	key: string,
): SetupQuestion | null {
	const row = sqlite
		.prepare("SELECT * FROM setup_questions WHERE run_id = ? AND key = ?")
		.get(runId, key) as Row | undefined;
	return row ? toQuestion(row) : null;
}

export function listQuestions(runId: string): SetupQuestion[] {
	return (
		sqlite
			.prepare("SELECT * FROM setup_questions WHERE run_id = ? ORDER BY rowid")
			.all(runId) as Row[]
	).map(toQuestion);
}

export function answerQuestion(
	id: string,
	answer: { choice: string | null; text: string | null },
): boolean {
	const row = sqlite
		.prepare("SELECT run_id FROM setup_questions WHERE id = ?")
		.get(id) as Row | undefined;
	if (!row) return false;
	return guarded(text(row.run_id), () => {
		const done =
			sqlite
				.prepare(
					"UPDATE setup_questions SET status = 'answered', answer_json = ? WHERE id = ? AND status = 'open' AND EXISTS (SELECT 1 FROM setup_runs WHERE setup_runs.id = setup_questions.run_id AND setup_runs.status NOT IN ('cancelled', 'failed', 'undoing', 'undone'))",
				)
				.run(JSON.stringify(answer), id).changes > 0;
		if (done) progressed(text(row.run_id));
		return done;
	});
}

/** A question about the same thing again: the earlier one is closed, a new card is asked. */
/** Change what an open key card says. An answered card stays as the owner saw it. */
export function updateCard(
	id: string,
	card: Pick<SetupQuestion, "prompt" | "credential">,
): void {
	const row = sqlite
		.prepare("SELECT run_id FROM setup_questions WHERE id = ?")
		.get(id) as Row | undefined;
	if (!row) return;
	guarded(text(row.run_id), () =>
		sqlite
			.prepare(
				"UPDATE setup_questions SET prompt = ?, credential_json = ? WHERE id = ? AND status = 'open'",
			)
			.run(card.prompt.slice(0, 600), JSON.stringify(card.credential), id),
	);
}

export function dismissQuestion(id: string): void {
	const row = sqlite
		.prepare("SELECT run_id FROM setup_questions WHERE id = ?")
		.get(id) as Row | undefined;
	if (!row) return;
	guarded(text(row.run_id), () =>
		sqlite
			.prepare(
				"UPDATE setup_questions SET status = 'dismissed', key = key || ':' || id WHERE id = ? AND status = 'open'",
			)
			.run(id),
	);
}

export function nextBatch(runId: string): number {
	const row = sqlite
		.prepare("SELECT MAX(batch) AS batch FROM setup_questions WHERE run_id = ?")
		.get(runId) as Row | undefined;
	return Number(row?.batch ?? 0) + 1;
}

// Undo ledger

function toChange(row: Row): SetupChange {
	return decided({
		id: text(row.id),
		runId: text(row.run_id),
		kind: text(row.kind) as ChangeKind,
		target: text(row.target),
		before: json(row.before_json, null),
		after: json(row.after_json, null),
		jobId: (row.job_id as string | null) ?? null,
		status: text(row.status) as SetupChange["status"],
		at: iso(row.at),
	});
}

/**
 * A held change reads as what became of its job: approved or declined by the owner, undone when a
 * setup undo withdrew it, or failed in the job's own words. A held connection has no job; it is settled once a connection to the same
 * service and address exists, whoever saved it.
 */
function decided(change: SetupChange): SetupChange {
	if (change.status !== "held") return change;
	if (!change.jobId) {
		const { driver, baseUrl } = (change.after ?? {}) as {
			driver?: string;
			baseUrl?: string;
		};
		const saved = sqlite
			.prepare("SELECT 1 FROM providers WHERE driver = ? AND base_url = ?")
			.get(driver ?? "", baseUrl ?? "");
		return saved ? { ...change, status: "manual" } : change;
	}
	const job = sqlite
		.prepare("SELECT status, result_json, expires_at FROM jobs WHERE id = ?")
		.get(change.jobId) as Row | undefined;
	if (!job) return change;
	// A pending proposal past its time can no longer be approved: it expired.
	const status =
		job.status === "pending" && Number(job.expires_at) <= Date.now()
			? "expired"
			: text(job.status);
	if (status === "pending" || status === "running") return change;
	const result =
		status === "failed"
			? json<{ rejected?: unknown; by?: unknown } | null>(job.result_json, null)
			: null;
	// Rows from before the journal wrote down who rejected were the owner's.
	const rejected = result?.by === "undo" ? "undone" : "declined";
	return {
		...change,
		status:
			status === "succeeded"
				? "approved"
				: result?.rejected === true
					? rejected
					: "failed",
		// Always set: setup proposes nothing again that has one.
		jobStatus: status,
	};
}

export function recordChange(
	runId: string,
	change: {
		kind: ChangeKind;
		target: string;
		before: unknown;
		after: unknown;
		jobId: string | null;
		status?: SetupChange["status"];
	},
): SetupChange {
	return guarded(runId, () => insertChange(runId, change));
}

function insertChange(
	runId: string,
	change: Parameters<typeof recordChange>[1],
): SetupChange {
	// One entry per target and run, so a resumed step never records twice.
	const existing = sqlite
		.prepare(
			"SELECT * FROM setup_changes WHERE run_id = ? AND kind = ? AND target = ?",
		)
		.get(runId, change.kind, change.target) as Row | undefined;
	if (existing) return toChange(existing);
	const id = randomUUID();
	// Numbered inside the transaction; (run_id, seq) is unique.
	const row = sqlite
		.prepare(
			"SELECT COALESCE(MAX(seq), -1) + 1 AS seq, COUNT(*) AS n FROM setup_changes WHERE run_id = ?",
		)
		.get(runId) as Row;
	if (Number(row.n) >= MAX_CHANGES) throw new ChangeCapReached();
	const seq = Number(row.seq);
	progressed(runId);
	sqlite
		.prepare(
			`INSERT INTO setup_changes (id, run_id, seq, kind, target, before_json, after_json, job_id, status, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			id,
			runId,
			seq,
			change.kind,
			change.target,
			JSON.stringify(change.before ?? null),
			JSON.stringify(change.after ?? null),
			change.jobId,
			change.status ?? "applied",
			Date.now(),
		);
	return toChange(
		sqlite.prepare("SELECT * FROM setup_changes WHERE id = ?").get(id) as Row,
	);
}

export function listChanges(runId: string): SetupChange[] {
	return (
		sqlite
			.prepare("SELECT * FROM setup_changes WHERE run_id = ? ORDER BY seq")
			.all(runId) as Row[]
	).map(toChange);
}

export function setChangeStatus(
	id: string,
	status: SetupChange["status"],
	settled: { target?: string; after?: unknown; jobId?: string | null } = {},
): void {
	const row = sqlite
		.prepare("SELECT run_id FROM setup_changes WHERE id = ?")
		.get(id) as Row | undefined;
	if (!row) return;
	guarded(text(row.run_id), () => {
		sqlite
			.prepare(
				`UPDATE setup_changes SET status = ?, target = COALESCE(?, target),
           after_json = COALESCE(?, after_json), job_id = COALESCE(?, job_id) WHERE id = ?`,
			)
			.run(
				status,
				settled.target ?? null,
				settled.after === undefined ? null : JSON.stringify(settled.after),
				settled.jobId ?? null,
				id,
			);
		progressed(text(row.run_id));
	});
}

/** Settle an applied change, only if it is still applied: true when this call moved it. */
export function settleApplied(
	id: string,
	status: SetupChange["status"],
): boolean {
	const row = sqlite
		.prepare("SELECT run_id FROM setup_changes WHERE id = ?")
		.get(id) as Row | undefined;
	if (!row) return false;
	return guarded(
		text(row.run_id),
		() =>
			sqlite
				.prepare(
					"UPDATE setup_changes SET status = ? WHERE id = ? AND status = 'applied'",
				)
				.run(status, id).changes === 1,
	);
}

export function isApplied(id: string): boolean {
	return Boolean(
		sqlite
			.prepare(
				"SELECT 1 FROM setup_changes WHERE id = ? AND status = 'applied'",
			)
			.get(id),
	);
}

/** Whether this run created the given target (so later steps may build on it). */
export function runCreated(
	runId: string,
	kind: ChangeKind,
	target: string,
): boolean {
	return (
		sqlite
			.prepare(
				"SELECT 1 FROM setup_changes WHERE run_id = ? AND kind = ? AND target = ? AND status = 'applied'",
			)
			.get(runId, kind, target) !== undefined
	);
}

// Credentials: sealed values stay in this table; only references leave it.

export function createCredentialSlot(input: {
	runId: string;
	workId: string;
	questionId: string | null;
	driver: Driver;
	baseUrl: string;
	tlsKeySha256: string | null;
	source: "owner" | "service";
}): string {
	const id = `cred_${randomUUID().replace(/-/g, "")}`;
	fence(input.runId);
	sqlite
		.prepare(
			`INSERT INTO setup_credentials (id, run_id, work_id, question_id, driver, base_url, tls_key, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			id,
			input.runId,
			input.workId,
			input.questionId,
			input.driver,
			input.baseUrl,
			input.tlsKeySha256,
			input.source,
			Date.now(),
		);
	return id;
}

export interface CredentialSlot {
	id: string;
	runId: string;
	workId: string;
	questionId: string | null;
	driver: Driver;
	baseUrl: string;
	/** SPKI SHA-256 the card showed for an HTTPS origin; the key opens only for it. */
	tlsKeySha256: string | null;
	source: "owner" | "service";
	filled: boolean;
	used: boolean;
}

function toSlot(row: Row): CredentialSlot {
	return {
		id: text(row.id),
		runId: text(row.run_id),
		workId: text(row.work_id),
		questionId: (row.question_id as string | null) ?? null,
		driver: text(row.driver) as Driver,
		baseUrl: text(row.base_url),
		tlsKeySha256: (row.tls_key as string | null) ?? null,
		source: text(row.source) as CredentialSlot["source"],
		filled: row.sealed != null,
		used: row.used_at != null,
	};
}

export function readCredentialSlot(id: string): CredentialSlot | null {
	const row = sqlite
		.prepare("SELECT * FROM setup_credentials WHERE id = ?")
		.get(id) as Row | undefined;
	return row ? toSlot(row) : null;
}

export function credentialSlotsFor(
	runId: string,
	workId: string,
): CredentialSlot[] {
	return (
		sqlite
			.prepare(
				"SELECT * FROM setup_credentials WHERE run_id = ? AND work_id = ? ORDER BY rowid",
			)
			.all(runId, workId) as Row[]
	).map(toSlot);
}

/** Store a sealed envelope for an empty slot exactly once. */
export function fillCredentialSlot(id: string, sealed: string): boolean {
	return (
		sqlite
			.prepare(
				"UPDATE setup_credentials SET sealed = ? WHERE id = ? AND sealed IS NULL AND EXISTS (SELECT 1 FROM setup_runs WHERE setup_runs.id = setup_credentials.run_id AND setup_runs.status NOT IN ('cancelled', 'failed', 'undoing', 'undone'))",
			)
			.run(sealed, id).changes > 0
	);
}

/** Server-only: the sealed envelope, for the one call that opens it. */
export function sealedCredential(id: string): string | null {
	const row = sqlite
		.prepare("SELECT sealed FROM setup_credentials WHERE id = ?")
		.get(id) as Row | undefined;
	return (row?.sealed as string | null) ?? null;
}

export function markCredentialUsed(id: string): void {
	const row = sqlite
		.prepare("SELECT run_id FROM setup_credentials WHERE id = ?")
		.get(id) as Row | undefined;
	if (!row) return;
	guarded(text(row.run_id), () =>
		sqlite
			.prepare("UPDATE setup_credentials SET used_at = ? WHERE id = ?")
			.run(Date.now(), id),
	);
}

// External plans: each item is the exact input of one existing journaled action.

function toPlan(row: Row): ExternalPlanItem {
	return {
		id: text(row.id),
		runId: text(row.run_id),
		system: text(row.system) as ExternalSystem,
		summary: text(row.summary),
		action: (row.action as string | null) ?? null,
		input: json(row.input_json, null),
		before: json(row.before_json, null),
		after: json(row.after_json, null),
		revision: (row.revision as string | null) ?? null,
		status: text(row.status) as ExternalPlanItem["status"],
		reason: (row.reason as string | null) ?? null,
		options: json(row.options_json, null),
		chosen: json<PlanOptions | null>(row.options_json, null)?.chosen ?? {},
		confirmDevice:
			json<PlanOptions | null>(row.options_json, null)?.confirmDevice ?? null,
		ready: inputReady(
			(row.action as string | null) ?? null,
			json(row.input_json, null),
		),
	};
}

/** Every id the action needs is present. Items that are not ready wait for the owner's pick. */
function inputReady(action: string | null, input: unknown): boolean {
	if (!action || !input || typeof input !== "object") return false;
	const value = input as Record<string, unknown>;
	if (action === "provision_private_route") {
		if (!value.dnsProviderId) return false;
		if (value.proxy === undefined) return true;
		const proxy = value.proxy as Record<string, unknown> | null;
		return Boolean(
			proxy?.providerId && proxy.accessListId && proxy.certificateId,
		);
	}
	if (action === "tag_tailscale_nas")
		return Boolean(value.providerId && value.nodeId && value.hostId);
	return false;
}

/** The owner's or the server's picks for an item: a new input and options, previewed again later. */
export function setPlanChoice(
	id: string,
	input: unknown,
	options: unknown,
): void {
	sqlite
		.prepare(
			"UPDATE setup_plans SET input_json = ?, options_json = ?, previewed_at = NULL, revision = NULL, before_json = 'null', after_json = 'null' WHERE id = ?",
		)
		.run(JSON.stringify(input ?? null), JSON.stringify(options ?? null), id);
}

/** Options read again without a change to what is picked. */
export function setPlanOptions(id: string, options: unknown): void {
	sqlite
		.prepare("UPDATE setup_plans SET options_json = ? WHERE id = ?")
		.run(JSON.stringify(options ?? null), id);
}

/** Change what an item asks for (such as adding a proxy to a DNS name) before it is approved. */
export function updatePlanRequest(
	id: string,
	plan: { system: ExternalSystem; summary: string; input: unknown },
): void {
	const row = sqlite
		.prepare("SELECT run_id FROM setup_plans WHERE id = ?")
		.get(id) as Row | undefined;
	if (!row) return;
	// Fenced like every runner write; the options are read again at once.
	fence(text(row.run_id));
	sqlite
		.prepare(
			"UPDATE setup_plans SET system = ?, summary = ?, input_json = ?, options_json = NULL, previewed_at = NULL, revision = NULL WHERE id = ? AND status = 'proposed'",
		)
		.run(
			plan.system,
			plan.summary.slice(0, 300),
			JSON.stringify(plan.input),
			id,
		);
}

export function upsertPlan(
	runId: string,
	key: string,
	plan: {
		system: ExternalSystem;
		summary: string;
		action: string | null;
		input: unknown;
		status?: ExternalPlanItem["status"];
		reason?: string | null;
		/** For a manual step: the exact values to enter, as plain fields. */
		after?: unknown;
	},
): ExternalPlanItem {
	fence(runId);
	sqlite
		.prepare(
			`INSERT INTO setup_plans (id, run_id, key, system, summary, action, input_json, before_json, after_json, status, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'null', ?, ?, ?) ON CONFLICT (run_id, key) DO NOTHING`,
		)
		.run(
			randomUUID(),
			runId,
			key,
			plan.system,
			plan.summary.slice(0, 300),
			plan.action,
			JSON.stringify(plan.input ?? null),
			JSON.stringify(plan.after ?? null),
			plan.status ?? "proposed",
			plan.reason ?? null,
		);
	return toPlan(
		sqlite
			.prepare("SELECT * FROM setup_plans WHERE run_id = ? AND key = ?")
			.get(runId, key) as Row,
	);
}

/** Store the action's own preview of an item: what it shows now and what it would change. */
export function setPlanPreview(
	id: string,
	preview: { before: unknown; after: unknown; revision: string | null },
): void {
	sqlite
		.prepare(
			"UPDATE setup_plans SET before_json = ?, after_json = ?, revision = ?, previewed_at = ? WHERE id = ?",
		)
		.run(
			JSON.stringify(preview.before ?? null),
			JSON.stringify(preview.after ?? null),
			preview.revision,
			Date.now(),
			id,
		);
}

/** Oldest preview among the ready proposed items; null while one of them has none. */
export function planPreviewedAt(runId: string): number | null {
	const rows = sqlite
		.prepare(
			"SELECT * FROM setup_plans WHERE run_id = ? AND status = 'proposed' AND action IS NOT NULL",
		)
		.all(runId) as Row[];
	const ready = rows.filter((row) => toPlan(row).ready);
	if (!ready.length || ready.some((row) => row.previewed_at == null))
		return null;
	return Math.min(...ready.map((row) => Number(row.previewed_at)));
}

/** Move an item; with from, only while it still has that status. False when it did not move. */
export function setPlanStatus(
	id: string,
	status: ExternalPlanItem["status"],
	reason: string | null = null,
	from?: ExternalPlanItem["status"],
): boolean {
	return (
		sqlite
			.prepare(
				"UPDATE setup_plans SET status = ?, reason = ? WHERE id = ? AND (? IS NULL OR status = ?)",
			)
			.run(status, reason, id, from ?? null, from ?? null).changes === 1
	);
}

/** Claim one item for its single run: proposed to applying, or false if someone else did. */
export function claimPlanItem(id: string): boolean {
	// Never while the run is being undone: undo and a change to another system never overlap.
	return (
		sqlite
			.prepare(
				"UPDATE setup_plans SET status = 'applying', reason = NULL WHERE id = ? AND status = 'proposed' AND (SELECT status FROM setup_runs WHERE setup_runs.id = setup_plans.run_id) NOT IN ('undoing', 'undone')",
			)
			.run(id).changes === 1
	);
}

/** The journal job an applying item runs as, stored before it is approved. */
export function setPlanJob(id: string, jobId: string): void {
	sqlite
		.prepare(
			"UPDATE setup_plans SET job_id = ? WHERE id = ? AND status = 'applying'",
		)
		.run(jobId, id);
}

const INTERRUPTED =
	"Ancharr stopped while making this change and cannot confirm its outcome. Check the other system before trying again.";

/**
 * Items a crash left in "applying", settled from their journal job at start: succeeded is
 * applied, failed is failed, anything else is unverified, and a proposal never approved is
 * expired so it cannot run later.
 */
export function settleInterruptedPlans(): number {
	const rows = sqlite
		.prepare("SELECT id, job_id FROM setup_plans WHERE status = 'applying'")
		.all() as Row[];
	for (const row of rows) {
		const jobId = (row.job_id as string | null) ?? null;
		const job = jobId
			? (sqlite.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as
					| Row
					| undefined)
			: undefined;
		if (jobId)
			sqlite
				.prepare(
					"UPDATE jobs SET status = 'expired' WHERE id = ? AND status = 'pending'",
				)
				.run(jobId);
		const status = job?.status;
		if (status === "succeeded")
			setPlanStatus(text(row.id), "applied", null, "applying");
		else if (status === "failed")
			setPlanStatus(
				text(row.id),
				"failed",
				"The change did not apply. Check Activity for details.",
				"applying",
			);
		else setPlanStatus(text(row.id), "unverified", INTERRUPTED, "applying");
	}
	return rows.length;
}

/** Fixed text on an item that stays open, such as a device name that did not match. */
export function setPlanReason(id: string, reason: string): void {
	sqlite
		.prepare(
			"UPDATE setup_plans SET reason = ? WHERE id = ? AND status = 'proposed'",
		)
		.run(reason, id);
}

export function listPlans(runId: string): ExternalPlanItem[] {
	return (
		sqlite
			.prepare("SELECT * FROM setup_plans WHERE run_id = ? ORDER BY rowid")
			.all(runId) as Row[]
	).map(toPlan);
}

// Observations: the server's own record of which address each observation came from.

export function recordObservations(
	runId: string,
	observations: readonly { id: string; ip: string }[],
): void {
	const insert = sqlite.prepare(
		"INSERT OR IGNORE INTO setup_observations (run_id, id, ip) VALUES (?, ?, ?)",
	);
	guarded(runId, () => {
		for (const { id, ip } of observations) insert.run(runId, id, ip);
	});
}

/**
 * An owner's answer or key needs this phase. If the run has passed it, the run goes back there
 * before it completes. Written in the owner's request, together with the answer.
 */
export function requestPhase(runId: string, phase: SetupPhase): void {
	sqlite
		.prepare(
			"INSERT OR IGNORE INTO setup_revisits (run_id, phase) VALUES (?, ?)",
		)
		.run(runId, phase);
}

export function requestedPhases(runId: string): SetupPhase[] {
	const wanted = (
		sqlite
			.prepare("SELECT phase FROM setup_revisits WHERE run_id = ?")
			.all(runId) as Row[]
	).map((row) => text(row.phase));
	return setupPhases.filter((phase) => wanted.includes(phase));
}

/** A phase that starts reads everything the owner gave so far, so its request is served. */
export function enterPhase(runId: string, phase: SetupPhase): void {
	guarded(runId, () => {
		sqlite
			.prepare("DELETE FROM setup_revisits WHERE run_id = ? AND phase = ?")
			.run(runId, phase);
		insertEvent(runId, "phase", phase, `Phase: ${phase}.`, {});
	});
}

export const LIMIT_REACHED = `This run is at its limit of ${MAX_CHANGES} changes, so new answers and keys are not used. Start a new setup to go on.`;

/** A run at its limit records nothing more, so going on would only contact devices for nothing. */
export function atChangeLimit(runId: string): boolean {
	const { n } = sqlite
		.prepare("SELECT COUNT(*) AS n FROM setup_changes WHERE run_id = ?")
		.get(runId) as { n: number };
	return n >= MAX_CHANGES;
}

/** Every setup, newest first, for opening an earlier one. */
export function listRuns(limit = 50): SetupRunSummary[] {
	return (
		sqlite
			.prepare(
				"SELECT * FROM setup_runs ORDER BY created_at DESC, rowid DESC LIMIT ?",
			)
			.all(limit) as Row[]
	).map((row) => {
		const { id, status, createdAt, finishedAt, scope } = toRun(row);
		return { id, status, createdAt, finishedAt, ranges: scope.ranges };
	});
}

/**
 * Complete the run, unless an answer or key came after the phase that uses it: then the run goes
 * back to the first such phase. Decided in one transaction, so nothing can arrive in between.
 * Each answer asks once, so a run goes back at most once for it, and a run at its limit of
 * changes never does.
 */
export function completeRun(runId: string): void {
	guarded(runId, () => {
		const [phase] = requestedPhases(runId);
		const capped = atChangeLimit(runId);
		if (phase && capped)
			insertEvent(runId, "budget", "report", LIMIT_REACHED, {});
		else if (phase) {
			setPhase(runId, phase);
			insertEvent(
				runId,
				"status",
				phase,
				"Going back to use what you answered meanwhile.",
				{},
			);
			return;
		}
		transition(runId, ["running"], "completed", {
			event: { type: "status", phase: "report", text: "Setup finished." },
		});
	});
}

/** Another administrator resumed the run: it acts for them from now on. */
export function takeOverRun(runId: string, userId: string): void {
	sqlite
		.prepare("UPDATE setup_runs SET user_id = ?, updated_at = ? WHERE id = ?")
		.run(userId, Date.now(), runId);
}

const interrupted = "status = 'undoing' AND COALESCE(undo_until, 0) < ?";

/**
 * Runs whose undo claim ran out before this time: the one change it was for, or, for a whole run,
 * whether no change was left to undo.
 */
export function interruptedUndos(
	before: number,
): { id: string; changeId: string | null; nothingLeft: boolean }[] {
	return (
		sqlite
			.prepare(
				`SELECT id, undo_change, undo_change IS NULL AND NOT EXISTS (
             SELECT 1 FROM setup_changes WHERE run_id = setup_runs.id AND status = 'applied'
           ) AS nothing_left FROM setup_runs WHERE ${interrupted}`,
			)
			.all(before) as Row[]
	).map((row) => ({
		id: text(row.id),
		changeId: (row.undo_change as string | null) ?? null,
		nothingLeft: row.nothing_left === 1,
	}));
}

/**
 * An undo whose process died holds an expired claim. With changes left, its run goes back to what
 * it was before, or to paused, so the owner can act again: undoing more needs their own request.
 * With none left, what they asked for is done, and only the run itself is still to be finished.
 * An undo of one change only ever leads back to that change, and to nothing once it is settled.
 */
export function settleInterruptedUndo(
	runId: string,
	finished: boolean,
	before: number,
	/** What the owner knows the one change by. */
	changeName = "one change",
): void {
	const now = Date.now();
	sqlite
		.transaction(() => {
			const row = sqlite
				.prepare(
					`SELECT phase, undo_from, undo_change FROM setup_runs WHERE id = ? AND ${interrupted}`,
				)
				.get(runId, before) as Row | undefined;
			if (!row) return;
			const phase = text(row.phase) as SetupPhase;
			const { undone, applied } = sqlite
				.prepare(
					`SELECT COALESCE(SUM(status = 'undone'), 0) AS undone, COALESCE(SUM(status = 'applied'), 0) AS applied
             FROM setup_changes WHERE run_id = ?`,
				)
				.get(runId) as { undone: number; applied: number };
			const changeId = (row.undo_change as string | null) ?? null;
			const done = finished && changeId === null && applied === 0;
			const from = row.undo_from == null ? "paused" : text(row.undo_from);
			const back = done ? "undone" : from === "running" ? "paused" : from;
			sqlite
				.prepare(
					`UPDATE setup_runs SET status = ?, pause_reason = CASE WHEN ? THEN COALESCE(pause_reason, 'owner') END, undo_owner = NULL, undo_until = NULL, updated_at = ?,
             finished_at = CASE WHEN ? THEN ? ELSE finished_at END WHERE id = ?`,
				)
				.run(back, back === "paused" ? 1 : 0, now, done ? 1 : 0, now, runId);
			if (done) {
				closeProposals(runId);
				sqlite
					.prepare("DELETE FROM setup_credentials WHERE run_id = ?")
					.run(runId);
				insertEvent(runId, "status", phase, RUN_UNDONE, {});
				return;
			}
			if (changeId) {
				if (isApplied(changeId))
					insertEvent(
						runId,
						"undo",
						phase,
						`The undo of ${changeName.slice(0, 100)} was interrupted before it was done. Undo it again to finish.`,
						{ undoInterrupted: true, changeId },
					);
				return;
			}
			insertEvent(
				runId,
				"undo",
				phase,
				`The undo was interrupted. ${undone} of ${undone + applied} changes are undone. Press Undo again to finish.`,
				{ undoInterrupted: true, undone, total: undone + applied },
			);
		})
		.immediate();
}

const knowledgeJobs =
	"actor = 'hub-ai' AND action = ? AND json_extract(input_json, '$.runId') = ?";

/**
 * A run undone as a whole leaves nothing to approve: its plan is rejected, and the changes held for
 * the owner in the journal are withdrawn. Returns how many of those there were.
 */
export function closeProposals(runId: string): number {
	for (const item of listPlans(runId))
		if (item.status === "proposed")
			setPlanStatus(item.id, "rejected", PLAN_UNDONE, "proposed");
	const held = listChanges(runId).filter(
		(c) =>
			waitsForOwnerDecision(c) && rejectPending(c.jobId as string, "hub-ai"),
	).length;
	// Expired, not rejected: rejecting one takes the owner's request and the knowledge base.
	const knowledge = sqlite
		.prepare(
			`UPDATE jobs SET status = 'expired' WHERE status = 'pending' AND ${knowledgeJobs}`,
		)
		.run(AGENT_CHANGE_ACTION, runId).changes;
	return held + knowledge;
}

/** A run's knowledge proposals. An expired one is still a pending change in the knowledge base. */
export function knowledgeProposals(
	runId: string,
	status: "expired" | "succeeded",
): { id: string; planHash: string }[] {
	return sqlite
		.prepare(
			`SELECT id, plan_hash AS planHash FROM jobs WHERE status = ? AND ${knowledgeJobs}`,
		)
		.all(status, AGENT_CHANGE_ACTION, runId) as {
		id: string;
		planHash: string;
	}[];
}

/** Whether a setup undo has already dealt with the change this job made. */
export function settledByUndo(jobId: string): boolean {
	return Boolean(
		sqlite
			.prepare(
				"SELECT 1 FROM setup_changes WHERE job_id = ? AND status IN ('undone', 'conflict')",
			)
			.get(jobId),
	);
}

export const RUN_UNDONE =
	"This setup run was undone. It is finished and cannot resume.";
export const PLAN_UNDONE = "Setup was undone, so this change was not made.";

/** The keys of a run's work items of one kind. */
export function workKeys(runId: string, kind: WorkKind): Set<string> {
	return new Set(
		(
			sqlite
				.prepare("SELECT key FROM setup_work WHERE run_id = ? AND kind = ?")
				.all(runId, kind) as Row[]
		).map((row) => text(row.key)),
	);
}

/** Keep which stored scans belong to this run, in the order they started. */
export function recordDiscovery(runId: string, discoveryRun: string): void {
	guarded(runId, () => {
		sqlite
			.prepare(
				"INSERT OR IGNORE INTO setup_discoveries (run_id, discovery_run) VALUES (?, ?)",
			)
			.run(runId, discoveryRun);
	});
}

export function discoveryRuns(runId: string): string[] {
	return (
		sqlite
			.prepare(
				"SELECT discovery_run FROM setup_discoveries WHERE run_id = ? ORDER BY rowid",
			)
			.all(runId) as Row[]
	).map((row) => text(row.discovery_run));
}

export function observationMap(runId: string): ReadonlyMap<string, string> {
	return new Map(
		(
			sqlite
				.prepare("SELECT id, ip FROM setup_observations WHERE run_id = ?")
				.all(runId) as Row[]
		).map((row) => [text(row.id), text(row.ip)]),
	);
}

export function setProgress(
	runId: string,
	progress: { hostsDone: number; hostsTotal: number } | null,
): void {
	guarded(runId, () => {
		const before = readProgress(runId);
		sqlite
			.prepare("UPDATE setup_runs SET progress_json = ? WHERE id = ?")
			.run(progress ? JSON.stringify(progress) : null, runId);
		// A host finishing is progress; the same count again is not.
		if (progress && progress.hostsDone > (before?.hostsDone ?? 0))
			progressed(runId);
	});
}

function readProgress(
	runId: string,
): { hostsDone: number; hostsTotal: number } | null {
	const row = sqlite
		.prepare("SELECT progress_json FROM setup_runs WHERE id = ?")
		.get(runId) as Row | undefined;
	return json(row?.progress_json, null);
}

/** The owner's pace. Confirmed after an intrusion-prevention pause, so the scan does not stop again. */
export function setPace(
	runId: string,
	pace: SetupPace,
	confirmed = false,
): void {
	sqlite
		.prepare(
			"UPDATE setup_runs SET pace = ?, pace_confirmed = MAX(pace_confirmed, ?), updated_at = ? WHERE id = ?",
		)
		.run(pace, confirmed ? 1 : 0, Date.now(), runId);
}

/** Owner guidance, only while the run is running or paused: false once it has ended. */
export function addSteer(runId: string, message: string): boolean {
	return (
		sqlite
			.prepare(
				"INSERT INTO setup_steer (run_id, text, created_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM setup_runs WHERE id = ? AND status IN ('running', 'paused'))",
			)
			.run(runId, message.slice(0, 1000), Date.now(), runId).changes === 1
	);
}

/** Owner guidance not yet used by a model turn. Reading it consumes nothing. */
export function pendingSteer(runId: string): { id: number; text: string }[] {
	return (
		sqlite
			.prepare(
				"SELECT id, text FROM setup_steer WHERE run_id = ? AND consumed = 0 ORDER BY id",
			)
			.all(runId) as Row[]
	).map((row) => ({ id: Number(row.id), text: text(row.text) }));
}

/** Mark guidance used, only after a model turn that saw it succeeded. */
export function consumeSteer(runId: string, ids: readonly number[]): void {
	if (!ids.length) return;
	guarded(runId, () => {
		const mark = sqlite.prepare(
			"UPDATE setup_steer SET consumed = 1 WHERE run_id = ? AND id = ?",
		);
		for (const id of ids) mark.run(runId, id);
	});
}

export function viewRun(
	runId: string,
	after = 0,
): Omit<RunView, "devices" | "relations" | "records"> | null {
	const run = readRun(runId);
	if (!run) return null;
	return {
		run: { ...run, usage: liveUsage(run) },
		work: listWork(runId),
		questions: listQuestions(runId),
		changes: listChanges(runId),
		events: readEvents(runId, after),
		plans: listPlans(runId),
		planHash: planHash(runId),
		progress: readProgress(runId),
	};
}

/**
 * Covers every proposed item exactly as previewed. Null while nothing is proposed or a preview
 * is missing, so there is nothing an approval could bind to.
 */
export function planHash(runId: string): string | null {
	const items = listPlans(runId).filter(
		(item) => item.status === "proposed" && item.ready,
	);
	if (!items.length || planPreviewedAt(runId) === null) return null;
	return createHash("sha256")
		.update(
			JSON.stringify(
				items.map(({ id, action, input, before, after, revision }) => [
					id,
					action,
					input,
					before,
					after,
					revision,
				]),
			),
		)
		.digest("hex");
}

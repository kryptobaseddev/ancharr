import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { onDatabaseOpen, sqlite } from "#/db";
import { type Sighting, withoutFuture } from "./sightings";
import {
	defaultDailyTokens,
	type PassJob,
	type RemovedDevice,
	type Reported,
	sentence,
	thresholds,
	type WatchMode,
} from "./types";

/**
 * Durable state of the curator. One lease covers all its jobs, so two processes never run the same
 * one, and every write a pass makes checks that lease in its own transaction.
 */
onDatabaseOpen((sqlite) =>
	sqlite.exec(`
  CREATE TABLE IF NOT EXISTS curator_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    run_id TEXT NOT NULL,
    until INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS curator_runs (
    id TEXT PRIMARY KEY,
    job TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    note TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    looked_at INTEGER,
    undone_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS curator_runs_started ON curator_runs (started_at);
  CREATE TABLE IF NOT EXISTS curator_sightings (
    ip TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS curator_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    level TEXT NOT NULL,
    drift_key TEXT NOT NULL,
    step TEXT,
    text TEXT NOT NULL,
    reported_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS curator_events_at ON curator_events (at);
  CREATE TABLE IF NOT EXISTS curator_questions (
    key TEXT PRIMARY KEY,
    spec_json TEXT NOT NULL,
    title TEXT NOT NULL,
    why TEXT NOT NULL,
    lines_json TEXT NOT NULL,
    hash TEXT NOT NULL,
    job_id TEXT,
    status TEXT NOT NULL,
    asks INTEGER NOT NULL,
    asked_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS curator_declined (
    key TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS curator_removed (
    host_id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS curator_watch (
    host_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS curator_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
  );
  -- These held for an address for ever. A removed device is known by what it is now. Only once:
  -- what the owner answers later stays.
  DELETE FROM curator_declined WHERE key LIKE 'new:%'
    AND NOT EXISTS (SELECT 1 FROM curator_state WHERE key = 'removed-devices');
  INSERT OR IGNORE INTO curator_state (key, value_json) VALUES ('removed-devices', 'true');
  CREATE TABLE IF NOT EXISTS curator_tokens (
    at INTEGER NOT NULL,
    tokens INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS curator_notices (
    key TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
`),
);

/** The start of the run id of each answer the owner gave, and of the proposal behind it. */
export const CURATOR_PROPOSAL = "curator-question";

type Row = Record<string, unknown>;
const leaseMs = 60_000;

/** The hub's clock, for decisions outside a pass. Tests replace it. */
export const clock = { now: () => new Date() };

/** A lease that ends later than any lease can was set by a clock that was wrong. It holds nobody. */
const leaseLives = (until: unknown) => {
	const left = Number(until) - Date.now();
	return left > 0 && left <= 2 * leaseMs;
};

/** Another process holds the curator now, or this pass was told to stop. */
export class CuratorStopped extends Error {}

const holder = new AsyncLocalStorage<string>();

function heldBy(runId: string): boolean {
	const row = sqlite
		.prepare("SELECT until FROM curator_lease WHERE id = 1 AND run_id = ?")
		.get(runId) as Row | undefined;
	return row !== undefined && leaseLives(row.until);
}

/** Every write goes through here. Inside a pass it also proves the pass still holds the lease. */
export function guarded<T>(work: () => T): T {
	const runId = holder.getStore();
	return sqlite
		.transaction(() => {
			if (runId && !heldBy(runId)) throw new CuratorStopped();
			return work();
		})
		.immediate();
}

/** Whether this very call runs inside a pass that holds the lease. The write lane asks. */
export function isLivePass(runId: string): boolean {
	return holder.getStore() === runId && heldBy(runId);
}

/**
 * Whether a setup run is writing knowledge right now, or taking it back. A paused one is not: it
 * may wait for weeks. Asked in SQL, because the lane must not load the setup agent.
 */
export function setupWrites(): boolean {
	const has = (sql: string) => sqlite.prepare(sql).get() !== undefined;
	return (
		has("SELECT 1 FROM sqlite_schema WHERE name = 'setup_runs'") &&
		has("SELECT 1 FROM setup_runs WHERE status IN ('running', 'undoing')")
	);
}

export const asCurator = <T>(runId: string, work: () => T): T =>
	holder.run(runId, work);

/** For what a pass leaves behind after it lost the lease. */
export const afterPass = <T>(work: () => T): T => holder.run("", work);

export interface CuratorRun {
	id: string;
	job: PassJob;
	startedAt: Date;
}

/**
 * Take the lease and open a run, or return null when another pass holds it. `ready` decides
 * inside the same transaction, so two processes cannot both find the job due.
 */
export function claimRun(
	job: PassJob,
	trigger: string,
	now: Date,
	ready: () => boolean,
): CuratorRun | null {
	return sqlite
		.transaction(() => {
			const lease = sqlite
				.prepare("SELECT until FROM curator_lease WHERE id = 1")
				.get() as Row | undefined;
			if (lease && leaseLives(lease.until)) return null;
			if (!ready()) return null;
			const id = `curator-${randomUUID()}`;
			// A pass that never finished lost its process. What it wrote is kept and can be undone.
			sqlite
				.prepare(
					"UPDATE curator_runs SET status = 'interrupted' WHERE status = 'running'",
				)
				.run();
			sqlite
				.prepare(
					"INSERT INTO curator_lease (id, run_id, until) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET run_id = excluded.run_id, until = excluded.until",
				)
				.run(id, Date.now() + leaseMs);
			sqlite
				.prepare(
					"INSERT INTO curator_runs (id, job, trigger, status, started_at) VALUES (?, ?, ?, 'running', ?)",
				)
				.run(id, job, trigger, now.getTime());
			return { id, job, startedAt: now };
		})
		.immediate();
}

export function renewLease(runId: string): boolean {
	return (
		sqlite
			.prepare(
				"UPDATE curator_lease SET until = ? WHERE id = 1 AND run_id = ? AND until > ?",
			)
			.run(Date.now() + leaseMs, runId, Date.now()).changes > 0
	);
}

export function finishRun(
	runId: string,
	status: "done" | "stopped",
	at: Date,
	note?: string,
): void {
	sqlite
		.transaction(() => {
			sqlite
				.prepare(
					"UPDATE curator_runs SET status = ?, note = ?, finished_at = ? WHERE id = ? AND status = 'running'",
				)
				.run(status, note ?? null, at.getTime(), runId);
			sqlite
				.prepare("DELETE FROM curator_lease WHERE id = 1 AND run_id = ?")
				.run(runId);
		})
		.immediate();
}

export function markLooked(runId: string, at: Date): void {
	guarded(() =>
		sqlite
			.prepare("UPDATE curator_runs SET looked_at = ? WHERE id = ?")
			.run(at.getTime(), runId),
	);
}

export function lastLookAt(): Date | null {
	const row = sqlite
		.prepare("SELECT MAX(looked_at) AS at FROM curator_runs")
		.get() as Row;
	return row.at == null ? null : new Date(Number(row.at));
}

export function looksSince(at: Date): number {
	const row = sqlite
		.prepare("SELECT COUNT(*) AS n FROM curator_runs WHERE looked_at > ?")
		.get(at.getTime()) as Row;
	return Number(row.n);
}

/** Device checks started since then, finished or not. */
export function attemptsSince(at: Date): number {
	const row = sqlite
		.prepare(
			"SELECT COUNT(*) AS n FROM curator_runs WHERE job = 'device-check' AND started_at > ?",
		)
		.get(at.getTime()) as Row;
	return Number(row.n);
}

/** Whether the device check is on, and how often it runs. */
export function checkSettings(): { enabled: boolean; intervalMinutes: number } {
	const row = sqlite
		.prepare(
			"SELECT enabled, interval_minutes AS i FROM routine_settings WHERE id = 'device-check'",
		)
		.get() as Row | undefined;
	return {
		enabled: row ? row.enabled === 1 : true,
		intervalMinutes: Number(row?.i ?? 60),
	};
}

export function findRun(runId: string): { job: string; status: string } | null {
	const row = sqlite
		.prepare("SELECT job, status FROM curator_runs WHERE id = ?")
		.get(runId) as Row | undefined;
	return row ? { job: String(row.job), status: String(row.status) } : null;
}

// Sightings

export function readSightings(now?: Date): Map<string, Sighting> {
	return new Map(
		(
			sqlite.prepare("SELECT ip, data_json FROM curator_sightings").all() as {
				ip: string;
				data_json: string;
			}[]
		).map((row) => {
			const sighting = JSON.parse(row.data_json) as Sighting;
			return [row.ip, now ? withoutFuture(sighting, now) : sighting];
		}),
	);
}

export function saveSightings(rows: readonly Sighting[]): void {
	const save = sqlite.prepare(
		"INSERT INTO curator_sightings (ip, data_json) VALUES (?, ?) ON CONFLICT (ip) DO UPDATE SET data_json = excluded.data_json",
	);
	guarded(() => {
		for (const row of rows) save.run(row.ip, JSON.stringify(row));
	});
}

export function forgetSightings(ips: readonly string[]): void {
	const drop = sqlite.prepare("DELETE FROM curator_sightings WHERE ip = ?");
	guarded(() => {
		for (const ip of ips) drop.run(ip);
	});
}

// Events: what changed, and what the curator did about it

/** intent: a write about to happen, settled right after it or by the next pass. */
export type EventLevel = "changed" | "did" | "intent";

export interface CuratorEvent {
	id: number;
	runId: string;
	at: Date;
	level: EventLevel;
	driftKey: string;
	step: string | null;
	text: string;
	reported: Reported[];
}

export function addEvent(event: Omit<CuratorEvent, "id">): number {
	return guarded(() =>
		Number(
			sqlite
				.prepare(
					"INSERT INTO curator_events (run_id, at, level, drift_key, step, text, reported_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					event.runId,
					event.at.getTime(),
					event.level,
					event.driftKey,
					event.step,
					sentence(event.text).slice(0, 300),
					JSON.stringify(event.reported.slice(0, 3)),
				).lastInsertRowid,
		),
	);
}

/** Settle an intent: it happened, or it did not and leaves no trace. */
export function settleEvent(id: number, happened: boolean): void {
	guarded(() =>
		sqlite
			.prepare(
				happened
					? "UPDATE curator_events SET level = 'did' WHERE id = ?"
					: "DELETE FROM curator_events WHERE id = ?",
			)
			.run(id),
	);
}

function toEvent(row: Row): CuratorEvent {
	return {
		id: Number(row.id),
		runId: String(row.run_id),
		at: new Date(Number(row.at)),
		level: row.level as EventLevel,
		driftKey: String(row.drift_key),
		step: row.step == null ? null : String(row.step),
		text: String(row.text),
		reported: JSON.parse(String(row.reported_json)) as Reported[],
	};
}

export function eventsSince(at: Date): CuratorEvent[] {
	return (
		sqlite
			.prepare(
				"SELECT * FROM curator_events WHERE at > ? AND level <> 'intent' ORDER BY id DESC LIMIT 500",
			)
			.all(at.getTime()) as Row[]
	).map(toEvent);
}

export function openIntents(): CuratorEvent[] {
	return (
		sqlite
			.prepare("SELECT * FROM curator_events WHERE level = 'intent'")
			.all() as Row[]
	).map(toEvent);
}

export function eventsOf(runId: string): CuratorEvent[] {
	return (
		sqlite
			.prepare("SELECT * FROM curator_events WHERE run_id = ? ORDER BY id")
			.all(runId) as Row[]
	).map(toEvent);
}

/** Runs that wrote knowledge and were not undone, newest first. */
export function undoableRuns(
	since: Date,
): { runId: string; at: Date; changes: number }[] {
	return (
		sqlite
			.prepare(
				`SELECT e.run_id, MAX(e.at) AS at, COUNT(*) AS n FROM curator_events e
				 JOIN curator_runs r ON r.id = e.run_id
				 WHERE e.level = 'did' AND r.undone_at IS NULL AND r.status <> 'running' AND e.at > ?
				 GROUP BY e.run_id ORDER BY at DESC`,
			)
			.all(since.getTime()) as Row[]
	).map((row) => ({
		runId: String(row.run_id),
		at: new Date(Number(row.at)),
		changes: Number(row.n),
	}));
}

export function markUndone(runId: string, at: Date): void {
	guarded(() =>
		sqlite
			.prepare("UPDATE curator_runs SET undone_at = ? WHERE id = ?")
			.run(at.getTime(), runId),
	);
}

/** Old looks that found nothing, and events nobody can still act on. The audit log keeps its own. */
export function pruneCurator(now: Date): void {
	const day = 24 * 60 * 60_000;
	guarded(() => {
		sqlite
			.prepare(
				"DELETE FROM curator_runs WHERE started_at < ? AND id NOT IN (SELECT run_id FROM curator_events)",
			)
			.run(now.getTime() - 7 * day);
		sqlite
			.prepare(
				"DELETE FROM curator_runs WHERE job = 'heartbeat' AND started_at < ? AND id NOT IN (SELECT run_id FROM curator_events)",
			)
			.run(now.getTime() - day);
		sqlite
			.prepare("DELETE FROM curator_events WHERE at < ?")
			.run(now.getTime() - 180 * day);
		sqlite
			.prepare("DELETE FROM curator_tokens WHERE ABS(at - ?) > ?")
			.run(now.getTime(), 7 * day);
	});
}

// What the owner chose to leave as it is

export function isDeclined(key: string): boolean {
	return (
		sqlite.prepare("SELECT 1 FROM curator_declined WHERE key = ?").get(key) !==
		undefined
	);
}

export function decline(key: string, at: Date): void {
	guarded(() =>
		sqlite
			.prepare(
				"INSERT INTO curator_declined (key, at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING",
			)
			.run(key, at.getTime()),
	);
}

/** Take such marks back, because what they stood for did not happen. */
export function undecline(keys: readonly string[]): void {
	const drop = sqlite.prepare("DELETE FROM curator_declined WHERE key = ?");
	guarded(() => {
		for (const key of keys) drop.run(key);
	});
}

// Devices the owner removed

export function readRemoved(): RemovedDevice[] {
	return (
		sqlite
			.prepare("SELECT data_json FROM curator_removed ORDER BY host_id")
			.all() as Row[]
	).map((row) => ({
		// Rows from before these were kept. Without them the device is told of once more.
		ports: [],
		removedAt: new Date(0).toISOString(),
		...(JSON.parse(String(row.data_json)) as Omit<
			RemovedDevice,
			"ports" | "removedAt"
		> &
			Partial<RemovedDevice>),
	}));
}

export function saveRemoved(device: RemovedDevice): void {
	guarded(() =>
		sqlite
			.prepare(
				"INSERT INTO curator_removed (host_id, data_json) VALUES (?, ?) ON CONFLICT (host_id) DO UPDATE SET data_json = excluded.data_json",
			)
			.run(device.hostId, JSON.stringify(device)),
	);
}

export function forgetRemoved(hostId: string): boolean {
	return guarded(
		() =>
			sqlite
				.prepare("DELETE FROM curator_removed WHERE host_id = ?")
				.run(hostId).changes > 0,
	);
}

// Questions

export interface StoredQuestion {
	key: string;
	spec: unknown;
	title: string;
	why: string;
	lines: string[];
	/** Covers exactly the change shown, and the proposal below was filed for it. */
	hash: string;
	/** The proposal in the action journal. Null only for a merge, which removes a record. */
	jobId: string | null;
	/** lapsed: asked twice without an answer. It is not asked again. */
	status: "open" | "expired" | "lapsed" | "answered";
	asks: number;
	askedAt: Date;
}

function toQuestion(row: Row): StoredQuestion {
	return {
		key: String(row.key),
		spec: JSON.parse(String(row.spec_json)),
		title: String(row.title),
		why: String(row.why),
		lines: JSON.parse(String(row.lines_json)) as string[],
		hash: String(row.hash),
		jobId: row.job_id == null ? null : String(row.job_id),
		status: row.status as StoredQuestion["status"],
		asks: Number(row.asks),
		askedAt: new Date(Number(row.asked_at)),
	};
}

export function readQuestion(key: string): StoredQuestion | null {
	const row = sqlite
		.prepare("SELECT * FROM curator_questions WHERE key = ?")
		.get(key) as Row | undefined;
	return row ? toQuestion(row) : null;
}

/** Questions the owner can answer now. One settled in the approvals list is no longer among them. */
export function openQuestions(): StoredQuestion[] {
	return (
		sqlite
			.prepare(
				`SELECT q.* FROM curator_questions q LEFT JOIN jobs j ON j.id = q.job_id
				 WHERE q.status = 'open' AND (q.job_id IS NULL OR (j.status = 'pending' AND j.expires_at > ?))
				 ORDER BY q.asked_at, q.key`,
			)
			.all(Date.now()) as Row[]
	).map(toQuestion);
}

/**
 * Ask, or bring an open question up to date. One that expired is asked once more; one that was
 * answered or lapsed stays closed. `last` asks for the last time already.
 */
export function ask(
	question: Omit<StoredQuestion, "status" | "asks" | "askedAt">,
	now: Date,
	last = false,
): void {
	guarded(() => {
		const held = readQuestion(question.key);
		if (held?.status === "answered" || held?.status === "lapsed") return;
		const again = held?.status === "expired";
		sqlite
			.prepare(
				`INSERT INTO curator_questions (key, spec_json, title, why, lines_json, hash, job_id, status, asks, asked_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
				 ON CONFLICT (key) DO UPDATE SET spec_json = excluded.spec_json, title = excluded.title, why = excluded.why,
				 lines_json = excluded.lines_json, hash = excluded.hash, job_id = excluded.job_id, status = 'open',
				 asks = excluded.asks, asked_at = excluded.asked_at`,
			)
			.run(
				question.key,
				JSON.stringify(question.spec),
				question.title.slice(0, 200),
				question.why.slice(0, 400),
				JSON.stringify(question.lines),
				question.hash,
				question.jobId,
				held ? held.asks + Number(again) : last ? 2 : 1,
				held && !again ? held.askedAt.getTime() : now.getTime(),
			);
	});
}

export function questionOfJob(jobId: string): StoredQuestion | null {
	const row = sqlite
		.prepare("SELECT * FROM curator_questions WHERE job_id = ?")
		.get(jobId) as Row | undefined;
	return row ? toQuestion(row) : null;
}

/** Every answer is a run of its own, so undoing one never touches another. A proposal's is its job. */
export const answerRun = (hash: string) =>
	`${CURATOR_PROPOSAL}:${hash.slice(0, 32)}`;

/** The owner said yes: one line in the summary, with the run an undo takes back. */
export function recordAnswer(question: StoredQuestion, now: Date): void {
	const runId = question.jobId ?? answerRun(question.hash);
	guarded(() => {
		sqlite
			.prepare(
				"INSERT INTO curator_runs (id, job, trigger, status, started_at, finished_at) VALUES (?, 'answer', 'owner', 'done', ?, ?) ON CONFLICT (id) DO UPDATE SET undone_at = NULL",
			)
			.run(runId, now.getTime(), now.getTime());
		addEvent({
			runId,
			at: now,
			level: "did",
			driftKey: question.key,
			step: null,
			text: question.title.startsWith("Merge ")
				? `You merged ${question.title.slice(6, -1)}.`
				: `You answered yes: ${question.title}`,
			reported: [],
		});
	});
}

export function closeQuestion(key: string): boolean {
	return guarded(
		() =>
			sqlite
				.prepare(
					"UPDATE curator_questions SET status = 'answered' WHERE key = ? AND status = 'open'",
				)
				.run(key).changes > 0,
	);
}

/**
 * Drop a question whose reason is gone. Its proposal can then no longer be approved: it would
 * bring back what is not true any more.
 */
export function withdrawQuestion({ key, jobId }: StoredQuestion): void {
	guarded(() => {
		sqlite
			.prepare(
				"UPDATE jobs SET status = 'stale' WHERE id = ? AND status = 'pending'",
			)
			.run(jobId);
		sqlite.prepare("DELETE FROM curator_questions WHERE key = ?").run(key);
	});
}

/**
 * Learn what became of each question. The owner may have decided it in the approvals list. After
 * a week without an answer it is asked once more, and then never again.
 */
export function syncQuestions(now: Date): void {
	guarded(() => {
		const rows = sqlite
			.prepare(
				`SELECT q.key, q.asks, q.asked_at, q.job_id, j.status, j.expires_at, j.result_json
				 FROM curator_questions q LEFT JOIN jobs j ON j.id = q.job_id WHERE q.status = 'open'`,
			)
			.all() as Row[];
		const set = sqlite.prepare(
			"UPDATE curator_questions SET status = ? WHERE key = ?",
		);
		for (const row of rows) {
			const key = String(row.key);
			const late = row.job_id
				? row.status === "expired" ||
					(row.status === "pending" && Number(row.expires_at) <= Date.now())
				: Number(row.asked_at) <= now.getTime() - thresholds.questionMs;
			if (late) set.run(Number(row.asks) < 2 ? "expired" : "lapsed", key);
			else if (!row.job_id || row.status === "pending") continue;
			else if (row.status === "succeeded") {
				// Approved in the approvals list, not on the card.
				const question = readQuestion(key);
				if (question) recordAnswer(question, now);
				set.run("answered", key);
			} else if (
				row.status === "failed" &&
				String(row.result_json).includes('"rejected":true')
			) {
				decline(key, now);
				set.run("answered", key);
			}
			// It went stale or failed, so nothing was decided. A difference that is left asks anew.
			else
				sqlite.prepare("DELETE FROM curator_questions WHERE key = ?").run(key);
		}
	});
}

// Which devices should always answer

export function readWatch(): Map<string, WatchMode> {
	return new Map(
		(
			sqlite.prepare("SELECT host_id, mode FROM curator_watch").all() as {
				host_id: string;
				mode: WatchMode;
			}[]
		).map((row) => [row.host_id, row.mode]),
	);
}

export function saveWatch(hostId: string, mode: WatchMode): void {
	guarded(() =>
		sqlite
			.prepare(
				"INSERT INTO curator_watch (host_id, mode) VALUES (?, ?) ON CONFLICT (host_id) DO UPDATE SET mode = excluded.mode",
			)
			.run(hostId, mode),
	);
}

// The search for silent devices

interface SearchState {
	/** When each device was last searched for, in milliseconds. */
	asked: Record<string, number>;
	starts: number[];
	current: Search | null;
}
export interface Search {
	at: string;
	signature: string;
	next: number;
	/** Addresses of the next piece that were asked already. */
	swept?: string[];
	/** Addresses that answered and wait for a closer look. */
	found?: string[];
	/** Some piece was not finished. */
	gaps: boolean;
	done: boolean;
}

const searchState = () =>
	readState<SearchState>("search", { asked: {}, starts: [], current: null });

export const openSearch = (): Search | null => {
	const { current } = searchState();
	return current && !current.done ? current : null;
};

export function saveSearch(current: Search): void {
	writeState("search", { ...searchState(), current });
}

/** Start a search for these devices, unless one runs or there were enough lately. */
export function requestSearch(
	hostIds: readonly string[],
	signature: string,
	now: Date,
): void {
	const state = searchState();
	const lately = (at: number, ms: number) => Math.abs(now.getTime() - at) < ms;
	const starts = state.starts.filter((at) => lately(at, 86_400_000));
	const fresh = hostIds.filter(
		(id) => !lately(state.asked[id] ?? 0, thresholds.searchAgainMs),
	);
	if (!fresh.length || starts.length >= thresholds.searchesPerDay) return;
	if (state.current && !state.current.done) return;
	writeState("search", {
		asked: {
			...state.asked,
			...Object.fromEntries(fresh.map((id) => [id, now.getTime()])),
		},
		starts: [...starts, now.getTime()],
		current: {
			at: now.toISOString(),
			signature,
			next: 0,
			gaps: false,
			done: false,
		},
	} satisfies SearchState);
}

/** What is known about other addresses since something changed. */
export function searchSince(
	since: string,
): "none" | "running" | "incomplete" | "done" {
	if (readState("scanned", "") >= since) return "done";
	const { current } = searchState();
	if (!current || current.at < since) return "none";
	return current.done ? (current.gaps ? "incomplete" : "done") : "running";
}

// What the owner heard from somewhere else

/** A connection without any answer was pushed. The same outage must not be pushed again. */
export function noteTold(ip: string, now: Date): void {
	const told = readState<Record<string, number>>("told", {});
	writeState(
		"told",
		Object.fromEntries(
			Object.entries({ ...told, [ip]: now.getTime() }).filter(
				([, at]) => Math.abs(now.getTime() - at) < 30 * 24 * 3_600_000,
			),
		),
	);
}

/** The connection works again, and its push says so now. An outage that goes on needs its own. */
export function forgetTold(ip: string): void {
	const { [ip]: gone, ...told } = readState<Record<string, number>>("told", {});
	if (gone === undefined) return;
	writeState("told", told);
	// The device is asked at the next tick, before any other job reports from the last look.
	writeState("next:beat", 0);
}

/** Whether that push came during this outage. An earlier one was about something else. */
export function wasTold(ip: string, since: string, now: Date): boolean {
	const at = readState<Record<string, number>>("told", {})[ip];
	return at !== undefined && at >= Date.parse(since) && at <= now.getTime();
}

/** Whether some browser asked to be told of new devices at once. */
export function wantsNewDevices(): boolean {
	return (
		sqlite
			.prepare(
				"SELECT 1 FROM push_subscriptions WHERE events_json LIKE '%\"new-device\"%' LIMIT 1",
			)
			.get() !== undefined
	);
}

// Small values: cursors, counters, the last explanation and the owner's settings

export function readState<T>(key: string, fallback: T): T {
	const row = sqlite
		.prepare("SELECT value_json FROM curator_state WHERE key = ?")
		.get(key) as Row | undefined;
	return row ? (JSON.parse(String(row.value_json)) as T) : fallback;
}

export function writeState(key: string, value: unknown): void {
	guarded(() =>
		sqlite
			.prepare(
				"INSERT INTO curator_state (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json",
			)
			.run(key, JSON.stringify(value)),
	);
}

export interface Explanation {
	text: string;
	at: string;
}

export const lastExplanation = (): Explanation | null =>
	readState<Explanation | null>("explanation", null);

export const dailyTokens = (): number =>
	readState("daily-tokens", defaultDailyTokens);

// Tokens

/** The household's day, by the hub's own clock. */
export function dayOf(at: Date): string {
	const two = (n: number) => String(n).padStart(2, "0");
	return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** Tokens of the last 24 hours. Not a calendar day, so a clock that jumps gives no new allowance. */
export function tokensUsed(now: Date): number {
	const row = sqlite
		.prepare(
			"SELECT COALESCE(SUM(tokens), 0) AS n FROM curator_tokens WHERE ABS(at - ?) < 86400000",
		)
		.get(now.getTime()) as Row;
	return Number(row.n);
}

/** Charge a call's worst case before it is made. False when the day's limit would be passed. */
export function reserveTokens(tokens: number, now: Date): boolean {
	return guarded(() => {
		if (tokensUsed(now) + tokens > dailyTokens()) return false;
		sqlite
			.prepare("INSERT INTO curator_tokens (at, tokens) VALUES (?, ?)")
			.run(now.getTime(), tokens);
		return true;
	});
}

// Notices

/**
 * The problems among these the owner has not been told about. One that lasts is told once, and one
 * that comes back within a day of that push is not told again. `began` says since when a problem
 * is there.
 */
export function claimNotices(
	keys: readonly string[],
	now: Date,
	began: (key: string) => number,
): string[] {
	return guarded(() =>
		keys.filter((key) => {
			const row = sqlite
				.prepare("SELECT at FROM curator_notices WHERE key = ?")
				.get(key) as Row | undefined;
			const told = row ? Number(row.at) : Number.NaN;
			if (
				Math.abs(now.getTime() - told) <= thresholds.noticeMs ||
				// A time in the future came from a wrong clock and proves nothing.
				(told >= began(key) && told <= now.getTime())
			)
				return false;
			// Only a push counts. A refusal must not put the next one off.
			sqlite
				.prepare(
					"INSERT INTO curator_notices (key, at) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET at = excluded.at",
				)
				.run(key, now.getTime());
			return true;
		}),
	);
}

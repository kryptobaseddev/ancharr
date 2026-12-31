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
	like,
	notInArray,
	sql,
} from "drizzle-orm";
import { currentOrganization, db, sqlite } from "#/db";
import {
	auditLog,
	findings as findingsTable,
	jobs,
	routineChecks,
	routineRuns,
	routineSettings,
} from "#/db/schema";
import {
	type AssistantReport,
	assistantChangeNames,
} from "#/lib/actions/assistant-changes";
import {
	ActionFailure,
	proposalVisibleToOwner,
} from "#/lib/actions/journal.server";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import { runWithoutSignedInUser } from "#/lib/audit-context.server";
import {
	attemptsSince,
	lastLookAt,
	openQuestions,
	readState,
} from "#/lib/curator/store.server";
import { curatorSummary } from "#/lib/curator/summary.server";
import {
	type CuratorJob,
	type CuratorSummary,
	isCuratorJob,
	thresholds,
} from "#/lib/curator/types";
import { approvedRanges } from "#/lib/discovery/approved-scope.server";
import {
	PROPOSALS_PER_DAY,
	proposedToday,
} from "#/lib/kb/akb/chat-saves.server";
import {
	primaryArchive,
	primaryCounts,
	primarySnapshot,
} from "#/lib/kb/akb/runtime.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	ensureKnowledgeBaseLoaded,
	exportKnowledgeBase,
	exportMarked,
} from "#/lib/kb/engine.server";
import { FROM_CHAT, isUnconfirmed } from "#/lib/kb/unconfirmed";
import { checksDown, checksRun } from "./alive";
import {
	AGENT_CHECK,
	type Briefing,
	builtinRoutines,
	type CustomCheck,
	composeBriefing,
	curatorRoutines,
	customCheckPrerequisite,
	evaluateAll,
	evaluateCustomCheck,
	type Finding,
	type FindingSubject,
	type HubState,
	type NotChecked,
	type RoutineId,
	type RoutinePrerequisite,
	routinePrerequisite,
	type StorageProblem,
	sortFindings,
	storageProblems,
} from "./catalog";
import { buildFindingEvidence, type FindingEvidence } from "./evidence";
/** Custom checks share one schedule entry. */
export const CUSTOM = "custom";
export type ScheduleId = RoutineId | typeof CUSTOM;
export type RunTrigger = (typeof routineRuns.$inferInsert)["trigger"];
export const routineIntervals = [15, 60, 360, 1440] as const;
export type RoutineInterval = (typeof routineIntervals)[number];

const MAX_CHECKS = 50;

export interface RoutineStatus {
	id: ScheduleId;
	title: string;
	description: string;
	category: string;
	enabled: boolean;
	intervalMinutes: number;
	defaultIntervalMinutes: number;
	lastRunAt: string | null;
	nextAt: string | null;
	open: number;
	/** Its last run ended with an error. */
	failed: boolean;
	/** External integration or scope prerequisite, when required. */
	prerequisite?: RoutinePrerequisite;
}

export interface CustomCheckStatus extends CustomCheck {
	prerequisite: RoutinePrerequisite;
	open: number;
}

export interface StoredFinding extends Finding {
	status: "open" | "resolved";
	acknowledged: boolean;
	firstSeen: string;
	lastSeen: string;
	resolvedAt: string | null;
}

export interface RunSummary {
	ran: ScheduleId[];
	found: number;
	opened: number;
	resolved: number;
	briefing: Briefing;
}

const defaults: Record<
	ScheduleId,
	{ title: string; description: string; category: string; interval: number }
> = Object.fromEntries([
	...[...builtinRoutines, ...curatorRoutines].map((routine) => [
		routine.id,
		{
			title: routine.title,
			description: routine.description,
			category: routine.category,
			interval: routine.defaultIntervalMinutes,
		},
	]),
	[
		CUSTOM,
		{
			title: "Custom checks",
			description: "Your own rules over the latest connection readings.",
			category: "custom",
			interval: 15,
		},
	],
]) as Record<
	ScheduleId,
	{ title: string; description: string; category: string; interval: number }
>;

export const scheduleIds = Object.keys(defaults) as ScheduleId[];

export function isScheduleId(id: string): id is ScheduleId {
	return id in defaults;
}

function settingsMap() {
	return new Map(
		db
			.select()
			.from(routineSettings)
			.all()
			.map((row) => [row.id, row]),
	);
}

function iso(date: Date | null | undefined): string | null {
	return date ? date.toISOString() : null;
}

function toCheck(row: typeof routineChecks.$inferSelect): CustomCheck {
	return {
		id: row.id,
		title: row.title,
		severity: row.severity,
		enabled: row.enabled,
		match: JSON.parse(row.matchJson) as CustomCheck["match"],
		when: JSON.parse(row.whenJson) as CustomCheck["when"],
	};
}

export function listChecks(): CustomCheck[] {
	return db
		.select()
		.from(routineChecks)
		.orderBy(routineChecks.createdAt)
		.all()
		.map(toCheck);
}

/** Custom checks with their deterministic integration prerequisite and current open finding count. */
export function listChecksWithStatus(): CustomCheckStatus[] {
	const providers = listPublicProviders();
	const customOpen = db
		.select({ fingerprint: findingsTable.fingerprint })
		.from(findingsTable)
		.where(
			and(eq(findingsTable.routine, CUSTOM), eq(findingsTable.status, "open")),
		)
		.all();
	return listChecks().map((check) => {
		const prefix = `custom:${check.id}:`;
		const open = customOpen.filter((row) =>
			row.fingerprint.startsWith(prefix),
		).length;
		return {
			...check,
			prerequisite: customCheckPrerequisite(check, providers),
			open,
		};
	});
}

function toFinding(row: typeof findingsTable.$inferSelect): StoredFinding {
	return {
		fingerprint: row.fingerprint,
		routine: row.routine as Finding["routine"],
		severity: row.severity,
		title: row.title,
		detail: row.detail,
		subject: JSON.parse(row.subjectJson) as FindingSubject,
		source: row.source,
		ask: row.ask,
		status: row.status,
		acknowledged: row.acknowledgedAt !== null,
		firstSeen: row.firstSeen.toISOString(),
		lastSeen: row.lastSeen.toISOString(),
		resolvedAt: iso(row.resolvedAt),
	};
}

export function enabledIds(): Set<ScheduleId> {
	const settings = settingsMap();
	return new Set(scheduleIds.filter((id) => settings.get(id)?.enabled ?? true));
}

/**
 * Findings about per-user proposals this person may not see. Findings are shared rows, so every
 * read leaves these out; outside a signed-in request that is every per-user proposal.
 */
function hiddenFindings(): string[] {
	return db
		.select({
			fingerprint: findingsTable.fingerprint,
			id: jobs.id,
			action: jobs.action,
		})
		.from(findingsTable)
		.leftJoin(
			jobs,
			eq(jobs.id, sql`json_extract(${findingsTable.subjectJson}, '$.id')`),
		)
		.where(
			and(
				eq(findingsTable.routine, "pending-approvals"),
				sql`json_extract(${findingsTable.subjectJson}, '$.type') = 'approval'`,
			),
		)
		.all()
		.filter(
			({ id, action }) =>
				id === null ||
				action === null ||
				!proposalVisibleToOwner({ id, action }),
		)
		.map(({ fingerprint }) => fingerprint);
}

/** What everyone may see, for records and counts that are kept for the whole organization. */
const privateFindings = () => new Set(runWithoutSignedInUser(hiddenFindings));

export function listFindings(
	options: { status?: "open" | "resolved" | "all"; limit?: number } = {},
): StoredFinding[] {
	const status = options.status ?? "open";
	const rows = db
		.select()
		.from(findingsTable)
		.where(
			and(
				status === "all" ? undefined : eq(findingsTable.status, status),
				notInArray(findingsTable.fingerprint, hiddenFindings()),
			),
		)
		.orderBy(desc(findingsTable.lastSeen))
		.limit(Math.min(options.limit ?? 200, 500))
		.all();
	const enabled = enabledIds();
	return sortFindings(
		rows
			.map(toFinding)
			.filter(
				(row) => status !== "open" || enabled.has(row.routine as ScheduleId),
			),
	);
}

/** Every open finding counted, but only the most severe ones read, however many are stored. */
export function openFindings(limit: number): {
	counts: Record<Finding["severity"], number>;
	findings: StoredFinding[];
	/** All about one item of a saved reading. Its readings keep their number small. */
	itemFindings: StoredFinding[];
} {
	const open = and(
		eq(findingsTable.status, "open"),
		inArray(findingsTable.routine, [...enabledIds()]),
		notInArray(findingsTable.fingerprint, hiddenFindings()),
	);
	const counts = { critical: 0, warning: 0, info: 0 };
	for (const row of db
		.select({ severity: findingsTable.severity, total: count() })
		.from(findingsTable)
		.where(open)
		.groupBy(findingsTable.severity)
		.all())
		counts[row.severity] = row.total;
	return {
		counts,
		findings: db
			.select()
			.from(findingsTable)
			.where(open)
			.orderBy(
				sql`CASE ${findingsTable.severity} WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END`,
				asc(findingsTable.title),
			)
			.limit(limit)
			.all()
			.map(toFinding),
		itemFindings: db
			.select()
			.from(findingsTable)
			.where(
				and(open, like(findingsTable.fingerprint, "connection-health:item:%")),
			)
			.all()
			.map(toFinding),
	};
}

export function listRoutines(): RoutineStatus[] {
	const settings = settingsMap();
	const providers = listPublicProviders();
	const rangeCount = approvedRanges().length;
	const open = new Map<string, number>();
	const fingerprints = new Set<string>();
	for (const row of db
		.select({
			routine: findingsTable.routine,
			fingerprint: findingsTable.fingerprint,
		})
		.from(findingsTable)
		.where(
			and(
				eq(findingsTable.status, "open"),
				notInArray(findingsTable.fingerprint, hiddenFindings()),
			),
		)
		.all()) {
		open.set(row.routine, (open.get(row.routine) ?? 0) + 1);
		fingerprints.add(row.fingerprint);
	}
	return scheduleIds.map((id) => {
		const base = defaults[id];
		const row = settings.get(id);
		const prerequisite = routinePrerequisite(id, providers, {
			approvedRanges: rangeCount,
		});
		return {
			id,
			title: base.title,
			description: base.description,
			category: base.category,
			enabled: row?.enabled ?? true,
			intervalMinutes: row?.intervalMinutes ?? base.interval,
			defaultIntervalMinutes: base.interval,
			lastRunAt: iso(row?.lastRunAt),
			nextAt: iso(row?.nextAt),
			open: open.get(id) ?? 0,
			failed: fingerprints.has(failedKey(id)),
			...(prerequisite && { prerequisite }),
		};
	});
}

/** The proposals this person may see that wait for a decision. */
export function pendingApprovals(now = new Date()) {
	return waitingApprovals(now).filter(proposalVisibleToOwner);
}

/** Everyone's, for the routine that files findings: it must not close one its runner may not see. */
function waitingApprovals(now: Date) {
	// The briefing shows the curator's own proposals as questions, so they are not counted twice.
	const asked = new Set(openQuestions().map(({ jobId }) => jobId));
	return db
		.select({
			id: jobs.id,
			action: jobs.action,
			target: jobs.target,
			expiresAt: jobs.expiresAt,
			/** The agent key that proposed it. */
			issuer: jobs.agentKeyId,
		})
		.from(jobs)
		.where(and(eq(jobs.status, "pending"), gt(jobs.expiresAt, now)))
		.all()
		.filter(({ id }) => !asked.has(id))
		.map((job) => ({ ...job, expiresAt: job.expiresAt.toISOString() }));
}

/**
 * What a network finding that is open right now already explains. Read from the findings
 * themselves, so one that closed, or whose routine is off, can never hide a connection problem.
 */
function coveredNow(now: Date): Set<string> {
	const covers = readState<Record<string, string[]>>("covers", {});
	// A watched device missed an answer and is being checked. One outage is one notice, so its
	// connections wait for that check, which takes minutes. After that they speak for themselves.
	const held = readState<{ at: number; covers: string[] }>("held", {
		at: 0,
		covers: [],
	});
	return new Set([
		...listFindings({ status: "open" }).flatMap(
			({ fingerprint }) => covers[fingerprint] ?? [],
		),
		...(Math.abs(now.getTime() - held.at) < 15 * 60_000 ? held.covers : []),
	]);
}

/** Connections whose latest save was an assistant's, so their name is its wording. */
export function namedByAssistant(): Set<string> {
	const latest = sqlite
		.prepare<[], { target: string; actor: string }>(
			"SELECT target, actor, MAX(rowid) FROM audit_log WHERE action='provider.save' AND outcome='ok' GROUP BY target",
		)
		.all();
	return new Set(
		latest.filter(({ actor }) => actor === "hub-ai").map((row) => row.target),
	);
}

export async function gatherState(now = new Date()): Promise<HubState> {
	const state = {
		now,
		providers: listPublicProviders(),
		approvals: waitingApprovals(now),
		covered: coveredNow(now),
		namedByAssistant: namedByAssistant(),
	};
	try {
		const archive = await exportKnowledgeBase();
		const { hosts, services } = primarySnapshot();
		return {
			...state,
			archive,
			unconfirmed: new Set(
				[...hosts, ...services].filter(isUnconfirmed).map(({ id }) => id),
			),
		};
	} catch (error) {
		if (!(error instanceof KnowledgeUnavailable)) throw error;
		return {
			...state,
			archive: { version: 1, inventory: {}, facts: [] },
			knowledgeProblem: error.message,
		};
	}
}

export interface HubBriefing extends Briefing {
	findings: StoredFinding[];
	lastRunAt: string | null;
	approvals: number;
	routines: { enabled: number; total: number };
	/** What the curator noticed and did, and what it asks. */
	changes: CuratorSummary;
	/** What the assistant changed by itself in the last day. Its targets are its own words. */
	assistant: AssistantReport & { label: string };
}

/** What the assistant did without asking, from the journal's own record of who approved it. */
function assistantReport(now = Date.now()): HubBriefing["assistant"] {
	const rows = db
		.selectDistinct({
			id: jobs.id,
			action: jobs.action,
			target: jobs.target,
			createdAt: jobs.createdAt,
		})
		.from(jobs)
		.innerJoin(
			auditLog,
			and(
				eq(auditLog.target, jobs.id),
				eq(auditLog.action, "actions.approve"),
				eq(auditLog.actor, "hub-ai"),
				eq(auditLog.outcome, "ok"),
			),
		)
		.where(
			and(
				eq(jobs.status, "succeeded"),
				gte(jobs.createdAt, new Date(now - 24 * 60 * 60_000)),
			),
		)
		.orderBy(desc(jobs.createdAt))
		.all()
		// Before the count, so a change to another person's own settings is not even counted.
		.filter(proposalVisibleToOwner);
	return {
		label: FROM_CHAT,
		changes: rows.slice(0, 10).map(({ id, action, target, createdAt }) => ({
			id,
			text: assistantChangeNames[action] ?? action,
			target,
			at: createdAt.toISOString(),
		})),
		total: rows.length,
		limit:
			proposedToday(now) >= PROPOSALS_PER_DAY
				? `The assistant reached its limit of ${PROPOSALS_PER_DAY} knowledge proposals a day. It can propose more tomorrow.`
				: null,
	};
}

/** Evidence behind one finding, from saved readings and the inventory only. */
export async function readFindingEvidence(
	fingerprint: string,
): Promise<FindingEvidence> {
	// Primary-key lookup: an older open finding is never pushed out by newer rows.
	const row = db
		.select()
		.from(findingsTable)
		.where(eq(findingsTable.fingerprint, fingerprint))
		.get();
	if (!row || hiddenFindings().includes(fingerprint))
		throw new ActionFailure(404, "Finding not found");
	return buildFindingEvidence(
		toFinding(row),
		listPublicProviders(),
		await exportMarked(),
	);
}

/**
 * When a check last came to its own end. One look settles the findings of all curator jobs at once,
 * so for those the time of a run does not prove that this very job finished.
 */
export function finishedAt({
	id,
	lastRunAt,
}: Pick<RoutineStatus, "id" | "lastRunAt">): Date | null {
	if (id === "device-check") return lastLookAt();
	const at =
		id === "network-scan"
			? readState("scanned", "")
			: id === "knowledge-upkeep"
				? readState("upkeep-done", "")
				: lastRunAt;
	return at ? new Date(at) : null;
}

/** A result older than this is no longer current: two missed runs, and never less than this kind needs. */
export function resultLastsMs({
	id,
	intervalMinutes,
}: Pick<RoutineStatus, "id" | "intervalMinutes">): number {
	return Math.max(
		id === "network-scan" || id === "knowledge-upkeep"
			? thresholds.nextScanMs
			: thresholds.stalledMs,
		2 * intervalMinutes * 60_000,
	);
}

/** Every enabled check without a current result, with the reason in plain words. */
function checksWithoutResult(
	routines: readonly RoutineStatus[],
	now: Date,
): NotChecked[] {
	const own = listChecksWithStatus().filter(({ enabled }) => enabled);
	const out: NotChecked[] = [];
	for (const routine of routines) {
		// With none of the owner's own checks turned on there is nothing it could run.
		if (!routine.enabled || (routine.id === CUSTOM && !own.length)) continue;
		const at = finishedAt(routine);
		const age = at ? now.getTime() - at.getTime() : 0;
		const why = routine.failed
			? "It could not finish the last time."
			: !at
				? routine.prerequisite?.available === false && isCuratorJob(routine.id)
					? `It has not run yet. ${routine.prerequisite.detail}`
					: "It has not run yet."
				: age > resultLastsMs(routine) || age < -5 * 60_000
					? "Its last result is too old."
					: undefined;
		if (why) out.push({ id: routine.id, title: routine.title, why });
	}
	for (const { id, title, prerequisite } of own)
		if (!prerequisite.available)
			out.push({
				id: `${CUSTOM}:${id}`,
				title,
				why: `It could not run. ${prerequisite.detail}`,
			});
	return out;
}

/** Open questions of a setup run that still takes answers. Counted in SQL, so nothing loads the setup agent. */
export function openSetupQuestions(): number {
	const exists = sqlite
		.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'setup_questions'")
		.get();
	if (!exists) return 0;
	const row = sqlite
		.prepare(
			`SELECT COUNT(*) AS open FROM setup_questions WHERE status = 'open' AND run_id =
			 (SELECT id FROM setup_runs WHERE status IN ('running', 'paused', 'completed')
			  AND rowid = (SELECT rowid FROM setup_runs ORDER BY created_at DESC, rowid DESC LIMIT 1))`,
		)
		.get() as { open: number };
	return row.open;
}

export function readBriefing(now = new Date()): HubBriefing {
	const open = listFindings({ status: "open" });
	const routines = listRoutines();
	const last = routines
		.map((routine) => routine.lastRunAt)
		.filter((value): value is string => value !== null)
		.sort()
		.at(-1);
	const storage = brokenStorage();
	const approvals = pendingApprovals(now).length;
	const nothingKnown = whyNothingIsKnown(last);
	const down = !checksRun();
	const composed = composeBriefing(
		open,
		storage,
		[
			...(down
				? [{ id: "ancharr", title: "Automatic checks", why: checksDown }]
				: []),
			...(nothingKnown?.gap ? [nothingKnown.gap] : []),
			...checksWithoutResult(routines, now),
		],
		approvals + openQuestions().length + openSetupQuestions(),
	);
	return {
		...composed,
		...(composed.status === "unchecked" &&
			nothingKnown &&
			!open.length && { headline: nothingKnown.headline }),
		...(down && {
			headline: storage.length
				? `${checksDown} · storage needs attention`
				: checksDown,
		}),
		findings: open,
		lastRunAt: last ?? null,
		approvals,
		routines: {
			enabled: routines.filter((routine) => routine.enabled).length,
			total: routines.length,
		},
		changes: curatorSummary(),
		assistant: assistantReport(),
	};
}

/** The briefing for a request, which may be the first to need the knowledge base. */
export async function currentBriefing(): Promise<HubBriefing> {
	// The briefing itself says when knowledge is unavailable.
	await ensureKnowledgeBaseLoaded().catch(() => undefined);
	return readBriefing();
}

function brokenStorage(): StorageProblem[] {
	const nothing: KnowledgeArchive = { version: 1, inventory: {}, facts: [] };
	let archive = nothing;
	try {
		archive = primaryArchive();
	} catch {
		// Unread knowledge says nothing; the readings still count.
	}
	return storageProblems(listPublicProviders(), archive);
}

/** "All clear" needs a run over something real: a reading or the inventory. */
function whyNothingIsKnown(
	lastRunAt: string | undefined,
): { headline: string; gap?: NotChecked } | undefined {
	let hasInventory: boolean;
	try {
		const { hostsCount, servicesCount } = primaryCounts();
		hasInventory = hostsCount > 0 || servicesCount > 0;
	} catch {
		// Unread knowledge has no verified counts.
		return {
			headline: "Knowledge base is unavailable",
			gap: {
				id: "knowledge",
				title: "Knowledge base",
				why: "It could not be opened.",
			},
		};
	}
	const hasReading = listPublicProviders().some(
		(provider) => provider.reading?.ok === true,
	);
	if (!hasInventory && !hasReading)
		return {
			headline: "Nothing checked yet · connect a source or add a device",
			gap: {
				id: "home",
				title: "Your home",
				why: "Nothing is connected or recorded yet, so there is nothing to check.",
			},
		};
	// Each of them is listed by itself.
	if (!lastRunAt) return { headline: "Routines have not run yet" };
	return undefined;
}

function settle(
	routine: ScheduleId,
	current: Finding[],
	now: Date,
	/** The routine failed, so what it found before is neither confirmed nor over. */
	keep = false,
	/** Prior open findings that must stay untouched (e.g. skipped unavailable custom checks). */
	preserve?: (fingerprint: string) => boolean,
): { found: number; opened: number; resolved: number } {
	const opened: string[] = [];
	const resolved: string[] = [];
	const existing = new Map(
		db
			.select()
			.from(findingsTable)
			.where(eq(findingsTable.routine, routine))
			.all()
			.map((row) => [row.fingerprint, row]),
	);
	const seen = new Set<string>();
	for (const item of current) {
		if (seen.has(item.fingerprint)) continue;
		seen.add(item.fingerprint);
		const values = {
			routine: item.routine,
			severity: item.severity,
			title: item.title.slice(0, 240),
			detail: item.detail.slice(0, 480),
			subjectJson: JSON.stringify(item.subject),
			source: item.source.slice(0, 240),
			ask: item.ask.slice(0, 480),
			lastSeen: now,
		};
		const row = existing.get(item.fingerprint);
		if (!row) {
			opened.push(item.fingerprint);
			db.insert(findingsTable)
				.values({
					...values,
					fingerprint: item.fingerprint,
					status: "open",
					firstSeen: now,
				})
				.run();
			continue;
		}
		const reopened = row.status === "resolved";
		const escalated = rank(item.severity) < rank(row.severity);
		if (reopened) opened.push(item.fingerprint);
		db.update(findingsTable)
			.set({
				...values,
				status: "open",
				resolvedAt: null,
				...(reopened && { firstSeen: now }),
				...((reopened || escalated) && { acknowledgedAt: null }),
			})
			.where(eq(findingsTable.fingerprint, item.fingerprint))
			.run();
	}
	for (const [fingerprint, row] of existing) {
		if (
			keep ||
			row.status !== "open" ||
			seen.has(fingerprint) ||
			preserve?.(fingerprint)
		)
			continue;
		resolved.push(fingerprint);
		db.update(findingsTable)
			.set({ status: "resolved", resolvedAt: now })
			.where(eq(findingsTable.fingerprint, fingerprint))
			.run();
	}
	// Run history and run results are shared, so they count only what everyone may see.
	const hidden = privateFindings();
	const shared = (fingerprints: string[]) =>
		fingerprints.filter((fingerprint) => !hidden.has(fingerprint)).length;
	return {
		found: shared(current.map(({ fingerprint }) => fingerprint)),
		opened: shared(opened),
		resolved: shared(resolved),
	};
}

function rank(severity: Finding["severity"]): number {
	return severity === "critical" ? 0 : severity === "warning" ? 1 : 2;
}

function upsertSettings(
	id: ScheduleId,
	values: Partial<typeof routineSettings.$inferInsert>,
) {
	const interval =
		values.intervalMinutes ??
		settingsMap().get(id)?.intervalMinutes ??
		defaults[id].interval;
	db.insert(routineSettings)
		.values({ id, intervalMinutes: interval, ...values })
		.onConflictDoUpdate({ target: routineSettings.id, set: values })
		.run();
}

/** Routines whose next run has come, among the enabled ones. */
export function dueRoutines(now: Date): ScheduleId[] {
	const settings = settingsMap();
	return scheduleIds.filter((id) => {
		const row = settings.get(id);
		if (row && !row.enabled) return false;
		if (!row?.nextAt) return true;
		const wait = row.nextAt.getTime() - now.getTime();
		// No schedule reaches that far ahead: the clock was wrong when it was set.
		return (
			wait <= 0 || wait > row.intervalMinutes * 60_000 + 2 * 24 * 3_600_000
		);
	});
}

/** Set when a routine runs next: after its own interval, or after `inMs`. `sooner` never delays it. */
export function scheduleRoutine(
	id: ScheduleId,
	now: Date,
	inMs?: number,
	sooner = false,
): void {
	db.transaction(
		() => {
			const row = settingsMap().get(id);
			const interval = row?.intervalMinutes ?? defaults[id].interval;
			const nextAt = new Date(now.getTime() + (inMs ?? interval * 60_000));
			if (sooner && row?.nextAt && row.nextAt <= nextAt) return;
			upsertSettings(id, { nextAt });
		},
		{ behavior: "immediate" },
	);
}

/** Open, update and resolve the findings of these routines together. */
export function settleFindings(
	results: readonly {
		routine: ScheduleId;
		findings: Finding[];
		/** It ended with an error. */
		failed?: true;
		/** Prior open findings to leave unsettled (e.g. skipped unavailable checks). */
		preserve?: (fingerprint: string) => boolean;
	}[],
	trigger: RunTrigger,
	now: Date,
	started = Date.now(),
): { found: number; opened: number; resolved: number } {
	const total = { found: 0, opened: 0, resolved: 0 };
	db.transaction(
		() => {
			// Read here again: the owner may have turned one off while it was evaluated.
			const enabled = enabledIds();
			for (const { routine: id, findings, failed, preserve } of results) {
				if (!enabled.has(id)) continue;
				const change = settle(id, findings, now, failed, preserve);
				total.found += change.found;
				total.opened += change.opened;
				total.resolved += change.resolved;
				upsertSettings(id, { lastRunAt: now });
				// Quiet scheduled passes are not recorded, so history stays meaningful.
				if (trigger !== "scheduled" || change.opened || change.resolved)
					db.insert(routineRuns)
						.values({
							routine: id,
							trigger,
							startedAt: now,
							durationMs: Date.now() - started,
							found: change.found,
							opened: change.opened,
							resolved: change.resolved,
							ok: !failed,
						})
						.run();
			}
		},
		{ behavior: "immediate" },
	);
	return total;
}

/**
 * Hand the curator its jobs. They run on their own, so a scan never delays the routines here. Only
 * the schedule, or an administrator who names one, starts them: "run all" stays local.
 */
async function startCuratorJobs(
	jobs: readonly CuratorJob[],
	trigger: RunTrigger,
	now: Date,
): Promise<CuratorJob[]> {
	if (!jobs.length) return [];
	const { startCurator } = await import("#/lib/curator/runner.server");
	return jobs.filter((job) => {
		if (startCurator(job, trigger, now)) return true;
		// Busy with another job, or setup is open: an asked-for run comes at the next tick.
		if (trigger !== "scheduled") scheduleRoutine(job, now, 0, true);
		return false;
	});
}

// The server build loads this module twice, for plugins and for routes. Both must see one pass.
const passKey = Symbol.for("ancharr.routinePass");
const shared = globalThis as { [passKey]?: Map<string, Promise<RunSummary>> };
shared[passKey] ??= new Map();
/** The pass in flight of each organization. */
const passes = shared[passKey];

const failedKey = (id: ScheduleId) => `${id}:failed`;

/** Evaluate and settle one routine on its own, so that one that fails is told of and stops no other. */
function runOne(
	id: Exclude<ScheduleId, CuratorJob>,
	state: HubState,
	trigger: RunTrigger,
	now: Date,
): {
	routine: Exclude<ScheduleId, CuratorJob>;
	findings: Finding[];
	found: number;
	opened: number;
	resolved: number;
	skipped?: true;
} {
	const started = Date.now();
	try {
		if (id === CUSTOM) {
			const allChecks = listChecks().slice(0, MAX_CHECKS);
			const runnableChecks: CustomCheck[] = [];
			const skippedPrefixes: string[] = [];
			for (const check of allChecks) {
				if (!check.enabled) continue;
				if (customCheckPrerequisite(check, state.providers).available) {
					runnableChecks.push(check);
				} else {
					skippedPrefixes.push(`custom:${check.id}:`);
				}
			}
			// Fail closed when every enabled custom check lacks its required integration:
			// leave prior findings untouched and record no false clear run.
			if (runnableChecks.length === 0 && skippedPrefixes.length > 0) {
				return {
					routine: id,
					findings: [],
					found: 0,
					opened: 0,
					resolved: 0,
					skipped: true,
				};
			}
			const findings = evaluateAll(state, {
				enabled: () => false,
				checks: runnableChecks,
			}).flatMap((result) => result.findings);
			const preserve = skippedPrefixes.length
				? (fingerprint: string) =>
						skippedPrefixes.some((prefix) => fingerprint.startsWith(prefix))
				: undefined;
			return {
				routine: id,
				findings,
				...settleFindings(
					[{ routine: id, findings, preserve }],
					trigger,
					now,
					started,
				),
			};
		}
		const findings = evaluateAll(state, {
			enabled: (other) => other === id,
			checks: [],
		}).flatMap((result) => result.findings);
		return {
			routine: id,
			findings,
			...settleFindings([{ routine: id, findings }], trigger, now, started),
		};
	} catch {
		// The ID only: an exception can carry what a connection reported.
		console.error("[ancharr] A routine failed:", id);
		const { title } = defaults[id];
		const findings: Finding[] = [
			{
				fingerprint: failedKey(id),
				routine: id,
				severity: "warning",
				title: `${title} could not finish`,
				detail:
					"Ancharr tries again at its next time. What it found before may be out of date.",
				subject: { type: "host", id: "ancharr-checks", name: "Ancharr" },
				source: "Ancharr",
				ask: `The routine "${title}" could not finish. What can I check?`,
			},
		];
		return {
			routine: id,
			findings,
			...settleFindings(
				[{ routine: id, findings, failed: true }],
				trigger,
				now,
				started,
			),
		};
	}
}

/** Gathering what they compare is all that routines ever wait for. Then each only computes. */
const gatherLimitMs = 2 * 60_000;

/** A pass that waits longer ends here, so the next one can run. */
export async function inTime<T>(work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Routines waited too long")),
					gatherLimitMs,
				);
				timer.unref?.();
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

const NOT_GATHERED = "routines:not-gathered";

/**
 * What all routines compare could not be read, so none of them ran. That is one notice, held by
 * whichever of them was due, and they wait for their next time instead of failing at every tick.
 */
function tellNotGathered(ids: readonly ScheduleId[], now: Date) {
	for (const id of ids) scheduleRoutine(id, now);
	// No error text: it can carry what a connection reported.
	console.error("[ancharr] The records and readings could not be gathered");
	const [routine] = ids;
	const change = db.transaction(
		() => {
			db.update(findingsTable)
				.set({ routine })
				.where(eq(findingsTable.fingerprint, NOT_GATHERED))
				.run();
			return settle(
				routine,
				[
					{
						fingerprint: NOT_GATHERED,
						routine: routine as Finding["routine"],
						severity: "warning",
						title: "The routines could not run",
						detail:
							"Ancharr could not read its records and saved readings, or it took too long. It tries again at the next time of each routine. What they found before may be out of date.",
						subject: { type: "host", id: "ancharr-checks", name: "Ancharr" },
						source: "Ancharr",
						ask: "The routines could not run, because Ancharr could not read its records and saved readings. What can I check?",
					},
				],
				now,
				true,
			);
		},
		{ behavior: "immediate" },
	);
	return { ...change, briefing: readBriefing() };
}

/** A pass that could read everything ends that notice, whichever routine holds it. */
const closeNotGathered = (now: Date): number =>
	db
		.update(findingsTable)
		.set({ status: "resolved", resolvedAt: now })
		.where(
			and(
				eq(findingsTable.fingerprint, NOT_GATHERED),
				eq(findingsTable.status, "open"),
			),
		)
		.run().changes;

/**
 * Evaluate routines against local state and settle their findings. Passes never
 * overlap; a second caller waits for the pass in flight and then runs its own.
 */
export async function runRoutines(
	which: ScheduleId[] | "due" | "all",
	trigger: RunTrigger,
	now = new Date(),
	/** An administrator asked for exactly these, so the ones that look at the network may run. */
	look = false,
): Promise<RunSummary> {
	const organization = currentOrganization();
	for (
		let busy = passes.get(organization);
		busy;
		busy = passes.get(organization)
	)
		await busy.catch(() => undefined);
	const pass = (async () => {
		const enabled = enabledIds();
		const wanted = (
			which === "due" ? dueRoutines(now) : which === "all" ? scheduleIds : which
		).filter((id) => enabled.has(id));
		// The small jobs come first: whether a device is alive matters more than a long scan.
		if (which === "due" && trigger === "scheduled")
			(await import("#/lib/curator/runner.server")).startQuietJob(now);
		const handed =
			which === "due" || (look && which !== "all")
				? await startCuratorJobs(wanted.filter(isCuratorJob), trigger, now)
				: [];
		const ids = wanted.filter(
			(id): id is Exclude<ScheduleId, CuratorJob> => !isCuratorJob(id),
		);
		if (!ids.length)
			return {
				ran: handed,
				found: 0,
				opened: 0,
				resolved: 0,
				briefing: readBriefing(),
			};
		let state: HubState;
		try {
			state = await inTime(gatherState(now));
		} catch {
			return { ran: handed, ...tellNotGathered(ids, now) };
		}
		const settled = ids
			// Without knowledge there is nothing to compare, so earlier drift findings stay open.
			.filter((id) => !(state.knowledgeProblem && id === "inventory-drift"))
			.map((id) => {
				// First of all, so that not even one that cannot be told of comes at every tick.
				scheduleRoutine(id, now);
				return runOne(id, state, trigger, now);
			});
		const sum = (key: "found" | "opened" | "resolved") =>
			settled.reduce((all, one) => all + one[key], 0);
		const total = {
			found: sum("found"),
			opened: sum("opened"),
			resolved: sum("resolved") + closeNotGathered(now),
		};
		// A connection that fails may be a device that is down: look now, not within the hour.
		// Only the schedule or an administrator starts a look, so a model's run does not cause one.
		if (
			(trigger === "scheduled" || look) &&
			settled.some(
				({ routine, findings }) =>
					routine === "connection-health" &&
					findings.some(({ severity }) => severity === "critical"),
			) &&
			total.opened > 0 &&
			attemptsSince(new Date(now.getTime() - 60 * 60_000)) <
				thresholds.looksPerHour
		)
			scheduleRoutine("device-check", now, 0, true);
		return {
			ran: [
				...settled
					.filter((entry) => !entry.skipped)
					.map(({ routine }) => routine),
				...handed,
			],
			...total,
			briefing: readBriefing(),
		};
	})();
	passes.set(organization, pass);
	try {
		return await pass;
	} finally {
		passes.delete(organization);
	}
}

export function listRuns(limit = 50) {
	return db
		.select()
		.from(routineRuns)
		.orderBy(desc(routineRuns.id))
		.limit(Math.min(limit, 200))
		.all()
		.map((row) => ({ ...row, startedAt: row.startedAt.toISOString() }));
}

/** Turn a routine on or off, or change its cadence. Turning it off resolves its findings. */
export function configureRoutine(
	id: ScheduleId,
	change: { enabled?: boolean; intervalMinutes?: RoutineInterval },
	now = new Date(),
) {
	db.transaction(
		() => {
			upsertSettings(id, {
				...(change.enabled !== undefined && { enabled: change.enabled }),
				...(change.intervalMinutes !== undefined && {
					intervalMinutes: change.intervalMinutes,
					nextAt: now,
				}),
			});
			// A model may propose a setting, but a setting never starts a look: the next one
			// comes a full interval later.
			if (isCuratorJob(id) && change.enabled !== false) {
				const row = settingsMap().get(id);
				const interval = row?.intervalMinutes ?? defaults[id].interval;
				upsertSettings(id, {
					nextAt: new Date(now.getTime() + interval * 60_000),
				});
			}
			if (change.enabled === false)
				db.update(findingsTable)
					.set({ status: "resolved", resolvedAt: now })
					.where(
						and(
							eq(findingsTable.routine, id),
							eq(findingsTable.status, "open"),
						),
					)
					.run();
		},
		{ behavior: "immediate" },
	);
	return listRoutines().find((routine) => routine.id === id);
}

function resolveCheckFindings(id: string, now: Date): number {
	const prefix = `custom:${id}:`;
	const matches = db
		.select({ fingerprint: findingsTable.fingerprint })
		.from(findingsTable)
		.where(
			and(eq(findingsTable.routine, CUSTOM), eq(findingsTable.status, "open")),
		)
		.all()
		.map((row) => row.fingerprint)
		.filter((fp) => fp.startsWith(prefix));
	if (!matches.length) return 0;
	return db
		.update(findingsTable)
		.set({ status: "resolved", resolvedAt: now })
		.where(inArray(findingsTable.fingerprint, matches))
		.run().changes;
}

export function saveCheck(
	check: Omit<CustomCheck, "id"> & { id?: string },
	createdBy: string,
	now = new Date(),
): CustomCheck {
	const id = check.id ?? randomUUID();
	const values = {
		title: check.title,
		severity: check.severity,
		enabled: check.enabled,
		matchJson: JSON.stringify(check.match),
		whenJson: JSON.stringify(check.when),
	};
	return db.transaction(
		() => {
			const exists = db
				.select({ id: routineChecks.id })
				.from(routineChecks)
				.where(eq(routineChecks.id, id))
				.get();
			if (
				!exists &&
				db.select({ id: routineChecks.id }).from(routineChecks).all().length >=
					MAX_CHECKS
			)
				throw new RangeError("Custom check limit reached");
			if (exists)
				db.update(routineChecks)
					.set(values)
					.where(eq(routineChecks.id, id))
					.run();
			else
				db.insert(routineChecks)
					.values({ ...values, id, createdBy, createdAt: now })
					.run();
			if (!check.enabled) resolveCheckFindings(id, now);
			upsertSettings(CUSTOM, { nextAt: now });
			const saved = db
				.select()
				.from(routineChecks)
				.where(eq(routineChecks.id, id))
				.get();
			if (!saved) throw new Error("Custom check read-back failed");
			return toCheck(saved);
		},
		{ behavior: "immediate" },
	);
}

/** Enable or disable one custom check. Disabling immediately resolves its open findings. */
export function setCheckEnabled(
	id: string,
	enabled: boolean,
	now = new Date(),
): CustomCheck {
	return db.transaction(
		() => {
			const existing = db
				.select()
				.from(routineChecks)
				.where(eq(routineChecks.id, id))
				.get();
			if (!existing) throw new ActionFailure(404, "Check not found");
			db.update(routineChecks)
				.set({ enabled })
				.where(eq(routineChecks.id, id))
				.run();
			if (!enabled) resolveCheckFindings(id, now);
			else upsertSettings(CUSTOM, { nextAt: now });
			const updated = db
				.select()
				.from(routineChecks)
				.where(eq(routineChecks.id, id))
				.get();
			if (!updated) throw new Error("Custom check read-back failed");
			return toCheck(updated);
		},
		{ behavior: "immediate" },
	);
}

/**
 * Run one custom reading check on demand over saved readings only.
 * Fails closed when the check is disabled or its required integration is unavailable.
 */
export async function runSingleCheck(
	id: string,
	trigger: RunTrigger = "manual",
	now = new Date(),
): Promise<{
	check: CustomCheck;
	found: number;
	opened: number;
	resolved: number;
	briefing: HubBriefing;
}> {
	const organization = currentOrganization();
	for (
		let busy = passes.get(organization);
		busy;
		busy = passes.get(organization)
	)
		await busy.catch(() => undefined);

	const row = db
		.select()
		.from(routineChecks)
		.where(eq(routineChecks.id, id))
		.get();
	if (!row) throw new ActionFailure(404, "Check not found");
	const check = toCheck(row);
	if (!check.enabled) {
		throw new ActionFailure(
			409,
			`${check.title} is turned off. Turn it on before running it.`,
		);
	}
	const prerequisite = customCheckPrerequisite(check, listPublicProviders());
	if (!prerequisite.available) {
		throw new ActionFailure(
			409,
			`${check.title} cannot run: ${prerequisite.detail}`,
		);
	}

	const started = Date.now();
	const state = await inTime(gatherState(now));
	const current = evaluateCustomCheck(check, state);
	const prefix = `custom:${check.id}:`;
	const change = db.transaction(
		() => {
			// Re-verify the check still exists and is enabled before settling.
			const latest = db
				.select()
				.from(routineChecks)
				.where(eq(routineChecks.id, id))
				.get();
			if (!latest || !latest.enabled) return { opened: 0, resolved: 0 };

			let opened = 0;
			let resolved = 0;
			const existing = new Map(
				db
					.select()
					.from(findingsTable)
					.where(eq(findingsTable.routine, CUSTOM))
					.all()
					.filter((entry) => entry.fingerprint.startsWith(prefix))
					.map((entry) => [entry.fingerprint, entry]),
			);
			const seen = new Set<string>();
			for (const item of current) {
				if (seen.has(item.fingerprint)) continue;
				seen.add(item.fingerprint);
				const values = {
					routine: item.routine,
					severity: item.severity,
					title: item.title.slice(0, 240),
					detail: item.detail.slice(0, 480),
					subjectJson: JSON.stringify(item.subject),
					source: item.source.slice(0, 240),
					ask: item.ask.slice(0, 480),
					lastSeen: now,
				};
				const prev = existing.get(item.fingerprint);
				if (!prev) {
					opened++;
					db.insert(findingsTable)
						.values({
							...values,
							fingerprint: item.fingerprint,
							status: "open",
							firstSeen: now,
						})
						.run();
					continue;
				}
				const reopened = prev.status === "resolved";
				const escalated = rank(item.severity) < rank(prev.severity);
				if (reopened) opened++;
				db.update(findingsTable)
					.set({
						...values,
						status: "open",
						resolvedAt: null,
						...(reopened && { firstSeen: now }),
						...((reopened || escalated) && { acknowledgedAt: null }),
					})
					.where(eq(findingsTable.fingerprint, item.fingerprint))
					.run();
			}
			for (const [fingerprint, prev] of existing) {
				if (prev.status !== "open" || seen.has(fingerprint)) continue;
				resolved++;
				db.update(findingsTable)
					.set({ status: "resolved", resolvedAt: now })
					.where(eq(findingsTable.fingerprint, fingerprint))
					.run();
			}
			upsertSettings(CUSTOM, { lastRunAt: now });
			db.insert(routineRuns)
				.values({
					routine: CUSTOM,
					trigger,
					startedAt: now,
					durationMs: Date.now() - started,
					found: current.length,
					opened,
					resolved,
					ok: true,
				})
				.run();
			return { opened, resolved };
		},
		{ behavior: "immediate" },
	);
	return {
		check,
		found: current.length,
		...change,
		briefing: readBriefing(),
	};
}

/**
 * Agent proposals: the check ID is derived from the proposal itself, so an
 * approval re-plans to the same target and a changed list makes it stale.
 */
export function prepareCustomCheck(
	input: Omit<CustomCheck, "id">,
	actor: string,
) {
	const id = `${AGENT_CHECK}${createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16)}`;
	const current = {
		existing:
			db.select().from(routineChecks).where(eq(routineChecks.id, id)).get() ??
			null,
		count: db.select({ id: routineChecks.id }).from(routineChecks).all().length,
	};
	if (current.existing)
		throw new ActionFailure(409, "This check already exists");
	if (current.count >= MAX_CHECKS)
		throw new ActionFailure(409, "Custom check limit reached");
	return {
		target: id,
		current,
		execute(verified: (resourceId: string, result: unknown) => void) {
			const check = saveCheck({ ...input, id }, actor);
			verified(id, {
				id: check.id,
				title: check.title,
				severity: check.severity,
			});
		},
	};
}

export function deleteCheck(id: string, now = new Date()): boolean {
	return db.transaction(
		() => {
			const removed =
				db.delete(routineChecks).where(eq(routineChecks.id, id)).run().changes >
				0;
			resolveCheckFindings(id, now);
			return removed;
		},
		{ behavior: "immediate" },
	);
}

/** Acknowledge open findings so they stay listed but stop counting as new. */
export function acknowledgeFindings(
	fingerprints: string[],
	now = new Date(),
): number {
	if (!fingerprints.length) return 0;
	return db
		.update(findingsTable)
		.set({ acknowledgedAt: now })
		.where(
			and(
				inArray(findingsTable.fingerprint, fingerprints.slice(0, 200)),
				eq(findingsTable.status, "open"),
				notInArray(findingsTable.fingerprint, hiddenFindings()),
			),
		)
		.run().changes;
}

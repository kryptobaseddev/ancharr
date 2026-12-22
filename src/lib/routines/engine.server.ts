import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, like } from "drizzle-orm";
import { db } from "#/db";
import {
	findings as findingsTable,
	hosts,
	jobs,
	routineChecks,
	routineRuns,
	routineSettings,
	services,
} from "#/db/schema";
import { ActionFailure } from "#/lib/actions/journal.server";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import { exportKnowledgeBase } from "#/lib/kb/engine.server";
import {
	type Briefing,
	builtinRoutines,
	type CustomCheck,
	composeBriefing,
	evaluateAll,
	type Finding,
	type FindingSubject,
	type HubState,
	type RoutineId,
	sortFindings,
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
	...builtinRoutines.map((routine) => [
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

function enabledIds(): Set<ScheduleId> {
	const settings = settingsMap();
	return new Set(scheduleIds.filter((id) => settings.get(id)?.enabled ?? true));
}

export function listFindings(
	options: { status?: "open" | "resolved" | "all"; limit?: number } = {},
): StoredFinding[] {
	const status = options.status ?? "open";
	const rows = db
		.select()
		.from(findingsTable)
		.where(status === "all" ? undefined : eq(findingsTable.status, status))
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

export function listRoutines(): RoutineStatus[] {
	const settings = settingsMap();
	const open = new Map<string, number>();
	for (const row of db
		.select({ routine: findingsTable.routine })
		.from(findingsTable)
		.where(eq(findingsTable.status, "open"))
		.all())
		open.set(row.routine, (open.get(row.routine) ?? 0) + 1);
	return scheduleIds.map((id) => {
		const base = defaults[id];
		const row = settings.get(id);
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
		};
	});
}

export function pendingApprovals(now = new Date()) {
	return db
		.select({
			id: jobs.id,
			action: jobs.action,
			target: jobs.target,
			expiresAt: jobs.expiresAt,
		})
		.from(jobs)
		.where(and(eq(jobs.status, "pending"), gt(jobs.expiresAt, now)))
		.all()
		.map((job) => ({ ...job, expiresAt: job.expiresAt.toISOString() }));
}

export async function gatherState(now = new Date()): Promise<HubState> {
	return {
		now,
		archive: await exportKnowledgeBase(),
		providers: listPublicProviders(),
		approvals: pendingApprovals(now),
	};
}

export interface HubBriefing extends Briefing {
	findings: StoredFinding[];
	lastRunAt: string | null;
	approvals: number;
	routines: { enabled: number; total: number };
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
	if (!row) throw new ActionFailure(404, "Finding not found");
	return buildFindingEvidence(
		toFinding(row),
		listPublicProviders(),
		await exportKnowledgeBase(),
	);
}

export function readBriefing(): HubBriefing {
	const open = listFindings({ status: "open" });
	const routines = listRoutines();
	const last = routines
		.map((routine) => routine.lastRunAt)
		.filter((value): value is string => value !== null)
		.sort()
		.at(-1);
	return {
		...composeBriefing(open),
		...(open.length === 0 && uncheckedHeadline(last)),
		findings: open,
		lastRunAt: last ?? null,
		approvals: pendingApprovals().length,
		routines: {
			enabled: routines.filter((routine) => routine.enabled).length,
			total: routines.length,
		},
	};
}

/** With no findings, "All clear" needs a run over something real: a reading or the inventory. */
function uncheckedHeadline(
	lastRunAt: string | undefined,
): Pick<HubBriefing, "status" | "headline"> | undefined {
	const hasInventory =
		db.select({ id: hosts.id }).from(hosts).limit(1).get() !== undefined ||
		db.select({ id: services.id }).from(services).limit(1).get() !== undefined;
	const hasReading = listPublicProviders().some(
		(provider) => provider.reading?.ok === true,
	);
	if (!hasInventory && !hasReading)
		return {
			status: "unchecked",
			headline: "Nothing checked yet · connect a source or add a device",
		};
	if (!lastRunAt)
		return { status: "unchecked", headline: "Routines have not run yet" };
	return undefined;
}

function settle(
	routine: ScheduleId,
	current: Finding[],
	now: Date,
): { opened: number; resolved: number } {
	let opened = 0;
	let resolved = 0;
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
		const reopened = row.status === "resolved";
		const escalated = rank(item.severity) < rank(row.severity);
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
	for (const [fingerprint, row] of existing) {
		if (row.status !== "open" || seen.has(fingerprint)) continue;
		resolved++;
		db.update(findingsTable)
			.set({ status: "resolved", resolvedAt: now })
			.where(eq(findingsTable.fingerprint, fingerprint))
			.run();
	}
	return { opened, resolved };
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
		return !row?.nextAt || row.nextAt.getTime() <= now.getTime();
	});
}

let running: Promise<RunSummary> | undefined;

/**
 * Evaluate routines against local state and settle their findings. Passes never
 * overlap; a second caller waits for the pass in flight and then runs its own.
 */
export async function runRoutines(
	which: ScheduleId[] | "due" | "all",
	trigger: RunTrigger,
	now = new Date(),
): Promise<RunSummary> {
	while (running) await running.catch(() => undefined);
	running = (async () => {
		const enabled = enabledIds();
		const ids = (
			which === "due" ? dueRoutines(now) : which === "all" ? scheduleIds : which
		).filter((id) => enabled.has(id));
		if (!ids.length)
			return {
				ran: [],
				found: 0,
				opened: 0,
				resolved: 0,
				briefing: readBriefing(),
			};
		const state = await gatherState(now);
		const checks = ids.includes(CUSTOM)
			? listChecks().slice(0, MAX_CHECKS)
			: [];
		const started = Date.now();
		const results = evaluateAll(state, {
			enabled: (id) => ids.includes(id),
			checks,
		});
		if (ids.includes(CUSTOM) && !checks.length)
			results.push({ routine: "custom", findings: [] });
		let found = 0;
		let opened = 0;
		let resolved = 0;
		db.transaction(
			() => {
				for (const result of results) {
					const id = result.routine as ScheduleId;
					const change = settle(id, result.findings, now);
					found += result.findings.length;
					opened += change.opened;
					resolved += change.resolved;
					const interval =
						settingsMap().get(id)?.intervalMinutes ?? defaults[id].interval;
					upsertSettings(id, {
						lastRunAt: now,
						nextAt: new Date(now.getTime() + interval * 60_000),
					});
					// Quiet scheduled passes are not recorded, so history stays meaningful.
					if (trigger !== "scheduled" || change.opened || change.resolved)
						db.insert(routineRuns)
							.values({
								routine: id,
								trigger,
								startedAt: now,
								durationMs: Date.now() - started,
								found: result.findings.length,
								opened: change.opened,
								resolved: change.resolved,
								ok: true,
							})
							.run();
				}
			},
			{ behavior: "immediate" },
		);
		return {
			ran: results.map((result) => result.routine as ScheduleId),
			found,
			opened,
			resolved,
			briefing: readBriefing(),
		};
	})();
	try {
		return await running;
	} finally {
		running = undefined;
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

export function saveCheck(
	check: Omit<CustomCheck, "id"> & { id?: string },
	createdBy: string,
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
					.values({ ...values, id, createdBy, createdAt: new Date() })
					.run();
			upsertSettings(CUSTOM, { nextAt: new Date() });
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

/**
 * Agent proposals: the check ID is derived from the proposal itself, so an
 * approval re-plans to the same target and a changed list makes it stale.
 */
export function prepareCustomCheck(
	input: Omit<CustomCheck, "id">,
	actor: string,
) {
	const id = `agent-${createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16)}`;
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
			db.update(findingsTable)
				.set({ status: "resolved", resolvedAt: now })
				.where(
					and(
						like(
							findingsTable.fingerprint,
							`custom:${id.replace(/[%_]/g, "")}:%`,
						),
						eq(findingsTable.status, "open"),
					),
				)
				.run();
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
			),
		)
		.run().changes;
}

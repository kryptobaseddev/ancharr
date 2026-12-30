import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { db, sqlite } from "#/db";
import { checkups } from "#/db/schema";
import { ActionFailure } from "#/lib/actions/journal.server";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import { readSightings } from "#/lib/curator/store.server";
import { type CuratorJob, isCuratorJob } from "#/lib/curator/types";
import { approvedRanges } from "#/lib/discovery/approved-scope.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { exportKnowledgeBase } from "#/lib/kb/engine.server";
import { withoutProposals } from "./catalog";
import {
	buildCheckup,
	type Checkup,
	type CheckupInput,
	type CheckupReport,
	type CheckupSummary,
	maxFindings,
} from "./checkup";
import {
	finishedAt,
	inTime,
	listRoutines,
	openFindings,
	type RoutineStatus,
	resultLastsMs,
	runRoutines,
} from "./engine.server";

/** The latest setup run. Asked in SQL, so that a checkup never loads the setup agent. */
function lastSetup(): CheckupInput["setup"] {
	const exists = sqlite
		.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'setup_runs'")
		.get();
	if (!exists) return null;
	const row = sqlite
		.prepare(
			"SELECT status, COALESCE(finished_at, updated_at) AS at FROM setup_runs ORDER BY created_at DESC, rowid DESC LIMIT 1",
		)
		.get() as { status: string; at: number } | undefined;
	return row ? { status: row.status, at: new Date(row.at) } : null;
}

/** What saved state says about the whole home. It contacts nothing and starts nothing. */
export async function reportNow(
	now: Date,
	routines: readonly RoutineStatus[],
	/** Whether the result of a check counts. */
	finished: (routine: RoutineStatus) => boolean,
	/** The report of a moment between two runs, not of a checkup that has just run them. */
	between?: Pick<CheckupInput, "lastRunAt" | "checksAt">,
) {
	let archive: KnowledgeArchive = { version: 1, inventory: {}, facts: [] };
	let knowledgeProblem: string | undefined;
	try {
		archive = await inTime(exportKnowledgeBase());
	} catch (error) {
		// Fixed text only: another error can carry what a connection reported.
		knowledgeProblem =
			error instanceof KnowledgeUnavailable
				? error.message
				: "The knowledge base could not be read.";
	}
	const lasts = (id: CuratorJob) => {
		const { enabled = false, intervalMinutes = 0 } =
			routines.find((routine) => routine.id === id) ?? {};
		return {
			enabled,
			doneAt: finishedAt({ id, lastRunAt: null }),
			staleAfterMs: resultLastsMs({ id, intervalMinutes }),
		};
	};
	const look = lasts("device-check");
	const sightings = readSightings(now);
	const ranges = approvedRanges();
	const approvedAt = ranges.map(({ confirmedAt }) => Date.parse(confirmedAt));
	const providers = listPublicProviders();
	const open = openFindings(maxFindings);
	const report = buildCheckup({
		now,
		providers,
		archive,
		knowledgeProblem,
		...open,
		checks: routines
			.filter(({ id }) => !isCuratorJob(id))
			.map((routine) => ({
				title: routine.title,
				enabled: routine.enabled,
				finished: finished(routine),
			})),
		network: {
			enabled: look.enabled,
			ranges: ranges.length,
			lastLookAt: look.doneAt,
			staleAfterMs: look.staleAfterMs,
		},
		scan: {
			...lasts("network-scan"),
			newestRangeAt: approvedAt.length
				? new Date(Math.max(...approvedAt))
				: null,
		},
		upkeep: lasts("knowledge-upkeep"),
		seenOpenAt: (ip, port) => {
			const seen = sightings.get(ip)?.ports[port];
			return seen?.misses === 0 &&
				now.getTime() - Date.parse(seen.lastSeen) <= look.staleAfterMs
				? seen.lastSeen
				: undefined;
		},
		setup: lastSetup(),
		...between,
	});
	return { report, providers, findings: open.findings };
}

/**
 * Run the local routines once and keep the whole result under one date. It reads saved state
 * only: the curator's jobs, which look at the network, are neither started nor brought forward.
 */
export async function runCheckup(now = new Date()): Promise<CheckupSummary> {
	const { ran } = await runRoutines("all", "manual", now);
	const { report } = await reportNow(
		now,
		listRoutines(),
		({ id, failed }) => ran.includes(id) && !failed,
	);
	const { status, headline } = report;
	const id = randomUUID();
	db.insert(checkups)
		.values({
			id,
			startedAt: now,
			status,
			headline,
			reportJson: JSON.stringify(report),
		})
		.run();
	return { id, startedAt: now.toISOString(), status, headline };
}

/** Newest first. */
export function listCheckups(limit = 20): CheckupSummary[] {
	return db
		.select({
			id: checkups.id,
			startedAt: checkups.startedAt,
			status: checkups.status,
			headline: checkups.headline,
		})
		.from(checkups)
		.orderBy(desc(checkups.startedAt))
		.limit(limit)
		.all()
		.map((row) => ({ ...row, startedAt: row.startedAt.toISOString() }));
}

/** The same checkup for a member or an agent: proposals are counted with the findings left out. */
export function checkupWithoutProposals(checkup: Checkup): Checkup {
	const findings = withoutProposals(checkup.findings);
	const left = checkup.findings.length - findings.length;
	return {
		...checkup,
		findings,
		omittedFindings: checkup.omittedFindings + left,
	};
}

/** One checkup as it was then, or the latest one. */
export function readCheckup(id = listCheckups(1)[0]?.id): Checkup {
	const row = id && db.select().from(checkups).where(eq(checkups.id, id)).get();
	if (!row) throw new ActionFailure(404, "Checkup not found");
	return {
		id: row.id,
		startedAt: row.startedAt.toISOString(),
		...(JSON.parse(row.reportJson) as CheckupReport),
	};
}

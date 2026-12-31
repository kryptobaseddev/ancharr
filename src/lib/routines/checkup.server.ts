import { randomUUID } from "node:crypto";
import { desc, eq, sql } from "drizzle-orm";
import { db, sqlite } from "#/db";
import { checkups } from "#/db/schema";
import {
	ActionFailure,
	proposalVisibleToOwner,
	readJob,
} from "#/lib/actions/journal.server";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import { runWithoutSignedInUser } from "#/lib/audit-context.server";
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
	type CheckupFinding,
	type CheckupInput,
	type CheckupReport,
	type CheckupSummary,
	maxFindings,
	withoutFindings,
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
	// Kept for everyone who may open a checkup, whoever ran it.
	const { report } = await runWithoutSignedInUser(() =>
		reportNow(
			now,
			listRoutines(),
			({ id, failed }) => ran.includes(id) && !failed,
		),
	);
	const { status, headline } = report;
	const id = randomUUID();
	db.insert(checkups)
		.values({
			id,
			startedAt: now,
			status,
			headline,
			// Its findings were read above without a signed-in user, so all of them are shared.
			reportJson: JSON.stringify({
				...report,
				omittedAreShared: true,
			} satisfies CheckupReport),
		})
		.run();
	return { id, startedAt: now.toISOString(), status, headline };
}

const APPROVAL = "pending-approvals:approval:";

/**
 * A finding about a per-user proposal this person may not see. Checkups kept before those were
 * left out may still hold one. A stored finding names its proposal only in its fingerprint, and
 * one whose proposal is gone belongs to nobody who could be asked, so it stays hidden.
 */
function hiddenHere({ fingerprint }: CheckupFinding): boolean {
	if (!fingerprint.startsWith(APPROVAL)) return false;
	const [id] = fingerprint.slice(APPROVAL.length).split(":");
	const job = readJob(id);
	return !job || !proposalVisibleToOwner({ id, action: job.action });
}

/** A stored report as this person may read it. The stored row stays as it is. */
const visibleReport = (reportJson: string): CheckupReport =>
	withoutFindings(JSON.parse(reportJson) as CheckupReport, hiddenHere);

/** Newest first. */
export function listCheckups(limit = 20): CheckupSummary[] {
	return db
		.select({
			id: checkups.id,
			startedAt: checkups.startedAt,
			status: checkups.status,
			headline: checkups.headline,
			// Only a report that names a proposal, or omits findings not known to be shared, can
			// differ from its stored summary.
			reportJson: sql<
				string | null
			>`CASE WHEN instr(${checkups.reportJson}, ${APPROVAL}) > 0 OR (json_extract(${checkups.reportJson}, '$.omittedFindings') > 0 AND json_extract(${checkups.reportJson}, '$.omittedAreShared') IS NULL) THEN ${checkups.reportJson} END`,
		})
		.from(checkups)
		.orderBy(desc(checkups.startedAt))
		.limit(limit)
		.all()
		.map(({ reportJson, ...row }) => {
			const { status, headline } = reportJson ? visibleReport(reportJson) : row;
			return {
				id: row.id,
				startedAt: row.startedAt.toISOString(),
				status,
				headline,
			};
		});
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
		...visibleReport(row.reportJson),
	};
}

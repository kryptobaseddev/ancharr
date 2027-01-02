import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { z } from "zod";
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
import { routineIds, severities, withoutProposals } from "./catalog";
import {
	buildCheckup,
	type Checkup,
	type CheckupFinding,
	type CheckupHistory,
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

const count = z.number().int().nonnegative();
const storedReportShape = z
	.object({
		status: z.enum(["critical", "attention", "incomplete", "clear"]),
		headline: z.string(),
		counts: z.object({ critical: count, warning: count, info: count }),
		coverage: z.array(
			z.object({
				area: z.enum([
					"connection",
					"docker",
					"host",
					"network",
					"scan",
					"services",
					"inventory",
					"setup",
					"checks",
					"upkeep",
				]),
				name: z.string(),
				state: z.enum([
					"current",
					"partial",
					"stale",
					"unavailable",
					"not-covered",
				]),
				checkedAt: z.string().nullable(),
				detail: z.string(),
				providerId: z.string().optional(),
			}),
		),
		findings: z.array(
			z.object({
				fingerprint: z.string(),
				routine: z.enum(routineIds).or(z.literal("custom")),
				severity: z.enum(severities),
				title: z.string(),
				detail: z.string(),
				seenAt: z.string(),
				evidence: z.array(
					z.object({
						name: z.string(),
						checkedAt: z.string().nullable(),
						freshness: z.string(),
						providerId: z.string().optional(),
					}),
				),
				confidence: z.enum(["high", "medium", "low"]),
				unknowns: z.array(z.string()),
				remediation: z.string(),
			}),
		),
		omittedFindings: count,
		omittedAreShared: z.unknown().optional(),
	})
	.superRefine((report, ctx) => {
		const total = severities.reduce(
			(sum, severity) => sum + report.counts[severity],
			0,
		);
		if (total !== report.findings.length + report.omittedFindings)
			ctx.addIssue({
				code: "custom",
				path: ["counts"],
				message: "Counts must equal listed and omitted findings",
			});
		for (const severity of severities) {
			const listed = report.findings.filter(
				(finding) => finding.severity === severity,
			).length;
			if (report.counts[severity] < listed)
				ctx.addIssue({
					code: "custom",
					path: ["counts", severity],
					message: "A severity count must include its listed findings",
				});
		}
	});

/** A stored report as this person may read it. The stored row stays as it is. */
const visibleReport = (reportJson: string): CheckupReport | null => {
	let report: unknown;
	try {
		report = JSON.parse(reportJson);
	} catch {
		return null;
	}
	const parsed = storedReportShape.safeParse(report);
	if (!parsed.success) return null;
	const { omittedAreShared, ...stored } = parsed.data;
	return withoutFindings(
		{
			...stored,
			...(omittedAreShared === true && { omittedAreShared: true }),
		},
		hiddenHere,
	);
};

const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;
const historyCursor = z.strictObject({
	startedAt: z.number().int().min(0).max(MAX_TIMESTAMP_MS),
	id: z.string().min(1).max(64),
});
const storedTimestampValid = (hasCursor = false) =>
	and(
		sql`typeof(${checkups.startedAt}) = 'integer'`,
		gte(checkups.startedAt, new Date(0)),
		!hasCursor
			? lte(checkups.startedAt, new Date(MAX_TIMESTAMP_MS))
			: undefined,
	);

function afterCursor(value?: string) {
	if (value === undefined) return undefined;
	if (!value || value.length > 512)
		throw new ActionFailure(400, "Invalid checkup history cursor");
	try {
		const parsed = historyCursor.safeParse(
			JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
		);
		if (parsed.success) return parsed.data;
	} catch {
		// The fixed public failure below covers both encoding and shape errors.
	}
	throw new ActionFailure(400, "Invalid checkup history cursor");
}

/** Newest first. Invalid stored reports use page budget but never block older history. */
export function listCheckups(limit = 20, cursor?: string): CheckupHistory {
	const pageSize = z.number().int().min(1).max(100).parse(limit);
	const after = afterCursor(cursor);
	const rows = db
		.select({
			id: checkups.id,
			startedAt: checkups.startedAt,
			reportJson: checkups.reportJson,
		})
		.from(checkups)
		.where(
			and(
				storedTimestampValid(Boolean(after)),
				after &&
					sql`(${checkups.startedAt}, ${checkups.id}) < (${after.startedAt}, ${after.id})`,
			),
		)
		.orderBy(desc(checkups.startedAt), desc(checkups.id))
		.limit(pageSize + 1)
		.all();
	const page = rows.slice(0, pageSize);
	const summaries = page.flatMap((row): CheckupSummary[] => {
		const report = visibleReport(row.reportJson);
		return report
			? [
					{
						id: row.id,
						startedAt: row.startedAt.toISOString(),
						status: report.status,
						headline: report.headline,
					},
				]
			: [];
	});
	const last = page.at(-1);
	return {
		checkups: summaries,
		nextCursor:
			rows.length > pageSize && last
				? Buffer.from(
						JSON.stringify({
							startedAt: last.startedAt.getTime(),
							id: last.id,
						} satisfies z.infer<typeof historyCursor>),
					).toString("base64url")
				: null,
	};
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

/** One checkup as it was then, or the latest readable one in the first history page. */
export function readCheckup(id?: string): Checkup {
	if (id === undefined) {
		const history = listCheckups();
		id = history.checkups[0]?.id;
		if (!id && history.nextCursor)
			throw new ActionFailure(
				409,
				"No readable checkup is in the newest history page. Use checkups_list with nextCursor to continue.",
			);
	}
	const row =
		id &&
		db
			.select()
			.from(checkups)
			.where(and(eq(checkups.id, id), storedTimestampValid()))
			.get();
	const report = row ? visibleReport(row.reportJson) : null;
	if (!row || !report) throw new ActionFailure(404, "Checkup not found");
	return {
		...report,
		id: row.id,
		startedAt: row.startedAt.toISOString(),
	};
}

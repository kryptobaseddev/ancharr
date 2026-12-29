import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { db, sqlite } from "#/db";
import { checkups } from "#/db/schema";
import { ActionFailure } from "#/lib/actions/journal.server";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import {
	checkSettings,
	lastLookAt,
	readSightings,
	readState,
} from "#/lib/curator/store.server";
import { isCuratorJob, thresholds } from "#/lib/curator/types";
import { approvedRanges } from "#/lib/discovery/approved-scope.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { exportKnowledgeBase } from "#/lib/kb/engine.server";
import {
	buildCheckup,
	type Checkup,
	type CheckupInput,
	type CheckupReport,
	type CheckupSummary,
	maxFindings,
} from "./checkup";
import {
	inTime,
	listRoutines,
	openFindings,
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

/**
 * Run the local routines once and keep the whole result under one date. It reads saved state
 * only: the curator's jobs, which look at the network, are neither started nor brought forward.
 */
export async function runCheckup(now = new Date()): Promise<CheckupSummary> {
	const { ran } = await runRoutines("all", "manual", now);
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
	const { enabled, intervalMinutes } = checkSettings();
	const staleAfterMs = Math.max(
		thresholds.stalledMs,
		2 * intervalMinutes * 60_000,
	);
	const sightings = readSightings(now);
	const routines = listRoutines();
	const ranges = approvedRanges();
	const job = (id: "network-scan" | "knowledge-upkeep", done: string) => {
		const routine = routines.find((entry) => entry.id === id);
		const doneAt = readState(done, "");
		return {
			enabled: routine?.enabled ?? false,
			doneAt: doneAt ? new Date(doneAt) : null,
			staleAfterMs: Math.max(
				thresholds.nextScanMs,
				2 * (routine?.intervalMinutes ?? 0) * 60_000,
			),
		};
	};
	const approvedAt = ranges.map(({ confirmedAt }) => Date.parse(confirmedAt));
	const report = buildCheckup({
		now,
		providers: listPublicProviders(),
		archive,
		knowledgeProblem,
		...openFindings(maxFindings),
		checks: routines
			.filter(({ id }) => !isCuratorJob(id))
			.map(({ id, title, enabled, failed }) => ({
				title,
				enabled,
				finished: ran.includes(id) && !failed,
			})),
		network: {
			enabled,
			ranges: ranges.length,
			lastLookAt: lastLookAt(),
			staleAfterMs,
		},
		scan: {
			...job("network-scan", "scanned"),
			newestRangeAt: approvedAt.length
				? new Date(Math.max(...approvedAt))
				: null,
		},
		upkeep: job("knowledge-upkeep", "upkeep-done"),
		seenOpenAt: (ip, port) => {
			const seen = sightings.get(ip)?.ports[port];
			return seen?.misses === 0 &&
				now.getTime() - Date.parse(seen.lastSeen) <= staleAfterMs
				? seen.lastSeen
				: undefined;
		},
		setup: lastSetup(),
	});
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

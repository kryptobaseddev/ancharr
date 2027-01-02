import { openQuestions } from "#/lib/curator/store.server";
import { withoutProposals } from "./catalog";
import { listCheckups, reportNow } from "./checkup.server";
import {
	currentBriefing,
	finishedAt,
	type HubBriefing,
	listFindings,
	listRoutines,
	openSetupQuestions,
	pendingApprovals,
} from "./engine.server";
import { buildReview, type HubReview } from "./review";

/** Who reads: an administrator, or a member or agent, with the key the agent proposes under. */
export type ReviewReader = "admin" | { issuer?: string };

/**
 * The review for the strip, the Review page and the hub_review tool alike, from saved state only.
 * It runs inside the caller's organization, as the briefing does. Only an administrator sees what
 * waiting proposals ask for. An agent sees of its own what proposals_status tells it, without the
 * target, and of the rest how many there are.
 */
export async function currentReview(
	reader: ReviewReader,
	briefing?: HubBriefing,
	now = new Date(),
): Promise<HubReview> {
	const known = briefing ?? (await currentBriefing());
	const routines = listRoutines();
	const missing = new Set(known.notChecked?.map(({ id }) => id));
	const lastRunAt = new Map(
		routines.map((routine) => [routine.id, finishedAt(routine)]),
	);
	const times = routines.flatMap(({ id }) =>
		missing.has(id) ? [] : (lastRunAt.get(id)?.getTime() ?? []),
	);
	const { report, providers, findings } = await reportNow(
		now,
		routines,
		({ id }) => !missing.has(id),
		{
			lastRunAt: (routine) => lastRunAt.get(routine) ?? null,
			...(times.length && { checksAt: new Date(Math.min(...times)) }),
		},
	);
	const waiting = pendingApprovals(now);
	const resolved = listFindings({ status: "resolved", limit: 20 });
	const history = listCheckups();
	const approvals =
		reader === "admin"
			? waiting
			: waiting
					.filter(({ issuer }) => issuer && issuer === reader.issuer)
					.map((approval) => ({ ...approval, target: "" }));
	return buildReview({
		now,
		briefing: known,
		report:
			reader === "admin"
				? report
				: { ...report, findings: withoutProposals(report.findings) },
		findings,
		resolved: reader === "admin" ? resolved : withoutProposals(resolved),
		providers,
		routines,
		approvals,
		otherApprovals: waiting.length - approvals.length,
		questions: openQuestions(),
		setupQuestions: openSetupQuestions(),
		checkups: history.checkups,
		checkupsCursor: history.nextCursor,
	});
}

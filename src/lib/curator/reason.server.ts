import { ActionFailure } from "#/lib/actions/journal.server";
import { exportKnowledgeBase } from "#/lib/kb/engine.server";
import type { ChangeSpec } from "./change.server";
import { approval } from "./look.server";
import { currentDrift, fromDrift } from "./record.server";
import {
	clock,
	lastLookAt,
	questionOfJob,
	readSightings,
	withdrawQuestion,
} from "./store.server";
import { thresholds } from "./types";

/**
 * Asked right before any approval of a curator proposal, on the card or in the approvals list.
 * What was true when it was filed may not be now, for example because the device moved back.
 */
export async function requireReason(jobId: string): Promise<void> {
	const question = questionOfJob(jobId);
	if (question?.status === "open") {
		const now = clock.now();
		const spec = question.spec as ChangeSpec;
		const looked = lastLookAt();
		if (fromDrift.test(question.key)) {
			if (!looked || now.getTime() - looked.getTime() > thresholds.reasonForMs)
				throw new ActionFailure(
					409,
					"Ancharr has not finished a check lately, so it cannot tell whether this is still true. Run the device check first.",
				);
			const drift = await currentDrift(
				now,
				approval()?.allows ?? (() => false),
			);
			if (drift.some(({ key }) => key === question.key)) return;
		} else if (spec.type === "notes") {
			const { inventory } = await exportKnowledgeBase();
			if (
				inventory.hosts?.some(({ ip }) => ip === spec.to) &&
				(readSightings().get(spec.to)?.streak ?? 0) > 0
			)
				return;
		} else return;
	}
	if (question) withdrawQuestion(question);
	throw new ActionFailure(
		409,
		"The reason for this change is gone, so nothing was changed.",
	);
}

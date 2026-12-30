import { randomUUID } from "node:crypto";
import type { Actor } from "@cleocode/akb-core";
import {
	type ActionActor,
	ActionFailure,
	auditAction,
	claimAction,
	proposeAction,
	recordRunningStep,
	settleAction,
	type WritePlan,
} from "#/lib/actions/journal.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	type ActingOwner,
	type OwnerProof,
	takeProof,
} from "#/lib/owner-proof.server";
import { recordOf, recordRows } from "./agent-lane.server";
import { requireChange, retirement, submitOnce } from "./changes.server";
import { readPrimary } from "./generation.server";
import { NETWORK } from "./primary-mapping.server";
import { owner } from "./review.server";
import { type PrimaryRuntime, withPrimary } from "./runtime.server";

export const REMOVE_ENTRY_ACTION = "kb_delete_propose";

/** One record's removal, bound to its revision and to everything that refers to it. */
function removal(
	{ archive, revisions }: PrimaryRuntime,
	input: { ref: string },
	actor: ActionActor,
	expiresInMs?: number,
): WritePlan & { key: string; base: number } {
	const rows = recordRows(archive);
	const row = rows.find(({ ref }) => ref === input.ref);
	const base = row && revisions.get(row.key);
	if (!base || row.key === NETWORK)
		throw new ActionFailure(404, "No such knowledge entry");
	const users = rows.filter(({ needs }) => needs.includes(row.ref));
	if (users.length)
		throw new ActionFailure(
			409,
			`Other entries refer to this one: ${users
				.slice(0, 10)
				.map(({ ref }) => ref)
				.join(", ")}. Remove or change them first.`,
		);
	return {
		action: REMOVE_ENTRY_ACTION,
		version: 1,
		actor,
		target: row.ref,
		input,
		current: { base, record: row.part },
		expiresInMs,
		key: row.key,
		base,
		execute() {
			throw new ActionFailure(409, "Approve this change in Ancharr");
		},
	};
}

/** The record a waiting removal would take away, as it is recorded now. */
export function removalNow(input: unknown) {
	return withPrimary(async (ctx) =>
		recordOf(
			(
				removal(ctx, input as { ref: string }, "ui").current as {
					record: KnowledgeArchive;
				}
			).record,
		),
	);
}

export function proposeRemoval(
	input: { ref: string },
	actor: ActionActor,
	expiresInMs?: number,
) {
	return withPrimary(async (ctx) =>
		proposeAction(removal(ctx, input, actor, expiresInMs)),
	);
}

/** Publish the removal as this person and check that the record is gone. */
async function retire(
	ctx: PrimaryRuntime,
	reviewer: Actor,
	{ key, base, target }: ReturnType<typeof removal>,
	id: string,
) {
	const result = await submitOnce(ctx.kb, reviewer, {
		ops: await retirement(ctx.kb, reviewer, [{ key, base }]),
		reason: `Ancharr knowledge job ${id}`,
		run: id,
		idempotency_key: id,
	});
	requireChange(result.status === "published");
	const saved = await readPrimary(ctx.kb, reviewer);
	requireChange(!recordRows(saved).some(({ ref }) => ref === target));
	return result;
}

/**
 * The owner removes an entry on the Knowledge page. Refused while others refer to it. Returns the
 * run that undoes it.
 */
export async function removeEntry(
	ref: string,
	proof: OwnerProof | undefined,
): Promise<string> {
	const acting = takeProof(proof, "remove");
	const run = `remove.${randomUUID()}`;
	await withPrimary(async (ctx) => {
		const reviewer = owner(acting);
		await retire(ctx, reviewer, removal(ctx, { ref }, "ui"), run);
	});
	auditAction("ui", "kb.remove", "ok", ref);
	return run;
}

/** Retire the record as the approving owner. Its history stays, so undo can bring it back. */
export function approveRemoval(
	id: string,
	planHash: string,
	acting: ActingOwner,
) {
	return withPrimary(async (ctx) => {
		const reviewer = owner(acting);
		let plan: ReturnType<typeof removal> | undefined;
		const claim = claimAction(id, planHash, (_name, input, actor) => {
			try {
				plan = removal(ctx, input as { ref: string }, actor);
				return plan;
			} catch {
				throw new ActionFailure(409, "Knowledge changed");
			}
		});
		if ("replay" in claim) return claim.replay;
		const resourceId = claim.claimed.target;
		try {
			requireChange(plan);
			const result = await retire(ctx, reviewer, plan, id);
			recordRunningStep(id, "akb", result.status, result.id);
			return settleAction(id, {
				status: "succeeded",
				applied: "accepted",
				resourceId,
				result: {
					removed: resourceId,
					undo: { kind: "knowledge", runId: id },
				},
			});
		} catch {
			// A lost commit response must never trigger a second write.
			return settleAction(id, {
				status: "unverified",
				applied: "unknown",
				resourceId,
				result: null,
			});
		}
	});
}

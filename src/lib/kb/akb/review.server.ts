import type { Actor } from "@cleocode/akb-core";
import { controlSqlite, currentOrganization, db, sqlite } from "#/db";
import { auditLog, jobSteps } from "#/db/schema";
import {
	type ActionActor,
	ActionFailure,
	auditAction,
	claimAction,
	listJobs,
	proposeAction,
	recordRunningStep,
	settleAction,
	type WritePlan,
} from "#/lib/actions/journal.server";
import { keyOrganization, parseAgentKeyScope } from "#/lib/agent-keys.server";
import { auditUserId, signedInUserId } from "#/lib/audit-context.server";
import { isOAuthMcpIssuer, mcpProposer } from "#/lib/oauth-grants.server";
import { canManageHub } from "#/lib/organization.server";
import type { ActingOwner } from "#/lib/owner-proof.server";
import { agentKeyActor, hubAiActor, sessionActor } from "./actors.server";
import {
	changedEntries,
	reviewPrimary,
	sha,
	submitPrimary,
} from "./changes.server";
import { readStore } from "./generation.server";
import { mergeArchive, readPrimaryProjection } from "./projection.server";
import { type PrimaryRuntime, withPrimary } from "./runtime.server";

/** Server-only planner fields. Neither the patch nor its verifier belongs in the job arguments. */
export type RegistryPlan = WritePlan & {
	patch?: PrimaryRuntime["archive"];
	verify?: (
		snapshot: PrimaryRuntime["snapshot"],
		verified: Parameters<WritePlan["execute"]>[0],
		archive: PrimaryRuntime["archive"],
	) => void;
};
type Resolve = (
	name: string,
	input: unknown,
	actor: ActionActor,
) => RegistryPlan;

function denied(): never {
	throw new ActionFailure(403, "Active owner or proposal key required");
}

/** The person whose proof was taken for this act, while they are still an active owner. */
export function owner(acting: ActingOwner) {
	return activeOwner(acting.userId);
}

function activeOwner(id: string | null) {
	if (!id) denied();
	const user = controlSqlite
		.prepare<[string], { id: string; role: string | null }>(
			'SELECT id,role FROM "user" WHERE id=? AND banned IS NOT 1',
		)
		.get(id);
	if (!user) denied();
	if (!canManageHub(user)) denied();
	const actor = sessionActor({ user });
	return actor;
}

// Re-read privileges in the journal claim. A key may have been revoked since submission.
function author(
	actor: ActionActor,
	userId: string | null,
	keyId?: string | null,
): Actor {
	if (actor !== "mcp") {
		// Filed by Ancharr itself, on a schedule. It speaks for no person and an owner decides.
		if (actor === "hub-ai" && userId === null) return hubAiActor();
		const principal = activeOwner(userId);
		if (actor === "ui") return principal;
		if (actor !== "hub-ai" || !userId) denied();
		return hubAiActor(userId);
	}
	if (!keyId) denied();
	if (isOAuthMcpIssuer(keyId)) {
		activeOwner(
			mcpProposer(controlSqlite, keyId, currentOrganization()) ?? null,
		);
		return agentKeyActor({ ok: true, keyId, scope: "propose", name: null });
	}
	const key = controlSqlite
		.prepare<
			[string],
			{
				referenceId: string;
				permissions: string;
				expiresAt: string | number | null;
				metadata?: string | null;
			}
		>("SELECT * FROM apikey WHERE id=? AND enabled=1")
		.get(keyId);
	if (
		!key ||
		keyOrganization(key.metadata) !== currentOrganization() ||
		(key.expiresAt !== null &&
			!(new Date(key.expiresAt).getTime() > Date.now()))
	)
		denied();
	activeOwner(key.referenceId);
	if (parseAgentKeyScope(JSON.parse(key.permissions)) !== "propose") denied();
	return agentKeyActor({ ok: true, keyId, scope: "propose", name: null });
}

function bind(ctx: PrimaryRuntime, principal: Actor, plan: RegistryPlan) {
	if (!plan.patch || !plan.verify)
		throw new ActionFailure(409, "Missing knowledge plan");
	const archive = mergeArchive(ctx.archive, plan.patch);
	// Bind the approval to the entries it writes. An unrelated change never invalidates it.
	const entries = changedEntries(ctx.archive, archive).map(
		({ entry, old }) => ({
			key: entry.key,
			base: old ? ctx.revisions.get(entry.key) : 0,
			target: sha(entry),
		}),
	);
	if (!entries.length) throw new ActionFailure(409, "No knowledge changes");
	return {
		plan: {
			...plan,
			current: {
				entries,
				author: principal.id,
				current: plan.current,
			},
		},
		archive,
		verify: plan.verify,
	};
}

type Job = ReturnType<typeof proposeAction>;
type Pending = Awaited<ReturnType<PrimaryRuntime["kb"]["pending"]>>[number];

function seal(job: Job, pending: Pending) {
	// Preserve all immutable journal fields, including issuer-bound revision and expiry.
	const { steps: _steps, result: _result, status: _status, ...intent } = job;
	return sha({ intent, pending });
}

function step(
	jobId: string,
	status: "unverified" | "pending" | "rejected",
	resourceId: string,
) {
	db.insert(jobSteps)
		.values({
			jobId,
			name: status === "rejected" ? "akb" : "akb.submit",
			status,
			resourceId,
			createdAt: new Date(),
		})
		.run();
}

// Never leave an approvable preview across the AKB await. Only an identical, unexpired
// submission can resume. A claimed review has later steps and must never run again.
function reserve(plan: RegistryPlan) {
	const { action, version, actor, target, input, current, issuer } = plan;
	const intent = sha({
		action,
		version,
		actor,
		target,
		input,
		current,
		issuer,
	});
	return db.transaction(
		() => {
			// A durable AKB receipt followed by a failed local transition is
			// reject-only. Never resume it or submit a second copy of the intent.
			const interrupted = sqlite
				.prepare(`
				SELECT 1 FROM jobs j JOIN job_steps s ON s.job_id=j.id
				WHERE j.status='unverified' AND s.name='akb.submit' AND s.status='unverified'
					AND s.resource_id=? AND (EXISTS (
						SELECT 1 FROM job_steps proof WHERE proof.job_id=j.id
						AND proof.name='akb.submit' AND proof.status='pending'
					) OR EXISTS (
						SELECT 1 FROM audit_log a WHERE a.target=j.id AND a.actor=j.actor
						AND a.action=j.action AND a.outcome='ok' AND a.detail<>''
					))`)
				.get(intent);
			if (interrupted)
				throw new ActionFailure(409, "Review the interrupted proposal first");
			const resumed = sqlite
				.prepare<[number, string], { id: string }>(`
			UPDATE jobs SET status='pending'
			WHERE status='unverified' AND expires_at>? AND id IN (
				SELECT s.job_id FROM job_steps s WHERE s.name='akb.submit' AND s.status='unverified'
				AND s.resource_id=? AND NOT EXISTS (
					SELECT 1 FROM job_steps newer WHERE newer.job_id=s.job_id AND newer.id>s.id
				)
			) RETURNING id`)
				.get(Date.now(), intent);
			const job = proposeAction(plan);
			if (resumed && resumed.id !== job.id)
				throw new ActionFailure(409, "Submission mismatch");
			sqlite
				.prepare(
					"UPDATE jobs SET status='unverified' WHERE id=? AND status='pending'",
				)
				.run(job.id);
			if (!resumed) step(job.id, "unverified", intent);
			return job;
		},
		{ behavior: "immediate" },
	);
}

/** File a proposal for this administrator. Filing changes nothing, so it needs no proof. */
export function proposePrimaryAction(
	prepare: () => RegistryPlan,
	/** null only for Ancharr's own scheduled work, never for a missing sign-in. */
	startedBy?: string | null,
) {
	const userId = startedBy === undefined ? auditUserId() : startedBy;
	return withPrimary(async (ctx) => {
		const plan = prepare();
		if (startedBy === undefined && plan.actor !== "mcp" && !userId) denied();
		if (plan.actor === "ui" && userId !== signedInUserId()) denied();
		const principal = author(plan.actor, userId, plan.issuer);
		const bound = bind(ctx, principal, plan);
		function receipt(job: Job, changeId?: string) {
			db.insert(auditLog)
				.values({
					actor: plan.actor,
					action: plan.action,
					target: job.id,
					outcome: "ok",
					userId,
					detail: changeId,
				})
				.run();
			return job;
		}
		if (principal.kind !== "agent")
			return db.transaction(() => receipt(proposeAction(bound.plan)), {
				behavior: "immediate",
			});
		const job = reserve(bound.plan);
		const submitted = await submitPrimary(ctx.kb, principal, {
			jobId: job.id,
			expected: ctx.expected,
			archive: bound.archive,
		});
		const pending = (await ctx.kb.pending(principal)).find(
			(item) => item.id === submitted.id,
		);
		if (!pending || pending.author !== principal.id)
			throw new ActionFailure(409, "Missing AKB submission");
		// Commit the exact author, job and pending operations before making the
		// preview approvable. An expired or interrupted flip can then be dismissed.
		db.transaction(
			() => {
				step(job.id, "pending", seal(job, pending));
				receipt(job, pending.id);
			},
			{ behavior: "immediate" },
		);
		if (
			!sqlite
				.prepare(
					"UPDATE jobs SET status='pending' WHERE id=? AND plan_hash=? AND status='unverified' AND expires_at>?",
				)
				.run(job.id, job.planHash, Date.now()).changes
		)
			throw new ActionFailure(409, "Submission expired");
		return job;
	});
}

function proposed(id: string, actor: ActionActor, name: string) {
	const link = sqlite
		.prepare<
			[string, string, string],
			{
				userId: string | null;
				keyId: string | null;
				changeId: string | null;
			}
		>(`SELECT a.user_id AS userId, j.agent_key_id AS keyId, a.detail AS changeId
		FROM jobs j JOIN audit_log a ON a.target=j.id
		WHERE j.id=? AND a.actor=? AND a.action=? AND a.outcome='ok'
		ORDER BY a.id LIMIT 1`)
		.get(id, actor, name);
	if (!link || (actor !== "ui" && !link.changeId))
		throw new ActionFailure(409, "Missing proposal");
	return {
		changeId: link.changeId,
		principal: author(actor, link.userId, link.keyId),
	};
}

// A stale plan cannot be rebuilt from today's inventory. Only its exact, sealed
// pending change may be dismissed. Never reopen the journal or publish here.
async function dismissSealed(
	ctx: PrimaryRuntime,
	id: string,
	planHash: string,
	reviewer: Actor,
	changes: readonly Pending[],
) {
	const job = listJobs().find((j) => j.id === id && j.planHash === planHash);
	const refused = new ActionFailure(409, "No verifiable abandoned proposal");
	if (!job || !["stale", "expired", "unverified"].includes(job.status))
		throw refused;
	// An unverified application or lost publication receipt is never a submission.
	const interrupted = job.status === "unverified";
	if (
		interrupted &&
		(job.result !== null ||
			job.steps.some((s) => s.name !== "preview" && s.name !== "akb.submit"))
	)
		throw refused;
	const link = proposed(id, job.actor, job.action);
	const pending = changes.find((item) => item.id === link.changeId);
	// The knowledge file is from before this proposal, so there is nothing left to refuse in it.
	const lost =
		!interrupted &&
		!pending &&
		!(
			await readStore(ctx.kb, "SELECT 1 FROM akb_changeset WHERE id=?", [
				link.changeId,
			])
		).length;
	if (lost) return settleDismissed(job, planHash, refused);
	if (
		!pending ||
		pending.author !== link.principal.id ||
		pending.reason !== `Ancharr knowledge job ${id}` ||
		!job.steps.some(
			(s) =>
				(!interrupted || s === job.steps.at(-1)) &&
				s.name === "akb.submit" &&
				s.status === "pending" &&
				s.resourceId === seal(job, pending),
		)
	)
		throw refused;
	const result = await ctx.kb.review(reviewer, pending.id, "reject");
	if (result.status !== "rejected") throw refused;
	return settleDismissed(job, planHash, refused, pending.id);
}

function settleDismissed(
	{ id, status }: Pick<Job, "id" | "status">,
	planHash: string,
	refused: ActionFailure,
	changeId = "",
) {
	return db.transaction(
		() => {
			const settled = sqlite
				.prepare(`UPDATE jobs SET status='failed', result_json=?
				WHERE id=? AND status=? AND plan_hash=?`)
				.run(JSON.stringify({ rejected: true }), id, status, planHash);
			if (!settled.changes) throw refused;
			step(id, "rejected", changeId);
			auditAction("ui", "actions.reject", "ok", id);
			const receipt = listJobs().find((j) => j.id === id);
			if (!receipt) throw refused;
			return receipt;
		},
		{ behavior: "immediate" },
	);
}

/** Claim the existing journal approval before any human publish or review. Running jobs never retry. */
export function decidePrimaryAction(
	id: string,
	planHash: string,
	decision: "approve" | "reject",
	resolve: Resolve,
	acting: ActingOwner,
) {
	return withPrimary(async (ctx) => {
		const reviewer = owner(acting);
		const waiting = await ctx.kb.pending(reviewer);
		let bound: ReturnType<typeof bind> | undefined;
		let link: ReturnType<typeof proposed> | undefined;
		let claim: ReturnType<typeof claimAction>;
		try {
			claim = claimAction(id, planHash, (name, input, actor) => {
				try {
					link = proposed(id, actor, name);
					// The knowledge file may be from before this proposal, or have settled it since.
					if (
						link.changeId &&
						!waiting.some((change) => change.id === link?.changeId)
					)
						throw new Error();
					bound = bind(ctx, link.principal, resolve(name, input, actor));
					return bound.plan;
				} catch {
					throw new ActionFailure(409, "Proposal changed or unavailable");
				}
			});
		} catch (error) {
			if (
				decision === "reject" &&
				error instanceof ActionFailure &&
				error.status === 409
			)
				return dismissSealed(ctx, id, planHash, reviewer, waiting);
			throw error;
		}
		if ("replay" in claim) {
			if (decision === "reject")
				throw new ActionFailure(409, "Already published");
			return claim.replay;
		}
		const resourceId = claim.claimed.target;
		try {
			if (!bound || !link) throw new Error();
			const change = {
				jobId: id,
				expected: ctx.expected,
				archive: bound.archive,
			};
			let sequence: number | null = null;
			if (link.changeId) {
				const result = await reviewPrimary(ctx.kb, reviewer, {
					...change,
					authorId: link.principal.id,
					changeId: link.changeId,
					decision,
				});
				recordRunningStep(id, "akb", result.status, link.changeId);
				sequence = result.seq;
			} else if (decision === "approve") {
				const result = await submitPrimary(ctx.kb, reviewer, change);
				recordRunningStep(id, "akb", result.status, result.id);
				sequence = result.seq;
			}
			if (decision === "reject")
				return settleAction(id, {
					status: "failed",
					applied: "rejected",
					resourceId,
					result: { rejected: true },
				});
			// Both verifiers see the same export, without depending on a cache refresh.
			const { snapshot, archive } = await readPrimaryProjection(
				ctx.kb,
				reviewer,
			);
			if (sequence === null || sequence !== (await ctx.kb.head()))
				throw new Error();
			recordRunningStep(id, "akb.sequence", "published", String(sequence));
			let saved: { resourceId: string; result: unknown } | undefined;
			bound.verify(
				snapshot,
				(resourceId, result) => {
					saved = { resourceId, result };
				},
				archive,
			);
			if (!saved) throw new Error();
			return settleAction(id, {
				status: "succeeded",
				applied: "accepted",
				...saved,
			});
		} catch {
			// A lost commit response must never trigger a second publication.
			return settleAction(id, {
				status: "unverified",
				applied: "unknown",
				resourceId,
				result: null,
			});
		}
	});
}

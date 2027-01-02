import { z } from "zod";
import { sqlite } from "#/db";

import { setDownloadControlAccess } from "#/lib/adapters/download-control.server";
import {
	readOverseerrProgress,
	setOverseerrReviewAccess,
} from "#/lib/adapters/overseerr-review.server";
import { setSceneAccess } from "#/lib/adapters/scene-control.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import type { AuthSession } from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import { AGENT_CHANGE_ACTION } from "#/lib/kb/akb/agent-lane.server";
import { ensureKnowledgeBaseLoaded } from "#/lib/kb/engine.server";
import type { ActionDeps } from "#/lib/mcp/action";
import { canUndo, ownerNeeds, undoChange } from "#/lib/mcp/hub-actions.server";
import {
	actionRegistry,
	approveProposal,
	inForceNow,
	invokeAction,
	rejectProposal,
	submitOwnerForm,
} from "#/lib/mcp/tools";
import { proveOwner } from "#/lib/owner-proof.server";
import { limitActionRequest } from "#/lib/rate-limit.server";
import {
	DOCKER_RESTART_ACTION,
	dockerRestartAvailable,
	proposeDockerRestart,
} from "./docker-restart.server";
import {
	ActionFailure,
	listJobs,
	proposalVisibleToOwner,
} from "./journal.server";
import {
	PRIVATE_ROUTE_ACTION,
	previewPrivateRoute,
	proposePrivateRoute,
	suggestPrivateRoute,
} from "./private-route.server";
import {
	previewTailscaleTag,
	proposeTailscaleTag,
	receiptForForm,
	TAILSCALE_TAG_ACTION,
	tailscaleTagConfirmSchema,
	tailscaleTaggingAvailable,
	tailscaleTaggingEnabled,
} from "./tailscale-tag.server";

const planHash = z.string().regex(/^[0-9a-f]{64}$/);
const command = z.union([
	z.strictObject({ action: z.string().min(1).max(128), input: z.unknown() }),
	z.strictObject({
		approve: z.uuid(),
		planHash,
		// The secure card: a key goes from here to the sealed store and nowhere else.
		credential: z
			.strictObject({
				identity: z.string().trim().min(1).max(256).optional(),
				token: z.string().min(1).max(4096),
			})
			.optional(),
		confirm: tailscaleTagConfirmSchema.optional(),
		pin: z
			.strictObject({
				grant: z.string().min(1).max(128),
				requestId: z.uuid(),
			})
			.optional(),
	}),
	z.strictObject({ reject: z.uuid(), planHash }),
	// The answers to a form the assistant asked for, with the notes its conversation rested on.
	z.strictObject({
		form: z.strictObject({
			action: z.string().min(1).max(128),
			input: z.unknown(),
			notes: z.unknown().optional(),
		}),
	}),
	z.strictObject({ undo: z.uuid() }),
	z.strictObject({
		reviewAccess: z.strictObject({
			providerId: z.string().trim().min(1).max(128),
			enabled: z.boolean(),
		}),
	}),
	z.strictObject({
		downloadAccess: z.strictObject({
			providerId: z.string().trim().min(1).max(128),
			enabled: z.boolean(),
		}),
	}),
	z.strictObject({
		sceneAccess: z.strictObject({
			providerId: z.string().trim().min(1).max(128),
			enabled: z.boolean(),
		}),
	}),
	z.strictObject({ requestProgress: z.uuid() }),
	z.strictObject({ routePreview: z.unknown() }),
	z.strictObject({ routeSuggestion: z.unknown() }),
	z.strictObject({ tailscaleTagPreview: z.unknown() }),
]);
const headers = { "Cache-Control": "no-store" };

function failure(status: number, error: string) {
	return Response.json({ error }, { status, headers });
}

// A preview interrupted before AKB submission has no review
// link. Keep the internal change ID on the server and recheck it at decision time.
// Another administrator's per-user proposal is left out, so it reads as an unknown ID.
function rejectionTargets() {
	const ids = new Set<string>();
	const allowed = new Set(
		actionRegistry
			.filter(
				(a) =>
					a.capability === "kb.propose" &&
					a.risk === "write" &&
					(!a.uiOnly || a.name === AGENT_CHANGE_ACTION),
			)
			.map((a) => a.name),
	);
	const pending = sqlite
		.prepare<[], { id: string; action: string }>(
			`SELECT j.id,j.action FROM jobs j JOIN audit_log a ON a.target=j.id AND a.action=j.action AND a.actor=j.actor
		WHERE j.actor IN ('hub-ai','mcp') AND a.outcome='ok' AND a.detail<>''
		AND (j.status='pending' OR (j.status IN ('stale','expired','unverified') AND EXISTS (
			SELECT 1 FROM job_steps s WHERE s.job_id=j.id AND s.name='akb.submit'
			AND s.status='pending' AND length(s.resource_id)=64
			AND (j.status<>'unverified' OR (j.result_json IS NULL AND NOT EXISTS (
				SELECT 1 FROM job_steps other WHERE other.job_id=j.id
				AND (other.id>s.id OR other.name NOT IN ('preview','akb.submit'))
			)))
		)))`,
		)
		.all();
	for (const job of pending)
		if (allowed.has(job.action) && proposalVisibleToOwner(job)) ids.add(job.id);
	// Every other agent proposal the owner reviews can be declined while it waits.
	const reviewable = new Set(
		actionRegistry
			.filter(
				(a) => a.capability !== "kb.propose" && a.risk === "write" && !a.uiOnly,
			)
			.map((a) => a.name),
	);
	for (const job of sqlite
		.prepare<[number], { id: string; action: string }>(
			"SELECT id, action FROM jobs WHERE actor IN ('hub-ai','mcp') AND status = 'pending' AND expires_at > ?",
		)
		.all(Date.now()))
		if (reviewable.has(job.action) && proposalVisibleToOwner(job))
			ids.add(job.id);
	return ids;
}

/** Admin-only discovery, preview and approval surface. */
export async function handleActionRequest(
	request: Request,
	deps?: ActionDeps,
): Promise<Response> {
	const viewer = await authorize(request, "admin");
	if (viewer instanceof Response) return viewer;
	if (request.method !== "GET") {
		const limited = limitActionRequest(viewer.user.id);
		if (limited) return limited;
	}
	return runAsSignedInUser(viewer, () => respond(request, viewer, deps));
}

async function respond(
	request: Request,
	viewer: AuthSession,
	deps?: ActionDeps,
): Promise<Response> {
	try {
		if (request.method === "GET") {
			const tagging = tailscaleTaggingEnabled();
			const restart = dockerRestartAvailable();
			const jobs = listJobs().filter(proposalVisibleToOwner);
			// After a start nothing is loaded yet. Without it a card says what it could not read.
			if (jobs.some(({ status }) => status === "pending"))
				await ensureKnowledgeBaseLoaded().catch(() => undefined);
			const rejectable = rejectionTargets();
			const actions = actionRegistry
				.filter(
					({ name }) =>
						(tagging || name !== TAILSCALE_TAG_ACTION) &&
						(restart || name !== DOCKER_RESTART_ACTION),
				)
				.map(
					({
						name,
						version,
						risk,
						capability,
						description,
						input,
						output,
						uiOnly,
						hubOnly,
					}) => ({
						name,
						version,
						risk,
						capability,
						description,
						inputSchema: z.toJSONSchema(input, { io: "input" }),
						outputSchema: z.toJSONSchema(output),
						uiOnly: uiOnly === true,
						hubOnly: hubOnly === true,
					}),
				);
			return Response.json(
				{
					actions,
					jobs: await Promise.all(
						jobs.map(async (job) => {
							const notes = job.steps.filter(({ name }) => name === "notes");
							return {
								...job,
								...(rejectable.has(job.id) && { canReject: true }),
								// What approving would replace, so the card shows the old value beside the new.
								...(job.status === "pending" && (await inForceNow(job))),
								needs: ownerNeeds(job),
								canUndo: canUndo(job),
								notes: notes.map(({ resourceId }) => resourceId).join(", "),
								// The page named these with a form; the hub did not see them read.
								...(notes.some(({ status }) => status === "form") && {
									notesFrom: "form" as const,
								}),
							};
						}),
					),
					tailscaleTagging: { available: tailscaleTaggingAvailable() },
				},
				{ headers },
			);
		}
		if (request.method !== "POST") return failure(405, "Method not allowed");
		const parsed = command.safeParse(await readJson(request, 256 * 1024));
		if (!parsed.success) return failure(400, "Invalid action request");
		const data = parsed.data;
		if ("reject" in data) {
			if (!rejectionTargets().has(data.reject))
				return failure(409, "No pending proposal");
			const job = await rejectProposal(
				data.reject,
				data.planHash,
				proveOwner(viewer, "approve"),
			);
			return Response.json({ job }, { headers });
		}
		if ("form" in data)
			return Response.json(
				await submitOwnerForm(
					data.form.action,
					data.form.input,
					data.form.notes,
				),
				{ headers },
			);
		if ("undo" in data)
			return Response.json(
				{ job: await undoChange(data.undo, proveOwner(viewer, "undo")) },
				{ headers },
			);
		if ("reviewAccess" in data)
			return Response.json(
				setOverseerrReviewAccess(
					data.reviewAccess.providerId,
					data.reviewAccess.enabled,
					viewer.user.id,
				),
				{ headers },
			);
		if ("downloadAccess" in data)
			return Response.json(
				setDownloadControlAccess(
					data.downloadAccess.providerId,
					data.downloadAccess.enabled,
					viewer.user.id,
				),
				{ headers },
			);
		if ("sceneAccess" in data)
			return Response.json(
				setSceneAccess(
					data.sceneAccess.providerId,
					data.sceneAccess.enabled,
					viewer.user.id,
				),
				{ headers },
			);
		if ("requestProgress" in data)
			return Response.json(
				{ progress: await readOverseerrProgress(data.requestProgress, deps) },
				{ headers },
			);
		if ("routePreview" in data)
			return Response.json(await previewPrivateRoute(data.routePreview, deps), {
				headers,
			});
		if ("routeSuggestion" in data)
			return Response.json(
				{ suggestion: await suggestPrivateRoute(data.routeSuggestion, deps) },
				{ headers },
			);
		if ("tailscaleTagPreview" in data)
			return Response.json(
				await previewTailscaleTag(data.tailscaleTagPreview, deps),
				{ headers },
			);
		const result =
			"approve" in data
				? {
						job: await approveProposal(
							data.approve,
							data.planHash,
							proveOwner(viewer, "approve"),
							deps,
							{
								session: viewer,
								credential: data.credential,
								confirm: data.confirm,
								pin: data.pin,
							},
						),
					}
				: data.action === PRIVATE_ROUTE_ACTION
					? await proposePrivateRoute(data.input, "ui", deps)
					: data.action === TAILSCALE_TAG_ACTION
						? await proposeTailscaleTag(data.input, "ui", deps)
						: data.action === DOCKER_RESTART_ACTION
							? await proposeDockerRestart(data.input, "ui", deps)
							: await invokeAction(data.action, data.input, "ui");
		return Response.json(
			"job" in result && result.job
				? { ...result, job: receiptForForm(result.job) }
				: result,
			{ headers },
		);
	} catch (error) {
		if (error instanceof Response) return error;
		if (error instanceof ActionFailure)
			return failure(error.status, error.message);
		return failure(500, "Action unavailable");
	}
}

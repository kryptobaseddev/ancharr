import { z } from "zod";

import {
	type OverseerrReviewDeps,
	setOverseerrReviewAccess,
} from "#/lib/adapters/overseerr-review.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import type { AuthSession } from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import { actionRegistry, approveProposal, invokeAction } from "#/lib/mcp/tools";
import { limitActionRequest } from "#/lib/rate-limit.server";
import { ActionFailure, listJobs } from "./journal.server";
import {
	PRIVATE_ROUTE_ACTION,
	type PrivateRouteDeps,
	previewPrivateRoute,
	proposePrivateRoute,
} from "./private-route.server";
import {
	previewTailscaleTag,
	proposeTailscaleTag,
	TAILSCALE_TAG_ACTION,
	type TailscaleTagDeps,
	tailscaleTaggingAvailable,
	tailscaleTaggingEnabled,
} from "./tailscale-tag.server";

const command = z.union([
	z.strictObject({ action: z.string().min(1).max(128), input: z.unknown() }),
	z.strictObject({
		approve: z.uuid(),
		planHash: z.string().regex(/^[0-9a-f]{64}$/),
	}),
	z.strictObject({
		reviewAccess: z.strictObject({
			providerId: z.string().trim().min(1).max(128),
			enabled: z.boolean(),
		}),
	}),
	z.strictObject({ routePreview: z.unknown() }),
	z.strictObject({ tailscaleTagPreview: z.unknown() }),
]);
const headers = { "Cache-Control": "no-store" };

function failure(status: number, error: string) {
	return Response.json({ error }, { status, headers });
}

/** Admin-only discovery, preview and approval surface. */
export async function handleActionRequest(
	request: Request,
	deps?: OverseerrReviewDeps & PrivateRouteDeps & TailscaleTagDeps,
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
	deps?: OverseerrReviewDeps & PrivateRouteDeps & TailscaleTagDeps,
): Promise<Response> {
	try {
		if (request.method === "GET") {
			const tagging = tailscaleTaggingEnabled();
			const actions = actionRegistry
				.filter(({ name }) => tagging || name !== TAILSCALE_TAG_ACTION)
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
					}) => ({
						name,
						version,
						risk,
						capability,
						description,
						inputSchema: z.toJSONSchema(input, { io: "input" }),
						outputSchema: z.toJSONSchema(output),
						uiOnly: uiOnly === true,
					}),
				);
			return Response.json(
				{
					actions,
					jobs: listJobs(),
					tailscaleTagging: { available: tailscaleTaggingAvailable() },
				},
				{ headers },
			);
		}
		if (request.method !== "POST") return failure(405, "Method not allowed");
		const parsed = command.safeParse(await readJson(request, 256 * 1024));
		if (!parsed.success) return failure(400, "Invalid action request");
		const data = parsed.data;
		if ("reviewAccess" in data)
			return Response.json(
				setOverseerrReviewAccess(
					data.reviewAccess.providerId,
					data.reviewAccess.enabled,
					viewer.user.id,
				),
				{ headers },
			);
		if ("routePreview" in data)
			return Response.json(await previewPrivateRoute(data.routePreview, deps), {
				headers,
			});
		if ("tailscaleTagPreview" in data)
			return Response.json(
				await previewTailscaleTag(data.tailscaleTagPreview, deps),
				{ headers },
			);
		const result =
			"approve" in data
				? { job: await approveProposal(data.approve, data.planHash, deps) }
				: data.action === PRIVATE_ROUTE_ACTION
					? await proposePrivateRoute(data.input, "ui", deps)
					: data.action === TAILSCALE_TAG_ACTION
						? await proposeTailscaleTag(data.input, "ui", deps)
						: await invokeAction(data.action, data.input, "ui");
		return Response.json(result, { headers });
	} catch (error) {
		if (error instanceof Response) return error;
		if (error instanceof ActionFailure)
			return failure(error.status, error.message);
		return failure(500, "Action unavailable");
	}
}

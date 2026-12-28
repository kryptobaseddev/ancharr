import { authorize } from "#/lib/auth.server";
import { readJson } from "#/lib/json.server";
import { isServerAdmin } from "#/lib/organization.server";
import {
	readWizard,
	updateWizard,
	wizardUpdateSchema,
} from "#/lib/setup-wizard.server";

const headers = { "Cache-Control": "no-store" };

/**
 * Admin-only. GET returns the hub-wide flag and the caller's own goals and
 * outcome; POST accepts any subset of { enabled, goals, outcome }.
 */
export async function handleWizard(request: Request) {
	const actor = await authorize(request, "admin");
	if (actor instanceof Response) return actor;
	if (request.method === "POST") {
		const body = await readJson(request, 1024).catch(() => null);
		const parsed = wizardUpdateSchema.safeParse(body);
		if (!parsed.success)
			return Response.json(
				{ error: "Expected a wizard setting" },
				{ status: 400, headers },
			);
		// Whether the guide exists at all is for the whole server. Everyone has their own progress.
		const { enabled, ...own } = parsed.data;
		const update = isServerAdmin(actor.user)
			? parsed.data
			: { ...(enabled && { outcome: null }), ...own };
		return Response.json(updateWizard(actor.user.id, update), { headers });
	}
	return Response.json(readWizard(actor.user.id), { headers });
}

import { authorize } from "#/lib/auth.server";
import {
	organizationSnapshot,
	sessionOrganization,
} from "#/lib/organization.server";

/**
 * What the Organization page shows. Changes go through Better Auth's own endpoints. Its reads would
 * hide a team from an owner who is not in it, and invitations from an unverified address.
 */
export async function handleOrganizationRequest(
	request: Request,
): Promise<Response> {
	const session = await authorize(request, "account");
	if (session instanceof Response) return session;
	return Response.json(
		organizationSnapshot(
			session.user,
			sessionOrganization(session.user, session.session.activeOrganizationId),
		),
		{ headers: { "Cache-Control": "no-store" } },
	);
}

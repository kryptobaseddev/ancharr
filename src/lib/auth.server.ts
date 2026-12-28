import {
	openedOrganization,
	openOrganization,
} from "#/lib/audit-context.server";
import { type AuthSession, auth, authReady } from "#/lib/better-auth.server";
import { isServerAdmin, sessionOrganization } from "#/lib/organization.server";

const headers = { "Cache-Control": "no-store" };

function deny(status: 401 | 403 | 409, error: string): Response {
	return Response.json({ ok: false, error }, { status, headers });
}

/** Every session authorize() returned for an administrator, with the request it came from. */
const admins = new WeakMap<object, Request>();

/** Whether authorize() returned this very object for an administrator's request. */
export function isAuthorizedAdmin(session: object): boolean {
	return admins.has(session);
}

/**
 * Authorize a request from its verified cookie session only. Machine credentials are refused
 * even beside a valid cookie, since agents belong on /mcp. Writes also need a trusted Origin,
 * because cookies alone ride along on cross-site form posts. A pinned browser tab's organization
 * writes also need the verified session to still have that same organization open.
 *
 * "member" and "admin" are about the organization the session works in: its hub to view, or to
 * manage. Run the work with runAsSignedInUser, which opens that organization's data. "server" is
 * for sign-in and proxy settings, which no organization owns, and "account" for what a person may
 * see about themselves.
 */
export async function authorize(
	request: Request,
	need: "account" | "member" | "admin" | "server",
): Promise<AuthSession | Response> {
	if (request.headers.has("authorization") || request.headers.has("x-api-key"))
		return deny(401, "User session required");
	await authReady;
	if (!["GET", "HEAD"].includes(request.method)) {
		const origin = request.headers.get("origin");
		const context = await auth.$context;
		if (!origin || !context.isTrustedOrigin(origin))
			return deny(403, "Cross-site request refused");
	}
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session) return deny(401, "Sign in required");
	if (session.user.isAnonymous)
		return deny(403, "Guest sessions only access the sample dashboard");
	if (session.user.banned) return deny(403, "Account disabled");
	if (need === "account") return session;
	if (need === "server")
		return isServerAdmin(session.user)
			? session
			: deny(403, "Admin role required");
	const expected = request.headers.get("X-Ancharr-Expected-Organization");
	const activeOrganization = session.session.activeOrganizationId;
	if (
		!["GET", "HEAD"].includes(request.method) &&
		activeOrganization &&
		expected !== activeOrganization
	)
		return deny(
			409,
			"Another organization is open now, or Ancharr was updated. Reload this page before you change anything.",
		);
	const organization = sessionOrganization(
		session.user,
		session.session.activeOrganizationId,
	);
	if (!organization)
		return deny(403, "You have no access to this organization. Open another.");
	if (need === "admin" && !organization.canManage)
		return deny(403, "Admin role required");
	openedOrganization(session, organization.id);
	if (need === "admin") admins.set(session, request);
	return session;
}

/**
 * Ask again, from the same request, whether this administrator is still signed in with this session,
 * still manages the hub and still has the same organization open. False for any session object that
 * authorize() did not return for an administrator.
 */
export async function isStillAdmin(session: object): Promise<boolean> {
	const request = admins.get(session);
	if (!request) return false;
	const before = session as AuthSession;
	const now = await authorize(request, "admin").catch(() => null);
	return (
		now !== null &&
		!(now instanceof Response) &&
		now.user.id === before.user.id &&
		now.session.id === before.session.id &&
		openOrganization(now) === openOrganization(session)
	);
}

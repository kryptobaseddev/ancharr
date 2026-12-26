import {
	type AuthSession,
	auth,
	authReady,
	OWNER_ROLE,
} from "#/lib/better-auth.server";

const headers = { "Cache-Control": "no-store" };

function deny(status: 401 | 403, error: string): Response {
	return Response.json({ ok: false, error }, { status, headers });
}

/** True when the admin plugin's comma-separated role list includes the owner role. */
export function isAdmin(user: { role?: string | null }): boolean {
	return (user.role ?? "")
		.split(",")
		.some((role) => role.trim() === OWNER_ROLE);
}

const admins = new WeakSet<object>();

/** Whether authorize() returned this very object for an administrator's request. */
export function isAuthorizedAdmin(session: object): boolean {
	return admins.has(session);
}

/**
 * Authorize a request from its verified cookie session only. Machine credentials are refused
 * even beside a valid cookie, since agents belong on /mcp. Writes also need a trusted Origin,
 * because cookies alone ride along on cross-site form posts.
 */
export async function authorize(
	request: Request,
	need: "member" | "admin",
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
	if (need === "admin" && !isAdmin(session.user))
		return deny(403, "Admin role required");
	if (need === "admin") admins.add(session);
	return session;
}

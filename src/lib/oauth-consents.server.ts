import { z } from "zod";
import { controlSqlite as sqlite } from "#/db";
import { auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { oauthProviderConfig } from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import {
	listUserOAuthConsents,
	revokeUserClientGrant,
} from "#/lib/oauth-grants.server";

const noStore = { "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: noStore });

const revokeSchema = z
	.strictObject({
		client_id: z.string().min(1).max(200).optional(),
		consent_id: z.string().min(1).max(200).optional(),
	})
	.refine((value) => Boolean(value.client_id || value.consent_id));

/** Cookie-only account consent reads and audited connected-app revocation. */
export async function handleOAuthConsents(request: Request): Promise<Response> {
	if (!oauthProviderConfig.enabled) return json({ error: "Not found" }, 404);
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin")
		return json({ error: "Cross-origin request rejected" }, 403);
	const session = await authorize(request, "account");
	if (session instanceof Response) return session;
	if (session.session.impersonatedBy)
		return json(
			{ error: "Impersonated sessions cannot manage connected applications" },
			403,
		);
	return runAsSignedInUser(session, async () => {
		if (request.method === "GET")
			return json({ consents: listUserOAuthConsents(sqlite, session.user.id) });
		if (request.method !== "DELETE")
			return json({ error: "Method not allowed" }, 405);
		const parsed = revokeSchema.safeParse(await readJson(request, 4096));
		if (!parsed.success) return json({ error: "Name the connected app" }, 400);
		let clientId = parsed.data.client_id;
		if (parsed.data.consent_id) {
			const consent = sqlite
				.prepare(
					"SELECT clientId FROM oauthConsent WHERE id = ? AND userId = ?",
				)
				.get(parsed.data.consent_id, session.user.id) as
				| { clientId: string }
				| undefined;
			if (!consent || (clientId && clientId !== consent.clientId))
				return json({ error: "Connected app not found" }, 404);
			clientId = consent.clientId;
		}
		if (!clientId || !revokeUserClientGrant(sqlite, session.user.id, clientId))
			return json({ error: "Connected app not found" }, 404);
		auditAction("ui", "oauth_consent.revoke", "ok", clientId);
		return json({ client_id: clientId, status: "revoked" });
	});
}

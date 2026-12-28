import { randomBytes } from "node:crypto";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { authorize } from "#/lib/auth.server";
import {
	type AuthSession,
	auth,
	authOrigin,
	authReady,
	oauthProviderConfig,
	serverAuthSecretForSealing,
} from "#/lib/better-auth.server";
import { redirectSource } from "#/lib/oauth-provider-policy.server";

const style = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 16px; background: #0b0f14; color: #e8edf2; font: 16px/1.5 system-ui, sans-serif; }
main { width: min(440px, 100%); min-width: 0; padding: 24px; border: 1px solid #2a3440; border-radius: 16px; background: #121820; overflow-wrap: anywhere; }
h1 { margin: 0 0 12px; font-size: 22px; line-height: 1.3; }
h2 { margin: 16px 0 4px; font-size: 15px; }
p, ul { margin: 0 0 12px; }
ul { padding-left: 20px; }
.note { color: #a9b5c1; font-size: 14px; }
form { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 20px; }
button { flex: 1 1 140px; min-height: 48px; border: 1px solid #4a5867; border-radius: 10px; background: transparent; color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
button[value="true"] { background: #e8edf2; color: #0b0f14; }
button:focus-visible { outline: 3px solid #6bb3ff; outline-offset: 2px; }
`;

/**
 * Chrome applies form-action to the redirect that answers a form, so the client's own redirect
 * target has to be named beside 'self'. Nothing else is allowed.
 */
function html(body: string, status = 200, redirectTo?: string): Response {
	const nonce = randomBytes(16).toString("base64");
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ancharr authorization</title><style nonce="${nonce}">${style}</style></head><body><main>${body}</main></body></html>`,
		{
			status,
			headers: {
				"Cache-Control": "no-store",
				"Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'${redirectTo ? ` ${redirectTo}` : ""}; base-uri 'none'; frame-ancestors 'none'`,
				"Content-Type": "text/html; charset=utf-8",
				"X-Content-Type-Options": "nosniff",
			},
		},
	);
}

const problem = (title: string, status: number, detail = "") =>
	html(
		`<h1>${title}</h1>${detail && `<p>${detail}</p>`}<p class="note">Go back to the application and start again.</p>`,
		status,
	);

function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) =>
			({
				"&": "&amp;",
				"<": "&lt;",
				">": "&gt;",
				'"': "&quot;",
				"'": "&#39;",
			})[character] ?? character,
	);
}

const scopeText: Record<string, string> = {
	openid: "Confirm who you are",
	profile: "See your name and picture",
	email: "See your email address",
	offline_access: "Keep this access while you are away, until it is revoked",
};

const supportedUserinfoClaims = new Set([
	"name",
	"picture",
	"given_name",
	"family_name",
	"email",
	"email_verified",
]);

/** UserInfo claims named by the OpenID Connect claims parameter, beyond the scopes. */
function requestedClaims(raw: string | null): string[] {
	if (!raw) return [];
	try {
		const { userinfo } = JSON.parse(raw) as { userinfo?: unknown };
		return userinfo && typeof userinfo === "object" && !Array.isArray(userinfo)
			? Object.keys(userinfo).filter((claim) =>
					supportedUserinfoClaims.has(claim),
				)
			: [];
	} catch {
		return [];
	}
}

const items = (values: string[]) =>
	`<ul>${values.map((value) => `<li>${escapeHtml(value)}</li>`).join("")}</ul>`;

/** The person who may decide: a real, signed-in account acting for itself. */
async function consentingUser(
	request: Request,
): Promise<AuthSession | Response> {
	// This is about the person's own account, whichever organization is open.
	const session = await authorize(request, "account");
	if (session instanceof Response) {
		const { error } = (await session.json()) as { error: string };
		return problem("Authorization refused", session.status, escapeHtml(error));
	}
	if (session.session.impersonatedBy)
		return problem(
			"Authorization refused",
			403,
			"An administrator viewing another account cannot connect applications to it.",
		);
	return session;
}

/** Display the signed authorization request to its signed-in user. */
export async function handleOAuthConsentPage(
	request: Request,
): Promise<Response> {
	if (!oauthProviderConfig.enabled) return problem("Not found", 404);
	await authReady;
	const parameters = new URL(request.url).searchParams;
	const oauthQuery = parameters.toString();
	const clientId = parameters.get("client_id");
	const redirectUri = parameters.get("redirect_uri");
	const target = redirectUri && redirectSource(redirectUri);
	if (
		!clientId ||
		!target ||
		!(await verifyOAuthQueryParams(oauthQuery, serverAuthSecretForSealing()))
	)
		return problem("Invalid or expired authorization request", 400);
	const session = await consentingUser(request);
	if (session instanceof Response) return session;
	try {
		const client = await auth.api.getOAuthClientPublic({
			headers: request.headers,
			query: { client_id: clientId },
		});
		const url = new URL(redirectUri);
		// A private-use scheme has no host that says who receives the answer.
		const destination = /^https?:$/.test(url.protocol) ? url.host : redirectUri;
		const scopes = (parameters.get("scope") ?? "").split(" ").filter(Boolean);
		const claims = requestedClaims(parameters.get("claims"));
		return html(
			`<h1>Allow “${escapeHtml(client.client_name || clientId)}” to use your Ancharr account?</h1><p class="note">The application chose this name itself. Check the address below.</p><h2>You will be sent to</h2><p><strong>${escapeHtml(destination)}</strong></p><h2>It asks to</h2>${items(scopes.map((scope) => scopeText[scope] ?? scope))}${claims.length ? `<h2>It also asks for these details</h2>${items(claims)}` : ""}<p class="note">Signed in as ${escapeHtml(session.user.email)}</p><form method="post" action="/oauth/consent"><input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}"><button type="submit" name="accept" value="false">Deny</button><button type="submit" name="accept" value="true">Allow</button></form>`,
			200,
			target,
		);
	} catch (error) {
		if (error instanceof APIError && error.statusCode === 404)
			return problem("Unknown application", 404);
		throw error;
	}
}

/** Accept or deny the signed request through Better Auth, then follow its validated redirect. */
export async function handleOAuthConsentSubmit(
	request: Request,
): Promise<Response> {
	if (!oauthProviderConfig.enabled) return problem("Not found", 404);
	await authReady;
	const session = await consentingUser(request);
	if (session instanceof Response) return session;
	const form = await request.formData().catch(() => undefined);
	if (!form) return problem("Invalid or expired authorization request", 400);
	const oauthQuery = form.get("oauth_query");
	const accept = form.get("accept");
	if (
		typeof oauthQuery !== "string" ||
		(accept !== "true" && accept !== "false") ||
		!(await verifyOAuthQueryParams(oauthQuery, serverAuthSecretForSealing()))
	)
		return problem("Invalid or expired authorization request", 400);
	try {
		const result = await auth.api.oauth2Consent({
			headers: request.headers,
			body: { accept: accept === "true", oauth_query: oauthQuery },
		});
		return new Response(null, {
			status: 303,
			headers: {
				Location: new URL(result.url, authOrigin).href,
				"Cache-Control": "no-store",
			},
		});
	} catch (error) {
		if (error instanceof APIError)
			return problem("Authorization refused", error.statusCode);
		throw error;
	}
}

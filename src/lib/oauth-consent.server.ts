import { randomBytes } from "node:crypto";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { controlSqlite as sqlite } from "#/db";
import { authorize } from "#/lib/auth.server";
import {
	type AuthSession,
	auth,
	authOrigin,
	authReady,
	oauthProviderConfig,
	serverAuthSecretForSealing,
} from "#/lib/better-auth.server";
import { bindMcpGrant } from "#/lib/oauth-grants.server";
import {
	ancharrMcpResource,
	mcpProposeScope,
	mcpReadScope,
	redirectSource,
} from "#/lib/oauth-provider-policy.server";
import { sessionOrganization } from "#/lib/organization.server";

const style = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 16px; background: #0b0f14; color: #e8edf2; font: 16px/1.5 system-ui, sans-serif; }
main { width: min(440px, 100%); min-width: 0; padding: 24px; border: 1px solid #2a3440; border-radius: 16px; background: #121820; overflow-wrap: anywhere; }
h1 { margin: 0 0 12px; font-size: 22px; line-height: 1.3; }
h2 { margin: 16px 0 4px; font-size: 15px; }
p, ul { margin: 0 0 12px; }
ul { padding-left: 20px; }
li { margin-bottom: 10px; }
section { margin-top: 16px; }
label { display: flex; align-items: flex-start; gap: 10px; min-height: 48px; }
input[type="checkbox"] { width: 20px; height: 20px; flex: none; margin-top: 3px; }
input[type="text"] { flex: 1 1 100%; min-width: 0; min-height: 48px; padding: 8px 12px; border: 1px solid #4a5867; border-radius: 10px; background: #0b0f14; color: inherit; font: inherit; letter-spacing: 0.12em; text-transform: uppercase; }
input:focus-visible, a:focus-visible { outline: 3px solid #6bb3ff; outline-offset: 2px; }
a { color: #9ccbff; }
code { overflow-wrap: anywhere; }
.code { font: 600 28px/1.3 ui-monospace, monospace; letter-spacing: 0.12em; }
.wide { flex: 1 1 100%; }
.boundary { padding: 12px; border: 1px solid #4a5867; border-radius: 10px; }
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
export function html(
	body: string,
	status = 200,
	redirectTo?: string,
): Response {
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
		`<section role="alert" aria-labelledby="problem-heading"><h1 id="problem-heading">${title}</h1>${detail && `<p>${detail}</p>`}<p class="note">Go back to the application and start again.</p></section>`,
		status,
	);

export function escapeHtml(value: string): string {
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

export const scopeText: Record<string, string> = {
	openid: "Confirm who you are",
	profile: "See your name and picture",
	email: "See your email address",
	offline_access: "Keep this access while you are away, until it is revoked",
	"ancharr:read":
		"Read that Ancharr is there and what this access allows. Never approves actions or accesses owner settings.",
	[mcpReadScope]:
		"Read this organization's whole knowledge base and every reading an agent can see",
	[mcpProposeScope]:
		"Propose changes. Nothing happens until an owner approves each one in Ancharr.",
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

export function resourceItems(
	parameters: URLSearchParams,
	clientId: string,
): string {
	const resources = parameters.getAll("resource").map((identifier) => {
		const row = sqlite
			.prepare(
				`SELECT r.name, r.identifier FROM oauthResource r
				 JOIN oauthClientResource link ON link.resourceId = r.identifier
				 WHERE r.identifier = ? AND link.clientId = ? AND r.disabled IS NOT 1`,
			)
			.get(identifier, clientId) as
			| { name: string | null; identifier: string }
			| undefined;
		return { name: row?.name ?? "Requested resource", identifier };
	});
	if (!resources.length) return "";
	return `<section aria-labelledby="resources-heading"><h2 id="resources-heading">Resources it can access</h2><ul>${resources
		.map(
			(resource) =>
				`<li><strong>${escapeHtml(resource.name)}</strong><br><code>${escapeHtml(resource.identifier)}</code></li>`,
		)
		.join("")}</ul></section>`;
}

function scopeChoices(scopes: string[]): string {
	return `<ul>${scopes
		.map((scope, index) => {
			const control =
				scope === "openid"
					? `<input type="hidden" name="scope" value="openid">`
					: `<input id="scope-${index}" type="checkbox" name="scope" value="${escapeHtml(scope)}" checked>`;
			return `<li><label for="scope-${index}">${control}<span>${escapeHtml(scopeText[scope] ?? scope)}<br><code>${escapeHtml(scope)}</code></span></label></li>`;
		})
		.join("")}</ul>`;
}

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

const asksForMcp = (parameters: URLSearchParams): boolean =>
	parameters.getAll("resource").includes(ancharrMcpResource(authOrigin));

/** The open organization, when this person may give an application MCP access to it. */
export function mcpOrganization({ user, session }: AuthSession) {
	const open = sessionOrganization(user, session.activeOrganizationId);
	return open?.canManage ? open : undefined;
}

export const mcpRefused = () =>
	problem(
		"Authorization refused",
		403,
		"Only someone who manages the open organization can connect an application to its MCP server.",
	);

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
	const organization = asksForMcp(parameters)
		? mcpOrganization(session)
		: undefined;
	if (asksForMcp(parameters) && !organization) return mcpRefused();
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
		const boundary = scopes.includes(mcpProposeScope)
			? "<strong>Approval boundary.</strong> Connected applications can never approve changes, run owner actions, or manage Ancharr settings. What this one proposes waits for an owner."
			: "<strong>Read-only boundary.</strong> Connected applications can never approve changes, run owner actions, or manage Ancharr settings.";
		// Only this kind of name is proven: the application is described at that address.
		const publisher = /^https:/.test(clientId)
			? `<section aria-labelledby="publisher-heading"><h2 id="publisher-heading">Described by</h2><p><strong>${escapeHtml(new URL(clientId).host)}</strong><br><code>${escapeHtml(clientId)}</code></p></section>`
			: "";
		return html(
			`<h1>Allow “${escapeHtml(client.client_name || clientId)}” to use your Ancharr account?</h1><p class="note">The application chose this name itself. Check the address below.</p>${publisher}<section aria-labelledby="destination-heading"><h2 id="destination-heading">You will be sent to</h2><p><strong>${escapeHtml(destination)}</strong></p></section>${resourceItems(parameters, clientId)}${claims.length ? `<section aria-labelledby="claims-heading"><h2 id="claims-heading">It also asks for these details</h2>${items(claims)}</section>` : ""}${organization ? `<p>Organization: <strong>${escapeHtml(organization.name)}</strong></p>` : ""}<p class="boundary">${boundary}</p><p class="note">Signed in as ${escapeHtml(session.user.email)}</p><form method="post" action="/oauth/consent"><input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}"><input type="hidden" name="scope_form" value="1">${organization ? `<input type="hidden" name="organization" value="${escapeHtml(organization.id)}">` : ""}<section aria-labelledby="scopes-heading"><h2 id="scopes-heading">It asks to</h2>${scopeChoices(scopes)}<p class="note">You may clear optional permissions before allowing access.</p></section><button type="submit" name="accept" value="false">Deny</button><button type="submit" name="accept" value="true">Allow</button></form>`,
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
	const mcp = accept === "true" && asksForMcp(new URLSearchParams(oauthQuery));
	const organization = mcp ? mcpOrganization(session) : undefined;
	if (mcp && !organization) return mcpRefused();
	if (organization && form.get("organization") !== organization.id)
		return problem(
			"Authorization refused",
			409,
			"Another organization is open now.",
		);
	let selectedScopes: string | undefined;
	if (accept === "true" && form.get("scope_form") === "1") {
		const requested = new URLSearchParams(oauthQuery)
			.get("scope")
			?.split(" ")
			.filter(Boolean);
		const selected = form
			.getAll("scope")
			.filter((scope): scope is string => typeof scope === "string");
		if (
			!requested ||
			!selected.length ||
			selected.some((scope) => !requested.includes(scope))
		)
			return problem(
				"Authorization refused",
				400,
				"Choose at least one valid permission.",
			);
		selectedScopes = selected.join(" ");
	}
	try {
		const result = await auth.api.oauth2Consent({
			headers: request.headers,
			body: {
				accept: accept === "true",
				oauth_query: oauthQuery,
				scope: selectedScopes,
			},
		});
		const target = new URL(result.url, authOrigin);
		const code = target.searchParams.get("code");
		if (organization && code) bindMcpGrant(sqlite, code, organization.id);
		return new Response(null, {
			status: 303,
			headers: {
				Location: target.href,
				"Cache-Control": "no-store",
			},
		});
	} catch (error) {
		if (error instanceof APIError)
			return problem("Authorization refused", error.statusCode);
		throw error;
	}
}

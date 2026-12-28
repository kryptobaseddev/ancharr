import { APIError } from "better-auth/api";
import { z } from "zod";
import { controlSqlite as sqlite } from "#/db";
import { auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { isSessionFresh } from "#/lib/auth-lifecycle.server";
import {
	auth,
	currentSessionPolicy,
	oauthProviderConfig,
} from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import { endOAuthClient, listOAuthClients } from "#/lib/oauth-grants.server";
import {
	oauthDelegatedScopes,
	redirectSource,
	unusableRedirect,
} from "#/lib/oauth-provider-policy.server";

const noStore = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: noStore });
}

const delegatedScopes: ReadonlySet<string> = new Set(oauthDelegatedScopes);

const provisionClientSchema = z
	.strictObject({
		client_name: z.string().trim().min(1).max(100),
		redirect_uris: z.array(z.url()).min(1).max(20).optional(),
		post_logout_redirect_uris: z.array(z.url()).min(1).max(20).optional(),
		token_endpoint_auth_method: z
			.enum([
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
				"none",
			])
			.default("client_secret_basic"),
		application_type: z.enum(["web", "native"]).optional(),
		grant_types: z
			.array(
				z.enum(["authorization_code", "client_credentials", "refresh_token"]),
			)
			.min(1)
			.default(["authorization_code", "refresh_token"]),
		response_types: z.array(z.literal("code")).min(1).optional(),
		scope: z.string().trim().max(1000).optional(),
		client_credentials_scopes: z
			.array(z.literal("ancharr:read"))
			.min(1)
			.max(1)
			.optional(),
		jwks: z
			.strictObject({
				keys: z.array(z.record(z.string(), z.unknown())).min(1).max(20),
			})
			.optional(),
	})
	.superRefine((input, ctx) => {
		if (
			input.scope !== undefined &&
			(!input.scope ||
				input.scope.split(/\s+/).some((scope) => !delegatedScopes.has(scope)))
		) {
			ctx.addIssue({
				code: "custom",
				path: ["scope"],
				message: `OAuth scopes are limited to ${oauthDelegatedScopes.join(" ")}`,
			});
		}
		if (input.redirect_uris?.some((uri) => !redirectSource(uri))) {
			ctx.addIssue({
				code: "custom",
				path: ["redirect_uris"],
				message: unusableRedirect,
			});
		}
		if (
			input.grant_types.includes("client_credentials") &&
			!input.client_credentials_scopes?.length
		) {
			ctx.addIssue({
				code: "custom",
				path: ["client_credentials_scopes"],
				message: "client_credentials requires an explicit machine scope",
			});
		}
	});

const endClientSchema = z.strictObject({
	client_id: z.string().min(1).max(200),
});

async function createClient(request: Request): Promise<Response> {
	const parsed = provisionClientSchema.safeParse(
		await readJson(request, 32 * 1024),
	);
	if (!parsed.success)
		return json(
			{ error: parsed.error.issues[0]?.message || "Invalid OAuth client" },
			400,
		);
	const input = parsed.data;
	const created = await auth.api.adminCreateOAuthClient({
		headers: request.headers,
		body: {
			...input,
			scope:
				input.scope ??
				(input.grant_types.includes("authorization_code")
					? oauthDelegatedScopes.join(" ")
					: undefined),
			require_pkce: true,
			// Nothing proves who runs a public or native client, so its user always decides.
			skip_consent:
				input.token_endpoint_auth_method !== "none" &&
				input.application_type !== "native",
			enable_end_session: true,
		},
	});
	auditAction("ui", "oauth_client.create", "ok", created.client_id);
	return json(created, 201);
}

async function endClient(
	request: Request,
	mode: "revoke" | "delete",
): Promise<Response> {
	const parsed = endClientSchema.safeParse(await readJson(request, 4096));
	if (!parsed.success) return json({ error: "Name the OAuth client" }, 400);
	const { client_id } = parsed.data;
	if (!endOAuthClient(sqlite, client_id, mode))
		return json({ error: "OAuth client not found" }, 404);
	auditAction("ui", `oauth_client.${mode}`, "ok", client_id);
	return json({ client_id, status: mode === "delete" ? "deleted" : "revoked" });
}

/**
 * Owner-only management of every registered OAuth client, self-registered ones included:
 * GET lists, POST creates, PATCH disables one and ends its grants, DELETE removes it.
 */
export async function handleOAuthClients(request: Request): Promise<Response> {
	if (!oauthProviderConfig.enabled) return json({ error: "Not found" }, 404);
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin")
		return json({ error: "Cross-origin request rejected" }, 403);
	const session = await authorize(request, "server");
	if (session instanceof Response) return session;
	if (request.method !== "GET" && session.session.impersonatedBy)
		return json(
			{ error: "Impersonated sessions cannot manage OAuth clients" },
			403,
		);
	if (request.method === "GET")
		return json({ clients: listOAuthClients(sqlite) });
	if (
		!isSessionFresh(session.session.createdAt, currentSessionPolicy().freshAge)
	)
		return json(
			{
				code: "SESSION_NOT_FRESH",
				error: "Sign in again to manage OAuth clients.",
			},
			403,
		);

	return runAsSignedInUser(session, async () => {
		try {
			if (request.method === "POST") return await createClient(request);
			if (request.method === "PATCH") return await endClient(request, "revoke");
			if (request.method === "DELETE")
				return await endClient(request, "delete");
			return json({ error: "Method not allowed" }, 405);
		} catch (error) {
			if (error instanceof Response) return error;
			if (
				error instanceof APIError &&
				[400, 401, 403, 404, 409].includes(error.statusCode)
			)
				return json(
					error.body ?? { error: "OAuth client request rejected" },
					error.statusCode,
				);
			console.error("OAuth client management failed", error);
			return json({ error: "OAuth client management unavailable" }, 500);
		}
	});
}

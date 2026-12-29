import { APIError } from "better-auth/api";
import { z } from "zod";
import { controlSqlite as sqlite } from "#/db";
import { auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { isSessionFresh } from "#/lib/auth-lifecycle.server";
import {
	auth,
	authOrigin,
	currentSessionPolicy,
	oauthProviderConfig,
} from "#/lib/better-auth.server";
import { deviceCodeGrantType } from "#/lib/device-codes.server";
import { readJson } from "#/lib/json.server";
import { endOAuthClient, listOAuthClients } from "#/lib/oauth-grants.server";
import {
	ancharrMcpResource,
	ancharrReadResource,
	mcpReadScope,
	oauthDelegatedScopes,
	oauthMcpScopes,
	oauthStatusScopes,
	redirectSource,
	unusableRedirect,
} from "#/lib/oauth-provider-policy.server";

const noStore = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: noStore });
}

const resourceScopes = new Map([
	[ancharrReadResource(authOrigin), oauthStatusScopes],
	[ancharrMcpResource(authOrigin), oauthMcpScopes],
]);

/** The scopes a client linked to these resources may hold. */
const scopesFor = (resources: string[]): string[] => [
	...new Set([
		...oauthDelegatedScopes,
		...resources.flatMap((resource) => resourceScopes.get(resource) ?? []),
	]),
];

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
				z.enum([
					"authorization_code",
					"client_credentials",
					"refresh_token",
					deviceCodeGrantType,
				]),
			)
			.min(1)
			.default(["authorization_code", "refresh_token"]),
		response_types: z.array(z.literal("code")).min(1).optional(),
		scope: z.string().trim().max(1000).optional(),
		resources: z.array(z.url()).max(10).default([]),
		skip_consent: z.boolean().default(false),
		dpop_bound_access_tokens: z.boolean().default(false),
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
			input.resources.some(
				(resource, index) =>
					!resourceScopes.has(resource) ||
					input.resources.indexOf(resource) !== index,
			)
		) {
			ctx.addIssue({
				code: "custom",
				path: ["resources"],
				message: `OAuth resources are limited to ${[...resourceScopes.keys()].join(" ")}`,
			});
		}
		const allowed = scopesFor(input.resources);
		if (
			input.scope !== undefined &&
			(!input.scope ||
				input.scope.split(/\s+/).some((scope) => !allowed.includes(scope)))
		) {
			ctx.addIssue({
				code: "custom",
				path: ["scope"],
				message: `OAuth scopes are limited to ${allowed.join(" ")}`,
			});
		}
		if (
			input.skip_consent &&
			(input.resources.length > 0 ||
				input.token_endpoint_auth_method === "none" ||
				input.application_type === "native" ||
				input.grant_types.includes(deviceCodeGrantType))
		) {
			ctx.addIssue({
				code: "custom",
				path: ["skip_consent"],
				message:
					"Resource, public, native and device clients always require user consent",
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
				(input.grant_types.includes("authorization_code") ||
				input.grant_types.includes(deviceCodeGrantType)
					? [
							...oauthDelegatedScopes,
							...(input.resources.includes(ancharrReadResource(authOrigin))
								? ["ancharr:read"]
								: []),
							// Proposing is only ever granted by name.
							...(input.resources.includes(ancharrMcpResource(authOrigin))
								? [mcpReadScope]
								: []),
						].join(" ")
					: undefined),
			require_pkce: true,
			skip_consent: input.skip_consent,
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

import { z } from "zod";
import { controlSqlite as sqlite } from "#/db";
import { auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import {
	assertDisablingProviderKeepsAdminAccess,
	isSessionFresh,
} from "#/lib/auth-lifecycle.server";
import {
	builtInSocialInputSchema,
	deleteBuiltInSocialProvider,
	deleteGenericOAuthProvider,
	GENERIC_OAUTH_KINDS,
	genericOAuthInputSchema,
	getGenericOAuthProvider,
	listBrokenOAuthProviderRows,
	listGenericOAuthProvidersSafe,
	markGenericOAuthValidated,
	saveBuiltInSocialProvider,
	saveGenericOAuthProvider,
	setBuiltInSocialEnabled,
	setGenericOAuthEnabled,
	validateProviderDiscovery,
} from "#/lib/auth-oauth.server";
import {
	authSettingsPatchSchema,
	saveRuntimeAuthSettings,
} from "#/lib/auth-settings.server";
import {
	authOrigin,
	authReady,
	configuredEnabledOAuthProviderIds,
	currentSessionPolicy,
	ensureAuthConfigFresh,
	getOAuthStatusSnapshot,
	OWNER_ROLE,
	refreshDynamicOAuthProviders,
	serverAuthSecretForSealing,
} from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import { belongsToPerson } from "#/lib/pins/person.server";

const noStore = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: noStore });
}

const actionSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("save-settings"),
		settings: authSettingsPatchSchema,
	}),
	z.strictObject({
		action: z.literal("save-social"),
		provider: builtInSocialInputSchema,
	}),
	z.strictObject({
		action: z.literal("toggle-social"),
		id: z.string().trim().min(2).max(48),
		enabled: z.boolean(),
	}),
	z.strictObject({
		action: z.literal("delete-social"),
		id: z.string().trim().min(2).max(48),
	}),
	z.strictObject({
		action: z.literal("save"),
		provider: genericOAuthInputSchema,
	}),
	z.strictObject({
		action: z.literal("validate"),
		id: z.string().trim().min(2).max(48),
	}),
	z.strictObject({
		action: z.literal("toggle"),
		id: z.string().trim().min(2).max(48),
		enabled: z.boolean(),
	}),
	z.strictObject({
		action: z.literal("delete"),
		id: z.string().trim().min(2).max(48),
	}),
]);

/**
 * Admin-only API for inspecting the 36 built-in social OAuth providers and managing
 * Generic OAuth / OIDC providers without code changes or server restarts.
 */
export async function handleAdminOAuthRequest(
	request: Request,
	fetchImpl: typeof fetch = fetch,
): Promise<Response> {
	const method = request.method.toUpperCase();
	if (method !== "GET" && method !== "POST") {
		return json({ error: "Method not allowed" }, 405);
	}
	if (
		request.headers.has("x-api-key") ||
		request.headers.has("authorization")
	) {
		return json({ error: "Owner session required" }, 401);
	}
	if (method === "POST") {
		const site = request.headers.get("sec-fetch-site");
		if (site !== null && site !== "same-origin") {
			return json({ error: "Cross-origin request rejected" }, 403);
		}
	}
	const session = await authorize(request, "server");
	if (session instanceof Response) return session;
	if (
		method === "POST" &&
		// These settings say where sign-in codes go and who vouches for people.
		(!isSessionFresh(
			session.session.createdAt,
			currentSessionPolicy().freshAge,
		) ||
			!belongsToPerson(session.session.id))
	) {
		return json(
			{
				code: "SESSION_NOT_FRESH",
				error: "Sign in again to modify identity provider settings.",
			},
			403,
		);
	}
	await authReady;
	return runAsSignedInUser(session, () => respond(request, method, fetchImpl));
}

async function respond(
	request: Request,
	method: string,
	fetchImpl: typeof fetch,
): Promise<Response> {
	if (method === "GET") {
		await ensureAuthConfigFresh();
		const snapshot = getOAuthStatusSnapshot();
		const sealingSecret = serverAuthSecretForSealing();
		const listed = listGenericOAuthProvidersSafe(
			sqlite,
			authOrigin,
			sealingSecret,
		);
		const brokenProviders = listBrokenOAuthProviderRows(
			sqlite,
			sealingSecret,
			authOrigin,
		);
		const brokenErrorMap = Object.fromEntries(
			brokenProviders.map((row) => [row.id, row.error]),
		);
		return json({
			...snapshot,
			providerErrors: {
				...snapshot.providerErrors,
				...listed.errors,
				...brokenErrorMap,
			},
			brokenProviders,
			genericKinds: GENERIC_OAUTH_KINDS,
			genericProviders: listed.providers,
		});
	}

	let rawBody: unknown;
	try {
		rawBody = await readJson(request, 32 * 1024);
	} catch (error) {
		if (error instanceof Response) return error;
		return json({ error: "Invalid JSON payload" }, 400);
	}

	const parsed = actionSchema.safeParse(rawBody);
	if (!parsed.success) {
		return json(
			{
				error:
					parsed.error.issues[0]?.message || "Invalid OAuth provider request",
			},
			400,
		);
	}

	const payload = parsed.data;
	try {
		if (payload.action === "save-settings") {
			const settings = saveRuntimeAuthSettings(
				sqlite,
				payload.settings,
				serverAuthSecretForSealing(),
				process.env,
			);
			await refreshDynamicOAuthProviders();
			auditAction("ui", "auth_settings.save", "ok", "default");
			return json({ settings });
		}

		if (payload.action === "save-social") {
			if (!payload.provider.enabled) {
				assertDisablingProviderKeepsAdminAccess(
					sqlite,
					payload.provider.id,
					configuredEnabledOAuthProviderIds(),
					OWNER_ROLE,
				);
			}
			const saved = saveBuiltInSocialProvider(
				sqlite,
				payload.provider,
				serverAuthSecretForSealing(),
				authOrigin,
			);
			await refreshDynamicOAuthProviders();
			auditAction("ui", "oauth_social.save", "ok", saved.id);
			return json({ provider: saved }, 201);
		}

		if (payload.action === "toggle-social") {
			if (!payload.enabled) {
				assertDisablingProviderKeepsAdminAccess(
					sqlite,
					payload.id,
					configuredEnabledOAuthProviderIds(),
					OWNER_ROLE,
				);
			}
			const updated = setBuiltInSocialEnabled(
				sqlite,
				payload.id,
				payload.enabled,
			);
			if (!updated)
				return json({ error: "Social provider not configured in Admin" }, 404);
			await refreshDynamicOAuthProviders();
			auditAction(
				"ui",
				payload.enabled ? "oauth_social.enable" : "oauth_social.disable",
				"ok",
				payload.id,
			);
			return json({ ok: true, id: payload.id, enabled: payload.enabled });
		}

		if (payload.action === "delete-social") {
			assertDisablingProviderKeepsAdminAccess(
				sqlite,
				payload.id,
				configuredEnabledOAuthProviderIds(),
				OWNER_ROLE,
			);
			const deleted = deleteBuiltInSocialProvider(sqlite, payload.id);
			if (!deleted)
				return json({ error: "Social provider not configured in Admin" }, 404);
			await refreshDynamicOAuthProviders();
			auditAction("ui", "oauth_social.delete", "ok", payload.id);
			return json({ ok: true, id: payload.id });
		}

		if (payload.action === "save") {
			// Re-saving an enabled generic provider disables it until re-validated, so guard admin access.
			assertDisablingProviderKeepsAdminAccess(
				sqlite,
				payload.provider.id,
				configuredEnabledOAuthProviderIds(),
				OWNER_ROLE,
			);
			const saved = saveGenericOAuthProvider(
				sqlite,
				payload.provider,
				serverAuthSecretForSealing(),
				authOrigin,
				null,
			);
			await refreshDynamicOAuthProviders();
			auditAction("ui", "oauth_provider.save", "ok", saved.id);
			return json({ provider: saved }, 201);
		}

		if (payload.action === "validate") {
			const loaded = getGenericOAuthProvider(sqlite, payload.id);
			if (!loaded) return json({ error: "OAuth provider not found" }, 404);
			const result = await validateProviderDiscovery(
				{
					id: loaded.record.id,
					name: loaded.record.name,
					kind: loaded.record.kind,
					clientId: loaded.record.clientId,
					discoveryUrl: loaded.record.discoveryUrl,
					authorizationUrl: loaded.record.authorizationUrl,
					tokenUrl: loaded.record.tokenUrl,
					userInfoUrl: loaded.record.userInfoUrl,
					endSessionEndpoint: loaded.record.endSessionEndpoint,
					postLogoutRedirectURI: loaded.record.postLogoutRedirectURI,
					disableProviderLogout: loaded.record.disableProviderLogout,
					domain: loaded.record.domain,
					issuer: loaded.record.issuer,
					tenantId: loaded.record.tenantId,
					scopes: loaded.record.scopes,
					pkce: loaded.record.pkce,
					requireEmailVerification: loaded.record.requireEmailVerification,
					requireIdTokenVerification: loaded.record.requireIdTokenVerification,
					claimsMap: loaded.record.claimsMap,
				},
				authOrigin,
				fetchImpl,
			);
			if (!result.ok) {
				auditAction("ui", "oauth_provider.validate", "error", payload.id);
				return json({ ok: false, error: result.error }, 422);
			}
			const validated = markGenericOAuthValidated(sqlite, payload.id);
			auditAction("ui", "oauth_provider.validate", "ok", payload.id);
			return json({ ok: true, provider: validated, discovery: result });
		}

		if (payload.action === "toggle") {
			if (!payload.enabled) {
				assertDisablingProviderKeepsAdminAccess(
					sqlite,
					payload.id,
					configuredEnabledOAuthProviderIds(),
					OWNER_ROLE,
				);
			}
			const updated = setGenericOAuthEnabled(
				sqlite,
				payload.id,
				payload.enabled,
				authOrigin,
				serverAuthSecretForSealing(),
			);
			await refreshDynamicOAuthProviders();
			auditAction(
				"ui",
				payload.enabled ? "oauth_provider.enable" : "oauth_provider.disable",
				"ok",
				payload.id,
			);
			return json({ provider: updated });
		}

		assertDisablingProviderKeepsAdminAccess(
			sqlite,
			payload.id,
			configuredEnabledOAuthProviderIds(),
			OWNER_ROLE,
		);
		const deleted = deleteGenericOAuthProvider(sqlite, payload.id);
		if (!deleted) return json({ error: "OAuth provider not found" }, 404);
		await refreshDynamicOAuthProviders();
		auditAction("ui", "oauth_provider.delete", "ok", payload.id);
		return json({ ok: true, id: payload.id });
	} catch (error) {
		const message =
			error instanceof Error
				? error.message
				: "Could not update OAuth provider";
		return json({ error: message }, 400);
	}
}

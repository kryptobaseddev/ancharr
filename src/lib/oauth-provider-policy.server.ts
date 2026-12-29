import type { OAuthOptions } from "@better-auth/oauth-provider";
import { APIError } from "better-auth/api";
import { isSessionFresh } from "#/lib/auth-lifecycle.server";

export const oauthDelegatedScopes = [
	"openid",
	"profile",
	"email",
	"offline_access",
] as const;
/** What the read-only status resource may be asked for. */
export const oauthStatusScopes = [...oauthDelegatedScopes, "ancharr:read"];
export const mcpReadScope = "ancharr:mcp:read";
export const mcpProposeScope = "ancharr:mcp:propose";
/** What the MCP server may be asked for; the same two rights a machine key has. */
export const oauthMcpScopes = [
	...oauthDelegatedScopes,
	mcpReadScope,
	mcpProposeScope,
];
export const oauthProviderScopes = [
	...oauthStatusScopes,
	mcpReadScope,
	mcpProposeScope,
];

/** The read-only status API for delegated OAuth clients. */
export function ancharrReadResource(origin: string): string {
	return `${origin}/api/oauth/resource`;
}

export function ancharrReadResourceMetadata(origin: string): string {
	return `${origin}/.well-known/oauth-protected-resource/api/oauth/resource`;
}

/** The MCP server as an OAuth resource; its tokens open nothing else, and no other token opens it. */
export function ancharrMcpResource(origin: string): string {
	return `${origin}/mcp`;
}

export function ancharrMcpResourceMetadata(origin: string): string {
	return `${origin}/.well-known/oauth-protected-resource/mcp`;
}

export type OAuthProviderConfig = {
	enabled: boolean;
	dynamicRegistration: boolean;
	publicRegistration: boolean;
};

/** OAuth provider and dynamic registration are independent opt-ins. */
export function readOAuthProviderConfig(
	env: NodeJS.ProcessEnv = process.env,
): OAuthProviderConfig {
	const enabled = env.ANCHARR_OAUTH_PROVIDER_AUTH === "true";
	const dynamicRegistration = env.ANCHARR_OAUTH_DYNAMIC_REGISTRATION === "true";
	const publicRegistration = env.ANCHARR_OAUTH_PUBLIC_REGISTRATION === "true";
	if (!enabled && (dynamicRegistration || publicRegistration)) {
		throw new Error(
			"OAuth dynamic registration requires ANCHARR_OAUTH_PROVIDER_AUTH=true",
		);
	}
	if (publicRegistration && !dynamicRegistration) {
		throw new Error(
			"ANCHARR_OAUTH_PUBLIC_REGISTRATION requires ANCHARR_OAUTH_DYNAMIC_REGISTRATION=true",
		);
	}
	return { enabled, dynamicRegistration, publicRegistration };
}

/**
 * The origins whose Client ID Metadata Documents this server may fetch. None means the feature is
 * off: a sign-in request can then never make the server contact an address.
 */
export function readClientMetadataOrigins(
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const entries = (env.ANCHARR_OAUTH_CLIENT_METADATA_ORIGINS ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (entries.length && env.ANCHARR_OAUTH_PROVIDER_AUTH !== "true")
		throw new Error(
			"ANCHARR_OAUTH_CLIENT_METADATA_ORIGINS requires ANCHARR_OAUTH_PROVIDER_AUTH=true",
		);
	return entries.map((entry) => {
		const url = URL.canParse(entry) ? new URL(entry) : undefined;
		if (
			url?.protocol !== "https:" ||
			(entry !== url.origin && entry !== `${url.origin}/`)
		)
			throw new Error(
				"ANCHARR_OAUTH_CLIENT_METADATA_ORIGINS takes exact HTTPS origins, such as https://client.example.com",
			);
		return url.origin;
	});
}

/** The only endpoints whose own protocol uses the Authorization header. */
export const oauthAuthorizationHeaderPaths: ReadonlySet<string> = new Set([
	"/device/code",
	"/oauth2/token",
	"/oauth2/introspect",
	"/oauth2/revoke",
	"/oauth2/userinfo",
]);

/** Endpoints OpenID Connect lets a client's own page post a form to. */
export const oauthCrossSitePostPaths = [
	"/oauth2/authorize",
	"/oauth2/end-session",
];

/** Built-in client writes keep no audit trail; owners use /api/admin/oauth-clients instead. */
export const unauditedOAuthClientPaths = [
	"/oauth2/create-client",
	"/oauth2/update-client",
	"/oauth2/delete-client",
	"/oauth2/client/rotate-secret",
	"/oauth2/client/rotate-keys",
	"/admin/oauth2/create-client",
	"/admin/oauth2/update-client",
];

/** Routes that record or continue a person's consent before any code exists. */
export const oauthConsentPaths: ReadonlySet<string> = new Set([
	"/oauth2/get-consent",
	"/oauth2/get-consents",
	"/oauth2/consent",
	"/oauth2/continue",
	"/oauth2/update-consent",
	"/oauth2/delete-consent",
]);

type ClientPrivilegesInput = Parameters<
	NonNullable<OAuthOptions["clientPrivileges"]>
>[0];

const clientWriteActions = new Set<ClientPrivilegesInput["action"]>([
	"create",
	"update",
	"delete",
	"rotate",
	"configure-client-credentials-scopes",
]);

/** Only a fresh owner session may manage OAuth clients; reads also remain owner-only. */
export function allowOAuthClientAction(
	input: ClientPrivilegesInput,
	ownerRole: string,
	freshAgeSeconds: number,
): boolean {
	const { action, user, session } = input;
	if (
		!user ||
		!session ||
		user.isAnonymous ||
		user.banned ||
		session.impersonatedBy ||
		typeof user.role !== "string" ||
		!user.role.split(",").some((role) => role.trim() === ownerRole)
	) {
		return false;
	}
	return (
		!clientWriteActions.has(action) ||
		isSessionFresh(session.createdAt, freshAgeSeconds)
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The CSP source that allows a redirect to this URI and nothing wider: its origin, or its scheme
 * for a private-use URI. Undefined when CSP cannot name it, such as an IPv6 address.
 */
export function redirectSource(uri: string): string | undefined {
	if (!URL.canParse(uri)) return undefined;
	const { protocol, host, origin } = new URL(uri);
	if (protocol !== "http:" && protocol !== "https:")
		return /^[a-z][a-z0-9+.-]*:$/.test(protocol) ? protocol : undefined;
	return /^[a-z0-9._-]+(:\d+)?$/.test(host) ? origin : undefined;
}

function invalidMetadata(error: string, error_description: string): APIError {
	return new APIError("BAD_REQUEST", { error, error_description });
}

/** The only grants a client may give itself. */
const dynamicGrantTypes: ReadonlySet<unknown> = new Set([
	"authorization_code",
	"refresh_token",
]);

/** Scopes as the provider reads them: separated by any whitespace. */
export function splitScopes(scope: unknown): string[] {
	return typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [];
}

/** Server-owned policy for clients that register themselves. */
export function enforceDynamicRegistrationPolicy(body: unknown): void {
	if (!isRecord(body)) return;
	if (
		"backchannel_logout_uri" in body ||
		"backchannel_logout_session_required" in body
	)
		throw invalidMetadata(
			"invalid_client_metadata",
			"Backchannel logout is not supported",
		);
	// Read as the provider will read them: it trims each entry after this check has run.
	const grantTypes = Array.isArray(body.grant_types)
		? body.grant_types.map((grant: unknown) =>
				typeof grant === "string" ? grant.trim() : grant,
			)
		: [];
	if (grantTypes.includes("client_credentials"))
		throw invalidMetadata(
			"invalid_client_metadata",
			"Dynamic clients cannot use client_credentials; an owner must provision machine scopes",
		);
	// Everything else, device codes included, is for clients an owner adds: a client anyone can
	// register could otherwise ask anyone to approve a code for it.
	if (grantTypes.some((grant) => !dynamicGrantTypes.has(grant)))
		throw invalidMetadata(
			"invalid_client_metadata",
			"Dynamic clients can use authorization_code and refresh_token; an owner must add any other client",
		);
	if (
		Array.isArray(body.redirect_uris) &&
		body.redirect_uris.some(
			(uri) => typeof uri !== "string" || !redirectSource(uri),
		)
	)
		throw invalidMetadata("invalid_redirect_uri", unusableRedirect);
}

export const unusableRedirect =
	"Redirect URIs need a hostname or an IPv4 address; use http://127.0.0.1 for a loopback client";

/**
 * The provider trims grant_type before it acts on it; the checks around the token endpoint compare
 * it exactly. A padded value would slip past them, so only the exact name is taken.
 */
export function enforceCanonicalGrantType(body: unknown): void {
	if (!isRecord(body) || typeof body.grant_type !== "string") return;
	if (body.grant_type !== body.grant_type.trim())
		throw invalidMetadata(
			"invalid_request",
			"grant_type must be the exact grant name, without surrounding whitespace",
		);
}

/** Refuse authorization features Ancharr does not offer. */
export function enforceOAuthRequestPolicy(...sources: unknown[]): void {
	for (const source of sources) {
		if (!isRecord(source)) continue;
		if (
			typeof source.prompt === "string" &&
			source.prompt
				.split(" ")
				.some((prompt) => prompt === "create" || prompt === "select_account")
		)
			throw invalidMetadata(
				"invalid_request",
				"Supported prompt values are login, consent and none",
			);
	}
}

/**
 * MCP access belongs to the organization open while the person says yes, so every MCP authorization
 * shows the consent page, and MCP scopes are never granted without naming the MCP server.
 */
export function enforceMcpAuthorizationPolicy(
	mcpResource: string,
	...sources: unknown[]
): void {
	for (const source of sources) {
		if (!isRecord(source)) continue;
		if (![source.resource].flat().includes(mcpResource)) {
			if (
				splitScopes(source.scope).some(
					(scope) => scope === mcpReadScope || scope === mcpProposeScope,
				)
			)
				throw invalidMetadata(
					"invalid_scope",
					`MCP scopes need resource=${mcpResource}`,
				);
			continue;
		}
		const prompts =
			typeof source.prompt === "string"
				? source.prompt.split(" ").filter(Boolean)
				: [];
		if (prompts.includes("none"))
			throw invalidMetadata(
				"consent_required",
				"MCP access always asks for consent",
			);
		source.prompt = [...new Set([...prompts, "consent"])].join(" ");
	}
}

/** Metadata the plugin overstates for this configuration. */
export const oauthMetadataOverrides = {
	backchannel_logout_supported: false,
	backchannel_logout_session_supported: false,
	prompt_values_supported: ["login", "consent", "none"],
};

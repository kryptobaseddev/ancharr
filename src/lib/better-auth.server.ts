import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { apiKey } from "@better-auth/api-key";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import {
	type OAuthClaimExtensionInput,
	oauthDeviceAuthorization,
	oauthProvider,
} from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import {
	type AuthContext,
	type BetterAuthOptions,
	betterAuth,
	type GenericEndpointContext,
} from "better-auth";
import {
	APIError,
	createAuthMiddleware,
	getSessionFromCtx,
} from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import {
	admin,
	anonymous,
	bearer,
	customSession,
	emailOTP,
	genericOAuth,
	jwt,
	lastLoginMethod,
	magicLink,
	multiSession,
	oAuthProxy,
	oneTap,
	organization,
	phoneNumber,
	twoFactor,
	username,
} from "better-auth/plugins";
import { deviceAuthorization } from "better-auth/plugins/device-authorization";
import { oneTimeToken } from "better-auth/plugins/one-time-token";
import { z } from "zod";
import {
	dbPath,
	HOME_ORGANIZATION,
	reconcileUpgradedUserTable,
	controlSqlite as sqlite,
} from "#/db";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { readCaptchaConfig } from "#/lib/auth-captcha.server";
import { authEmailConfigured, deliverAuthEmail } from "#/lib/auth-email.server";
import {
	assertCanDeleteUser,
	assertFreshSession,
	assertNotRemovingFinalAuthMethod,
	cleanupDeletedAccountState,
	isUserBannedByEmail,
	isUserBannedByPhone,
	pruneExpiredSessions,
	pruneExpiredSessionsThrottled,
	readSessionPolicy,
} from "#/lib/auth-lifecycle.server";
import {
	type BuiltInProviderStatus,
	buildBuiltInSocialProviders,
	ensureGenericOAuthTable,
	listConfiguredEnabledOAuthProviderIds,
	loadDynamicBuiltInSocialProviders,
	loadEnabledGenericOAuthConfigs,
	type PublicOAuthProvider,
	readOAuthProxyConfig,
	readOneTapConfig,
} from "#/lib/auth-oauth.server";
import { serverAuthSecretForSealing } from "#/lib/auth-secret.server";
import {
	getRuntimeAuthSettings,
	type PublicAdminAuthSettings,
	toPublicAdminAuthSettings,
} from "#/lib/auth-settings.server";
import { authSmsConfigured, deliverAuthSms } from "#/lib/auth-sms.server";
import {
	assertDeviceApprovalStands,
	assertDeviceClient,
	deviceApprovalPaths,
	deviceCodeExchange,
	deviceCodeGrantType,
	deviceGrantId,
	enforceDeviceRequestPolicy,
	hasDeviceGrant,
	installDeviceCodeGuards,
	pruneExpiredDeviceCodes,
	readDeviceAuthorizationConfig,
	readDeviceRequest,
	settleDeviceSession,
	settleDeviceTokens,
	slowDeviceCodePolling,
} from "#/lib/device-codes.server";
import { readJson } from "#/lib/json.server";
import { lastAdminGuard } from "#/lib/last-admin.server";
import {
	deleteConsumedOAuthCodeGrant,
	installOAuthGrantGuards,
	isOAuthTokenActive,
	type OAuthAccessTokenClaims,
	revokeUserOAuthGrants,
} from "#/lib/oauth-grants.server";
import {
	allowOAuthClientAction,
	ancharrMcpResource,
	ancharrReadResource,
	enforceCanonicalGrantType,
	enforceDynamicRegistrationPolicy,
	enforceMcpAuthorizationPolicy,
	enforceOAuthRequestPolicy,
	oauthAuthorizationHeaderPaths,
	oauthConsentPaths,
	oauthCrossSitePostPaths,
	oauthDelegatedScopes,
	oauthMcpScopes,
	oauthMetadataOverrides,
	oauthProviderScopes,
	oauthStatusScopes,
	readClientMetadataOrigins,
	readOAuthProviderConfig,
	unauditedOAuthClientPaths,
} from "#/lib/oauth-provider-policy.server";
import {
	closeDeletedOrganization,
	customRoleRefusal,
	defaultOrganization,
	forgetAccount,
	isServerAdmin,
	joinCreatorsOrganization,
	memberChangeRefusal,
	organizationAccess,
	prepareOrganizations,
	SERVER_ADMIN_ROLE,
	sessionOrganization,
	stopOrganization,
} from "#/lib/organization.server";
import {
	type OrganizationAccess,
	organizationAc,
	organizationRoles,
	roleNames,
} from "#/lib/organization-access";
import { checkBreachedPassword } from "#/lib/password-breach.server";
import { sessionOrigin } from "#/lib/pins/person";
import { belongsToPerson } from "#/lib/pins/person.server";
import {
	clientAddressHeader,
	enableSqliteAuthRateLimits,
	guardedAuthPaths,
	isTrustedProxyAddress,
	limitSetupRequest,
	plainAddress,
	clientAddress as resolveClientAddress,
} from "#/lib/rate-limit.server";
import { initializeWizard, wizardEnabled } from "#/lib/setup-wizard.server";

/** Role given to the first owner; the admin plugin treats it as the only admin role. */
export const OWNER_ROLE = SERVER_ADMIN_ROLE;

const url = new URL(
	process.env.BETTER_AUTH_URL?.trim() ||
		`http://localhost:${process.env.PORT || 3077}`,
);
// WebAuthn rejects IP relying parties, so loopback addresses become localhost.
if (/^(127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname))
	url.hostname = "localhost";
if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
	throw new Error(
		"BETTER_AUTH_URL must use a hostname: passkeys reject IP addresses",
	);
}
/** The only origin allowed to call auth and setup endpoints. */
export const authOrigin = url.origin;
// A remote BETTER_AUTH_URL means requests arrive through a proxy, so the peer address proves nothing.
const localOrigin = url.hostname === "localhost";
const privateAddresses = new BlockList();
privateAddresses.addSubnet("10.0.0.0", 8, "ipv4");
privateAddresses.addSubnet("172.16.0.0", 12, "ipv4");
privateAddresses.addSubnet("192.168.0.0", 16, "ipv4");
privateAddresses.addSubnet("127.0.0.0", 8, "ipv4");
privateAddresses.addSubnet("169.254.0.0", 16, "ipv4");
privateAddresses.addAddress("::1", "ipv6");
privateAddresses.addSubnet("fc00::", 7, "ipv6");
privateAddresses.addSubnet("fe80::", 10, "ipv6");

function isPrivateAddress(address: string | undefined): boolean {
	if (!address) return false;
	const normalized =
		/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;
	const family = isIP(normalized);
	return (
		family !== 0 &&
		privateAddresses.check(normalized, family === 4 ? "ipv4" : "ipv6")
	);
}

/**
 * The browser origins that reach a localhost hub directly. First-owner setup and Better Auth share
 * this list, so an address that may create the owner can also sign in. A private LAN bind is
 * reachable only at that exact address; any other bind uses the loopback names.
 */
const localOrigins = (() => {
	if (!localOrigin) return [];
	const bind = canonicalAddress(process.env.ANCHARR_BIND_ADDRESS);
	const loopbackBind = isLoopbackAddress(bind);
	const hosts =
		bind && !loopbackBind && isPrivateAddress(bind)
			? [bind]
			: ["localhost", "127.0.0.1", "::1", ...(loopbackBind ? [bind] : [])];
	return [
		...new Set(
			hosts.map((host) => {
				const name = host && isIP(host) === 6 ? `[${host}]` : host;
				return new URL(
					`${url.protocol}//${name}${url.port ? `:${url.port}` : ""}`,
				).origin;
			}),
		),
	];
})();
const jwtEnabled = process.env.ANCHARR_JWT_AUTH === "true";
export const oauthProviderConfig = readOAuthProviderConfig(process.env);
export const deviceAuthorizationConfig = readDeviceAuthorizationConfig(
	process.env,
);
const clientMetadataOrigins = readClientMetadataOrigins(process.env);
const mcpResource = ancharrMcpResource(authOrigin);
const bearerEnabled = process.env.ANCHARR_BEARER_AUTH === "true";
const oneTimeTokenEnabled = process.env.ANCHARR_ONE_TIME_TOKEN_AUTH === "true";
const configuredCaptcha = readCaptchaConfig();
const sessionPolicy = readSessionPolicy(process.env);
if (sessionPolicy.rateLimitStorage === "database") {
	enableSqliteAuthRateLimits(sqlite);
}
export function currentSessionPolicy() {
	return sessionPolicy;
}
const passkeyUserVerification = z
	.enum(["required", "preferred"])
	.default("preferred")
	.parse(process.env.ANCHARR_PASSKEY_USER_VERIFICATION || undefined);
const jwtRotationSeconds = Number(
	process.env.ANCHARR_JWT_ROTATION_SECONDS || 30 * 86_400,
);
if (!Number.isInteger(jwtRotationSeconds) || jwtRotationSeconds < 1)
	throw new Error("ANCHARR_JWT_ROTATION_SECONDS must be a positive integer");

const resolvedSecret = serverAuthSecretForSealing();
export { serverAuthSecretForSealing };

ensureGenericOAuthTable(sqlite);
const builtInOAuth = buildBuiltInSocialProviders(process.env, authOrigin);
const oneTapConfig = readOneTapConfig(process.env);
const oauthProxyConfig = readOAuthProxyConfig(
	process.env,
	resolvedSecret,
	authOrigin,
);

function liveSettings() {
	return getRuntimeAuthSettings(sqlite, resolvedSecret, process.env);
}

const oneTapPluginOptions = {
	clientId: oneTapConfig?.clientId ?? "",
	disableSignUp: true,
};

const bearerPlugin = bearer();
const configuredBearer = bearerEnabled
	? bearerPlugin
	: {
			...bearerPlugin,
			hooks: { ...bearerPlugin.hooks, after: [] },
		};
const multiSessionPlugin = multiSession({ maximumSessions: 5 });
const configuredMultiSession = {
	...multiSessionPlugin,
	hooks: {
		...multiSessionPlugin.hooks,
		after: (multiSessionPlugin.hooks?.after ?? []).map((hook) => ({
			...hook,
			matcher: (ctx: Parameters<typeof hook.matcher>[0]) =>
				liveSettings().multiSessionEnabled && hook.matcher(ctx),
		})),
	},
};

const configuredOAuthProvider = oauthProvider({
	loginPage: "/",
	consentPage: "/oauth/consent",
	scopes: oauthProviderScopes,
	clientRegistrationDefaultScopes: [...oauthDelegatedScopes],
	// Metadata document clients share this ceiling; only they are ever linked to the MCP server.
	clientRegistrationAllowedScopes: clientMetadataOrigins.length
		? oauthMcpScopes
		: [...oauthDelegatedScopes],
	clientRegistrationRequirePKCE: true,
	allowDynamicClientRegistration: oauthProviderConfig.dynamicRegistration,
	allowUnauthenticatedClientRegistration:
		oauthProviderConfig.publicRegistration,
	storeClientSecret: "hashed",
	storeTokens: "hashed",
	refreshTokenReuseInterval: 0,
	extensions: [
		{
			claims: {
				accessToken: oauthGrantClaims,
				userInfo: ({ jwt }) => {
					if (!isOAuthTokenActive(sqlite, jwt))
						throw new APIError(
							"UNAUTHORIZED",
							{
								error: "invalid_token",
								error_description: "Invalid access token",
							},
							{
								"Cache-Control": "no-store",
								"WWW-Authenticate":
									'Bearer error="invalid_token", error_description="Invalid access token"',
							},
						);
					return {};
				},
			},
		},
	],
	resources: [
		{
			identifier: ancharrReadResource(authOrigin),
			name: "Ancharr Read-Only Status",
			allowedScopes: oauthStatusScopes,
			accessTokenTtl: 300,
			refreshTokenTtl: 7 * 86_400,
		},
		{
			identifier: mcpResource,
			name: "Ancharr MCP server",
			allowedScopes: oauthMcpScopes,
			accessTokenTtl: 300,
			refreshTokenTtl: 7 * 86_400,
		},
	],
	resourceSeedMode: "merge",
	enforcePerClientResources: true,
	clientRegistrationDefaultResources: [],
	clientRegistrationAllowedResources: [],
	dpop: { proofMaxAgeSeconds: 60 },
	advertisedMetadata: {
		scopes_supported: [...oauthProviderScopes],
		token_endpoint_auth_methods_supported: [
			"none",
			"client_secret_basic",
			"client_secret_post",
			"private_key_jwt",
		],
	},
	clientPrivileges: (input) =>
		allowOAuthClientAction(input, OWNER_ROLE, sessionPolicy.freshAge),
	// Only the audited owner provisioning route may link resources; resource CRUD stays disabled.
	resourcePrivileges: (input) =>
		input.action === "link" &&
		allowOAuthClientAction(
			{ ...input, action: "update" },
			OWNER_ROLE,
			sessionPolicy.freshAge,
		),
});

const deviceAuthorizationOptions = {
	// Long enough to sign in and type eight characters without hurry, and the page says how long is
	// left; short enough to leave little time to trick someone. A new code is one step on the device.
	expiresIn: "15m",
	interval: "5s",
	verificationUri: `${authOrigin}/device`,
	// Session sign-in is only for the device clients an owner listed by name.
	validateClient: (clientId: string) =>
		deviceAuthorizationConfig.sessionClients.includes(clientId),
	// The plugin's last step before it stores a code, with the client it settled on.
	onDeviceAuthRequest: (clientId: string, scope: string | undefined) =>
		assertDeviceClient(sqlite, deviceAuthorizationConfig, clientId, scope),
} as const;
/**
 * RFC 8628 for limited-input devices. With the OAuth switch a registered client's code becomes
 * scoped tokens at /oauth2/token; a listed device client's code becomes a session at /device/token.
 * Neither endpoint takes the other's codes. Both builds share one endpoint set, typed as the wider.
 */
const configuredDeviceAuthorization = deviceAuthorizationConfig.oauth
	? oauthDeviceAuthorization(deviceAuthorizationOptions)
	: (deviceAuthorization(deviceAuthorizationOptions) as unknown as ReturnType<
			typeof oauthDeviceAuthorization
		>);

// RFC 8628 section 3.4 has the device post a form; the plugin's session endpoint reads only JSON.
Object.assign(
	configuredDeviceAuthorization.endpoints.deviceToken.options.metadata,
	{
		allowedMediaTypes: [
			"application/json",
			"application/x-www-form-urlencoded",
		],
	},
);

async function linkMcpResource({
	client: { clientId },
	context,
}: {
	client: { clientId: string };
	context: GenericEndpointContext;
}): Promise<void> {
	const { adapter } = context.context;
	const linked = await adapter.findOne({
		model: "oauthClientResource",
		where: [
			{ field: "clientId", value: clientId },
			{ field: "resourceId", value: mcpResource },
		],
	});
	if (!linked)
		await adapter.create({
			model: "oauthClientResource",
			data: { clientId, resourceId: mcpResource, createdAt: new Date() },
		});
}

/**
 * Lets an MCP client introduce itself with the HTTPS address of its own description. The transport
 * resolves a name once, connects only to public addresses and follows no redirect; the plugin caps
 * time, size and rate. Before all that, the owner must have named the origin.
 */
const clientMetadataDocuments = cimd({
	fetchClientMetadataResource,
	metadataProfile: "mcp-2026-07-28",
	// Never for a device: only clients an owner added by hand may ask for a device code.
	isMetadataDocumentUrlAllowed: (clientId, ctx) =>
		ctx.path !== "/device/code" &&
		clientMetadataOrigins.includes(new URL(clientId).origin),
	onClientCreated: linkMcpResource,
	onClientRefreshed: linkMcpResource,
});

/** A signed (JWT) token in its compact form: three base64url parts. */
const signedToken = /^[\w-]+\.[\w-]+\.[\w-]+$/;

function oauthTokenDigest(token: string): string {
	return createHash("sha256").update(token).digest("base64url");
}

function oauthGrantClaims({
	ctx,
	grantType,
	user,
	client,
}: OAuthClaimExtensionInput): Record<string, unknown> {
	if (!user) return {};
	if (grantType === deviceCodeGrantType) {
		const { device_code: deviceCode } = ctx.body as { device_code?: unknown };
		if (
			typeof deviceCode !== "string" ||
			!hasDeviceGrant(sqlite, deviceCode, user.id, client.clientId)
		)
			throw new APIError("INTERNAL_SERVER_ERROR", {
				message: "OAuth grant binding is unavailable",
			});
		return { ancharr_grant: deviceGrantId(deviceCode) };
	}
	if (grantType !== "authorization_code" && grantType !== "refresh_token")
		return {};
	const body = ctx.body as { code?: unknown; refresh_token?: unknown };
	const source =
		grantType === "authorization_code" ? body.code : body.refresh_token;
	if (typeof source !== "string" || !source)
		throw new APIError("INTERNAL_SERVER_ERROR", {
			message: "OAuth grant binding is unavailable",
		});
	const digest = oauthTokenDigest(source);
	if (grantType === "authorization_code") return { ancharr_grant: digest };
	const grant = sqlite
		.prepare(
			"SELECT authorizationCodeId FROM oauthRefreshToken WHERE token = ? AND userId = ? AND clientId = ? AND authorizationCodeId IS NOT NULL",
		)
		.get(digest, user.id, client.clientId) as
		| { authorizationCodeId: string }
		| undefined;
	if (!grant)
		throw new APIError("INTERNAL_SERVER_ERROR", {
			message: "OAuth grant binding is unavailable",
		});
	return { ancharr_grant: grant.authorizationCodeId };
}

function oauthErrorBody(
	returned: unknown,
): Record<string, unknown> | undefined {
	if (
		returned instanceof Response ||
		!returned ||
		typeof returned !== "object" ||
		!("body" in returned) ||
		!returned.body ||
		typeof returned.body !== "object"
	)
		return undefined;
	return returned.body as Record<string, unknown>;
}

/** Only a person's own active member account may hand access to an application. */
function mayAuthorizeClients(userId: unknown, sessionId: unknown): boolean {
	return !!sqlite
		.prepare(
			`SELECT 1 FROM session s JOIN "user" u ON u.id = s.userId
			 WHERE s.id = ? AND u.id = ? AND s.impersonatedBy IS NULL
			   AND u.isAnonymous IS NOT 1 AND u.banned IS NOT 1
			   AND EXISTS (SELECT 1 FROM member m WHERE m.userId = u.id)`,
		)
		.get(sessionId, userId);
}

/** Every way to an authorization code stores it as a verification, so this check covers them all. */
function refusedAuthorizationCode(value: string): boolean {
	if (!value.startsWith("{")) return false;
	try {
		const code = JSON.parse(value) as Record<string, unknown>;
		return (
			code.type === "authorization_code" &&
			!mayAuthorizeClients(code.userId, code.sessionId)
		);
	} catch {
		return false;
	}
}

type PasswordlessAccount = {
	emailVerified: number;
	twoFactorEnabled: number;
	banned: number | null;
};

function passwordlessAccount(email: string): PasswordlessAccount | undefined {
	return sqlite
		.prepare(
			'SELECT emailVerified, twoFactorEnabled, banned FROM "user" WHERE lower(email) = ?',
		)
		.get(email.toLowerCase()) as PasswordlessAccount | undefined;
}

function passwordlessAllowed(email: string): boolean {
	const account = passwordlessAccount(email);
	return (
		!!account &&
		!account.banned &&
		Boolean(account.emailVerified) &&
		!account.twoFactorEnabled
	);
}

function magicLinkEmail(value: string): string | undefined {
	try {
		return z.object({ email: z.email() }).parse(JSON.parse(value)).email;
	} catch {
		return undefined;
	}
}

export function activeOAuthProviderIds(): Set<string> {
	const configured = configuredEnabledOAuthProviderIds();
	const currentFingerprint = readAuthConfigFingerprint();
	if (oauthSync.appliedFingerprint !== currentFingerprint) {
		return configured;
	}
	return new Set(
		oauthSync.publicProviders
			.map((provider) => provider.id)
			.filter((id) => configured.has(id)),
	);
}

/**
 * Saved, enabled OAuth provider IDs (regardless of transient discovery outages), used by Admin
 * lockout guards so an administrator's sole sign-in method cannot be deleted while an IdP is down.
 */
export function configuredEnabledOAuthProviderIds(): Set<string> {
	return listConfiguredEnabledOAuthProviderIds(
		sqlite,
		resolvedSecret,
		authOrigin,
		builtInOAuth.enabledProviders.map((p) => p.id),
		process.env,
	);
}

function hashSmsOtp(identifier: string, code: string): string {
	return createHmac("sha256", resolvedSecret)
		.update(`sms-otp:${identifier}:${code}`)
		.digest("base64url");
}

function sealStoredSmsOtp(identifier: string, code: string): void {
	const digest = hashSmsOtp(identifier, code);
	sqlite
		.prepare("UPDATE verification SET value = ? WHERE identifier = ?")
		.run(`hmac:${digest}:0`, identifier);
}

function verifyHashedSmsOtp(
	phoneNumber: string,
	code: string,
	isReset: boolean,
): boolean {
	const identifier = isReset
		? `phone-number-reset-${phoneNumber}`
		: `phone-number-otp-${phoneNumber}`;
	const row = sqlite
		.prepare(
			"SELECT id, value, expiresAt FROM verification WHERE identifier = ? ORDER BY createdAt DESC LIMIT 1",
		)
		.get(identifier) as
		| { id: string; value: string; expiresAt: number | string }
		| undefined;
	if (!row) return false;
	const expiresMs =
		typeof row.expiresAt === "number"
			? row.expiresAt
			: Date.parse(row.expiresAt);
	if (!Number.isFinite(expiresMs) || expiresMs < Date.now()) {
		sqlite.prepare("DELETE FROM verification WHERE id = ?").run(row.id);
		return false;
	}
	const parts = row.value.split(":");
	const isHashed = parts[0] === "hmac" && parts.length === 3;
	const storedDigest = isHashed ? parts[1] : parts[0];
	const attempts = Number(isHashed ? parts[2] : (parts[1] ?? 0));
	if (!Number.isSafeInteger(attempts) || attempts >= 3) {
		sqlite.prepare("DELETE FROM verification WHERE id = ?").run(row.id);
		throw new APIError("FORBIDDEN", {
			code: "TOO_MANY_ATTEMPTS",
			message: "Too many attempts",
		});
	}
	const candidate = isHashed ? hashSmsOtp(identifier, code) : code;
	const expectedBuf = Buffer.from(storedDigest ?? "");
	const actualBuf = Buffer.from(candidate);
	const matched =
		expectedBuf.length === actualBuf.length &&
		timingSafeEqual(expectedBuf, actualBuf);
	if (!matched) {
		const nextAttempts = attempts + 1;
		sqlite
			.prepare("UPDATE verification SET value = ? WHERE id = ?")
			.run(
				isHashed
					? `hmac:${storedDigest}:${nextAttempts}`
					: `${storedDigest}:${nextAttempts}`,
				row.id,
			);
		return false;
	}
	return true;
}

function revokeTrustedDevices(userId: string): void {
	sqlite
		.prepare(
			"DELETE FROM verification WHERE identifier LIKE 'trust-device-%' AND value = ?",
		)
		.run(userId);
}

/** The session a usable header names: null when it names none, undefined without such a header. */
async function headerSession(
	ctx: Parameters<typeof getSessionFromCtx>[0],
): Promise<Awaited<ReturnType<typeof getSessionFromCtx>> | undefined> {
	if (
		ctx.request?.headers.has("authorization") ||
		ctx.headers?.has("authorization")
	) {
		for (const { handler } of bearerPlugin.hooks.before) {
			const read = (await handler({
				...ctx,
				returnHeaders: false,
			} as Parameters<typeof handler>[0])) as
				| { context?: { headers?: Headers } }
				| undefined;
			if (read?.context?.headers) {
				const session = (await auth.api.getSession({
					headers: read.context.headers,
				})) as Awaited<ReturnType<typeof getSessionFromCtx>>;
				ctx.context.session = session;
				return session;
			}
		}
	}
	return undefined;
}

/**
 * The session the endpoint will use. Better Auth reads one in an Authorization header only after
 * Ancharr's own checks, and then it wins over a cookie, so it is read here the same way first. It
 * also takes the place of a cookie's session read before, which the endpoint would use otherwise.
 */
async function requestSession(
	ctx: Parameters<typeof getSessionFromCtx>[0],
): ReturnType<typeof getSessionFromCtx> {
	const sent = await headerSession(ctx);
	return sent !== undefined
		? sent
		: (ctx.context.session ?? getSessionFromCtx(ctx));
}

/** Everything that adds or changes a way to sign in, for oneself or for somebody else. */
const signInMethodPaths = new Set([
	"/passkey/generate-register-options",
	"/passkey/verify-registration",
	"/link-social",
	"/oauth2/link",
	"/phone-number/verify",
	"/change-email",
	"/email-otp/request-email-change",
	"/email-otp/change-email",
	"/admin/create-user",
	"/admin/update-user",
	"/admin/set-role",
	"/admin/set-user-password",
]);

/** The open session that a new one of the same person takes the place of. */
function replacedSession(
	open: { session: { id: string; userId: string } } | null | undefined,
	userId: string,
): { madeBy?: string | null } | undefined {
	if (open?.session.userId !== userId) return undefined;
	return (
		(sqlite
			.prepare("SELECT madeBy FROM session WHERE id = ?")
			.get(open.session.id) as { madeBy: string | null } | undefined) ??
		// A new password removes the old row first.
		(open.session as { madeBy?: string | null })
	);
}

function refuse(reason: string | undefined): void {
	if (reason) throw new APIError("FORBIDDEN", { message: reason });
}

const baseOptions = {
	appName: "Ancharr",
	baseURL: authOrigin,
	secret: resolvedSecret,
	database: sqlite,
	trustedOrigins: [
		authOrigin,
		...localOrigins.filter((origin) => origin !== authOrigin),
		...(oauthProxyConfig?.productionURL &&
		oauthProxyConfig.productionURL !== authOrigin
			? [oauthProxyConfig.productionURL]
			: []),
		...(oauthProxyConfig?.currentURL &&
		oauthProxyConfig.currentURL !== authOrigin
			? [oauthProxyConfig.currentURL]
			: []),
	],
	session: {
		expiresIn: sessionPolicy.expiresIn,
		updateAge: sessionPolicy.updateAge,
		freshAge: sessionPolicy.freshAge,
		cookieCache: { enabled: sessionPolicy.cookieCacheEnabled },
		storeSessionInDatabase: sessionPolicy.storeSessionInDatabase,
		// The endpoint that made the session, so that a machine's is never taken for a person's.
		additionalFields: {
			madeBy: {
				type: "string",
				required: false,
				input: false,
			},
		},
	},
	// Better Auth limits by the address Ancharr resolved (trusted-proxy aware) and leaves
	// Ancharr's failure-counted paths to Ancharr's own guardAuthRequest limiter.
	advanced: {
		useSecureCookies: url.protocol === "https:",
		ipAddress: { ipAddressHeaders: [clientAddressHeader] },
	},
	rateLimit: {
		storage: sessionPolicy.rateLimitStorage,
		customRules: Object.fromEntries(
			guardedAuthPaths.map((guardedPath) => [guardedPath, false as const]),
		),
	},
	account: {
		encryptOAuthTokens: true,
		// Explicit linking only from a signed-in, fresh session: never auto-link on OAuth email
		// match, because trustedProviders bypasses provider email-verification checks.
		accountLinking: {
			enabled: true,
			disableImplicitLinking: true,
			trustedProviders: [],
			allowDifferentEmails: false,
		},
	},
	socialProviders: builtInOAuth.socialProviders,
	telemetry: { enabled: false },
	databaseHooks: {
		verification: {
			create: {
				before: async (verification) => {
					const prefix = "sign-in-otp-";
					if (
						verification.identifier.startsWith(prefix) &&
						!passwordlessAllowed(verification.identifier.slice(prefix.length))
					)
						return false;
					const resetPrefix = "forget-password-otp-";
					if (
						verification.identifier.startsWith(resetPrefix) &&
						isUserBannedByEmail(
							sqlite,
							verification.identifier.slice(resetPrefix.length),
						)
					)
						return false;
					if (refusedAuthorizationCode(verification.value)) return false;
				},
			},
		},
		session: {
			create: {
				before: async (session, ctx) => {
					const row = sqlite
						.prepare('SELECT banned FROM "user" WHERE id = ?')
						.get(session.userId) as { banned: number | null } | undefined;
					if (row?.banned) return false;
					return {
						data: {
							...session,
							madeBy: sessionOrigin(
								ctx?.path,
								replacedSession(ctx?.context.session, session.userId),
							),
							activeOrganizationId: defaultOrganization(
								session.userId,
								ctx?.request?.headers.get("X-Ancharr-Expected-Organization"),
							),
						},
					};
				},
			},
		},
		user: {
			create: {
				after: async (user, ctx) => {
					const creator = ctx?.context.session;
					joinCreatorsOrganization(
						user,
						creator
							? {
									user: creator.user,
									organizationId: creator.session.activeOrganizationId,
								}
							: undefined,
					);
				},
			},
		},
	},
	disabledPaths: [
		"/is-username-available",
		...(!jwtEnabled ? ["/token"] : []),
		...(!jwtEnabled && !oauthProviderConfig.enabled ? ["/jwks"] : []),
		...unauditedOAuthClientPaths,
		...deviceApprovalPaths,
		// Without a listed device client no code may ever become a session.
		...(!deviceAuthorizationConfig.sessionClients.length
			? ["/device/token"]
			: []),
		...(!oneTimeTokenEnabled
			? ["/one-time-token/generate", "/one-time-token/verify"]
			: []),
		...(!oauthProxyConfig
			? ["/oauth-proxy-callback", "/callback/:id/oauth-proxy"]
			: []),
	],
	user: {
		deleteUser: {
			enabled: true,
			beforeDelete: async (user) => {
				assertCanDeleteUser(sqlite, user.id, OWNER_ROLE);
			},
			afterDelete: async (user) => {
				cleanupDeletedAccountState(sqlite, user.id);
				forgetAccount(user.id);
			},
		},
		changeEmail: {
			enabled: true,
			sendChangeEmailConfirmation: async ({ user, newEmail, url }) => {
				if (isUserBannedByEmail(sqlite, user.email)) return;
				deliverAuthEmail({
					kind: "change-email-confirmation",
					to: user.email,
					subject: "Approve your Ancharr email change",
					text: `Approve changing your Ancharr email to ${newEmail}:\n\n${url}\n\nIf you did not request this, ignore this email.`,
				});
			},
		},
	},
	emailVerification: {
		sendOnSignUp: true,
		sendVerificationEmail: async ({ user, url }) => {
			if (isUserBannedByEmail(sqlite, user.email)) return;
			deliverAuthEmail({
				kind: "email-verification",
				to: user.email,
				subject: "Verify your Ancharr email",
				text: `Verify your Ancharr email:\n\n${url}\n\nIf you did not request this, ignore this email.`,
			});
		},
	},
	emailAndPassword: {
		enabled: true,
		// Only /api/setup creates the first owner; admins create everyone else.
		disableSignUp: true,
		minPasswordLength: 12,
		maxPasswordLength: 128,
		revokeSessionsOnPasswordReset: true,
		onPasswordReset: async ({ user }) => {
			revokeTrustedDevices(user.id);
			revokeUserOAuthGrants(sqlite, user.id);
		},
		requireEmailVerification:
			process.env.ANCHARR_REQUIRE_EMAIL_VERIFICATION === "true",
		sendResetPassword: async ({ user, url }) => {
			if (isUserBannedByEmail(sqlite, user.email)) return;
			deliverAuthEmail({
				kind: "password-reset",
				to: user.email,
				subject: "Reset your Ancharr password",
				text: `Reset your Ancharr password:\n\n${url}\n\nIf you did not request this, ignore this email.`,
			});
		},
	},
	hooks: {
		before: createAuthMiddleware(async (ctx) => {
			pruneExpiredSessionsThrottled(sqlite);
			const live = liveSettings();
			// Dynamically gated endpoints return 404 when disabled so Admin Panel toggles take effect live.
			if (
				ctx.path === "/admin/impersonate-user" &&
				!live.impersonationEnabled
			) {
				throw new APIError("NOT_FOUND", { message: "Not found" });
			}
			if (ctx.path.startsWith("/multi-session/") && !live.multiSessionEnabled) {
				throw new APIError("NOT_FOUND", { message: "Not found" });
			}
			// Enforce same-origin checks on all auth mutations (except OAuth form_post callbacks).
			if (
				ctx.request &&
				ctx.request.method !== "GET" &&
				ctx.request.method !== "HEAD" &&
				!ctx.path.startsWith("/callback/") &&
				!ctx.path.startsWith("/oauth2/callback/") &&
				!oauthCrossSitePostPaths.includes(ctx.path)
			) {
				const reqOrigin = ctx.request.headers.get("origin");
				const fetchSite = ctx.request.headers.get("sec-fetch-site");
				const allowedOrigins = new Set(baseOptions.trustedOrigins);
				if (
					(reqOrigin && !allowedOrigins.has(reqOrigin)) ||
					(fetchSite && fetchSite !== "same-origin") ||
					(ctx.path === "/oauth2/end-session/confirm" &&
						!reqOrigin &&
						!fetchSite)
				) {
					throw new APIError("FORBIDDEN", {
						message: "Cross-origin auth request rejected",
					});
				}
			}
			if (
				!bearerEnabled &&
				!oauthAuthorizationHeaderPaths.has(ctx.path) &&
				(ctx.request?.headers.has("authorization") ||
					ctx.headers?.has("authorization"))
			)
				throw new APIError("FORBIDDEN", {
					message: "Bearer sessions are not enabled",
				});
			const browserOrganizationWrite =
				ctx.request &&
				!["GET", "HEAD"].includes(ctx.request.method) &&
				(ctx.path === "/admin/create-user" ||
					ctx.path.startsWith("/organization/"));
			if (browserOrganizationWrite) {
				const sent = await headerSession(ctx);
				const session = sent !== undefined ? sent : await requestSession(ctx);
				const expected = ctx.request?.headers.get(
					"X-Ancharr-Expected-Organization",
				);
				// Only a page can show another organization than the session has open. A device, whose session
				// came in the header, shows none and need not name one; a wrong name is refused. Any other
				// Authorization header, such as a proxy's Basic sign-in, leaves the cookie's page a page.
				const device = expected === null && !!sent;
				const activeOrganization = session
					? sessionOrganization(
							session.user,
							session.session.activeOrganizationId,
						)?.id
					: undefined;
				if (activeOrganization && !device && expected !== activeOrganization)
					throw new APIError("CONFLICT", {
						message:
							"Another organization is open now, or Ancharr was updated. Reload this page before you change anything.",
					});
			}

			if (ctx.path === "/oauth2/register")
				enforceDynamicRegistrationPolicy(ctx.body);
			// RFC 7009: a wrong hint must not leave the token alive behind a 200.
			if (ctx.path === "/oauth2/revoke" && ctx.body)
				delete (ctx.body as { token_type_hint?: unknown }).token_type_hint;
			if (ctx.path === "/oauth2/token") enforceCanonicalGrantType(ctx.body);
			if (ctx.path === "/oauth2/authorize" || ctx.path === "/oauth2/token")
				enforceOAuthRequestPolicy(ctx.query, ctx.body);
			// The plugin sets authorizeSettings when it resumes a signed request that passed here before.
			if (ctx.path === "/oauth2/authorize" && !("authorizeSettings" in ctx))
				enforceMcpAuthorizationPolicy(mcpResource, ctx.query, ctx.body);
			if (ctx.path === "/device/code") {
				pruneExpiredDeviceCodes(sqlite);
				const asked = await readDeviceRequest(ctx.request, ctx.body);
				enforceDeviceRequestPolicy(sqlite, deviceAuthorizationConfig, asked);
				enforceMcpAuthorizationPolicy(mcpResource, {
					scope: asked.scopes.join(" "),
					resource: asked.resources,
				});
			}
			const collecting = deviceCodeExchange(ctx.path, ctx.body);
			if (collecting !== undefined)
				assertDeviceApprovalStands(
					sqlite,
					collecting,
					ctx.path === "/device/token",
				);
			if (
				oauthConsentPaths.has(ctx.path) ||
				deviceApprovalPaths.includes(ctx.path)
			) {
				const session = await requestSession(ctx);
				if (
					session &&
					!mayAuthorizeClients(session.user.id, session.session.id)
				)
					throw new APIError("FORBIDDEN", {
						error: "access_denied",
						error_description: "This session cannot authorize applications",
					});
			}

			// Otherwise a machine's session could make itself a way to sign in, and come back as a person.
			if (signInMethodPaths.has(ctx.path)) {
				const session = await requestSession(ctx);
				// No browser page sends a session in a header.
				if (
					ctx.request?.headers.has("authorization") ||
					ctx.headers?.has("authorization") ||
					(session && !belongsToPerson(session.session.id))
				)
					throw new APIError("FORBIDDEN", {
						code: "SESSION_NOT_FRESH",
						message: "Sign in again first.",
					});
			}

			// T088: Enforce One Tap same-origin request checks and closed sign-up.
			if (ctx.path === "/one-tap/callback") {
				if (!live.oneTapEnabled || !live.oneTapClientId) {
					throw new APIError("NOT_FOUND", {
						message: "Google One Tap is not enabled",
					});
				}
				oneTapPluginOptions.clientId = live.oneTapClientId;
				const reqOrigin = ctx.request?.headers.get("origin");
				const fetchSite = ctx.request?.headers.get("sec-fetch-site");
				if (
					(reqOrigin && reqOrigin !== authOrigin) ||
					(fetchSite && fetchSite !== "same-origin")
				) {
					throw new APIError("FORBIDDEN", {
						message: "Cross-origin One Tap request rejected",
					});
				}
			}

			// T086/T087: Refuse public sign-up flag on social/generic OAuth initiation.
			if (ctx.path === "/sign-in/social" && ctx.body) {
				const body = ctx.body as { requestSignUp?: unknown };
				if (body.requestSignUp === true) {
					body.requestSignUp = false;
				}
			}

			if (
				ctx.path === "/organization/create-role" ||
				ctx.path === "/organization/update-role"
			) {
				const body = (ctx.body ?? {}) as {
					permission?: unknown;
					data?: { permission?: unknown };
				};
				// Look at the very field the endpoint reads.
				refuse(
					customRoleRefusal(
						ctx.path === "/organization/create-role"
							? body.permission
							: body.data?.permission,
					),
				);
			}
			if (ctx.path === "/organization/leave") {
				const session = await requestSession(ctx);
				const id = (ctx.body as { organizationId?: unknown } | undefined)
					?.organizationId;
				if (session && typeof id === "string")
					refuse(memberChangeRefusal(id, session.user.id));
			}

			// T077: Protect against removing the user's final usable sign-in method.
			// Only currently enabled OAuth providers count as usable methods.
			if (ctx.path === "/passkey/delete-passkey") {
				const session = await requestSession(ctx);
				const passkeyId = (ctx.body as { id?: unknown } | undefined)?.id;
				if (session?.user.id && typeof passkeyId === "string" && passkeyId) {
					assertNotRemovingFinalAuthMethod(
						sqlite,
						session.user.id,
						{ kind: "passkey", passkeyId },
						activeOAuthProviderIds(),
					);
				}
			}
			if (ctx.path === "/unlink-account") {
				const session = await requestSession(ctx);
				const body = (ctx.body ?? {}) as {
					providerId?: unknown;
					accountId?: unknown;
				};
				if (session?.user.id) {
					assertNotRemovingFinalAuthMethod(
						sqlite,
						session.user.id,
						{
							kind: "account",
							providerId:
								typeof body.providerId === "string"
									? body.providerId
									: undefined,
							accountId:
								typeof body.accountId === "string" ? body.accountId : undefined,
						},
						activeOAuthProviderIds(),
					);
				}
			}
			// T086/T087: Explicit social account linking requires a signed-in, fresh session.
			if (ctx.path === "/link-social") {
				const session = await requestSession(ctx);
				if (session?.session) {
					assertFreshSession(session.session.createdAt, sessionPolicy.freshAge);
				}
			}
			if (ctx.path === "/delete-user") {
				const session = await requestSession(ctx);
				if (session?.user.id) {
					assertCanDeleteUser(sqlite, session.user.id, OWNER_ROLE);
					const body = (ctx.body ?? {}) as {
						password?: unknown;
						token?: unknown;
					};
					const hasPassword =
						typeof body.password === "string" && body.password.length > 0;
					const hasToken =
						typeof body.token === "string" && body.token.length > 0;
					if (!hasPassword && !hasToken) {
						const createdAt =
							session.session.createdAt instanceof Date
								? session.session.createdAt.getTime()
								: Number(new Date(session.session.createdAt));
						const ageSeconds = (Date.now() - createdAt) / 1000;
						if (
							!Number.isFinite(ageSeconds) ||
							ageSeconds > sessionPolicy.freshAge
						) {
							throw new APIError("BAD_REQUEST", {
								code: "SESSION_EXPIRED",
								message: "Session is not fresh",
							});
						}
					}
				}
			}

			if (
				(ctx.path.startsWith("/phone-number/") ||
					ctx.path === "/sign-in/phone-number") &&
				(!live.phoneEnabled || !authSmsConfigured())
			)
				throw new APIError("FORBIDDEN", {
					message: "Phone sign-in is not enabled",
				});
			// Require a fresh session when enrolling or changing a phone number on an existing account.
			if (
				ctx.path === "/phone-number/send-otp" ||
				ctx.path === "/phone-number/verify"
			) {
				const session = await requestSession(ctx);
				if (session?.session) {
					assertFreshSession(session.session.createdAt, sessionPolicy.freshAge);
				}
			}
			if (ctx.path === "/phone-number/verify") ctx.body.disableSession = true;
			// Banned users must never reset passwords by SMS.
			if (ctx.path === "/phone-number/reset-password") {
				const phone = (ctx.body as { phoneNumber?: unknown } | undefined)
					?.phoneNumber;
				if (typeof phone === "string" && isUserBannedByPhone(sqlite, phone)) {
					throw new APIError("BAD_REQUEST", {
						code: "INVALID_OTP",
						message: "Invalid OTP",
					});
				}
			}
			// Banned users must never complete email OTP password resets; request endpoints
			// silently suppress delivery and return the same 200 response as unknown addresses.
			if (ctx.path === "/email-otp/reset-password") {
				const email = (ctx.body as { email?: unknown } | undefined)?.email;
				if (typeof email === "string" && isUserBannedByEmail(sqlite, email)) {
					throw new APIError("BAD_REQUEST", {
						code: "INVALID_OTP",
						message: "Invalid OTP",
					});
				}
			}
			if (
				(ctx.path.startsWith("/email-otp/") ||
					ctx.path === "/sign-in/email-otp" ||
					ctx.path === "/forget-password/email-otp") &&
				(!live.emailOtpEnabled || !authEmailConfigured())
			)
				throw new APIError("FORBIDDEN", {
					message: "Email one-time codes are not enabled",
				});
			if (ctx.path === "/sign-in/email-otp") {
				const email = (ctx.body as { email?: unknown }).email;
				if (typeof email !== "string" || !passwordlessAllowed(email)) {
					if (typeof email === "string")
						await ctx.context.internalAdapter.deleteVerificationByIdentifier(
							`sign-in-otp-${email.toLowerCase()}`,
						);
					throw new APIError("BAD_REQUEST", {
						code: "INVALID_OTP",
						message: "Invalid OTP",
					});
				}
			}
			if (
				(ctx.path === "/sign-in/magic-link" ||
					ctx.path === "/magic-link/verify") &&
				(!live.magicLinkEnabled || !authEmailConfigured())
			)
				throw new APIError("FORBIDDEN", {
					message: "Email sign-in links are not enabled",
				});
			if (ctx.path === "/magic-link/verify") {
				const token = (ctx.query as { token?: unknown }).token;
				if (typeof token === "string" && token) {
					const identifier = `magic-link:${createHash("sha256").update(token).digest("base64url")}`;
					const pending = sqlite
						.prepare("SELECT value FROM verification WHERE identifier = ?")
						.get(identifier) as { value: string } | undefined;
					const email = pending && magicLinkEmail(pending.value);
					if (email && !passwordlessAllowed(email))
						sqlite
							.prepare("DELETE FROM verification WHERE identifier = ?")
							.run(identifier);
				}
			}
			if (ctx.path === "/sign-in/username" && !live.usernameEnabled)
				throw new APIError("FORBIDDEN", {
					message: "Username sign-in is not enabled",
				});
			if (
				ctx.path === "/sign-in/anonymous" &&
				(!live.anonymousEnabled || needsSetup())
			)
				throw new APIError("FORBIDDEN", {
					message: needsSetup()
						? "Create the owner account before starting a guest session"
						: "Guest sessions are not enabled",
				});
			await checkBreachedPassword(ctx.path, ctx.body, live.hibpMode);
			if (
				ctx.request &&
				[
					"/request-password-reset",
					"/send-verification-email",
					"/change-email",
				].includes(ctx.path) &&
				!authEmailConfigured()
			) {
				throw new APIError("SERVICE_UNAVAILABLE", {
					message: "Email delivery is not configured",
				});
			}
			// Keys are issued only through Ancharr's owner-only routes calling auth.api.
			if (ctx.request && ctx.path.startsWith("/api-key")) {
				throw new APIError("FORBIDDEN", {
					message: "API keys are managed by Ancharr",
				});
			}
		}),
		after: createAuthMiddleware(async (ctx) => {
			if (
				ctx.path === "/oauth2/token" &&
				(ctx.body as { grant_type?: unknown } | undefined)?.grant_type ===
					"authorization_code"
			) {
				const body = ctx.body as { code?: unknown };
				if (
					typeof body.code === "string" &&
					oauthErrorBody(ctx.context.returned)?.error === "invalid_grant"
				)
					deleteConsumedOAuthCodeGrant(sqlite, oauthTokenDigest(body.code));
			}
			const deviceCode = deviceCodeExchange(ctx.path, ctx.body);
			if (deviceCode !== undefined) {
				const returned = ctx.context.returned;
				if (oauthErrorBody(returned)?.error === "slow_down")
					slowDeviceCodePolling(sqlite, deviceCode);
				else if (
					typeof deviceCode === "string" &&
					returned &&
					typeof returned === "object" &&
					"access_token" in returned
				) {
					const access = returned.access_token;
					const refresh =
						"refresh_token" in returned ? returned.refresh_token : undefined;
					// Nothing is delivered unless the approval still stood once everything was made:
					// the session a code became, or every token the provider stored. A signed access
					// token is the one kind it does not store.
					if (
						ctx.path === "/device/token"
							? typeof access !== "string" ||
								!settleDeviceSession(sqlite, access)
							: !settleDeviceTokens(sqlite, deviceCode, {
									access:
										typeof access === "string" && !signedToken.test(access)
											? oauthTokenDigest(access)
											: undefined,
									refresh:
										typeof refresh === "string"
											? oauthTokenDigest(refresh)
											: undefined,
								})
					)
						throw new APIError("BAD_REQUEST", {
							error: "access_denied",
							error_description: "Access denied",
						});
				}
			}
			if (ctx.path === "/admin/remove-user") {
				const { returned } = ctx.context;
				const refused =
					returned instanceof APIError ||
					(returned instanceof Response && !returned.ok);
				const userId = (ctx.body as { userId?: unknown } | undefined)?.userId;
				if (!refused && typeof userId === "string") forgetAccount(userId);
			}
			if (ctx.path === "/oauth2/introspect") {
				const returned = ctx.context.returned;
				if (
					returned &&
					typeof returned === "object" &&
					!(returned instanceof Response) &&
					!(returned instanceof APIError) &&
					"active" in returned &&
					returned.active === true &&
					!isOAuthTokenActive(
						sqlite,
						returned as OAuthAccessTokenClaims & { active: true },
					)
				)
					ctx.context.returned = { active: false };
			}
			if (ctx.path === "/oauth2/revoke") {
				ctx.setHeader("Cache-Control", "no-store");
				const returned = ctx.context.returned;
				const errorBody = oauthErrorBody(returned);
				if (
					(errorBody?.error === "invalid_request" &&
						[
							"token not found",
							"Invalid access token",
							"refresh token revoked",
						].includes(String(errorBody.error_description))) ||
					(errorBody?.error === "invalid_token" &&
						errorBody.error_description === "refresh token not found")
				)
					ctx.context.returned = new Response(null, {
						status: 200,
						headers: { "Cache-Control": "no-store" },
					});
			}
			if (
				ctx.path === "/admin/set-user-password" ||
				ctx.path === "/admin/revoke-user-sessions"
			) {
				const returned = ctx.context.returned;
				if (
					returned instanceof APIError ||
					(returned instanceof Response && !returned.ok)
				)
					return;
				const userId = (ctx.body as { userId?: unknown } | undefined)?.userId;
				if (typeof userId === "string" && userId) {
					if (ctx.path === "/admin/set-user-password") {
						await ctx.context.internalAdapter.deleteUserSessions(userId);
						revokeTrustedDevices(userId);
					}
					revokeUserOAuthGrants(sqlite, userId);
				}
			}
			if (
				[
					"/change-password",
					"/revoke-other-sessions",
					"/revoke-sessions",
				].includes(ctx.path)
			) {
				const { returned, session } = ctx.context;
				const refused =
					returned instanceof APIError ||
					(returned instanceof Response && !returned.ok);
				if (!refused && session) revokeUserOAuthGrants(sqlite, session.user.id);
			}
			if (ctx.path === "/oauth2/register") {
				const returned = ctx.context.returned;
				const clientId =
					returned && typeof returned === "object" && "client_id" in returned
						? returned.client_id
						: undefined;
				if (typeof clientId === "string") {
					// Loaded here because the journal itself needs this module.
					const { auditAction } = await import("#/lib/actions/journal.server");
					const record = () =>
						auditAction("ui", "oauth_client.register", "ok", clientId);
					const session = await getSessionFromCtx(ctx);
					if (session) runAsSignedInUser(session, record);
					else record();
				}
			}
			if (ctx.path === "/one-time-token/generate") {
				// Whoever holds the token gets this very session, and that need not be a person.
				const { returned } = ctx.context;
				const session = await getSessionFromCtx(ctx);
				if (session && !(returned instanceof APIError))
					sqlite
						.prepare("UPDATE session SET madeBy = ? WHERE id = ?")
						.run(ctx.path, session.session.id);
			}
			if (
				bearerEnabled ||
				[
					"/token",
					"/one-time-token/generate",
					"/one-time-token/verify",
				].includes(ctx.path)
			)
				ctx.setHeader("Cache-Control", "no-store");
		}),
	},
	plugins: [
		// Start empty so a silent/unreachable external IdP never delays server startup or healthcheck;
		// saved Generic OAuth providers are loaded asynchronously with strict timeouts after authReady.
		genericOAuth({ config: [] }),
		jwt({
			disableSettingJwtHeader: true,
			jwks: {
				rotationInterval: jwtRotationSeconds,
				gracePeriod: 30 * 86_400,
			},
			jwt: {
				expirationTime: "15m",
				definePayload: ({ user }) => ({ id: user.id, role: user.role }),
			},
		}),
		configuredBearer,
		configuredMultiSession,
		oneTimeToken({ storeToken: "hashed", expiresIn: 3 }),
		phoneNumber({
			phoneNumberValidator: (phone) => /^\+[1-9]\d{7,14}$/.test(phone),
			expiresIn: 300,
			allowedAttempts: 3,
			requireVerification: true,
			verifyOTP: ({ phoneNumber, code }, ctx) => {
				const isReset = ctx?.path === "/phone-number/reset-password";
				if (isUserBannedByPhone(sqlite, phoneNumber)) return false;
				return verifyHashedSmsOtp(phoneNumber, code, isReset);
			},
			sendOTP: ({ phoneNumber, code }) => {
				if (isUserBannedByPhone(sqlite, phoneNumber)) return;
				sealStoredSmsOtp(`phone-number-otp-${phoneNumber}`, code);
				deliverAuthSms({ kind: "phone-verification", to: phoneNumber, code });
			},
			sendPasswordResetOTP: ({ phoneNumber, code }) => {
				if (isUserBannedByPhone(sqlite, phoneNumber)) return;
				sealStoredSmsOtp(`phone-number-reset-${phoneNumber}`, code);
				deliverAuthSms({ kind: "password-reset", to: phoneNumber, code });
			},
		}),
		emailOTP({
			disableSignUp: true,
			expiresIn: 300,
			allowedAttempts: 3,
			resendStrategy: "rotate",
			storeOTP: "hashed",
			changeEmail: { enabled: true, verifyCurrentEmail: true },
			sendVerificationOTP: async ({ email, otp, type }) => {
				if (isUserBannedByEmail(sqlite, email)) return;
				if (type === "sign-in" && !passwordlessAllowed(email)) return;
				deliverAuthEmail({
					kind: "email-otp",
					to: email,
					subject: "Your Ancharr verification code",
					text: `Your Ancharr ${type} code is ${otp}.\n\nIt expires in five minutes. Do not share it.`,
				});
			},
		}),
		magicLink({
			disableSignUp: true,
			storeToken: "hashed",
			expiresIn: 300,
			sendMagicLink: async ({ email, url }) => {
				const account = passwordlessAccount(email);
				if (!account || account.banned) return;
				const allowed =
					Boolean(account.emailVerified) && !account.twoFactorEnabled;
				deliverAuthEmail({
					kind: "magic-link",
					to: email,
					subject: allowed
						? "Sign in to Ancharr"
						: "Ancharr email sign-in is unavailable",
					text: allowed
						? `Sign in to Ancharr:\n\n${url}\n\nThis single-use link expires in five minutes.`
						: "This account cannot use email sign-in links. Verify your email and use your configured sign-in methods.",
				});
			},
		}),
		username({ immutableUsername: true }),
		anonymous({
			// Guest changes are sample-only and never copy into a private account.
			onLinkAccount: async () => undefined,
		}),
		admin({
			defaultRole: "user",
			adminRoles: [OWNER_ROLE],
			impersonationSessionDuration: 3600,
		}),
		organization({
			ac: organizationAc,
			roles: organizationRoles,
			dynamicAccessControl: { enabled: true },
			teams: {
				enabled: true,
				defaultTeam: { enabled: false },
				allowRemovingAllTeams: true,
			},
			// Whoever manages an organization can make this server contact addresses on its network.
			allowUserToCreateOrganization: async (user) =>
				isServerAdmin({ role: user.role }),
			invitationExpiresIn: 7 * 24 * 60 * 60,
			sendInvitationEmail: async ({ email, organization, inviter }) => {
				if (!authEmailConfigured() || isUserBannedByEmail(sqlite, email))
					return;
				deliverAuthEmail({
					kind: "organization-invitation",
					to: email,
					subject: `Join ${organization.name} on Ancharr`,
					text: `${inviter.user.name} invited you to ${organization.name} on Ancharr.\n\nSign in with this email address, then open Account to accept:\n\n${authOrigin}/#settings\n\nWithout an account, ask the server administrator for one. The invitation expires in seven days.`,
				});
			},
			organizationHooks: {
				beforeCancelInvitation: async ({ invitation, cancelledBy }) => {
					if (!roleNames(invitation.role).includes("owner")) return;
					const role = organizationAccess(
						cancelledBy,
						invitation.organizationId,
					)?.role;
					if (!roleNames(role ?? "").includes("owner"))
						refuse(
							"Only an organization owner can cancel an owner invitation.",
						);
				},
				beforeRemoveMember: async ({ member }) =>
					refuse(memberChangeRefusal(member.organizationId, member.userId)),
				beforeUpdateMemberRole: async ({ member }) =>
					refuse(memberChangeRefusal(member.organizationId, member.userId)),
				beforeDeleteOrganization: async ({ organization }) => {
					if (organization.id === HOME_ORGANIZATION)
						refuse("The home organization cannot be deleted.");
					await stopOrganization(organization.id);
				},
				afterDeleteOrganization: ({ organization }) =>
					closeDeletedOrganization(organization.id),
			},
		}),
		twoFactor({
			issuer: "Ancharr",
			trustDeviceMaxAge: 30 * 24 * 60 * 60,
			twoFactorCookieMaxAge: 10 * 60,
			backupCodeOptions: { storeBackupCodes: "encrypted" },
		}),
		passkey({
			rpID: url.hostname,
			rpName: "Ancharr",
			origin: authOrigin,
			authenticatorSelection: {
				residentKey: "preferred",
				userVerification: passkeyUserVerification,
			},
			registration: { supportedAlgorithmIDs: [-8, -7, -257] },
		}),
		// The metadata names the organization a key belongs to. Only the server can set it.
		apiKey({ enableSessionForAPIKeys: false, enableMetadata: true }),
		lastLoginMethod({
			storeInDatabase: false,
			customResolveMethod: (ctx) => {
				if (ctx.path === "/sign-in/username") return "username";
				if (ctx.path === "/sign-in/phone-number") return "phone";
				if (ctx.path === "/sign-in/anonymous") return "anonymous";
				return null;
			},
		}),
		{
			id: "ancharr-last-admin",
			hooks: {
				before: [{ matcher: () => true, handler: lastAdminGuard(OWNER_ROLE) }],
			},
		},
	],
} satisfies BetterAuthOptions;

/** What a session may do. The browser shows and hides by it; the server asks anew each time. */
interface SessionAccess {
	/** Runs this server: accounts, sign-in settings and new organizations. */
	canManageUsers: boolean;
	/** The organization the session works in, or null when none is open to this person. */
	organization?: OrganizationAccess | null;
}
const accessOf = (access: SessionAccess): SessionAccess => access;

const options = {
	...baseOptions,
	plugins: [
		...baseOptions.plugins,
		...(oauthProviderConfig.enabled
			? [
					configuredOAuthProvider,
					...(clientMetadataOrigins.length ? [clientMetadataDocuments] : []),
					{
						// A client on a sibling host posts with cookies, which the origin check refuses.
						id: "ancharr-oauth-posts",
						init: () => ({
							context: { skipOriginCheck: oauthCrossSitePostPaths },
						}),
					},
				]
			: []),
		...(deviceAuthorizationConfig.enabled
			? [configuredDeviceAuthorization]
			: []),
		customSession(
			async ({ user, session }) => ({
				user,
				session,
				access: accessOf({
					canManageUsers:
						!user.isAnonymous && !user.banned && isServerAdmin(user),
					organization:
						sessionOrganization(user, session.activeOrganizationId) ?? null,
				}),
			}),
			baseOptions,
		),
		oneTap(oneTapPluginOptions),
		...(oauthProxyConfig
			? [
					oAuthProxy({
						secret: oauthProxyConfig.secret,
						productionURL: oauthProxyConfig.productionURL,
						currentURL: oauthProxyConfig.currentURL,
						maxAge: oauthProxyConfig.maxAge,
					}),
				]
			: []),
		...(configuredCaptcha ? [configuredCaptcha.plugin] : []),
	],
} satisfies BetterAuthOptions;

/** The plugin answers its metadata before any hook runs, so what it overstates is corrected here. */
async function withAccurateMetadata(
	request: Request,
	response: Response,
): Promise<Response> {
	if (
		!oauthProviderConfig.enabled ||
		request.method !== "GET" ||
		!response.ok ||
		!new URL(request.url).pathname.includes("/.well-known/")
	)
		return response;
	return Response.json(
		{
			...((await response.json()) as Record<string, unknown>),
			...oauthMetadataOverrides,
		},
		{ headers: response.headers },
	);
}

function createFreshAuth() {
	const instance = betterAuth(options);
	const baseHandler = instance.handler.bind(instance);
	return Object.assign(instance, {
		handler: async (request: Request): Promise<Response> => {
			await ensureAuthConfigFresh();
			return withAccurateMetadata(request, await baseHandler(request));
		},
	});
}

/** The Better Auth server instance; await {@link authReady} before calling it. */
export const auth = createFreshAuth();

/** A signed-in user and session as returned by auth.api.getSession. */
export type AuthSession = typeof auth.$Infer.Session;

type BetterAuthSocialProviderInstance = Awaited<
	typeof auth.$context
>["socialProviders"][number];

function readAuthConfigFingerprint(): string {
	const hash = createHash("sha256");
	try {
		const providers = sqlite
			.prepare(
				"SELECT id, name, kind, enabled, validated_at, config_json, secret_sealed, updated_at FROM ancharr_oauth_providers ORDER BY id ASC",
			)
			.all();
		hash.update(JSON.stringify(providers));
	} catch {
		hash.update("no-providers-table");
	}
	try {
		const settings = sqlite
			.prepare(
				"SELECT config_json, secrets_sealed, updated_at FROM ancharr_auth_settings WHERE id = 'default'",
			)
			.get();
		hash.update(JSON.stringify(settings ?? null));
	} catch {
		hash.update("no-settings-table");
	}
	return hash.digest("hex");
}

function buildMergedBuiltInOAuth() {
	const dynamicSocial = loadDynamicBuiltInSocialProviders(
		sqlite,
		resolvedSecret,
		authOrigin,
	);
	const mergedSocialConfig: Record<string, unknown> = {};
	const enabledBuiltInPublic: PublicOAuthProvider[] = [];
	const mergedStatuses: BuiltInProviderStatus[] = [];

	for (const envStatus of builtInOAuth.statuses) {
		const adminRec = dynamicSocial.adminRecords.get(envStatus.id);
		if (adminRec) {
			mergedStatuses.push({
				...envStatus,
				enabled: adminRec.enabled,
				configured: true,
				source: "admin",
				hasSecret: adminRec.hasSecret,
				fields: adminRec.fields,
				error: adminRec.error,
			});
			if (adminRec.enabled && dynamicSocial.socialProviders[envStatus.id]) {
				mergedSocialConfig[envStatus.id] =
					dynamicSocial.socialProviders[envStatus.id];
				enabledBuiltInPublic.push({
					id: envStatus.id,
					name: envStatus.name,
					kind: "social",
				});
			}
		} else {
			mergedStatuses.push(envStatus);
			const envProviderCfg = (
				builtInOAuth.socialProviders as Record<string, unknown>
			)[envStatus.id];
			if (envStatus.enabled && envProviderCfg) {
				mergedSocialConfig[envStatus.id] = envProviderCfg;
				enabledBuiltInPublic.push({
					id: envStatus.id,
					name: envStatus.name,
					kind: "social",
				});
			}
		}
	}

	return {
		dynamicSocial,
		mergedSocialConfig,
		enabledBuiltInPublic,
		mergedStatuses,
	};
}

/**
 * Everything here belongs to this copy's own provider instances: a retry or a button shared with
 * another copy would not say what this one can sign in with. SQLite keeps the copies alike.
 */
const oauthSync: {
	publicProviders: PublicOAuthProvider[];
	errors: Record<string, string>;
	retryTimer: ReturnType<typeof setTimeout> | null;
	retryAttempt: number;
	appliedFingerprint: string | null;
	/** What the running reload read when it started. */
	reloadingFingerprint: string | null;
	reloadInFlight: Promise<void> | null;
	reloadQueued: { timeoutMs: number; retryBaseMs: number } | null;
	lastGoodGenericInstances: Map<
		string,
		{
			fingerprint: string;
			instance: BetterAuthSocialProviderInstance;
			publicProvider: PublicOAuthProvider;
		}
	>;
} = {
	publicProviders: [...builtInOAuth.enabledProviders],
	errors: {},
	retryTimer: null,
	retryAttempt: 0,
	appliedFingerprint: null,
	reloadingFingerprint: null,
	reloadInFlight: null,
	reloadQueued: null,
	lastGoodGenericInstances: new Map(),
};

function clearOAuthRetryTimer(): void {
	if (oauthSync.retryTimer) {
		clearTimeout(oauthSync.retryTimer);
		oauthSync.retryTimer = null;
	}
}

async function runSingleOAuthReload(
	timeoutMs: number,
	retryBaseMs: number,
): Promise<void> {
	clearOAuthRetryTimer();
	const fingerprintAtStart = readAuthConfigFingerprint();
	oauthSync.reloadingFingerprint = fingerprintAtStart;
	const { dynamicSocial, mergedSocialConfig, enabledBuiltInPublic } =
		buildMergedBuiltInOAuth();
	const reloaded = loadEnabledGenericOAuthConfigs(
		sqlite,
		resolvedSecret,
		authOrigin,
		process.env,
	);
	const nextErrors: Record<string, string> = {
		...dynamicSocial.decryptionErrors,
		...reloaded.decryptionErrors,
	};

	const live = liveSettings();
	oneTapPluginOptions.clientId = live.oneTapEnabled ? live.oneTapClientId : "";

	const context = await auth.$context;
	let builtInInstances: typeof context.socialProviders = [];
	if (Object.keys(mergedSocialConfig).length > 0) {
		try {
			const tempCtx = await betterAuth({
				database: sqlite,
				secret: resolvedSecret,
				baseURL: authOrigin,
				telemetry: { enabled: false },
				socialProviders: mergedSocialConfig as NonNullable<
					BetterAuthOptions["socialProviders"]
				>,
			}).$context;
			builtInInstances = tempCtx.socialProviders;
		} catch (error) {
			nextErrors._social =
				error instanceof Error
					? `Built-in social providers failed to reload: ${error.message}`
					: "Built-in social providers failed to reload";
		}
	}

	const activeConfigIds = new Set(
		reloaded.configs.map((cfg) => cfg.providerId),
	);
	for (const id of [...oauthSync.lastGoodGenericInstances.keys()]) {
		if (!activeConfigIds.has(id)) {
			oauthSync.lastGoodGenericInstances.delete(id);
		}
	}

	const loadedDynamic: typeof context.socialProviders = [];
	const loadedPublic: PublicOAuthProvider[] = [];
	let hasTransientFailure = false;
	for (let i = 0; i < reloaded.configs.length; i++) {
		const cfg = reloaded.configs[i];
		const pub = reloaded.publicProviders[i];
		if (!cfg || !pub) continue;
		const fingerprint = reloaded.fingerprints.get(cfg.providerId) ?? "";
		const cached = oauthSync.lastGoodGenericInstances.get(cfg.providerId);
		const canReuseCached =
			cached !== undefined && cached.fingerprint === fingerprint;
		if (cached && !canReuseCached) {
			// Config or secret changed: never reuse the previous instance.
			oauthSync.lastGoodGenericInstances.delete(cfg.providerId);
		}
		try {
			const plugin = genericOAuth({ config: [cfg] });
			// Pass an isolated empty socialProviders list so plugin.init never duplicates
			// or resurrects previously registered providers.
			const isolatedCtx = { ...context, socialProviders: [] };
			const initialized = await Promise.race([
				plugin.init(
					isolatedCtx as unknown as Parameters<typeof plugin.init>[0],
				),
				new Promise<never>((_, reject) => {
					const timer = setTimeout(
						() => reject(new Error("Discovery timed out")),
						timeoutMs,
					);
					timer.unref?.();
				}),
			]);
			const matched = initialized.context?.socialProviders?.find(
				(provider) => provider.id === cfg.providerId,
			);
			if (matched) {
				oauthSync.lastGoodGenericInstances.set(cfg.providerId, {
					fingerprint,
					instance: matched,
					publicProvider: pub,
				});
				loadedDynamic.push(matched);
				loadedPublic.push(pub);
			} else {
				hasTransientFailure = true;
				if (canReuseCached) {
					loadedDynamic.push(cached.instance);
					loadedPublic.push(cached.publicProvider);
				}
				nextErrors[cfg.providerId] =
					"Discovery document could not be loaded (provider unreachable or invalid). Retrying automatically.";
			}
		} catch (error) {
			hasTransientFailure = true;
			if (canReuseCached) {
				loadedDynamic.push(cached.instance);
				loadedPublic.push(cached.publicProvider);
			}
			nextErrors[cfg.providerId] =
				error instanceof Error
					? `Provider failed to initialize: ${error.message}`
					: "Provider failed to initialize";
		}
	}

	context.socialProviders = [...builtInInstances, ...loadedDynamic];
	oauthSync.errors = nextErrors;
	oauthSync.publicProviders = [...enabledBuiltInPublic, ...loadedPublic];
	oauthSync.appliedFingerprint = fingerprintAtStart;

	if (hasTransientFailure && retryBaseMs > 0) {
		oauthSync.retryAttempt = Math.min(oauthSync.retryAttempt + 1, 8);
		const delayMs = Math.min(
			retryBaseMs * 2 ** (oauthSync.retryAttempt - 1),
			300_000,
		);
		oauthSync.retryTimer = setTimeout(() => {
			oauthSync.retryTimer = null;
			void refreshDynamicOAuthProviders(timeoutMs, retryBaseMs).catch(
				() => undefined,
			);
		}, delayMs);
		oauthSync.retryTimer.unref?.();
	} else {
		oauthSync.retryAttempt = 0;
	}
}

/**
 * Reload admin-managed built-in social providers AND Generic OAuth providers into the running
 * Better Auth context without requiring code changes or a process restart. Reloads are
 * serialized one at a time so concurrent updates cannot resurrect disabled or deleted providers,
 * and failed startup/runtime discovery schedules bounded exponential backoff retries.
 */
export async function refreshDynamicOAuthProviders(
	timeoutMs = 3000,
	retryBaseMs = 5000,
): Promise<void> {
	if (oauthSync.reloadInFlight) {
		oauthSync.reloadQueued = { timeoutMs, retryBaseMs };
		await oauthSync.reloadInFlight;
		// Wait for any follow-up pass triggered for our queued request.
		while (oauthSync.reloadInFlight) {
			await oauthSync.reloadInFlight;
		}
		return;
	}
	const run = (async () => {
		let next: { timeoutMs: number; retryBaseMs: number } | null = {
			timeoutMs,
			retryBaseMs,
		};
		let latestError: unknown = null;
		while (next) {
			const current = next;
			oauthSync.reloadQueued = null;
			try {
				await runSingleOAuthReload(current.timeoutMs, current.retryBaseMs);
				latestError = null;
			} catch (error) {
				latestError = error;
			}
			next = oauthSync.reloadQueued;
		}
		if (latestError !== null) throw latestError;
	})();
	oauthSync.reloadInFlight = run;
	try {
		await run;
	} finally {
		if (oauthSync.reloadInFlight === run) {
			oauthSync.reloadInFlight = null;
		}
	}
}

/**
 * Synchronize this loaded copy's Better Auth socialProviders and One Tap options with SQLite
 * whenever another loaded copy (or process) modified OAuth providers or sign-in settings.
 */
export async function ensureAuthConfigFresh(): Promise<void> {
	const current = readAuthConfigFingerprint();
	// A reload that only retries a silent provider must not hold up anybody's sign-in.
	if (oauthSync.appliedFingerprint === current) return;
	try {
		if (oauthSync.reloadInFlight && oauthSync.reloadingFingerprint === current)
			await oauthSync.reloadInFlight;
		else await refreshDynamicOAuthProviders();
	} catch (error) {
		console.error("Sign-in providers could not be reloaded", error);
		// One of them may just have been switched off, so none is used until a reload works,
		// also when the database then reads the same as before.
		oauthSync.appliedFingerprint = null;
		(await auth.$context).socialProviders = [];
	}
}

/** Read-only OAuth & auth settings status snapshot for the admin settings screen. */
export function getOAuthStatusSnapshot(): {
	builtInProviders: BuiltInProviderStatus[];
	providerErrors: Record<string, string>;
	authSettings: PublicAdminAuthSettings;
	oneTap: { enabled: boolean; clientId?: string };
	oauthProxy: { enabled: boolean; productionURL?: string; maxAge?: number };
	sessionPolicy: typeof sessionPolicy;
} {
	const live = liveSettings();
	const { mergedStatuses } = buildMergedBuiltInOAuth();
	return {
		builtInProviders: mergedStatuses,
		providerErrors: oauthSync.errors,
		authSettings: toPublicAdminAuthSettings(live),
		oneTap:
			live.oneTapEnabled && live.oneTapClientId
				? { enabled: true, clientId: live.oneTapClientId }
				: { enabled: false },
		oauthProxy: oauthProxyConfig
			? {
					enabled: true,
					productionURL: oauthProxyConfig.productionURL,
					maxAge: oauthProxyConfig.maxAge,
				}
			: { enabled: false },
		sessionPolicy,
	};
}

/** Resolves once Better Auth's tables exist; additive and safe to repeat on every boot. */
export const authReady: Promise<void> = getMigrations(options)
	.then((m) => m.runMigrations())
	.then(async () => {
		// On a new database the tables come after the plugin's own start, which then stores no resources.
		if (oauthProviderConfig.enabled)
			await configuredOAuthProvider.init(
				(await auth.$context) as unknown as AuthContext,
			);
		reconcileUpgradedUserTable(sqlite);
		ensureGenericOAuthTable(sqlite);
		installOAuthGrantGuards(sqlite);
		installDeviceCodeGuards(sqlite);
		pruneExpiredSessions(sqlite);
		keepActiveAdminInvariant();
		prepareOrganizations();
		releaseStrandedClaim();
		initializeWizard(needsSetup());
		// Load saved Generic OAuth providers asynchronously after boot so a silent IdP
		// never delays server startup or /api/health.
		void refreshDynamicOAuthProviders().catch(() => undefined);
	});
authReady.catch((error) =>
	console.error("Better Auth migration failed", error),
);

sqlite.exec(
	"CREATE TABLE IF NOT EXISTS ancharr_owner_setup (id INTEGER PRIMARY KEY CHECK (id = 1), claimed_at INTEGER NOT NULL DEFAULT (unixepoch()))",
);

/**
 * Database backstop for lastAdminGuard: SQLite serializes writers, so concurrent demotions,
 * bans or removals cannot both pass and leave no active admin. Promotions and setup are untouched.
 */
function keepActiveAdminInvariant(): void {
	const active = (row: string) =>
		`(${row}.banned IS NOT 1 AND (',' || REPLACE(COALESCE(${row}.role, ''), ' ', '') || ',') LIKE '%,${OWNER_ROLE},%')`;
	const lastAdminLeft = `${active("OLD")} AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id <> OLD.id AND ${active("u")})`;
	const abort =
		"BEGIN SELECT RAISE(ABORT, 'Keep at least one active admin'); END";
	sqlite.exec(`
		CREATE TRIGGER IF NOT EXISTS ancharr_keep_admin_update BEFORE UPDATE OF role, banned ON "user"
		WHEN ${lastAdminLeft} AND NOT ${active("NEW")} ${abort};
		CREATE TRIGGER IF NOT EXISTS ancharr_keep_admin_delete BEFORE DELETE ON "user"
		WHEN ${lastAdminLeft} ${abort};
	`);
}

/**
 * Drop a setup claim left by a crash before the owner was created; never touches users.
 * This assumes one app process per database: a second process starting while the first is creating
 * the owner would drop that live claim. Ancharr does not support two processes on one database.
 */
function releaseStrandedClaim(): void {
	sqlite
		.prepare(
			'DELETE FROM ancharr_owner_setup WHERE NOT EXISTS (SELECT 1 FROM "user")',
		)
		.run();
}

function needsSetup(): boolean {
	return !sqlite
		.prepare(
			'SELECT 1 FROM ancharr_owner_setup UNION ALL SELECT 1 FROM "user" LIMIT 1',
		)
		.get();
}

// One immediate transaction so concurrent requests cannot both claim enrollment.
const claimSetup = sqlite.transaction(
	() =>
		needsSetup() &&
		sqlite
			.prepare("INSERT OR IGNORE INTO ancharr_owner_setup (id) VALUES (1)")
			.run().changes === 1,
);

const ownerBody = z
	.object({
		name: z.string().trim().min(1).max(100),
		email: z.email().max(254),
		password: z.string().min(12).max(128),
	})
	.strict();

const json = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const proxyHeaders = [
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
];

/**
 * Whether Cloudflare or Tailscale Funnel carried the request: it came from the internet, whatever
 * address a proxy behind the tunnel reports. Cloudflare can leave out the visitor's address, but not
 * its other headers.
 */
function cameThroughTunnel(request: Request): boolean {
	return [...request.headers.keys()].some(
		(name) =>
			name.startsWith("cf-") ||
			name === "cdn-loop" ||
			name === "true-client-ip" ||
			name === "tailscale-funnel-request",
	);
}

/** The proxy must preserve Host and overwrite X-Forwarded-Proto at TLS termination. */
function isSetupOrigin(request: Request, socketAddress?: string): boolean {
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin") return false;
	const target = new URL(request.url);
	if (localOrigin) {
		return (
			localOrigins.includes(target.origin) &&
			request.headers.get("origin") === target.origin &&
			request.headers.get("host") === target.host &&
			localSetupPeerAllowed(socketAddress, process.env.ANCHARR_BIND_ADDRESS) &&
			!proxyHeaders.some((name) => request.headers.has(name))
		);
	}
	if (request.headers.get("origin") !== authOrigin) return false;
	const proto = request.headers.get("x-forwarded-proto");
	return (
		url.protocol === "https:" &&
		target.host === url.host &&
		request.headers.get("host") === url.host &&
		(proto === null ? target.protocol === "https:" : proto === "https")
	);
}

function setupOriginRefusal(request: Request): string {
	if (localOrigin) {
		if (proxyHeaders.some((name) => request.headers.has(name)))
			return "Local first-owner setup cannot use forwarded headers. Open Ancharr directly on the Docker host, or configure the exact HTTPS proxy in ANCHARR_TRUSTED_PROXIES.";
		const bind = canonicalAddress(process.env.ANCHARR_BIND_ADDRESS);
		const target = new URL(request.url);
		// The address is right, so it is the device that was refused.
		if (
			(!bind || isLoopbackAddress(bind) || isPrivateAddress(bind)) &&
			localOrigins.includes(target.origin) &&
			request.headers.get("origin") === target.origin &&
			request.headers.get("host") === target.host
		)
			return "Ancharr cannot tell this device from a Docker container or an outside visitor, so the owner cannot be created from here. Create it in a browser on the Docker host, with the standard Compose network and without ANCHARR_BIND_ADDRESS and BETTER_AUTH_URL: see INSTALL.md, Create the first owner.";
		if (bind && !isLoopbackAddress(bind))
			return isPrivateAddress(bind)
				? `Open first-owner setup at the configured LAN address: ${localOrigins[0]}/`
				: "First-owner setup needs one private address of this computer in ANCHARR_BIND_ADDRESS, not an address for every network.";
		return `Open first-owner setup from this Docker host at http://localhost:${url.port}/`;
	}
	if (
		request.headers.get("origin") !== authOrigin ||
		request.headers.get("host") !== url.host ||
		(url.protocol === "https:" &&
			request.headers.get("x-forwarded-proto") !== "https")
	)
		return `Open the configured HTTPS address ${authOrigin} to create the first owner.`;
	if (!request.headers.has("x-forwarded-for"))
		return "HTTPS first-owner setup needs X-Forwarded-For from the exact proxy address configured in ANCHARR_TRUSTED_PROXIES.";
	return "First-owner setup is limited to a private network address. Check that the trusted proxy preserves the full X-Forwarded-For chain.";
}

function localEnrollmentRefusal(request: Request): string {
	const client = canonicalAddress(
		request.headers.get("x-forwarded-for")?.split(",")[0]?.trim(),
	);
	if (
		!localOrigin &&
		client &&
		isPrivateAddress(client) &&
		client !== canonicalAddress(defaultGatewayAddress()) &&
		addressInNetworks(client, containerNetworkRanges())
	)
		return "Your device is on the same network as Ancharr's container, so Ancharr cannot tell it from another container. This is normal with host networking, macvlan or ipvlan. Create the owner first with the standard Compose network and without HTTPS, then switch: see INSTALL.md, Create the first owner.";
	if (!localOrigin)
		return "First-owner setup through HTTPS requires the exact proxy address in ANCHARR_TRUSTED_PROXIES and an X-Forwarded-For header that names your device in the home network. A public address, or one that belongs to Docker, is refused. If the proxy runs on the Docker host itself, create the owner at localhost first, without BETTER_AUTH_URL: see INSTALL.md, Create the first owner.";
	return "Open Ancharr directly on the Docker host or at its configured private LAN address. A Docker gateway or another container cannot claim the owner account.";
}

const lanFile = path.join(path.dirname(dbPath), ".lan-setup.sha256");
// Older versions wrote this file. It grants nothing now and is removed after the first claim.
const legacyCodeFile = path.join(path.dirname(dbPath), ".setup-code");

function canonicalAddress(address: string | undefined): string | undefined {
	const normalized = plainAddress(address?.replace(/^\[|\]$/g, ""));
	if (!normalized || isIP(normalized) !== 6) return normalized;
	try {
		const address = new URL(`http://[${normalized}]/`).hostname.slice(1, -1);
		// ::ffff:ac12:1 is 172.18.0.1 written as IPv6.
		const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(address);
		if (!mapped) return address;
		return mapped
			.slice(1)
			.flatMap((part) => {
				const value = Number.parseInt(part, 16);
				return [value >> 8, value & 255];
			})
			.join(".");
	} catch {
		return undefined;
	}
}

function defaultGatewayAddress(): string | undefined {
	try {
		for (const line of fs
			.readFileSync("/proc/net/route", "utf8")
			.split("\n")
			.slice(1)) {
			const [, destination, gateway, flags] = line.trim().split(/\s+/);
			if (destination !== "00000000" || !(Number.parseInt(flags, 16) & 2))
				continue;
			if (/^[\da-f]{8}$/i.test(gateway))
				return [6, 4, 2, 0]
					.map((offset) =>
						Number.parseInt(gateway.slice(offset, offset + 2), 16),
					)
					.join(".");
		}
	} catch {}
	try {
		for (const line of fs
			.readFileSync("/proc/net/ipv6_route", "utf8")
			.split("\n")) {
			const [destination, prefix, , , gateway, , , , flags] = line
				.trim()
				.split(/\s+/);
			if (
				destination === "0".repeat(32) &&
				prefix === "00" &&
				(Number.parseInt(flags, 16) & 2) !== 0 &&
				gateway !== "0".repeat(32)
			) {
				const address = gateway.match(/.{4}/g)?.join(":");
				if (address) return canonicalAddress(address);
			}
		}
	} catch {}
	return undefined;
}

// Docker Desktop's default network. It stands in for the host's own browser, but also for anyone who
// came through a port forward, so it counts only while the port is published on the host alone.
const dockerDesktopNetwork = "192.168.65.0/24";

export function localSetupPeerAllowed(
	socketAddress: string | undefined,
	bindAddress: string | undefined,
	gatewayAddress = defaultGatewayAddress(),
	networkRanges = containerNetworkRanges(),
): boolean {
	const peer = canonicalAddress(socketAddress);
	const bind = canonicalAddress(bindAddress);
	if (!peer) return false;
	if (!bindAddress?.trim()) return isLoopbackAddress(peer);
	if (isLoopbackAddress(bind))
		return (
			isLoopbackAddress(peer) ||
			peer === canonicalAddress(gatewayAddress) ||
			addressInNetworks(peer, [dockerDesktopNetwork])
		);
	return Boolean(
		isPrivateAddress(bind) &&
			isPrivateAddress(peer) &&
			peer !== canonicalAddress(gatewayAddress) &&
			!addressInNetworks(peer, [...networkRanges, dockerDesktopNetwork]),
	);
}

/**
 * Whether every address a trusted proxy forwarded can be a home device. Docker can put its own
 * gateway in the place of an outside visitor, a tunnel on the hub's network has an address there, and
 * one beside the proxy uses loopback. The gateway of a network the hub is not on cannot be recognised.
 */
export function forwardedSetupAllowed(
	forwarded: string | null,
	gatewayAddress = defaultGatewayAddress(),
	networkRanges = containerNetworkRanges(),
): boolean {
	const gateway = canonicalAddress(gatewayAddress);
	return Boolean(
		forwarded?.split(",").every((part) => {
			const address = canonicalAddress(part.trim());
			return (
				address &&
				isPrivateAddress(address) &&
				!isLoopbackAddress(address) &&
				address !== gateway &&
				!addressInNetworks(address, [...networkRanges, dockerDesktopNetwork])
			);
		}),
	);
}

function containerNetworkRanges(): string[] {
	if (!fs.existsSync("/.dockerenv") && !fs.existsSync("/run/.containerenv"))
		return [];
	return Object.values(networkInterfaces()).flatMap(
		(interfaces) =>
			interfaces?.flatMap(({ cidr, internal }) =>
				cidr && !internal ? [cidr] : [],
			) ?? [],
	);
}

function addressInNetworks(address: string, ranges: string[]): boolean {
	const family = isIP(address);
	if (!family) return true;
	const blockList = new BlockList();
	for (const range of ranges) {
		const [network, prefix] = range.split("/");
		if (
			network &&
			isIP(network) === family &&
			prefix &&
			Number.isInteger(Number(prefix))
		) {
			try {
				blockList.addSubnet(
					network,
					Number(prefix),
					family === 4 ? "ipv4" : "ipv6",
				);
			} catch {}
		}
	}
	return blockList.check(address, family === 4 ? "ipv4" : "ipv6");
}

function isLoopbackAddress(address: string | undefined): boolean {
	const normalized =
		/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address ?? "")?.[1] ?? address;
	const family = normalized ? isIP(normalized) : 0;
	return family === 4
		? (normalized as string).startsWith("127.")
		: family === 6 && normalized === "::1";
}

// A trusted TLS proxy vouches for the LAN peer. Never infer locality from forwarded addresses.
function localSetup(request: Request, socketAddress?: string): boolean {
	if (localOrigin && isSetupOrigin(request, socketAddress)) return true;
	if (
		!localOrigin &&
		isSetupOrigin(request) &&
		request.headers.has("x-forwarded-for") &&
		isTrustedProxyAddress(socketAddress) &&
		canonicalAddress(socketAddress) !==
			canonicalAddress(defaultGatewayAddress())
	) {
		const client = resolveClientAddress(request, socketAddress);
		if (
			forwardedSetupAllowed(request.headers.get("x-forwarded-for")) &&
			client !== plainAddress(socketAddress) &&
			isPrivateAddress(client)
		)
			return true;
	}
	// NPM checked its own peer for this proof. A forwarded address must still not name an outsider.
	const forwarded = request.headers.get("x-forwarded-for");
	const proof = request.headers.get("x-ancharr-enrollment");
	if (
		(forwarded !== null && !forwardedSetupAllowed(forwarded)) ||
		!proof ||
		!/^[a-f0-9]{64}$/.test(proof) ||
		url.protocol !== "https:" ||
		localOrigin ||
		new URL(request.url).host !== url.host ||
		request.headers.get("x-forwarded-proto") !== "https"
	)
		return false;
	try {
		const expected = fs.readFileSync(lanFile, "utf8").trim();
		return (
			/^[a-f0-9]{64}$/.test(expected) &&
			timingSafeEqual(
				Buffer.from(expected, "hex"),
				createHash("sha256").update(proof).digest(),
			)
		);
	} catch {
		return false;
	}
}

export async function handleSetup(
	request: Request,
	socketAddress?: string,
): Promise<Response> {
	await authReady;
	if (request.method === "GET") {
		await ensureAuthConfigFresh();
		const pending = needsSetup() && wizardEnabled();
		const live = liveSettings();
		// A proxy may add a password of its own to every request, which no session accepts.
		const session = await auth.api
			.getSession({ headers: request.headers })
			.catch((error: unknown) => {
				if (error instanceof APIError && error.statusCode === 403) return error;
				throw error;
			});
		if (session instanceof APIError)
			return json(
				{
					error:
						"Something in front of Ancharr, such as a proxy with its own password, adds an Authorization header. Turn that off for this address.",
				},
				403,
			);
		const member = session && !session.user.isAnonymous && !session.user.banned;
		const isOwner =
			member &&
			(session.user.role ?? "")
				.split(",")
				.some((role) => role.trim() === OWNER_ROLE);
		return json({
			needsSetup: pending,
			authMethods: {
				username: live.usernameEnabled,
				anonymous: live.anonymousEnabled,
				emailRecovery: authEmailConfigured(),
				magicLink: live.magicLinkEnabled && authEmailConfigured(),
				emailOtp: live.emailOtpEnabled && authEmailConfigured(),
				phone: live.phoneEnabled && authSmsConfigured(),
				captcha: configuredCaptcha?.config ?? null,
				oauthProviders: oauthSync.publicProviders,
				oneTapClientId:
					live.oneTapEnabled && live.oneTapClientId
						? live.oneTapClientId
						: null,
				...(member && {
					oauthProvider: oauthProviderConfig.enabled,
					oneTimeToken: oneTimeTokenEnabled,
					multiSession: live.multiSessionEnabled,
				}),
				...(isOwner && {
					jwt: jwtEnabled,
					bearer: bearerEnabled,
					impersonation: live.impersonationEnabled,
					oauthProxy: Boolean(oauthProxyConfig),
				}),
			},
		});
	}
	if (request.method !== "POST")
		return json({ error: "Method not allowed" }, 405);
	if (!isSetupOrigin(request, socketAddress)) {
		return json({ error: setupOriginRefusal(request) }, 403);
	}
	if (!needsSetup()) return json({ error: "Owner already exists" }, 409);
	if (!wizardEnabled())
		return json({ error: "First-run setup is disabled on this server." }, 403);
	if (cameThroughTunnel(request))
		return json(
			{
				error:
					"This request came through Cloudflare or Tailscale Funnel, so from the internet. Create the owner from your home network, without the tunnel.",
			},
			403,
		);
	if (!localSetup(request, socketAddress))
		return json({ error: localEnrollmentRefusal(request) }, 403);
	// Counted per verified client and only here, so refused traffic never uses up the owner's attempts.
	const limited = limitSetupRequest(
		resolveClientAddress(request, socketAddress),
	);
	if (limited) return limited;
	const body = await readJson(request, 4096).catch((error: unknown) =>
		error instanceof Response ? error : null,
	);
	if (body instanceof Response && body.status === 413) return body;
	const parsed = ownerBody.safeParse(body);
	if (!parsed.success) return json({ error: "Invalid owner details" }, 400);
	const owner = parsed.data;
	if (!claimSetup.immediate())
		return json({ error: "Owner already exists" }, 409);
	try {
		const { user } = await auth.api.createUser({
			body: { ...owner, role: OWNER_ROLE },
		});
		fs.rmSync(lanFile, { force: true });
		fs.rmSync(legacyCodeFile, { force: true });
		return json(
			{
				user: {
					id: user.id,
					email: user.email,
					name: user.name,
					role: user.role,
				},
			},
			201,
		);
	} catch (error) {
		// Release the claim so a failed attempt never locks the owner out.
		releaseStrandedClaim();
		if (error instanceof APIError) {
			if (error.body?.code === "PASSWORD_COMPROMISED")
				return json(
					{
						error:
							"This password appears in a known breach. Choose a different password.",
					},
					400,
				);
			if (error.body?.code === "PASSWORD_CHECK_UNAVAILABLE")
				return json(
					{
						error:
							"Password breach checking is unavailable. Try again when online.",
					},
					503,
				);
			return json({ error: "Could not create owner" }, 400);
		}
		throw error;
	}
}

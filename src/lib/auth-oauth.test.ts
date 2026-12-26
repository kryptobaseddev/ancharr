import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	BUILTIN_SOCIAL_PROVIDERS,
	buildBuiltInSocialProviders,
	deleteGenericOAuthProvider,
	GENERIC_OAUTH_KINDS,
	getGenericOAuthProvider,
	listGenericOAuthProviders,
	markGenericOAuthValidated,
	openProviderSecret,
	readOAuthProxyConfig,
	readOneTapConfig,
	sanitizeOAuthProfile,
	saveGenericOAuthProvider,
	sealProviderSecret,
	setGenericOAuthEnabled,
	toBetterAuthGenericOAuthConfig,
	validateBuiltInProviderConfig,
	validateGenericOAuthConfig,
	validateProviderDiscovery,
} from "./auth-oauth.server";

const ORIGIN = "https://hub.example.test";
const AUTH_SECRET = "s".repeat(48);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function tempDb() {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-oauth-"));
	const db = new Database(join(dir, "test.db"));
	db.exec(`
		CREATE TABLE IF NOT EXISTS ancharr_oauth_providers (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			kind TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 0,
			validated_at INTEGER,
			config_json TEXT NOT NULL,
			secret_sealed TEXT,
			created_at INTEGER NOT NULL DEFAULT (unixepoch()),
			updated_at INTEGER NOT NULL DEFAULT (unixepoch())
		);
		CREATE TABLE IF NOT EXISTS ancharr_auth_settings (
			id TEXT PRIMARY KEY CHECK (id = 'default'),
			config_json TEXT NOT NULL DEFAULT '{}',
			secrets_sealed TEXT,
			updated_at INTEGER NOT NULL DEFAULT (unixepoch())
		);
	`);
	onTestFinished(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return db;
}

it("T086: covers all 36 Better Auth built-in social providers with closed sign-up and server-owned roles", () => {
	expect(BUILTIN_SOCIAL_PROVIDERS).toHaveLength(36);
	const ids = BUILTIN_SOCIAL_PROVIDERS.map((p) => p.id).sort();
	expect(ids).toEqual([
		"apple",
		"atlassian",
		"cloudflare",
		"cognito",
		"discord",
		"dropbox",
		"facebook",
		"figma",
		"github",
		"gitlab",
		"google",
		"huggingface",
		"kakao",
		"kick",
		"line",
		"linear",
		"linkedin",
		"microsoft",
		"naver",
		"notion",
		"paybin",
		"paypal",
		"polar",
		"railway",
		"reddit",
		"roblox",
		"salesforce",
		"slack",
		"spotify",
		"tiktok",
		"twitch",
		"twitter",
		"vercel",
		"vk",
		"wechat",
		"zoom",
	]);

	// Disabled when unconfigured
	const empty = buildBuiltInSocialProviders({}, ORIGIN);
	expect(empty.enabledProviders).toEqual([]);
	expect(empty.trustedEmailProviders).toEqual([]);
	expect(empty.statuses).toHaveLength(36);
	expect(empty.statuses.every((s) => !s.enabled && !s.error)).toBe(true);

	// Representative providers across standard, TikTok (clientKey), Cognito (domain/region/userPoolId),
	// and PayPal (environment).
	const built = buildBuiltInSocialProviders(
		{
			ANCHARR_OAUTH_GITHUB_CLIENT_ID: "gh-id",
			ANCHARR_OAUTH_GITHUB_CLIENT_SECRET: "gh-secret",
			ANCHARR_OAUTH_GOOGLE_CLIENT_ID: "goog-id",
			ANCHARR_OAUTH_GOOGLE_CLIENT_SECRET: "goog-secret",
			ANCHARR_OAUTH_TIKTOK_CLIENT_KEY: "tt-key",
			ANCHARR_OAUTH_TIKTOK_CLIENT_SECRET: "tt-secret",
			ANCHARR_OAUTH_COGNITO_CLIENT_ID: "cog-id",
			ANCHARR_OAUTH_COGNITO_DOMAIN: "home.auth.us-east-1.amazoncognito.com",
			ANCHARR_OAUTH_COGNITO_REGION: "us-east-1",
			ANCHARR_OAUTH_COGNITO_USER_POOL_ID: "us-east-1_abc123",
			ANCHARR_OAUTH_PAYPAL_CLIENT_ID: "pp-id",
			ANCHARR_OAUTH_PAYPAL_CLIENT_SECRET: "pp-secret",
			ANCHARR_OAUTH_PAYPAL_ENVIRONMENT: "live",
			// Partial config must fail closed with an error
			ANCHARR_OAUTH_DISCORD_CLIENT_ID: "disc-only-id",
		},
		ORIGIN,
	);
	expect(built.enabledProviders.map((p) => p.id).sort()).toEqual([
		"cognito",
		"github",
		"google",
		"paypal",
		"tiktok",
	]);
	// Verified-email trusted linking includes github/google/cognito/paypal but NEVER tiktok
	expect(built.trustedEmailProviders.sort()).toEqual([
		"cognito",
		"github",
		"google",
		"paypal",
	]);
	const discordStatus = built.statuses.find((s) => s.id === "discord");
	expect(discordStatus?.enabled).toBe(false);
	expect(discordStatus?.error).toMatch(/clientSecret/);

	// Every configured provider enforces disableImplicitSignUp + disableSignUp and strips privilege claims
	const gh = built.socialProviders.github as unknown as {
		disableImplicitSignUp: boolean;
		disableSignUp: boolean;
		redirectURI: string;
		mapProfileToUser: (p: Record<string, unknown>) => Record<string, unknown>;
	};
	expect(gh.disableImplicitSignUp).toBe(true);
	expect(gh.disableSignUp).toBe(true);
	expect(gh.redirectURI).toBe(`${ORIGIN}/api/auth/callback/github`);
	expect(
		gh.mapProfileToUser({
			name: "Alice",
			avatar_url: "https://avatars.example.test/a.png",
			role: "admin",
			banned: false,
			isAnonymous: true,
		}),
	).toEqual({
		name: "Alice",
		image: "https://avatars.example.test/a.png",
	});
});

it("T086: validates provider-specific callbacks and fields", () => {
	const githubSpec = BUILTIN_SOCIAL_PROVIDERS.find((p) => p.id === "github");
	if (!githubSpec) throw new Error("Missing github spec");
	expect(
		validateBuiltInProviderConfig(
			githubSpec,
			{
				clientId: "id",
				clientSecret: "sec",
				redirectURI: "https://evil.example.test/api/auth/callback/github",
			},
			ORIGIN,
		),
	).toEqual({
		ok: false,
		error: expect.stringMatching(/must match/),
	});
	expect(
		validateBuiltInProviderConfig(
			githubSpec,
			{
				clientId: "id",
				clientSecret: "sec",
				redirectURI: `${ORIGIN}/api/auth/callback/wrong`,
			},
			ORIGIN,
		),
	).toEqual({
		ok: false,
		error: expect.stringMatching(/\/callback\/github/),
	});

	const cognitoSpec = BUILTIN_SOCIAL_PROVIDERS.find((p) => p.id === "cognito");
	if (!cognitoSpec) throw new Error("Missing cognito spec");
	expect(
		validateBuiltInProviderConfig(
			cognitoSpec,
			{
				clientId: "id",
				domain: "bad domain!",
				region: "us-east-1",
				userPoolId: "us-east-1_abc",
			},
			ORIGIN,
		),
	).toEqual({ ok: false, error: expect.stringMatching(/domain/i) });

	expect(
		sanitizeOAuthProfile({
			name: "Owner",
			picture: "javascript:alert(1)",
			role: "admin",
		}),
	).toEqual({ name: "Owner" });
});

it("T087: supports all 10 official Generic OAuth helpers plus custom OIDC/OAuth2 with validation-before-enable and encrypted secrets", async () => {
	expect(GENERIC_OAUTH_KINDS).toEqual([
		"oidc",
		"oauth2",
		"auth0",
		"gumroad",
		"hubspot",
		"keycloak",
		"line",
		"microsoft-entra-id",
		"okta",
		"patreon",
		"slack",
		"yandex",
	]);

	// Secret encryption round-trip & AAD binding
	const sealed = sealProviderSecret(
		"top-secret-client",
		"home-sso",
		AUTH_SECRET,
	);
	expect(sealed).not.toContain("top-secret-client");
	expect(openProviderSecret(sealed, "home-sso", AUTH_SECRET)).toBe(
		"top-secret-client",
	);
	expect(() => openProviderSecret(sealed, "other-id", AUTH_SECRET)).toThrow();

	// Rejects collision with built-in provider IDs
	expect(
		validateGenericOAuthConfig(
			{
				id: "github",
				name: "Fake GitHub",
				kind: "oidc",
				clientId: "cid",
				discoveryUrl:
					"https://idp.example.test/.well-known/openid-configuration",
				disableProviderLogout: false,
				scopes: [],
				pkce: true,
				requireEmailVerification: true,
				requireIdTokenVerification: true,
			},
			ORIGIN,
		),
	).toEqual({ ok: false, error: expect.stringMatching(/collides/) });

	// Rejects multi-tenant Microsoft Entra ID aliases
	expect(
		validateGenericOAuthConfig(
			{
				id: "corp-entra",
				name: "Entra",
				kind: "microsoft-entra-id",
				clientId: "cid",
				tenantId: "common",
				disableProviderLogout: false,
				scopes: [],
				pkce: true,
				requireEmailVerification: true,
				requireIdTokenVerification: true,
			},
			ORIGIN,
		),
	).toEqual({
		ok: false,
		error: expect.stringMatching(/concrete tenant GUID/),
	});

	// Save -> cannot enable before discovery validation -> validate -> enable -> build config -> delete
	const db = tempDb();
	const saved = saveGenericOAuthProvider(
		db,
		{
			id: "home-keycloak",
			name: "Home Keycloak",
			kind: "keycloak",
			clientId: "ancharr-kc",
			clientSecret: "kc-secret-value",
			issuer: "https://sso.example.test/realms/home",
			endSessionEndpoint:
				"https://sso.example.test/realms/home/protocol/openid-connect/logout",
			postLogoutRedirectURI: ORIGIN,
			disableProviderLogout: false,
			scopes: ["openid", "email", "profile"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			claimsMap: { name: "preferred_username", subject: "employee_id" },
		},
		AUTH_SECRET,
		ORIGIN,
	);
	expect(saved.enabled).toBe(false);
	expect(saved.validatedAt).toBeNull();
	expect(saved.hasSecret).toBe(true);
	expect(() => setGenericOAuthEnabled(db, "home-keycloak", true)).toThrow(
		/Validate this provider/,
	);

	// Discovery fails when jwks_uri is missing while requireIdTokenVerification is true
	const badDiscovery = await validateProviderDiscovery(
		{
			...saved,
			kind: "keycloak",
		},
		ORIGIN,
		async () =>
			Response.json({
				issuer: "https://sso.example.test/realms/home",
				authorization_endpoint: "https://sso.example.test/auth",
				token_endpoint: "https://sso.example.test/token",
			}),
	);
	expect(badDiscovery).toEqual({
		ok: false,
		error: expect.stringMatching(/jwks_uri/),
	});

	// Discovery succeeds when complete
	const goodDiscovery = await validateProviderDiscovery(
		{ ...saved, kind: "keycloak" },
		ORIGIN,
		async () =>
			Response.json({
				issuer: "https://sso.example.test/realms/home",
				authorization_endpoint: "https://sso.example.test/auth",
				token_endpoint: "https://sso.example.test/token",
				jwks_uri: "https://sso.example.test/certs",
				end_session_endpoint: "https://sso.example.test/logout",
			}),
	);
	expect(goodDiscovery).toMatchObject({
		ok: true,
		jwksUri: "https://sso.example.test/certs",
		endSessionEndpoint: "https://sso.example.test/logout",
	});

	markGenericOAuthValidated(db, "home-keycloak");
	const enabled = setGenericOAuthEnabled(db, "home-keycloak", true);
	expect(enabled.enabled).toBe(true);
	const raw = getGenericOAuthProvider(db, "home-keycloak");
	expect(raw?.secretSealed).not.toContain("kc-secret-value");

	if (!raw?.secretSealed) throw new Error("Expected sealed secret");
	const built = toBetterAuthGenericOAuthConfig(
		enabled,
		openProviderSecret(raw.secretSealed, "home-keycloak", AUTH_SECRET),
		ORIGIN,
	);
	expect(built.providerId).toBe("home-keycloak");
	expect(built.pkce).toBe(true);
	expect(built.disableImplicitSignUp).toBe(true);
	expect(built.disableSignUp).toBe(true);
	expect(built.requireIdTokenVerification).toBe(true);
	expect(built.requireEmailVerification).toBe(true);
	expect(built.postLogoutRedirectURI).toBe(ORIGIN);
	expect(
		built.mapProfileToUser?.({
			sub: "sub-1",
			preferred_username: "jdoe",
			role: "admin",
		} as never),
	).toEqual({ name: "jdoe" });
	expect(
		built.accountSubject?.({
			profile: { sub: "sub-1", employee_id: "emp-42" },
		} as never),
	).toBe("emp-42");

	// Build configs across all 10 official helpers
	const helperFixtures = [
		{ id: "h-auth0", kind: "auth0" as const, domain: "tenant.us.auth0.com" },
		{ id: "h-gumroad", kind: "gumroad" as const },
		{ id: "h-hubspot", kind: "hubspot" as const },
		{
			id: "h-keycloak",
			kind: "keycloak" as const,
			issuer: "https://kc.example.test/realms/test",
		},
		{ id: "h-line", kind: "line" as const },
		{
			id: "h-entra",
			kind: "microsoft-entra-id" as const,
			tenantId: "11111111-2222-3333-4444-555555555555",
		},
		{
			id: "h-okta",
			kind: "okta" as const,
			issuer: "https://org.okta.com/oauth2/default",
		},
		{ id: "h-patreon", kind: "patreon" as const },
		{ id: "h-slack", kind: "slack" as const },
		{ id: "h-yandex", kind: "yandex" as const },
	];
	for (const fixture of helperFixtures) {
		const cfg = toBetterAuthGenericOAuthConfig(
			{
				...enabled,
				...fixture,
				name: fixture.id,
			},
			"helper-secret",
			ORIGIN,
		);
		expect(cfg.providerId).toBe(fixture.id);
		expect(cfg.disableSignUp).toBe(true);
		expect(cfg.pkce).toBe(true);
	}

	expect(listGenericOAuthProviders(db)).toHaveLength(1);
	expect(deleteGenericOAuthProvider(db, "home-keycloak")).toBe(true);
	expect(listGenericOAuthProviders(db)).toHaveLength(0);
});

it("T088: enforces One Tap config and OAuth Proxy dedicated secret", async () => {
	// One Tap requires client ID when enabled
	expect(readOneTapConfig({})).toBeNull();
	expect(() => readOneTapConfig({ ANCHARR_ONE_TAP_AUTH: "true" })).toThrow(
		/ANCHARR_ONE_TAP_CLIENT_ID/,
	);
	expect(
		readOneTapConfig({
			ANCHARR_ONE_TAP_AUTH: "true",
			ANCHARR_OAUTH_GOOGLE_CLIENT_ID: "google-cid.apps.googleusercontent.com",
		}),
	).toEqual({
		enabled: true,
		clientId: "google-cid.apps.googleusercontent.com",
	});

	// OAuth Proxy requires dedicated secret >= 32 chars distinct from BETTER_AUTH_SECRET
	expect(readOAuthProxyConfig({}, AUTH_SECRET, ORIGIN)).toBeNull();
	expect(() =>
		readOAuthProxyConfig(
			{
				ANCHARR_OAUTH_PROXY_AUTH: "true",
				ANCHARR_OAUTH_PROXY_SECRET: "too-short",
			},
			AUTH_SECRET,
			ORIGIN,
		),
	).toThrow(/at least 32 characters/);
	expect(() =>
		readOAuthProxyConfig(
			{
				ANCHARR_OAUTH_PROXY_AUTH: "true",
				ANCHARR_OAUTH_PROXY_SECRET: AUTH_SECRET,
			},
			AUTH_SECRET,
			ORIGIN,
		),
	).toThrow(/distinct from BETTER_AUTH_SECRET/);
	const proxySecret = "p".repeat(48);
	expect(
		readOAuthProxyConfig(
			{
				ANCHARR_OAUTH_PROXY_AUTH: "true",
				ANCHARR_OAUTH_PROXY_SECRET: proxySecret,
				ANCHARR_OAUTH_PROXY_PRODUCTION_URL: "https://prod.example.test",
				ANCHARR_OAUTH_PROXY_CURRENT_URL: "https://preview.example.test",
				ANCHARR_OAUTH_PROXY_MAX_AGE: "45",
			},
			AUTH_SECRET,
			ORIGIN,
		),
	).toEqual({
		enabled: true,
		secret: proxySecret,
		productionURL: "https://prod.example.test",
		currentURL: "https://preview.example.test",
		maxAge: 45,
	});
});

it("T087 review fixes: skips unreadable encrypted secrets without crashing boot and warns on private addresses", async () => {
	const db = tempDb();
	const saved = saveGenericOAuthProvider(
		db,
		{
			id: "lan-keycloak",
			name: "LAN Keycloak",
			kind: "oidc",
			clientId: "cid",
			clientSecret: "original-secret",
			discoveryUrl: "https://192.168.1.50/.well-known/openid-configuration",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
		AUTH_SECRET,
		ORIGIN,
	);
	const discovery = await validateProviderDiscovery(
		{ ...saved, kind: "oidc" },
		ORIGIN,
		async () =>
			Response.json({
				issuer: "https://192.168.1.50",
				authorization_endpoint: "https://192.168.1.50/auth",
				token_endpoint: "https://192.168.1.50/token",
				jwks_uri: "https://192.168.1.50/jwks",
			}),
	);
	expect(discovery.ok).toBe(true);
	if (discovery.ok) {
		expect(discovery.privateAddressWarning).toMatch(/private or local/i);
	}
	markGenericOAuthValidated(db, "lan-keycloak");
	setGenericOAuthEnabled(db, "lan-keycloak", true);

	// Loading with a rotated/different secret MUST NOT throw; it skips the provider and reports the error.
	const { isPrivateOrLocalAddress, loadEnabledGenericOAuthConfigs } =
		await import("./auth-oauth.server");
	const loaded = loadEnabledGenericOAuthConfigs(db, "z".repeat(48), ORIGIN, {});
	expect(loaded.configs).toEqual([]);
	expect(loaded.decryptionErrors["lan-keycloak"]).toMatch(
		/could not be decrypted/i,
	);

	// L1: private-address check covers single-label hostnames (including trailing dot), ::, and IPv4-mapped IPv6,
	// without false positives on public hostnames starting with fc/fd (e.g. fcbank.example.com).
	for (const privateUrl of [
		"http://nas/",
		"http://nas./",
		"http://ancharr:3000/",
		"http://[::]/",
		"http://[::ffff:127.0.0.1]/",
		"http://[::ffff:10.0.0.5]/",
		"http://[fc00::1]/",
		"http://[fd12:3456::1]/",
		"https://192.168.1.10/.well-known",
	]) {
		expect(
			isPrivateOrLocalAddress(new URL(privateUrl)),
			`expected private: ${privateUrl}`,
		).toBe(true);
	}
	for (const publicUrl of [
		"https://sso.example.com/realms/home",
		"https://fcbank.example.com/.well-known/openid-configuration",
		"https://fdic.example.com/hook",
	]) {
		expect(
			isPrivateOrLocalAddress(new URL(publicUrl)),
			`expected public: ${publicUrl}`,
		).toBe(false);
	}
});

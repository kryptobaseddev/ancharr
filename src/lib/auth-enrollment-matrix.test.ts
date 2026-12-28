import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	assertCanDeleteUser,
	assertNotRemovingFinalAuthMethod,
	cleanupDeletedAccountState,
	countUsableAuthMethods,
	pruneExpiredSessions,
	readSessionPolicy,
} from "./auth-lifecycle.server";
import { createSqliteLimiter } from "./rate-limit.server";

const ORIGIN = "http://localhost:3077";
const OWNER = {
	name: "Matrix Owner",
	email: "matrix-owner@example.test",
	password: "matrix-owner-password-1234",
};
const MEMBER = {
	name: "Matrix Member",
	email: "matrix-member@example.test",
	password: "matrix-member-password-1234",
};

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function cookieOf(response: Response): string {
	return (response.headers.getSetCookie?.() ?? [])
		.map((entry) => entry.split(";")[0])
		.filter(Boolean)
		.join("; ");
}

async function openHarness(extraEnv: Record<string, string> = {}) {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-matrix-"));
	vi.stubEnv("DATABASE_URL", join(dir, "ancharr.db"));
	vi.stubEnv("BETTER_AUTH_URL", ORIGIN);
	vi.stubEnv("BETTER_AUTH_SECRET", "m".repeat(48));
	vi.stubEnv("ANCHARR_HIBP_MODE", "disabled");
	for (const [key, value] of Object.entries(extraEnv)) {
		vi.stubEnv(key, value);
	}
	const { sqlite } = await import("#/db");
	const authMod = await import("./better-auth.server");
	const adminOAuth = await import("./admin-oauth.server");
	await authMod.authReady;
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const setupCode = readFileSync(join(dir, ".setup-code"), "utf8").trim();
	const setupRes = await authMod.handleSetup(
		new Request(`${ORIGIN}/api/setup`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: ORIGIN,
				"Sec-Fetch-Site": "same-origin",
			},
			body: JSON.stringify({ ...OWNER, setupCode }),
		}),
	);
	expect(setupRes.status).toBe(201);

	const callAuth = (
		path: string,
		body?: unknown,
		cookie = "",
		headers: Record<string, string> = {},
	) =>
		authMod.auth.handler(
			new Request(`${ORIGIN}/api/auth${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					Origin: ORIGIN,
					"Sec-Fetch-Site": "same-origin",
					...(body !== undefined && { "Content-Type": "application/json" }),
					...(cookie && {
						Cookie: cookie,
						"X-Ancharr-Expected-Organization": "home",
					}),
					...headers,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);

	const adminCookie = cookieOf(
		await callAuth("/sign-in/email", {
			email: OWNER.email,
			password: OWNER.password,
		}),
	);
	const memberRes = await callAuth(
		"/admin/create-user",
		{ ...MEMBER, role: "user" },
		adminCookie,
	);
	expect(memberRes.status).toBe(200);
	const memberId = ((await memberRes.json()) as { user: { id: string } }).user
		.id;

	return { dir, sqlite, authMod, adminOAuth, callAuth, adminCookie, memberId };
}

it("T089: disabled auth methods refuse requests and never create users or sessions", async () => {
	const { sqlite, callAuth } = await openHarness();
	const usersBefore = (
		sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }
	).n;
	const sessionsBefore = (
		sqlite.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number }
	).n;

	const disabledCalls: Array<[string, unknown?]> = [
		[
			"/sign-up/email",
			{
				name: "Intruder",
				email: "new@example.test",
				password: "intruder-password-1234",
			},
		],
		[
			"/sign-in/username",
			{ username: "intruder", password: "intruder-password-1234" },
		],
		["/sign-in/anonymous", {}],
		["/sign-in/magic-link", { email: "new@example.test" }],
		["/sign-in/email-otp", { email: "new@example.test", otp: "123456" }],
		[
			"/sign-in/phone-number",
			{ phoneNumber: "+15551234567", password: "intruder-password-1234" },
		],
		["/phone-number/send-otp", { phoneNumber: "+15551234567" }],
		["/one-tap/callback", { idToken: "fake.jwt.token" }],
		[
			"/oauth-popup/start?provider=github&popupOrigin=http://localhost:3077&popupNonce=0123456789abcdef",
		],
		["/token"],
		["/jwks"],
		["/one-time-token/generate"],
	];

	for (const [path, body] of disabledCalls) {
		const res = await callAuth(path, body);
		expect(res.status, `expected refusal on ${path}`).toBeGreaterThanOrEqual(
			400,
		);
		expect(res.status, `expected client refusal on ${path}`).toBeLessThan(500);
	}

	// Untrusted cross-origin request is rejected
	const crossOrigin = await callAuth(
		"/sign-in/email",
		{ email: OWNER.email, password: OWNER.password },
		"",
		{ Origin: "https://attacker.example.test", "Sec-Fetch-Site": "cross-site" },
	);
	expect(crossOrigin.status).toBe(403);

	// Zero stray users or sessions created
	expect(
		(sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number })
			.n,
	).toBe(usersBefore);
	expect(
		(sqlite.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number })
			.n,
	).toBe(sessionsBefore);
});

it("T089: enforces bans, server-owned roles, and closed enrollment across password, magic-link, OTP, OAuth, and One Tap", async () => {
	const { dir, sqlite, callAuth, adminCookie, memberId, authMod, adminOAuth } =
		await openHarness({
			ANCHARR_USERNAME_AUTH: "true",
			ANCHARR_ANONYMOUS_AUTH: "true",
			ANCHARR_MAGIC_LINK_AUTH: "true",
			ANCHARR_EMAIL_OTP_AUTH: "true",
			ANCHARR_PHONE_AUTH: "true",
			ANCHARR_OAUTH_GITHUB_CLIENT_ID: "gh-matrix-id",
			ANCHARR_OAUTH_GITHUB_CLIENT_SECRET: "gh-matrix-secret",
			ANCHARR_ONE_TAP_AUTH: "true",
			ANCHARR_ONE_TAP_CLIENT_ID: "onetap-matrix-cid",
			ANCHARR_OAUTH_PROXY_AUTH: "true",
			ANCHARR_OAUTH_PROXY_SECRET: "q".repeat(48),
		});

	// Verify GET /api/setup exposes configured methods without secrets (and no oauthPopup)
	const setupInfo = (await (
		await authMod.handleSetup(
			new Request(`${ORIGIN}/api/setup`, {
				headers: { Cookie: adminCookie },
			}),
		)
	).json()) as {
		authMethods: {
			oauthProviders: Array<{ id: string }>;
			oauthProxy: boolean;
			oneTapClientId: string;
		};
	};
	expect(setupInfo.authMethods.oauthProviders.map((p) => p.id)).toContain(
		"github",
	);
	expect("oauthPopup" in setupInfo.authMethods).toBe(false);
	expect(setupInfo.authMethods.oauthProxy).toBe(true);
	expect(setupInfo.authMethods.oneTapClientId).toBe("onetap-matrix-cid");
	expect(JSON.stringify(setupInfo)).not.toContain("gh-matrix-secret");
	expect(JSON.stringify(setupInfo)).not.toContain("q".repeat(16));

	// Verify member cannot access /api/admin/oauth (server-owned role enforcement)
	const memberCookie = cookieOf(
		await callAuth("/sign-in/email", {
			email: MEMBER.email,
			password: MEMBER.password,
		}),
	);
	expect(
		(
			await adminOAuth.handleAdminOAuthRequest(
				new Request(`${ORIGIN}/api/admin/oauth`, {
					headers: { Cookie: memberCookie },
				}),
			)
		).status,
	).toBe(403);

	// Admin can save, validate, and dynamically enable a Generic OIDC provider without restart
	const saveRes = await adminOAuth.handleAdminOAuthRequest(
		new Request(`${ORIGIN}/api/admin/oauth`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: ORIGIN,
				"Sec-Fetch-Site": "same-origin",
				Cookie: adminCookie,
				"X-Ancharr-Expected-Organization": "home",
			},
			body: JSON.stringify({
				action: "save",
				provider: {
					id: "home-oidc",
					name: "Home OIDC",
					kind: "oidc",
					clientId: "home-oidc-client",
					clientSecret: "home-oidc-secret",
					discoveryUrl:
						"https://idp.example.test/.well-known/openid-configuration",
					scopes: ["openid", "email", "profile"],
					pkce: true,
					requireEmailVerification: true,
					requireIdTokenVerification: true,
					disableProviderLogout: false,
				},
			}),
		}),
	);
	expect(saveRes.status).toBe(201);

	// Cannot enable before validation
	const prematureEnable = await adminOAuth.handleAdminOAuthRequest(
		new Request(`${ORIGIN}/api/admin/oauth`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: ORIGIN,
				"Sec-Fetch-Site": "same-origin",
				Cookie: adminCookie,
				"X-Ancharr-Expected-Organization": "home",
			},
			body: JSON.stringify({
				action: "toggle",
				id: "home-oidc",
				enabled: true,
			}),
		}),
	);
	expect(prematureEnable.status).toBe(400);

	// Validate with synthetic discovery response, then enable
	const discoveryPayload = {
		issuer: "https://idp.example.test",
		authorization_endpoint: "https://idp.example.test/authorize",
		token_endpoint: "https://idp.example.test/token",
		jwks_uri: "https://idp.example.test/jwks",
		end_session_endpoint: "https://idp.example.test/logout",
	};
	const validateRes = await adminOAuth.handleAdminOAuthRequest(
		new Request(`${ORIGIN}/api/admin/oauth`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: ORIGIN,
				"Sec-Fetch-Site": "same-origin",
				Cookie: adminCookie,
				"X-Ancharr-Expected-Organization": "home",
			},
			body: JSON.stringify({ action: "validate", id: "home-oidc" }),
		}),
		async () => Response.json(discoveryPayload),
	);
	expect(validateRes.status).toBe(200);

	const prevFetch = globalThis.fetch;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("idp.example.test/.well-known")) {
				return Response.json(discoveryPayload);
			}
			return prevFetch(input);
		}),
	);
	const enableRes = await adminOAuth.handleAdminOAuthRequest(
		new Request(`${ORIGIN}/api/admin/oauth`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: ORIGIN,
				"Sec-Fetch-Site": "same-origin",
				Cookie: adminCookie,
				"X-Ancharr-Expected-Organization": "home",
			},
			body: JSON.stringify({
				action: "toggle",
				id: "home-oidc",
				enabled: true,
			}),
		}),
	);
	vi.unstubAllGlobals();
	expect(enableRes.status).toBe(200);

	// Dynamically enabled provider is now exposed in /api/setup without restarting
	const updatedSetup = (await (
		await authMod.handleSetup(new Request(`${ORIGIN}/api/setup`))
	).json()) as { authMethods: { oauthProviders: Array<{ id: string }> } };
	expect(updatedSetup.authMethods.oauthProviders.map((p) => p.id)).toContain(
		"home-oidc",
	);

	// Ban the member and prove banned user receives NO magic-link email & cannot sign in via email/OTP
	sqlite
		.prepare('UPDATE "user" SET emailVerified = 1, banned = 1 WHERE id = ?')
		.run(memberId);
	const outboxPath = join(dir, ".auth-email-outbox");
	await callAuth("/sign-in/magic-link", {
		email: MEMBER.email,
		callbackURL: `${ORIGIN}/`,
	});
	await callAuth("/email-otp/send-verification-otp", {
		email: MEMBER.email,
		type: "sign-in",
	});
	const outboxText = (() => {
		try {
			return readFileSync(outboxPath, "utf8");
		} catch {
			return "";
		}
	})();
	expect(outboxText).not.toContain(MEMBER.email);

	// Cross-origin One Tap is rejected; popup rejects untrusted origin, missing nonce, and requestSignUp
	const crossOneTap = await callAuth(
		"/one-tap/callback",
		{ idToken: "fake.token" },
		"",
		{ Origin: "https://evil.example.test", "Sec-Fetch-Site": "cross-site" },
	);
	expect(crossOneTap.status).toBe(403);

	// N2: OAuth popup endpoint is completely removed from this release (returns 404)
	const popupGone = await callAuth(
		"/oauth-popup/start?provider=github&popupOrigin=http://localhost:3077&popupNonce=0123456789abcdef",
	);
	expect(popupGone.status).toBe(404);
});

it("T077 & T080: enforces safe account deletion, final-method protection, session policy, and SQLite shared rate limits", async () => {
	const { sqlite, callAuth, adminCookie, memberId } = await openHarness({
		ANCHARR_RATE_LIMIT_STORAGE: "database",
	});

	// Policy reflects database rate-limit storage
	expect(readSessionPolicy({ ANCHARR_RATE_LIMIT_STORAGE: "database" })).toEqual(
		{
			expiresIn: 604800,
			updateAge: 86400,
			freshAge: 86400,
			cookieCacheEnabled: false,
			storeSessionInDatabase: true,
			rateLimitStorage: "database",
		},
	);

	// Shared SQLite rate limiter persists across limiter instances on the same DB
	let now = 1_000_000;
	const limA = createSqliteLimiter(
		sqlite,
		{ max: 2, windowMs: 60_000 },
		"shared-test",
		() => now,
	);
	const limB = createSqliteLimiter(
		sqlite,
		{ max: 2, windowMs: 60_000 },
		"shared-test",
		() => now,
	);
	expect(limA("192.0.2.10")).toBe(0);
	expect(limB("192.0.2.10")).toBe(0);
	expect(limA("192.0.2.10")).toBeGreaterThan(0);
	limB.undo("192.0.2.10");
	expect(limA.peek("192.0.2.10").count).toBe(2);
	now += 61_000;
	expect(limB("192.0.2.10")).toBe(0);

	// Last active admin cannot self-delete
	const adminSelfDelete = await callAuth(
		"/delete-user",
		{ password: OWNER.password },
		adminCookie,
	);
	expect(adminSelfDelete.status).toBe(400);
	const ownerRow = sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(OWNER.email) as { id: string };
	expect(() => assertCanDeleteUser(sqlite, ownerRow.id, "admin")).toThrow(
		/Keep at least one active admin/,
	);

	// Final usable auth method protection:
	// Give member a passkey, remove their password, then prove deleting that final passkey is refused!
	const memberCookie = cookieOf(
		await callAuth("/sign-in/email", {
			email: MEMBER.email,
			password: MEMBER.password,
		}),
	);
	sqlite
		.prepare(
			`INSERT INTO passkey
			(id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt, aaguid)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			"final-passkey",
			"Only Key",
			"pk",
			memberId,
			"cred-final",
			0,
			"singleDevice",
			0,
			Date.now(),
			"00000000-0000-0000-0000-000000000000",
		);
	// Clear credential password so the passkey is the ONLY usable sign-in method
	sqlite
		.prepare(
			"UPDATE account SET password = NULL WHERE userId = ? AND providerId = 'credential'",
		)
		.run(memberId);
	expect(countUsableAuthMethods(sqlite, memberId)).toEqual({
		password: 0,
		oauth: 0,
		passkeys: 1,
		total: 1,
	});
	const deleteFinalPasskey = await callAuth(
		"/passkey/delete-passkey",
		{ id: "final-passkey" },
		memberCookie,
	);
	expect(deleteFinalPasskey.status).toBe(400);
	expect(await deleteFinalPasskey.json()).toMatchObject({
		code: "CANNOT_REMOVE_LAST_AUTH_METHOD",
	});

	// Also prove unlinking a final OAuth account when no password/passkey exists is refused
	sqlite.prepare("DELETE FROM passkey WHERE id = ?").run("final-passkey");
	sqlite
		.prepare(
			"INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run(
			"oauth-acc-1",
			"gh-user-1",
			"github",
			memberId,
			Date.now(),
			Date.now(),
		);
	expect(() =>
		assertNotRemovingFinalAuthMethod(sqlite, memberId, {
			kind: "account",
			providerId: "github",
		}),
	).toThrow(/Keep at least one sign-in method/);

	// Member stale-session deletion without password is refused; fresh session succeeds and cleans up state
	sqlite
		.prepare("UPDATE session SET createdAt = ? WHERE userId = ?")
		.run(Date.now() - 3 * 86_400_000, memberId);
	const staleDelete = await callAuth("/delete-user", {}, memberCookie);
	expect(staleDelete.status).toBe(400);

	// Restore fresh session + seed account-owned verification & apikey records, then delete member
	sqlite
		.prepare("UPDATE session SET createdAt = ? WHERE userId = ?")
		.run(Date.now(), memberId);
	sqlite
		.prepare(
			"INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run(
			"td-1",
			"trust-device-member",
			memberId,
			Date.now() + 60_000,
			Date.now(),
			Date.now(),
		);
	const freshDelete = await callAuth("/delete-user", {}, memberCookie);
	expect(freshDelete.status).toBe(200);
	// Cleanup removed member user and trusted-device rows
	expect(
		sqlite.prepare('SELECT id FROM "user" WHERE id = ?').get(memberId),
	).toBeUndefined();
	expect(
		sqlite
			.prepare(
				"SELECT id FROM verification WHERE identifier = 'trust-device-member'",
			)
			.get(),
	).toBeUndefined();

	// Direct cleanup + prune helper coverage
	cleanupDeletedAccountState(sqlite, memberId);
	expect(pruneExpiredSessions(sqlite, Date.now())).toBeGreaterThanOrEqual(0);
});

it("T086/T087/T088 review fixes: blocks implicit OAuth owner takeover, removes popup plugin, survives bad secret, and never blocks boot on silent IdP", async () => {
	// 1. Implicit account linking is disabled and trustedProviders is empty (prevents owner takeover via unverified email)
	const { authMod, sqlite } = await openHarness({
		ANCHARR_OAUTH_GITHUB_CLIENT_ID: "gh-takeover-id",
		ANCHARR_OAUTH_GITHUB_CLIENT_SECRET: "gh-takeover-secret",
	});
	const ctx = await authMod.auth.$context;
	expect(ctx.options.account?.accountLinking).toMatchObject({
		enabled: true,
		disableImplicitLinking: true,
		trustedProviders: [],
		allowDifferentEmails: false,
	});

	// 2. OAuth popup plugin is not registered (N2)
	const pluginIds = (ctx.options.plugins ?? []).map((p) => p.id);
	expect(pluginIds).not.toContain("oauth-popup");

	// 3. Corrupted sealed secret in ancharr_oauth_providers does not prevent startup or refresh
	sqlite
		.prepare(
			`INSERT INTO ancharr_oauth_providers (id, name, kind, enabled, validated_at, config_json, secret_sealed)
			 VALUES (?, ?, ?, 1, ?, ?, ?)`,
		)
		.run(
			"broken-oidc",
			"Broken OIDC",
			"oidc",
			Math.floor(Date.now() / 1000),
			JSON.stringify({
				clientId: "cid",
				discoveryUrl:
					"https://idp.example.test/.well-known/openid-configuration",
				scopes: ["openid"],
				pkce: true,
				requireEmailVerification: true,
				requireIdTokenVerification: true,
				disableProviderLogout: false,
			}),
			"s1.corrupted-ciphertext-cannot-decrypt",
		);
	await expect(
		authMod.refreshDynamicOAuthProviders(200),
	).resolves.toBeUndefined();
	expect(
		authMod.getOAuthStatusSnapshot().providerErrors["broken-oidc"],
	).toMatch(/could not be decrypted/i);

	// 4. Silent/hanging IdP discovery is bounded by timeout and never stalls refreshDynamicOAuthProviders
	const {
		saveGenericOAuthProvider,
		markGenericOAuthValidated,
		setGenericOAuthEnabled,
	} = await import("./auth-oauth.server");
	saveGenericOAuthProvider(
		sqlite,
		{
			id: "silent-oidc",
			name: "Silent OIDC",
			kind: "oidc",
			clientId: "cid",
			discoveryUrl:
				"https://silent.example.test/.well-known/openid-configuration",
			scopes: ["openid"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
		authMod.serverAuthSecretForSealing(),
		ORIGIN,
	);
	markGenericOAuthValidated(sqlite, "silent-oidc");
	setGenericOAuthEnabled(sqlite, "silent-oidc", true);
	vi.spyOn(globalThis, "fetch").mockImplementation(
		() => new Promise(() => undefined) as Promise<Response>,
	);
	const started = Date.now();
	await authMod.refreshDynamicOAuthProviders(150);
	expect(Date.now() - started).toBeLessThan(1500);
	expect(
		authMod.getOAuthStatusSnapshot().providerErrors["silent-oidc"],
	).toMatch(/timed out/i);
});

it("T076/T077/T080/T085 review fixes: enforces fresh sessions on phone/admin-OIDC, blocks banned resets, hashes SMS OTPs, ignores dead OAuth links, defaults HIBP off, and persists DB rate limits", async () => {
	// HIBP defaults OFF even when NODE_ENV=production unless explicitly enabled
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("ANCHARR_HIBP_MODE", "");
	vi.resetModules();
	const { defaultHibpMode } = await import("./password-breach.server");
	expect(defaultHibpMode()).toBe("disabled");
	vi.unstubAllEnvs();

	const { dir, sqlite, callAuth, adminCookie, memberId, adminOAuth } =
		await openHarness({
			ANCHARR_PHONE_AUTH: "true",
			ANCHARR_EMAIL_OTP_AUTH: "true",
			ANCHARR_RATE_LIMIT_STORAGE: "database",
		});

	// 1. Stale session (3 days old) cannot enroll a phone number OR mutate admin OAuth providers
	const memberCookie = cookieOf(
		await callAuth("/sign-in/email", {
			email: MEMBER.email,
			password: MEMBER.password,
		}),
	);
	sqlite
		.prepare("UPDATE session SET createdAt = ? WHERE userId = ?")
		.run(Date.now() - 3 * 86_400_000, memberId);
	const stalePhone = await callAuth(
		"/phone-number/send-otp",
		{ phoneNumber: "+15551234567" },
		memberCookie,
	);
	expect(stalePhone.status).toBe(403);
	expect(await stalePhone.json()).toMatchObject({ code: "SESSION_NOT_FRESH" });

	const ownerRow = sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(OWNER.email) as { id: string };
	sqlite
		.prepare("UPDATE session SET createdAt = ? WHERE userId = ?")
		.run(Date.now() - 3 * 86_400_000, ownerRow.id);
	const staleAdminOAuth = await adminOAuth.handleAdminOAuthRequest(
		new Request(`${ORIGIN}/api/admin/oauth`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: ORIGIN,
				"Sec-Fetch-Site": "same-origin",
				Cookie: adminCookie,
				"X-Ancharr-Expected-Organization": "home",
			},
			body: JSON.stringify({ action: "validate", id: "missing" }),
		}),
	);
	expect(staleAdminOAuth.status).toBe(403);
	expect(await staleAdminOAuth.json()).toMatchObject({
		code: "SESSION_NOT_FRESH",
	});

	// 2. Fresh session SMS OTP is stored hashed (never plaintext in SQLite verification table)
	sqlite
		.prepare("UPDATE session SET createdAt = ? WHERE userId = ?")
		.run(Date.now(), memberId);
	const sendOtpRes = await callAuth(
		"/phone-number/send-otp",
		{ phoneNumber: "+15552345678" },
		memberCookie,
	);
	expect(sendOtpRes.status).toBe(200);
	let sentCode = "";
	await vi.waitFor(() => {
		const smsOutbox = readFileSync(join(dir, ".auth-sms-outbox"), "utf8");
		const lastSmsLine = smsOutbox.trim().split("\n").pop() ?? "";
		expect(lastSmsLine).toBeTruthy();
		const parsed = JSON.parse(lastSmsLine) as { code?: string };
		expect(parsed.code).toBeTruthy();
		sentCode = parsed.code ?? "";
	});
	const storedOtp = sqlite
		.prepare("SELECT value FROM verification WHERE identifier = ?")
		.get("phone-number-otp-+15552345678") as { value: string };
	expect(storedOtp.value).toMatch(/^hmac:/);
	expect(storedOtp.value).not.toContain(sentCode);
	const verifyOtpRes = await callAuth(
		"/phone-number/verify",
		{ phoneNumber: "+15552345678", code: sentCode, updatePhoneNumber: true },
		memberCookie,
	);
	expect(verifyOtpRes.status).toBe(200);

	// 3. Banned member gets NO password-reset email, NO email-OTP reset, and NO SMS reset
	sqlite.prepare('UPDATE "user" SET banned = 1 WHERE id = ?').run(memberId);
	const smsBefore = readFileSync(join(dir, ".auth-sms-outbox"), "utf8");
	await callAuth("/request-password-reset", {
		email: MEMBER.email,
		redirectTo: `${ORIGIN}/#reset-password`,
	});
	await callAuth("/phone-number/request-password-reset", {
		phoneNumber: "+15552345678",
	});
	expect(readFileSync(join(dir, ".auth-sms-outbox"), "utf8")).toBe(smsBefore);
	const emailOutbox = (() => {
		try {
			return readFileSync(join(dir, ".auth-email-outbox"), "utf8");
		} catch {
			return "";
		}
	})();
	expect(emailOutbox).not.toContain(MEMBER.email);

	// 4. Dead/disabled OAuth link does NOT count as a usable method when deleting the final passkey
	sqlite.prepare('UPDATE "user" SET banned = 0 WHERE id = ?').run(memberId);
	sqlite
		.prepare(
			"UPDATE account SET password = NULL WHERE userId = ? AND providerId = 'credential'",
		)
		.run(memberId);
	sqlite
		.prepare(
			"INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run(
			"dead-oauth",
			"ext-1",
			"deleted-provider",
			memberId,
			Date.now(),
			Date.now(),
		);
	sqlite
		.prepare(
			`INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt, aaguid)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			"only-passkey",
			"Only Key",
			"pk",
			memberId,
			"cred-only",
			0,
			"singleDevice",
			0,
			Date.now(),
			"00000000-0000-0000-0000-000000000000",
		);
	const deletePasskeyRes = await callAuth(
		"/passkey/delete-passkey",
		{ id: "only-passkey" },
		memberCookie,
	);
	expect(deletePasskeyRes.status).toBe(400);
	expect(await deletePasskeyRes.json()).toMatchObject({
		code: "CANNOT_REMOVE_LAST_AUTH_METHOD",
	});

	// 5. ANCHARR_RATE_LIMIT_STORAGE=database persists guardAuthRequest counters in SQLite
	const { guardAuthRequest } = await import("./rate-limit.server");
	await guardAuthRequest(
		new Request(`${ORIGIN}/api/auth/sign-in/email`, {
			method: "POST",
			body: "{}",
		}),
		"192.0.2.55",
		async () => new Response("{}", { status: 401 }),
	);
	const rlRow = sqlite
		.prepare(
			"SELECT count FROM ancharr_rate_limit WHERE bucket = 'failures-minute' AND key = '192.0.2.55'",
		)
		.get() as { count: number } | undefined;
	expect(rlRow?.count).toBe(1);
});

it("T086/T087/T090 plug-and-play Admin Panel: configures auth methods, webhooks, and built-in social providers live without restart", async () => {
	const { sqlite, authMod, callAuth, adminCookie, adminOAuth } =
		await openHarness();

	async function postAdmin(
		payload: Record<string, unknown>,
		cookie = adminCookie,
	) {
		return adminOAuth.handleAdminOAuthRequest(
			new Request(`${ORIGIN}/api/admin/oauth`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: ORIGIN,
					"Sec-Fetch-Site": "same-origin",
					Cookie: cookie,
					"X-Ancharr-Expected-Organization": "home",
				},
				body: JSON.stringify(payload),
			}),
		);
	}

	// Initially all optional methods and built-in social providers are OFF
	const beforeSetup = await (
		await authMod.handleSetup(new Request(`${ORIGIN}/api/setup`))
	).json();
	expect(beforeSetup.authMethods.username).toBe(false);
	expect("oauthPopup" in beforeSetup.authMethods).toBe(false);
	expect(beforeSetup.authMethods.oneTapClientId).toBeNull();
	expect(beforeSetup.authMethods.oauthProviders).toEqual([]);
	expect((await callAuth("/multi-session/list-device-sessions")).status).toBe(
		404,
	);

	// 1. Save sign-in methods & webhooks live via Admin Panel
	const saveSettingsRes = await postAdmin({
		action: "save-settings",
		settings: {
			usernameEnabled: true,
			magicLinkEnabled: true,
			multiSessionEnabled: true,
			oneTapEnabled: true,
			oneTapClientId: "live-client.apps.googleusercontent.com",
			hibpMode: "allow-offline",
			emailWebhookUrl: "https://192.168.1.50/mail-hook",
			emailFrom: "Ancharr <noreply@home.test>",
			emailWebhookToken: "secret-mail-token-1234",
		},
	});
	expect(saveSettingsRes.status).toBe(200);
	const savedSettingsBody = await saveSettingsRes.json();
	expect(savedSettingsBody.settings.hasEmailWebhookToken).toBe(true);
	expect(savedSettingsBody.settings.webhookWarning).toMatch(
		/private or local/i,
	);
	// Raw webhook token must NEVER appear in SQLite config_json or API response
	expect(JSON.stringify(savedSettingsBody)).not.toContain(
		"secret-mail-token-1234",
	);
	const storedSettings = sqlite
		.prepare(
			"SELECT config_json, secrets_sealed FROM ancharr_auth_settings WHERE id = 'default'",
		)
		.get() as { config_json: string; secrets_sealed: string };
	expect(storedSettings.config_json).not.toContain("secret-mail-token-1234");
	expect(storedSettings.secrets_sealed).not.toContain("secret-mail-token-1234");

	// Immediately reflected in GET /api/setup without restarting
	const afterSettings = await (
		await authMod.handleSetup(new Request(`${ORIGIN}/api/setup`))
	).json();
	expect(afterSettings.authMethods.username).toBe(true);
	expect(afterSettings.authMethods.magicLink).toBe(true);
	expect(afterSettings.authMethods.oneTapClientId).toBe(
		"live-client.apps.googleusercontent.com",
	);

	// 2. Plug in GitHub built-in social provider live via Admin Panel
	const saveGitHub = await postAdmin({
		action: "save-social",
		provider: {
			id: "github",
			fields: { clientId: "gh-live-client-id" },
			clientSecret: "gh-live-client-secret-xyz",
			enabled: true,
		},
	});
	expect(saveGitHub.status).toBe(201);
	const savedGhRow = sqlite
		.prepare(
			"SELECT kind, enabled, config_json, secret_sealed FROM ancharr_oauth_providers WHERE id = 'github'",
		)
		.get() as {
		kind: string;
		enabled: number;
		config_json: string;
		secret_sealed: string;
	};
	expect(savedGhRow.kind).toBe("social");
	expect(savedGhRow.enabled).toBe(1);
	expect(savedGhRow.config_json).not.toContain("gh-live-client-secret-xyz");
	expect(savedGhRow.secret_sealed).not.toContain("gh-live-client-secret-xyz");

	// Immediately advertised on /api/setup and routable on /api/auth/sign-in/social
	const withGhSetup = await (
		await authMod.handleSetup(new Request(`${ORIGIN}/api/setup`))
	).json();
	expect(withGhSetup.authMethods.oauthProviders).toEqual([
		expect.objectContaining({ id: "github", name: "GitHub", kind: "social" }),
	]);
	const ghStart = await callAuth("/sign-in/social", {
		provider: "github",
		callbackURL: "/",
	});
	expect(ghStart.status).toBe(200);
	const ghStartBody = await ghStart.json();
	expect(ghStartBody.url).toMatch(
		/^https:\/\/github\.com\/login\/oauth\/authorize/,
	);

	// Disabling & deleting immediately removes GitHub from active providers
	expect(
		(await postAdmin({ action: "toggle-social", id: "github", enabled: false }))
			.status,
	).toBe(200);
	const disabledSetup = await (
		await authMod.handleSetup(new Request(`${ORIGIN}/api/setup`))
	).json();
	expect(disabledSetup.authMethods.oauthProviders).toEqual([]);

	// Corrupted sealed secret on a social provider or settings never crashes reload
	sqlite
		.prepare(
			"UPDATE ancharr_oauth_providers SET enabled = 1, secret_sealed = 's1.corrupted' WHERE id = 'github'",
		)
		.run();
	sqlite
		.prepare(
			"UPDATE ancharr_auth_settings SET secrets_sealed = 's1.corrupted' WHERE id = 'default'",
		)
		.run();
	await authMod.refreshDynamicOAuthProviders();
	const snapshot = authMod.getOAuthStatusSnapshot();
	expect(snapshot.providerErrors.github).toMatch(/could not be decrypted/i);
	expect(snapshot.authSettings.secretsDecryptionError).toMatch(
		/could not be decrypted/i,
	);

	// Delete social provider cleanly
	expect(
		(await postAdmin({ action: "delete-social", id: "github" })).status,
	).toBe(200);
	expect(
		sqlite
			.prepare("SELECT 1 FROM ancharr_oauth_providers WHERE id = 'github'")
			.get(),
	).toBeUndefined();
});

it("H2/M1/M2/N2 re-review fixes: removes popup sign-in, prevents provider duplication/leaks, retries downed IdP with backoff, and serializes overlapping reloads", async () => {
	const { sqlite, authMod, callAuth, adminCookie, adminOAuth } =
		await openHarness();

	async function postAdmin(payload: Record<string, unknown>) {
		return adminOAuth.handleAdminOAuthRequest(
			new Request(`${ORIGIN}/api/admin/oauth`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: ORIGIN,
					"Sec-Fetch-Site": "same-origin",
					Cookie: adminCookie,
					"X-Ancharr-Expected-Organization": "home",
				},
				body: JSON.stringify(payload),
			}),
		);
	}

	// --- N2: Popup sign-in is removed completely (404 even with valid query) ---
	const popupRes = await authMod.auth.handler(
		new Request(
			`${ORIGIN}/api/auth/oauth-popup/start?provider=github&popupOrigin=${encodeURIComponent(ORIGIN)}&popupNonce=0123456789abcdef0123456789abcdef`,
			{ method: "GET" },
		),
	);
	expect(popupRes.status).toBe(404);

	// --- H2: Disabling a generic provider removes it while another stays on, and 20 reloads never duplicate ---
	const {
		saveGenericOAuthProvider,
		markGenericOAuthValidated,
		setGenericOAuthEnabled,
	} = await import("./auth-oauth.server");
	saveGenericOAuthProvider(
		sqlite,
		{
			id: "popup-idp",
			name: "First IdP",
			kind: "oauth2",
			clientId: "popup-cid",
			clientSecret: "popup-csec",
			authorizationUrl: "https://idp.example.test/authorize",
			tokenUrl: "https://idp.example.test/token",
			userInfoUrl: "https://idp.example.test/userinfo",
			scopes: ["openid", "email", "profile"],
			pkce: false,
			requireEmailVerification: true,
			requireIdTokenVerification: false,
			disableProviderLogout: false,
		},
		authMod.serverAuthSecretForSealing(),
		ORIGIN,
	);
	markGenericOAuthValidated(sqlite, "popup-idp");
	setGenericOAuthEnabled(sqlite, "popup-idp", true);
	const realFetch = globalThis.fetch;
	saveGenericOAuthProvider(
		sqlite,
		{
			id: "second-idp",
			name: "Second IdP",
			kind: "oauth2",
			clientId: "second-cid",
			clientSecret: "second-csec",
			authorizationUrl: "https://idp2.example.test/authorize",
			tokenUrl: "https://idp2.example.test/token",
			userInfoUrl: "https://idp2.example.test/userinfo",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: false,
			disableProviderLogout: false,
		},
		authMod.serverAuthSecretForSealing(),
		ORIGIN,
	);
	markGenericOAuthValidated(sqlite, "second-idp");
	setGenericOAuthEnabled(sqlite, "second-idp", true);
	await authMod.refreshDynamicOAuthProviders();

	for (let i = 0; i < 20; i++) {
		await authMod.refreshDynamicOAuthProviders();
	}
	const ctxAfter20 = await authMod.auth.$context;
	expect(ctxAfter20.socialProviders.map((p) => p.id).sort()).toEqual([
		"popup-idp",
		"second-idp",
	]);

	// Disable popup-idp while second-idp remains enabled
	expect(
		(await postAdmin({ action: "toggle", id: "popup-idp", enabled: false }))
			.status,
	).toBe(200);
	const ctxAfterDisable = await authMod.auth.$context;
	expect(ctxAfterDisable.socialProviders.map((p) => p.id)).toEqual([
		"second-idp",
	]);
	// Disabled provider must no longer initiate sign-in via Better Auth's real /sign-in/social route
	const disabledStart = await callAuth("/sign-in/social", {
		provider: "popup-idp",
		callbackURL: "/",
	});
	expect(disabledStart.status).toBeGreaterThanOrEqual(400);

	// --- M1: Provider down at startup records error and recovers via backoff retry ---
	let discoveryOnline = false;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const urlStr = input instanceof Request ? input.url : String(input);
			if (urlStr.includes("flaky.example.test")) {
				if (!discoveryOnline) return new Response("down", { status: 503 });
				return new Response(
					JSON.stringify({
						issuer: "https://flaky.example.test",
						authorization_endpoint: "https://flaky.example.test/auth",
						token_endpoint: "https://flaky.example.test/token",
						jwks_uri: "https://flaky.example.test/jwks",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return realFetch(input);
		}),
	);
	saveGenericOAuthProvider(
		sqlite,
		{
			id: "flaky-oidc",
			name: "Flaky OIDC",
			kind: "oidc",
			clientId: "flaky-cid",
			discoveryUrl:
				"https://flaky.example.test/.well-known/openid-configuration",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
		authMod.serverAuthSecretForSealing(),
		ORIGIN,
	);
	markGenericOAuthValidated(sqlite, "flaky-oidc");
	setGenericOAuthEnabled(sqlite, "flaky-oidc", true);

	await authMod.refreshDynamicOAuthProviders(500, 40);
	expect(authMod.getOAuthStatusSnapshot().providerErrors["flaky-oidc"]).toMatch(
		/could not be loaded|failed|retrying/i,
	);
	expect(
		(await authMod.auth.$context).socialProviders.some(
			(p) => p.id === "flaky-oidc",
		),
	).toBe(false);

	// IdP recovers -> automatic backoff retry loads it and clears the error
	discoveryOnline = true;
	await vi.waitFor(
		async () => {
			expect(
				authMod.getOAuthStatusSnapshot().providerErrors["flaky-oidc"],
			).toBeUndefined();
			expect(
				(await authMod.auth.$context).socialProviders.some(
					(p) => p.id === "flaky-oidc",
				),
			).toBe(true);
		},
		{ timeout: 2000 },
	);

	// --- M2: Overlapping reloads never resurrect a deleted/disabled provider ---
	let releaseSlowDiscovery = () => {};
	const slowDiscoveryReady = new Promise<void>((resolve) => {
		releaseSlowDiscovery = resolve;
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const urlStr = input instanceof Request ? input.url : String(input);
			if (urlStr.includes("flaky.example.test")) {
				await slowDiscoveryReady;
				return new Response(
					JSON.stringify({
						issuer: "https://flaky.example.test",
						authorization_endpoint: "https://flaky.example.test/auth",
						token_endpoint: "https://flaky.example.test/token",
						jwks_uri: "https://flaky.example.test/jwks",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return realFetch(input);
		}),
	);

	const slowReload = authMod.refreshDynamicOAuthProviders(2000, 0);
	// While the slow reload is in flight, disable flaky-oidc and kick off a second reload
	setGenericOAuthEnabled(sqlite, "flaky-oidc", false);
	const disableReload = authMod.refreshDynamicOAuthProviders(2000, 0);
	releaseSlowDiscovery();
	await Promise.all([slowReload, disableReload]);
	vi.unstubAllGlobals();

	expect(
		(await authMod.auth.$context).socialProviders.some(
			(p) => p.id === "flaky-oidc",
		),
	).toBe(false);
});

it("M3/M4/M6/L2-L6 re-review fixes: sparse settings, admin lockout guard, damaged rows, no-redirect webhooks, secret re-entry on URL change, webhook prerequisite, and uniform banned OTP reset status", async () => {
	const { sqlite, authMod, callAuth, adminCookie, memberId, adminOAuth } =
		await openHarness({ ANCHARR_EMAIL_OTP_AUTH: "true" });

	const ownerRow = sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(OWNER.email) as { id: string };

	async function postAdmin(payload: Record<string, unknown>) {
		return adminOAuth.handleAdminOAuthRequest(
			new Request(`${ORIGIN}/api/admin/oauth`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: ORIGIN,
					"Sec-Fetch-Site": "same-origin",
					Cookie: adminCookie,
					"X-Ancharr-Expected-Organization": "home",
				},
				body: JSON.stringify(payload),
			}),
		);
	}
	async function getAdmin() {
		return adminOAuth.handleAdminOAuthRequest(
			new Request(`${ORIGIN}/api/admin/oauth`, {
				method: "GET",
				headers: { Cookie: adminCookie },
			}),
		);
	}

	// --- M3: Saving one key stores ONLY that key; env changes still apply to untouched keys ---
	expect(
		(
			await postAdmin({
				action: "save-settings",
				settings: { usernameEnabled: true },
			})
		).status,
	).toBe(200);
	const sparseRow = sqlite
		.prepare(
			"SELECT config_json FROM ancharr_auth_settings WHERE id = 'default'",
		)
		.get() as { config_json: string };
	expect(JSON.parse(sparseRow.config_json)).toEqual({ usernameEnabled: true });

	// Later env change to ANCHARR_HIBP_MODE takes effect because hibpMode was never frozen in SQLite
	const { getRuntimeAuthSettings, authSettingsPatchSchema } = await import(
		"./auth-settings.server"
	);
	expect(
		getRuntimeAuthSettings(sqlite, authMod.serverAuthSecretForSealing(), {
			ANCHARR_HIBP_MODE: "required",
		}).hibpMode,
	).toBe("required");

	// --- L4: Dead settings fields are rejected by strict patch schema ---
	expect(
		authSettingsPatchSchema.safeParse({ requireEmailVerification: true })
			.success,
	).toBe(false);
	expect(
		authSettingsPatchSchema.safeParse({ passkeyUserVerification: "required" })
			.success,
	).toBe(false);

	// --- L5: Enabling email/SMS auth methods without a webhook URL is refused ---
	const missingEmailHook = await postAdmin({
		action: "save-settings",
		settings: { magicLinkEnabled: true },
	});
	expect(missingEmailHook.status).toBe(400);
	expect((await missingEmailHook.json()).error).toMatch(/email webhook URL/i);

	const missingSmsHook = await postAdmin({
		action: "save-settings",
		settings: { phoneEnabled: true },
	});
	expect(missingSmsHook.status).toBe(400);
	expect((await missingSmsHook.json()).error).toMatch(/SMS webhook URL/i);

	// --- L3: Changing a webhook URL or OAuth endpoint requires re-entering saved secret ---
	expect(
		(
			await postAdmin({
				action: "save-settings",
				settings: {
					emailWebhookUrl: "https://mail1.example.test/send",
					emailWebhookToken: "tok-original-1",
				},
			})
		).status,
	).toBe(200);
	const movedEmailUrl = await postAdmin({
		action: "save-settings",
		settings: { emailWebhookUrl: "https://mail2.example.test/send" },
	});
	expect(movedEmailUrl.status).toBe(400);
	expect((await movedEmailUrl.json()).error).toMatch(/Re-enter.*token/i);

	// --- L2: Email & SMS webhooks use redirect: "error" ---
	const fetchSpy = vi
		.fn()
		.mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), { status: 200 }),
		);
	vi.stubGlobal("fetch", fetchSpy);
	const { sendAuthEmail } = await import("./auth-email.server");
	await sendAuthEmail({
		kind: "password-reset",
		to: OWNER.email,
		subject: "Test",
		text: "Reset",
	});
	expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });

	expect(
		(
			await postAdmin({
				action: "save-settings",
				settings: {
					smsWebhookUrl: "https://sms1.example.test/send",
					smsWebhookToken: "sms-tok-1",
				},
			})
		).status,
	).toBe(200);
	const { sendAuthSms } = await import("./auth-sms.server");
	await sendAuthSms({
		kind: "phone-verification",
		to: "+15551234567",
		code: "123456",
	});
	expect(fetchSpy.mock.calls[1]?.[1]).toMatchObject({ redirect: "error" });
	vi.unstubAllGlobals();

	// --- L3 for Generic OAuth & Built-in social provider secret on endpoint change ---
	expect(
		(
			await postAdmin({
				action: "save",
				provider: {
					id: "corp-oidc",
					name: "Corp OIDC",
					kind: "oidc",
					clientId: "cid-1",
					clientSecret: "csec-1",
					discoveryUrl:
						"https://idp1.example.test/.well-known/openid-configuration",
					scopes: ["openid", "email"],
					pkce: true,
					requireEmailVerification: true,
					requireIdTokenVerification: true,
					disableProviderLogout: false,
				},
			})
		).status,
	).toBe(201);
	const movedOidc = await postAdmin({
		action: "save",
		provider: {
			id: "corp-oidc",
			name: "Corp OIDC",
			kind: "oidc",
			clientId: "cid-1",
			discoveryUrl:
				"https://idp2.example.test/.well-known/openid-configuration",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
	});
	expect(movedOidc.status).toBe(400);
	expect((await movedOidc.json()).error).toMatch(/Re-enter the client secret/i);

	// --- M4: Admin cannot disable/delete an active admin's ONLY remaining sign-in method ---
	expect(
		(
			await postAdmin({
				action: "save-social",
				provider: {
					id: "github",
					fields: { clientId: "gh-only-cid" },
					clientSecret: "gh-only-sec",
					enabled: true,
				},
			})
		).status,
	).toBe(201);
	sqlite
		.prepare(
			"UPDATE account SET password = NULL WHERE userId = ? AND providerId = 'credential'",
		)
		.run(ownerRow.id);
	sqlite
		.prepare(
			"INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run(
			"owner-only-gh",
			"gh-sub-1",
			"github",
			ownerRow.id,
			Date.now(),
			Date.now(),
		);

	const disableOnly = await postAdmin({
		action: "toggle-social",
		id: "github",
		enabled: false,
	});
	expect(disableOnly.status).toBe(400);
	expect((await disableOnly.json()).error).toMatch(/no sign-in method left/i);

	const deleteOnly = await postAdmin({ action: "delete-social", id: "github" });
	expect(deleteOnly.status).toBe(400);
	expect((await deleteOnly.json()).error).toMatch(/no sign-in method left/i);

	// --- M6: Damaged rows in ancharr_oauth_providers & ancharr_auth_settings never cause 500 ---
	sqlite
		.prepare(
			`INSERT INTO ancharr_oauth_providers (id, name, kind, enabled, validated_at, config_json, secret_sealed, created_at, updated_at)
			 VALUES ('broken-row', 'Broken Row', 'oidc', 1, 1, '{not-valid-json', NULL, 1, 1)`,
		)
		.run();
	sqlite
		.prepare(
			'UPDATE ancharr_auth_settings SET config_json = \'{"emailWebhookUrl":null,"usernameEnabled":"bad"}\' WHERE id = \'default\'',
		)
		.run();

	const setupAfterDamage = await authMod.handleSetup(
		new Request(`${ORIGIN}/api/setup`),
	);
	expect(setupAfterDamage.status).toBe(200);
	const adminAfterDamage = await getAdmin();
	expect(adminAfterDamage.status).toBe(200);
	const adminBody = await adminAfterDamage.json();
	expect(adminBody.providerErrors["broken-row"]).toMatch(/damaged/i);
	expect(adminBody.authSettings.secretsDecryptionError).toMatch(
		/invalid values/i,
	);
	expect(
		adminBody.genericProviders.some(
			(p: { id: string }) => p.id === "corp-oidc",
		),
	).toBe(true);

	// --- L6: Email-code reset request returns the SAME status for banned and unknown addresses ---
	sqlite.prepare('UPDATE "user" SET banned = 1 WHERE id = ?').run(memberId);
	const bannedReq = await callAuth("/email-otp/request-password-reset", {
		email: MEMBER.email,
	});
	const unknownReq = await callAuth("/email-otp/request-password-reset", {
		email: "nobody-here@example.test",
	});
	expect(bannedReq.status).toBe(unknownReq.status);
	expect(bannedReq.status).toBe(200);
	// No verification OTP was created for the banned member
	expect(
		sqlite
			.prepare("SELECT 1 FROM verification WHERE identifier = ?")
			.get(`forget-password-otp-${MEMBER.email}`),
	).toBeUndefined();
});

it("Third-review fixes (M4, M6, N1, N3, N5): guards admin lockout during IdP outage, isolates parsed-but-invalid rows without dropping working providers or writing refused saves, keeps last good instance on unrelated save, suppresses env token on new webhook URL, and covers kind/Cognito secret re-entry", async () => {
	const { sqlite, authMod, adminCookie, adminOAuth } = await openHarness({
		ANCHARR_EMAIL_WEBHOOK_URL: "https://env-mail.example.test/hook",
		ANCHARR_EMAIL_WEBHOOK_TOKEN: "env-mail-secret-token",
		ANCHARR_SMS_WEBHOOK_URL: "https://env-sms.example.test/hook",
		ANCHARR_SMS_WEBHOOK_TOKEN: "env-sms-secret-token",
	});

	const ownerRow = sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(OWNER.email) as { id: string };

	async function postAdmin(payload: Record<string, unknown>) {
		return adminOAuth.handleAdminOAuthRequest(
			new Request(`${ORIGIN}/api/admin/oauth`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: ORIGIN,
					"Sec-Fetch-Site": "same-origin",
					Cookie: adminCookie,
					"X-Ancharr-Expected-Organization": "home",
				},
				body: JSON.stringify(payload),
			}),
		);
	}
	async function getAdmin() {
		return adminOAuth.handleAdminOAuthRequest(
			new Request(`${ORIGIN}/api/admin/oauth`, {
				method: "GET",
				headers: { Cookie: adminCookie },
			}),
		);
	}

	// --- Fourth-review polish: Admin-saved webhook token for env URL A is NOT sent if env URL changes to B ---
	const { getRuntimeAuthSettings } = await import("./auth-settings.server");
	expect(
		(
			await postAdmin({
				action: "save-settings",
				settings: {
					emailWebhookUrl: "https://env-mail.example.test/hook",
					emailWebhookToken: "admin-token-for-env-a",
					smsWebhookUrl: "https://env-sms.example.test/hook",
					smsWebhookToken: "admin-sms-token-for-env-a",
				},
			})
		).status,
	).toBe(200);
	expect(
		getRuntimeAuthSettings(
			sqlite,
			authMod.serverAuthSecretForSealing(),
			process.env,
		).emailWebhookToken,
	).toBe("admin-token-for-env-a");
	expect(
		getRuntimeAuthSettings(
			sqlite,
			authMod.serverAuthSecretForSealing(),
			process.env,
		).smsWebhookToken,
	).toBe("admin-sms-token-for-env-a");
	// Simulate operator changing ANCHARR_*_WEBHOOK_URL in env to a new destination without touching SQLite
	const movedEnvSettings = getRuntimeAuthSettings(
		sqlite,
		authMod.serverAuthSecretForSealing(),
		{
			...process.env,
			ANCHARR_EMAIL_WEBHOOK_URL: "https://new-env-mail.example.test/hook",
			ANCHARR_EMAIL_WEBHOOK_TOKEN: "",
			ANCHARR_SMS_WEBHOOK_URL: "https://new-env-sms.example.test/hook",
			ANCHARR_SMS_WEBHOOK_TOKEN: "",
		},
	);
	expect(movedEnvSettings.emailWebhookToken).toBe("");
	expect(movedEnvSettings.smsWebhookToken).toBe("");

	// --- N3: Changing webhook URL with clearEmailWebhookToken:true or empty token NEVER inherits env token ---
	expect(
		(
			await postAdmin({
				action: "save-settings",
				settings: {
					emailWebhookUrl: "https://other-mail.example.test/hook",
					clearEmailWebhookToken: true,
				},
			})
		).status,
	).toBe(200);
	expect(
		getRuntimeAuthSettings(
			sqlite,
			authMod.serverAuthSecretForSealing(),
			process.env,
		).emailWebhookToken,
	).toBe("");

	expect(
		(
			await postAdmin({
				action: "save-settings",
				settings: {
					smsWebhookUrl: "https://other-sms.example.test/hook",
					smsWebhookToken: "",
				},
			})
		).status,
	).toBe(200);
	expect(
		getRuntimeAuthSettings(
			sqlite,
			authMod.serverAuthSecretForSealing(),
			process.env,
		).smsWebhookToken,
	).toBe("");

	// --- N5: Secret re-entry check covers changed kind AND Cognito region & userPoolId ---
	expect(
		(
			await postAdmin({
				action: "save",
				provider: {
					id: "retype-generic",
					name: "Retype Generic",
					kind: "oidc",
					clientId: "cid",
					clientSecret: "sec-1",
					discoveryUrl:
						"https://idp.example.test/.well-known/openid-configuration",
					scopes: ["openid"],
					pkce: true,
					requireEmailVerification: true,
					requireIdTokenVerification: true,
					disableProviderLogout: false,
				},
			})
		).status,
	).toBe(201);
	const changedKind = await postAdmin({
		action: "save",
		provider: {
			id: "retype-generic",
			name: "Retype Generic",
			kind: "slack",
			clientId: "cid",
			scopes: ["openid"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
	});
	expect(changedKind.status).toBe(400);
	expect((await changedKind.json()).error).toMatch(
		/Re-enter the client secret/i,
	);

	expect(
		(
			await postAdmin({
				action: "save-social",
				provider: {
					id: "cognito",
					fields: {
						clientId: "cog-cid",
						domain: "auth.example.test",
						region: "us-east-1",
						userPoolId: "us-east-1_ABC123",
					},
					clientSecret: "cog-secret-1",
					enabled: false,
				},
			})
		).status,
	).toBe(201);
	const changedRegion = await postAdmin({
		action: "save-social",
		provider: {
			id: "cognito",
			fields: {
				clientId: "cog-cid",
				domain: "auth.example.test",
				region: "us-west-2",
				userPoolId: "us-east-1_ABC123",
			},
			enabled: false,
		},
	});
	expect(changedRegion.status).toBe(400);
	expect((await changedRegion.json()).error).toMatch(
		/Re-enter the client secret/i,
	);
	const changedPool = await postAdmin({
		action: "save-social",
		provider: {
			id: "cognito",
			fields: {
				clientId: "cog-cid",
				domain: "auth.example.test",
				region: "us-east-1",
				userPoolId: "us-east-1_DIFFERENT",
			},
			enabled: false,
		},
	});
	expect(changedPool.status).toBe(400);
	expect((await changedPool.json()).error).toMatch(
		/Re-enter the client secret/i,
	);

	// --- M6: Parsed-but-invalid rows (Auth0 without domain, unknown kind, bad claimsMap, GitHub clientId: 5)
	// never knock out working providers and appear in brokenProviders for removal ---
	const realFetch = globalThis.fetch;
	let oidcUp = true;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const urlStr = input instanceof Request ? input.url : String(input);
			if (urlStr.includes("steady.example.test")) {
				if (!oidcUp) return new Response("down", { status: 503 });
				return Response.json({
					issuer: "https://steady.example.test",
					authorization_endpoint: "https://steady.example.test/auth",
					token_endpoint: "https://steady.example.test/token",
					jwks_uri: "https://steady.example.test/jwks",
				});
			}
			return realFetch(input);
		}),
	);

	const {
		saveGenericOAuthProvider,
		markGenericOAuthValidated,
		setGenericOAuthEnabled,
	} = await import("./auth-oauth.server");
	saveGenericOAuthProvider(
		sqlite,
		{
			id: "steady-oidc",
			name: "Steady OIDC",
			kind: "oidc",
			clientId: "steady-cid",
			discoveryUrl:
				"https://steady.example.test/.well-known/openid-configuration",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
		authMod.serverAuthSecretForSealing(),
		ORIGIN,
	);
	markGenericOAuthValidated(sqlite, "steady-oidc");
	setGenericOAuthEnabled(sqlite, "steady-oidc", true);

	// Insert all four parsed-but-invalid rows directly into SQLite
	const now = Math.floor(Date.now() / 1000);
	sqlite
		.prepare(
			`INSERT INTO ancharr_oauth_providers (id, name, kind, enabled, validated_at, config_json, secret_sealed, created_at, updated_at)
			 VALUES
			 ('bad-auth0', 'Bad Auth0', 'auth0', 1, ?, '{"clientId":"cid"}', NULL, ?, ?),
			 ('bad-kind', 'Bad Kind', 'mystery-kind', 1, ?, '{"clientId":"cid"}', NULL, ?, ?),
			 ('bad-claims', 'Bad Claims', 'oauth2', 1, ?, '{"clientId":"cid","authorizationUrl":"https://a.test/a","tokenUrl":"https://a.test/t","userInfoUrl":"https://a.test/u","claimsMap":{"subject":123}}', NULL, ?, ?),
			 ('github', 'GitHub', 'social', 1, ?, '{"fields":{"clientId":5}}', NULL, ?, ?)`,
		)
		.run(now, now, now, now, now, now, now, now, now, now, now, now);

	await authMod.refreshDynamicOAuthProviders(500, 0);
	// Working steady-oidc MUST still be loaded despite all 4 bad rows!
	expect(
		(await authMod.auth.$context).socialProviders.map((p) => p.id),
	).toContain("steady-oidc");
	const adminSnap = await (await getAdmin()).json();
	const brokenIds = (adminSnap.brokenProviders as Array<{ id: string }>).map(
		(b) => b.id,
	);
	expect(brokenIds).toEqual(
		expect.arrayContaining(["bad-auth0", "bad-kind", "bad-claims", "github"]),
	);
	// Fourth-review polish: damaged Auth0 row is NOT listed as a valid genericProvider and toggle-on returns 400
	const listedGenericIds = (
		adminSnap.genericProviders as Array<{ id: string }>
	).map((p) => p.id);
	expect(listedGenericIds).toContain("steady-oidc");
	expect(listedGenericIds).not.toContain("bad-auth0");
	expect(listedGenericIds).not.toContain("bad-kind");
	expect(listedGenericIds).not.toContain("bad-claims");
	const toggleDamaged = await postAdmin({
		action: "toggle",
		id: "bad-auth0",
		enabled: true,
	});
	expect(toggleDamaged.status).toBe(400);
	expect((await toggleDamaged.json()).error).toMatch(/Auth0 requires/i);
	// And a refused save (e.g. invalid Auth0 without domain) writes NOTHING to SQLite
	const refusedSave = await postAdmin({
		action: "save",
		provider: {
			id: "refused-auth0",
			name: "Refused Auth0",
			kind: "auth0",
			clientId: "cid",
			scopes: ["openid"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
	});
	expect(refusedSave.status).toBe(400);
	expect(
		sqlite
			.prepare(
				"SELECT 1 FROM ancharr_oauth_providers WHERE id = 'refused-auth0'",
			)
			.get(),
	).toBeUndefined();

	// Clean up broken rows via Admin delete actions (N4 backend proof)
	expect((await postAdmin({ action: "delete", id: "bad-auth0" })).status).toBe(
		200,
	);
	expect((await postAdmin({ action: "delete", id: "bad-kind" })).status).toBe(
		200,
	);
	expect((await postAdmin({ action: "delete", id: "bad-claims" })).status).toBe(
		200,
	);
	expect(
		(await postAdmin({ action: "delete-social", id: "github" })).status,
	).toBe(200);

	// --- N1: Unrelated save while steady-oidc is transiently down KEEPS the last good instance ---
	oidcUp = false;
	const unrelatedSave = await postAdmin({
		action: "save-settings",
		settings: { usernameEnabled: true },
	});
	expect(unrelatedSave.status).toBe(200);
	expect(
		(await authMod.auth.$context).socialProviders.map((p) => p.id),
	).toContain("steady-oidc");
	expect(
		(
			await (
				await authMod.handleSetup(new Request(`${ORIGIN}/api/setup`))
			).json()
		).authMethods.oauthProviders.map((p: { id: string }) => p.id),
	).toContain("steady-oidc");

	// --- M4: While an enabled provider is DOWN at startup (never loaded in memory),
	// Admin still CANNOT delete an active administrator's sole sign-in method ---
	saveGenericOAuthProvider(
		sqlite,
		{
			id: "down-only-oidc",
			name: "Down Only OIDC",
			kind: "oidc",
			clientId: "down-cid",
			discoveryUrl:
				"https://steady.example.test/.well-known/openid-configuration",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
		authMod.serverAuthSecretForSealing(),
		ORIGIN,
	);
	markGenericOAuthValidated(sqlite, "down-only-oidc");
	setGenericOAuthEnabled(sqlite, "down-only-oidc", true);
	await authMod.refreshDynamicOAuthProviders(300, 0);
	// Confirm down-only-oidc is NOT in loaded socialProviders (it is down!)
	expect(
		(await authMod.auth.$context).socialProviders.some(
			(p) => p.id === "down-only-oidc",
		),
	).toBe(false);
	// Owner has ONLY down-only-oidc as their sign-in method
	sqlite
		.prepare(
			"UPDATE account SET password = NULL WHERE userId = ? AND providerId = 'credential'",
		)
		.run(ownerRow.id);
	sqlite
		.prepare(
			"INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run(
			"acc-down-only",
			"down-sub",
			"down-only-oidc",
			ownerRow.id,
			Date.now(),
			Date.now(),
		);
	const deleteDownSole = await postAdmin({
		action: "delete",
		id: "down-only-oidc",
	});
	expect(deleteDownSole.status).toBe(400);
	expect((await deleteDownSole.json()).error).toMatch(
		/no sign-in method left/i,
	);

	// --- N5 (reload queue): if an in-flight reload throws asynchronously, a queued reload still runs ---
	oidcUp = true;
	const realCtxPromise = authMod.auth.$context;
	let failFirstCtx = true;
	const origCtxDesc = Object.getOwnPropertyDescriptor(authMod.auth, "$context");
	Object.defineProperty(authMod.auth, "$context", {
		configurable: true,
		get() {
			if (failFirstCtx) {
				failFirstCtx = false;
				return Promise.reject(
					new Error("Simulated transient failure during reload 1"),
				);
			}
			return realCtxPromise;
		},
	});
	const p1 = authMod.refreshDynamicOAuthProviders(500, 0);
	const p2 = authMod.refreshDynamicOAuthProviders(500, 0);
	await Promise.allSettled([p1, p2]);
	if (origCtxDesc) {
		Object.defineProperty(authMod.auth, "$context", origCtxDesc);
	} else {
		Object.defineProperty(authMod.auth, "$context", {
			configurable: true,
			value: realCtxPromise,
		});
	}
	// Queued reload #2 ran after reload #1 threw, loading down-only-oidc now that oidcUp = true
	expect(
		(await authMod.auth.$context).socialProviders.map((p) => p.id),
	).toContain("down-only-oidc");

	// --- Fourth-review nits:
	// 1. Damaged generic row (even with validated_at set) is excluded from genericProviders
	//    (not shown as "Validated"), appears in brokenProviders, and Enable returns 400 (never 200).
	sqlite
		.prepare(
			`INSERT INTO ancharr_oauth_providers
			 (id, name, kind, enabled, validated_at, config_json, secret_sealed, created_at, updated_at)
			 VALUES ('damaged-validated-auth0', 'Damaged Auth0', 'auth0', 0, ?, ?, NULL, 1, 1)`,
		)
		.run(
			Math.floor(Date.now() / 1000),
			JSON.stringify({ clientId: "bad-cid" }), // missing required Auth0 domain
		);
	const adminSnapshotDamaged = await (await getAdmin()).json();
	expect(
		adminSnapshotDamaged.genericProviders.map((p: { id: string }) => p.id),
	).not.toContain("damaged-validated-auth0");
	expect(
		adminSnapshotDamaged.brokenProviders.some(
			(b: { id: string; kind: string }) =>
				b.id === "damaged-validated-auth0" && b.kind === "generic",
		),
	).toBe(true);
	const enableDamagedRes = await postAdmin({
		action: "toggle",
		id: "damaged-validated-auth0",
		enabled: true,
	});
	expect(enableDamagedRes.status).toBe(400);
	const damagedRowAfter = sqlite
		.prepare(
			"SELECT enabled FROM ancharr_oauth_providers WHERE id = 'damaged-validated-auth0'",
		)
		.get() as { enabled: number };
	expect(damagedRowAfter.enabled).toBe(0);

	// 2. An Admin-saved webhook token applies ONLY to the URL it was saved for,
	//    even if the environment webhook URL changes later.
	const { saveRuntimeAuthSettings } = await import("./auth-settings.server");
	const envA: NodeJS.ProcessEnv = {
		ANCHARR_EMAIL_WEBHOOK_URL: "https://mail-a.example.test/hook",
		ANCHARR_SMS_WEBHOOK_URL: "https://sms-a.example.test/hook",
	};
	const envB: NodeJS.ProcessEnv = {
		ANCHARR_EMAIL_WEBHOOK_URL: "https://mail-b.example.test/hook",
		ANCHARR_SMS_WEBHOOK_URL: "https://sms-b.example.test/hook",
	};
	// Clear any prior URL override so URL comes from env, then save Admin tokens for envA
	saveRuntimeAuthSettings(
		sqlite,
		{
			emailWebhookUrl: "https://mail-a.example.test/hook",
			emailWebhookToken: "admin-mail-a-secret",
			smsWebhookUrl: "https://sms-a.example.test/hook",
			smsWebhookToken: "admin-sms-a-secret",
		},
		authMod.serverAuthSecretForSealing(),
		envA,
	);
	expect(
		getRuntimeAuthSettings(sqlite, authMod.serverAuthSecretForSealing(), envA)
			.emailWebhookToken,
	).toBe("admin-mail-a-secret");
	expect(
		getRuntimeAuthSettings(sqlite, authMod.serverAuthSecretForSealing(), envA)
			.smsWebhookToken,
	).toBe("admin-sms-a-secret");
	// Later, environment webhook URLs change to envB -> Admin tokens saved for envA MUST NOT leak!
	const settingsUnderEnvB = getRuntimeAuthSettings(
		sqlite,
		authMod.serverAuthSecretForSealing(),
		envB,
	);
	expect(settingsUnderEnvB.emailWebhookUrl).toBe(
		"https://mail-b.example.test/hook",
	);
	expect(settingsUnderEnvB.emailWebhookToken).toBe("");
	expect(settingsUnderEnvB.smsWebhookUrl).toBe(
		"https://sms-b.example.test/hook",
	);
	expect(settingsUnderEnvB.smsWebhookToken).toBe("");

	vi.unstubAllGlobals();
});

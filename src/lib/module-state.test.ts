import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { stubAuth } from "#/lib/test-auth";

afterEach(() => {
	vi.doUnmock("#/lib/better-auth.server");
	vi.unstubAllEnvs();
});

/**
 * The server build loads this code more than once: for startup plugins (schedulers, the resumed
 * setup run) and for routes. A module variable is therefore not shared. What an owner can change
 * belongs in SQLite and is read there. Each exception below says why its state may stay in memory.
 */
const allowed: Record<string, string> = {
	"lib/adapters/registry.server.ts pollsHolder": "shared through globalThis",
	"lib/ai/models.server.ts cache":
		"a provider's model list by key, for five minutes",
	"lib/ai/setup-agent/plan.server.ts lastRefresh":
		"a throttle, used by routes only",
	"lib/ai/setup-agent/plan.server.ts rawNames":
		"a device name from the preview an approval has just read; without it the approval is refused",
	"lib/ai/setup-agent/runner.server.ts shared":
		"one runner per copy and organization; the lease in SQLite decides which one drives",
	"lib/ai/setup-agent/store.server.ts holder":
		"marks the running call chain only",
	"lib/ai/setup-agent/tools.server.ts phaseBatch":
		"groups questions for display; the copy that drives the run uses it",
	"lib/audit-context.server.ts context": "marks the running call chain only",
	"lib/audit-context.server.ts organizations":
		"marks one request's session; the copy that authorized it also runs it",
	"lib/adapters/registry.server.ts activePolls": "shared through globalThis",
	"lib/actions/private-route.server.ts writesHolder":
		"shared through globalThis across duplicate loads in this process",
	"lib/actions/private-route.server.ts caddyWrites":
		"one in-flight Caddy route write per origin in this process; SQLite owns durable plan state",
	"lib/better-auth.server.ts url": "read from the environment once, at load",
	"lib/better-auth.server.ts oneTapPluginOptions":
		"Better Auth oneTap plugin options object, synced from SQLite before each One Tap request and reload",
	"lib/better-auth.server.ts oauthSync":
		"per-copy Better Auth socialProviders cache and single-flight reload queue, synced against SQLite config fingerprint before requests",
	"lib/captcha-client.ts configured":
		"browser-only CAPTCHA config; bundled into _ssr/routes only and never mutated on server routes",
	"lib/captcha-client.ts configurationKey":
		"browser-only CAPTCHA config key; bundled into _ssr/routes only and never mutated on server routes",
	"lib/captcha-client.ts responseToken":
		"browser-only CAPTCHA token; bundled into _ssr/routes only and never mutated on server routes",
	"lib/captcha-client.ts botIdInitialization":
		"browser-only BotID init promise; bundled into _ssr/routes only and never mutated on server routes",
	"lib/captcha-client.ts scriptLoads":
		"browser-only CAPTCHA script load cache; bundled into _ssr/routes only and never mutated on server routes",
	"lib/ai/setup-agent/http.server.ts deviceScans": "shared through globalThis",
	"lib/ai/setup-agent/http.server.ts scanHolder": "shared through globalThis",
	"lib/kb/akb/position.server.ts unsettled":
		"marks an open knowledge file; each copy opens and checks its own",
	"lib/kb/akb/runtime.server.ts registry": "shared through globalThis",
	"lib/kb/akb/runtime.server.ts files": "shared through globalThis",
	"lib/kb/akb/runtime.server.ts openedFiles":
		"the open file of each organization; checked on every refresh",
	"lib/auth.server.ts admins":
		"proof within one request; another copy refuses it",
	"lib/checks.ts fatal": "marks objects within one validation",
	"lib/kb/akb/generation.server.ts drivers":
		"belongs to an open knowledge file",
	"lib/auth-client.ts sentFor":
		"browser-only; ties an answer to the session its request was sent for",
	"lib/offline-snapshot.ts knownSession":
		"browser-only; the last session this page was told about",
	"lib/offline-snapshot.ts sessionEpoch":
		"browser-only counter of session changes; holds no content",
	"lib/offline-snapshot.ts activeOwner":
		"browser-only owner of the saved offline page; set in an effect, which a server render never runs",
	"lib/offline-snapshot.ts boundStorage":
		"browser-only; set once a window can tell of another tab",
	"lib/offline-snapshot.ts cachedParsed":
		"browser-only copy of this browser's saved offline page; without browser storage it stays empty",
	"lib/offline-snapshot.ts cachedRaw":
		"browser-only copy of this browser's saved offline page; without browser storage it stays empty",
	"lib/offline-snapshot.ts listeners":
		"browser-only store subscriptions; a server render never subscribes",
	"lib/offline-snapshot.ts snapshotEpoch":
		"browser-only counter that ends reads begun before a sign-out; holds no content",
	"lib/oauth-resource.server.ts mcpLimiter":
		"its limiter windows are shared through globalThis via the named `mcp-oauth` key",
	"lib/offline-status.ts boundWindow":
		"browser-only; set once the window listeners are on",
	"lib/offline-status.ts forcedOnline": "set by tests only",
	"lib/offline-status.ts listeners":
		"browser-only store subscriptions; a server render never subscribes",
	"lib/owner-proof.server.ts issued":
		"proof within one request; another copy refuses it",
	"lib/owner-request.ts memoryExpectedOrganization":
		"browser-only; the organization this page writes to while tab storage is unavailable",
	"lib/owner-request.ts initializedTabStorage":
		"browser-only; whether this page load already took its organization",
	"lib/pins/file.server.ts shared": "shared through globalThis",
	"lib/pins/pins.server.ts shared": "shared through globalThis",
	"lib/rate-limit.server.ts failuresPerMinute": "shared through globalThis",
	"lib/rate-limit.server.ts failuresPerHour": "shared through globalThis",
	"lib/rate-limit.server.ts allFailures": "shared through globalThis",
	"lib/rate-limit.server.ts sensitiveLimiter": "shared through globalThis",
	"lib/rate-limit.server.ts wrongDeviceCodes": "shared through globalThis",
	"lib/rate-limit.server.ts setup": "used by routes only",
	"lib/rate-limit.server.ts actions": "used by routes only",
	"lib/routines/alive.ts shared": "shared through globalThis",
	"lib/routines/engine.server.ts passes": "shared through globalThis",
	"lib/routines/engine.server.ts shared": "shared through globalThis",
	"lib/curator/runner.server.ts shared": "shared through globalThis",
	"lib/curator/runner.server.ts active": "shared through globalThis",
	"lib/curator/runner.server.ts deps": "set by tests only",
	"lib/curator/store.server.ts holder": "marks the running call chain only",
	"lib/session-reauth.ts held":
		"browser-only; the session this page keeps during a second-factor challenge, ten minutes at most",
	"lib/session-reauth.ts ended":
		"browser-only; whether the hub said the held session is over",
	"lib/session-reauth.ts lastUser":
		"browser-only; whose session this page last saw, so another person does not get their pin",
	"lib/session-reauth.ts stopWatching":
		"browser-only; removes the listeners of the held page",
	"lib/session-reauth.ts listeners":
		"browser-only store subscriptions; a server render never subscribes",
};

it("keeps no new state in a module variable without a reason", () => {
	const root = join(import.meta.dirname, "..");
	const found = ["lib", "server", "utils", "routes"].flatMap((folder) =>
		readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
			.filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
			// The simulated homelab runs in tests only.
			.filter((file) => !file.startsWith("discovery/homelab/"))
			.flatMap((file) => {
				const source = readFileSync(join(root, folder, file), "utf8");
				const empty = [
					...source.matchAll(
						/^(?:export )?(?:(?:let|var) (\w+)|const (\w+)(?:: [^=\n]+)? =\s*(?:new (?:Map|Set|WeakMap|WeakSet|AsyncLocalStorage)\b(?:<[^()]*>)?\(\)|createLimiter\(|globalThis as (?!typeof)))/gm,
					),
				].map((match) => match[1] ?? match[2]);
				// Any other constant whose content the file changes, object and array literals included.
				const changed = [
					...source.matchAll(/^(?:export )?const (\w+)\b/gm),
				].flatMap(([, name]) =>
					new RegExp(
						`(?<![\\w.])${name}(?:\\.(?:push|pop|shift|unshift|splice|sort|reverse|set|add|delete|clear)\\(|(?:\\.\\w+|\\[[^\\]\\n]+\\])+\\s*(?:=(?![=>])|[+-]=|\\?\\?=|\\+\\+|--))|delete ${name}[.\\[]|Object\\.assign\\(${name}\\b`,
						"m",
					).test(source)
						? [name]
						: [],
				);
				return [...new Set([...empty, ...changed])].map(
					(name) => `${folder}/${file} ${name}`,
				);
			}),
	);
	expect(found.sort()).toEqual(Object.keys(allowed).sort());
});

it("shows a setting changed in one loaded copy to the other", async () => {
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-copies-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	const load = async () => {
		vi.resetModules();
		const { sqlite } = await import("#/db");
		return {
			sqlite,
			registry: await import("#/lib/adapters/registry.server"),
			routines: await import("#/lib/routines/engine.server"),
		};
	};
	const plugins = await load();
	const routes = await load();
	onTestFinished(() => {
		plugins.sqlite.close();
		routes.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const now = new Date("2026-12-24T08:00:00Z");
	const later = new Date("2027-12-24T08:00:00Z");

	// Each setting is read in the plugin copy first, so a cached answer would show.
	const { provider } = routes.registry.saveProvider({
		action: "save",
		driver: "caddy",
		name: "Caddy",
		baseUrl: "http://192.168.1.3:2019",
	});
	const due = () => plugins.registry.claimDueProviders(later, 5);
	const { handleProvidersRequest } = routes.registry;
	const { sessionHeaders, testOrigin } = await import("#/lib/test-auth");
	const schedule = (intervalMinutes: number | null) =>
		handleProvidersRequest(
			new Request(`${testOrigin}/api/providers`, {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify({
					action: "schedule",
					id: provider.id,
					intervalMinutes,
				}),
			}),
		);
	expect((await schedule(null)).status).toBe(200);
	expect(due()).toEqual([]);
	expect((await schedule(60)).status).toBe(200);
	expect(due()).toEqual([provider.id]);
	expect((await schedule(null)).status).toBe(200);
	expect(due()).toEqual([]);

	const [routine] = plugins.routines.listRoutines();
	expect(plugins.routines.dueRoutines(later)).toContain(routine?.id);
	if (!routine) throw new Error("no routines");
	routes.routines.configureRoutine(routine.id, { enabled: false }, now);
	expect(plugins.routines.dueRoutines(later)).not.toContain(routine.id);

	expect(plugins.routines.listChecks()).toEqual([]);
	const check = routes.routines.saveCheck(
		{
			title: "Container stopped",
			severity: "warning",
			enabled: true,
			match: {},
			when: {},
		} as never,
		"u-admin",
	);
	expect(plugins.routines.listChecks().map((c) => c.id)).toEqual([check.id]);

	// One check of a connection at a time, whichever copy asks.
	let release = (): void => undefined;
	const held = new Promise<never[]>((resolve) => {
		release = () => resolve([]);
	});
	const slow = { readInfra: () => held };
	const first = plugins.registry.pollProvider(provider.id, slow);
	await expect(routes.registry.pollProvider(provider.id, slow)).rejects.toThrow(
		routes.registry.CHECK_BUSY,
	);
	release();
	expect((await first).reading.ok).toBe(true);
});

it("propagates OAuth provider disable, delete, and secret rotation from one loaded copy to another", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-oauth-copies-"));
	const dbFile = join(dir, "test.db");
	const origin = "http://localhost:3991";
	vi.stubEnv("DATABASE_URL", dbFile);
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "c".repeat(48));
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));

	const discoveryDoc = {
		issuer: "https://idp.copies.test",
		authorization_endpoint: "https://idp.copies.test/authorize",
		token_endpoint: "https://idp.copies.test/token",
		userinfo_endpoint: "https://idp.copies.test/userinfo",
		jwks_uri: "https://idp.copies.test/jwks.json",
	};
	const tokenSecrets: string[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.toString()
						: input.url;
			if (url === "https://idp.copies.test/.well-known/openid-configuration") {
				return new Response(JSON.stringify(discoveryDoc), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "https://idp.copies.test/token") {
				const bodyText =
					typeof init?.body === "string"
						? init.body
						: init?.body instanceof URLSearchParams
							? init.body.toString()
							: "";
				const params = new URLSearchParams(bodyText);
				const secretFromBody = params.get("client_secret");
				const authHeader = new Headers(init?.headers).get("authorization");
				const secretFromBasic = authHeader?.startsWith("Basic ")
					? Buffer.from(authHeader.slice(6), "base64")
							.toString("utf8")
							.split(":")
							.slice(1)
							.join(":")
					: null;
				tokenSecrets.push(secretFromBody ?? secretFromBasic ?? "");
				return new Response(
					JSON.stringify({
						access_token: "tok",
						token_type: "Bearer",
						expires_in: 300,
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				);
			}
			return new Response("not found", { status: 404 });
		}),
	);

	const loadCopy = async () => {
		vi.resetModules();
		const { sqlite } = await import("#/db");
		const authMod = await import("#/lib/better-auth.server");
		const oauthMod = await import("#/lib/auth-oauth.server");
		await authMod.authReady;
		return { sqlite, authMod, oauthMod };
	};

	const copyA = await loadCopy();
	const copyB = await loadCopy();
	onTestFinished(() => {
		vi.unstubAllGlobals();
		copyA.sqlite.close();
		copyB.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const signInSocial = (
		copy: Awaited<ReturnType<typeof loadCopy>>,
		provider: string,
	) =>
		copy.authMod.auth.handler(
			new Request(`${origin}/api/auth/sign-in/social`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					"Sec-Fetch-Site": "same-origin",
				},
				body: JSON.stringify({ provider, callbackURL: `${origin}/` }),
			}),
		);

	// Copy A enables built-in GitHub and Generic OIDC provider.
	copyA.oauthMod.saveBuiltInSocialProvider(
		copyA.sqlite,
		{
			id: "github",
			fields: { clientId: "gh-cid-1" },
			clientSecret: "gh-secret-1",
			enabled: true,
		},
		copyA.authMod.serverAuthSecretForSealing(),
		origin,
	);
	copyA.oauthMod.saveGenericOAuthProvider(
		copyA.sqlite,
		{
			id: "corp-oidc",
			name: "Corp OIDC",
			kind: "oidc",
			clientId: "oidc-cid-1",
			clientSecret: "oidc-secret-1",
			discoveryUrl: "https://idp.copies.test/.well-known/openid-configuration",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
		copyA.authMod.serverAuthSecretForSealing(),
		origin,
	);
	copyA.oauthMod.markGenericOAuthValidated(copyA.sqlite, "corp-oidc");
	copyA.oauthMod.setGenericOAuthEnabled(
		copyA.sqlite,
		"corp-oidc",
		true,
		origin,
		copyA.authMod.serverAuthSecretForSealing(),
	);
	await copyA.authMod.refreshDynamicOAuthProviders();

	// Copy B sees both providers immediately and uses their initial secrets.
	expect((await signInSocial(copyB, "github")).status).toBe(200);
	expect((await signInSocial(copyB, "corp-oidc")).status).toBe(200);
	const copyBCtxInitial = await copyB.authMod.auth.$context;
	expect(
		copyBCtxInitial.socialProviders.find((p) => p.id === "github")?.options
			?.clientSecret,
	).toBe("gh-secret-1");
	const initialOidc = copyBCtxInitial.socialProviders.find(
		(p) => p.id === "corp-oidc",
	);
	expect(initialOidc).toBeDefined();
	await initialOidc?.validateAuthorizationCode({
		code: "code-1",
		redirectURI: `${origin}/api/auth/oauth2/callback/corp-oidc`,
	});
	expect(tokenSecrets).toEqual(["oidc-secret-1"]);

	// Copy A rotates secrets for BOTH GitHub and Corp OIDC.
	copyA.oauthMod.saveBuiltInSocialProvider(
		copyA.sqlite,
		{
			id: "github",
			fields: { clientId: "gh-cid-1" },
			clientSecret: "gh-secret-2",
			enabled: true,
		},
		copyA.authMod.serverAuthSecretForSealing(),
		origin,
	);
	copyA.oauthMod.saveGenericOAuthProvider(
		copyA.sqlite,
		{
			id: "corp-oidc",
			name: "Corp OIDC",
			kind: "oidc",
			clientId: "oidc-cid-1",
			clientSecret: "oidc-secret-2",
			discoveryUrl: "https://idp.copies.test/.well-known/openid-configuration",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
		copyA.authMod.serverAuthSecretForSealing(),
		origin,
	);
	copyA.oauthMod.markGenericOAuthValidated(copyA.sqlite, "corp-oidc");
	copyA.oauthMod.setGenericOAuthEnabled(
		copyA.sqlite,
		"corp-oidc",
		true,
		origin,
		copyA.authMod.serverAuthSecretForSealing(),
	);
	await copyA.authMod.refreshDynamicOAuthProviders();

	// Copy B immediately picks up the rotated secrets on its next request (never old secrets).
	expect((await signInSocial(copyB, "github")).status).toBe(200);
	const copyBCtxRotated = await copyB.authMod.auth.$context;
	expect(
		copyBCtxRotated.socialProviders.find((p) => p.id === "github")?.options
			?.clientSecret,
	).toBe("gh-secret-2");
	const rotatedOidc = copyBCtxRotated.socialProviders.find(
		(p) => p.id === "corp-oidc",
	);
	expect(rotatedOidc).toBeDefined();
	tokenSecrets.length = 0;
	await rotatedOidc?.validateAuthorizationCode({
		code: "code-2",
		redirectURI: `${origin}/api/auth/oauth2/callback/corp-oidc`,
	});
	expect(tokenSecrets).toEqual(["oidc-secret-2"]);

	// Copy A disables GitHub and deletes Corp OIDC.
	copyA.oauthMod.setBuiltInSocialEnabled(copyA.sqlite, "github", false);
	copyA.oauthMod.deleteGenericOAuthProvider(copyA.sqlite, "corp-oidc");
	await copyA.authMod.refreshDynamicOAuthProviders();

	// Copy B refuses sign-in through BOTH providers at once and omits them from /api/setup.
	expect((await signInSocial(copyB, "github")).status).toBeGreaterThanOrEqual(
		400,
	);
	expect(
		(await signInSocial(copyB, "corp-oidc")).status,
	).toBeGreaterThanOrEqual(400);
	const setupAfter = (await (
		await copyB.authMod.handleSetup(new Request(`${origin}/api/setup`))
	).json()) as { authMethods: { oauthProviders: Array<{ id: string }> } };
	expect(setupAfter.authMethods.oauthProviders).toEqual([]);
});

it("propagates changed email/SMS webhooks, switched-off sign-in methods, and sensitiveLimiter across loaded copies", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-settings-copies-"));
	const dbFile = join(dir, "test.db");
	const origin = "http://localhost:3992";
	vi.stubEnv("DATABASE_URL", dbFile);
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "d".repeat(48));
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));

	const delivered: Array<{ url: string; auth: string | null }> = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.toString()
						: input.url;
			const headers = new Headers(init?.headers);
			delivered.push({ url, auth: headers.get("authorization") });
			return new Response("ok", { status: 200 });
		}),
	);

	const loadCopy = async () => {
		vi.resetModules();
		const { sqlite } = await import("#/db");
		const authMod = await import("#/lib/better-auth.server");
		const settingsMod = await import("#/lib/auth-settings.server");
		const emailMod = await import("#/lib/auth-email.server");
		const smsMod = await import("#/lib/auth-sms.server");
		const rateMod = await import("#/lib/rate-limit.server");
		await authMod.authReady;
		return { sqlite, authMod, settingsMod, emailMod, smsMod, rateMod };
	};

	const copyA = await loadCopy();
	const copyB = await loadCopy();
	onTestFinished(() => {
		vi.unstubAllGlobals();
		delete (globalThis as Record<symbol, unknown>)[
			Symbol.for("ancharr.rate-limit")
		];
		copyA.sqlite.close();
		copyB.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	// Copy A configures webhooks + enables optional sign-in methods.
	copyA.settingsMod.saveRuntimeAuthSettings(
		copyA.sqlite,
		{
			emailWebhookUrl: "https://hook-a.example.test/mail",
			emailWebhookToken: "mail-token-a",
			smsWebhookUrl: "https://hook-a.example.test/sms",
			smsWebhookToken: "sms-token-a",
			magicLinkEnabled: true,
			emailOtpEnabled: true,
			phoneEnabled: true,
			usernameEnabled: true,
			anonymousEnabled: true,
			oneTapEnabled: true,
			oneTapClientId: "google-cid-a",
		},
		copyA.authMod.serverAuthSecretForSealing(),
		process.env,
	);

	// Copy B delivers via hook-a immediately.
	await copyB.emailMod.sendAuthEmail({
		kind: "magic-link",
		to: "owner@example.test",
		subject: "Sign in",
		text: "Link",
	});
	await copyB.smsMod.sendAuthSms({
		kind: "phone-verification",
		to: "+15551234567",
		code: "123456",
	});
	expect(delivered).toEqual([
		{ url: "https://hook-a.example.test/mail", auth: "Bearer mail-token-a" },
		{ url: "https://hook-a.example.test/sms", auth: "Bearer sms-token-a" },
	]);

	// Copy A switches webhooks to hook-b and turns off all optional sign-in methods.
	copyA.settingsMod.saveRuntimeAuthSettings(
		copyA.sqlite,
		{
			emailWebhookUrl: "https://hook-b.example.test/mail",
			emailWebhookToken: "mail-token-b",
			smsWebhookUrl: "https://hook-b.example.test/sms",
			smsWebhookToken: "sms-token-b",
			magicLinkEnabled: false,
			emailOtpEnabled: false,
			phoneEnabled: false,
			usernameEnabled: false,
			anonymousEnabled: false,
			oneTapEnabled: false,
		},
		copyA.authMod.serverAuthSecretForSealing(),
		process.env,
	);

	// Copy B immediately delivers to hook-b (never hook-a).
	delivered.length = 0;
	await copyB.emailMod.sendAuthEmail({
		kind: "email-otp",
		to: "owner@example.test",
		subject: "Code",
		text: "654321",
	});
	await copyB.smsMod.sendAuthSms({
		kind: "password-reset",
		to: "+15551234567",
		code: "654321",
	});
	expect(delivered).toEqual([
		{ url: "https://hook-b.example.test/mail", auth: "Bearer mail-token-b" },
		{ url: "https://hook-b.example.test/sms", auth: "Bearer sms-token-b" },
	]);

	// Copy B immediately refuses every switched-off sign-in method and hides them in /api/setup.
	const postCopyB = (path: string, body: Record<string, unknown>) =>
		copyB.authMod.auth.handler(
			new Request(`${origin}/api/auth${path}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					"Sec-Fetch-Site": "same-origin",
				},
				body: JSON.stringify(body),
			}),
		);
	expect(
		(await postCopyB("/sign-in/magic-link", { email: "owner@example.test" }))
			.status,
	).toBe(403);
	expect(
		(
			await postCopyB("/email-otp/send-verification-otp", {
				email: "owner@example.test",
				type: "sign-in",
			})
		).status,
	).toBe(403);
	expect(
		(
			await postCopyB("/sign-in/phone-number", {
				phoneNumber: "+15551234567",
				password: "Password12345!",
			})
		).status,
	).toBe(403);
	expect(
		(
			await postCopyB("/sign-in/username", {
				username: "owner",
				password: "Password12345!",
			})
		).status,
	).toBe(403);
	expect((await postCopyB("/sign-in/anonymous", {})).status).toBe(403);
	expect(
		(await postCopyB("/one-tap/callback", { idToken: "fake" })).status,
	).toBe(404);

	const setupB = (await (
		await copyB.authMod.handleSetup(new Request(`${origin}/api/setup`))
	).json()) as {
		authMethods: {
			username: boolean;
			anonymous: boolean;
			magicLink: boolean;
			emailOtp: boolean;
			phone: boolean;
			oneTapClientId: string | null;
		};
	};
	expect(setupB.authMethods).toMatchObject({
		username: false,
		anonymous: false,
		magicLink: false,
		emailOtp: false,
		phone: false,
		oneTapClientId: null,
	});

	// sensitiveLimiter counts across loaded copies: first in memory, then with SQLite storage.
	delete (globalThis as Record<symbol, unknown>)[
		Symbol.for("ancharr.rate-limit")
	];
	const ok = async () => new Response("{}", { status: 200 });
	const hitMagic = (copy: Awaited<ReturnType<typeof loadCopy>>, ip: string) =>
		copy.rateMod.guardAuthRequest(
			new Request(`${origin}/api/auth/sign-in/magic-link`, {
				method: "POST",
				body: "{}",
			}),
			ip,
			ok,
		);
	for (let i = 0; i < 4; i++)
		expect((await hitMagic(copyA, "198.51.100.10")).status).toBe(200);
	for (let i = 0; i < 2; i++)
		expect((await hitMagic(copyB, "198.51.100.10")).status).toBe(200);
	expect((await hitMagic(copyB, "198.51.100.10")).status).toBe(429);

	// SQLite storage: Copy A enables SQLite rate limits, and Copy B shares the exact SQLite counter.
	delete (globalThis as Record<symbol, unknown>)[
		Symbol.for("ancharr.rate-limit")
	];
	copyA.rateMod.enableSqliteAuthRateLimits(copyA.sqlite);
	for (let i = 0; i < 4; i++)
		expect((await hitMagic(copyA, "198.51.100.11")).status).toBe(200);
	for (let i = 0; i < 2; i++)
		expect((await hitMagic(copyB, "198.51.100.11")).status).toBe(200);
	expect((await hitMagic(copyB, "198.51.100.11")).status).toBe(429);
	const row = copyB.sqlite
		.prepare(
			"SELECT count FROM ancharr_rate_limit WHERE bucket = 'sensitive-minute' AND key = '198.51.100.11:/sign-in/magic-link'",
		)
		.get() as { count: number } | undefined;
	expect(row?.count).toBe(7);
});

it("keeps sign-in going while a provider is silent, and brings it back in every copy", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-oauth-silent-"));
	const origin = "http://localhost:3992";
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "d".repeat(48));
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	let online = false;
	const discovery = vi.fn(async () => {
		if (!online) return new Promise<Response>(() => undefined);
		return Response.json({
			issuer: "https://idp.silent.test",
			authorization_endpoint: "https://idp.silent.test/authorize",
			token_endpoint: "https://idp.silent.test/token",
			jwks_uri: "https://idp.silent.test/jwks.json",
		});
	});
	vi.stubGlobal("fetch", discovery);
	const loadCopy = async () => {
		vi.resetModules();
		const { sqlite } = await import("#/db");
		const authMod = await import("#/lib/better-auth.server");
		await authMod.authReady;
		await authMod.refreshDynamicOAuthProviders();
		return { sqlite, authMod };
	};
	const copyA = await loadCopy();
	const oauth = await import("#/lib/auth-oauth.server");
	const copyB = await loadCopy();
	onTestFinished(() => {
		vi.unstubAllGlobals();
		copyA.sqlite.close();
		copyB.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const secret = copyA.authMod.serverAuthSecretForSealing();
	oauth.saveGenericOAuthProvider(
		copyA.sqlite,
		{
			id: "silent-oidc",
			name: "Silent OIDC",
			kind: "oidc",
			clientId: "cid",
			clientSecret: "secret",
			discoveryUrl: "https://idp.silent.test/.well-known/openid-configuration",
			scopes: ["openid", "email"],
			pkce: true,
			requireEmailVerification: true,
			requireIdTokenVerification: true,
			disableProviderLogout: false,
		},
		secret,
		origin,
	);
	oauth.markGenericOAuthValidated(copyA.sqlite, "silent-oidc");
	oauth.setGenericOAuthEnabled(
		copyA.sqlite,
		"silent-oidc",
		true,
		origin,
		secret,
	);
	const setup = (copy: typeof copyA) =>
		copy.authMod.handleSetup(new Request(`${origin}/api/setup`));

	// Requests during the first reload wait for that one and start no other.
	discovery.mockClear();
	const first = copyA.authMod.refreshDynamicOAuthProviders(300, 0);
	const joined = await Promise.all([setup(copyA), setup(copyA), first]);
	expect(joined[0].status).toBe(200);
	expect(discovery).toHaveBeenCalledTimes(1);

	// Once the settings are known, a retry of the silent provider holds nobody up.
	let retried = false;
	const retry = copyA.authMod.refreshDynamicOAuthProviders(1500, 0).then(() => {
		retried = true;
	});
	expect((await setup(copyA)).status).toBe(200);
	expect(retried).toBe(false);
	await retry;

	// Each copy retries for itself, so the provider comes back in both.
	const waiting = [copyA, copyB].map((copy) =>
		copy.authMod.refreshDynamicOAuthProviders(100, 150),
	);
	await Promise.all(waiting);
	online = true;
	await vi.waitFor(
		async () => {
			for (const copy of [copyA, copyB])
				expect(
					(await copy.authMod.auth.$context).socialProviders.map(
						({ id }) => id,
					),
				).toEqual(["silent-oidc"]);
		},
		{ timeout: 4000 },
	);

	// A reload that fails keeps sign-in working and trusts no provider.
	const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
	copyA.sqlite.exec(
		"ALTER TABLE ancharr_oauth_providers RENAME TO kept_oauth_providers",
	);
	const session = await copyA.authMod.auth.handler(
		new Request(`${origin}/api/auth/get-session`),
	);
	expect(session.status).toBe(200);
	expect((await copyA.authMod.auth.$context).socialProviders).toEqual([]);
	expect(logged).toHaveBeenCalled();
	logged.mockRestore();
	copyA.sqlite.exec("DROP TABLE IF EXISTS ancharr_oauth_providers");
	copyA.sqlite.exec(
		"ALTER TABLE kept_oauth_providers RENAME TO ancharr_oauth_providers",
	);
	expect((await setup(copyA)).status).toBe(200);
	expect(
		(await copyA.authMod.auth.$context).socialProviders.map(({ id }) => id),
	).toEqual(["silent-oidc"]);
}, 20_000);

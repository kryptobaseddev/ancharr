import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	type AuthCaptchaConfig,
	captchaProtects,
	defaultCaptchaEndpoints,
} from "./auth-captcha";
import { readCaptchaConfig } from "./auth-captcha.server";
import {
	captchaRequestFinished,
	captchaRequestHeaders,
	captchaScriptURL,
	configureCaptcha,
	setCaptchaToken,
} from "./captcha-client";

afterEach(() => {
	configureCaptcha(null);
	vi.unstubAllEnvs();
	vi.resetModules();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const origin = "http://localhost:3077";
const turnstileEnv = {
	ANCHARR_CAPTCHA_PROVIDER: "cloudflare-turnstile",
	ANCHARR_TURNSTILE_SECRET: "synthetic-secret",
	ANCHARR_TURNSTILE_SITEKEY: "synthetic-sitekey",
	BETTER_AUTH_URL: origin,
};

async function captchaServer(
	env: NodeJS.ProcessEnv,
	check?: Parameters<typeof readCaptchaConfig>[1],
) {
	const configured = readCaptchaConfig(env, check);
	if (!configured) throw new Error("Missing synthetic CAPTCHA config");
	const dir = mkdtempSync(join(tmpdir(), "ancharr-captcha-http-"));
	const sqlite = new Database(join(dir, "test.db"));
	const options = {
		baseURL: origin,
		secret: "synthetic-auth-secret-0123456789abcdef",
		database: sqlite,
		emailAndPassword: { enabled: true },
		plugins: [configured.plugin],
	} satisfies BetterAuthOptions;
	const auth = betterAuth(options);
	await getMigrations(options).then((migration) => migration.runMigrations());
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return auth;
}

function request(token?: string) {
	return new Request(`${origin}/api/auth/sign-in/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: origin,
			...(token ? { "x-captcha-response": token } : {}),
		},
		body: JSON.stringify({
			email: "unknown@example.test",
			password: "synthetic-passphrase",
		}),
	});
}

function botResult(isBot: boolean) {
	return {
		isBot,
		isHuman: !isBot,
		isVerifiedBot: false,
		verifiedBotName: undefined,
		verifiedBotCategory: undefined,
		bypassed: false,
		classificationReason: undefined,
		classificationCategory: undefined,
	};
}

it("defaults to disabled, validates exact paths, and requires provider credentials", () => {
	expect(readCaptchaConfig({})).toBeNull();
	expect(() =>
		readCaptchaConfig({ ANCHARR_CAPTCHA_PROVIDER: "hcaptcha" }),
	).toThrow("ANCHARR_HCAPTCHA_SECRET");
	expect(() =>
		readCaptchaConfig({
			...turnstileEnv,
			ANCHARR_CAPTCHA_PATHS: "/sign-in/email,https://evil.test",
		}),
	).toThrow();
	const configured = readCaptchaConfig(turnstileEnv);
	expect(configured?.config).toEqual({
		provider: "cloudflare-turnstile",
		siteKey: "synthetic-sitekey",
		endpoints: defaultCaptchaEndpoints,
	});
	expect(configured?.plugin.options).toMatchObject({
		provider: "cloudflare-turnstile",
		expectedAction: "ancharr-auth",
		allowedHostnames: ["localhost"],
		endpoints: ["/sign-in/email", "/request-password-reset"],
	});
});

it("covers all five provider configurations and BotID HTTP allow/reject decisions", async () => {
	for (const [provider, name] of [
		["cloudflare-turnstile", "TURNSTILE"],
		["google-recaptcha", "RECAPTCHA"],
		["hcaptcha", "HCAPTCHA"],
		["captchafox", "CAPTCHAFOX"],
	] as const) {
		const configured = readCaptchaConfig({
			ANCHARR_CAPTCHA_PROVIDER: provider,
			[`ANCHARR_${name}_SECRET`]: "synthetic-secret",
			[`ANCHARR_${name}_SITEKEY`]: "synthetic-sitekey",
			BETTER_AUTH_URL: origin,
		});
		expect(configured?.config.provider).toBe(provider);
		expect(configured?.plugin.options.provider).toBe(provider);
	}
	const allow = await captchaServer(
		{ ANCHARR_CAPTCHA_PROVIDER: "vercel-botid" },
		async () => botResult(false),
	);
	expect((await allow.handler(request())).status).toBe(401);
	const reject = await captchaServer(
		{ ANCHARR_CAPTCHA_PROVIDER: "vercel-botid" },
		async () => botResult(true),
	);
	expect((await reject.handler(request())).status).toBe(403);
});

it("accepts valid tokens and rejects missing, invalid, and unavailable verification over HTTP", async () => {
	const auth = await captchaServer(turnstileEnv);
	const delivery = vi.fn();
	vi.stubGlobal("fetch", delivery);
	expect((await auth.handler(request())).status).toBe(400);
	expect(delivery).not.toHaveBeenCalled();

	delivery.mockResolvedValue(
		new Response(
			JSON.stringify({
				success: true,
				action: "ancharr-auth",
				hostname: "localhost",
			}),
		),
	);
	expect((await auth.handler(request("synthetic-token"))).status).toBe(401);
	expect(delivery).toHaveBeenCalledTimes(1);
	expect(String(delivery.mock.calls[0][0])).toBe(
		"https://challenges.cloudflare.com/turnstile/v0/siteverify",
	);

	delivery.mockResolvedValue(new Response(JSON.stringify({ success: false })));
	expect((await auth.handler(request("invalid-token"))).status).toBe(403);
	delivery.mockRejectedValue(new Error("Synthetic provider outage"));
	expect((await auth.handler(request("unavailable-token"))).status).toBe(500);
});

it("applies tokens only to configured routes and resets single-use widgets", async () => {
	const config: AuthCaptchaConfig = {
		provider: "cloudflare-turnstile",
		siteKey: "synthetic-sitekey",
		endpoints: ["/sign-in/email"],
	};
	configureCaptcha(config);
	expect(captchaProtects(config, "/api/auth/sign-in/email")).toBe(true);
	expect(captchaProtects(config, "/api/auth/sign-in/username")).toBe(false);
	expect(await captchaRequestHeaders("/api/auth/sign-in/username")).toEqual({});
	await expect(
		captchaRequestHeaders("/api/auth/sign-in/email"),
	).rejects.toThrow("Complete the bot verification");
	setCaptchaToken("synthetic-token");
	expect(await captchaRequestHeaders("/api/auth/sign-in/email")).toEqual({
		"x-captcha-response": "synthetic-token",
	});
	captchaRequestFinished("/api/auth/sign-in/email");
	await expect(
		captchaRequestHeaders("/api/auth/sign-in/email"),
	).rejects.toThrow("Complete the bot verification");
	expect(captchaScriptURL(config)).toContain("cloudflare.com");
	expect(
		captchaScriptURL({
			provider: "vercel-botid",
			endpoints: ["/sign-in/email"],
		}),
	).toBeNull();
	configureCaptcha(null);
	expect(captchaProtects(null, "/api/auth/sign-in/email")).toBe(false);
});

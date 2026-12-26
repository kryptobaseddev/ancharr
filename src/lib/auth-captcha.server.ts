import { captcha } from "better-auth/plugins";
import { checkBotId } from "botid/server";
import { z } from "zod";
import {
	type AuthCaptchaConfig,
	defaultCaptchaEndpoints,
} from "#/lib/auth-captcha";

const providerSchema = z
	.enum([
		"cloudflare-turnstile",
		"google-recaptcha",
		"hcaptcha",
		"captchafox",
		"vercel-botid",
	])
	.optional();
const pathSchema = z
	.string()
	.regex(/^\/[a-z0-9][a-z0-9/-]*$/, "CAPTCHA paths must be exact auth paths");

export function readCaptchaConfig(
	env: NodeJS.ProcessEnv = process.env,
	check: typeof checkBotId = checkBotId,
): {
	config: AuthCaptchaConfig;
	plugin: ReturnType<typeof captcha>;
} | null {
	const provider = providerSchema.parse(
		env.ANCHARR_CAPTCHA_PROVIDER?.trim() || undefined,
	);
	if (!provider) return null;
	const endpoints = z
		.array(pathSchema)
		.min(1)
		.parse(
			(env.ANCHARR_CAPTCHA_PATHS?.trim() || defaultCaptchaEndpoints.join(","))
				.split(",")
				.map((path) => path.trim()),
		);
	if (provider === "vercel-botid") {
		return {
			config: { provider, endpoints },
			plugin: captcha({ provider, endpoints, checkBotId: check }),
		};
	}
	const names = {
		"cloudflare-turnstile": "TURNSTILE",
		"google-recaptcha": "RECAPTCHA",
		hcaptcha: "HCAPTCHA",
		captchafox: "CAPTCHAFOX",
	} as const;
	const name = names[provider];
	const secretKey = env[`ANCHARR_${name}_SECRET`]?.trim();
	const siteKey = env[`ANCHARR_${name}_SITEKEY`]?.trim();
	if (!secretKey || !siteKey)
		throw new Error(
			`ANCHARR_${name}_SECRET and ANCHARR_${name}_SITEKEY are required for ${provider}`,
		);
	const config = { provider, siteKey, endpoints };
	if (provider === "cloudflare-turnstile") {
		return {
			config,
			plugin: captcha({
				provider,
				secretKey,
				endpoints,
				expectedAction: "ancharr-auth",
				allowedHostnames: [
					new URL(env.BETTER_AUTH_URL || "http://localhost:3077").hostname,
				],
			}),
		};
	}
	if (provider === "google-recaptcha") {
		return {
			config,
			plugin: captcha({
				provider,
				secretKey,
				endpoints,
				expectedAction: "ancharr-auth",
				allowedHostnames: [
					new URL(env.BETTER_AUTH_URL || "http://localhost:3077").hostname,
				],
				minScore: z.coerce
					.number()
					.min(0)
					.max(1)
					.parse(env.ANCHARR_RECAPTCHA_MIN_SCORE || 0.5),
			}),
		};
	}
	return {
		config,
		plugin: captcha({
			provider,
			secretKey,
			siteKey,
			endpoints,
		}),
	};
}

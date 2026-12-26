import { type AuthCaptchaConfig, captchaProtects } from "#/lib/auth-captcha";

export const captchaResetEvent = "ancharr-captcha-reset";

declare global {
	interface Window {
		grecaptcha?: {
			execute: (
				siteKey: string,
				options: { action: string },
			) => Promise<string>;
		};
	}
}

let configured: AuthCaptchaConfig | null = null;
let configurationKey = "";
let responseToken = "";
let botIdInitialization: Promise<void> | undefined;

export function configureCaptcha(next: AuthCaptchaConfig | null): void {
	const key = JSON.stringify(next);
	if (key === configurationKey) return;
	configurationKey = key;
	configured = next;
	responseToken = "";
	botIdInitialization = undefined;
	if (next?.provider !== "vercel-botid" || typeof window === "undefined")
		return;
	botIdInitialization = import("botid/client/core").then(({ initBotId }) => {
		initBotId({
			protect: next.endpoints.map((path) => ({
				path: `/api/auth${path}`,
				method: "POST",
			})),
		});
	});
	botIdInitialization.catch(() => undefined);
}

export function setCaptchaToken(token: string): void {
	responseToken = token;
}

export async function captchaRequestHeaders(
	url: URL | string,
): Promise<Record<string, string>> {
	if (!captchaProtects(configured, url)) return {};
	const config = configured;
	if (!config) return {};
	if (config.provider === "vercel-botid") {
		await botIdInitialization;
		return {};
	}
	if (config.provider === "google-recaptcha") {
		if (!config.siteKey || !window.grecaptcha)
			throw new Error(
				"Bot verification is still loading. Try again in a moment.",
			);
		responseToken = await window.grecaptcha.execute(config.siteKey, {
			action: "ancharr-auth",
		});
	}
	if (!responseToken)
		throw new Error(
			"Complete the bot verification challenge before continuing.",
		);
	return { "x-captcha-response": responseToken };
}

export function captchaRequestFinished(url: URL | string): void {
	if (
		!captchaProtects(configured, url) ||
		configured?.provider === "vercel-botid" ||
		configured?.provider === "google-recaptcha"
	)
		return;
	responseToken = "";
	if (typeof window !== "undefined")
		window.dispatchEvent(new Event(captchaResetEvent));
}

export function captchaScriptURL(config: AuthCaptchaConfig): string | null {
	switch (config.provider) {
		case "cloudflare-turnstile":
			return "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
		case "google-recaptcha":
			return config.siteKey
				? `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(config.siteKey)}`
				: null;
		case "hcaptcha":
			return "https://js.hcaptcha.com/1/api.js?render=explicit";
		case "captchafox":
			return "https://cdn.captchafox.com/api.js?render=explicit";
		case "vercel-botid":
			return null;
	}
}

const scriptLoads = new Map<string, Promise<void>>();

export function loadCaptchaScript(config: AuthCaptchaConfig): Promise<void> {
	const src = captchaScriptURL(config);
	if (!src || typeof document === "undefined") return Promise.resolve();
	const existingLoad = scriptLoads.get(src);
	if (existingLoad) return existingLoad;
	const existing = document.querySelector<HTMLScriptElement>(
		`script[data-ancharr-captcha="${config.provider}"]`,
	);
	if (existing) return Promise.resolve();
	const load = new Promise<void>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = src;
		script.async = true;
		script.dataset.ancharrCaptcha = config.provider;
		script.addEventListener("load", () => resolve(), { once: true });
		script.addEventListener(
			"error",
			() => {
				scriptLoads.delete(src);
				reject(new Error("Bot verification could not load."));
			},
			{ once: true },
		);
		document.head.appendChild(script);
	});
	scriptLoads.set(src, load);
	return load;
}

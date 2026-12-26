export type CaptchaProvider =
	| "cloudflare-turnstile"
	| "google-recaptcha"
	| "hcaptcha"
	| "captchafox"
	| "vercel-botid";

export type AuthCaptchaConfig = {
	provider: CaptchaProvider;
	siteKey?: string;
	endpoints: string[];
};

export const defaultCaptchaEndpoints = [
	"/sign-in/email",
	"/request-password-reset",
];

export function parseCaptchaConfig(value: unknown): AuthCaptchaConfig | null {
	if (!value || typeof value !== "object" || !("provider" in value))
		return null;
	const provider = value.provider;
	if (
		provider !== "cloudflare-turnstile" &&
		provider !== "google-recaptcha" &&
		provider !== "hcaptcha" &&
		provider !== "captchafox" &&
		provider !== "vercel-botid"
	)
		return null;
	if (!("endpoints" in value) || !Array.isArray(value.endpoints)) return null;
	const endpoints = value.endpoints.filter(
		(path): path is string => typeof path === "string" && path.startsWith("/"),
	);
	if (endpoints.length !== value.endpoints.length) return null;
	const siteKey =
		"siteKey" in value && typeof value.siteKey === "string"
			? value.siteKey
			: undefined;
	return {
		provider,
		endpoints,
		...(provider !== "vercel-botid" && siteKey ? { siteKey } : {}),
	};
}

export function captchaProtects(
	config: AuthCaptchaConfig | null,
	url: URL | string,
): boolean {
	if (!config) return false;
	const path = new URL(url, "http://localhost").pathname.replace(
		"/api/auth",
		"",
	);
	return config.endpoints.includes(path);
}

export function captchaProviderLabel(provider: CaptchaProvider): string {
	switch (provider) {
		case "cloudflare-turnstile":
			return "Cloudflare Turnstile";
		case "google-recaptcha":
			return "Google reCAPTCHA";
		case "hcaptcha":
			return "hCaptcha";
		case "captchafox":
			return "CaptchaFox";
		case "vercel-botid":
			return "Vercel BotID";
	}
}

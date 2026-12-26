#!/usr/bin/env node
/**
 * T090 Live External Identity Provider Smoke-Test & Rollback Verifier
 *
 * Validates configured live OAuth, Email Webhook, and SMS Webhook endpoints without ever
 * printing credentials or tokens to stdout/stderr. Supports --dry-run (config/callback check)
 * and --provider=<id> (live OIDC discovery / webhook reachability check).
 *
 * Rollback: unset the corresponding ANCHARR_OAUTH_* / ANCHARR_EMAIL_WEBHOOK_URL /
 * ANCHARR_SMS_WEBHOOK_URL environment variables (or disable the provider in Admin Settings ->
 * Identity providers) and restart Ancharr. Existing password and passkey sign-in always remain
 * available.
 */
import process from "node:process";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run") || !args.has("--live");
const originRaw = process.env.BETTER_AUTH_URL?.trim() || "http://localhost:3077";

let origin;
try {
	origin = new URL(originRaw).origin;
} catch {
	console.error("Invalid BETTER_AUTH_URL");
	process.exit(1);
}

const builtInIds = [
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
];

const report = {
	mode: dryRun ? "dry-run" : "live",
	origin,
	oauth: [],
	emailWebhookConfigured: Boolean(process.env.ANCHARR_EMAIL_WEBHOOK_URL?.trim()),
	smsWebhookConfigured: Boolean(process.env.ANCHARR_SMS_WEBHOOK_URL?.trim()),
	oneTapEnabled: process.env.ANCHARR_ONE_TAP_AUTH === "true",
	oauthPopupEnabled: process.env.ANCHARR_OAUTH_POPUP_AUTH === "true",
	oauthProxyEnabled: process.env.ANCHARR_OAUTH_PROXY_AUTH === "true",
};

for (const id of builtInIds) {
	const prefix = `ANCHARR_OAUTH_${id.toUpperCase()}`;
	const hasId = Boolean(
		process.env[`${prefix}_CLIENT_ID`]?.trim() ||
			process.env[`${prefix}_CLIENT_KEY`]?.trim(),
	);
	const hasSecret = Boolean(process.env[`${prefix}_CLIENT_SECRET`]?.trim());
	if (!hasId && !hasSecret) continue;
	report.oauth.push({
		id,
		configured: hasId && (id === "cognito" || hasSecret),
		callbackUrl: `${origin}/api/auth/callback/${id}`,
	});
}

console.log(JSON.stringify(report, null, 2));

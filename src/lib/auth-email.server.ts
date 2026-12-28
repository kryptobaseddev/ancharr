import fs from "node:fs/promises";
import path from "node:path";
import { dbPath, controlSqlite as sqlite } from "#/db";
import { serverAuthSecretForSealing } from "#/lib/auth-secret.server";
import { getRuntimeAuthSettings } from "#/lib/auth-settings.server";

export type AuthEmailKind =
	| "email-verification"
	| "password-reset"
	| "change-email-confirmation"
	| "magic-link"
	| "email-otp"
	| "organization-invitation";

type AuthEmail = {
	kind: AuthEmailKind;
	to: string;
	subject: string;
	text: string;
};

const envWebhookValue = process.env.ANCHARR_EMAIL_WEBHOOK_URL?.trim();
const envWebhook = envWebhookValue ? new URL(envWebhookValue) : undefined;
if (envWebhook && !["https:", "http:"].includes(envWebhook.protocol))
	throw new Error("ANCHARR_EMAIL_WEBHOOK_URL must use HTTP or HTTPS");
if (envWebhook?.username || envWebhook?.password)
	throw new Error("ANCHARR_EMAIL_WEBHOOK_URL must not contain credentials");

const outbox = path.join(path.dirname(dbPath), ".auth-email-outbox");

function activeEmailConfig(): {
	webhook?: URL;
	token?: string;
	from?: string;
} {
	const cfg = getRuntimeAuthSettings(
		sqlite,
		serverAuthSecretForSealing(),
		process.env,
	);
	const urlRaw = cfg.emailWebhookUrl.trim();
	if (urlRaw) {
		try {
			const parsed = new URL(urlRaw);
			if (
				["https:", "http:"].includes(parsed.protocol) &&
				!parsed.username &&
				!parsed.password
			) {
				return {
					webhook: parsed,
					token: cfg.emailWebhookToken.trim() || undefined,
					from: cfg.emailFrom.trim() || undefined,
				};
			}
		} catch {
			// Invalid dynamic URL falls back to unconfigured.
		}
	}
	return { from: cfg.emailFrom.trim() || undefined };
}

export function authEmailConfigured(): boolean {
	return !!activeEmailConfig().webhook || process.env.NODE_ENV !== "production";
}

export async function sendAuthEmail(message: AuthEmail): Promise<void> {
	const { webhook, token, from } = activeEmailConfig();
	if (!webhook) {
		if (process.env.NODE_ENV === "production")
			throw new Error("Email delivery is not configured");
		await fs.appendFile(
			outbox,
			`${JSON.stringify({ ...message, createdAt: new Date().toISOString() })}\n`,
			{ mode: 0o600 },
		);
		return;
	}
	const response = await fetch(webhook, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(token && { Authorization: `Bearer ${token}` }),
		},
		body: JSON.stringify({
			...message,
			from,
		}),
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok)
		throw new Error(`Email delivery returned HTTP ${response.status}`);
}

export function deliverAuthEmail(message: AuthEmail): void {
	void sendAuthEmail(message).catch(() => {
		console.error(`Ancharr ${message.kind} delivery failed`);
	});
}

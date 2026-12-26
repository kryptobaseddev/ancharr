import fs from "node:fs/promises";
import path from "node:path";
import { dbPath } from "#/db";

export type AuthSmsKind = "phone-verification" | "password-reset";
type AuthSms = { kind: AuthSmsKind; to: string; code: string };

export type SmsDeliveryConfig = {
	webhookUrl: string;
	webhookToken: string;
	from: string;
};

const envWebhookValue = process.env.ANCHARR_SMS_WEBHOOK_URL?.trim();
const envWebhook = envWebhookValue ? new URL(envWebhookValue) : undefined;
if (envWebhook && !["https:", "http:"].includes(envWebhook.protocol))
	throw new Error("ANCHARR_SMS_WEBHOOK_URL must use HTTP or HTTPS");
if (envWebhook?.username || envWebhook?.password)
	throw new Error("ANCHARR_SMS_WEBHOOK_URL must not contain credentials");

const outbox = path.join(path.dirname(dbPath), ".auth-sms-outbox");

let runtimeResolver: (() => SmsDeliveryConfig) | null = null;

/** Register a dynamic config resolver backed by Admin Panel settings (ancharr_auth_settings). */
export function registerSmsConfigResolver(
	resolver: () => SmsDeliveryConfig,
): void {
	runtimeResolver = resolver;
}

function activeSmsConfig(): {
	webhook?: URL;
	token?: string;
	from?: string;
} {
	if (runtimeResolver) {
		const cfg = runtimeResolver();
		const urlRaw = cfg.webhookUrl.trim();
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
						token: cfg.webhookToken.trim() || undefined,
						from: cfg.from.trim() || undefined,
					};
				}
			} catch {
				// Invalid dynamic URL falls back to unconfigured.
			}
		}
		return { from: cfg.from.trim() || undefined };
	}
	return {
		webhook: envWebhook,
		token: process.env.ANCHARR_SMS_WEBHOOK_TOKEN?.trim() || undefined,
		from: process.env.ANCHARR_SMS_FROM?.trim() || undefined,
	};
}

export function authSmsConfigured(): boolean {
	return !!activeSmsConfig().webhook || process.env.NODE_ENV !== "production";
}

export async function sendAuthSms(message: AuthSms): Promise<void> {
	const { webhook, token, from } = activeSmsConfig();
	if (!webhook) {
		if (process.env.NODE_ENV === "production")
			throw new Error("SMS delivery is not configured");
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
		throw new Error(`SMS delivery returned HTTP ${response.status}`);
}

export function deliverAuthSms(message: AuthSms): void {
	void sendAuthSms(message).catch(() => {
		console.error(`Ancharr ${message.kind} delivery failed`);
	});
}

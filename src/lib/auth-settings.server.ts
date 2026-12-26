import type Database from "better-sqlite3";
import { z } from "zod";
import {
	openProviderSecret,
	privateAddressWarningForUrls,
	sealProviderSecret,
} from "#/lib/auth-oauth.server";
import { defaultHibpMode, type HibpMode } from "#/lib/password-breach.server";

export type RuntimeAuthSettings = {
	usernameEnabled: boolean;
	anonymousEnabled: boolean;
	magicLinkEnabled: boolean;
	emailOtpEnabled: boolean;
	phoneEnabled: boolean;
	multiSessionEnabled: boolean;
	impersonationEnabled: boolean;
	oneTapEnabled: boolean;
	oneTapClientId: string;
	hibpMode: HibpMode;
	emailWebhookUrl: string;
	emailFrom: string;
	emailWebhookToken: string;
	smsWebhookUrl: string;
	smsFrom: string;
	smsWebhookToken: string;
	secretsDecryptionError?: string;
};

export type PublicAdminAuthSettings = Omit<
	RuntimeAuthSettings,
	"emailWebhookToken" | "smsWebhookToken"
> & {
	hasEmailWebhookToken: boolean;
	hasSmsWebhookToken: boolean;
	webhookWarning?: string;
};

const webhookUrlSchema = z
	.string()
	.trim()
	.max(512)
	.refine((val) => {
		if (!val) return true;
		try {
			const parsed = new URL(val);
			return (
				["https:", "http:"].includes(parsed.protocol) &&
				!parsed.username &&
				!parsed.password
			);
		} catch {
			return false;
		}
	}, "Webhook URL must be a valid HTTP or HTTPS URL without embedded credentials");

export const authSettingsPatchSchema = z.strictObject({
	usernameEnabled: z.boolean().optional(),
	anonymousEnabled: z.boolean().optional(),
	magicLinkEnabled: z.boolean().optional(),
	emailOtpEnabled: z.boolean().optional(),
	phoneEnabled: z.boolean().optional(),
	multiSessionEnabled: z.boolean().optional(),
	impersonationEnabled: z.boolean().optional(),
	oneTapEnabled: z.boolean().optional(),
	oneTapClientId: z.string().trim().max(256).optional(),
	hibpMode: z.enum(["disabled", "allow-offline", "required"]).optional(),
	emailWebhookUrl: webhookUrlSchema.optional(),
	emailFrom: z.string().trim().max(200).optional(),
	emailWebhookToken: z.string().trim().max(512).optional(),
	clearEmailWebhookToken: z.boolean().optional(),
	smsWebhookUrl: webhookUrlSchema.optional(),
	smsFrom: z.string().trim().max(200).optional(),
	smsWebhookToken: z.string().trim().max(512).optional(),
	clearSmsWebhookToken: z.boolean().optional(),
});

export type AuthSettingsPatch = z.infer<typeof authSettingsPatchSchema>;

type ConfigKey =
	| "usernameEnabled"
	| "anonymousEnabled"
	| "magicLinkEnabled"
	| "emailOtpEnabled"
	| "phoneEnabled"
	| "multiSessionEnabled"
	| "impersonationEnabled"
	| "oneTapEnabled"
	| "oneTapClientId"
	| "hibpMode"
	| "emailWebhookUrl"
	| "emailFrom"
	| "smsWebhookUrl"
	| "smsFrom";

type StoredConfig = Partial<Pick<RuntimeAuthSettings, ConfigKey>> & {
	emailWebhookTokenCleared?: boolean;
	emailWebhookTokenClearedUrl?: string;
	smsWebhookTokenCleared?: boolean;
	smsWebhookTokenClearedUrl?: string;
};

type StoredSecrets = {
	emailWebhookToken?: string;
	emailWebhookTokenUrl?: string;
	smsWebhookToken?: string;
	smsWebhookTokenUrl?: string;
};

const SETTINGS_SECRET_PURPOSE = "ancharr-auth-settings";

const BOOLEAN_KEYS: readonly ConfigKey[] = [
	"usernameEnabled",
	"anonymousEnabled",
	"magicLinkEnabled",
	"emailOtpEnabled",
	"phoneEnabled",
	"multiSessionEnabled",
	"impersonationEnabled",
	"oneTapEnabled",
];

const STRING_KEYS: readonly ConfigKey[] = [
	"oneTapClientId",
	"emailWebhookUrl",
	"emailFrom",
	"smsWebhookUrl",
	"smsFrom",
];

const ALL_CONFIG_KEYS: readonly ConfigKey[] = [
	...BOOLEAN_KEYS,
	...STRING_KEYS,
	"hibpMode",
];

function tableExists(db: Database.Database, name: string): boolean {
	return !!db
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		)
		.get(name);
}

function envDefaults(env: NodeJS.ProcessEnv): RuntimeAuthSettings {
	const hibpRaw = env.ANCHARR_HIBP_MODE?.trim();
	const hibpMode: HibpMode =
		hibpRaw === "required" ||
		hibpRaw === "allow-offline" ||
		hibpRaw === "disabled"
			? hibpRaw
			: defaultHibpMode();
	return {
		usernameEnabled: env.ANCHARR_USERNAME_AUTH === "true",
		anonymousEnabled: env.ANCHARR_ANONYMOUS_AUTH === "true",
		magicLinkEnabled: env.ANCHARR_MAGIC_LINK_AUTH === "true",
		emailOtpEnabled: env.ANCHARR_EMAIL_OTP_AUTH === "true",
		phoneEnabled: env.ANCHARR_PHONE_AUTH === "true",
		multiSessionEnabled: env.ANCHARR_MULTI_SESSION_AUTH === "true",
		impersonationEnabled: env.ANCHARR_ADMIN_IMPERSONATION === "true",
		oneTapEnabled: env.ANCHARR_ONE_TAP_AUTH === "true",
		oneTapClientId:
			env.ANCHARR_ONE_TAP_CLIENT_ID?.trim() ||
			env.ANCHARR_OAUTH_GOOGLE_CLIENT_ID?.trim() ||
			"",
		hibpMode,
		emailWebhookUrl: env.ANCHARR_EMAIL_WEBHOOK_URL?.trim() || "",
		emailFrom: env.ANCHARR_EMAIL_FROM?.trim() || "",
		emailWebhookToken: env.ANCHARR_EMAIL_WEBHOOK_TOKEN?.trim() || "",
		smsWebhookUrl: env.ANCHARR_SMS_WEBHOOK_URL?.trim() || "",
		smsFrom: env.ANCHARR_SMS_FROM?.trim() || "",
		smsWebhookToken: env.ANCHARR_SMS_WEBHOOK_TOKEN?.trim() || "",
	};
}

/**
 * Safely parse stored config JSON, skipping damaged or wrong-typed fields (such as null
 * webhook URLs) so a corrupt row never causes /api/setup or /api/admin/oauth to return 500.
 */
function parseStoredConfig(rawJson: string): {
	stored: StoredConfig;
	damageError?: string;
} {
	let raw: unknown;
	try {
		raw = JSON.parse(rawJson);
	} catch {
		return {
			stored: {},
			damageError:
				"Saved sign-in settings JSON is damaged and was ignored. Re-save settings in Admin.",
		};
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			stored: {},
			damageError:
				"Saved sign-in settings record is damaged and was ignored. Re-save settings in Admin.",
		};
	}
	const record = raw as Record<string, unknown>;
	const stored: StoredConfig = {};
	let hadBadField = false;

	for (const key of BOOLEAN_KEYS) {
		if (!(key in record) || record[key] === undefined) continue;
		if (typeof record[key] === "boolean") {
			(stored as Record<string, unknown>)[key] = record[key];
		} else {
			hadBadField = true;
		}
	}
	for (const key of STRING_KEYS) {
		if (!(key in record) || record[key] === undefined) continue;
		if (typeof record[key] === "string") {
			(stored as Record<string, unknown>)[key] = record[key].trim();
		} else {
			hadBadField = true;
		}
	}
	if ("hibpMode" in record && record.hibpMode !== undefined) {
		if (
			record.hibpMode === "disabled" ||
			record.hibpMode === "allow-offline" ||
			record.hibpMode === "required"
		) {
			stored.hibpMode = record.hibpMode;
		} else {
			hadBadField = true;
		}
	}
	if (typeof record.emailWebhookTokenCleared === "boolean") {
		stored.emailWebhookTokenCleared = record.emailWebhookTokenCleared;
	}
	if (typeof record.emailWebhookTokenClearedUrl === "string") {
		stored.emailWebhookTokenClearedUrl = record.emailWebhookTokenClearedUrl;
	}
	if (typeof record.smsWebhookTokenCleared === "boolean") {
		stored.smsWebhookTokenCleared = record.smsWebhookTokenCleared;
	}
	if (typeof record.smsWebhookTokenClearedUrl === "string") {
		stored.smsWebhookTokenClearedUrl = record.smsWebhookTokenClearedUrl;
	}

	return {
		stored,
		...(hadBadField && {
			damageError:
				"Some saved sign-in settings had invalid values and were skipped. Re-save settings in Admin.",
		}),
	};
}

function readRawStoredRow(db: Database.Database): {
	stored: StoredConfig;
	secretsSealed: string | null;
	damageError?: string;
} {
	if (!tableExists(db, "ancharr_auth_settings")) {
		return { stored: {}, secretsSealed: null };
	}
	const row = db
		.prepare(
			"SELECT config_json, secrets_sealed FROM ancharr_auth_settings WHERE id = 'default'",
		)
		.get() as
		| { config_json: string; secrets_sealed: string | null }
		| undefined;
	if (!row) return { stored: {}, secretsSealed: null };
	const parsed = parseStoredConfig(row.config_json);
	return {
		stored: parsed.stored,
		secretsSealed: row.secrets_sealed,
		damageError: parsed.damageError,
	};
}

/**
 * Read effective runtime auth settings: starts from environment defaults and overlays ONLY
 * the sparse keys saved in SQLite `ancharr_auth_settings`. Never throws on corrupt JSON or
 * secret decryption failure so a bad row or rotated secret never prevents the hub from starting.
 */
export function getRuntimeAuthSettings(
	db: Database.Database,
	authSecret: string,
	env: NodeJS.ProcessEnv = process.env,
): RuntimeAuthSettings {
	const base = envDefaults(env);
	const { stored, secretsSealed, damageError } = readRawStoredRow(db);

	const secrets: StoredSecrets = {};
	let secretsError: string | undefined;
	if (secretsSealed) {
		try {
			const parsed = JSON.parse(
				openProviderSecret(secretsSealed, SETTINGS_SECRET_PURPOSE, authSecret),
			) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const rec = parsed as Record<string, unknown>;
				if (typeof rec.emailWebhookToken === "string") {
					secrets.emailWebhookToken = rec.emailWebhookToken;
				}
				if (typeof rec.emailWebhookTokenUrl === "string") {
					secrets.emailWebhookTokenUrl = rec.emailWebhookTokenUrl;
				}
				if (typeof rec.smsWebhookToken === "string") {
					secrets.smsWebhookToken = rec.smsWebhookToken;
				}
				if (typeof rec.smsWebhookTokenUrl === "string") {
					secrets.smsWebhookTokenUrl = rec.smsWebhookTokenUrl;
				}
			}
		} catch {
			secretsError =
				"Saved webhook tokens could not be decrypted (key changed). Re-enter them in Admin settings.";
		}
	}

	const combinedError = [damageError, secretsError].filter(Boolean).join(" ");

	const {
		emailWebhookTokenCleared,
		emailWebhookTokenClearedUrl,
		smsWebhookTokenCleared,
		smsWebhookTokenClearedUrl,
		...publicStored
	} = stored;
	const merged = { ...base, ...publicStored };
	const effectiveEmailUrlNorm = normalizeUrlForCompare(merged.emailWebhookUrl);
	const effectiveSmsUrlNorm = normalizeUrlForCompare(merged.smsWebhookUrl);
	// Saved admin webhook tokens are bound to the normalized URL they were saved for so an
	// operator changing ANCHARR_*_WEBHOOK_URL in the environment never forwards a saved token
	// to a different destination.
	const savedEmailTokenMatchesUrl =
		secrets.emailWebhookToken !== undefined &&
		Boolean(effectiveEmailUrlNorm) &&
		(secrets.emailWebhookTokenUrl !== undefined
			? normalizeUrlForCompare(secrets.emailWebhookTokenUrl) ===
				effectiveEmailUrlNorm
			: Boolean(publicStored.emailWebhookUrl));
	const savedSmsTokenMatchesUrl =
		secrets.smsWebhookToken !== undefined &&
		Boolean(effectiveSmsUrlNorm) &&
		(secrets.smsWebhookTokenUrl !== undefined
			? normalizeUrlForCompare(secrets.smsWebhookTokenUrl) ===
				effectiveSmsUrlNorm
			: Boolean(publicStored.smsWebhookUrl));
	// Only fall back to an environment webhook token when the webhook URL still matches the
	// environment URL and the admin has not explicitly cleared the token for that URL.
	const emailUrlMatchesEnv =
		effectiveEmailUrlNorm === normalizeUrlForCompare(base.emailWebhookUrl);
	const smsUrlMatchesEnv =
		effectiveSmsUrlNorm === normalizeUrlForCompare(base.smsWebhookUrl);
	const emailClearedForCurrentUrl =
		Boolean(emailWebhookTokenCleared) &&
		(!emailWebhookTokenClearedUrl ||
			normalizeUrlForCompare(emailWebhookTokenClearedUrl) ===
				effectiveEmailUrlNorm);
	const smsClearedForCurrentUrl =
		Boolean(smsWebhookTokenCleared) &&
		(!smsWebhookTokenClearedUrl ||
			normalizeUrlForCompare(smsWebhookTokenClearedUrl) ===
				effectiveSmsUrlNorm);
	const effectiveEmailToken = savedEmailTokenMatchesUrl
		? (secrets.emailWebhookToken ?? "")
		: emailUrlMatchesEnv && !emailClearedForCurrentUrl
			? base.emailWebhookToken
			: "";
	const effectiveSmsToken = savedSmsTokenMatchesUrl
		? (secrets.smsWebhookToken ?? "")
		: smsUrlMatchesEnv && !smsClearedForCurrentUrl
			? base.smsWebhookToken
			: "";

	return {
		...merged,
		emailWebhookToken: effectiveEmailToken,
		smsWebhookToken: effectiveSmsToken,
		...(combinedError && { secretsDecryptionError: combinedError }),
	};
}

/** Strip raw webhook bearer tokens before returning settings to the Admin UI. */
export function toPublicAdminAuthSettings(
	settings: RuntimeAuthSettings,
): PublicAdminAuthSettings {
	const { emailWebhookToken, smsWebhookToken, ...rest } = settings;
	const webhookWarning = privateAddressWarningForUrls(
		[rest.emailWebhookUrl, rest.smsWebhookUrl],
		"That is fine if this is your own service for sending email or text messages.",
	);
	return {
		...rest,
		hasEmailWebhookToken: Boolean(emailWebhookToken),
		hasSmsWebhookToken: Boolean(smsWebhookToken),
		...(webhookWarning && { webhookWarning }),
	};
}

function normalizeUrlForCompare(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	try {
		return new URL(trimmed).toString();
	} catch {
		return trimmed;
	}
}

/**
 * Save sparse dynamic auth settings from the Admin Panel into SQLite (tokens encrypted at rest).
 * Only explicitly changed keys that differ from env defaults are persisted so future env changes
 * and rollbacks remain effective for untouched settings.
 */
export function saveRuntimeAuthSettings(
	db: Database.Database,
	patch: AuthSettingsPatch,
	authSecret: string,
	env: NodeJS.ProcessEnv = process.env,
): PublicAdminAuthSettings {
	const base = envDefaults(env);
	const current = getRuntimeAuthSettings(db, authSecret, env);
	const { stored: existingStored } = readRawStoredRow(db);

	const effectiveOneTap = patch.oneTapEnabled ?? current.oneTapEnabled;
	const effectiveOneTapClientId = (
		patch.oneTapClientId ?? current.oneTapClientId
	).trim();
	if (effectiveOneTap && !effectiveOneTapClientId) {
		throw new Error("Google One Tap requires a Google Client ID.");
	}

	const effectiveEmailUrl = (
		patch.emailWebhookUrl ?? current.emailWebhookUrl
	).trim();
	const effectiveSmsUrl = (patch.smsWebhookUrl ?? current.smsWebhookUrl).trim();
	const effectiveMagicLink = patch.magicLinkEnabled ?? current.magicLinkEnabled;
	const effectiveEmailOtp = patch.emailOtpEnabled ?? current.emailOtpEnabled;
	const effectivePhone = patch.phoneEnabled ?? current.phoneEnabled;

	if (
		(patch.magicLinkEnabled === true ||
			patch.emailOtpEnabled === true ||
			(patch.emailWebhookUrl !== undefined &&
				!effectiveEmailUrl &&
				(effectiveMagicLink || effectiveEmailOtp))) &&
		!effectiveEmailUrl
	) {
		throw new Error(
			"Configure an email webhook URL before enabling email sign-in links or email one-time codes.",
		);
	}
	if (
		(patch.phoneEnabled === true ||
			(patch.smsWebhookUrl !== undefined &&
				!effectiveSmsUrl &&
				effectivePhone)) &&
		!effectiveSmsUrl
	) {
		throw new Error(
			"Configure an SMS webhook URL before enabling phone / SMS sign-in.",
		);
	}

	// Refuse silently forwarding a saved webhook bearer token to a newly changed URL.
	const emailUrlChanged =
		patch.emailWebhookUrl !== undefined &&
		normalizeUrlForCompare(patch.emailWebhookUrl) !==
			normalizeUrlForCompare(current.emailWebhookUrl) &&
		Boolean(effectiveEmailUrl);
	if (
		emailUrlChanged &&
		current.emailWebhookToken &&
		!patch.clearEmailWebhookToken &&
		patch.emailWebhookToken === undefined
	) {
		throw new Error(
			"Re-enter the email webhook bearer token when changing the email webhook URL (or clear the saved token).",
		);
	}

	const smsUrlChanged =
		patch.smsWebhookUrl !== undefined &&
		normalizeUrlForCompare(patch.smsWebhookUrl) !==
			normalizeUrlForCompare(current.smsWebhookUrl) &&
		Boolean(effectiveSmsUrl);
	if (
		smsUrlChanged &&
		current.smsWebhookToken &&
		!patch.clearSmsWebhookToken &&
		patch.smsWebhookToken === undefined
	) {
		throw new Error(
			"Re-enter the SMS webhook bearer token when changing the SMS webhook URL (or clear the saved token).",
		);
	}

	// Sparse override map: only store keys explicitly present in patch that differ from env defaults.
	const nextStored: StoredConfig = { ...existingStored };
	for (const key of ALL_CONFIG_KEYS) {
		const incoming = patch[key as keyof AuthSettingsPatch];
		if (incoming === undefined) continue;
		if (incoming === base[key]) {
			delete nextStored[key];
		} else {
			(nextStored as Record<string, unknown>)[key] = incoming;
		}
	}

	// Only persist tokens explicitly saved or retained for the same URL (cleared if URL emptied).
	const nextSecrets: StoredSecrets = {};
	const normalizedEffectiveEmailUrl = normalizeUrlForCompare(effectiveEmailUrl);
	const nextEmailMatchesEnv =
		normalizedEffectiveEmailUrl ===
		normalizeUrlForCompare(base.emailWebhookUrl);
	if (
		patch.clearEmailWebhookToken ||
		patch.emailWebhookToken === "" ||
		!effectiveEmailUrl
	) {
		if (nextEmailMatchesEnv && base.emailWebhookToken && effectiveEmailUrl) {
			nextStored.emailWebhookTokenCleared = true;
			nextStored.emailWebhookTokenClearedUrl = normalizedEffectiveEmailUrl;
		} else {
			delete nextStored.emailWebhookTokenCleared;
			delete nextStored.emailWebhookTokenClearedUrl;
		}
	} else if (patch.emailWebhookToken !== undefined) {
		delete nextStored.emailWebhookTokenCleared;
		delete nextStored.emailWebhookTokenClearedUrl;
		nextSecrets.emailWebhookToken = patch.emailWebhookToken;
		nextSecrets.emailWebhookTokenUrl = normalizedEffectiveEmailUrl;
	} else if (
		current.emailWebhookToken &&
		!(
			nextEmailMatchesEnv &&
			current.emailWebhookToken === base.emailWebhookToken
		)
	) {
		nextSecrets.emailWebhookToken = current.emailWebhookToken;
		nextSecrets.emailWebhookTokenUrl = normalizedEffectiveEmailUrl;
	}

	const normalizedEffectiveSmsUrl = normalizeUrlForCompare(effectiveSmsUrl);
	const nextSmsMatchesEnv =
		normalizedEffectiveSmsUrl === normalizeUrlForCompare(base.smsWebhookUrl);
	if (
		patch.clearSmsWebhookToken ||
		patch.smsWebhookToken === "" ||
		!effectiveSmsUrl
	) {
		if (nextSmsMatchesEnv && base.smsWebhookToken && effectiveSmsUrl) {
			nextStored.smsWebhookTokenCleared = true;
			nextStored.smsWebhookTokenClearedUrl = normalizedEffectiveSmsUrl;
		} else {
			delete nextStored.smsWebhookTokenCleared;
			delete nextStored.smsWebhookTokenClearedUrl;
		}
	} else if (patch.smsWebhookToken !== undefined) {
		delete nextStored.smsWebhookTokenCleared;
		delete nextStored.smsWebhookTokenClearedUrl;
		nextSecrets.smsWebhookToken = patch.smsWebhookToken;
		nextSecrets.smsWebhookTokenUrl = normalizedEffectiveSmsUrl;
	} else if (
		current.smsWebhookToken &&
		!(nextSmsMatchesEnv && current.smsWebhookToken === base.smsWebhookToken)
	) {
		nextSecrets.smsWebhookToken = current.smsWebhookToken;
		nextSecrets.smsWebhookTokenUrl = normalizedEffectiveSmsUrl;
	}

	const hasAnySecret = Boolean(
		nextSecrets.emailWebhookToken || nextSecrets.smsWebhookToken,
	);
	const secretsSealed = hasAnySecret
		? sealProviderSecret(
				JSON.stringify(nextSecrets),
				SETTINGS_SECRET_PURPOSE,
				authSecret,
			)
		: null;

	const now = Math.floor(Date.now() / 1000);
	db.prepare(
		`INSERT INTO ancharr_auth_settings (id, config_json, secrets_sealed, updated_at)
		 VALUES ('default', ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET
			config_json = excluded.config_json,
			secrets_sealed = excluded.secrets_sealed,
			updated_at = excluded.updated_at`,
	).run(JSON.stringify(nextStored), secretsSealed, now);

	return toPublicAdminAuthSettings(getRuntimeAuthSettings(db, authSecret, env));
}

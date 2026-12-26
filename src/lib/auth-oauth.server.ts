import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";
import type { BetterAuthOptions } from "better-auth";
import {
	auth0,
	type GenericOAuthConfig,
	type GenericOAuthUserInfo,
	gumroad,
	hubspot,
	keycloak,
	line,
	microsoftEntraId,
	okta,
	patreon,
	slack,
	yandex,
} from "better-auth/plugins/generic-oauth";
import type Database from "better-sqlite3";
import { z } from "zod";
import { hasMasterKey, openSecret, sealSecret } from "#/lib/secrets.server";

export type BuiltInSocialProviderId =
	| "apple"
	| "atlassian"
	| "cloudflare"
	| "cognito"
	| "discord"
	| "dropbox"
	| "facebook"
	| "figma"
	| "github"
	| "gitlab"
	| "google"
	| "huggingface"
	| "kakao"
	| "kick"
	| "line"
	| "linear"
	| "linkedin"
	| "microsoft"
	| "naver"
	| "notion"
	| "paybin"
	| "paypal"
	| "polar"
	| "railway"
	| "reddit"
	| "roblox"
	| "salesforce"
	| "slack"
	| "spotify"
	| "tiktok"
	| "twitch"
	| "twitter"
	| "vercel"
	| "vk"
	| "wechat"
	| "zoom";

export type BuiltInSocialProviderSpec = {
	id: BuiltInSocialProviderId;
	name: string;
	envPrefix: string;
	requiredFields: readonly string[];
	optionalFields: readonly string[];
	/** True when the provider supplies a trustworthy verified-email signal suitable for auto-linking. */
	supportsVerifiedEmail: boolean;
};

/**
 * Complete registry of all 36 built-in social OAuth providers shipped by Better Auth 1.7.x.
 * Providers stay disabled unless every required credential is explicitly configured and valid.
 */
export const BUILTIN_SOCIAL_PROVIDERS: readonly BuiltInSocialProviderSpec[] = [
	{
		id: "apple",
		name: "Apple",
		envPrefix: "ANCHARR_OAUTH_APPLE",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["appBundleIdentifier", "audience", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "atlassian",
		name: "Atlassian",
		envPrefix: "ANCHARR_OAUTH_ATLASSIAN",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "cloudflare",
		name: "Cloudflare",
		envPrefix: "ANCHARR_OAUTH_CLOUDFLARE",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "cognito",
		name: "Amazon Cognito",
		envPrefix: "ANCHARR_OAUTH_COGNITO",
		requiredFields: ["clientId", "domain", "region", "userPoolId"],
		optionalFields: ["clientSecret", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "discord",
		name: "Discord",
		envPrefix: "ANCHARR_OAUTH_DISCORD",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["prompt", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "dropbox",
		name: "Dropbox",
		envPrefix: "ANCHARR_OAUTH_DROPBOX",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["accessType", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "facebook",
		name: "Facebook",
		envPrefix: "ANCHARR_OAUTH_FACEBOOK",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["configId", "redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "figma",
		name: "Figma",
		envPrefix: "ANCHARR_OAUTH_FIGMA",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "github",
		name: "GitHub",
		envPrefix: "ANCHARR_OAUTH_GITHUB",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "gitlab",
		name: "GitLab",
		envPrefix: "ANCHARR_OAUTH_GITLAB",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["issuer", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "google",
		name: "Google",
		envPrefix: "ANCHARR_OAUTH_GOOGLE",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["hd", "accessType", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "huggingface",
		name: "Hugging Face",
		envPrefix: "ANCHARR_OAUTH_HUGGINGFACE",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "kakao",
		name: "Kakao",
		envPrefix: "ANCHARR_OAUTH_KAKAO",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "kick",
		name: "Kick",
		envPrefix: "ANCHARR_OAUTH_KICK",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "line",
		name: "LINE",
		envPrefix: "ANCHARR_OAUTH_LINE",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "linear",
		name: "Linear",
		envPrefix: "ANCHARR_OAUTH_LINEAR",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "linkedin",
		name: "LinkedIn",
		envPrefix: "ANCHARR_OAUTH_LINKEDIN",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "microsoft",
		name: "Microsoft",
		envPrefix: "ANCHARR_OAUTH_MICROSOFT",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["tenantId", "authority", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "naver",
		name: "Naver",
		envPrefix: "ANCHARR_OAUTH_NAVER",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "notion",
		name: "Notion",
		envPrefix: "ANCHARR_OAUTH_NOTION",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "paybin",
		name: "Paybin",
		envPrefix: "ANCHARR_OAUTH_PAYBIN",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["issuer", "redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "paypal",
		name: "PayPal",
		envPrefix: "ANCHARR_OAUTH_PAYPAL",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["environment", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "polar",
		name: "Polar",
		envPrefix: "ANCHARR_OAUTH_POLAR",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "railway",
		name: "Railway",
		envPrefix: "ANCHARR_OAUTH_RAILWAY",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "reddit",
		name: "Reddit",
		envPrefix: "ANCHARR_OAUTH_REDDIT",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["duration", "redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "roblox",
		name: "Roblox",
		envPrefix: "ANCHARR_OAUTH_ROBLOX",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["prompt", "redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "salesforce",
		name: "Salesforce",
		envPrefix: "ANCHARR_OAUTH_SALESFORCE",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["environment", "loginUrl", "redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "slack",
		name: "Slack",
		envPrefix: "ANCHARR_OAUTH_SLACK",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "spotify",
		name: "Spotify",
		envPrefix: "ANCHARR_OAUTH_SPOTIFY",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "tiktok",
		name: "TikTok",
		envPrefix: "ANCHARR_OAUTH_TIKTOK",
		requiredFields: ["clientKey", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "twitch",
		name: "Twitch",
		envPrefix: "ANCHARR_OAUTH_TWITCH",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "twitter",
		name: "X (Twitter)",
		envPrefix: "ANCHARR_OAUTH_TWITTER",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "vercel",
		name: "Vercel",
		envPrefix: "ANCHARR_OAUTH_VERCEL",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["redirectURI"],
		supportsVerifiedEmail: true,
	},
	{
		id: "vk",
		name: "VK",
		envPrefix: "ANCHARR_OAUTH_VK",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["scheme", "redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "wechat",
		name: "WeChat",
		envPrefix: "ANCHARR_OAUTH_WECHAT",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["platformType", "lang", "redirectURI"],
		supportsVerifiedEmail: false,
	},
	{
		id: "zoom",
		name: "Zoom",
		envPrefix: "ANCHARR_OAUTH_ZOOM",
		requiredFields: ["clientId", "clientSecret"],
		optionalFields: ["pkce", "redirectURI"],
		supportsVerifiedEmail: true,
	},
] as const;

export const BUILTIN_SOCIAL_PROVIDER_IDS = new Set<string>(
	BUILTIN_SOCIAL_PROVIDERS.map((p) => p.id),
);

/** Official Generic OAuth helpers shipped by Better Auth plus generic OIDC/OAuth2 modes. */
export const GENERIC_OAUTH_KINDS = [
	"oidc",
	"oauth2",
	"auth0",
	"gumroad",
	"hubspot",
	"keycloak",
	"line",
	"microsoft-entra-id",
	"okta",
	"patreon",
	"slack",
	"yandex",
] as const;

export type GenericOAuthKind = (typeof GENERIC_OAUTH_KINDS)[number];

export type ClaimsMapping = {
	name?: string;
	email?: string;
	image?: string;
	emailVerified?: string;
	subject?: string;
};

export type StoredGenericOAuthProvider = {
	id: string;
	name: string;
	kind: GenericOAuthKind;
	enabled: boolean;
	validatedAt: number | null;
	hasSecret: boolean;
	clientId: string;
	discoveryUrl?: string;
	authorizationUrl?: string;
	tokenUrl?: string;
	userInfoUrl?: string;
	endSessionEndpoint?: string;
	postLogoutRedirectURI?: string;
	disableProviderLogout: boolean;
	domain?: string;
	issuer?: string;
	tenantId?: string;
	scopes: string[];
	pkce: boolean;
	requireEmailVerification: boolean;
	requireIdTokenVerification: boolean;
	claimsMap?: ClaimsMapping;
	createdAt: number;
	updatedAt: number;
};

export type BuiltInProviderStatus = {
	id: BuiltInSocialProviderId;
	name: string;
	enabled: boolean;
	configured?: boolean;
	source?: "env" | "admin";
	hasSecret?: boolean;
	fields?: Record<string, string>;
	requiredFields: readonly string[];
	optionalFields: readonly string[];
	callbackUrl: string;
	supportsVerifiedEmail: boolean;
	error?: string;
};

export type PublicOAuthProvider = {
	id: string;
	name: string;
	kind: "social" | GenericOAuthKind;
};

const envFieldSuffix: Record<string, string> = {
	clientId: "CLIENT_ID",
	clientSecret: "CLIENT_SECRET",
	clientKey: "CLIENT_KEY",
	domain: "DOMAIN",
	region: "REGION",
	userPoolId: "USER_POOL_ID",
	appBundleIdentifier: "APP_BUNDLE_IDENTIFIER",
	audience: "AUDIENCE",
	tenantId: "TENANT_ID",
	authority: "AUTHORITY",
	issuer: "ISSUER",
	environment: "ENVIRONMENT",
	loginUrl: "LOGIN_URL",
	platformType: "PLATFORM_TYPE",
	lang: "LANG",
	hd: "HD",
	accessType: "ACCESS_TYPE",
	prompt: "PROMPT",
	configId: "CONFIG_ID",
	duration: "DURATION",
	scheme: "SCHEME",
	pkce: "PKCE",
	redirectURI: "REDIRECT_URI",
};

function isLocalhostUrl(parsed: URL): boolean {
	return (
		parsed.protocol === "http:" &&
		(parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
	);
}

function isPrivateIPv4(octets: [number, number, number, number]): boolean {
	const [a, b] = octets;
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

function parseIPv4Octets(
	text: string,
): [number, number, number, number] | null {
	const parts = text.split(".");
	if (parts.length !== 4) return null;
	const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
	if (nums.some((n) => n < 0 || n > 255)) return null;
	return [nums[0], nums[1], nums[2], nums[3]];
}

/** Detect loopback, RFC1918, link-local, ULA, unspecified, IPv4-mapped IPv6, and local/single-label hostnames so admins get an explicit SSRF warning. */
export function isPrivateOrLocalAddress(parsed: URL): boolean {
	const host = parsed.hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "")
		.toLowerCase();
	if (!host) return true;
	// Single-label hostnames (e.g. http://nas/, http://nas./, http://ancharr:3000/) resolve on the local network.
	if (!host.includes(".") && !host.includes(":")) return true;
	if (
		host === "localhost" ||
		host === "::" ||
		host === "::1" ||
		/^0(:0){7}$/.test(host) ||
		/^0(:0){6}:1$/.test(host) ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host.endsWith(".lan") ||
		host.endsWith(".home.arpa")
	) {
		return true;
	}
	const ipv4 = parseIPv4Octets(host);
	if (ipv4) return isPrivateIPv4(ipv4);
	// IPv4-mapped IPv6: both dotted (::ffff:127.0.0.1) and URL-normalized hex (::ffff:7f00:1)
	const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
	if (mappedDotted) {
		const mapped = parseIPv4Octets(mappedDotted[1]);
		if (mapped) return isPrivateIPv4(mapped);
	}
	const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
	if (mappedHex) {
		const hi = Number.parseInt(mappedHex[1], 16);
		const lo = Number.parseInt(mappedHex[2], 16);
		return isPrivateIPv4([
			(hi >> 8) & 0xff,
			hi & 0xff,
			(lo >> 8) & 0xff,
			lo & 0xff,
		]);
	}
	if (
		host.includes(":") &&
		/^(fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(host)
	) {
		return true;
	}
	return false;
}

export function privateAddressWarningForUrls(
	urls: Array<string | undefined>,
	advice = "Only confirm if this is your own self-hosted identity provider.",
): string | undefined {
	for (const raw of urls) {
		if (!raw?.trim()) continue;
		try {
			const parsed = new URL(raw.trim());
			if (isPrivateOrLocalAddress(parsed)) {
				return `Endpoint "${parsed.hostname}" points to a private or local network address. ${advice}`;
			}
		} catch {
			// Validation handles malformed URLs separately.
		}
	}
	return undefined;
}

/** Validate an external or callback URL (HTTPS required outside localhost). */
export function validateSafeOAuthUrl(
	raw: string,
	label: string,
	allowLocalHttp = process.env.NODE_ENV !== "production",
): URL {
	let parsed: URL;
	try {
		parsed = new URL(raw.trim());
	} catch {
		throw new Error(`${label} must be a valid URL`);
	}
	if (parsed.username || parsed.password) {
		throw new Error(`${label} must not contain embedded credentials`);
	}
	if (
		parsed.protocol !== "https:" &&
		!(allowLocalHttp && isLocalhostUrl(parsed))
	) {
		throw new Error(`${label} must use https://`);
	}
	return parsed;
}

/**
 * Strip privilege-bearing fields from any external OAuth profile so roles and ban status
 * remain 100% server-owned. Never let an identity provider promote a user to admin.
 */
export function sanitizeOAuthProfile(
	profile: Record<string, unknown>,
	claimsMap?: ClaimsMapping,
): { name?: string; image?: string } {
	const nameKey = claimsMap?.name?.trim() || "name";
	const imageKey = claimsMap?.image?.trim() || "picture";
	const rawName = profile[nameKey] ?? profile.name ?? profile.login;
	const rawImage = profile[imageKey] ?? profile.image ?? profile.avatar_url;
	const mapped: { name?: string; image?: string } = {};
	if (typeof rawName === "string" && rawName.trim()) {
		mapped.name = rawName.trim().slice(0, 100);
	}
	if (typeof rawImage === "string" && rawImage.trim()) {
		try {
			const parsed = new URL(rawImage.trim());
			if (parsed.protocol === "https:") mapped.image = parsed.toString();
		} catch {
			// Ignore non-URL avatar values from providers.
		}
	}
	return mapped;
}

export function validateBuiltInProviderConfig(
	spec: BuiltInSocialProviderSpec,
	raw: Record<string, string>,
	authOrigin: string,
):
	| {
			ok: true;
			config: Record<string, unknown>;
	  }
	| {
			ok: false;
			error: string;
	  } {
	const missing = spec.requiredFields.filter((field) => !raw[field]?.trim());
	if (missing.length > 0) {
		return {
			ok: false,
			error: `Missing required fields for ${spec.name}: ${missing.join(", ")}`,
		};
	}

	const expectedCallback = `${authOrigin}/api/auth/callback/${spec.id}`;
	if (raw.redirectURI?.trim()) {
		try {
			const parsed = validateSafeOAuthUrl(
				raw.redirectURI,
				`${spec.name} redirectURI`,
			);
			const originUrl = new URL(authOrigin);
			if (parsed.origin !== originUrl.origin) {
				return {
					ok: false,
					error: `${spec.name} redirectURI must match ${originUrl.origin}`,
				};
			}
			if (!parsed.pathname.endsWith(`/callback/${spec.id}`)) {
				return {
					ok: false,
					error: `${spec.name} redirectURI must end with /callback/${spec.id}`,
				};
			}
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : "Invalid callback URL",
			};
		}
	}

	if (spec.id === "cognito") {
		if (!/^[a-z0-9.-]+$/i.test(raw.domain.trim())) {
			return { ok: false, error: "Cognito domain must be a valid hostname" };
		}
		if (!/^[a-z]{2}-[a-z]+-\d+$/.test(raw.region.trim())) {
			return { ok: false, error: "Cognito region must be an AWS region" };
		}
		if (!/^[\w-]+_[A-Za-z0-9]+$/.test(raw.userPoolId.trim())) {
			return { ok: false, error: "Cognito userPoolId is invalid" };
		}
	}
	if (spec.id === "paypal" && raw.environment) {
		if (!["sandbox", "live"].includes(raw.environment.trim())) {
			return {
				ok: false,
				error: "PayPal environment must be 'sandbox' or 'live'",
			};
		}
	}
	if (spec.id === "salesforce" && raw.environment) {
		if (!["sandbox", "production"].includes(raw.environment.trim())) {
			return {
				ok: false,
				error: "Salesforce environment must be 'sandbox' or 'production'",
			};
		}
	}
	if (raw.issuer?.trim()) {
		try {
			validateSafeOAuthUrl(raw.issuer, `${spec.name} issuer`);
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : "Invalid issuer URL",
			};
		}
	}
	if (raw.authority?.trim()) {
		try {
			validateSafeOAuthUrl(raw.authority, `${spec.name} authority`);
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : "Invalid authority URL",
			};
		}
	}
	if (raw.loginUrl?.trim()) {
		try {
			validateSafeOAuthUrl(raw.loginUrl, `${spec.name} loginUrl`);
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : "Invalid loginUrl",
			};
		}
	}

	const config: Record<string, unknown> = {
		disableImplicitSignUp: true,
		disableSignUp: true,
		redirectURI: raw.redirectURI?.trim() || expectedCallback,
		mapProfileToUser: (profile: Record<string, unknown>) =>
			sanitizeOAuthProfile(profile),
	};
	for (const field of [...spec.requiredFields, ...spec.optionalFields]) {
		const value = raw[field]?.trim();
		if (!value) continue;
		if (field === "pkce") config[field] = value === "true";
		else config[field] = value;
	}
	return { ok: true, config };
}

/** Build Better Auth's `socialProviders` map from environment variables across all 36 providers. */
export function buildBuiltInSocialProviders(
	env: NodeJS.ProcessEnv,
	authOrigin: string,
): {
	socialProviders: NonNullable<BetterAuthOptions["socialProviders"]>;
	enabledProviders: PublicOAuthProvider[];
	trustedEmailProviders: string[];
	statuses: BuiltInProviderStatus[];
} {
	const socialProviders: Record<string, unknown> = {};
	const enabledProviders: PublicOAuthProvider[] = [];
	const trustedEmailProviders: string[] = [];
	const statuses: BuiltInProviderStatus[] = [];

	for (const spec of BUILTIN_SOCIAL_PROVIDERS) {
		const raw: Record<string, string> = {};
		let anySet = false;
		for (const field of [...spec.requiredFields, ...spec.optionalFields]) {
			const suffix = envFieldSuffix[field];
			if (!suffix) continue;
			const value = env[`${spec.envPrefix}_${suffix}`]?.trim();
			if (value) {
				raw[field] = value;
				anySet = true;
			}
		}
		const callbackUrl = `${authOrigin}/api/auth/callback/${spec.id}`;
		if (!anySet) {
			statuses.push({
				id: spec.id,
				name: spec.name,
				enabled: false,
				configured: false,
				requiredFields: spec.requiredFields,
				optionalFields: spec.optionalFields,
				callbackUrl,
				supportsVerifiedEmail: spec.supportsVerifiedEmail,
			});
			continue;
		}
		const validated = validateBuiltInProviderConfig(spec, raw, authOrigin);
		if (!validated.ok) {
			statuses.push({
				id: spec.id,
				name: spec.name,
				enabled: false,
				configured: true,
				source: "env",
				requiredFields: spec.requiredFields,
				optionalFields: spec.optionalFields,
				callbackUrl,
				supportsVerifiedEmail: spec.supportsVerifiedEmail,
				error: validated.error,
			});
			continue;
		}
		socialProviders[spec.id] = validated.config;
		enabledProviders.push({
			id: spec.id,
			name: spec.name,
			kind: "social",
		});
		if (spec.supportsVerifiedEmail) trustedEmailProviders.push(spec.id);
		const publicFields: Record<string, string> = {};
		for (const [k, v] of Object.entries(raw)) {
			if (k !== "clientSecret") publicFields[k] = v;
		}
		statuses.push({
			id: spec.id,
			name: spec.name,
			enabled: true,
			configured: true,
			source: "env",
			hasSecret: Boolean(raw.clientSecret),
			fields: publicFields,
			requiredFields: spec.requiredFields,
			optionalFields: spec.optionalFields,
			callbackUrl,
			supportsVerifiedEmail: spec.supportsVerifiedEmail,
		});
	}

	return {
		socialProviders: socialProviders as NonNullable<
			BetterAuthOptions["socialProviders"]
		>,
		enabledProviders,
		trustedEmailProviders,
		statuses,
	};
}

// ---------------------------------------------------------------------------
// Generic OAuth (T087): SQLite storage, secret sealing, validation & helpers
// ---------------------------------------------------------------------------

/** Tables are provisioned centrally in src/db/index.ts so fresh and upgraded schemas match. */
export function ensureGenericOAuthTable(_db: Database.Database): void {
	// No-op: ancharr_oauth_providers is created in src/db/index.ts.
}

function fallbackKey(authSecret: string): Buffer {
	return createHash("sha256")
		.update("ancharr:oauth-provider-secret:v1:")
		.update(authSecret)
		.digest();
}

export function sealProviderSecret(
	secret: string,
	providerId: string,
	authSecret: string,
): string {
	const purpose = `oauth-provider:${providerId}`;
	if (hasMasterKey()) return sealSecret(secret, purpose);
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", fallbackKey(authSecret), iv);
	cipher.setAAD(Buffer.from(purpose));
	const bytes = Buffer.concat([
		iv,
		cipher.update(secret, "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]);
	return `s1.${bytes.toString("base64url")}`;
}

export function openProviderSecret(
	envelope: string,
	providerId: string,
	authSecret: string,
): string {
	const purpose = `oauth-provider:${providerId}`;
	if (envelope.startsWith("v1.")) return openSecret(envelope, purpose);
	if (!envelope.startsWith("s1."))
		throw new Error("Unknown OAuth provider credential format");
	const data = Buffer.from(envelope.slice(3), "base64url");
	if (data.length <= 28) throw new Error("Invalid OAuth provider credential");
	const decipher = createDecipheriv(
		"aes-256-gcm",
		fallbackKey(authSecret),
		data.subarray(0, 12),
		{ authTagLength: 16 },
	);
	decipher.setAAD(Buffer.from(purpose));
	decipher.setAuthTag(data.subarray(-16));
	return Buffer.concat([
		decipher.update(data.subarray(12, -16)),
		decipher.final(),
	]).toString("utf8");
}

const claimsMapSchema = z
	.strictObject({
		name: z.string().trim().min(1).max(64).optional(),
		email: z.string().trim().min(1).max(64).optional(),
		image: z.string().trim().min(1).max(64).optional(),
		emailVerified: z.string().trim().min(1).max(64).optional(),
		subject: z.string().trim().min(1).max(64).optional(),
	})
	.optional();

export const genericOAuthInputSchema = z.strictObject({
	id: z
		.string()
		.trim()
		.regex(
			/^[a-z0-9][a-z0-9-]{1,47}$/,
			"Provider ID must be 2–48 lowercase letters, digits, or dashes",
		),
	name: z.string().trim().min(1).max(80),
	kind: z.enum(GENERIC_OAUTH_KINDS),
	clientId: z.string().trim().min(1).max(256),
	clientSecret: z.string().trim().min(1).max(512).optional(),
	discoveryUrl: z.string().trim().max(512).optional(),
	authorizationUrl: z.string().trim().max(512).optional(),
	tokenUrl: z.string().trim().max(512).optional(),
	userInfoUrl: z.string().trim().max(512).optional(),
	endSessionEndpoint: z.string().trim().max(512).optional(),
	postLogoutRedirectURI: z.string().trim().max(512).optional(),
	disableProviderLogout: z.boolean().default(false),
	domain: z.string().trim().max(255).optional(),
	issuer: z.string().trim().max(512).optional(),
	tenantId: z.string().trim().max(128).optional(),
	scopes: z.array(z.string().trim().min(1).max(128)).max(24).default([]),
	pkce: z.boolean().default(true),
	requireEmailVerification: z.boolean().default(true),
	requireIdTokenVerification: z.boolean().default(true),
	claimsMap: claimsMapSchema,
});

export type GenericOAuthInput = z.infer<typeof genericOAuthInputSchema>;

/** Validate static Generic OAuth configuration rules before saving or validating discovery. */
export function validateGenericOAuthConfig(
	input: GenericOAuthInput,
	authOrigin: string,
	allowLocalHttp = process.env.NODE_ENV !== "production",
): { ok: true; discoveryUrl?: string } | { ok: false; error: string } {
	if (BUILTIN_SOCIAL_PROVIDER_IDS.has(input.id)) {
		return {
			ok: false,
			error: `Provider ID "${input.id}" collides with a built-in social provider`,
		};
	}
	try {
		if (input.postLogoutRedirectURI) {
			const parsed = validateSafeOAuthUrl(
				input.postLogoutRedirectURI,
				"postLogoutRedirectURI",
				allowLocalHttp,
			);
			if (parsed.origin !== new URL(authOrigin).origin) {
				return {
					ok: false,
					error: `postLogoutRedirectURI must match ${authOrigin}`,
				};
			}
		}
		if (input.endSessionEndpoint) {
			validateSafeOAuthUrl(
				input.endSessionEndpoint,
				"endSessionEndpoint",
				allowLocalHttp,
			);
		}

		switch (input.kind) {
			case "oidc": {
				if (!input.discoveryUrl)
					return {
						ok: false,
						error: "OIDC providers require a discoveryUrl",
					};
				const parsed = validateSafeOAuthUrl(
					input.discoveryUrl,
					"discoveryUrl",
					allowLocalHttp,
				);
				return { ok: true, discoveryUrl: parsed.toString() };
			}
			case "oauth2": {
				if (!input.authorizationUrl || !input.tokenUrl || !input.userInfoUrl) {
					return {
						ok: false,
						error:
							"OAuth2 providers require authorizationUrl, tokenUrl, and userInfoUrl",
					};
				}
				validateSafeOAuthUrl(
					input.authorizationUrl,
					"authorizationUrl",
					allowLocalHttp,
				);
				validateSafeOAuthUrl(input.tokenUrl, "tokenUrl", allowLocalHttp);
				validateSafeOAuthUrl(input.userInfoUrl, "userInfoUrl", allowLocalHttp);
				return { ok: true };
			}
			case "auth0": {
				if (
					!input.domain ||
					!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(input.domain.trim())
				) {
					return {
						ok: false,
						error: "Auth0 requires a valid domain (e.g. tenant.us.auth0.com)",
					};
				}
				return {
					ok: true,
					discoveryUrl: `https://${input.domain.trim()}/.well-known/openid-configuration`,
				};
			}
			case "keycloak":
			case "okta": {
				if (!input.issuer) {
					return { ok: false, error: `${input.kind} requires an issuer URL` };
				}
				const parsed = validateSafeOAuthUrl(
					input.issuer,
					"issuer",
					allowLocalHttp,
				);
				return {
					ok: true,
					discoveryUrl: `${parsed.toString().replace(/\/+$/, "")}/.well-known/openid-configuration`,
				};
			}
			case "microsoft-entra-id": {
				if (
					!input.tenantId ||
					/^(common|organizations|consumers)$/i.test(input.tenantId.trim()) ||
					!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
						input.tenantId.trim(),
					)
				) {
					return {
						ok: false,
						error:
							"Microsoft Entra ID helper requires a concrete tenant GUID (not common/organizations/consumers)",
					};
				}
				return {
					ok: true,
					discoveryUrl: `https://login.microsoftonline.com/${input.tenantId.trim()}/v2.0/.well-known/openid-configuration`,
				};
			}
			case "gumroad":
			case "hubspot":
			case "line":
			case "patreon":
			case "slack":
			case "yandex":
				return { ok: true };
		}
	} catch (error) {
		return {
			ok: false,
			error:
				error instanceof Error ? error.message : "Invalid provider settings",
		};
	}
}

export type DiscoveryValidationResult =
	| {
			ok: true;
			issuer?: string;
			authorizationEndpoint?: string;
			tokenEndpoint?: string;
			jwksUri?: string;
			endSessionEndpoint?: string;
			privateAddressWarning?: string;
	  }
	| { ok: false; error: string };

/** Fetch and verify an OIDC discovery document before allowing a provider to be enabled. */
export async function validateProviderDiscovery(
	input: GenericOAuthInput,
	authOrigin: string,
	fetchImpl: typeof fetch = fetch,
	allowLocalHttp = process.env.NODE_ENV !== "production",
): Promise<DiscoveryValidationResult> {
	const checked = validateGenericOAuthConfig(input, authOrigin, allowLocalHttp);
	if (!checked.ok) return checked;
	const staticWarning = privateAddressWarningForUrls([
		checked.discoveryUrl,
		input.authorizationUrl,
		input.tokenUrl,
		input.userInfoUrl,
		input.endSessionEndpoint,
		input.issuer,
	]);
	if (!checked.discoveryUrl) {
		return {
			ok: true,
			...(staticWarning && { privateAddressWarning: staticWarning }),
		};
	}
	try {
		const response = await fetchImpl(checked.discoveryUrl, {
			headers: { Accept: "application/json" },
			redirect: "manual",
			signal: AbortSignal.timeout(3000),
		});
		if (!response.ok) {
			return {
				ok: false,
				error: `Discovery document returned HTTP ${response.status}`,
			};
		}
		const doc = (await response.json()) as Record<string, unknown>;
		const issuer = typeof doc.issuer === "string" ? doc.issuer : undefined;
		const authorizationEndpoint =
			typeof doc.authorization_endpoint === "string"
				? doc.authorization_endpoint
				: undefined;
		const tokenEndpoint =
			typeof doc.token_endpoint === "string" ? doc.token_endpoint : undefined;
		const jwksUri = typeof doc.jwks_uri === "string" ? doc.jwks_uri : undefined;
		const endSessionEndpoint =
			typeof doc.end_session_endpoint === "string"
				? doc.end_session_endpoint
				: undefined;
		if (!issuer || !authorizationEndpoint || !tokenEndpoint) {
			return {
				ok: false,
				error:
					"Discovery document is missing issuer, authorization_endpoint, or token_endpoint",
			};
		}
		validateSafeOAuthUrl(
			authorizationEndpoint,
			"authorization_endpoint",
			allowLocalHttp,
		);
		validateSafeOAuthUrl(tokenEndpoint, "token_endpoint", allowLocalHttp);
		if (input.requireIdTokenVerification && !jwksUri) {
			return {
				ok: false,
				error:
					"Discovery document is missing jwks_uri required for ID-token verification",
			};
		}
		if (jwksUri) validateSafeOAuthUrl(jwksUri, "jwks_uri", allowLocalHttp);
		if (endSessionEndpoint) {
			validateSafeOAuthUrl(
				endSessionEndpoint,
				"end_session_endpoint",
				allowLocalHttp,
			);
		}
		const warning =
			staticWarning ??
			privateAddressWarningForUrls([
				issuer,
				authorizationEndpoint,
				tokenEndpoint,
				jwksUri,
				endSessionEndpoint,
			]);
		return {
			ok: true,
			issuer,
			authorizationEndpoint,
			tokenEndpoint,
			jwksUri,
			endSessionEndpoint,
			...(warning && { privateAddressWarning: warning }),
		};
	} catch (error) {
		return {
			ok: false,
			error:
				error instanceof Error
					? `Discovery validation failed: ${error.message}`
					: "Discovery validation failed",
		};
	}
}

/** Build a hardened Better Auth `GenericOAuthConfig` for any official helper or custom OIDC/OAuth2 provider. */
export function toBetterAuthGenericOAuthConfig(
	record: StoredGenericOAuthProvider,
	clientSecret: string | undefined,
	authOrigin: string,
): GenericOAuthConfig {
	const base = {
		clientId: record.clientId,
		...(clientSecret && { clientSecret }),
		scopes: record.scopes.length ? record.scopes : undefined,
		pkce: record.pkce,
		disableImplicitSignUp: true,
		disableSignUp: true,
		overrideUserInfo: false,
		endSessionEndpoint: record.endSessionEndpoint,
		postLogoutRedirectURI: record.postLogoutRedirectURI || authOrigin,
		disableProviderLogout: record.disableProviderLogout,
	};

	let config: GenericOAuthConfig;
	switch (record.kind) {
		case "auth0":
			config = auth0({ ...base, domain: record.domain ?? "" });
			break;
		case "gumroad":
			config = gumroad(base);
			break;
		case "hubspot":
			config = hubspot(base);
			break;
		case "keycloak":
			config = keycloak({ ...base, issuer: record.issuer ?? "" });
			break;
		case "line":
			config = line({ ...base, providerId: record.id });
			break;
		case "microsoft-entra-id":
			config = microsoftEntraId({ ...base, tenantId: record.tenantId ?? "" });
			break;
		case "okta":
			config = okta({ ...base, issuer: record.issuer ?? "" });
			break;
		case "patreon":
			config = patreon(base);
			break;
		case "slack":
			config = slack(base);
			break;
		case "yandex":
			config = yandex(base);
			break;
		case "oidc":
			config = {
				...base,
				providerId: record.id,
				name: record.name,
				discoveryUrl: record.discoveryUrl,
				scopes: record.scopes.length
					? record.scopes
					: ["openid", "email", "profile"],
			};
			break;
		case "oauth2":
			config = {
				...base,
				providerId: record.id,
				name: record.name,
				authorizationUrl: record.authorizationUrl,
				tokenUrl: record.tokenUrl,
				userInfoUrl: record.userInfoUrl,
			};
			break;
	}

	const subjectKey = record.claimsMap?.subject?.trim();
	return {
		...config,
		providerId: record.id,
		name: record.name,
		pkce: record.pkce,
		disableImplicitSignUp: true,
		disableSignUp: true,
		requireEmailVerification: record.requireEmailVerification,
		requireIdTokenVerification:
			Boolean(config.discoveryUrl) && record.requireIdTokenVerification,
		...(subjectKey && {
			accountSubject: ({ profile }: { profile: GenericOAuthUserInfo }) => {
				const raw = profile[subjectKey];
				if (typeof raw === "string" || typeof raw === "number") return raw;
				return String(profile.sub ?? profile.id ?? "");
			},
		}),
		mapProfileToUser: (profile: GenericOAuthUserInfo) =>
			sanitizeOAuthProfile(profile, record.claimsMap),
	};
}

type OAuthProviderRow = {
	id: string;
	name: string;
	kind: string;
	enabled: number;
	validated_at: number | null;
	config_json: string;
	secret_sealed: string | null;
	created_at: number;
	updated_at: number;
};

export type BrokenOAuthProviderRow = {
	id: string;
	kind: "social" | "generic";
	error: string;
};

const VALID_CLAIMS_MAP_KEYS = new Set([
	"name",
	"email",
	"image",
	"emailVerified",
	"subject",
]);

function rowToStoredSafe(
	row: OAuthProviderRow,
):
	| { ok: true; record: StoredGenericOAuthProvider }
	| { ok: false; error: string } {
	if (!(GENERIC_OAUTH_KINDS as readonly string[]).includes(row.kind)) {
		return {
			ok: false,
			error: `Unknown provider kind "${row.kind}" was skipped. Remove or re-save this provider.`,
		};
	}
	let raw: unknown;
	try {
		raw = JSON.parse(row.config_json);
	} catch {
		return {
			ok: false,
			error:
				"Stored provider configuration JSON is damaged and was skipped. Remove or re-save this provider.",
		};
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			ok: false,
			error:
				"Stored provider configuration is invalid and was skipped. Remove or re-save this provider.",
		};
	}
	const cfg = raw as Record<string, unknown>;
	if (typeof cfg.clientId !== "string" || !cfg.clientId.trim()) {
		return {
			ok: false,
			error:
				"Stored provider configuration is missing a valid clientId and was skipped.",
		};
	}
	let claimsMap: ClaimsMapping | undefined;
	if (cfg.claimsMap !== undefined && cfg.claimsMap !== null) {
		if (typeof cfg.claimsMap !== "object" || Array.isArray(cfg.claimsMap)) {
			return {
				ok: false,
				error:
					"Stored provider claimsMap is invalid and was skipped. Remove or re-save this provider.",
			};
		}
		const cleaned: ClaimsMapping = {};
		for (const [k, v] of Object.entries(
			cfg.claimsMap as Record<string, unknown>,
		)) {
			if (v === undefined) continue;
			if (!VALID_CLAIMS_MAP_KEYS.has(k) || typeof v !== "string" || !v.trim()) {
				return {
					ok: false,
					error: `Stored provider claimsMap field "${k}" is invalid and was skipped. Remove or re-save this provider.`,
				};
			}
			cleaned[k as keyof ClaimsMapping] = v.trim();
		}
		claimsMap = cleaned;
	}
	if (
		cfg.scopes !== undefined &&
		(!Array.isArray(cfg.scopes) ||
			cfg.scopes.some((item) => typeof item !== "string"))
	) {
		return {
			ok: false,
			error:
				"Stored provider scopes are invalid and was skipped. Remove or re-save this provider.",
		};
	}
	const optStr = (v: unknown) =>
		typeof v === "string" && v.trim() ? v.trim() : undefined;
	return {
		ok: true,
		record: {
			id: row.id,
			name: row.name,
			kind: row.kind as GenericOAuthKind,
			enabled: Boolean(row.enabled),
			validatedAt: row.validated_at,
			hasSecret: Boolean(row.secret_sealed),
			clientId: cfg.clientId.trim(),
			discoveryUrl: optStr(cfg.discoveryUrl),
			authorizationUrl: optStr(cfg.authorizationUrl),
			tokenUrl: optStr(cfg.tokenUrl),
			userInfoUrl: optStr(cfg.userInfoUrl),
			endSessionEndpoint: optStr(cfg.endSessionEndpoint),
			postLogoutRedirectURI: optStr(cfg.postLogoutRedirectURI),
			disableProviderLogout: Boolean(cfg.disableProviderLogout),
			domain: optStr(cfg.domain),
			issuer: optStr(cfg.issuer),
			tenantId: optStr(cfg.tenantId),
			scopes: Array.isArray(cfg.scopes) ? (cfg.scopes as string[]) : [],
			pkce: typeof cfg.pkce === "boolean" ? cfg.pkce : true,
			requireEmailVerification:
				typeof cfg.requireEmailVerification === "boolean"
					? cfg.requireEmailVerification
					: true,
			requireIdTokenVerification:
				typeof cfg.requireIdTokenVerification === "boolean"
					? cfg.requireIdTokenVerification
					: true,
			claimsMap,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		},
	};
}

export function listGenericOAuthProvidersSafe(
	db: Database.Database,
	authOrigin?: string,
	authSecret?: string,
): {
	providers: StoredGenericOAuthProvider[];
	errors: Record<string, string>;
} {
	ensureGenericOAuthTable(db);
	const rows = db
		.prepare(
			"SELECT id, name, kind, enabled, validated_at, config_json, secret_sealed, created_at, updated_at FROM ancharr_oauth_providers WHERE kind <> 'social' ORDER BY created_at ASC",
		)
		.all() as OAuthProviderRow[];
	const providers: StoredGenericOAuthProvider[] = [];
	const errors: Record<string, string> = {};
	for (const row of rows) {
		const parsed = rowToStoredSafe(row);
		if (!parsed.ok) {
			errors[row.id] = parsed.error;
			continue;
		}
		if (authOrigin) {
			const checked = validateGenericOAuthConfig(parsed.record, authOrigin);
			if (!checked.ok) {
				errors[row.id] = checked.error;
				continue;
			}
		}
		let secretPlain: string | undefined;
		if (authSecret && row.secret_sealed) {
			try {
				secretPlain = openProviderSecret(row.secret_sealed, row.id, authSecret);
			} catch {
				errors[row.id] =
					"Saved client secret could not be decrypted (key changed). Re-enter the secret or remove this provider.";
				continue;
			}
		}
		if (authOrigin) {
			try {
				toBetterAuthGenericOAuthConfig(parsed.record, secretPlain, authOrigin);
			} catch (error) {
				errors[row.id] =
					error instanceof Error
						? error.message
						: "Stored provider configuration is invalid and was skipped.";
				continue;
			}
		}
		providers.push(parsed.record);
	}
	return { providers, errors };
}

export function listGenericOAuthProviders(
	db: Database.Database,
): StoredGenericOAuthProvider[] {
	return listGenericOAuthProvidersSafe(db).providers;
}

export function getGenericOAuthProvider(
	db: Database.Database,
	id: string,
): { record: StoredGenericOAuthProvider; secretSealed: string | null } | null {
	ensureGenericOAuthTable(db);
	const row = db
		.prepare(
			"SELECT id, name, kind, enabled, validated_at, config_json, secret_sealed, created_at, updated_at FROM ancharr_oauth_providers WHERE id = ? AND kind <> 'social'",
		)
		.get(id) as OAuthProviderRow | undefined;
	if (!row) return null;
	const parsed = rowToStoredSafe(row);
	if (!parsed.ok) return null;
	return { record: parsed.record, secretSealed: row.secret_sealed };
}

/** Save or update a Generic OAuth provider in SQLite. Editing resets validated_at and disables until re-validated. */
export function saveGenericOAuthProvider(
	db: Database.Database,
	input: GenericOAuthInput,
	authSecret: string,
	authOrigin: string,
	validatedAt: number | null = null,
): StoredGenericOAuthProvider {
	ensureGenericOAuthTable(db);
	const check = validateGenericOAuthConfig(input, authOrigin);
	if (!check.ok) throw new Error(check.error);

	const existing = getGenericOAuthProvider(db, input.id);
	const existingRowPresent = Boolean(
		db
			.prepare(
				"SELECT 1 FROM ancharr_oauth_providers WHERE id = ? AND kind <> 'social'",
			)
			.get(input.id),
	);
	if (existing?.secretSealed && !input.clientSecret) {
		const endpointChanged =
			existing.record.kind !== input.kind ||
			(existing.record.discoveryUrl ?? "") !== (input.discoveryUrl ?? "") ||
			(existing.record.authorizationUrl ?? "") !==
				(input.authorizationUrl ?? "") ||
			(existing.record.tokenUrl ?? "") !== (input.tokenUrl ?? "") ||
			(existing.record.userInfoUrl ?? "") !== (input.userInfoUrl ?? "") ||
			(existing.record.domain ?? "") !== (input.domain ?? "") ||
			(existing.record.issuer ?? "") !== (input.issuer ?? "") ||
			(existing.record.tenantId ?? "") !== (input.tenantId ?? "");
		if (endpointChanged) {
			throw new Error(
				"Re-enter the client secret when changing provider type or endpoints so the saved secret is never sent to a new address.",
			);
		}
	}
	// Dry-build the Better Auth config BEFORE writing to SQLite so a refused save writes nothing.
	const previewRecord: StoredGenericOAuthProvider = {
		id: input.id,
		name: input.name,
		kind: input.kind,
		enabled: false,
		validatedAt,
		hasSecret: Boolean(input.clientSecret || existing?.secretSealed),
		clientId: input.clientId,
		discoveryUrl: input.discoveryUrl,
		authorizationUrl: input.authorizationUrl,
		tokenUrl: input.tokenUrl,
		userInfoUrl: input.userInfoUrl,
		endSessionEndpoint: input.endSessionEndpoint,
		postLogoutRedirectURI: input.postLogoutRedirectURI,
		disableProviderLogout: input.disableProviderLogout,
		domain: input.domain,
		issuer: input.issuer,
		tenantId: input.tenantId,
		scopes: input.scopes,
		pkce: input.pkce,
		requireEmailVerification: input.requireEmailVerification,
		requireIdTokenVerification: input.requireIdTokenVerification,
		claimsMap: input.claimsMap,
		createdAt: 0,
		updatedAt: 0,
	};
	toBetterAuthGenericOAuthConfig(
		previewRecord,
		input.clientSecret || undefined,
		authOrigin,
	);
	const secretSealed = input.clientSecret
		? sealProviderSecret(input.clientSecret, input.id, authSecret)
		: (existing?.secretSealed ?? null);

	const { id, name, kind, clientSecret: _discard, ...rest } = input;
	const now = Math.floor(Date.now() / 1000);
	const configJson = JSON.stringify(rest);

	if (existingRowPresent) {
		db.prepare(
			`UPDATE ancharr_oauth_providers
			 SET name = ?, kind = ?, enabled = 0, validated_at = ?, config_json = ?, secret_sealed = ?, updated_at = ?
			 WHERE id = ?`,
		).run(name, kind, validatedAt, configJson, secretSealed, now, id);
	} else {
		db.prepare(
			`INSERT INTO ancharr_oauth_providers
			 (id, name, kind, enabled, validated_at, config_json, secret_sealed, created_at, updated_at)
			 VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`,
		).run(id, name, kind, validatedAt, configJson, secretSealed, now, now);
	}
	const saved = getGenericOAuthProvider(db, id);
	if (!saved) throw new Error("Could not load saved OAuth provider");
	return saved.record;
}

export function markGenericOAuthValidated(
	db: Database.Database,
	id: string,
	timestamp = Math.floor(Date.now() / 1000),
): StoredGenericOAuthProvider {
	ensureGenericOAuthTable(db);
	const res = db
		.prepare(
			"UPDATE ancharr_oauth_providers SET validated_at = ?, updated_at = ? WHERE id = ? AND kind <> 'social'",
		)
		.run(timestamp, timestamp, id);
	if (res.changes === 0) throw new Error("OAuth provider not found");
	const loaded = getGenericOAuthProvider(db, id);
	if (!loaded) throw new Error("OAuth provider not found");
	return loaded.record;
}

/** Enable or disable a Generic OAuth provider. Enabling fails closed unless validated_at is set and config is valid. */
export function setGenericOAuthEnabled(
	db: Database.Database,
	id: string,
	enabled: boolean,
	authOrigin?: string,
	authSecret?: string,
): StoredGenericOAuthProvider {
	ensureGenericOAuthTable(db);
	const found = getGenericOAuthProvider(db, id);
	if (!found) throw new Error("OAuth provider not found");
	if (enabled) {
		let fallbackOrigin = "http://localhost";
		if (!authOrigin && found.record.postLogoutRedirectURI) {
			try {
				fallbackOrigin = new URL(found.record.postLogoutRedirectURI).origin;
			} catch {
				// Invalid postLogoutRedirectURI will be rejected by validateGenericOAuthConfig below.
			}
		}
		const effectiveOrigin = authOrigin ?? fallbackOrigin;
		const checked = validateGenericOAuthConfig(found.record, effectiveOrigin);
		if (!checked.ok) {
			throw new Error(checked.error);
		}
		if (!found.record.validatedAt) {
			throw new Error("Validate this provider before enabling it for sign-in.");
		}
		let clientSecret: string | undefined;
		if (found.secretSealed && authSecret) {
			try {
				clientSecret = openProviderSecret(found.secretSealed, id, authSecret);
			} catch {
				throw new Error(
					"Saved client secret could not be decrypted (key changed). Re-enter the secret or remove this provider.",
				);
			}
		}
		// Dry-build the Better Auth config so damaged/incomplete rows can never be toggled on.
		toBetterAuthGenericOAuthConfig(found.record, clientSecret, effectiveOrigin);
	}
	const now = Math.floor(Date.now() / 1000);
	db.prepare(
		"UPDATE ancharr_oauth_providers SET enabled = ?, updated_at = ? WHERE id = ? AND kind <> 'social'",
	).run(enabled ? 1 : 0, now, id);
	const updated = getGenericOAuthProvider(db, id);
	if (!updated) throw new Error("OAuth provider not found");
	return updated.record;
}

export function deleteGenericOAuthProvider(
	db: Database.Database,
	id: string,
): boolean {
	ensureGenericOAuthTable(db);
	return (
		db
			.prepare(
				"DELETE FROM ancharr_oauth_providers WHERE id = ? AND kind <> 'social'",
			)
			.run(id).changes > 0
	);
}

// ---------------------------------------------------------------------------
// Dynamic Built-in Social Providers (Admin Panel SQLite CRUD, kind = 'social')
// ---------------------------------------------------------------------------

export const builtInSocialInputSchema = z.strictObject({
	id: z
		.string()
		.trim()
		.refine(
			(val): val is BuiltInSocialProviderId =>
				BUILTIN_SOCIAL_PROVIDER_IDS.has(val),
			"Unknown built-in social provider",
		),
	fields: z.record(z.string(), z.string().trim().max(512)).default({}),
	clientSecret: z.string().trim().max(512).optional(),
	enabled: z.boolean().default(true),
});

export type BuiltInSocialInput = z.infer<typeof builtInSocialInputSchema>;

function findBuiltInSpec(id: string): BuiltInSocialProviderSpec | undefined {
	return BUILTIN_SOCIAL_PROVIDERS.find((spec) => spec.id === id);
}

export function saveBuiltInSocialProvider(
	db: Database.Database,
	input: BuiltInSocialInput,
	authSecret: string,
	authOrigin: string,
): BuiltInProviderStatus {
	const spec = findBuiltInSpec(input.id);
	if (!spec) throw new Error(`Unknown built-in social provider "${input.id}"`);
	const existing = db
		.prepare(
			"SELECT config_json, secret_sealed FROM ancharr_oauth_providers WHERE id = ? AND kind = 'social'",
		)
		.get(spec.id) as
		| { config_json: string; secret_sealed: string | null }
		| undefined;

	const allowed = new Set([...spec.requiredFields, ...spec.optionalFields]);
	const storedFields: Record<string, string> = {};
	for (const [k, v] of Object.entries(input.fields)) {
		if (k === "clientSecret" || !allowed.has(k)) continue;
		if (v.trim()) storedFields[k] = v.trim();
	}

	let secretPlain: string | undefined;
	let secretSealed: string | null = null;
	if (input.clientSecret?.trim()) {
		secretPlain = input.clientSecret.trim();
		secretSealed = sealProviderSecret(secretPlain, spec.id, authSecret);
	} else if (existing?.secret_sealed) {
		let prevFields: Record<string, string> = {};
		try {
			const parsed = JSON.parse(existing.config_json) as {
				fields?: Record<string, string>;
			};
			if (parsed.fields && typeof parsed.fields === "object") {
				prevFields = parsed.fields;
			}
		} catch {
			prevFields = {};
		}
		const endpointFields = [
			"issuer",
			"authority",
			"loginUrl",
			"domain",
			"tenantId",
			"region",
			"userPoolId",
		];
		const endpointChanged = endpointFields.some(
			(field) => (prevFields[field] ?? "") !== (storedFields[field] ?? ""),
		);
		if (endpointChanged) {
			throw new Error(
				"Re-enter the client secret when changing provider endpoints so the saved secret is never sent to a new address.",
			);
		}
		try {
			secretPlain = openProviderSecret(
				existing.secret_sealed,
				spec.id,
				authSecret,
			);
			secretSealed = existing.secret_sealed;
		} catch {
			throw new Error(
				"Existing client secret could not be decrypted. Enter a new client secret to update this provider.",
			);
		}
	}

	const rawForValidation: Record<string, string> = {
		...storedFields,
		...(secretPlain ? { clientSecret: secretPlain } : {}),
	};
	const checked = validateBuiltInProviderConfig(
		spec,
		rawForValidation,
		authOrigin,
	);
	if (!checked.ok) throw new Error(checked.error);

	const now = Math.floor(Date.now() / 1000);
	const configJson = JSON.stringify({ fields: storedFields });
	if (existing) {
		db.prepare(
			`UPDATE ancharr_oauth_providers
			 SET name = ?, enabled = ?, validated_at = ?, config_json = ?, secret_sealed = ?, updated_at = ?
			 WHERE id = ? AND kind = 'social'`,
		).run(
			spec.name,
			input.enabled ? 1 : 0,
			now,
			configJson,
			secretSealed,
			now,
			spec.id,
		);
	} else {
		db.prepare(
			`INSERT INTO ancharr_oauth_providers
			 (id, name, kind, enabled, validated_at, config_json, secret_sealed, created_at, updated_at)
			 VALUES (?, ?, 'social', ?, ?, ?, ?, ?, ?)`,
		).run(
			spec.id,
			spec.name,
			input.enabled ? 1 : 0,
			now,
			configJson,
			secretSealed,
			now,
			now,
		);
	}

	return {
		id: spec.id,
		name: spec.name,
		enabled: input.enabled,
		configured: true,
		source: "admin",
		hasSecret: Boolean(secretSealed),
		fields: storedFields,
		requiredFields: spec.requiredFields,
		optionalFields: spec.optionalFields,
		callbackUrl: `${authOrigin}/api/auth/callback/${spec.id}`,
		supportsVerifiedEmail: spec.supportsVerifiedEmail,
	};
}

export function setBuiltInSocialEnabled(
	db: Database.Database,
	id: string,
	enabled: boolean,
): boolean {
	const now = Math.floor(Date.now() / 1000);
	return (
		db
			.prepare(
				"UPDATE ancharr_oauth_providers SET enabled = ?, updated_at = ? WHERE id = ? AND kind = 'social'",
			)
			.run(enabled ? 1 : 0, now, id).changes > 0
	);
}

export function deleteBuiltInSocialProvider(
	db: Database.Database,
	id: string,
): boolean {
	return (
		db
			.prepare(
				"DELETE FROM ancharr_oauth_providers WHERE id = ? AND kind = 'social'",
			)
			.run(id).changes > 0
	);
}

export type DynamicSocialLoadResult = {
	socialProviders: Record<string, Record<string, unknown>>;
	enabledProviders: PublicOAuthProvider[];
	adminRecords: Map<
		string,
		{
			enabled: boolean;
			hasSecret: boolean;
			fields: Record<string, string>;
			error?: string;
		}
	>;
	decryptionErrors: Record<string, string>;
};

/**
 * Load admin-configured built-in social providers from SQLite without crashing if a stored
 * secret can no longer be decrypted after a key rotation.
 */
export function loadDynamicBuiltInSocialProviders(
	db: Database.Database,
	authSecret: string,
	authOrigin: string,
): DynamicSocialLoadResult {
	const socialProviders: Record<string, Record<string, unknown>> = {};
	const enabledProviders: PublicOAuthProvider[] = [];
	const adminRecords: DynamicSocialLoadResult["adminRecords"] = new Map();
	const decryptionErrors: Record<string, string> = {};

	const tablePresent = db
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ancharr_oauth_providers' LIMIT 1",
		)
		.get();
	if (!tablePresent) {
		return {
			socialProviders,
			enabledProviders,
			adminRecords,
			decryptionErrors,
		};
	}

	const rows = db
		.prepare(
			"SELECT id, name, kind, enabled, validated_at, config_json, secret_sealed, created_at, updated_at FROM ancharr_oauth_providers WHERE kind = 'social' ORDER BY id ASC",
		)
		.all() as OAuthProviderRow[];

	for (const row of rows) {
		const spec = findBuiltInSpec(row.id);
		if (!spec) {
			decryptionErrors[row.id] =
				`Unknown built-in social provider "${row.id}" was skipped. Remove it in Admin settings.`;
			continue;
		}
		const fields: Record<string, string> = {};
		let fieldDamageError: string | undefined;
		try {
			const parsed = JSON.parse(row.config_json) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				fieldDamageError =
					"Stored provider configuration is invalid and was skipped. Remove or re-save this provider.";
			} else {
				const rawFields = (parsed as { fields?: unknown }).fields;
				if (rawFields !== undefined) {
					if (
						!rawFields ||
						typeof rawFields !== "object" ||
						Array.isArray(rawFields)
					) {
						fieldDamageError =
							"Stored provider fields are invalid and were skipped. Remove or re-save this provider.";
					} else {
						for (const [k, v] of Object.entries(
							rawFields as Record<string, unknown>,
						)) {
							if (typeof v !== "string") {
								fieldDamageError = `Stored field "${k}" is not a string and was skipped. Remove or re-save this provider.`;
								break;
							}
							fields[k] = v;
						}
					}
				}
			}
		} catch {
			fieldDamageError =
				"Stored provider configuration JSON is damaged and was skipped. Remove or re-save this provider.";
		}
		if (fieldDamageError) {
			decryptionErrors[spec.id] = fieldDamageError;
			adminRecords.set(spec.id, {
				enabled: false,
				hasSecret: Boolean(row.secret_sealed),
				fields: {},
				error: fieldDamageError,
			});
			continue;
		}

		let secretPlain: string | undefined;
		if (row.secret_sealed) {
			try {
				secretPlain = openProviderSecret(
					row.secret_sealed,
					spec.id,
					authSecret,
				);
			} catch {
				const err =
					"Saved client secret could not be decrypted (key changed). Re-enter the secret in Admin settings.";
				decryptionErrors[spec.id] = err;
				adminRecords.set(spec.id, {
					enabled: false,
					hasSecret: true,
					fields,
					error: err,
				});
				continue;
			}
		}

		const raw: Record<string, string> = {
			...fields,
			...(secretPlain ? { clientSecret: secretPlain } : {}),
		};
		let checked: ReturnType<typeof validateBuiltInProviderConfig>;
		try {
			checked = validateBuiltInProviderConfig(spec, raw, authOrigin);
		} catch (error) {
			checked = {
				ok: false,
				error:
					error instanceof Error
						? error.message
						: "Stored provider configuration is invalid",
			};
		}
		if (!checked.ok) {
			decryptionErrors[spec.id] = checked.error;
			adminRecords.set(spec.id, {
				enabled: false,
				hasSecret: Boolean(row.secret_sealed),
				fields,
				error: checked.error,
			});
			continue;
		}

		const enabled = Boolean(row.enabled);
		adminRecords.set(spec.id, {
			enabled,
			hasSecret: Boolean(row.secret_sealed),
			fields,
		});
		if (enabled) {
			socialProviders[spec.id] = checked.config;
			enabledProviders.push({
				id: spec.id,
				name: spec.name,
				kind: "social",
			});
		}
	}

	return { socialProviders, enabledProviders, adminRecords, decryptionErrors };
}

export function computeGenericProviderFingerprint(
	record: StoredGenericOAuthProvider,
	secret: string | undefined,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				id: record.id,
				name: record.name,
				kind: record.kind,
				clientId: record.clientId,
				discoveryUrl: record.discoveryUrl ?? "",
				authorizationUrl: record.authorizationUrl ?? "",
				tokenUrl: record.tokenUrl ?? "",
				userInfoUrl: record.userInfoUrl ?? "",
				endSessionEndpoint: record.endSessionEndpoint ?? "",
				postLogoutRedirectURI: record.postLogoutRedirectURI ?? "",
				disableProviderLogout: record.disableProviderLogout,
				domain: record.domain ?? "",
				issuer: record.issuer ?? "",
				tenantId: record.tenantId ?? "",
				scopes: record.scopes,
				pkce: record.pkce,
				requireEmailVerification: record.requireEmailVerification,
				requireIdTokenVerification: record.requireIdTokenVerification,
				claimsMap: record.claimsMap ?? null,
				secret: secret ?? "",
			}),
		)
		.digest("hex");
}

/**
 * Load all enabled & validated Generic OAuth providers from SQLite and optional env JSON.
 * Any row that is damaged, missing required fields, or whose secret cannot be decrypted is
 * skipped and reported in `decryptionErrors` without affecting other providers or startup.
 */
export function loadEnabledGenericOAuthConfigs(
	db: Database.Database,
	authSecret: string,
	authOrigin: string,
	env: NodeJS.ProcessEnv = process.env,
): {
	configs: GenericOAuthConfig[];
	publicProviders: PublicOAuthProvider[];
	fingerprints: Map<string, string>;
	decryptionErrors: Record<string, string>;
} {
	ensureGenericOAuthTable(db);
	const configs: GenericOAuthConfig[] = [];
	const publicProviders: PublicOAuthProvider[] = [];
	const fingerprints = new Map<string, string>();
	const decryptionErrors: Record<string, string> = {};
	const seen = new Set<string>();

	const listed = listGenericOAuthProvidersSafe(db);
	Object.assign(decryptionErrors, listed.errors);
	for (const provider of listed.providers) {
		if (!provider.enabled || !provider.validatedAt) continue;
		const validated = validateGenericOAuthConfig(provider, authOrigin);
		if (!validated.ok) {
			decryptionErrors[provider.id] = validated.error;
			continue;
		}
		const loaded = getGenericOAuthProvider(db, provider.id);
		let secret: string | undefined;
		if (loaded?.secretSealed) {
			try {
				secret = openProviderSecret(
					loaded.secretSealed,
					provider.id,
					authSecret,
				);
			} catch {
				decryptionErrors[provider.id] =
					"Saved client secret could not be decrypted (key changed). Re-enter the secret and re-validate this provider.";
				continue;
			}
		}
		try {
			configs.push(
				toBetterAuthGenericOAuthConfig(provider, secret, authOrigin),
			);
			publicProviders.push({
				id: provider.id,
				name: provider.name,
				kind: provider.kind,
			});
			fingerprints.set(
				provider.id,
				computeGenericProviderFingerprint(provider, secret),
			);
			seen.add(provider.id);
		} catch (error) {
			decryptionErrors[provider.id] =
				error instanceof Error
					? `Stored provider configuration is invalid: ${error.message}`
					: "Stored provider configuration is invalid";
		}
	}

	// Optional declarative env array for automated / containerized provisioning.
	const rawEnvJson = env.ANCHARR_GENERIC_OAUTH_PROVIDERS?.trim();
	if (rawEnvJson) {
		try {
			const entries = z
				.array(genericOAuthInputSchema)
				.parse(JSON.parse(rawEnvJson));
			for (const entry of entries) {
				if (seen.has(entry.id)) continue;
				const checked = validateGenericOAuthConfig(entry, authOrigin);
				if (!checked.ok) {
					decryptionErrors[entry.id] = checked.error;
					continue;
				}
				const stored: StoredGenericOAuthProvider = {
					...entry,
					enabled: true,
					validatedAt: Math.floor(Date.now() / 1000),
					hasSecret: Boolean(entry.clientSecret),
					createdAt: 0,
					updatedAt: 0,
				};
				try {
					configs.push(
						toBetterAuthGenericOAuthConfig(
							stored,
							entry.clientSecret,
							authOrigin,
						),
					);
					publicProviders.push({
						id: entry.id,
						name: entry.name,
						kind: entry.kind,
					});
					fingerprints.set(
						entry.id,
						computeGenericProviderFingerprint(stored, entry.clientSecret),
					);
					seen.add(entry.id);
				} catch (error) {
					decryptionErrors[entry.id] =
						error instanceof Error
							? error.message
							: "Invalid env OAuth provider";
				}
			}
		} catch (error) {
			decryptionErrors._env =
				error instanceof Error
					? `Invalid ANCHARR_GENERIC_OAUTH_PROVIDERS: ${error.message}`
					: "Invalid ANCHARR_GENERIC_OAUTH_PROVIDERS JSON";
		}
	}

	return { configs, publicProviders, fingerprints, decryptionErrors };
}

/**
 * Inspect all rows in `ancharr_oauth_providers` and return any damaged/invalid rows so the
 * Admin UI can render an explicit Remove button for each one without requiring SQL access.
 */
export function listBrokenOAuthProviderRows(
	db: Database.Database,
	authSecret: string,
	authOrigin: string,
): BrokenOAuthProviderRow[] {
	const tablePresent = db
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ancharr_oauth_providers' LIMIT 1",
		)
		.get();
	if (!tablePresent) return [];

	const broken: BrokenOAuthProviderRow[] = [];
	const socialLoaded = loadDynamicBuiltInSocialProviders(
		db,
		authSecret,
		authOrigin,
	);
	for (const [id, error] of Object.entries(socialLoaded.decryptionErrors)) {
		broken.push({ id, kind: "social", error });
	}

	const genericListed = listGenericOAuthProvidersSafe(
		db,
		authOrigin,
		authSecret,
	);
	for (const [id, error] of Object.entries(genericListed.errors)) {
		broken.push({ id, kind: "generic", error });
	}
	return broken;
}

/**
 * Return every OAuth provider ID that is saved and enabled (in SQLite or env), regardless of
 * whether an external IdP's discovery endpoint is currently reachable. Used to prevent an admin
 * from disabling/deleting an administrator's sole sign-in method during a transient IdP outage.
 */
export function listConfiguredEnabledOAuthProviderIds(
	db: Database.Database,
	authSecret: string,
	authOrigin: string,
	envBuiltInEnabledIds: Iterable<string>,
	env: NodeJS.ProcessEnv = process.env,
): Set<string> {
	const ids = new Set<string>(envBuiltInEnabledIds);
	const social = loadDynamicBuiltInSocialProviders(db, authSecret, authOrigin);
	for (const [id, rec] of social.adminRecords) {
		if (rec.enabled && !rec.error) ids.add(id);
		else if (!rec.enabled) ids.delete(id);
	}
	const generic = loadEnabledGenericOAuthConfigs(
		db,
		authSecret,
		authOrigin,
		env,
	);
	for (const pub of generic.publicProviders) {
		ids.add(pub.id);
	}
	return ids;
}

// ---------------------------------------------------------------------------
// T088: One Tap and OAuth Proxy policies
// ---------------------------------------------------------------------------

export type OneTapRuntimeConfig = {
	enabled: true;
	clientId: string;
};

export function readOneTapConfig(
	env: NodeJS.ProcessEnv = process.env,
): OneTapRuntimeConfig | null {
	if (env.ANCHARR_ONE_TAP_AUTH !== "true") return null;
	const clientId =
		env.ANCHARR_ONE_TAP_CLIENT_ID?.trim() ||
		env.ANCHARR_OAUTH_GOOGLE_CLIENT_ID?.trim();
	if (!clientId) {
		throw new Error(
			"ANCHARR_ONE_TAP_AUTH=true requires ANCHARR_ONE_TAP_CLIENT_ID or ANCHARR_OAUTH_GOOGLE_CLIENT_ID",
		);
	}
	return { enabled: true, clientId };
}

export type OAuthProxyRuntimeConfig = {
	enabled: true;
	secret: string;
	productionURL: string;
	currentURL?: string;
	maxAge: number;
};

/**
 * OAuth Proxy requires a dedicated secret (>= 32 chars) strictly distinct from BETTER_AUTH_SECRET
 * so preview/staging deployments never share the primary auth signing key.
 */
export function readOAuthProxyConfig(
	env: NodeJS.ProcessEnv,
	mainAuthSecret: string,
	authOrigin: string,
): OAuthProxyRuntimeConfig | null {
	if (env.ANCHARR_OAUTH_PROXY_AUTH !== "true") return null;
	const secret = env.ANCHARR_OAUTH_PROXY_SECRET?.trim() ?? "";
	if (secret.length < 32) {
		throw new Error(
			"ANCHARR_OAUTH_PROXY_AUTH=true requires a dedicated ANCHARR_OAUTH_PROXY_SECRET of at least 32 characters",
		);
	}
	if (secret === mainAuthSecret) {
		throw new Error(
			"ANCHARR_OAUTH_PROXY_SECRET must be distinct from BETTER_AUTH_SECRET",
		);
	}
	const productionURL = validateSafeOAuthUrl(
		env.ANCHARR_OAUTH_PROXY_PRODUCTION_URL?.trim() || authOrigin,
		"ANCHARR_OAUTH_PROXY_PRODUCTION_URL",
	).origin;
	const currentURL = env.ANCHARR_OAUTH_PROXY_CURRENT_URL?.trim()
		? validateSafeOAuthUrl(
				env.ANCHARR_OAUTH_PROXY_CURRENT_URL.trim(),
				"ANCHARR_OAUTH_PROXY_CURRENT_URL",
			).origin
		: undefined;
	const rawMaxAge = env.ANCHARR_OAUTH_PROXY_MAX_AGE?.trim();
	const maxAge = rawMaxAge ? Number(rawMaxAge) : 60;
	if (!Number.isInteger(maxAge) || maxAge < 15 || maxAge > 300) {
		throw new Error(
			"ANCHARR_OAUTH_PROXY_MAX_AGE must be an integer between 15 and 300 seconds",
		);
	}
	return { enabled: true, secret, productionURL, currentURL, maxAge };
}

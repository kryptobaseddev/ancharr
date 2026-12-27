import {
	CheckCircle2,
	Globe,
	KeyRound,
	Plus,
	RefreshCw,
	Save,
	Settings2,
	ShieldAlert,
	SlidersHorizontal,
	Trash2,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { clearPrivateOfflineSnapshot } from "#/lib/offline-snapshot";
import { assertOnlineForWrite, useOnlineStatus } from "#/lib/offline-status";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type BuiltInStatus = {
	id: string;
	name: string;
	enabled: boolean;
	configured?: boolean;
	source?: "env" | "admin";
	hasSecret?: boolean;
	fields?: Record<string, string>;
	requiredFields?: string[];
	optionalFields?: string[];
	callbackUrl: string;
	supportsVerifiedEmail: boolean;
	error?: string;
};

type GenericProvider = {
	id: string;
	name: string;
	kind: string;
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
};

type PublicAdminAuthSettings = {
	usernameEnabled: boolean;
	anonymousEnabled: boolean;
	magicLinkEnabled: boolean;
	emailOtpEnabled: boolean;
	phoneEnabled: boolean;
	multiSessionEnabled: boolean;
	impersonationEnabled: boolean;
	oneTapEnabled: boolean;
	oneTapClientId: string;
	hibpMode: "disabled" | "allow-offline" | "required";
	emailWebhookUrl: string;
	emailFrom: string;
	hasEmailWebhookToken: boolean;
	smsWebhookUrl: string;
	smsFrom: string;
	hasSmsWebhookToken: boolean;
	webhookWarning?: string;
	secretsDecryptionError?: string;
};

type BrokenProviderRow = {
	id: string;
	kind: "social" | "generic";
	error: string;
};

type OAuthAdminSnapshot = {
	builtInProviders: BuiltInStatus[];
	providerErrors?: Record<string, string>;
	brokenProviders?: BrokenProviderRow[];
	authSettings?: PublicAdminAuthSettings;
	genericKinds: string[];
	genericProviders: GenericProvider[];
	oneTap: { enabled: boolean; clientId?: string };
	oauthProxy: { enabled: boolean; productionURL?: string; maxAge?: number };
	sessionPolicy: {
		expiresIn: number;
		updateAge: number;
		freshAge: number;
		rateLimitStorage: "memory" | "database";
	};
};

const KIND_LABELS: Record<string, string> = {
	oidc: "Custom OpenID Connect (Discovery)",
	oauth2: "Custom OAuth 2.0",
	auth0: "Auth0",
	gumroad: "Gumroad",
	hubspot: "HubSpot",
	keycloak: "Keycloak",
	line: "LINE",
	"microsoft-entra-id": "Microsoft Entra ID",
	okta: "Okta",
	patreon: "Patreon",
	slack: "Slack",
	yandex: "Yandex",
};

const FIELD_LABELS: Record<string, string> = {
	clientId: "Client ID",
	clientKey: "Client Key",
	domain: "Cognito Domain",
	region: "AWS Region",
	userPoolId: "User Pool ID",
	tenantId: "Tenant ID",
	authority: "Authority URL",
	issuer: "Issuer URL",
	environment: "Environment",
	loginUrl: "Login URL",
	appBundleIdentifier: "App Bundle ID",
	audience: "Audience",
	hd: "Google Workspace Domain (hd)",
	accessType: "Access Type",
	prompt: "Prompt",
	configId: "Config ID",
	duration: "Duration",
	scheme: "Scheme",
	platformType: "Platform Type",
	lang: "Language",
	pkce: "PKCE (true/false)",
	redirectURI: "Custom Redirect URI (optional)",
};

/**
 * Admin-only plug-and-play authentication & identity provider management:
 * - Live toggles for sign-in methods, HIBP, One Tap, and Email/SMS webhooks (no restart needed)
 * - Plug-and-play configuration for all 36 built-in social providers (secrets encrypted in SQLite)
 * - Create, validate, enable, disable and delete Generic OAuth / OIDC providers without code changes.
 */
export function OAuthAdmin({
	initialData,
}: {
	initialData?: OAuthAdminSnapshot;
} = {}) {
	const [data, setData] = useState<OAuthAdminSnapshot | undefined>(initialData);
	const online = useOnlineStatus();
	const [busyState, setBusy] = useState(false);
	const busy = busyState || !online;
	const [notice, setNotice] = useState("");
	const [warning, setWarning] = useState("");
	const [error, setError] = useState("");
	const [catalogFilter, setCatalogFilter] = useState("");
	const [showAllBuiltIn, setShowAllBuiltIn] = useState(false);

	const [settingsDraft, setSettingsDraft] = useState<{
		usernameEnabled: boolean;
		anonymousEnabled: boolean;
		magicLinkEnabled: boolean;
		emailOtpEnabled: boolean;
		phoneEnabled: boolean;
		multiSessionEnabled: boolean;
		impersonationEnabled: boolean;
		oneTapEnabled: boolean;
		oneTapClientId: string;
		hibpMode: "disabled" | "allow-offline" | "required";
		emailWebhookUrl: string;
		emailFrom: string;
		emailWebhookToken: string;
		clearEmailWebhookToken: boolean;
		smsWebhookUrl: string;
		smsFrom: string;
		smsWebhookToken: string;
		clearSmsWebhookToken: boolean;
	}>({
		usernameEnabled: false,
		anonymousEnabled: false,
		magicLinkEnabled: false,
		emailOtpEnabled: false,
		phoneEnabled: false,
		multiSessionEnabled: false,
		impersonationEnabled: false,
		oneTapEnabled: false,
		oneTapClientId: "",
		hibpMode: "disabled",
		emailWebhookUrl: "",
		emailFrom: "",
		emailWebhookToken: "",
		clearEmailWebhookToken: false,
		smsWebhookUrl: "",
		smsFrom: "",
		smsWebhookToken: "",
		clearSmsWebhookToken: false,
	});

	const [editingSocialId, setEditingSocialId] = useState<string | null>(null);
	const [socialFields, setSocialFields] = useState<Record<string, string>>({});
	const [socialSecret, setSocialSecret] = useState("");
	const [socialEnabled, setSocialEnabled] = useState(true);

	const [draft, setDraft] = useState({
		id: "",
		name: "",
		kind: "oidc",
		clientId: "",
		clientSecret: "",
		discoveryUrl: "",
		authorizationUrl: "",
		tokenUrl: "",
		userInfoUrl: "",
		endSessionEndpoint: "",
		domain: "",
		issuer: "",
		tenantId: "",
		scopes: "openid,email,profile",
		pkce: true,
		requireEmailVerification: true,
		requireIdTokenVerification: true,
		disableProviderLogout: false,
	});

	const load = useCallback(async () => {
		setBusy(true);
		setError("");
		try {
			const response = await fetch("/api/admin/oauth", {
				credentials: "same-origin",
				cache: "no-store",
				redirect: "error",
			});
			if (!response.ok) throw new Error("Could not load OAuth configuration.");
			const body = (await response.json()) as OAuthAdminSnapshot;
			setData(body);
			if (body.authSettings) {
				setSettingsDraft({
					usernameEnabled: body.authSettings.usernameEnabled,
					anonymousEnabled: body.authSettings.anonymousEnabled,
					magicLinkEnabled: body.authSettings.magicLinkEnabled,
					emailOtpEnabled: body.authSettings.emailOtpEnabled,
					phoneEnabled: body.authSettings.phoneEnabled,
					multiSessionEnabled: body.authSettings.multiSessionEnabled,
					impersonationEnabled: body.authSettings.impersonationEnabled,
					oneTapEnabled: body.authSettings.oneTapEnabled,
					oneTapClientId: body.authSettings.oneTapClientId,
					hibpMode: body.authSettings.hibpMode,
					emailWebhookUrl: body.authSettings.emailWebhookUrl,
					emailFrom: body.authSettings.emailFrom,
					emailWebhookToken: "",
					clearEmailWebhookToken: false,
					smsWebhookUrl: body.authSettings.smsWebhookUrl,
					smsFrom: body.authSettings.smsFrom,
					smsWebhookToken: "",
					clearSmsWebhookToken: false,
				});
			}
		} catch (cause) {
			setError(
				cause instanceof Error
					? cause.message
					: "Could not load OAuth configuration.",
			);
		} finally {
			setBusy(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	async function postAction(
		payload: Record<string, unknown>,
		successMessage: string,
	): Promise<{ ok: boolean; body?: Record<string, unknown> }> {
		if (!online) return { ok: false };
		setBusy(true);
		setError("");
		setNotice("");
		setWarning("");
		try {
			assertOnlineForWrite();
			const response = await fetch("/api/admin/oauth", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
				cache: "no-store",
				redirect: "error",
			});
			if (response.status === 401) clearPrivateOfflineSnapshot();
			const body = (await response.json().catch(() => ({}))) as Record<
				string,
				unknown
			>;
			if (!response.ok) {
				setError(
					typeof body.error === "string"
						? body.error
						: "Authentication settings update failed.",
				);
				return { ok: false, body };
			}
			const discovery = body.discovery as
				| { privateAddressWarning?: string }
				| undefined;
			const savedSettings = body.settings as
				| { webhookWarning?: string }
				| undefined;
			if (discovery?.privateAddressWarning) {
				setWarning(discovery.privateAddressWarning);
			} else if (savedSettings?.webhookWarning) {
				setWarning(savedSettings.webhookWarning);
			}
			setNotice(successMessage);
			await load();
			return { ok: true, body };
		} catch {
			setError("Could not reach the hub. Try again.");
			return { ok: false };
		} finally {
			setBusy(false);
		}
	}

	async function saveSettings(event: FormEvent) {
		event.preventDefault();
		const loadedSettings = data?.authSettings;
		if (busy || !loadedSettings) return;
		// Send ONLY changed keys so untouched settings keep following environment variables.
		const patch: Record<string, unknown> = {};
		const booleanFields = [
			"usernameEnabled",
			"anonymousEnabled",
			"magicLinkEnabled",
			"emailOtpEnabled",
			"phoneEnabled",
			"multiSessionEnabled",
			"impersonationEnabled",
			"oneTapEnabled",
		] as const;
		for (const key of booleanFields) {
			if (settingsDraft[key] !== loadedSettings[key]) {
				patch[key] = settingsDraft[key];
			}
		}
		const stringFields = [
			"oneTapClientId",
			"emailWebhookUrl",
			"emailFrom",
			"smsWebhookUrl",
			"smsFrom",
		] as const;
		for (const key of stringFields) {
			const nextVal = settingsDraft[key].trim();
			if (nextVal !== loadedSettings[key]) {
				patch[key] = nextVal;
			}
		}
		if (settingsDraft.hibpMode !== loadedSettings.hibpMode) {
			patch.hibpMode = settingsDraft.hibpMode;
		}
		if (settingsDraft.clearEmailWebhookToken) {
			patch.clearEmailWebhookToken = true;
		} else if (settingsDraft.emailWebhookToken.trim()) {
			patch.emailWebhookToken = settingsDraft.emailWebhookToken.trim();
		}
		if (settingsDraft.clearSmsWebhookToken) {
			patch.clearSmsWebhookToken = true;
		} else if (settingsDraft.smsWebhookToken.trim()) {
			patch.smsWebhookToken = settingsDraft.smsWebhookToken.trim();
		}
		if (Object.keys(patch).length === 0) {
			setNotice("No sign-in settings changed.");
			return;
		}
		await postAction(
			{ action: "save-settings", settings: patch },
			"Saved sign-in settings. Changes are active immediately.",
		);
	}

	function startEditingSocial(provider: BuiltInStatus) {
		setEditingSocialId(provider.id);
		setSocialFields({ ...(provider.fields ?? {}) });
		setSocialSecret("");
		setSocialEnabled(provider.configured ? provider.enabled : true);
	}

	async function saveSocial(event: FormEvent, provider: BuiltInStatus) {
		event.preventDefault();
		if (busy) return;
		const cleaned: Record<string, string> = {};
		for (const [key, value] of Object.entries(socialFields)) {
			if (value.trim()) cleaned[key] = value.trim();
		}
		const payload: Record<string, unknown> = {
			id: provider.id,
			fields: cleaned,
			enabled: socialEnabled,
			...(socialSecret.trim() && { clientSecret: socialSecret.trim() }),
		};
		const result = await postAction(
			{ action: "save-social", provider: payload },
			socialEnabled
				? `Saved and enabled ${provider.name}. Ready for sign-in immediately.`
				: `Saved ${provider.name} (disabled).`,
		);
		if (result.ok) {
			setEditingSocialId(null);
			setSocialSecret("");
		}
	}

	async function saveProvider(event: FormEvent) {
		event.preventDefault();
		if (busy) return;
		const scopes = draft.scopes
			.split(/[\s,]+/)
			.map((s) => s.trim())
			.filter(Boolean);
		const provider: Record<string, unknown> = {
			id: draft.id.trim().toLowerCase(),
			name: draft.name.trim(),
			kind: draft.kind,
			clientId: draft.clientId.trim(),
			...(draft.clientSecret.trim() && {
				clientSecret: draft.clientSecret.trim(),
			}),
			...(draft.discoveryUrl.trim() && {
				discoveryUrl: draft.discoveryUrl.trim(),
			}),
			...(draft.authorizationUrl.trim() && {
				authorizationUrl: draft.authorizationUrl.trim(),
			}),
			...(draft.tokenUrl.trim() && { tokenUrl: draft.tokenUrl.trim() }),
			...(draft.userInfoUrl.trim() && {
				userInfoUrl: draft.userInfoUrl.trim(),
			}),
			...(draft.endSessionEndpoint.trim() && {
				endSessionEndpoint: draft.endSessionEndpoint.trim(),
			}),
			...(draft.domain.trim() && { domain: draft.domain.trim() }),
			...(draft.issuer.trim() && { issuer: draft.issuer.trim() }),
			...(draft.tenantId.trim() && { tenantId: draft.tenantId.trim() }),
			scopes,
			pkce: draft.pkce,
			requireEmailVerification: draft.requireEmailVerification,
			requireIdTokenVerification: draft.requireIdTokenVerification,
			disableProviderLogout: draft.disableProviderLogout,
		};
		const result = await postAction(
			{ action: "save", provider },
			`Saved ${draft.name.trim()}. Validate the provider before enabling it for sign-in.`,
		);
		if (result.ok) {
			setDraft({
				...draft,
				id: "",
				name: "",
				clientId: "",
				clientSecret: "",
				discoveryUrl: "",
				authorizationUrl: "",
				tokenUrl: "",
				userInfoUrl: "",
				endSessionEndpoint: "",
				domain: "",
				issuer: "",
				tenantId: "",
			});
		}
	}

	const builtIn = data?.builtInProviders ?? [];
	const enabledBuiltInCount = builtIn.filter((p) => p.enabled).length;
	const filteredBuiltIn = builtIn.filter((p) => {
		const term = catalogFilter.trim().toLowerCase();
		if (term) {
			return (
				p.name.toLowerCase().includes(term) || p.id.toLowerCase().includes(term)
			);
		}
		return (
			showAllBuiltIn ||
			p.enabled ||
			p.configured ||
			Boolean(p.error) ||
			editingSocialId === p.id
		);
	});

	const loaded = Boolean(data?.authSettings);
	const brokenProviders = data?.brokenProviders ?? [];
	const brokenIds = new Set(brokenProviders.map((row) => row.id));
	const providerErrors = Object.entries(data?.providerErrors ?? {}).filter(
		([id]) => !brokenIds.has(id),
	);

	return (
		<section aria-labelledby="oauth-admin-title" className="min-w-0 space-y-6">
			<OfflineReadOnlyNotice message="Authentication and OAuth provider changes are disabled while offline." />
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div className="min-w-0">
					<h2 id="oauth-admin-title" className="text-lg font-semibold">
						Sign-in methods &amp; identity providers
					</h2>
					<p className="text-sm text-muted-foreground">
						Plug in providers and toggle sign-in methods live — secrets are
						encrypted in SQLite and changes apply without restarting. Closed
						enrollment stays enforced.
					</p>
				</div>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={busy}
					onClick={() => void load()}
				>
					<RefreshCw aria-hidden className="size-4" /> Refresh
				</Button>
			</header>

			{notice && (
				<output aria-live="polite" className="auth-success block">
					{notice}
				</output>
			)}
			{(warning || data?.authSettings?.webhookWarning) && (
				<output className="block rounded-md border border-(--ancharr-warning) bg-accent/40 p-3 text-sm">
					{warning || data?.authSettings?.webhookWarning}
				</output>
			)}
			{data?.authSettings?.secretsDecryptionError && (
				<p className="auth-error" role="alert">
					{data.authSettings.secretsDecryptionError}
				</p>
			)}
			{brokenProviders.length > 0 && (
				<div className="auth-error space-y-2" role="alert">
					<p className="font-medium">
						Damaged identity provider rows were skipped:
					</p>
					<ul className="divide-y rounded-md border border-destructive/30 bg-background/60">
						{brokenProviders.map((row) => (
							<li
								key={`${row.kind}:${row.id}`}
								className="flex flex-wrap items-center justify-between gap-2 p-2 text-xs"
							>
								<span className="min-w-0 flex-1 break-words">
									<code>{row.id}</code>: {row.error}
								</span>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={busy}
									aria-label={`Remove broken provider ${row.id}`}
									onClick={() => {
										if (
											!window.confirm(
												`Remove damaged provider row "${row.id}"?`,
											)
										)
											return;
										void postAction(
											{
												action:
													row.kind === "social" ? "delete-social" : "delete",
												id: row.id,
											},
											`Removed damaged provider ${row.id}.`,
										);
									}}
								>
									<Trash2 aria-hidden className="size-3.5" /> Remove
								</Button>
							</li>
						))}
					</ul>
				</div>
			)}
			{providerErrors.length > 0 && (
				<div className="auth-error space-y-1" role="alert">
					<p className="font-medium">
						Some saved identity providers could not be loaded:
					</p>
					<ul className="list-disc pl-5 text-xs">
						{providerErrors.map(([id, message]) => (
							<li key={id} className="break-words">
								<code>{id}</code>: {message}
							</li>
						))}
					</ul>
				</div>
			)}
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}

			<form
				onSubmit={saveSettings}
				className="min-w-0 space-y-4 rounded-lg border p-4"
			>
				<div className="min-w-0">
					<h3 className="font-medium">
						<SlidersHorizontal aria-hidden className="mr-1.5 inline size-4" />
						Sign-in methods, security &amp; delivery webhooks
					</h3>
					<p className="text-xs text-muted-foreground">
						All optional methods start off. Changes require a fresh admin
						session and take effect immediately.
					</p>
				</div>

				<div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
					<label className="flex min-w-0 items-start gap-2 rounded-md border p-3">
						<input
							type="checkbox"
							className="mt-0.5 shrink-0"
							checked={settingsDraft.usernameEnabled}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									usernameEnabled: event.target.checked,
								})
							}
						/>
						<span className="min-w-0">
							<strong className="block">Username sign-in</strong>
							<span className="text-xs text-muted-foreground">
								Allow immutable usernames alongside email.
							</span>
						</span>
					</label>
					<label className="flex min-w-0 items-start gap-2 rounded-md border p-3">
						<input
							type="checkbox"
							className="mt-0.5 shrink-0"
							checked={settingsDraft.anonymousEnabled}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									anonymousEnabled: event.target.checked,
								})
							}
						/>
						<span className="min-w-0">
							<strong className="block">Guest preview (sample-only)</strong>
							<span className="text-xs text-muted-foreground">
								Anonymous sessions see sample data only.
							</span>
						</span>
					</label>
					<label className="flex min-w-0 items-start gap-2 rounded-md border p-3">
						<input
							type="checkbox"
							className="mt-0.5 shrink-0"
							checked={settingsDraft.magicLinkEnabled}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									magicLinkEnabled: event.target.checked,
								})
							}
						/>
						<span className="min-w-0">
							<strong className="block">Email magic links</strong>
							<span className="text-xs text-muted-foreground">
								{settingsDraft.emailWebhookUrl.trim()
									? "Uses the configured email webhook. Each person must first confirm their address under Account."
									: "Requires an email webhook URL below."}
							</span>
						</span>
					</label>
					<label className="flex min-w-0 items-start gap-2 rounded-md border p-3">
						<input
							type="checkbox"
							className="mt-0.5 shrink-0"
							checked={settingsDraft.emailOtpEnabled}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									emailOtpEnabled: event.target.checked,
								})
							}
						/>
						<span className="min-w-0">
							<strong className="block">Email one-time codes</strong>
							<span className="text-xs text-muted-foreground">
								{settingsDraft.emailWebhookUrl.trim()
									? "A code that works for 5 minutes. Each person must first confirm their address under Account."
									: "Requires an email webhook URL below."}
							</span>
						</span>
					</label>
					<label className="flex min-w-0 items-start gap-2 rounded-md border p-3">
						<input
							type="checkbox"
							className="mt-0.5 shrink-0"
							checked={settingsDraft.phoneEnabled}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									phoneEnabled: event.target.checked,
								})
							}
						/>
						<span className="min-w-0">
							<strong className="block">Phone / SMS OTP</strong>
							<span className="text-xs text-muted-foreground">
								{settingsDraft.smsWebhookUrl.trim()
									? "Uses the configured SMS webhook."
									: "Requires an SMS webhook URL below."}
							</span>
						</span>
					</label>
					<label className="flex min-w-0 items-start gap-2 rounded-md border p-3">
						<input
							type="checkbox"
							className="mt-0.5 shrink-0"
							checked={settingsDraft.multiSessionEnabled}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									multiSessionEnabled: event.target.checked,
								})
							}
						/>
						<span className="min-w-0">
							<strong className="block">Multi-account switcher</strong>
							<span className="text-xs text-muted-foreground">
								Switch up to 5 signed-in accounts on one device.
							</span>
						</span>
					</label>
					<label className="flex min-w-0 items-start gap-2 rounded-md border p-3">
						<input
							type="checkbox"
							className="mt-0.5 shrink-0"
							checked={settingsDraft.oneTapEnabled}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									oneTapEnabled: event.target.checked,
								})
							}
						/>
						<span className="min-w-0">
							<strong className="block">Google One Tap</strong>
							<span className="text-xs text-muted-foreground">
								Closed sign-up; requires Google Client ID below.
							</span>
						</span>
					</label>
					<label className="flex min-w-0 items-start gap-2 rounded-md border p-3">
						<input
							type="checkbox"
							className="mt-0.5 shrink-0"
							checked={settingsDraft.impersonationEnabled}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									impersonationEnabled: event.target.checked,
								})
							}
						/>
						<span className="min-w-0">
							<strong className="block">Admin user impersonation</strong>
							<span className="text-xs text-muted-foreground">
								Audited 1-hour troubleshooting sessions.
							</span>
						</span>
					</label>
				</div>

				<div className="grid grid-cols-1 gap-3 border-t pt-4 sm:grid-cols-2">
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="auth-hibp-mode">
							Password breach check (HIBP k-anonymity)
						</Label>
						<select
							id="auth-hibp-mode"
							className="h-11 w-full min-w-0 rounded-md border bg-background px-2 text-sm"
							value={settingsDraft.hibpMode}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									hibpMode: event.target.value as
										| "disabled"
										| "allow-offline"
										| "required",
								})
							}
						>
							<option value="disabled">
								Disabled (offline / zero external calls)
							</option>
							<option value="allow-offline">
								Best-effort (allow signup/reset if offline)
							</option>
							<option value="required">
								Strict (block if HIBP is unreachable)
							</option>
						</select>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="auth-onetap-client-id">
							Google One Tap Client ID
						</Label>
						<Input
							id="auth-onetap-client-id"
							className="w-full min-w-0"
							placeholder="1234567890-abc.apps.googleusercontent.com"
							value={settingsDraft.oneTapClientId}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									oneTapClientId: event.target.value,
								})
							}
						/>
					</div>
				</div>

				<div className="grid grid-cols-1 gap-3 border-t pt-4 sm:grid-cols-3">
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="auth-email-webhook">Email webhook URL</Label>
						<Input
							id="auth-email-webhook"
							type="url"
							className="w-full min-w-0"
							placeholder="https://mailer.home.example/send"
							value={settingsDraft.emailWebhookUrl}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									emailWebhookUrl: event.target.value,
								})
							}
						/>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="auth-email-from">Email From address</Label>
						<Input
							id="auth-email-from"
							className="w-full min-w-0"
							placeholder="Ancharr <noreply@home.example>"
							value={settingsDraft.emailFrom}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									emailFrom: event.target.value,
								})
							}
						/>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="auth-email-token">
							Email webhook bearer token{" "}
							{data?.authSettings?.hasEmailWebhookToken
								? "(saved, encrypted)"
								: "(optional)"}
						</Label>
						<Input
							id="auth-email-token"
							type="password"
							className="w-full min-w-0"
							autoComplete="new-password"
							placeholder={
								data?.authSettings?.hasEmailWebhookToken
									? "Leave blank to keep saved token"
									: "Bearer token"
							}
							value={settingsDraft.emailWebhookToken}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									emailWebhookToken: event.target.value,
									clearEmailWebhookToken: false,
								})
							}
						/>
						{data?.authSettings?.hasEmailWebhookToken && (
							<label className="flex items-center gap-1.5 text-xs text-muted-foreground">
								<input
									type="checkbox"
									checked={settingsDraft.clearEmailWebhookToken}
									onChange={(event) =>
										setSettingsDraft({
											...settingsDraft,
											clearEmailWebhookToken: event.target.checked,
										})
									}
								/>
								Clear saved email token
							</label>
						)}
					</div>

					<div className="grid min-w-0 gap-1">
						<Label htmlFor="auth-sms-webhook">SMS webhook URL</Label>
						<Input
							id="auth-sms-webhook"
							type="url"
							className="w-full min-w-0"
							placeholder="https://sms.home.example/send"
							value={settingsDraft.smsWebhookUrl}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									smsWebhookUrl: event.target.value,
								})
							}
						/>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="auth-sms-from">SMS From / sender ID</Label>
						<Input
							id="auth-sms-from"
							className="w-full min-w-0"
							placeholder="+15550100"
							value={settingsDraft.smsFrom}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									smsFrom: event.target.value,
								})
							}
						/>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="auth-sms-token">
							SMS webhook bearer token{" "}
							{data?.authSettings?.hasSmsWebhookToken
								? "(saved, encrypted)"
								: "(optional)"}
						</Label>
						<Input
							id="auth-sms-token"
							type="password"
							className="w-full min-w-0"
							autoComplete="new-password"
							placeholder={
								data?.authSettings?.hasSmsWebhookToken
									? "Leave blank to keep saved token"
									: "Bearer token"
							}
							value={settingsDraft.smsWebhookToken}
							onChange={(event) =>
								setSettingsDraft({
									...settingsDraft,
									smsWebhookToken: event.target.value,
									clearSmsWebhookToken: false,
								})
							}
						/>
						{data?.authSettings?.hasSmsWebhookToken && (
							<label className="flex items-center gap-1.5 text-xs text-muted-foreground">
								<input
									type="checkbox"
									checked={settingsDraft.clearSmsWebhookToken}
									onChange={(event) =>
										setSettingsDraft({
											...settingsDraft,
											clearSmsWebhookToken: event.target.checked,
										})
									}
								/>
								Clear saved SMS token
							</label>
						)}
					</div>
				</div>

				<div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
					<Button type="submit" disabled={busy || !loaded}>
						<Save aria-hidden className="size-4" /> Save sign-in settings
					</Button>
					{data && (
						<p className="text-xs text-muted-foreground">
							OAuth Proxy:{" "}
							{data.oauthProxy.enabled
								? `Enabled (${data.oauthProxy.maxAge}s)`
								: "Disabled (env-only)"}
							{" · "}Rate-limit store: {data.sessionPolicy.rateLimitStorage}
						</p>
					)}
				</div>
			</form>

			<div className="min-w-0 space-y-3 rounded-lg border p-4">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="min-w-0">
						<h3 className="font-medium">
							Built-in social catalog ({enabledBuiltInCount}/{builtIn.length}{" "}
							enabled)
						</h3>
						<p className="text-xs text-muted-foreground">
							Plug in GitHub, Google, Apple, Microsoft, Discord, GitLab, or any
							of the 36 built-in providers directly here (or via env).
						</p>
					</div>
					<div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
						<Input
							aria-label="Filter built-in social providers"
							placeholder="Filter 36 providers…"
							value={catalogFilter}
							onChange={(event) => setCatalogFilter(event.target.value)}
							className="h-9 w-full min-w-0 sm:w-48"
						/>
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => setShowAllBuiltIn((prev) => !prev)}
						>
							{showAllBuiltIn ? "Show active only" : "Show all 36"}
						</Button>
					</div>
				</div>
				{filteredBuiltIn.length > 0 ? (
					<ul className="divide-y rounded-md border">
						{filteredBuiltIn.map((provider) => {
							const editing = editingSocialId === provider.id;
							const nonSecretFields = [
								...(provider.requiredFields ?? ["clientId"]),
								...(provider.optionalFields ?? []),
							].filter((field) => field !== "clientSecret");
							const needsSecret = (
								provider.requiredFields ?? ["clientSecret"]
							).includes("clientSecret");
							return (
								<li key={provider.id} className="space-y-3 p-3 text-sm">
									<div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
										<div className="min-w-0">
											<p className="font-medium">
												{provider.name}{" "}
												<span className="font-mono text-xs text-muted-foreground">
													({provider.id}
													{provider.source ? ` · ${provider.source}` : ""})
												</span>
											</p>
											<p className="break-all text-xs text-muted-foreground">
												Callback: <code>{provider.callbackUrl}</code>
											</p>
											{provider.error && (
												<p className="text-xs text-destructive" role="alert">
													{provider.error}
												</p>
											)}
										</div>
										<div className="flex flex-wrap items-center gap-2">
											<span
												className={
													provider.enabled
														? "hub-status"
														: provider.error
															? "hub-status warn"
															: "text-xs text-muted-foreground"
												}
											>
												{provider.enabled
													? "Enabled"
													: provider.error
														? "Invalid config"
														: provider.configured
															? "Disabled"
															: "Not configured"}
											</span>
											<Button
												type="button"
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() =>
													editing
														? setEditingSocialId(null)
														: startEditingSocial(provider)
												}
											>
												<Settings2 aria-hidden className="size-3.5" />
												{editing
													? "Cancel"
													: provider.configured
														? "Edit"
														: "Configure"}
											</Button>
											{provider.source === "admin" && (
												<>
													<Button
														type="button"
														size="sm"
														variant={provider.enabled ? "outline" : "default"}
														disabled={busy || Boolean(provider.error)}
														onClick={() =>
															void postAction(
																{
																	action: "toggle-social",
																	id: provider.id,
																	enabled: !provider.enabled,
																},
																provider.enabled
																	? `Disabled ${provider.name}.`
																	: `Enabled ${provider.name} for sign-in.`,
															)
														}
													>
														{provider.enabled ? "Disable" : "Enable"}
													</Button>
													<Button
														type="button"
														size="sm"
														variant="ghost"
														disabled={busy}
														aria-label={`Remove ${provider.name}`}
														onClick={() => {
															if (
																!window.confirm(
																	`Remove saved ${provider.name} credentials?`,
																)
															)
																return;
															void postAction(
																{
																	action: "delete-social",
																	id: provider.id,
																},
																`Removed ${provider.name}.`,
															);
														}}
													>
														<Trash2 aria-hidden className="size-4" />
													</Button>
												</>
											)}
										</div>
									</div>

									{editing && (
										<form
											onSubmit={(event) => void saveSocial(event, provider)}
											className="grid min-w-0 grid-cols-1 gap-3 rounded-md border bg-muted/30 p-3 sm:grid-cols-2"
										>
											{nonSecretFields.map((field) => {
												const required = (
													provider.requiredFields ?? []
												).includes(field);
												return (
													<div key={field} className="grid min-w-0 gap-1">
														<Label htmlFor={`social-${provider.id}-${field}`}>
															{FIELD_LABELS[field] ?? field}
															{required ? " *" : ""}
														</Label>
														<Input
															id={`social-${provider.id}-${field}`}
															className="w-full min-w-0"
															required={required}
															value={socialFields[field] ?? ""}
															onChange={(event) =>
																setSocialFields({
																	...socialFields,
																	[field]: event.target.value,
																})
															}
														/>
													</div>
												);
											})}
											<div className="grid min-w-0 gap-1">
												<Label htmlFor={`social-${provider.id}-secret`}>
													Client Secret (encrypted)
													{needsSecret && !provider.hasSecret ? " *" : ""}
												</Label>
												<Input
													id={`social-${provider.id}-secret`}
													type="password"
													className="w-full min-w-0"
													autoComplete="new-password"
													required={needsSecret && !provider.hasSecret}
													placeholder={
														provider.hasSecret
															? "Leave blank to keep saved secret"
															: "Enter client secret"
													}
													value={socialSecret}
													onChange={(event) =>
														setSocialSecret(event.target.value)
													}
												/>
											</div>
											<div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
												<label className="flex items-center gap-2 text-sm">
													<input
														type="checkbox"
														checked={socialEnabled}
														onChange={(event) =>
															setSocialEnabled(event.target.checked)
														}
													/>
													Enable {provider.name} immediately after saving
												</label>
												<Button
													type="submit"
													size="sm"
													disabled={busy || !loaded}
												>
													<Save aria-hidden className="size-3.5" /> Save{" "}
													{provider.name}
												</Button>
											</div>
										</form>
									)}
								</li>
							);
						})}
					</ul>
				) : (
					<p className="text-sm text-muted-foreground">
						No built-in social providers configured yet. Click “Show all 36” or
						type a name (e.g. GitHub, Google, Discord) to plug one in.
					</p>
				)}
			</div>

			<div className="min-w-0 space-y-4 rounded-lg border p-4">
				<div>
					<h3 className="font-medium">
						Generic OAuth &amp; OpenID Connect providers
					</h3>
					<p className="text-xs text-muted-foreground">
						Configure self-hosted or hosted providers (Keycloak, Auth0, Okta,
						Entra ID, Authentik, Pocket ID, etc.). Providers can only be enabled
						after validation succeeds.
					</p>
				</div>

				{data && data.genericProviders.length > 0 && (
					<ul className="divide-y rounded-md border">
						{data.genericProviders.map((provider) => (
							<li
								key={provider.id}
								className="flex flex-col gap-3 p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
							>
								<div className="min-w-0 flex-1">
									<p className="font-medium">
										<Globe
											aria-hidden
											className="mr-1.5 inline size-4 text-primary"
										/>
										{provider.name}{" "}
										<span className="font-mono text-xs text-muted-foreground">
											({provider.id} ·{" "}
											{KIND_LABELS[provider.kind] ?? provider.kind})
										</span>
									</p>
									<p className="text-xs text-muted-foreground">
										{provider.validatedAt ? (
											<>
												<CheckCircle2
													aria-hidden
													className="mr-1 inline size-3.5 text-primary"
												/>
												Validated
											</>
										) : (
											<>
												<ShieldAlert
													aria-hidden
													className="mr-1 inline size-3.5"
												/>
												Not validated yet
											</>
										)}
										{provider.pkce ? " · PKCE on" : " · PKCE off"}
										{provider.hasSecret ? " · Secret encrypted" : ""}
									</p>
								</div>
								<div className="flex flex-wrap items-center gap-2">
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={() =>
											void postAction(
												{ action: "validate", id: provider.id },
												`Validated ${provider.name}. You can now enable it.`,
											)
										}
									>
										Validate
									</Button>
									<Button
										type="button"
										size="sm"
										variant={provider.enabled ? "outline" : "default"}
										disabled={
											busy || (!provider.enabled && !provider.validatedAt)
										}
										onClick={() =>
											void postAction(
												{
													action: "toggle",
													id: provider.id,
													enabled: !provider.enabled,
												},
												provider.enabled
													? `Disabled ${provider.name}.`
													: `Enabled ${provider.name} for sign-in.`,
											)
										}
									>
										{provider.enabled ? "Disable" : "Enable"}
									</Button>
									<Button
										type="button"
										size="sm"
										variant="ghost"
										disabled={busy}
										aria-label={`Remove ${provider.name}`}
										onClick={() => {
											if (
												!window.confirm(
													`Delete OAuth provider ${provider.name}?`,
												)
											)
												return;
											void postAction(
												{ action: "delete", id: provider.id },
												`Removed ${provider.name}.`,
											);
										}}
									>
										<Trash2 aria-hidden className="size-4" />
									</Button>
								</div>
							</li>
						))}
					</ul>
				)}

				<form
					onSubmit={saveProvider}
					className="grid min-w-0 grid-cols-1 gap-3 border-t pt-4 sm:grid-cols-2"
				>
					<h4 className="font-medium sm:col-span-2">
						<KeyRound aria-hidden className="mr-1.5 inline size-4" /> Add or
						update Generic OAuth / OIDC provider
					</h4>
					{data?.builtInProviders[0] && (
						<p className="min-w-0 text-xs text-muted-foreground sm:col-span-2">
							Enter this callback address at your provider:{" "}
							<code className="break-all">
								{data.builtInProviders[0].callbackUrl.replace(
									/[^/]+$/,
									draft.id.trim() || "provider-id",
								)}
							</code>
						</p>
					)}
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="oauth-id">Provider ID</Label>
						<Input
							id="oauth-id"
							className="w-full min-w-0"
							required
							placeholder="authentik-home"
							value={draft.id}
							onChange={(event) =>
								setDraft({ ...draft, id: event.target.value })
							}
						/>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="oauth-name">Display name</Label>
						<Input
							id="oauth-name"
							className="w-full min-w-0"
							required
							placeholder="Home Authentik"
							value={draft.name}
							onChange={(event) =>
								setDraft({ ...draft, name: event.target.value })
							}
						/>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="oauth-kind">Provider type</Label>
						<select
							id="oauth-kind"
							className="h-11 w-full min-w-0 rounded-md border bg-background px-2 text-sm"
							value={draft.kind}
							onChange={(event) =>
								setDraft({ ...draft, kind: event.target.value })
							}
						>
							{(data?.genericKinds ?? Object.keys(KIND_LABELS)).map((kind) => (
								<option key={kind} value={kind}>
									{KIND_LABELS[kind] ?? kind}
								</option>
							))}
						</select>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="oauth-client-id">Client ID</Label>
						<Input
							id="oauth-client-id"
							className="w-full min-w-0"
							required
							value={draft.clientId}
							onChange={(event) =>
								setDraft({ ...draft, clientId: event.target.value })
							}
						/>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="oauth-client-secret">
							Client secret (stored encrypted)
						</Label>
						<Input
							id="oauth-client-secret"
							type="password"
							className="w-full min-w-0"
							autoComplete="new-password"
							value={draft.clientSecret}
							onChange={(event) =>
								setDraft({ ...draft, clientSecret: event.target.value })
							}
						/>
					</div>
					<div className="grid min-w-0 gap-1">
						<Label htmlFor="oauth-scopes">Scopes</Label>
						<Input
							id="oauth-scopes"
							className="w-full min-w-0"
							value={draft.scopes}
							onChange={(event) =>
								setDraft({ ...draft, scopes: event.target.value })
							}
						/>
					</div>

					{draft.kind === "oidc" && (
						<div className="grid min-w-0 gap-1 sm:col-span-2">
							<Label htmlFor="oauth-discovery">OIDC Discovery URL</Label>
							<Input
								id="oauth-discovery"
								type="url"
								className="w-full min-w-0"
								required
								placeholder="https://auth.example.test/.well-known/openid-configuration"
								value={draft.discoveryUrl}
								onChange={(event) =>
									setDraft({ ...draft, discoveryUrl: event.target.value })
								}
							/>
						</div>
					)}
					{draft.kind === "auth0" && (
						<div className="grid min-w-0 gap-1 sm:col-span-2">
							<Label htmlFor="oauth-domain">Auth0 domain</Label>
							<Input
								id="oauth-domain"
								className="w-full min-w-0"
								required
								placeholder="tenant.us.auth0.com"
								value={draft.domain}
								onChange={(event) =>
									setDraft({ ...draft, domain: event.target.value })
								}
							/>
						</div>
					)}
					{(draft.kind === "keycloak" || draft.kind === "okta") && (
						<div className="grid min-w-0 gap-1 sm:col-span-2">
							<Label htmlFor="oauth-issuer">Issuer URL</Label>
							<Input
								id="oauth-issuer"
								type="url"
								className="w-full min-w-0"
								required
								placeholder={
									draft.kind === "keycloak"
										? "https://sso.example.test/realms/home"
										: "https://org.okta.com/oauth2/default"
								}
								value={draft.issuer}
								onChange={(event) =>
									setDraft({ ...draft, issuer: event.target.value })
								}
							/>
						</div>
					)}
					{draft.kind === "microsoft-entra-id" && (
						<div className="grid min-w-0 gap-1 sm:col-span-2">
							<Label htmlFor="oauth-tenant">Tenant GUID</Label>
							<Input
								id="oauth-tenant"
								className="w-full min-w-0"
								required
								placeholder="00000000-0000-0000-0000-000000000000"
								value={draft.tenantId}
								onChange={(event) =>
									setDraft({ ...draft, tenantId: event.target.value })
								}
							/>
						</div>
					)}
					{draft.kind === "oauth2" && (
						<>
							<div className="grid min-w-0 gap-1">
								<Label htmlFor="oauth-auth-url">Authorization URL</Label>
								<Input
									id="oauth-auth-url"
									type="url"
									className="w-full min-w-0"
									required
									value={draft.authorizationUrl}
									onChange={(event) =>
										setDraft({
											...draft,
											authorizationUrl: event.target.value,
										})
									}
								/>
							</div>
							<div className="grid min-w-0 gap-1">
								<Label htmlFor="oauth-token-url">Token URL</Label>
								<Input
									id="oauth-token-url"
									type="url"
									className="w-full min-w-0"
									required
									value={draft.tokenUrl}
									onChange={(event) =>
										setDraft({ ...draft, tokenUrl: event.target.value })
									}
								/>
							</div>
							<div className="grid min-w-0 gap-1 sm:col-span-2">
								<Label htmlFor="oauth-userinfo-url">UserInfo URL</Label>
								<Input
									id="oauth-userinfo-url"
									type="url"
									className="w-full min-w-0"
									required
									value={draft.userInfoUrl}
									onChange={(event) =>
										setDraft({ ...draft, userInfoUrl: event.target.value })
									}
								/>
							</div>
						</>
					)}

					<div className="flex flex-wrap gap-4 text-sm sm:col-span-2">
						<label className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={draft.pkce}
								onChange={(event) =>
									setDraft({ ...draft, pkce: event.target.checked })
								}
							/>
							Require PKCE
						</label>
						<label className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={draft.requireEmailVerification}
								onChange={(event) =>
									setDraft({
										...draft,
										requireEmailVerification: event.target.checked,
									})
								}
							/>
							Require verified email
						</label>
						<label className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={draft.requireIdTokenVerification}
								onChange={(event) =>
									setDraft({
										...draft,
										requireIdTokenVerification: event.target.checked,
									})
								}
							/>
							Verify OIDC ID token
						</label>
					</div>

					<Button
						type="submit"
						disabled={busy || !loaded}
						className="sm:col-span-2 sm:justify-self-start"
					>
						<Plus aria-hidden className="size-4" /> Save provider
					</Button>
				</form>
			</div>
		</section>
	);
}

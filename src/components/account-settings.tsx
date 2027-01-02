import { getAuthenticatorName } from "@better-auth/passkey";
import {
	Check,
	Copy,
	Download,
	KeyRound,
	Link2,
	LogOut,
	MonitorSmartphone,
	Pencil,
	Plus,
	ShieldCheck,
	Trash2,
} from "lucide-react";
import QRCode from "qrcode";
import { useCallback, useEffect, useState } from "react";
import { type AuthSession, authClient } from "#/lib/auth-client";
import { authErrorText } from "#/lib/auth-error-text";
import { useAuthMethods } from "#/lib/auth-methods";
import { clearPrivateOfflineSnapshot } from "#/lib/offline-snapshot";
import { useOnlineStatus } from "#/lib/offline-status";
import { revokeCurrentPushSubscription } from "#/lib/push-client";
import { AccountSwitch } from "./account-switch";
import { EmailOtpSettings } from "./email-otp";
import { FreshSessionDialog, isFreshSessionError } from "./fresh-session";
import { OAuthConsents } from "./oauth-consents";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { OrganizationSettings } from "./organization-settings";
import { PageHeader } from "./page-header";
import { PhoneSettings } from "./phone-auth";
import { PinSettings } from "./pin-settings";
import { PushSettings } from "./push-settings";
import { SourceLink } from "./source-link";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Passkey = NonNullable<
	Awaited<ReturnType<typeof authClient.passkey.listUserPasskeys>>["data"]
>[number];
type LinkedAccount = NonNullable<
	Awaited<ReturnType<typeof authClient.listAccounts>>["data"]
>[number];

type Props = {
	session: AuthSession;
	onSignOut: () => Promise<void>;
	onViewSample: () => void;
	onAddAccount: () => void;
};

function RecoveryCodes({
	codes,
	onDone,
}: {
	codes: string[];
	onDone: () => void;
}) {
	const [copied, setCopied] = useState(false);
	const text = codes.join("\n");
	function download() {
		const url = URL.createObjectURL(
			new Blob([`Ancharr recovery codes\n\n${text}\n`], {
				type: "text/plain",
			}),
		);
		const link = document.createElement("a");
		link.href = url;
		link.download = "ancharr-recovery-codes.txt";
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
	return (
		<div className="auth-recovery">
			<div>
				<h3>Save your recovery codes</h3>
				<p>
					Each code signs you in once. Store them somewhere separate from your
					authenticator.
				</p>
			</div>
			<ol aria-label="Recovery codes">
				{codes.map((code) => (
					<li key={code}>
						<code>{code}</code>
					</li>
				))}
			</ol>
			<div className="auth-button-row">
				<Button
					type="button"
					variant="outline"
					className="h-11"
					onClick={async () => {
						await navigator.clipboard.writeText(text);
						setCopied(true);
					}}
				>
					{copied ? <Check aria-hidden /> : <Copy aria-hidden />}
					{copied ? "Copied" : "Copy codes"}
				</Button>
				<Button
					type="button"
					variant="outline"
					className="h-11"
					onClick={download}
				>
					<Download aria-hidden /> Download
				</Button>
			</div>
			<Button type="button" className="h-11 w-full" onClick={onDone}>
				I’ve saved my recovery codes
			</Button>
		</div>
	);
}

function Passkeys({
	onFreshSession,
}: {
	onFreshSession: (retry: () => Promise<void>) => void;
}) {
	const [items, setItems] = useState<Passkey[]>();
	const [name, setName] = useState("");
	const [editing, setEditing] = useState<string>();
	const [editName, setEditName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const load = useCallback(async () => {
		const result = await authClient.passkey.listUserPasskeys();
		if (result.error)
			setError(result.error.message || "Could not load passkeys.");
		else setItems(result.data ?? []);
	}, []);
	useEffect(() => {
		void load();
	}, [load]);

	async function addPasskey(passkeyName: string) {
		setBusy(true);
		setError("");
		setNotice("");
		const result = await authClient.passkey.addPasskey({
			name: passkeyName || undefined,
		});
		if (result.error) {
			if (isFreshSessionError(result.error)) {
				setError("Sign in again to add this passkey.");
				onFreshSession(() => addPasskey(passkeyName));
			} else {
				setError(
					result.error.message ||
						"Passkey enrollment was not completed. You can try again.",
				);
			}
		} else {
			setName("");
			setNotice("Passkey added. You can use it the next time you sign in.");
			await load();
		}
		setBusy(false);
	}

	function add(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		void addPasskey(name.trim());
	}

	async function rename(event: React.FormEvent<HTMLFormElement>, id: string) {
		event.preventDefault();
		const nextName = editName.trim();
		if (busy || !nextName) return;
		setBusy(true);
		setError("");
		setNotice("");
		const result = await authClient.passkey.updatePasskey({
			id,
			name: nextName,
		});
		if (result.error)
			setError(result.error.message || "Could not rename this passkey.");
		else {
			setEditing(undefined);
			setNotice("Passkey renamed.");
			await load();
		}
		setBusy(false);
	}

	return (
		<section className="hub-card auth-settings-section">
			<header>
				<span className="hub-icon text-primary">
					<KeyRound aria-hidden />
				</span>
				<div>
					<h2 className="hub-heading">Passkeys</h2>
					<p className="hub-caption">
						Use your device unlock, biometrics or a security key to sign in.
					</p>
				</div>
			</header>
			<form className="auth-inline-form" onSubmit={add}>
				<div>
					<Label htmlFor="passkey-name">New passkey name</Label>
					<Input
						id="passkey-name"
						className="h-11"
						value={name}
						onChange={(event) => setName(event.target.value)}
						placeholder="This MacBook"
						maxLength={80}
					/>
				</div>
				<Button className="h-11" disabled={busy}>
					<Plus aria-hidden /> Add passkey
				</Button>
			</form>
			<div className="auth-list" aria-busy={busy}>
				{items?.map((item) => {
					const label =
						item.name || getAuthenticatorName(item.aaguid) || "Passkey";
					return (
						<div className="auth-list-row" key={item.id}>
							{editing === item.id ? (
								<form
									className="auth-form compact w-full"
									onSubmit={(event) => void rename(event, item.id)}
								>
									<Label htmlFor={`passkey-edit-${item.id}`}>
										Passkey name
									</Label>
									<Input
										id={`passkey-edit-${item.id}`}
										className="h-11"
										value={editName}
										onChange={(event) => setEditName(event.target.value)}
										maxLength={80}
										autoFocus
										required
									/>
									<div className="auth-button-row">
										<Button
											className="h-11"
											disabled={busy || !editName.trim()}
										>
											Save name
										</Button>
										<Button
											type="button"
											variant="ghost"
											className="h-11"
											disabled={busy}
											onClick={() => setEditing(undefined)}
										>
											Cancel
										</Button>
									</div>
								</form>
							) : (
								<>
									<span>
										<strong>{label}</strong>
										<small>
											{item.deviceType === "multiDevice"
												? "Synced"
												: "This device"}
											{item.createdAt
												? ` · Added ${new Date(item.createdAt).toLocaleDateString()}`
												: ""}
										</small>
									</span>
									<div className="flex shrink-0">
										<Button
											type="button"
											variant="ghost"
											size="icon"
											className="size-11"
											aria-label={`Rename ${label}`}
											disabled={busy}
											onClick={() => {
												setEditing(item.id);
												setEditName(label);
												setError("");
												setNotice("");
											}}
										>
											<Pencil aria-hidden />
										</Button>
										<Button
											type="button"
											variant="ghost"
											size="icon"
											className="size-11"
											aria-label={`Remove ${label}`}
											disabled={busy}
											onClick={async () => {
												if (!window.confirm("Remove this passkey?")) return;
												setBusy(true);
												setError("");
												const result = await authClient.passkey.deletePasskey({
													id: item.id,
												});
												if (result.error)
													setError(
														result.error.message || "Could not remove passkey.",
													);
												else {
													setNotice("Passkey removed.");
													await load();
												}
												setBusy(false);
											}}
										>
											<Trash2 aria-hidden />
										</Button>
									</div>
								</>
							)}
						</div>
					);
				})}
				{items && !items.length && (
					<p className="hub-caption">No passkeys enrolled yet.</p>
				)}
				{!items && !error && <p className="hub-caption">Loading passkeys…</p>}
			</div>
			{notice && <output className="auth-success">{notice}</output>}
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

function TotpQrCode({ uri }: { uri: string }) {
	const [source, setSource] = useState("");
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let active = true;
		setSource("");
		setFailed(false);
		QRCode.toDataURL(uri, {
			errorCorrectionLevel: "M",
			margin: 2,
			width: 224,
			color: { dark: "#17211dff", light: "#f7faf8ff" },
		})
			.then((dataUrl) => {
				if (active) setSource(dataUrl);
			})
			.catch(() => {
				if (active) setFailed(true);
			});
		return () => {
			active = false;
		};
	}, [uri]);
	if (failed)
		return (
			<p className="auth-error" role="alert">
				Could not render the QR code. Use the setup key below instead.
			</p>
		);
	return source ? (
		<img
			className="auth-qr"
			src={source}
			alt="QR code for adding Ancharr to your authenticator"
			width={224}
			height={224}
		/>
	) : (
		<output className="hub-caption">Generating QR code locally…</output>
	);
}

export function authenticatorSecret(uri: string): string {
	try {
		return new URL(uri).searchParams.get("secret") ?? uri;
	} catch {
		return uri;
	}
}

function Authenticator({ session }: { session: AuthSession }) {
	const { refetch } = authClient.useSession();
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [uri, setUri] = useState("");
	const [codes, setCodes] = useState<string[]>();
	const [stage, setStage] = useState<"idle" | "verify" | "codes">("idle");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const enabled = !!session.user.twoFactorEnabled;

	async function enable(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		const result = await authClient.twoFactor.enable({
			password,
			method: "totp",
			issuer: "Ancharr",
		});
		setPassword("");
		if (result.error) {
			setError(result.error.message || "Could not start authenticator setup.");
		} else if (result.data?.method === "totp") {
			setUri(result.data.totpURI);
			setCodes(result.data.backupCodes);
			setStage("verify");
		}
		setBusy(false);
	}

	async function verify(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		const result = await authClient.twoFactor.verifyTotp({ code: code.trim() });
		if (result.error) {
			setError(
				result.error.message ||
					"That code was not accepted. Check your authenticator and try again.",
			);
		} else {
			setCode("");
			setStage("codes");
			await refetch();
		}
		setBusy(false);
	}

	async function regenerate(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		setNotice("");
		const result = await authClient.twoFactor.generateBackupCodes({ password });
		setPassword("");
		if (result.error)
			setError(result.error.message || "Could not generate recovery codes.");
		else if (result.data) {
			setCodes(result.data.backupCodes);
			setStage("codes");
		}
		setBusy(false);
	}

	async function disable() {
		if (busy || !password) {
			if (!password) setError("Enter your password to turn off 2FA.");
			return;
		}
		if (!window.confirm("Turn off authenticator sign-in for this account?"))
			return;
		setBusy(true);
		setError("");
		const result = await authClient.twoFactor.disable({ password });
		setPassword("");
		if (result.error)
			setError(result.error.message || "Could not turn off 2FA.");
		else {
			setNotice("Two-factor authentication turned off.");
			await refetch();
		}
		setBusy(false);
	}

	return (
		<section className="hub-card auth-settings-section">
			<header>
				<span className="hub-icon text-primary">
					<ShieldCheck aria-hidden />
				</span>
				<div>
					<h2 className="hub-heading">Authenticator</h2>
					<p className="hub-caption">
						{enabled
							? "Two-factor authentication is on."
							: "Add a one-time code step after your password."}
					</p>
				</div>
				<span className={enabled ? "hub-status" : "hub-status warn"}>
					{enabled ? "Enabled" : "Not enabled"}
				</span>
			</header>
			{stage === "codes" && codes ? (
				<RecoveryCodes
					codes={codes}
					onDone={() => {
						setCodes(undefined);
						setUri("");
						setStage("idle");
						setNotice("Recovery codes saved. Keep them private.");
					}}
				/>
			) : stage === "verify" ? (
				<form className="auth-totp" onSubmit={verify}>
					<div>
						<h3>1. Add Ancharr to your authenticator</h3>
						<p>
							Scan the QR code or use the setup key manually. Both are generated
							locally and stay private while setup is in progress.
						</p>
						<TotpQrCode uri={uri} />
						<Label htmlFor="totp-secret">Setup key</Label>
						<code id="totp-secret" className="auth-secret">
							{authenticatorSecret(uri)}
						</code>
						<details>
							<summary>Show full authenticator URI</summary>
							<code className="auth-secret">{uri}</code>
						</details>
					</div>
					<div>
						<h3>2. Verify a current code</h3>
						<Label htmlFor="totp-enroll-code">6-digit code</Label>
						<Input
							id="totp-enroll-code"
							className="h-12 font-mono text-lg tracking-widest"
							value={code}
							onChange={(event) => setCode(event.target.value)}
							inputMode="numeric"
							autoComplete="one-time-code"
							pattern="[0-9]{6}"
							maxLength={6}
							required
						/>
					</div>
					<Button className="h-12 w-full" disabled={busy}>
						{busy ? "Verifying…" : "Verify and enable authenticator"}
					</Button>
				</form>
			) : (
				<form
					className="auth-form compact"
					onSubmit={enabled ? regenerate : enable}
				>
					<Label htmlFor="totp-password">Current password</Label>
					<Input
						id="totp-password"
						type="password"
						className="h-11"
						autoComplete="current-password"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
						required
					/>
					<Button className="h-11" disabled={busy}>
						{enabled ? "Generate new recovery codes" : "Set up authenticator"}
					</Button>
					{enabled && (
						<p className="hub-caption">
							Generating codes replaces all previous recovery codes.
						</p>
					)}
					{enabled && (
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							disabled={busy}
							onClick={() => void disable()}
						>
							Turn off two-factor authentication
						</Button>
					)}
				</form>
			)}
			{notice && <output className="auth-success">{notice}</output>}
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

function Sessions({
	session,
	onFreshSession,
}: {
	session: AuthSession;
	onFreshSession: (retry: () => Promise<void>) => void;
}) {
	const [items, setItems] = useState<AuthSession["session"][]>();
	const [freshRequired, setFreshRequired] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const load = useCallback(async () => {
		const result = await authClient.listSessions();
		if (result.error) {
			setFreshRequired(isFreshSessionError(result.error));
			setError(
				isFreshSessionError(result.error)
					? "Sign in again to view and manage active sessions."
					: result.error.message || "Could not load sessions.",
			);
		} else {
			setFreshRequired(false);
			setError("");
			setItems(result.data ?? []);
		}
	}, []);
	useEffect(() => {
		void load();
	}, [load]);

	async function revoke(token: string) {
		if (!window.confirm("Sign out this session?")) return;
		setBusy(true);
		setError("");
		const result = await authClient.revokeSession({ token });
		if (result.error)
			setError(result.error.message || "Could not revoke session.");
		else {
			setNotice("Session signed out.");
			await load();
		}
		setBusy(false);
	}

	return (
		<section className="hub-card auth-settings-section">
			<header>
				<span className="hub-icon text-primary">
					<MonitorSmartphone aria-hidden />
				</span>
				<div>
					<h2 className="hub-heading">Sessions</h2>
					<p className="hub-caption">
						Browsers currently signed in to Ancharr.
					</p>
				</div>
			</header>
			{freshRequired && (
				<Button
					type="button"
					variant="outline"
					className="mb-3 h-11"
					onClick={() => onFreshSession(load)}
				>
					Sign in again to manage sessions
				</Button>
			)}
			<div className="auth-list" aria-busy={busy}>
				{items?.map((item) => {
					const current = item.token === session.session.token;
					return (
						<div className="auth-list-row" key={item.id}>
							<span>
								<strong>
									{current ? "This browser" : "Signed-in browser"}
								</strong>
								<small>
									{item.userAgent || "Unknown browser"} · Expires{" "}
									{new Date(item.expiresAt).toLocaleString()}
								</small>
							</span>
							{current ? (
								<span className="hub-status">Current</span>
							) : (
								<Button
									type="button"
									variant="ghost"
									className="h-11"
									disabled={busy}
									onClick={() => void revoke(item.token)}
								>
									Sign out
								</Button>
							)}
						</div>
					);
				})}
				{!items && !error && <p className="hub-caption">Loading sessions…</p>}
			</div>
			{items && items.length > 1 && (
				<Button
					type="button"
					variant="outline"
					className="h-11"
					disabled={busy}
					onClick={async () => {
						if (!window.confirm("Sign out every session except this browser?"))
							return;
						setBusy(true);
						const result = await authClient.revokeOtherSessions();
						if (result.error)
							setError(result.error.message || "Could not revoke sessions.");
						else {
							setNotice("Other sessions signed out.");
							await load();
						}
						setBusy(false);
					}}
				>
					Sign out other sessions
				</Button>
			)}
			{notice && <output className="auth-success">{notice}</output>}
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

function OneTimeAccessToken() {
	const [token, setToken] = useState("");
	const [busy, setBusy] = useState(false);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState("");
	return (
		<section className="hub-card auth-settings-section">
			<header>
				<span className="hub-icon text-primary">
					<Link2 aria-hidden />
				</span>
				<div>
					<h2 className="hub-heading">One-time access token</h2>
					<p className="hub-caption">
						Inherits this session and expires after three minutes. Shown once,
						never stored in browser storage or added to a URL.
					</p>
				</div>
			</header>
			<Button
				type="button"
				variant="outline"
				className="h-11"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					setError("");
					const result = await authClient.oneTimeToken.generate();
					if (result.error)
						setError(
							result.error.message || "Could not create a one-time token.",
						);
					else if (result.data?.token) {
						setToken(result.data.token);
						setCopied(false);
					}
					setBusy(false);
				}}
			>
				Create one-time access token
			</Button>
			{token && (
				<>
					<code className="auth-secret select-all">{token}</code>
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							variant="outline"
							className="h-11"
							onClick={async () => {
								await navigator.clipboard.writeText(token);
								setCopied(true);
							}}
						>
							{copied ? "Copied" : "Copy token"}
						</Button>
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							onClick={() => setToken("")}
						>
							Hide token
						</Button>
					</div>
				</>
			)}
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

function AccessLinks() {
	const methods = useAuthMethods();
	const [items, setItems] = useState<LinkedAccount[]>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const load = useCallback(async () => {
		const result = await authClient.listAccounts();
		if (result.error)
			setError(
				result.error.message || "Could not load linked sign-in methods.",
			);
		else setItems(result.data ?? []);
	}, []);
	useEffect(() => {
		void load();
	}, [load]);
	useEffect(() => {
		// A refused link comes back here with its reason in the address.
		const url = new URL(window.location.href);
		const code = url.searchParams.get("error");
		if (code === null) return;
		setError(authErrorText(code));
		url.searchParams.delete("error");
		url.searchParams.delete("error_description");
		window.history.replaceState(null, "", url);
	}, []);
	const linkedProviders = new Set(items?.map((item) => item.providerId) ?? []);
	const availableToLink = methods.oauthProviders.filter(
		(provider) => !linkedProviders.has(provider.id),
	);
	return (
		<section className="hub-card auth-settings-section">
			<header>
				<span className="hub-icon text-primary">
					<Link2 aria-hidden />
				</span>
				<div>
					<h2 className="hub-heading">Access links</h2>
					<p className="hub-caption">
						Authentication methods linked to this account. Your last remaining
						sign-in method cannot be removed. External OAuth sign-in uses your
						provider&apos;s own MFA rather than Ancharr&apos;s password TOTP
						code.
					</p>
				</div>
			</header>
			<div className="auth-list" aria-busy={busy}>
				{items?.map((item) => (
					<div className="auth-list-row" key={item.id}>
						<span>
							<strong>
								{item.providerId === "credential"
									? "Email and password"
									: item.providerId}
							</strong>
							<small>Linked sign-in method</small>
						</span>
						{item.providerId !== "credential" && (
							<Button
								type="button"
								variant="ghost"
								className="h-11"
								disabled={busy}
								onClick={async () => {
									if (!window.confirm("Unlink this sign-in method?")) return;
									setBusy(true);
									setError("");
									setNotice("");
									const result = await authClient.unlinkAccount({
										accountId: item.id,
									});
									if (result.error)
										setError(
											result.error.message || "Could not unlink account.",
										);
									else {
										setNotice("Sign-in method unlinked.");
										await load();
									}
									setBusy(false);
								}}
							>
								Unlink
							</Button>
						)}
					</div>
				))}
				{!items && !error && (
					<p className="hub-caption">Loading access links…</p>
				)}
			</div>
			{availableToLink.length > 0 && (
				<div className="flex flex-wrap gap-2 pt-2">
					{availableToLink.map((provider) => (
						<Button
							key={provider.id}
							type="button"
							variant="outline"
							className="h-11"
							disabled={busy}
							onClick={async () => {
								setBusy(true);
								setError("");
								const result = await authClient.linkSocial({
									provider: provider.id,
									callbackURL: `${window.location.origin}/#settings`,
									errorCallbackURL: `${window.location.origin}/#settings`,
								});
								if (result.error)
									setError(
										result.error.message || `Could not link ${provider.name}.`,
									);
								setBusy(false);
							}}
						>
							Link {provider.name}
						</Button>
					))}
				</div>
			)}
			{notice && <output className="auth-success">{notice}</output>}
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

function DeleteAccountSection({
	session,
	onFreshSession,
	onDeleted,
}: {
	session: AuthSession;
	onFreshSession: (retry: () => Promise<void>) => void;
	onDeleted: () => Promise<void>;
}) {
	const [password, setPassword] = useState("");
	const [confirmEmail, setConfirmEmail] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	async function performDelete(givenPassword: string) {
		setBusy(true);
		setError("");
		const result = await authClient.deleteUser(
			givenPassword ? { password: givenPassword } : {},
		);
		if (result.error) {
			if (isFreshSessionError(result.error)) {
				setError("Sign in again to delete your account.");
				onFreshSession(() => performDelete(givenPassword));
			} else {
				setError(
					result.error.message ||
						"Could not delete this account. The last active admin cannot be removed.",
				);
			}
			setBusy(false);
			return;
		}
		setPassword("");
		setConfirmEmail("");
		await onDeleted().catch(() => undefined);
		setBusy(false);
	}

	async function submit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		if (
			confirmEmail.trim().toLowerCase() !== session.user.email.toLowerCase()
		) {
			setError("Enter your account email exactly to confirm deletion.");
			return;
		}
		if (
			!window.confirm(
				"Permanently delete your Ancharr account and sign out all sessions?",
			)
		)
			return;
		await performDelete(password);
	}

	return (
		<section className="hub-card auth-settings-section">
			<header>
				<span className="hub-icon text-destructive">
					<Trash2 aria-hidden />
				</span>
				<div>
					<h2 className="hub-heading">Delete account</h2>
					<p className="hub-caption">
						Permanently removes your account, sessions, trusted devices, and API
						keys. The final active administrator cannot be deleted.
					</p>
				</div>
			</header>
			<form className="auth-form compact" onSubmit={submit}>
				<Label htmlFor="delete-account-email" className="block leading-snug">
					Confirm your email ({session.user.email})
				</Label>
				<Input
					id="delete-account-email"
					type="email"
					className="h-11"
					value={confirmEmail}
					onChange={(event) => setConfirmEmail(event.target.value)}
					placeholder={session.user.email}
					required
				/>
				<Label htmlFor="delete-account-password" className="block leading-snug">
					Current password (or leave blank to use a fresh session)
				</Label>
				<Input
					id="delete-account-password"
					type="password"
					autoComplete="current-password"
					className="h-11"
					value={password}
					onChange={(event) => setPassword(event.target.value)}
				/>
				<Button
					type="submit"
					variant="destructive"
					className="h-11"
					disabled={busy || !confirmEmail.trim()}
				>
					{busy ? "Deleting account…" : "Delete my account"}
				</Button>
			</form>
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

export function AccountSettings({
	session,
	onSignOut,
	onViewSample,
	onAddAccount,
}: Props) {
	const { refetch } = authClient.useSession();
	const methods = useAuthMethods();
	const online = useOnlineStatus();
	const [busyState, setBusy] = useState(false);
	const busy = busyState || !online;
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [freshRetry, setFreshRetry] = useState<(() => Promise<void>) | null>(
		null,
	);
	const isAdmin =
		!session.user.isAnonymous &&
		(session.access?.canManageUsers ??
			session.user.role?.split(",").some((role) => role.trim() === "admin") ??
			false);
	const onFreshSession = useCallback((retry: () => Promise<void>) => {
		setFreshRetry(() => retry);
	}, []);

	return (
		<div className="account-settings">
			{freshRetry && (
				<FreshSessionDialog
					email={session.user.email}
					onCancel={() => setFreshRetry(null)}
					onVerified={async () => {
						const retry = freshRetry;
						setFreshRetry(null);
						await retry();
					}}
				/>
			)}
			<PageHeader
				title="Account"
				subtitle="Profile, sign-in methods and active sessions."
			/>
			<OfflineReadOnlyNotice message="Account, security, and session changes are disabled while offline." />
			<section className="hub-card auth-settings-section">
				<header>
					<span className="auth-avatar" aria-hidden>
						{session.user.name.slice(0, 2).toUpperCase()}
					</span>
					<div>
						<h2 className="hub-heading">{session.user.name}</h2>
						<p className="hub-caption">{session.user.email}</p>
					</div>
				</header>
				<form
					className="auth-form compact"
					onSubmit={async (event) => {
						event.preventDefault();
						const form = new FormData(event.currentTarget);
						setBusy(true);
						setError("");
						const result = await authClient.updateUser({
							name: String(form.get("name") ?? "").trim(),
						});
						if (result.error)
							setError(
								result.error.message || "Could not update your profile.",
							);
						else {
							setNotice("Profile updated.");
							await refetch();
						}
						setBusy(false);
					}}
				>
					<Label htmlFor="account-name">Display name</Label>
					<Input
						id="account-name"
						name="name"
						className="h-11"
						defaultValue={session.user.name}
						maxLength={80}
						required
					/>
					<Button className="h-11" disabled={busy}>
						Save profile
					</Button>
				</form>
				{session.user.username ? (
					<p className="text-sm wrap-anywhere">
						User name: {session.user.displayUsername || session.user.username}
					</p>
				) : (
					methods.username && (
						<form
							className="auth-form compact"
							onSubmit={async (event) => {
								event.preventDefault();
								const form = new FormData(event.currentTarget);
								setBusy(true);
								setError("");
								setNotice("");
								const result = await authClient.updateUser({
									username: String(form.get("username") ?? "").trim(),
								});
								if (result.error)
									setError(
										result.error.message || "Could not save the user name.",
									);
								else {
									setNotice("You can now sign in with your user name.");
									await refetch();
								}
								setBusy(false);
							}}
						>
							<Label htmlFor="account-username">User name</Label>
							<Input
								id="account-username"
								name="username"
								className="h-11"
								autoComplete="username"
								autoCapitalize="none"
								spellCheck={false}
								minLength={3}
								maxLength={30}
								pattern="[a-zA-Z0-9_.]+"
								aria-describedby="account-username-hint"
								required
							/>
							<p id="account-username-hint" className="hub-caption">
								3 to 30 letters, digits, dots or underscores. Use it with your
								password to sign in. You cannot change it later.
							</p>
							<Button variant="outline" className="h-11" disabled={busy}>
								Save user name
							</Button>
						</form>
					)
				)}
				<form
					className="auth-form compact"
					onSubmit={async (event) => {
						event.preventDefault();
						const formElement = event.currentTarget;
						const form = new FormData(formElement);
						setBusy(true);
						setError("");
						const result = await authClient.changeEmail({
							newEmail: String(form.get("newEmail") ?? "").trim(),
							callbackURL: `${window.location.origin}/#settings`,
						});
						if (result.error)
							setError(
								result.error.message || "Could not start the email change.",
							);
						else {
							formElement.reset();
							setNotice(
								session.user.emailVerified
									? "Check your current email to approve this change, then verify the new address."
									: "Check your new email for a verification link to complete the change.",
							);
						}
						setBusy(false);
					}}
				>
					<h3>Change email</h3>
					<Label htmlFor="new-email">New email</Label>
					<Input
						id="new-email"
						name="newEmail"
						type="email"
						autoComplete="email"
						className="h-11"
						maxLength={254}
						required
					/>
					<p className="hub-caption">
						{session.user.emailVerified
							? "Approval is sent to your current address before the new address is verified."
							: "Verify the new address to complete the change."}
					</p>
					<Button variant="outline" className="h-11" disabled={busy}>
						Start email change
					</Button>
					{!session.user.emailVerified && (
						<Button
							type="button"
							variant="ghost"
							className="h-11"
							disabled={busy}
							onClick={async () => {
								setBusy(true);
								setError("");
								const result = await authClient.sendVerificationEmail({
									email: session.user.email,
									callbackURL: `${window.location.origin}/#settings`,
								});
								if (result.error)
									setError(
										result.error.message ||
											"Could not send the verification email.",
									);
								else
									setNotice(
										"Check your email for a verification link. The response is the same for every account.",
									);
								setBusy(false);
							}}
						>
							Verify current email
						</Button>
					)}
				</form>
				<form
					className="auth-form compact"
					onSubmit={async (event) => {
						event.preventDefault();
						const formElement = event.currentTarget;
						const form = new FormData(formElement);
						setBusy(true);
						setError("");
						const result = await authClient.changePassword({
							currentPassword: String(form.get("currentPassword") ?? ""),
							newPassword: String(form.get("newPassword") ?? ""),
							revokeOtherSessions: true,
						});
						if (result.error)
							setError(result.error.message || "Could not change password.");
						else {
							formElement.reset();
							setNotice("Password changed. Other sessions were signed out.");
						}
						setBusy(false);
					}}
				>
					<h3>Change password</h3>
					<Label htmlFor="current-password">Current password</Label>
					<Input
						id="current-password"
						name="currentPassword"
						type="password"
						autoComplete="current-password"
						className="h-11"
						required
					/>
					<Label htmlFor="new-password">New password</Label>
					<Input
						id="new-password"
						name="newPassword"
						type="password"
						autoComplete="new-password"
						className="h-11"
						minLength={12}
						maxLength={128}
						required
					/>
					<Button variant="outline" className="h-11" disabled={busy}>
						Change password
					</Button>
				</form>
				{methods.emailOtp && (
					<EmailOtpSettings
						email={session.user.email}
						verified={session.user.emailVerified}
					/>
				)}
				{methods.phone && (
					<PhoneSettings
						phoneNumber={session.user.phoneNumber ?? null}
						verified={session.user.phoneNumberVerified ?? false}
					/>
				)}
				{notice && <output className="auth-success">{notice}</output>}
				{error && (
					<p className="auth-error" role="alert">
						{error}
					</p>
				)}
			</section>
			<OrganizationSettings />
			{methods.oauthProvider && <OAuthConsents />}
			<Passkeys onFreshSession={onFreshSession} />
			<Authenticator session={session} />
			<PinSettings userId={session.user.id} onFreshSession={onFreshSession} />
			<PushSettings isAdmin={isAdmin} />
			<Sessions session={session} onFreshSession={onFreshSession} />
			{methods.multiSession && (
				<AccountSwitch session={session} onAddAccount={onAddAccount} />
			)}
			<AccessLinks />
			{methods.oneTimeToken && <OneTimeAccessToken />}
			<DeleteAccountSection
				session={session}
				onFreshSession={onFreshSession}
				onDeleted={onSignOut}
			/>
			<section className="hub-card auth-settings-section">
				<Button
					type="button"
					variant="outline"
					className="h-11"
					onClick={() => {
						clearPrivateOfflineSnapshot({ keepOwner: true });
						onViewSample();
					}}
				>
					Explore sample dashboard
				</Button>
				<Button
					type="button"
					variant="ghost"
					className="h-11"
					disabled={busy}
					onClick={async () => {
						if (!online) return;
						clearPrivateOfflineSnapshot({ keepOwner: true });
						setBusy(true);
						setError("");
						try {
							// Sign-out must not depend on the push service; onSignOut clears this browser.
							await revokeCurrentPushSubscription().catch(() => undefined);
							await onSignOut();
						} catch {
							setError(
								"Could not sign out. Check the connection and try again.",
							);
						} finally {
							setBusy(false);
						}
					}}
				>
					<LogOut aria-hidden /> Sign out
				</Button>
			</section>
			<SourceLink />
		</div>
	);
}

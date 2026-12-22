import {
	Check,
	Copy,
	Download,
	KeyRound,
	Link2,
	LogOut,
	MonitorSmartphone,
	Plus,
	ShieldCheck,
	Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type AuthSession, authClient } from "#/lib/auth-client";
import { revokeCurrentPushSubscription } from "#/lib/push-client";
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

function Passkeys() {
	const [items, setItems] = useState<Passkey[]>();
	const [name, setName] = useState("");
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

	async function add(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		setNotice("");
		const result = await authClient.passkey.addPasskey({
			name: name.trim() || undefined,
		});
		if (result.error) {
			setError(
				result.error.message ||
					"Passkey enrollment was not completed. You can try again.",
			);
		} else {
			setName("");
			setNotice("Passkey added. You can use it the next time you sign in.");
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
				{items?.map((item) => (
					<div className="auth-list-row" key={item.id}>
						<span>
							<strong>{item.name || "Passkey"}</strong>
							<small>
								{item.deviceType === "multiDevice" ? "Synced" : "This device"}
								{item.createdAt
									? ` · Added ${new Date(item.createdAt).toLocaleDateString()}`
									: ""}
							</small>
						</span>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							className="size-11"
							aria-label={`Remove ${item.name || "passkey"}`}
							disabled={busy}
							onClick={async () => {
								if (!window.confirm("Remove this passkey?")) return;
								setBusy(true);
								setError("");
								const result = await authClient.passkey.deletePasskey({
									id: item.id,
								});
								if (result.error)
									setError(result.error.message || "Could not remove passkey.");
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
				))}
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
			if (!password) setError("Enter your passphrase to turn off 2FA.");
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
							: "Add a one-time code step after your passphrase."}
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
							Use this setup key or URI manually. Keep it private while setup is
							in progress.
						</p>
						<Label htmlFor="totp-secret">Setup key</Label>
						<code id="totp-secret" className="auth-secret">
							{new URL(uri).searchParams.get("secret") ?? uri}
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
					<Label htmlFor="totp-password">Current passphrase</Label>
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

function Sessions({ session }: { session: AuthSession }) {
	const [items, setItems] = useState<AuthSession["session"][]>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const load = useCallback(async () => {
		const result = await authClient.listSessions();
		if (result.error)
			setError(result.error.message || "Could not load sessions.");
		else setItems(result.data ?? []);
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

function AccessLinks() {
	const [items, setItems] = useState<LinkedAccount[]>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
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
	return (
		<section className="hub-card auth-settings-section">
			<header>
				<span className="hub-icon text-primary">
					<Link2 aria-hidden />
				</span>
				<div>
					<h2 className="hub-heading">Access links</h2>
					<p className="hub-caption">
						Authentication methods linked to this account.
					</p>
				</div>
			</header>
			<div className="auth-list" aria-busy={busy}>
				{items?.map((item) => (
					<div className="auth-list-row" key={item.id}>
						<span>
							<strong>
								{item.providerId === "credential"
									? "Email and passphrase"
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
									const result = await authClient.unlinkAccount({
										accountId: item.id,
									});
									if (result.error)
										setError(
											result.error.message || "Could not unlink account.",
										);
									else await load();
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
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

export function AccountSettings({ session, onSignOut, onViewSample }: Props) {
	const { refetch } = authClient.useSession();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");

	return (
		<div className="account-settings">
			<div>
				<h1 className="hub-title">Account</h1>
				<p className="mt-2 text-sm text-(--ancharr-secondary)">
					Profile, sign-in methods and active sessions.
				</p>
			</div>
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
							setError(result.error.message || "Could not change passphrase.");
						else {
							formElement.reset();
							setNotice("Passphrase changed. Other sessions were signed out.");
						}
						setBusy(false);
					}}
				>
					<h3>Change passphrase</h3>
					<Label htmlFor="current-password">Current passphrase</Label>
					<Input
						id="current-password"
						name="currentPassword"
						type="password"
						autoComplete="current-password"
						className="h-11"
						required
					/>
					<Label htmlFor="new-password">New passphrase</Label>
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
						Change passphrase
					</Button>
				</form>
				{notice && <output className="auth-success">{notice}</output>}
				{error && (
					<p className="auth-error" role="alert">
						{error}
					</p>
				)}
			</section>
			<Passkeys />
			<Authenticator session={session} />
			<PushSettings />
			<Sessions session={session} />
			<AccessLinks />
			<section className="hub-card auth-settings-section">
				<Button
					type="button"
					variant="outline"
					className="h-11"
					onClick={onViewSample}
				>
					Explore sample dashboard
				</Button>
				<Button
					type="button"
					variant="ghost"
					className="h-11"
					disabled={busy}
					onClick={async () => {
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

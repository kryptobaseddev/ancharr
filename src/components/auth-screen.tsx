import {
	ArrowLeft,
	ArrowRight,
	Eye,
	EyeOff,
	KeyRound,
	ShieldCheck,
	UserRound,
} from "lucide-react";
import { useEffect, useState } from "react";
import { authClient } from "#/lib/auth-client";
import { authErrorText } from "#/lib/auth-error-text";
import { useAuthMethods } from "#/lib/auth-methods";
import { assertOnlineForWrite } from "#/lib/offline-status";
import { AuthCaptcha } from "./auth-captcha";
import { EmailOtpAccess } from "./email-otp";
import { PhonePasswordReset } from "./phone-auth";
import { SetupApproval } from "./setup-approval";
import { SourceLink } from "./source-link";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Props = {
	needsSetup: boolean;
	localSetup?: boolean;
	onSample: () => void;
	onSetupComplete: () => void;
	onComplete?: () => void;
	onCancel?: () => void;
	initialNotice?: string;
	/** An application waits for this sign-in; a finished one leaves for that application. */
	forApplication?: boolean;
};

async function setupError(response: Response) {
	const body: unknown = await response.json().catch(() => undefined);
	if (
		body &&
		typeof body === "object" &&
		"codeRequired" in body &&
		body.codeRequired
	)
		return "Check your setup code or reload the page to check local access.";
	if (body && typeof body === "object" && "error" in body) {
		const message = body.error;
		if (typeof message === "string") return message;
	}
	return response.status === 409
		? "An owner account already exists. Sign in instead."
		: "Could not create the owner account. Check the details and try again.";
}

const mismatch = "Passwords don’t match. Enter the same password twice.";
const lengthHint = "Use 12–128 characters.";

export function lastLoginLabel(method: string | null): string {
	switch (method) {
		case "email":
			return "Email and password";
		case "username":
			return "Username and password";
		case "phone":
			return "Phone and password";
		case "passkey":
			return "Passkey";
		case "magic-link":
			return "Email sign-in link";
		case "email-otp":
			return "Email one-time code";
		case "anonymous":
			return "Guest session";
		case "github":
			return "GitHub";
		case "google":
			return "Google";
		case "microsoft":
			return "Microsoft";
		case "apple":
			return "Apple";
		case "gitlab":
			return "GitLab";
		case "discord":
			return "Discord";
		case "oidc":
			return "OpenID Connect";
		default:
			return "";
	}
}

export function setupPasswordError(password: string, confirmation: string) {
	if (password.length < 12 || password.length > 128) return lengthHint;
	return password === confirmation ? "" : mismatch;
}

export function SetupPasswords({ error }: { error: string }) {
	const [visible, setVisible] = useState(false);
	const attributes = {
		type: visible ? "text" : "password",
		autoComplete: "new-password",
		autoCapitalize: "none",
		spellCheck: false,
		minLength: 12,
		maxLength: 128,
		required: true,
	};
	return (
		<>
			<Label htmlFor="setup-password">Password</Label>
			<div className="relative min-w-0">
				<Input
					id="setup-password"
					name="password"
					{...attributes}
					className="h-12 pr-12"
					aria-describedby="setup-password-hint"
					aria-invalid={error === lengthHint || undefined}
					autoFocus
				/>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					className="absolute inset-y-0 right-0 size-12"
					aria-label={visible ? "Hide passwords" : "Show passwords"}
					aria-controls="setup-password setup-confirm-password"
					onClick={() => setVisible(!visible)}
				>
					{visible ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
				</Button>
			</div>
			<p id="setup-password-hint" className="auth-hint">
				{lengthHint}
			</p>
			<Label htmlFor="setup-confirm-password">Confirm password</Label>
			<Input
				id="setup-confirm-password"
				name="confirmPassword"
				{...attributes}
				className="h-12"
				aria-invalid={error === mismatch || undefined}
				aria-describedby={error === mismatch ? "setup-match-error" : undefined}
			/>
			{error === mismatch && (
				<p id="setup-match-error" role="alert" className="auth-error">
					{error}
				</p>
			)}
		</>
	);
}

type RecoveryProps = {
	mode:
		| "request"
		| "reset"
		| "magic-link"
		| "email-otp"
		| "otp-reset"
		| "phone-reset";
	token: string;
	onCancel: () => void;
	onComplete: (message: string) => void;
	onUseOtp?: () => void;
};

function PasswordRecovery({
	mode,
	token,
	onCancel,
	onComplete,
	onUseOtp,
}: RecoveryProps) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	async function request(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const email = String(
			new FormData(event.currentTarget).get("email") ?? "",
		).trim();
		setBusy(true);
		setError("");
		const result =
			mode === "magic-link"
				? await authClient.signIn.magicLink({
						email,
						callbackURL: `${window.location.origin}/`,
					})
				: await authClient.requestPasswordReset({
						email,
						redirectTo: `${window.location.origin}/#reset-password`,
					});
		if (result.error)
			setError(
				result.error.message ||
					"Could not request an email link. Check the connection and retry.",
			);
		else
			onComplete(
				mode === "magic-link"
					? "If an account matches that email, a sign-in link has been sent."
					: "If an account matches that email, a password reset link has been sent.",
			);
		setBusy(false);
	}

	async function reset(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const form = new FormData(event.currentTarget);
		const password = String(form.get("password") ?? "");
		const issue = setupPasswordError(
			password,
			String(form.get("confirmPassword") ?? ""),
		);
		if (issue) {
			setError(issue);
			return;
		}
		setBusy(true);
		setError("");
		const result = await authClient.resetPassword({
			newPassword: password,
			token,
		});
		if (result.error)
			setError(
				result.error.message ||
					"This reset link could not be used. Request a new link and retry.",
			);
		else onComplete("Password updated. Sign in with your new password.");
		setBusy(false);
	}

	return (
		<>
			<form
				key={mode}
				className="auth-form"
				onSubmit={mode === "reset" ? reset : request}
			>
				{mode !== "reset" ? (
					<>
						<Label htmlFor="recovery-email">Email</Label>
						<Input
							id="recovery-email"
							name="email"
							type="email"
							autoComplete="username"
							placeholder="you@example.com"
							autoFocus
							required
						/>
					</>
				) : (
					<SetupPasswords error={error} />
				)}
				<Button className="h-12 w-full" disabled={busy}>
					{busy
						? "Please wait…"
						: mode === "request"
							? "Send reset link"
							: mode === "magic-link"
								? "Send sign-in link"
								: "Update password"}
				</Button>
			</form>
			{onUseOtp && mode === "request" && (
				<Button
					type="button"
					variant="ghost"
					className="h-11 w-full"
					disabled={busy}
					onClick={onUseOtp}
				>
					Use a one-time email code
				</Button>
			)}
			<Button
				type="button"
				variant="ghost"
				className="h-11 w-full"
				disabled={busy}
				onClick={onCancel}
			>
				Back to sign in
			</Button>
			{error && error !== mismatch && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</>
	);
}

export function AuthScreen({
	needsSetup,
	localSetup = false,
	onSample,
	onSetupComplete,
	onComplete,
	onCancel,
	initialNotice,
	forApplication = false,
}: Props) {
	const methods = useAuthMethods();
	const addingAccount = !!onComplete;
	const [lastLogin] = useState(() =>
		typeof document === "undefined"
			? null
			: authClient.getLastUsedLoginMethod(),
	);
	const lastLoginText = lastLoginLabel(lastLogin);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(() => {
		if (typeof window === "undefined") return "";
		const code = new URLSearchParams(window.location.search).get("error");
		return code === null ? "" : authErrorText(code);
	});
	const [notice, setNotice] = useState(initialNotice ?? "");
	const [recovery, setRecovery] = useState<{
		mode:
			| "request"
			| "reset"
			| "magic-link"
			| "email-otp"
			| "otp-reset"
			| "phone-reset";
		token: string;
	} | null>(() => {
		if (typeof window === "undefined") return null;
		const params = new URLSearchParams(window.location.search);
		const token = params.get("token");
		return token ? { mode: "reset", token } : null;
	});
	const [challenge, setChallenge] = useState(false);
	const [method, setMethod] = useState<"totp" | "recovery">("totp");
	const [code, setCode] = useState("");
	const [trustDevice, setTrustDevice] = useState(false);
	const [owner, setOwner] = useState({ step: 1, name: "", email: "" });
	const [signInMethod, setSignInMethod] = useState<
		"email" | "username" | "phone"
	>("email");

	useEffect(() => {
		if (
			needsSetup ||
			recovery ||
			challenge ||
			addingAccount ||
			forApplication ||
			!methods.oneTapClientId
		)
			return;
		let active = true;
		type GoogleGsi = {
			accounts?: {
				id?: {
					initialize: (config: {
						client_id: string;
						callback: (res: { credential?: string }) => void;
						auto_select?: boolean;
					}) => void;
					prompt: () => void;
					cancel: () => void;
				};
			};
		};
		const startOneTap = () => {
			const gsi = (window as unknown as { google?: GoogleGsi }).google;
			if (!active || !gsi?.accounts?.id || !methods.oneTapClientId) return;
			gsi.accounts.id.initialize({
				client_id: methods.oneTapClientId,
				auto_select: false,
				callback: async (response) => {
					if (!active || !response.credential) return;
					setBusy(true);
					setError("");
					try {
						assertOnlineForWrite();
						const res = await fetch("/api/auth/one-tap/callback", {
							method: "POST",
							credentials: "same-origin",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ idToken: response.credential }),
							cache: "no-store",
							redirect: "error",
						});
						if (!res.ok) {
							setError(
								"Google One Tap sign-in was refused. Make sure your account is linked.",
							);
						} else {
							window.location.reload();
						}
					} catch {
						setError("Could not complete Google One Tap sign-in.");
					} finally {
						setBusy(false);
					}
				},
			});
			gsi.accounts.id.prompt();
		};
		if ((window as unknown as { google?: GoogleGsi }).google?.accounts?.id) {
			startOneTap();
		} else {
			const existing = document.querySelector<HTMLScriptElement>(
				'script[src="https://accounts.google.com/gsi/client"]',
			);
			const script = existing ?? document.createElement("script");
			if (!existing) {
				script.src = "https://accounts.google.com/gsi/client";
				script.async = true;
				script.defer = true;
				document.head.appendChild(script);
			}
			script.addEventListener("load", startOneTap, { once: true });
		}
		return () => {
			active = false;
			(
				window as unknown as { google?: GoogleGsi }
			).google?.accounts?.id?.cancel();
		};
	}, [
		needsSetup,
		recovery,
		challenge,
		addingAccount,
		forApplication,
		methods.oneTapClientId,
	]);

	useEffect(() => {
		if (
			needsSetup ||
			recovery ||
			challenge ||
			!window.PublicKeyCredential?.isConditionalMediationAvailable
		)
			return;
		let active = true;
		void window.PublicKeyCredential.isConditionalMediationAvailable()
			.then((available) => {
				if (available && active)
					return authClient.signIn.passkey({ autoFill: true });
			})
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, [needsSetup, recovery, challenge]);

	/** Better Auth's client follows a resumed request itself; without one, open the workspace. */
	function finish(data: unknown) {
		if (!forApplication) onComplete?.();
		else if (
			!(data && typeof data === "object" && "redirect" in data && data.redirect)
		)
			onCancel?.();
	}

	async function setup(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const form = new FormData(event.currentTarget);
		if (owner.step === 1) {
			const name = String(form.get("name") ?? "").trim();
			const email = String(form.get("email") ?? "").trim();
			if (!name) {
				setError("Enter a display name.");
				return;
			}
			setError("");
			setOwner({ step: 2, name, email });
			return;
		}
		const { name, email } = owner;
		const password = String(form.get("password") ?? "");
		const issue = setupPasswordError(
			password,
			String(form.get("confirmPassword") ?? ""),
		);
		if (issue) {
			setError(issue);
			const input = event.currentTarget.elements.namedItem(
				issue === mismatch ? "confirmPassword" : "password",
			);
			if (input instanceof HTMLInputElement) input.focus();
			return;
		}
		const setupCode = String(form.get("setupCode") ?? "").trim() || undefined;
		setBusy(true);
		setError("");
		try {
			assertOnlineForWrite();
			const response = await fetch("/api/setup", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name, email, password, setupCode }),
				cache: "no-store",
				redirect: "error",
			});
			if (!response.ok) throw new Error(await setupError(response));
			onSetupComplete();
			const result = await authClient.signIn.email({ email, password });
			if (result.error) throw new Error(result.error.message);
			if (
				result.data &&
				"twoFactorRedirect" in result.data &&
				result.data.twoFactorRedirect
			)
				setChallenge(true);
		} catch (cause) {
			setError(
				cause instanceof Error
					? cause.message
					: "Could not create the owner account. Try again.",
			);
		} finally {
			setBusy(false);
		}
	}

	async function signIn(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const form = new FormData(event.currentTarget);
		setBusy(true);
		setError("");
		const password = String(form.get("password") ?? "");
		try {
			const result =
				signInMethod === "phone"
					? await authClient.signIn.phoneNumber({
							phoneNumber: String(form.get("phoneNumber") ?? "").trim(),
							password,
						})
					: signInMethod === "username"
						? await authClient.signIn.username({
								username: String(form.get("username") ?? "").trim(),
								password,
							})
						: await authClient.signIn.email({
								email: String(form.get("email") ?? "").trim(),
								password,
							});
			if (result.error) throw new Error(result.error.message);
			if (
				result.data &&
				"twoFactorRedirect" in result.data &&
				result.data.twoFactorRedirect
			) {
				setCode("");
				setChallenge(true);
			} else finish(result.data);
		} catch (cause) {
			setError(
				cause instanceof Error && cause.message
					? cause.message
					: "Sign in failed. Check your details and try again.",
			);
		} finally {
			setBusy(false);
		}
	}

	async function passkey() {
		if (busy) return;
		setBusy(true);
		setError("");
		const result = await authClient.signIn.passkey();
		if (result.error) {
			setError(
				result.error.message ||
					"Passkey sign in was not completed. Try again or use your password.",
			);
		} else finish(result.data);
		setBusy(false);
	}

	async function guest() {
		if (busy) return;
		setBusy(true);
		setError("");
		const result = await authClient.signIn.anonymous();
		if (result.error)
			setError(result.error.message || "Could not start a guest session.");
		setBusy(false);
	}

	async function social(providerId: string) {
		if (busy) return;
		setBusy(true);
		setError("");
		const result = await authClient.signIn.social({
			provider: providerId,
			callbackURL: `${window.location.origin}/`,
		});
		if (result.error) {
			setError(
				result.error.message ||
					`Could not start ${providerId} sign-in. Verify your account is linked.`,
			);
			setBusy(false);
		}
	}

	function cancelRecovery() {
		setRecovery(null);
		setError("");
		setNotice("");
	}

	function completeRecovery(message: string) {
		setRecovery(null);
		setError("");
		setNotice(message);
		const url = new URL(window.location.href);
		url.searchParams.delete("token");
		url.searchParams.delete("error");
		window.history.replaceState(null, "", url);
	}

	async function verify(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy || !code.trim()) return;
		setBusy(true);
		setError("");
		const result =
			method === "totp"
				? await authClient.twoFactor.verifyTotp({
						code: code.trim(),
						trustDevice,
					})
				: await authClient.twoFactor.verifyBackupCode({
						code: code.trim(),
						trustDevice,
					});
		if (result.error) {
			setError(
				result.error.message ||
					(method === "totp"
						? "That authenticator code was not accepted. Check the time on your device and try again."
						: "That recovery code was not accepted. Each code can be used once."),
			);
		} else finish(result.data);
		setBusy(false);
	}

	return (
		<main className="auth-shell">
			<div className="auth-brand">
				<img
					src="/brand/ancharr-logo-inverse.svg"
					alt="Ancharr"
					width="160"
					height="30"
				/>
				<span>Your home, under your control.</span>
			</div>
			<section className="auth-card" aria-busy={busy}>
				<div className="auth-icon" aria-hidden>
					{challenge ? (
						<ShieldCheck />
					) : needsSetup && owner.step === 1 ? (
						<UserRound />
					) : (
						<KeyRound />
					)}
				</div>
				<p className="auth-eyebrow" aria-live="polite">
					{challenge ? (
						"Two-factor authentication"
					) : needsSetup ? (
						<>Step {owner.step} of 2</>
					) : recovery ? (
						"Account recovery"
					) : addingAccount ? (
						"Account switching"
					) : forApplication ? (
						"Sign in with Ancharr"
					) : (
						"Owner access"
					)}
				</p>
				<h1>
					{challenge
						? "Verify it’s you"
						: needsSetup
							? owner.step === 1
								? "Create your owner account"
								: "Choose a password"
							: recovery
								? recovery.mode === "phone-reset"
									? "Reset password by SMS"
									: recovery.mode === "email-otp"
										? "Sign in with an email code"
										: recovery.mode === "otp-reset"
											? "Reset with an email code"
											: recovery.mode === "magic-link"
												? "Sign in by email"
												: recovery.mode === "request"
													? "Reset your password"
													: "Choose a new password"
								: addingAccount
									? "Add an account"
									: forApplication
										? "Sign in to continue"
										: "Welcome home"}
				</h1>
				<p className="auth-intro" id="auth-intro">
					{challenge ? (
						"Finish signing in with a code from your authenticator or a saved recovery code."
					) : needsSetup ? (
						owner.step === 1 ? (
							"You’ll use this email address to sign in to your hub."
						) : (
							<>
								Set a password for{" "}
								<strong className="break-all">{owner.email}</strong>.
							</>
						)
					) : recovery && recovery.mode !== "reset" ? (
						"Enter your email. The response is the same whether or not an account exists."
					) : recovery ? (
						"Choose a new 12–128 character password. Other sessions will be signed out."
					) : addingAccount ? (
						"Sign in to another account. Your current account stays available in account switching."
					) : forApplication ? (
						"An application asked Ancharr to confirm who you are. You return to it after signing in."
					) : (
						"Sign in to open your private home lab workspace."
					)}
				</p>

				{challenge ? (
					<form className="auth-form" onSubmit={verify}>
						<fieldset
							className="auth-segmented min-w-0"
							aria-label="Verification method"
						>
							<button
								type="button"
								aria-pressed={method === "totp"}
								onClick={() => {
									setMethod("totp");
									setCode("");
									setError("");
								}}
							>
								Authenticator
							</button>
							<button
								type="button"
								aria-pressed={method === "recovery"}
								onClick={() => {
									setMethod("recovery");
									setCode("");
									setError("");
								}}
							>
								Recovery code
							</button>
						</fieldset>
						<Label htmlFor="second-factor">
							{method === "totp"
								? "6-digit authenticator code"
								: "Recovery code"}
						</Label>
						<Input
							id="second-factor"
							className="h-12 text-center font-mono text-lg tracking-widest"
							value={code}
							onChange={(event) => setCode(event.target.value)}
							autoComplete="one-time-code"
							inputMode={method === "totp" ? "numeric" : "text"}
							pattern={method === "totp" ? "[0-9]{6}" : undefined}
							maxLength={method === "totp" ? 6 : 64}
							placeholder={method === "totp" ? "000000" : "Recovery code"}
							autoFocus
							required
						/>
						<label className="auth-check">
							<input
								type="checkbox"
								checked={trustDevice}
								onChange={(event) => setTrustDevice(event.target.checked)}
							/>
							Trust this browser for 30 days
						</label>
						<Button className="h-12 w-full" disabled={busy || !code.trim()}>
							{busy ? "Verifying…" : "Verify and sign in"}
							<ArrowRight aria-hidden />
						</Button>
						<Button
							type="button"
							variant="ghost"
							className="h-11 w-full"
							disabled={busy}
							onClick={() => {
								setChallenge(false);
								setCode("");
								setError("");
							}}
						>
							Back to sign in
						</Button>
					</form>
				) : needsSetup ? (
					<form
						key={owner.step}
						className="auth-form"
						onSubmit={setup}
						onChange={() => setError("")}
					>
						{owner.step === 1 ? (
							<>
								<Label htmlFor="setup-name">Display name</Label>
								<Input
									id="setup-name"
									name="name"
									className="h-12"
									autoComplete="name"
									defaultValue={owner.name}
									maxLength={100}
									required
									autoFocus
								/>
								<Label htmlFor="setup-email">Email</Label>
								<Input
									id="setup-email"
									name="email"
									type="email"
									className="h-12"
									autoComplete="email"
									aria-describedby="auth-intro"
									placeholder="you@example.com"
									defaultValue={owner.email}
									maxLength={254}
									required
								/>
								<Button type="submit" className="h-12 w-full" disabled={busy}>
									Continue <ArrowRight aria-hidden />
								</Button>
							</>
						) : (
							<>
								<input
									type="hidden"
									name="email"
									autoComplete="username"
									value={owner.email}
								/>
								<SetupPasswords error={error} />
								<SetupApproval localSetup={localSetup} />
								<div className="mt-2 flex min-w-0 flex-wrap gap-2">
									<Button
										type="button"
										variant="outline"
										className="h-12 grow"
										disabled={busy}
										onClick={() => {
											setError("");
											setOwner({ ...owner, step: 1 });
										}}
									>
										<ArrowLeft aria-hidden /> Back
									</Button>
									<Button type="submit" className="h-12 grow" disabled={busy}>
										{busy ? "Creating account…" : "Create owner account"}
									</Button>
								</div>
							</>
						)}
					</form>
				) : recovery ? (
					recovery.mode === "phone-reset" ? (
						<PhonePasswordReset
							onCancel={cancelRecovery}
							onComplete={completeRecovery}
						/>
					) : recovery.mode === "email-otp" || recovery.mode === "otp-reset" ? (
						<EmailOtpAccess
							mode={recovery.mode === "email-otp" ? "sign-in" : "reset"}
							onCancel={cancelRecovery}
							onComplete={(message, data) => {
								completeRecovery(message);
								if (recovery.mode === "email-otp") finish(data);
							}}
						/>
					) : (
						<PasswordRecovery
							mode={recovery.mode}
							token={recovery.token}
							onCancel={cancelRecovery}
							onComplete={completeRecovery}
							onUseOtp={
								methods.emailOtp
									? () => setRecovery({ mode: "otp-reset", token: "" })
									: undefined
							}
						/>
					)
				) : (
					<>
						<form className="auth-form" onSubmit={signIn}>
							{(methods.username || methods.phone) && (
								<fieldset
									className="auth-segmented min-w-0"
									aria-label="Sign-in identifier"
								>
									<button
										type="button"
										aria-pressed={signInMethod === "email"}
										onClick={() => setSignInMethod("email")}
									>
										Email
									</button>
									{methods.username && (
										<button
											type="button"
											aria-pressed={signInMethod === "username"}
											onClick={() => setSignInMethod("username")}
										>
											Username
										</button>
									)}
									{methods.phone && (
										<button
											type="button"
											aria-pressed={signInMethod === "phone"}
											onClick={() => setSignInMethod("phone")}
										>
											Phone
										</button>
									)}
								</fieldset>
							)}
							<Label
								htmlFor={
									signInMethod === "email"
										? "sign-in-email"
										: signInMethod === "username"
											? "sign-in-username"
											: "sign-in-phone"
								}
							>
								{signInMethod === "email"
									? "Email"
									: signInMethod === "username"
										? "Username"
										: "Phone number"}
							</Label>
							<Input
								key={signInMethod}
								id={
									signInMethod === "email"
										? "sign-in-email"
										: signInMethod === "username"
											? "sign-in-username"
											: "sign-in-phone"
								}
								name={signInMethod === "phone" ? "phoneNumber" : signInMethod}
								type={
									signInMethod === "email"
										? "email"
										: signInMethod === "phone"
											? "tel"
											: "text"
								}
								className="h-12"
								autoComplete={
									signInMethod === "phone" ? "tel" : "username webauthn"
								}
								autoCapitalize="none"
								placeholder={
									signInMethod === "email"
										? "you@example.com"
										: signInMethod === "phone"
											? "+15551234567"
											: "Your username"
								}
								required
								autoFocus
							/>
							<Label htmlFor="sign-in-password">Password</Label>
							<Input
								id="sign-in-password"
								name="password"
								type="password"
								className="h-12"
								autoComplete="current-password webauthn"
								required
							/>
							<Button className="h-12 w-full" disabled={busy}>
								{busy ? "Signing in…" : "Sign in"}
								<ArrowRight aria-hidden />
							</Button>
						</form>
						{lastLoginText && !addingAccount && (
							<p className="hub-caption text-center">
								Last used sign-in: {lastLoginText}
							</p>
						)}
						{signInMethod === "email" && methods.emailRecovery && (
							<Button
								type="button"
								variant="ghost"
								className="h-11 w-full"
								disabled={busy}
								onClick={() => {
									setRecovery({ mode: "request", token: "" });
									setError("");
									setNotice("");
								}}
							>
								Forgot password?
							</Button>
						)}
						{signInMethod === "phone" && methods.phone && (
							<Button
								type="button"
								variant="ghost"
								className="h-11 w-full"
								disabled={busy}
								onClick={() => {
									setRecovery({ mode: "phone-reset", token: "" });
									setError("");
									setNotice("");
								}}
							>
								Reset password by SMS
							</Button>
						)}
						{methods.magicLink &&
							!forApplication &&
							signInMethod === "email" && (
								<Button
									type="button"
									variant="ghost"
									className="h-11 w-full"
									disabled={busy}
									onClick={() => {
										setRecovery({ mode: "magic-link", token: "" });
										setError("");
										setNotice("");
									}}
								>
									Email me a sign-in link
								</Button>
							)}
						{methods.emailOtp && signInMethod === "email" && (
							<Button
								type="button"
								variant="ghost"
								className="h-11 w-full"
								disabled={busy}
								onClick={() => {
									setRecovery({ mode: "email-otp", token: "" });
									setError("");
									setNotice("");
								}}
							>
								Use an email code
							</Button>
						)}
						<div className="auth-divider">
							<span>or</span>
						</div>
						<div className="grid gap-2">
							<Button
								type="button"
								variant="outline"
								className="h-12 w-full"
								disabled={busy}
								onClick={() => void passkey()}
							>
								<KeyRound aria-hidden /> Use a passkey
							</Button>
							{methods.oauthProviders.map((provider) => (
								<Button
									key={provider.id}
									type="button"
									variant="outline"
									className="h-12 w-full"
									disabled={busy}
									onClick={() => void social(provider.id)}
								>
									Continue with {provider.name}
								</Button>
							))}
							{methods.anonymous && !addingAccount && !forApplication && (
								<>
									<Button
										type="button"
										variant="ghost"
										className="h-12 w-full"
										disabled={busy}
										onClick={() => void guest()}
									>
										<UserRound aria-hidden /> Continue as guest
									</Button>
									<p className="auth-hint text-center">
										Guest sessions can explore sample data only. Sign in later
										to convert the guest session.
									</p>
								</>
							)}
						</div>
					</>
				)}
				{!needsSetup && !challenge && methods.captcha && (
					<AuthCaptcha config={methods.captcha} />
				)}
				{notice && <output className="auth-success">{notice}</output>}
				{error && error !== mismatch && (
					<p className="auth-error" role="alert">
						{error}
					</p>
				)}
			</section>
			{forApplication ? (
				<section className="auth-sample" aria-label="Cancel sign-in request">
					<Button
						type="button"
						variant="ghost"
						className="h-11"
						disabled={busy}
						onClick={onCancel}
					>
						<ArrowLeft aria-hidden /> Cancel and open Ancharr
					</Button>
				</section>
			) : addingAccount ? (
				<section className="auth-sample" aria-label="Cancel account addition">
					<Button
						type="button"
						variant="ghost"
						className="h-11"
						disabled={busy}
						onClick={onCancel}
					>
						<ArrowLeft aria-hidden /> Cancel account addition
					</Button>
				</section>
			) : (
				<section className="auth-sample" aria-label="Sample dashboard">
					<div>
						<strong>Just looking around?</strong>
						<p>
							Explore example devices and activity. No private data is shown.
						</p>
					</div>
					<Button
						type="button"
						variant="ghost"
						className="h-11"
						disabled={busy}
						onClick={onSample}
					>
						<Eye aria-hidden /> Explore sample dashboard
					</Button>
				</section>
			)}
			<SourceLink />
		</main>
	);
}

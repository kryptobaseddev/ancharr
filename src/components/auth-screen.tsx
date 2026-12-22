import {
	ArrowLeft,
	ArrowRight,
	Eye,
	EyeOff,
	KeyRound,
	ShieldCheck,
	UserRound,
} from "lucide-react";
import { useState } from "react";
import { authClient } from "#/lib/auth-client";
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

export function AuthScreen({
	needsSetup,
	localSetup = false,
	onSample,
	onSetupComplete,
}: Props) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [challenge, setChallenge] = useState(false);
	const [method, setMethod] = useState<"totp" | "recovery">("totp");
	const [code, setCode] = useState("");
	const [trustDevice, setTrustDevice] = useState(false);
	const [owner, setOwner] = useState({ step: 1, name: "", email: "" });

	async function setup(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const form = new FormData(event.currentTarget);
		if (owner.step === 1) {
			const name = String(form.get("name") ?? "").trim();
			const email = String(form.get("email") ?? "").trim();
			if (!name) {
				setError("Enter a username.");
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
		try {
			const result = await authClient.signIn.email({
				email: String(form.get("email") ?? "").trim(),
				password: String(form.get("password") ?? ""),
			});
			if (result.error) throw new Error(result.error.message);
			if (
				result.data &&
				"twoFactorRedirect" in result.data &&
				result.data.twoFactorRedirect
			) {
				setCode("");
				setChallenge(true);
			}
		} catch (cause) {
			setError(
				cause instanceof Error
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
					"Passkey sign in was not completed. Try again or use your passphrase.",
			);
		}
		setBusy(false);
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
		}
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
						<>Step {owner.step} of 3</>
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
								<Label htmlFor="setup-name">Username</Label>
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
				) : (
					<>
						<form className="auth-form" onSubmit={signIn}>
							<Label htmlFor="sign-in-email">Email</Label>
							<Input
								id="sign-in-email"
								name="email"
								type="email"
								className="h-12"
								autoComplete="username webauthn"
								placeholder="you@example.com"
								required
								autoFocus
							/>
							<Label htmlFor="sign-in-password">Passphrase</Label>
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
						<div className="auth-divider">
							<span>or</span>
						</div>
						<Button
							type="button"
							variant="outline"
							className="h-12 w-full"
							disabled={busy}
							onClick={() => void passkey()}
						>
							<KeyRound aria-hidden /> Use a passkey
						</Button>
					</>
				)}
				{error && error !== mismatch && (
					<p className="auth-error" role="alert">
						{error}
					</p>
				)}
			</section>
			<section className="auth-sample" aria-label="Sample dashboard">
				<div>
					<strong>Just looking around?</strong>
					<p>Explore example devices and activity. No private data is shown.</p>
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
			<SourceLink />
		</main>
	);
}

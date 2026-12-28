import { useState } from "react";
import { authClient } from "#/lib/auth-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type AccessProps = {
	mode: "sign-in" | "reset";
	onCancel: () => void;
	onComplete: (message: string, data: unknown) => void;
};

export function EmailOtpAccess({ mode, onCancel, onComplete }: AccessProps) {
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	const [password, setPassword] = useState("");
	const [confirmation, setConfirmation] = useState("");
	const [sent, setSent] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	async function requestCode() {
		if (busy) return;
		setBusy(true);
		setError("");
		const result =
			mode === "sign-in"
				? await authClient.emailOtp.sendVerificationOtp({
						email,
						type: "sign-in",
					})
				: await authClient.emailOtp.requestPasswordReset({ email });
		if (result.error)
			setError(result.error.message || "Could not send the verification code.");
		else {
			setSent(true);
			setCode("");
		}
		setBusy(false);
	}

	async function verify(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		if (mode === "reset") {
			if (password.length < 12 || password.length > 128) {
				setError("Use 12–128 characters.");
				return;
			}
			if (password !== confirmation) {
				setError("Passwords don’t match. Enter the same password twice.");
				return;
			}
		}
		setBusy(true);
		setError("");
		const result =
			mode === "sign-in"
				? await authClient.signIn.emailOtp({ email, otp: code.trim() })
				: await authClient.emailOtp.resetPassword({
						email,
						otp: code.trim(),
						password,
					});
		if (result.error)
			setError(
				result.error.message ||
					"That code was not accepted. Check it or request a new code.",
			);
		else
			onComplete(
				mode === "sign-in"
					? "Signed in with your email code."
					: "Password updated. Sign in with your new password.",
				result.data,
			);
		setBusy(false);
	}

	return (
		<>
			{!sent ? (
				<form
					className="auth-form"
					onSubmit={(event) => {
						event.preventDefault();
						void requestCode();
					}}
				>
					<Label htmlFor="otp-email">Email</Label>
					<Input
						id="otp-email"
						type="email"
						autoComplete="username"
						value={email}
						onChange={(event) => setEmail(event.target.value)}
						autoFocus
						required
					/>
					<Button className="h-12 w-full" disabled={busy || !email}>
						{busy ? "Sending…" : "Send verification code"}
					</Button>
				</form>
			) : (
				<form className="auth-form" onSubmit={verify}>
					<p className="auth-hint">
						If an account matches <strong>{email}</strong>, a six-digit code has
						been sent. It expires in five minutes.
					</p>
					<Label htmlFor="email-otp-code">6-digit code</Label>
					<Input
						id="email-otp-code"
						className="h-12 text-center font-mono text-lg tracking-widest"
						value={code}
						onChange={(event) => setCode(event.target.value)}
						autoComplete="one-time-code"
						inputMode="numeric"
						pattern="[0-9]{6}"
						maxLength={6}
						autoFocus
						required
					/>
					{mode === "reset" && (
						<>
							<Label htmlFor="otp-new-password">New password</Label>
							<Input
								id="otp-new-password"
								type="password"
								autoComplete="new-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
								minLength={12}
								maxLength={128}
								required
							/>
							<Label htmlFor="otp-confirm-password">Confirm password</Label>
							<Input
								id="otp-confirm-password"
								type="password"
								autoComplete="new-password"
								value={confirmation}
								onChange={(event) => setConfirmation(event.target.value)}
								minLength={12}
								maxLength={128}
								required
							/>
						</>
					)}
					<Button className="h-12 w-full" disabled={busy || code.length !== 6}>
						{busy
							? "Verifying…"
							: mode === "sign-in"
								? "Verify and sign in"
								: "Update password"}
					</Button>
					<Button
						type="button"
						variant="ghost"
						className="h-11 w-full"
						disabled={busy}
						onClick={() => void requestCode()}
					>
						Resend code
					</Button>
				</form>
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
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</>
	);
}

type SettingsProps = {
	email: string;
	verified: boolean;
};

export function EmailOtpSettings({ email, verified }: SettingsProps) {
	const { refetch } = authClient.useSession();
	const [newEmail, setNewEmail] = useState("");
	const [currentCode, setCurrentCode] = useState("");
	const [newCode, setNewCode] = useState("");
	const [stage, setStage] = useState<"idle" | "current" | "new">("idle");
	const [verifyCurrent, setVerifyCurrent] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");

	async function sendCurrentVerification(forChange = false) {
		setBusy(true);
		setError("");
		const result = await authClient.emailOtp.sendVerificationOtp({
			email,
			type: "email-verification",
		});
		if (result.error)
			setError(result.error.message || "Could not send the verification code.");
		else if (forChange) setStage("current");
		else setVerifyCurrent(true);
		setBusy(false);
	}

	async function verifyEmail(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy(true);
		setError("");
		const result = await authClient.emailOtp.verifyEmail({
			email,
			otp: currentCode.trim(),
		});
		if (result.error)
			setError(
				result.error.message || "That verification code was not accepted.",
			);
		else {
			setCurrentCode("");
			setVerifyCurrent(false);
			setNotice("Email verified.");
			await refetch();
		}
		setBusy(false);
	}

	async function startChange(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy(true);
		setError("");
		const result = await authClient.emailOtp.requestEmailChange({
			newEmail,
			...(verified ? { otp: currentCode.trim() } : {}),
		});
		if (result.error)
			setError(result.error.message || "Could not start the email change.");
		else {
			setStage("new");
			setNewCode("");
			setNotice("Enter the code sent to your new email address.");
		}
		setBusy(false);
	}

	async function completeChange(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy(true);
		setError("");
		const result = await authClient.emailOtp.changeEmail({
			newEmail,
			otp: newCode.trim(),
		});
		if (result.error)
			setError(result.error.message || "That new-email code was not accepted.");
		else {
			setStage("idle");
			setNewEmail("");
			setNewCode("");
			setCurrentCode("");
			setNotice("Email address updated.");
			await refetch();
		}
		setBusy(false);
	}

	if (verifyCurrent)
		return (
			<form className="auth-form compact" onSubmit={verifyEmail}>
				<h3>Verify current email</h3>
				<Label htmlFor="otp-current-verification">6-digit code</Label>
				<Input
					id="otp-current-verification"
					value={currentCode}
					onChange={(event) => setCurrentCode(event.target.value)}
					autoComplete="one-time-code"
					inputMode="numeric"
					pattern="[0-9]{6}"
					maxLength={6}
					autoFocus
					required
				/>
				<Button className="h-11" disabled={busy || currentCode.length !== 6}>
					Verify email
				</Button>
				{error && (
					<p className="auth-error" role="alert">
						{error}
					</p>
				)}
			</form>
		);

	return (
		<div className="auth-form compact">
			<h3>Use a one-time email code</h3>
			{!verified && stage === "idle" && (
				<Button
					type="button"
					variant="ghost"
					className="h-11"
					disabled={busy}
					onClick={() => void sendCurrentVerification()}
				>
					Send current-email verification code
				</Button>
			)}
			{stage !== "new" && (
				<form className="auth-form compact" onSubmit={startChange}>
					<Label htmlFor="otp-new-email">New email</Label>
					<Input
						id="otp-new-email"
						type="email"
						value={newEmail}
						onChange={(event) => setNewEmail(event.target.value)}
						maxLength={254}
						required
					/>
					{verified && (
						<>
							<Label htmlFor="otp-current-email-code">Current-email code</Label>
							<Input
								id="otp-current-email-code"
								value={currentCode}
								onChange={(event) => setCurrentCode(event.target.value)}
								autoComplete="one-time-code"
								inputMode="numeric"
								pattern="[0-9]{6}"
								maxLength={6}
								required
							/>
							<Button
								type="button"
								variant="ghost"
								className="h-11"
								disabled={busy}
								onClick={() => void sendCurrentVerification(true)}
							>
								Send current-email code
							</Button>
						</>
					)}
					<Button className="h-11" disabled={busy || !newEmail}>
						Send new-email code
					</Button>
				</form>
			)}
			{stage === "new" && (
				<form className="auth-form compact" onSubmit={completeChange}>
					<Label htmlFor="otp-new-email-code">New-email code</Label>
					<Input
						id="otp-new-email-code"
						value={newCode}
						onChange={(event) => setNewCode(event.target.value)}
						autoComplete="one-time-code"
						inputMode="numeric"
						pattern="[0-9]{6}"
						maxLength={6}
						autoFocus
						required
					/>
					<Button className="h-11" disabled={busy || newCode.length !== 6}>
						Confirm email change
					</Button>
				</form>
			)}
			{notice && <output className="auth-success">{notice}</output>}
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</div>
	);
}

import { useState } from "react";
import { authClient } from "#/lib/auth-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type ResetProps = {
	onCancel: () => void;
	onComplete: (message: string) => void;
};

export function PhonePasswordReset({ onCancel, onComplete }: ResetProps) {
	const [phone, setPhone] = useState("");
	const [code, setCode] = useState("");
	const [password, setPassword] = useState("");
	const [confirmation, setConfirmation] = useState("");
	const [sent, setSent] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	async function request(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		const result = await authClient.phoneNumber.requestPasswordReset({
			phoneNumber: phone,
		});
		if (result.error)
			setError(result.error.message || "Could not send the SMS code.");
		else {
			setSent(true);
			setCode("");
		}
		setBusy(false);
	}

	async function reset(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		if (password.length < 12 || password.length > 128) {
			setError("Use 12–128 characters.");
			return;
		}
		if (password !== confirmation) {
			setError("Passwords don’t match. Enter the same password twice.");
			return;
		}
		setBusy(true);
		setError("");
		const result = await authClient.phoneNumber.resetPassword({
			phoneNumber: phone,
			otp: code.trim(),
			newPassword: password,
		});
		if (result.error)
			setError(result.error.message || "That SMS code was not accepted.");
		else onComplete("Password updated. Sign in with your new password.");
		setBusy(false);
	}

	return (
		<>
			{!sent ? (
				<form className="auth-form" onSubmit={request}>
					<Label htmlFor="phone-reset-number">Phone number</Label>
					<Input
						id="phone-reset-number"
						type="tel"
						autoComplete="tel"
						placeholder="+15551234567"
						pattern="\+[1-9][0-9]{7,14}"
						value={phone}
						onChange={(event) => setPhone(event.target.value)}
						autoFocus
						required
					/>
					<p className="auth-hint">
						Use E.164 format, including + and country code.
					</p>
					<Button className="h-12 w-full" disabled={busy || !phone}>
						{busy ? "Sending…" : "Send SMS code"}
					</Button>
				</form>
			) : (
				<form className="auth-form" onSubmit={reset}>
					<p className="auth-hint">
						If an account matches {phone}, a six-digit code has been sent.
					</p>
					<Label htmlFor="phone-reset-code">6-digit SMS code</Label>
					<Input
						id="phone-reset-code"
						value={code}
						onChange={(event) => setCode(event.target.value)}
						autoComplete="one-time-code"
						inputMode="numeric"
						pattern="[0-9]{6}"
						maxLength={6}
						autoFocus
						required
					/>
					<Label htmlFor="phone-new-password">New password</Label>
					<Input
						id="phone-new-password"
						type="password"
						autoComplete="new-password"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
						minLength={12}
						maxLength={128}
						required
					/>
					<Label htmlFor="phone-confirm-password">Confirm password</Label>
					<Input
						id="phone-confirm-password"
						type="password"
						autoComplete="new-password"
						value={confirmation}
						onChange={(event) => setConfirmation(event.target.value)}
						minLength={12}
						maxLength={128}
						required
					/>
					<Button className="h-12 w-full" disabled={busy || code.length !== 6}>
						{busy ? "Updating…" : "Update password"}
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
	phoneNumber: string | null;
	verified: boolean;
};

export function PhoneSettings({ phoneNumber, verified }: SettingsProps) {
	const { refetch } = authClient.useSession();
	const [phone, setPhone] = useState(phoneNumber ?? "");
	const [code, setCode] = useState("");
	const [sent, setSent] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");

	async function send(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy(true);
		setError("");
		const result = await authClient.phoneNumber.sendOtp({ phoneNumber: phone });
		if (result.error)
			setError(result.error.message || "Could not send the SMS code.");
		else {
			setSent(true);
			setNotice("If the number is eligible, a six-digit code has been sent.");
		}
		setBusy(false);
	}

	async function verify(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setBusy(true);
		setError("");
		const result = await authClient.phoneNumber.verify({
			phoneNumber: phone,
			code: code.trim(),
			disableSession: true,
			updatePhoneNumber: true,
		});
		if (result.error)
			setError(result.error.message || "That SMS code was not accepted.");
		else {
			setSent(false);
			setCode("");
			setNotice("Phone number verified. Your existing session is unchanged.");
			await refetch();
		}
		setBusy(false);
	}

	return (
		<div className="auth-form compact">
			<h3>Phone sign-in</h3>
			<p className="hub-caption">
				{phoneNumber
					? `${phoneNumber} · ${verified ? "Verified" : "Verification pending"}`
					: "Add and verify a phone number to enable phone/password sign-in."}
			</p>
			<form className="auth-form compact" onSubmit={sent ? verify : send}>
				<Label htmlFor="account-phone">Phone number</Label>
				<Input
					id="account-phone"
					type="tel"
					autoComplete="tel"
					placeholder="+15551234567"
					pattern="\+[1-9][0-9]{7,14}"
					value={phone}
					onChange={(event) => {
						setPhone(event.target.value);
						setSent(false);
					}}
					required
				/>
				{sent && (
					<>
						<Label htmlFor="account-phone-code">6-digit SMS code</Label>
						<Input
							id="account-phone-code"
							value={code}
							onChange={(event) => setCode(event.target.value)}
							autoComplete="one-time-code"
							inputMode="numeric"
							pattern="[0-9]{6}"
							maxLength={6}
							autoFocus
							required
						/>
					</>
				)}
				<Button className="h-11" disabled={busy || !phone}>
					{busy ? "Please wait…" : sent ? "Verify phone" : "Send SMS code"}
				</Button>
			</form>
			{phoneNumber && (
				<Button
					type="button"
					variant="ghost"
					className="h-11"
					disabled={busy}
					onClick={async () => {
						if (!window.confirm("Remove this phone number from your account?"))
							return;
						setBusy(true);
						setError("");
						const result = await authClient.updateUser({ phoneNumber: null });
						if (result.error)
							setError(
								result.error.message || "Could not remove the phone number.",
							);
						else {
							setPhone("");
							setSent(false);
							setNotice("Phone number removed.");
							await refetch();
						}
						setBusy(false);
					}}
				>
					Remove phone number
				</Button>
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

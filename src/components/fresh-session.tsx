import { ShieldCheck } from "lucide-react";
import { Dialog } from "radix-ui";
import { useState } from "react";
import { authClient } from "#/lib/auth-client";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export function isFreshSessionError(error: unknown): boolean {
	return (
		!!error &&
		typeof error === "object" &&
		"code" in error &&
		error.code === "SESSION_NOT_FRESH"
	);
}

type Props = {
	email: string;
	onCancel: () => void;
	onVerified: () => Promise<void>;
};

export function FreshSessionDialog({ email, onCancel, onVerified }: Props) {
	const [password, setPassword] = useState("");
	const [challenge, setChallenge] = useState(false);
	const [method, setMethod] = useState<"totp" | "recovery">("totp");
	const [code, setCode] = useState("");
	const [trustDevice, setTrustDevice] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	async function verifyPassword(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		try {
			const result = await authClient.signIn.email({ email, password });
			if (result.error) {
				setError(
					result.error.message ||
						"Sign in again to confirm this security change.",
				);
				return;
			}
			if (
				result.data &&
				"twoFactorRedirect" in result.data &&
				result.data.twoFactorRedirect
			) {
				setPassword("");
				setChallenge(true);
				return;
			}
			await onVerified();
		} catch {
			setError(
				"Could not verify your identity. Check the connection and retry.",
			);
		} finally {
			setBusy(false);
		}
	}

	async function verifySecondFactor(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy || !code.trim()) return;
		setBusy(true);
		setError("");
		try {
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
							? "That authenticator code was not accepted. Check your device time and retry."
							: "That recovery code was not accepted. Each code can be used once."),
				);
				return;
			}
			await onVerified();
		} catch {
			setError(
				"Could not verify your identity. Check the connection and retry.",
			);
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog.Root
			open
			onOpenChange={(open) => {
				if (!open && !busy) onCancel();
			}}
		>
			<Dialog.Portal>
				<Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs" />
				<Dialog.Content className="hub-dialog" aria-busy={busy}>
					<div className="auth-icon" aria-hidden>
						<ShieldCheck />
					</div>
					<Dialog.Title className="hub-heading mt-4">
						Confirm it’s you
					</Dialog.Title>
					<Dialog.Description className="hub-caption mt-1">
						This security action needs a recent sign-in. Your current workspace
						stays open while you verify.
					</Dialog.Description>
					{challenge ? (
						<form className="auth-form mt-5" onSubmit={verifySecondFactor}>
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
							<Label htmlFor="fresh-second-factor">
								{method === "totp"
									? "6-digit authenticator code"
									: "Recovery code"}
							</Label>
							<Input
								id="fresh-second-factor"
								className="h-12 text-center font-mono text-lg tracking-widest"
								value={code}
								onChange={(event) => setCode(event.target.value)}
								autoComplete="one-time-code"
								inputMode={method === "totp" ? "numeric" : "text"}
								pattern={method === "totp" ? "[0-9]{6}" : undefined}
								maxLength={method === "totp" ? 6 : 64}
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
								{busy ? "Verifying…" : "Verify and continue"}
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
								Back to password
							</Button>
						</form>
					) : (
						<form className="auth-form mt-5" onSubmit={verifyPassword}>
							<Label htmlFor="fresh-email">Email</Label>
							<Input
								id="fresh-email"
								type="email"
								autoComplete="username"
								value={email}
								readOnly
							/>
							<Label htmlFor="fresh-password">Current password</Label>
							<Input
								id="fresh-password"
								type="password"
								autoComplete="current-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
								autoFocus
								required
							/>
							<Button className="h-12 w-full" disabled={busy || !password}>
								{busy ? "Signing in…" : "Sign in and continue"}
							</Button>
						</form>
					)}
					{error && (
						<p className="auth-error" role="alert">
							{error}
						</p>
					)}
					<Button
						type="button"
						variant="ghost"
						className="mt-2 h-11 w-full"
						disabled={busy}
						onClick={onCancel}
					>
						Cancel
					</Button>
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}

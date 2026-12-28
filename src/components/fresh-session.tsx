import { ShieldCheck } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useState } from "react";
import { type AuthSession, authClient } from "#/lib/auth-client";
import { clearExpectedOrganization } from "#/lib/owner-request";
import {
	beginReauth,
	endReauth,
	isReauthenticating,
	releaseReauth,
	useWorkspaceSession,
} from "#/lib/session-reauth";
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

/** Wait until this page has the new session, and say whether it is the same person's, in the same organization. */
async function sameWorkspaceOpened(before: AuthSession): Promise<boolean> {
	const session = authClient.$store.atoms.session;
	// Better Auth also refreshes shortly after each step, which can cancel a refresh started here.
	for (let attempt = 0; attempt < 3; attempt++) {
		await session.get().refetch();
		const { data, error }: { data: AuthSession | null; error: unknown } =
			session.get();
		if (data && !error && data.session.id !== before.session.id)
			return (
				data.user.id === before.user.id &&
				data.access?.organization?.id === before.access?.organization?.id
			);
	}
	throw new Error("The new session could not be read");
}

type Props = {
	email: string;
	onCancel: () => void;
	/** Runs once the new session is open in the organization the page shows; never after a refusal. */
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
	const { data: live, refetch } = authClient.useSession();
	const session = useWorkspaceSession(live);
	useEffect(() => endReauth, []);

	function cancel() {
		const held = isReauthenticating();
		endReauth();
		onCancel();
		// The challenge may have ended the session: the page has to find out.
		if (held) void refetch();
	}

	async function finish() {
		if (!session) return;
		let same: boolean;
		try {
			same = await sameWorkspaceOpened(session);
		} catch {
			// The code is used up, so only a new sign-in can go on from here.
			setChallenge(false);
			setCode("");
			setPassword("");
			setError(
				"You are verified, but the hub did not answer. Sign in once more to finish.",
			);
			return;
		}
		// Somebody signed out meanwhile, here or in another tab.
		if (!isReauthenticating()) return;
		if (!same) {
			// No longer a member there: the page moves to what the hub opened, and nothing is retried.
			clearExpectedOrganization();
			endReauth();
			onCancel();
			return;
		}
		endReauth();
		await onVerified();
	}

	async function verifyPassword(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		setBusy(true);
		setError("");
		const hold = session ? beginReauth(session) : undefined;
		try {
			const result = await authClient.signIn.email({ email, password });
			if (result.error) {
				releaseReauth(hold);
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
			await finish();
		} catch {
			releaseReauth(hold);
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
			await finish();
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
				if (!open && !busy) cancel();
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
						{challenge
							? "Your workspace stays open while you verify. If you cancel now, you are signed out of this browser."
							: "This security action needs a recent sign-in. Your current workspace stays open while you verify."}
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
						onClick={cancel}
					>
						Cancel
					</Button>
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}

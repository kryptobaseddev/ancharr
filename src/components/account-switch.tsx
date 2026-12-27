import { Plus, RefreshCw, Trash2, UserRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type AuthSession, authClient } from "#/lib/auth-client";
import { clearPrivateOfflineSnapshot } from "#/lib/offline-snapshot";
import { useOnlineStatus } from "#/lib/offline-status";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { Button } from "./ui/button";

type DeviceSession = NonNullable<
	Awaited<ReturnType<typeof authClient.multiSession.listDeviceSessions>>["data"]
>[number];

type Props = {
	session: AuthSession;
	onAddAccount: () => void;
};

export function AccountSwitch({ session, onAddAccount }: Props) {
	const { refetch } = authClient.useSession();
	const [items, setItems] = useState<DeviceSession[]>();
	const [busy, setBusy] = useState("");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const online = useOnlineStatus();
	const writesDisabled = !!busy || !online;

	const load = useCallback(async () => {
		const result = await authClient.multiSession.listDeviceSessions();
		if (result.error) {
			setError(result.error.message || "Could not load accounts.");
			return false;
		}
		setItems(result.data ?? []);
		return true;
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	async function change(
		key: string,
		work: () => Promise<{ error: { message?: string } | null }>,
		message: string,
	) {
		if (writesDisabled) return;
		clearPrivateOfflineSnapshot({ keepOwner: true });
		setBusy(key);
		setError("");
		setNotice("");
		try {
			const result = await work();
			if (result.error) {
				setError(result.error.message || "The account change was refused.");
				return;
			}
			await refetch();
			await load();
			setNotice(message);
		} catch {
			setError("Could not reach the hub. Try again.");
		} finally {
			setBusy("");
		}
	}

	const currentListed = items?.some((item) => item.user.id === session.user.id);

	return (
		<section
			className="hub-card auth-settings-section"
			aria-labelledby="accounts-title"
		>
			<header>
				<div>
					<h2 id="accounts-title" className="hub-heading">
						Accounts on this browser
					</h2>
					<p className="hub-caption">
						Switch accounts without mixing their private workspaces.
					</p>
				</div>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={writesDisabled}
					onClick={() => void load()}
				>
					<RefreshCw aria-hidden className="size-4" /> Refresh
				</Button>
			</header>
			<OfflineReadOnlyNotice message="Switching, adding, or removing browser accounts is disabled while offline." />
			{!items && !error && <p className="hub-caption">Loading accounts…</p>}
			{items && !currentListed && (
				<p className="auth-hint">
					Sign out and sign in again before adding an account so this account
					stays available for switching.
				</p>
			)}
			<ul className="divide-y">
				{items?.map((item) => {
					const active = item.user.id === session.user.id;
					return (
						<li
							key={item.session.token}
							className="flex flex-wrap items-center gap-3 py-3"
						>
							<UserRound aria-hidden className="size-5 shrink-0" />
							<div className="min-w-0 flex-1">
								<p className="font-medium">
									{item.user.name}
									{active ? " · active" : ""}
								</p>
								<p className="break-all text-sm text-muted-foreground">
									{item.user.email}
								</p>
							</div>
							{!active && (
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={writesDisabled}
									onClick={() =>
										void change(
											`switch:${item.session.token}`,
											() =>
												authClient.multiSession.setActive({
													sessionToken: item.session.token,
												}),
											`Switched to ${item.user.name}.`,
										)
									}
								>
									Switch
								</Button>
							)}
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={writesDisabled}
								aria-label={`Remove ${item.user.name} from this browser`}
								onClick={() => {
									if (
										!window.confirm(
											`Remove ${item.user.name} from this browser? This signs out that account here.`,
										)
									)
										return;
									void change(
										`revoke:${item.session.token}`,
										() =>
											authClient.multiSession.revoke({
												sessionToken: item.session.token,
											}),
										`Removed ${item.user.name} from this browser.`,
									);
								}}
							>
								<Trash2 aria-hidden className="size-4" /> Remove
							</Button>
						</li>
					);
				})}
			</ul>
			<Button
				type="button"
				variant="outline"
				className="h-11"
				disabled={writesDisabled || !currentListed}
				onClick={onAddAccount}
			>
				<Plus aria-hidden /> Add another account
			</Button>
			<output aria-live="polite" className="block min-h-5 text-sm">
				{notice}
			</output>
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { type AuthSession, authClient } from "#/lib/auth-client";
import type { WorkspaceRead } from "#/lib/kb/workspace-query";
import {
	clearPrivateOfflineSnapshot,
	formatSnapshotTimestamp,
	normalizeSessionExpiresAt,
	readPrivateOfflineSnapshot,
	setActiveSnapshotOwner,
	syncActiveOwnerOfflineSnapshot,
	usePrivateOfflineSnapshot,
	useSessionExpired,
} from "#/lib/offline-snapshot";
import { useOnlineStatus } from "#/lib/offline-status";
import { managesHub } from "#/lib/organization-access";
import { sessionConfirmedSignedOut } from "#/lib/push-client";

interface InstallPromptEvent extends Event {
	prompt: () => Promise<unknown>;
}

/** Every private query root a person can hold; sign-out, account or organization switch, lost rights and expiry all purge this list. */
export function ownerPrivateQueryKeys(ownerId: string) {
	return [
		["workspace-archive", ownerId],
		["workspace-archive", ownerId, "db", "devices"],
		["providers", ownerId],
		["routines", ownerId],
		["setup-agent", ownerId],
		["setup-model", ownerId],
		["hub-ai", ownerId],
		["media-requests", ownerId],
		["downloads-control", ownerId],
		["tailscale-tagging-capability", ownerId],
		["scene-control", ownerId],
		["pins", ownerId],
	] as const;
}

/**
 * Purge persisted offline snapshot and cancel+remove all owner-scoped private queries
 * on local session expiry, or when the person's organization or rights changed, so in-flight reads
 * cannot repopulate TanStack Query or storage. All of it is gone before the first await.
 */
export async function purgeExpiredOwnerWorkspace(
	queryClient: QueryClient,
	ownerId?: string,
): Promise<void> {
	clearPrivateOfflineSnapshot();
	if (!ownerId) return;
	const keys = ownerPrivateQueryKeys(ownerId);
	const cancelled = keys.map((queryKey) =>
		queryClient.cancelQueries({ queryKey }),
	);
	for (const queryKey of keys) {
		queryClient.removeQueries({ queryKey });
	}
	await Promise.all(cancelled);
}

function isOwnerAdmin(session: AuthSession | null | undefined): boolean {
	if (!session || session.user.isAnonymous) return false;
	return managesHub(session);
}

function isWorkspaceArchiveKey(
	key: readonly unknown[],
): key is ["workspace-archive", string] {
	return (
		key.length === 2 &&
		key[0] === "workspace-archive" &&
		typeof key[1] === "string" &&
		key[1] !== "signed-out"
	);
}

export function PwaManager() {
	const installPrompt = useRef<InstallPromptEvent | null>(null);
	const [installAvailable, setInstallAvailable] = useState(false);
	const [installing, setInstalling] = useState(false);
	const [updateReady, setUpdateReady] = useState(false);
	const [announcement, setAnnouncement] = useState("");
	const online = useOnlineStatus();
	const snapshot = usePrivateOfflineSnapshot();
	const queryClient = useQueryClient();
	const sessionState = authClient.useSession();
	const { data: knownSession, refetch: refetchSession } = sessionState;
	const expired = useSessionExpired(knownSession?.session?.expiresAt);
	const session = expired ? null : knownSession;
	const expiredUserId =
		expired && !knownSession?.user.isAnonymous
			? knownSession?.user.id
			: undefined;
	const signedOutConfirmed = sessionConfirmedSignedOut(sessionState);
	const wasOnline = useRef(online);
	const previousUserId = useRef<string | undefined>(undefined);
	const previousSessionId = useRef<string | undefined>(undefined);

	const ownerId =
		session && isOwnerAdmin(session) ? session.user.id : undefined;
	const previousAccess = useRef<
		{ userId: string; organizationId?: string; manages: boolean } | undefined
	>(undefined);
	const sessionId = session?.session?.id;
	const organizationId = session?.access?.organization?.id;
	const sessionExpiresAt = normalizeSessionExpiresAt(
		session?.session?.expiresAt,
	);
	const ownerName = session?.user.name || "Owner";

	// Keep the private offline snapshot strictly scoped to the active unexpired owner session.
	useEffect(() => {
		const currentUserId = session?.user.isAnonymous
			? undefined
			: session?.user.id;
		const userChanged =
			previousUserId.current !== undefined &&
			currentUserId !== undefined &&
			previousUserId.current !== currentUserId;
		const sessionChanged =
			previousSessionId.current !== undefined &&
			sessionId !== undefined &&
			previousSessionId.current !== sessionId;
		previousUserId.current = currentUserId;
		previousSessionId.current = sessionId;

		if (userChanged || sessionChanged) {
			clearPrivateOfflineSnapshot();
		}
		if (currentUserId) {
			const before = previousAccess.current;
			previousAccess.current = {
				userId: currentUserId,
				organizationId,
				manages: !!ownerId,
			};
			// Switched, removed, or no longer managing: nothing read before may be shown or saved again.
			if (
				before?.userId === currentUserId &&
				((before.organizationId && before.organizationId !== organizationId) ||
					(before.manages && !ownerId))
			)
				void purgeExpiredOwnerWorkspace(queryClient, currentUserId);
		}

		if (signedOutConfirmed || expired) {
			setActiveSnapshotOwner(null);
			return;
		}
		if (!session) {
			// While offline or loading, purge if expired locally; do not wipe a valid unexpired snapshot on a transient network error.
			readPrivateOfflineSnapshot();
			return;
		}
		if (!ownerId || !sessionId || !organizationId || !sessionExpiresAt) {
			// Anonymous visitors, non-admin members, and sessions without an organization or valid expiry never retain an owner snapshot.
			setActiveSnapshotOwner(null);
			return;
		}

		setActiveSnapshotOwner({
			userId: ownerId,
			sessionId,
			organizationId,
			ownerName,
			sessionExpiresAt,
		});
		const queryKey = ["workspace-archive", ownerId] as const;
		const state = queryClient.getQueryState<WorkspaceRead>(queryKey);
		if (
			state?.status === "success" &&
			state.data?.userId === ownerId &&
			state.data.archive
		) {
			syncActiveOwnerOfflineSnapshot(
				ownerId,
				state.data.organizationId,
				state.data.archive,
				new Date(state.dataUpdatedAt || Date.now()).toISOString(),
			);
		}
	}, [
		expired,
		organizationId,
		ownerId,
		ownerName,
		queryClient,
		session,
		sessionExpiresAt,
		sessionId,
		signedOutConfirmed,
	]);

	// The session ended, by its own clock when offline: remove what this browser holds for that
	// person. Another tab may have extended the session, so ask the hub when it can answer.
	useEffect(() => {
		if (!expiredUserId) return;
		void purgeExpiredOwnerWorkspace(queryClient, expiredUserId);
		setAnnouncement(
			"Your session expired. Saved offline data has been cleared.",
		);
		if (online) void refetchSession();
	}, [expiredUserId, online, queryClient, refetchSession]);

	// The 24-hour limit ends the saved copy only. Looking again at that time removes it, because
	// reading a copy that is too old does. The person stays signed in, and what is open stays open.
	useSessionExpired(snapshot?.expiresAt);

	// Mirror workspace query cache updates and removals (including sample-mode switches).
	useEffect(() => {
		return queryClient.getQueryCache().subscribe((event) => {
			const key = event.query.queryKey;
			if (!isWorkspaceArchiveKey(key)) return;
			const queryUserId = key[1];
			if (event.type === "removed") {
				if (ownerId && ownerId !== queryUserId) return;
				clearPrivateOfflineSnapshot({ keepOwner: ownerId === queryUserId });
				return;
			}
			if (
				event.type === "updated" &&
				event.action.type === "success" &&
				event.action.manual &&
				ownerId === queryUserId &&
				event.query.state.status === "success"
			) {
				const data = event.query.state.data as
					| Partial<WorkspaceRead>
					| undefined;
				if (data?.userId === ownerId && data.archive) {
					syncActiveOwnerOfflineSnapshot(
						ownerId,
						data.organizationId,
						data.archive,
						new Date(
							event.query.state.dataUpdatedAt || Date.now(),
						).toISOString(),
					);
				}
			}
		});
	}, [ownerId, queryClient]);

	// Announce offline/online transitions and refresh stale queries on reconnect.
	useEffect(() => {
		if (wasOnline.current === online) return;
		wasOnline.current = online;
		if (!online) {
			setAnnouncement(
				"You are offline. What you see is the last known state, and changes are disabled.",
			);
		} else {
			setAnnouncement("Connection restored. Refreshing workspace.");
			void refetchSession();
			void queryClient.invalidateQueries({ refetchType: "active" });
		}
	}, [online, queryClient, refetchSession]);

	useEffect(() => {
		const onInstallPrompt = (event: Event) => {
			event.preventDefault();
			installPrompt.current = event as InstallPromptEvent;
			setInstallAvailable(true);
		};
		const onInstalled = () => {
			installPrompt.current = null;
			setInstallAvailable(false);
			setAnnouncement("Ancharr is installed.");
		};

		window.addEventListener("beforeinstallprompt", onInstallPrompt);
		window.addEventListener("appinstalled", onInstalled);
		return () => {
			window.removeEventListener("beforeinstallprompt", onInstallPrompt);
			window.removeEventListener("appinstalled", onInstalled);
		};
	}, []);

	useEffect(() => {
		if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;

		let disposed = false;
		let registration: ServiceWorkerRegistration | undefined;
		let installingWorker: ServiceWorker | null = null;

		const onWorkerStateChange = () => {
			if (
				!disposed &&
				installingWorker?.state === "installed" &&
				navigator.serviceWorker.controller
			) {
				setUpdateReady(true);
				setAnnouncement(
					"An Ancharr update is ready. Close all Ancharr tabs to finish updating.",
				);
			}
		};
		const onUpdateFound = () => {
			installingWorker?.removeEventListener("statechange", onWorkerStateChange);
			installingWorker = registration?.installing ?? null;
			installingWorker?.addEventListener("statechange", onWorkerStateChange);
		};
		const register = () => {
			navigator.serviceWorker
				.register("/sw.js", { scope: "/" })
				.then((value) => {
					if (disposed) return;
					registration = value;
					if (value.waiting && navigator.serviceWorker.controller) {
						setUpdateReady(true);
						setAnnouncement(
							"An Ancharr update is ready. Close all Ancharr tabs to finish updating.",
						);
					}
					value.addEventListener("updatefound", onUpdateFound);
				})
				.catch(() => undefined);
		};

		if (document.readyState === "complete") register();
		else window.addEventListener("load", register, { once: true });

		return () => {
			disposed = true;
			window.removeEventListener("load", register);
			registration?.removeEventListener("updatefound", onUpdateFound);
			installingWorker?.removeEventListener("statechange", onWorkerStateChange);
		};
	}, []);

	async function requestInstall() {
		const prompt = installPrompt.current;
		if (!prompt) return;

		setInstalling(true);
		try {
			await prompt.prompt();
		} catch {
			setAnnouncement("Installation is unavailable in this browser.");
		} finally {
			installPrompt.current = null;
			setInstallAvailable(false);
			setInstalling(false);
		}
	}

	const matchingSnapshot =
		snapshot &&
		ownerId &&
		sessionId &&
		snapshot.userId === ownerId &&
		snapshot.sessionId === sessionId
			? snapshot
			: null;
	const stamp = matchingSnapshot
		? formatSnapshotTimestamp(matchingSnapshot.capturedAt)
		: null;
	const showPanel = !online || updateReady || installAvailable;

	return (
		<>
			<output className="sr-only" aria-live="polite" aria-atomic="true">
				{announcement}
			</output>
			{showPanel && (
				<aside className="pwa-panel" aria-label="Ancharr app controls">
					{!online && (
						<div className="pwa-item" data-offline-banner="true">
							<div className="pwa-copy">
								<strong>Offline · Read-only</strong>
								<p>
									{stamp && matchingSnapshot ? (
										<>
											Showing saved owner snapshot from{" "}
											<time dateTime={matchingSnapshot.capturedAt}>
												{stamp.label}
											</time>
											. Changes are disabled until connectivity returns.
										</>
									) : (
										"Changes are disabled until connectivity returns."
									)}
								</p>
							</div>
						</div>
					)}
					{updateReady && (
						<div className="pwa-item">
							<div className="pwa-copy">
								<strong>Update ready</strong>
								<p>Close all Ancharr tabs to finish updating.</p>
							</div>
							<button type="button" onClick={() => setUpdateReady(false)}>
								Dismiss
							</button>
						</div>
					)}
					{installAvailable && (
						<div className="pwa-item">
							<div className="pwa-copy">
								<strong>Install Ancharr</strong>
								<p>Open your private hub from the home screen.</p>
							</div>
							<div className="pwa-actions">
								<button
									type="button"
									className="pwa-secondary"
									onClick={() => {
										installPrompt.current = null;
										setInstallAvailable(false);
									}}
								>
									Not now
								</button>
								<button
									type="button"
									className="pwa-primary"
									disabled={installing}
									onClick={requestInstall}
								>
									{installing ? "Opening…" : "Install app"}
								</button>
							</div>
						</div>
					)}
				</aside>
			)}
		</>
	);
}

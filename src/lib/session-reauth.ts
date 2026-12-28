import { useSyncExternalStore } from "react";
import type { AuthSession } from "#/lib/auth-client";
import {
	beginSessionRequest,
	subscribePrivateOfflineSnapshot,
} from "#/lib/offline-snapshot";
import { clearExpectedOrganization } from "#/lib/owner-request";

/**
 * Signing in again ends the old session before the second factor is accepted, so the hub says nobody
 * is signed in while the person is still at the challenge. Until they finish or give up, the page
 * keeps the workspace it had, the organization it is pinned to, and with them a pending action and a
 * secret shown once.
 */
let held: AuthSession | null = null;
/** The hub said nobody is signed in while the page was held. */
let ended = false;
let stopWatching: (() => void) | undefined;
/** The hub forgets an unfinished challenge after this long. */
const HOLD_MS = 10 * 60_000;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => void listeners.delete(listener);
}

const notify = () => {
	for (const listener of listeners) listener();
};

/** Before the first request that can end the session. A page that is held already stays as it is. */
export function beginReauth(session: AuthSession): void {
	if (held) return;
	held = session;
	ended = false;
	// A sign-out here or in another tab is meant, unlike the one the challenge causes.
	const { signOutMarker } = beginSessionRequest();
	const unsubscribe = subscribePrivateOfflineSnapshot(() => {
		if (beginSessionRequest().signOutMarker !== signOutMarker) endReauth();
	});
	const until = Date.now() + HOLD_MS;
	const look = () => {
		if (Date.now() >= until) endReauth();
	};
	const timer = setTimeout(endReauth, HOLD_MS);
	window.addEventListener("focus", look);
	document.addEventListener("visibilitychange", look);
	stopWatching = () => {
		unsubscribe();
		clearTimeout(timer);
		window.removeEventListener("focus", look);
		document.removeEventListener("visibilitychange", look);
	};
	notify();
}

/** The page follows the real session again: the new one is open, or the person gave up or signed out. */
export function endReauth(): void {
	if (!held) return;
	held = null;
	stopWatching?.();
	stopWatching = undefined;
	if (ended) clearExpectedOrganization();
	ended = false;
	notify();
}

export const isReauthenticating = (): boolean => held !== null;

/**
 * Whose session the hub last told of, if any. Without one the pin goes, but not under a held page. The
 * page is never held against another person who signed in from another tab.
 */
export function noteSession(userId: string | null): void {
	if (held && userId && userId !== held.user.id) {
		ended = true;
		endReauth();
	} else if (held) ended = !userId;
	else if (!userId) clearExpectedOrganization();
}

/** The password was refused, so the old session was not replaced and the page follows it again. */
export function refuseReauth(): void {
	if (!ended) endReauth();
}

export function useReauthenticating(): boolean {
	return useSyncExternalStore(subscribe, isReauthenticating, () => false);
}

/** The session the page shows. Another person's session is never covered by the one held. */
export function useWorkspaceSession(
	live: AuthSession | null | undefined,
): AuthSession | null | undefined {
	const kept = useSyncExternalStore(
		subscribe,
		() => held,
		() => null,
	);
	return kept && (!live || live.user.id === kept.user.id) ? kept : live;
}

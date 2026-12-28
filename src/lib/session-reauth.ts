import { useSyncExternalStore } from "react";
import type { AuthSession } from "#/lib/auth-client";
import {
	beginSessionRequest,
	subscribePrivateOfflineSnapshot,
} from "#/lib/offline-snapshot";
import { clearExpectedOrganization } from "#/lib/owner-request";

/** One hold of the page. Only the password submission that got it from beginReauth may release it. */
export interface ReauthHold {
	readonly session: AuthSession;
}

/**
 * Signing in again ends the old session before the second factor is accepted, so the hub says nobody
 * is signed in while the person is still at the challenge. Until they finish or give up, the page
 * keeps the workspace it had, the organization it is pinned to, and with them a pending action and a
 * secret shown once.
 */
let held: ReauthHold | null = null;
/** The hub said nobody is signed in while the page was held. */
let ended = false;
/** Whose session the hub last told of. */
let lastUser: string | null = null;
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

/**
 * Before the first request that can end the session. A page that is held already stays as it is, and
 * the caller gets nothing to release.
 */
export function beginReauth(session: AuthSession): ReauthHold | undefined {
	if (held) return;
	const hold: ReauthHold = { session };
	held = hold;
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
	return hold;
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
 * Whose session the hub last told of, if any. Without one, or with another person's, the pin goes, but not under a held page. The
 * page is never held against another person who signed in from another tab.
 */
export function noteSession(userId: string | null): void {
	const another = !!lastUser && lastUser !== userId;
	lastUser = userId;
	if (held && userId && userId !== held.session.user.id) {
		ended = true;
		endReauth();
	} else if (held) ended = !userId;
	else if (!userId || another) clearExpectedOrganization();
}

/**
 * The password that began this hold was refused or could not be sent, so the page follows the real
 * session again. A hold from an earlier password, whose challenge ended the session, stays.
 */
export function releaseReauth(hold: ReauthHold | undefined): void {
	if (hold && held === hold) endReauth();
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
	return kept && (!live || live.user.id === kept.session.user.id)
		? kept.session
		: live;
}

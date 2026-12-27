import { useSyncExternalStore } from "react";

export const OFFLINE_WRITE_MESSAGE =
	"You are offline. Changes are disabled until connectivity returns.";

/** Thrown when a client write is attempted while the browser is offline. */
export class OfflineWriteBlockedError extends Error {
	readonly code = "OFFLINE_WRITE_BLOCKED";

	constructor(message = OFFLINE_WRITE_MESSAGE) {
		super(message);
		this.name = "OfflineWriteBlockedError";
	}
}

export function isOfflineWriteBlockedError(
	error: unknown,
): error is OfflineWriteBlockedError {
	return (
		error instanceof OfflineWriteBlockedError ||
		(!!error &&
			typeof error === "object" &&
			"code" in error &&
			error.code === "OFFLINE_WRITE_BLOCKED")
	);
}

const listeners = new Set<() => void>();
let boundWindow = false;
let forcedOnline: boolean | undefined;

function notifyOnlineListeners() {
	for (const listener of listeners) listener();
}

function ensureWindowListeners() {
	if (
		boundWindow ||
		typeof window === "undefined" ||
		typeof window.addEventListener !== "function"
	)
		return;
	boundWindow = true;
	window.addEventListener("online", notifyOnlineListeners);
	window.addEventListener("offline", notifyOnlineListeners);
}

/** True when the browser reports connectivity (or in non-browser SSR/Node runtimes). */
export function isBrowserOnline(): boolean {
	if (forcedOnline !== undefined) return forcedOnline;
	if (typeof navigator === "undefined") return true;
	return navigator.onLine !== false;
}

/** Subscribe to browser online/offline transitions. */
export function subscribeOnlineStatus(listener: () => void): () => void {
	ensureWindowListeners();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Reactive online flag for UI write suppression and offline notices. */
export function useOnlineStatus(): boolean {
	return useSyncExternalStore(
		subscribeOnlineStatus,
		isBrowserOnline,
		() => forcedOnline ?? true,
	);
}

/** Guard any client write transport so no mutation request is ever sent offline. */
export function assertOnlineForWrite(message = OFFLINE_WRITE_MESSAGE): void {
	if (!isBrowserOnline()) throw new OfflineWriteBlockedError(message);
}

/** Test-only helper to simulate offline/online transitions deterministically. */
export function setOnlineStatusForTests(online: boolean | undefined): void {
	forcedOnline = online;
	notifyOnlineListeners();
}

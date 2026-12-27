import { clearPrivateOfflineSnapshot } from "#/lib/offline-snapshot";
import { assertOnlineForWrite } from "#/lib/offline-status";
import {
	DEFAULT_PUSH_EVENTS,
	type PushConfiguration,
	type PushEvent,
	type PushSubscriptionRecord,
} from "#/lib/push";

export type PushAvailability =
	| { supported: true }
	| { supported: false; reason: string };

export class PushApiError extends Error {
	constructor(
		message: string,
		public readonly status: number,
	) {
		super(message);
	}
}

export function pushAvailability(): PushAvailability {
	if (typeof window === "undefined" || !window.isSecureContext) {
		return {
			supported: false,
			reason:
				"Notifications require HTTPS or localhost in a secure browser context.",
		};
	}
	if (
		!("serviceWorker" in navigator) ||
		!("PushManager" in window) ||
		!("Notification" in window)
	) {
		return {
			supported: false,
			reason: "This browser does not support Web Push notifications.",
		};
	}
	if (Notification.permission === "denied") {
		return {
			supported: false,
			reason:
				"Notifications are blocked. Allow them in this browser's site settings, then reload.",
		};
	}
	return { supported: true };
}

async function apiRequest<T>(
	init?: RequestInit,
	path = "/api/push",
): Promise<T> {
	const method = (init?.method ?? "GET").toUpperCase();
	if (method !== "GET" && method !== "HEAD") assertOnlineForWrite();
	const response = await fetch(path, {
		...init,
		credentials: "same-origin",
		headers: init?.body
			? { "Content-Type": "application/json", ...init.headers }
			: init?.headers,
	});
	if (response.status === 401) clearPrivateOfflineSnapshot();
	const body = (await response.json().catch(() => null)) as {
		error?: unknown;
	} | null;
	if (!response.ok) {
		throw new PushApiError(
			typeof body?.error === "string"
				? body.error
				: "The notification request could not be completed.",
			response.status,
		);
	}
	return body as T;
}

export function loadPushConfiguration(
	withKey = false,
): Promise<PushConfiguration> {
	return apiRequest<PushConfiguration>(
		undefined,
		withKey ? "/api/push?key=1" : "/api/push",
	);
}

function applicationServerKey(publicKey: string): Uint8Array<ArrayBuffer> {
	const padded = publicKey + "=".repeat((4 - (publicKey.length % 4)) % 4);
	const raw = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
	const bytes = new Uint8Array(raw.length);
	for (let index = 0; index < raw.length; index++) {
		bytes[index] = raw.charCodeAt(index);
	}
	return bytes;
}

/** How long Enable waits for the service worker before giving up. */
export const SERVICE_WORKER_READY_TIMEOUT_MS = 10_000;

/** navigator.serviceWorker.ready never settles when no worker registers; bound it. */
async function readyServiceWorker(): Promise<ServiceWorkerRegistration> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			navigator.serviceWorker.ready,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(
								"The notification service worker did not start. Reload this page (or reopen the installed app), then try again.",
							),
						),
					SERVICE_WORKER_READY_TIMEOUT_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export async function getCurrentPushSubscription(): Promise<PushSubscription | null> {
	if (!("serviceWorker" in navigator)) return null;
	const registration = await navigator.serviceWorker.getRegistration();
	return (await registration?.pushManager.getSubscription()) ?? null;
}

export async function loadCurrentPushState(): Promise<{
	subscription: PushSubscription | null;
	record?: PushSubscriptionRecord;
}> {
	const [configuration, subscription] = await Promise.all([
		loadPushConfiguration(),
		getCurrentPushSubscription(),
	]);
	return {
		subscription,
		record: configuration.subscriptions.find(
			(record) => record.endpoint === subscription?.endpoint,
		),
	};
}

export async function subscribeCurrentBrowser(
	events: PushEvent[],
): Promise<PushSubscriptionRecord> {
	const availability = pushAvailability();
	if (!availability.supported) throw new Error(availability.reason);
	if (Notification.permission !== "granted") {
		const permission = await Notification.requestPermission();
		if (permission !== "granted") {
			throw new Error(
				permission === "denied"
					? "Notifications are blocked. Allow them in site settings, then reload."
					: "Notification permission was not granted.",
			);
		}
	}

	const configuration = await loadPushConfiguration(true);
	if (!configuration.publicKey) throw new Error("Web Push is not configured.");
	const registration = await readyServiceWorker();
	let subscription = await registration.pushManager.getSubscription();
	const created = !subscription;
	subscription ??= await registration.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: applicationServerKey(configuration.publicKey),
	});
	try {
		return await apiRequest<PushSubscriptionRecord>({
			method: "POST",
			body: JSON.stringify({
				action: "subscribe",
				subscription: subscription.toJSON(),
				events,
			}),
		});
	} catch (error) {
		if (created) await subscription.unsubscribe().catch(() => false);
		throw error;
	}
}

export async function savePushEvents(
	endpoint: string,
	events: PushEvent[],
): Promise<void> {
	await apiRequest({
		method: "POST",
		body: JSON.stringify({ action: "preferences", endpoint, events }),
	});
}

export async function sendTestPush(endpoint: string): Promise<void> {
	try {
		await apiRequest({
			method: "POST",
			body: JSON.stringify({ action: "test", endpoint }),
		});
	} catch (error) {
		// The server already dropped the expired record; drop only that same
		// endpoint here, never a newer subscription this browser now holds.
		if (error instanceof PushApiError && error.status === 410) {
			const current = await getCurrentPushSubscription().catch(() => null);
			if (current?.endpoint === endpoint)
				await current.unsubscribe().catch(() => false);
		}
		throw error;
	}
}

/**
 * Revoke the private server record before removing the browser subscription.
 * With an explicit endpoint, the browser subscription is removed only when it
 * is that same endpoint, so a stale record never unsubscribes a newer one.
 */
export async function revokeCurrentPushSubscription(
	endpoint?: string,
): Promise<void> {
	const subscription = await getCurrentPushSubscription();
	const target = endpoint ?? subscription?.endpoint;
	if (target) {
		await apiRequest({
			method: "DELETE",
			body: JSON.stringify({ endpoint: target }),
		});
	}
	if (subscription && (!endpoint || subscription.endpoint === endpoint))
		await subscription.unsubscribe();
}

type SessionState = {
	data: unknown;
	error: unknown;
	isPending: boolean;
	isRefetching?: boolean;
};

/**
 * True only for a settled, successful "nobody is signed in" answer. Pending,
 * refetching and failed (offline, 5xx, 401) session checks never clear push.
 */
export function sessionConfirmedSignedOut(state: SessionState): boolean {
	return (
		!state.isPending &&
		!state.isRefetching &&
		!state.error &&
		state.data === null
	);
}

/** Drop this browser's subscription, private offline snapshot, and shown alerts when its session ends or changes user. */
export async function clearBrowserPush(): Promise<void> {
	// Who stays bound to the copy follows from the session check, not from this clean-up.
	clearPrivateOfflineSnapshot({ keepOwner: true });
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
		return;
	const registration = await navigator.serviceWorker.getRegistration();
	if (!registration) return;
	for (const notification of await registration.getNotifications()) {
		notification.close();
	}
	await (await registration.pushManager.getSubscription())?.unsubscribe();
}

export const defaultPushEvents = (): PushEvent[] => [...DEFAULT_PUSH_EVENTS];

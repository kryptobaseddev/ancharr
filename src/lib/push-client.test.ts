import { afterEach, expect, it, vi } from "vitest";
import {
	clearBrowserPush,
	defaultPushEvents,
	pushAvailability,
	revokeCurrentPushSubscription,
	SERVICE_WORKER_READY_TIMEOUT_MS,
	savePushEvents,
	sendTestPush,
	sessionConfirmedSignedOut,
	subscribeCurrentBrowser,
} from "./push-client";

const endpoint = "https://fcm.googleapis.com/fcm/send/synthetic-browser";
const publicKey = Buffer.concat([
	Buffer.from([4]),
	Buffer.alloc(64, 3),
]).toString("base64url");
const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString(
	"base64url",
);
const auth = Buffer.alloc(16, 9).toString("base64url");

function fakeSubscription(): PushSubscription {
	return {
		endpoint,
		expirationTime: null,
		options: { userVisibleOnly: true, applicationServerKey: null },
		getKey: vi.fn(() => null),
		toJSON: () => ({
			endpoint,
			expirationTime: null,
			keys: { p256dh, auth },
		}),
		unsubscribe: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
	};
}

function stubBrowser(
	permission: NotificationPermission = "granted",
	current: PushSubscription | null = null,
) {
	const candidate = fakeSubscription();
	const pushManager = {
		getSubscription: vi
			.fn<() => Promise<PushSubscription | null>>()
			.mockResolvedValue(current),
		subscribe: vi
			.fn<(options: PushSubscriptionOptions) => Promise<PushSubscription>>()
			.mockResolvedValue(candidate),
		permissionState: vi
			.fn<() => Promise<PermissionState>>()
			.mockResolvedValue(permission === "default" ? "prompt" : permission),
	};
	const registration = { pushManager } as unknown as ServiceWorkerRegistration;
	const notification = {
		permission,
		requestPermission: vi
			.fn<() => Promise<NotificationPermission>>()
			.mockResolvedValue("granted"),
	};
	vi.stubGlobal("navigator", {
		serviceWorker: {
			getRegistration: vi.fn().mockResolvedValue(registration),
			ready: Promise.resolve(registration),
		},
	});
	vi.stubGlobal("window", {
		isSecureContext: true,
		PushManager: class {},
		Notification: notification,
	});
	vi.stubGlobal("Notification", notification);
	return { candidate, pushManager, notification };
}

function stubFetch(implementation?: (init?: RequestInit) => Response) {
	const fetchMock = vi
		.fn<typeof fetch>()
		.mockImplementation(
			async (_input, init) =>
				implementation?.(init) ??
				Response.json({ publicKey, subscriptions: [] }),
		);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("reports insecure, unsupported and permission-denied states without prompting", async () => {
	vi.stubGlobal("window", { isSecureContext: false });
	vi.stubGlobal("navigator", {});
	expect(pushAvailability()).toMatchObject({
		supported: false,
		reason: expect.stringContaining("HTTPS"),
	});

	vi.stubGlobal("window", { isSecureContext: true });
	expect(pushAvailability()).toMatchObject({
		supported: false,
		reason: expect.stringContaining("does not support"),
	});

	const { pushManager, notification } = stubBrowser("denied");
	const fetchMock = stubFetch();
	expect(pushAvailability()).toMatchObject({
		supported: false,
		reason: expect.stringContaining("blocked"),
	});
	await expect(subscribeCurrentBrowser(defaultPushEvents())).rejects.toThrow(
		"blocked",
	);
	expect(notification.requestPermission).not.toHaveBeenCalled();
	expect(pushManager.subscribe).not.toHaveBeenCalled();
	expect(fetchMock).not.toHaveBeenCalled();
});

it("enrolls only after an explicit call, requests permission and saves the browser subscription", async () => {
	const { candidate, pushManager, notification } = stubBrowser("default");
	const fetchMock = stubFetch((init) => {
		if (!init?.method) return Response.json({ publicKey, subscriptions: [] });
		const body = JSON.parse(String(init.body)) as {
			action: string;
			events: string[];
		};
		expect(body.action).toBe("subscribe");
		return Response.json({ endpoint, events: body.events }, { status: 201 });
	});

	const result = await subscribeCurrentBrowser(["service-status"]);
	expect(result).toEqual({ endpoint, events: ["service-status"] });
	expect(notification.requestPermission).toHaveBeenCalledOnce();
	expect(pushManager.subscribe).toHaveBeenCalledOnce();
	const options = pushManager.subscribe.mock.calls[0][0];
	expect(options.userVisibleOnly).toBe(true);
	expect(options.applicationServerKey).toBeInstanceOf(Uint8Array);
	expect(candidate.unsubscribe).not.toHaveBeenCalled();
	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(fetchMock.mock.calls[1][1]).toMatchObject({
		method: "POST",
		credentials: "same-origin",
	});
	expect(fetchMock.mock.calls[1][1]?.headers).toEqual({
		"Content-Type": "application/json",
	});
});

it("rolls back a newly created browser subscription when the server save fails", async () => {
	const { candidate } = stubBrowser();
	stubFetch((init) =>
		init?.method
			? Response.json({ error: "synthetic failure" }, { status: 500 })
			: Response.json({ publicKey, subscriptions: [] }),
	);
	await expect(subscribeCurrentBrowser(defaultPushEvents())).rejects.toThrow(
		"synthetic failure",
	);
	expect(candidate.unsubscribe).toHaveBeenCalledOnce();
});

it("revokes on the server before browser unsubscribe and stops if revocation fails", async () => {
	const subscription = fakeSubscription();
	stubBrowser("granted", subscription);
	const fetchMock = stubFetch(() => Response.json({ ok: true }));
	await revokeCurrentPushSubscription(endpoint);
	expect(fetchMock).toHaveBeenCalledOnce();
	expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
		endpoint,
	});
	expect(fetchMock.mock.invocationCallOrder[0]).toBeLessThan(
		vi.mocked(subscription.unsubscribe).mock.invocationCallOrder[0],
	);

	const retained = fakeSubscription();
	stubBrowser("granted", retained);
	stubFetch(() => Response.json({ error: "offline" }, { status: 503 }));
	await expect(revokeCurrentPushSubscription(endpoint)).rejects.toThrow(
		"offline",
	);
	expect(retained.unsubscribe).not.toHaveBeenCalled();
});

it("sends event choices and test notifications only through their explicit actions", async () => {
	stubBrowser();
	const fetchMock = stubFetch(() => Response.json({ ok: true }));
	expect(fetchMock).not.toHaveBeenCalled();
	await savePushEvents(endpoint, ["action-status"]);
	await sendTestPush(endpoint);
	expect(
		fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body))),
	).toEqual([
		{ action: "preferences", endpoint, events: ["action-status"] },
		{ action: "test", endpoint },
	]);
});

it("clears push only after a settled, successful signed-out session answer", () => {
	const session = { user: { id: "synthetic-user" } };
	const cases: [
		string,
		Parameters<typeof sessionConfirmedSignedOut>[0],
		boolean,
	][] = [
		["initial pending", { data: null, error: null, isPending: true }, false],
		[
			"authenticated boot",
			{ data: session, error: null, isPending: false },
			false,
		],
		[
			"refetch after direct sign-in",
			{ data: null, error: null, isPending: true, isRefetching: true },
			false,
		],
		[
			"refetching an existing session",
			{ data: session, error: null, isPending: false, isRefetching: true },
			false,
		],
		[
			"offline or 5xx keeps stale session",
			{ data: session, error: new TypeError("offline"), isPending: false },
			false,
		],
		[
			"failed check with no data",
			{ data: null, error: { status: 503 }, isPending: false },
			false,
		],
		[
			"session expired while closed",
			{ data: null, error: null, isPending: false, isRefetching: false },
			true,
		],
	];
	for (const [name, state, expected] of cases) {
		expect(sessionConfirmedSignedOut(state), name).toBe(expected);
	}
});

it("clears a leftover browser subscription and shown alerts without calling the server", async () => {
	const subscription = fakeSubscription();
	const { pushManager } = stubBrowser("granted", subscription);
	const close = vi.fn();
	const registration = await navigator.serviceWorker.getRegistration();
	Object.assign(registration as object, {
		getNotifications: vi.fn().mockResolvedValue([{ close }, { close }]),
	});
	const fetchMock = stubFetch();

	await clearBrowserPush();
	expect(close).toHaveBeenCalledTimes(2);
	expect(pushManager.getSubscription).toHaveBeenCalledOnce();
	expect(subscription.unsubscribe).toHaveBeenCalledOnce();
	expect(fetchMock).not.toHaveBeenCalled();

	vi.stubGlobal("navigator", {
		serviceWorker: { getRegistration: vi.fn().mockResolvedValue(undefined) },
	});
	await expect(clearBrowserPush()).resolves.toBeUndefined();
});

it("bounds a stalled service worker with an actionable error and rolls nothing in", async () => {
	vi.useFakeTimers();
	try {
		const { pushManager } = stubBrowser();
		(navigator.serviceWorker as { ready: Promise<unknown> }).ready =
			new Promise(() => undefined);
		stubFetch();
		const pending = subscribeCurrentBrowser(defaultPushEvents());
		const assertion = expect(pending).rejects.toThrow(
			"service worker did not start",
		);
		await vi.advanceTimersByTimeAsync(SERVICE_WORKER_READY_TIMEOUT_MS);
		await assertion;
		expect(pushManager.subscribe).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

const newerEndpoint = "https://fcm.googleapis.com/fcm/send/synthetic-newer";
function subscriptionAt(at: string): PushSubscription {
	return { ...fakeSubscription(), endpoint: at };
}

it("on a 410 test, drops only the same expired browser endpoint", async () => {
	const expired = subscriptionAt(endpoint);
	stubBrowser("granted", expired);
	const gone = () =>
		Response.json(
			{ error: "This push subscription expired." },
			{ status: 410 },
		);
	let fetchMock = stubFetch(gone);
	await expect(sendTestPush(endpoint)).rejects.toMatchObject({ status: 410 });
	expect(expired.unsubscribe).toHaveBeenCalledOnce();
	expect(fetchMock).toHaveBeenCalledOnce();

	const newer = subscriptionAt(newerEndpoint);
	stubBrowser("granted", newer);
	fetchMock = stubFetch(gone);
	await expect(sendTestPush(endpoint)).rejects.toMatchObject({ status: 410 });
	expect(newer.unsubscribe).not.toHaveBeenCalled();
	expect(fetchMock).toHaveBeenCalledOnce();
});

it("revoking a stale endpoint never unsubscribes a newer browser endpoint", async () => {
	const newer = subscriptionAt(newerEndpoint);
	stubBrowser("granted", newer);
	const fetchMock = stubFetch(() => Response.json({ ok: true }));
	await revokeCurrentPushSubscription(endpoint);
	expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
		endpoint,
	});
	expect(newer.unsubscribe).not.toHaveBeenCalled();

	const current = subscriptionAt(newerEndpoint);
	stubBrowser("granted", current);
	stubFetch(() => Response.json({ ok: true }));
	await revokeCurrentPushSubscription();
	expect(current.unsubscribe).toHaveBeenCalledOnce();
});

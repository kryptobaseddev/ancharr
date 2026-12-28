import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { expect, it, vi } from "vitest";

const workerSource = readFileSync(
	fileURLToPath(new URL("../../public/sw.js", import.meta.url)),
	"utf8",
);

interface MockEvent {
	request?: Request;
	data?: { json: () => unknown };
	notification?: { data?: { url?: unknown }; close: () => void };
	waitUntil: (promise: Promise<unknown>) => void;
	respondWith: (response: Response | Promise<Response>) => void;
}

type MockEventInit = Partial<
	Pick<MockEvent, "request" | "data" | "notification">
>;
type WorkerListener = (event: MockEvent) => void;

/** The Fetch spec forbids constructing a navigate-mode Request, so stand one in. */
function navigation(url: string): Request {
	return { method: "GET", url, mode: "navigate" } as Request;
}

function createWorker(existingCaches: string[] = []) {
	const listeners = new Map<string, WorkerListener[]>();
	const cached = new Map<string, Response>();
	const added: string[] = [];
	const deleted: string[] = [];
	const put = vi.fn();
	const fetchMock = vi.fn(async () => new Response("network"));
	const showNotification = vi.fn(async () => undefined);
	const matchAll = vi.fn(async (): Promise<unknown[]> => []);
	const openWindow = vi.fn(async () => undefined);
	const cache = {
		addAll: vi.fn(async (urls: string[]) => {
			added.push(...urls);
			for (const url of urls) {
				cached.set(url, new Response(`cached ${url}`));
			}
		}),
		match: vi.fn(async (url: string) => cached.get(url)),
		put,
	};
	const self = {
		location: new URL("https://hub.example.test/sw.js"),
		registration: { showNotification },
		addEventListener: (type: string, listener: WorkerListener) => {
			listeners.set(type, [...(listeners.get(type) ?? []), listener]);
		},
	};

	runInContext(
		workerSource,
		createContext({
			self,
			caches: {
				open: vi.fn(async () => cache),
				keys: vi.fn(async () => [...existingCaches]),
				delete: vi.fn(async (name: string) => {
					deleted.push(name);
					return true;
				}),
			},
			clients: { matchAll, openWindow },
			fetch: fetchMock,
			URL,
			Response,
		}),
	);

	async function dispatch(type: string, init: MockEventInit = {}) {
		const pending: Promise<unknown>[] = [];
		let response: Promise<Response> | undefined;
		const event: MockEvent = {
			...init,
			waitUntil: (promise) => pending.push(promise),
			respondWith: (value) => {
				response = Promise.resolve(value);
			},
		};
		for (const listener of listeners.get(type) ?? []) listener(event);
		await Promise.all(pending);
		return response;
	}

	return {
		added,
		cached,
		deleted,
		put,
		fetchMock,
		showNotification,
		matchAll,
		openWindow,
		dispatch,
	};
}

it("precaches only the explicit public offline-shell allowlist", async () => {
	const worker = createWorker();
	await worker.dispatch("install");

	expect(worker.added).toEqual([
		"/offline.html",
		"/offline-workspace.js",
		"/manifest.webmanifest",
		"/favicon.svg",
		"/icon-192.png",
		"/icon-512.png",
		"/brand/ancharr-logo-inverse.svg",
		"/fonts/Inter-Latin.woff2",
	]);
	expect(worker.added).not.toContain("/");
	expect(worker.added.every((url) => !url.includes("api"))).toBe(true);
});

it("evicts older shell caches on activate without touching unrelated caches", async () => {
	const worker = createWorker([
		"ancharr-shell-v1",
		"ancharr-shell-v3",
		"other-cache",
	]);
	await worker.dispatch("activate");

	expect(worker.deleted).toEqual(["ancharr-shell-v1"]);
});

it("uses the offline page only when a same-origin navigation rejects", async () => {
	const worker = createWorker();
	await worker.dispatch("install");
	worker.fetchMock.mockRejectedValueOnce(new TypeError("offline"));

	const response = await worker.dispatch("fetch", {
		request: navigation("https://hub.example.test/inventory?filter=active"),
	});

	expect(await response?.text()).toBe("cached /offline.html");
	expect(worker.put).not.toHaveBeenCalled();
});

it("returns successful user HTML over the network without caching it", async () => {
	const worker = createWorker();
	await worker.dispatch("install");
	const request = navigation("https://hub.example.test/account");

	const response = await worker.dispatch("fetch", { request });

	expect(worker.fetchMock).toHaveBeenCalledWith(request);
	expect(await response?.text()).toBe("network");
	expect(worker.cached.has("/account")).toBe(false);
	expect(worker.put).not.toHaveBeenCalled();
});

it("stores a lost offline page again once the hub answers", async () => {
	const worker = createWorker();
	const request = navigation("https://hub.example.test/");
	const offline = () => {
		worker.fetchMock.mockRejectedValueOnce(new TypeError("offline"));
		return worker.dispatch("fetch", { request });
	};
	await worker.dispatch("install");
	worker.cached.clear();
	worker.added.length = 0;
	expect((await offline())?.type).toBe("error");
	expect(worker.added).toEqual([]);

	expect(await (await worker.dispatch("fetch", { request }))?.text()).toBe(
		"network",
	);
	expect(await (await offline())?.text()).toBe("cached /offline.html");

	worker.added.length = 0;
	await worker.dispatch("fetch", { request });
	expect(worker.added).toEqual([]);
});

it("leaves private, non-GET, and cross-origin requests network-only", async () => {
	const worker = createWorker();
	const requests = [
		new Request("https://hub.example.test/api/kb?format=workspace"),
		new Request("https://hub.example.test/_serverFn/private-data"),
		new Request("https://hub.example.test/mcp"),
		new Request("https://hub.example.test/offline.html", { method: "POST" }),
		navigation("https://outside.example.test/private"),
	];

	for (const request of requests) {
		expect(await worker.dispatch("fetch", { request })).toBeUndefined();
	}
	expect(worker.fetchMock).not.toHaveBeenCalled();
	expect(worker.put).not.toHaveBeenCalled();
});

it("sanitizes push destinations, defaults the title, and requires a body", async () => {
	const worker = createWorker();

	await worker.dispatch("push", {
		data: {
			json: () => ({
				title: "Security alert",
				body: "Review the sign-in attempt.",
				data: { url: "https://outside.example.test/phishing" },
				tag: "security",
			}),
		},
	});
	expect(worker.showNotification).toHaveBeenLastCalledWith("Security alert", {
		body: "Review the sign-in attempt.",
		icon: "/icon-192.png",
		tag: "security",
		data: { url: "/" },
	});

	await worker.dispatch("push", {
		data: {
			json: () => ({
				title: "Backup complete",
				body: "The nightly backup finished.",
				data: { url: "/account?tab=notifications#history" },
			}),
		},
	});
	expect(worker.showNotification).toHaveBeenLastCalledWith(
		"Backup complete",
		expect.objectContaining({
			data: { url: "/account?tab=notifications#history" },
		}),
	);

	await worker.dispatch("push", {
		data: {
			json: () => ({ body: "Your hub has an update." }),
		},
	});
	expect(worker.showNotification).toHaveBeenLastCalledWith(
		"Ancharr",
		expect.objectContaining({ data: { url: "/" } }),
	);

	const calls = worker.showNotification.mock.calls.length;
	await worker.dispatch("push", {
		data: { json: () => ({ title: "Missing body" }) },
	});
	expect(worker.showNotification).toHaveBeenCalledTimes(calls);
});

it("says when an alarm happened, in the device's own time", async () => {
	const worker = createWorker();
	const shown = async (at: unknown) => {
		await worker.dispatch("push", {
			data: { json: () => ({ body: "It stopped.", at }) },
		});
		const [, options] = worker.showNotification.mock.lastCall as unknown as [
			string,
			{ body: string },
		];
		return options.body;
	};
	const clock = (date: Date) =>
		date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	const now = new Date();
	expect(await shown(now.toISOString())).toBe(`At ${clock(now)}: It stopped.`);
	const before = new Date(now.getTime() - 24 * 3_600_000);
	expect(await shown(before.toISOString())).toBe(
		`On ${before.toLocaleDateString([], { day: "numeric", month: "short" })} at ${clock(before)}: It stopped.`,
	);
	for (const bad of [undefined, null, 5, "soon"])
		expect(await shown(bad)).toBe("It stopped.");
});

it("validates notification destinations again when handling clicks", async () => {
	const worker = createWorker();
	const client = {
		url: "https://hub.example.test/inventory",
		navigate: vi.fn(async (_url: string) => undefined),
		focus: vi.fn(async () => undefined),
	};
	worker.matchAll.mockResolvedValueOnce([client]);
	const close = vi.fn();

	await worker.dispatch("notificationclick", {
		notification: {
			close,
			data: { url: "https://outside.example.test/phishing" },
		},
	});

	expect(close).toHaveBeenCalledOnce();
	expect(client.navigate).toHaveBeenCalledWith("/");
	expect(client.focus).toHaveBeenCalledOnce();
	expect(worker.openWindow).not.toHaveBeenCalled();
});

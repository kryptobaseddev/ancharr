import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import {
	actionCatalogQueryKey,
	hubAiSettingsQueryKey,
} from "#/lib/ai/hub-ai-query";
import {
	knownDevicesQuery,
	workspaceSnapshotQuery,
} from "#/lib/kb/workspace-query";
import { sessionRequest } from "#/lib/owner-request";
import { providersQueryKey } from "./connections";
import { removeWorkspaceQueries } from "./hub";
import { requestRoutines, routinesQueryKey } from "./routines";
import { tailscaleTaggingCapabilityQueryKey } from "./tailscale-tagging";

afterEach(() => {
	vi.unstubAllGlobals();
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

it("removes only the outgoing account's settled private queries", async () => {
	const client = new QueryClient();
	const keys = (userId: string) => [
		workspaceSnapshotQuery(userId).queryKey,
		knownDevicesQuery(userId).queryKey,
		providersQueryKey(userId),
		routinesQueryKey(userId),
		hubAiSettingsQueryKey(userId),
		actionCatalogQueryKey(userId),
	];
	for (const userId of ["old-user", "new-user"]) {
		for (const key of keys(userId)) client.setQueryData(key, { owner: userId });
	}

	await removeWorkspaceQueries(client, "old-user");

	for (const key of keys("old-user"))
		expect(client.getQueryData(key)).toBeUndefined();
	for (const key of keys("new-user"))
		expect(client.getQueryData(key)).toEqual({ owner: "new-user" });
});

it.each([
	["setup model", (userId: string) => ["setup-model", userId] as const],
	["Tailscale tagging capability", tailscaleTaggingCapabilityQueryKey],
])("purges the outgoing account's %s and ignores its late read", async (_name, key) => {
	const client = new QueryClient();
	for (const userId of ["old-user", "new-user"])
		client.setQueryData(key(userId), { owner: userId });
	const late = deferred<{ owner: string }>();
	let signal: AbortSignal | undefined;
	const pending = client
		.fetchQuery({
			queryKey: key("old-user"),
			queryFn: (context) => {
				signal = context.signal;
				return late.promise;
			},
		})
		.catch(() => undefined);
	await vi.waitFor(() => expect(signal).toBeDefined());

	await removeWorkspaceQueries(client, "old-user");
	expect(signal?.aborted).toBe(true);
	late.resolve({ owner: "old-user" });
	await pending;
	await new Promise((resolve) => setTimeout(resolve, 0));

	expect(
		client.getQueryCache().find({ queryKey: key("old-user") }),
	).toBeUndefined();
	expect(client.getQueryData(key("new-user"))).toEqual({ owner: "new-user" });
});

it("forwards Query abort signals without changing POST session behavior", async () => {
	const fetchMock = vi.fn().mockImplementation(
		async () =>
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetchMock);
	const controller = new AbortController();

	await sessionRequest("/api/routines", undefined, controller.signal);
	await sessionRequest("/api/routines", { action: "run" });

	const getOptions = fetchMock.mock.calls[0]?.[1] as RequestInit;
	const postOptions = fetchMock.mock.calls[1]?.[1] as RequestInit;
	expect(getOptions).toMatchObject({
		credentials: "same-origin",
		method: "GET",
		signal: controller.signal,
	});
	expect(postOptions).toMatchObject({
		credentials: "same-origin",
		method: "POST",
	});
	expect(postOptions.signal).toBeUndefined();
});

it("reports an active routines 401 for shared session cleanup", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue(new Response("Unauthorized", { status: 401 })),
	);
	const unauthorized = vi.fn();

	await expect(
		requestRoutines(new AbortController().signal, unauthorized),
	).rejects.toMatchObject({ status: 401 });
	expect(unauthorized).toHaveBeenCalledTimes(1);
});

it.each([
	200, 401,
])("keeps an outgoing account removed after a late %i response", async (status) => {
	const client = new QueryClient();
	const oldRequest = deferred<Response>();
	const newRequest = deferred<Response>();
	const fetchMock = vi
		.fn()
		.mockImplementationOnce(() => oldRequest.promise)
		.mockImplementationOnce(() => newRequest.promise);
	vi.stubGlobal("fetch", fetchMock);
	const unauthorized = vi.fn();
	const oldPending = client.query({
		queryKey: routinesQueryKey("old-user"),
		queryFn: ({ signal }) => requestRoutines(signal, unauthorized),
	});
	const oldHandled = oldPending.catch((error: unknown) => error);
	const newPending = client.query({
		queryKey: routinesQueryKey("new-user"),
		queryFn: ({ signal }) => requestRoutines(signal, unauthorized),
	});
	await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
	const oldSignal = (fetchMock.mock.calls[0]?.[1] as RequestInit).signal;
	const newSignal = (fetchMock.mock.calls[1]?.[1] as RequestInit).signal;

	await removeWorkspaceQueries(client, "old-user");
	expect(oldSignal?.aborted).toBe(true);
	expect(newSignal?.aborted).toBe(false);

	oldRequest.resolve(
		new Response(status === 200 ? '{"owner":"old-user"}' : "Unauthorized", {
			status,
			headers: { "Content-Type": "application/json" },
		}),
	);
	await oldHandled;
	await new Promise((resolve) => setTimeout(resolve, 0));
	newRequest.resolve(
		new Response('{"owner":"new-user"}', {
			status: 200,
			headers: { "Content-Type": "application/json" },
		}),
	);

	expect(await newPending).toEqual({ owner: "new-user" });
	expect(client.getQueryData(routinesQueryKey("old-user"))).toBeUndefined();
	expect(client.getQueryData(routinesQueryKey("new-user"))).toEqual({
		owner: "new-user",
	});
	expect(unauthorized).not.toHaveBeenCalled();
});

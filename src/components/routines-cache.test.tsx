import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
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
import { requestRoutines, routinesQueryKey, useRoutines } from "./routines";
import { tailscaleTaggingCapabilityQueryKey } from "./tailscale-tagging";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: ReactTestRenderer[] = [];

afterEach(() => {
	for (const tree of mounted.splice(0))
		act(() => {
			tree.unmount();
		});
	vi.unstubAllGlobals();
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

const checkupTimes: Record<string, string> = {
	x: "2026-12-30T12:05:00.000Z",
	a: "2026-12-30T12:04:00.000Z",
	b: "2026-12-30T12:03:00.000Z",
	c: "2026-12-30T12:02:00.000Z",
	d: "2026-12-30T12:01:00.000Z",
};
const checkupPage = (ids: string[], cursor: string | null) => ({
	review: {
		checkups: ids.map((id) => ({
			id,
			startedAt: checkupTimes[id],
			status: "clear",
			headline: id,
		})),
		checkupsCursor: cursor,
	},
});
const json = (value: unknown) =>
	new Response(JSON.stringify(value), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
const checkupIds = (model: ReturnType<typeof useRoutines>) =>
	model.data?.review?.checkups.map(({ id }) => id);

function mountRoutines(client: QueryClient) {
	let model: ReturnType<typeof useRoutines> | undefined;
	function Harness() {
		model = useRoutines({
			userId: "u-admin",
			sample: false,
			archive: { version: 1, inventory: {}, facts: [] },
			onUnauthorized: vi.fn(),
		});
		return null;
	}
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<QueryClientProvider client={client}>
				<Harness />
			</QueryClientProvider>,
		);
	});
	if (!tree) throw new Error("The routines hook did not mount");
	mounted.push(tree);
	return () => {
		if (!model) throw new Error("The routines model is missing");
		return model;
	};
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
		.query({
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

it("keeps loaded older checkups and their final cursor across a later refetch", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockResolvedValueOnce(json(checkupPage(["a", "b"], "after-b")))
			.mockResolvedValueOnce(
				json({
					checkups: checkupPage(["c", "d"], null).review.checkups,
					nextCursor: null,
				}),
			)
			.mockResolvedValueOnce(json(checkupPage(["a", "b"], "after-b"))),
	);
	const current = mountRoutines(client);
	await act(async () => {
		await vi.waitFor(() => expect(checkupIds(current())).toEqual(["a", "b"]));
		await current().loadMoreCheckups();
	});
	expect(checkupIds(current())).toEqual(["a", "b", "c", "d"]);
	expect(current().data?.review?.checkupsCursor).toBeNull();

	await act(async () => {
		await client.refetchQueries({
			queryKey: routinesQueryKey("u-admin"),
			exact: true,
		});
	});
	expect(checkupIds(current())).toEqual(["a", "b", "c", "d"]);
	expect(current().data?.review?.checkupsCursor).toBeNull();
});

it("merges a refetch and an in-flight older page without dropping or skipping rows", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const older = deferred<Response>();
	const fetchMock = vi
		.fn()
		.mockResolvedValueOnce(json(checkupPage(["a", "b"], "after-b")))
		.mockImplementationOnce(() => older.promise)
		.mockResolvedValueOnce(json(checkupPage(["x", "a"], "after-a")));
	vi.stubGlobal("fetch", fetchMock);
	const current = mountRoutines(client);
	await act(async () => {
		await vi.waitFor(() => expect(checkupIds(current())).toEqual(["a", "b"]));
	});
	let loading!: Promise<void>;
	await act(async () => {
		loading = current().loadMoreCheckups();
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
	});

	await act(async () => {
		await client.refetchQueries({
			queryKey: routinesQueryKey("u-admin"),
			exact: true,
		});
		await vi.waitFor(() =>
			expect(checkupIds(current())).toEqual(["x", "a", "b"]),
		);
	});
	expect(current().data?.review?.checkupsCursor).toBe("after-b");

	older.resolve(
		json({
			checkups: checkupPage(["c", "d"], "after-d").review.checkups,
			nextCursor: "after-d",
		}),
	);
	await act(async () => {
		await loading;
	});
	expect(checkupIds(current())).toEqual(["x", "a", "b", "c", "d"]);
	expect(current().data?.review?.checkupsCursor).toBe("after-d");
});

it("keeps exhausted history when a refetch returns the same 20-row unreadable head", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const unreadableHead = checkupPage([], "after-20-unreadable");
	const fetchMock = vi
		.fn()
		.mockResolvedValueOnce(json(unreadableHead))
		.mockResolvedValueOnce(
			json({
				checkups: checkupPage(["a", "b"], null).review.checkups,
				nextCursor: null,
			}),
		)
		.mockResolvedValueOnce(json(unreadableHead));
	vi.stubGlobal("fetch", fetchMock);
	const current = mountRoutines(client);
	await act(async () => {
		await vi.waitFor(() =>
			expect(current().data?.review?.checkupsCursor).toBe(
				"after-20-unreadable",
			),
		);
		await current().loadMoreCheckups();
	});
	expect(checkupIds(current())).toEqual(["a", "b"]);
	expect(current().data?.review?.checkupsCursor).toBeNull();

	await act(async () => {
		await client.refetchQueries({
			queryKey: routinesQueryKey("u-admin"),
			exact: true,
		});
	});
	expect(checkupIds(current())).toEqual(["a", "b"]);
	expect(current().data?.review?.checkupsCursor).toBeNull();
	await act(async () => {
		await current().loadMoreCheckups();
	});
	expect(fetchMock).toHaveBeenCalledTimes(3);
});

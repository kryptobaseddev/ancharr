import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { setOnlineStatusForTests } from "#/lib/offline-status";
import { removeWorkspaceQueries } from "./hub";
import { mediaRequestsQueryKey } from "./media-model";
import {
	MediaRequests,
	neverSent,
	type OverseerrConnection,
	type OverseerrJob,
	type OverseerrRequestRow,
	resolveConnectionHealth,
} from "./media-requests";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const FRESH_AT = "2026-06-01T11:50:00.000Z";
const STALE_AT = "2026-05-30T09:00:00.000Z";
const PLAN_HASH = "a".repeat(64);

beforeEach(() => {
	// Radix Switch checks `instanceof HTMLFormElement` in its mount effect under Node.
	if (typeof globalThis.HTMLFormElement === "undefined") {
		vi.stubGlobal("HTMLFormElement", class HTMLFormElement {});
	}
});

afterEach(() => {
	setOnlineStatusForTests(undefined);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function makeConnection(
	over: Partial<OverseerrConnection> = {},
): OverseerrConnection {
	return {
		providerId: "seerr-1",
		providerName: "Family Seerr",
		reviewsEnabled: true,
		lastCheck: "ok",
		checkedAt: FRESH_AT,
		...over,
	};
}

function makeRow(over: Partial<OverseerrRequestRow> = {}): OverseerrRequestRow {
	return {
		providerId: "seerr-1",
		providerName: "Family Seerr",
		requestId: 7,
		name: "Movie request #7",
		requestedBy: "Sam Example",
		detail: "Movie",
		tmdbId: 603,
		checkedAt: FRESH_AT,
		reviewsEnabled: true,
		...over,
	};
}

function makeJob(over: Partial<OverseerrJob> = {}): OverseerrJob {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		action: "overseerr_review_request",
		actor: "ui",
		target: "overseerr:seerr-1:request:7",
		status: "pending",
		planHash: PLAN_HASH,
		expiresAt: "2026-06-01T12:05:00.000Z",
		input: { providerId: "seerr-1", requestId: 7, decision: "approve" },
		result: null,
		steps: [{ name: "preview", status: "pending", createdAt: FRESH_AT }],
		...over,
	};
}

function nodeText(node: ReactTestInstance | string): string {
	if (typeof node === "string") return node;
	return node.children.map((child) => nodeText(child)).join(" ");
}

function textContent(renderer: ReactTestRenderer): string {
	return JSON.stringify(renderer.toJSON());
}

function findButtonByText(renderer: ReactTestRenderer, needle: string) {
	return renderer.root.find(
		(node) => node.type === "button" && nodeText(node).includes(needle),
	);
}

it("classifies connection freshness and neverSent jobs accurately", () => {
	const staleProvider: Provider = {
		id: "seerr-1",
		driver: "overseerr",
		name: "Family Seerr",
		baseUrl: "http://192.0.2.14:5055",
		updatedAt: STALE_AT,
		reading: {
			ok: true,
			checkedAt: STALE_AT,
			detail: "1 item reported.",
			items: [],
		},
	};
	expect(
		resolveConnectionHealth(
			makeConnection({ checkedAt: STALE_AT }),
			[staleProvider],
			NOW,
		).health.state,
	).toBe("stale");
	expect(
		resolveConnectionHealth(
			makeConnection({ lastCheck: "unchecked", checkedAt: null }),
			undefined,
			NOW,
		).health.state,
	).toBe("unchecked");

	expect(neverSent(makeJob({ status: "pending" }))).toBe(true);
	expect(neverSent(makeJob({ status: "stale" }))).toBe(true);
	expect(neverSent(makeJob({ status: "failed", steps: [] }))).toBe(true);
	expect(
		neverSent(
			makeJob({
				status: "failed",
				steps: [{ name: "apply", status: "rejected", createdAt: FRESH_AT }],
			}),
		),
	).toBe(false);
	expect(neverSent(makeJob({ status: "unverified" }))).toBe(false);
});

it("shows a cold-offline empty state and keeps cached requests visible", async () => {
	setOnlineStatusForTests(false);
	const fetchMock = vi.fn();
	vi.stubGlobal("fetch", fetchMock);
	const queryClient = new QueryClient();
	let renderer: ReactTestRenderer | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<MediaRequests
					userId="admin-offline"
					onUnauthorized={() => undefined}
					openDownloads={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
	});
	if (!renderer) throw new Error("renderer missing");
	const mounted = renderer;

	expect(textContent(mounted)).toContain(
		"You are offline. Reconnect to load Overseerr requests.",
	);
	expect(textContent(mounted)).not.toContain("Loading Overseerr requests");
	expect(fetchMock).not.toHaveBeenCalled();

	await act(async () => {
		queryClient.setQueryData(mediaRequestsQueryKey("admin-offline"), {
			connections: [makeConnection()],
			requests: [makeRow()],
			jobs: [],
		});
	});
	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain("Movie request #7"),
	);
	expect(textContent(mounted)).not.toContain("Reconnect to load Overseerr");
	await act(async () => mounted.unmount());
});

it("completes the policy-guarded propose -> confirm -> verified outcome flow via TanStack Query", async () => {
	const proposedJob = makeJob();
	const verifiedJob = makeJob({
		status: "succeeded",
		result: { observed: "approved", verifiedAt: FRESH_AT },
		steps: [
			{ name: "preview", status: "pending", createdAt: FRESH_AT },
			{ name: "approval", status: "approved", createdAt: FRESH_AT },
			{ name: "apply", status: "accepted", createdAt: FRESH_AT },
			{ name: "verify", status: "verified", createdAt: FRESH_AT },
		],
	});
	let currentJobs: OverseerrJob[] = [];
	const requestsSent: { method: string; body?: unknown }[] = [];

	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const target = String(url);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			requestsSent.push({ method, body });
			if (target === "/api/providers" && body?.action === "poll") {
				return jsonResponse({
					provider: {
						id: "seerr-1",
						driver: "overseerr",
						name: "Family Seerr",
						baseUrl: "http://192.0.2.14:5055",
						updatedAt: FRESH_AT,
					},
					reading: {
						ok: true,
						checkedAt: FRESH_AT,
						detail: "1 item reported.",
						items: [],
					},
				});
			}
			if (method === "GET") return jsonResponse({ jobs: currentJobs });
			if (body?.action === "overseerr_list_requests") {
				return jsonResponse({
					result: {
						connections: [makeConnection()],
						requests: [
							makeRow(),
							makeRow({ requestId: 8, name: "Movie request #8", tmdbId: null }),
						],
					},
				});
			}
			if (body?.action === "overseerr_review_request") {
				currentJobs = [proposedJob];
				return jsonResponse({ job: proposedJob });
			}
			if (body?.approve === proposedJob.id) {
				currentJobs = [verifiedJob];
				return jsonResponse({ job: verifiedJob });
			}
			return jsonResponse({ error: "Unexpected call" }, 400);
		}),
	);

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const openDownloads = vi.fn();
	const onUnauthorized = vi.fn();

	let renderer: ReactTestRenderer | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<MediaRequests
					userId="admin-1"
					onUnauthorized={onUnauthorized}
					openDownloads={openDownloads}
					openMedia={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
	});
	if (!renderer) throw new Error("renderer missing");
	const mounted = renderer;

	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain("Movie request #7"),
	);
	expect(textContent(mounted)).toMatch(/Requested by.*Sam Example/s);
	// Request #8 has tmdbId: null so it shows the missing-identity notice instead of Approve.
	expect(textContent(mounted)).toContain(
		"Overseerr did not report which title this is",
	);
	expect(textContent(mounted)).not.toContain("<iframe");

	const approveBtn = findButtonByText(mounted, "Approve request");
	await act(async () => {
		approveBtn.props.onClick();
	});

	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain("Confirm approval"),
	);
	expect(textContent(mounted)).toContain(PLAN_HASH.slice(0, 12));

	const confirmBtn = findButtonByText(mounted, "Approve request");
	await act(async () => {
		confirmBtn.props.onClick();
	});

	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain("Request approved"),
	);
	expect(textContent(mounted)).toContain("Verified in Overseerr");
	// Nothing reported a later stage, so none is claimed.
	expect(textContent(mounted)).not.toContain("Added to");
	expect(textContent(mounted)).not.toContain("In the library");

	const viewDownloadsBtn = findButtonByText(mounted, "View downloads");
	act(() => {
		viewDownloadsBtn.props.onClick();
	});
	expect(openDownloads).toHaveBeenCalledTimes(1);
	expect(onUnauthorized).not.toHaveBeenCalled();

	expect(requestsSent).toEqual(
		expect.arrayContaining([
			{
				method: "POST",
				body: {
					action: "overseerr_review_request",
					input: { providerId: "seerr-1", requestId: 7, decision: "approve" },
				},
			},
			{
				method: "POST",
				body: {
					approve: proposedJob.id,
					planHash: PLAN_HASH,
				},
			},
		]),
	);
});

it("shows where a request goes, then each later stage once Overseerr reports it", async () => {
	const proposed = makeJob();
	const verified = makeJob({
		status: "succeeded",
		result: { observed: "approved", verifiedAt: FRESH_AT },
	});
	let progress: unknown = { failed: false, checkedAt: FRESH_AT };
	const asked: unknown[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			if (body?.requestProgress) {
				asked.push(body);
				return progress
					? jsonResponse({ progress })
					: jsonResponse({ error: "no" }, 502);
			}
			if (body?.action === "overseerr_list_requests")
				return jsonResponse({
					result: {
						connections: [makeConnection()],
						requests: [
							makeRow({
								profile: "HD 1080p",
								manager: "Radarr Main",
								folder: "/data/movies",
								freeSpace: "13.6 TB",
							}),
						],
					},
				});
			if (body?.action === "overseerr_review_request")
				return jsonResponse({ job: proposed });
			if (body?.approve) return jsonResponse({ job: verified });
			return jsonResponse({ jobs: [] });
		}),
	);
	let renderer: ReactTestRenderer | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { queries: { retry: false } } })
				}
			>
				<MediaRequests
					userId="admin-1"
					onUnauthorized={() => undefined}
					openDownloads={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
	});
	if (!renderer) throw new Error("renderer missing");
	const mounted = renderer;
	const shows = (text: string) =>
		vi.waitFor(() => expect(nodeText(mounted.root)).toContain(text));
	const press = (text: string) =>
		act(async () => findButtonByText(mounted, text).props.onClick());

	for (const text of ["HD 1080p", "/data/movies", "13.6 TB available"])
		await shows(text);
	await press("Approve request");
	await shows("Confirm approval");
	expect(nodeText(mounted.root)).toContain("Radarr Main");
	await press("Approve request");
	await shows("Later steps appear when Overseerr reports them.");
	expect(asked).toEqual([{ requestProgress: verified.id }]);
	for (const text of ["Added to", "Downloading", "library"])
		expect(nodeText(mounted.root)).not.toContain(text);

	progress = {
		failed: false,
		added: { manager: "Radarr Main" },
		downloads: { count: 1, percent: 40 },
		checkedAt: FRESH_AT,
	};
	await press("Check again");
	await shows("Added to Radarr Main");
	await shows("Downloading · 40%");
	expect(nodeText(mounted.root)).not.toContain("library");

	// A failed read says so and takes nothing back.
	progress = undefined;
	await press("Check again");
	await shows("Could not read the next steps from Overseerr.");
	expect(nodeText(mounted.root)).toContain("Request approved");
	act(() => mounted.unmount());
});

it("lets an admin dismiss a rejectable pending agent proposal and refuses when reviews are off", async () => {
	const mcpProposal = makeJob({
		id: "22222222-2222-4222-8222-222222222222",
		actor: "mcp",
		canReject: true,
		input: { providerId: "seerr-1", requestId: 7, decision: "decline" },
	});
	let currentJobs: OverseerrJob[] = [mcpProposal];
	const rejects: unknown[] = [];

	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			if (method === "GET") return jsonResponse({ jobs: currentJobs });
			if (body?.action === "overseerr_list_requests") {
				return jsonResponse({
					result: {
						connections: [makeConnection({ reviewsEnabled: false })],
						requests: [makeRow({ reviewsEnabled: false })],
					},
				});
			}
			if (body?.reject === mcpProposal.id) {
				rejects.push(body);
				currentJobs = [];
				return jsonResponse({
					job: { ...mcpProposal, status: "failed" },
				});
			}
			return jsonResponse({ error: "Unexpected call" }, 400);
		}),
	);

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let renderer: ReactTestRenderer | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<MediaRequests
					userId="admin-1"
					onUnauthorized={() => undefined}
					openDownloads={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
	});
	if (!renderer) throw new Error("renderer missing");
	const mounted = renderer;

	await vi.waitFor(() => expect(textContent(mounted)).toContain("Dismiss"));
	expect(textContent(mounted)).toContain(
		"Turn on request reviews for this connection to approve or decline here",
	);

	const dismissBtn = findButtonByText(mounted, "Dismiss");
	await act(async () => {
		dismissBtn.props.onClick();
	});

	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain(
			"Proposal dismissed. Nothing was sent to Overseerr.",
		),
	);
	expect(rejects).toEqual([{ reject: mcpProposal.id, planHash: PLAN_HASH }]);
});

it("shows empty state when no Overseerr connection is paired and handles 401 cleanup", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			if (method === "GET") return jsonResponse({ jobs: [] });
			return jsonResponse({ result: { connections: [], requests: [] } });
		}),
	);

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const manageConnections = vi.fn();
	let renderer: ReactTestRenderer | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<MediaRequests
					userId="admin-1"
					manageConnections={manageConnections}
					onUnauthorized={() => undefined}
					openDownloads={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
	});
	if (!renderer) throw new Error("renderer missing");
	const mounted = renderer;

	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain("No Overseerr connection"),
	);
	const openConnBtn = findButtonByText(mounted, "Open Connections");
	act(() => {
		openConnBtn.props.onClick();
	});
	expect(manageConnections).toHaveBeenCalledTimes(1);

	// Account cleanup clears mediaRequestsQueryKey for the outgoing user only.
	queryClient.setQueryData(mediaRequestsQueryKey("admin-2"), {
		connections: [],
		requests: [],
		jobs: [],
	});
	await removeWorkspaceQueries(queryClient, "admin-1");
	expect(
		queryClient.getQueryData(mediaRequestsQueryKey("admin-1")),
	).toBeUndefined();
	expect(
		queryClient.getQueryData(mediaRequestsQueryKey("admin-2")),
	).toBeDefined();

	// 401 invokes onUnauthorized and clears cached media-requests queries.
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response("Unauthorized", { status: 401 })),
	);
	const onUnauthorized = vi.fn();
	const unauthClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		create(
			<QueryClientProvider client={unauthClient}>
				<MediaRequests
					userId="admin-3"
					onUnauthorized={onUnauthorized}
					openDownloads={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
	});
	await vi.waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
});

it("refreshes Overseerr via /api/providers poll after a decision when the decided row remains pending, and warns if the check fails (J)", async () => {
	const proposedJob = makeJob();
	const verifiedJob = makeJob({
		status: "succeeded",
		result: { observed: "approved", verifiedAt: FRESH_AT },
		steps: [
			{ name: "preview", status: "pending", createdAt: FRESH_AT },
			{ name: "approval", status: "approved", createdAt: FRESH_AT },
			{ name: "apply", status: "accepted", createdAt: FRESH_AT },
			{ name: "verify", status: "verified", createdAt: FRESH_AT },
		],
	});

	// Scenario 1: post-write poll succeeds and removes the decided row.
	let currentJobs: OverseerrJob[] = [];
	let savedRows: OverseerrRequestRow[] = [makeRow()];
	const polls: string[] = [];

	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const target = String(url);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			if (target === "/api/providers" && body?.action === "poll") {
				polls.push(String(body.id));
				savedRows = [];
				return jsonResponse({
					provider: {
						id: "seerr-1",
						driver: "overseerr",
						name: "Family Seerr",
						baseUrl: "http://192.0.2.14:5055",
						updatedAt: FRESH_AT,
					},
					reading: {
						ok: true,
						checkedAt: FRESH_AT,
						detail: "0 items reported.",
						items: [],
					},
				});
			}
			if (method === "GET") return jsonResponse({ jobs: currentJobs });
			if (body?.action === "overseerr_list_requests") {
				return jsonResponse({
					result: {
						connections: [makeConnection()],
						requests: savedRows,
					},
				});
			}
			if (body?.action === "overseerr_review_request") {
				currentJobs = [proposedJob];
				return jsonResponse({ job: proposedJob });
			}
			if (body?.approve === proposedJob.id) {
				// Mirror server approveOverseerrReview: settles job without updating saved reading.
				currentJobs = [verifiedJob];
				return jsonResponse({ job: verifiedJob });
			}
			return jsonResponse({ error: "Unexpected call" }, 400);
		}),
	);

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let renderer: ReactTestRenderer | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<MediaRequests
					userId="admin-j-ok"
					onUnauthorized={() => undefined}
					openDownloads={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
	});
	if (!renderer) throw new Error("renderer missing");
	const mounted = renderer;

	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain("Movie request #7"),
	);

	await act(async () => {
		findButtonByText(mounted, "Approve request").props.onClick();
	});
	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain("Confirm approval"),
	);
	await act(async () => {
		findButtonByText(mounted, "Approve request").props.onClick();
	});
	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain("Request approved"),
	);
	expect(polls).toEqual(["seerr-1"]);

	await act(async () => {
		findButtonByText(mounted, "Back to requests").props.onClick();
	});
	await vi.waitFor(() =>
		expect(textContent(mounted)).toContain(
			"No pending requests in the last check",
		),
	);
	expect(textContent(mounted)).not.toContain("Movie request #7");

	// Scenario 2: post-write poll fails (reading.ok: false) -> outcome stays shown and user is told the list is older.
	currentJobs = [];
	savedRows = [makeRow()];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const target = String(url);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			if (target === "/api/providers" && body?.action === "poll") {
				return jsonResponse({
					provider: {
						id: "seerr-1",
						driver: "overseerr",
						name: "Family Seerr",
						baseUrl: "http://192.0.2.14:5055",
						updatedAt: FRESH_AT,
					},
					reading: {
						ok: false,
						checkedAt: FRESH_AT,
						detail: "Overseerr unreachable",
						items: [],
					},
				});
			}
			if (method === "GET") return jsonResponse({ jobs: currentJobs });
			if (body?.action === "overseerr_list_requests") {
				return jsonResponse({
					result: {
						connections: [makeConnection()],
						requests: savedRows,
					},
				});
			}
			if (body?.action === "overseerr_review_request") {
				currentJobs = [proposedJob];
				return jsonResponse({ job: proposedJob });
			}
			if (body?.approve === proposedJob.id) {
				currentJobs = [verifiedJob];
				return jsonResponse({ job: verifiedJob });
			}
			return jsonResponse({ error: "Unexpected call" }, 400);
		}),
	);

	const failClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let failRenderer: ReactTestRenderer | undefined;
	await act(async () => {
		failRenderer = create(
			<QueryClientProvider client={failClient}>
				<MediaRequests
					userId="admin-j-fail"
					onUnauthorized={() => undefined}
					openDownloads={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
	});
	if (!failRenderer) throw new Error("renderer missing");
	const failMounted = failRenderer;

	await vi.waitFor(() =>
		expect(textContent(failMounted)).toContain("Movie request #7"),
	);
	await act(async () => {
		findButtonByText(failMounted, "Approve request").props.onClick();
	});
	await vi.waitFor(() =>
		expect(textContent(failMounted)).toContain("Confirm approval"),
	);
	await act(async () => {
		findButtonByText(failMounted, "Approve request").props.onClick();
	});
	await vi.waitFor(() =>
		expect(textContent(failMounted)).toContain("older check"),
	);
	expect(textContent(failMounted)).toContain("Request approved");
	expect(textContent(failMounted)).toContain("Verified in Overseerr");

	await act(async () => {
		findButtonByText(failMounted, "Back to requests").props.onClick();
	});
	expect(textContent(failMounted)).toContain("older check");
	expect(textContent(failMounted)).toContain("Movie request #7");
});

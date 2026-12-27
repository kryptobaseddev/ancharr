import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import {
	actionCatalogQuery,
	actionCatalogQueryKey,
	hubAiQueryKey,
	hubAiSettingsQuery,
	hubAiSettingsQueryKey,
} from "#/lib/ai/hub-ai-query";
import type { AISettings } from "#/lib/ai/settings";
import type { Catalog, Job } from "./action-journal";
import { HubAI } from "./hub-ai";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type ChatCallbacks = { onFinish?: () => void; onError?: () => void };
const chat = vi.hoisted(() => ({ current: {} as ChatCallbacks }));
vi.mock("@tanstack/ai-react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/ai-react")>();
	return {
		...actual,
		useChat: (options: ChatCallbacks) => {
			chat.current = options;
			return {
				messages: [],
				sendMessage: vi.fn(),
				error: undefined,
				isLoading: false,
				stop: vi.fn(),
			};
		},
	};
});

const settings: AISettings = {
	provider: "ollama",
	model: "llama3.2",
	cloudContextAllowed: false,
	ollamaOrigin: "http://127.0.0.1:11434",
	keys: { anthropic: "none", openai: "none", gemini: "none" },
	canSaveKey: true,
	source: "saved",
	checked: true,
	lastMcpRead: null,
	recent: [],
};
const proposal: Job = {
	id: "proposal-1",
	target: "Media NAS",
	action: "kb_delete_propose",
	actor: "hub-ai",
	input: {},
	planHash: "plan-1",
	status: "pending",
	createdAt: "2030-01-01T00:00:00.000Z",
	expiresAt: "2030-01-02T00:00:00.000Z",
};
const undone: Job = {
	...proposal,
	id: "change-1",
	status: "succeeded",
	canUndo: true,
};
const catalog: Catalog = {
	actions: [{ name: proposal.action, risk: "write", uiOnly: false }],
	jobs: [proposal, undone],
};
const props = {
	onKnowledge: () => undefined,
	onApproved: async () => undefined,
	onUnauthorized: () => undefined,
};

function json(value: unknown): Response {
	return new Response(JSON.stringify(value), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
	chat.current = {};
});

it("caches both server reads by account until their freshness expires", async () => {
	const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
		json(String(input) === "/api/actions" ? catalog : settings),
	);
	vi.stubGlobal("fetch", fetchMock);
	const client = new QueryClient();

	expect(actionCatalogQuery("owner").refetchOnMount).toBe("always");
	const first = await client.query(hubAiSettingsQuery("owner"));
	expect(await client.query(hubAiSettingsQuery("owner"))).toBe(first);
	expect(await client.query(actionCatalogQuery("owner"))).toEqual(catalog);
	expect(await client.query(actionCatalogQuery("owner"))).toEqual(catalog);
	await client.query(hubAiSettingsQuery("other"));
	await client.query(actionCatalogQuery("other"));

	expect(fetchMock).toHaveBeenCalledTimes(4);
	expect(hubAiSettingsQueryKey("owner")).not.toEqual(
		hubAiSettingsQueryKey("other"),
	);
	expect(actionCatalogQueryKey("owner")).not.toEqual(
		actionCatalogQueryKey("other"),
	);
	client.clear();
});

it("does not fetch or render private Hub AI data during SSR", () => {
	const fetchMock = vi.fn();
	vi.stubGlobal("fetch", fetchMock);
	const client = new QueryClient();

	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<HubAI {...props} userId="owner" />
		</QueryClientProvider>,
	);

	expect(fetchMock).not.toHaveBeenCalled();
	expect(html).toContain("Loading access…");
	expect(html).not.toContain(settings.model);
	expect(html).not.toContain(proposal.target);
	client.clear();
});

it("refetches only the active account after decide, undo and chat completion", async () => {
	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				if ("approve" in body)
					return json({ job: { ...proposal, status: "succeeded" } });
				if ("undo" in body) return json({ ok: true });
			}
			if (path === "/api/ai/settings") return json(settings);
			if (path === "/api/actions") return json(catalog);
			throw new Error(`Unexpected request: ${path}`);
		},
	);
	vi.stubGlobal("fetch", fetchMock);
	const client = new QueryClient();
	const otherSettings = { ...settings, model: "other-account-model" };
	const otherCatalog: Catalog = { actions: [], jobs: [] };
	client.setQueryData(hubAiSettingsQueryKey("other"), otherSettings);
	client.setQueryData(actionCatalogQueryKey("other"), otherCatalog);
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const getCount = (path: string) =>
		fetchMock.mock.calls.filter(
			([input, init]) => String(input) === path && init?.method !== "POST",
		).length;
	let tree: ReactTestRenderer | undefined;
	await act(async () => {
		tree = create(
			<QueryClientProvider client={client}>
				<HubAI {...props} userId="owner" />
			</QueryClientProvider>,
		);
	});
	if (!tree) throw new Error("Hub AI did not mount");
	const mounted = tree;
	await act(async () => {
		await vi.waitFor(() => {
			expect(getCount("/api/ai/settings")).toBe(1);
			expect(getCount("/api/actions")).toBe(1);
			expect(chat.current.onFinish).toBeDefined();
		});
	});

	const approve = mounted.root
		.findAllByType("button")
		.find((button) => button.props.children === "Approve and apply");
	if (!approve) throw new Error("Approval button did not render");
	await act(async () => {
		approve.props.onClick();
	});
	await act(async () => {
		await vi.waitFor(() => {
			expect(getCount("/api/ai/settings")).toBe(2);
			expect(getCount("/api/actions")).toBe(2);
		});
	});

	const undo = mounted.root
		.findAllByType("button")
		.find((button) =>
			String(button.props["aria-label"] ?? "").startsWith("Undo:"),
		);
	if (!undo) throw new Error("Undo button did not render");
	await act(async () => {
		undo.props.onClick();
	});
	await act(async () => {
		await vi.waitFor(() => {
			expect(getCount("/api/ai/settings")).toBe(3);
			expect(getCount("/api/actions")).toBe(3);
		});
	});

	await act(async () => {
		await chat.current.onFinish?.();
	});
	await act(async () => {
		await vi.waitFor(() => {
			expect(getCount("/api/ai/settings")).toBe(4);
			expect(getCount("/api/actions")).toBe(4);
		});
	});

	expect(invalidate).toHaveBeenCalledTimes(3);
	for (const call of invalidate.mock.calls)
		expect(call[0]).toEqual({ queryKey: hubAiQueryKey("owner") });
	expect(client.getQueryData(hubAiSettingsQueryKey("other"))).toEqual(
		otherSettings,
	);
	expect(client.getQueryData(actionCatalogQueryKey("other"))).toEqual(
		otherCatalog,
	);
	expect(
		client.getQueryState(hubAiSettingsQueryKey("other"))?.isInvalidated,
	).toBe(false);
	expect(
		client.getQueryState(actionCatalogQueryKey("other"))?.isInvalidated,
	).toBe(false);
	await act(async () => mounted.unmount());
	client.clear();
});

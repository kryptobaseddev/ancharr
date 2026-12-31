import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Suspense } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import {
	actionCatalogQuery,
	actionCatalogQueryKey,
	hubAiSettingsQuery,
	hubAiSettingsQueryKey,
} from "#/lib/ai/hub-ai-query";
import type { AISettings } from "#/lib/ai/settings";
import {
	beginPrivateSnapshotRead,
	clearPrivateOfflineSnapshot,
	getActiveSnapshotOwner,
	isPrivateSnapshotReadCurrent,
	markPrivateOfflineSignOut,
	readPrivateOfflineSnapshot,
	resetOfflineSnapshotStateForTests,
	savePrivateOfflineSnapshot,
	setActiveSnapshotOwner,
} from "#/lib/offline-snapshot";
import { SessionChangedError, sessionRequest } from "#/lib/owner-request";
import type { Catalog, Job } from "./action-journal";
import { LiveSetup } from "./getting-started";
import { HubAIView, pageScreens } from "./hub";
import { HubAI } from "./hub-ai";
import { lazyScreen, ScreenStatus, useScreens } from "./lazy-screen";
import { NetworkProfileForm } from "./network-profile";
import { ProviderSettings } from "./provider-settings";

const props = {
	sample: false,
	signedIn: true,
	isAdmin: true,
	onSample: () => undefined,
	onKnowledge: () => undefined,
	onApproved: async () => undefined,
	onUnauthorized: () => undefined,
};

const hubSource = readFileSync(
	resolve(process.cwd(), "src/components/hub.tsx"),
	"utf8",
);

function eagerSurfaceImport(module: string): RegExp {
	return new RegExp(
		`^(?:import|export)\\s+(?!type\\b)[^;]*?(?:from\\s*)?["'](?:\\./|#/components/)${module}(?:\\.[jt]sx?)?["'];`,
		"m",
	);
}

it("shares a single code request across intent and navigation, starting siblings together", async () => {
	const load = vi.fn(async () => ({
		default: ({ label }: { label: string }) => <p>{label}</p>,
	}));
	const First = lazyScreen(load);
	const Second = lazyScreen(load);
	expect(load).not.toHaveBeenCalled();
	const intent = First.preload();
	expect(First.preload()).toBe(intent);
	expect(load).toHaveBeenCalledTimes(1);
	function Destination() {
		useScreens([First, Second]);
		return <First label="Ready" />;
	}
	renderToString(
		<Suspense fallback={null}>
			<Destination />
		</Suspense>,
	);
	expect(load).toHaveBeenCalledTimes(2);
	const View = await intent;
	expect(renderToStaticMarkup(<View label="Ready" />)).toBe("<p>Ready</p>");
	expect(First.preload()).toBe(intent);
});

it("keeps a failed preload quiet, and asks again once somebody opens the screen", async () => {
	const load = vi.fn(async (): Promise<never> => {
		throw new Error("/private/chunk.js");
	});
	const Failed = lazyScreen(load);
	await Failed.preload();
	// A failed hover is not the answer to a later click.
	const View = await Failed.open();
	expect(load).toHaveBeenCalledTimes(2);
	if (!View) throw new Error("expected a failed view");
	expect(() => renderToStaticMarkup(<View />)).toThrow(/^View unavailable$/);
	// Opened and failed: only the owner's reload asks once more.
	// The boundary shows the failure at once; nothing waits.
	expect(Failed.open()).toBeUndefined();
	expect(() => renderToStaticMarkup(<Failed />)).toThrow(/^View unavailable$/);
	expect(await Failed.preload()).toBe(View);
	expect(load).toHaveBeenCalledTimes(2);
});

it("draws a loaded screen at once, without waiting again", async () => {
	const Loaded = lazyScreen(async () => ({ default: () => <p>Ready</p> }));
	await Loaded.preload();
	expect(Loaded.open()).toBeUndefined();
	expect(renderToStaticMarkup(<Loaded />)).toBe("<p>Ready</p>");
});

it("prepares only the intended and accessible lazy surfaces", () => {
	const admin = { sample: false, signedIn: true, isAdmin: true };
	const sample = { ...admin, sample: true };
	const member = { ...admin, isAdmin: false };
	expect(pageScreens("overview", admin)).toEqual([]);
	expect(pageScreens("network", admin)).toHaveLength(2);
	expect(pageScreens("connections", admin)).toHaveLength(2);
	expect(pageScreens("welcome", admin)).toEqual([LiveSetup]);
	expect(pageScreens("network-setup", admin)).toContain(NetworkProfileForm);
	expect(pageScreens("devices/nas", admin)[0]).not.toBe(
		pageScreens("devices", admin)[0],
	);
	for (const page of [
		"admin",
		"connections",
		"network-setup",
		"requests",
		"welcome",
	]) {
		expect(pageScreens(page, admin).length).toBeGreaterThan(0);
		expect(pageScreens(page, member)).toEqual([]);
		expect(pageScreens(page, sample)).toEqual([]);
	}
	expect(pageScreens("ai", admin)).toHaveLength(1);
	expect(pageScreens("ai", member)).toEqual([]);
	expect(pageScreens("ai", sample)).toHaveLength(1);
	expect(pageScreens("ai", sample)[0]).not.toBe(pageScreens("ai", admin)[0]);
	expect(pageScreens("settings", sample)).toEqual([]);
	expect(pageScreens("settings", member)).toHaveLength(1);
	for (const page of ["knowledge", "routines", "containers"])
		expect(pageScreens(page, admin)).toHaveLength(1);
	// The scene controls are for administrators of a real home only.
	expect(pageScreens("smart", admin)).toHaveLength(2);
	expect(pageScreens("smart", member)).toHaveLength(1);
	expect(pageScreens("smart", sample)).toHaveLength(1);
});

it("announces the requested destination before showing a slow-load indicator", () => {
	const status = renderToStaticMarkup(<ScreenStatus label="Knowledge" />);
	expect(status).toContain('aria-live="polite"');
	expect(status).toContain("sr-only");
	expect(status).toContain("Loading Knowledge…");
	expect(renderToStaticMarkup(<ScreenStatus />)).not.toContain("Loading");
});

it("keeps the member state and the sample's own words outside the lazy boundary", () => {
	const sample = renderToStaticMarkup(
		<HubAIView {...props} sample isAdmin={false} signedIn={false} />,
	);
	const member = renderToStaticMarkup(<HubAIView {...props} isAdmin={false} />);

	expect(sample).toContain("This sample contains example inventory only.");
	expect(sample).toContain("Sign in to your hub");
	expect(member).toContain("Administrator access is required.");
	for (const html of [sample, member])
		expect(html).not.toContain("Loading Hub AI");
	expect(member).not.toContain("aria-busy");
	// Only the sample's example conversation arrives later; the private Hub AI is never loaded for it.
	expect(sample).toContain("Loading the example…");
});

it("renders an accessible Suspense fallback for the private admin Hub AI", () => {
	const html = renderToString(<HubAIView {...props} />);

	expect(html).toContain('aria-busy="true"');
	expect(html).toContain('aria-live="polite"');
	expect(html).toContain("Loading Hub AI…");
});

it("defers off-Overview surfaces so they stay out of the first-load bundle", () => {
	for (const module of [
		"connection-manager",
		"routine-settings",
		"device-detail",
		"notifications",
		"account-settings",
		"agent-keys",
		"user-admin",
		"network-topology",
		"container-inventory",
		"smart-home",
		"media-requests",
		"route-setup",
		"tailscale-tagging",
		"add-device",
		"add-service",
		"inline-ask",
		"hub-ai-sample",
		"device-inventory-db",
		"workspace-hotkeys",
		"inventory-table",
	]) {
		expect(hubSource).not.toMatch(eagerSurfaceImport(module));
		expect(hubSource).toContain(`import("./${module}")`);
	}
});

it("keeps device link helpers independent of the detail screen", () => {
	for (const source of ["hub-navigation.ts", "hub-assistant.tsx"]) {
		const file = readFileSync(
			resolve(process.cwd(), "src/components", source),
			"utf8",
		);
		expect(file).not.toMatch(eagerSurfaceImport("device-detail"));
	}
});

it("detects eager aliases, side-effect imports, and re-exports", () => {
	for (const statement of [
		'import { AddDevice } from "./add-device";',
		'import "./add-device";',
		'import { AddDevice } from "#/components/add-device";',
		'export { AddDevice } from "./add-device";',
		'export * from "#/components/add-device";',
	]) {
		expect(statement).toMatch(eagerSurfaceImport("add-device"));
	}
	for (const statement of [
		'import type { AddDeviceProps } from "./add-device";',
		'const AddDevice = lazy(() => import("./add-device"));',
	]) {
		expect(statement).not.toMatch(eagerSurfaceImport("add-device"));
	}
});

it("wraps each lazy page fallback in its own accessible SuspenseBoundary", () => {
	const tags = [...hubSource.matchAll(/<\/?(?:\w+\.)?Suspense\w*(?=[\s>])/g)];
	for (const [component, label] of [
		["HubAI", "Hub AI"],
		["KnowledgeExplorer", "knowledge base"],
		["Connections", "connections"],
		["SourceSuggestions", "source suggestions"],
		["InventoryTable", "inventory"],
		["NetworkTopology", "network topology"],
		["ContainerInventory", "container inventory"],
		["MediaRequests", "media requests"],
	]) {
		const start = hubSource.search(new RegExp(`<${component}\\b`));
		expect(start, component).toBeGreaterThan(-1);
		// Include closing tags so a previous sibling cannot satisfy a missing wrapper.
		const opener = tags.filter((tag) => tag.index < start).at(-1);
		const closer = tags.find((tag) => tag.index > start);
		expect(opener?.[0], component).toBe("<SuspenseBoundary");
		expect(closer?.[0], component).toBe("</SuspenseBoundary");
		const fallback = hubSource.slice(opener?.index, start);
		expect(fallback).toContain(`Loading ${label}…`);
		expect(fallback).toContain('aria-busy="true"');
		expect(fallback).toContain('aria-live="polite"');
	}
});

function outerBoundary(
	start: string,
	end: string,
	resetKey: string,
	widgetLayout = false,
) {
	const region =
		hubSource.split(start)[1]?.split(end)[0]?.trim().replace(/\s+/g, " ") ?? "";
	expect(region.match(/<\/?(?:\w+\.)?Suspense\w*(?=[\s>])/g)).toEqual([
		"<SuspenseBoundary",
		"</SuspenseBoundary",
	]);
	const provider = widgetLayout
		? "<WidgetLayoutProvider key={widgetUserScope} userScope={widgetUserScope} > "
		: "";
	expect(
		region.startsWith(
			`${provider}<SuspenseBoundary key={${resetKey}} fallback={`,
		),
	).toBe(true);
	expect(region).toContain('aria-busy="true" aria-live="polite"');
	expect(region).toContain("Loading…");
	return region;
}

it("resets the hub body boundary when the workspace or destination changes", () => {
	const body = outerBoundary(
		'<div className="hub-body">',
		"</main>",
		`\`\${workspaceScope}:\${page}:\${welcome}:\${networkSetup}:\${selectedDeviceId ?? ""}\``,
		true,
	);
	expect(body).toMatch(
		/> \{content\(\)\} <\/SuspenseBoundary> <\/WidgetLayoutProvider> <\/div> <\/PageFrame>$/,
	);
});

it("keys the dialog boundary by panel and keeps Close outside the failed view", () => {
	const dialog = outerBoundary(
		"</Dialog.Description>",
		"</HubDialogContent>",
		'typeof panel === "object" ? panel.title : panel',
	);
	expect(dialog).toContain(
		'> {panel === "notifications" ? ( <NotificationCenter',
	);
	// HubDialogContent adds Close itself, after everything passed to it.
	expect(dialog).toMatch(
		/<span ref=\{focusLoadedDialogControl\} hidden \/> <\/SuspenseBoundary>$/,
	);
});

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

const hubSettings: AISettings = {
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
const hubProposal: Job = {
	id: "proposal-a",
	target: "Owner A NAS",
	action: "kb_delete_propose",
	actor: "hub-ai",
	input: {},
	planHash: "plan-a",
	status: "pending",
	createdAt: "2030-01-01T00:00:00.000Z",
	expiresAt: "2030-01-02T00:00:00.000Z",
};
const hubCatalog: Catalog = {
	actions: [{ name: hubProposal.action, risk: "write", uiOnly: false }],
	jobs: [hubProposal],
};
const otherCatalog: Catalog = { actions: [], jobs: [] };
const hubJson = (value: unknown) =>
	new Response(JSON.stringify(value), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
const hubOwner = (userId: string, sessionId: string) => ({
	userId,
	sessionId,
	organizationId: "home",
	ownerName: userId,
	sessionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	resetOfflineSnapshotStateForTests();
	chat.current = {};
});

function seedHub(client: QueryClient) {
	client.setQueryData(hubAiSettingsQueryKey("owner-a"), hubSettings);
	client.setQueryData(actionCatalogQueryKey("owner-a"), hubCatalog);
	client.setQueryData(hubAiSettingsQueryKey("owner-b"), {
		...hubSettings,
		model: "owner-b-model",
	});
	client.setQueryData(actionCatalogQueryKey("owner-b"), otherCatalog);
}

async function mountHub(
	client: QueryClient,
	onApproved: () => Promise<void>,
	initialView?: "chat" | "settings" | "mcp",
	onUnauthorized: () => void = () => undefined,
	onAdminKeys?: () => void,
) {
	let tree: ReactTestRenderer | undefined;
	await act(async () => {
		tree = create(
			<QueryClientProvider client={client}>
				<HubAI
					userId="owner-a"
					initialView={initialView}
					onAdminKeys={onAdminKeys}
					onKnowledge={() => undefined}
					onApproved={onApproved}
					onUnauthorized={onUnauthorized}
				/>
			</QueryClientProvider>,
		);
	});
	if (!tree) throw new Error("Hub AI did not mount");
	return tree;
}

function mockHubWrites() {
	let resolveWrite!: (response: Response) => void;
	const pendingWrite = new Promise<Response>((resolve) => {
		resolveWrite = resolve;
	});
	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			if (init?.method === "POST") return pendingWrite;
			if (path === "/api/ai/settings") return hubJson(hubSettings);
			if (path === "/api/actions") return hubJson(hubCatalog);
			throw new Error(`Unexpected request: ${path}`);
		},
	);
	vi.stubGlobal("fetch", fetchMock);
	return { resolveWrite: (response: Response) => resolveWrite(response) };
}

it("never asks for MCP keys for somebody who is not an administrator", async () => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const client = new QueryClient();
	seedHub(client);
	const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
		hubJson(String(input) === "/api/ai/settings" ? hubSettings : hubCatalog),
	);
	vi.stubGlobal("fetch", fetchMock);
	const tree = await mountHub(client, async () => undefined, "mcp");
	expect(fetchMock.mock.calls.map(([input]) => String(input))).not.toContain(
		"/api/agent-keys",
	);
	expect(JSON.stringify(tree.toJSON())).not.toContain("Active MCP clients");
	await act(async () => tree.unmount());
	client.clear();
});

it("loads active MCP key metadata through the admin session endpoint", async () => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const client = new QueryClient();
	seedHub(client);
	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			if (path === "/api/agent-keys") {
				expect(init?.credentials).toBe("same-origin");
				expect(init?.method).toBeUndefined();
				expect(new Headers(init?.headers).has("authorization")).toBe(false);
				return hubJson({
					keys: [
						{
							id: "key-a",
							name: "Synthetic home agent",
							maskedKey: "ak_••••••••",
							prefix: "ak_",
							scope: "propose",
							enabled: true,
							createdAt: "2030-01-01T00:00:00Z",
							expiresAt: null,
							lastRequest: "2030-01-02T11:45:00Z",
						},
					],
				});
			}
			if (path === "/api/ai/settings") return hubJson(hubSettings);
			if (path === "/api/actions") return hubJson(hubCatalog);
			throw new Error(`Unexpected request: ${path}`);
		},
	);
	vi.stubGlobal("fetch", fetchMock);
	const tree = await mountHub(
		client,
		async () => undefined,
		"mcp",
		() => undefined,
		() => undefined,
	);
	await act(async () => {
		await vi.waitFor(() =>
			expect(JSON.stringify(tree.toJSON())).toContain("Synthetic home agent"),
		);
	});
	expect(JSON.stringify(tree.toJSON())).toContain("Read + propose");
	expect(JSON.stringify(tree.toJSON())).toContain(
		"Read + propose · 1 active key",
	);
	expect(JSON.stringify(tree.toJSON())).toContain(
		"Proposals allowed by an active key",
	);
	expect(JSON.stringify(tree.toJSON())).toContain("Allowed");
	expect(fetchMock).toHaveBeenCalledWith(
		"/api/agent-keys",
		expect.objectContaining({ credentials: "same-origin", cache: "no-store" }),
	);
	await act(async () => tree.unmount());
	client.clear();
});

it.each([
	"sign-out",
	"expiry",
	"account-switch",
] as const)("ignores a delayed Hub AI approval after %s", async (transition) => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const client = new QueryClient();
	seedHub(client);
	const writes = mockHubWrites();
	const onApproved = vi.fn(async () => undefined);
	const tree = await mountHub(client, onApproved);
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const approve = tree.root
		.findAllByType("button")
		.find((button) => button.props.children === "Approve and apply");
	if (!approve) throw new Error("Approval button did not render");
	await act(async () => {
		approve.props.onClick();
		await Promise.resolve();
	});

	if (transition === "sign-out") clearPrivateOfflineSnapshot();
	if (transition === "account-switch")
		setActiveSnapshotOwner(hubOwner("owner-b", "session-b"));
	if (transition === "expiry") {
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + 120_000);
	}
	await act(async () => {
		writes.resolveWrite(
			hubJson({ job: { ...hubProposal, status: "succeeded" } }),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	expect(invalidate).not.toHaveBeenCalled();
	expect(onApproved).not.toHaveBeenCalled();
	expect(client.getQueryData(hubAiSettingsQueryKey("owner-b"))).toEqual({
		...hubSettings,
		model: "owner-b-model",
	});
	expect(client.getQueryData(actionCatalogQueryKey("owner-b"))).toEqual(
		otherCatalog,
	);
	await act(async () => tree.unmount());
	client.clear();
});

it("refreshes only the current account after a Hub AI approval", async () => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const client = new QueryClient();
	seedHub(client);
	const writes = mockHubWrites();
	const onApproved = vi.fn(async () => undefined);
	const tree = await mountHub(client, onApproved);
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const approve = tree.root
		.findAllByType("button")
		.find((button) => button.props.children === "Approve and apply");
	if (!approve) throw new Error("Approval button did not render");
	await act(async () => {
		approve.props.onClick();
		await Promise.resolve();
	});
	await act(async () => {
		writes.resolveWrite(
			hubJson({ job: { ...hubProposal, status: "succeeded" } }),
		);
		await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
	});

	expect(onApproved).toHaveBeenCalledTimes(1);
	expect(invalidate.mock.calls[0]?.[0]).toEqual({
		queryKey: ["hub-ai", "owner-a"],
	});
	expect(client.getQueryData(hubAiSettingsQueryKey("owner-b"))).toEqual({
		...hubSettings,
		model: "owner-b-model",
	});
	await act(async () => tree.unmount());
	client.clear();
});

it("does not restore Hub AI settings from a delayed provider save", async () => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const client = new QueryClient();
	seedHub(client);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => hubJson(hubCatalog)),
	);
	const tree = await mountHub(client, async () => undefined, "settings");
	const onSave = tree.root.findByType(ProviderSettings).props.onSave as (
		settings: AISettings,
		startedBy: ReturnType<typeof beginPrivateSnapshotRead>,
	) => void;
	const startedBy = beginPrivateSnapshotRead("owner-a");
	setActiveSnapshotOwner(hubOwner("owner-b", "session-b"));
	const key = hubAiSettingsQueryKey("owner-a");
	client.removeQueries({ queryKey: key });
	onSave({ ...hubSettings, model: "late-owner-a-model" }, startedBy);

	expect(client.getQueryData(key)).toBeUndefined();
	expect(client.getQueryData(hubAiSettingsQueryKey("owner-b"))).toEqual({
		...hubSettings,
		model: "owner-b-model",
	});
	await act(async () => tree.unmount());
	client.clear();
});

it("ignores a delayed chat completion after account switch", async () => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const client = new QueryClient();
	seedHub(client);
	mockHubWrites();
	const tree = await mountHub(client, async () => undefined);
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const question = tree.root
		.findAllByType("input")
		.find((input) => input.props["aria-label"] === "Question");
	if (!question) throw new Error("Question input did not render");
	await act(async () => {
		question.props.onChange({ target: { value: "What changed?" } });
	});
	const form = tree.root.findByType("form");
	await act(async () => {
		form.props.onSubmit({ preventDefault: () => undefined });
	});
	setActiveSnapshotOwner(hubOwner("owner-b", "session-b"));
	await act(async () => {
		await chat.current.onFinish?.();
	});

	expect(invalidate).not.toHaveBeenCalled();
	await act(async () => tree.unmount());
	client.clear();
});

/** What the screen says instead of a result. The list of changes has its own words for an undo. */
const unconfirmed = {
	approve: "Your sign-in changed before the hub answered",
	save: "Your sign-in changed before the hub answered",
	undo: "Could not confirm the undo.",
};
const undoable: Job = {
	...hubProposal,
	id: "change-a",
	status: "succeeded",
	canUndo: true,
};
/** Another account, or the same person signed in again. */
const laterSessions = [
	["another account", "owner-b", "session-b"],
	["the same user signed in again", "owner-a", "session-a2"],
] as const;

/** Mounts Hub AI and starts one write, whose answer the test gives later. */
async function startHubWrite(write: "approve" | "undo" | "save") {
	const client = new QueryClient();
	seedHub(client);
	const catalog = { ...hubCatalog, jobs: [hubProposal, undoable] };
	client.setQueryData(actionCatalogQueryKey("owner-a"), catalog);
	let answer: ((response: Response) => void) | undefined;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			if (path === "/api/ai/settings?models")
				return new Response(null, { status: 503 });
			if (init?.method === "POST")
				return new Promise<Response>((resolve) => {
					answer = resolve;
				});
			return hubJson(path === "/api/actions" ? catalog : hubSettings);
		}),
	);
	const onApproved = vi.fn(async () => undefined);
	const onUnauthorized = vi.fn();
	const tree = await mountHub(
		client,
		onApproved,
		write === "save" ? "settings" : "chat",
		onUnauthorized,
	);
	return {
		client,
		tree,
		onApproved,
		onUnauthorized,
		start: () =>
			act(async () => {
				if (write === "save")
					void tree.root
						.findByType(ProviderSettings)
						.findByType("form")
						.props.onSubmit({
							preventDefault: () => undefined,
							currentTarget: { querySelector: () => null },
						});
				else
					tree.root
						.findAllByType("button")
						.find((button) =>
							write === "approve"
								? button.props.children === "Approve and apply"
								: String(button.props["aria-label"]).startsWith("Undo:"),
						)
						?.props.onClick();
				await vi.waitFor(() => expect(answer).toBeDefined());
			}),
		answer: (response: Response) =>
			act(async () => {
				answer?.(response);
				await new Promise((resolve) => setTimeout(resolve, 0));
			}),
		text: () => JSON.stringify(tree.toJSON()),
		end: async () => {
			await act(async () => tree.unmount());
			client.clear();
		},
	};
}

it("saves a provider for the current account after the epoch moved on", async () => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const hub = await startHubWrite("save");
	// Nothing renders again here, so only a token taken when the save starts is current.
	clearPrivateOfflineSnapshot({ keepOwner: true });
	await hub.start();
	const saved = { ...hubSettings, model: "saved-model" };
	await hub.answer(hubJson({ ok: true, settings: saved }));

	expect(hub.client.getQueryData(hubAiSettingsQueryKey("owner-a"))).toEqual(
		saved,
	);
	expect(hub.text()).toContain("Provider saved and tested.");
	await hub.end();
});

for (const [who, userId, sessionId] of laterSessions) {
	it.each([
		"approve",
		"undo",
		"save",
	] as const)(`leaves ${who} signed in after a delayed 401 to %s`, async (write) => {
		setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
		const hub = await startHubWrite(write);
		await hub.start();
		setActiveSnapshotOwner(hubOwner(userId, sessionId));
		const later = beginPrivateSnapshotRead(userId);
		await hub.answer(new Response(null, { status: 401 }));

		expect(hub.onUnauthorized).not.toHaveBeenCalled();
		expect(getActiveSnapshotOwner()?.sessionId).toBe(sessionId);
		// Clearing the offline copy would have ended this read.
		expect(isPrivateSnapshotReadCurrent(later)).toBe(true);
		expect(hub.text()).toContain(unconfirmed[write]);
		await hub.end();
	});

	it.each([
		"approve",
		"undo",
		"save",
	] as const)(`does not report a delayed %s as done to ${who}`, async (write) => {
		setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
		const hub = await startHubWrite(write);
		await hub.start();
		setActiveSnapshotOwner(hubOwner(userId, sessionId));
		await hub.answer(
			hubJson({
				ok: true,
				settings: { ...hubSettings, model: "late-model" },
				job: { ...hubProposal, status: "succeeded" },
			}),
		);

		expect(hub.onApproved).not.toHaveBeenCalled();
		expect(
			hub.client.getQueryData(hubAiSettingsQueryKey("owner-a")),
		).toMatchObject({ model: hubSettings.model });
		expect(hub.text()).toContain(unconfirmed[write]);
		await hub.end();
	});
}

it.each([
	"approve",
	"undo",
	"save",
] as const)("ends the current session on a 401 to %s", async (write) => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const hub = await startHubWrite(write);
	await hub.start();
	await hub.answer(new Response(null, { status: 401 }));

	expect(hub.onUnauthorized).toHaveBeenCalledTimes(1);
	expect(getActiveSnapshotOwner()).toBeNull();
	await hub.end();
});

/** Browser storage, so the saved offline copy itself can be looked at. */
function stubStorage() {
	const items = new Map<string, string>();
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, value),
			removeItem: (key: string) => void items.delete(key),
		},
	});
}

/** Every request waits; the test answers them by path, in the order it wants. */
function holdRequests() {
	const held = new Map<string, (response: Response) => void>();
	vi.stubGlobal(
		"fetch",
		vi.fn(
			(input: RequestInfo | URL) =>
				new Promise<Response>((resolve) => held.set(String(input), resolve)),
		),
	);
	return (path: string, status: number) => {
		const answer = held.get(path);
		if (!answer) throw new Error(`Nothing asked for ${path}`);
		answer(new Response("{}", { status }));
	};
}

it.each([
	["settings", "/api/ai/settings", hubAiSettingsQuery],
	["catalog", "/api/actions", actionCatalogQuery],
] as const)("keeps the offline copy of the next account after a delayed 401 to a %s read", async (_name, path, query) => {
	stubStorage();
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const answer = holdRequests();
	const client = new QueryClient();
	const read = client
		.query<unknown>(query("owner-a") as never)
		.catch((error: unknown) => error);
	await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
	setActiveSnapshotOwner(hubOwner("owner-b", "session-b"));
	const archive = { version: 1 as const, inventory: {}, facts: [] };
	expect(
		savePrivateOfflineSnapshot(beginPrivateSnapshotRead("owner-b"), archive),
	).toBe(true);
	answer(path, 401);

	expect(await read).toBeInstanceOf(SessionChangedError);
	expect(readPrivateOfflineSnapshot()?.userId).toBe("owner-b");
	expect(getActiveSnapshotOwner()?.sessionId).toBe("session-b");
	client.clear();
});

it("ends the session once a read and a write of the same session both get a 401", async () => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const hub = await startHubWrite("approve");
	await hub.start();
	// A read nobody handles is refused first and clears the copy.
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 401 })),
	);
	await expect(sessionRequest("/api/providers")).rejects.toMatchObject({
		status: 401,
	});
	expect(getActiveSnapshotOwner()).toBeNull();
	expect(hub.onUnauthorized).not.toHaveBeenCalled();
	await hub.answer(new Response(null, { status: 401 }));

	expect(hub.onUnauthorized).toHaveBeenCalledTimes(1);
	await hub.end();
});

it.each([
	["read first", ["/api/ai/settings", "/api/actions"]],
	["write first", ["/api/actions", "/api/ai/settings"]],
] as const)("reports both 401s of a current session, %s", async (_name, order) => {
	setActiveSnapshotOwner(hubOwner("owner-a", "session-a"));
	const answer = holdRequests();
	const both = Promise.allSettled([
		sessionRequest("/api/ai/settings"),
		sessionRequest("/api/actions", { undo: "change-a" }),
	]);
	for (const path of order) {
		answer(path, 401);
		await new Promise((resolve) => setTimeout(resolve, 0));
	}

	for (const result of await both)
		expect(result).toMatchObject({ reason: { status: 401 } });
});

const nothing = () => undefined;
it.each([
	[
		"the same session was only confirmed",
		401,
		nothing,
		() => setActiveSnapshotOwner(hubOwner("owner-a", "session-a")),
	],
	[
		"the first session check answered with a member",
		401,
		nothing,
		() => setActiveSnapshotOwner(null),
	],
	[
		"the copy was cleared for the sample view",
		401,
		() => setActiveSnapshotOwner(hubOwner("owner-a", "session-a")),
		() => clearPrivateOfflineSnapshot({ keepOwner: true }),
	],
	[
		"this browser signed out",
		undefined,
		() => setActiveSnapshotOwner(hubOwner("owner-a", "session-a")),
		() => markPrivateOfflineSignOut(),
	],
	[
		"an owner signed in after a member",
		undefined,
		() => setActiveSnapshotOwner(null),
		() => setActiveSnapshotOwner(hubOwner("owner-b", "session-b")),
	],
	[
		"a 401 ended it and another account signed in",
		undefined,
		() => setActiveSnapshotOwner(hubOwner("owner-a", "session-a")),
		() => {
			clearPrivateOfflineSnapshot();
			setActiveSnapshotOwner(hubOwner("owner-b", "session-b"));
		},
	],
] as const)("judges a 401 by the session when %s", async (_name, status, before, during) => {
	before();
	const answer = holdRequests();
	const read = sessionRequest("/api/routines").catch((error: unknown) => error);
	during();
	answer("/api/routines", 401);

	expect(((await read) as Response).status).toBe(status);
});

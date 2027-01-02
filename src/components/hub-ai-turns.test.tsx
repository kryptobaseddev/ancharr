import {
	chat,
	chatParamsFromRequestBody,
	maxIterations,
	toolDefinition,
	toServerSentEventsResponse,
} from "@tanstack/ai";
import { createOllamaChat } from "@tanstack/ai-ollama";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
	actionCatalogQueryKey,
	hubAiSettingsQueryKey,
} from "#/lib/ai/hub-ai-query";
import type { AISettings } from "#/lib/ai/settings";
import {
	resetOfflineSnapshotStateForTests,
	setActiveSnapshotOwner,
} from "#/lib/offline-snapshot";
import { ActionFormCard } from "./action-form";
import type { Catalog, Job } from "./action-journal";
import { HubAI, turnText } from "./hub-ai";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
	id: "proposal",
	target: "Example NAS",
	action: "kb_delete_propose",
	actor: "hub-ai",
	input: {},
	planHash: "plan",
	status: "pending",
	createdAt: "2030-01-01T00:00:00.000Z",
	expiresAt: "2030-01-02T00:00:00.000Z",
};
const catalog: Catalog = {
	actions: [{ name: proposal.action, risk: "write", uiOnly: false }],
	jobs: [
		proposal,
		{ ...proposal, id: "done", status: "succeeded", canUndo: true },
	],
};

/** What the hub's own tools answer with: one device, and one form to fill in. */
const tools = [
	toolDefinition({
		name: "kb_list_hosts",
		description: "Devices",
		inputSchema: z.object({}),
	}).server(async () => ({ hosts: [{ id: "nas", name: "Example NAS" }] })),
	toolDefinition({
		name: "owner_form",
		description: "Form",
		inputSchema: z.object({}),
	}).server(async () => ({
		action: "kb_record_fact",
		question: "Which device?",
		fields: [{ name: "title", kind: "text", required: true }],
		values: {},
	})),
];

const json = (value: unknown) =>
	new Response(JSON.stringify(value), {
		headers: { "Content-Type": "application/json" },
	});
/** One part of an Ollama answer. */
const part = (message: object, done = false) =>
	new TextEncoder().encode(
		`${JSON.stringify({ model: settings.model, message: { role: "assistant", content: "", ...message }, done })}\n`,
	);

afterEach(() => {
	vi.unstubAllGlobals();
	resetOfflineSnapshotStateForTests();
});

/** Hub AI with its real chat client, and a model whose answers the test writes part by part. */
async function open() {
	setActiveSnapshotOwner({
		userId: "owner",
		sessionId: "session",
		organizationId: "home",
		ownerName: "owner",
		sessionExpiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
	const calls: ReadableStreamDefaultController<Uint8Array>[] = [];
	let proposed = false;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			if (path === "/api/ai/settings") return json(settings);
			if (path === "/api/actions")
				return json(proposed ? catalog : { ...catalog, jobs: [] });
			if (path !== "/api/ai/chat") throw new Error(`Unexpected: ${path}`);
			const params = await chatParamsFromRequestBody(
				JSON.parse(String(init?.body)),
			);
			const abortController = new AbortController();
			init?.signal?.addEventListener("abort", () => abortController.abort());
			return toServerSentEventsResponse(
				chat({
					adapter: createOllamaChat(settings.model, settings.ollamaOrigin),
					messages: params.messages,
					threadId: params.threadId,
					runId: params.runId,
					tools,
					agentLoopStrategy: maxIterations(6),
					abortController,
					wrapFetch: () => async () =>
						new Response(
							new ReadableStream({ start: (call) => void calls.push(call) }),
						),
					debug: false,
				}),
				{ abortController, debug: false },
			);
		}),
	);
	const client = new QueryClient();
	client.setQueryData(hubAiSettingsQueryKey("owner"), settings);
	client.setQueryData(actionCatalogQueryKey("owner"), { ...catalog, jobs: [] });
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(
			<QueryClientProvider client={client}>
				<HubAI
					userId="owner"
					onKnowledge={() => undefined}
					onUnauthorized={() => undefined}
				/>
			</QueryClientProvider>,
		);
	});
	onTestFinished(async () => {
		await act(async () => tree.unmount());
		client.clear();
	});
	// React renders when act ends, so each try has its own.
	const settle = (check: () => void) =>
		vi.waitFor(async () => {
			await act(async () => new Promise((done) => setTimeout(done, 5)));
			check();
		});
	const log = () => tree.root.findByProps({ role: "log" });
	return {
		tree,
		settle,
		log,
		cards: () =>
			log().findAll(
				(node) => node.type === "p" && node.props.children === "Hub AI",
			),
		answers: () =>
			log()
				// The type of a memo component is not findable, its props are.
				.findAll((node) => "streaming" in node.props && "text" in node.props, {
					deep: false,
				})
				.map(({ props }) => [props.text, props.streaming]),
		buttons: (name: string) =>
			tree.root.findAll(
				(node) =>
					node.type === "button" &&
					[node.props["aria-label"], node.props.children].some((label) =>
						String(label).startsWith(name),
					),
			),
		ask: async (question: string) => {
			await act(async () =>
				tree.root
					.findByProps({ "aria-label": "Question" })
					.props.onChange({ target: { value: question } }),
			);
			await act(async () =>
				tree.root
					.findAllByType("form")
					.at(-1)
					?.props.onSubmit({ preventDefault: () => undefined }),
			);
		},
		propose: () => {
			proposed = true;
		},
		/** Writes to the model call with this number, once it is open. */
		say: async (number: number, ...parts: Uint8Array[]) => {
			await settle(() => expect(calls.length).toBeGreaterThan(number));
			await act(async () => {
				for (const bytes of parts) calls[number].enqueue(bytes);
			});
		},
	};
}

const callTools = part({
	tool_calls: [
		{ function: { name: "kb_list_hosts", arguments: {} } },
		{ function: { name: "owner_form", arguments: {} } },
	],
});

it("shows an answer with tool calls as one turn while it streams and once it is done", async () => {
	const hub = await open();
	await hub.ask("How is the NAS?");
	await hub.say(
		0,
		part({ content: "Let me check." }),
		callTools,
		part({}, true),
	);
	await hub.say(1, part({ content: "It is healthy:\n\n" }));
	await hub.settle(() =>
		expect(hub.answers()).toEqual([["Let me check.\n\nIt is healthy:", true]]),
	);
	const once = () => {
		expect(hub.cards()).toHaveLength(1);
		expect(
			hub.log().findAllByProps({ "data-answer-sources": true }),
		).toHaveLength(1);
		expect(hub.log().findAllByType(ActionFormCard)).toHaveLength(1);
	};
	once();
	expect(hub.buttons("Stop reply")).toHaveLength(1);
	expect(hub.buttons("Approve and apply")).toHaveLength(0);
	hub.propose();

	await hub.say(1, part({ content: "```sh\nzpool status\n```" }, true));
	// The end of the answer reads the plans and changes again.
	await hub.settle(() => {
		expect(hub.answers()).toEqual([
			["Let me check.\n\nIt is healthy:\n\n```sh\nzpool status\n```", false],
		]);
		expect(hub.buttons("Approve and apply")).toHaveLength(1);
	});
	once();
	expect(hub.buttons("Copy sh snippet")).toHaveLength(1);
	expect(hub.buttons("Undo:")).toHaveLength(1);

	await hub.ask("And the printer?");
	await hub.say(2, part({ content: "No printer." }, true));
	await hub.settle(() =>
		expect(hub.answers().at(-1)).toEqual(["No printer.", false]),
	);
	expect(hub.cards()).toHaveLength(2);
	expect(hub.log().findAllByType(ActionFormCard)).toHaveLength(1);
});

it("keeps a stopped answer as one turn and answers the next question", async () => {
	const hub = await open();
	await hub.ask("How is the NAS?");
	await hub.say(
		0,
		part({ content: "Let me check." }),
		callTools,
		part({}, true),
	);
	await hub.say(1, part({ content: "It is" }));
	await hub.settle(() => expect(hub.answers()[0][0]).toContain("It is"));
	await act(async () => hub.buttons("Stop reply")[0].props.onClick());
	await hub.settle(() =>
		expect(hub.answers()).toEqual([["Let me check.\n\nIt is", false]]),
	);
	await hub.ask("Go on");
	await hub.say(2, part({ content: "Healthy." }, true));
	await hub.settle(() =>
		expect(hub.answers()).toEqual([
			["Let me check.\n\nIt is", false],
			["Healthy.", false],
		]),
	);
	expect(hub.cards()).toHaveLength(2);
});

it("joins the text of one turn and shows nothing for blank text", () => {
	const text = (content: string) => ({ type: "text", content });
	const call = { type: "tool-call" };
	expect(turnText([text("One "), text("two."), call, text("Three.")])).toBe(
		"One two.\n\nThree.",
	);
	expect(turnText([text("\n\n"), call])).toBe("");
});

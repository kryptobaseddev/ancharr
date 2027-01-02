import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Dispatch, useReducer, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
	type ReactTestRendererNode,
} from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sampleProviders } from "#/lib/routines/sample";
import HubAISample, { HubAISampleConversation } from "./hub-ai-sample";
import {
	initialSampleState,
	openingSampleState,
	SAMPLE_NOW,
	SAMPLE_QUESTIONS,
	type SampleAction,
	type SampleCard,
	type SampleState,
	sampleBusy,
	sampleReducer,
} from "./hub-ai-sample-model";
import { type AssistantContext, buildAssistantContext } from "./hub-assistant";
import { sampleArchive } from "./hub-data";
import { sampleRoutines } from "./routines";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// The example must never reach the network, whatever is asked, answered or approved.
const network = vi.fn();
beforeEach(() => {
	network.mockClear();
	vi.stubGlobal("fetch", network);
});
afterEach(() => {
	expect(network).not.toHaveBeenCalled();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const [STATUS, ROUTE] = SAMPLE_QUESTIONS;
const finish: SampleAction = { type: "finish" };
const ask = (text: string, context?: string): SampleAction => ({
	type: "ask",
	text,
	context,
});
const answer = (turn: number, name: string, hostId = "nas"): SampleAction => ({
	type: "answer",
	turn,
	values: { name, hostId },
});

function frozen<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value)) frozen(inner);
	}
	return value;
}
/** Runs actions over frozen state, so a reducer that changed its input would throw. */
const run = (actions: SampleAction[], from = initialSampleState) =>
	actions.reduce((state, action) => sampleReducer(frozen(state), action), from);
const access = { sample: true, signedIn: false, isAdmin: false };
const onNetwork = buildAssistantContext({ page: "network", access });
const panel = (state: SampleState, context?: AssistantContext) =>
	renderToStaticMarkup(
		<HubAISampleConversation
			state={state}
			send={() => undefined}
			context={context}
			onClearContext={() => undefined}
			onAttachContext={() => undefined}
		/>,
	);
function card<K extends SampleCard["kind"]>(
	state: SampleState,
	turn: number,
	kind: K,
) {
	const found = state.turns[turn];
	if (found?.role !== "assistant" || found.card?.kind !== kind)
		throw new Error(`turn ${turn} has no ${kind} card`);
	return found.card as Extract<SampleCard, { kind: K }>;
}
/** A reviewed plan: the form is turn 1, the plan turn 2. */
const planned = (name = "watch", hostId = "nas") =>
	run([ask(ROUTE), finish, answer(1, name, hostId), finish]);

it("answers from the readings the example hub shows, each with its source and age", () => {
	const state = run([ask(STATUS), finish]);
	const readings = sampleProviders(sampleArchive, new Date(SAMPLE_NOW)).flatMap(
		({ reading }) =>
			(reading?.items ?? []).filter(
				({ kind }) => kind === "drive" || kind === "transfer",
			),
	);
	const { sources } = card(state, 1, "sources");
	expect(sources.map(({ label }) => label)).toEqual(
		readings.map(({ name }) => name),
	);
	expect(state.turns[1]).toMatchObject({
		note: "Checked 3 example readings",
		text: "One change waits for you in Review: restart plex. Storage is healthy and 2 downloads are moving.",
	});
	const html = panel(state);
	for (const shown of [
		"Media pool",
		"Healthy, 58% full",
		"Example NAS",
		"Planet Earth III",
		"Downloading, 72%",
		"Example SABnzbd",
		'href="#devices"',
		'href="#downloads"',
	])
		expect(html).toContain(shown);
	// Every reading says how old it is, by the rule real answers use.
	expect(html.match(/5m old/g)).toHaveLength(sources.length);
});

it("shows an answer word by word and holds its card back until the last word", () => {
	let state = run([ask(STATUS)]);
	expect(sampleBusy(state)).toBe(true);
	let html = panel(state);
	expect(html).toContain('aria-busy="true"');
	expect(html).toContain('<p aria-hidden="true">One</p>');
	// A screen reader gets the whole answer once, not a word at a time.
	expect(html).toContain("Storage is healthy and 2 downloads are moving.</p>");
	expect(html).not.toContain("Media pool");

	state = run([{ type: "tick" }], state);
	expect(panel(state)).toContain('<p aria-hidden="true">One change</p>');
	let ticks = 1;
	while (sampleBusy(state)) {
		state = run([{ type: "tick" }], state);
		ticks += 1;
	}
	expect(ticks).toBe(16);
	html = panel(state);
	expect(html).toContain('aria-busy="false"');
	expect(html).toContain("Media pool");
	expect(run([{ type: "tick" }], state)).toBe(state);
});

it("never blocks a question: an answer still appearing is shown in full first", () => {
	const state = run([ask(STATUS), ask(ROUTE)]);
	expect(state.turns).toHaveLength(4);
	expect(panel(state)).toContain("Media pool");
	expect(sampleBusy(state)).toBe(true);
	// Blank questions are not asked.
	expect(run([ask("   ")], state)).toBe(state);
});

it("says what page context is attached, and leaves it out once it is cleared", () => {
	const context = buildAssistantContext({
		page: "devices",
		device: { id: "nas-01", name: "Media NAS" },
		access,
	});
	const attached = run([ask(STATUS, context.scopeLabel), finish]);
	expect(attached.turns[0]).toMatchObject({ context: "Devices · Media NAS" });
	let html = panel(attached, context);
	for (const shown of [
		"<summary",
		"Looking at: Devices · Media NAS",
		"About Devices · Media NAS",
		">Devices</dd>",
		">Media NAS</dd>",
		"Nothing leaves this tab.",
		'aria-label="Clear page context"',
		'placeholder="Ask about Devices · Media NAS"',
	])
		expect(html).toContain(shown);
	// The summary names the device; its id is not part of what is shown.
	expect(html).not.toContain("nas-01");

	const cleared = run([ask(STATUS), finish], attached);
	expect(cleared.turns[2]).not.toHaveProperty("context");
	html = panel(cleared);
	expect(html).toContain("No page attached");
	expect(html).toContain('aria-label="Attach this page"');
	expect(html).toContain('placeholder="Ask about the example hub"');
	expect(html).not.toContain("Looking at:");
	// The earlier question keeps the context it was asked with.
	expect(html.match(/About Devices · Media NAS/g)).toHaveLength(1);

	expect(panel(run([]), onNetwork)).toContain(">Nothing selected</dd>");
});

it("asks its two questions in a form with the example's devices to choose from", () => {
	const state = run([ask(ROUTE), finish]);
	expect(card(state, 1, "form")).toEqual({
		kind: "form",
		values: { name: "watch", hostId: "nas" },
		answered: false,
	});
	const html = panel(state);
	for (const shown of [
		"New private address",
		"Name before .home.example",
		'value="watch"',
		"<legend",
		"Where does Jellyfin run?",
		'type="radio"',
		"Media NAS",
		"Gateway",
		"Resolver",
		"Continue",
	])
		expect(html).toContain(shown);
	expect(html.match(/type="radio"/g)).toHaveLength(
		sampleArchive.inventory.hosts?.length ?? 0,
	);
	expect(html).toMatch(/<input(?=[^>]*value="nas")[^>]*checked=""/);
	expect(html).not.toContain('role="alert"');
});

it("refuses an answer the example cannot use, and says why at the field", () => {
	const open = run([ask(ROUTE), finish]);
	const invalid = run([answer(1, "my address")], open);
	expect(card(invalid, 1, "form").error).toMatchObject({ field: "name" });
	expect(invalid.turns).toHaveLength(2);
	const html = panel(invalid);
	expect(html).toContain('role="alert"');
	expect(html).toContain('aria-invalid="true"');
	expect(html).toMatch(/aria-describedby="[^"]+-error"/);
	expect(html).toContain('value="my address"');

	// Jellyfin already has this address in the example hub; case does not get round it.
	const taken = run([answer(1, " Jellyfin ")], open);
	expect(card(taken, 1, "form").error?.message).toContain(
		"jellyfin.home.example is already taken",
	);
	expect(
		card(run([answer(1, "watch", "attic")], open), 1, "form").error,
	).toMatchObject({ field: "hostId" });
	// A corrected answer goes through and clears the message.
	const fixed = run([answer(1, "watch")], invalid);
	expect(card(fixed, 1, "form")).toMatchObject({ answered: true });
	expect(card(fixed, 1, "form")).not.toHaveProperty("error");
});

it("turns the answers into an exact plan that changes nothing until it is approved", () => {
	const state = planned(" Watch ", "gateway");
	expect(card(state, 1, "form")).toMatchObject({
		answered: true,
		values: { name: "watch", hostId: "gateway" },
	});
	const { plan, status } = card(state, 2, "plan");
	expect(status).toBe("pending");
	expect(plan).toMatchObject({
		address: "watch.home.example",
		target: "Gateway, port 8096",
		changes: [
			{ system: "Technitium", change: "Add watch.home.example" },
			{ system: "Caddy", change: "Send it to Gateway, port 8096" },
		],
		seenFrom: "Home network only",
	});
	expect(plan.hash).toMatch(/^sample-[0-9a-f]{8}$/);
	expect(state.routes).toEqual([]);
	const html = panel(state);
	for (const shown of [
		"Your answers",
		"2 changes wait for you",
		"Add watch.home.example",
		"Send it to Gateway, port 8096",
		"Home network only",
		plan.hash,
		'aria-label="Approve watch.home.example in the example"',
		'aria-label="Decline watch.home.example"',
	])
		expect(html).toContain(shown);
	expect(html).not.toContain("Continue");
	// Submitting the same form twice gives one plan, not two.
	expect(run([answer(1, "watch", "gateway")], state)).toBe(state);
});

it("binds approval to the plan that was shown, and applies it once", () => {
	const state = planned();
	const { plan } = card(state, 2, "plan");
	// Other answers give another plan, so an approval of one cannot apply the other.
	expect(card(planned("films"), 2, "plan").plan.hash).not.toBe(plan.hash);
	expect(card(planned("watch", "gateway"), 2, "plan").plan.hash).not.toBe(
		plan.hash,
	);
	expect(
		run([{ type: "approve", turn: 2, hash: "sample-00000000" }], state),
	).toBe(state);
	expect(run([{ type: "approve", turn: 1, hash: plan.hash }], state)).toBe(
		state,
	);

	const approve: SampleAction = { type: "approve", turn: 2, hash: plan.hash };
	const approved = run([approve], state);
	expect(card(approved, 2, "plan").status).toBe("approved");
	expect(approved.routes).toEqual([
		{ address: "watch.home.example", target: "Media NAS, port 8096" },
	]);
	// A second click, or a late Decline, changes nothing.
	expect(run([approve], approved)).toBe(approved);
	expect(run([{ type: "decline", turn: 2 }], approved)).toBe(approved);
	const html = panel(approved);
	expect(html).toContain("Approved in the example");
	expect(html).toContain("No real change was made.");
	expect(html).toContain("Plan for watch.home.example");
	expect(html).not.toContain('aria-label="Approve');

	// The approved address is now taken for a later request in the same conversation.
	const again = run([ask(ROUTE), finish, answer(4, "watch")], approved);
	expect(card(again, 4, "form").error?.message).toContain("already taken");
});

it("declines a plan without changing anything, and frees its address", () => {
	const state = planned();
	// While the plan waits, a second request cannot ask for the same address.
	const second = run([ask(ROUTE), finish], state);
	expect(
		card(run([answer(4, "watch")], second), 4, "form").error,
	).toBeDefined();

	const declined = run([{ type: "decline", turn: 2 }], second);
	expect(card(declined, 2, "plan").status).toBe("declined");
	expect(declined.routes).toEqual([]);
	const html = panel(declined);
	expect(html).toContain("Declined");
	expect(html).toContain("Nothing was changed.");
	const { plan } = card(declined, 2, "plan");
	expect(run([{ type: "approve", turn: 2, hash: plan.hash }], declined)).toBe(
		declined,
	);
	expect(card(run([answer(4, "watch")], declined), 4, "form")).toMatchObject({
		answered: true,
	});
});

it("keeps every change in the conversation's own state and repeats exactly", () => {
	const archive = JSON.stringify(sampleArchive);
	const script = () => {
		const state = planned("films", "resolver");
		const { hash } = card(state, 2, "plan").plan;
		return run(
			[{ type: "approve", turn: 2, hash }, ask("What is my IP?"), finish],
			state,
		);
	};
	const first = script();
	expect(first.routes).toHaveLength(1);
	expect(script()).toEqual(first);
	expect(JSON.stringify(sampleArchive)).toBe(archive);
	expect(initialSampleState).toEqual({ turns: [], routes: [] });
	expect(run([{ type: "reset" }], first)).toBe(initialSampleState);
	// Anything else typed gets a fixed reply and no card.
	expect(first.turns.at(-1)).toMatchObject({
		text: expect.stringContaining("Nothing you type here is sent anywhere."),
	});
	expect(first.turns.at(-1)).not.toHaveProperty("card");
});

it("imports nothing that could reach a server, a model, storage or the clock", () => {
	const source = (name: string) =>
		readFileSync(resolve(process.cwd(), "src/components", name), "utf8");
	const imports = (text: string) =>
		[...text.matchAll(/from "([^"]+)"/g)].map(([, from]) => from).sort();
	const model = source("hub-ai-sample-model.ts");
	const view = source("hub-ai-sample.tsx");
	expect(imports(model)).toEqual(["#/lib/routines/sample", "./hub-data"]);
	expect(imports(view)).toEqual([
		"./dialog-focus",
		"./hub-ai-sample-model",
		"./hub-ai-sources",
		"./hub-assistant",
		"./ui/button",
		"./ui/input",
		"./ui/label",
		"react",
	]);
	for (const text of [model, view]) {
		expect(text).not.toMatch(/\bimport\(/);
		expect(text).not.toMatch(
			/\bfetch\b|XMLHttpRequest|WebSocket|EventSource|sendBeacon/,
		);
		expect(text).not.toMatch(/localStorage|sessionStorage|indexedDB|cookie/);
		expect(text).not.toMatch(/\.server\b|createServerFn|useChat|@tanstack/);
		expect(text).not.toMatch(/Date\.now|new Date\(\)|Math\.random/);
	}
});

const labelOf = (node: ReactTestInstance): string =>
	node.props["aria-label"] ??
	[node.props.children]
		.flat()
		.filter((child) => typeof child === "string")
		.join("");
const button = (tree: ReactTestRenderer, label: string) => {
	const found = tree.root
		.findAllByType("button")
		.find((node) => labelOf(node).startsWith(label));
	if (!found) throw new Error(`no button named ${label}`);
	return found;
};
const flat = (
	node: ReactTestRendererNode | ReactTestRendererNode[] | null,
): string =>
	node === null
		? ""
		: typeof node === "string"
			? node
			: Array.isArray(node)
				? node.map(flat).join("")
				: flat(node.children);
const text = (tree: ReactTestRenderer) => flat(tree.toJSON());
/** The words of the newest answer that are on screen so far. */
const visible = (tree: ReactTestRenderer) =>
	flat(
		tree.root
			.findAll((node) => node.type === "p" && node.props["aria-hidden"])
			.at(-1)?.props.children,
	);
const submit = { preventDefault: () => undefined };

it("completes the form, the approval and a reset through its own controls", async () => {
	let send: Dispatch<SampleAction> = () => undefined;
	function Harness() {
		const [state, dispatch] = useReducer(sampleReducer, initialSampleState);
		const [context, setContext] = useState<AssistantContext | undefined>(
			onNetwork,
		);
		send = dispatch;
		return (
			<HubAISampleConversation
				state={state}
				send={dispatch}
				context={context}
				onClearContext={() => setContext(undefined)}
				onAttachContext={() => setContext(onNetwork)}
			/>
		);
	}
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(<Harness />);
	});
	const input = (find: (props: Record<string, unknown>) => boolean) => {
		const found = tree.root
			.findAllByType("input")
			.find((node) => find(node.props));
		if (!found) throw new Error("no such input");
		return found;
	};
	const type = (node: ReactTestInstance, value: string) =>
		act(async () => node.props.onChange({ target: { value } }));
	const submitFirst = () =>
		act(async () => tree.root.findAllByType("form")[0].props.onSubmit(submit));

	expect(text(tree)).toContain("Example conversation.");
	await act(async () => button(tree, ROUTE).props.onClick());
	await act(async () => send(finish));
	const name = () => input((props) => props.autoCapitalize === "none");
	await type(name(), "jellyfin");
	await submitFirst();
	expect(text(tree)).toContain("jellyfin.home.example is already taken");
	expect(name().props["aria-invalid"]).toBe(true);

	await type(name(), "films");
	await act(async () =>
		input((props) => props.value === "gateway").props.onChange(),
	);
	await submitFirst();
	await act(async () => send(finish));
	expect(text(tree)).toContain("Send it to Gateway, port 8096");
	await act(async () =>
		button(tree, "Approve films.home.example").props.onClick(),
	);
	expect(text(tree)).toContain("Approved in the example");
	expect(() => button(tree, "Approve")).toThrow();

	// A typed question is asked with the page attached, then the box empties.
	const question = () =>
		input((props) => props["aria-label"] === "Your question");
	await type(question(), "What is my IP?");
	await submitFirst();
	expect(question().props.value).toBe("");
	expect(text(tree)).toContain("What is my IP?");
	expect(text(tree).match(/About Network/g)).toHaveLength(2);

	// Cleared, the next question carries no page; attached again, it does.
	await act(async () => button(tree, "Clear page context").props.onClick());
	expect(text(tree)).toContain("No page attached");
	await act(async () => button(tree, STATUS).props.onClick());
	expect(text(tree).match(/About Network/g)).toHaveLength(2);
	await act(async () => button(tree, "Attach this page").props.onClick());
	expect(text(tree)).toContain("Looking at: Network");
	await act(async () => button(tree, STATUS).props.onClick());
	expect(text(tree).match(/About Network/g)).toHaveLength(3);

	await act(async () => button(tree, "Start over").props.onClick());
	expect(text(tree)).not.toContain("films.home.example");
	expect(text(tree)).not.toContain("What is my IP?");
	await act(async () => tree.unmount());
});

it("holds its own state where the sample hub mounts it, and answers at once with reduced motion", async () => {
	expect(renderToStaticMarkup(<HubAISample context={onNetwork} />)).toContain(
		"Looking at: Network",
	);
	// Reduced motion: the answer is there at once, with no timer.
	vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(<HubAISample context={onNetwork} />);
	});
	await act(async () => button(tree, STATUS).props.onClick());
	expect(text(tree)).toContain("Media pool");
	expect(text(tree)).toContain("About Network");
	await act(async () => tree.unmount());
});

it("opens with a whole example that still works, or empty when asked to", async () => {
	expect(openingSampleState.turns).toHaveLength(5);
	expect(sampleBusy(openingSampleState)).toBe(false);
	expect(openingSampleState.routes).toEqual([]);
	const html = renderToStaticMarkup(<HubAISample opened />);
	for (const shown of [
		STATUS,
		"Media pool",
		ROUTE,
		"Your answers",
		"2 changes wait for you",
		"Approve",
	])
		expect(html).toContain(shown);
	expect(renderToStaticMarkup(<HubAISample />)).not.toContain("Media pool");
	// The answer names the decision that the example Overview shows.
	expect(JSON.stringify(sampleRoutines(sampleArchive).briefing)).toContain(
		"plex",
	);

	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(<HubAISample opened />);
	});
	await act(async () =>
		button(tree, "Approve films.home.example").props.onClick(),
	);
	expect(text(tree)).toContain("Approved in the example");
	await act(async () => button(tree, "Start over").props.onClick());
	expect(text(tree)).not.toContain("films.home.example");
	await act(async () => tree.unmount());
});

it("shows the whole example on the page when the conversation carried there is empty", async () => {
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(<HubAISample />);
	});
	expect(text(tree)).not.toContain("2 changes wait for you");
	await act(async () => tree.update(<HubAISample opened />));
	expect(text(tree)).toContain("2 changes wait for you");
	// Emptied by the visitor on the page itself, it stays empty.
	await act(async () => button(tree, "Start over").props.onClick());
	expect(text(tree)).not.toContain("2 changes wait for you");
	await act(async () => tree.unmount());

	// A conversation already under way is never replaced.
	const begun = run([ask("What is my IP?"), finish]);
	expect(run([{ type: "open" }], begun)).toBe(begun);
});

it("streams on a timer that stops with the answer", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("window", {
		matchMedia: () => ({ matches: false }),
		setInterval,
		clearInterval,
	});
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(<HubAISample />);
	});
	await act(async () => button(tree, STATUS).props.onClick());
	expect(text(tree)).not.toContain("Media pool");
	expect(vi.getTimerCount()).toBe(1);
	await act(async () => {
		vi.advanceTimersByTime(32 * 5);
	});
	expect(visible(tree)).toBe("One change waits for you in");
	expect(text(tree)).not.toContain("Media pool");
	await act(async () => {
		vi.advanceTimersByTime(32 * 20);
	});
	expect(text(tree)).toContain("Media pool");
	expect(vi.getTimerCount()).toBe(0);
	await act(async () => tree.unmount());
});

it("shows a question drafted elsewhere in the box and never sends it", async () => {
	const send = vi.fn();
	const consumed = vi.fn();
	const access = { sample: true, signedIn: false, isAdmin: false };
	const onContainers = buildAssistantContext({ page: "containers", access });
	const conversation = (
		draft: string,
		draftId: number,
		context?: AssistantContext,
	) => (
		<HubAISampleConversation
			state={initialSampleState}
			send={send}
			draft={draft}
			draftId={draftId}
			context={context}
			onConsumeHandoff={consumed}
		/>
	);
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(conversation("On Network: why?", 1, onNetwork));
	});
	const box = () =>
		tree.root.find(
			({ type, props }) =>
				type === "input" && props["aria-label"] === "Your question",
		).props;
	const show = (...next: Parameters<typeof conversation>) =>
		act(async () => tree.update(conversation(...next)));
	expect(box().value).toBe("On Network: why?");
	// The prefix follows the page, and goes with the cleared context.
	await show("On Network: why?", 1, onContainers);
	expect(box().value).toBe("On Containers: why?");
	await show("On Network: why?", 1);
	expect(box().value).toBe("why?");
	// A new handoff replaces it; one without a question leaves it.
	await show("What changed?", 2);
	expect(box().value).toBe("What changed?");
	await show("", 3);
	expect(box().value).toBe("What changed?");
	expect(send).not.toHaveBeenCalled();
	expect(consumed).not.toHaveBeenCalled();
	// Once sent, it is taken from the page that handed it over, so it cannot come back.
	await act(async () =>
		tree.root
			.find(({ props }) => props.className?.includes?.("ask-composer"))
			.props.onSubmit({ preventDefault() {} }),
	);
	expect(send).toHaveBeenCalledOnce();
	expect(consumed).toHaveBeenCalledOnce();
	await act(async () => tree.unmount());
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { HubAIView, pageScreens } from "./hub";
import { ProviderChangedNotice, providerChanged, sameModel } from "./hub-ai";
import {
	askOpener,
	buildAssistantContext,
	followDraft,
	followPage,
} from "./hub-assistant";
import { escapeCollapses, InlineAskPanel } from "./inline-ask";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const hubSource = readFileSync(
	resolve(process.cwd(), "src/components/hub.tsx"),
	"utf8",
);
const hubAiSource = readFileSync(
	resolve(process.cwd(), "src/components/hub-ai.tsx"),
	"utf8",
);
const inlineSource = readFileSync(
	resolve(process.cwd(), "src/components/inline-ask.tsx"),
	"utf8",
);

it("opens a collapsible Ask panel with the current page context", () => {
	const context = buildAssistantContext({
		page: "devices",
		device: { id: "nas-01", name: "Media NAS" },
		deviceSource: "devices",
		access: { sample: false, signedIn: true, isAdmin: true },
	});
	const html = renderToStaticMarkup(
		<InlineAskPanel askId={1} context={context} onClose={() => {}}>
			<p>Conversation</p>
		</InlineAskPanel>,
	);
	expect(html).toContain("Ask about Devices · Media NAS");
	expect(html).toContain('aria-label="Close Ask and end this conversation"');
	expect(html).toContain('aria-expanded="true"');
	expect(html).toContain("Conversation");
	// Collapsing hides the conversation; it is never unmounted.
	expect(inlineSource).toContain("hidden={!open}");
});

it("is a workspace that collapses out of the way and comes back as it was", async () => {
	const changes: boolean[] = [];
	const focused: string[] = [];
	const workspace = (expanded: boolean, askId = 1) => (
		<InlineAskPanel
			askId={askId}
			expanded={expanded}
			onExpandedChange={(next) => changes.push(next)}
			onClose={() => {}}
		>
			<input aria-label="Draft" defaultValue="half a question" />
		</InlineAskPanel>
	);
	const collapsedHtml = renderToStaticMarkup(workspace(false));
	// Collapsed, it is hidden, not removed: the draft is still in the page.
	expect(collapsedHtml).toMatch(
		/<section[^>]*class="ask-drawer"[^>]*hidden=""/,
	);
	expect(collapsedHtml).toContain('value="half a question"');
	expect(renderToStaticMarkup(workspace(true))).not.toContain('hidden=""');

	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(workspace(true), {
			createNodeMock: ({ type }) => ({
				focus: () => focused.push(String(type)),
			}),
		});
	});
	// Opening moves focus to the heading.
	expect(focused).toEqual(["h2"]);
	const section = () => tree.root.findByType("section");
	const draft = tree.root.findByType("input");
	const press = (over: object = {}) => ({
		key: "Escape",
		defaultPrevented: false,
		nativeEvent: { isComposing: false },
		currentTarget: { contains: () => true, querySelector: () => null },
		target: {},
		preventDefault: () => undefined,
		...over,
	});
	vi.stubGlobal("Node", Object);
	// Escape while composing text belongs to the keyboard.
	await act(async () =>
		section().props.onKeyDown(press({ nativeEvent: { isComposing: true } })),
	);
	expect(changes).toEqual([]);
	await act(async () => section().props.onKeyDown(press()));
	const collapse = tree.root
		.findAllByType("button")
		.find((node) => node.props["aria-expanded"] === true);
	await act(async () => collapse?.props.onClick());
	expect(changes).toEqual([false, false]);

	await act(async () => tree.update(workspace(false)));
	expect(section().props.hidden).toBe(true);
	// The same input, not a new one: what was typed is still there.
	expect(tree.root.findByType("input")).toBe(draft);
	await act(async () => tree.update(workspace(true)));
	expect(section().props.hidden).toBe(false);
	expect(tree.root.findByType("input")).toBe(draft);
	// Coming back moves focus to the heading again.
	expect(focused).toEqual(["h2", "h2"]);
	vi.unstubAllGlobals();
	await act(async () => tree.unmount());
});

it("keeps Tab inside the workspace while it covers the page, as on a phone", async () => {
	const panel = (props: { modal?: boolean; fullPage?: boolean }) => (
		<InlineAskPanel askId={1} onClose={() => {}} {...props}>
			<p>Conversation</p>
		</InlineAskPanel>
	);
	expect(renderToStaticMarkup(panel({ modal: true }))).toMatch(
		/<section[^>]*role="dialog"[^>]*aria-modal="true"/,
	);
	// Beside the page it is a region of it, and as the Hub AI page it is the page.
	for (const props of [{}, { modal: true, fullPage: true }])
		expect(renderToStaticMarkup(panel(props))).not.toContain("aria-modal");

	const focused: string[] = [];
	const stop = (name: string) => ({
		checkVisibility: () => true,
		focus: () => focused.push(name),
	});
	const first = stop("first");
	const last = stop("last");
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(panel({ modal: true }));
	});
	const section = tree.root.findByType("section");
	const press = (at: unknown, shiftKey = false, inside = true) => {
		let prevented = false;
		vi.stubGlobal("Node", Object);
		vi.stubGlobal("document", { activeElement: at });
		section.props.onKeyDown({
			key: "Tab",
			shiftKey,
			target: {},
			currentTarget: {
				contains: () => inside,
				querySelectorAll: () => [first, last],
			},
			preventDefault: () => {
				prevented = true;
			},
		});
		vi.unstubAllGlobals();
		return prevented;
	};
	// From the last control Tab comes round to the first, and back the other way.
	expect(press(last)).toBe(true);
	expect(press(first, true)).toBe(true);
	expect(focused).toEqual(["first", "last"]);
	// Anywhere else Tab is the browser's own, and a dialog opened from here keeps its order.
	expect(press(first)).toBe(false);
	expect(press(last, true)).toBe(false);
	expect(press(last, false, false)).toBe(false);
	expect(focused).toEqual(["first", "last"]);
	// A click on plain text leaves focus on the panel itself; Tab goes on inside from there.
	const { props } = section;
	vi.stubGlobal("Node", Object);
	const panelNode = {
		contains: () => true,
		querySelectorAll: () => [first, last],
	};
	vi.stubGlobal("document", { activeElement: panelNode });
	for (const shiftKey of [false, true])
		props.onKeyDown({
			key: "Tab",
			shiftKey,
			target: {},
			currentTarget: panelNode,
			preventDefault: () => undefined,
		});
	vi.unstubAllGlobals();
	expect(focused).toEqual(["first", "last", "first", "last"]);
	await act(async () => tree.unmount());
});

it("takes focus back when Tab lands on the page behind it", async () => {
	class TestElement {
		constructor(readonly inPage: boolean) {}
		closest = () => (this.inPage ? {} : null);
	}
	vi.stubGlobal("Element", TestElement);
	vi.stubGlobal(
		"MutationObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	vi.stubGlobal("cancelAnimationFrame", () => {});
	const heard = new Map<string, (event: { target: unknown }) => void>();
	const focused = vi.fn();
	const inside = new TestElement(true);
	const heading = vi.fn();
	const page = { activeElement: inside };
	let tree!: ReactTestRenderer;
	const panel = (modal: boolean) => (
		<InlineAskPanel askId={1} modal={modal} onClose={() => {}}>
			<p>Conversation</p>
		</InlineAskPanel>
	);
	await act(async () => {
		tree = create(panel(true), {
			createNodeMock: ({ type }) =>
				type === "section"
					? {
							ownerDocument: Object.assign(page, {
								addEventListener: (name: string, listener: () => void) =>
									heard.set(name, listener),
								removeEventListener: (name: string) => heard.delete(name),
							}),
							contains: (node: unknown) => node === inside,
							querySelectorAll: () => [
								{ checkVisibility: () => true, focus: focused },
							],
						}
					: { focus: heading },
		});
	});
	const land = (target: unknown) => heard.get("focusin")?.({ target });
	land(inside);
	// A dialog or menu opened from the panel stands outside the hub's page.
	land(new TestElement(false));
	expect(focused).not.toHaveBeenCalled();
	land(new TestElement(true));
	expect(focused).toHaveBeenCalledOnce();
	// Beside the page focus may go there.
	await act(async () => tree.update(panel(false)));
	land(new TestElement(true));
	expect(focused).toHaveBeenCalledOnce();
	// A window that gets too narrow leaves no focus on the page that is now covered.
	heading.mockClear();
	page.activeElement = new TestElement(true);
	await act(async () => tree.update(panel(true)));
	expect(heading).toHaveBeenCalledOnce();
	await act(async () => tree.unmount());
	vi.unstubAllGlobals();
});

it("hands focus to its heading when the control in use is hidden, removed or disabled", async () => {
	class TestElement {
		shown = true;
		off = false;
		constructor(readonly where: "panel" | "page" | "over") {}
		closest = () => (this.where === "over" ? null : {});
		checkVisibility = () => this.shown;
		matches = () => this.off;
	}
	let changed = () => {};
	const stopped = vi.fn();
	vi.stubGlobal("Element", TestElement);
	vi.stubGlobal(
		"MutationObserver",
		class {
			constructor(run: () => void) {
				changed = run;
			}
			observe() {}
			disconnect = stopped;
		},
	);
	vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
		run();
		return 1;
	});
	vi.stubGlobal("cancelAnimationFrame", () => {});
	const heard = new Map<string, (event: { target: unknown }) => void>();
	const body = new TestElement("over");
	const page = {
		body,
		activeElement: body,
		addEventListener: (name: string, listener: () => void) =>
			heard.set(name, listener),
		removeEventListener: (name: string) => heard.delete(name),
	};
	const heading = vi.fn();
	const panel = (modal: boolean) => (
		<InlineAskPanel askId={1} modal={modal} onClose={() => {}}>
			<p>Conversation</p>
		</InlineAskPanel>
	);
	let tree!: ReactTestRenderer;
	await act(async () => {
		tree = create(panel(true), {
			createNodeMock: ({ type }) =>
				type === "section"
					? {
							ownerDocument: page,
							contains: (node: TestElement) => node.where === "panel",
							querySelectorAll: () => [],
						}
					: { focus: heading },
		});
	});
	const focus = (node: TestElement) => {
		page.activeElement = node;
		heard.get("focusin")?.({ target: node });
		heading.mockClear();
	};
	// Still usable, or another control took the focus itself: nothing to do.
	const control = new TestElement("panel");
	focus(control);
	changed();
	control.off = true;
	page.activeElement = new TestElement("panel");
	changed();
	expect(heading).not.toHaveBeenCalled();
	page.activeElement = control;
	changed();
	expect(heading).toHaveBeenCalledOnce();
	// Gone from the page, behind a dialog that has just closed.
	const opener = new TestElement("panel");
	focus(opener);
	focus(new TestElement("over"));
	opener.shown = false;
	changed();
	expect(heading).not.toHaveBeenCalled();
	page.activeElement = body;
	heard.get("focusout")?.({ target: null });
	expect(heading).toHaveBeenCalledOnce();
	// Beside the page too, but not once the owner has clicked on the page's own text.
	await act(async () => tree.update(panel(false)));
	for (const movedOn of [false, true]) {
		const last = new TestElement("panel");
		focus(last);
		page.activeElement = body;
		if (movedOn) heard.get("focusout")?.({ target: last });
		last.off = true;
		changed();
		expect(heading).toHaveBeenCalledTimes(movedOn ? 0 : 1);
	}
	await act(async () => tree.unmount());
	expect(stopped).toHaveBeenCalledTimes(2);
	expect(heard.size).toBe(0);
	vi.unstubAllGlobals();
});

it("covers the page behind it while it is modal, and a click there collapses it", async () => {
	const changes: boolean[] = [];
	let tree!: ReactTestRenderer;
	const panel = (modal: boolean, expanded = true) => (
		<InlineAskPanel
			askId={1}
			modal={modal}
			expanded={expanded}
			onExpandedChange={(next) => changes.push(next)}
			onClose={() => {}}
		>
			<p>Conversation</p>
		</InlineAskPanel>
	);
	await act(async () => {
		tree = create(panel(true));
	});
	const covers = () => tree.root.findAllByProps({ className: "ask-cover" });
	expect(covers()).toHaveLength(1);
	await act(async () => covers()[0].props.onClick());
	expect(changes).toEqual([false]);
	await act(async () => tree.update(panel(true, false)));
	expect(covers()).toHaveLength(0);
	await act(async () => tree.update(panel(false)));
	expect(covers()).toHaveLength(0);
	await act(async () => tree.unmount());
});

it("stops naming the page once its context is cleared", () => {
	const html = renderToStaticMarkup(
		<InlineAskPanel askId={1} onClose={() => {}}>
			<p>Conversation</p>
		</InlineAskPanel>,
	);
	expect(html).toContain("Ask Hub AI");
	expect(html).not.toContain("Ask about");
});

it("nests its headings below the page instead of adding a second page title", () => {
	const html = renderToStaticMarkup(
		<HubAIView
			embedded
			sample
			signedIn
			isAdmin
			onSample={() => {}}
			onKnowledge={() => {}}
			onApproved={async () => {}}
			onUnauthorized={() => {}}
		/>,
	);
	// The panel around it has the heading; the example adds none of the page's own.
	expect(html).toContain("example inventory only");
	expect(html).not.toMatch(/<h[12]/);
});

it("hands a drafted question to the example", async () => {
	const access = { sample: true, signedIn: false, isAdmin: false };
	await Promise.all(pageScreens("ai", access).map(({ preload }) => preload()));
	const html = renderToStaticMarkup(
		<HubAIView
			embedded
			sample
			signedIn
			isAdmin
			handoff={{ id: 1, draft: "Why is bay 3 warm?" }}
			onSample={() => {}}
			onKnowledge={() => {}}
			onApproved={async () => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(html).toContain('value="Why is bay 3 warm?"');
});

it("keeps Ask inline while reusing preview and explicit approval controls", () => {
	const start = hubSource.indexOf("function openInlineAsk(");
	const end = hubSource.indexOf("function ask(", start);
	const openInline = hubSource.slice(start, end);
	expect(start).toBeGreaterThan(-1);
	expect(openInline).toContain("setInlineAskOpen(true)");
	expect(openInline).not.toContain('go("ai"');
	expect(openInline).not.toContain("window.location");
	expect(hubSource).toContain("onDraftHandoff={openInlineAsk}");
	expect(hubSource).toContain("<InlineAskPanel");
	expect(hubSource).toContain("handoff={assistantHandoff}");
	// The plan's values by name, not the raw record.
	expect(hubAiSource).toContain("<PlanValues value={job.input} />");
	expect(hubAiSource).not.toContain("JSON.stringify(job.input");
	expect(hubAiSource).toContain("Approve and apply");
});

it("distinguishes automatic built-in tools from external MCP client keys", () => {
	const copy = hubAiSource.replace(/\s+/g, " ");
	expect(copy).toContain(
		"Built-in tools work automatically. A key is only for external agent clients.",
	);
});
const access = { sample: false, signedIn: true, isAdmin: true };

it("keeps an open conversation across pages and relabels only the next question", () => {
	const from = buildAssistantContext({ page: "containers", access });
	const to = buildAssistantContext({ page: "network", access });
	const open = { id: 4, draft: "On Containers: why?", context: from };
	expect(followPage(open, to)).toEqual({ ...open, context: to });
	// Hub AI shows the same conversation and still knows where it came from.
	expect(followPage(open, buildAssistantContext({ page: "ai", access }))).toBe(
		open,
	);
	const cleared = { ...open, context: undefined };
	expect(followPage(cleared, to)).toBe(cleared);
	expect(followPage(undefined, to)).toBeUndefined();

	// Every way of leaving a page goes through the guard, and only Close clears.
	const body = (name: string, next: string) => {
		const start = hubSource.indexOf(`function ${name}(`);
		expect(start).toBeGreaterThan(-1);
		return hubSource.slice(start, hubSource.indexOf(next, start));
	};
	for (const leaving of [
		body("go", "const inspect"),
		body("device", "function service("),
		body("returnFromAssistant", "function runAssistantAction("),
	]) {
		expect(leaving).toContain("leaveAssistant()");
		expect(leaving).not.toContain("clearAssistantHandoff()");
	}
	expect(body("syncRoute", "syncRoute(routerRoute)")).toContain(
		"if (!askOpen.current) setAssistantHandoff(nextHandoff)",
	);
	expect(body("closeInlineAsk", "function openAssistantHandoff(")).toContain(
		"clearAssistantHandoff()",
	);
});

it("shows the same conversation as the page on Hub AI, with Close and no second heading", () => {
	const html = renderToStaticMarkup(
		<InlineAskPanel askId={1} fullPage onClose={() => {}}>
			<p>Conversation</p>
		</InlineAskPanel>,
	);
	expect(html).toContain("Conversation");
	expect(html).toContain("Close Ask and end this conversation");
	expect(html).not.toContain("<h2");
	expect(html).not.toContain("Collapse");
});

it("returns focus to the control that opened Ask", () => {
	const element = (tagName: string, dialog = false) =>
		({ tagName, closest: () => (dialog ? {} : null) }) as unknown as Element;
	const trigger = element("BUTTON");
	const input = element("INPUT");
	expect(askOpener(input, () => trigger)).toBe(input);
	expect(askOpener(element("BUTTON", true), () => trigger)).toBe(trigger);
	expect(askOpener(element("BODY"), () => trigger)).toBeNull();
	expect(askOpener(null, () => trigger)).toBeNull();
});

it("collapses on Escape only when nothing inside the panel owns the key", () => {
	const pressed = {
		key: "Escape",
		defaultPrevented: false,
		composing: false,
		inside: true,
		popupOpen: false,
	};
	expect(escapeCollapses(pressed)).toBe(true);
	for (const change of [
		{ key: "Enter" },
		{ defaultPrevented: true },
		{ composing: true },
		{ inside: false },
		{ popupOpen: true },
	])
		expect(escapeCollapses({ ...pressed, ...change })).toBe(false);
});
it("moves only the unsent draft's own prefix to the page the owner is on", () => {
	const from = buildAssistantContext({ page: "containers", access });
	const to = buildAssistantContext({ page: "network", access });
	expect(followDraft("On Containers: why?", from, to)).toBe("On Network: why?");
	expect(followDraft("why now ", from, to)).toBe("why now ");
	expect(followDraft("", from, to)).toBe("");
});

it("recognizes a turn the hub refused because the provider changed", async () => {
	const reply = (status: number, code?: string) =>
		Response.json({ error: "x", code }, { status });
	expect(await providerChanged(reply(409, "provider_changed"))).toBe(true);
	expect(await providerChanged(reply(409))).toBe(false);
	expect(await providerChanged(reply(503, "provider_changed"))).toBe(false);

	const local = {
		provider: "ollama" as const,
		model: "example-model",
		ollamaOrigin: "http://127.0.0.1:11434",
	};
	const cloud = { ...local, provider: "openai" as const, model: "example" };
	expect(sameModel(local, { ...local })).toBe(true);
	expect(sameModel(local, cloud)).toBe(false);
	expect(
		sameModel(cloud, { ...cloud, ollamaOrigin: "http://127.0.0.1:9" }),
	).toBe(true);
	expect(
		sameModel(local, { ...local, ollamaOrigin: "https://ai.example" }),
	).toBe(false);
	const html = renderToStaticMarkup(
		<ProviderChangedNotice from={local} to={cloud} onRestart={() => {}} />,
	);
	expect(html).toContain("The AI provider changed");
	expect(html).toContain("OpenAI · example");
	expect(html).toContain("Start a new conversation");
});

it("gives another user or workspace a new panel instead of the open one", () => {
	const panel = hubSource.indexOf("<InlineAskPanel");
	const wrapper = hubSource.lastIndexOf("key={workspaceScope}", panel);
	expect(wrapper).toBeGreaterThan(-1);
	expect(hubSource.slice(wrapper, panel)).not.toContain("</div>");
});

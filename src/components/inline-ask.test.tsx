import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { HubAIView } from "./hub";
import { ProviderChangedNotice, providerChanged, sameModel } from "./hub-ai";
import {
	askOpener,
	buildAssistantContext,
	followDraft,
	followPage,
} from "./hub-assistant";
import { escapeCollapses, InlineAskPanel } from "./inline-ask";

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
	expect(html).toContain("<h3");
	expect(html).not.toContain("<h1");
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
	expect(hubAiSource).toContain("JSON.stringify(job.input, null, 2)");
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
	const wrapper = hubSource.lastIndexOf("<div key={workspaceScope}", panel);
	expect(wrapper).toBeGreaterThan(-1);
	expect(hubSource.slice(wrapper, panel)).not.toContain("</div>");
});

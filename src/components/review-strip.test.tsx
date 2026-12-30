import type { ComponentProps, ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubReview, ReviewItem } from "#/lib/routines/review";
import { ReviewPage } from "./review-page";
import { itemAction, ReviewStrip } from "./review-strip";
import { sampleRoutines } from "./routines";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** What /api/setup?proxy and /api/kb?format=notices answer. */
let answers: Record<string, unknown> = {};
beforeEach(() => {
	answers = {};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: unknown) => {
			const key = Object.keys(answers).find((url) =>
				String(input).startsWith(url),
			);
			return key
				? Response.json(answers[key])
				: Response.json({ error: "no" }, { status: 404 });
		}),
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

const at = new Date(Date.now() - 3 * 60_000).toISOString();
const item = (id: string, over: Partial<ReviewItem> = {}): ReviewItem => ({
	id,
	source: "finding",
	area: "network",
	severity: "warning",
	title: `Problem ${id}`,
	detail: `Detail of ${id}`,
	foundBy: "Connection health",
	condition: "open",
	response: "none",
	firstSeen: at,
	lastSeen: at,
	resolvedAt: null,
	evidence: [],
	unknowns: [],
	suggestion: "",
	page: "network",
	ask: `Why ${id}?`,
	...over,
});
const review = (
	items: ReviewItem[],
	over: Partial<HubReview> = {},
): HubReview => ({
	status: items.length ? "attention" : "clear",
	headline: items.length ? "Something waits" : "All clear",
	checkedAt: at,
	open: items.length,
	waiting: items.filter(({ response }) => response === "none").length,
	areas: [],
	items,
	omitted: 0,
	resolved: [],
	notChecked: [],
	checkups: [],
	...over,
});

const admin = { sample: false, signedIn: true, isAdmin: true };
const member = { ...admin, isAdmin: false };
type StripProps = ComponentProps<typeof ReviewStrip>;

async function mount(
	element: ReactElement,
	options?: Parameters<typeof create>[1],
) {
	let view!: ReactTestRenderer;
	await act(async () => {
		view = create(element, options);
	});
	const read = (node: ReactTestInstance | string): string =>
		typeof node === "string" ? node : node.children.map(read).join("");
	return {
		view,
		root: view.root,
		text: () => read(view.root),
		button: (name: string) =>
			view.root.find(
				(node) =>
					node.type === "button" &&
					(node.props["aria-label"] === name || read(node) === name),
			),
		links: () =>
			view.root
				.findAll(({ type }) => type === "a")
				.map((node) => [read(node), node.props.href]),
	};
}
const strip = (props: Partial<StripProps>) => (
	<ReviewStrip sample={false} canManage={false} access={admin} {...props} />
);

it("is one small line when all is well, and says when that was checked", async () => {
	const { text, links, root } = await mount(strip({ review: review([]) }));
	expect(text()).toContain("All clear, checked 3 min ago");
	expect(links()).toEqual([["Review", "#review"]]);
	expect(root.findAllByType("button")).toHaveLength(0);
});

it("never says all clear when something was not checked", async () => {
	const { text, links } = await mount(
		strip({
			review: review([], {
				status: "unchecked",
				headline: "No problems found, but 2 checks have no current result",
			}),
		}),
	);
	expect(text()).not.toMatch(/all clear/i);
	expect(text()).toContain("2 checks have no current result");
	expect(links()).toEqual([["See why", "#review"]]);
});

it("shows the first item with one action, and opens and closes the rest in place", async () => {
	const { text, links, button, root } = await mount(
		strip({
			review: review(["a", "b", "c"].map((id) => item(id))),
		}),
	);
	expect(text()).toContain("Problem a");
	expect(text()).not.toContain("Problem b");
	expect(links()).toEqual([["Open Network", "#network"]]);
	const toggle = button("2 more");
	expect(toggle.props["aria-expanded"]).toBe(false);
	act(() => toggle.props.onClick());
	expect(root.findAllByType("li")).toHaveLength(3);
	expect(text()).toContain("Problem c");
	expect(text()).toContain("Found by: Connection health");
	act(() => button("Close").props.onClick());
	expect(root.findAllByType("li")).toHaveLength(0);
	// Closed, not gone.
	expect(text()).toContain("Problem a");
});

it("keeps the open stack short and counts the rest", async () => {
	const many = Array.from({ length: 50 }, (_, i) => item(`n${i}`));
	const { button, root, links } = await mount(
		strip({ review: review(many, { open: 130, waiting: 130, omitted: 80 }) }),
	);
	act(() => button("129 more").props.onClick());
	expect(root.findAllByType("li")).toHaveLength(4);
	expect(links()).toContainEqual(["Open Ancharr Review, 126 more", "#review"]);
});

it("counts the proxy question and the knowledge notice of an administrator, before the notes", async () => {
	answers = {
		"/api/setup?proxy": { state: "advice", declined: false },
		"/api/kb?format=notices": {
			notices: [{ id: "n1", kind: "imported", count: 2, detail: [] }],
		},
	};
	const note = review([item("note", { severity: "info" })]);
	const { text, button } = await mount(
		strip({ review: note, canManage: true }),
	);
	expect(text()).toContain("Ancharr cannot tell its visitors apart");
	expect(button("2 more")).toBeTruthy();
	// A member is not asked, and nothing is requested for them.
	vi.mocked(fetch).mockClear();
	const other = await mount(strip({ review: note, access: member }));
	expect(other.text()).toContain("Problem note");
	expect(fetch).not.toHaveBeenCalled();
});

it("offers Got it to who may say so, and never on a decision", async () => {
	const onAcknowledge = vi.fn();
	const finding = item("a");
	const approval = item("approval:1", { source: "approval", page: "ai" });
	const props = { review: review([finding, approval]), onAcknowledge };
	const { button, root } = await mount(strip({ ...props, canManage: true }));
	act(() => button("1 more").props.onClick());
	act(() => button("Got it: Problem a").props.onClick());
	expect(onAcknowledge).toHaveBeenCalledExactlyOnceWith(finding);
	expect(
		root.findAll(
			({ type, props }) =>
				type === "button" && String(props["aria-label"]).startsWith("Got it"),
		),
	).toHaveLength(1);
	const seen = await mount(strip({ ...props, access: member }));
	act(() => seen.button("1 more").props.onClick());
	expect(seen.text()).not.toContain("Got it");
	// A member cannot open Hub AI, so the way leads to the details.
	expect(seen.links()).toContainEqual(["Open review", "#review"]);
	expect(seen.links().map(([, href]) => href)).not.toContain("#ai");
});

it("says that open items were seen, not that all is clear", async () => {
	const { text } = await mount(
		strip({ review: review([item("a", { response: "acknowledged" })]) }),
	);
	expect(text()).toContain("Nothing new. 1 open item you have seen");
});

it("keeps a critical problem that was seen named and in its colour", async () => {
	const { root, text } = await mount(
		strip({
			review: review([
				item("a", { response: "acknowledged", severity: "critical" }),
				item("b", { response: "acknowledged" }),
			]),
		}),
	);
	expect(text()).toContain("Still open: Problem a, and 1 more you have seen");
	expect(text()).not.toContain("Nothing new");
	expect(
		root.findAll(({ props }) =>
			String(props.className ?? "").includes("review-tone-critical"),
		).length,
	).toBeGreaterThan(0);
	expect(text()).not.toMatch(/all clear/i);
});

it("keeps a critical problem that was seen named beside newer items", async () => {
	const { root, text, links } = await mount(
		strip({
			review: review([
				item("note", { severity: "info" }),
				item("pool", { response: "acknowledged", severity: "critical" }),
				item("fan", { response: "acknowledged", severity: "critical" }),
				item("old", { response: "acknowledged" }),
			]),
		}),
	);
	expect(text()).toContain("Problem note");
	expect(text()).toContain(
		"Still open: Problem pool, and 1 more critical you have seen",
	);
	expect(links()).toContainEqual(["Review", "#review"]);
	expect(root.findByType("section").props.className).toContain(
		"review-tone-critical",
	);
	// Without one, the newest item sets the colour and there is no such row.
	const plain = await mount(
		strip({
			review: review([
				item("note", { severity: "info" }),
				item("old", { response: "acknowledged" }),
			]),
		}),
	);
	expect(plain.text()).not.toContain("Still open");
	expect(plain.root.findByType("section").props.className).toContain(
		"review-tone-info",
	);
});

it("does not call an old load all clear while the newest one failed", async () => {
	const { text } = await mount(
		strip({ review: review([]), notice: "failed", onRetry: vi.fn() }),
	);
	expect(text()).not.toMatch(/all clear/i);
	expect(text()).toContain("This is from the last load");
});

it("keeps the focused retry control in place through a retry and hands the focus on", async () => {
	const retry = vi.fn();
	// The test renderer has no DOM: these stand in for the page's focus and the nodes that take it.
	const page = { activeElement: null as unknown };
	const headline = {
		focus: () => {
			page.activeElement = headline;
		},
	};
	const controls: unknown[] = [];
	const options = {
		createNodeMock: ({ type }: { type: unknown }) => {
			if (type === "h2") return headline;
			const control = { ownerDocument: page };
			controls.push(control);
			return control;
		},
	};
	const failed = { notice: "could not load", onRetry: retry };
	const { view, root } = await mount(strip(failed), options);
	const button = root.findByType("button");
	page.activeElement = controls[0];
	act(() => button.props.onClick());
	act(() => view.update(strip({ ...failed, retrying: true })));
	// The same mounted node: a remount would drop the keyboard focus.
	expect(root.findByType("button")).toBe(button);
	expect(controls).toHaveLength(1);
	expect(button.props["aria-busy"]).toBe(true);
	act(() => button.props.onClick());
	expect(retry).toHaveBeenCalledOnce();
	act(() => view.update(strip({ review: review([]) })));
	expect(page.activeElement).toBe(headline);

	const other = await mount(strip(failed), options);
	page.activeElement = "elsewhere";
	act(() => other.view.update(strip({ review: review([]) })));
	expect(page.activeElement).toBe("elsewhere");
});

const model = (shown: HubReview, canManage = false) =>
	({
		data: {
			...sampleRoutines({ version: 1, inventory: {}, facts: [] }),
			exampleCheckup: undefined,
			review: shown,
			canManage,
		},
		busy: false,
		failed: false,
		retrying: false,
		notice: "",
		send: vi.fn(),
		retry: vi.fn(),
	}) as unknown as ComponentProps<typeof ReviewPage>["model"];
const page = (props: Partial<ComponentProps<typeof ReviewPage>>) => (
	<ReviewPage
		model={model(review([item("a")]))}
		sample={false}
		access={admin}
		onRun={() => undefined}
		onAcknowledge={() => undefined}
		{...props}
	/>
);

it("shows the state of a problem apart from what the person said about it", () => {
	const seen = item("a", { response: "acknowledged" });
	const solved = item("b", { condition: "resolved", resolvedAt: at });
	const html = renderToStaticMarkup(
		page({ model: model(review([seen], { resolved: [solved] })) }),
	);
	expect(html).toContain("<dt>State</dt><dd>Open, first seen 3 min ago</dd>");
	expect(html).toContain("<dt>Your response</dt><dd>You said “Got it”</dd>");
	expect(html).toContain("<dt>State</dt><dd>Solved 3 min ago</dd>");
	expect(html).toContain("<dt>Your response</dt><dd>None</dd>");
});

it("keeps every action of the old briefing card on the page, each for who may use it", () => {
	const props = {
		model: model(
			review([item("a", { page: "connections", connectionId: "dns-1" })]),
			true,
		),
		onAsk: () => undefined,
	};
	const forAdmin = renderToStaticMarkup(page(props));
	for (const text of [
		"Check now",
		'href="#routines"',
		'href="#connections/dns-1"',
		'aria-label="Ask about Problem a"',
		'aria-label="Got it: Problem a"',
		"Show evidence",
		"Run a checkup",
	])
		expect(forAdmin).toContain(text);
	const forMember = renderToStaticMarkup(
		page({ model: model(review([item("a")])), access: member }),
	);
	expect(forMember).toContain("Show evidence");
	expect(forMember).toContain('href="#routines"');
	for (const text of ["Check now", "Ask about", "Got it:", "Run a checkup"])
		expect(forMember).not.toContain(text);
});

it("marks the example and asks no server for it", async () => {
	const data = sampleRoutines({ version: 1, inventory: {}, facts: [] });
	const sample = { sample: true, signedIn: false, isAdmin: false };
	const shown = await mount(
		page({
			model: { ...model(review([])), data } as never,
			sample: true,
			access: sample,
		}),
	);
	expect(shown.text()).toContain("Example data");
	expect(shown.text()).not.toContain("Show evidence");
	const open = shown.root.find(
		({ type, props }) =>
			type === "button" &&
			String(props["aria-label"]).startsWith("Open the checkup of"),
	);
	act(() => open.props.onClick());
	expect(shown.text()).toContain("What was covered");
	expect(fetch).not.toHaveBeenCalled();
});

it("offers no answer for a change that only an administrator can see", () => {
	const member = { sample: false, signedIn: true, isAdmin: false };
	const waits = item("approval:others", { source: "approval", page: "review" });
	expect(itemAction(waits, member)).toBeUndefined();
	expect(
		itemAction(
			item("question:1", { source: "question", page: "review" }),
			member,
		),
	).toEqual({ href: "#review", label: "Answer" });
});

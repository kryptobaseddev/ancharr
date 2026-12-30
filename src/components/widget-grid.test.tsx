import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import {
	type WidgetDefinition,
	WidgetGrid,
	WidgetLayoutProvider,
} from "./widget-grid";
import { widgetLayoutStorageKey } from "./widget-layout";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: ReactTestRenderer[] = [];
let previousInnerWidth: number | undefined;

afterEach(() => {
	for (const tree of mounted.splice(0)) act(() => tree.unmount());
	if (previousInnerWidth !== undefined) {
		Object.assign(window, { innerWidth: previousInnerWidth });
		previousInnerWidth = undefined;
	}
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function storage() {
	const values = new Map<string, string>();
	vi.stubGlobal("window", {
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
		localStorage: {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
		},
	});
	return values;
}

function phoneViewport() {
	const media = {
		matches: true,
		change: (): void => undefined,
		addEventListener: (_type: string, listener: () => void) => {
			media.change = listener;
		},
		removeEventListener: () => undefined,
	};
	Object.assign(window, { matchMedia: () => media });
	return media;
}

/** The box of a widget, with content of this height and warnings that end there. */
function boxMock(
	content: number,
	urgentBottoms: number[] = [],
	height = content,
) {
	const inner = {
		style: {},
		getBoundingClientRect: () => ({ top: 0, height: content }),
		querySelectorAll: () =>
			urgentBottoms.map((bottom) => ({
				getBoundingClientRect: () => ({ bottom }),
			})),
	};
	return {
		getBoundingClientRect: () => ({ height }),
		querySelector: () => inner,
	};
}

function box(root: ReactTestInstance, id: string) {
	return root
		.find((node) => node.props["data-widget-id"] === id)
		.find((node) => node.props.className === "widget-grid-box");
}

function pressText(root: ReactTestInstance, text: string) {
	act(() =>
		root
			.findAll(
				(node) =>
					node.type === "button" &&
					(node.children.join("") === text ||
						node.props["aria-label"] === text),
			)[0]
			.props.onClick(),
	);
}

/** One phone page whose widgets all hold content of the given height. */
function mountPhone(
	definitions: WidgetDefinition[],
	boxNode: unknown,
	heights?: Record<string, number>,
) {
	const values = storage();
	phoneViewport();
	if (heights)
		values.set(
			widgetLayoutStorageKey("user-a"),
			JSON.stringify({
				version: 1,
				screens: {
					overview: { order: [], sizes: {}, hidden: [], heights },
					smart: { order: [], sizes: {}, hidden: [] },
				},
				pinned: [],
			}),
		);
	const listeners = new Map<string, (event: unknown) => void>();
	const scrollBy = vi.fn();
	Object.assign(window, {
		innerHeight: 800,
		scrollBy,
		addEventListener: (type: string, listener: (event: unknown) => void) =>
			listeners.set(type, listener),
		removeEventListener: (type: string) => listeners.delete(type),
	});
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<WidgetLayoutProvider userScope="user-a">
				<WidgetGrid
					screen="overview"
					label="Overview widgets"
					definitions={definitions}
				/>
			</WidgetLayoutProvider>,
			{
				createNodeMock: (element) =>
					(element.props as { className?: string }).className ===
					"widget-grid-box"
						? boxNode
						: null,
			},
		);
	});
	if (!tree) throw new Error("Grid did not mount");
	mounted.push(tree);
	const heightsSaved = () =>
		JSON.parse(values.get(widgetLayoutStorageKey("user-a")) ?? "{}").screens
			?.overview.heights;
	const pointer = (clientY: number, clientX = 100) => ({
		pointerId: 7,
		pointerType: "touch",
		button: 0,
		clientX,
		clientY,
		currentTarget: {
			closest: () => ({
				querySelector: () => boxNode,
				getBoundingClientRect: () => ({ left: 0, width: 370 }),
			}),
		},
		preventDefault: vi.fn(),
	});
	return { root: tree.root, listeners, scrollBy, heightsSaved, pointer };
}

const lights: WidgetDefinition = {
	id: "lights",
	title: "Lights",
	pinnable: true,
	content: <button type="button">Lamp 8</button>,
};

function heightOptions(root: ReactTestInstance) {
	return root.findAll((node) => node.props["data-height-option"] !== undefined);
}

function button(root: ReactTestInstance, label: string | RegExp) {
	return root.find(
		(node) =>
			node.type === "button" &&
			(typeof label === "string"
				? node.props["aria-label"] === label
				: label.test(String(node.props["aria-label"] ?? ""))),
	);
}

function ids(tree: ReactTestRenderer) {
	return tree.root
		.findAll((node) => node.props["data-widget-id"] !== undefined)
		.map((node) => node.props["data-widget-id"]);
}

it("persists pointer and keyboard edits, keeps child actions, and restores defaults", () => {
	const values = storage();
	const open = vi.fn();
	const definitions: WidgetDefinition[] = [
		{
			id: "alpha",
			title: "Alpha",
			defaultSize: 2,
			content: (
				<button type="button" aria-label="Open Alpha" onClick={open}>
					Alpha action
				</button>
			),
		},
		{ id: "beta", title: "Beta", defaultSize: 1, content: <p>Beta content</p> },
	];
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<WidgetLayoutProvider userScope="user-a">
				<WidgetGrid
					screen="overview"
					label="Overview widgets"
					definitions={definitions}
				/>
			</WidgetLayoutProvider>,
		);
	});
	if (!tree) throw new Error("Grid did not mount");
	mounted.push(tree);
	const root = tree.root;

	expect(values.has(widgetLayoutStorageKey("user-a"))).toBe(false);
	act(() => button(root, "Open Alpha").props.onClick());
	expect(open).toHaveBeenCalledOnce();
	act(() =>
		root
			.findAllByType("button")
			.find((node) => node.props["aria-label"] === "Edit layout")
			?.props.onClick(),
	);
	act(() => button(root, "Move Alpha later").props.onClick());
	expect(ids(tree)).toEqual(["beta", "alpha"]);
	expect(
		JSON.parse(values.get(widgetLayoutStorageKey("user-a")) ?? "{}").screens
			.overview.order,
	).toEqual(["beta", "alpha"]);

	const alpha = root.find((node) => node.props["data-widget-id"] === "alpha");
	const preventDefault = vi.fn();
	act(() =>
		alpha.props.onKeyDown({ altKey: true, key: "ArrowLeft", preventDefault }),
	);
	expect(preventDefault).toHaveBeenCalledOnce();
	expect(ids(tree)).toEqual(["alpha", "beta"]);
	act(() =>
		alpha.props.onKeyDown({
			altKey: true,
			shiftKey: true,
			key: "ArrowRight",
			preventDefault,
		}),
	);
	expect(alpha.props["data-widget-size"]).toBe(3);
	expect(alpha.props["aria-keyshortcuts"]).toContain("Alt+Shift+ArrowRight");

	act(() => button(root, "Hide Alpha").props.onClick());
	expect(ids(tree)).toEqual(["beta"]);
	act(() => button(root, "Restore Alpha").props.onClick());
	expect(ids(tree)).toEqual(["alpha", "beta"]);
	act(() =>
		root
			.findAllByType("button")
			.find((node) => node.children.join("") === "Reset page")
			?.props.onClick(),
	);
	expect(ids(tree)).toEqual(["alpha", "beta"]);
	expect(
		root.find((node) => node.props["data-widget-id"] === "alpha").props[
			"data-widget-size"
		],
	).toBe(2);
	expect(
		JSON.parse(values.get(widgetLayoutStorageKey("user-a")) ?? "{}").pinned,
	).toEqual([]);
});

it("pins Smart Home widgets to Overview independently of hiding them on Smart Home", () => {
	storage();
	const definitions: WidgetDefinition[] = [
		{
			id: "smart-scenes",
			title: "Scenes",
			pinnable: true,
			content: <p>Scene controls</p>,
		},
		{
			id: "smart-provider:home",
			title: "Home hub",
			pinnable: true,
			content: <p>Home readings</p>,
		},
	];
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<WidgetLayoutProvider userScope="user-a">
				<WidgetGrid
					screen="smart"
					label="Smart Home widgets"
					definitions={definitions}
				/>
				<WidgetGrid
					screen="smart"
					label="Pinned Smart Home widgets"
					definitions={definitions}
					pinnedOnly
				/>
			</WidgetLayoutProvider>,
		);
	});
	if (!tree) throw new Error("Grids did not mount");
	mounted.push(tree);
	const root = tree.root;
	expect(ids(tree)).toEqual(["smart-scenes", "smart-provider:home"]);

	const edit = root
		.findAllByType("button")
		.find((node) => node.props["aria-label"] === "Edit layout");
	act(() => edit?.props.onClick());
	act(() => button(root, "Pin Scenes to Overview").props.onClick());
	expect(ids(tree)).toEqual([
		"smart-scenes",
		"smart-provider:home",
		"smart-scenes",
	]);
	// In both places, since one button starts editing for the whole page.
	expect(
		root
			.findAllByProps({ "aria-label": "Unpin Scenes from Overview" })
			.filter(({ type }) => type === "button")
			.map(({ props }) => props["aria-pressed"]),
	).toEqual([true, true]);

	act(() => button(root, "Hide Scenes").props.onClick());
	expect(ids(tree)).toEqual(["smart-provider:home", "smart-scenes"]);
	const pinned = root.findAll(
		(node) => node.props["data-widget-id"] === "smart-scenes",
	);
	expect(pinned).toHaveLength(1);
	expect(pinned[0].parent?.parent?.props["aria-label"]).toBe(
		"Pinned Smart Home widgets",
	);
});

it("restores only the mounted user's saved layout", () => {
	const values = storage();
	values.set(
		widgetLayoutStorageKey("user-a"),
		JSON.stringify({
			version: 1,
			screens: {
				overview: { order: ["beta", "alpha"], sizes: { beta: 4 }, hidden: [] },
				smart: { order: [], sizes: {}, hidden: [] },
			},
			pinned: [],
		}),
	);
	const definitions: WidgetDefinition[] = [
		{ id: "alpha", title: "Alpha", content: <p>Alpha</p> },
		{ id: "beta", title: "Beta", content: <p>Beta</p> },
	];
	const mount = (userScope: string) => {
		let tree: ReactTestRenderer | undefined;
		act(() => {
			tree = create(
				<WidgetLayoutProvider userScope={userScope}>
					<WidgetGrid
						screen="overview"
						label="Overview widgets"
						definitions={definitions}
					/>
				</WidgetLayoutProvider>,
			);
		});
		if (!tree) throw new Error("Grid did not mount");
		mounted.push(tree);
		return tree;
	};

	const first = mount("user-a");
	expect(ids(first)).toEqual(["beta", "alpha"]);
	expect(
		first.root.find((node) => node.props["data-widget-id"] === "beta").props[
			"data-widget-size"
		],
	).toBe(4);
	act(() => first.unmount());
	mounted.splice(mounted.indexOf(first), 1);

	const second = mount("user-b");
	expect(ids(second)).toEqual(["alpha", "beta"]);
	expect(
		second.root.find((node) => node.props["data-widget-id"] === "beta").props[
			"data-widget-size"
		],
	).toBe(2);
});

it("merges what another tab saved instead of overwriting it, and follows it", () => {
	const values = storage();
	const key = widgetLayoutStorageKey("user-a");
	const stored = new Set<(event: { key: string | null }) => void>();
	Object.assign(window, {
		addEventListener: (type: string, listener: () => void) =>
			type === "storage" && stored.add(listener),
	});
	const definitions: WidgetDefinition[] = ["alpha", "beta", "gamma"].map(
		(id) => ({ id, title: id, content: <p>{id}</p> }),
	);
	const mount = () => {
		let tree!: ReactTestRenderer;
		act(() => {
			tree = create(
				<WidgetLayoutProvider userScope="user-a">
					<WidgetGrid
						screen="overview"
						label="Overview widgets"
						definitions={definitions}
					/>
				</WidgetLayoutProvider>,
			);
		});
		mounted.push(tree);
		pressText(tree.root, "Edit layout");
		return tree;
	};
	const [one, two] = [mount(), mount()];
	pressText(one.root, "Hide alpha");
	// The second tab has not heard of it yet.
	expect(ids(two)).toEqual(["alpha", "beta", "gamma"]);
	pressText(two.root, "Hide beta");
	expect(JSON.parse(values.get(key) ?? "").screens.overview.hidden).toEqual([
		"alpha",
		"beta",
	]);
	expect(ids(two)).toEqual(["gamma"]);
	act(() => {
		for (const told of stored) told({ key });
	});
	expect(ids(one)).toEqual(["gamma"]);

	// While nothing can be saved, the page keeps its own edits.
	Object.assign(window.localStorage, {
		setItem: () => {
			throw new Error("full");
		},
	});
	pressText(one.root, "Restore alpha");
	pressText(one.root, "Restore beta");
	expect(ids(one)).toEqual(["alpha", "beta", "gamma"]);
});

it("undoes a reset without losing what another tab changed since", () => {
	const values = storage();
	const key = widgetLayoutStorageKey("user-a");
	const saved = (overview: object) =>
		JSON.stringify({
			version: 1,
			screens: { overview, smart: { order: [], sizes: {}, hidden: [] } },
			pinned: [],
		});
	values.set(
		key,
		saved({
			order: ["gamma", "alpha", "beta"],
			sizes: { alpha: 4 },
			heights: { alpha: 1 },
			hidden: ["beta"],
		}),
	);
	let tree!: ReactTestRenderer;
	act(() => {
		tree = create(
			<WidgetLayoutProvider userScope="user-a">
				<WidgetGrid
					screen="overview"
					label="Overview widgets"
					definitions={["alpha", "beta", "gamma"].map((id) => ({
						id,
						title: id,
						content: <p>{id}</p>,
					}))}
				/>
			</WidgetLayoutProvider>,
		);
	});
	mounted.push(tree);
	pressText(tree.root, "Edit layout");
	pressText(tree.root, "Reset page");
	// Another tab hides one widget and widens another.
	values.set(key, saved({ order: [], sizes: { gamma: 3 }, hidden: ["gamma"] }));
	pressText(tree.root, "Undo reset");
	expect(JSON.parse(values.get(key) ?? "").screens.overview).toEqual({
		order: ["gamma", "alpha", "beta"],
		sizes: { alpha: 4, gamma: 3 },
		heights: { alpha: 1 },
		hidden: ["beta", "gamma"],
	});
});

it("drops on the actual target and commits an edge-following resize on pointer-up", () => {
	const values = storage();
	previousInnerWidth = window.innerWidth;
	const listeners = new Map<string, (event: unknown) => void>();
	Object.assign(window, {
		innerWidth: 1440,
		addEventListener: (type: string, listener: (event: unknown) => void) =>
			listeners.set(type, listener),
		removeEventListener: (type: string) => listeners.delete(type),
	});
	const definitions: WidgetDefinition[] = [
		{ id: "alpha", title: "Alpha", defaultSize: 2, content: <p>Alpha</p> },
		{ id: "beta", title: "Beta", defaultSize: 1, content: <p>Beta</p> },
		{ id: "gamma", title: "Gamma", defaultSize: 1, content: <p>Gamma</p> },
	];
	const card = (id: string, left: number) => {
		const mock = {
			dataset: { widgetId: id },
			getBoundingClientRect: () => ({
				left,
				top: 0,
				right: left + 185,
				bottom: 200,
				width: 185,
				height: 200,
			}),
			closest: () => mock,
		};
		return mock;
	};
	const cards = {
		alpha: card("alpha", 100),
		beta: card("beta", 305),
		gamma: card("gamma", 510),
	};
	const grid = {
		getBoundingClientRect: () => ({ left: 100, right: 900, width: 800 }),
		querySelectorAll: () => Object.values(cards),
		contains: (node: unknown) =>
			Object.values(cards).some((card) => card === node),
	};
	let columns = "185px 185px 185px 185px";
	vi.stubGlobal("getComputedStyle", () => ({ gridTemplateColumns: columns }));
	vi.stubGlobal("document", { elementsFromPoint: () => [cards.gamma] });
	const media = phoneViewport();
	media.matches = false;
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<WidgetLayoutProvider userScope="user-a">
				<WidgetGrid
					screen="overview"
					label="Overview widgets"
					definitions={definitions}
				/>
			</WidgetLayoutProvider>,
			{
				createNodeMock: (element) => {
					const props = element.props as {
						className?: string;
						"data-widget-id"?: keyof typeof cards;
					};
					if (props.className === "widget-grid") return grid;
					return props["data-widget-id"]
						? cards[props["data-widget-id"]]
						: null;
				},
			},
		);
	});
	if (!tree) throw new Error("Grid did not mount");
	mounted.push(tree);
	const root = tree.root;
	act(() =>
		root
			.findAllByType("button")
			.find((node) => node.props["aria-label"] === "Edit layout")
			?.props.onClick(),
	);

	const currentTarget = { closest: () => cards.alpha };
	const event = (
		pointerType: "mouse" | "touch",
		clientX: number,
		clientY: number,
	) => ({
		pointerId: 7,
		pointerType,
		button: 0,
		clientX,
		clientY,
		currentTarget,
		preventDefault: vi.fn(),
	});
	const drag = root.find((node) => node.props["data-drag-handle"] === "alpha");
	act(() => drag.props.onPointerDown(event("touch", 0, 0)));
	act(() => listeners.get("pointermove")?.(event("touch", 650, 100)));
	expect(ids(tree)).toEqual(["alpha", "beta", "gamma"]);
	expect(
		root.find((node) => node.props["data-widget-id"] === "gamma").props[
			"data-drop-position"
		],
	).toBe("after");
	act(() => listeners.get("pointerup")?.(event("touch", 650, 100)));
	expect(ids(tree)).toEqual(["beta", "gamma", "alpha"]);
	expect(
		JSON.parse(values.get(widgetLayoutStorageKey("user-a")) ?? "{}").screens
			.overview.order,
	).toEqual(["beta", "gamma", "alpha"]);
	// The drag's own listeners are gone; the page still hears of other tabs.
	expect([...listeners.keys()]).toEqual(["storage"]);

	const resize = root.find(
		(node) => node.props["data-resize-handle"] === "alpha",
	);
	act(() => resize.props.onPointerDown(event("mouse", 285, 100)));
	act(() => listeners.get("pointermove")?.(event("mouse", 700, 100)));
	const beforeUp = root.find(
		(node) => node.props["data-widget-id"] === "alpha",
	);
	expect(beforeUp.props["data-widget-size"]).toBe(2);
	expect(beforeUp.props.style["--widget-span-desktop"]).toBe(3);
	expect(beforeUp.props.style.width).toBe(600);
	act(() => listeners.get("pointerup")?.(event("mouse", 700, 100)));
	expect(
		root.find((node) => node.props["data-widget-id"] === "alpha").props[
			"data-widget-size"
		],
	).toBe(3);
	expect(
		JSON.parse(values.get(widgetLayoutStorageKey("user-a")) ?? "{}").screens
			.overview.sizes.alpha,
	).toBe(3);

	// Beside an open Ask the same wide screen shows two columns, so half of them is one.
	columns = "390px 390px";
	act(() => resize.props.onPointerDown(event("mouse", 285, 100)));
	act(() => listeners.get("pointermove")?.(event("mouse", 480, 100)));
	act(() => listeners.get("pointerup")?.(event("mouse", 480, 100)));
	expect(
		root.find((node) => node.props["data-widget-id"] === "alpha").props[
			"data-widget-size"
		],
	).toBe(1);

	// Released in a gap or past the last card, it goes next to the nearest one.
	vi.stubGlobal("document", { elementsFromPoint: () => [] });
	const drop = (x: number, y: number) => {
		const handle = root.find(
			(node) => node.props["data-drag-handle"] === "alpha",
		);
		act(() => handle.props.onPointerDown(event("touch", 400, 400)));
		act(() => listeners.get("pointermove")?.(event("touch", x, y)));
		act(() => listeners.get("pointerup")?.(event("touch", x, y)));
		return ids(tree as ReactTestRenderer);
	};
	expect(drop(300, 50)).toEqual(["alpha", "beta", "gamma"]);
	// A press that hardly moved is no move, wherever it is.
	expect(drop(404, 402)).toEqual(["alpha", "beta", "gamma"]);
	expect(drop(600, 900)).toEqual(["beta", "gamma", "alpha"]);
	// Closest to its own place, it stays.
	expect(drop(20, 50)).toEqual(["beta", "gamma", "alpha"]);
});

it("keeps the briefing visible and resets only the current page with undo", () => {
	const values = storage();
	values.set(
		widgetLayoutStorageKey("user-a"),
		JSON.stringify({
			version: 1,
			screens: {
				overview: {
					order: ["alpha", "briefing"],
					sizes: {},
					hidden: ["briefing"],
				},
				smart: { order: ["media", "scenes"], sizes: { scenes: 4 }, hidden: [] },
			},
			pinned: ["scenes"],
		}),
	);
	const overview: WidgetDefinition[] = [
		{
			id: "briefing",
			title: "Briefing",
			hideable: false,
			content: <p>Approvals</p>,
		},
		{ id: "alpha", title: "Alpha", content: <p>Alpha</p> },
	];
	const smart: WidgetDefinition[] = [
		{ id: "scenes", title: "Scenes", pinnable: true, content: <p>Scenes</p> },
		{ id: "media", title: "Media", pinnable: true, content: <p>Media</p> },
	];
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<WidgetLayoutProvider userScope="user-a">
				<WidgetGrid
					screen="overview"
					label="Overview widgets"
					definitions={overview}
				/>
				<WidgetGrid
					screen="smart"
					label="Smart Home widgets"
					definitions={smart}
				/>
				<WidgetGrid
					screen="smart"
					label="Pinned Smart Home widgets"
					definitions={smart}
					pinnedOnly
				/>
			</WidgetLayoutProvider>,
		);
	});
	if (!tree) throw new Error("Grids did not mount");
	mounted.push(tree);
	const root = tree.root;
	const overviewGrid = root.find(
		(node) =>
			node.type === "section" &&
			node.props["aria-label"] === "Overview widgets",
	);
	const smartGrid = root.find(
		(node) =>
			node.type === "section" &&
			node.props["aria-label"] === "Smart Home widgets",
	);
	act(() =>
		overviewGrid
			.findAllByType("button")
			.find((node) => node.props["aria-label"] === "Edit layout")
			?.props.onClick(),
	);
	expect(
		root.findAll((node) => node.props["aria-label"] === "Hide Briefing"),
	).toHaveLength(0);
	expect(button(root, "Hide Alpha")).toBeDefined();

	act(() =>
		smartGrid
			.findAllByType("button")
			.find((node) => node.children.join("") === "Reset page")
			?.props.onClick(),
	);
	expect(ids(tree)).toEqual(["alpha", "briefing", "scenes", "media", "scenes"]);
	expect(
		JSON.parse(values.get(widgetLayoutStorageKey("user-a")) ?? "{}").pinned,
	).toEqual(["scenes"]);
	act(() =>
		smartGrid
			.findAllByType("button")
			.find((node) => node.children.join("") === "Undo reset")
			?.props.onClick(),
	);
	expect(ids(tree)).toEqual(["alpha", "briefing", "media", "scenes", "scenes"]);
	expect(
		root.findAll((node) => node.props["data-widget-id"] === "scenes")[0].props[
			"data-widget-size"
		],
	).toBe(4);
});

it("offers heights by tap and keyboard that persist per scope and join reset and undo", () => {
	const values = storage();
	phoneViewport();
	const scope = "org-a:user-a";
	const saved = {
		version: 1,
		screens: {
			overview: { order: [], sizes: {}, hidden: [] },
			smart: {
				order: ["media", "scenes"],
				sizes: { scenes: 4 },
				hidden: ["extra"],
			},
		},
		pinned: ["scenes"],
	};
	const resized = {
		...saved,
		screens: {
			...saved.screens,
			smart: { ...saved.screens.smart, heights: { scenes: 3, media: 1 } },
		},
	};
	values.set(widgetLayoutStorageKey(scope), JSON.stringify(saved));
	const run = vi.fn();
	const definitions: WidgetDefinition[] = [
		{
			id: "scenes",
			title: "Scenes",
			pinnable: true,
			content: (
				<button type="button" aria-label="Run scene" onClick={run}>
					Run
				</button>
			),
		},
		{ id: "media", title: "Media", pinnable: true, content: <p>Media</p> },
		{ id: "extra", title: "Extra", content: <p>Extra</p> },
	];
	const mount = (userScope: string) => {
		let tree: ReactTestRenderer | undefined;
		act(() => {
			tree = create(
				<WidgetLayoutProvider userScope={userScope}>
					<WidgetGrid
						screen="smart"
						label="Smart Home widgets"
						definitions={definitions}
					/>
				</WidgetLayoutProvider>,
			);
		});
		if (!tree) throw new Error("Grid did not mount");
		mounted.push(tree);
		return tree;
	};
	const unmount = (tree: ReactTestRenderer) => {
		act(() => tree.unmount());
		mounted.splice(mounted.indexOf(tree), 1);
	};
	const widget = (root: ReactTestInstance, id: string) =>
		root.find((node) => node.props["data-widget-id"] === id);
	const press = (root: ReactTestInstance, text: string) =>
		act(() =>
			root
				.findAllByType("button")
				.find(
					(node) =>
						node.children.join("") === text ||
						node.props["aria-label"] === text,
				)
				?.props.onClick(),
		);
	const stored = () =>
		JSON.parse(values.get(widgetLayoutStorageKey(scope)) ?? "{}");

	const first = mount(scope);
	let root = first.root;
	expect(box(root, "scenes").props.style).toEqual({ height: undefined });
	expect(heightOptions(root)).toHaveLength(0);
	press(root, "Edit layout");
	expect(heightOptions(root).map((node) => node.props["aria-pressed"])).toEqual(
		[false, false, false, false, false, false],
	);

	act(() => button(root, "Compact height for Scenes").props.onClick());
	expect(widget(root, "scenes").props["data-widget-height"]).toBe(1);
	expect(button(root, "Compact height for Scenes").props["aria-pressed"]).toBe(
		true,
	);
	expect(box(root, "scenes").props.style).toEqual({ height: 120 });
	act(() => button(root, "Run scene").props.onClick());
	expect(run).toHaveBeenCalledOnce();

	const key = (name: string) => ({
		key: name,
		preventDefault: vi.fn(),
		stopPropagation: vi.fn(),
	});
	const handle = root.find(
		(node) => node.props["data-resize-handle"] === "scenes",
	);
	act(() => handle.props.onKeyDown(key("ArrowDown")));
	expect(widget(root, "scenes").props["data-widget-height"]).toBe(2);
	// Scenes is already full width; its phone height can still grow.
	expect(button(root, "Make Scenes larger").props.disabled).toBe(false);
	act(() => button(root, "Make Scenes larger").props.onClick());
	expect(box(root, "scenes").props.style).toEqual({ minHeight: 360 });
	expect(button(root, "Make Scenes larger").props.disabled).toBe(true);
	act(() =>
		widget(root, "scenes").props.onKeyDown({
			...key("ArrowLeft"),
			altKey: true,
			shiftKey: true,
		}),
	);
	expect(widget(root, "scenes").props["data-widget-height"]).toBe(2);
	act(() => button(root, "Expanded height for Scenes").props.onClick());
	act(() => button(root, "Compact height for Media").props.onClick());
	expect(stored()).toEqual(resized);
	expect(ids(first)).toEqual(["media", "scenes"]);

	unmount(first);
	const other = mount("org-b:user-a");
	expect(
		widget(other.root, "scenes").props["data-widget-height"],
	).toBeUndefined();
	unmount(other);
	expect(stored()).toEqual(resized);

	root = mount(scope).root;
	expect(widget(root, "scenes").props["data-widget-height"]).toBe(3);
	expect(box(root, "media").props.style).toEqual({ height: 120 });
	press(root, "Edit layout");
	press(root, "Reset page");
	expect(widget(root, "scenes").props["data-widget-height"]).toBeUndefined();
	expect(widget(root, "media").props["data-widget-height"]).toBeUndefined();
	expect(stored()).toEqual({
		...saved,
		screens: {
			...saved.screens,
			smart: { order: [], sizes: {}, hidden: [] },
		},
	});
	press(root, "Undo reset");
	expect(stored()).toEqual(resized);
	expect(widget(root, "scenes").props["data-widget-height"]).toBe(3);
	expect(widget(root, "scenes").props["data-widget-size"]).toBe(4);
});
it("starts a height drag at the real height and saves the size that was shown", () => {
	const { root, listeners, heightsSaved, pointer } = mountPhone(
		[lights],
		boxMock(765),
	);
	pressText(root, "Edit layout");
	const handle = () =>
		root.find((node) => node.props["data-resize-handle"] === "lights");
	const guide = () =>
		root.findAll((node) => node.props["data-snap-size"] !== undefined)[0];

	act(() => handle().props.onPointerDown(pointer(40)));
	expect(box(root, "lights").props.style).toEqual({ height: 765 });
	expect(guide()).toBeUndefined();
	act(() => listeners.get("pointerup")?.(pointer(40)));
	expect(heightsSaved()).toBeUndefined();

	act(() => handle().props.onPointerDown(pointer(600)));
	act(() => listeners.get("pointermove")?.(pointer(500)));
	expect(box(root, "lights").props.style).toEqual({ height: 665 });
	expect(guide().props.style).toEqual({ height: 765 });
	act(() => listeners.get("pointermove")?.(pointer(100)));
	expect(box(root, "lights").props.style).toEqual({ height: 265 });
	expect(guide().props["data-snap-size"]).toBe(2);
	expect(guide().props.style).toEqual({ height: 220 });
	act(() => listeners.get("pointerup")?.(pointer(100)));
	expect(heightsSaved()).toEqual({ lights: 2 });
	expect(box(root, "lights").props.style).toEqual({ height: 220 });
	expect(guide()).toBeUndefined();
});

it("cuts long content and opens it by Show all or by focus on a hidden control", () => {
	const { root } = mountPhone([lights], boxMock(765), { lights: 2 });
	const isCut = () => box(root, "lights").props["data-cut"] === "true";
	expect(box(root, "lights").props.style).toEqual({ height: 220 });
	expect(isCut()).toBe(true);

	act(() => button(root, "Show all of Lights").props.onClick());
	expect(isCut()).toBe(false);
	expect(button(root, "Show less of Lights").props["aria-expanded"]).toBe(true);
	act(() => button(root, "Show less of Lights").props.onClick());
	expect(isCut()).toBe(true);

	vi.useFakeTimers();
	const scrollIntoView = vi.fn();
	const focus = (bottom: number) =>
		act(() =>
			root
				.find((node) => node.props.className === "widget-grid-content")
				.props.onFocus({
					target: { getBoundingClientRect: () => ({ bottom }), scrollIntoView },
					currentTarget: { getBoundingClientRect: () => ({ bottom: 176 }) },
				}),
		);
	focus(120);
	expect(isCut()).toBe(true);
	focus(700);
	expect(isCut()).toBe(false);
	vi.runAllTimers();
	expect(scrollIntoView).toHaveBeenCalledOnce();
});

it("keeps a pending approval inside a compact widget in view", () => {
	const { root } = mountPhone([lights], boxMock(765, [60, 188]), { lights: 1 });
	expect(box(root, "lights").props.style).toEqual({ height: 232 });
});

it("fixes no height before somebody picks one, and never on small parts", () => {
	const filter = {
		...lights,
		id: "filter",
		title: "Filter",
		adjustableHeight: false,
	};
	const { root } = mountPhone([lights, filter], boxMock(44), { filter: 1 });
	for (const id of ["lights", "filter"]) {
		expect(box(root, id).props.style).toEqual({ height: undefined });
		expect(box(root, id).props["data-cut"]).toBeUndefined();
	}
	expect(
		JSON.stringify(root.findAll(() => true).map(({ props }) => props.style)),
	).not.toContain("px");
	pressText(root, "Edit layout");
	expect(heightOptions(root)).toHaveLength(3);
	expect(
		root.findAll((node) => node.props["data-resize-handle"] === "filter"),
	).toHaveLength(0);
});

it("shows icons with spoken names in edit mode and keeps every action", () => {
	const { root } = mountPhone(
		[lights, { ...lights, id: "media", title: "Media" }],
		boxMock(300),
	);
	pressText(root, "Edit layout");
	const bar = root
		.find((node) => node.props["data-widget-id"] === "lights")
		.find((node) => node.props.className === "widget-edit-bar");
	const controls = bar.findAll(
		(node) => node.type === "button" || node.type === "summary",
	);
	expect(controls.map((node) => node.props["aria-label"])).toEqual([
		"Move Lights: drag to a target or use arrow keys",
		"Resize Lights: drag its edge or use arrow keys",
		"Pin Lights to Overview",
		"More actions for Lights",
		"Move Lights earlier",
		"Move Lights later",
		"Make Lights smaller",
		"Make Lights larger",
		"Hide Lights",
		"Compact height for Lights",
		"Regular height for Lights",
		"Expanded height for Lights",
	]);
	for (const control of controls)
		expect(control.findAllByType("svg")).toHaveLength(1);
});

it("scrolls the page while a dragged widget is held at a screen edge", () => {
	vi.useFakeTimers();
	const wait = () =>
		act(() => {
			vi.advanceTimersByTime(100);
		});
	try {
		const { root, listeners, scrollBy, pointer } = mountPhone(
			[lights],
			boxMock(300),
		);
		vi.stubGlobal("document", { elementsFromPoint: () => [] });
		pressText(root, "Edit layout");
		const handle = root.find(
			(node) => node.props["data-drag-handle"] === "lights",
		);
		// A press at the edge alone does not scroll.
		act(() => handle.props.onPointerDown(pointer(790)));
		wait();
		expect(scrollBy).not.toHaveBeenCalled();
		act(() => listeners.get("pointermove")?.(pointer(400)));
		wait();
		expect(scrollBy).not.toHaveBeenCalled();
		act(() => listeners.get("pointermove")?.(pointer(790)));
		wait();
		expect(scrollBy.mock.lastCall?.[0].top).toBeGreaterThan(0);
		act(() => listeners.get("pointermove")?.(pointer(10)));
		wait();
		expect(scrollBy.mock.lastCall?.[0].top).toBeLessThan(0);
		act(() => listeners.get("pointerup")?.(pointer(10)));
		scrollBy.mockClear();
		wait();
		expect(scrollBy).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

it("scrolls the page while a height is dragged past a screen edge, up to the largest size", () => {
	vi.useFakeTimers();
	const wait = (ms = 100) =>
		act(() => {
			vi.advanceTimersByTime(ms);
		});
	const { root, listeners, scrollBy, heightsSaved, pointer } = mountPhone(
		[lights],
		boxMock(765, [], 220),
	);
	Object.assign(window, { scrollY: 0 });
	scrollBy.mockImplementation(({ top }: { top: number }) =>
		Object.assign(window, { scrollY: window.scrollY + top }),
	);
	pressText(root, "Edit layout");
	const shown = () => box(root, "lights").props.style.height;
	const handle = root.find(
		(node) => node.props["data-resize-handle"] === "lights",
	);
	// A press at the edge alone moves nothing.
	act(() => handle.props.onPointerDown(pointer(780)));
	wait();
	expect(scrollBy).not.toHaveBeenCalled();
	act(() => listeners.get("pointermove")?.(pointer(795)));
	// Until it stays there, the height is where the pointer is.
	wait();
	expect(shown()).toBe(220 + 15);
	wait(300);
	const scrolled = window.scrollY;
	expect(scrolled).toBeGreaterThan(0);
	expect(shown()).toBe(220 + 15 + scrolled);
	// The finger rests, the edge follows, and both stop at the largest size.
	wait(5000);
	expect(shown()).toBe(765);
	const calls = scrollBy.mock.calls.length;
	wait();
	expect(scrollBy.mock.calls).toHaveLength(calls);
	act(() => listeners.get("pointerup")?.(pointer(795)));
	expect(heightsSaved()).toEqual({ lights: 3 });
});

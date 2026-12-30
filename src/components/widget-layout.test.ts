import { afterEach, describe, expect, it, vi } from "vitest";
import {
	defaultWidgetLayout,
	edgeScrollStep,
	moveWidget,
	nearestWidgetHeight,
	parseWidgetLayout,
	placeWidget,
	readWidgetLayout,
	resolveWidgetScreen,
	responsiveWidgetSpans,
	widgetHeights,
	widgetLayoutStorageKey,
	widgetSizeFromEdge,
	writeWidgetLayout,
} from "./widget-layout";

afterEach(() => vi.unstubAllGlobals());

describe("widget layout persistence", () => {
	it("keeps users isolated and recovers missing or malformed data without touching another user", () => {
		const values = new Map<string, string>();
		vi.stubGlobal("window", {
			localStorage: {
				getItem: (key: string) => values.get(key) ?? null,
				setItem: (key: string, value: string) => values.set(key, value),
			},
		});
		const first = defaultWidgetLayout();
		first.screens.overview.order = ["traffic", "storage"];
		first.screens.overview.sizes = { traffic: 4 };
		first.pinned = ["smart-scenes"];
		writeWidgetLayout("user-a", first);
		writeWidgetLayout("user-b", {
			...defaultWidgetLayout(),
			pinned: ["demo-scene"],
		});

		expect(widgetLayoutStorageKey("user-a")).toBe(
			"ancharr:widget-layout:v1:user-a",
		);
		expect(readWidgetLayout("user-a")).toEqual(first);
		expect(readWidgetLayout("user-b").pinned).toEqual(["demo-scene"]);

		values.set(widgetLayoutStorageKey("user-a"), "{broken");
		expect(readWidgetLayout("user-a")).toEqual(defaultWidgetLayout());
		expect(readWidgetLayout("user-b").pinned).toEqual(["demo-scene"]);
		values.set(
			widgetLayoutStorageKey("user-a"),
			JSON.stringify({
				version: 1,
				screens: { overview: null },
				pinned: "wrong",
			}),
		);
		expect(readWidgetLayout("user-a")).toEqual(defaultWidgetLayout());
	});

	it("drops only a bad saved value and keeps pins, hidden cards and order", () => {
		const saved = {
			version: 1,
			screens: {
				overview: {
					order: ["traffic", 7, "storage"],
					sizes: { traffic: 4, storage: 9 },
					heights: { traffic: 1, storage: 12 },
					hidden: ["notes", null],
					later: true,
				},
				smart: { order: ["media"], sizes: "wrong", hidden: ["scenes"] },
			},
			pinned: ["scenes", {}],
		};
		expect(parseWidgetLayout(JSON.stringify(saved))).toEqual({
			version: 1,
			screens: {
				overview: {
					order: ["traffic", "storage"],
					sizes: { traffic: 4 },
					heights: { traffic: 1 },
					hidden: ["notes"],
				},
				smart: { order: ["media"], sizes: {}, hidden: ["scenes"] },
			},
			pinned: ["scenes"],
		});
	});

	it("uses defaults when browser storage is unavailable", () => {
		vi.stubGlobal("window", {
			localStorage: {
				getItem: () => {
					throw new Error("denied");
				},
				setItem: () => {
					throw new Error("denied");
				},
			},
		});
		expect(readWidgetLayout("user-a")).toEqual(defaultWidgetLayout());
		expect(() =>
			writeWidgetLayout("user-a", defaultWidgetLayout()),
		).not.toThrow();
		expect(parseWidgetLayout(null)).toEqual(defaultWidgetLayout());
	});
});

describe("widget layout recovery and reflow", () => {
	it("drops unknown and duplicate entries, appends new widgets, and preserves valid choices", () => {
		const layout = defaultWidgetLayout();
		layout.screens.overview = {
			order: ["traffic", "removed", "traffic"],
			sizes: { traffic: 4, removed: 1 },
			hidden: ["storage", "briefing", "removed", "storage"],
		};
		const resolved = resolveWidgetScreen(layout, "overview", [
			{ id: "storage", defaultSize: 2 },
			{ id: "briefing", hideable: false },
			{ id: "traffic", defaultSize: 2 },
			{ id: "services" },
		]);
		expect(resolved.order).toEqual([
			"traffic",
			"storage",
			"briefing",
			"services",
		]);
		expect(resolved.sizes).toEqual({
			storage: 2,
			briefing: 2,
			traffic: 4,
			services: 2,
		});
		expect(resolved.hidden).toEqual(["storage"]);
	});

	it("reorders past hidden widgets instead of leaving the visible order unchanged", () => {
		expect(
			moveWidget(["alpha", "hidden", "beta"], ["alpha", "beta"], "alpha", 1),
		).toEqual(["beta", "hidden", "alpha"]);
		expect(
			moveWidget(["alpha", "beta"], ["alpha", "beta"], "alpha", -1),
		).toEqual(["alpha", "beta"]);
	});

	it("places the dragged widget at the actual target instead of walking neighbors", () => {
		expect(
			placeWidget(["alpha", "beta", "gamma", "delta"], "alpha", "gamma", true),
		).toEqual(["beta", "gamma", "alpha", "delta"]);
		expect(
			placeWidget(["alpha", "beta", "gamma"], "gamma", "alpha", false),
		).toEqual(["gamma", "alpha", "beta"]);
	});

	it("converts the dragged edge to grid spans", () => {
		expect(widgetSizeFromEdge(100, 285, 800, 4)).toBe(1);
		expect(widgetSizeFromEdge(100, 470, 800, 4)).toBe(2);
		expect(widgetSizeFromEdge(100, 655, 800, 4)).toBe(3);
		expect(widgetSizeFromEdge(100, 900, 800, 4)).toBe(4);
		expect(widgetSizeFromEdge(0, 700, 800, 2)).toBe(4);
	});

	it("keeps the three sizes apart for short and tall content", () => {
		expect(widgetHeights(44)).toEqual({ 1: 120, 2: 220, 3: 360 });
		expect(widgetHeights(300)).toEqual({ 1: 120, 2: 220, 3: 360 });
		expect(widgetHeights(765)).toEqual({ 1: 120, 2: 220, 3: 765 });
	});

	it("grows the short sizes until approvals and warnings are in view", () => {
		// 188 px of content above the 44 px "Show all" row.
		expect(widgetHeights(765, 188)).toEqual({ 1: 232, 2: 232, 3: 765 });
		expect(widgetHeights(765, 60)).toEqual({ 1: 120, 2: 220, 3: 765 });
		// Never taller than the content itself.
		expect(widgetHeights(200, 190)).toEqual({ 1: 200, 2: 220, 3: 360 });
	});

	it("snaps a dragged height to the nearest size of that widget", () => {
		const tall = widgetHeights(765);
		expect(nearestWidgetHeight(765, tall)).toBe(3);
		expect(nearestWidgetHeight(500, tall)).toBe(3);
		expect(nearestWidgetHeight(480, tall)).toBe(2);
		expect(nearestWidgetHeight(150, tall)).toBe(1);
		expect(nearestWidgetHeight(82, tall)).toBe(1);
	});

	it("scrolls only near the top and bottom edge, faster further out", () => {
		expect(edgeScrollStep(400, 800)).toBe(0);
		expect(edgeScrollStep(96, 800)).toBe(0);
		expect(edgeScrollStep(48, 800)).toBe(-8);
		expect(edgeScrollStep(-500, 800)).toBe(-16);
		expect(edgeScrollStep(752, 800)).toBe(8);
		expect(edgeScrollStep(800, 800)).toBe(16);
	});

	it.each([
		[390, 4, { columns: 1, span: 1 }],
		[768, 1, { columns: 2, span: 1 }],
		[768, 2, { columns: 2, span: 1 }],
		[768, 3, { columns: 2, span: 2 }],
		[768, 4, { columns: 2, span: 2 }],
		[1024, 1, { columns: 4, span: 1 }],
		[1440, 2, { columns: 4, span: 2 }],
		[1440, 3, { columns: 4, span: 3 }],
		[1440, 4, { columns: 4, span: 4 }],
	] as const)("reflows size %i at %ipx", (width, size, expected) => {
		expect(responsiveWidgetSpans(size, width)).toEqual(expected);
	});
});

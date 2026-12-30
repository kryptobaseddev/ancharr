import { afterEach, expect, it, vi } from "vitest";
import { keepClear } from "./keep-clear";

afterEach(() => vi.unstubAllGlobals());

const rect = (left: number, top: number, right: number, bottom: number) => ({
	getBoundingClientRect: () => ({
		left,
		top,
		right,
		bottom,
		height: bottom - top,
	}),
});
const tabs = rect(0, 800, 402, 874);
const ask = rect(230, 740, 390, 788);

/** How far the page scrolls when this control takes focus. */
function scrolledFor(
	box: ReturnType<typeof rect>,
	{ keyboard = true, stays = true, floats = false, covers = [tabs, ask] } = {},
) {
	const scrollBy = vi.fn();
	const target = {
		...box,
		matches: () => keyboard,
		closest: () => (floats ? {} : null),
	} as unknown as Element;
	vi.stubGlobal("window", { scrollBy });
	vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
	vi.stubGlobal("document", {
		activeElement: stays ? target : null,
		querySelectorAll: () => covers,
	});
	keepClear(target);
	return scrollBy.mock.calls.map(([{ top }]) => top);
}

it("scrolls a focused control out from behind the Ask button and the tab bar", () => {
	expect(scrolledFor(rect(250, 750, 380, 794))).toEqual([66]);
	expect(scrolledFor(rect(20, 790, 200, 834))).toEqual([46]);
});

it("leaves the page alone when nothing is covered, or nobody uses the keyboard", () => {
	expect(scrolledFor(rect(20, 750, 200, 794))).toEqual([]);
	expect(scrolledFor(rect(250, 400, 380, 444))).toEqual([]);
	expect(scrolledFor(rect(250, 750, 380, 794), { keyboard: false })).toEqual(
		[],
	);
	expect(scrolledFor(rect(250, 750, 380, 794), { stays: false })).toEqual([]);
	// The Ask button, its workspace and dialogs do not move the page behind them.
	expect(scrolledFor(rect(250, 750, 380, 794), { floats: true })).toEqual([]);
	// The tab bar is not on wide screens, and a tall card cannot get clear.
	expect(
		scrolledFor(rect(20, 790, 200, 834), { covers: [rect(0, 0, 0, 0)] }),
	).toEqual([]);
	expect(scrolledFor(rect(20, 10, 380, 860))).toEqual([]);
});

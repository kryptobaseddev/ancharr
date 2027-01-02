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

const composer = rect(14, 736, 388, 800);

/** How far the page scrolls when this control takes focus. */
function scrolledFor(
	box: ReturnType<typeof rect>,
	{
		keyboard = true,
		arrow = false,
		stays = true,
		floats = false,
		label = null as ReturnType<typeof rect> | null,
		covers = [tabs, ask],
	} = {},
) {
	const scrollBy = vi.fn();
	const target = {
		...box,
		matches: () => keyboard,
		closest: (selector: string) =>
			selector === "label" ? label : floats ? {} : null,
	} as unknown as Element;
	vi.stubGlobal("window", { scrollBy, innerHeight: 874 });
	vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
	vi.stubGlobal("document", {
		activeElement: stays ? target : null,
		querySelectorAll: (selector: string) =>
			covers.filter(
				(cover) => cover !== composer || selector.includes(".ask-composer"),
			),
	});
	keepClear(target, arrow);
	return scrollBy.mock.calls.map(([{ top }]) => top);
}

it("scrolls a focused control out from behind the Ask button and the tab bar", () => {
	expect(scrolledFor(rect(250, 750, 380, 794))).toEqual([66]);
	expect(scrolledFor(rect(20, 790, 200, 834))).toEqual([46]);
});

it("does not leave a control behind the Ask button when it moves it clear of the tab bar", () => {
	for (const covers of [
		[tabs, ask],
		[ask, tabs],
	]) {
		let top = 850;
		vi.stubGlobal("window", {
			innerHeight: 874,
			scrollBy: (by: { top: number }) => {
				top -= by.top;
			},
		});
		const target = {
			getBoundingClientRect: () =>
				rect(31, top, 371, top + 44).getBoundingClientRect(),
			matches: () => true,
			closest: () => null,
		} as unknown as Element;
		vi.stubGlobal("requestAnimationFrame", (run: () => void) => run());
		vi.stubGlobal("document", {
			activeElement: target,
			querySelectorAll: () => covers,
		});
		keepClear(target);
		expect(top + 44).toBe(740 - 12);
	}
});

it("scrolls a focused control out from behind the sample question", () => {
	expect(
		scrolledFor(rect(20, 730, 200, 774), { covers: [tabs, composer] }),
	).toEqual([50]);
});

const phone = [rect(0, 496, 320, 568), rect(14, 432, 306, 496)];

it("scrolls a radio's whole row out from behind the question box, though its dot is clear", () => {
	const dot = rect(31, 405, 47, 421);
	const label = rect(31, 386, 289, 439);
	expect(scrolledFor(dot, { label, covers: phone })).toEqual([19]);
	// Safari does not call it keyboard focus when an arrow key moves through the radios.
	expect(
		scrolledFor(dot, { label, covers: phone, keyboard: false, arrow: true }),
	).toEqual([19]);
});

it("scrolls a control that is cut off at the top edge back into view", () => {
	expect(scrolledFor(rect(31, -12, 289, 32), { covers: phone })).toEqual([-24]);
	// Too tall for the space above the question box: it stays where the browser put it.
	expect(scrolledFor(rect(20, -50, 289, 450), { covers: phone })).toEqual([]);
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

import { describe, expect, it } from "vitest";
import { dialogFocusTarget } from "./dialog-focus";

describe("dialog focus return target", () => {
	it("returns to the connected opener", () => {
		const opener = { isConnected: true } as HTMLElement;
		const fallback = {} as HTMLElement;
		expect(dialogFocusTarget(opener, fallback)).toBe(opener);
	});

	it("after a hotkey returns to a button on the page, but not into a menu or the navigation", () => {
		const fallback = {} as HTMLElement;
		const at = (inside: boolean) =>
			({
				isConnected: true,
				closest: () => (inside ? {} : null),
			}) as unknown as HTMLElement;
		const button = at(false);
		expect(dialogFocusTarget(button, fallback, true)).toBe(button);
		expect(dialogFocusTarget(at(true), fallback, true)).toBe(fallback);
	});

	it("uses the landmark when the opener is hidden by then", () => {
		const opener = {
			isConnected: true,
			checkVisibility: () => false,
		} as unknown as HTMLElement;
		const fallback = {} as HTMLElement;
		expect(dialogFocusTarget(opener, fallback)).toBe(fallback);
	});

	it("uses the landmark after the opener disappears", () => {
		const opener = { isConnected: false } as HTMLElement;
		const fallback = {} as HTMLElement;
		expect(dialogFocusTarget(opener, fallback)).toBe(fallback);
	});
});

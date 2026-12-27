import { describe, expect, it } from "vitest";
import { dialogFocusTarget } from "./dialog-focus";

describe("dialog focus return target", () => {
	it("returns to the connected opener", () => {
		const opener = { isConnected: true } as HTMLElement;
		const fallback = {} as HTMLElement;
		expect(dialogFocusTarget(opener, fallback)).toBe(opener);
	});

	it("uses the landmark after the opener disappears", () => {
		const opener = { isConnected: false } as HTMLElement;
		const fallback = {} as HTMLElement;
		expect(dialogFocusTarget(opener, fallback)).toBe(fallback);
	});
});

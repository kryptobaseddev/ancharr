import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Dialog } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { focusStep, HubDialogContent } from "./hub-dialog";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

it("keeps the title and Close outside the part of the dialog that scrolls, and Close last in the tab order", () => {
	const html = renderToStaticMarkup(
		<Dialog.Root open>
			<HubDialogContent className="wide">
				<Dialog.Title>Add device</Dialog.Title>
				<Dialog.Description>Synthetic setup</Dialog.Description>
				<button type="button">Continue</button>
			</HubDialogContent>
		</Dialog.Root>,
	);
	expect(html).toMatch(
		/role="dialog"[^>]*class="hub-dialog framed flex-col wide"/,
	);
	// The title's own box ends before the scroller, and the scroller before Close.
	expect(html).toMatch(
		/<div class="shrink-0[^>]*><h2[^>]*>Add device<\/h2><\/div><div class="hub-dialog-scroll pt-0"><p[^>]*>Synthetic setup<\/p>(?:(?!<\/?div).)*Continue<\/button><\/div><button[^>]*aria-label="Close"/,
	);
	expect(html.match(/<button/g)).toHaveLength(2);
});

it("scrolls the dialog content and never the frame that holds Close", () => {
	expect(css).toMatch(/\.hub-dialog\.framed \{[^}]*overflow: hidden;/);
	expect(css).toMatch(/\.hub-dialog-scroll \{[^}]*overflow-y: auto;/);
	for (const name of ["hub", "hub-assistant"]) {
		const source = readFileSync(
			resolve(process.cwd(), `src/components/${name}.tsx`),
			"utf8",
		);
		expect(source, name).toContain("<HubDialogContent");
		expect(source, name).not.toContain("<Dialog.Content");
	}
});

it("shows the top of the dialog when a new step takes the focus", () => {
	const scroller = { scrollTop: 340 };
	const focus = vi.fn();
	const heading = (inDialog: boolean) =>
		({ focus, closest: () => (inDialog ? scroller : null) }) as never;
	focusStep(heading(true));
	expect(scroller.scrollTop).toBe(0);
	// The browser would otherwise scroll the title out of view again.
	expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
	focusStep(heading(false));
	expect(focus).toHaveBeenLastCalledWith({ preventScroll: false });
	focusStep(null);
});

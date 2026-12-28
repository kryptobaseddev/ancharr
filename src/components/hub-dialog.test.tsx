import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Dialog } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { HubDialogContent } from "./hub-dialog";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

it("keeps Close outside the part of the dialog that scrolls, and last in the tab order", () => {
	const html = renderToStaticMarkup(
		<Dialog.Root open>
			<HubDialogContent className="wide">
				<Dialog.Title>Add device</Dialog.Title>
				<Dialog.Description>Synthetic setup</Dialog.Description>
				<button type="button">Continue</button>
			</HubDialogContent>
		</Dialog.Root>,
	);
	expect(html).toMatch(/role="dialog"[^>]*class="hub-dialog framed wide"/);
	// The scroller is closed before Close starts, so scrolling cannot move it.
	expect(html).toMatch(
		/<div class="hub-dialog-scroll">(?:(?!<\/?div).)*Continue<\/button><\/div><button[^>]*aria-label="Close"/,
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

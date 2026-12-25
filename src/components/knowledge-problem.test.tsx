import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { KnowledgeProblem } from "./knowledge-problem";

const render = (canRetry: boolean) =>
	renderToStaticMarkup(
		<KnowledgeProblem
			reason="Free some space, then try again."
			canRetry={canRetry}
			onReload={async () => undefined}
			onUnauthorized={() => undefined}
		/>,
	);

it("gives everyone the reason, and only an administrator the retry", () => {
	for (const html of [render(true), render(false)]) {
		expect(html).toContain('role="alert"');
		expect(html).toContain("Free some space, then try again.");
	}
	expect(render(true)).toContain("<button");
	expect(render(false)).not.toContain("<button");
	expect(render(false)).toContain("Ask an administrator");
});

import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { expect, it } from "vitest";
import { HubAIView } from "./hub";

const props = {
	sample: false,
	signedIn: true,
	isAdmin: true,
	onSample: () => undefined,
	onKnowledge: () => undefined,
	onApproved: async () => undefined,
	onUnauthorized: () => undefined,
};

it("keeps sample and member Hub AI states outside the lazy boundary", () => {
	const sample = renderToStaticMarkup(
		<HubAIView {...props} sample isAdmin={false} signedIn={false} />,
	);
	const member = renderToStaticMarkup(<HubAIView {...props} isAdmin={false} />);

	expect(sample).toContain("This sample contains example inventory only.");
	expect(sample).toContain("Sign in to your hub");
	expect(member).toContain("Administrator access is required.");
	for (const html of [sample, member]) {
		expect(html).not.toContain("Loading Hub AI");
		expect(html).not.toContain("aria-busy");
	}
});

it("renders an accessible Suspense fallback for the private admin Hub AI", () => {
	const html = renderToString(<HubAIView {...props} />);

	expect(html).toContain('aria-busy="true"');
	expect(html).toContain('aria-live="polite"');
	expect(html).toContain("Loading Hub AI…");
});

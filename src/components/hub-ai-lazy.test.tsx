import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

it("defers off-Overview surfaces so they stay out of the first-load bundle", () => {
	const source = readFileSync(
		resolve(process.cwd(), "src/components/hub.tsx"),
		"utf8",
	);
	for (const module of [
		"account-settings",
		"agent-keys",
		"user-admin",
		"network-topology",
		"container-inventory",
		"smart-home",
		"media-requests",
		"route-setup",
		"tailscale-tagging",
		"add-device",
		"add-service",
	]) {
		expect(source).not.toMatch(
			new RegExp(`^import [^;]* from "\\./${module}";`, "m"),
		);
		expect(source).toContain(`import("./${module}")`);
	}
});

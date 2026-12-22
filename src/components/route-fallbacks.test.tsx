import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { RouteErrorView, RouteNotFound } from "./route-fallbacks";

vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({}) }));

const forbidden =
	/secret-token|192\.0\.2\.9|kb\/local|at Object|stack|\?q=|owner@example/i;

it("shows fixed recovery copy and never the error, its stack or the URL", () => {
	const error = new Error(
		"secret-token at 192.0.2.9 kb/local ?q=owner@example.test",
	);
	const html = renderToStaticMarkup(
		<RouteErrorView offline={false} onRetry={() => {}} />,
	);
	expect(html).toContain("This page could not load");
	expect(html).toContain("Reload this page");
	expect(html).toContain('href="/"');
	expect(html).toContain('alt="Ancharr"');
	expect(html).not.toContain(error.message);
	// A committed action can precede a render failure, so the page makes no promise about it.
	expect(html).not.toMatch(/nothing was changed|no changes/i);
	expect(html).not.toMatch(forbidden);
});

it("shows a busy retry that cannot be sent twice", () => {
	const html = renderToStaticMarkup(
		<RouteErrorView offline={false} retrying onRetry={() => {}} />,
	);
	expect(html).toContain("Reloading…");
	expect(html).toContain('aria-busy="true"');
	expect(html).toContain("Go to the dashboard");
});

it("names the offline case and keeps both recovery paths", () => {
	const html = renderToStaticMarkup(
		<RouteErrorView offline onRetry={() => {}} />,
	);
	expect(html).toContain("You are offline");
	expect(html).toContain("Reload this page");
	expect(html).toContain("Go to the dashboard");
});

it("renders an accessible not-found page with a single heading and a way home", () => {
	const html = renderToStaticMarkup(<RouteNotFound />);
	expect(html).toContain("This page does not exist");
	expect(html.match(/<h1/g)).toHaveLength(1);
	expect(html).toContain('aria-labelledby="fallback-title"');
	expect(html).toContain('href="/"');
	expect(html).not.toMatch(forbidden);
});

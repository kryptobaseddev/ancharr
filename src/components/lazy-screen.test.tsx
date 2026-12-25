import { Children, isValidElement, lazy } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { SuspenseBoundary } from "./lazy-screen";

afterEach(() => {
	vi.unstubAllGlobals();
});

it("preserves successful content and the caller’s pending fallback", () => {
	const Pending = lazy(() => new Promise<never>(() => {}));
	const load = (children: React.ReactNode) =>
		renderToStaticMarkup(
			<SuspenseBoundary fallback={<output>Loading devices…</output>}>
				{children}
			</SuspenseBoundary>,
		);
	expect(load(<p>Overview</p>)).toBe("<p>Overview</p>");
	expect(load(<Pending />)).toBe("<output>Loading devices…</output>");
});

it("keeps rejected load details private and reloads only on explicit activation", () => {
	const reload = vi.fn();
	vi.stubGlobal("window", { location: { reload } });
	// React's server renderer does not invoke error boundaries. Exercise the
	// client lifecycle directly without adding a simulated DOM dependency.
	const screen = new SuspenseBoundary({ children: <p>Unavailable</p> });
	screen.state = SuspenseBoundary.getDerivedStateFromError(
		new TypeError("Failed to fetch /private/assets/chunk.js"),
	);
	const fallback = screen.render();
	const html = renderToStaticMarkup(fallback);
	expect(html).toContain('role="alert"');
	expect(html).toContain("Reload page");
	expect(html).not.toMatch(/private|chunk|TypeError|Unavailable/);
	expect(reload).not.toHaveBeenCalled();
	const action = Children.toArray(fallback.props.children).find(
		(child) =>
			isValidElement<{ onClick: () => void }>(child) && child.props.onClick,
	);
	if (!isValidElement<{ onClick: () => void }>(action))
		throw new Error("Missing reload button");
	action.props.onClick();
	expect(reload).toHaveBeenCalledTimes(1);
	const next = new SuspenseBoundary({ children: <p>Overview</p> });
	expect(renderToStaticMarkup(next.render())).toBe("<p>Overview</p>");
});

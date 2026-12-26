import { Children, isValidElement, lazy, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { lazyScreen, SuspenseBoundary, useScreens } from "./lazy-screen";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("preserves successful content and the caller’s pending fallback", () => {
	const Pending = lazy(() => new Promise<never>(() => {}));
	const load = (children: ReactNode) =>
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
/** What the screen shows at first and once its code is here. */
async function show(node: ReactNode) {
	const within = <SuspenseBoundary fallback="Loading">{node}</SuspenseBoundary>;
	const seen: { tree?: ReactTestRenderer } = {};
	act(() => {
		seen.tree = create(within);
	});
	const first = seen.tree?.toJSON();
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	await act(async () => seen.tree?.update(within));
	return [first, seen.tree?.toJSON()];
}

const ready = async () => ({ default: () => "Ready" });

it("shows a screen once its code is here, and at once the next time", async () => {
	const Screen = lazyScreen(ready);
	expect(await show(<Screen />)).toEqual(["Loading", "Ready"]);
	expect(await show(<Screen />)).toEqual(["Ready", "Ready"]);
});

it("asks again after a load that failed before anybody opened the screen", async () => {
	const load = vi.fn(ready).mockRejectedValueOnce(new Error("offline"));
	const Screen = lazyScreen(load);
	await Screen.preload();
	expect(await show(<Screen />)).toEqual(["Loading", "Ready"]);
	expect(load).toHaveBeenCalledTimes(2);
});

it("says that a screen failed to load, instead of waiting for ever", async () => {
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	const load = vi.fn(ready).mockRejectedValue(new Error("/private/chunk.js"));
	const Screen = lazyScreen(load);
	function Page() {
		useScreens([Screen]);
		return <Screen />;
	}
	const [first, then] = await show(<Page />);
	expect(first).toBe("Loading");
	expect(JSON.stringify(then)).toContain("Reload page");
	expect(JSON.stringify(then)).not.toMatch(/private|chunk/);
	expect(load).toHaveBeenCalledTimes(1);
});

it("waits for all siblings together", async () => {
	const screens = [lazyScreen(ready), lazyScreen(ready)];
	function Page() {
		useScreens(screens);
		return screens.map((Screen, n) => <Screen key={String(n)} />);
	}
	expect(await show(<Page />)).toEqual(["Loading", ["Ready", "Ready"]]);
});

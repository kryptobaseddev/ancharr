import { useEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDesktopNavigation } from "./desktop-navigation-store";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Navigation = ReturnType<typeof useDesktopNavigation>;

function Harness({ onRender }: { onRender: (navigation: Navigation) => void }) {
	const navigation = useDesktopNavigation();
	onRender(navigation);
	return <div data-collapsed={navigation.collapsed} />;
}

const mounted: ReactTestRenderer[] = [];

afterEach(() => {
	for (const tree of mounted.splice(0)) act(() => tree.unmount());
	vi.unstubAllGlobals();
});

describe("Workspace desktop navigation Store", () => {
	it("keeps SSR markup deterministic, then restores and persists the browser preference", () => {
		const values = new Map([["ancharr.desktopNavCollapsed", "true"]]);
		const getItem = vi.fn((key: string) => values.get(key) ?? null);
		const setItem = vi.fn((key: string, value: string) =>
			values.set(key, value),
		);
		vi.stubGlobal("window", { localStorage: { getItem, setItem } });

		expect(
			renderToStaticMarkup(<Harness onRender={() => undefined} />),
		).toContain('data-collapsed="false"');
		expect(getItem).not.toHaveBeenCalled();

		let navigation: Navigation | undefined;
		let tree: ReactTestRenderer | undefined;
		act(() => {
			tree = create(
				<Harness
					onRender={(value) => {
						navigation = value;
					}}
				/>,
			);
		});
		if (!tree) throw new Error("Navigation harness did not mount");
		mounted.push(tree);

		expect(tree.toJSON()).toMatchObject({
			props: { "data-collapsed": true },
		});
		expect(getItem).toHaveBeenCalledTimes(1);

		act(() => navigation?.toggle());
		expect(navigation?.collapsed).toBe(false);
		expect(setItem).toHaveBeenLastCalledWith(
			"ancharr.desktopNavCollapsed",
			"false",
		);
	});

	it("restores the saved choice before the browser paints", () => {
		const order: string[] = [];
		vi.stubGlobal("window", {
			localStorage: {
				getItem: () => {
					order.push("restored");
					return "true";
				},
			},
		});
		function Painted() {
			// Runs after paint, and before any later passive effect of this component.
			useEffect(() => {
				order.push("painted");
			}, []);
			return <div data-collapsed={useDesktopNavigation().collapsed} />;
		}
		act(() => {
			mounted.push(create(<Painted />));
		});
		expect(order).toEqual(["restored", "painted"]);
	});

	it("isolates mounted Workspaces and remains interactive when storage is denied", () => {
		vi.stubGlobal("window", {
			localStorage: {
				getItem: () => {
					throw new Error("denied");
				},
				setItem: () => {
					throw new Error("denied");
				},
			},
		});
		let first: Navigation | undefined;
		let second: Navigation | undefined;
		let tree: ReactTestRenderer | undefined;
		act(() => {
			tree = create(
				<>
					<Harness onRender={(value) => (first = value)} />
					<Harness onRender={(value) => (second = value)} />
				</>,
			);
		});
		if (!tree) throw new Error("Navigation harnesses did not mount");
		mounted.push(tree);

		expect(first?.collapsed).toBe(false);
		expect(second?.collapsed).toBe(false);
		act(() => first?.toggle());
		expect(first?.collapsed).toBe(true);
		expect(second?.collapsed).toBe(false);
	});
});

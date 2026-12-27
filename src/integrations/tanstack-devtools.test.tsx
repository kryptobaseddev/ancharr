import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { TanStackDevtoolsReactInit } from "@tanstack/react-devtools";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mountedProps: TanStackDevtoolsReactInit[] = [];
const devtoolsSpy = vi.fn((props: TanStackDevtoolsReactInit) => {
	mountedProps.push(props);
	return <div data-testid="mock-tanstack-devtools" />;
});

vi.mock("@tanstack/react-devtools", () => ({
	TanStackDevtools: (props: TanStackDevtoolsReactInit) => devtoolsSpy(props),
}));

vi.mock("@tanstack/react-router-devtools", () => ({
	TanStackRouterDevtoolsPanel: () => <div data-testid="mock-router-panel" />,
}));

vi.mock("@tanstack/react-query-devtools", () => ({
	ReactQueryDevtoolsPanel: () => <div data-testid="mock-query-panel" />,
}));

import {
	AncharrDevtools,
	DEVTOOLS_CONFIG,
	DEVTOOLS_VIEWPORT_QUERY,
} from "./tanstack-devtools";

interface MockMediaQuery {
	matches: boolean;
	media: string;
	listeners: Set<() => void>;
	addEventListener: (type: string, listener: () => void) => void;
	removeEventListener: (type: string, listener: () => void) => void;
	setMatches: (next: boolean) => void;
}

function installMockMatchMedia(initialMatches: boolean): MockMediaQuery {
	const listeners = new Set<() => void>();
	const mql: MockMediaQuery = {
		matches: initialMatches,
		media: DEVTOOLS_VIEWPORT_QUERY,
		listeners,
		addEventListener(type, listener) {
			if (type === "change") listeners.add(listener);
		},
		removeEventListener(type, listener) {
			if (type === "change") listeners.delete(listener);
		},
		setMatches(next) {
			mql.matches = next;
			for (const listener of [...listeners]) listener();
		},
	};
	Object.assign(globalThis, {
		window: {
			matchMedia: vi.fn((query: string) => {
				expect(query).toBe(DEVTOOLS_VIEWPORT_QUERY);
				return mql;
			}),
		},
	});
	return mql;
}

afterEach(() => {
	mountedProps.length = 0;
	devtoolsSpy.mockClear();
	Reflect.deleteProperty(globalThis, "window");
	vi.restoreAllMocks();
});

describe("AncharrDevtools viewport and production gate", () => {
	it("stays unmounted at phone widths so the bottom tab bar is never intercepted, and mounts unified Query/Router devtools at desktop widths", () => {
		const mql = installMockMatchMedia(false);
		let tree: ReactTestRenderer | undefined;

		act(() => {
			tree = create(<AncharrDevtools />);
		});

		expect(tree?.toJSON()).toBeNull();
		expect(devtoolsSpy).not.toHaveBeenCalled();

		// Widening to tablet/desktop mounts the unified devtools with bottom-right placement.
		act(() => {
			mql.setMatches(true);
		});

		expect(devtoolsSpy).toHaveBeenCalledTimes(1);
		expect(tree?.toJSON()).toMatchObject({
			type: "div",
			props: { "data-testid": "mock-tanstack-devtools" },
		});
		expect(mountedProps[0]?.config).toEqual(DEVTOOLS_CONFIG);
		expect(mountedProps[0]?.config?.position).toBe("bottom-right");
		expect(mountedProps[0]?.plugins?.map((plugin) => plugin.name)).toEqual([
			"TanStack Router",
			"Tanstack Query",
		]);

		// Shrinking back to phone width (e.g., 402x874) unmounts devtools immediately.
		act(() => {
			mql.setMatches(false);
		});

		expect(tree?.toJSON()).toBeNull();

		act(() => {
			tree?.unmount();
		});
		expect(mql.listeners.size).toBe(0);
	});

	it("preserves the import.meta.env.DEV production gate and matches the phone tab-bar CSS breakpoint", () => {
		const rootSource = readFileSync(
			resolve(process.cwd(), "src/routes/__root.tsx"),
			"utf8",
		);
		const stylesSource = readFileSync(
			resolve(process.cwd(), "src/styles.css"),
			"utf8",
		);

		expect(rootSource).toContain(
			"{import.meta.env.DEV && <AncharrDevtools />}",
		);
		expect(rootSource).not.toContain("<TanStackDevtools");
		expect(stylesSource).toContain(
			`@media ${DEVTOOLS_VIEWPORT_QUERY} {\n    .anchor-hub`,
		);
		expect(stylesSource).toContain(".hub-tabs { display: none; }");
	});
});

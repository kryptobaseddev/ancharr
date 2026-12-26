import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { beforeEach, expect, it, vi } from "vitest";
import { getContext } from "./integrations/tanstack-query/root-provider";
import { getRouter } from "./router";

vi.mock("@tanstack/react-router-ssr-query", () => ({
	setupRouterSsrQueryIntegration: vi.fn(),
}));

vi.mock("./routeTree.gen", async () => {
	const { createRootRoute, createRoute } = await import(
		"@tanstack/react-router"
	);
	const root = createRootRoute();
	const home = createRoute({ getParentRoute: () => root, path: "/" });
	return { routeTree: root.addChildren([home]) };
});

beforeEach(() => {
	vi.mocked(setupRouterSsrQueryIntegration).mockClear();
});

it("creates isolated QueryClients and wires each router to its own SSR integration", () => {
	const first = getRouter();
	const second = getRouter();
	const integration = vi.mocked(setupRouterSsrQueryIntegration);

	expect(first).not.toBe(second);
	expect(first.options.context.queryClient).not.toBe(
		second.options.context.queryClient,
	);
	expect(first.options.defaultPreloadStaleTime).toBe(0);
	expect(second.options.defaultPreloadStaleTime).toBe(0);
	expect(integration).toHaveBeenNthCalledWith(1, {
		router: first,
		queryClient: first.options.context.queryClient,
	});
	expect(integration).toHaveBeenNthCalledWith(2, {
		router: second,
		queryClient: second.options.context.queryClient,
	});
});

it("still creates an independent QueryClient without a router", () => {
	expect(getContext().queryClient).not.toBe(getContext().queryClient);
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { getContext } from "./integrations/tanstack-query/root-provider";

it("creates an isolated QueryClient and wires the current SSR integration", () => {
	const first = getContext();
	const second = getContext();
	expect(first.queryClient).not.toBe(second.queryClient);
	const source = readFileSync(resolve(process.cwd(), "src/router.tsx"), "utf8");
	expect(source).toContain("setupRouterSsrQueryIntegration");
	expect(source).toContain("queryClient: context.queryClient");
	expect(source).toContain("defaultPreloadStaleTime: 0");
	expect(source).toContain("ssr: { nonce: pageNonce() }");
});

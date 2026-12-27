import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { AgentKeySummary } from "./agent-keys";
import { activeAgentKeys, McpActiveKeys } from "./mcp-active-keys";

const now = Date.parse("2030-01-02T12:00:00Z");
const key = (
	id: string,
	changes: Partial<AgentKeySummary> = {},
): AgentKeySummary => ({
	id,
	name: id,
	maskedKey: "ak_••••••••",
	prefix: "ak_",
	scope: "read",
	enabled: true,
	createdAt: "2030-01-01T00:00:00Z",
	expiresAt: null,
	lastRequest: null,
	...changes,
});

const keys = [
	key("Home agent", {
		scope: "propose",
		lastRequest: "2030-01-02T11:45:00Z",
	}),
	key("Disabled agent", { enabled: false }),
	key("Expired agent", { expiresAt: "2030-01-01T00:00:00Z" }),
	key("Invalid expiry", { expiresAt: "not-a-date" }),
];

it("lists only active keys by name, mode and last use without key material", () => {
	expect(activeAgentKeys(keys, now).map((entry) => entry.id)).toEqual([
		"Home agent",
	]);
	const html = renderToStaticMarkup(<McpActiveKeys keys={keys} now={now} />);
	expect(html).toContain("Home agent");
	expect(html).toContain("Read + propose");
	expect(html).toContain(
		`Last used ${new Date("2030-01-02T11:45:00Z").toLocaleString()}`,
	);
	expect(html).not.toContain("Disabled agent");
	expect(html).not.toContain("Expired agent");
	expect(html).not.toContain("ak_");
});

it("shows empty, loading and failed states", () => {
	expect(renderToStaticMarkup(<McpActiveKeys keys={[]} />)).toContain(
		"No active MCP keys.",
	);
	expect(renderToStaticMarkup(<McpActiveKeys keys={[]} loading />)).toContain(
		"Loading…",
	);
	expect(renderToStaticMarkup(<McpActiveKeys keys={[]} failed />)).toContain(
		"Could not load active MCP keys.",
	);
});

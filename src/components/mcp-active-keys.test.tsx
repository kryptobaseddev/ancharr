import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { AgentKeySummary } from "./agent-keys";
import {
	activeAgentKeys,
	agentToolPermission,
	McpActiveKeys,
	mcpAccessSummary,
} from "./mcp-active-keys";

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

it("summarizes MCP mode and active count, and derives each tool's permission from active keys", () => {
	expect(mcpAccessSummary({ keys, now })).toBe("Read + propose · 1 active key");
	expect(mcpAccessSummary({ keys: [], now })).toBe(
		"0 active keys · No external MCP access",
	);
	expect(mcpAccessSummary({ keys: [], loading: true, now })).toContain(
		"Loading",
	);
	expect(mcpAccessSummary({ keys: [], failed: true, now })).toContain(
		"unavailable",
	);
	const active = activeAgentKeys(keys, now);
	expect(agentToolPermission("read", active)).toEqual({
		label: "Allowed",
		detail: "Allowed by an active key",
	});
	expect(agentToolPermission("write", active)).toEqual({
		label: "Allowed",
		detail: "Proposals allowed by an active key",
	});
	const readOnly = [key("Reader", { scope: "read" })];
	expect(agentToolPermission("read", readOnly).label).toBe("Allowed");
	expect(agentToolPermission("write", readOnly)).toEqual({
		label: "Blocked",
		detail: "Active keys are read only",
	});
	expect(agentToolPermission("read", []).label).toBe("Blocked");
	expect(agentToolPermission("write", []).detail).toBe("No active MCP keys");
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

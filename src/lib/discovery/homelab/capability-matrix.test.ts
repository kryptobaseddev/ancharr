import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
	capabilityMatrix,
	capabilitySummary,
	readOnlyTools,
} from "./capability-matrix";

// The matrix must stay complete: every API discriminator in the handlers has a row, and every
// tool a row names exists with the right exposure.

const root = new URL("../../../../", import.meta.url);
const source = (path: string): string =>
	readFileSync(new URL(path, root), "utf8");
let dir = "";
let registry: { name: string; uiOnly?: boolean }[] = [];
let agentNames: string[] = [];

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "ancharr-matrix-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3999");
	const tools = await import("#/lib/mcp/tools");
	registry = tools.actionRegistry.map((action) => ({
		name: action.name,
		uiOnly: action.uiOnly,
	}));
	agentNames = tools.assistantActions.map((action) => action.name);
});
afterAll(async () => {
	const { sqlite } = await import("#/db");
	sqlite.close();
	rmSync(dir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

it.each([
	["src/lib/adapters/registry.server.ts", "/api/providers"],
	["src/lib/routines/http.server.ts", "/api/routines"],
	["src/lib/kb/http.server.ts", "/api/kb"],
	["src/lib/push.server.ts", "/api/push"],
	["src/lib/admin-oauth.server.ts", "/api/admin/oauth"],
])("lists every action in %s", (path, endpoint) => {
	const actions = [
		...source(path).matchAll(/action: z\.literal\("([a-z-]+)"\)/g),
	].map((match) => match[1]);
	expect(actions.length).toBeGreaterThan(0);
	for (const action of actions)
		expect(
			capabilityMatrix.some(
				(row) =>
					row.surface.includes(endpoint) &&
					row.surface.includes(`action=${action}`),
			),
			`${endpoint} action=${action}`,
		).toBe(true);
});

it("lists every command of a setup run", () => {
	const http = source("src/lib/ai/setup-agent/http.server.ts");
	const ops = [
		...http.matchAll(/\bop: z\.(?:literal\(|enum\(\[)([^)\]]+)/g),
	].flatMap(([, names]) =>
		[...names.matchAll(/"([a-z-]+)"/g)].map(([, name]) => name),
	);
	expect(ops).toEqual(expect.arrayContaining(["pause", "cancel", "budget"]));
	const listed = capabilityMatrix
		.filter(({ surface }) => surface.includes("/api/ai/settings?agent"))
		.flatMap(({ surface }) => surface.split(/[\s,]+/));
	for (const op of ops) expect(listed, op).toContain(`op=${op}`);
});

it("lists every AI settings field and agent key operation", () => {
	const fields = [
		"provider",
		"model",
		"cloudContextAllowed",
		"apiKey",
		"clearKey",
		"reasoning",
	];
	for (const field of fields)
		expect(
			capabilityMatrix.some(
				(row) =>
					row.surface.startsWith("POST /api/ai/settings") &&
					row.surface.includes(field),
			),
			field,
		).toBe(true);
	expect(
		capabilityMatrix.filter((row) => row.surface.includes("/api/agent-keys"))
			.length,
	).toBe(2);
});

it("leaves no setting without a tool or an owner", () => {
	expect(capabilitySummary()).toMatchObject({ missing: 0, "ui-only": 0 });
});

it("names only real tools, and marks UI-only tools as such", () => {
	for (const row of capabilityMatrix) {
		if (row.status.kind !== "tool" && row.status.kind !== "ui-only") continue;
		const action = registry.find(
			(entry) => entry.name === (row.status as { tool: string }).tool,
		);
		expect(action, row.setting).toBeDefined();
		expect(Boolean(action?.uiOnly), row.setting).toBe(
			row.status.kind === "ui-only",
		);
	}
});

it("accounts for every agent tool", () => {
	const named = new Set(
		capabilityMatrix.flatMap((row) =>
			row.status.kind === "tool" ? [row.status.tool] : [],
		),
	);
	for (const name of agentNames)
		expect(named.has(name) || readOnlyTools.includes(name), name).toBe(true);
});

it("gives the assistant no field for a secret, a role or an approval, and no owner-only surface", async () => {
	const { z } = await import("zod");
	const tools = await import("#/lib/mcp/tools");
	const forbidden =
		/token|api_?key|password|passwd|secret|credential|identity|role$|plan_?hash|approv|confirm|acknowledge/i;
	/** A device's role in the home is not an account's role. */
	const allowed = new Set([
		"kb_add_device.role",
		"onboard_device_plan.role",
		"kb_save.role",
	]);
	const names = (schema: unknown): string[] =>
		Array.isArray(schema)
			? schema.flatMap(names)
			: schema && typeof schema === "object"
				? Object.entries(schema).flatMap(([key, value]) =>
						key === "properties"
							? [
									...Object.keys(value as object),
									...Object.values(value as object).flatMap(names),
								]
							: names(value),
					)
				: [];
	for (const action of tools.assistantActions)
		for (const field of names(z.toJSONSchema(action.input, { io: "input" })))
			expect(
				forbidden.test(field) && !allowed.has(`${action.name}.${field}`),
				`${action.name}.${field}`,
			).toBe(false);
	const owned = capabilityMatrix.filter(
		(row) => row.status.kind === "owner-only",
	);
	const reachable = capabilityMatrix.filter(
		(row) => row.status.kind === "tool",
	);
	expect(owned.length).toBeGreaterThan(10);
	for (const { surface } of owned)
		expect(reachable.map((row) => row.surface)).not.toContain(surface);
});

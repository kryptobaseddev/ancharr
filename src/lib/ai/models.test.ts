import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	clearCatalogCache,
	latestPerFamily,
	modelFamily,
	normalizeModel,
	providerCatalog,
} from "./models.server";

const key = "synthetic-test-key";
const signal = new AbortController().signal;

beforeEach(() => {
	clearCatalogCache();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => {
			throw new Error("No outbound calls");
		}),
	);
});
afterEach(() => vi.unstubAllGlobals());

it("groups versions into families", () => {
	expect(modelFamily("gpt-5.4-mini")).toBe("gpt-mini");
	expect(modelFamily("gpt-5.5-mini")).toBe("gpt-mini");
	expect(modelFamily("claude-haiku-5-5-20261001")).toBe("claude-haiku");
	expect(modelFamily("gemini-3.5-flash-lite-preview")).toBe(
		"gemini-flash-lite",
	);
	expect(modelFamily("o3-mini")).toBe("o-mini");
});

it("lists OpenAI chat models newest first, with the adapter's reasoning levels", async () => {
	vi.mocked(fetch).mockResolvedValueOnce(
		Response.json({
			object: "list",
			data: [
				{ id: "gpt-4o", created: 100, shutdown_date: null },
				{ id: "gpt-5.4-mini", created: 300, shutdown_date: null },
				{ id: "text-embedding-3-small", created: 400 },
				{ id: "gpt-4o-mini", created: 200, shutdown_date: "2027-01-01" },
			],
		}),
	);
	const catalog = await providerCatalog("openai", key, signal);
	expect(catalog.ids).toContain("text-embedding-3-small");
	expect(catalog.models.map((m) => m.id)).toEqual([
		"gpt-5.4-mini",
		"gpt-4o-mini",
		"gpt-4o",
	]);
	const [mini, old, plain] = catalog.models;
	expect(mini).toMatchObject({ family: "gpt-mini", deprecated: false });
	expect(mini.reasoningLevels).toEqual(
		expect.arrayContaining(["low", "medium", "high"]),
	);
	expect(old.deprecated).toBe(true);
	expect(plain.reasoningLevels).toEqual([]);
	// A deprecated model never stands in for its family when a usable one exists.
	expect(latestPerFamily(catalog.models).map((m) => m.id)).toEqual([
		"gpt-5.4-mini",
		"gpt-4o",
	]);
	const [url, init] = vi.mocked(fetch).mock.calls[0];
	expect(String(url)).toBe("https://api.openai.com/v1/models");
	expect((init?.headers as Record<string, string>).authorization).toBe(
		`Bearer ${key}`,
	);
});

it("pages Anthropic and takes effort levels from its capabilities", async () => {
	const model = (id: string, extra: Record<string, unknown> = {}) => ({
		type: "model",
		id,
		display_name: id.toUpperCase(),
		line: "haiku",
		lifecycle: "active",
		capabilities: {
			effort: {
				supported: true,
				low: { supported: true },
				medium: { supported: true },
				high: { supported: true },
				xhigh: { supported: false },
				max: { supported: false },
			},
			thinking: { supported: true, types: { disabled: { supported: true } } },
		},
		...extra,
	});
	vi.mocked(fetch)
		.mockResolvedValueOnce(
			Response.json({
				data: [model("claude-haiku-5-5")],
				has_more: true,
				last_id: "claude-haiku-5-5",
			}),
		)
		.mockResolvedValueOnce(
			Response.json({
				data: [
					model("claude-haiku-4-5", { lifecycle: "deprecated" }),
					model("claude-old", { lifecycle: "retired" }),
					model("claude-plain", { line: null, capabilities: {} }),
				],
				has_more: false,
			}),
		);
	const catalog = await providerCatalog("anthropic", key, signal);
	expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
	expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain(
		"after_id=claude-haiku-5-5",
	);
	expect(catalog.models.map((m) => m.id)).toEqual([
		"claude-haiku-5-5",
		"claude-haiku-4-5",
		"claude-plain",
	]);
	expect(catalog.models[0]).toEqual({
		id: "claude-haiku-5-5",
		displayName: "CLAUDE-HAIKU-5-5",
		family: "haiku",
		deprecated: false,
		reasoningLevels: ["off", "low", "medium", "high"],
	});
	expect(catalog.models[1].deprecated).toBe(true);
	expect(catalog.models[2].reasoningLevels).toEqual([]);
	expect(latestPerFamily(catalog.models).map((m) => m.id)).toEqual([
		"claude-haiku-5-5",
		"claude-plain",
	]);
});

it("keeps only Gemini generateContent models and pages with the token", async () => {
	vi.mocked(fetch)
		.mockResolvedValueOnce(
			Response.json({
				models: [
					{
						name: "models/gemini-4-neon",
						displayName: "Gemini 4 Neon",
						supportedGenerationMethods: ["generateContent", "countTokens"],
						thinking: true,
					},
					{
						name: "models/text-embedding-004",
						supportedGenerationMethods: ["embedContent"],
					},
				],
				nextPageToken: "page-2",
			}),
		)
		.mockResolvedValueOnce(
			Response.json({
				models: [
					{
						name: "models/gemini-3.5-flash",
						displayName: "Gemini 3.5 Flash",
						supportedGenerationMethods: ["generateContent"],
					},
				],
			}),
		);
	const catalog = await providerCatalog("gemini", key, signal);
	expect(String(vi.mocked(fetch).mock.calls[1][0])).toContain(
		"pageToken=page-2",
	);
	expect(catalog.models).toEqual([
		{
			id: "gemini-4-neon",
			displayName: "Gemini 4 Neon",
			family: "gemini-neon",
			deprecated: false,
			reasoningLevels: ["low", "medium", "high"],
		},
		{
			id: "gemini-3.5-flash",
			displayName: "Gemini 3.5 Flash",
			family: "gemini-flash",
			deprecated: false,
			reasoningLevels: [],
		},
	]);
	expect(normalizeModel("gemini", { name: "models/x" })).toBeNull();
});

it("caches a list briefly per key and refreshes on demand", async () => {
	vi.useFakeTimers();
	try {
		const answer = () =>
			vi
				.mocked(fetch)
				.mockResolvedValueOnce(
					Response.json({ data: [{ id: "gpt-5.4-mini" }] }),
				);
		answer();
		const first = await providerCatalog("openai", key, signal);
		expect(await providerCatalog("openai", key, signal)).toBe(first);
		answer();
		expect(await providerCatalog("openai", key, signal, true)).not.toBe(first);
		answer();
		await providerCatalog("openai", "another-synthetic-key", signal);
		vi.advanceTimersByTime(5 * 60_000 + 1);
		answer();
		await providerCatalog("openai", key, signal);
		expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4);
	} finally {
		vi.useRealTimers();
	}
});

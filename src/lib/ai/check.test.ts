import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeText } from "@tanstack/ai/testing";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";
import { providers } from "./settings";

const privateText = "synthetic-private-content";
const testModels = {
	ollama: "llama3.2",
	anthropic: "claude-haiku-5-5",
	openai: "gpt-5.4-mini",
	gemini: "gemini-4-flash",
} as const;
const local = {
	provider: "ollama",
	model: testModels.ollama,
	cloudContextAllowed: false,
};

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

type Cloud = "openai" | "anthropic" | "gemini";

/** Answer a provider's model list locally; the request never leaves the test. */
function models(provider: Cloud, ids: string[], init?: ResponseInit) {
	const body =
		provider === "gemini"
			? {
					models: ids.map((id) => ({
						name: `models/${id}`,
						supportedGenerationMethods: ["generateContent"],
					})),
				}
			: {
					data: ids.map((id) => ({ id })),
					has_more: false,
				};
	vi.mocked(fetch).mockResolvedValueOnce(Response.json(body, init));
}

function tags(ids: string[]) {
	vi.mocked(fetch).mockResolvedValueOnce(
		Response.json({
			models: ids.map((id) => ({
				name: id,
				model: id,
				details: { family: id.split(":")[0] },
			})),
		}),
	);
}

async function hub() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-ai-check-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	for (const key of [
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"GEMINI_API_KEY",
		"ANCHARR_AI_PROVIDER",
		"ANCHARR_AI_MODEL",
		"OLLAMA_BASE_URL",
	])
		vi.stubEnv(key, undefined);
	vi.stubEnv("ANCHARR_MASTER_KEY", "ab".repeat(32));
	vi.stubGlobal(
		"fetch",
		vi.fn().mockRejectedValue(new Error("No outbound calls")),
	);
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { handleAISettings, isModelChecked } = await import(
		"./settings.server"
	);
	const fake = fakeText();
	const adapter = vi
		.spyOn(await import("./provider.server"), "resolveByokAdapter")
		.mockReturnValue(fake);
	const tool = vi.spyOn(await import("#/lib/mcp/tools"), "invokeAction");
	function request(
		query: string,
		body?: unknown,
		session = "admin",
		origin = testOrigin,
	) {
		return handleAISettings(
			new Request(`${testOrigin}/api/ai/settings${query}`, {
				method: body === undefined ? "GET" : "POST",
				body: JSON.stringify(body),
				headers: sessionHeaders(session, origin),
			}),
		);
	}
	return {
		request,
		fake,
		adapter,
		tool,
		isModelChecked,
		settings: async (body?: unknown) => (await request("", body)).json(),
		check: async () => (await request("?check", {})).json(),
		test: async (body: unknown) => (await request("?test", body)).json(),
		keys: () =>
			sqlite
				.prepare("SELECT id, provider, model, api_key_enc FROM ai_settings")
				.all(),
		audit: () => sqlite.prepare("SELECT * FROM audit_log").all(),
	};
}

it("only accepts explicit same-origin admin checks with a fixed empty payload and consent", async () => {
	const { request, settings, check, tool, adapter, audit } = await hub();
	expect((await request("?check")).status).toBe(405);
	expect((await request("?check", {}, "member")).status).toBe(403);
	expect((await request("?check", {}, "")).status).toBe(401);
	expect(
		(await request("?check", {}, "admin", "https://evil.example")).status,
	).toBe(403);
	expect((await request("?check", { model: privateText })).status).toBe(400);
	expect(audit()).toHaveLength(0);
	expect(await check()).toMatchObject({
		ok: false,
		error: expect.stringMatching(/choose/i),
	});
	const cloud = { ...local, provider: "openai", model: testModels.openai };
	await settings(cloud);
	expect(await check()).toMatchObject({
		ok: false,
		error: expect.stringMatching(/approve/i),
	});
	await settings({ ...cloud, cloudContextAllowed: true });
	expect(await check()).toMatchObject({
		ok: false,
		error: expect.stringMatching(/key/i),
	});
	expect(adapter).not.toHaveBeenCalled();
	expect(tool).not.toHaveBeenCalled();
	expect(audit().at(-1)).toMatchObject({
		action: "ai.check",
		outcome: "error",
		user_id: "u-admin",
	});
});

it("sends one fixed prompt per provider and runs only the local read after it answers", async () => {
	const { settings, check, test, fake, tool, adapter, audit } = await hub();
	for (const provider of providers) {
		const config =
			provider === "ollama"
				? local
				: {
						provider,
						model: testModels[provider],
						cloudContextAllowed: true,
						apiKey: privateText,
					};
		if (provider === "ollama")
			expect(await settings(config)).toMatchObject({ checked: false });
		else models(provider, [config.model]);
		fake.setResponses([
			({ request }) => {
				expect(request.messages).toMatchObject([
					{ role: "user", content: "Reply with OK." },
				]);
				expect(request.systemPrompts ?? []).toHaveLength(0);
				expect(request.tools ?? []).toHaveLength(0);
				return { text: privateText };
			},
		]);
		expect(
			await (provider === "ollama" ? check() : test(config)),
		).toMatchObject({ ok: true });
		expect(adapter).toHaveBeenLastCalledWith(expect.objectContaining(config));
		expect(await settings()).toMatchObject({ checked: true });
		expect(tool).toHaveBeenLastCalledWith("hub_briefing", {}, "hub-ai");
	}
	expect(tool).toHaveBeenCalledTimes(providers.length);
	expect(adapter).toHaveBeenCalledTimes(providers.length);
	expect(audit().at(-1)).toMatchObject({
		action: "ai.check",
		outcome: "ok",
		user_id: "u-admin",
	});
	expect(JSON.stringify(audit())).not.toContain(privateText);
	// Only the three model lists left the hub, each carrying the key in a header.
	expect(
		vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).host),
	).toEqual([
		"api.anthropic.com",
		"api.openai.com",
		"generativelanguage.googleapis.com",
	]);
});

it("redacts model and tool failures and revokes a previous successful check", async () => {
	const { settings, check, fake, tool, audit, isModelChecked } = await hub();
	await settings(local);
	fake.setResponses([
		{ text: "OK" },
		{ error: privateText },
		{ text: " " },
		{ text: "OK" },
	]);
	expect(await check()).toMatchObject({ ok: true });
	expect(isModelChecked()).toBe(true);
	for (let i = 0; i < 2; i++) {
		const result = await check();
		expect(result).toMatchObject({
			ok: false,
			error: expect.stringMatching(/model/i),
		});
		expect(JSON.stringify(result)).not.toContain(privateText);
		expect(isModelChecked()).toBe(false);
	}
	expect(tool).toHaveBeenCalledTimes(1);
	tool.mockRejectedValueOnce(new Error(privateText));
	const result = await check();
	expect(result).toMatchObject({
		ok: false,
		error: expect.stringMatching(/briefing/i),
	});
	expect(JSON.stringify([result, audit()])).not.toContain(privateText);
	expect(isModelChecked()).toBe(false);
});

it("does not attest a model after a concurrent save or a change of endpoint", async () => {
	const { settings, check, fake, isModelChecked } = await hub();
	await settings(local);
	fake.setResponses([
		async () => {
			await settings(local);
			return { text: "OK" };
		},
		{ text: "OK" },
	]);
	expect(await check()).toMatchObject({
		ok: false,
		error: expect.stringMatching(/changed/i),
	});
	expect(isModelChecked()).toBe(false);
	expect(await check()).toMatchObject({ ok: true });
	vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11435");
	expect(isModelChecked()).toBe(false);
});

it("saves nothing when the hub's own settings change during the test", async () => {
	const { test, fake, keys, audit, isModelChecked } = await hub();
	fake.setResponses([
		() => {
			vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11435");
			return { text: "OK" };
		},
	]);
	expect(await test(local)).toMatchObject({ ok: false, cause: "changed" });
	expect(keys()).toHaveLength(0);
	expect(isModelChecked()).toBe(false);
	expect(audit().at(-1)).toMatchObject({ action: "ai.test", outcome: "error" });
});

it("times out even if an adapter ignores cancellation", async () => {
	const { settings, check, fake, isModelChecked } = await hub();
	await settings(local);
	vi.useFakeTimers();
	fake.setResponses([async () => new Promise<never>(() => {})]);
	const pending = check();
	await vi.advanceTimersByTimeAsync(240_000);
	expect(await pending).toMatchObject({
		ok: false,
		error: expect.stringMatching(/No answer from llama3\.2 for 4 minutes/i),
	});
	expect(isModelChecked()).toBe(false);
});

const openai = {
	provider: "openai",
	model: testModels.openai,
	cloudContextAllowed: true,
	apiKey: privateText,
};

it("tests a submitted key before saving it, and a failure saves nothing", async () => {
	const { test, settings, keys, fake, audit } = await hub();
	const failures: [() => void, string][] = [
		[() => models("openai", [], { status: 401 }), "invalid-key"],
		[() => models("openai", [], { status: 403 }), "invalid-key"],
		[() => models("openai", ["gpt-other"]), "model-access"],
		[() => models("openai", [], { status: 429 }), "rate-limited"],
		[() => models("openai", [], { status: 503 }), "unreachable"],
		[
			() => vi.mocked(fetch).mockRejectedValueOnce(new Error(privateText)),
			"unreachable",
		],
		[
			() =>
				vi
					.mocked(fetch)
					.mockResolvedValueOnce(new Response(privateText, { status: 400 })),
			"refused",
		],
	];
	for (const [answer, cause] of failures) {
		answer();
		const result = await test(openai);
		expect(result).toMatchObject({
			ok: false,
			cause,
			error: expect.any(String),
		});
		expect(JSON.stringify(result)).not.toContain(privateText);
		expect(keys()).toEqual([]);
		expect(result.settings).toMatchObject({
			checked: false,
			lastCheck: { provider: "openai", model: openai.model, ok: false, cause },
		});
	}
	// The model listed but did not answer the test prompt.
	models("openai", [openai.model]);
	fake.setResponses([{ error: privateText }]);
	expect(await test(openai)).toMatchObject({ ok: false, cause: "no-reply" });
	expect(keys()).toEqual([]);

	models("openai", [openai.model]);
	fake.setResponses([{ text: "OK" }]);
	const passed = await test(openai);
	expect(passed).toMatchObject({
		ok: true,
		settings: {
			provider: "openai",
			checked: true,
			keys: { openai: "saved" },
			lastCheck: { provider: "openai", model: openai.model, ok: true },
		},
	});
	expect(Date.parse(passed.settings.lastCheck.at)).not.toBeNaN();
	expect(keys()).toMatchObject([{ id: "default", provider: "openai" }]);
	expect(
		JSON.stringify([passed, await settings(), audit(), keys()]),
	).not.toContain(privateText);
});

it("reads Gemini's bad-key reason, Anthropic's later pages and dated snapshots", async () => {
	const { test, fake } = await hub();
	fake.setResponses([{ text: "OK" }]);
	const gemini = { ...openai, provider: "gemini", model: testModels.gemini };
	vi.mocked(fetch).mockResolvedValueOnce(
		Response.json(
			{
				error: {
					status: "INVALID_ARGUMENT",
					details: [{ reason: "API_KEY_INVALID" }],
				},
			},
			{ status: 400 },
		),
	);
	expect(await test(gemini)).toMatchObject({ ok: false, cause: "invalid-key" });

	const anthropic = {
		...openai,
		provider: "anthropic",
		model: testModels.anthropic,
	};
	vi.mocked(fetch)
		.mockResolvedValueOnce(
			Response.json({
				data: [{ id: "claude-other" }],
				has_more: true,
				last_id: "claude-other",
			}),
		)
		.mockResolvedValueOnce(
			Response.json({
				data: [{ id: `${anthropic.model}-20261001` }],
				has_more: false,
			}),
		);
	expect(await test(anthropic)).toMatchObject({ ok: true });
	const second = new URL(String(vi.mocked(fetch).mock.calls.at(-1)?.[0]));
	expect(second.searchParams.get("after_id")).toBe("claude-other");
	const headers = vi.mocked(fetch).mock.calls.at(-1)?.[1]?.headers as Record<
		string,
		string
	>;
	expect(headers["x-api-key"]).toBe(privateText);
});

it("keeps the current check when a test of other settings fails, and re-tests on demand", async () => {
	const { test, check, settings, fake } = await hub();
	models("openai", [openai.model]);
	fake.setResponses([{ text: "OK" }]);
	expect(await test(openai)).toMatchObject({ ok: true });
	models("openai", [], { status: 401 });
	expect(
		await test({ ...openai, apiKey: "another-synthetic-key" }),
	).toMatchObject({ ok: false, cause: "invalid-key" });
	expect(await settings()).toMatchObject({
		checked: true,
		lastCheck: { ok: false, cause: "invalid-key" },
	});
	// Re-test uses the saved key; a rate limit revokes the old success.
	models("openai", [], { status: 429 });
	expect(await check()).toMatchObject({
		ok: false,
		cause: "rate-limited",
		settings: { checked: false },
	});
	// Change provider: a local model needs no key and no model list.
	fake.setResponses([{ text: "OK" }]);
	expect(await test(local)).toMatchObject({
		ok: true,
		settings: { provider: "ollama", checked: true, keys: { openai: "saved" } },
	});
});

it("refuses a remote test without consent or a key, without contacting the provider", async () => {
	const { test, adapter } = await hub();
	expect(await test({ ...openai, cloudContextAllowed: false })).toMatchObject({
		ok: false,
		cause: "consent",
	});
	const { apiKey: _, ...noKey } = openai;
	expect(await test(noKey)).toMatchObject({ ok: false, cause: "no-key" });
	expect(fetch).not.toHaveBeenCalled();
	expect(adapter).not.toHaveBeenCalled();
});

it("offers only the reasoning levels the model supports, and sends the chosen one", async () => {
	const { test, settings, fake, adapter } = await hub();
	models("openai", [openai.model]);
	expect(await test({ ...openai, reasoning: "max" })).toMatchObject({
		ok: false,
		cause: "reasoning",
	});
	models("openai", ["gpt-4o"]);
	expect(
		await test({ ...openai, model: "gpt-4o", reasoning: "low" }),
	).toMatchObject({ ok: false, cause: "reasoning" });
	models("openai", [openai.model]);
	let sent: unknown;
	fake.setResponses([
		({ request }) => {
			sent = request.reasoning;
			return { text: "OK" };
		},
	]);
	expect(await test({ ...openai, reasoning: "high" })).toMatchObject({
		ok: true,
		settings: { reasoning: "high", checked: true },
	});
	expect(adapter).toHaveBeenLastCalledWith(
		expect.objectContaining({ reasoning: "high" }),
	);
	expect(sent).toMatchObject({ level: "high" });
	// Ollama takes no reasoning setting here.
	expect(
		(await settings({ ...local, reasoning: "low" })) as { error?: string },
	).toMatchObject({ error: expect.any(String) });
});

it("maps real SDK setup failures and preserves provider, model and check time", async () => {
	const { test, adapter } = await hub();
	const anthropic = {
		...openai,
		provider: "anthropic" as const,
		model: testModels.anthropic,
	};
	models("anthropic", [anthropic.model]);
	vi.mocked(fetch).mockResolvedValueOnce(
		Response.json(
			{
				type: "error",
				error: {
					type: "invalid_request_error",
					message: "Your credit balance is too low to use this model.",
				},
			},
			{ status: 400 },
		),
	);
	const gemini = {
		...openai,
		provider: "gemini" as const,
		model: testModels.gemini,
	};
	models("gemini", [gemini.model]);
	vi.mocked(fetch).mockResolvedValueOnce(
		Response.json(
			{
				error: {
					status: "INVALID_ARGUMENT",
					details: [{ reason: "API_KEY_INVALID" }],
				},
			},
			{ status: 400 },
		),
	);
	adapter.mockRestore();

	const credit = await test(anthropic);
	expect(credit).toMatchObject({
		ok: false,
		cause: "no-credit",
		error: expect.stringContaining("no available credit"),
		settings: {
			lastCheck: {
				provider: "anthropic",
				model: anthropic.model,
				cause: "no-credit",
			},
		},
	});
	expect(Date.parse(credit.settings.lastCheck.at)).not.toBeNaN();
	expect(JSON.stringify(credit)).not.toContain(
		"Your credit balance is too low",
	);

	const key = await test(gemini);
	expect(key).toMatchObject({
		ok: false,
		cause: "invalid-key",
		error: expect.stringContaining("rejected this API key"),
		settings: {
			lastCheck: {
				provider: "gemini",
				model: gemini.model,
				cause: "invalid-key",
			},
		},
	});
	expect(Date.parse(key.settings.lastCheck.at)).not.toBeNaN();
});

it("distinguishes Ollama not running from a model that is not installed", async () => {
	const { settings, check, adapter } = await hub();
	await settings(local);
	adapter.mockRestore();
	vi.mocked(fetch).mockRejectedValueOnce(new Error("fetch failed"));
	const down = await check();
	expect(down).toMatchObject({ ok: false, cause: "ollama-down" });
	expect(down.error).toContain("http://127.0.0.1:11434");
	expect(down.settings.lastCheck).toMatchObject({
		provider: "ollama",
		model: local.model,
		cause: "ollama-down",
	});
	vi.mocked(fetch).mockResolvedValueOnce(
		Response.json({ error: "model not found" }, { status: 404 }),
	);
	const missing = await check();
	expect(missing).toMatchObject({ ok: false, cause: "ollama-model-missing" });
	expect(missing.error).toContain(`${local.model} is not installed`);
	expect(missing.settings.lastCheck).toMatchObject({
		provider: "ollama",
		model: local.model,
		cause: "ollama-model-missing",
	});
});

it("handles empty and unreachable Ollama tags without a fixed model", async () => {
	const { request } = await hub();
	const catalog = async (body: unknown) =>
		(await request("?models", body)).json();
	tags([]);
	const empty = await catalog({ provider: "ollama" });
	expect(empty).toMatchObject({ provider: "ollama", models: [], latest: [] });
	expect(Date.parse(empty.fetchedAt)).not.toBeNaN();
	expect(empty.error).toMatch(/^Ollama has no model installed\./);
	tags(["nomic-embed-text:latest", "bge-m3:latest"]);
	const embedding = await catalog({ provider: "ollama" });
	expect(embedding).toMatchObject({ models: [], latest: [] });
	expect(embedding.error).toMatch(
		/^The models installed in Ollama cannot chat/,
	);
	vi.mocked(fetch).mockRejectedValueOnce(new Error("fetch failed"));
	const down = await catalog({ provider: "ollama" });
	expect(down).toMatchObject({
		provider: "ollama",
		models: [],
		latest: [],
		cause: "ollama-down",
	});
	expect(down.error).toContain("http://127.0.0.1:11434");
});

it("reads an Ollama name without a tag as latest and offers every chat model", async () => {
	const { request, check, settings, fake } = await hub();
	vi.stubEnv("ANCHARR_AI_PROVIDER", "ollama");
	vi.stubEnv("ANCHARR_AI_MODEL", "llama3.2");
	fake.setResponses([{ text: "OK" }]);
	expect(
		await (
			await request("?test", {
				provider: "ollama",
				model: "llama3.2",
				cloudContextAllowed: false,
			})
		).json(),
	).toMatchObject({ ok: true });
	const list = async (names: [id: string, family: string][]) => {
		vi.mocked(fetch).mockResolvedValueOnce(
			Response.json({
				models: names.map(([id, family]) => ({
					name: id,
					model: id,
					details: { family },
				})),
			}),
		);
		return (await request("?models", { provider: "ollama" })).json();
	};
	const listed = await list([
		["nomic-embed-text:latest", "nomic-bert"],
		["all-minilm:latest", "bert"],
		["llama3.1:latest", "llama"],
		["llama3.2:latest", "llama"],
		["mistral:latest", "llama"],
	]);
	expect(listed.latest.map(({ id }: { id: string }) => id)).toEqual([
		"llama3.1:latest",
		"llama3.2:latest",
		"mistral:latest",
	]);
	expect(listed.saved).toEqual({ model: "llama3.2", available: true });
	expect(listed.error).toBeUndefined();
	expect(await settings()).toMatchObject({ model: "llama3.2" });
	// Installed, but it cannot chat.
	expect((await list([["llama3.2:latest", "bert"]])).saved.available).toBe(
		false,
	);
	// Another tag is another model.
	expect((await list([["llama3.2:1b", "llama"]])).saved.available).toBe(false);
	fake.setResponses([{ text: "OK" }]);
	expect(await check()).toMatchObject({ ok: true });
});

it("lists the live catalog, caches it, and flags a saved model the provider dropped", async () => {
	const { request, test, check, settings, fake } = await hub();
	const catalog = async (body: unknown) =>
		(await request("?models", body)).json();
	expect(await catalog({ provider: "gemini" })).toMatchObject({
		models: [],
		cause: "no-key",
	});
	tags(["llama3.2", "qwen3:8b"]);
	const installed = await catalog({ provider: "ollama" });
	expect(installed).toMatchObject({
		provider: "ollama",
		models: [{ id: "llama3.2" }, { id: "qwen3:8b" }],
		latest: [{ id: "llama3.2" }, { id: "qwen3:8b" }],
	});
	models("openai", [openai.model]);
	fake.setResponses([{ text: "OK" }]);
	expect(await test(openai)).toMatchObject({ ok: true });

	// The test above refreshed the cache, so this read stays on the hub.
	const calls = vi.mocked(fetch).mock.calls.length;
	expect(await catalog({ provider: "openai" })).toMatchObject({
		saved: { model: openai.model, available: true },
	});
	expect(vi.mocked(fetch).mock.calls.length).toBe(calls);

	models("openai", ["gpt-5.5-mini", "gpt-4o"]);
	const dropped = await catalog({ provider: "openai", refresh: true });
	expect(dropped).toMatchObject({
		provider: "openai",
		saved: { model: openai.model, available: false },
		latest: [{ id: "gpt-5.5-mini" }, { id: "gpt-4o" }],
	});
	expect(Date.parse(dropped.fetchedAt)).not.toBeNaN();
	expect(await settings()).toMatchObject({ model: openai.model });
	models("openai", ["gpt-5.5-mini", "gpt-4o"]);
	const vanished = await check();
	expect(vanished).toMatchObject({
		ok: false,
		cause: "model-unavailable",
		settings: {
			lastCheck: { provider: "openai", model: openai.model, ok: false },
		},
	});
	expect(Date.parse(vanished.settings.lastCheck.at)).not.toBeNaN();

	vi.mocked(fetch).mockResolvedValueOnce(
		new Response(privateText, { status: 401 }),
	);
	const refused = await catalog({ provider: "openai", refresh: true });
	expect(refused).toMatchObject({ cause: "invalid-key", models: [] });
	// A refused listing says nothing about the saved model.
	expect(refused).not.toHaveProperty("saved");
	expect(JSON.stringify(refused)).not.toContain(privateText);
	expect(
		(await request("?models", { provider: "openai", extra: 1 })).status,
	).toBe(400);
	expect(
		(await request("?models", { provider: "openai" }, "member")).status,
	).toBe(403);
});

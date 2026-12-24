import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeText } from "@tanstack/ai/testing";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";
import { defaultModels, providers } from "./settings";

const privateText = "synthetic-private-content";
const local = {
	provider: "ollama",
	model: defaultModels.ollama,
	cloudContextAllowed: false,
};

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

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
	expect((await request("?check&setup", {})).status).toBe(400);
	expect(audit()).toHaveLength(0);
	expect(await check()).toMatchObject({
		ok: false,
		error: expect.stringMatching(/choose/i),
	});
	const cloud = { ...local, provider: "openai", model: defaultModels.openai };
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
	const { settings, check, fake, tool, adapter, audit } = await hub();
	for (const provider of providers) {
		const config =
			provider === "ollama"
				? local
				: {
						provider,
						model: defaultModels[provider],
						cloudContextAllowed: true,
						apiKey: privateText,
					};
		expect(await settings(config)).toMatchObject({ checked: false });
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
		expect(await check()).toEqual({ ok: true });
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
	expect(fetch).not.toHaveBeenCalled();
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
	expect(await check()).toEqual({ ok: true });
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
	expect(await check()).toEqual({ ok: true });
	vi.stubEnv("OLLAMA_BASE_URL", "http://localhost:11435");
	expect(isModelChecked()).toBe(false);
});

it("times out even if an adapter ignores cancellation", async () => {
	const { settings, check, fake, isModelChecked } = await hub();
	await settings(local);
	vi.useFakeTimers();
	fake.setResponses([async () => new Promise<never>(() => {})]);
	const pending = check();
	await vi.advanceTimersByTimeAsync(26000);
	expect(await pending).toMatchObject({
		ok: false,
		error: expect.stringMatching(/timed out/i),
	});
	expect(isModelChecked()).toBe(false);
});

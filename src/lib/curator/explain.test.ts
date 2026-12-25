import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeText } from "@tanstack/ai/testing";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { defaultModels } from "#/lib/ai/settings";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const cloud = {
	provider: "openai",
	model: defaultModels.openai,
	cloudContextAllowed: true,
};

/** A hub whose owner checked a cloud model and allowed it. Every request stays in the test. */
async function hub() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-explain-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("ANCHARR_MASTER_KEY", "ab".repeat(32));
	const outbound = vi.fn<typeof fetch>();
	vi.stubGlobal("fetch", outbound);
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { handleAISettings } = await import("#/lib/ai/settings.server");
	const settings = async (body: unknown, query = "") =>
		(
			await handleAISettings(
				new Request(`${testOrigin}/api/ai/settings${query}`, {
					method: "POST",
					headers: sessionHeaders("admin"),
					body: JSON.stringify(body),
				}),
			)
		).json();
	const fake = fakeText();
	fake.setResponses([{ text: "OK" }]);
	const adapter = vi
		.spyOn(await import("#/lib/ai/provider.server"), "resolveByokAdapter")
		.mockReturnValue(fake);
	outbound.mockResolvedValueOnce(
		Response.json({ data: [{ id: cloud.model }], has_more: false }),
	);
	expect(
		await settings({ ...cloud, apiKey: "synthetic-key" }, "?test"),
	).toMatchObject({ ok: true });
	adapter.mockRestore();
	outbound.mockReset();
	const { configuredExplain } = await import("./explain.server");
	const explain = await configuredExplain();
	if (!explain) throw new Error("No model");
	return {
		outbound,
		withdraw: () => settings({ ...cloud, cloudContextAllowed: false }),
		ask: () => explain("system", "prompt", 100, AbortSignal.timeout(20_000)),
		configuredExplain,
	};
}

it("sends nothing once the owner withdrew consent while a pass was running", async () => {
	const { ask, withdraw, outbound, configuredExplain } = await hub();
	await withdraw();
	await expect(ask()).rejects.toThrow();
	expect(outbound).not.toHaveBeenCalled();
	expect(await configuredExplain()).toBeNull();
});

it("lets no retry out after consent was withdrawn", async () => {
	const { ask, withdraw, outbound } = await hub();
	outbound.mockImplementation(async () => {
		await withdraw();
		return Response.json({ error: { message: "busy" } }, { status: 500 });
	});
	await expect(ask()).rejects.toThrow();
	expect(outbound).toHaveBeenCalledTimes(1);
}, 25_000);

it("tries again while the owner still allows it", async () => {
	const { ask, outbound } = await hub();
	outbound.mockImplementation(async () =>
		Response.json({ error: { message: "busy" } }, { status: 500 }),
	);
	await expect(ask()).rejects.toThrow();
	expect(outbound.mock.calls.length).toBeGreaterThan(1);
}, 25_000);

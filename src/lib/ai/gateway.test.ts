import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeText } from "@tanstack/ai/testing";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { openSecret, sealSecret } from "#/lib/secrets.server";
import { sessionHeaders, stubAuth } from "#/lib/test-auth";

const privateKey = "synthetic-provider-secret";
const cloud = {
	provider: "openai",
	model: "gpt-4o-mini",
	cloudContextAllowed: true,
};
const local = {
	provider: "ollama",
	model: "llama3.2",
	cloudContextAllowed: false,
};
const turn = {
	threadId: "thread-one",
	runId: "run-one",
	messages: [{ id: "question", role: "user", content: "Check storage." }],
	tools: [],
	context: [],
};

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

async function hub() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-ai-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	for (const name of [
		"ANCHARR_AI_PROVIDER",
		"ANCHARR_AI_MODEL",
		"OLLAMA_BASE_URL",
		"ANTHROPIC_API_KEY",
		"OPENAI_API_KEY",
		"GEMINI_API_KEY",
	]) {
		vi.stubEnv(name, undefined);
	}
	vi.stubEnv("ANCHARR_MASTER_KEY", "ab".repeat(32));
	vi.stubGlobal(
		"fetch",
		vi.fn().mockRejectedValue(new Error("Unexpected outbound request")),
	);
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { handleAISettings, chatConfig } = await import("./settings.server");
	const provider = await import("./provider.server");
	const fake = fakeText();
	const adapter = vi
		.spyOn(provider, "resolveByokAdapter")
		.mockReturnValue(fake);
	const { handleAIChat } = await import("./chat.server");
	function request(path: string, body?: unknown, token = "admin") {
		return new Request(`https://hub.example.org/api/ai/${path}`, {
			method: body ? "POST" : "GET",
			body: JSON.stringify(body),
			headers: sessionHeaders(token),
		});
	}
	return {
		dir,
		sqlite,
		fake,
		adapter,
		chatConfig,
		settings: (body?: unknown, token?: string) =>
			handleAISettings(request("settings", body, token)),
		chat: (body: unknown = turn, token?: string) =>
			handleAIChat(request("chat", body, token)),
	};
}

it("defaults to local Ollama and requires owner access before reading or updating AI settings", async () => {
	const { settings, chat, adapter } = await hub();
	expect(await (await settings()).json()).toMatchObject(local);
	expect((await settings(undefined, "mcp")).status).toBe(401);
	expect((await settings(cloud, "mcp")).status).toBe(401);
	expect((await chat(turn, "mcp")).status).toBe(401);
	for (const token of ["member", "banned"]) {
		expect((await settings(undefined, token)).status).toBe(403);
		expect((await settings(cloud, token)).status).toBe(403);
		expect((await chat(turn, token)).status).toBe(403);
	}
	// Until a model is chosen, the built-in Ollama fallback is never contacted.
	const unchosen = await chat();
	expect(unchosen.status).toBe(409);
	expect(await unchosen.json()).toEqual({
		error: "Choose a model in Hub AI first.",
	});
	expect(fetch).not.toHaveBeenCalled();
	expect((await settings(local)).status).toBe(200);
	expect((await chat({ messages: [] })).status).toBe(400);
	expect(
		(await settings({ ...cloud, baseUrl: "https://example.org" })).status,
	).toBe(400);
	expect(adapter).not.toHaveBeenCalled();
});

it("maps every AI settings and chat method to the admin role and refuses cross-site writes", async () => {
	const { settings, chat, adapter } = await hub();
	const url = (path: string) => `https://hub.example.org/api/ai/${path}`;
	function call(
		path: string,
		method: string,
		session: string,
		origin: string | null = "https://hub.example.org",
		body?: unknown,
	) {
		return new Request(url(path), {
			method,
			headers: sessionHeaders(session, origin),
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}
	const { handleAISettings } = await import("./settings.server");
	const { handleAIChat } = await import("./chat.server");

	// Anonymous: no session cookie on any method.
	expect((await handleAISettings(call("settings", "GET", ""))).status).toBe(
		401,
	);
	expect(
		(await handleAISettings(call("settings", "POST", "", undefined, local)))
			.status,
	).toBe(401);
	expect(
		(await handleAIChat(call("chat", "POST", "", undefined, turn))).status,
	).toBe(401);

	// Admin writes without a trusted Origin are refused before the session is used.
	for (const origin of [null, "https://evil.example.org"]) {
		expect(
			(await handleAISettings(call("settings", "POST", "admin", origin, cloud)))
				.status,
		).toBe(403);
		expect(
			(await handleAIChat(call("chat", "POST", "admin", origin, turn))).status,
		).toBe(403);
	}

	// Unsupported methods never reach settings or the model, whatever the role.
	for (const session of ["", "member", "admin"]) {
		for (const method of ["PUT", "DELETE"]) {
			const status = (
				await handleAISettings(
					call("settings", method, session, undefined, cloud),
				)
			).status;
			expect(status).toBe(session === "admin" ? 405 : session ? 403 : 401);
		}
		expect((await handleAIChat(call("chat", "GET", session))).status).toBe(405);
	}

	// Admin GET reads settings; the unchanged default proves no write slipped through.
	expect((await settings()).status).toBe(200);
	expect(await (await settings(undefined, "second")).json()).toMatchObject(
		local,
	);
	expect((await chat(turn, "banned")).status).toBe(403);
	expect(adapter).not.toHaveBeenCalled();
});

it("encrypts keys per provider and never returns them in settings, logs or errors", async () => {
	const { settings, chatConfig, sqlite, chat } = await hub();
	const saved = await settings({ ...cloud, apiKey: privateKey });
	expect(saved.status).toBe(200);
	expect(await saved.text()).not.toContain(privateKey);
	const encrypted = sqlite
		.prepare("SELECT api_key_enc FROM ai_settings WHERE id='default'")
		.pluck()
		.get();
	expect(encrypted).toMatch(/^v1\./);
	expect(encrypted).not.toContain(privateKey);
	expect(openSecret(String(encrypted), "ai:openai")).toBe(privateKey);
	expect(() => openSecret(String(encrypted), "ai:gemini")).toThrow();
	expect(sealSecret(privateKey, "ai:openai")).not.toEqual(encrypted);
	await settings(local);
	expect(chatConfig().apiKey).toBeUndefined();
	await settings(cloud);
	expect(chatConfig().apiKey).toBe(privateKey);
	expect(await (await settings()).text()).not.toContain(privateKey);
	expect(
		JSON.stringify(sqlite.prepare("SELECT * FROM audit_log").all()),
	).not.toContain(privateKey);

	vi.stubEnv("ANCHARR_MASTER_KEY", "cd".repeat(32));
	expect((await chat()).status).toBe(503);
	vi.stubEnv("ANCHARR_MASTER_KEY", undefined);
	expect((await settings({ ...cloud, apiKey: privateKey })).status).toBe(409);
	expect((await settings({ ...cloud, clearKey: true })).status).toBe(200);
	expect((await chat()).status).toBe(409);
});

it("does not send a message, KB, or tool context to a remote model before server-side consent", async () => {
	const { settings, chat, adapter, sqlite } = await hub();
	vi.stubEnv("OPENAI_API_KEY", privateKey);
	vi.stubEnv("ANCHARR_AI_PROVIDER", "openai");
	expect(
		(await chat({ ...turn, forwardedProps: { cloudContextAllowed: true } }))
			.status,
	).toBe(403);
	await settings({ ...local, model: "llama:cloud" });
	expect((await chat()).status).toBe(403);
	vi.stubEnv("OLLAMA_BASE_URL", "https://ollama.example.org");
	await settings(local);
	expect((await chat()).status).toBe(403);
	await settings({ ...local, cloudContextAllowed: true });
	vi.stubEnv("OLLAMA_BASE_URL", "https://another.example.org");
	expect((await chat()).status).toBe(403);
	expect(adapter).not.toHaveBeenCalled();
	expect(
		sqlite.prepare("SELECT * FROM audit_log WHERE action='kb.hydrate'").all(),
	).toHaveLength(0);
	expect(fetch).not.toHaveBeenCalled();
});

it("streams the live KB with server tools and records a proposal without mutating facts", async () => {
	const { dir, settings, fake, adapter, chat, sqlite } = await hub();
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({ domain: "fixture.example.org" }),
	);
	await settings({ ...cloud, apiKey: privateKey });
	let context = "";
	let tools: string[] = [];
	fake.setResponses([
		({ request }) => {
			context = JSON.stringify(request.systemPrompts);
			tools = request.tools?.map((tool) => tool.name) ?? [];
			return {
				toolCalls: [
					{
						name: "kb_record_fact",
						input: {
							title: "Storage check",
							category: "storage",
							summary: "Check the mirror",
							content: "Verify the latest copy before replacing a disk.",
						},
					},
				],
			};
		},
		{ text: "Ready" },
	]);
	const response = await chat();
	expect(response.headers.get("Content-Type")).toContain("text/event-stream");
	const output = await response.text();
	expect(output).toContain("RUN_FINISHED");
	expect(output).not.toContain(privateKey);
	expect(context).toContain("fixture.example.org");
	expect(tools).toContain("kb_record_fact");
	expect(adapter).toHaveBeenCalledWith(
		expect.objectContaining({ provider: "openai", apiKey: privateKey }),
	);
	expect(sqlite.prepare("SELECT actor,status FROM jobs").all()).toEqual([
		{ actor: "hub-ai", status: "pending" },
	]);
	expect(sqlite.prepare("SELECT * FROM kb_facts").all()).toHaveLength(0);
});

it("does not emit private AI devtools events outside development", async () => {
	const events: unknown[] = [];
	const target = new EventTarget();
	for (const name of ["tanstack-connect", "tanstack-dispatch-event"])
		target.addEventListener(name, (event) => events.push(event));
	target.addEventListener("tanstack-connect", () => {
		target.dispatchEvent(new CustomEvent("tanstack-connect-success"));
	});
	vi.stubGlobal("__TANSTACK_EVENT_TARGET__", target);
	const clientKey = Symbol.for("tanstack.ai.devtools.eventClient");
	const previousClient = Reflect.get(globalThis, clientKey);
	Reflect.set(globalThis, clientKey, undefined);
	onTestFinished(() => {
		Reflect.set(globalThis, clientKey, previousClient);
	});
	const { fake, chat } = await hub();
	// An explicit environment choice of local Ollama counts as chosen.
	vi.stubEnv("ANCHARR_AI_PROVIDER", "ollama");
	fake.setResponses([{ text: "Ready" }]);
	const response = await chat();
	const output = await response.text();
	const chunks = output
		.split("\n")
		.filter((line) => line.startsWith("data: "))
		.map(
			(line) => JSON.parse(line.slice(6)) as { type: string; delta?: string },
		);
	expect(
		chunks
			.filter((chunk) => chunk.type === "TEXT_MESSAGE_CONTENT")
			.map((chunk) => chunk.delta)
			.join(""),
	).toBe("Ready");
	expect(chunks.some((chunk) => chunk.type === "RUN_FINISHED")).toBe(true);
	expect(events).toEqual([]);
});

it("redacts provider failures that occur after SSE headers were sent", async () => {
	const { fake, chat } = await hub();
	// An explicit environment choice of local Ollama counts as chosen.
	vi.stubEnv("ANCHARR_AI_PROVIDER", "ollama");
	fake.setResponses([{ error: privateKey }]);
	const stream = await (await chat()).text();
	expect(stream).toContain("RUN_ERROR");
	expect(stream).not.toContain(privateKey);
});

it("reports whether the owner chose a model and the latest read-only MCP call, without contacting any provider", async () => {
	const { settings, sqlite, adapter } = await hub();
	const read = async () =>
		(await (await settings()).json()) as {
			source: string;
			lastMcpRead: { action: string; at: string } | null;
		};
	expect(await read()).toMatchObject({ source: "default", lastMcpRead: null });

	const insert = sqlite.prepare(
		"INSERT INTO audit_log (actor, action, outcome, target, created_at) VALUES (?, ?, ?, ?, ?)",
	);
	insert.run("mcp", "kb_set_network", "ok", "job-1", 1_900_000_000);
	insert.run("mcp", "hub_briefing", "denied", null, 1_900_000_001);
	insert.run("hub-ai", "kb_search", "ok", null, 1_900_000_002);
	expect((await read()).lastMcpRead).toBeNull();
	insert.run("mcp", "hub_briefing", "ok", null, 1_900_000_003);
	expect((await read()).lastMcpRead).toMatchObject({ action: "hub_briefing" });

	expect((await settings(local)).status).toBe(200);
	expect((await read()).source).toBe("saved");
	expect(JSON.stringify(await read())).not.toContain(privateKey);
	expect(adapter).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});

it("treats an environment-selected provider as an owner choice, but not Compose's empty default", async () => {
	const { settings } = await hub();
	// compose.yaml passes these through empty when the owner set nothing.
	vi.stubEnv("ANCHARR_AI_PROVIDER", "");
	vi.stubEnv("ANCHARR_AI_MODEL", " ");
	expect(await (await settings()).json()).toMatchObject({
		source: "default",
		provider: "ollama",
		model: "llama3.2",
	});
	vi.stubEnv("ANCHARR_AI_PROVIDER", "ollama");
	expect(await (await settings()).json()).toMatchObject({
		source: "environment",
	});
});

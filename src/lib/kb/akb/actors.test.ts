import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeText } from "@tanstack/ai/testing";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
} from "#/lib/test-auth";
import { parseKnowledgeArchive } from "../archive";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function instance() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-akb-actors-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

async function setup() {
	const dir = await instance();
	const actors = await import("./actors.server");
	const { openGeneration, prepareGeneration, archiveDigest } = await import(
		"./generation.server"
	);
	const source = parseKnowledgeArchive({
		version: 1,
		inventory: {
			hosts: [{ id: "nas", name: "Storage", role: "NAS", ip: "192.0.2.3" }],
		},
		facts: [],
	});
	const file = join(dir, "actors.db");
	await prepareGeneration(file, source, archiveDigest(source));
	const kb = await openGeneration(file);
	onTestFinished(() => kb.close());
	const { entryKey } = await import("./primary-mapping.server");
	return { kb, host: entryKey("host", ["nas"]), ...actors };
}

it("derives roles from the session or key only", async () => {
	const { sessionActor, agentKeyActor, hubAiActor } = await setup();
	expect(sessionActor({ user: { id: "u1", role: "admin" } })).toMatchObject({
		id: "user:u1",
		kind: "human",
		roles: ["owner"],
	});
	expect(sessionActor({ user: { id: "u2", role: "user" } }).roles).toEqual([
		"reader",
	]);
	expect(() =>
		sessionActor({ user: { id: "u3", role: "admin", banned: true } }),
	).toThrow();
	expect(
		agentKeyActor({ ok: true, keyId: "k1", name: null, scope: "read" }),
	).toMatchObject({ id: "agent-key:k1", kind: "agent", roles: ["reader"] });
	expect(hubAiActor()).toMatchObject({ id: "hub-ai", kind: "agent" });
});

it("holds an agent change to a host for the owner, and refuses members", async () => {
	const {
		kb,
		host: key,
		sessionActor,
		agentKeyActor,
		hubAiActor,
	} = await setup();
	const owner = sessionActor({ user: { id: "owner", role: "admin" } });
	const host = await kb.get(owner, key);
	const change = (os: string) => ({
		reason: "Probe saw the NAS change its OS",
		evidence: [{ type: "system" as const, ref: "probe:nas-main" }],
		ops: [
			{
				op: "update" as const,
				key: key,
				base: host?.rev ?? 0,
				set: { data: { os } },
			},
		],
	});

	const machine = agentKeyActor({
		ok: true,
		keyId: "k2",
		name: "bot",
		scope: "propose",
	});
	const proposed = await kb.submit(machine, change("TrueNAS"));
	expect(proposed).toMatchObject({
		status: "pending",
		review_by: expect.arrayContaining(["owner"]),
	});
	expect(await kb.submit(hubAiActor(), change("Unraid"))).toMatchObject({
		status: "pending",
	});
	expect((await kb.get(owner, key))?.data).not.toHaveProperty("os");

	const member = sessionActor({ user: { id: "m1", role: "user" } });
	await expect(kb.submit(member, change("TrueNAS"))).rejects.toMatchObject({
		code: "DENIED",
	});
	await expect(kb.review(member, proposed.id, "approve")).rejects.toMatchObject(
		{ code: "DENIED" },
	);
	await expect(
		kb.review(hubAiActor(), proposed.id, "approve"),
	).rejects.toMatchObject({ code: "DENIED" });

	expect(await kb.review(owner, proposed.id, "approve")).toMatchObject({
		status: "published",
	});
	expect((await kb.get(owner, key))?.data).toMatchObject({
		os: "TrueNAS",
	});
});

it("requires a verified identity for each shared read, regardless of writer scope", async () => {
	await instance();
	const { knowledgeReader, hubAiActor, agentKeyActor, sessionActor } =
		await import("./actors.server");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	expect(() => knowledgeReader("hub-ai", "borrowed")).toThrow();
	expect(() => knowledgeReader("ui")).toThrow();
	expect(() => knowledgeReader("mcp")).toThrow();
	expect(() => sessionActor({ user: { id: "", role: "admin" } })).toThrow();
	expect(() =>
		agentKeyActor({ ok: true, keyId: "", scope: "propose", name: null }),
	).toThrow();
	expect(knowledgeReader("mcp", "k1")).toMatchObject({
		id: "agent-key:k1",
		kind: "agent",
		roles: ["reader"],
		spaces: ["main"],
	});
	runAsSignedInUser({ user: { id: "alice" } }, () => {
		expect(knowledgeReader("ui")).toMatchObject({
			id: "user:alice",
			roles: ["reader"],
		});
		expect(knowledgeReader("hub-ai", "bob")).toMatchObject({
			id: hubAiActor("alice").id,
			kind: "agent",
			roles: ["reader"],
			spaces: ["main"],
		});
		expect(() => knowledgeReader("mcp")).toThrow();
	});
});

it("binds MCP resource reads and tools to the same verified key and blocks revoked or read-only writes", async () => {
	await instance();
	seedAccounts((await import("#/db")).sqlite);
	const tools = await import("#/lib/mcp/tools");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const keys = await import("#/lib/agent-keys.server");
	const invokeAction = vi
		.spyOn(tools, "invokeAction")
		.mockResolvedValue({ result: { markdown: "[article.restore@7]" } });
	const invokeTool = vi
		.spyOn(tools, "invokeTool")
		.mockResolvedValue({ markdown: "[article.restore@7]" });
	const rpc = (method: string, params: object, key: string) =>
		handleMcpRequest(
			new Request("https://hub.example.org/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${key}`,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			}),
		);
	for (const scope of ["read", "propose"] as const) {
		const key = testMcpKeys[scope];
		const resource = await rpc(
			"resources/read",
			{ uri: "ancharr://kb/context" },
			key,
		);
		expect(await resource.text()).toContain("[article.restore@7]");
		expect(invokeAction).toHaveBeenLastCalledWith(
			"kb_get_context_pack",
			{},
			"mcp",
			`key-${scope}`,
		);
		const tool = await rpc(
			"tools/call",
			{ name: "kb_get_context_pack", arguments: {} },
			key,
		);
		expect(await tool.text()).toContain("[article.restore@7]");
		expect(invokeTool).toHaveBeenLastCalledWith(
			expect.objectContaining({ name: "kb_get_context_pack" }),
			{},
			"mcp",
			`key-${scope}`,
		);
	}
	const write = { name: "kb_record_fact", arguments: {} };
	expect((await rpc("tools/call", write, testMcpKeys.read)).status).toBe(403);
	const verify = vi
		.spyOn(keys, "verifyAgentApiKey")
		.mockResolvedValueOnce({ ok: false });
	expect((await rpc("tools/call", write, testMcpKeys.propose)).status).toBe(
		401,
	);
	verify.mockResolvedValueOnce({
		ok: true,
		scope: "propose",
		keyId: "",
		name: null,
		organizationId: "home",
	});
	expect((await rpc("tools/call", write, testMcpKeys.propose)).status).toBe(
		401,
	);
	expect(invokeTool).toHaveBeenCalledTimes(2);
});

it("limits Hub AI context to the signed-in user's reader and bounded latest question", async () => {
	await instance();
	const provider = await import("#/lib/ai/provider.server");
	const fake = fakeText();
	vi.spyOn(provider, "resolveByokAdapter").mockReturnValue(fake);
	vi.spyOn(
		await import("#/lib/ai/settings.server"),
		"chatConfig",
	).mockReturnValue({
		provider: "ollama",
		model: "test",
		ollamaOrigin: "http://localhost:11434",
		cloudContextAllowed: false,
	});
	vi.spyOn(
		await import("#/lib/ai/settings.server"),
		"stillChecked",
	).mockReturnValue(true);
	const context = vi
		.spyOn(await import("#/lib/kb/engine.server"), "compileAgentContextPack")
		.mockResolvedValue("[article.restore@7]");
	const { handleAIChat } = await import("#/lib/ai/chat.server");
	for (const user of ["admin", "second"]) {
		fake.setResponses([{ text: "Ready" }]);
		const response = await handleAIChat(
			new Request("https://hub.example.org/api/ai/chat", {
				method: "POST",
				headers: sessionHeaders(user),
				body: JSON.stringify({
					runId: "run",
					threadId: "thread",
					tools: [],
					context: [],
					forwardedProps: {
						userId: "another",
						spaces: ["agent:other"],
						provider: "ollama",
						model: "test",
						ollamaOrigin: "http://localhost:11434",
					},
					messages: [
						{ id: "previous", role: "user", content: "old" },
						{ id: "question", role: "user", content: "X".repeat(800) },
					],
				}),
			}),
		);
		expect(response.status).toBe(200);
		await response.text();
		expect(context).toHaveBeenLastCalledWith(
			{
				id: `hub-ai:u-${user}`,
				kind: "agent",
				roles: ["reader"],
				spaces: ["main"],
				audience: "internal",
			},
			"X".repeat(512),
		);
	}
});

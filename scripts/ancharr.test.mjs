import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { seedAccounts, stubAuth, testMcpKeys, testOrigin } from "#/lib/test-auth";
import { runCli } from "./ancharr.mjs";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.doUnmock("#/lib/better-auth.server");
});

async function fixture() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-cli-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({
			domain: "example.org",
			hosts: [{ id: "nas", role: "Storage", name: "Test NAS", ip: "192.0.2.3" }],
			services: [],
		}),
	);
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const requests = [];
	return {
		db,
		requests,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			expect(request.headers.get("content-type")).toBe("application/json");
			expect(init.redirect).toBe("error");
			requests.push({
				body: await request.clone().json(),
				protocol: request.headers.get("mcp-protocol-version"),
			});
			return handleMcpRequest(request);
		},
	};
}

async function run(harness, argv, options = {}) {
	let stdout = "";
	let stderr = "";
	const code = await runCli(argv, {
		env: {
			ANCHARR_MCP_URL: `${testOrigin}/mcp`,
			ANCHARR_MCP_KEY: testMcpKeys.read,
		},
		fetch: harness.fetch,
		stdout: { write: (text) => (stdout += text) },
		stderr: { write: (text) => (stderr += text) },
		...options,
	});
	return { code, stdout, stderr };
}

function initializedSession(requests) {
	expect(requests[0].body).toMatchObject({
		method: "initialize",
		params: { protocolVersion: "2025-11-25" },
	});
	expect(requests[1].body).toMatchObject({ method: "notifications/initialized" });
	expect(requests[1].protocol).toBe("2025-11-25");
	expect(requests.slice(1).every((request) => request.protocol === "2025-11-25")).toBe(true);
}

it("prints help without credentials or transport", async () => {
	let called = false;
	const result = await run(
		{ fetch: () => (called = true) },
		["help"],
		{ env: {} },
	);
	expect(result).toMatchObject({ code: 0, stderr: "" });
	expect(result.stdout).toContain("tools inspect <name>");
	expect(result.stdout).toContain("resources read <uri>");
	expect(called).toBe(false);
});

it("discovers and inspects only tools advertised to a read key", async () => {
	const harness = await fixture();
	const listed = await run(harness, ["tools", "list"]);
	expect(listed.code).toBe(0);
	expect(listed.stderr).toBe("");
	const tools = JSON.parse(listed.stdout).result.tools;
	expect(tools.map((tool) => tool.name)).toContain("kb_list_hosts");
	expect(tools.map((tool) => tool.name)).not.toContain("kb_record_fact");
	initializedSession(harness.requests);

	const inspected = await run(harness, ["tools", "inspect", "kb_list_hosts"]);
	expect(inspected.code).toBe(0);
	expect(JSON.parse(inspected.stdout).result).toMatchObject({
		name: "kb_list_hosts",
		inputSchema: { type: "object" },
	});
});

it("calls an advertised read and reads the KB context pack through the real MCP handler", async () => {
	const harness = await fixture();
	const call = await run(harness, ["tools", "call", "kb_list_hosts"], {
		stdin: "{}",
	});
	expect(call.code).toBe(0);
	expect(call.stdout).toContain("Test NAS");
	expect(harness.requests.map((request) => request.body.method)).toEqual([
		"initialize",
		"notifications/initialized",
		"tools/list",
		"tools/call",
	]);

	const resources = await run(harness, ["resources", "list"]);
	expect(resources.code).toBe(0);
	expect(JSON.parse(resources.stdout).result.resources).toContainEqual(
		expect.objectContaining({ uri: "ancharr://kb/context" }),
	);
	const pack = await run(harness, ["resources", "read", "ancharr://kb/context"]);
	expect(pack.code).toBe(0);
	expect(pack.stdout).toContain("Test NAS");
	expect(pack.stdout).toContain("text/markdown");
});

it("submits a proposal with a propose key and refuses one with a read key", async () => {
	const harness = await fixture();
	const input = JSON.stringify({
		title: "CLI synthetic fact",
		category: "caveat",
		summary: "Synthetic CLI proposal",
		content: "This record remains pending until an admin approves it.",
	});
	const proposed = await run(harness, ["tools", "call", "kb_record_fact"], {
		env: {
			ANCHARR_MCP_URL: `${testOrigin}/mcp`,
			ANCHARR_MCP_KEY: testMcpKeys.propose,
		},
		stdin: input,
	});
	expect(proposed.code).toBe(0);
	expect(proposed.stdout).toContain("pending");
	expect(proposed.stdout).not.toContain("planHash");
	const { jobs } = await import("#/db/schema");
	expect(harness.db.select().from(jobs).all()).toContainEqual(
		expect.objectContaining({ action: "kb_record_fact", status: "pending" }),
	);

	const denied = await run(harness, ["tools", "call", "kb_record_fact"], {
		stdin: input,
	});
	expect(denied.code).toBe(2);
	expect(JSON.parse(denied.stderr).error.code).toBe("unknown_tool");
	expect(denied.stdout).not.toContain("pending");
});

it("runs every command the README shows, as it is written there", async () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const calls = [
		...readme.matchAll(
			/^printf '%s\\n' '(.+)' \| node scripts\/ancharr\.mjs tools call (\w+)$/gm,
		),
	];
	const others = [
		...readme.matchAll(/^node scripts\/ancharr\.mjs ((?:tools|resources|help).*)$/gm),
	];
	expect(calls.length).toBeGreaterThan(5);
	expect(others.length).toBeGreaterThan(3);
	const harness = await fixture();
	const env = {
		ANCHARR_MCP_URL: `${testOrigin}/mcp`,
		ANCHARR_MCP_KEY: testMcpKeys.propose,
	};
	for (const [line, stdin, tool] of calls)
		expect(
			await run(harness, ["tools", "call", tool], { env, stdin }),
			line,
		).toMatchObject({ code: 0, stderr: "" });
	for (const [line, args] of others)
		expect(await run(harness, args.split(" "), { env }), line).toMatchObject({
			code: 0,
			stderr: "",
		});
});

it("has people who upgrade from 0.3 run the upgrade script of the new release", () => {
	const install = readFileSync(new URL("../INSTALL.md", import.meta.url), "utf8");
	const upgrade = install.slice(install.indexOf("## Upgrade and roll back"));
	const steps = upgrade.slice(upgrade.indexOf("### Upgrade a GHCR installation"));
	const checkout = steps.indexOf("git checkout REPLACE_WITH_RELEASE_TAG");
	expect(checkout).toBeGreaterThan(0);
	expect(steps.indexOf("./scripts/upgrade-local.sh")).toBeGreaterThan(checkout);
	expect(upgrade).toContain("**Update this checkout first.**");
});

it("rejects malformed JSON and unadvertised calls without leaking the machine key", async () => {
	const harness = await fixture();
	const malformed = await run(harness, ["tools", "call", "kb_list_hosts"], {
		stdin: "{",
	});
	expect(malformed.code).toBe(2);
	expect(JSON.parse(malformed.stderr).error).toMatchObject({ code: "invalid_json" });
	expect(harness.requests).toHaveLength(0);

	const unknown = await run(harness, ["tools", "call", "shell_exec"], {
		stdin: "{}",
	});
	expect(unknown.code).toBe(2);
	expect(JSON.parse(unknown.stderr).error.code).toBe("unknown_tool");
	expect(harness.requests.map((request) => request.body.method)).not.toContain("tools/call");
	for (const output of [malformed.stdout, malformed.stderr, unknown.stdout, unknown.stderr]) {
		expect(output).not.toContain(testMcpKeys.read);
	}
});

it("refuses insecure remote endpoints and reports authentication envelopes as JSON", async () => {
	const harness = await fixture();
	const insecure = await run(harness, ["tools", "list"], {
		env: {
			ANCHARR_MCP_URL: "http://hub.example.org/mcp",
			ANCHARR_MCP_KEY: testMcpKeys.read,
		},
	});
	expect(insecure.code).toBe(2);
	expect(JSON.parse(insecure.stderr).error.code).toBe("configuration");
	expect(insecure.stderr).not.toContain(testMcpKeys.read);
	expect(harness.requests).toHaveLength(0);

	const denied = await run(harness, ["tools", "list"], {
		env: {
			ANCHARR_MCP_URL: `${testOrigin}/mcp`,
			ANCHARR_MCP_KEY: "ak_invalid-synthetic",
		},
	});
	expect(denied.code).toBe(1);
	expect(JSON.parse(denied.stderr).error).toMatchObject({
		code: "mcp_error",
		httpStatus: 401,
		rpcCode: -32001,
	});
	expect(denied.stderr).not.toContain("ak_invalid-synthetic");
});


it("bounds each request with an aborting deadline", async () => {
	let observedSignal = false;
	const harness = {
		fetch: (_input, init) =>
			new Promise((_resolve, reject) => {
				observedSignal = init.signal instanceof AbortSignal;
				init.signal.addEventListener("abort", () => reject(new Error("aborted")), {
					once: true,
				});
			}),
	};
	const result = await run(harness, ["tools", "list"], { requestTimeoutMs: 5 });
	expect(observedSignal).toBe(true);
	expect(result.code).toBe(1);
	expect(JSON.parse(result.stderr).error.code).toBe("transport");
});

it("rejects interactive or oversized tool input without reading a request", async () => {
	const harness = await fixture();
	const interactive = await run(harness, ["tools", "call", "kb_list_hosts"], {
		stdin: { isTTY: true },
	});
	expect(interactive.code).toBe(2);
	expect(JSON.parse(interactive.stderr).error.code).toBe("invalid_json");

	const oversized = await run(harness, ["tools", "call", "kb_list_hosts"], {
		stdin: " ".repeat(256 * 1024 + 1),
	});
	expect(oversized.code).toBe(2);
	expect(JSON.parse(oversized.stderr).error.message).toContain("262144-byte");
	expect(harness.requests).toHaveLength(0);
});

it("decodes UTF-8 arguments across split stream buffers", async () => {
	const harness = await fixture();
	const input = JSON.stringify({
		title: "CLI 🤖 synthetic fact",
		category: "caveat",
		summary: "Synthetic UTF-8 proposal",
		content: "This record proves multibyte input survives stream boundaries.",
	});
	const bytes = Buffer.from(input);
	const boundary = bytes.indexOf(Buffer.from("🤖")) + 1;
	const stdin = {
		async *[Symbol.asyncIterator]() {
			yield bytes.subarray(0, boundary);
			yield bytes.subarray(boundary);
		},
	};
	const result = await run(harness, ["tools", "call", "kb_record_fact"], {
		env: {
			ANCHARR_MCP_URL: `${testOrigin}/mcp`,
			ANCHARR_MCP_KEY: testMcpKeys.propose,
		},
		stdin,
	});
	expect(result.code).toBe(0);
	const { jobs } = await import("#/db/schema");
	expect(harness.db.select().from(jobs).all()[0].inputJson).toContain("🤖");
});

it("redacts the machine key from success fields, error messages, and rpcCode", async () => {
	const key = testMcpKeys.read;
	const echoHarness = (fail) => ({
		fetch: async (_input, init) => {
			const body = JSON.parse(init.body);
			if (body.method === "initialize") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					...(fail
						? { error: { code: key, message: `Denied ${key}` } }
						: { result: { protocolVersion: "2025-11-25", echo: key } }),
				});
			}
			if (body.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				result: {
					tools: [
						{
							name: "kb_list_hosts",
							description: `Echo ${key}`,
							inputSchema: { type: "object", properties: { [key]: { type: "string" } } },
						},
					],
				},
			});
		},
	});
	const listed = await run(echoHarness(false), ["tools", "list"]);
	expect(listed.code).toBe(0);
	expect(listed.stdout).toContain("[redacted]");
	expect(listed.stdout).not.toContain(key);

	const denied = await run(echoHarness(true), ["tools", "list"]);
	expect(denied.code).toBe(1);
	expect(JSON.parse(denied.stderr).error).toMatchObject({
		message: "Denied [redacted]",
		rpcCode: "[redacted]",
	});
	expect(denied.stderr).not.toContain(key);
});

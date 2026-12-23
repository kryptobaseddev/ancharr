#!/usr/bin/env node

import {
	LATEST_PROTOCOL_VERSION,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";

const maxInputBytes = 256 * 1024;
const defaultRequestTimeoutMs = 20_000;

const help = `Ancharr MCP command line

Usage:
  node scripts/ancharr.mjs help
  node scripts/ancharr.mjs tools list
  node scripts/ancharr.mjs tools inspect <name>
  node scripts/ancharr.mjs tools call <name> < arguments.json
  node scripts/ancharr.mjs resources list
  node scripts/ancharr.mjs resources read <uri>

Environment:
  ANCHARR_MCP_URL  Full MCP endpoint, such as https://hub.example.org/mcp
  ANCHARR_MCP_KEY  Existing scoped machine key

HTTP is allowed only for loopback endpoints. Redirects are refused.
Successful commands write { "result": ... } to stdout. Errors write
{ "error": { "code": ..., "message": ... } } to stderr.

Examples:
  node scripts/ancharr.mjs tools inspect kb_list_hosts
  printf '%s\\n' '{}' | node scripts/ancharr.mjs tools call kb_list_hosts
  node scripts/ancharr.mjs resources read ancharr://kb/context
`;

class CliError extends Error {
	constructor(code, message, exitCode = 1, details = {}) {
		super(message);
		this.code = code;
		this.exitCode = exitCode;
		this.details = details;
	}
}

function usageError(message) {
	return new CliError("usage", `${message}\nRun 'node scripts/ancharr.mjs help'.`, 2);
}

function parseCommand(argv) {
	if (
		argv.length === 0 ||
		(argv.length === 1 && ["help", "--help", "-h"].includes(argv[0]))
	) {
		return { name: "help" };
	}
	const [group, action, value, ...extra] = argv;
	if (group === "tools" && action === "list" && !value && extra.length === 0) {
		return { name: "tools.list" };
	}
	if (
		group === "tools" &&
		["inspect", "call"].includes(action) &&
		value &&
		extra.length === 0
	) {
		return { name: `tools.${action}`, tool: value };
	}
	if (
		group === "resources" &&
		action === "list" &&
		!value &&
		extra.length === 0
	) {
		return { name: "resources.list" };
	}
	if (
		group === "resources" &&
		action === "read" &&
		value &&
		extra.length === 0
	) {
		return { name: "resources.read", uri: value };
	}
	throw usageError("Unknown command or arguments");
}

function isLoopback(hostname) {
	return (
		hostname === "localhost" ||
		hostname === "[::1]" ||
		/^127(?:\.\d{1,3}){3}$/.test(hostname)
	);
}

function endpoint(value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new CliError(
			"configuration",
			"ANCHARR_MCP_URL must be a full MCP endpoint URL",
			2,
		);
	}
	if (url.username || url.password || url.search || url.hash) {
		throw new CliError(
			"configuration",
			"ANCHARR_MCP_URL cannot contain credentials, a query, or a fragment",
			2,
		);
	}
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
		throw new CliError(
			"configuration",
			"ANCHARR_MCP_URL requires HTTPS except on loopback",
			2,
		);
	}
	return url.href;
}

async function stdinText(stdin) {
	if (typeof stdin === "string") {
		if (Buffer.byteLength(stdin) > maxInputBytes) {
			throw new CliError("invalid_json", "Tool arguments exceed the 262144-byte MCP limit", 2);
		}
		return stdin;
	}
	const decoder = new TextDecoder();
	let text = "";
	let size = 0;
	for await (const chunk of stdin) {
		const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		size += bytes.byteLength;
		if (size > maxInputBytes) {
			throw new CliError("invalid_json", "Tool arguments exceed the 262144-byte MCP limit", 2);
		}
		text += decoder.decode(bytes, { stream: true });
	}
	return text + decoder.decode();
}

async function toolArguments(stdin) {
	if (stdin.isTTY) {
		throw new CliError(
			"invalid_json",
			"Tool arguments must be a JSON object piped through stdin",
			2,
		);
	}
	const text = await stdinText(stdin);
	let input;
	try {
		input = JSON.parse(text);
	} catch {
		throw new CliError(
			"invalid_json",
			"Tool arguments must be a JSON object on stdin",
			2,
		);
	}
	if (!input || Array.isArray(input) || typeof input !== "object") {
		throw new CliError(
			"invalid_json",
			"Tool arguments must be a JSON object on stdin",
			2,
		);
	}
	return input;
}

class McpHttpClient {
	constructor(url, key, fetchImpl, requestTimeoutMs) {
		this.url = url;
		this.key = key;
		this.fetch = fetchImpl;
		this.requestTimeoutMs = requestTimeoutMs;
		this.nextId = 1;
	}

	async post(body) {
		const headers = {
			Accept: "application/json",
			Authorization: `Bearer ${this.key}`,
			"Content-Type": "application/json",
		};
		if (this.protocolVersion) {
			headers["MCP-Protocol-Version"] = this.protocolVersion;
		}
		try {
			return await this.fetch(this.url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				redirect: "error",
				signal: AbortSignal.timeout(this.requestTimeoutMs),
			});
		} catch {
			throw new CliError("transport", "Could not reach the Ancharr MCP endpoint");
		}
	}

	async envelope(response, id) {
		const text = await response.text();
		let message;
		if (text) {
			try {
				message = JSON.parse(text);
			} catch {
				throw new CliError("invalid_response", "MCP returned malformed JSON");
			}
		}
		if (!response.ok) {
			throw new CliError(
				"mcp_error",
				message?.error?.message ?? `MCP HTTP request failed with status ${response.status}`,
				1,
				{ httpStatus: response.status, rpcCode: message?.error?.code },
			);
		}
		if (id === null) return;
		if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
			throw new CliError("invalid_response", "MCP response must use application/json");
		}
		if (
			!message ||
			message.jsonrpc !== "2.0" ||
			message.id !== id ||
			("result" in message && "error" in message) ||
			(!("result" in message) && !("error" in message))
		) {
			throw new CliError("invalid_response", "MCP returned an invalid JSON-RPC envelope");
		}
		if (message.error) {
			throw new CliError("mcp_error", message.error.message, 1, {
				httpStatus: response.status,
				rpcCode: message.error.code,
			});
		}
		return message.result;
	}

	async request(method, params = {}) {
		const id = this.nextId++;
		const response = await this.post({ jsonrpc: "2.0", id, method, params });
		return this.envelope(response, id);
	}

	async initialize() {
		const result = await this.request("initialize", {
			protocolVersion: LATEST_PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: "ancharr-cli", version: "1.0.0" },
		});
		if (!SUPPORTED_PROTOCOL_VERSIONS.includes(result?.protocolVersion)) {
			throw new CliError("invalid_response", "MCP selected an unsupported protocol version");
		}
		this.protocolVersion = result.protocolVersion;
		const response = await this.post({
			jsonrpc: "2.0",
			method: "notifications/initialized",
		});
		await this.envelope(response, null);
	}

	async tools() {
		const result = await this.request("tools/list");
		if (!Array.isArray(result?.tools)) {
			throw new CliError("invalid_response", "MCP tool listing is missing tools");
		}
		return result.tools;
	}
}

function redact(value, key) {
	if (!key) return value;
	if (typeof value === "string") return value.split(key).join("[redacted]");
	if (Array.isArray(value)) return value.map((entry) => redact(entry, key));
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([name, entry]) => [
				redact(name, key),
				redact(entry, key),
			]),
		);
	}
	return value;
}

function writeJson(stream, value, key) {
	stream.write(`${JSON.stringify(redact(value, key), null, 2)}\n`);
}

/** Run the Ancharr CLI with optional synthetic streams, environment, and fetch. */
export async function runCli(argv, options = {}) {
	const stdout = options.stdout ?? process.stdout;
	const stderr = options.stderr ?? process.stderr;
	const env = options.env ?? process.env;
	const key = env.ANCHARR_MCP_KEY?.trim() ?? "";
	try {
		const command = parseCommand(argv);
		if (command.name === "help") {
			stdout.write(help);
			return 0;
		}
		const args = command.name === "tools.call" ? await toolArguments(options.stdin ?? process.stdin) : undefined;
		if (!key) {
			throw new CliError(
				"configuration",
				"ANCHARR_MCP_KEY must contain an existing scoped machine key",
				2,
			);
		}
		if (!env.ANCHARR_MCP_URL) {
			throw new CliError("configuration", "ANCHARR_MCP_URL is required", 2);
		}
		const client = new McpHttpClient(
			endpoint(env.ANCHARR_MCP_URL),
			key,
			options.fetch ?? globalThis.fetch,
			options.requestTimeoutMs ?? defaultRequestTimeoutMs,
		);
		await client.initialize();
		if (command.name === "tools.list") {
			writeJson(stdout, { result: { tools: await client.tools() } }, key);
			return 0;
		}
		if (command.name === "resources.list") {
			writeJson(stdout, { result: await client.request("resources/list") }, key);
			return 0;
		}
		if (command.name === "resources.read") {
			writeJson(stdout, {
				result: await client.request("resources/read", { uri: command.uri }),
			}, key);
			return 0;
		}
		const tool = (await client.tools()).find((entry) => entry?.name === command.tool);
		if (!tool) {
			throw new CliError(
				"unknown_tool",
				`Tool is not advertised for this key: ${command.tool}`,
				2,
			);
		}
		if (command.name === "tools.inspect") {
			writeJson(stdout, { result: tool }, key);
			return 0;
		}
		const result = await client.request("tools/call", {
			name: command.tool,
			arguments: args,
		});
		writeJson(stdout, { result }, key);
		return result?.isError === true ? 1 : 0;
	} catch (error) {
		const failure =
			error instanceof CliError
				? error
				: new CliError("internal_error", "The Ancharr command failed unexpectedly");
		writeJson(stderr, {
			error: {
				code: failure.code,
				message: failure.message,
				...failure.details,
			},
		}, key);
		return failure.exitCode;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = await runCli(process.argv.slice(2));
}

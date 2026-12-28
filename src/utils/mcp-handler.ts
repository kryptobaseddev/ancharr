import { createHash, timingSafeEqual } from "node:crypto";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	isJSONRPCNotification,
	isJSONRPCRequest,
	type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import { runInOrganization } from "#/db";
import { auditAction } from "#/lib/actions/journal.server";
import type { AgentKeyScope } from "#/lib/agent-keys.server";
import { readJson } from "#/lib/json.server";
import {
	agentActions,
	agentGuidance,
	invokeAction,
	invokeTool,
} from "#/lib/mcp/tools";
import { ANCHARR_VERSION } from "#/lib/version";

const noStore = { "Cache-Control": "no-store" };

/** Authenticated MCP caller identity and allowed capability boundary. */
export interface McpPrincipal {
	kind: "api-key";
	scope: AgentKeyScope;
	keyId: string;
	/** Everything the caller does happens in this organization. */
	organizationId: string;
}

function errorResponse(status: number, code: number, message: string) {
	return Response.json(
		{ jsonrpc: "2.0", id: null, error: { code, message } },
		{ status, headers: noStore },
	);
}

function unauthorizedResponse(): Response {
	const denied = errorResponse(401, -32001, "MCP token required");
	denied.headers.set("WWW-Authenticate", 'Bearer realm="ancharr-mcp"');
	return denied;
}

function digest(value: string): Buffer {
	return createHash("sha256").update(value).digest();
}

function extractMcpCredential(request: Request): string | null {
	const authHeader = request.headers.get("Authorization")?.trim();
	const apiKeyHeader = request.headers.get("x-api-key")?.trim();
	const bearer = authHeader
		? (/^Bearer +(\S+)$/i.exec(authHeader)?.[1] ?? null)
		: null;
	if (authHeader && !bearer) return null;
	if (apiKeyHeader && /\s/.test(apiKeyHeader)) return null;
	if (bearer && apiKeyHeader && bearer !== apiKeyHeader) return null;
	return bearer ?? apiKeyHeader ?? null;
}

/** Authenticate an MCP request only with a scoped, revocable Better Auth API key. */
export async function authenticateMcpRequest(
	request: Request,
): Promise<{ principal: McpPrincipal } | { denied: Response }> {
	const token = extractMcpCredential(request);
	if (!token) return { denied: unauthorizedResponse() };

	const ownerToken = process.env.ANCHARR_OWNER_TOKEN?.trim();
	if (ownerToken && timingSafeEqual(digest(token), digest(ownerToken))) {
		return { denied: unauthorizedResponse() };
	}

	const { verifyAgentApiKey } = await import("#/lib/agent-keys.server");
	const verified = await verifyAgentApiKey(token);
	if (!verified.ok) {
		if (verified.rateLimited) {
			return {
				denied: errorResponse(429, -32002, "MCP rate limit exceeded"),
			};
		}
		return { denied: unauthorizedResponse() };
	}
	if (
		!verified.keyId?.trim() ||
		(verified.scope !== "read" && verified.scope !== "propose")
	)
		return { denied: unauthorizedResponse() };
	return {
		principal: {
			kind: "api-key",
			scope: verified.scope,
			keyId: verified.keyId,
			organizationId: verified.organizationId,
		},
	};
}

/** Missing, shared, expired or revoked credentials disable MCP access. */
export async function verifyMcpBearerAuth(
	request: Request,
): Promise<Response | null> {
	const result = await authenticateMcpRequest(request);
	return "denied" in result ? result.denied : null;
}

function createAncharrMcpServer(principal: McpPrincipal) {
	const server = new McpServer(
		{ name: "ancharr", version: ANCHARR_VERSION },
		{
			instructions: agentGuidance,
		},
	);
	for (const resource of ["context", "hosts", "services", "facts"]) {
		const markdown = resource === "context";
		const mimeType = markdown ? "text/markdown" : "application/json";
		server.registerResource(
			"kb-" + resource,
			"ancharr://kb/" + resource,
			{ title: "Ancharr KB " + resource, mimeType },
			async (uri) => {
				const { result } = await invokeAction(
					markdown ? "kb_get_context_pack" : "kb_list_" + resource,
					{},
					"mcp",
					principal.keyId,
				);
				const text =
					markdown &&
					result &&
					typeof result === "object" &&
					"markdown" in result
						? String(result.markdown)
						: JSON.stringify(result);
				return { contents: [{ uri: uri.href, mimeType, text }] };
			},
		);
	}
	const allowedActions = agentActions.filter(
		(action) => action.risk === "read" || principal.scope === "propose",
	);
	for (const action of allowedActions) {
		server.registerTool(
			action.name,
			{
				description: action.description,
				inputSchema: action.input,
				annotations: {
					readOnlyHint: action.risk === "read",
					destructiveHint: false,
					openWorldHint: false,
				},
			},
			async (args) => {
				const result = await invokeTool(action, args, "mcp", principal.keyId);
				const text =
					action.name === "kb_get_context_pack" &&
					result &&
					typeof result === "object" &&
					"markdown" in result
						? String(result.markdown)
						: JSON.stringify(result);
				return { content: [{ type: "text", text }] };
			},
		);
	}
	return server;
}

/** Stateless JSON-RPC. Resolve only the response matching this request's ID. */
export async function handleMcpRequest(
	request: Request,
	server?: McpServer,
): Promise<Response> {
	const authResult = await authenticateMcpRequest(request);
	if ("denied" in authResult) return authResult.denied;
	const { principal } = authResult;
	return runInOrganization(principal.organizationId, () =>
		respond(request, principal, server),
	);
}

async function respond(
	request: Request,
	principal: McpPrincipal,
	server?: McpServer,
): Promise<Response> {
	const [client, transport] = InMemoryTransport.createLinkedPair();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const rpc = await readJson(request, 256 * 1024);
		if (!isJSONRPCRequest(rpc) && !isJSONRPCNotification(rpc))
			return errorResponse(400, -32600, "Invalid request");
		if (rpc.method === "tools/call") {
			const params = rpc.params as Record<string, unknown> | undefined;
			const toolName = typeof params?.name === "string" ? params.name : null;
			const action = toolName
				? agentActions.find((entry) => entry.name === toolName)
				: undefined;
			if (action && action.risk === "write" && principal.scope !== "propose") {
				auditAction("mcp", action.name, "denied", principal.keyId);
				return Response.json(
					{
						jsonrpc: "2.0",
						id: "id" in rpc ? rpc.id : null,
						error: {
							code: -32003,
							message: "MCP key is read-only; proposal scope required",
						},
					},
					{ status: 403, headers: noStore },
				);
			}
		}
		await (server ?? createAncharrMcpServer(principal)).connect(transport);
		await client.start();
		if (!("id" in rpc)) {
			await client.send(rpc);
			return new Response(null, { status: 202, headers: noStore });
		}
		const response = new Promise<JSONRPCMessage>((resolve, reject) => {
			client.onmessage = (message) => {
				if (
					"id" in message &&
					message.id === rpc.id &&
					("result" in message || "error" in message)
				)
					resolve(message);
			};
			timer = setTimeout(() => reject(new Error("MCP timeout")), 15_000);
		});
		await client.send(rpc);
		return Response.json(await response, { headers: noStore });
	} catch (error) {
		if (error instanceof Response)
			return errorResponse(error.status, -32700, "Invalid request body");
		return errorResponse(500, -32603, "MCP request failed");
	} finally {
		clearTimeout(timer);
		await client.close();
	}
}

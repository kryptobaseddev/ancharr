import { createHash, timingSafeEqual } from "node:crypto";
import {
	createMcpHandler,
	InMemoryTransport,
	isJSONRPCNotification,
	isJSONRPCRequest,
	isLegacyRequest,
	type JSONRPCMessage,
	McpServer,
} from "@modelcontextprotocol/server";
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
	kind: "api-key" | "oauth";
	scope: AgentKeyScope;
	/** The machine key's id, or the connection of an application that signed in with OAuth. */
	keyId: string;
	/** For OAuth: how to answer a call that needs more scope. */
	stepUp?: string;
	/** Everything the caller does happens in this organization. */
	organizationId: string;
}

function errorResponse(status: number, code: number, message: string) {
	return Response.json(
		{ jsonrpc: "2.0", id: null, error: { code, message } },
		{ status, headers: noStore },
	);
}

const oauthEnabled = () => process.env.ANCHARR_OAUTH_PROVIDER_AUTH === "true";

async function unauthorizedResponse(challenge?: string): Promise<Response> {
	const denied = errorResponse(401, -32001, "MCP token required");
	denied.headers.set(
		"WWW-Authenticate",
		challenge ??
			(oauthEnabled()
				? (await import("#/lib/oauth-resource.server")).mcpChallenge
				: 'Bearer realm="ancharr-mcp"'),
	);
	return denied;
}

/** A DPoP or signed bearer token. Machine keys contain no dots, so the two never mix. */
function presentsOAuthToken(request: Request): boolean {
	return (
		!request.headers.has("x-api-key") &&
		/^(DPoP +\S+|Bearer +[\w-]+\.[\w-]+\.[\w-]+)$/i.test(
			request.headers.get("Authorization")?.trim() ?? "",
		)
	);
}

async function authenticateOAuth(
	request: Request,
): Promise<{ principal: McpPrincipal } | { denied: Response }> {
	const { authenticateMcpOAuth } = await import("#/lib/oauth-resource.server");
	const result = await authenticateMcpOAuth(request);
	if ("caller" in result) {
		const { issuer, ...caller } = result.caller;
		return { principal: { kind: "oauth", keyId: issuer, ...caller } };
	}
	if (result.status === 429)
		return { denied: errorResponse(429, -32002, "MCP rate limit exceeded") };
	if (result.status === 401)
		return { denied: await unauthorizedResponse(result.challenge) };
	const denied = errorResponse(403, -32003, "MCP read scope required");
	denied.headers.set("WWW-Authenticate", result.challenge);
	return { denied };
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

/**
 * Authenticate an MCP request with a scoped, revocable Better Auth API key or, once the owner has
 * turned the OAuth provider on, an access token issued for this MCP server.
 */
export async function authenticateMcpRequest(
	request: Request,
): Promise<{ principal: McpPrincipal } | { denied: Response }> {
	if (oauthEnabled() && presentsOAuthToken(request))
		return authenticateOAuth(request);
	const token = extractMcpCredential(request);
	if (!token) return { denied: await unauthorizedResponse() };

	const ownerToken = process.env.ANCHARR_OWNER_TOKEN?.trim();
	if (ownerToken && timingSafeEqual(digest(token), digest(ownerToken))) {
		return { denied: await unauthorizedResponse() };
	}

	const { verifyAgentApiKey } = await import("#/lib/agent-keys.server");
	const verified = await verifyAgentApiKey(token);
	if (!verified.ok) {
		if (verified.rateLimited) {
			return {
				denied: errorResponse(429, -32002, "MCP rate limit exceeded"),
			};
		}
		return { denied: await unauthorizedResponse() };
	}
	if (
		!verified.keyId?.trim() ||
		(verified.scope !== "read" && verified.scope !== "propose")
	)
		return { denied: await unauthorizedResponse() };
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
export async function handleMcpRequest(request: Request): Promise<Response> {
	const authResult = await authenticateMcpRequest(request);
	if ("denied" in authResult) return authResult.denied;
	const { principal } = authResult;
	return runInOrganization(principal.organizationId, () =>
		respond(request, principal),
	);
}

async function respond(
	request: Request,
	principal: McpPrincipal,
): Promise<Response> {
	const [client, transport] = InMemoryTransport.createLinkedPair();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("MCP timeout")), 15_000);
	});
	timeout.catch(() => undefined);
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
					{
						status: 403,
						headers: {
							...noStore,
							...(principal.stepUp && {
								"WWW-Authenticate": principal.stepUp,
							}),
						},
					},
				);
			}
		}
		// Clients of the 2026-07-28 revision describe themselves in every request.
		if (!(await isLegacyRequest(request, rpc))) {
			const modern = createMcpHandler(() => createAncharrMcpServer(principal), {
				legacy: "reject",
				responseMode: "json",
				// The handler lives for one request, so its start-up advice would fill the log.
				logger: {},
				// Nothing here announces changes, so no stream is ever held open.
				maxSubscriptions: 0,
			});
			try {
				const answer = await Promise.race([
					modern.fetch(
						new Request(request.url, {
							method: "POST",
							headers: request.headers,
						}),
						{ parsedBody: rpc },
					),
					timeout,
				]);
				answer.headers.set("Cache-Control", "no-store");
				return answer;
			} finally {
				await modern.close();
			}
		}
		await createAncharrMcpServer(principal).connect(transport);
		await client.start();
		if (!("id" in rpc)) {
			await client.send(rpc);
			return new Response(null, { status: 202, headers: noStore });
		}
		const response = new Promise<JSONRPCMessage>((resolve) => {
			client.onmessage = (message) => {
				if (
					"id" in message &&
					message.id === rpc.id &&
					("result" in message || "error" in message)
				)
					resolve(message);
			};
		});
		await client.send(rpc);
		return Response.json(await Promise.race([response, timeout]), {
			headers: noStore,
		});
	} catch (error) {
		if (error instanceof Response)
			return errorResponse(error.status, -32700, "Invalid request body");
		return errorResponse(500, -32603, "MCP request failed");
	} finally {
		clearTimeout(timer);
		await client.close();
	}
}

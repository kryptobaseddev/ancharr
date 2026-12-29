import { createResourceServerChallenge } from "@better-auth/oauth-provider";
import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { APIError } from "better-auth/api";
import {
	createDpopReplayStore,
	DPOP_SIGNING_ALGORITHMS,
} from "better-auth/oauth2";
import { controlSqlite as sqlite } from "#/db";
import {
	auth,
	authOrigin,
	authReady,
	oauthProviderConfig,
} from "#/lib/better-auth.server";
import {
	isOAuthTokenActive,
	type OAuthAccessTokenClaims,
	readMcpGrant,
} from "#/lib/oauth-grants.server";
import {
	ancharrMcpResource,
	ancharrMcpResourceMetadata,
	ancharrReadResource,
	ancharrReadResourceMetadata,
	mcpProposeScope,
	mcpReadScope,
} from "#/lib/oauth-provider-policy.server";
import { accountAccess } from "#/lib/organization.server";
import { createLimiter } from "#/lib/rate-limit.server";

type ProtectedResource = {
	identifier: string;
	/** Without this scope a token opens nothing here. */
	requiredScope: string;
	scopes: string[];
};
const statusResource: ProtectedResource = {
	identifier: ancharrReadResource(authOrigin),
	requiredScope: "ancharr:read",
	scopes: ["ancharr:read"],
};
const mcpResource: ProtectedResource = {
	identifier: ancharrMcpResource(authOrigin),
	requiredScope: mcpReadScope,
	scopes: [mcpReadScope, mcpProposeScope],
};
const issuer = `${authOrigin}/api/auth`;
const noStore = { "Cache-Control": "no-store" };

function errorResponse(
	error: Pick<APIError, "statusCode" | "headers" | "body">,
): Response {
	const headers = new Headers(error.headers);
	headers.set("Cache-Control", "no-store");
	return Response.json(error.body ?? { error: "invalid_token" }, {
		status: error.statusCode,
		headers,
	});
}

function challenge(
	error: unknown,
	request: Request,
	{ identifier, requiredScope }: ProtectedResource,
) {
	return createResourceServerChallenge(error, identifier, {
		request,
		challengeScopes: [requiredScope],
		dpopSigningAlgorithms: DPOP_SIGNING_ALGORITHMS,
	});
}

function invalidToken(request: Request, resource: ProtectedResource): Response {
	const error = challenge(
		new APIError("UNAUTHORIZED", {
			error: "invalid_token",
			error_description: "Invalid access token",
		}),
		request,
		resource,
	);
	return error
		? errorResponse(error)
		: Response.json(
				{ error: "invalid_token" },
				{ status: 401, headers: noStore },
			);
}

async function metadataResponse(
	request: Request,
	{ identifier, scopes }: ProtectedResource,
): Promise<Response> {
	if (!oauthProviderConfig.enabled)
		return Response.json({ error: "Not found" }, { status: 404 });
	if (request.method !== "GET" && request.method !== "HEAD")
		return Response.json(
			{ error: "Method not allowed" },
			{ status: 405, headers: noStore },
		);
	await authReady;
	const metadata = await oauthProviderResourceClient(auth)
		.getActions()
		.getProtectedResourceMetadata({
			resource: identifier,
			authorization_servers: [issuer],
			scopes_supported: scopes,
			bearer_methods_supported: ["header"],
		});
	if (request.method === "HEAD")
		return new Response(null, {
			status: 200,
			headers: {
				...noStore,
				"Content-Type": "application/json",
			},
		});
	return Response.json(metadata, { headers: noStore });
}

/** RFC 9728 metadata for the read-only status resource. */
export const handleOAuthResourceMetadata = (request: Request) =>
	metadataResponse(request, statusResource);

/** RFC 9728 metadata for the MCP server. */
export const handleMcpResourceMetadata = (request: Request) =>
	metadataResponse(request, mcpResource);

/** Verify audience, scope and DPoP, then recheck every live revocation boundary. */
async function verifyOAuthResourceRequest(
	request: Request,
	resource: ProtectedResource,
): Promise<Response | (OAuthAccessTokenClaims & { scope?: unknown })> {
	const context = await auth.$context;
	const incoming = new URL(request.url);
	const publicUrl = new URL(
		`${incoming.pathname}${incoming.search}`,
		authOrigin,
	);
	const verificationRequest = new Request(publicUrl, {
		method: request.method,
		headers: request.headers,
	});
	try {
		const claims = await oauthProviderResourceClient(auth)
			.getActions()
			.verifyAccessTokenRequest(verificationRequest, {
				verifyOptions: {
					issuer,
					audience: resource.identifier,
					typ: "at+jwt",
					requiredClaims: ["azp"],
				},
				requiredScopes: [resource.requiredScope],
				dpop: {
					proofMaxAgeSeconds: 60,
					replayStore: createDpopReplayStore(context),
				},
			});
		if (
			!isOAuthTokenActive(
				sqlite,
				claims,
				resource.identifier,
				undefined,
				resource.requiredScope,
			)
		)
			return invalidToken(request, resource);
		return claims;
	} catch (error) {
		if (
			error &&
			typeof error === "object" &&
			"statusCode" in error &&
			typeof error.statusCode === "number" &&
			"headers" in error
		)
			// The plugin names no scope when it refuses a token; a client then asks for all of them.
			return errorResponse(
				(error.statusCode === 401 && challenge(error, request, resource)) ||
					(error as Pick<APIError, "statusCode" | "headers" | "body">),
			);
		throw error;
	}
}

/** A deliberately narrow resource proving delegated reads never enter owner routes. */
export async function handleOAuthReadOnlyResource(
	request: Request,
): Promise<Response> {
	if (!oauthProviderConfig.enabled)
		return Response.json({ error: "Not found" }, { status: 404 });
	if (request.method !== "GET")
		return Response.json(
			{ error: "Method not allowed" },
			{ status: 405, headers: noStore },
		);
	await authReady;
	const verified = await verifyOAuthResourceRequest(request, statusResource);
	if (verified instanceof Response) return verified;
	return Response.json(
		{
			service: "Ancharr",
			access: "read-only",
			resource: statusResource.identifier,
			resource_metadata: ancharrReadResourceMetadata(authOrigin),
			owner_approval: false,
		},
		{ headers: noStore },
	);
}

/** Tells an MCP client without a usable token where to get one, and the least it should ask for. */
export const mcpChallenge = `Bearer realm="ancharr-mcp", resource_metadata="${ancharrMcpResourceMetadata(authOrigin)}", scope="${mcpReadScope}"`;

// The same allowance as a machine key.
const mcpLimiter = createLimiter(
	{ max: 120, windowMs: 60_000 },
	Date.now,
	"mcp-oauth",
);

/** An application acting at the MCP server for a person who allowed it. */
export type OAuthMcpCaller = {
	issuer: string;
	scope: "read" | "propose";
	organizationId: string;
	/** Answers a call that needs the propose scope this token lacks. */
	stepUp: string;
};

/**
 * Accept an access token issued for the MCP server alone. Like a machine key, it works only while
 * the person who allowed it still manages the organization they allowed it for.
 */
export async function authenticateMcpOAuth(
	request: Request,
): Promise<
	| { caller: OAuthMcpCaller }
	| { status: 401 | 403; challenge: string }
	| { status: 429 }
> {
	await authReady;
	const verified = await verifyOAuthResourceRequest(request, mcpResource);
	const refused = (response: Response) => ({
		status: response.status === 403 ? (403 as const) : (401 as const),
		challenge: response.headers.get("WWW-Authenticate") ?? mcpChallenge,
	});
	if (verified instanceof Response) return refused(verified);
	const grant = readMcpGrant(sqlite, verified);
	if (!grant || !accountAccess(grant.userId, grant.organizationId)?.canManage)
		return refused(invalidToken(request, mcpResource));
	if (mcpLimiter(grant.issuer)) return { status: 429 };
	const scopes =
		typeof verified.scope === "string" ? verified.scope.split(" ") : [];
	const scheme = /^DPoP /i.test(request.headers.get("Authorization") ?? "")
		? "DPoP"
		: "Bearer";
	return {
		caller: {
			issuer: grant.issuer,
			scope: scopes.includes(mcpProposeScope) ? "propose" : "read",
			organizationId: grant.organizationId,
			stepUp: `${scheme} error="insufficient_scope", scope="${mcpReadScope} ${mcpProposeScope}", resource_metadata="${ancharrMcpResourceMetadata(authOrigin)}"`,
		},
	};
}

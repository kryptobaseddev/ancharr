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
import { isOAuthTokenActive } from "#/lib/oauth-grants.server";
import {
	ancharrReadResource,
	ancharrReadResourceMetadata,
} from "#/lib/oauth-provider-policy.server";

const resource = ancharrReadResource(authOrigin);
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

function invalidToken(request: Request): Response {
	const error = createResourceServerChallenge(
		new APIError("UNAUTHORIZED", {
			error: "invalid_token",
			error_description: "Invalid access token",
		}),
		resource,
		{
			request,
			challengeScopes: ["ancharr:read"],
			dpopSigningAlgorithms: DPOP_SIGNING_ALGORITHMS,
		},
	);
	return error
		? errorResponse(error)
		: Response.json(
				{ error: "invalid_token" },
				{ status: 401, headers: noStore },
			);
}

/** RFC 9728 metadata for the one read-only resource exposed by Ancharr. */
export async function handleOAuthResourceMetadata(
	request: Request,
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
			resource,
			authorization_servers: [issuer],
			scopes_supported: ["ancharr:read"],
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

/** Verify audience, scope and DPoP, then recheck every live revocation boundary. */
export async function verifyOAuthResourceRequest(
	request: Request,
): Promise<Response | null> {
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
					audience: resource,
					typ: "at+jwt",
					requiredClaims: ["azp"],
				},
				requiredScopes: ["ancharr:read"],
				dpop: {
					proofMaxAgeSeconds: 60,
					replayStore: createDpopReplayStore(context),
				},
			});
		if (!isOAuthTokenActive(sqlite, claims, resource))
			return invalidToken(request);
		return null;
	} catch (error) {
		if (
			error &&
			typeof error === "object" &&
			"statusCode" in error &&
			typeof error.statusCode === "number" &&
			"headers" in error
		)
			return errorResponse(
				error as Pick<APIError, "statusCode" | "headers" | "body">,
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
	const refused = await verifyOAuthResourceRequest(request);
	if (refused) return refused;
	return Response.json(
		{
			service: "Ancharr",
			access: "read-only",
			resource,
			resource_metadata: ancharrReadResourceMetadata(authOrigin),
			owner_approval: false,
		},
		{ headers: noStore },
	);
}

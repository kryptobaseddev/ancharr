import { getRequestIP, setResponseHeader } from "@tanstack/react-start/server";
import { auth, authReady } from "#/lib/better-auth.server";
import { guardAuthRequest } from "#/lib/rate-limit.server";
import { isTrustedProxy } from "#/lib/trusted-proxy.server";

/**
 * Creating the router already put the page policy on the server event, where it replaces the
 * response's own. A page with its own policy, such as OAuth consent, passes through here to keep it.
 */
export function keepResponsePolicy(response: Response): Response {
	const policy = response.headers.get("Content-Security-Policy");
	if (policy) setResponseHeader("Content-Security-Policy", policy);
	return response;
}

/** Answers one browser or client request to Better Auth, with Ancharr's limits applied. */
export async function handleAuthRequest(request: Request): Promise<Response> {
	await authReady;
	// The socket peer; forwarded addresses are read only from a trusted proxy.
	return keepResponsePolicy(
		await guardAuthRequest(
			request,
			getRequestIP(),
			(forwarded) => auth.handler(forwarded),
			undefined,
			isTrustedProxy,
		),
	);
}

import { createFileRoute } from "@tanstack/react-router";
import { getRequestIP } from "@tanstack/react-start/server";
import { auth, authReady } from "#/lib/better-auth.server";
import { guardAuthRequest } from "#/lib/rate-limit.server";
import { isTrustedProxy } from "#/lib/trusted-proxy.server";

async function handle({ request }: { request: Request }): Promise<Response> {
	await authReady;
	// The socket peer; forwarded addresses are read only from a trusted proxy.
	return guardAuthRequest(
		request,
		getRequestIP(),
		(forwarded) => auth.handler(forwarded),
		undefined,
		isTrustedProxy,
	);
}

export const Route = createFileRoute("/api/auth/$")({
	server: { handlers: { GET: handle, POST: handle } },
});

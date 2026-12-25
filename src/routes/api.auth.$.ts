import { createFileRoute } from "@tanstack/react-router";
import { getRequestIP } from "@tanstack/react-start/server";
import { sqlite } from "#/db";
import { auth, authReady } from "#/lib/better-auth.server";
import { noteUntrustedProxy } from "#/lib/kb/akb/notices.server";
import { guardAuthRequest } from "#/lib/rate-limit.server";

async function handle({ request }: { request: Request }): Promise<Response> {
	await authReady;
	// The socket peer; forwarded addresses are read only from a trusted proxy.
	return guardAuthRequest(
		request,
		getRequestIP(),
		(forwarded) => auth.handler(forwarded),
		(peer) => noteUntrustedProxy(sqlite, peer),
	);
}

export const Route = createFileRoute("/api/auth/$")({
	server: { handlers: { GET: handle, POST: handle } },
});

import { createFileRoute } from "@tanstack/react-router";
import { auth, authReady } from "#/lib/better-auth.server";
import { limitAuthRequest } from "#/lib/rate-limit.server";

async function handle({ request }: { request: Request }): Promise<Response> {
	await authReady;
	return limitAuthRequest(request) ?? auth.handler(request);
}

export const Route = createFileRoute("/api/auth/$")({
	server: { handlers: { GET: handle, POST: handle } },
});

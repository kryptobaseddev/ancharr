import { createFileRoute } from "@tanstack/react-router";
import { handleAuthRequest } from "#/lib/auth-request.server";

const handle = ({ request }: { request: Request }) =>
	handleAuthRequest(request);

export const Route = createFileRoute("/api/auth/$")({
	server: { handlers: { GET: handle, HEAD: handle, POST: handle } },
});

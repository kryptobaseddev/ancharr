import { createFileRoute } from "@tanstack/react-router";

import { handleMcpRequest, verifyMcpBearerAuth } from "#/utils/mcp-handler";

/** Every request stands alone: there is no session to stream from or to end. */
const notAllowed = async ({ request }: { request: Request }) =>
	(await verifyMcpBearerAuth(request)) ??
	new Response(null, {
		status: 405,
		headers: { Allow: "POST", "Cache-Control": "no-store" },
	});

export const Route = createFileRoute("/mcp")({
	server: {
		handlers: {
			POST: ({ request }) => handleMcpRequest(request),
			GET: notAllowed,
			DELETE: notAllowed,
		},
	},
});

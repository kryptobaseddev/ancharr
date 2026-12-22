import { createFileRoute } from "@tanstack/react-router";

import { handleKbRequest } from "#/lib/kb/http.server";

export const Route = createFileRoute("/api/kb")({
	server: {
		handlers: {
			GET: ({ request }) => handleKbRequest(request),
			POST: ({ request }) => handleKbRequest(request),
		},
	},
});

import { createFileRoute } from "@tanstack/react-router";
import { handleActionRequest } from "#/lib/actions/http.server";

export const Route = createFileRoute("/api/actions")({
	server: {
		handlers: {
			GET: ({ request }) => handleActionRequest(request),
			POST: ({ request }) => handleActionRequest(request),
		},
	},
});

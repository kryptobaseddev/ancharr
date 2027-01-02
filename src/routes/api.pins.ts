import { createFileRoute } from "@tanstack/react-router";
import { handlePinRequest } from "#/lib/pins/http.server";

export const Route = createFileRoute("/api/pins")({
	server: {
		handlers: {
			GET: ({ request }) => handlePinRequest(request),
			POST: ({ request }) => handlePinRequest(request),
		},
	},
});

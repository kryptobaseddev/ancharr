import { createFileRoute } from "@tanstack/react-router";
import { handleRoutinesRequest } from "#/lib/routines/http.server";

export const Route = createFileRoute("/api/routines")({
	server: {
		handlers: {
			GET: ({ request }) => handleRoutinesRequest(request),
			POST: ({ request }) => handleRoutinesRequest(request),
		},
	},
});

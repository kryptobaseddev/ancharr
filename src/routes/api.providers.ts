import { createFileRoute } from "@tanstack/react-router";
import { handleProvidersRequest } from "#/lib/adapters/registry.server";

export const Route = createFileRoute("/api/providers")({
	server: {
		handlers: {
			GET: ({ request }) => handleProvidersRequest(request),
			POST: ({ request }) => handleProvidersRequest(request),
		},
	},
});

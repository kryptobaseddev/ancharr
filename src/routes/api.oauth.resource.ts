import { createFileRoute } from "@tanstack/react-router";
import { handleOAuthReadOnlyResource } from "#/lib/oauth-resource.server";

export const Route = createFileRoute("/api/oauth/resource")({
	server: {
		handlers: {
			GET: ({ request }) => handleOAuthReadOnlyResource(request),
		},
	},
});

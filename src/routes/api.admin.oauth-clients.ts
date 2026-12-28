import { createFileRoute } from "@tanstack/react-router";
import { handleOAuthClients } from "#/lib/oauth-provider-admin.server";

export const Route = createFileRoute("/api/admin/oauth-clients")({
	server: {
		handlers: {
			GET: ({ request }) => handleOAuthClients(request),
			POST: ({ request }) => handleOAuthClients(request),
			PATCH: ({ request }) => handleOAuthClients(request),
			DELETE: ({ request }) => handleOAuthClients(request),
		},
	},
});

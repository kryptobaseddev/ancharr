import { createFileRoute } from "@tanstack/react-router";
import { handleAdminOAuthRequest } from "#/lib/admin-oauth.server";

export const Route = createFileRoute("/api/admin/oauth")({
	server: {
		handlers: {
			GET: ({ request }) => handleAdminOAuthRequest(request),
			POST: ({ request }) => handleAdminOAuthRequest(request),
		},
	},
});

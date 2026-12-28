import { createFileRoute } from "@tanstack/react-router";
import { handleOAuthConsents } from "#/lib/oauth-consents.server";

export const Route = createFileRoute("/api/account/oauth-consents")({
	server: {
		handlers: {
			GET: ({ request }) => handleOAuthConsents(request),
			DELETE: ({ request }) => handleOAuthConsents(request),
		},
	},
});

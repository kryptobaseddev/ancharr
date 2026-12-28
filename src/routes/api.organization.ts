import { createFileRoute } from "@tanstack/react-router";
import { handleOrganizationRequest } from "#/lib/organization-request.server";

export const Route = createFileRoute("/api/organization")({
	server: {
		handlers: {
			GET: ({ request }) => handleOrganizationRequest(request),
		},
	},
});

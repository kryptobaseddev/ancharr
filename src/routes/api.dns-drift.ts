import { createFileRoute } from "@tanstack/react-router";
import { handleDnsDriftRequest } from "#/lib/dns-drift.server";

export const Route = createFileRoute("/api/dns-drift")({
	server: {
		handlers: {
			POST: ({ request }) => handleDnsDriftRequest(request),
		},
	},
});

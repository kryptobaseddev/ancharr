import { createFileRoute } from "@tanstack/react-router";
import { handleAgentKeysRequest } from "#/lib/agent-keys.server";

export const Route = createFileRoute("/api/agent-keys")({
	server: {
		handlers: {
			GET: ({ request }) => handleAgentKeysRequest(request),
			POST: ({ request }) => handleAgentKeysRequest(request),
			DELETE: ({ request }) => handleAgentKeysRequest(request),
		},
	},
});

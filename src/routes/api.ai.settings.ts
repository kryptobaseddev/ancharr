import { createFileRoute } from "@tanstack/react-router";
import { handleAISettings } from "#/lib/ai/settings.server";

export const Route = createFileRoute("/api/ai/settings")({
	server: {
		handlers: {
			GET: ({ request }) => handleAISettings(request),
			POST: ({ request }) => handleAISettings(request),
		},
	},
});

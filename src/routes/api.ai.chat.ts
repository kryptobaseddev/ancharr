import { createFileRoute } from "@tanstack/react-router";
import { handleAIChat } from "#/lib/ai/chat.server";

export const Route = createFileRoute("/api/ai/chat")({
	server: {
		handlers: {
			POST: ({ request }) => handleAIChat(request),
		},
	},
});

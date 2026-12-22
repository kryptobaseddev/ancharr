import { createFileRoute } from "@tanstack/react-router";
import { handlePushRequest } from "#/lib/push.server";

export const Route = createFileRoute("/api/push")({
	server: {
		handlers: {
			GET: ({ request }) => handlePushRequest(request),
			POST: ({ request }) => handlePushRequest(request),
			DELETE: ({ request }) => handlePushRequest(request),
		},
	},
});

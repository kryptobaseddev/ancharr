import { createFileRoute } from "@tanstack/react-router";
import { handleDockerLogsRequest } from "#/lib/adapters/docker-logs.server";

export const Route = createFileRoute("/api/docker/logs")({
	server: {
		handlers: {
			GET: ({ request }) => handleDockerLogsRequest(request),
		},
	},
});

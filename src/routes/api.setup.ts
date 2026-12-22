import { createFileRoute } from "@tanstack/react-router";
import { handleSetup } from "#/lib/better-auth.server";

// Setup needs the one-time code whatever the peer address, so a local forwarder cannot skip it.
const handle = ({ request }: { request: Request }) => handleSetup(request);

export const Route = createFileRoute("/api/setup")({
	server: { handlers: { GET: handle, POST: handle } },
});

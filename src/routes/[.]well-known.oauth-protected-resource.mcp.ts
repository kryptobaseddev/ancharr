import { createFileRoute } from "@tanstack/react-router";
import { handleMcpResourceMetadata } from "#/lib/oauth-resource.server";

const handle = ({ request }: { request: Request }) =>
	handleMcpResourceMetadata(request);

export const Route = createFileRoute(
	"/.well-known/oauth-protected-resource/mcp",
)({
	server: { handlers: { GET: handle, HEAD: handle } },
});

import { createFileRoute } from "@tanstack/react-router";
import { handleOAuthResourceMetadata } from "#/lib/oauth-resource.server";

const handle = ({ request }: { request: Request }) =>
	handleOAuthResourceMetadata(request);

export const Route = createFileRoute(
	"/.well-known/oauth-protected-resource/api/oauth/resource",
)({
	server: { handlers: { GET: handle, HEAD: handle } },
});

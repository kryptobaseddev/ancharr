import { createFileRoute } from "@tanstack/react-router";
import { handleAuthRequest } from "#/lib/auth-request.server";

const handle = ({ request }: { request: Request }) =>
	handleAuthRequest(request);

/** RFC 8414 puts an issuer's path after the well-known name; Better Auth answers it like its own. */
export const Route = createFileRoute(
	"/.well-known/oauth-authorization-server/api/auth",
)({ server: { handlers: { GET: handle, HEAD: handle } } });

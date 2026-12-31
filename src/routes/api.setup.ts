import { createFileRoute } from "@tanstack/react-router";
import { getRequestIP } from "@tanstack/react-start/server";
import { handleSetup } from "#/lib/better-auth.server";
import { handleProxyQuestion } from "#/lib/trusted-proxy.server";
import { handleWizard } from "#/lib/wizard-request.server";

const handle = ({ request }: { request: Request }) => {
	const { searchParams } = new URL(request.url);
	if (searchParams.has("proxy"))
		return handleProxyQuestion(request, getRequestIP());
	return searchParams.has("wizard")
		? handleWizard(request)
		: handleSetup(request, getRequestIP({ xForwardedFor: false }));
};

export const Route = createFileRoute("/api/setup")({
	server: { handlers: { GET: handle, POST: handle } },
});

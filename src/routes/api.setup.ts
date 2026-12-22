import { createFileRoute } from "@tanstack/react-router";
import { handleSetup } from "#/lib/better-auth.server";

import { handleWizard } from "#/lib/wizard-request.server";

const handle = ({ request }: { request: Request }) =>
	new URL(request.url).searchParams.has("wizard")
		? handleWizard(request)
		: handleSetup(request);

export const Route = createFileRoute("/api/setup")({
	server: { handlers: { GET: handle, POST: handle } },
});

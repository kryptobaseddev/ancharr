import { ANCHARR_VERSION } from "./version";

/** Public readiness: status only, no inventory counts or configuration details. */
export async function healthResponse(): Promise<Response> {
	const headers = { "Cache-Control": "no-store" };
	try {
		const [
			{ authReady },
			{ ensureKnowledgeBaseForHealth },
			{ KnowledgeUnavailable },
		] = await Promise.all([
			import("#/lib/better-auth.server"),
			import("#/lib/kb/engine.server"),
			import("#/lib/kb/akb/store-status.server"),
		]);
		const [knowledge] = await Promise.all([
			ensureKnowledgeBaseForHealth().then(
				() => "ready" as const,
				(error) => {
					// Ancharr runs without its knowledge. Restarting it cannot help; Knowledge says why.
					if (!(error instanceof KnowledgeUnavailable)) throw error;
					return "unavailable" as const;
				},
			),
			authReady,
		]);
		return Response.json(
			{
				status: "ok",
				knowledge,
				app: "ancharr",
				version: ANCHARR_VERSION,
				timestamp: new Date().toISOString(),
			},
			{ headers },
		);
	} catch {
		return Response.json({ status: "unavailable" }, { status: 503, headers });
	}
}

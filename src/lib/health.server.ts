import { ANCHARR_VERSION } from "./version";

/** Public readiness: status only, no inventory counts or configuration details. */
export async function healthResponse(): Promise<Response> {
	const headers = { "Cache-Control": "no-store" };
	try {
		const [{ authReady }, { ensureKnowledgeBaseLoaded }] = await Promise.all([
			import("#/lib/better-auth.server"),
			import("#/lib/kb/engine.server"),
		]);
		await Promise.all([authReady, ensureKnowledgeBaseLoaded()]);
		return Response.json(
			{
				status: "ok",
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

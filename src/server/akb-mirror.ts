import { definePlugin } from "nitro";

/**
 * Seeds and heals akb once per production server: loading the knowledge base mirrors it into
 * akb in the background whenever akb's stored revision differs from the archive's (T062).
 * Failures are logged and never stop the server. On close, the running mirror finishes and the
 * akb store is closed.
 */
export default definePlugin((nitroApp) => {
	if (
		(import.meta as { prerender?: boolean }).prerender ||
		process.env.NODE_ENV !== "production" ||
		process.env.VITEST
	) {
		return;
	}
	void import("#/lib/kb/engine.server")
		.then(({ ensureKnowledgeBaseLoaded }) => ensureKnowledgeBaseLoaded())
		.catch(() => {
			console.error("[ancharr] Knowledge base could not load at start");
		});
	nitroApp.hooks.hook("close", async () => {
		try {
			const { akbMirrorSettled } = await import("#/lib/kb/engine.server");
			await akbMirrorSettled();
			await (await import("#/lib/kb/akb/migrate.server")).closeAkbStore();
		} catch {
			console.error("[ancharr] akb store did not close cleanly");
		}
	});
});

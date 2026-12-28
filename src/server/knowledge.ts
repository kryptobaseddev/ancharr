import { definePlugin } from "nitro";

const running =
	!(import.meta as { prerender?: boolean }).prerender &&
	process.env.NODE_ENV === "production" &&
	!process.env.VITEST;

// Nitro does not wait for its plugins. Awaiting here, while the entry module still loads, opens
// the knowledge base, and imports an earlier release's records once, before the server listens.
// A refused import never stops Ancharr: Knowledge shows the reason and a retry.
if (running)
	await import("#/db")
		.then(({ inEveryOrganization }) =>
			inEveryOrganization(async () => {
				const { ensureKnowledgeBaseLoaded } = await import(
					"#/lib/kb/engine.server"
				);
				await ensureKnowledgeBaseLoaded();
				const { settleOpenSaves } = await import(
					"#/lib/kb/akb/chat-saves.server"
				);
				await settleOpenSaves();
			}),
		)
		.catch(() => {
			console.error("[ancharr] Knowledge base could not open at start");
		});

/** Finish the knowledge base's last write on shutdown. */
export default definePlugin((nitroApp) => {
	if (!running) return;
	nitroApp.hooks.hook("close", async () => {
		try {
			const { closePrimary } = await import("#/lib/kb/akb/runtime.server");
			const { inEveryOrganization } = await import("#/db");
			await inEveryOrganization(closePrimary);
		} catch {
			console.error("[ancharr] Knowledge base did not close cleanly");
		}
	});
});

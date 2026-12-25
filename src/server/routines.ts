import { definePlugin } from "nitro";
import { markAlive, markFailed } from "#/lib/routines/alive";

/**
 * Starts the built-in routine runner once per production server. Most routines read
 * local state only (inventory, saved readings, pending approvals). The curator's also
 * look at the network, but only inside the ranges the owner allowed in setup.
 */
export default definePlugin((nitroApp) => {
	if (
		(import.meta as { prerender?: boolean }).prerender ||
		process.env.NODE_ENV !== "production" ||
		process.env.VITEST
	) {
		return;
	}
	markAlive();
	let closed = false;
	let stop: (() => Promise<void>) | undefined;
	void import("#/lib/routines/scheduler.server")
		.then(({ startRoutineScheduler }) => {
			if (!closed) stop = startRoutineScheduler();
		})
		.catch(() => {
			// The briefing says it, because nothing else can.
			markFailed();
			console.error("[ancharr] Built-in routines could not start");
		});
	nitroApp.hooks.hook("close", async () => {
		closed = true;
		await stop?.();
	});
});

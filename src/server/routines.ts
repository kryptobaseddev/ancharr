import { definePlugin } from "nitro";

/**
 * Starts the built-in routine runner once per production server. Routines read
 * local state only (inventory, saved readings, pending approvals): they never
 * contact devices or providers and never call a model, so they are on by default.
 */
export default definePlugin((nitroApp) => {
	if (
		(import.meta as { prerender?: boolean }).prerender ||
		process.env.NODE_ENV !== "production" ||
		process.env.VITEST
	) {
		return;
	}
	let closed = false;
	let stop: (() => Promise<void>) | undefined;
	void import("#/lib/routines/scheduler.server")
		.then(({ startRoutineScheduler }) => {
			if (!closed) stop = startRoutineScheduler();
		})
		.catch(() => {
			console.error("[ancharr] Built-in routines could not start");
		});
	nitroApp.hooks.hook("close", async () => {
		closed = true;
		await stop?.();
	});
});

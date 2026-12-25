import { definePlugin } from "nitro";

/**
 * Resumes setup runs that were running when the hub stopped, and keeps driving runs the owner
 * starts. A run's progress is in the database, so a restart continues from its phase cursor.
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
	void import("#/lib/ai/setup-agent/runner.server")
		.then(({ sharedRunner }) => {
			if (closed) return;
			const runner = sharedRunner();
			runner.start();
			stop = () => runner.stop();
		})
		.catch(() => {
			console.error("[ancharr] The setup agent could not start");
		});
	nitroApp.hooks.hook("close", async () => {
		closed = true;
		await stop?.();
	});
});

import { definePlugin } from "nitro";

/**
 * Starts the provider freshness runner once per production server.
 * Dev servers, builds, prerendering and tests never start timers. Only
 * connections with an interval are polled: new AdGuard Home, Pi-hole and Technitium ones
 * start with one, the others get it from an admin.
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
	// Started at server init, outside any request, so no request-scoped identity is inherited.
	void import("#/lib/adapters/schedule.server")
		.then(({ startProviderScheduler }) => {
			if (!closed) stop = startProviderScheduler();
		})
		.catch(() => {
			console.error("[ancharr] Automatic provider checks could not start");
		});
	nitroApp.hooks.hook("close", async () => {
		closed = true;
		await stop?.();
	});
});

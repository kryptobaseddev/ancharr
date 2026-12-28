import { definePlugin } from "nitro";

/**
 * At boot, a discovery run that was going when its process stopped (no heartbeat for a
 * minute) is marked interrupted, so the owner can resume it by run id instead of it looking
 * stuck as running. A run another live process drives is left alone and checked again later.
 */
export default definePlugin(() => {
	if ((import.meta as { prerender?: boolean }).prerender || process.env.VITEST)
		return;
	void import("#/lib/discovery/store.server")
		.then(async ({ recoverInterruptedRuns }) => {
			const { inEveryOrganization } = await import("#/db");
			await inEveryOrganization(recoverInterruptedRuns);
		})
		.catch(() => {
			console.error("[ancharr] Interrupted discovery runs could not be marked");
		});
});

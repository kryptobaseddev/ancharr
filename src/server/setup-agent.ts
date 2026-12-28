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
	void Promise.all([
		import("#/lib/ai/setup-agent/runner.server"),
		import("#/db"),
	])
		.then(([{ sharedRunner }, { organizationIds, runInOrganization }]) => {
			if (closed) return;
			const runners = new Map<string, ReturnType<typeof sharedRunner>>();
			/** One runner for each organization, those made or deleted since included. */
			const follow = () => {
				const ids = organizationIds();
				for (const id of ids) {
					if (runners.has(id)) continue;
					runInOrganization(id, () => {
						const runner = sharedRunner();
						runners.set(id, runner);
						runner.start();
					});
				}
				for (const [id, runner] of runners)
					if (!ids.includes(id)) {
						runners.delete(id);
						void runner.stop();
					}
			};
			const timer = setInterval(() => {
				try {
					follow();
				} catch {
					console.error("[ancharr] The setup agent could not start");
				}
			}, 15_000);
			timer.unref?.();
			stop = async () => {
				clearInterval(timer);
				await Promise.all([...runners.values()].map((runner) => runner.stop()));
			};
			follow();
		})
		.catch(() => {
			console.error("[ancharr] The setup agent could not start");
		});
	nitroApp.hooks.hook("close", async () => {
		closed = true;
		await stop?.();
	});
});

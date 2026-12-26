import { definePlugin } from "nitro";

/**
 * The server outlives whoever reads its log. Without this a failed write is an unexpected error, which
 * is logged, which fails again: a loop that takes a whole processor.
 */
export default definePlugin(() => {
	for (const stream of [process.stdout, process.stderr])
		stream.on("error", () => undefined);
});

const encoder = new TextEncoder();

/** Prefix a stream with immediate and periodic proxy keep-alive bytes, then pass its chunks through. */
export function keepAliveStream(
	source: ReadableStream<Uint8Array>,
	prefix: string,
	signal?: AbortSignal,
	intervalMs = 15_000,
): ReadableStream<Uint8Array> {
	let stop: (() => void) | undefined;
	return new ReadableStream<Uint8Array>({
		async start(controller) {
			const reader = source.getReader();
			const write = () => controller.enqueue(encoder.encode(prefix));
			const timer = setInterval(write, intervalMs);
			timer.unref?.();
			let closed = false;
			const end = (close: boolean) => {
				if (closed) return;
				closed = true;
				clearInterval(timer);
				if (close) controller.close();
				void reader.cancel().catch(() => undefined);
			};
			const abort = () => end(true);
			// A cancelled stream is closed already; closing it again would throw.
			stop = () => end(false);
			signal?.addEventListener("abort", abort, { once: true });
			try {
				write();
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					controller.enqueue(value);
				}
				end(true);
			} catch (error) {
				clearInterval(timer);
				controller.error(error);
			} finally {
				clearInterval(timer);
				signal?.removeEventListener("abort", abort);
				reader.releaseLock();
			}
		},
		cancel() {
			stop?.();
		},
	});
}

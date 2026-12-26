import { createServer, type Server } from "node:http";
import { expect, it, vi } from "vitest";
import { keepAliveStream } from "./stream-keep-alive.server";

async function listen(server: Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No test port");
	return address.port;
}

async function close(server: Server): Promise<void> {
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
}

async function proxyOnce(keepAlive: boolean) {
	const upstream = createServer((_, response) => {
		response.writeHead(200, { "Content-Type": "text/plain" });
		response.flushHeaders();
		setTimeout(() => response.end("done"), 50);
	});
	const upstreamPort = await listen(upstream);
	const proxy = createServer(async (_, response) => {
		const upstreamResponse = await fetch(`http://127.0.0.1:${upstreamPort}/`);
		let headersSent = false;
		if (!upstreamResponse.body) {
			response.end();
			return;
		}
		const source = keepAlive
			? keepAliveStream(upstreamResponse.body, ": waiting\n\n", undefined, 5)
			: upstreamResponse.body;
		const reader = source.getReader();
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const arm = () => {
			clearTimeout(timeout);
			timeout = setTimeout(() => {
				if (!headersSent) response.writeHead(504);
				response.end("proxy timeout");
				void reader.cancel().catch(() => undefined);
			}, 20);
		};
		arm();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!headersSent) {
					response.writeHead(upstreamResponse.status, {
						"Content-Type": "text/plain",
						"X-Accel-Buffering": "no",
					});
					headersSent = true;
				}
				response.write(value);
				arm();
			}
			response.end();
		} finally {
			clearTimeout(timeout);
		}
	});
	const proxyPort = await listen(proxy);
	try {
		const response = await fetch(`http://127.0.0.1:${proxyPort}/`);
		return { status: response.status, text: await response.text() };
	} finally {
		await Promise.all([close(proxy), close(upstream)]);
	}
}

it("keeps a proxy connection open before the first answer byte", async () => {
	const before = await proxyOnce(false);
	expect(before.status).toBe(504);
	const after = await proxyOnce(true);
	expect(after.status).toBe(200);
	expect(after.text).toContain(": waiting");
	expect(after.text).toContain("done");
});

it("stops its timer and its source when the reader goes away", async () => {
	vi.useFakeTimers();
	try {
		const cancelled = vi.fn();
		const kept = keepAliveStream(
			new ReadableStream<Uint8Array>({ cancel: cancelled }),
			" ",
			undefined,
			5,
		);
		await kept.cancel();
		expect(cancelled).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

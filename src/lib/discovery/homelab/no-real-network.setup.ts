import dgram from "node:dgram";
import net from "node:net";
import { afterAll, beforeAll, expect, vi } from "vitest";

// T177: one guard against the real network for every test in this folder (vitest.config.ts
// loads it for all files; it acts only on files under src/lib/discovery/homelab). The
// production transport throws, global fetch rejects, and a socket may open only to loopback.

const inLab = (): boolean =>
	/[\\/]src[\\/]lib[\\/]discovery[\\/]homelab[\\/]/.test(
		expect.getState().testPath ?? "",
	);

vi.mock("#/lib/discovery/transport.server", async (importOriginal) =>
	(await import("vitest")).expect
		.getState()
		.testPath?.match(/[\\/]src[\\/]lib[\\/]discovery[\\/]homelab[\\/]/)
		? {
				nodeTransport: new Proxy(
					{},
					{
						get: () => () => {
							throw new Error(
								"T177: the production network transport was used",
							);
						},
					},
				),
			}
		: importOriginal(),
);

const loopback = new Set(["127.0.0.1", "localhost", "::1"]);
const connect = net.Socket.prototype.connect;
const sending = dgram.Socket.prototype.send;

/** Where a Socket.connect call goes: a host for TCP, null for a local (Unix) socket path. */
function hostOf(args: unknown[]): string | null {
	// net.connect hands its own arguments on as one array.
	if (Array.isArray(args[0])) return hostOf(args[0]);
	const [first, second] = args;
	if (typeof first === "string" && Number.isNaN(Number(first))) return null;
	if (typeof first === "object" && first !== null) {
		const options = first as { host?: string; path?: string };
		if (options.path) return null;
		return options.host ?? "localhost";
	}
	return typeof second === "string" ? second : "localhost";
}

beforeAll(() => {
	if (!inLab()) return;
	vi.stubGlobal(
		"fetch",
		vi.fn().mockRejectedValue(new Error("T177: a real fetch was attempted")),
	);
	dgram.Socket.prototype.send = () => {
		throw new Error("T177: a datagram was attempted");
	};
	net.Socket.prototype.connect = function guarded(
		this: net.Socket,
		...args: unknown[]
	) {
		const host = hostOf(args);
		if (host !== null && !loopback.has(host))
			throw new Error(`T177: a socket to ${host} was attempted`);
		return (connect as (...a: unknown[]) => net.Socket).apply(this, args);
	} as typeof connect;
});

afterAll(() => {
	if (!inLab()) return;
	net.Socket.prototype.connect = connect;
	dgram.Socket.prototype.send = sending;
	vi.unstubAllGlobals();
});

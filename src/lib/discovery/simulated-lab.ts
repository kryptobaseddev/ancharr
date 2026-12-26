/**
 * A tiny simulated network for discovery unit tests (the release gate lives in T177): every reply is local data, nothing touches a
 * network. Records each call so tests can prove scope was enforced.
 */
import type { DiscoveryTransport, HttpProbe, HttpReply } from "./transport";

export type Handler = (probe: HttpProbe) => HttpReply | null;

export interface SimHost {
	/** port -> HTTP handler; null for an open port that speaks no HTTP. */
	ports: Record<number, Handler | null>;
	tls?: Record<number, string[]>;
	/** Drop instead of refusing closed ports, like a firewall. */
	silent?: boolean;
	rdns?: string[];
	/** Answers a datagram; nothing without it. */
	udp?: (port: number, payload: Uint8Array) => Uint8Array[];
}

export function page(
	title: string,
	extra = "",
	status = 200,
	headers: Record<string, string> = {},
): HttpReply {
	return {
		status,
		headers: { "content-type": "text/html", ...headers },
		body: `<!doctype html><html><head><title>${title}</title></head><body>${extra}</body></html>`,
		truncated: false,
	};
}

export function jsonReply(
	value: unknown,
	status = 200,
	headers: Record<string, string> = {},
): HttpReply {
	return {
		status,
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(value),
		truncated: false,
	};
}

export const notFound: HttpReply = {
	status: 404,
	headers: { "content-type": "text/plain" },
	body: "Not found",
	truncated: false,
};

/** Route by path: unknown paths are 404. */
export function routes(table: Record<string, HttpReply>): Handler {
	return (probe) => table[probe.path] ?? notFound;
}

/** A Servarr app: the exact anonymous /ping and an API that refuses a request without a key. */
export function servarrRoutes(
	api: "v1" | "v3",
	table: Record<string, HttpReply>,
): Handler {
	return routes({
		"/ping": jsonReply({ status: "OK" }),
		[`/api/${api}/system/status`]: {
			status: 401,
			headers: {},
			body: "",
			truncated: false,
		},
		...table,
	});
}

/** Bazarr: a key-less ping under /api, and an API that refuses a request without a key. */
export function bazarrRoutes(table: Record<string, HttpReply>): Handler {
	return routes({
		"/api/system/ping": jsonReply({ status: "OK" }),
		"/api/system/status": jsonReply({ message: "Unauthorized" }, 401),
		...table,
	});
}

export interface SimLab extends DiscoveryTransport {
	/** Every datagram sent, as address and port. */
	asked: string[];
	contacted: Set<string>;
	resolved: string[];
	/** The resolver lists the engine passed, one per lookup. */
	servers: string[][];
	/** The resolver lists the engine passed, one per reverse lookup. */
	reverse: string[][];
}

/** dns maps a name to its answer, or to a list of answers given on successive lookups. */
export function simulatedLab(
	hosts: Record<string, SimHost>,
	dns: Record<string, string[] | string[][]> = {},
): SimLab {
	const lookups = new Map<string, number>();
	const contacted = new Set<string>();
	const resolved: string[] = [];
	const servers: string[][] = [];
	const reverse: string[][] = [];
	const asked: string[] = [];
	const touch = (ip: string, signal: AbortSignal) => {
		if (signal.aborted) throw new Error("aborted");
		contacted.add(ip);
	};
	return {
		asked,
		contacted,
		resolved,
		servers,
		reverse,
		async ask({ ip, port, payload, signal }) {
			touch(ip, signal);
			asked.push(`${ip}:${port}`);
			return hosts[ip]?.udp?.(port, payload) ?? [];
		},
		async connect(ip, port, _timeout, signal) {
			touch(ip, signal);
			const host = hosts[ip];
			if (!host) return "timeout";
			if (host.ports[port] !== undefined) return "open";
			return host.silent ? "timeout" : "refused";
		},
		async http(probe) {
			touch(probe.ip, probe.signal);
			const handler = hosts[probe.ip]?.ports[probe.port];
			if (!handler) throw new Error("connection refused");
			const reply = handler(probe);
			if (!reply) throw new Error("not http");
			const bytes = reply.body.slice(0, probe.maxBytes);
			const names = hosts[probe.ip]?.tls?.[probe.port];
			return {
				...reply,
				body: bytes,
				truncated: reply.truncated || bytes.length < reply.body.length,
				...(probe.scheme === "https" &&
					names && { tls: { names, publicKeySha256: "ab".repeat(32) } }),
			};
		},
		async reverseDns(ip, _signal, using = []) {
			reverse.push([...using]);
			return hosts[ip]?.rdns ?? [];
		},
		async resolve(hostname, using) {
			resolved.push(hostname);
			servers.push([...using]);
			const answer = dns[hostname];
			if (!answer) throw new Error("NXDOMAIN");
			const n = lookups.get(hostname) ?? 0;
			lookups.set(hostname, n + 1);
			if (Array.isArray(answer[0]))
				return (answer as string[][])[Math.min(n, answer.length - 1)];
			return answer as string[];
		},
	};
}

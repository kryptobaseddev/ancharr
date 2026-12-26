import { createHash, X509Certificate } from "node:crypto";
import { createSocket } from "node:dgram";
import { promises as dns } from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { TLSSocket } from "node:tls";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import { maxDnsBytes } from "./dns-message";
import { ipToInt, isIpv4 } from "./scope";
import {
	type ConnectResult,
	certificateNames,
	type DirectQuestion,
	type DiscoveryTransport,
	type HttpProbe,
	type HttpReply,
	type TlsInfo,
} from "./transport";

const cgnatStart = ipToInt("100.64.0.0");
const cgnatEnd = ipToInt("100.127.255.255");

/**
 * Refuse anything but a canonical RFC 1918 or Tailscale (100.64.0.0/10) literal. The engine
 * passes only pinned, scope-checked addresses; this is the second line.
 */
function privateOnly(ip: string): void {
	const tailnet =
		isIpv4(ip) && ipToInt(ip) >= cgnatStart && ipToInt(ip) <= cgnatEnd;
	if (!isPrivateIpv4(ip) && !tailnet)
		throw new Error("Refused non-private address");
}

function withTimeout<T>(
	work: Promise<T>,
	ms: number,
	signal: AbortSignal,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timeout")), ms);
		const abort = () => reject(new Error("aborted"));
		signal.addEventListener("abort", abort, { once: true });
		work.then(resolve, reject).finally(() => {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
		});
	});
}

function connect(
	ip: string,
	port: number,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<ConnectResult> {
	privateOnly(ip);
	return new Promise((resolve) => {
		if (signal.aborted) return resolve("timeout");
		const socket = net.createConnection({ host: ip, port, family: 4 });
		const done = (result: ConnectResult) => {
			socket.destroy();
			signal.removeEventListener("abort", abort);
			resolve(result);
		};
		const abort = () => done("timeout");
		signal.addEventListener("abort", abort, { once: true });
		socket.setTimeout(timeoutMs, () => done("timeout"));
		socket.once("connect", () => done("open"));
		// A refusal proves the host is up; anything else counts as no answer.
		socket.once("error", (error: NodeJS.ErrnoException) =>
			done(error.code === "ECONNREFUSED" ? "refused" : "timeout"),
		);
	});
}

/**
 * One unauthenticated GET straight to the address. No redirect is followed (node:http never
 * follows), no cookie or credential is sent, and the body is cut at maxBytes.
 */
function request(probe: HttpProbe): Promise<HttpReply> {
	privateOnly(probe.ip);
	const client = probe.scheme === "https" ? https : http;
	return new Promise((resolve, reject) => {
		const req = client.request({
			host: probe.ip,
			port: probe.port,
			path: probe.path,
			method: "GET",
			family: 4,
			// Discovery only reads public pages; self-signed homelab certificates are the norm.
			rejectUnauthorized: false,
			...(probe.scheme === "https" && probe.sni && { servername: probe.sni }),
			headers: {
				host: probe.hostHeader ?? `${probe.ip}:${probe.port}`,
				accept: "text/html,application/json;q=0.9,*/*;q=0.5",
				"user-agent": "Ancharr-Discovery",
			},
			timeout: probe.timeoutMs,
			signal: probe.signal,
			agent: false,
		});
		wallClockDeadline(req, probe.timeoutMs);
		req.once("timeout", () => req.destroy(new Error("timeout")));
		req.once("error", reject);
		req.once("response", (res) => {
			const tlsSeen =
				probe.scheme === "https"
					? certificateInfo(res.socket as TLSSocket)
					: undefined;
			const chunks: Buffer[] = [];
			let bytes = 0;
			let truncated = false;
			const finish = () => {
				const headers: Record<string, string> = {};
				for (const [k, v] of Object.entries(res.headers))
					if (k !== "set-cookie" && v !== undefined)
						headers[k] = Array.isArray(v) ? v.join(", ") : v;
				resolve({
					status: res.statusCode ?? 0,
					headers,
					body: Buffer.concat(chunks).toString("utf8"),
					truncated,
					...(tlsSeen && { tls: tlsSeen }),
				});
			};
			res.on("data", (chunk: Buffer) => {
				if (truncated) return;
				const room = probe.maxBytes - bytes;
				if (chunk.length > room) {
					chunks.push(chunk.subarray(0, room));
					truncated = true;
					finish();
					res.destroy();
					return;
				}
				chunks.push(chunk);
				bytes += chunk.length;
			});
			res.once("end", () => {
				if (!truncated) finish();
			});
			res.once("error", (error) => {
				if (!truncated) reject(error);
			});
		});
		req.end();
	});
}

/** SHA-256 of a certificate's SubjectPublicKeyInfo (DER), for RSA and EC keys alike. */
export function spkiSha256(raw: Buffer): string {
	const spki = new X509Certificate(raw).publicKey.export({
		type: "spki",
		format: "der",
	});
	return createHash("sha256").update(spki).digest("hex");
}

/** Names and key of the certificate on this very connection. */
function certificateInfo(socket: TLSSocket): TlsInfo | undefined {
	const cert = socket.getPeerCertificate?.();
	if (!cert?.raw) return undefined;
	const names = new Set<string>();
	if (typeof cert.subject?.CN === "string") names.add(cert.subject.CN);
	for (const part of (cert.subjectaltname ?? "").split(","))
		if (part.trim().startsWith("DNS:")) names.add(part.trim().slice(4));
	let publicKeySha256 = "";
	try {
		publicKeySha256 = spkiSha256(cert.raw);
	} catch {
		// An unparsable certificate gives names only; nothing can be sealed to it.
	}
	return { names: certificateNames([...names]), publicKeySha256 };
}

/** A wall-clock deadline for the whole request: a slow drip cannot hold a worker. */
export function wallClockDeadline(
	req: {
		destroy(error: Error): unknown;
		once(event: "close", listener: () => void): unknown;
	},
	ms: number,
): void {
	const deadline = setTimeout(() => req.destroy(new Error("timeout")), ms);
	req.once("close", () => clearTimeout(deadline));
}

const maxReplies = 8;
/** After the first answer the rest of it follows at once, if there is more. */
const moreMs = 250;

/**
 * Send one datagram to one address from a port of its own, and collect what that address answers.
 * No group is joined and broadcast stays off, so the system refuses a broadcast address.
 */
export function askDirectly({
	ip,
	port,
	payload,
	timeoutMs,
	signal,
}: DirectQuestion): Promise<Uint8Array[]> {
	return new Promise((resolve) => {
		const replies: Uint8Array[] = [];
		if (signal.aborted) return resolve(replies);
		const socket = createSocket("udp4");
		let more: NodeJS.Timeout | undefined;
		let over = false;
		const done = () => {
			if (over) return;
			over = true;
			clearTimeout(deadline);
			clearTimeout(more);
			signal.removeEventListener("abort", done);
			socket.close();
			resolve(replies);
		};
		const deadline = setTimeout(done, timeoutMs);
		signal.addEventListener("abort", done, { once: true });
		// Nobody listens there, or the network refuses: no answer.
		socket.on("error", done);
		socket.on("message", (data, from) => {
			// Some devices answer a UPnP search from another port, but always from their address.
			if (from.address !== ip || (port === 5353 && from.port !== port)) return;
			if (data.length > maxDnsBytes) return;
			replies.push(new Uint8Array(data));
			if (replies.length >= maxReplies) done();
			else more ??= setTimeout(done, moreMs);
		});
		// Connected, the system itself drops every other sender and reports a closed port at once.
		if (port === 5353)
			socket.connect(port, ip, () => {
				if (!over) socket.send(payload);
			});
		else socket.send(payload, port, ip);
	});
}

export const nodeTransport: DiscoveryTransport = {
	ask: (question) => {
		privateOnly(question.ip);
		return askDirectly(question);
	},
	connect,
	http: request,
	reverseDns: (ip, signal, servers = []) => {
		privateOnly(ip);
		for (const server of servers) privateOnly(server);
		if (servers.length === 0)
			return withTimeout(dns.reverse(ip), 2_000, signal);
		return withTimeout(
			Promise.allSettled(
				servers.map((server) => {
					const resolver = new dns.Resolver({ timeout: 2_000, tries: 1 });
					resolver.setServers([server]);
					return resolver.reverse(ip);
				}),
			),
			3_000,
			signal,
		).then((answers) => [
			...new Set(
				answers.flatMap((a) => (a.status === "fulfilled" ? a.value : [])),
			),
		]);
	},
	resolve: async (hostname, servers, signal) => {
		// In-scope configured resolvers first (split DNS); the system resolver only when there
		// are none. The engine pins and scope-checks every answer.
		const lookups =
			servers.length === 0
				? [dns.resolve4(hostname)]
				: servers.map((server) => {
						privateOnly(server);
						const resolver = new dns.Resolver({ timeout: 2_000, tries: 1 });
						resolver.setServers([server]);
						return resolver.resolve4(hostname);
					});
		const answers = await withTimeout(
			Promise.allSettled(lookups),
			3_000,
			signal,
		);
		const ips = answers.flatMap((a) =>
			a.status === "fulfilled" ? a.value : [],
		);
		if (ips.length === 0) throw new Error("No address");
		return [...new Set(ips)];
	},
};

import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import tls from "node:tls";
import {
	acceptCertificate,
	acceptTrustedCertificate,
	dockerDaemonPorts,
	type OriginPin,
	pinnedOrigin,
	type SeenCertificate,
} from "./named-origin";
import {
	allowedMethodsForDriver,
	createProviderRequest,
	isReachable,
	ProviderError,
	type ProviderRequest,
	validateProviderOrigin,
} from "./provider-fetch.server";
import type { CertificateProblem, Driver } from "./providers";

/** Same refusals as an address connection, for an origin with a pin discovery recorded. */
function validatePinnedOrigin(
	driver: Driver,
	rawUrl: string,
	pin: OriginPin,
): string {
	const origin = driver === "tailscale" ? null : pinnedOrigin(rawUrl, pin);
	if (!origin)
		throw new ProviderError(
			400,
			"This connection needs a private address and certificate from a scan",
		);
	if (
		driver === "docker" &&
		dockerDaemonPorts.has(Number(new URL(origin).port))
	)
		throw new ProviderError(
			400,
			"Direct Docker daemon ports (2375/2376) are blocked",
		);
	return origin;
}

/** The origin of a saved connection. Without a pin only a private address is accepted. */
export function connectionOrigin(
	driver: Driver,
	rawUrl: string,
	pin?: OriginPin,
): string {
	return pin
		? validatePinnedOrigin(driver, rawUrl, pin)
		: validateProviderOrigin(driver, rawUrl);
}

/** What the peer's certificate says. Read once: Node 22 hands it out only once per connection. */
function readPeer(
	socket: tls.TLSSocket,
): Pick<SeenCertificate, "keySha256" | "expiresAt"> {
	const certificate = socket.getPeerX509Certificate();
	const ends = new Date(certificate?.validTo ?? "");
	return {
		keySha256: certificate
			? createHash("sha256")
					.update(certificate.publicKey.export({ type: "spki", format: "der" }))
					.digest("hex")
			: null,
		expiresAt: Number.isNaN(ends.getTime()) ? null : ends.toISOString(),
	};
}

/** SHA-256 of a peer's public key as SPKI DER, the same for RSA and EC certificates. */
export const peerKeySha256 = (socket: tls.TLSSocket): string | null =>
	readPeer(socket).keySha256;

/** Node's own verdict on the chain, the dates and the identity, or null when all are good. */
function certificateProblem(socket: tls.TLSSocket): CertificateProblem | null {
	if (socket.authorized) return null;
	// Typed as an Error, but Node sets the error code as a string.
	const code = String(socket.authorizationError);
	if (code.includes("CERT_HAS_EXPIRED")) return "expired";
	return code.includes("ERR_TLS_CERT_ALTNAME_INVALID") ? "name" : "authority";
}

/** Also the reading's detail, so callers can tell this failure from others. */
export const CERTIFICATE_CHANGED =
	"The certificate at this address changed. Confirm the connection again.";

/**
 * Where a pinned address is really dialled, and which root is trusted instead of Node's
 * own list (which NODE_EXTRA_CA_CERTS extends); replaceable so tests reach a local server.
 */
export type Reach = (
	address: string,
	port: number,
) => { host: string; port: number; ca?: Buffer };

/** Stores a pin the certificate rule updated. If it throws, nothing is sent. */
export type RememberPin = (next: OriginPin, used: OriginPin) => void;

/** Connect to the pinned address and, for HTTPS, apply the certificate rule before any byte is sent. */
function openSocket(
	target: URL,
	pin: OriginPin,
	reach: Reach,
	remember: (next: OriginPin) => void,
	signal: AbortSignal | null | undefined,
	trustedKeyOnly = false,
): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const secure = target.protocol === "https:";
		const { ca, ...at } = reach(
			pin.address,
			Number(target.port) || (secure ? 443 : 80),
		);
		// An explicit rejectUnauthorized means NODE_TLS_REJECT_UNAUTHORIZED is never read.
		const socket = secure
			? tls.connect({
					...at,
					...(ca && { ca }),
					// SNI carries names only; the identity is always checked against the origin.
					...(net.isIP(target.hostname) === 0 && {
						servername: target.hostname,
					}),
					checkServerIdentity: (_host, cert) =>
						tls.checkServerIdentity(target.hostname, cert),
					ALPNProtocols: ["http/1.1"],
					// Saved connections allow a recorded self-signed key; an admin token requires a trusted chain.
					rejectUnauthorized: trustedKeyOnly,
				})
			: net.connect({ ...at, family: 4 });
		const fail = (error: unknown) => {
			signal?.removeEventListener("abort", abort);
			socket.destroy();
			reject(error);
		};
		const abort = () => fail(signal?.reason);
		signal?.addEventListener("abort", abort, { once: true });
		socket.once("error", fail);
		socket.once(secure ? "secureConnect" : "connect", () => {
			if (secure)
				try {
					const peer = socket as tls.TLSSocket;
					if (trustedKeyOnly) {
						const seen = {
							...readPeer(peer),
							problem: certificateProblem(peer),
						};
						if (!acceptTrustedCertificate(pin, seen))
							throw new ProviderError(502, CERTIFICATE_CHANGED);
					} else {
						const next = acceptCertificate(pin, {
							...readPeer(peer),
							problem: certificateProblem(peer),
						});
						if (!next) throw new ProviderError(502, CERTIFICATE_CHANGED);
						if (next !== pin) remember(next);
					}
				} catch (error) {
					return fail(error);
				}
			signal?.removeEventListener("abort", abort);
			resolve(socket);
		});
	});
}

/**
 * A fetch for one pinned origin. The name goes out as Host and SNI only; the connection always
 * goes to the pinned address, so a later DNS answer cannot move it. Redirects are returned
 * unfollowed and createProviderRequest refuses them.
 */
export function pinnedFetch(
	origin: string,
	pin: OriginPin,
	reach: Reach = (host, port) => ({ host, port }),
	remember?: RememberPin,
	trustedKeyOnly = false,
): typeof fetch {
	let current = pin;
	return async (input, init) => {
		const target = new URL(input instanceof Request ? input.url : input);
		if (target.origin !== origin || pinnedOrigin(origin, pin) !== origin)
			throw new ProviderError(
				400,
				"Provider request escaped configured origin",
			);
		const body = init?.body ?? undefined;
		if (body !== undefined && typeof body !== "string")
			throw new ProviderError(400, "Unsupported provider request body");
		const signal = init?.signal;
		const used = current;
		const socket = await openSocket(
			target,
			used,
			reach,
			(next) => {
				remember?.(next, used);
				current = next;
			},
			signal,
			trustedKeyOnly,
		);
		const headers = new Headers(init?.headers);
		headers.set("host", target.host);
		headers.set("connection", "close");
		headers.set("accept-encoding", "identity");
		if (body !== undefined)
			headers.set("content-length", String(Buffer.byteLength(body)));
		return new Promise<Response>((resolve, reject) => {
			let settled = false;
			let activeReply: http.IncomingMessage | undefined;
			const finish = (fn: () => void, detachAbort: boolean) => {
				if (settled) return;
				settled = true;
				if (detachAbort) signal?.removeEventListener("abort", abort);
				fn();
			};
			const request = http.request({
				method: init?.method ?? "GET",
				path: `${target.pathname}${target.search}`,
				headers: Object.fromEntries(headers),
				createConnection: () => socket,
			});
			const abort = () => {
				activeReply?.destroy(signal?.reason);
				request.destroy(signal?.reason);
				finish(() => reject(signal?.reason), true);
			};
			signal?.addEventListener("abort", abort, { once: true });
			socket.once("close", () => signal?.removeEventListener("abort", abort));
			// Closing without a reply or an error, as after an unasked upgrade, ends the wait too.
			request.once("close", () =>
				finish(
					() =>
						reject(
							new ProviderError(502, "Provider closed the connection early"),
						),
					true,
				),
			);
			request.once("error", (error) => finish(() => reject(error), true));
			request.once("response", (reply) => {
				const status = reply.statusCode ?? 502;
				const empty = status === 204 || status === 205 || status === 304;
				if (empty) {
					reply.resume();
				} else {
					activeReply = reply;
					reply.once("close", () =>
						signal?.removeEventListener("abort", abort),
					);
				}
				const replyHeaders = new Headers();
				for (const [name, value] of Object.entries(reply.headersDistinct))
					for (const one of value ?? []) replyHeaders.append(name, one);
				finish(
					() =>
						resolve(
							new Response(
								empty ? null : (Readable.toWeb(reply) as ReadableStream),
								{ status, headers: replyHeaders },
							),
						),
					empty,
				);
			});
			request.end(body);
		});
	};
}

/** A pinned fetch for a privileged admin token: Node must trust the certificate and its key must match. */
export function trustedPinnedFetch(
	origin: string,
	pin: OriginPin,
	reach: Reach = (host, port) => ({ host, port }),
): typeof fetch {
	return pinnedFetch(origin, pin, reach, undefined, true);
}

/**
 * A direct node:http/node:https fetch for one validated origin, without Undici's
 * Fetch Metadata headers (such as Sec-Fetch-Mode: cors, which Caddy 2.11+ admin
 * API rejects with 403). Redirects are returned unfollowed and
 * createProviderRequest refuses them.
 */
export function directHttpFetch(origin: string): typeof fetch {
	return async (input, init) => {
		const target = new URL(input instanceof Request ? input.url : input);
		if (target.origin !== origin)
			throw new ProviderError(
				400,
				"Provider request escaped configured origin",
			);
		const body = init?.body ?? undefined;
		if (body !== undefined && typeof body !== "string")
			throw new ProviderError(400, "Unsupported provider request body");
		const signal = init?.signal;
		if (signal?.aborted) throw signal.reason;
		const headers = new Headers(init?.headers);
		headers.set("host", target.host);
		headers.set("connection", "close");
		headers.set("accept-encoding", "identity");
		if (body !== undefined)
			headers.set("content-length", String(Buffer.byteLength(body)));
		const secure = target.protocol === "https:";
		const client = secure ? https : http;
		return new Promise<Response>((resolve, reject) => {
			let settled = false;
			let activeReply: http.IncomingMessage | undefined;
			const finish = (fn: () => void, detachAbort: boolean) => {
				if (settled) return;
				settled = true;
				if (detachAbort) signal?.removeEventListener("abort", abort);
				fn();
			};
			const request = client.request({
				protocol: target.protocol,
				hostname: target.hostname,
				port: target.port || (secure ? 443 : 80),
				method: init?.method ?? "GET",
				path: `${target.pathname}${target.search}`,
				headers: Object.fromEntries(headers),
				family: 4,
				agent: false,
				...(secure && { rejectUnauthorized: true }),
			});
			const abort = () => {
				activeReply?.destroy(signal?.reason);
				request.destroy(signal?.reason);
				finish(() => reject(signal?.reason), true);
			};
			signal?.addEventListener("abort", abort, { once: true });
			// Closing without a reply or an error, as after an unasked upgrade, ends the wait too.
			request.once("close", () =>
				finish(
					() =>
						reject(
							new ProviderError(502, "Provider closed the connection early"),
						),
					true,
				),
			);
			request.once("error", (error) => finish(() => reject(error), true));
			request.once("response", (reply) => {
				const status = reply.statusCode ?? 502;
				const empty = status === 204 || status === 205 || status === 304;
				if (empty) {
					reply.resume();
				} else {
					activeReply = reply;
					reply.once("close", () =>
						signal?.removeEventListener("abort", abort),
					);
				}
				const replyHeaders = new Headers();
				for (const [name, value] of Object.entries(reply.headersDistinct))
					for (const one of value ?? []) replyHeaders.append(name, one);
				finish(
					() =>
						resolve(
							new Response(
								empty ? null : (Readable.toWeb(reply) as ReadableStream),
								{ status, headers: replyHeaders },
							),
						),
					empty,
				);
			});
			request.end(body);
		});
	};
}

/**
 * The transport for one connection. A caller that says how to reach a pinned address always gets
 * the certificate check; an injected fetch replaces it only without that.
 */
export function transportFor(
	origin: string,
	pin: OriginPin | undefined,
	options: { fetchImpl?: typeof fetch; reach?: Reach; remember?: RememberPin },
): typeof fetch | undefined {
	return pin && (options.reach || !options.fetchImpl)
		? pinnedFetch(origin, pin, options.reach, options.remember)
		: options.fetchImpl;
}

/** The bounded request helper for a connection; with a pin, for a name or a bare address alike. */
export function connectionRequest(
	driver: Driver,
	origin: string,
	pin: OriginPin | undefined,
	options: {
		fetchImpl?: typeof fetch;
		allowedMethods?: readonly string[];
		reach?: Reach;
		remember?: RememberPin;
	} = {},
): ProviderRequest {
	const direct = !pin && !options.fetchImpl && driver === "caddy";
	return createProviderRequest(origin, {
		fetchImpl:
			transportFor(origin, pin, options) ??
			(direct ? directHttpFetch(origin) : undefined),
		allowedMethods: options.allowedMethods ?? allowedMethodsForDriver(driver),
		...(pin &&
			!options.fetchImpl && {
				reachable: () => {
					const { port, protocol } = new URL(origin);
					const wanted = Number(port) || (protocol === "https:" ? 443 : 80);
					return isReachable(
						pin.address,
						wanted,
						options.reach?.(pin.address, wanted),
					);
				},
			}),
		...(direct && {
			reachable: () => {
				const { hostname, port, protocol } = new URL(origin);
				return isReachable(
					hostname,
					Number(port) || (protocol === "https:" ? 443 : 80),
				);
			},
		}),
	});
}

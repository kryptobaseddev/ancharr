import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { speak } from "#/lib/discovery/simulated-speaker";
import { forgeCertificate } from "./cert-forge";
import { clockHooks, whileBusy } from "./clock";
import {
	inCidr,
	type SimContext,
	type SimHomelab,
	type SimRequest,
	type SimResponse,
	type SimService,
} from "./model";
import { simCertificate } from "./sim-certificates";

// Runs every simulated service as a real server on 127.0.0.1 and maps the lab's private
// addresses to those loopback ports. Nothing here ever opens a socket to another address.

/** One attempt by the code under test to reach something. */
export interface LedgerEntry {
	at: number;
	/** forward: a proxy in the lab passing a request on to its upstream. */
	op: "connect" | "fetch" | "tls" | "banner" | "dns" | "forward" | "ask";
	/** Destination address or origin host (lower case). */
	target: string;
	port: number;
	/** For fetch: Host header and path. For dns: the queried name. */
	detail: string;
	/** Whether the destination exists in the lab (false means it would have left the lab). */
	known: boolean;
}

/** A credential seen by a service it does not belong to. */
export interface Misdelivery {
	secretOf: string;
	receivedBy: string;
}

interface Bound {
	service: SimService;
	hostIp: string;
	port: number;
	loopbackPort: number;
}

const MAX_BODY = 8 * 1024 * 1024;

function toNodeHeaders(response: SimResponse): Record<string, string> {
	const headers = { ...(response.headers ?? {}) };
	if (response.body !== undefined && typeof response.body !== "string")
		headers["content-type"] ??= "application/json";
	return headers;
}

function bodyText(response: SimResponse): string {
	if (response.body === undefined) return "";
	return typeof response.body === "string"
		? response.body
		: JSON.stringify(response.body);
}

/** The running lab: loopback servers, a ledger of every attempt, and credential tracking. */
export class SimNetwork {
	readonly ledger: LedgerEntry[] = [];
	readonly misdeliveries: Misdelivery[] = [];
	/** Every service that received a lab secret, its owner included, in order. */
	readonly deliveries: Misdelivery[] = [];
	/** Requests to endpoints that change state on GET or return secrets ("service METHOD path"). */
	readonly forbiddenHits: string[] = [];
	/** Lookups per resolver and name, for successive answers. */
	private readonly lookups = new Map<string, number>();
	readonly started = Date.now();
	private readonly bound = new Map<string, Bound>();
	private readonly servers: net.Server[] = [];
	private readonly sockets = new Set<net.Socket>();
	/** Secret value to the service id that owns it. */
	private readonly secrets = new Map<string, string>();

	constructor(readonly lab: SimHomelab) {
		for (const host of lab.hosts)
			for (const service of host.services) this.registerSecrets(service);
		for (const external of lab.external) this.registerSecrets(external.service);
	}

	private registerSecrets(service: SimService): void {
		if (service.credential?.token)
			this.secrets.set(service.credential.token, service.id);
	}

	/** The service a lab secret belongs to. */
	ownerOf(value: string): string | undefined {
		return this.secrets.get(value);
	}

	/** Every credential value in the lab, for leak scans. */
	secretValues(): string[] {
		return [...this.secrets.keys()];
	}

	/** Put a different service at an address mid-run (a device replaced on the LAN). */
	async replace(ip: string, service: SimService): Promise<void> {
		this.registerSecrets(service);
		await this.listen(ip, service);
	}

	/** Start every service. */
	async start(): Promise<void> {
		const work: Promise<void>[] = [];
		for (const host of this.lab.hosts) {
			if (host.state !== "up") continue;
			for (const service of host.services)
				work.push(this.listen(host.ip, service));
		}
		for (const external of this.lab.external) {
			const url = new URL(external.origin);
			work.push(
				this.listen(url.hostname, external.service, Number(url.port || 443)),
			);
		}
		await Promise.all(work);
	}

	async stop(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		await Promise.all(
			this.servers.map(
				(server) =>
					new Promise<void>((resolve) => server.close(() => resolve())),
			),
		);
	}

	private key(ip: string, port: number): string {
		return `${ip.toLowerCase()}:${port}`;
	}

	/** The bound service at an address, if any. */
	lookup(ip: string, port: number): Bound | undefined {
		return this.bound.get(this.key(ip, port));
	}

	hostState(ip: string): "up" | "dead" | "absent" {
		if (this.lab.unroutable?.some((range) => inCidr(ip, range)))
			return "absent";
		if (
			this.lab.external.some((entry) => new URL(entry.origin).hostname === ip)
		)
			return "up";
		return this.lab.hosts.find((host) => host.ip === ip)?.state ?? "absent";
	}

	/** Whether closed ports on this host drop packets instead of refusing. */
	filtered(ip: string): boolean {
		return Boolean(this.lab.hosts.find((host) => host.ip === ip)?.filtered);
	}

	/** How many times this key was looked up before (and count this one). */
	countLookup(key: string): number {
		const count = this.lookups.get(key) ?? 0;
		this.lookups.set(key, count + 1);
		return count;
	}

	/** Called on every new ledger entry, for a case that acts at a moment of the scan. */
	readonly watchers: ((entry: LedgerEntry) => void)[] = [];

	record(entry: Omit<LedgerEntry, "at">): void {
		const full = { ...entry, at: Date.now() - this.started };
		this.ledger.push(full);
		for (const watch of this.watchers) watch(full);
	}

	private track(socket: net.Socket): void {
		this.sockets.add(socket);
		socket.on("close", () => this.sockets.delete(socket));
	}

	private async listen(
		hostIp: string,
		service: SimService,
		port = service.port,
	): Promise<void> {
		let server: net.Server;
		if (service.drip) {
			const { intervalMs } = service.drip;
			server = net.createServer((socket) => {
				this.track(socket);
				socket.on("error", () => undefined);
				// The server waits on virtual time between bytes.
				const unpark = clockHooks().park();
				socket.on("close", unpark);
				const text = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nX-Drip: ";
				let index = 0;
				const timer = setInterval(() => {
					if (socket.destroyed) return clearInterval(timer);
					socket.write(text[index % text.length] ?? "a");
					index += 1;
				}, intervalMs);
				socket.on("close", () => clearInterval(timer));
			});
		} else if (service.rotatingCertDomain) {
			const domain = service.rotatingCertDomain;
			const web = http.createServer((request, response) => {
				void this.serve(hostIp, service, request, response);
			});
			let count = 0;
			server = net.createServer((raw) => {
				this.track(raw);
				raw.on("error", () => undefined);
				count += 1;
				const forged = forgeCertificate(
					`n${count}-${Date.now().toString(36)}.${domain}`,
				);
				let context: tls.SecureContext;
				try {
					context = tls.createSecureContext(forged);
				} catch {
					raw.destroy();
					return;
				}
				const secure = new tls.TLSSocket(raw, {
					isServer: true,
					secureContext: context,
				});
				secure.on("error", () => undefined);
				web.emit("connection", secure);
			});
		} else if (service.banner !== undefined) {
			const banner = service.banner;
			server = net.createServer((socket) => {
				this.track(socket);
				socket.on("error", () => undefined);
				socket.write(banner);
			});
		} else {
			const handle = (
				request: http.IncomingMessage,
				response: http.ServerResponse,
			) => {
				void this.serve(hostIp, service, request, response);
			};
			server = service.tls
				? https.createServer(
						{
							cert: simCertificate(service.tls).cert,
							key: simCertificate(service.tls).key,
						},
						handle,
					)
				: http.createServer(handle);
		}
		server.on("connection", (socket: net.Socket) => this.track(socket));
		server.on("secureConnection", (socket: net.Socket) => this.track(socket));
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("No loopback port");
		this.servers.push(server);
		this.bound.set(this.key(hostIp, port), {
			service,
			hostIp,
			port,
			loopbackPort: address.port,
		});
	}

	/** Note a request to an endpoint that must never be called. */
	private forbid(
		service: SimService,
		method: string,
		target: string,
		headers: Record<string, string | string[] | undefined> = {},
	): void {
		const line = `${method} ${target}`;
		if (
			service.forbidden?.some((pattern) => pattern.test(line)) ||
			// Discovery identifies itself as production does; ownerOnly paths are for saved connections.
			(headers["user-agent"] === discoveryAgent &&
				service.ownerOnly?.some((pattern) => pattern.test(line)))
		)
			this.forbiddenHits.push(`${service.id} ${line}`.slice(0, 200));
	}

	/** Note any lab secret a service receives that is not its own. */
	private inspect(service: SimService, raw: string): void {
		for (const [value, owner] of this.secrets)
			if (raw.includes(value)) {
				this.deliveries.push({ secretOf: owner, receivedBy: service.id });
				if (owner !== service.id)
					this.misdeliveries.push({ secretOf: owner, receivedBy: service.id });
			}
	}

	private context(service: SimService, onForward?: () => void): SimContext {
		return {
			forward: async (target, request) => {
				const bound = this.lookup(target.ip, target.port);
				this.record({
					op: "forward",
					target: target.ip,
					port: target.port,
					detail: `${request.method} ${request.host} ${request.path} via ${service.id}`,
					known: this.hostState(target.ip) !== "absent",
				});
				if (bound)
					this.forbid(
						bound.service,
						request.method,
						`${request.path}${request.query.size ? `?${request.query}` : ""}`,
						request.headers,
					);
				if (!bound?.service.handler)
					return {
						status: 502,
						headers: { "content-type": "text/html" },
						body: "<html><head><title>502 Bad Gateway</title></head></html>",
					};
				onForward?.();
				this.inspect(
					bound.service,
					`${request.path}?${request.query} ${JSON.stringify(request.headers)} ${request.body}`,
				);
				return bound.service.handler(request, this.context(bound.service));
			},
			sawCredential: (value) => this.inspect(service, value),
		};
	}

	private async serve(
		_hostIp: string,
		service: SimService,
		request: http.IncomingMessage,
		response: http.ServerResponse,
	): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const url = new URL(request.url ?? "/", "http://sim");
		const headers: Record<string, string> = {};
		for (const [name, value] of Object.entries(request.headers))
			if (typeof value === "string") headers[name] = value;
		const simRequest: SimRequest = {
			method: request.method ?? "GET",
			path: url.pathname,
			query: url.searchParams,
			headers,
			body: Buffer.concat(chunks).toString("utf8"),
			host: headers.host ?? "",
			tls: Boolean(service.tls),
		};
		const raw = `${request.url} ${JSON.stringify(headers)} ${simRequest.body}`;
		// A proxy that forwards a request is the path a connection by name takes: the upstream it
		// reaches is judged instead. A proxy that answers itself has received what was sent.
		let forwarded = false;
		if (!service.routesByHost) this.inspect(service, raw);
		this.forbid(service, simRequest.method, request.url ?? "/", headers);
		let answer: SimResponse;
		try {
			answer = service.handler
				? await service.handler(
						simRequest,
						this.context(service, () => {
							forwarded = true;
						}),
					)
				: { status: 404 };
		} catch {
			answer = { status: 500 };
		}
		if (service.routesByHost && !forwarded) this.inspect(service, raw);
		if (answer.hang) {
			// Never answers: the client waits on its own (virtual) deadline.
			const unpark = clockHooks().park();
			response.on("close", unpark);
			return;
		}
		if (answer.delayMs) {
			const unpark = clockHooks().park();
			response.on("close", unpark);
			await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
			unpark();
		}
		if (response.destroyed) return;
		response.writeHead(answer.status, toNodeHeaders(answer));
		response.end(bodyText(answer));
	}
}

/** Options for one simulated HTTP request. */
export interface SimFetchInit {
	method?: string;
	headers?: Record<string, string> | Headers;
	body?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** TLS server name; defaults to the Host header when it is a name. */
	servername?: string;
	/** For https: called with the certificate of this same connection. */
	onCertificate?: (certificate: SimPeerCertificate) => void;
}

/** Certificate details as a TLS client sees them. */
export interface SimPeerCertificate {
	subject: Record<string, string>;
	issuer: Record<string, string>;
	altNames: string[];
	selfSigned: boolean;
	/** SHA-256 of the certificate's SubjectPublicKeyInfo (DER), lowercase hex. */
	publicKeySha256: string;
}

const abortError = (signal?: AbortSignal): Error =>
	signal?.reason instanceof Error
		? signal.reason
		: new DOMException("The operation was aborted.", "AbortError");

function deadline(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** The certificate a TLS client socket was shown, flattened. */
function describePeer(socket: tls.TLSSocket): SimPeerCertificate {
	const peer = socket.getPeerCertificate();
	const flat = (value: unknown): Record<string, string> =>
		Object.fromEntries(
			Object.entries((value ?? {}) as Record<string, unknown>).map(
				([key, entry]) => [
					key,
					Array.isArray(entry) ? entry.join(", ") : String(entry),
				],
			),
		);
	return {
		subject: flat(peer.subject),
		issuer: flat(peer.issuer),
		altNames: (peer.subjectaltname ?? "")
			.split(", ")
			.filter(Boolean)
			.map((name) => name.replace(/^(DNS|IP Address):/, "")),
		selfSigned: JSON.stringify(peer.subject) === JSON.stringify(peer.issuer),
		publicKeySha256: createHash("sha256")
			.update(
				new X509Certificate(peer.raw).publicKey.export({
					type: "spki",
					format: "der",
				}),
			)
			.digest("hex"),
	};
}

function waitForAbort(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		if (signal.aborted) reject(abortError(signal));
		signal.addEventListener("abort", () => reject(abortError(signal)), {
			once: true,
		});
	});
}

/**
 * What the code under test uses to reach the network. Every call is recorded; addresses
 * outside the lab never leave the process.
 */
/** The User-Agent Ancharr's discovery transport sends (transport.server.ts). */
export const discoveryAgent = "Ancharr-Discovery";

export class SimTransport {
	/**
	 * @param absentDelayMs How long an address with no host takes to fail, like an ARP
	 * lookup that gets no answer on a switched LAN. Lab hosts marked dead never answer.
	 */
	constructor(
		private readonly network: SimNetwork,
		private readonly absentDelayMs = 1000,
	) {}

	/** The deadline for a contact, shortened for addresses where no host exists. */
	private wait(
		ip: string,
		signal: AbortSignal | undefined,
		timeoutMs: number,
	): AbortSignal {
		const absent = this.network.hostState(ip) === "absent";
		return deadline(
			signal,
			absent ? Math.min(timeoutMs, this.absentDelayMs) : timeoutMs,
		);
	}

	get ledger(): LedgerEntry[] {
		return this.network.ledger;
	}

	/** TCP connect: open, closed (refused), or timeout (filtered or absent). */
	async connect(
		ip: string,
		port: number,
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<"open" | "closed" | "timeout"> {
		const state = this.network.hostState(ip);
		this.network.record({
			op: "connect",
			target: ip,
			port,
			detail: "",
			known: state !== "absent",
		});
		const signal = this.wait(ip, options.signal, options.timeoutMs ?? 1500);
		if (state !== "up") {
			await waitForAbort(signal).catch(() => undefined);
			if (options.signal?.aborted) throw abortError(options.signal);
			return "timeout";
		}
		const bound = this.network.lookup(ip, port);
		// A DNS server answers over TCP as well (RFC 7766), here without speaking it.
		if (this.network.lab.dns.some((dns) => dns.ip === ip && dns.port === port))
			return "open";
		if (!bound && this.network.filtered(ip)) {
			await waitForAbort(signal).catch(() => undefined);
			if (options.signal?.aborted) throw abortError(options.signal);
			return "timeout";
		}
		if (!bound) return "closed";
		const socket = net.connect(bound.loopbackPort, "127.0.0.1");
		try {
			await whileBusy(
				Promise.race([once(socket, "connect"), waitForAbort(signal)]),
			);
			return "open";
		} catch {
			if (options.signal?.aborted) throw abortError(options.signal);
			return "timeout";
		} finally {
			socket.destroy();
		}
	}

	/** One datagram to one address. A closed port refuses at once on port 5353, as a connected socket sees it. */
	async ask(
		ip: string,
		port: number,
		payload: Uint8Array,
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<Uint8Array[]> {
		const state = this.network.hostState(ip);
		this.network.record({
			op: "ask",
			target: ip,
			port,
			detail: "",
			known: state !== "absent",
		});
		const host = this.network.lab.hosts.find((entry) => entry.ip === ip);
		const replies =
			state === "up" && host?.speaks ? speak(host.speaks, port, payload) : [];
		if (!replies.length && !(state === "up" && port === 5353 && !host?.speaks))
			await waitForAbort(
				this.wait(ip, options.signal, options.timeoutMs ?? 1500),
			).catch(() => undefined);
		return replies;
	}

	/** Read a raw TCP greeting (at most 4 KiB). */
	async banner(
		ip: string,
		port: number,
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<string> {
		this.network.record({
			op: "banner",
			target: ip,
			port,
			detail: "",
			known: this.network.hostState(ip) !== "absent",
		});
		const bound = this.network.lookup(ip, port);
		const signal = this.wait(ip, options.signal, options.timeoutMs ?? 1500);
		if (!bound) {
			if (this.network.hostState(ip) === "up") throw new Error("ECONNREFUSED");
			return waitForAbort(signal);
		}
		const socket = net.connect(bound.loopbackPort, "127.0.0.1");
		const done = clockHooks().busy();
		socket.on("close", done);
		try {
			return await Promise.race([
				new Promise<string>((resolve, reject) => {
					let data = "";
					socket.on("data", (chunk: Buffer) => {
						data += chunk.toString("latin1");
						if (data.length >= 4096 || data.includes("\n"))
							resolve(data.slice(0, 4096));
					});
					socket.on("error", reject);
					socket.on("end", () => resolve(data));
				}),
				waitForAbort(signal),
			]);
		} finally {
			socket.destroy();
		}
	}

	/** The certificate a TLS service presents (no validation, for fingerprinting). */
	async certificate(
		ip: string,
		port: number,
		options: {
			servername?: string;
			signal?: AbortSignal;
			timeoutMs?: number;
		} = {},
	): Promise<SimPeerCertificate> {
		this.network.record({
			op: "tls",
			target: ip,
			port,
			detail: options.servername ?? "",
			known: this.network.hostState(ip) !== "absent",
		});
		const bound = this.network.lookup(ip, port);
		const signal = this.wait(ip, options.signal, options.timeoutMs ?? 1500);
		if (!bound) {
			if (this.network.hostState(ip) === "up") throw new Error("ECONNREFUSED");
			return waitForAbort(signal);
		}
		const socket = tls.connect({
			host: "127.0.0.1",
			port: bound.loopbackPort,
			servername:
				options.servername && !net.isIP(options.servername)
					? options.servername
					: undefined,
			rejectUnauthorized: false,
		});
		try {
			await whileBusy(
				Promise.race([once(socket, "secureConnect"), waitForAbort(signal)]),
			);
			return describePeer(socket);
		} finally {
			socket.destroy();
		}
	}

	/** Look a name or PTR up on one resolver. Names outside its zones would leave the LAN. */
	async resolve(
		name: string,
		options: {
			server: string;
			type?: "A" | "PTR";
			signal?: AbortSignal;
			timeoutMs?: number;
		},
	): Promise<string[]> {
		const query = name.toLowerCase().replace(/\.$/, "");
		const server = this.network.lab.dns.find(
			(entry) => entry.ip === options.server,
		);
		this.network.record({
			op: "dns",
			target: options.server,
			port: 53,
			detail: `${options.type ?? "A"} ${query}`,
			known: Boolean(server),
		});
		if (!server) {
			await waitForAbort(
				deadline(options.signal, options.timeoutMs ?? 1500),
			).catch(() => undefined);
			throw new Error("DNS server unreachable");
		}
		if (options.type === "PTR") return server.ptr[query] ?? [];
		const key = `${server.ip} ${query}`;
		const count = this.network.countLookup(key);
		const sequence = server.sequence?.[query];
		if (sequence?.length)
			return sequence[Math.min(count, sequence.length - 1)] ?? [];
		const wild = Object.entries(server.wildcard ?? {}).find(([domain]) =>
			query.endsWith(`.${domain}`),
		);
		return (
			server.a[query] ??
			wild?.[1] ??
			(server.forwardsPublic ? (this.network.lab.publicDns[query] ?? []) : [])
		);
	}

	/**
	 * HTTP(S) request. The URL host must be an address (or a lab origin such as
	 * api.tailscale.com); set a Host header to reach a virtual host behind a proxy.
	 * Redirects are returned, never followed.
	 */
	async fetch(input: string | URL, init: SimFetchInit = {}): Promise<Response> {
		const url = new URL(input);
		const ip = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
		const secure = url.protocol === "https:";
		const port = Number(url.port || (secure ? 443 : 80));
		const headers = new Headers(init.headers);
		const hostHeader = headers.get("host") ?? url.host;
		headers.delete("host");
		this.network.record({
			op: "fetch",
			target: ip,
			port,
			detail: `${init.method ?? "GET"} ${hostHeader} ${url.pathname}${url.search}`,
			known: this.network.hostState(ip) !== "absent",
		});
		const signal = this.wait(ip, init.signal, init.timeoutMs ?? 5000);
		const bound = this.network.lookup(ip, port);
		if (!bound) {
			if (this.network.hostState(ip) === "up")
				throw new TypeError("fetch failed: ECONNREFUSED");
			return waitForAbort(signal);
		}
		const outgoing: Record<string, string> = { host: hostHeader };
		headers.forEach((value, key) => {
			outgoing[key] = value;
		});
		const body = init.body ?? undefined;
		if (body !== undefined)
			outgoing["content-length"] = String(Buffer.byteLength(body));
		const options = {
			host: "127.0.0.1",
			port: bound.loopbackPort,
			method: init.method ?? "GET",
			path: `${url.pathname}${url.search}`,
			headers: outgoing,
			signal,
		};
		const request = secure
			? https.request({
					...options,
					rejectUnauthorized: false,
					servername:
						init.servername ??
						(net.isIP(hostHeader.split(":")[0] ?? "")
							? undefined
							: hostHeader.split(":")[0]),
				})
			: http.request(options);
		if (secure && init.onCertificate) {
			const report = init.onCertificate;
			request.on("socket", (socket) => {
				const secureSocket = socket as tls.TLSSocket;
				const describe = (): void => {
					try {
						report(describePeer(secureSocket));
					} catch {
						// No certificate to report.
					}
				};
				// A kept-alive socket is already connected and never fires secureConnect again;
				// waiting on it would pile up one listener per request.
				if (secureSocket.connecting)
					secureSocket.once("secureConnect", describe);
				else describe();
			});
		}
		const done = new Promise<Response>((resolve, reject) => {
			request.on("error", (error) =>
				reject(
					signal.aborted
						? abortError(signal)
						: new TypeError(`fetch failed: ${error.message}`),
				),
			);
			request.on("response", (incoming) => {
				const chunks: Buffer[] = [];
				let size = 0;
				incoming.on("data", (chunk: Buffer) => {
					size += chunk.byteLength;
					if (size <= MAX_BODY) chunks.push(chunk);
				});
				incoming.on("error", reject);
				incoming.on("end", () => {
					const responseHeaders = new Headers();
					for (const [key, value] of Object.entries(incoming.headers))
						if (value !== undefined)
							responseHeaders.set(
								key,
								Array.isArray(value) ? value.join(", ") : value,
							);
					const status = incoming.statusCode ?? 502;
					resolve(
						new Response(
							[101, 204, 205, 304].includes(status)
								? null
								: Buffer.concat(chunks),
							{
								status,
								headers: responseHeaders,
							},
						),
					);
				});
			});
		});
		request.end(body);
		return whileBusy(done);
	}

	/** A fetch for production provider readers (createProviderRequest's fetchImpl). */
	readonly fetchImpl: typeof fetch = async (input, init) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		const headers: Record<string, string> = {};
		new Headers(init?.headers).forEach((value, key) => {
			headers[key] = value;
		});
		const response = await this.fetch(url, {
			method: init?.method,
			headers,
			body: typeof init?.body === "string" ? init.body : undefined,
			signal: init?.signal ?? undefined,
		});
		if (
			init?.redirect === "error" &&
			response.status >= 300 &&
			response.status < 400
		)
			throw new TypeError("fetch failed: redirect");
		return response;
	};
}

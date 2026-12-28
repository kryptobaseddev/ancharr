import net from "node:net";
import { z } from "zod";
import { isPrivateIpv4 } from "#/lib/kb/network-profile";
import type {
	BackupReading,
	Driver,
	ReadingItem,
	SeenDevice,
	Vitals,
} from "./providers";

/** Decrypted provider connection parameters passed only to server-side readers. */
export interface ProviderConfig {
	driver: Driver;
	baseUrl: string;
	identity?: string;
	token?: string;
	/** Home Assistant room/entity values are read only after an administrator opts in. */
	homeStates?: boolean;
	/** Home Assistant rooms need an administrator's token, so they are asked for only when one says so. */
	homeRooms?: boolean;
	/** The devices Home Assistant's routers list, asked for only when an administrator opts in. */
	homeNetwork?: boolean;
}

/** Fixed-origin JSON request options with optional server-only response header inspection. */
export interface ProviderRequestInit extends RequestInit {
	/** Called on 2xx responses before JSON parsing so readers can inspect pagination headers. */
	onHeaders?: (headers: Headers) => void;
}

/** Fixed-origin JSON request helper passed to provider readers. */
export type ProviderRequest = (
	path: string,
	options?: ProviderRequestInit,
) => Promise<unknown>;

/** Shared read-only adapter contract implemented by infra and media readers. */
export type ProviderReader = (
	config: ProviderConfig,
	request: ProviderRequest,
	/** Receives the devices the service knows, when it can list them. */
	onDevices?: (devices: SeenDevice[]) => void,
	/** Receives the machine's processor, memory and temperature, when the service says them. */
	onVitals?: (vitals: Vitals) => void,
	/** Receives backup outcomes beside the items, when the service reports them. */
	onBackups?: (backups: BackupReading[]) => void,
) => Promise<ReadingItem[]>;

/** Optional transport controls for {@link createProviderRequest}. */
export interface ProviderRequestOptions {
	fetchImpl?: typeof fetch;
	allowedMethods?: readonly string[];
	/** Bounded request time; defaults to 5 seconds and is capped at 15 seconds. */
	timeoutMs?: number;
	/** Asked after a timeout: whether the other end accepts or refuses a connection at all. */
	reachable?: () => Promise<boolean>;
}

/** Public, credential-free provider failure with HTTP status classification. */
export class ProviderError extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** No connection could be made. One that is refused, or accepted without a reply, is an answer. */
		readonly noAnswer = false,
	) {
		super(message);
		this.name = "ProviderError";
	}
}

const noAnswerCodes = new Set([
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"EHOSTDOWN",
	"ENETUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * One bare connection to this address, nothing sent. fetch does not tell whether a request timed
 * out before or after the connection was made, and a server that hangs is not a device that is
 * gone. It is a contact of its own, so the owner's ranges are asked again right before it. When
 * they refuse it nothing is contacted and nothing is claimed about the device. `at` is where tests
 * land instead.
 */
export async function isReachable(
	ip: string,
	port: number,
	at: { host: string; port: number } = { host: ip, port },
	timeoutMs = 2_000,
): Promise<boolean> {
	const { rangeRefusal } = await import(
		"#/lib/discovery/approved-scope.server"
	);
	if (rangeRefusal(ip) !== null) return true;
	return new Promise((resolve) => {
		const socket = net.connect({ host: at.host, port: at.port, family: 4 });
		const done = (answered: boolean) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(answered);
		};
		const timer = setTimeout(() => done(false), timeoutMs);
		socket.once("connect", () => done(true));
		socket.on("error", ({ code }: NodeJS.ErrnoException) =>
			done(!noAnswerCodes.has(code ?? "")),
		);
	});
}

const TAILSCALE_ORIGIN = "https://api.tailscale.com";
export const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_REQUEST_TIMEOUT_MS = 15_000;
const BLOCKED_DOCKER_PORTS = new Set(["2375", "2376"]);
const DEFAULT_ALLOWED_METHODS = ["GET", "HEAD", "POST", "DELETE"] as const;

/** Minimal HTTP method allowlist per driver so read-only adapters cannot mutate services. */
const DRIVER_ALLOWED_METHODS: Record<Driver, readonly string[]> = {
	technitium: ["GET"],
	pihole: ["GET", "POST", "DELETE"],
	adguard: ["GET"],
	npm: ["GET", "POST"],
	caddy: ["GET"],
	traefik: ["GET"],
	docker: ["GET"],
	tailscale: ["GET"],
	radarr: ["GET"],
	sonarr: ["GET"],
	lidarr: ["GET"],
	bazarr: ["GET"],
	prowlarr: ["GET"],
	overseerr: ["GET"],
	plex: ["GET"],
	tautulli: ["GET"],
	jellyfin: ["GET"],
	"home-assistant": ["GET", "POST"],
	sabnzbd: ["GET"],
	nzbget: ["POST"],
	qbittorrent: ["GET"],
	synology: ["GET"],
	ugreen: ["GET"],
	beszel: ["GET", "POST"],
	unifi: ["GET"],
	opnsense: ["GET"],
};

const STRIPPED_HEADERS = new Set([
	"host",
	"connection",
	"keep-alive",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
]);

/** Return the minimal HTTP methods permitted for a given driver. */
export function allowedMethodsForDriver(driver: Driver): readonly string[] {
	return DRIVER_ALLOWED_METHODS[driver];
}

/** Validate and normalize a provider base URL into a single trusted origin. */
export function validateProviderOrigin(driver: Driver, rawUrl: string): string {
	const trimmed = rawUrl.trim();
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		throw new ProviderError(400, "Invalid provider address");
	}
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(url.pathname !== "/" && url.pathname !== "")
	) {
		throw new ProviderError(
			400,
			"Provider address must include protocol, host and port only",
		);
	}
	if (driver === "tailscale") {
		if (url.origin !== TAILSCALE_ORIGIN) {
			throw new ProviderError(
				400,
				"Tailscale must use https://api.tailscale.com",
			);
		}
		return TAILSCALE_ORIGIN;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new ProviderError(400, "Provider address must use HTTP or HTTPS");
	}
	// A URL parser reads 192.168.1.020, 0xc0a80114 or 192.168.276 as another address than a person
	// does. Take only the plain form, so what is shown is where a key goes.
	const written = /^[a-z][a-z\d+.-]*:\/\/([^/?#\\]*)/i.exec(trimmed)?.[1];
	if (written?.replace(/:\d*$/, "") !== url.hostname) {
		throw new ProviderError(
			400,
			"Write the provider address as four plain numbers, such as 192.168.1.20",
		);
	}
	if (!isPrivateIpv4(url.hostname)) {
		throw new ProviderError(
			400,
			"Provider address must be a private RFC 1918 IPv4 address",
		);
	}
	if (driver === "docker" && BLOCKED_DOCKER_PORTS.has(url.port)) {
		throw new ProviderError(
			400,
			"Direct Docker daemon ports (2375/2376) are blocked; use a separately configured read-only socket proxy on a private port",
		);
	}
	return url.origin;
}

function resolveRelativePath(origin: string, path: string): string {
	if (
		!path.startsWith("/") ||
		path.startsWith("//") ||
		path.length > 2048 ||
		path.includes("\\") ||
		// biome-ignore lint/suspicious/noControlCharactersInRegex: reject raw control characters in request paths
		/[\x00-\x1f\x7f]/.test(path)
	) {
		throw new ProviderError(400, "Invalid provider request path");
	}
	let target: URL;
	try {
		target = new URL(path, origin);
	} catch {
		throw new ProviderError(400, "Invalid provider request path");
	}
	if (target.origin !== origin || target.username || target.password) {
		throw new ProviderError(400, "Provider request escaped configured origin");
	}
	return target.href;
}

function sanitizeHeaders(input?: HeadersInit): Headers {
	const headers = new Headers();
	if (input) {
		const source = new Headers(input);
		source.forEach((value, key) => {
			if (!STRIPPED_HEADERS.has(key.toLowerCase())) {
				headers.set(key, value);
			}
		});
	}
	if (!headers.has("accept")) {
		headers.set("accept", "application/json");
	}
	return headers;
}

async function readBoundedText(
	response: Response,
	maxBytes: number,
): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let text = "";
	let bytes = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) {
				await reader.cancel();
				throw new ProviderError(502, "Provider response too large");
			}
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} catch (error) {
		if (error instanceof ProviderError) throw error;
		throw new ProviderError(502, "Invalid provider response encoding");
	}
}

/** Bounded raw-byte fetch result for non-JSON read-only endpoints such as Docker logs. */
export interface ProviderBytesResult {
	bytes: Uint8Array;
	truncated: boolean;
	contentType: string;
}

/** Fixed-origin raw-byte request helper with hard byte and request-time limits. */
export type ProviderBytesRequest = (
	path: string,
	options?: RequestInit,
) => Promise<ProviderBytesResult>;

/** Options for {@link createProviderBytesRequest}. */
export interface ProviderBytesRequestOptions {
	fetchImpl?: typeof fetch;
	allowedMethods?: readonly string[];
	maxBytes: number;
	timeoutMs: number;
	defaultAccept?: string;
}

function raceWithSignal<T>(
	promise: Promise<T>,
	signal: AbortSignal,
	onAbort?: () => void,
): Promise<T> {
	if (signal.aborted) {
		onAbort?.();
		return Promise.reject(
			signal.reason ?? new DOMException("Aborted", "AbortError"),
		);
	}
	return new Promise<T>((resolve, reject) => {
		const abort = () => {
			onAbort?.();
			reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		};
		signal.addEventListener("abort", abort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", abort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}

async function readCappedBytes(
	response: Response,
	maxBytes: number,
	signal: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
	const reader = response.body?.getReader();
	if (!reader) return { bytes: new Uint8Array(0), truncated: false };
	const chunks: Uint8Array[] = [];
	let kept = 0;
	let truncated = false;
	const cancelQuietly = () => {
		void reader.cancel().catch(() => undefined);
	};
	try {
		while (true) {
			const { value, done } = await raceWithSignal(
				reader.read(),
				signal,
				cancelQuietly,
			);
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const remaining = maxBytes - kept;
			if (value.byteLength > remaining) {
				if (remaining > 0) {
					chunks.push(value.subarray(0, remaining));
					kept += remaining;
				}
				truncated = true;
				await reader.cancel().catch(() => undefined);
				break;
			}
			chunks.push(value);
			kept += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(kept);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes: combined, truncated };
}

/** Build a fixed-origin raw-byte fetch callback enforcing method, redirect, timeout, and byte caps. */
export function createProviderBytesRequest(
	origin: string,
	options: ProviderBytesRequestOptions,
): ProviderBytesRequest {
	const fetchImpl = options.fetchImpl ?? fetch;
	const maxBytes = Math.max(
		1,
		Math.min(options.maxBytes, MAX_PROVIDER_RESPONSE_BYTES),
	);
	const timeoutMs = Math.max(
		1,
		Math.min(options.timeoutMs, REQUEST_TIMEOUT_MS),
	);
	const allowed = new Set(
		(options.allowedMethods ?? ["GET"]).map((method) => method.toUpperCase()),
	);
	return async (
		path: string,
		init?: RequestInit,
	): Promise<ProviderBytesResult> => {
		const href = resolveRelativePath(origin, path);
		const method = (init?.method ?? "GET").toUpperCase();
		if (!allowed.has(method)) {
			throw new ProviderError(400, "Unsupported provider request method");
		}
		const headers = sanitizeHeaders(init?.headers);
		if (options.defaultAccept && !new Headers(init?.headers).has("accept")) {
			headers.set("accept", options.defaultAccept);
		}
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(new DOMException("Timed out", "TimeoutError")),
			timeoutMs,
		);
		timer.unref?.();
		const onCallerAbort = () =>
			controller.abort(
				init?.signal?.reason ?? new DOMException("Aborted", "AbortError"),
			);
		if (init?.signal?.aborted) onCallerAbort();
		else init?.signal?.addEventListener("abort", onCallerAbort, { once: true });

		try {
			const response = await raceWithSignal(
				fetchImpl(href, {
					method,
					headers,
					body: undefined,
					redirect: "error",
					signal: controller.signal,
				}),
				controller.signal,
			);
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => undefined);
				throw new ProviderError(502, "Provider redirect rejected");
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => undefined);
				throw new ProviderError(
					response.status === 404 ? 404 : 502,
					`Provider returned HTTP ${response.status}`,
				);
			}
			const { bytes, truncated } = await readCappedBytes(
				response,
				maxBytes,
				controller.signal,
			);
			return {
				bytes,
				truncated,
				contentType: response.headers.get("content-type") ?? "",
			};
		} catch (error) {
			if (error instanceof ProviderError) throw error;
			const timedOut =
				controller.signal.aborted ||
				(error instanceof DOMException &&
					(error.name === "TimeoutError" || error.name === "AbortError"));
			throw new ProviderError(
				timedOut ? 504 : 502,
				timedOut ? "Provider request timed out" : "Provider unreachable",
			);
		} finally {
			clearTimeout(timer);
			init?.signal?.removeEventListener("abort", onCallerAbort);
		}
	};
}

/** Build a fixed-origin JSON fetch callback with strict method, redirect, timeout and size bounds. */
export function createProviderRequest(
	origin: string,
	optionsOrFetch?: typeof fetch | ProviderRequestOptions,
): ProviderRequest {
	const fetchImpl =
		typeof optionsOrFetch === "function"
			? optionsOrFetch
			: (optionsOrFetch?.fetchImpl ?? fetch);
	const transport: ProviderRequestOptions | undefined =
		typeof optionsOrFetch === "function"
			? { fetchImpl: optionsOrFetch }
			: optionsOrFetch;
	const { hostname, port, protocol } = new URL(origin);
	const reachable =
		transport?.reachable ??
		(() =>
			// A replaced fetch has no real connection to ask about.
			transport?.fetchImpl || !isPrivateIpv4(hostname)
				? Promise.resolve(true)
				: isReachable(
						hostname,
						Number(port) || (protocol === "https:" ? 443 : 80),
					));
	const allowed = new Set(
		(typeof optionsOrFetch === "function"
			? DEFAULT_ALLOWED_METHODS
			: (optionsOrFetch?.allowedMethods ?? DEFAULT_ALLOWED_METHODS)
		).map((method) => method.toUpperCase()),
	);
	const timeoutMs = Math.max(
		1,
		Math.min(
			transport?.timeoutMs ?? REQUEST_TIMEOUT_MS,
			MAX_REQUEST_TIMEOUT_MS,
		),
	);

	return async (
		path: string,
		options?: ProviderRequestInit,
	): Promise<unknown> => {
		const href = resolveRelativePath(origin, path);
		const method = (options?.method ?? "GET").toUpperCase();
		if (!allowed.has(method)) {
			throw new ProviderError(400, "Unsupported provider request method");
		}
		const headers = sanitizeHeaders(options?.headers);
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = options?.signal
			? AbortSignal.any([timeout, options.signal])
			: timeout;

		let response: Response;
		try {
			response = await fetchImpl(href, {
				method,
				headers,
				body: method === "GET" || method === "HEAD" ? undefined : options?.body,
				redirect: "error",
				signal,
			});
		} catch (error) {
			if (error instanceof ProviderError) throw error;
			const timedOut =
				error instanceof DOMException &&
				(error.name === "TimeoutError" || error.name === "AbortError");
			const { code, syscall } = ((error as Error).cause ??
				error) as NodeJS.ErrnoException;
			throw new ProviderError(
				timedOut ? 504 : 502,
				timedOut ? "Provider request timed out" : "Provider unreachable",
				timedOut
					? // The caller giving up says nothing about the other end.
						!options?.signal?.aborted && !(await reachable())
					: // An error while reading or writing came after the connection was made.
						noAnswerCodes.has(code ?? "") &&
							!/^(?:read|write)$/.test(syscall ?? ""),
			);
		}

		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			throw new ProviderError(502, "Provider redirect rejected");
		}
		if (!response.ok) {
			await response.body?.cancel();
			throw new ProviderError(502, `Provider returned HTTP ${response.status}`);
		}
		options?.onHeaders?.(response.headers);
		if (response.status === 204 || method === "HEAD") {
			await response.body?.cancel();
			return null;
		}
		const raw = await readBoundedText(response, MAX_PROVIDER_RESPONSE_BYTES);
		try {
			return JSON.parse(raw) as unknown;
		} catch {
			throw new ProviderError(502, "Invalid JSON from provider");
		}
	};
}

/** A past ISO date, allowing five minutes of clock difference; anything else is not known. */
export function backupDate(value: unknown, now: number): string | null {
	if (
		typeof value !== "string" ||
		!z.iso.datetime({ offset: true }).safeParse(value).success
	)
		return null;
	const time = Date.parse(value);
	return Number.isFinite(time) && time <= now + 5 * 60_000
		? new Date(time).toISOString()
		: null;
}

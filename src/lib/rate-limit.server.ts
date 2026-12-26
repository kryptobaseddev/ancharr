import { BlockList, isIP } from "node:net";

/**
 * In-process fixed-window limits, shared through globalThis by every loaded copy of this module.
 * Password and second-factor checks count failures per client address, so a flood from one
 * address never keeps the owner out from another. The address is the socket peer; a forwarded
 * address counts only from a proxy listed in ANCHARR_TRUSTED_PROXIES or, when that is empty, the one
 * an administrator said yes to (trusted-proxy.server.ts). Passkey sign-in is not
 * limited, so the owner always has a way in.
 */
export type Limit = { max: number; windowMs: number };

type Window = { start: number; count: number };

/**
 * `hit(key)` returns the seconds to wait, or 0 when allowed; `undo(key)` takes one hit back;
 * `peek(key)` reads the current window without counting.
 */
export type Limiter = ((key: string) => number) & {
	undo(key: string): void;
	peek(key: string): { count: number; wait: number };
};

const storeKey = Symbol.for("ancharr.rate-limit");
const warnedKey = Symbol.for("ancharr.rate-limit.warned");
const proxiesKey = Symbol.for("ancharr.rate-limit.proxies");
/** Above this many windows the expired go first, then the oldest; a full map never refuses. */
const maxWindows = 10_000;

function sharedWindows(name: string): Map<string, Window> {
	const holder = globalThis as {
		[storeKey]?: Map<string, Map<string, Window>>;
	};
	holder[storeKey] ??= new Map();
	let windows = holder[storeKey].get(name);
	if (!windows) {
		windows = new Map();
		holder[storeKey].set(name, windows);
	}
	return windows;
}

/** Creates a limiter; a name shares its windows with every loaded copy. */
export function createLimiter(
	{ max, windowMs }: Limit,
	now = Date.now,
	name?: string,
): Limiter {
	const windows = name ? sharedWindows(name) : new Map<string, Window>();
	const hit = (key: string): number => {
		const t = now();
		let w = windows.get(key);
		if (!w || t - w.start >= windowMs) {
			// Re-inserted, so the map stays ordered oldest first.
			windows.delete(key);
			if (windows.size >= maxWindows) {
				for (const [k, v] of windows)
					if (t - v.start >= windowMs) windows.delete(k);
				for (const k of windows.keys()) {
					if (windows.size < maxWindows) break;
					windows.delete(k);
				}
			}
			w = { start: t, count: 0 };
			windows.set(key, w);
		}
		w.count += 1;
		return w.count > max ? Math.ceil((w.start + windowMs - t) / 1000) : 0;
	};
	return Object.assign(hit, {
		undo(key: string): void {
			const w = windows.get(key);
			if (w && w.count > 0 && now() - w.start < windowMs) w.count -= 1;
		},
		peek(key: string): { count: number; wait: number } {
			const w = windows.get(key);
			const t = now();
			return w && t - w.start < windowMs
				? { count: w.count, wait: Math.ceil((w.start + windowMs - t) / 1000) }
				: { count: 0, wait: 0 };
		},
	});
}

const minute = 60_000;
const failuresPerMinute = createLimiter(
	{ max: 10, windowMs: minute },
	Date.now,
	"failures-minute",
);
const failuresPerHour = createLimiter(
	{ max: 60, windowMs: 60 * minute },
	Date.now,
	"failures-hour",
);
/** Failures of everyone together; past this only addresses that failed themselves wait. */
const allFailures = createLimiter(
	{ max: 300, windowMs: minute },
	Date.now,
	"failures-all",
);
const setup = createLimiter({ max: 20, windowMs: minute });
const actions = createLimiter({ max: 60, windowMs: minute });

// Password and second-factor checks; passkey and session routes stay unlimited.
const guessable =
	/\/(sign-in\/email|two-factor\/verify-(totp|backup-code|otp))$/;

/** Ancharr's own paths; Better Auth's limiter leaves them alone. */
export const guardedAuthPaths = [
	"/sign-in/email",
	"/two-factor/verify-totp",
	"/two-factor/verify-backup-code",
	"/two-factor/verify-otp",
] as const;

/** The header that carries the client address to Better Auth; any value a client sends is replaced. */
export const clientAddressHeader = "x-ancharr-client";

/** One IP address without the IPv4-mapped prefix, or undefined. */
export function plainAddress(value: string | undefined): string | undefined {
	const ip = value?.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
	return ip && isIP(ip) ? ip : undefined;
}

function readTrustedProxies(): BlockList {
	const list = new BlockList();
	for (const entry of (process.env.ANCHARR_TRUSTED_PROXIES ?? "").split(",")) {
		const [address, bits, extra] = entry.trim().split("/");
		if (!address) continue;
		const ip = plainAddress(address);
		const family = ip && isIP(ip) === 6 ? "ipv6" : "ipv4";
		const prefix = bits === undefined ? undefined : Number(bits);
		if (
			!ip ||
			extra !== undefined ||
			(prefix !== undefined &&
				!(
					Number.isInteger(prefix) &&
					prefix >= 0 &&
					prefix <= (family === "ipv6" ? 128 : 32)
				))
		)
			throw new Error(
				"ANCHARR_TRUSTED_PROXIES must list IP addresses or CIDR ranges, separated by commas",
			);
		if (prefix === undefined) list.addAddress(ip, family);
		else list.addSubnet(ip, prefix, family);
	}
	return list;
}

const trustedProxies = readTrustedProxies();
/** ANCHARR_TRUSTED_PROXIES names a proxy, so it alone decides and nobody is asked. */
export const proxiesFromSettings = trustedProxies.rules.length > 0;

function trusted(ip: string): boolean {
	return trustedProxies.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}

/**
 * The client's address: the socket peer, or, when the peer is a trusted proxy, the nearest
 * forwarded hop that is not a trusted proxy. Proxies such as NPM append the peer they saw, so a
 * value the client wrote itself stays to the left and is never read.
 */
export function clientAddress(
	request: Request,
	peer: string | undefined,
	onUntrustedProxy?: (peer: string) => void,
	/** An administrator said yes to this peer, and it is still the same proxy. */
	peerTrusted = false,
): string {
	const from = plainAddress(peer);
	if (!from) return "unknown";
	const forwarded = request.headers.get("x-forwarded-for");
	if (forwarded !== null && (peerTrusted || trusted(from))) {
		const hops = forwarded.split(",");
		for (let i = hops.length - 1; i >= 0; i--) {
			const hop = plainAddress(hops[i]);
			if (!hop) break;
			if (!trusted(hop)) return hop;
		}
	} else if (forwarded !== null) {
		const flags = globalThis as {
			[warnedKey]?: true;
			[proxiesKey]?: Set<string>;
		};
		if (!flags[warnedKey]) {
			flags[warnedKey] = true;
			console.warn(
				"Sign-in limits cannot tell clients behind the reverse proxy apart: open Admin settings through the proxy and answer the question there, or set ANCHARR_TRUSTED_PROXIES to its address.",
			);
		}
		// Each peer once: whether it is a proxy worth naming is the caller's to decide.
		flags[proxiesKey] ??= new Set();
		if (flags[proxiesKey].size < 100 && !flags[proxiesKey].has(from)) {
			flags[proxiesKey].add(from);
			// A notice is advice: no sign-in ever fails because recording it did.
			try {
				onUntrustedProxy?.(from);
			} catch {
				console.error("[ancharr] Could not record the untrusted proxy notice");
			}
		}
	}
	return from;
}

/** IPv6 clients are counted by their /64 network. */
function counterKey(ip: string): string {
	if (isIP(ip) !== 6) return ip;
	const [head = "", tail = ""] = ip.toLowerCase().split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	const groups = ip.includes("::")
		? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]
		: left;
	return `${groups
		.slice(0, 4)
		.map((group) => Number.parseInt(group, 16).toString(16))
		.join(":")}::/64`;
}

function tooMany(retryAfter: number, body: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status: 429,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			"Retry-After": String(retryAfter),
		},
	});
}

const waitMessage = "Too many attempts. Wait a minute, then try again.";

/**
 * Runs a Better Auth request with the client address attached. Password and second-factor
 * attempts each hold a place in their address's allowance until answered; a success gives it back.
 */
export async function guardAuthRequest(
	request: Request,
	peer: string | undefined,
	handler: (request: Request) => Promise<Response>,
	/** Called once per peer, with the socket address of a peer that forwards but is not trusted. */
	onUntrustedProxy?: (peer: string) => void,
	/** Whether an administrator trusts this socket address as the proxy, asked when it forwards. */
	isTrustedProxy?: (address: string) => Promise<boolean>,
): Promise<Response> {
	const from = plainAddress(peer);
	let peerTrusted = false;
	if (from && !proxiesFromSettings && request.headers.has("x-forwarded-for"))
		// No sign-in fails because this could not be read; the peer then counts as itself.
		peerTrusted = (await isTrustedProxy?.(from).catch(() => false)) ?? false;
	const address = clientAddress(request, peer, onUntrustedProxy, peerTrusted);
	const headers = new Headers(request.headers);
	headers.set(clientAddressHeader, address);
	// Built from its parts: srvx hands routes a request class undici cannot copy.
	const forwarded = new Request(request.url, {
		method: request.method,
		headers,
		body: request.body,
		signal: request.signal,
		duplex: "half",
	} as RequestInit);
	if (
		request.method !== "POST" ||
		!guessable.test(new URL(request.url).pathname.replace(/\/+$/, ""))
	)
		return handler(forwarded);
	const key = counterKey(address);
	const failedBefore = failuresPerMinute.peek(key).count > 0;
	const everyone = allFailures.peek("all");
	const wait =
		Math.max(failuresPerMinute(key), failuresPerHour(key)) ||
		(failedBefore && everyone.count >= 300 ? everyone.wait : 0);
	if (wait) {
		failuresPerMinute.undo(key);
		failuresPerHour.undo(key);
		return tooMany(wait, { code: "TOO_MANY_REQUESTS", message: waitMessage });
	}
	const response = await handler(forwarded);
	if (response.status < 400) {
		failuresPerMinute.undo(key);
		failuresPerHour.undo(key);
	} else allFailures("all");
	return response;
}

/** Limits first-owner setup attempts, which carry the one-time setup code. */
export function limitSetupRequest(): Response | null {
	const wait = setup("setup");
	return wait ? tooMany(wait, { error: waitMessage }) : null;
}

/** Limits each signed-in admin's proposals and approvals. */
export function limitActionRequest(userId: string): Response | null {
	const wait = actions(userId);
	return wait
		? tooMany(wait, {
				error: "Too many actions in a minute. Wait a moment, then try again.",
			})
		: null;
}

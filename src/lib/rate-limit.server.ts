import { BlockList, isIP } from "node:net";
import type Database from "better-sqlite3";

/**
 * Fixed-window rate limits, shared through globalThis by every loaded copy of this module
 * (or backed by SQLite when ANCHARR_RATE_LIMIT_STORAGE=database for multi-process deployments).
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
const sqliteSlotKey = Symbol.for("ancharr.rate-limit.sqlite");
const warnedKey = Symbol.for("ancharr.rate-limit.warned");
const proxiesKey = Symbol.for("ancharr.rate-limit.proxies");
/** Above this many windows the expired go first, then the oldest; a full map never refuses. */
const maxWindows = 10_000;

type SqliteLimiterSlot = {
	db: Database.Database;
	limiters: Map<string, Limiter>;
};

type SharedRoot = Map<string, Map<string, Window>> & {
	[sqliteSlotKey]?: SqliteLimiterSlot;
};

function sharedRoot(): SharedRoot {
	const holder = globalThis as { [storeKey]?: SharedRoot };
	holder[storeKey] ??= new Map();
	return holder[storeKey];
}

function sharedWindows(name: string): Map<string, Window> {
	const root = sharedRoot();
	let windows = root.get(name);
	if (!windows) {
		windows = new Map();
		root.set(name, windows);
	}
	return windows;
}

function activeSqliteLimiter(name: string | undefined): Limiter | undefined {
	if (!name) return undefined;
	const slot = sharedRoot()[sqliteSlotKey];
	if (!slot || !slot.db.open) return undefined;
	return slot.limiters.get(name);
}

/** Creates an in-memory limiter; a name shares its windows (and SQLite override) with every loaded copy. */
export function createLimiter(
	{ max, windowMs }: Limit,
	now = Date.now,
	name?: string,
): Limiter {
	const fallback = new Map<string, Window>();
	const getWindows = () => (name ? sharedWindows(name) : fallback);
	const hit = (key: string): number => {
		const sqliteBacked = activeSqliteLimiter(name);
		if (sqliteBacked) return sqliteBacked(key);
		const windows = getWindows();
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
			const sqliteBacked = activeSqliteLimiter(name);
			if (sqliteBacked) {
				sqliteBacked.undo(key);
				return;
			}
			const w = getWindows().get(key);
			if (w && w.count > 0 && now() - w.start < windowMs) w.count -= 1;
		},
		peek(key: string): { count: number; wait: number } {
			const sqliteBacked = activeSqliteLimiter(name);
			if (sqliteBacked) return sqliteBacked.peek(key);
			const w = getWindows().get(key);
			const t = now();
			return w && t - w.start < windowMs
				? { count: w.count, wait: Math.ceil((w.start + windowMs - t) / 1000) }
				: { count: 0, wait: 0 };
		},
	});
}

/**
 * Creates a SQLite-backed fixed-window limiter for shared / multi-process deployments
 * (`ANCHARR_RATE_LIMIT_STORAGE=database`). Uses immediate transactions so concurrent processes
 * share accurate counters and prune expired windows safely.
 */
export function createSqliteLimiter(
	db: Database.Database,
	{ max, windowMs }: Limit,
	bucket: string,
	now = Date.now,
): Limiter {
	// ancharr_rate_limit is provisioned centrally in src/db/index.ts.
	const selectRow = db.prepare(
		"SELECT window_start, count FROM ancharr_rate_limit WHERE bucket = ? AND key = ?",
	);
	const upsertRow = db.prepare(
		`INSERT INTO ancharr_rate_limit (bucket, key, window_start, count)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(bucket, key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`,
	);
	const pruneExpired = db.prepare(
		"DELETE FROM ancharr_rate_limit WHERE bucket = ? AND window_start <= ?",
	);

	const hitTx = db.transaction((key: string): number => {
		const t = now();
		const row = selectRow.get(bucket, key) as
			| { window_start: number; count: number }
			| undefined;
		let start = t;
		let count = 1;
		if (row && t - row.window_start < windowMs) {
			start = row.window_start;
			count = row.count + 1;
		} else {
			pruneExpired.run(bucket, t - windowMs);
		}
		upsertRow.run(bucket, key, start, count);
		return count > max ? Math.ceil((start + windowMs - t) / 1000) : 0;
	});

	const undoTx = db.transaction((key: string): void => {
		const t = now();
		const row = selectRow.get(bucket, key) as
			| { window_start: number; count: number }
			| undefined;
		if (row && row.count > 0 && t - row.window_start < windowMs) {
			upsertRow.run(bucket, key, row.window_start, row.count - 1);
		}
	});

	const hit = (key: string): number => hitTx.immediate(key);
	return Object.assign(hit, {
		undo(key: string): void {
			undoTx.immediate(key);
		},
		peek(key: string): { count: number; wait: number } {
			const t = now();
			const row = selectRow.get(bucket, key) as
				| { window_start: number; count: number }
				| undefined;
			return row && t - row.window_start < windowMs
				? {
						count: row.count,
						wait: Math.ceil((row.window_start + windowMs - t) / 1000),
					}
				: { count: 0, wait: 0 };
		},
	});
}

const minute = 60_000;
const failuresPerMinute: Limiter = createLimiter(
	{ max: 10, windowMs: minute },
	Date.now,
	"failures-minute",
);
const failuresPerHour: Limiter = createLimiter(
	{ max: 60, windowMs: 60 * minute },
	Date.now,
	"failures-hour",
);
/** Failures of everyone together; past this only addresses that failed themselves wait. */
const allFailures: Limiter = createLimiter(
	{ max: 300, windowMs: minute },
	Date.now,
	"failures-all",
);
const sensitiveLimiter: Limiter = createLimiter(
	{ max: 6, windowMs: minute },
	Date.now,
	"sensitive-minute",
);
/** Wrong device codes one account may try in a minute; a code has a trillion possibilities. */
export const wrongDeviceCodes: Limiter = createLimiter(
	{ max: 10, windowMs: minute },
	Date.now,
	"device-user-code",
);
const setup = createLimiter({ max: 20, windowMs: minute });
const actions = createLimiter({ max: 60, windowMs: minute });

/**
 * Switch Ancharr's auth rate limiters onto SQLite-backed shared storage across every loaded
 * copy when ANCHARR_RATE_LIMIT_STORAGE=database is configured for multi-process deployments.
 */
export function enableSqliteAuthRateLimits(db: Database.Database): void {
	const limiters = new Map<string, Limiter>([
		[
			"failures-minute",
			createSqliteLimiter(db, { max: 10, windowMs: minute }, "failures-minute"),
		],
		[
			"failures-hour",
			createSqliteLimiter(
				db,
				{ max: 60, windowMs: 60 * minute },
				"failures-hour",
			),
		],
		[
			"failures-all",
			createSqliteLimiter(db, { max: 300, windowMs: minute }, "failures-all"),
		],
		[
			"sensitive-minute",
			createSqliteLimiter(db, { max: 6, windowMs: minute }, "sensitive-minute"),
		],
		[
			"device-user-code",
			createSqliteLimiter(
				db,
				{ max: 10, windowMs: minute },
				"device-user-code",
			),
		],
	]);
	sharedRoot()[sqliteSlotKey] = { db, limiters };
}

// Password and second-factor checks; passkey and session routes stay unlimited.
const guessable =
	/\/(sign-in\/(email|username|phone-number)|verify-password|two-factor\/verify-(totp|backup-code|otp))$/;

const sensitivePostPaths = new Set([
	"/request-password-reset",
	"/reset-password",
	"/send-verification-email",
	"/change-email",
	"/change-password",
	"/delete-user",
	"/sign-in/anonymous",
	"/sign-in/magic-link",
	"/email-otp/send-verification-otp",
	"/sign-in/email-otp",
	"/email-otp/request-password-reset",
	"/forget-password/email-otp",
	"/email-otp/reset-password",
	"/email-otp/verify-email",
	"/email-otp/check-verification-otp",
	"/email-otp/request-email-change",
	"/email-otp/change-email",
	"/phone-number/send-otp",
	"/phone-number/verify",
	"/phone-number/request-password-reset",
	"/phone-number/reset-password",
	"/two-factor/send-otp",
	"/one-tap/callback",
	"/device/code",
]);

const sensitiveGetPaths = new Set(["/magic-link/verify"]);

/** Ancharr's own failure-counted paths; Better Auth's limiter leaves them alone. */
export const guardedAuthPaths = [
	"/sign-in/email",
	"/sign-in/username",
	"/sign-in/phone-number",
	"/verify-password",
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

export function isTrustedProxyAddress(address: string | undefined): boolean {
	const ip = plainAddress(address);
	return ip !== undefined && trusted(ip);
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

function authSubpath(urlString: string): string {
	const pathname = new URL(urlString).pathname.replace(/\/+$/, "");
	return pathname.replace(/^\/api\/auth/, "");
}

/**
 * Runs a Better Auth request with the client address attached. Password and second-factor
 * attempts each hold a place in their address's allowance until answered; a success gives it back.
 * Delivery and redemption paths are also throttled per address.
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
	const path = authSubpath(request.url);
	const key = counterKey(address);

	if (request.method === "GET" && sensitiveGetPaths.has(path)) {
		const wait = sensitiveLimiter(`${key}:${path}`);
		if (wait)
			return tooMany(wait, { code: "TOO_MANY_REQUESTS", message: waitMessage });
		return handler(forwarded);
	}

	if (request.method !== "POST") return handler(forwarded);

	if (sensitivePostPaths.has(path)) {
		const wait = sensitiveLimiter(`${key}:${path}`);
		if (wait)
			return tooMany(wait, { code: "TOO_MANY_REQUESTS", message: waitMessage });
		return handler(forwarded);
	}

	if (!guessable.test(path)) return handler(forwarded);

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

/** Limits first-owner attempts of each client that already passed the origin and locality checks. */
export function limitSetupRequest(address: string): Response | null {
	const wait = setup(counterKey(address));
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

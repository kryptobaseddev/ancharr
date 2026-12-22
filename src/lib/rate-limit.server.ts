/**
 * In-process fixed-window limits. The hub runs as one process and never trusts forwarded
 * headers, so unauthenticated buckets are shared by every caller rather than keyed by IP:
 * a flood can delay sign-in for a minute, but it can never be used to guess passwords at
 * speed. Passkey sign-in is not limited, so the owner always has a way in.
 */
export type Limit = { max: number; windowMs: number };

type Window = { start: number; count: number };

/** Creates a limiter; `hit(key)` returns the seconds to wait, or 0 when allowed. */
export function createLimiter({ max, windowMs }: Limit, now = Date.now) {
	const windows = new Map<string, Window>();
	return function hit(key: string): number {
		const t = now();
		let w = windows.get(key);
		if (!w || t - w.start >= windowMs) {
			// shortcut: expired keys are dropped only when the map grows; fine for one hub's users
			if (windows.size > 1000) {
				for (const [k, v] of windows)
					if (t - v.start >= windowMs) windows.delete(k);
			}
			w = { start: t, count: 0 };
			windows.set(key, w);
		}
		w.count += 1;
		return w.count > max ? Math.ceil((w.start + windowMs - t) / 1000) : 0;
	};
}

const minute = 60_000;
const signIn = createLimiter({ max: 10, windowMs: minute });
const setup = createLimiter({ max: 20, windowMs: minute });
const actions = createLimiter({ max: 60, windowMs: minute });

// Password and second-factor checks; passkey and session routes stay unlimited.
const guessable =
	/\/(sign-in\/email|two-factor\/verify-(totp|backup-code|otp))$/;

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

/** Limits password and two-factor attempts on the Better Auth handler. */
export function limitAuthRequest(request: Request): Response | null {
	if (request.method !== "POST") return null;
	if (!guessable.test(new URL(request.url).pathname)) return null;
	const wait = signIn("sign-in");
	return wait
		? tooMany(wait, { code: "TOO_MANY_REQUESTS", message: waitMessage })
		: null;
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

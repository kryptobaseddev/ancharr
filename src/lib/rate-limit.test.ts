import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLimiter } from "./rate-limit.server";

const store = Symbol.for("ancharr.rate-limit");
const warned = Symbol.for("ancharr.rate-limit.warned");
const proxies = Symbol.for("ancharr.rate-limit.proxies");

beforeEach(() => {
	vi.resetModules();
	delete (globalThis as Record<symbol, unknown>)[store];
	delete (globalThis as Record<symbol, unknown>)[warned];
	delete (globalThis as Record<symbol, unknown>)[proxies];
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const auth = "http://localhost:3077/api/auth";
const post = (path: string, headers: Record<string, string> = {}) =>
	new Request(`${auth}${path}`, { method: "POST", headers, body: "{}" });
const status = (code: number) => async () =>
	new Response("{}", { status: code });

it("allows up to max per window, reports the wait, then opens again", () => {
	let t = 0;
	const hit = createLimiter({ max: 2, windowMs: 60_000 }, () => t);
	expect([hit("a"), hit("a")]).toEqual([0, 0]);
	t = 15_000;
	expect(hit("a")).toBe(45);
	expect(hit("b")).toBe(0);
	t = 60_000;
	expect(hit("a")).toBe(0);
});

it("keeps at most 10,000 windows: expired ones go first, then the oldest, and the newest refusals stay", () => {
	let t = 0;
	const hit = createLimiter({ max: 1, windowMs: 60_000 }, () => t);
	for (let i = 0; i < 10_000; i++) hit(`k${i}`);
	t = 1;
	expect(hit("new")).toBe(0);
	expect(hit("new")).toBeGreaterThan(0);
	expect(hit("k9999")).toBeGreaterThan(0);
	expect(hit("k0")).toBe(0);
	t = 61_000;
	expect(hit("later")).toBe(0);
	expect(hit("k9999")).toBe(0);
});

it("counts only failed password and two-factor attempts per address, with a readable 429, never passkeys or reads", async () => {
	const { guardAuthRequest } = await import("./rate-limit.server");
	for (let i = 0; i < 20; i++)
		expect(
			(
				await guardAuthRequest(
					post("/sign-in/email"),
					"192.168.1.20",
					status(200),
				)
			).status,
		).toBe(200);
	for (let i = 0; i < 5; i++) {
		expect(
			(
				await guardAuthRequest(
					post("/sign-in/email"),
					"192.168.1.20",
					status(401),
				)
			).status,
		).toBe(401);
		expect(
			(
				await guardAuthRequest(
					post("/two-factor/verify-totp"),
					"192.168.1.20",
					status(401),
				)
			).status,
		).toBe(401);
	}
	const limited = await guardAuthRequest(
		post("/two-factor/verify-backup-code"),
		"192.168.1.20",
		status(200),
	);
	expect(limited.status).toBe(429);
	expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
	expect(await limited.json()).toMatchObject({
		code: "TOO_MANY_REQUESTS",
		message: expect.stringMatching(/wait a minute/i),
	});
	for (let i = 0; i < 20; i++) {
		expect(
			(
				await guardAuthRequest(
					post("/passkey/verify-authentication"),
					"192.168.1.20",
					status(401),
				)
			).status,
		).toBe(401);
		expect(
			(
				await guardAuthRequest(
					new Request(`${auth}/get-session`),
					"192.168.1.20",
					status(200),
				)
			).status,
		).toBe(200);
	}
});

it("keeps the owner's sign-in open while another address floods it with junk", async () => {
	const { guardAuthRequest } = await import("./rate-limit.server");
	for (let i = 0; i < 30; i++)
		await guardAuthRequest(post("/sign-in/email"), "203.0.113.9", status(400));
	expect(
		(await guardAuthRequest(post("/sign-in/email"), "203.0.113.9", status(200)))
			.status,
	).toBe(429);
	expect(
		(
			await guardAuthRequest(
				post("/sign-in/email"),
				"192.168.1.20",
				status(200),
			)
		).status,
	).toBe(200);
	expect(
		(
			await guardAuthRequest(
				post("/two-factor/verify-totp"),
				"192.168.1.20",
				status(200),
			)
		).status,
	).toBe(200);
});

it("lets one address fail 10 times a minute and 60 an hour; the backstop is 300 a minute for all", async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: 0 });
	const { guardAuthRequest } = await import("./rate-limit.server");
	const fail = (peer: string) =>
		guardAuthRequest(post("/sign-in/email"), peer, status(401));
	for (let minute = 0; minute < 6; minute++) {
		vi.setSystemTime(minute * 61_000);
		for (let i = 0; i < 10; i++)
			expect((await fail("198.51.100.7")).status).toBe(401);
		expect((await fail("198.51.100.7")).status).toBe(429);
	}
	vi.setSystemTime(6 * 61_000);
	expect((await fail("198.51.100.7")).status).toBe(429);
	vi.setSystemTime(3_700_000);
	expect((await fail("198.51.100.7")).status).toBe(401);
});

it("past 300 failures a minute refuses only addresses that failed themselves; a clean one always gets its try", async () => {
	const { guardAuthRequest } = await import("./rate-limit.server");
	const fail = (peer: string) =>
		guardAuthRequest(post("/sign-in/email"), peer, status(401));
	for (let a = 0; a < 40; a++)
		for (let i = 0; i < 10; i++) await fail(`10.0.${a}.1`);
	expect(
		(
			await guardAuthRequest(
				post("/sign-in/email"),
				"192.168.1.20",
				status(200),
			)
		).status,
	).toBe(200);
	expect((await fail("10.0.41.1")).status).toBe(401);
	expect((await fail("10.0.41.1")).status).toBe(429);
	expect((await fail("10.0.39.1")).status).toBe(429);
});

it("counts /sign-in/email/ as /sign-in/email", async () => {
	const { guardAuthRequest } = await import("./rate-limit.server");
	for (let i = 0; i < 5; i++) {
		await guardAuthRequest(post("/sign-in/email/"), "203.0.113.9", status(401));
		await guardAuthRequest(
			post("/sign-in/email//"),
			"203.0.113.9",
			status(401),
		);
	}
	expect(
		(
			await guardAuthRequest(
				post("/sign-in/email/"),
				"203.0.113.9",
				status(401),
			)
		).status,
	).toBe(429);
});

it("lets no more than the allowance through while the first guesses are still being checked", async () => {
	const { guardAuthRequest } = await import("./rate-limit.server");
	let reached = 0;
	let release = (): void => undefined;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const slow = async () => {
		reached += 1;
		await held;
		return new Response("{}", { status: 401 });
	};
	const all = Array.from({ length: 25 }, () =>
		guardAuthRequest(post("/sign-in/email"), "203.0.113.9", slow),
	);
	await vi.waitFor(() => expect(reached).toBe(10));
	release();
	const codes = (await Promise.all(all)).map((r) => r.status);
	expect(codes.filter((c) => c === 429)).toHaveLength(15);
	expect(reached).toBe(10);
});

it("shares one count between the loaded copies of the module", async () => {
	const one = await import("./rate-limit.server");
	for (let i = 0; i < 10; i++)
		await one.guardAuthRequest(
			post("/sign-in/email"),
			"203.0.113.9",
			status(401),
		);
	vi.resetModules();
	const two = await import("./rate-limit.server");
	expect(
		(
			await two.guardAuthRequest(
				post("/sign-in/email"),
				"203.0.113.9",
				status(401),
			)
		).status,
	).toBe(429);
});

it("finds the browser behind NPM on the NAS and ignores an X-Forwarded-For the client forged", async () => {
	vi.stubEnv("ANCHARR_TRUSTED_PROXIES", "172.18.0.0/16, 127.0.0.1");
	const { clientAddress } = await import("./rate-limit.server");
	const from = (peer: string, xff?: string) =>
		clientAddress(
			new Request(auth, { headers: xff ? { "x-forwarded-for": xff } : {} }),
			peer,
		);
	// NPM appends the peer it saw to whatever the client sent.
	expect(from("172.18.0.5", "192.168.1.50")).toBe("192.168.1.50");
	expect(from("172.18.0.5", "6.6.6.6, 192.168.1.50")).toBe("192.168.1.50");
	expect(from("::ffff:127.0.0.1", "1.2.3.4, 192.168.1.51")).toBe(
		"192.168.1.51",
	);
	expect(from("172.18.0.5", "192.168.1.52, 172.18.0.9")).toBe("192.168.1.52");
	// A client that reaches the hub itself, or a hop that is not an address, proves nothing.
	expect(from("192.168.1.77", "6.6.6.6")).toBe("192.168.1.77");
	expect(from("172.18.0.5", "6.6.6.6, junk")).toBe("172.18.0.5");
	expect(from("172.18.0.5")).toBe("172.18.0.5");
});

it("counts an IPv6 network by its /64 and a mapped IPv4 as itself", async () => {
	const { guardAuthRequest } = await import("./rate-limit.server");
	for (let i = 0; i < 10; i++)
		await guardAuthRequest(
			post("/sign-in/email"),
			"2001:db8:1:2:aaaa::1",
			status(401),
		);
	expect(
		(
			await guardAuthRequest(
				post("/sign-in/email"),
				"2001:db8:1:2:bbbb::2",
				status(401),
			)
		).status,
	).toBe(429);
	expect(
		(
			await guardAuthRequest(
				post("/sign-in/email"),
				"2001:db8:1:3::1",
				status(401),
			)
		).status,
	).toBe(401);
	for (let i = 0; i < 10; i++)
		await guardAuthRequest(
			post("/sign-in/email"),
			"::ffff:192.168.1.9",
			status(401),
		);
	expect(
		(await guardAuthRequest(post("/sign-in/email"), "192.168.1.9", status(401)))
			.status,
	).toBe(429);
});

it("shares a counter of failures only when no trusted proxy is set, and says so once", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
	const { guardAuthRequest } = await import("./rate-limit.server");
	const viaGateway = (code: number, client: string) =>
		guardAuthRequest(
			post("/sign-in/email", { "x-forwarded-for": client }),
			"172.17.0.1",
			status(code),
		);
	for (let i = 0; i < 30; i++)
		expect((await viaGateway(200, "192.168.1.20")).status).toBe(200);
	for (let i = 0; i < 10; i++) await viaGateway(401, "203.0.113.9");
	expect((await viaGateway(200, "192.168.1.20")).status).toBe(429);
	expect(warn).toHaveBeenCalledTimes(1);
	expect(String(warn.mock.calls[0]?.[0])).toMatch(/ANCHARR_TRUSTED_PROXIES/);
});

it("reports an untrusted proxy once, by its socket address, never by a header", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.stubEnv("ANCHARR_TRUSTED_PROXIES", "172.18.0.5");
	const reported: string[] = [];
	const report = (peer: string) => reported.push(peer);
	const one = await import("./rate-limit.server");
	const ask = (
		guard: typeof one.guardAuthRequest,
		peer: string,
		xff?: string,
	) =>
		guard(
			new Request(`${auth}/get-session`, {
				headers: xff ? { "x-forwarded-for": xff } : {},
			}),
			peer,
			status(200),
			report,
		);
	await ask(one.guardAuthRequest, "172.18.0.5", "192.168.1.50");
	await ask(one.guardAuthRequest, "172.17.0.1");
	expect(reported).toEqual([]);
	await ask(one.guardAuthRequest, "::ffff:172.17.0.1", "6.6.6.6");
	vi.resetModules();
	const two = await import("./rate-limit.server");
	await ask(two.guardAuthRequest, "172.17.0.1", "6.6.6.8");
	await ask(two.guardAuthRequest, "172.17.0.2", "6.6.6.7");
	// Each peer once, so a stranger who sends the header first cannot hide the real proxy.
	expect(reported).toEqual(["172.17.0.1", "172.17.0.2"]);
});

it("never fails a sign-in because recording the notice failed", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const { guardAuthRequest } = await import("./rate-limit.server");
	const response = await guardAuthRequest(
		post("/sign-in/email", { "x-forwarded-for": "192.168.1.50" }),
		"172.18.0.1",
		status(200),
		() => {
			throw new Error("database is locked");
		},
	);
	expect(response.status).toBe(200);
	expect(error).toHaveBeenCalledTimes(1);
});

it("never fails a sign-in because the saved answer could not be read, and trusts nobody then", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	const { guardAuthRequest } = await import("./rate-limit.server");
	const seen: (string | null)[] = [];
	const response = await guardAuthRequest(
		post("/sign-in/email", { "x-forwarded-for": "192.168.1.50" }),
		"172.18.0.2",
		async (request) => {
			seen.push(request.headers.get("x-ancharr-client"));
			return new Response("{}");
		},
		undefined,
		async () => {
			throw new Error("database is locked");
		},
	);
	expect(response.status).toBe(200);
	expect(seen).toEqual(["172.18.0.2"]);
});

it("hands Better Auth the address it found, never one the client sent", async () => {
	vi.stubEnv("ANCHARR_TRUSTED_PROXIES", "172.18.0.5");
	const { guardAuthRequest } = await import("./rate-limit.server");
	const seen: (string | null)[] = [];
	const record = async (request: Request) => {
		seen.push(request.headers.get("x-ancharr-client"));
		return new Response(await request.text(), { status: 200 });
	};
	const forged = {
		"x-ancharr-client": "6.6.6.6",
		"x-forwarded-for": "192.168.1.50",
	};
	const echoed = await guardAuthRequest(
		post("/sign-in/email", forged),
		"172.18.0.5",
		record,
	);
	await guardAuthRequest(
		new Request(`${auth}/get-session`, { headers: forged }),
		"192.168.1.77",
		record,
	);
	expect(seen).toEqual(["192.168.1.50", "192.168.1.77"]);
	expect(await echoed.text()).toBe("{}");
});

it("passes on a server request that is not a native Request, body included", async () => {
	const { guardAuthRequest } = await import("./rate-limit.server");
	const native = post("/sign-in/email");
	// srvx hands routes its own request class, which undici cannot copy.
	const serverRequest = {
		url: native.url,
		method: native.method,
		headers: native.headers,
		body: native.body,
		signal: native.signal,
	} as unknown as Request;
	const echoed = await guardAuthRequest(
		serverRequest,
		"192.168.1.20",
		async (request) => new Response(await request.text()),
	);
	expect(await echoed.text()).toBe("{}");
});

it("refuses a trusted proxy setting it cannot read", async () => {
	vi.stubEnv("ANCHARR_TRUSTED_PROXIES", "npm.local");
	await expect(import("./rate-limit.server")).rejects.toThrow(
		/ANCHARR_TRUSTED_PROXIES/,
	);
});

it("limits each admin's actions separately and setup attempts as a whole", async () => {
	const { limitActionRequest, limitSetupRequest } = await import(
		"./rate-limit.server"
	);
	for (let i = 0; i < 60; i++) expect(limitActionRequest("u-admin")).toBeNull();
	expect(limitActionRequest("u-admin")?.status).toBe(429);
	expect(limitActionRequest("u-second")).toBeNull();
	for (let i = 0; i < 20; i++) expect(limitSetupRequest()).toBeNull();
	const setup = limitSetupRequest();
	expect(setup?.status).toBe(429);
	expect(await setup?.json()).toEqual({
		error: expect.stringMatching(/too many attempts/i),
	});
});

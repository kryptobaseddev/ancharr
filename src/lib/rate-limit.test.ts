import { beforeEach, expect, it, vi } from "vitest";
import { createLimiter } from "./rate-limit.server";

beforeEach(() => vi.resetModules());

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

it("limits password and two-factor attempts with a readable 429, but never passkeys or reads", async () => {
	const { limitAuthRequest } = await import("./rate-limit.server");
	const post = (p: string) =>
		limitAuthRequest(
			new Request(`http://localhost:3077/api/auth${p}`, { method: "POST" }),
		);
	for (let i = 0; i < 5; i++) {
		expect(post("/sign-in/email")).toBeNull();
		expect(post("/two-factor/verify-totp")).toBeNull();
	}
	expect(post("/sign-in/passkey")).toBeNull();
	expect(
		limitAuthRequest(new Request("http://localhost:3077/api/auth/get-session")),
	).toBeNull();
	const limited = post("/two-factor/verify-backup-code");
	expect(limited?.status).toBe(429);
	expect(Number(limited?.headers.get("Retry-After"))).toBeGreaterThan(0);
	expect(await limited?.json()).toMatchObject({
		code: "TOO_MANY_REQUESTS",
		message: expect.stringMatching(/wait a minute/i),
	});
	for (let i = 0; i < 20; i++) expect(post("/sign-in/passkey")).toBeNull();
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

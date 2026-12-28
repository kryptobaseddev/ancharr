import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";

/**
 * Route, method and role matrix for owner setup, push and unified actions (T021).
 * anonymous = no session, member = role "user", banned = disabled admin, admin = owner role.
 *
 * /api/setup   GET            anyone (reports needsSetup only)
 *              POST           configured HTTPS or direct localhost with one-time code (409 after enrollment)
 *              other          405
 * /api/setup?wizard, ?proxy   admin only, in wizard-request.test.ts and trusted-proxy.test.ts
 * /api/push    GET POST DELETE member or admin (401 anonymous, 403 banned or cross-site write)
 *              other          405 after the same guard
 * /api/actions GET POST       admin only (401 anonymous, 403 member, banned or cross-site write)
 *              other          405 after the same guard
 * /api/organization GET       any account (401 anonymous, 403 banned): what this person may open
 */

const synthetic = "synthetic-passphrase-42";
const identities = ["", "banned", "member", "admin"] as const;

afterEach(() => {
	vi.unstubAllEnvs();
	vi.doUnmock("#/lib/better-auth.server");
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	return dir;
}

async function closeWith(dir: string): Promise<void> {
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
}

function call(
	url: string,
	method: string,
	session: string,
	body?: unknown,
	origin: string | null = testOrigin,
): Request {
	const headers = sessionHeaders(session, origin);
	if (!["GET", "HEAD"].includes(method))
		headers.set("X-Ancharr-Expected-Organization", "home");
	return new Request(url, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

it("setup: GET is public, POST enrolls once and ignores member or admin sessions, other methods are 405", async () => {
	vi.resetModules();
	const origin = "http://localhost:3077";
	const dir = tempDir("ancharr-matrix-setup-");
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	await closeWith(dir);
	const { sqlite } = await import("#/db");
	const mod = await import("#/lib/better-auth.server");
	await mod.authReady;
	const setup = (method: string, body?: unknown, cookie = "") =>
		mod.handleSetup(
			new Request(`${origin}/api/setup`, {
				method,
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					...(cookie ? { Cookie: cookie } : {}),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
	const users = () =>
		(sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number })
			.n;
	const owner = {
		name: "Owner",
		email: "owner@example.test",
		password: synthetic,
	};
	const member = {
		name: "Member",
		email: "member@example.test",
		password: synthetic,
	};

	for (const method of ["PUT", "PATCH", "DELETE"])
		expect((await setup(method, owner)).status).toBe(405);
	expect(users()).toBe(0);
	expect(await (await setup("GET")).json()).toMatchObject({ needsSetup: true });
	expect(
		(
			await setup("POST", {
				...owner,
				setupCode: readFileSync(join(dir, ".setup-code"), "utf8").trim(),
			})
		).status,
	).toBe(201);
	await mod.auth.api.createUser({ body: { ...member, role: "user" } });

	const signIn = async (account: { email: string; password: string }) => {
		const response = await mod.auth.handler(
			new Request(`${origin}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: origin },
				body: JSON.stringify(account),
			}),
		);
		expect(response.status).toBe(200);
		return response.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.join("; ");
	};
	for (const cookie of ["", await signIn(member), await signIn(owner)]) {
		expect(await (await setup("GET", undefined, cookie)).json()).toMatchObject({
			needsSetup: false,
		});
		const again = await setup(
			"POST",
			{ ...owner, email: "another@example.test" },
			cookie,
		);
		expect(again.status).toBe(409);
		for (const method of ["PUT", "DELETE"])
			expect((await setup(method, owner, cookie)).status).toBe(405);
	}
	expect(users()).toBe(2);
	expect(
		sqlite
			.prepare(`SELECT COUNT(*) AS n FROM "user" WHERE role = 'admin'`)
			.get(),
	).toEqual({ n: 1 });
});

it("push: every method needs an active member or admin and a trusted origin for writes", async () => {
	vi.resetModules();
	stubAuth("home");
	const dir = tempDir("ancharr-matrix-push-");
	vi.stubEnv("VAPID_PUBLIC_KEY", "");
	vi.stubEnv("VAPID_PRIVATE_KEY", "");
	await closeWith(dir);
	const { sqlite } = await import("#/db");
	const { handlePushRequest } = await import("#/lib/push.server");
	const transport = vi.fn().mockResolvedValue({ statusCode: 201 });
	const url = `${testOrigin}/api/push`;
	const keys = {
		p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString(
			"base64url",
		),
		auth: Buffer.alloc(16, 9).toString("base64url"),
	};
	const endpointOf = (who: string) =>
		`https://fcm.googleapis.com/fcm/send/synthetic-${who}`;
	const push = (
		method: string,
		session: string,
		body?: unknown,
		origin?: string | null,
	) => handlePushRequest(call(url, method, session, body, origin), transport);
	const rows = () =>
		(
			sqlite.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get() as {
				n: number;
			}
		).n;

	for (const session of ["", "banned"]) {
		const expected = session ? 403 : 401;
		const endpoint = endpointOf(session || "anonymous");
		expect((await push("GET", session)).status).toBe(expected);
		expect(
			(await push("POST", session, { subscription: { endpoint, keys } }))
				.status,
		).toBe(expected);
		expect(
			(await push("POST", session, { action: "test", endpoint })).status,
		).toBe(expected);
		expect(
			(
				await push("POST", session, {
					action: "preferences",
					endpoint,
					events: [],
				})
			).status,
		).toBe(expected);
		expect((await push("DELETE", session, { endpoint })).status).toBe(expected);
		expect((await push("PUT", session, { endpoint })).status).toBe(expected);
	}
	for (const session of ["member", "admin"]) {
		const endpoint = endpointOf(session);
		for (const origin of [null, "https://evil.example.test"]) {
			expect(
				(
					await push(
						"POST",
						session,
						{ subscription: { endpoint, keys } },
						origin,
					)
				).status,
			).toBe(403);
			expect((await push("DELETE", session, { endpoint }, origin)).status).toBe(
				403,
			);
		}
		expect(rows()).toBe(session === "member" ? 0 : 1);
		expect((await push("GET", session)).status).toBe(200);
		expect(
			(await push("POST", session, { subscription: { endpoint, keys } }))
				.status,
		).toBe(201);
		expect(
			(
				await push("POST", session, {
					action: "preferences",
					endpoint,
					events: ["service-status"],
				})
			).status,
		).toBe(200);
		expect(
			(await push("POST", session, { action: "test", endpoint })).status,
		).toBe(200);
		expect((await push("PUT", session, { endpoint })).status).toBe(405);
		expect((await push("DELETE", session, { endpoint })).status).toBe(200);
		// Keep the admin row for the member's cross-account check below.
		if (session === "member")
			expect(
				(await push("POST", session, { subscription: { endpoint, keys } }))
					.status,
			).toBe(201);
	}
	// A member never reads, tests or deletes the admin's subscription.
	const adminEndpoint = endpointOf("admin");
	await push("POST", "admin", {
		subscription: { endpoint: adminEndpoint, keys },
	});
	expect(await (await push("GET", "member")).text()).not.toContain(
		adminEndpoint,
	);
	expect(
		(await push("POST", "member", { action: "test", endpoint: adminEndpoint }))
			.status,
	).toBe(404);
	await push("DELETE", "member", { endpoint: adminEndpoint });
	expect(
		sqlite
			.prepare(
				"SELECT user_id AS userId FROM push_subscriptions WHERE endpoint = ?",
			)
			.get(adminEndpoint),
	).toEqual({ userId: "u-admin" });
	expect(transport).toHaveBeenCalledTimes(2);
});

it("actions: every method and command shape is admin-only, cross-site writes are refused, other methods are 405", async () => {
	vi.resetModules();
	stubAuth("home");
	const dir = tempDir("ancharr-matrix-actions-");
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	await closeWith(dir);
	const { sqlite } = await import("#/db");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const url = `${testOrigin}/api/actions`;
	const act = (
		method: string,
		session: string,
		body?: unknown,
		origin?: string | null,
	) => handleActionRequest(call(url, method, session, body, origin));
	const commands = [
		{ action: "kb_record_fact", input: {} },
		{
			approve: "00000000-0000-4000-8000-000000000000",
			planHash: "0".repeat(64),
		},
		{ reviewAccess: { providerId: "missing", enabled: true } },
		{ downloadAccess: { providerId: "missing", enabled: true } },
		{ action: "download_control_transfer", input: {} },
		{ sceneAccess: { providerId: "missing", enabled: true } },
		{ action: "home_turn_on_scene", input: {} },
		{ routePreview: {} },
		{ routeSuggestion: {} },
		{ tailscaleTagPreview: {} },
		{
			reject: "00000000-0000-4000-8000-000000000000",
			planHash: "0".repeat(64),
		},
		{ undo: "00000000-0000-4000-8000-000000000000" },
		{ requestProgress: "00000000-0000-4000-8000-000000000000" },
	];
	const jobs = () =>
		(sqlite.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n;

	for (const session of identities.filter((s) => s !== "admin")) {
		const expected = session ? 403 : 401;
		expect((await act("GET", session)).status).toBe(expected);
		for (const body of commands)
			expect((await act("POST", session, body)).status).toBe(expected);
		for (const method of ["PUT", "DELETE"])
			expect((await act(method, session, {})).status).toBe(expected);
	}
	for (const origin of [null, "https://evil.example.test"])
		for (const body of commands)
			expect((await act("POST", "admin", body, origin)).status).toBe(403);

	expect((await act("GET", "admin")).status).toBe(200);
	for (const body of commands)
		expect([401, 403]).not.toContain((await act("POST", "admin", body)).status);
	for (const method of ["PUT", "DELETE", "PATCH"])
		expect((await act(method, "admin", {})).status).toBe(405);
	expect(jobs()).toBe(0);
});

it("organization: any account asks for its own, also one that manages nothing", async () => {
	vi.resetModules();
	stubAuth();
	await closeWith(tempDir("ancharr-matrix-organization-"));
	const { authorize } = await import("#/lib/auth.server");
	const url = `${testOrigin}/api/organization`;
	for (const [session, expected] of [
		["", 401],
		["banned", 403],
		["member", 200],
		["admin", 200],
	] as const) {
		const result = await authorize(call(url, "GET", session), "account");
		expect(result instanceof Response ? result.status : 200).toBe(expected);
	}
});

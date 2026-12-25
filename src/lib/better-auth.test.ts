import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

const origin = "http://localhost:3077";
const owner = {
	name: "Test Owner",
	email: "owner@example.test",
	password: "synthetic-passphrase-42",
};

afterEach(() => {
	vi.unstubAllEnvs();
});

async function openAuth({
	url = "http://127.0.0.1:3077",
	dir = "",
}: {
	url?: string;
	dir?: string;
} = {}) {
	// Each import opens only a disposable database and generated secret; pass dir to restart on it.
	vi.resetModules();
	const fresh = !dir;
	if (fresh) dir = mkdtempSync(join(tmpdir(), "ancharr-auth-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("BETTER_AUTH_URL", url);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		if (fresh) rmSync(dir, { recursive: true, force: true });
	});
	const mod = await import("./better-auth.server");
	await mod.authReady;
	const setup = (body?: unknown, headers: HeadersInit = {}) =>
		mod.handleSetup(
			new Request(`${mod.authOrigin}/api/setup`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: mod.authOrigin,
					...headers,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
	/** Owner details plus the one-time code the server wrote beside the database. */
	const withCode = (body: object) => ({
		...body,
		setupCode: readFileSync(join(dir, ".setup-code"), "utf8").trim(),
	});
	const call = (path: string, body?: unknown, cookie = "") =>
		mod.auth.handler(
			new Request(`${origin}/api/auth${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					Cookie: cookie,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
	return { dir, sqlite, mod, setup, withCode, call };
}

const cookieOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");

it("gives Better Auth's own limiter Ancharr's address and leaves Ancharr's paths to Ancharr", async () => {
	const { mod } = await openAuth();
	const { advanced, rateLimit } = mod.auth.options;
	expect(advanced?.ipAddress?.ipAddressHeaders).toEqual(["x-ancharr-client"]);
	expect(rateLimit?.customRules).toEqual({
		"/sign-in/email": false,
		"/two-factor/verify-totp": false,
		"/two-factor/verify-backup-code": false,
		"/two-factor/verify-otp": false,
	});
});

it("enrolls exactly one local owner, then signs in and out with a SQLite session", async () => {
	const { dir, mod, setup, withCode, call } = await openAuth();
	expect(mod.authOrigin).toBe(origin);
	expect(statSync(join(dir, ".better-auth-secret")).mode & 0o777).toBe(0o600);
	expect(await (await setup()).json()).toEqual({ needsSetup: true });

	const enrolled = withCode(owner);
	expect((await setup(enrolled, { Origin: "http://evil.test" })).status).toBe(
		403,
	);
	expect(
		(await setup(enrolled, { "Sec-Fetch-Site": "cross-site" })).status,
	).toBe(403);
	expect((await setup({ ...enrolled, password: "short" })).status).toBe(400);

	const results = await Promise.all([
		setup(enrolled),
		setup({ ...enrolled, email: "second@example.test" }),
	]);
	expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
	const created = results.find((r) => r.status === 201) as Response;
	expect((await created.json()).user).toMatchObject({
		email: owner.email,
		role: "admin",
	});
	expect((await setup(owner)).status).toBe(409);
	expect(await (await setup()).json()).toEqual({ needsSetup: false });

	const signIn = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(signIn.status).toBe(200);
	const cookie = cookieOf(signIn);
	const session = await (await call("/get-session", undefined, cookie)).json();
	expect(session.user).toMatchObject({ email: owner.email, role: "admin" });

	expect((await call("/sign-out", {}, cookie)).status).toBe(200);
	expect(
		await (await call("/get-session", undefined, cookie)).json(),
	).toBeNull();
});

it("refuses open signup and raw API-key routes", async () => {
	const { sqlite, setup, withCode, call } = await openAuth();
	const signUp = await call("/sign-up/email", {
		...owner,
		email: "intruder@example.test",
	});
	expect(signUp.status).toBe(400);
	expect(sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get()).toEqual({
		n: 0,
	});

	await setup(withCode(owner));
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	expect(
		(await call("/api-key/create", { name: "agent" }, cookie)).status,
	).toBe(403);
	expect((await call("/api-key/list", undefined, cookie)).status).toBe(403);
	expect(sqlite.prepare("SELECT COUNT(*) AS n FROM apikey").get()).toEqual({
		n: 0,
	});
});

it("rejects proxies and other hosts for localhost setup and limits request size", async () => {
	const { mod, setup, withCode } = await openAuth();
	const enrolled = withCode(owner);
	for (const [name, value] of [
		["Forwarded", "for=192.0.2.7"],
		["X-Forwarded-For", "192.0.2.7"],
		["X-Forwarded-Host", "ancharr.example.test"],
		["X-Real-IP", "192.0.2.7"],
	])
		expect((await setup(enrolled, { [name]: value })).status).toBe(403);
	const proxiedHost = await mod.handleSetup(
		new Request("http://ancharr.example.test/api/setup", {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: origin },
			body: JSON.stringify(enrolled),
		}),
	);
	expect(proxiedHost.status).toBe(403);
	expect((await setup({ ...enrolled, name: "x".repeat(5000) })).status).toBe(
		413,
	);
	expect(await (await setup()).json()).toEqual({ needsSetup: true });
	expect((await setup(enrolled)).status).toBe(201);

	const remote = await openAuth({ url: "https://ancharr.example.test" });
	const response = await remote.mod.handleSetup(
		new Request("http://localhost:3077/api/setup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "https://ancharr.example.test",
			},
			body: JSON.stringify(owner),
		}),
	);
	expect(response.status).toBe(403);
	expect((await response.json()).error).toContain("HTTPS");
	expect(await (await remote.setup()).json()).toEqual({ needsSetup: true });
});

it("enrolls once through the configured HTTPS host with the private code", async () => {
	const host = "ancharr.example.test:8443";
	const url = `https://${host}`;
	const { mod, dir, withCode } = await openAuth({ url });
	const enrolled = withCode(owner);
	const post = (headers = {}, body: object = enrolled) =>
		mod.handleSetup(
			new Request(`http://${host}/api/setup`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: url,
					Host: host,
					"X-Forwarded-Proto": "https",
					"X-Forwarded-For": "192.0.2.7",
					...headers,
				},
				body: JSON.stringify(body),
			}),
		);
	for (const headers of [
		{ Origin: "" },
		{ Origin: "https://ancharr.example.test" },
		{ Host: "other.example.test" },
		{ "Sec-Fetch-Site": "same-site" },
		{ "X-Forwarded-Proto": "http" },
	])
		expect((await post(headers)).status).toBe(403);
	expect(await (await post({}, owner)).json()).toMatchObject({
		codeRequired: true,
	});
	expect((await post({}, { ...owner, setupCode: "wrong" })).status).toBe(403);
	expect((await post()).status).toBe(201);
	expect(existsSync(join(dir, ".setup-code"))).toBe(false);
	expect((await post()).status).toBe(409);
});

it("never allows a non-local HTTP origin to enroll an owner", async () => {
	const { setup, withCode } = await openAuth({
		url: "http://nas.example.test",
	});
	expect(
		(await setup(withCode(owner), { "X-Forwarded-Proto": "https" })).status,
	).toBe(403);
});

it("requires the one-time code even from a same-origin localhost browser on a loopback peer, then removes it", async () => {
	// A same-host forwarder (ssh -L, socat) adds no proxy headers and makes a remote browser
	// look like this one, so nothing about the request may replace the code.
	const { dir, setup } = await openAuth();
	const file = join(dir, ".setup-code");
	expect(statSync(file).mode & 0o777).toBe(0o600);
	const code = readFileSync(file, "utf8").trim();
	const local = { "Sec-Fetch-Site": "same-origin" };
	const missing = await setup(owner, local);
	expect(missing.status).toBe(403);
	expect(missing.headers.get("Cache-Control")).toBe("no-store");
	expect(await missing.json()).toMatchObject({ codeRequired: true });
	expect((await setup({ ...owner, setupCode: "wrong" }, local)).status).toBe(
		403,
	);
	expect(await (await setup()).json()).toEqual({ needsSetup: true });
	expect((await setup({ ...owner, setupCode: code }, local)).status).toBe(201);
	expect(existsSync(file)).toBe(false);
	expect(
		(await setup({ ...owner, email: "b@example.test", setupCode: code }, local))
			.status,
	).toBe(409);
	expect(existsSync(file)).toBe(false);
});

it("releases a setup claim stranded by a crash on restart and keeps an enrolled owner", async () => {
	const first = await openAuth();
	first.sqlite.prepare("INSERT INTO ancharr_owner_setup (id) VALUES (1)").run();
	expect(await (await first.setup()).json()).toEqual({ needsSetup: false });

	const restarted = await openAuth({ dir: first.dir });
	expect(await (await restarted.setup()).json()).toEqual({ needsSetup: true });
	expect((await restarted.setup(restarted.withCode(owner))).status).toBe(201);

	const again = await openAuth({ dir: first.dir });
	expect(await (await again.setup()).json()).toEqual({ needsSetup: false });
	expect(
		again.sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get(),
	).toEqual({ n: 1 });
	expect(existsSync(join(first.dir, ".setup-code"))).toBe(false);
});

it("keeps an active admin when concurrent demotions, bans or removals race past the hook", async () => {
	const { mod, sqlite, setup, withCode, call } = await openAuth();
	expect((await setup(withCode(owner))).status).toBe(201);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const second = await mod.auth.api.createUser({
		body: {
			name: "Second",
			email: "second@example.test",
			password: owner.password,
			role: "admin",
		},
	});
	const ids = (
		sqlite.prepare('SELECT id FROM "user" ORDER BY email').all() as {
			id: string;
		}[]
	).map((u) => u.id);
	const activeAdmins = () =>
		(
			sqlite
				.prepare(
					`SELECT COUNT(*) AS n FROM "user" WHERE role = 'admin' AND banned IS NOT 1`,
				)
				.get() as { n: number }
		).n;

	// Both demotions pass the read-then-write hook together; the trigger stops the second write.
	const results = await Promise.all(
		ids.map((userId) =>
			call("/admin/set-role", { userId, role: "user" }, cookie),
		),
	);
	expect(results.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
	expect(activeAdmins()).toBe(1);

	// Direct writes are held to the same invariant.
	const [last] = sqlite
		.prepare(`SELECT id FROM "user" WHERE role = 'admin'`)
		.all() as { id: string }[];
	for (const statement of [
		`UPDATE "user" SET role = 'user' WHERE id = ?`,
		`UPDATE "user" SET banned = 1 WHERE id = ?`,
		`DELETE FROM "user" WHERE id = ?`,
	])
		expect(() => sqlite.prepare(statement).run(last.id)).toThrow(
			"Keep at least one active admin",
		);
	expect(activeAdmins()).toBe(1);

	// Promotions and changes to other accounts still work.
	const other = ids.find((id) => id !== last.id) as string;
	sqlite.prepare(`UPDATE "user" SET role = 'admin' WHERE id = ?`).run(other);
	sqlite.prepare(`UPDATE "user" SET role = 'user' WHERE id = ?`).run(last.id);
	expect(activeAdmins()).toBe(1);
	expect(second.user.email).toBe("second@example.test");
});

it("allows a proxy-attested LAN setup once without exposing the proof", async () => {
	const { setup, dir } = await openAuth({ url: "https://hub.example.test" });
	const file = join(dir, ".lan-setup.sha256");
	const proof = randomBytes(32).toString("hex");
	const lan = { "X-Forwarded-Proto": "https", "X-Ancharr-Enrollment": proof };
	const spoofed = { "X-Real-IP": "10.0.0.2", "X-Forwarded-For": "10.0.0.2" };
	expect((await setup(owner, lan)).status).toBe(403);
	writeFileSync(file, createHash("sha256").update(proof).digest("hex"), {
		mode: 0o600,
	});
	for (const headers of [
		spoofed,
		{ ...lan, "X-Ancharr-Enrollment": "a".repeat(64) },
		{ ...lan, "X-Forwarded-Proto": "http" },
		{ ...lan, Origin: "https://wrong.example.test" },
	]) {
		expect((await setup(owner, headers)).status).toBe(403);
	}
	expect(await (await setup(undefined, spoofed)).json()).toEqual({
		needsSetup: true,
	});
	expect(await (await setup(undefined, lan)).json()).toEqual({
		needsSetup: true,
		localSetup: true,
	});
	expect((await setup(owner, lan)).status).toBe(201);
	expect(existsSync(file)).toBe(false);
	expect(existsSync(join(dir, ".setup-code"))).toBe(false);
	expect((await setup(owner, lan)).status).toBe(409);
	expect(await (await setup(undefined, lan)).json()).toEqual({
		needsSetup: false,
	});
});

it("uses the environment only once and never reopens ownership even if the wizard restarts", async () => {
	vi.stubEnv("ANCHARR_FIRST_RUN", "false");
	const first = await openAuth();
	const file = join(first.dir, "wizard.json");
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ enabled: false });
	expect((await first.setup(first.withCode(owner))).status).toBe(403);
	vi.stubEnv("ANCHARR_FIRST_RUN", "true");
	const next = await openAuth({ dir: first.dir });
	expect(await (await next.setup()).json()).toEqual({ needsSetup: false });
	writeFileSync(file, '{"enabled":"true"}');
	expect((await next.setup(next.withCode(owner))).status).toBe(403);
	writeFileSync(file, '{"enabled":true}');
	expect((await next.setup(next.withCode(owner))).status).toBe(201);
	const { handleWizard } = await import("./wizard-request.server");
	const signIn = await next.call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	const cookie = cookieOf(signIn);
	const toggle = (enabled: boolean, authCookie = cookie, source = origin) =>
		handleWizard(
			new Request(origin + "/api/setup?wizard", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: source,
					Cookie: authCookie,
				},
				body: JSON.stringify({ enabled }),
			}),
		);
	expect((await toggle(false, "")).status).toBe(401);
	expect((await toggle(false, cookie, "https://wrong.test")).status).toBe(403);
	expect((await toggle(false)).status).toBe(200);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ enabled: false });
	expect((await toggle(true)).status).toBe(200);
	const restart = await openAuth({ dir: first.dir });
	expect(await (await restart.setup()).json()).toEqual({ needsSetup: false });
	expect((await restart.setup(owner)).status).toBe(409);
	expect(existsSync(join(first.dir, ".setup-code"))).toBe(false);
});

import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { madeByPerson, sessionOrigin } from "./person";

const origin = "http://localhost:3077";
const password = "synthetic-passphrase-42";
const home = "http://192.168.1.50:8123";
const sceneId = "scene.movie_night";
const entityId = `scene:${sceneId}`;
const pin = "482915";

afterEach(() => vi.unstubAllEnvs());

/** The real sign-in, journal and PIN file, with a made-up Home Assistant that has one scene. */
async function setup() {
	vi.resetModules();
	vi.doUnmock("#/lib/better-auth.server");
	const dir = mkdtempSync(join(tmpdir(), "ancharr-pins-http-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	const { db, sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const auth = await import("#/lib/better-auth.server");
	await auth.authReady;
	const owner = { name: "Owner", email: "owner@example.test", password };
	const member = { name: "Member", email: "member@example.test", password };
	expect(
		(
			await auth.handleSetup(
				new Request(`${origin}/api/setup`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: origin,
						Host: "localhost:3077",
					},
					body: JSON.stringify(owner),
				}),
				"127.0.0.1",
			)
		).status,
	).toBe(201);
	await auth.auth.api.createUser({ body: { ...member, role: "user" } });
	const signIn = async ({ email }: { email: string }) => {
		const response = await auth.auth.handler(
			new Request(`${origin}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: origin },
				body: JSON.stringify({ email, password }),
			}),
		);
		expect(response.status).toBe(200);
		return response.headers
			.getSetCookie()
			.map((cookie) => cookie.split(";")[0])
			.join("; ");
	};
	const cookies = { owner: await signIn(owner), member: await signIn(member) };
	const idOf = ({ email }: { email: string }) =>
		sqlite
			.prepare<[string], string>('SELECT id FROM "user" WHERE email = ?')
			.pluck()
			.get(email) as string;

	const sceneOf = (id: string, name: string) => ({
		entity_id: id,
		state: "2026-12-26T20:00:00.000000+00:00",
		attributes: { friendly_name: name, entity_id: ["light.lamps"] },
	});
	const scenes = [
		sceneOf(sceneId, "Movie night"),
		sceneOf("scene.morning", "Morning"),
	];
	const ha = {
		starts: true,
		status: 200,
		onRead: async () => undefined as unknown,
	};
	const writes: unknown[] = [];
	const fetchImpl = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		if ((init?.method ?? "GET") === "POST") {
			const body = JSON.parse(String(init?.body)) as { entity_id: string };
			writes.push(body);
			const scene = scenes.find(
				({ entity_id }) => entity_id === body.entity_id,
			);
			if (scene && ha.starts) scene.state = "2026-12-27T21:00:00.000000+00:00";
			return ha.status === 200
				? Response.json([])
				: new Response("", { status: ha.status });
		}
		await ha.onRead();
		return Response.json(
			scenes.find(({ entity_id }) => String(input).endsWith(entity_id)),
		);
	}) as typeof fetch;
	const { providers } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	const { readMedia } = await import("#/lib/adapters/media.server");
	const config = { driver: "home-assistant" as const, baseUrl: home };
	const connect = async (id: string) =>
		db
			.insert(providers)
			.values({
				id,
				kind: "home",
				name: "Home",
				enabled: true,
				...config,
				configJson: JSON.stringify({
					credentialsEnc: sealSecret(
						JSON.stringify({ token: "synthetic" }),
						`provider:${id}`,
					),
					reading: {
						ok: true,
						checkedAt: new Date().toISOString(),
						detail: "",
						items: await readMedia(config, async () => scenes),
					},
				}),
			})
			.run();
	await connect("home-1");

	const { handlePinRequest } = await import("./http.server");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const request = (path: string, who: keyof typeof cookies, body?: unknown) =>
		new Request(`${origin}${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: origin,
				Cookie: cookies[who],
				"X-Ancharr-Expected-Organization": "home",
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	const pins = (who: keyof typeof cookies, body?: unknown, query = "") =>
		handlePinRequest(request(`/api/pins${query}`, who, body));
	const act = (body: unknown) =>
		handleActionRequest(request("/api/actions", "owner", body), { fetchImpl });
	const propose = async (scene = sceneId, providerId = "home-1") =>
		(
			await (
				await act({
					action: "home_turn_on_scene",
					input: { providerId, sceneId: scene },
				})
			).json()
		).job as { id: string; planHash: string };
	await act({ sceneAccess: { providerId: "home-1", enabled: true } });
	const check = (
		job: { id: string; planHash: string },
		code: string,
		requestId: string,
		userId = idOf(owner),
	) =>
		pins("owner", {
			check: {
				entityId,
				userId,
				pin: code,
				job: job.id,
				planHash: job.planHash,
				requestId,
			},
		});
	const approve = (
		job: { id: string; planHash: string },
		proof?: { grant: string; requestId: string },
	) => act({ approve: job.id, planHash: job.planHash, pin: proof });
	return {
		sqlite,
		pins,
		act,
		propose,
		check,
		approve,
		writes,
		ha,
		connect,
		cookies,
		signIn: async (who: keyof typeof cookies) => {
			cookies[who] = await signIn(who === "owner" ? owner : member);
		},
		auth: auth.auth,
		ids: { owner: idOf(owner), member: idOf(member) },
	};
}

it("turns on a protected scene only with a PIN check for that very plan, once", async () => {
	const t = await setup();
	expect(
		(await t.pins("owner", { set: { userId: t.ids.owner, pin } })).status,
	).toBe(200);
	expect(
		(await t.pins("owner", { protect: { entityId, secure: true } })).status,
	).toBe(200);
	const listed = await (
		await t.act({ action: "home_list_scenes", input: {} })
	).json();
	expect(listed.result.scenes).toMatchObject([
		{ sceneId: "scene.morning", pin: false },
		{ sceneId, pin: true },
	]);

	const job = await t.propose();
	const other = await t.propose("scene.morning");
	expect(other.id).not.toBe(job.id);
	await t.pins("owner", {
		protect: { entityId: "scene:scene.morning", secure: true },
	});
	expect((await t.approve(job)).status).toBe(403);
	const requestId = crypto.randomUUID();
	expect(
		(await t.approve(job, { grant: "x".repeat(43), requestId })).status,
	).toBe(403);
	const wrong = await t.check(job, "111111", requestId);
	expect(wrong.status).toBe(403);
	expect(await wrong.json()).toMatchObject({ remaining: 2 });

	// A check for one plan does not open another, and is used up by the try.
	const { grant } = await (await t.check(job, pin, requestId)).json();
	expect((await t.approve(other, { grant, requestId })).status).toBe(403);
	expect((await t.approve(job, { grant, requestId })).status).toBe(403);
	expect(t.writes).toEqual([]);

	const again = crypto.randomUUID();
	const fresh = await (await t.check(job, pin, again)).json();
	const done = await t.approve(job, { grant: fresh.grant, requestId: again });
	expect((await done.json()).job).toMatchObject({ status: "succeeded" });
	expect(
		(await t.approve(job, { grant: fresh.grant, requestId: again })).status,
	).not.toBe(200);
	expect(t.writes).toEqual([{ entity_id: sceneId }]);
	expect(
		JSON.stringify(t.sqlite.prepare("SELECT * FROM audit_log").all()),
	).not.toContain(pin);
}, 60_000);

it("asks nothing for a scene without the rule, and locks after three wrong PINs", async () => {
	const t = await setup();
	expect((await t.approve(await t.propose())).status).toBe(200);
	expect(t.writes).toHaveLength(1);
	await t.pins("owner", { set: { userId: t.ids.owner, pin } });
	await t.pins("owner", { protect: { entityId, secure: true } });
	const job = await t.propose();
	for (const status of [403, 403, 429, 429])
		expect((await t.check(job, "111111", crypto.randomUUID())).status).toBe(
			status,
		);
	expect((await t.check(job, pin, crypto.randomUUID())).status).toBe(429);
	expect((await t.pins("owner", { resetLockout: t.ids.owner })).status).toBe(
		200,
	);
	expect((await t.check(job, pin, crypto.randomUUID())).status).toBe(200);
}, 60_000);

it("leaves PIN settings to an owner with a recent sign-in, and a machine's session out", async () => {
	const t = await setup();
	const set = { set: { userId: t.ids.member, pin } };
	expect((await t.pins("member", set)).status).toBe(403);
	expect(
		(await t.pins("member", { protect: { entityId, secure: false } })).status,
	).toBe(403);
	expect((await t.pins("owner", set)).status).toBe(200);
	expect(
		(await t.pins("member", { changeOwn: { current: pin, pin: "739164" } }))
			.status,
	).toBe(200);
	// A check is only good for an approval, which a member cannot give.
	expect(
		(
			await t.pins(
				"member",
				undefined,
				`?entity=${encodeURIComponent(entityId)}`,
			)
		).status,
	).toBe(403);
	expect(
		(
			await t.pins("member", {
				check: {
					entityId,
					userId: t.ids.member,
					pin: "739164",
					job: crypto.randomUUID(),
					planHash: "a".repeat(64),
					requestId: crypto.randomUUID(),
				},
			})
		).status,
	).toBe(403);
	const people = await (
		await t.pins("owner", undefined, `?entity=${encodeURIComponent(entityId)}`)
	).json();
	expect(people).toMatchObject({
		people: [{ id: t.ids.member, name: "Member", length: 6 }],
	});
	expect(await (await t.pins("member")).json()).toMatchObject({
		available: true,
		owner: false,
		own: "on",
		people: [],
	});
	expect(await (await t.pins("owner")).json()).toMatchObject({
		owner: true,
		fresh: true,
		own: "none",
		people: [
			{ id: t.ids.owner, state: "none" },
			{ id: t.ids.member, state: "on", lockedUntil: 0 },
		],
	});
	expect(JSON.stringify(people)).not.toMatch(/hash|739164/);

	const change = { change: { userId: t.ids.member, pin } };
	expect((await t.pins("member", change)).status).toBe(403);
	const session = (sql: string, ...values: unknown[]) =>
		t.sqlite
			.prepare(`UPDATE session SET ${sql} WHERE userId = ?`)
			.run(...values, t.ids.owner);
	session("createdAt = ?", new Date(Date.now() - 11 * 60_000).toISOString());
	expect((await t.pins("owner", change)).status).toBe(403);
	session("createdAt = ?", new Date().toISOString());
	expect((await t.pins("owner", change)).status).toBe(200);
	for (const madeBy of ["/device/token", "/admin/impersonate-user", null]) {
		session("madeBy = ?", madeBy);
		expect((await t.pins("owner", change)).status).toBe(403);
	}
	session("madeBy = ?, impersonatedBy = ?", "/sign-in/email", t.ids.member);
	expect((await t.pins("owner", change)).status).toBe(403);
}, 60_000);

it("keeps a protected scene closed when the server loses its key", async () => {
	const t = await setup();
	await t.pins("owner", { set: { userId: t.ids.owner, pin } });
	await t.pins("owner", { protect: { entityId, secure: true } });
	const job = await t.propose();
	vi.stubEnv("ANCHARR_MASTER_KEY", "");
	expect(await (await t.pins("owner")).json()).toMatchObject({
		available: false,
		reason: "key",
		owner: true,
		people: [],
	});
	expect((await t.check(job, pin, crypto.randomUUID())).status).toBe(503);
	expect((await t.approve(job)).status).toBe(403);
	expect(t.writes).toEqual([]);
}, 60_000);

it("holds the rule for every connection that has the scene, also a new or a deleted one", async () => {
	const t = await setup();
	await t.pins("owner", { set: { userId: t.ids.owner, pin } });
	await t.pins("owner", { protect: { entityId, secure: true } });
	await t.connect("home-2");
	await t.act({ sceneAccess: { providerId: "home-2", enabled: true } });
	expect((await t.approve(await t.propose(sceneId, "home-2"))).status).toBe(
		403,
	);
	const job = await t.propose();
	t.sqlite.prepare("DELETE FROM providers WHERE id = 'home-1'").run();
	const requestId = crypto.randomUUID();
	const { grant } = await (await t.check(job, pin, requestId)).json();
	expect((await t.approve(job, { grant, requestId })).status).toBe(404);
	expect(t.writes).toEqual([]);
}, 60_000);

it("asks for a PIN when the rule was made while the scene was being read", async () => {
	const t = await setup();
	await t.pins("owner", { set: { userId: t.ids.owner, pin } });
	const job = await t.propose();
	t.ha.onRead = () => t.pins("owner", { protect: { entityId, secure: true } });
	expect((await t.approve(job)).status).toBe(403);
	expect(t.writes).toEqual([]);
}, 60_000);

it("says that an unclear result is unclear, and repeats nothing", async () => {
	const t = await setup();
	await t.pins("owner", { set: { userId: t.ids.owner, pin } });
	await t.pins("owner", { protect: { entityId, secure: true } });
	t.ha.starts = false;
	const job = await t.propose();
	const requestId = crypto.randomUUID();
	const { grant } = await (await t.check(job, pin, requestId)).json();
	const sent = await t.approve(job, { grant, requestId });
	expect((await sent.json()).job).toMatchObject({ status: "unverified" });
	expect((await t.approve(job, { grant, requestId })).status).toBe(504);
	expect(t.writes).toHaveLength(1);
}, 60_000);

it("does not remember a refused scene as done", async () => {
	const t = await setup();
	await t.pins("owner", { set: { userId: t.ids.owner, pin } });
	await t.pins("owner", { protect: { entityId, secure: true } });
	Object.assign(t.ha, { starts: false, status: 400 });
	const job = await t.propose();
	const requestId = crypto.randomUUID();
	const { grant } = await (await t.check(job, pin, requestId)).json();
	const sent = await t.approve(job, { grant, requestId });
	expect((await sent.json()).job).toMatchObject({ status: "failed" });
	const { default: Database } = await import("better-sqlite3");
	const { pinFile } = await import("./file.server");
	const db = new Database(pinFile, { readonly: true });
	expect(
		db.prepare("SELECT state FROM relay_pin_command").all(),
	).toContainEqual({
		state: "failed",
	});
	db.close();
	expect(t.writes).toHaveLength(1);
}, 60_000);

/** The code an authenticator shows now. */
function totp(uri: string): string {
	const secret = new URL(uri).searchParams.get("secret") ?? "";
	const bits = [...secret.replace(/=+$/, "")]
		.map((c) =>
			"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
				.indexOf(c)
				.toString(2)
				.padStart(5, "0"),
		)
		.join("");
	const key = Buffer.from(
		(bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)),
	);
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
	const mac = createHmac("sha1", key).update(counter).digest();
	const at = (mac.at(-1) ?? 0) & 15;
	return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(
		6,
		"0",
	);
}

it("lets no machine's session turn itself into a person's", async () => {
	vi.stubEnv("ANCHARR_ONE_TIME_TOKEN_AUTH", "true");
	vi.stubEnv("ANCHARR_BEARER_AUTH", "true");
	const t = await setup();
	const call = async (path: string, body?: unknown) => {
		const answer = await t.auth.handler(
			new Request(`${origin}/api/auth${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					Cookie: t.cookies.owner,
					"X-Ancharr-Expected-Organization": "home",
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
		const set = answer.headers.getSetCookie().map((c) => c.split(";")[0]);
		if (answer.ok && set.some((c) => c.includes("session_token=")))
			t.cookies.owner = set.join("; ");
		return answer;
	};
	const mark = (madeBy: string | null) =>
		t.sqlite
			.prepare("UPDATE session SET madeBy = ? WHERE userId = ?")
			.run(madeBy, t.ids.owner);
	const set = () => t.pins("owner", { set: { userId: t.ids.owner, pin } });

	expect((await call("/passkey/generate-register-options")).status).toBe(200);
	for (const madeBy of ["/device/token", null]) {
		mark(madeBy);
		for (const [path, body] of [
			["/passkey/generate-register-options"],
			["/change-email", { newEmail: "other@example.test" }],
			[
				"/admin/set-user-password",
				{ userId: t.ids.owner, newPassword: password },
			],
			[
				"/admin/create-user",
				{ name: "X", email: "x@example.test", password, role: "admin" },
			],
		] as const) {
			const answer = await call(path, body);
			expect(answer.status, path).toBe(403);
			expect(await answer.json()).toMatchObject({ code: "SESSION_NOT_FRESH" });
		}
	}

	// As a device sends it: in a header and without a cookie.
	mark("/device/token");
	const token = t.sqlite
		.prepare("SELECT token FROM session WHERE userId = ?")
		.pluck()
		.get(t.ids.owner) as string;
	const byHeader = (path: string, method = "GET", body?: unknown) =>
		new Request(`${origin}${path}`, {
			method,
			headers: {
				"Content-Type": "application/json",
				Origin: origin,
				Authorization: `Bearer ${token}`,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	expect(
		await (await t.auth.handler(byHeader("/api/auth/get-session"))).json(),
	).toMatchObject({ user: { id: t.ids.owner } });
	expect(
		(
			await t.auth.handler(
				byHeader("/api/auth/passkey/generate-register-options"),
			)
		).status,
	).toBe(403);

	// Where sign-in mail goes is as good as a way to sign in.
	const { handleAdminOAuthRequest } = await import("#/lib/admin-oauth.server");
	const settings = () =>
		handleAdminOAuthRequest(
			new Request(`${origin}/api/admin/oauth`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					Cookie: t.cookies.owner,
				},
				body: JSON.stringify({ action: "save-settings", settings: {} }),
			}),
		);
	const refused = await settings();
	expect(refused.status).toBe(403);
	expect(await refused.json()).toMatchObject({ code: "SESSION_NOT_FRESH" });
	mark("/sign-in/email");
	expect((await settings()).status).toBe(200);

	// A first authenticator replaces the session; it stays a machine's.
	mark("/device/token");
	const enrolled = await (
		await call("/two-factor/enable", { password })
	).json();
	const before = t.cookies.owner;
	expect(
		(await call("/two-factor/verify-totp", { code: totp(enrolled.totpURI) }))
			.status,
	).toBe(200);
	expect(t.cookies.owner).not.toBe(before);
	expect((await set()).status).toBe(403);

	// Whoever gets a one-time token gets this session with it.
	mark("/sign-in/email");
	expect((await call("/one-time-token/generate")).status).toBe(200);
	expect((await set()).status).toBe(403);
}, 60_000);

it("keeps what a session is when a new password replaces it", async () => {
	const t = await setup();
	const change = async (from: string, to: string) => {
		const answer = await t.auth.handler(
			new Request(`${origin}/api/auth/change-password`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					Cookie: t.cookies.owner,
				},
				body: JSON.stringify({
					currentPassword: from,
					newPassword: to,
					revokeOtherSessions: true,
				}),
			}),
		);
		expect(answer.status).toBe(200);
		t.cookies.owner = answer.headers
			.getSetCookie()
			.map((cookie) => cookie.split(";")[0])
			.join("; ");
	};
	const set = () => t.pins("owner", { set: { userId: t.ids.owner, pin } });
	const next = `${password}-next`;
	await change(password, next);
	expect((await set()).status).toBe(200);
	t.sqlite
		.prepare("UPDATE session SET madeBy = '/device/token' WHERE userId = ?")
		.run(t.ids.owner);
	await change(next, password);
	expect((await set()).status).toBe(403);
	expect(await (await t.pins("owner")).json()).toMatchObject({
		available: false,
		reason: "sign-in",
		own: "on",
	});
	await t.signIn("owner");
	expect((await t.pins("owner", { disable: t.ids.owner })).status).toBe(200);
	expect(
		t.sqlite
			.prepare("SELECT action, target FROM audit_log WHERE action LIKE 'pin.%'")
			.all(),
	).toEqual([
		{ action: "pin.enrolled", target: t.ids.owner },
		{ action: "pin.disabled", target: t.ids.owner },
	]);
}, 60_000);

it("takes the origin of a replaced session, never of a sign-in", () => {
	const machine = { madeBy: "/device/token" };
	expect(sessionOrigin("/two-factor/verify-totp", machine)).toBe(
		"/device/token",
	);
	expect(sessionOrigin("/two-factor/disable", machine)).toBe("/device/token");
	expect(sessionOrigin("/change-password", { madeBy: null })).toBeNull();
	expect(sessionOrigin("/two-factor/verify-totp", undefined)).toBe(
		"/two-factor/verify-totp",
	);
	expect(sessionOrigin("/sign-in/email", machine)).toBe("/sign-in/email");
	expect(madeByPerson("/two-factor/disable")).toBe(false);
});

it("knows the ways a person signs in, and nothing else", () => {
	for (const path of [
		"/sign-in/email",
		"/sign-in/username",
		"/two-factor/verify-totp",
		"/passkey/verify-authentication",
		"/callback/:id",
		"/oauth2/callback/:providerId",
	])
		expect(madeByPerson(path), path).toBe(true);
	for (const path of [
		"/device/token",
		"/admin/impersonate-user",
		"/sign-in/anonymous",
		"/one-time-token/verify",
		"/sign-in/email/more",
		"",
		null,
	])
		expect(madeByPerson(path), String(path)).toBe(false);
});

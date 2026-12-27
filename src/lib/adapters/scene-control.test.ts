import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
} from "#/lib/test-auth";

const TOKEN = "synthetic-home-token";
const ORIGIN = "http://192.168.1.50:8123";
const ID = "home-1";
const sceneId = "scene.movie_night";
const movieNight = { providerId: ID, sceneId };

afterEach(() => vi.unstubAllEnvs());

/** A Home Assistant with one scene; it fails closed on every other request. */
function fakeHome() {
	const home = {
		scene: {
			entity_id: sceneId,
			state: "2026-12-26T20:00:00.000000+00:00",
			attributes: {
				friendly_name: "Movie night",
				entity_id: ["light.lamps", "cover.shades", "lock.front_door"],
			},
		} as Record<string, unknown> | undefined,
		writes: [] as unknown[],
		reply: 200 as number | "timeout",
		starts: true,
		readable: true,
	};
	const fetchImpl = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKEN}`)
			return new Response("", { status: 401 });
		if (url.href === `${ORIGIN}/api/states/${sceneId}` && method === "GET")
			return !home.readable
				? new Response("", { status: 500 })
				: home.scene
					? Response.json(home.scene)
					: Response.json({ message: "Entity not found." }, { status: 404 });
		if (
			url.href === `${ORIGIN}/api/services/scene/turn_on` &&
			method === "POST"
		) {
			home.writes.push(JSON.parse(String(init?.body)));
			if (home.starts && home.scene)
				home.scene = {
					...home.scene,
					state: "2026-12-27T21:00:00.000000+00:00",
				};
			if (home.reply === "timeout")
				throw new DOMException("timed out", "TimeoutError");
			return home.reply === 200
				? Response.json([])
				: new Response("", { status: home.reply });
		}
		throw new Error(`Unexpected ${method} ${url.href}`);
	}) as typeof fetch;
	return { home, fetchImpl };
}

async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-scenes-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({ domain: "example.org", hosts: [], services: [] }),
	);
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { providers, jobs, auditLog } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const { readMedia } = await import("./media.server");
	const { home, fetchImpl } = fakeHome();
	const config = { driver: "home-assistant" as const, baseUrl: ORIGIN };
	const credentialsEnc = sealSecret(
		JSON.stringify({ token: TOKEN }),
		`provider:${ID}`,
	);
	/** The real reader: what it saves is what the page shows and the approval compares. */
	const saved = async (ok = true) =>
		JSON.stringify({
			credentialsEnc,
			reading: {
				ok,
				checkedAt: new Date().toISOString(),
				detail: "",
				items: ok ? await readMedia(config, async () => [home.scene]) : [],
			},
		});
	db.insert(providers)
		.values({
			id: ID,
			kind: "home",
			name: "Home",
			enabled: true,
			...config,
			configJson: await saved(),
		})
		.run();
	const call = (body: unknown, session = "admin") =>
		handleActionRequest(
			new Request("https://hub.example.org/api/actions", {
				method: "POST",
				headers: sessionHeaders(session),
				body: JSON.stringify(body),
			}),
			{ fetchImpl },
		);
	const access = (enabled: boolean, session?: string) =>
		call({ sceneAccess: { providerId: ID, enabled } }, session);
	const propose = async () =>
		(
			await (
				await call({ action: "home_turn_on_scene", input: movieNight })
			).json()
		).job;
	const approve = (job: { id: string; planHash: string }, session?: string) =>
		call({ approve: job.id, planHash: job.planHash }, session);
	const mcp = (
		name: string,
		args: unknown,
		key: string = testMcpKeys.propose,
	) =>
		handleMcpRequest(
			new Request("https://hub.example.org/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${key}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			}),
		);
	return {
		db,
		providers,
		home,
		check: async (ok?: boolean) => {
			db.update(providers)
				.set({ configJson: await saved(ok) })
				.run();
		},
		call,
		access,
		propose,
		approve,
		mcp,
		jobs: () => db.select().from(jobs).all(),
		audit: () => db.select().from(auditLog).all(),
	};
}

it("is off until an administrator allows it, and an agent can only propose", async () => {
	const t = await setup();
	expect(
		(await t.call({ action: "home_turn_on_scene", input: movieNight })).status,
	).toBe(409);
	expect((await t.access(true, "member")).status).toBe(403);
	expect((await t.access(true)).status).toBe(200);

	const listed = await (
		await t.call({ action: "home_list_scenes", input: {} })
	).json();
	expect(listed.result).toMatchObject({
		connections: [{ providerId: ID, controlsEnabled: true }],
		scenes: [
			{
				sceneId,
				name: "Movie night",
				// What opens the home comes first.
				changes: "lock.front_door, cover.shades, light.lamps",
				kinds: "lock, cover",
				known: true,
				reachable: true,
			},
		],
	});

	expect(
		(await t.mcp("home_turn_on_scene", movieNight, testMcpKeys.read)).status,
	).toBe(403);
	expect(
		await (await t.mcp("home_turn_on_scene", movieNight)).text(),
	).toContain("pending");
	const [job] = t.jobs();
	expect((await t.approve(job, "member")).status).toBe(403);
	expect((await t.approve(job, "")).status).toBe(401);
	expect(t.home.writes).toEqual([]);
});

it("turns a scene on once and reports the time Home Assistant gives", async () => {
	const t = await setup();
	await t.access(true);
	const job = await t.propose();
	const both = await Promise.all([t.approve(job), t.approve(job)]);
	expect(both.map(({ status }) => status)).toContain(200);
	const replay = await (await t.approve(job)).json();
	expect(replay.job).toMatchObject({
		status: "succeeded",
		result: {
			name: "Movie night",
			applied: "accepted",
			observed: "turned on",
			turnedOnAt: "2026-12-27T21:00:00.000000+00:00",
		},
	});
	expect(t.home.writes).toEqual([{ entity_id: sceneId }]);
	expect(JSON.stringify([t.jobs(), t.audit()])).not.toContain(TOKEN);
});

it.each([
	["a refusal", { reply: 403, starts: false }, "failed", "unchanged"],
	["a timeout", { reply: "timeout", starts: false }, "unverified", "unchanged"],
	[
		"a timeout after it started",
		{ reply: "timeout", starts: true },
		"unverified",
		"turned on",
	],
	["no new time", { reply: 200, starts: false }, "unverified", "unchanged"],
] as const)("never calls %s a success, and never repeats it", async (_name, answer, status, observed) => {
	const t = await setup();
	await t.access(true);
	const job = await t.propose();
	Object.assign(t.home, answer);
	expect((await (await t.approve(job)).json()).job).toMatchObject({
		status,
		result: { observed },
	});
	expect((await t.approve(job)).status).toBe(409);
	expect(t.home.writes).toHaveLength(1);
});

it("sends nothing when the scene, its connection or the permission changed", async () => {
	const t = await setup();
	await t.access(true);
	const original = t.home.scene;
	const attributes = original?.attributes as Record<string, unknown>;
	for (const scene of [
		{ ...original, attributes: { ...attributes, friendly_name: "Unlock" } },
		{
			...original,
			attributes: { ...attributes, entity_id: ["lock.back_door"] },
		},
		{ ...original, state: "unavailable" },
		undefined,
	]) {
		t.home.scene = original;
		const job = await t.propose();
		t.home.scene = scene;
		expect((await t.approve(job)).status).toBe(409);
	}
	t.home.scene = original;

	// An unreadable scene leaves the plan waiting.
	const waiting = await t.propose();
	t.home.readable = false;
	expect((await t.approve(waiting)).status).toBe(502);
	t.home.readable = true;
	await t.access(false);
	expect((await t.approve(waiting)).status).toBe(409);

	await t.access(true);
	t.db.update(t.providers).set({ baseUrl: "http://192.168.1.51:8123" }).run();
	expect((await t.approve(waiting)).status).toBe(409);
	expect(t.home.writes).toEqual([]);
});

it("notices a member that the page only counts, and names the kind of every hidden lock", async () => {
	const t = await setup();
	await t.access(true);
	const attributes = t.home.scene?.attributes as Record<string, unknown>;
	const covers = Array.from(
		{ length: 5 },
		(_, index) => `cover.living_room_window_shade_${index}`,
	);
	const now = (entity_id: string[]) => {
		t.home.scene = {
			...t.home.scene,
			attributes: { ...attributes, entity_id },
		};
	};
	const listed = async (entity_id: string[]) => {
		now(entity_id);
		await t.check();
		const answer = await t.call({ action: "home_list_scenes", input: {} });
		return (await answer.json()).result.scenes[0];
	};
	await listed([...covers, "light.hall"]);
	const job = await t.propose();
	now([...covers, "light.attic"]);
	expect((await t.approve(job)).status).toBe(409);

	expect(await listed([...covers, "lock.front_door"])).toMatchObject({
		changes: expect.stringMatching(/^lock\.front_door, .*, \+\d more$/),
		kinds: "lock, cover",
	});
	// A name too long to show still counts, and its kind is told.
	expect(
		await listed([`lock.${"a".repeat(120)}`, "script.unlock"]),
	).toMatchObject({ changes: "script.unlock, +1 more", kinds: "lock, script" });
	expect(t.home.writes).toEqual([]);
});

it("sends nothing while no check says what the scene switches", async () => {
	const t = await setup();
	await t.access(true);
	const job = await t.propose();
	await t.check(false);
	expect((await t.approve(job)).status).toBe(409);
	expect(t.home.writes).toEqual([]);
	// The plan waits for a check that says it again.
	await t.check();
	expect((await t.approve(job)).status).toBe(200);
	expect(t.home.writes).toHaveLength(1);
});

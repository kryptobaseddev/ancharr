import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testProof,
} from "#/lib/test-auth";

const TOKEN = "synthetic-overseerr-key";
const ORIGIN = "http://192.168.1.30:5055";
const PROVIDER = "seerr-1";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Synthetic Overseerr: only the documented request endpoints, all in memory. */
function fakeOverseerr(initial = 1) {
	const state = {
		origin: ORIGIN,
		status: initial,
		mediaType: "movie",
		tmdbId: 603,
		posts: [] as string[],
		postReply: 200 as number | "hang",
		media: {} as Record<string, unknown>,
		is4k: false,
		seasons: [] as { seasonNumber: number }[],
		servers: [{ id: 0, name: "Radarr" }] as unknown,
		reads: [] as string[],
	};
	const fetchImpl = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url = new URL(String(input));
		expect(url.origin).toBe(state.origin);
		expect(new Headers(init?.headers).get("x-api-key")).toBe(TOKEN);
		state.reads.push(url.pathname);
		if (url.pathname === "/api/v1/service/radarr")
			return Response.json(state.servers);
		if (url.pathname === "/api/v1/service/sonarr")
			return Response.json([{ id: 0, name: "Sonarr" }]);
		const match = /^\/api\/v1\/request\/(\d+)(?:\/(approve|decline))?$/.exec(
			url.pathname,
		);
		if (!match) return new Response("not found", { status: 404 });
		if (init?.method === "POST") {
			state.posts.push(url.pathname);
			if (state.postReply === "hang")
				throw new DOMException("timeout", "TimeoutError");
			if (state.postReply !== 200)
				return new Response("no", { status: state.postReply });
			state.status = match[2] === "approve" ? 2 : 3;
		}
		return Response.json({
			id: Number(match[1]),
			status: state.status,
			is4k: state.is4k,
			seasons: state.seasons,
			media: {
				mediaType: state.mediaType,
				tmdbId: state.tmdbId,
				...state.media,
			},
		});
	}) as typeof fetch;
	return { state, fetchImpl };
}

async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-overseerr-"));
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
	const reading = {
		ok: true,
		checkedAt: new Date().toISOString(),
		detail: "1 item reported.",
		items: [
			{
				id: "overseerr:request:7",
				name: "Movie request #7",
				kind: "request",
				status: "Pending",
				detail: "Movie",
				labels: {
					mediaType: "movie",
					tmdbId: "603",
					requestedBy: "Sam Example",
					folder: "/data/movies",
					manager: "Radarr",
					profile: "HD 1080p",
				},
			},
			{
				id: "overseerr:request:8",
				name: "Movie request #8",
				kind: "request",
				status: "Pending",
				detail: "Movie",
			},
		],
	};
	db.insert(providers)
		.values({
			id: PROVIDER,
			kind: "media",
			driver: "overseerr",
			name: "Seerr",
			baseUrl: ORIGIN,
			configJson: JSON.stringify({
				credentialsEnc: sealSecret(
					JSON.stringify({ token: TOKEN }),
					`provider:${PROVIDER}`,
				),
				reading,
			}),
		})
		.run();
	const fake = fakeOverseerr();
	const call = (body?: unknown, session = "admin") =>
		handleActionRequest(
			new Request("https://hub.example.org/api/actions", {
				method: body === undefined ? "GET" : "POST",
				headers: sessionHeaders(session),
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			{ fetchImpl: fake.fetchImpl },
		);
	const input = { providerId: PROVIDER, requestId: 7, decision: "approve" };
	const propose = async (args: unknown = input) =>
		(await call({ action: "overseerr_review_request", input: args })).json();
	return {
		...fake,
		call,
		propose,
		input,
		sqlite,
		rpc: (method: string, params: unknown, key: string = testMcpKeys.propose) =>
			handleMcpRequest(
				new Request("https://hub.example.org/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${key}`,
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
				}),
			),
		enable: (enabled = true) =>
			call({ reviewAccess: { providerId: PROVIDER, enabled } }),
		jobs: () => db.select().from(jobs).all(),
		audit: () => db.select().from(auditLog).all(),
	};
}

it("keeps reviews off by default, admin-only, and lists without provider calls", async () => {
	const t = await setup();
	const listed = await (
		await t.call({ action: "overseerr_list_requests", input: {} })
	).json();
	expect(listed.result.connections).toEqual([
		{
			providerId: PROVIDER,
			providerName: "Seerr",
			reviewsEnabled: false,
			lastCheck: "ok",
			checkedAt: expect.any(String),
		},
	]);
	expect(listed.result.requests).toEqual([
		expect.objectContaining({
			providerId: PROVIDER,
			requestId: 7,
			tmdbId: 603,
			requestedBy: "Sam Example",
			folder: "/data/movies",
			manager: "Radarr",
			profile: "HD 1080p",
			reviewsEnabled: false,
		}),
		expect.objectContaining({
			providerId: PROVIDER,
			requestId: 8,
			tmdbId: null,
		}),
	]);
	expect(
		(await t.call({ action: "overseerr_review_request", input: t.input }))
			.status,
	).toBe(409);
	expect(
		(
			await t.call(
				{ reviewAccess: { providerId: PROVIDER, enabled: true } },
				"member",
			)
		).status,
	).toBe(403);
	expect(
		(await t.call({ reviewAccess: { providerId: "missing", enabled: true } }))
			.status,
	).toBe(404);
	for (const extra of [
		{ baseUrl: "http://10.0.0.9" },
		{ token: "x" },
		{ path: "/api/v1/user" },
	])
		expect(
			(
				await t.call({
					action: "overseerr_review_request",
					input: { ...t.input, ...extra },
				})
			).status,
		).toBe(400);
	expect(t.state.posts).toEqual([]);
	// What members, routines, AI and agent keys read never says who asked or the folder.
	const { listPublicProviders } = await import("./registry.server");
	const shared = listPublicProviders()[0];
	const identity = {
		mediaType: "movie",
		tmdbId: "603",
		manager: "Radarr",
		profile: "HD 1080p",
	};
	expect(shared.reading?.items[0].labels).toEqual(identity);
	// Nor does the answer to a check, which the AI may ask for too.
	const { pollProvider } = await import("./registry.server");
	const labels = {
		...identity,
		requestedBy: "Sam Example",
		folder: "/data/movies",
	};
	const checked = await pollProvider(PROVIDER, {
		readMedia: async () => [
			{ id: "r", name: "Film", kind: "request", status: "Pending", labels },
		],
	});
	expect(checked.reading.items[0].labels).toEqual(identity);
});

it("proposes from MCP only with proposal scope and approves exactly once after a fresh recheck", async () => {
	const t = await setup();
	await t.enable();
	const denied = await t.rpc(
		"tools/call",
		{ name: "overseerr_review_request", arguments: t.input },
		testMcpKeys.read,
	);
	expect(denied.status).toBe(403);
	const proposed = await (
		await t.rpc("tools/call", {
			name: "overseerr_review_request",
			arguments: t.input,
		})
	).text();
	expect(proposed).toContain("pending");
	expect(proposed).not.toContain("planHash");
	const [job] = t.jobs();
	const approve = { approve: job.id, planHash: job.planHash };
	expect((await t.call(approve, "member")).status).toBe(403);
	const [first, second] = await Promise.all([t.call(approve), t.call(approve)]);
	// The loser of the claim gets 409, or a replay once the winner has settled.
	for (const response of [first, second])
		expect([200, 409]).toContain(response.status);
	const replay = await (await t.call(approve)).json();
	expect(replay.job).toMatchObject({
		status: "succeeded",
		result: {
			decision: "approve",
			mediaType: "movie",
			tmdbId: 603,
			applied: "accepted",
			observed: "approved",
		},
	});
	expect(replay.job.steps.map((s: { name: string }) => s.name)).toEqual([
		"preview",
		"approval",
		"apply",
		"apply",
		"verify",
	]);
	expect(t.state.posts).toEqual(["/api/v1/request/7/approve"]);
	expect(JSON.stringify([t.jobs(), t.audit()])).not.toContain(TOKEN);
});

it("follows an approved request with reads only, and says no more than Overseerr reports", async () => {
	const t = await setup();
	await t.enable();
	const { job } = await t.propose();
	const follow = async (id = job.id, session = "admin") => {
		const response = await t.call({ requestProgress: id }, session);
		return { status: response.status, body: await response.json() };
	};
	// Nothing to follow before the approval, and never for a member.
	expect((await follow()).status).toBe(404);
	await t.call({ approve: job.id, planHash: job.planHash });
	expect((await follow(job.id, "member")).status).toBe(403);
	expect((await follow("99999999-9999-4999-8999-999999999999")).status).toBe(
		404,
	);

	const posts = t.state.posts.length;
	t.state.reads = [];
	const checkedAt = expect.any(String);
	expect((await follow()).body.progress).toEqual({ failed: false, checkedAt });
	expect(t.state.reads).toEqual(["/api/v1/request/7"]);

	// A download of the 4K copy says nothing about this request.
	t.state.media = {
		status: 3,
		serviceId: 0,
		externalServiceId: 12,
		downloadStatus: [
			{ size: 100, sizeLeft: 25 },
			{ size: 100, sizeLeft: 75 },
		],
		downloadStatus4k: [{ size: 100, sizeLeft: 0 }],
	};
	expect((await follow()).body.progress).toEqual({
		failed: false,
		added: { manager: "Radarr" },
		downloads: { count: 2, percent: 50 },
		checkedAt,
	});
	t.state.is4k = true;
	expect((await follow()).body.progress).toEqual({
		failed: false,
		downloads: { count: 1, percent: 100 },
		checkedAt,
	});
	t.state.is4k = false;

	// Without the server's name it is still added; sizes that make no sense give no percentage.
	t.state.servers = "broken";
	t.state.media = {
		status: 5,
		serviceId: 0,
		externalServiceId: 12,
		downloadStatus: [{ size: 0, sizeLeft: 0 }],
	};
	expect((await follow()).body.progress).toEqual({
		failed: false,
		added: {},
		downloads: { count: 1 },
		library: "all",
		checkedAt,
	});
	t.state.status = 4;
	expect((await follow()).body.progress).toEqual({ failed: true, checkedAt });

	// Another title under the same number is not this request.
	t.state.tmdbId = 604;
	expect((await follow()).status).toBe(409);
	expect(t.state.posts).toHaveLength(posts);
});

it("never takes an earlier season for the one just approved", async () => {
	const t = await setup();
	await t.enable();
	const { sqlite } = t;
	t.state.mediaType = "tv";
	sqlite.exec(
		'UPDATE providers SET config_json = replace(config_json, \'"mediaType":"movie"\', \'"mediaType":"tv"\')',
	);
	const season = (seasonNumber: number, status: number) => ({
		seasonNumber,
		status,
	});
	// Season 1 is in the library and season 1 extras download; season 2 is asked for.
	t.state.seasons = [{ seasonNumber: 2 }];
	const media = {
		status: 4,
		serviceId: 0,
		externalServiceId: 12,
		downloadStatus: [
			{ size: 10, sizeLeft: 5, episode: { seasonNumber: 1 } },
			{ size: 10, sizeLeft: 5 },
		],
		seasons: [season(1, 5), season(2, 3)],
	};
	t.state.media = media;
	const { job } = await t.propose();
	await t.call({ approve: job.id, planHash: job.planHash });
	const follow = async () =>
		(await (await t.call({ requestProgress: job.id })).json()).progress;
	const checkedAt = expect.any(String);
	expect(await follow()).toEqual({
		failed: false,
		added: { manager: "Sonarr", before: true },
		checkedAt,
	});
	t.state.media = {
		...media,
		downloadStatus: [{ size: 10, sizeLeft: 4, episode: { seasonNumber: 2 } }],
		seasons: [season(1, 5), season(2, 4)],
	};
	expect(await follow()).toMatchObject({
		downloads: { count: 1, percent: 60 },
		library: "some",
	});
	// Every season asked for is there, though the series as a whole is not.
	t.state.media = { ...media, seasons: [season(1, 5), season(2, 5)] };
	expect(await follow()).toMatchObject({ library: "all" });
	// Removed and added again since: a new number, so this approval did it.
	t.state.media = { ...media, externalServiceId: 13 };
	expect((await follow()).added).toEqual({ manager: "Sonarr" });
	t.state.status = 4;
	expect(await follow()).toEqual({ failed: true, checkedAt });
});

it("marks the plan stale when Overseerr no longer reports it pending and sends nothing", async () => {
	const t = await setup();
	await t.enable();
	const { job } = await t.propose();
	t.state.status = 3;
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs()[0].status).toBe("stale");
	expect(t.state.posts).toEqual([]);
});

it("refuses requests without a media identity and goes stale when the live title differs", async () => {
	const t = await setup();
	await t.enable();
	expect(
		(
			await t.call({
				action: "overseerr_review_request",
				input: { ...t.input, requestId: 8 },
			})
		).status,
	).toBe(409);
	for (const change of [
		{ tmdbId: 604 },
		{ mediaType: "tv" },
		{ tmdbId: undefined },
	]) {
		t.state.mediaType = "movie";
		t.state.tmdbId = 603;
		const { job } = await t.propose();
		Object.assign(t.state, change);
		expect(
			(await t.call({ approve: job.id, planHash: job.planHash })).status,
		).toBe(409);
		expect(t.jobs().at(-1)?.status).toBe("stale");
	}
	expect(t.state.posts).toEqual([]);
});

it("voids the opt-in when the saved credential changes", async () => {
	const t = await setup();
	await t.enable();
	const { job } = await t.propose();
	t.sqlite.exec(
		"UPDATE providers SET config_json = json_set(config_json, '$.credentialsEnc', 'changed')",
	);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.state.posts).toEqual([]);
});

it("lets an admin revoke reviews when nothing is pending, the check failed or the key no longer opens", async () => {
	const t = await setup();
	await t.enable();
	t.sqlite.exec(
		'UPDATE providers SET config_json = json_set(config_json, \'$.reading\', json(\'{"ok":false,"checkedAt":"2026-01-01T00:00:00.000Z","detail":"Unreachable","items":[]}\'), \'$.credentialsEnc\', \'unreadable\')',
	);
	const listed = await (
		await t.call({ action: "overseerr_list_requests", input: {} })
	).json();
	expect(listed.result.requests).toEqual([]);
	expect(listed.result.connections).toEqual([
		expect.objectContaining({ providerId: PROVIDER, lastCheck: "failed" }),
	]);
	expect((await t.enable(false)).status).toBe(200);
	expect(
		t.sqlite.prepare("SELECT count(*) AS n FROM provider_write_grants").get(),
	).toEqual({ n: 0 });
	expect(t.audit().map((entry) => entry.action)).toContain(
		"overseerr.reviews.disable",
	);
	expect(t.state.posts).toEqual([]);
});

it("reviews requests of a connection saved by name, and asks again when its address changes", async () => {
	const t = await setup();
	const { sealSecret } = await import("#/lib/secrets.server");
	const { approveRanges } = await import(
		"#/lib/discovery/approved-scope.server"
	);
	const baseUrl = "http://seerr.home.example";
	const address = "192.168.1.31";
	approveRanges(
		[{ cidr: "192.168.1.0/24", kind: "lan" }],
		await testProof("ranges", "u-admin"),
	);
	t.state.origin = baseUrl;
	t.sqlite
		.prepare(
			"UPDATE providers SET base_url = ?, config_json = json_set(config_json, '$.pin', json(?), '$.credentialsEnc', ?)",
		)
		.run(
			baseUrl,
			JSON.stringify({ address, pinnedAt: new Date().toISOString() }),
			sealSecret(
				JSON.stringify({ token: TOKEN }),
				`provider:${PROVIDER}:${JSON.stringify([baseUrl, address, null])}`,
			),
		);
	expect((await t.enable()).status).toBe(200);
	const { job } = await t.propose();
	const body = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(body.job).toMatchObject({ status: "succeeded" });
	expect(t.state.posts).toEqual(["/api/v1/request/7/approve"]);

	t.sqlite.exec(
		"UPDATE providers SET config_json = json_set(config_json, '$.pin.address', '192.168.1.32')",
	);
	expect(
		(await t.call({ action: "overseerr_review_request", input: t.input }))
			.status,
	).toBe(409);
});

it("records an unanswered write as unverified, a refused one as failed, and never retries", async () => {
	const t = await setup();
	await t.enable();
	t.state.postReply = "hang";
	let { job } = await t.propose();
	let body = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(body.job).toMatchObject({
		status: "unverified",
		result: { applied: "unknown", observed: "pending" },
	});
	expect(t.state.posts).toHaveLength(1);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.state.posts).toHaveLength(1);
	t.state.postReply = 403;
	({ job } = await t.propose({ ...t.input, decision: "decline" }));
	body = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(body.job).toMatchObject({
		status: "failed",
		result: { applied: "rejected", observed: "pending" },
	});
	expect(t.state.posts).toHaveLength(2);
});

it("supports Overseerr view, approve, and decline proposals from Hub AI tools with owner plan-bound confirmation", async () => {
	const t = await setup();
	await t.enable();
	const { createAncharrAiTools } = await import("#/lib/mcp/tools");
	const tools = createAncharrAiTools();
	const listTool = tools.find(
		(tool) => tool.name === "overseerr_list_requests",
	);
	const reviewTool = tools.find(
		(tool) => tool.name === "overseerr_review_request",
	);
	expect(listTool?.execute).toBeDefined();
	expect(reviewTool?.execute).toBeDefined();

	const listed = (await listTool?.execute?.({})) as {
		requests: { requestId: number; reviewsEnabled: boolean }[];
	};
	expect(listed.requests).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ requestId: 7, reviewsEnabled: true }),
		]),
	);

	expect(JSON.stringify(listed)).not.toContain("Sam Example");

	// Propose decline from Hub AI -> pending only, zero outbound POSTs until admin approves.
	const declineProposal = (await reviewTool?.execute?.({
		providerId: PROVIDER,
		requestId: 7,
		decision: "decline",
	})) as { id: string; status: string };
	expect(declineProposal.status).toBe("pending");
	expect(t.state.posts).toEqual([]);

	const job = t.jobs().find((entry) => entry.id === declineProposal.id);
	expect(job?.actor).toBe("hub-ai");
	if (!job) throw new Error("Expected hub-ai decline job");

	const settled = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(settled.job).toMatchObject({
		status: "succeeded",
		result: { decision: "decline", applied: "accepted", observed: "declined" },
	});
	expect(t.state.posts).toEqual(["/api/v1/request/7/decline"]);
});

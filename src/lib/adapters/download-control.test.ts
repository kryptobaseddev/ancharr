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

const SAB_TOKEN = "synthetic-sabnzbd-key";
const SAB_ORIGIN = "http://192.168.1.40:8080";
const SAB_ID = "sab-1";

const NZB_USER = "synthetic-nzb-user";
const NZB_PASS = "synthetic-nzb-pass";
const NZB_ORIGIN = "http://192.168.1.41:6789";
const NZB_ID = "nzb-1";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

interface SabSlot {
	nzo_id: string;
	filename: string;
	status: string;
}

interface NzbGroup {
	NZBID: number;
	NZBName: string;
	Status: string;
}

/** In-memory synthetic SABnzbd + NZBGet transport; fails closed on any unexpected origin. */
function fakeDownloaders() {
	const sab = {
		slots: [
			{
				nzo_id: "SABnzbd_nzo_alpha1",
				filename: "Synthetic Movie (2026)",
				status: "Downloading",
			},
			{
				nzo_id: "SABnzbd_nzo_beta2",
				filename: "Synthetic Show S01E01",
				status: "Paused",
			},
		] as SabSlot[],
		reads: 0,
		writes: [] as {
			name: string | null;
			value: string | null;
			mode: string | null;
		}[],
		readError: null as null | "hang" | "http500" | "malformed",
		readAfterWriteError: null as null | "hang" | "malformed",
		failNextRead: false,
		writeReply: "ok" as "ok" | "false" | "http403" | "hang" | "no-transition",
	};

	const nzb = {
		groups: [
			{ NZBID: 42, NZBName: "Synthetic Documentary", Status: "DOWNLOADING" },
			{ NZBID: 43, NZBName: "Synthetic Archive", Status: "PAUSED" },
		] as NzbGroup[],
		reads: 0,
		writes: [] as { command: string; param: string; ids: number[] }[],
		readError: null as null | "hang" | "http500" | "malformed",
		readAfterWriteError: null as null | "hang" | "malformed",
		failNextRead: false,
		writeReply: "ok" as
			| "ok"
			| "ok-error-null"
			| "no-transition-error-null"
			| "false"
			| "false-error-null"
			| "rpc-error"
			| "rpc-error-null-result"
			| "http403"
			| "hang"
			| "no-transition",
		includeNullErrorOnRead: false,
	};

	const unexpectedCalls: string[] = [];

	const fetchImpl = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url = new URL(String(input));
		const method = (init?.method ?? "GET").toUpperCase();

		if (url.origin === SAB_ORIGIN) {
			if (url.pathname !== "/api")
				return new Response("not found", { status: 404 });
			if (method === "GET") {
				expect(url.searchParams.get("mode")).toBe("queue");
				expect(url.searchParams.get("output")).toBe("json");
				expect(url.searchParams.get("apikey")).toBe(SAB_TOKEN);
				sab.reads += 1;
				let err = sab.readError;
				if (sab.failNextRead) {
					sab.failNextRead = false;
					err = sab.readAfterWriteError;
				}
				if (err === "hang") throw new DOMException("timeout", "TimeoutError");
				if (err === "http500") return new Response("error", { status: 500 });
				if (err === "malformed") return Response.json({ unexpected: true });
				return Response.json({
					queue: {
						status: "Downloading",
						noofslots: sab.slots.length,
						slots: sab.slots,
					},
				});
			}
			if (method === "POST") {
				expect(new Headers(init?.headers).get("content-type")).toContain(
					"application/x-www-form-urlencoded",
				);
				const params = new URLSearchParams(String(init?.body ?? ""));
				expect(params.get("apikey")).toBe(SAB_TOKEN);
				expect(params.get("output")).toBe("json");
				const mode = params.get("mode");
				const name = params.get("name");
				const value = params.get("value");
				sab.writes.push({ mode, name, value });
				if (sab.readAfterWriteError) sab.failNextRead = true;
				if (sab.writeReply === "hang")
					throw new DOMException("timeout", "TimeoutError");
				if (sab.writeReply === "http403")
					return new Response("forbidden", { status: 403 });
				if (sab.writeReply === "false")
					return Response.json({ status: false, error: "rejected" });
				if (sab.writeReply === "ok") {
					const slot = sab.slots.find((entry) => entry.nzo_id === value);
					if (slot) {
						slot.status = name === "pause" ? "Paused" : "Downloading";
					}
				}
				return Response.json({ status: true, nzo_ids: value ? [value] : [] });
			}
			return new Response("method not allowed", { status: 405 });
		}

		if (url.origin === NZB_ORIGIN) {
			if (url.pathname !== "/jsonrpc" || method !== "POST")
				return new Response("not found", { status: 404 });
			const expectedAuth = `Basic ${Buffer.from(`${NZB_USER}:${NZB_PASS}`).toString("base64")}`;
			expect(new Headers(init?.headers).get("authorization")).toBe(
				expectedAuth,
			);
			const payload = JSON.parse(String(init?.body ?? "{}")) as {
				method?: string;
				params?: unknown[];
			};
			if (payload.method === "listgroups") {
				nzb.reads += 1;
				let err = nzb.readError;
				if (nzb.failNextRead) {
					nzb.failNextRead = false;
					err = nzb.readAfterWriteError;
				}
				if (err === "hang") throw new DOMException("timeout", "TimeoutError");
				if (err === "http500") return new Response("error", { status: 500 });
				if (err === "malformed") return Response.json({ bad: true });
				return Response.json(
					nzb.includeNullErrorOnRead
						? { version: "1.1", result: nzb.groups, error: null }
						: { result: nzb.groups },
				);
			}
			if (payload.method === "editqueue") {
				const [command, param, ids] = payload.params as [
					string,
					string,
					number[],
				];
				nzb.writes.push({ command, param, ids });
				if (nzb.readAfterWriteError) nzb.failNextRead = true;
				if (nzb.writeReply === "hang")
					throw new DOMException("timeout", "TimeoutError");
				if (nzb.writeReply === "http403")
					return new Response("forbidden", { status: 403 });
				if (nzb.writeReply === "false") return Response.json({ result: false });
				if (nzb.writeReply === "false-error-null")
					return Response.json({ version: "1.1", result: false, error: null });
				if (nzb.writeReply === "rpc-error")
					return Response.json({ error: { code: -1, message: "denied" } });
				if (nzb.writeReply === "rpc-error-null-result")
					return Response.json({
						version: "1.1",
						result: null,
						error: { code: -1, message: "denied" },
					});
				if (nzb.writeReply === "ok" || nzb.writeReply === "ok-error-null") {
					for (const targetId of ids) {
						const group = nzb.groups.find((entry) => entry.NZBID === targetId);
						if (group) {
							group.Status =
								command === "GroupPause" ? "PAUSED" : "DOWNLOADING";
						}
					}
				}
				if (
					nzb.writeReply === "ok-error-null" ||
					nzb.writeReply === "no-transition-error-null"
				) {
					return Response.json({ version: "1.1", result: true, error: null });
				}
				return Response.json({ result: true });
			}
			return new Response("unknown rpc", { status: 400 });
		}

		unexpectedCalls.push(`${method} ${url.href}`);
		return new Response("unexpected origin", { status: 500 });
	}) as typeof fetch;

	return { sab, nzb, unexpectedCalls, fetchImpl };
}

async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-downloads-"));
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
	const { providers, jobs, auditLog, providerWriteGrants } = await import(
		"#/db/schema"
	);
	const { sealSecret } = await import("#/lib/secrets.server");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");

	const checkedAt = new Date().toISOString();
	db.insert(providers)
		.values([
			{
				id: SAB_ID,
				kind: "downloader",
				driver: "sabnzbd",
				name: "SABnzbd",
				baseUrl: SAB_ORIGIN,
				enabled: true,
				configJson: JSON.stringify({
					credentialsEnc: sealSecret(
						JSON.stringify({ token: SAB_TOKEN }),
						`provider:${SAB_ID}`,
					),
					reading: {
						ok: true,
						checkedAt,
						detail: "3 items reported.",
						items: [
							{
								id: "sabnzbd:queue",
								name: "Download queue",
								kind: "service",
								status: "Downloading",
								detail: "2 jobs",
							},
							{
								id: "sabnzbd:transfer:SABnzbd_nzo_alpha1",
								name: "Synthetic Movie (2026)",
								kind: "transfer",
								status: "Downloading",
								detail: "500 MB · 0:10:00",
								progress: 60,
							},
							{
								id: "sabnzbd:transfer:SABnzbd_nzo_beta2",
								name: "Synthetic Show S01E01",
								kind: "transfer",
								status: "Paused",
								detail: "1.2 GB · 0:20:00",
								progress: 25,
							},
							{
								id: "sabnzbd:transfer:SABnzbd_nzo_post3",
								name: "Synthetic Unpacking Item",
								kind: "transfer",
								status: "Extracting",
								progress: 100,
							},
						],
					},
				}),
			},
			{
				id: NZB_ID,
				kind: "downloader",
				driver: "nzbget",
				name: "NZBGet",
				baseUrl: NZB_ORIGIN,
				enabled: true,
				configJson: JSON.stringify({
					credentialsEnc: sealSecret(
						JSON.stringify({ identity: NZB_USER, token: NZB_PASS }),
						`provider:${NZB_ID}`,
					),
					reading: {
						ok: true,
						checkedAt,
						detail: "3 items reported.",
						items: [
							{
								id: "nzbget:status",
								name: "Download status",
								kind: "service",
								status: "Running",
								detail: "2 queued",
							},
							{
								id: "nzbget:transfer:42",
								name: "Synthetic Documentary",
								kind: "transfer",
								status: "Downloading",
								progress: 45,
							},
							{
								id: "nzbget:transfer:43",
								name: "Synthetic Archive",
								kind: "transfer",
								status: "Paused",
								progress: 10,
							},
							{
								id: "nzbget:transfer:44",
								name: "Synthetic Unpack",
								kind: "transfer",
								status: "Unpacking",
								progress: 100,
							},
						],
					},
				}),
			},
			{
				id: "sonarr-1",
				kind: "arr",
				driver: "sonarr",
				name: "Sonarr",
				baseUrl: "http://192.168.1.42:8989",
				enabled: true,
				configJson: JSON.stringify({
					credentialsEnc: sealSecret(
						JSON.stringify({ token: "synthetic-sonarr-key" }),
						"provider:sonarr-1",
					),
					reading: {
						ok: true,
						checkedAt,
						detail: "1 item reported.",
						items: [
							{
								id: "sonarr:queue:9",
								name: "Synthetic Series S01E01",
								kind: "transfer",
								status: "Downloading",
								progress: 50,
							},
						],
					},
				}),
			},
			{
				id: "seerr-1",
				kind: "media",
				driver: "overseerr",
				name: "Seerr",
				baseUrl: "http://192.168.1.43:5055",
				enabled: true,
				configJson: JSON.stringify({
					credentialsEnc: sealSecret(
						JSON.stringify({ token: "synthetic-overseerr-key" }),
						"provider:seerr-1",
					),
					reading: { ok: true, checkedAt, detail: "0 items.", items: [] },
				}),
			},
		])
		.run();

	const fake = fakeDownloaders();
	const call = (
		body?: unknown,
		session = "admin",
		options?: { origin?: string | null; extraHeaders?: Record<string, string> },
	) => {
		const headers = sessionHeaders(session, options?.origin);
		if (options?.extraHeaders) {
			for (const [k, v] of Object.entries(options.extraHeaders))
				headers.set(k, v);
		}
		return handleActionRequest(
			new Request("https://hub.example.org/api/actions", {
				method: body === undefined ? "GET" : "POST",
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			{ fetchImpl: fake.fetchImpl },
		);
	};
	const enable = (providerId: string, enabled = true, session = "admin") =>
		call({ downloadAccess: { providerId, enabled } }, session);
	const propose = async (
		input: {
			providerId: string;
			transferId: string;
			operation: "pause" | "resume";
		},
		session = "admin",
	) => call({ action: "download_control_transfer", input }, session);
	const rpc = (
		method: string,
		params: unknown,
		key: string = testMcpKeys.propose,
	) =>
		handleMcpRequest(
			new Request("https://hub.example.org/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${key}`,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			}),
		);

	return {
		...fake,
		db,
		sqlite,
		call,
		enable,
		propose,
		rpc,
		jobs: () => db.select().from(jobs).all(),
		audit: () => db.select().from(auditLog).all(),
		grants: () => db.select().from(providerWriteGrants).all(),
	};
}

it("keeps download controls disabled by default, lists saved transfers without network traffic, and enforces auth", async () => {
	const t = await setup();

	const listed = await (
		await t.call({ action: "downloads_list_transfers", input: {} })
	).json();
	expect(listed.result.connections).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				providerId: SAB_ID,
				driver: "sabnzbd",
				controlsEnabled: false,
				lastCheck: "ok",
			}),
			expect.objectContaining({
				providerId: NZB_ID,
				driver: "nzbget",
				controlsEnabled: false,
				lastCheck: "ok",
			}),
		]),
	);
	expect(listed.result.connections).toHaveLength(2);
	expect(listed.result.transfers).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_alpha1",
				state: "pausable",
				controlsEnabled: false,
				supportedOperations: ["pause"],
			}),
			expect.objectContaining({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_beta2",
				state: "paused",
				controlsEnabled: false,
				supportedOperations: ["resume"],
			}),
			expect.objectContaining({
				providerId: NZB_ID,
				transferId: "42",
				state: "pausable",
				controlsEnabled: false,
				supportedOperations: ["pause"],
			}),
			expect.objectContaining({
				providerId: NZB_ID,
				transferId: "43",
				state: "paused",
				controlsEnabled: false,
				supportedOperations: ["resume"],
			}),
		]),
	);
	expect(JSON.stringify(listed)).not.toContain(SAB_TOKEN);
	expect(JSON.stringify(listed)).not.toContain(NZB_PASS);

	// Off by default -> 409 without provider traffic.
	expect(
		(
			await t.propose({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_alpha1",
				operation: "pause",
			})
		).status,
	).toBe(409);
	expect(
		(
			await t.propose({
				providerId: NZB_ID,
				transferId: "42",
				operation: "pause",
			})
		).status,
	).toBe(409);

	// Auth boundaries: anonymous (401), member/banned (403), cross-origin (403), machine token (401).
	expect((await t.enable(SAB_ID, true, "")).status).toBe(401);
	expect((await t.enable(SAB_ID, true, "member")).status).toBe(403);
	expect((await t.enable(SAB_ID, true, "banned")).status).toBe(403);
	expect(
		(
			await t.call(
				{ downloadAccess: { providerId: SAB_ID, enabled: true } },
				"admin",
				{ origin: "https://evil.example.test" },
			)
		).status,
	).toBe(403);
	expect(
		(
			await t.call(
				{ downloadAccess: { providerId: SAB_ID, enabled: true } },
				"admin",
				{ extraHeaders: { Authorization: `Bearer ${testMcpKeys.propose}` } },
			)
		).status,
	).toBe(401);

	// Extra/injected parameters rejected at schema level.
	for (const extra of [
		{ baseUrl: "http://10.0.0.9:8080" },
		{ token: "x" },
		{ path: "/api?mode=shutdown" },
		{ driver: "sabnzbd" },
	]) {
		expect(
			(
				await t.call({
					action: "download_control_transfer",
					input: {
						providerId: SAB_ID,
						transferId: "SABnzbd_nzo_alpha1",
						operation: "pause",
						...extra,
					},
				})
			).status,
		).toBe(400);
	}

	expect(t.sab.reads).toBe(0);
	expect(t.sab.writes).toEqual([]);
	expect(t.nzb.reads).toBe(0);
	expect(t.nzb.writes).toEqual([]);
	expect(t.unexpectedCalls).toEqual([]);
});

it("pauses and resumes SABnzbd transfers once through reviewed approval, replays receipt, and journals without secrets", async () => {
	const t = await setup();
	expect((await t.enable(SAB_ID, true)).status).toBe(200);

	// Pause via MCP propose-scoped key (read-only MCP key gets 403).
	const pauseInput = {
		providerId: SAB_ID,
		transferId: "SABnzbd_nzo_alpha1",
		operation: "pause" as const,
	};
	expect(
		(
			await t.rpc(
				"tools/call",
				{ name: "download_control_transfer", arguments: pauseInput },
				testMcpKeys.read,
			)
		).status,
	).toBe(403);
	const mcpText = await (
		await t.rpc("tools/call", {
			name: "download_control_transfer",
			arguments: pauseInput,
		})
	).text();
	expect(mcpText).toContain("pending");
	expect(mcpText).not.toContain("planHash");
	expect(t.sab.writes).toEqual([]);

	const [pauseJob] = t.jobs();
	const approvePause = { approve: pauseJob.id, planHash: pauseJob.planHash };
	expect((await t.call(approvePause, "member")).status).toBe(403);
	expect((await t.call(approvePause, "")).status).toBe(401);

	// Concurrent approval race: at most one outbound write.
	const [r1, r2] = await Promise.all([
		t.call(approvePause),
		t.call(approvePause),
	]);
	for (const response of [r1, r2])
		expect([200, 409]).toContain(response.status);
	const replay = await (await t.call(approvePause)).json();
	expect(replay.job).toMatchObject({
		status: "succeeded",
		result: {
			providerId: SAB_ID,
			driver: "sabnzbd",
			transferId: "SABnzbd_nzo_alpha1",
			operation: "pause",
			applied: "accepted",
			observed: "paused",
		},
	});
	expect(replay.job.steps.map((s: { name: string }) => s.name)).toEqual([
		"preview",
		"approval",
		"apply",
		"apply",
		"verify",
	]);
	expect(t.sab.writes).toEqual([
		{ mode: "queue", name: "pause", value: "SABnzbd_nzo_alpha1" },
	]);

	// Resume an already-paused transfer via UI admin proposal + approval.
	const resumeRes = await t.propose({
		providerId: SAB_ID,
		transferId: "SABnzbd_nzo_beta2",
		operation: "resume",
	});
	expect(resumeRes.status).toBe(200);
	const { job: resumeJob } = await resumeRes.json();
	const approvedResume = await (
		await t.call({ approve: resumeJob.id, planHash: resumeJob.planHash })
	).json();
	expect(approvedResume.job).toMatchObject({
		status: "succeeded",
		result: {
			providerId: SAB_ID,
			driver: "sabnzbd",
			transferId: "SABnzbd_nzo_beta2",
			operation: "resume",
			applied: "accepted",
			observed: "pausable",
		},
	});
	expect(t.sab.writes).toEqual([
		{ mode: "queue", name: "pause", value: "SABnzbd_nzo_alpha1" },
		{ mode: "queue", name: "resume", value: "SABnzbd_nzo_beta2" },
	]);
	expect(JSON.stringify([t.jobs(), t.audit()])).not.toContain(SAB_TOKEN);
	expect(t.audit().map((row) => row.action)).toContain(
		"downloads.control.enable",
	);
});

it("pauses and resumes NZBGet transfers via editqueue RPC with single-shot approval and journal verification", async () => {
	const t = await setup();
	expect((await t.enable(NZB_ID, true)).status).toBe(200);

	// Pause transfer 42.
	const pauseRes = await t.propose({
		providerId: NZB_ID,
		transferId: "42",
		operation: "pause",
	});
	expect(pauseRes.status).toBe(200);
	const { job: pauseJob } = await pauseRes.json();
	const paused = await (
		await t.call({ approve: pauseJob.id, planHash: pauseJob.planHash })
	).json();
	expect(paused.job).toMatchObject({
		status: "succeeded",
		result: {
			providerId: NZB_ID,
			driver: "nzbget",
			transferId: "42",
			operation: "pause",
			applied: "accepted",
			observed: "paused",
		},
	});

	// Resume transfer 43.
	const resumeRes = await t.propose({
		providerId: NZB_ID,
		transferId: "43",
		operation: "resume",
	});
	expect(resumeRes.status).toBe(200);
	const { job: resumeJob } = await resumeRes.json();
	const resumed = await (
		await t.call({ approve: resumeJob.id, planHash: resumeJob.planHash })
	).json();
	expect(resumed.job).toMatchObject({
		status: "succeeded",
		result: {
			providerId: NZB_ID,
			driver: "nzbget",
			transferId: "43",
			operation: "resume",
			applied: "accepted",
			observed: "pausable",
		},
	});

	expect(t.nzb.writes).toEqual([
		{ command: "GroupPause", param: "", ids: [42] },
		{ command: "GroupResume", param: "", ids: [43] },
	]);
	expect(JSON.stringify([t.jobs(), t.audit()])).not.toContain(NZB_PASS);
	expect(JSON.stringify([t.jobs(), t.audit()])).not.toContain(NZB_USER);
});

it("rejects unsupported providers, missing providers, invalid transfer IDs, and incompatible states with zero traffic", async () => {
	const t = await setup();

	// Enable Overseerr review grant first to prove downloadAccess never clobbers another capability's grant.
	expect(
		(await t.call({ reviewAccess: { providerId: "seerr-1", enabled: true } }))
			.status,
	).toBe(200);
	expect(t.grants()).toHaveLength(1);

	// Unsupported providers rejected on both downloadAccess and download_control_transfer.
	for (const unsupported of ["sonarr-1", "seerr-1"]) {
		expect((await t.enable(unsupported, true)).status).toBe(409);
		expect((await t.enable(unsupported, false)).status).toBe(409);
		expect(
			(
				await t.propose({
					providerId: unsupported,
					transferId: "9",
					operation: "pause",
				})
			).status,
		).toBe(409);
	}
	// Overseerr grant stayed untouched.
	expect(t.grants()).toEqual([
		expect.objectContaining({
			providerId: "seerr-1",
			capability: "overseerr.requests.review",
		}),
	]);

	// Missing provider -> 404.
	expect((await t.enable("missing", true)).status).toBe(404);
	expect(
		(
			await t.propose({
				providerId: "missing",
				transferId: "1",
				operation: "pause",
			})
		).status,
	).toBe(404);

	// Enable supported downloaders, then verify strict transfer ID validation.
	expect((await t.enable(SAB_ID, true)).status).toBe(200);
	expect((await t.enable(NZB_ID, true)).status).toBe(200);

	for (const badSabId of [
		"SABnzbd_nzo_alpha1,SABnzbd_nzo_beta2",
		"../api",
		"a&mode=shutdown",
		"job 1",
		"job.1",
	]) {
		expect(
			(
				await t.propose({
					providerId: SAB_ID,
					transferId: badSabId,
					operation: "pause",
				})
			).status,
		).toBe(400);
	}

	for (const badNzbId of ["0", "-1", "abc", "1.5", "42,43", "99999999999"]) {
		expect(
			(
				await t.propose({
					providerId: NZB_ID,
					transferId: badNzbId,
					operation: "pause",
				})
			).status,
		).toBe(400);
	}

	// Incompatible states and missing items in last confirmed reading -> 409.
	expect(
		(
			await t.propose({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_beta2",
				operation: "pause",
			})
		).status,
	).toBe(409);
	expect(
		(
			await t.propose({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_alpha1",
				operation: "resume",
			})
		).status,
	).toBe(409);
	expect(
		(
			await t.propose({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_post3",
				operation: "pause",
			})
		).status,
	).toBe(409);
	expect(
		(
			await t.propose({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_missing9",
				operation: "pause",
			})
		).status,
	).toBe(409);
	expect(
		(
			await t.propose({
				providerId: NZB_ID,
				transferId: "44",
				operation: "pause",
			})
		).status,
	).toBe(409);

	expect(t.sab.reads).toBe(0);
	expect(t.sab.writes).toEqual([]);
	expect(t.nzb.reads).toBe(0);
	expect(t.nzb.writes).toEqual([]);
	expect(t.unexpectedCalls).toEqual([]);
});

it("marks plans stale or expired without writing when live state, identity, grant, or provider config changes", async () => {
	const t = await setup();
	expect((await t.enable(SAB_ID, true)).status).toBe(200);
	expect((await t.enable(NZB_ID, true)).status).toBe(200);

	// 1. Live state changed (already paused before approval).
	let { job } = await (
		await t.propose({
			providerId: SAB_ID,
			transferId: "SABnzbd_nzo_alpha1",
			operation: "pause",
		})
	).json();
	t.sab.slots[0].status = "Paused";
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs().at(-1)?.status).toBe("stale");
	t.sab.slots[0].status = "Downloading";

	// 2. Live transfer ID reused for a different title.
	({ job } = await (
		await t.propose({
			providerId: SAB_ID,
			transferId: "SABnzbd_nzo_alpha1",
			operation: "pause",
		})
	).json());
	t.sab.slots[0].filename = "Different Title (2026)";
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs().at(-1)?.status).toBe("stale");
	t.sab.slots[0].filename = "Synthetic Movie (2026)";

	// 3. Transfer vanished/completed before approval (NZBGet).
	({ job } = await (
		await t.propose({
			providerId: NZB_ID,
			transferId: "42",
			operation: "pause",
		})
	).json());
	t.nzb.groups = t.nzb.groups.filter((group) => group.NZBID !== 42);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs().at(-1)?.status).toBe("stale");

	// 4. Proposal expired before approval.
	({ job } = await (
		await t.propose({
			providerId: SAB_ID,
			transferId: "SABnzbd_nzo_alpha1",
			operation: "pause",
		})
	).json());
	t.sqlite.exec(`UPDATE jobs SET expires_at = 0 WHERE id = '${job.id}'`);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs().at(-1)?.status).toBe("expired");

	// 5. Credential changed -> voids opt-in grant before any live request.
	({ job } = await (
		await t.propose({
			providerId: SAB_ID,
			transferId: "SABnzbd_nzo_alpha1",
			operation: "pause",
		})
	).json());
	const readsBefore = t.sab.reads;
	t.sqlite.exec(
		`UPDATE providers SET config_json = json_set(config_json, '$.credentialsEnc', 'changed') WHERE id = '${SAB_ID}'`,
	);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.sab.reads).toBe(readsBefore);

	// 6. Disabled provider blocks enable/propose, while revoke still succeeds even on unreadable/disabled provider.
	t.sqlite.exec(`UPDATE providers SET enabled = 0 WHERE id = '${SAB_ID}'`);
	expect((await t.enable(SAB_ID, true)).status).toBe(409);
	expect((await t.enable(SAB_ID, false)).status).toBe(200);
	expect(t.audit().map((row) => row.action)).toContain(
		"downloads.control.disable",
	);

	expect(t.sab.writes).toEqual([]);
	expect(t.nzb.writes).toEqual([]);
});

it("handles pre-check errors, timeouts, rejections, and unverified read-backs without ever retrying writes", async () => {
	const t = await setup();
	expect((await t.enable(SAB_ID, true)).status).toBe(200);
	expect((await t.enable(NZB_ID, true)).status).toBe(200);

	// 1. Pre-check failure leaves proposal pending and sends zero writes.
	const { job: sabJob } = await (
		await t.propose({
			providerId: SAB_ID,
			transferId: "SABnzbd_nzo_alpha1",
			operation: "pause",
		})
	).json();
	t.sab.readError = "http500";
	expect(
		(await t.call({ approve: sabJob.id, planHash: sabJob.planHash })).status,
	).toBe(502);
	expect(t.jobs().find((entry) => entry.id === sabJob.id)?.status).toBe(
		"pending",
	);
	expect(t.sab.writes).toHaveLength(0);
	t.sab.readError = null;

	// 2. Write hang -> settled as unverified, never retried on subsequent approve.
	t.sab.writeReply = "hang";
	const hangBody = await (
		await t.call({ approve: sabJob.id, planHash: sabJob.planHash })
	).json();
	expect(hangBody.job).toMatchObject({
		status: "unverified",
		result: { applied: "unknown", observed: "pausable" },
	});
	expect(t.sab.writes).toHaveLength(1);
	expect(
		(await t.call({ approve: sabJob.id, planHash: sabJob.planHash })).status,
	).toBe(409);
	expect(t.sab.writes).toHaveLength(1);

	// 3. SABnzbd logical rejection ({ status: false }) with unchanged state -> failed.
	t.sab.writeReply = "false";
	const { job: sabRejectJob } = await (
		await t.propose({
			providerId: SAB_ID,
			transferId: "SABnzbd_nzo_beta2",
			operation: "resume",
		})
	).json();
	const sabRejectBody = await (
		await t.call({ approve: sabRejectJob.id, planHash: sabRejectJob.planHash })
	).json();
	expect(sabRejectBody.job).toMatchObject({
		status: "failed",
		result: { applied: "rejected", observed: "paused" },
	});
	expect(t.sab.writes).toHaveLength(2);

	// 4. NZBGet logical rejection ({ result: false }) with unchanged state -> failed.
	t.nzb.writeReply = "false";
	const { job: nzbRejectJob } = await (
		await t.propose({
			providerId: NZB_ID,
			transferId: "42",
			operation: "pause",
		})
	).json();
	const nzbRejectBody = await (
		await t.call({ approve: nzbRejectJob.id, planHash: nzbRejectJob.planHash })
	).json();
	expect(nzbRejectBody.job).toMatchObject({
		status: "failed",
		result: { applied: "rejected", observed: "pausable" },
	});
	expect(t.nzb.writes).toHaveLength(1);

	// 5. NZBGet write accepted ({ result: true }) but read-back unreadable -> unverified (never claims success).
	t.nzb.writeReply = "ok";
	t.nzb.readAfterWriteError = "hang";
	const { job: nzbUnverifiedJob } = await (
		await t.propose({
			providerId: NZB_ID,
			transferId: "43",
			operation: "resume",
		})
	).json();
	const nzbUnverifiedBody = await (
		await t.call({
			approve: nzbUnverifiedJob.id,
			planHash: nzbUnverifiedJob.planHash,
		})
	).json();
	expect(nzbUnverifiedBody.job).toMatchObject({
		status: "unverified",
		result: { applied: "accepted", observed: "unreadable" },
	});
	expect(t.nzb.writes).toHaveLength(2);

	// 6. Write accepted (status: true) but provider state did not change -> unverified (never claims success).
	t.sab.writeReply = "no-transition";
	const { job: sabNoTransitionJob } = await (
		await t.propose({
			providerId: SAB_ID,
			transferId: "SABnzbd_nzo_beta2",
			operation: "resume",
		})
	).json();
	const sabNoTransitionBody = await (
		await t.call({
			approve: sabNoTransitionJob.id,
			planHash: sabNoTransitionJob.planHash,
		})
	).json();
	expect(sabNoTransitionBody.job).toMatchObject({
		status: "unverified",
		result: { applied: "accepted", observed: "paused" },
	});
	expect(t.sab.writes).toHaveLength(3);

	// 7. NZBGet JSON-RPC error with unchanged state -> failed.
	t.nzb.readAfterWriteError = null;
	t.nzb.writeReply = "rpc-error";
	const { job: nzbRpcErrorJob } = await (
		await t.propose({
			providerId: NZB_ID,
			transferId: "42",
			operation: "pause",
		})
	).json();
	const nzbRpcErrorBody = await (
		await t.call({
			approve: nzbRpcErrorJob.id,
			planHash: nzbRpcErrorJob.planHash,
		})
	).json();
	expect(nzbRpcErrorBody.job).toMatchObject({
		status: "failed",
		result: { applied: "rejected", observed: "pausable" },
	});
	expect(t.nzb.writes).toHaveLength(3);
});

it("classifies NZBGet JSON-RPC replies with error: null accurately without false rejection (H1)", async () => {
	const t = await setup();
	expect((await t.enable(NZB_ID, true)).status).toBe(200);
	t.nzb.includeNullErrorOnRead = true;

	// 1. { version: "1.1", result: true, error: null } with state transition -> applied: accepted, status: succeeded.
	t.nzb.writeReply = "ok-error-null";
	const { job: pauseJob } = await (
		await t.propose({
			providerId: NZB_ID,
			transferId: "42",
			operation: "pause",
		})
	).json();
	const pauseBody = await (
		await t.call({ approve: pauseJob.id, planHash: pauseJob.planHash })
	).json();
	expect(pauseBody.job).toMatchObject({
		status: "succeeded",
		result: {
			providerId: NZB_ID,
			driver: "nzbget",
			transferId: "42",
			operation: "pause",
			applied: "accepted",
			observed: "paused",
		},
	});

	// 2. { version: "1.1", result: true, error: null } without state transition -> applied: accepted, status: unverified (not failed/rejected).
	t.nzb.writeReply = "no-transition-error-null";
	const { job: resumeUnverifiedJob } = await (
		await t.propose({
			providerId: NZB_ID,
			transferId: "43",
			operation: "resume",
		})
	).json();
	const unverifiedBody = await (
		await t.call({
			approve: resumeUnverifiedJob.id,
			planHash: resumeUnverifiedJob.planHash,
		})
	).json();
	expect(unverifiedBody.job).toMatchObject({
		status: "unverified",
		result: {
			applied: "accepted",
			observed: "paused",
		},
	});

	// 3. { version: "1.1", result: false, error: null } with unchanged state -> applied: rejected, status: failed.
	t.nzb.writeReply = "false-error-null";
	const { job: falseJob } = await (
		await t.propose({
			providerId: NZB_ID,
			transferId: "43",
			operation: "resume",
		})
	).json();
	const falseBody = await (
		await t.call({ approve: falseJob.id, planHash: falseJob.planHash })
	).json();
	expect(falseBody.job).toMatchObject({
		status: "failed",
		result: {
			applied: "rejected",
			observed: "paused",
		},
	});

	// 4. { version: "1.1", result: null, error: { code, message } } with unchanged state -> applied: rejected, status: failed.
	t.nzb.writeReply = "rpc-error-null-result";
	const { job: errJob } = await (
		await t.propose({
			providerId: NZB_ID,
			transferId: "43",
			operation: "resume",
		})
	).json();
	const errBody = await (
		await t.call({ approve: errJob.id, planHash: errJob.planHash })
	).json();
	expect(errBody.job).toMatchObject({
		status: "failed",
		result: {
			applied: "rejected",
			observed: "paused",
		},
	});
});

it("maintains exact driver-specific pause/resume status parity between server and UI helpers (M1)", async () => {
	const t = await setup();
	const { classifyTransferStatus } = await import(
		"#/lib/adapters/download-control.server"
	);
	const { transferControlCapability } = await import(
		"#/components/media-model"
	);

	const sabCases: readonly [string, "pausable" | "paused" | "other"][] = [
		["Downloading", "pausable"],
		["Queued", "pausable"],
		["Grabbing", "pausable"],
		["Fetching", "pausable"],
		["Propagating", "pausable"],
		["Paused", "paused"],
		["PAUSED", "paused"],
		["Extracting", "other"],
		["Verifying", "other"],
		["Repairing", "other"],
		["Moving", "other"],
		["Running", "other"],
		["Checking", "other"],
		["Waiting", "other"],
		["Stopped", "other"],
		["Hold", "other"],
		["Paused post-processing", "other"],
		["Failed", "other"],
		["", "other"],
	];

	const nzbCases: readonly [string, "pausable" | "paused" | "other"][] = [
		["Downloading", "pausable"],
		["DOWNLOADING", "pausable"],
		["Queued", "pausable"],
		["QUEUED", "pausable"],
		["Fetching", "pausable"],
		["FETCHING", "pausable"],
		["Paused", "paused"],
		["PAUSED", "paused"],
		["Grabbing", "other"],
		["Propagating", "other"],
		["PP_QUEUED", "other"],
		["Pp queued", "other"],
		["Unpacking", "other"],
		["UNPACKING", "other"],
		["Verifying", "other"],
		["VERIFYING_SOURCES", "other"],
		["Repairing", "other"],
		["Stopped", "other"],
		["Hold", "other"],
		["Waiting", "other"],
		["Running", "other"],
		["", "other"],
	];

	for (const [status, expected] of sabCases) {
		expect(classifyTransferStatus("sabnzbd", status), `sabnzbd:${status}`).toBe(
			expected,
		);
		const cap = transferControlCapability(
			{ driver: "sabnzbd", name: "SABnzbd" },
			true,
			{ controlsEnabled: true, status, transferId: "SABnzbd_nzo_alpha1" },
		);
		if (expected === "pausable") {
			expect(cap, `ui sabnzbd:${status}`).toMatchObject({
				supported: true,
				operation: "pause",
			});
		} else if (expected === "paused") {
			expect(cap, `ui sabnzbd:${status}`).toMatchObject({
				supported: true,
				operation: "resume",
			});
		} else {
			expect(cap.supported, `ui sabnzbd:${status}`).toBe(false);
		}
	}

	for (const [status, expected] of nzbCases) {
		expect(classifyTransferStatus("nzbget", status), `nzbget:${status}`).toBe(
			expected,
		);
		const cap = transferControlCapability(
			{ driver: "nzbget", name: "NZBGet" },
			true,
			{ controlsEnabled: true, status, transferId: "42" },
		);
		if (expected === "pausable") {
			expect(cap, `ui nzbget:${status}`).toMatchObject({
				supported: true,
				operation: "pause",
			});
		} else if (expected === "paused") {
			expect(cap, `ui nzbget:${status}`).toMatchObject({
				supported: true,
				operation: "resume",
			});
		} else {
			expect(cap.supported, `ui nzbget:${status}`).toBe(false);
		}
	}

	// Prove prepareDownloadControl enforces the same driver-specific boundary on saved readings.
	expect((await t.enable(SAB_ID, true)).status).toBe(200);
	expect((await t.enable(NZB_ID, true)).status).toBe(200);
	const checkedAt = new Date().toISOString();
	t.sqlite
		.prepare(
			"UPDATE providers SET config_json = json_set(config_json, '$.reading', json(?)) WHERE id = ?",
		)
		.run(
			JSON.stringify({
				ok: true,
				checkedAt,
				detail: "2 items reported.",
				items: [
					{
						id: "sabnzbd:transfer:SABnzbd_nzo_prop",
						name: "Propagating Movie",
						kind: "transfer",
						status: "Propagating",
					},
					{
						id: "sabnzbd:transfer:SABnzbd_nzo_stop",
						name: "Stopped Movie",
						kind: "transfer",
						status: "Stopped",
					},
				],
			}),
			SAB_ID,
		);
	t.sqlite
		.prepare(
			"UPDATE providers SET config_json = json_set(config_json, '$.reading', json(?)) WHERE id = ?",
		)
		.run(
			JSON.stringify({
				ok: true,
				checkedAt,
				detail: "2 items reported.",
				items: [
					{
						id: "nzbget:transfer:51",
						name: "NZB Grabbing",
						kind: "transfer",
						status: "Grabbing",
					},
					{
						id: "nzbget:transfer:52",
						name: "NZB PP Queued",
						kind: "transfer",
						status: "Pp queued",
					},
				],
			}),
			NZB_ID,
		);

	expect(
		(
			await t.propose({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_prop",
				operation: "pause",
			})
		).status,
	).toBe(200);
	expect(
		(
			await t.propose({
				providerId: SAB_ID,
				transferId: "SABnzbd_nzo_stop",
				operation: "resume",
			})
		).status,
	).toBe(409);
	expect(
		(
			await t.propose({
				providerId: NZB_ID,
				transferId: "51",
				operation: "pause",
			})
		).status,
	).toBe(409);
	expect(
		(
			await t.propose({
				providerId: NZB_ID,
				transferId: "52",
				operation: "pause",
			})
		).status,
	).toBe(409);
	expect(t.sab.reads).toBe(0);
	expect(t.nzb.reads).toBe(0);
});

it("refuses download controls when a proxied connection's upstream is excepted or withdrawn (M2)", async () => {
	const t = await setup();
	const { providers } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	const { approveRanges, liftException, neverContact, withdrawRange } =
		await import("#/lib/discovery/approved-scope.server");
	const proof = () => testProof("ranges", "u-admin");

	approveRanges(
		[
			{ cidr: "192.168.1.0/24", kind: "lan" },
			{ cidr: "10.20.0.0/24", kind: "lan" },
		],
		await proof(),
	);

	const checkedAt = new Date().toISOString();
	const PROXIED_SAB_ID = "sab-proxied";
	const PROXY_ID = "caddy-proxy";
	const proxyIp = "192.168.1.6";
	const upstreamIp = "10.20.0.30";

	t.db
		.insert(providers)
		.values([
			{
				id: PROXY_ID,
				kind: "proxy",
				driver: "caddy",
				name: "Home Caddy",
				baseUrl: `http://${proxyIp}:2019`,
				enabled: true,
				configJson: JSON.stringify({
					reading: {
						ok: true,
						checkedAt,
						detail: "1 item reported.",
						items: [
							{
								id: "caddy:route:0",
								name: "sab.home.example",
								kind: "route",
								status: "configured",
								labels: { upstream: `http://${upstreamIp}:8080` },
							},
						],
					},
				}),
			},
			{
				id: PROXIED_SAB_ID,
				kind: "downloader",
				driver: "sabnzbd",
				name: "Proxied SABnzbd",
				baseUrl: "http://sab.home.example",
				enabled: true,
				configJson: JSON.stringify({
					pin: {
						address: proxyIp,
						pinnedAt: checkedAt,
					},
					credentialsEnc: sealSecret(
						JSON.stringify({ token: SAB_TOKEN }),
						`provider:${PROXIED_SAB_ID}:http://sab.home.example@${proxyIp}`,
					),
					reading: {
						ok: true,
						checkedAt,
						detail: "1 item reported.",
						items: [
							{
								id: "sabnzbd:transfer:SABnzbd_nzo_alpha1",
								name: "Synthetic Movie (2026)",
								kind: "transfer",
								status: "Downloading",
								progress: 60,
							},
						],
					},
				}),
			},
		])
		.run();

	// While both proxy and upstream are allowed, opt-in and proposal succeed without network traffic.
	expect((await t.enable(PROXIED_SAB_ID, true)).status).toBe(200);
	const pendingRes = await t.propose({
		providerId: PROXIED_SAB_ID,
		transferId: "SABnzbd_nzo_alpha1",
		operation: "pause",
	});
	expect(pendingRes.status).toBe(200);
	const { job: pendingJob } = await pendingRes.json();

	// 1. Owner adds a never-contact exception on the proxy upstream (proxy IP itself remains approved).
	neverContact(upstreamIp, await proof());

	// Opt-in enable, propose, and approve are all refused with 409 naming the refused upstream, zero network traffic.
	const enableRefused = await t.enable(PROXIED_SAB_ID, true);
	expect(enableRefused.status).toBe(409);
	expect((await enableRefused.json()).error).toMatch(
		/never to contact 10\.20\.0\.30/,
	);

	const proposeRefused = await t.propose({
		providerId: PROXIED_SAB_ID,
		transferId: "SABnzbd_nzo_alpha1",
		operation: "pause",
	});
	expect(proposeRefused.status).toBe(409);
	expect((await proposeRefused.json()).error).toMatch(
		/never to contact 10\.20\.0\.30/,
	);

	const approveRefused = await t.call({
		approve: pendingJob.id,
		planHash: pendingJob.planHash,
	});
	expect(approveRefused.status).toBe(409);
	expect((await approveRefused.json()).error).toMatch(
		/never to contact 10\.20\.0\.30/,
	);

	const listedWhileRefused = await (
		await t.call({ action: "downloads_list_transfers", input: {} })
	).json();
	expect(
		listedWhileRefused.result.connections.find(
			(entry: { providerId: string }) => entry.providerId === PROXIED_SAB_ID,
		)?.controlsEnabled,
	).toBe(false);

	// Revoking controls remains permitted even while the upstream is refused.
	expect((await t.enable(PROXIED_SAB_ID, false)).status).toBe(200);

	// 2. Lift the exception, re-enable, then withdraw the upstream's range -> also refused with 409.
	liftException(`${upstreamIp}/32`, await proof());
	expect((await t.enable(PROXIED_SAB_ID, true)).status).toBe(200);
	withdrawRange("10.20.0.0/24", await proof());

	const withdrawnPropose = await t.propose({
		providerId: PROXIED_SAB_ID,
		transferId: "SABnzbd_nzo_alpha1",
		operation: "pause",
	});
	expect(withdrawnPropose.status).toBe(409);
	expect((await withdrawnPropose.json()).error).toMatch(
		/withdrew the range 10\.20\.0\.0\/24/,
	);

	expect(t.sab.reads).toBe(0);
	expect(t.sab.writes).toEqual([]);
	expect(t.unexpectedCalls).toEqual([]);
});

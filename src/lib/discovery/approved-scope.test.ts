import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	sessionHeaders,
	stubAuth,
	testOrigin,
	testProof,
} from "#/lib/test-auth";
import {
	bazarrRoutes,
	page,
	servarrRoutes,
	simulatedLab,
} from "./simulated-lab";
import type { ScopeRange } from "./types";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Load everything on one database; prepare runs on it before Ancharr first opens it. */
async function open(prepare?: (old: Database.Database) => void) {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-ranges-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	if (prepare) {
		const old = new Database(join(dir, "test.db"));
		prepare(old);
		old.close();
	}
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const ranges = await import("./approved-scope.server");
	const approve = async (...cidrs: string[]) =>
		ranges.approveRanges(
			cidrs.map((cidr) => ({ cidr, kind: "lan" })),
			await testProof("ranges", "u-admin"),
		);
	// A proof works once, so each act gets its own.
	const proof = () => testProof("ranges", "u-admin");
	return {
		sqlite,
		...ranges,
		approve,
		withdraw: async (cidr: string) => ranges.withdrawRange(cidr, await proof()),
		except: async (cidr: string) => ranges.neverContact(cidr, await proof()),
		lift: async (cidr: string) => ranges.liftException(cidr, await proof()),
	};
}

const lan = (cidr: string): ScopeRange => ({
	cidr,
	kind: "lan",
	confirmedAt: "2026-12-24T08:00:00Z",
});
const quick = { concurrency: 4, perHostDelayMs: 0, timeoutMs: 20 };

it("writes only with an owner's proof for this act, and only canonical private ranges", async () => {
	const t = await open();
	const range = [{ cidr: "192.168.1.0/24", kind: "lan" as const }];
	expect(() => t.approveRanges(range, undefined)).toThrow(/Admin role/);
	const other = await testProof("approve", "u-admin");
	expect(() => t.approveRanges(range, other)).toThrow(/Admin role/);
	await t.approve("192.168.1.0/24");
	expect(() => t.withdrawRange("192.168.1.0/24", undefined)).toThrow(
		/Admin role/,
	);
	for (const bad of ["8.8.8.0/24", "192.168.1.5/24", "100.64.0.0/10"])
		await expect(t.approve(bad)).rejects.toThrow(/private/);
	await t.approve("192.168.1.0/24");
	expect(t.approvedRanges()).toEqual([
		{
			cidr: "192.168.1.0/24",
			kind: "lan",
			approvedBy: "u-admin",
			confirmedAt: expect.any(String),
		},
	]);
	expect(t.addressApproved("192.168.1.9")).toBe(true);
	expect(t.addressApproved("192.168.2.9")).toBe(false);
	// More than one scan may cover: the list has no size limit of its own.
	await t.approve("10.0.0.0/8", "172.16.0.0/12");
	expect(t.addressApproved("10.200.1.1")).toBe(true);
	expect(t.addressApproved("not an address")).toBe(false);
});

it("withdraws with a reason, keeps the history and says what stays allowed", async () => {
	const t = await open();
	await t.approve("10.20.0.0/16", "10.20.7.0/24");
	expect(await t.withdraw("10.99.0.0/24")).toBeNull();
	expect(await t.withdraw("10.20.0.0/16")).toEqual({
		cidr: "10.20.0.0/16",
		exceptionAdded: false,
		stillCoveredBy: ["10.20.7.0/24"],
	});
	expect(t.addressApproved("10.20.7.5")).toBe(true);
	const today = new Date().toISOString().slice(0, 10);
	expect(t.rangeRefusal("10.20.0.5")).toBe(
		`You withdrew the range 10.20.0.0/16 on ${today}, so scans and the connections a scan found stop there. Approve it again to continue.`,
	);
	expect(t.rangeRefusal("10.30.0.5")).toMatch(/not in the approved ranges/);
	await t.approve("10.20.0.0/24");
	expect(t.addressApproved("10.20.0.5")).toBe(true);
	expect(
		t.sqlite
			.prepare(
				"SELECT cidr, withdrawn_at IS NULL AS active FROM approved_ranges ORDER BY id",
			)
			.all(),
	).toEqual([
		{ cidr: "10.20.0.0/16", active: 0 },
		{ cidr: "10.20.7.0/24", active: 1 },
		{ cidr: "10.20.0.0/24", active: 1 },
	]);
	expect(
		t.sqlite
			.prepare("SELECT target FROM audit_log WHERE action='range.approve'")
			.pluck()
			.all(),
	).toEqual(["10.20.0.0/16", "10.20.7.0/24", "10.20.0.0/24"]);
});

it("lets an exception win over every approval until the owner lifts it", async () => {
	const t = await open();
	await t.approve("10.20.0.0/16", "10.20.0.0/24");
	expect(() => t.neverContact("10.20.0.9", undefined)).toThrow(/Admin role/);
	expect(() => t.liftException("10.20.0.9/32", undefined)).toThrow(
		/Admin role/,
	);
	await expect(t.except("8.8.8.8")).rejects.toThrow(/private/);
	expect(await t.except("10.20.9.9")).toMatchObject({
		cidr: "10.20.9.9/32",
		exceptionAdded: true,
	});
	const today = new Date().toISOString().slice(0, 10);
	expect(t.rangeRefusal("10.20.9.9")).toBe(
		`You told Ancharr never to contact 10.20.9.9/32 on ${today}. Remove that exception to continue.`,
	);
	expect(t.addressApproved("10.20.9.8")).toBe(true);

	// Withdrawing inside a wider range would change nothing alone, so it becomes an exception.
	expect(await t.withdraw("10.20.0.0/24")).toEqual({
		cidr: "10.20.0.0/24",
		exceptionAdded: true,
		stillCoveredBy: [],
	});
	expect(t.addressApproved("10.20.0.5")).toBe(false);
	expect(t.addressApproved("10.20.1.5")).toBe(true);
	await expect(t.approve("10.20.0.0/28")).rejects.toThrow(/never to contact/);
	expect(() => t.requireApproved([lan("10.20.0.0/28")])).toThrow(
		/never to contact/,
	);
	expect(() => t.requireApproved([lan("10.20.0.0/16")])).not.toThrow();

	expect(t.contactExceptions().map((e) => e.cidr)).toEqual([
		"10.20.9.9/32",
		"10.20.0.0/24",
	]);
	expect(await t.lift("10.20.0.0/24")).toBe(true);
	expect(await t.lift("10.20.0.0/24")).toBe(false);
	expect(t.addressApproved("10.20.0.5")).toBe(true);
});

it("stops connections saved by address only for an exception, and names them first", async () => {
	const t = await open();
	await t.approve("192.168.1.0/24");
	const { handleProvidersRequest, saveProvider, openSavedConnection } =
		await import("#/lib/adapters/registry.server");
	const asked: string[] = [];
	const fetchImpl = (async (input) => {
		asked.push(String(input));
		return Response.json({});
	}) as typeof fetch;
	const call = async (body?: object) => {
		const response = await handleProvidersRequest(
			new Request(`${testOrigin}/api/providers`, {
				method: body ? "POST" : "GET",
				headers: sessionHeaders("admin"),
				body: body && JSON.stringify(body),
			}),
			{ fetchImpl },
		);
		return { status: response.status, body: await response.json() };
	};
	const save = (name: string, host: string, address?: string) =>
		saveProvider(
			{
				action: "save",
				driver: "radarr",
				name,
				baseUrl: `http://${host}:7878`,
				token: "synthetic",
			},
			"ui",
			address ? { address, pinnedAt: "2026-12-24T08:00:00Z" } : undefined,
		).provider;
	const byAddress = save("By address", "192.168.1.20");
	const pinned = save("Pinned", "radarr.home.example", "192.168.1.21");
	save("Elsewhere", "192.168.9.20");
	const named = ({ id, name }: { id: string; name: string }) => ({ id, name });

	const range = "192.168.1.0/24";
	expect(
		(await call({ action: "range-effect", cidr: range, change: "withdraw" }))
			.body,
	).toEqual({
		cidr: range,
		exceptionAdded: false,
		stillCoveredBy: [],
		stops: [named(pinned)],
		keeps: [named(byAddress)],
		unknown: [],
	});
	expect((await call()).body.exceptions).toEqual([]);
	expect((await call({ action: "withdraw-range", cidr: range })).body).toEqual(
		expect.objectContaining({ keeps: [named(byAddress)], approvedRanges: [] }),
	);
	expect(() => openSavedConnection(byAddress.id)).not.toThrow();
	expect(() => openSavedConnection(pinned.id)).toThrow(/You withdrew/);

	const done = await call({ action: "never-contact", cidr: "192.168.1.20" });
	expect(done.body).toMatchObject({
		cidr: "192.168.1.20/32",
		stops: [named(byAddress)],
		keeps: [],
		exceptions: [{ cidr: "192.168.1.20/32", addedBy: "u-admin" }],
	});
	expect(() => openSavedConnection(byAddress.id)).toThrow(/never to contact/);
	expect(() => save("Again", "192.168.1.20")).toThrow(/never to contact/);
	const polled = await call({ action: "poll", id: byAddress.id });
	expect(polled.body.reading).toMatchObject({
		ok: false,
		detail: expect.stringMatching(/never to contact 192\.168\.1\.20/),
	});
	expect(asked).toEqual([]);

	const lift = { action: "lift-exception", cidr: "192.168.1.20/32" };
	expect((await call(lift)).body).toEqual({
		approvedRanges: [],
		exceptions: [],
	});
	expect((await call(lift)).status).toBe(404);
	expect(() => openSavedConnection(byAddress.id)).not.toThrow();
	expect(
		(await call({ action: "never-contact", cidr: "8.8.8.8" })).status,
	).toBe(400);
});

it("stops a connection by name for the device behind its proxy, and says when it cannot tell", async () => {
	const t = await open();
	await t.approve("192.168.1.0/24");
	const {
		handleProvidersRequest,
		openSavedConnection,
		pollProvider,
		removeProvider,
		saveProvider,
	} = await import("#/lib/adapters/registry.server");
	const effect = async (cidr: string) => {
		const response = await handleProvidersRequest(
			new Request(`${testOrigin}/api/providers`, {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify({
					action: "range-effect",
					cidr,
					change: "never-contact",
				}),
			}),
		);
		return response.json();
	};
	const { id, name } = saveProvider(
		{
			action: "save",
			driver: "radarr",
			name: "Radarr",
			baseUrl: "http://radarr.home.example",
			token: "synthetic",
		},
		"ui",
		{ address: "192.168.1.6", pinnedAt: "2026-12-24T08:00:00Z" },
	).provider;
	const caddy = saveProvider({
		action: "save",
		driver: "caddy",
		name: "Caddy",
		baseUrl: "http://192.168.1.6:2019",
	}).provider;
	const route = (names: string, upstream: string) => ({
		id: `route:${names}`,
		name: names,
		kind: "route" as const,
		status: "configured",
		labels: { upstream },
	});
	const unclear = async () => {
		expect(await effect("192.168.1.30")).toMatchObject({
			stops: [],
			unknown: [{ id, name, host: "radarr.home.example" }],
		});
		await t.except("192.168.1.30");
		expect(() => openSavedConnection(id)).not.toThrow();
		await t.lift("192.168.1.30/32");
	};
	const lead = async () => {
		for (const ip of ["192.168.1.30", "192.168.1.6"])
			expect(await effect(ip)).toMatchObject({
				stops: expect.arrayContaining([{ id, name }]),
				unknown: [],
			});
		// A device it does not lead to changes nothing.
		expect(await effect("192.168.1.31")).toMatchObject({
			stops: [],
			unknown: [],
		});
		await t.except("192.168.1.31");
		expect(() => openSavedConnection(id)).not.toThrow();
		await t.except("192.168.1.30");
		expect(() => openSavedConnection(id)).toThrow(/contact 192\.168\.1\.30/);
		const { reading } = await pollProvider(id, {
			readMedia: async () => {
				throw new Error("asked");
			},
		});
		expect(reading).toMatchObject({
			ok: false,
			detail: expect.stringMatching(/never to contact 192\.168\.1\.30/),
		});
		await t.lift("192.168.1.30/32");
		await t.lift("192.168.1.31/32");
		expect(() => openSavedConnection(id)).not.toThrow();
	};
	await unclear();
	// A route to a container nothing names an address for says no more than that.
	await pollProvider(caddy.id, {
		readInfra: async () => [
			route("radarr.home.example", "http://radarr-container:7878"),
		],
	});
	await unclear();
	// There the scan that found the name says it.
	t.sqlite.exec(`
		INSERT INTO discovery_runs (id, scope_json, budget_json, status) VALUES ('scan', '{}', '{}', 'completed');
		INSERT INTO discovery_candidates (id, run_id, ip, port, host, name, confidence, evidence_json, needs_credential, lead_json)
		VALUES ('c', 'scan', '192.168.1.6', 80, 'radarr.home.example', 'Radarr', 0.9, '[]', 1, '{"probe":"full","upstreams":["192.168.1.30"]}');
	`);
	await lead();
	t.sqlite.exec("DELETE FROM discovery_candidates");

	// The proxy's own reading says it, and its exact route counts before a wildcard.
	await pollProvider(caddy.id, {
		readInfra: async () => [
			route("*.home.example", "http://192.168.1.31:80"),
			route("radarr.home.example", "http://192.168.1.30:7878"),
		],
	});
	await lead();

	// One of two active routes leads to a container nobody can place: it may be any device.
	const exact = route("radarr.home.example", "http://192.168.1.30:7878");
	const read = (routes: ReturnType<typeof route>[]) =>
		pollProvider(caddy.id, { readInfra: async () => routes });
	await read([
		exact,
		{ ...route("radarr.home.example", "http://radarr:7878"), id: "second" },
	]);
	expect(await effect("192.168.1.31")).toMatchObject({
		stops: [],
		keeps: [],
		unknown: [{ id, name, host: "radarr.home.example" }],
	});
	expect(await effect("192.168.1.30")).toMatchObject({
		stops: [{ id, name }],
		unknown: [],
	});
	// The only route leads there now, whatever was known before.
	await read([route("radarr.home.example", "http://radarr:7878")]);
	expect(await effect("192.168.1.31")).toMatchObject({
		keeps: [],
		unknown: [{ id, name, host: "radarr.home.example" }],
	});
	await read([route("*.home.example", "http://192.168.1.31:80"), exact]);
	await lead();

	// What was known stays known: the proxy cannot be read, Ancharr restarts, the proxy goes.
	await t.except("192.168.1.30");
	const refused = /never to contact 192\.168\.1\.30/;
	const failed = await pollProvider(caddy.id, {
		readInfra: async () => {
			throw new Error("restarting");
		},
	});
	expect(failed.reading.ok).toBe(false);
	expect(() => openSavedConnection(id)).toThrow(refused);
	expect(await effect("192.168.1.30")).toMatchObject({
		stops: [{ id, name }],
		unknown: [],
	});
	vi.resetModules();
	const restarted = await import("#/lib/adapters/registry.server");
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
	});
	expect(() => restarted.openSavedConnection(id)).toThrow(refused);
	removeProvider(caddy.id, "ui");
	expect(() => openSavedConnection(id)).toThrow(refused);

	// A newer good reading replaces it.
	const next = saveProvider({
		action: "save",
		driver: "caddy",
		name: "Caddy",
		baseUrl: "http://192.168.1.6:2019",
	}).provider;
	await pollProvider(next.id, {
		readInfra: async () => [
			route("radarr.home.example", "http://192.168.1.32:7878"),
		],
	});
	expect(() => openSavedConnection(id)).not.toThrow();
});

it("skips an address excepted during a scan without recording it as closed or silent", async () => {
	const t = await open();
	const { startDiscovery, getDiscoveryRun, probeStored } = await import(
		"./store.server"
	);
	await t.approve("192.168.1.0/24");
	const host = () => ({
		ports: { 6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }) },
	});
	const lab = simulatedLab({
		"192.168.1.17": host(),
		"192.168.1.18": host(),
		"192.168.1.19": host(),
	});
	const { connect, http } = lab;
	await t.except("192.168.1.17");
	const contacted: string[] = [];
	lab.connect = async (ip, ...rest) => {
		contacted.push(ip);
		return connect(ip, ...rest);
	};
	// The owner adds the exception between the port check and the first page request.
	lab.http = async (probe) => {
		contacted.push(probe.ip);
		if (probe.ip === "192.168.1.18") await t.except("192.168.1.19");
		return http(probe);
	};
	const reads = vi.spyOn((await import("#/db")).db, "select");
	const result = await startDiscovery({
		scope: { ranges: [lan("192.168.1.16/29")], excluded: [] },
		seeds: [],
		signal: new AbortController().signal,
		transport: lab,
		budget: { ...quick, concurrency: 1 },
		ports: [6767],
		runId: "r1",
	});
	expect(result.run.status).toBe("completed");
	expect(contacted).not.toContain("192.168.1.17");
	expect(result.candidates.map((c) => c.ip)).toEqual(["192.168.1.18"]);
	// The lists are read at the start and after the one change, not for each contact.
	expect(contacted.length).toBeGreaterThan(20);
	expect(reads.mock.calls.length).toBeLessThan(contacted.length);
	const stored = getDiscoveryRun("r1");
	const seen = [
		...(stored?.coverage.answered ?? []),
		...(stored?.coverage.unanswered ?? []),
	];
	expect(seen).toContain("192.168.1.18");
	expect(seen).not.toContain("192.168.1.17");
	expect(seen).not.toContain("192.168.1.19");

	// A probe stops the same way when the exception comes between its requests.
	const probing = simulatedLab({ "192.168.1.18": host() });
	const ask = probing.http;
	probing.http = async (probe) => {
		await t.except("192.168.1.18");
		return ask(probe);
	};
	await expect(
		probeStored(
			{
				runId: "r1",
				target: { candidateId: result.candidates[0]?.id ?? "" },
				fingerprint: "bazarr",
			},
			{ signal: new AbortController().signal, transport: probing },
		),
	).rejects.toThrow(/never to contact/);
});

it("lets only an administrator's own request list and withdraw ranges", async () => {
	const t = await open();
	await t.approve("192.168.1.0/24");
	const { handleProvidersRequest } = await import(
		"#/lib/adapters/registry.server"
	);
	const call = (session: string, body?: unknown, origin = testOrigin) =>
		handleProvidersRequest(
			new Request(`${testOrigin}/api/providers`, {
				method: body ? "POST" : "GET",
				headers: sessionHeaders(session, origin),
				body: body ? JSON.stringify(body) : undefined,
			}),
		);
	const withdraw = { action: "withdraw-range", cidr: "192.168.1.0/24" };
	expect((await call("", withdraw)).status).toBe(401);
	expect((await call("member", withdraw)).status).toBe(403);
	expect((await call("banned", withdraw)).status).toBe(403);
	expect(
		(await call("admin", withdraw, "https://evil.example.org")).status,
	).toBe(403);
	expect(await (await call("member")).json()).not.toHaveProperty(
		"approvedRanges",
	);
	expect(await (await call("admin")).json()).toMatchObject({
		approvedRanges: [{ cidr: "192.168.1.0/24", approvedBy: "u-admin" }],
	});
	const done = await call("admin", withdraw);
	expect(done.status).toBe(200);
	expect(await done.json()).toEqual({
		cidr: "192.168.1.0/24",
		exceptionAdded: false,
		stillCoveredBy: [],
		stops: [],
		keeps: [],
		unknown: [],
		approvedRanges: [],
		exceptions: [],
	});
	expect((await call("admin", withdraw)).status).toBe(404);
	expect(
		t.sqlite
			.prepare(
				"SELECT target, user_id FROM audit_log WHERE action='range.withdraw'",
			)
			.all(),
	).toEqual([{ target: "192.168.1.0/24", user_id: "u-admin" }]);
});

it("carries over only the ranges of completed setup runs a current owner started, once", async () => {
	const run = (
		id: string,
		user: string,
		status: string,
		scope: string,
	): [string, string, string, string, number] => [
		id,
		user,
		status,
		scope,
		1_700_000_000_000,
	];
	const scope = (...ranges: string[]) => JSON.stringify({ ranges });
	const t = await open((old) => {
		old.exec(`
			CREATE TABLE "user" (id TEXT PRIMARY KEY, role TEXT, banned INTEGER);
			INSERT INTO "user" VALUES ('own','user, admin',NULL),('mem','user',0),('gone','admin',1);
			CREATE TABLE setup_runs (id TEXT PRIMARY KEY, user_id TEXT, status TEXT, scope_json TEXT, created_at INTEGER);
			CREATE TABLE discovery_runs (id TEXT PRIMARY KEY, scope_json TEXT NOT NULL, budget_json TEXT NOT NULL,
				options_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL, error TEXT, started_at TEXT, finished_at TEXT, created_at INTEGER);
		`);
		const add = old.prepare("INSERT INTO setup_runs VALUES (?,?,?,?,?)");
		for (const row of [
			run("1", "own", "completed", scope("192.168.1.0/24", "100.64.0.0/10")),
			run("2", "own", "completed", scope("192.168.1.0/24")),
			run("3", "own", "cancelled", scope("192.168.3.0/24")),
			run("4", "mem", "completed", scope("192.168.4.0/24")),
			run("5", "gone", "completed", scope("192.168.5.0/24")),
			run("6", "own", "completed", "not json"),
			run("7", "own", "completed", scope("8.8.8.0/24")),
		])
			add.run(...row);
		old
			.prepare(
				"INSERT INTO discovery_runs (id, scope_json, budget_json, status) VALUES ('d', ?, '{}', 'completed')",
			)
			.run(JSON.stringify({ ranges: [lan("192.168.9.0/24")], excluded: [] }));
	});
	expect(t.approvedRanges().map((r) => [r.cidr, r.kind, r.approvedBy])).toEqual(
		expect.arrayContaining([
			["192.168.1.0/24", "lan", "own"],
			["100.64.0.0/10", "tailscale", "own"],
		]),
	);
	expect(t.approvedRanges()).toHaveLength(2);
	// A withdrawal survives the next start.
	await t.withdraw("192.168.1.0/24");
	vi.resetModules();
	const again = await import("./approved-scope.server");
	const { sqlite } = await import("#/db");
	onTestFinished(() => void sqlite.close());
	expect(again.approvedRanges().map((r) => r.cidr)).toEqual(["100.64.0.0/10"]);
});

it("refuses scans and probes outside the list, and stops a scan whose range is withdrawn", async () => {
	const t = await open();
	const { startDiscovery, probeStored, resumeDiscovery, getDiscoveryRun } =
		await import("./store.server");
	const lab = () =>
		simulatedLab({
			"192.168.1.19": {
				ports: {
					6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }),
				},
			},
		});
	const scan = (transport: ReturnType<typeof lab>, runId?: string) =>
		startDiscovery({
			scope: { ranges: [lan("192.168.1.16/28")], excluded: [] },
			seeds: [],
			signal: new AbortController().signal,
			transport,
			budget: quick,
			ports: [6767],
			...(runId && { runId }),
		});
	const untouched = lab();
	await expect(scan(untouched)).rejects.toThrow(/not approved/);
	expect(untouched.contacted.size).toBe(0);

	await t.approve("192.168.1.0/24");
	const first = await scan(lab(), "r1");
	expect(first.run.status).toBe("completed");
	const found = getDiscoveryRun("r1")?.candidates[0];
	expect(found?.service).toBe("bazarr");

	const slow = lab();
	const connect = slow.connect;
	let contacts = 0;
	slow.connect = async (...args) => {
		if (++contacts === 3) await t.withdraw("192.168.1.0/24");
		return connect(...args);
	};
	const stopped = await scan(slow, "r2");
	expect(stopped.run).toMatchObject({
		status: "cancelled",
		error: expect.stringMatching(/You withdrew the range/),
	});
	expect(contacts).toBeLessThan(10);
	expect(getDiscoveryRun("r2")?.run.error).toMatch(/You withdrew/);

	const signal = new AbortController().signal;
	const after = lab();
	await expect(
		resumeDiscovery("r2", { signal, transport: after }),
	).rejects.toThrow(/approv/);
	await expect(
		probeStored(
			{
				runId: "r1",
				target: { candidateId: found?.id ?? "" },
				fingerprint: "bazarr",
			},
			{ signal, transport: after },
		),
	).rejects.toThrow(/You withdrew/);
	expect(after.contacted.size).toBe(0);
	// Nothing that was recorded is gone.
	expect(getDiscoveryRun("r1")?.candidates).toHaveLength(
		first.candidates.length,
	);
});

it("leaves a scan whose transport could not be built interrupted and resumable at once", async () => {
	const t = await open();
	await t.approve("192.168.1.0/24");
	vi.doMock("./transport.server", () => {
		throw new Error("no sockets here");
	});
	onTestFinished(() => {
		vi.doUnmock("./transport.server");
	});
	const { startDiscovery, resumeDiscovery, getDiscoveryRun } = await import(
		"./store.server"
	);
	const signal = new AbortController().signal;
	await expect(
		startDiscovery({
			scope: { ranges: [lan("192.168.1.16/28")], excluded: [] },
			seeds: [],
			signal,
			budget: quick,
			ports: [6767],
			runId: "r-broken",
		}),
	).rejects.toThrow();
	expect(getDiscoveryRun("r-broken")?.run).toMatchObject({
		status: "interrupted",
		error: expect.stringMatching(/could not start/),
	});
	const row = t.sqlite
		.prepare("SELECT heartbeat_at FROM discovery_runs WHERE id = 'r-broken'")
		.get() as { heartbeat_at: string | null };
	expect(row.heartbeat_at).toBeNull();
	const lab = simulatedLab({
		"192.168.1.19": {
			ports: {
				6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }),
			},
		},
	});
	const resumed = await resumeDiscovery("r-broken", { signal, transport: lab });
	expect(resumed?.run.status).toBe("completed");
});

it("returns a refused scan as failed when another process took it over before the last write", async () => {
	const t = await open();
	await t.approve("192.168.1.0/24");
	const { startDiscovery } = await import("./store.server");
	const lab = simulatedLab({
		"192.168.1.19": {
			ports: {
				6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }),
			},
		},
	});
	const connect = lab.connect;
	let contacts = 0;
	lab.connect = async (...args) => {
		if (++contacts === 3) await t.withdraw("192.168.1.0/24");
		return connect(...args);
	};
	const result = await startDiscovery({
		scope: { ranges: [lan("192.168.1.16/28")], excluded: [] },
		seeds: [],
		signal: new AbortController().signal,
		transport: lab,
		budget: quick,
		ports: [6767],
		runId: "r-taken",
		// The run's last event is saved; then another process claims it.
		onEvent: (event) => {
			if (event.type === "run" && event.run.status === "cancelled")
				t.sqlite
					.prepare(
						"UPDATE discovery_runs SET claim = 'other' WHERE id = 'r-taken'",
					)
					.run();
		},
	});
	expect(result.run).toMatchObject({
		status: "failed",
		error: "Another process took this scan over.",
	});
});

it("never approves the container's own networks unless the LAN itself overlaps them", async () => {
	const t = await open();
	await t.approve("192.168.1.0/24");
	const network = (address: string) => ({
		inContainer: true,
		interfaces: {
			eth0: [
				{
					address,
					netmask: "255.255.255.0",
					family: "IPv4" as const,
					mac: "02:42:ac:12:00:05",
					internal: false,
					cidr: `${address}/24`,
				},
			],
		},
	});
	expect(t.rangeRefusal("172.18.0.5", network("172.18.0.5"))).not.toBeNull();
	expect(t.rangeRefusal("192.168.1.7", network("192.168.1.5"))).toBeNull();
});
it("tells a scan in one loaded copy about a change made in another", async () => {
	const t = await open();
	await t.approve("192.168.1.0/24", "192.168.2.0/24");
	const { startDiscovery } = await import("./store.server");
	const check = t.contactCheck();
	// The server build loads its code twice; the owner's requests arrive in the other copy.
	vi.resetModules();
	const other = await import("./approved-scope.server");
	const { sqlite } = await import("#/db");
	onTestFinished(() => void sqlite.close());
	const proof = () => testProof("ranges", "u-admin");
	const lab = simulatedLab({ "192.168.1.19": { ports: { 6767: null } } });
	const { connect } = lab;
	const asked: string[] = [];
	lab.connect = async (ip, ...rest) => {
		asked.push(ip);
		if (asked.length === 3)
			other.withdrawRange("192.168.1.0/24", await proof());
		return connect(ip, ...rest);
	};
	const stopped = await startDiscovery({
		scope: { ranges: [lan("192.168.1.16/28")], excluded: [] },
		seeds: [],
		signal: new AbortController().signal,
		transport: lab,
		budget: { ...quick, concurrency: 1 },
	});
	expect(stopped.run).toMatchObject({
		status: "cancelled",
		error: expect.stringMatching(/You withdrew the range/),
	});
	// Only connects already under way when the owner withdrew it.
	expect(asked.length).toBeLessThanOrEqual(4);
	expect(check("192.168.1.19")?.reason).toMatch(/You withdrew/);
	expect(check("192.168.2.9")).toBeNull();
	other.neverContact("192.168.2.9", await proof());
	expect(check("192.168.2.9")?.exception).toBe(true);
	other.liftException("192.168.2.9/32", await proof());
	expect(check("192.168.2.9")).toBeNull();
});
it("looks no name up another way when the owner refused the configured DNS server", async () => {
	const t = await open();
	await t.approve("192.168.1.0/24");
	const { startDiscovery } = await import("./store.server");
	const scan = async (resolvers: string[]) => {
		const lab = simulatedLab(
			{ "192.168.1.19": { ports: { 80: null }, rdns: ["b.home.example"] } },
			{ "b.home.example": ["192.168.1.19"] },
		);
		const { run } = await startDiscovery({
			scope: { ranges: [lan("192.168.1.16/28")], excluded: [] },
			seeds: [{ host: "b.home.example", port: 80, source: "connection" }],
			resolvers,
			signal: new AbortController().signal,
			transport: lab,
			budget: quick,
			ports: [80],
		});
		expect(run.status).toBe("completed");
		return { names: lab.resolved, reverse: lab.reverse };
	};
	// Outside the approved ranges is not refused: the hub's own resolver answers, as before.
	expect((await scan(["9.9.9.9"])).names).toEqual(["b.home.example"]);
	await t.except("192.168.1.53");
	expect(await scan(["192.168.1.53"])).toEqual({ names: [], reverse: [] });
	expect(await scan(["192.168.1.53", "9.9.9.9"])).toEqual({
		names: [],
		reverse: [],
	});
	// The other server may be asked, but not in this scan's reach: the hub's own resolver is no
	// way round the refused one.
	expect(await scan(["192.168.1.53", "192.168.1.200"])).toEqual({
		names: [],
		reverse: [],
	});
	// Another configured server that may be asked is asked.
	expect((await scan(["192.168.1.53", "192.168.1.20"])).names).toEqual([
		"b.home.example",
	]);
});

it("stops every request through a name once its upstream is excepted, in a scan and before a look", async () => {
	const t = await open();
	const { startDiscovery, probeStored, LookRefused } = await import(
		"./store.server"
	);
	await t.approve("192.168.1.0/24");
	let byName = 0;
	let exceptAfter = 3;
	const lidarr = servarrRoutes("v1", {
		"/login": page("Login - Lidarr", "<form></form>"),
	});
	const lab = () => {
		const l = simulatedLab(
			{
				"192.168.1.6": {
					ports: {
						80: (probe) =>
							probe.hostHeader === "lidarr.lan"
								? lidarr(probe)
								: { status: 200, headers: {}, body: "", truncated: false },
					},
				},
			},
			{ "lidarr.lan": ["192.168.1.6"] },
		);
		const ask = l.http;
		l.http = async (probe) => {
			const reply = await ask(probe);
			if (probe.hostHeader === "lidarr.lan" && ++byName === exceptAfter)
				await t.except("192.168.1.14");
			return reply;
		};
		return l;
	};
	const scan = (runId: string) =>
		startDiscovery({
			scope: { ranges: [lan("192.168.1.0/28")], excluded: [] },
			seeds: [
				{
					host: "lidarr.lan",
					port: 80,
					source: "connection",
					upstream: "192.168.1.14",
				},
			],
			signal: new AbortController().signal,
			transport: lab(),
			budget: { ...quick, concurrency: 1 },
			ports: [80],
			runId,
		});
	await scan("r1");
	// The owner's word holds from the request after it: the proxy passes nothing more on.
	expect(byName).toBe(exceptAfter);

	await t.lift("192.168.1.14/32");
	byName = 0;
	exceptAfter = 0;
	const second = await scan("r2");
	const named = second.candidates.find((c) => c.hostHeader === "lidarr.lan");
	expect(named?.service).toBe("lidarr");
	await t.except("192.168.1.14");
	byName = 0;
	const look = probeStored(
		{
			runId: "r2",
			target: { candidateId: named?.id ?? "" },
			fingerprint: "lidarr",
		},
		{ signal: new AbortController().signal, transport: lab() },
	);
	// Its own reason: approving a range again cannot lift a "never contact" entry.
	await expect(look).rejects.toBeInstanceOf(LookRefused);
	await expect(look).rejects.toThrow(/never to contact/);
	expect(byName).toBe(0);
});

it("refuses the owner-confirmed look behind an unknown upstream while any address is never to be contacted", async () => {
	const t = await open();
	const { startDiscovery, probeStored, LookRefused } = await import(
		"./store.server"
	);
	await t.approve("192.168.1.0/24");
	let byName = 0;
	const lab = simulatedLab(
		{
			"192.168.1.6": {
				ports: {
					80: (probe) => {
						if (probe.hostHeader) byName++;
						return {
							status: 302,
							headers: { location: "/login" },
							body: "",
							truncated: false,
						};
					},
				},
			},
		},
		{ "lidarr.lan": ["192.168.1.6"] },
	);
	const run = await startDiscovery({
		scope: { ranges: [lan("192.168.1.0/28")], excluded: [] },
		seeds: [{ host: "lidarr.lan", port: 80, source: "connection" }],
		signal: new AbortController().signal,
		transport: lab,
		budget: quick,
		ports: [],
		runId: "r1",
	});
	const named = run.candidates.find((c) => c.hostHeader === "lidarr.lan");
	expect(named?.possible).toEqual(["lidarr"]);
	// Anywhere: the proxy could lead there, and nothing says where its upstream is.
	await t.except("192.168.1.200");
	byName = 0;
	const look = probeStored(
		{
			runId: "r1",
			target: { candidateId: named?.id ?? "" },
			fingerprint: "lidarr",
		},
		{
			signal: new AbortController().signal,
			transport: lab,
			ownerConfirmed: true,
		},
	);
	await expect(look).rejects.toBeInstanceOf(LookRefused);
	await expect(look).rejects.toThrow(/never contact/);
	expect(byName).toBe(0);
});

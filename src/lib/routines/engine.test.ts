import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { Reading } from "#/lib/adapters/providers";
import {
	editKnowledge,
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testOrigin,
	testProof,
} from "#/lib/test-auth";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Isolated temp DB and KB dir with synthetic auth; nothing reaches the network. */
async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-routines-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	await (await import("#/lib/kb/engine.server")).ensureKnowledgeBaseLoaded();
	const schema = await import("#/db/schema");
	const engine = await import("./engine.server");
	const { handleRoutinesRequest } = await import("./http.server");
	const tools = await import("#/lib/mcp/tools");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	function saveReading(id: string, driver: string, reading: Reading) {
		db.insert(schema.providers)
			.values({
				id,
				kind: "nas",
				driver,
				name: id,
				baseUrl: "https://example.test",
				configJson: JSON.stringify({ reading }),
			})
			.onConflictDoUpdate({
				target: schema.providers.id,
				set: { configJson: JSON.stringify({ reading }) },
			})
			.run();
	}
	async function call(method: "GET" | "POST", session: string, body?: unknown) {
		const response = await handleRoutinesRequest(
			new Request(`${testOrigin}/api/routines`, {
				method,
				headers: sessionHeaders(session, testOrigin),
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
		return {
			status: response.status,
			// biome-ignore lint/suspicious/noExplicitAny: tests read loose JSON answers
			body: (await response.json()) as Record<string, any>,
		};
	}
	return { dir, db, schema, engine, tools, saveReading, call };
}

const volume = (progress: number): Reading => ({
	ok: true,
	checkedAt: new Date().toISOString(),
	detail: "ok",
	items: [
		{
			id: "v1",
			name: "Media",
			kind: "drive",
			status: "Ready",
			progress,
			labels: { type: "volume" },
		},
	],
});

it("opens, updates, resolves and reopens findings by fingerprint", async () => {
	const { engine, saveReading } = await setup();
	saveReading("nas", "ugreen", volume(90));
	let run = await engine.runRoutines(["storage-capacity"], "manual");
	expect(run).toMatchObject({ opened: 1, resolved: 0 });
	expect(run.briefing.status).toBe("attention");

	saveReading("nas", "ugreen", volume(97));
	run = await engine.runRoutines(["storage-capacity"], "manual");
	expect(run.opened).toBe(0);
	const [open] = engine.listFindings();
	expect(open).toMatchObject({
		severity: "critical",
		title: "Media is 97% full",
		status: "open",
	});

	saveReading("nas", "ugreen", volume(40));
	run = await engine.runRoutines(["storage-capacity"], "scheduled");
	expect(run).toMatchObject({ opened: 0, resolved: 1 });
	expect(engine.listFindings()).toEqual([]);
	expect(engine.listFindings({ status: "resolved" })).toHaveLength(1);

	saveReading("nas", "ugreen", volume(88));
	run = await engine.runRoutines(["storage-capacity"], "manual");
	expect(run.opened).toBe(1);
	expect(engine.listFindings({ status: "all" })).toHaveLength(1);
});

it("says that storage is degraded before any run and with the check turned off", async () => {
	const { engine, saveReading } = await setup();
	const degraded = volume(40);
	degraded.items[0].status = "Degraded";
	saveReading("nas", "ugreen", degraded);
	const said = {
		status: "attention",
		headline: expect.stringContaining("storage is degraded"),
		storage: [expect.stringMatching(/^Media: degraded · the UGREEN/)],
	};
	const read = () => {
		const { headline, ...rest } = engine.readBriefing();
		return { ...rest, headline: headline.toLowerCase() };
	};
	expect(read()).toMatchObject({ ...said, lastRunAt: null });

	engine.configureRoutine("connection-health", { enabled: false });
	await engine.runRoutines("due", "manual");
	expect(engine.listFindings().some(({ subject }) => subject.id === "v1")).toBe(
		false,
	);
	expect(read()).toMatchObject(said);

	saveReading("nas", "ugreen", volume(40));
	expect(read()).toMatchObject({ storage: [] });
	expect(read().headline).not.toContain("degraded");
});

it("reports inventory-only degraded drive and host status without providers and clears on recovery", async () => {
	const { engine, call } = await setup();
	const clear = { status: "clear", headline: "All clear", storage: [] };
	const degradedFor = (name: string) => ({
		status: "attention",
		headline: "Storage is recorded as degraded",
		storage: [
			`Storage on ${name} is recorded as “degraded”. If that is solved, update the device.`,
		],
	});

	// 1. Drive-only degraded with a healthy volume (before and after running routines).
	const driveWithVol = {
		id: "nas-drive-vol",
		name: "Archive NAS",
		role: "NAS",
		ip: "192.0.2.43",
		status: "online",
		volumes: [{ name: "Archive", capacity: "16 TB", state: "healthy" }],
	};
	await editKnowledge({
		inventory: {
			hosts: [
				{
					...driveWithVol,
					drives: [
						{ bay: "01", status: "healthy" },
						{ bay: "04", status: "degraded" },
					],
				},
			],
		},
	});
	expect(await engine.currentBriefing()).toMatchObject({
		...degradedFor("Archive NAS"),
		lastRunAt: null,
	});
	await engine.runRoutines("all", "manual");
	expect((await call("GET", "member")).body.briefing).toMatchObject(
		degradedFor("Archive NAS"),
	);
	await editKnowledge({
		inventory: {
			hosts: [
				{
					...driveWithVol,
					drives: [
						{ bay: "01", status: "healthy" },
						{ bay: "04", status: "healthy" },
					],
				},
			],
		},
	});
	expect(await engine.currentBriefing()).toMatchObject(clear);

	// 2. Drive-only degraded with volumes absent.
	const driveOnly = {
		id: "nas-drive-only",
		name: "Bay NAS",
		role: "NAS",
		ip: "192.0.2.44",
		status: "online",
	};
	await editKnowledge({
		inventory: {
			hosts: [{ ...driveOnly, drives: [{ bay: "02", status: "degraded" }] }],
		},
	});
	expect(await engine.currentBriefing()).toMatchObject(degradedFor("Bay NAS"));
	await editKnowledge({
		inventory: {
			hosts: [{ ...driveOnly, drives: [{ bay: "02", status: "healthy" }] }],
		},
	});
	expect(await engine.currentBriefing()).toMatchObject(clear);

	// 3. Host status degraded with healthy volume and drives.
	const hostWithVol = {
		id: "nas-host-vol",
		name: "Vault NAS",
		role: "NAS",
		ip: "192.0.2.45",
		volumes: [{ name: "Vault", capacity: "8 TB", state: "healthy" }],
		drives: [{ bay: "01", status: "healthy" }],
	};
	await editKnowledge({
		inventory: { hosts: [{ ...hostWithVol, status: "degraded" }] },
	});
	expect(await engine.currentBriefing()).toMatchObject(
		degradedFor("Vault NAS"),
	);
	await editKnowledge({
		inventory: { hosts: [{ ...hostWithVol, status: "online" }] },
	});
	expect(await engine.currentBriefing()).toMatchObject(clear);

	// 4. Host status degraded and offline on a NAS host with volumes and drives absent.
	const hostOnly = {
		id: "nas-host-only",
		name: "Edge NAS",
		role: "NAS",
		ip: "192.0.2.46",
	};
	await editKnowledge({
		inventory: { hosts: [{ ...hostOnly, status: "degraded" }] },
	});
	expect(await engine.currentBriefing()).toMatchObject(degradedFor("Edge NAS"));
	await editKnowledge({
		inventory: { hosts: [{ ...hostOnly, status: "offline" }] },
	});
	expect(await engine.currentBriefing()).toMatchObject({
		status: "attention",
		headline: "Storage needs attention",
		storage: [
			"Storage on Edge NAS is recorded as “offline”. If that is solved, update the device.",
		],
	});
	await editKnowledge({
		inventory: { hosts: [{ ...hostOnly, status: "online" }] },
	});
	expect(await engine.currentBriefing()).toMatchObject(clear);

	// 5. Non-storage hosts with offline or failed status and no drives/volumes stay clear.
	await editKnowledge({
		inventory: {
			hosts: [
				{
					id: "laptop",
					name: "Laptop",
					role: "Laptop",
					ip: "192.0.2.50",
					status: "offline",
				},
				{
					id: "router",
					name: "Router",
					role: "Router or access point",
					ip: "192.0.2.1",
					status: "failed",
				},
			],
		},
	});
	expect(await engine.currentBriefing()).toMatchObject(clear);
});

it("schedules due routines, records only meaningful scheduled runs and resolves when disabled", async () => {
	const { engine, saveReading } = await setup();
	const t0 = new Date("2026-06-01T00:00:00.000Z");
	expect(engine.dueRoutines(t0)).toEqual(engine.scheduleIds);
	await engine.runRoutines("due", "scheduled", t0);
	// The curator runs one job at a time, so its others wait for a later tick.
	expect(engine.dueRoutines(t0)).toEqual(["network-scan", "knowledge-upkeep"]);
	expect(engine.listRuns()).toEqual([]);
	expect(engine.dueRoutines(new Date(t0.getTime() + 16 * 60_000))).toContain(
		"connection-health",
	);

	saveReading("nas", "ugreen", volume(99));
	await engine.runRoutines(
		["storage-capacity"],
		"scheduled",
		new Date(t0.getTime() + 61 * 60_000),
	);
	expect(engine.listRuns()).toMatchObject([
		{ routine: "storage-capacity", opened: 1 },
	]);

	engine.configureRoutine("storage-capacity", { enabled: false });
	expect(engine.listFindings()).toEqual([]);
	expect(
		engine.dueRoutines(new Date(t0.getTime() + 10 * 86_400_000)),
	).not.toContain("storage-capacity");
	const skipped = await engine.runRoutines(["storage-capacity"], "manual");
	expect(skipped.ran).toEqual([]);
});

it("settles nothing for a routine the owner turned off while it was evaluated", async () => {
	const { engine, saveReading } = await setup();
	saveReading("nas", "ugreen", volume(99));
	const pass = engine.runRoutines(["storage-capacity"], "manual");
	engine.configureRoutine("storage-capacity", { enabled: false });
	expect(await pass).toMatchObject({ found: 0, opened: 0 });
	expect(engine.listFindings({ status: "all" })).toEqual([]);
	expect(engine.listRuns()).toEqual([]);
});

it("lets members read, admins manage, and rejects invalid commands", async () => {
	const { call, saveReading } = await setup();
	saveReading("docker", "docker", {
		ok: true,
		checkedAt: new Date().toISOString(),
		detail: "ok",
		items: [{ id: "c1", name: "plex", kind: "container", status: "paused" }],
	});
	expect((await call("GET", "member")).body.canManage).toBe(false);
	expect((await call("POST", "member", { action: "run" })).status).toBe(403);
	expect(
		(await call("POST", "admin", { action: "configure", id: "nope" })).status,
	).toBe(400);
	expect(
		(
			await call("POST", "admin", {
				action: "configure",
				id: "stale-checks",
				intervalMinutes: 7,
			})
		).status,
	).toBe(400);

	const saved = await call("POST", "admin", {
		action: "save-check",
		check: {
			title: "Paused containers",
			match: { driver: "docker", kind: "container" },
			when: { field: "status", op: "equals", value: "paused" },
		},
	});
	expect(saved.status).toBe(200);
	const run = await call("POST", "admin", { action: "run", ids: ["custom"] });
	expect(run.body.opened).toBe(1);

	const briefing = (await call("GET", "member")).body.briefing;
	expect(briefing.findings[0]).toMatchObject({
		routine: "custom",
		title: "Paused containers: plex",
	});
	const ack = await call("POST", "admin", {
		action: "acknowledge",
		fingerprints: [briefing.findings[0].fingerprint],
	});
	expect(ack.body.acknowledged).toBe(1);

	const removed = await call("POST", "admin", {
		action: "delete-check",
		id: saved.body.check.id,
	});
	expect(removed.status).toBe(200);
	expect((await call("GET", "member")).body.briefing.findings).toEqual([]);
	expect(
		(
			await call("POST", "admin", {
				action: "save-check",
				check: {
					title: "x",
					when: { field: "label", op: "equals", value: "y" },
				},
			})
		).status,
	).toBe(400);
});

it("exposes briefing tools to agents and turns custom-check proposals into owner approvals", async () => {
	const { tools, engine, saveReading } = await setup();
	saveReading("nas", "ugreen", volume(96));
	const names = tools.agentActions.map((action) => action.name);
	expect(names).toEqual(
		expect.arrayContaining([
			"hub_briefing",
			"findings_list",
			"routines_list",
			"connections_readings",
			"custom_check_propose",
		]),
	);

	const ran = (
		await tools.invokeAction(
			"routines_run",
			{ routines: ["storage-capacity"] },
			"ui",
		)
	).result as { opened: number };
	expect(ran.opened).toBe(1);
	expect(engine.listRuns()[0]).toMatchObject({ trigger: "manual" });
	const briefing = (await tools.invokeAction("hub_briefing", {}, "hub-ai"))
		.result as { status: string };
	expect(briefing.status).toBe("critical");
	const readings = (
		await tools.invokeAction("connections_readings", { kind: "drive" }, "mcp")
	).result as { items: unknown[] }[];
	expect(readings[0].items).toHaveLength(1);
	expect(readings[0]).not.toHaveProperty("backups");
	saveReading("nas", "ugreen", {
		...volume(96),
		backups: [{ name: "Nightly", lastSuccessAt: null, lastAttemptAt: null }],
	});
	expect(
		(await tools.invokeAction("connections_readings", {}, "mcp")).result,
	).toMatchObject([
		{ backups: [{ name: "Nightly", lastSuccessAt: "not known" }] },
	]);
	saveReading("nas", "beszel", {
		...volume(96),
		items: [
			{
				id: "system:nas",
				name: "nas",
				kind: "device",
				status: "online",
				labels: {
					cpu: "4%",
					networkUploadHistory: "ff".repeat(60),
					networkDownloadHistory: "ff".repeat(60),
					networkHistoryAt: "2026-01-10T12:00:00.000Z",
				},
			},
		],
	});
	expect(
		(await tools.invokeAction("connections_readings", {}, "mcp")).result,
	).toMatchObject([{ items: [{ labels: { cpu: "4%" } }] }]);
	expect(
		JSON.stringify(
			(await tools.invokeAction("connections_readings", {}, "hub-ai")).result,
		),
	).not.toContain("History");
	saveReading("nas", "ugreen", volume(96));

	const proposal = await tools.invokeAction(
		"custom_check_propose",
		{
			title: "Volume over 80",
			match: { kind: "drive" },
			when: { field: "progress", op: "above", value: "80" },
		},
		"mcp",
	);
	expect(proposal.job?.status).toBe("pending");
	expect(engine.listChecks()).toEqual([]);
	const job = proposal.job;
	if (!job) throw new Error("Expected a pending proposal");
	const approved = await tools.approveProposal(
		job.id,
		job.planHash,
		await testProof("approve", "u-admin"),
	);
	expect(approved.status).toBe("succeeded");
	expect(engine.listChecks()).toMatchObject([
		{ title: "Volume over 80", severity: "warning" },
	]);
	await expect(
		tools.invokeAction(
			"custom_check_propose",
			{
				title: "Volume over 80",
				match: { kind: "drive" },
				when: { field: "progress", op: "above", value: "80" },
			},
			"mcp",
		),
	).rejects.toMatchObject({ status: 409 });
});

it("keeps agent reads side-effect free and leaves running routines to signed-in admins", async () => {
	const { engine, tools, saveReading, call } = await setup();
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	saveReading("nas", "ugreen", volume(96));
	const state = () => ({
		runs: engine.listRuns().length,
		findings: engine.listFindings({ status: "all", limit: 200 }).length,
	});
	const before = state();

	for (const actor of ["mcp", "hub-ai"] as const) {
		for (const name of [
			"hub_briefing",
			"findings_list",
			"routines_list",
			"connections_readings",
		])
			await tools.invokeAction(name, {}, actor);
		await expect(
			tools.invokeAction("routines_run", {}, actor),
		).rejects.toMatchObject({ status: 404 });
	}
	expect(tools.agentActions.map((action) => action.name)).not.toContain(
		"routines_run",
	);

	const headers = sessionHeaders(testMcpKeys.propose);
	headers.set("Authorization", `Bearer ${testMcpKeys.propose}`);
	const rpc = (id: number, method: string, params: unknown) =>
		handleMcpRequest(
			new Request("https://hub.example.org/", {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
			}),
		);
	const listed = await (await rpc(1, "tools/list", {})).text();
	expect(listed).toContain("hub_briefing");
	// Agents may only propose a run (routines_run_propose); the direct run stays admin-only.
	expect(listed).not.toContain('"name":"routines_run"');
	await rpc(2, "tools/call", { name: "routines_run", arguments: {} });
	expect(state()).toEqual(before);

	const action = (session: string) =>
		handleActionRequest(
			new Request("https://hub.example.org/", {
				method: "POST",
				headers: sessionHeaders(session),
				body: JSON.stringify({ action: "routines_run", input: {} }),
			}),
		);
	expect((await action("member")).status).toBe(403);
	expect((await call("POST", "member", { action: "run" })).status).toBe(403);
	expect(state()).toEqual(before);
	expect((await action("admin")).status).toBe(200);
	expect(state().runs).toBeGreaterThan(before.runs);
	expect(engine.listRuns()[0]).toMatchObject({ trigger: "manual" });
});

it("does not claim the hub is healthy before anything real has been checked", async () => {
	const { engine, tools, saveReading } = await setup();
	expect(engine.readBriefing()).toMatchObject({
		status: "unchecked",
		headline: "Nothing checked yet · connect a source or add a device",
	});
	await engine.runRoutines("all", "manual");
	const empty = (await tools.invokeAction("hub_briefing", {}, "mcp"))
		.result as { status: string };
	expect(empty.status).toBe("unchecked");

	saveReading("nas", "ugreen", volume(40));
	expect(engine.readBriefing().status).toBe("clear");
});

it("waits for a first run before calling a hub with readings clear", async () => {
	const { engine, saveReading } = await setup();
	saveReading("nas", "ugreen", volume(40));
	expect(engine.readBriefing()).toMatchObject({
		status: "unchecked",
		headline: "Routines have not run yet",
	});
	await engine.runRoutines("all", "manual");
	expect(engine.readBriefing()).toMatchObject({ status: "clear" });
});

it("keeps every other check running and says why when knowledge cannot be opened", async () => {
	const { engine, saveReading, dir } = await setup();
	saveReading("nas", "ugreen", volume(96));
	await engine.runRoutines("all", "manual");
	const { closePrimary } = await import("#/lib/kb/akb/runtime.server");
	await closePrimary();
	writeFileSync(join(dir, "akb-primary.db"), "damaged");
	const { ran } = await engine.runRoutines("all", "manual");
	expect(ran).toContain("storage-capacity");
	expect(ran).not.toContain("inventory-drift");
	expect(engine.listFindings()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ routine: "storage-capacity" }),
			expect.objectContaining({
				title: "Knowledge is not available",
				detail: expect.stringContaining("An administrator has to look at it."),
			}),
		]),
	);
});

it.each([
	"fails",
	"takes too long",
])("tells once that gathering %s, keeps what was found and waits for the next time", async (how) => {
	const { engine, saveReading } = await setup();
	const at = (minutes: number) =>
		new Date(Date.UTC(2026, 11, 1) + minutes * 60_000);
	saveReading("nas", "ugreen", volume(96));
	await engine.runRoutines(["storage-capacity"], "manual", at(0));
	const [full] = engine.listFindings();
	const kb = await import("#/lib/kb/engine.server");
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const read = vi
		.spyOn(kb, "exportKnowledgeBase")
		.mockImplementation(() =>
			how === "fails"
				? Promise.reject(new Error("private text"))
				: new Promise(() => undefined),
		);
	const local = engine.scheduleIds.filter(
		(id) => !/^(?:device-check|network-scan|knowledge-upkeep)$/.test(id),
	);
	const notice = "The routines could not run";
	const titles = () => engine.listFindings().map(({ title }) => title);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		for (const [minute, ids] of [
			[1, local],
			// Others are due next time, and it is still one notice.
			[2, [...local].reverse()],
		] as const) {
			const pass = engine.runRoutines([...ids], "scheduled", at(minute));
			await vi.advanceTimersByTimeAsync(121_000);
			const { ran, briefing } = await pass;
			expect(ran).toEqual([]);
			expect(briefing.findings.map(({ title }) => title).sort()).toEqual(
				[full.title, notice].sort(),
			);
			for (const id of local)
				expect(engine.dueRoutines(at(minute + 1))).not.toContain(id);
		}
	} finally {
		vi.useRealTimers();
		read.mockRestore();
	}
	// Neither confirmed nor over.
	expect(
		engine.listFindings().find((f) => f.fingerprint === full.fingerprint),
	).toEqual(full);
	expect(JSON.stringify(log.mock.calls)).not.toContain("private text");
	log.mockRestore();
	// Any pass that works ends it, whichever routine runs.
	await engine.runRoutines(["storage-capacity"], "scheduled", at(3));
	expect(titles()).toEqual([full.title]);
}, 10_000);

it("keeps every finding of a routine that fails, beside more than 500 others", async () => {
	const { engine, saveReading, db, schema } = await setup();
	const at = (minutes: number) =>
		new Date(Date.UTC(2026, 11, 1) + minutes * 60_000);
	saveReading("nas", "ugreen", volume(96));
	await engine.runRoutines(["storage-capacity"], "manual", at(0));
	const [full] = engine.listFindings();
	db.insert(schema.findings)
		.values(
			Array.from({ length: 520 }, (_, n) => ({
				fingerprint: `inventory-drift:host:h${n}:x`,
				routine: "inventory-drift",
				severity: "info" as const,
				title: "Synthetic",
				detail: "Synthetic",
				subjectJson: JSON.stringify({ type: "host", id: `h${n}`, name: "h" }),
				source: "Test",
				ask: "?",
				status: "open" as const,
				firstSeen: at(1),
				lastSeen: at(1),
			})),
		)
		.run();
	const { builtinRoutines } = await import("./catalog");
	const storage = builtinRoutines.find(({ id }) => id === "storage-capacity");
	if (!storage) throw new Error("no such routine");
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const broken = vi.spyOn(storage, "evaluate").mockImplementation(() => {
		throw new Error("private text");
	});
	const { resolved } = await engine.runRoutines(
		["storage-capacity"],
		"scheduled",
		at(2),
	);
	broken.mockRestore();
	log.mockRestore();
	expect(resolved).toBe(0);
	const row = db
		.select()
		.from(schema.findings)
		.all()
		.find(({ fingerprint }) => fingerprint === full.fingerprint);
	expect(row).toMatchObject({ status: "open", resolvedAt: null });
});

it.each([
	"evaluated",
	"settled",
])("tells of a routine that fails while it is %s, keeps what it found and runs all others", async (when) => {
	const { engine, saveReading, call, db } = await setup();
	saveReading("nas", "ugreen", volume(96));
	const at = (minutes: number) =>
		new Date(Date.UTC(2026, 11, 1) + minutes * 60_000);
	await engine.runRoutines(["storage-capacity"], "manual", at(0));
	const [full] = engine.listFindings();
	// Something for another routine to report.
	saveReading("docker", "docker", {
		ok: false,
		checkedAt: at(0).toISOString(),
		detail: "No answer",
		items: [],
	});
	const { builtinRoutines } = await import("./catalog");
	const storage = builtinRoutines.find(({ id }) => id === "storage-capacity");
	if (!storage) throw new Error("no such routine");
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const broken = vi.spyOn(storage, "evaluate");
	if (when === "evaluated")
		broken.mockImplementation(() => {
			throw new Error("private text");
		});
	// The database refuses this one finding.
	else
		db.$client.exec(
			"CREATE TRIGGER refuse BEFORE UPDATE ON findings WHEN OLD.routine = 'storage-capacity' AND OLD.fingerprint NOT LIKE '%:failed' BEGIN SELECT RAISE(ABORT, 'private text'); END",
		);
	const local = engine.scheduleIds.filter(
		(id) => !/^(?:device-check|network-scan|knowledge-upkeep)$/.test(id),
	);
	const { ran } = await engine.runRoutines(local, "manual", at(1));
	expect([...ran].sort()).toEqual([...local].sort());
	const failure = `${storage.title} could not finish`;
	const open = () => engine.listFindings();
	expect(open().map(({ title }) => title)).toContain(failure);
	// Neither confirmed nor over.
	expect(open().find((f) => f.fingerprint === full.fingerprint)).toEqual(full);
	expect(open().some((f) => f.routine === "connection-health")).toBe(true);
	expect(engine.listRuns().filter(({ ok }) => !ok)).toMatchObject([
		{ routine: "storage-capacity" },
	]);
	const failed = async () =>
		(await call("GET", "member")).body.routines
			.filter((row: { failed: boolean }) => row.failed)
			.map((row: { id: string }) => row.id);
	expect(await failed()).toEqual(["storage-capacity"]);
	expect(log.mock.calls).toEqual([
		["[ancharr] A routine failed:", "storage-capacity"],
	]);
	// It waits for its next time like any other, instead of failing at every tick.
	for (const id of local) expect(engine.dueRoutines(at(2))).not.toContain(id);
	broken.mockRestore();
	log.mockRestore();
	db.$client.exec("DROP TRIGGER IF EXISTS refuse");
	await engine.runRoutines(["storage-capacity"], "manual", at(120));
	expect(open().map(({ title }) => title)).not.toContain(failure);
	expect(open().map(({ title }) => title)).toContain(full.title);
	expect(await failed()).toEqual([]);
});

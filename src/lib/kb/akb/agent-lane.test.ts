import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Actor } from "@cleocode/akb-core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { stubAuth, testProof } from "#/lib/test-auth";
import { parseKnowledgeArchive } from "../archive";
import { UNKNOWN_KIND } from "../unconfirmed";
import { createGeneration } from "./activation.server";
import type { AgentWrite } from "./agent-lane.server";

const source = parseKnowledgeArchive({
	version: 1,
	inventory: {
		hosts: [{ id: "nas", name: "Storage", role: "NAS", ip: "192.0.2.3" }],
	},
	facts: [
		{
			slug: "backup",
			category: "runbook",
			title: "Backup",
			summary: "Nightly",
			content: "Check the disks.",
		},
	],
});
const router = {
	id: "router",
	name: "Router",
	role: "Gateway",
	ip: "192.0.2.1",
};
const web = {
	id: "web",
	name: "Web",
	category: "Apps",
	host: "router",
	ip: "192.0.2.1",
	port: 80,
	url: "http://192.0.2.1",
};
const note = {
	slug: "uplink",
	category: "network" as const,
	title: "Uplink",
	summary: "One uplink",
	content: "The router has one uplink.",
	hostId: "router",
};
const seen = new Map([
	["obs-1", "192.0.2.1"],
	["obs-2", "192.0.2.1"],
	["obs-3", "192.0.2.3"],
]);

const scope = {
	ranges: ["192.0.2.0/24", "198.51.100.0/24"],
	names: new Map([
		["web.example.org", "192.0.2.1"],
		["elsewhere.example.org", "192.0.2.3"],
		["away.example.org", "203.0.113.9"],
	]),
};

afterEach(() => {
	vi.unstubAllEnvs();
});

async function boot() {
	vi.resetModules();
	stubAuth();
	const { sqlite } = await import("#/db");
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, role TEXT, banned INTEGER);
		INSERT OR IGNORE INTO "user" VALUES ('owner','admin',0),('member','user',0);
	`);
	const kb = await import("../engine.server");
	const runtime = await import("./runtime.server");
	const lane = await import("./agent-lane.server");
	const undo = await import("./agent-undo.server");
	const memory = await import("./memory.server");
	const tools = await import("#/lib/mcp/tools");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const { listJobs } = await import("#/lib/actions/journal.server");
	async function stop() {
		await runtime.closePrimary();
		if (sqlite.open) sqlite.close();
	}
	onTestFinished(stop);
	const as = <T>(id: string, work: () => T) =>
		runAsSignedInUser({ user: { id } }, work);
	const viewer: Actor = {
		id: "user:viewer",
		kind: "human",
		roles: ["owner"],
		audience: "internal",
		spaces: ["main"],
	};
	const inspect = () =>
		runtime.withPrimary(async ({ kb: store }) => ({
			head: await store.head(),
			pending: await store.pending(viewer),
			index: await store.history(viewer, "archive.index"),
			problems: await store.verifyIntegrity(),
		}));
	const write = (step: string, changes: AgentWrite["changes"], more = {}) =>
		lane.writeAgentKnowledge({
			agent: "setup",
			runId: "run-1",
			step,
			changes,
			observations: seen,
			scope,
			...more,
		});
	const outcomes = async (work: ReturnType<typeof write>) =>
		(await work).entries.map(({ ref, outcome, reason }) =>
			[ref, outcome, reason].filter(Boolean).join(" "),
		);
	return {
		sqlite,
		kb,
		runtime,
		undo,
		memory,
		tools,
		as,
		stop,
		viewer,
		inspect,
		write,
		outcomes,
		listJobs,
		owner: <T>(work: () => T) => as("owner", work),
	};
}

async function fixture() {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "ancharr-lane-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	const dbPath = path.join(dir, "ancharr.db");
	const kbDir = path.join(dir, "kb");
	vi.stubEnv("DATABASE_URL", dbPath);
	vi.stubEnv("ANCHARR_KB_DIR", kbDir);
	fs.mkdirSync(kbDir);
	vi.resetModules();
	const { sqlite } = await import("#/db");
	await createGeneration(dbPath, sqlite, source);
	sqlite.close();
	return boot();
}

/** Hosts with a kind, as an earlier release wrote them: "Server" for whatever it could not tell. */
async function oldServer(
	t: Awaited<ReturnType<typeof boot>>,
	ids: string[],
	run = "run-0",
	more = {},
) {
	const { operations, submitOnce } = await import("./changes.server");
	const { publishingAgent } = await import("./actors.server");
	const { mergeArchive } = await import("./projection.server");
	const actor = publishingAgent("setup");
	await t.runtime.withPrimary(async ({ kb, archive }) => {
		const hosts = ids.map((id, at) => ({
			...box(id, 60 + at),
			role: "Server",
			...more,
		}));
		await submitOnce(kb, actor, {
			ops: await operations(
				kb,
				actor,
				archive,
				mergeArchive(archive, { version: 1, inventory: { hosts }, facts: [] }),
				() => ({ basis: "inferred", run }),
			),
			reason: "An earlier release",
			evidence: [{ type: "system", ref: "test" }],
			run,
			idempotency_key: `${run}:old`,
		});
	});
}
const box = (id: string, end: number) => ({
	id,
	name: id,
	role: "Server",
	ip: `192.0.2.${end}`,
});

it("never lets Ancharr's old word for an unknown device pass as a server", async () => {
	const t = await fixture();
	const kinds = async () =>
		Object.fromEntries(
			(await t.kb.exportKnowledgeBase()).inventory.hosts?.map(
				({ id, role }) => [id, role],
			) ?? [],
		);
	const own = async (...hosts: object[]) =>
		t.kb.importKnowledgeBase(
			{ version: 1, inventory: { hosts }, facts: [] },
			await testProof("import", "owner"),
		);
	await oldServer(t, ["old", "renamed", "retold", "chosen", "moved"]);
	expect(await kinds()).toMatchObject({
		old: UNKNOWN_KIND,
		chosen: UNKNOWN_KIND,
	});
	expect(
		t.kb.readKnowledgeSnapshotFromDb().hosts.find(({ id }) => id === "old"),
	).toMatchObject({ role: UNKNOWN_KIND, provenance: { run: "run-0" } });
	// The export coming back changes nothing and confirms nothing.
	const { head } = await t.inspect();
	await t.kb.importKnowledgeBase(
		await t.kb.exportMarked(),
		await testProof("import", "owner"),
	);
	expect((await t.inspect()).head).toBe(head);
	// Nor does the export an earlier release made, which calls them all servers.
	const { inventory, ...rest } = await t.kb.exportMarked();
	await t.kb.importKnowledgeBase(
		{
			...rest,
			inventory: {
				...inventory,
				hosts: inventory.hosts?.map((host) =>
					host.role === UNKNOWN_KIND ? { ...host, role: "Server" } : host,
				),
			},
		},
		await testProof("import", "owner"),
	);
	expect((await t.inspect()).head).toBe(head);

	const now = async (id: string) =>
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.find(
			(host) => host.id === id,
		) as ReturnType<typeof box>;
	// A new name says nothing about the kind, whoever gives it.
	await own({ ...(await now("renamed")), name: "Hall" });
	await t.write(
		"name",
		{ hosts: [{ ...(await now("retold")), name: "Attic" }] },
		{ agent: "chat", runId: "chat.1" },
	);
	// Nor does an agent that still uses the old word.
	await t.write("again", { hosts: [{ ...box("moved", 64), os: "Linux" }] });
	// The owner makes the record their own, and then says it is one.
	await own({ ...(await now("chosen")), name: "Mine" });
	await own({ ...(await now("chosen")), name: "chosen", role: "Server" });
	expect(await kinds()).toMatchObject({
		renamed: UNKNOWN_KIND,
		retold: UNKNOWN_KIND,
		moved: UNKNOWN_KIND,
		chosen: "Server",
	});
	// From then on that is the owner's word, and nothing but the owner changes it.
	for (const change of [{ role: UNKNOWN_KIND }, { name: "Other" }])
		expect(
			await t.outcomes(
				t.write(`check-${Object.keys(change)}`, {
					hosts: [{ ...box("chosen", 63), ...change }],
				}),
			),
		).toEqual(["host:chosen held owner-confirmed"]);
	expect(await now("chosen")).toEqual(box("chosen", 63));
	expect((await t.inspect()).problems).toEqual([]);
});

it("keeps the word of somebody who told the assistant that it is a server", async () => {
	const t = await fixture();
	const chat = { agent: "chat", runId: "chat.1" };
	await t.write("told", { hosts: [box("told", 61)] }, chat);
	expect(
		await t.outcomes(
			t.write("check", { hosts: [{ ...box("told", 61), name: "Other" }] }),
		),
	).toEqual(["host:told held owner-confirmed"]);
	await t.write(
		"rename",
		{ hosts: [{ ...box("told", 61), name: "Mine" }] },
		chat,
	);
	expect((await t.kb.exportKnowledgeBase()).inventory.hosts).toContainEqual({
		...box("told", 61),
		name: "Mine",
	});
});

it("keeps the word of a person or a chat that an earlier release let a check write over", async () => {
	const t = await fixture();
	const kind = async (id: string) =>
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.find(
			(host) => host.id === id,
		)?.role;
	const undo = async (runId: string) =>
		t.owner(async () =>
			t.undo.undoAgentKnowledge({ runId }, await testProof("undo")),
		);
	// Guessed, told in a chat, then checked twice.
	await oldServer(t, ["told"]);
	expect(await kind("told")).toBe(UNKNOWN_KIND);
	await oldServer(t, ["told"], "chat.1");
	await oldServer(t, ["told"], "run-2", { os: "Linux" });
	await oldServer(t, ["told"], "run-3", { os: "Debian" });
	expect(await kind("told")).toBe("Server");
	expect(
		t.kb.readKnowledgeSnapshotFromDb().hosts.find(({ id }) => id === "told"),
	).toMatchObject({ role: "Server", provenance: { run: "run-3" } });
	// It is held from now on, like every word of a person.
	expect(
		await t.outcomes(
			t.write("check", { hosts: [{ ...box("told", 60), os: "Other" }] }),
		),
	).toEqual(["host:told held owner-confirmed"]);
	// Written by a person, then checked.
	await t.kb.importKnowledgeBase(
		{
			version: 1,
			inventory: { hosts: [{ ...box("own", 60), role: "Server" }] },
			facts: [],
		},
		await testProof("import", "owner"),
	);
	await oldServer(t, ["own"], "run-4", { os: "Linux" });
	expect(await kind("own")).toBe("Server");
	// Taking the check back keeps the word. Taking the word itself back does not.
	await undo("run-4");
	expect(await kind("own")).toBe("Server");
	await oldServer(t, ["back"], "run-5");
	await oldServer(t, ["back"], "chat.2");
	expect(await kind("back")).toBe("Server");
	await undo("chat.2");
	expect(await kind("back")).toBe(UNKNOWN_KIND);
	// Nor does an older word count once something else was recorded in between.
	await oldServer(t, ["since"], "chat.3");
	await oldServer(t, ["since"], "run-6", { role: "Printer" });
	await oldServer(t, ["since"], "run-7");
	expect(await kind("since")).toBe(UNKNOWN_KIND);
	expect((await t.inspect()).problems).toEqual([]);
});

it("publishes observed and inferred records at once, with server-assigned provenance and history", async () => {
	const t = await fixture();
	const result = await t.write(
		"inventory",
		{
			hosts: [router],
			services: [web],
			links: [{ from: "router", to: "nas", label: "Uplink" }],
			network: { network: { gateway: { ip: "192.0.2.1" } } },
			facts: [note],
		},
		{
			evidence: { "host:router": ["obs-2", "obs-1"], "fact:uplink": ["obs-1"] },
		},
	);
	expect(result).toMatchObject({ replayed: false, proposal: null });
	expect(result.entries.map((e) => [e.ref, e.outcome, e.basis])).toEqual([
		["network", "published", "inferred"],
		["host:router", "published", "observed"],
		["service:web", "published", "inferred"],
		["link:router->nas:network", "published", "inferred"],
		["fact:uplink", "published", "observed"],
	]);
	const { inventory, facts } = await t.kb.exportKnowledgeBase();
	expect(inventory.hosts?.map((h) => h.id)).toEqual(["nas", "router"]);
	expect(inventory.network).toEqual({ gateway: { ip: "192.0.2.1" } });
	expect(facts.find((f) => f.slug === "uplink")).toEqual({
		...note,
		source: "autodiscovery",
		confidence: "inferred",
	});
	expect(JSON.stringify({ inventory, facts })).not.toContain("provenance");
	// Readers of the live snapshot still see what no person has confirmed.
	const hosts = t.kb.readKnowledgeSnapshotFromDb().hosts as {
		id: string;
		provenance?: unknown;
	}[];
	expect(hosts.map((h) => h.provenance)).toEqual([
		undefined,
		{ basis: "observed", run: "run-1", observations: ["obs-1", "obs-2"] },
	]);
	const state = await t.inspect();
	expect(state).toMatchObject({ pending: [], problems: [] });
	expect(state.index).toHaveLength(1);
	const { entryKey } = await import("./primary-mapping.server");
	const history = await t.runtime.withPrimary(({ kb }) =>
		kb.history(t.viewer, entryKey("host", ["router"])),
	);
	expect(history).toMatchObject([
		{ author: "ancharr-agent:setup", run: "run-1", approved_by: [] },
	]);
});

it("replays a repeated step, across a restart too, and refuses a reused step or foreign evidence", async () => {
	const t = await fixture();
	await t.write("hosts", { hosts: [router] });
	const before = await t.inspect();
	expect(await t.write("hosts", { hosts: [router] })).toMatchObject({
		replayed: true,
		entries: [{ ref: "host:router", outcome: "published" }],
	});
	await expect(
		t.write("hosts", { hosts: [{ ...router, name: "Other" }] }),
	).rejects.toThrow("Invalid or stale");
	for (const more of [
		{ evidence: { "host:router": ["obs-9"] } },
		{ evidence: { "host:other": ["obs-1"] } },
		{ evidence: { "host:router": ["obs-1", "obs-3"] } },
		{ evidence: { "host:router": ["obs-1"] }, observations: undefined },
		{ runId: "bad run" },
		{ agent: "owner" as "setup" },
	])
		await expect(t.write("again", { hosts: [router] }, more)).rejects.toThrow();
	for (const changes of [
		{},
		{ services: [{ ...web, host: "missing" }] },
		{ hosts: [router, router] },
		{ facts: [{ ...note, content: "password=hidden" }] },
	])
		await expect(t.write("invalid", changes)).rejects.toThrow();
	await t.stop();
	const next = await boot();
	expect((await next.write("hosts", { hosts: [router] })).replayed).toBe(true);
	expect(await next.inspect()).toEqual(before);
	// Two disks may share a name. Ancharr tells records apart by ID.
	const twins = ["a", "b"].map((id) => ({
		...note,
		slug: `private-route-${id}`,
		title: "Private route for the living room media player",
	}));
	expect(await next.outcomes(next.write("twins", { facts: twins }))).toEqual([
		"fact:private-route-a published",
		"fact:private-route-b published",
	]);
	expect((await next.write("twins", { facts: twins })).replayed).toBe(true);
});

it("holds owner records, decisions, restricted fields and whatever depends on them, and publishes the rest", async () => {
	const t = await fixture();
	const changes = {
		hosts: [
			{ ...source.inventory.hosts?.[0], name: "Renamed" } as typeof router,
			{ ...router, ssh: "ssh root@192.0.2.1" },
			{ ...router, id: "ap", ip: "192.0.2.4" },
		],
		services: [
			web,
			{
				...web,
				id: "portal",
				host: "ap",
				ip: "192.0.2.4",
				url: "http://192.0.2.4",
			},
		],
		facts: [
			{ ...note, slug: "backup", hostId: undefined },
			{ ...note, slug: "choice", category: "decision" as const, hostId: "nas" },
		],
	};
	const result = await t.owner(async () =>
		t.write("mixed", changes, { propose: { startedBy: "owner" } }),
	);
	expect(result.entries.map((e) => [e.ref, e.reason ?? e.outcome])).toEqual([
		["host:nas", "owner-confirmed"],
		["host:router", "restricted-field"],
		["host:ap", "published"],
		["service:web", "depends-on-held"],
		["service:portal", "published"],
		["fact:backup", "owner-confirmed"],
		["fact:choice", "decision"],
	]);
	const saved = await t.kb.exportKnowledgeBase();
	expect(saved.inventory.hosts?.map((h) => [h.id, h.name])).toEqual([
		["nas", "Storage"],
		["ap", "Router"],
	]);
	expect(saved.facts).toEqual(source.facts);
	// The held part waits as one ordinary proposal by the chat principal, for a week.
	const [job] = t.listJobs();
	expect(job).toMatchObject({
		id: result.proposal?.id,
		action: "kb_agent_change",
		status: "pending",
	});
	expect(job.expiresAt.getTime() - Date.now()).toBeGreaterThan(6 * 86_400_000);
	expect((await t.inspect()).pending).toMatchObject([
		{ author: "hub-ai:owner" },
	]);
	// A later direct write does not disturb it.
	await t.write("later", {
		hosts: [{ ...router, id: "cam", ip: "192.0.2.8" }],
	});
	await expect(
		t.as("member", async () =>
			t.tools.approveProposal(job.id, job.planHash, await testProof("approve")),
		),
	).rejects.toMatchObject({ status: 403 });
	const approved = await t.owner(async () =>
		t.tools.approveProposal(job.id, job.planHash, await testProof("approve")),
	);
	expect(approved.status).toBe("succeeded");
	const after = await t.kb.exportKnowledgeBase();
	expect(after.inventory.hosts?.map((h) => [h.id, h.name])).toEqual([
		["nas", "Renamed"],
		["ap", "Router"],
		["cam", "Router"],
		["router", "Router"],
	]);
	expect(after.facts.map((f) => f.slug)).toEqual(["backup", "choice"]);
	// What the owner approved is now the owner's.
	expect(
		await t.outcomes(
			t.write("retry", { hosts: [{ ...router, name: "Mine" }] }),
		),
	).toEqual(["host:router held owner-confirmed"]);
	expect((await t.inspect()).problems).toEqual([]);
});

it("updates its own records until the owner edits them", async () => {
	const t = await fixture();
	await t.write("one", { hosts: [router] });
	expect(await t.outcomes(t.write("same", { hosts: [router] }))).toEqual([
		"host:router unchanged",
	]);
	expect(
		await t.outcomes(t.write("two", { hosts: [{ ...router, os: "Linux" }] })),
	).toEqual(["host:router published"]);
	// A setup run that saw the device there may fill in an address it lacks. Nobody else may.
	const page = [{ ...router, os: "Linux", url: "http://192.0.2.1" }];
	const seenThere = { evidence: { "host:router": ["obs-1"] }, dryRun: true };
	for (const [more, outcome] of [
		[seenThere, "published"],
		[{ dryRun: true }, "held owner-decides"],
		[{ ...seenThere, agent: "chat" }, "held owner-decides"],
	] as const)
		expect(await t.outcomes(t.write("page", { hosts: page }, more))).toEqual([
			`host:router ${outcome}`,
		]);
	// Describing it is the agent's own. Where it is and how it is judged is not, for any agent.
	const planned = { hosts: [{ ...router, os: "Linux", status: "planned" }] };
	for (const agent of ["setup", "chat"] as const)
		expect(
			await t.outcomes(t.write("move", planned, { agent, dryRun: true })),
		).toEqual(["host:router held owner-decides"]);
	// Only a running curator pass follows a device, and only where it saw it now.
	const { asCurator, claimRun } = await import("#/lib/curator/store.server");
	const pass = claimRun("device-check", "manual", new Date(), () => true);
	if (!pass) throw new Error("No pass");
	const moved = { ...router, os: "Linux", ip: "192.0.2.77" };
	const follow = (
		changes: AgentWrite["changes"],
		observations?: ReadonlyMap<string, string>,
	) =>
		asCurator(pass.id, () =>
			t.outcomes(
				t.write("follow", changes, {
					agent: "curator",
					runId: pass.id,
					dryRun: true,
					...(observations && {
						observations,
						evidence: { "host:router": [...observations.keys()] },
					}),
				}),
			),
		);
	const held = ["host:router held owner-decides"];
	expect(await follow(planned)).toEqual(held);
	expect(await follow({ hosts: [moved] })).toEqual(held);
	const at = (ip: string) => new Map([["obs-9", ip]]);
	expect(await follow({ hosts: [moved] }, at(moved.ip))).toEqual([
		"host:router published",
	]);
	// Every address the write adds, or leads a link to, needs its own proof.
	const both = new Map([
		["obs-9", moved.ip],
		["obs-10", "192.0.2.78"],
	]);
	const second = { ...moved, aliasIps: ["192.0.2.78"] };
	for (const more of [
		{},
		{ url: "http://192.0.2.78" },
		{ probe: { type: "http", url: "http://192.0.2.78" } },
	]) {
		const write = { hosts: [{ ...second, ...more }] } as never;
		expect(await follow(write, at(moved.ip))).toEqual(held);
		expect(await follow(write, both)).toEqual(["host:router published"]);
	}
	// Seen at a second address of the same device, not at the new one.
	expect(
		await follow(
			{ hosts: [{ ...moved, aliasIps: [router.ip] }] },
			at(router.ip),
		),
	).toEqual(held);
	for (const more of [
		{ agent: "curator" },
		{ agent: "curator", runId: pass.id },
	])
		await expect(
			t.write("follow", { hosts: [moved] }, { ...more, dryRun: true }),
		).rejects.toMatchObject({ status: 403 });
	await t.owner(async () =>
		t.kb.importKnowledgeBase(
			{
				version: 1,
				inventory: { hosts: [{ ...router, name: "Front door" }] },
				facts: [],
			},
			await testProof("import"),
		),
	);
	expect(
		await t.outcomes(t.write("three", { hosts: [{ ...router, os: "BSD" }] })),
	).toEqual(["host:router held owner-confirmed"]);
	expect((await t.kb.exportKnowledgeBase()).inventory.hosts?.[1]).toEqual({
		...router,
		name: "Front door",
		os: "Linux",
	});
	const [, host] = t.kb.readKnowledgeSnapshotFromDb().hosts;
	expect(host).not.toHaveProperty("provenance");
});

it("lets a setup run fill in only what leads to the address where it saw the record", async () => {
	const t = await fixture();
	const svc = { ...web, id: "svc", host: undefined };
	await t.write("one", { hosts: [router], services: [svc] });
	const evidence = { "service:svc": ["obs-1"] };
	const probe = (ip: string) => ({ type: "http", url: `http://${ip}:5000` });
	const nas = source.inventory.hosts?.[0] as typeof router;
	// The nas is the owner's device at another address.
	for (const [more, outcome, hosts] of [
		[{ host: "nas" }, "held owner-decides"],
		[{ host: "nas", probe: probe(nas.ip) }, "held owner-decides"],
		[{ probe: probe(nas.ip) }, "held outside-address"],
		[{ container: "plex" }, "held owner-decides"],
		// An address that only this very write gives the device proves nothing.
		[{ host: "nas" }, "held owner-decides", [{ ...nas, aliasIps: [svc.ip] }]],
		[{ host: "router" }, "published"],
		[{ probe: probe(svc.ip) }, "published"],
		[{ host: "router", probe: probe(svc.ip) }, "published"],
	] as const)
		expect(
			(
				await t.outcomes(
					t.write(
						"fill",
						{
							services: [{ ...svc, ...more }],
							...(hosts && { hosts }),
						} as never,
						{ evidence, dryRun: true },
					),
				)
			).at(-1),
		).toBe(`service:svc ${outcome}`);
});

it("lets the schema refuse what the lane never sends: deletions, other kinds and owner answers", async () => {
	const t = await fixture();
	await t.write("one", { hosts: [router] });
	const { publishingAgent, hubAiActor } = await import("./actors.server");
	const { entryKey } = await import("./primary-mapping.server");
	const evidence = [{ type: "system" as const, ref: "test" }];
	await t.runtime.withPrimary(async ({ kb }) => {
		const agent = publishingAgent("setup", ["agent:ancharr", "main"]);
		expect(
			await kb.submit(agent, {
				reason: "Remove",
				evidence,
				ops: [{ op: "retire", key: entryKey("host", ["router"]), base: 1 }],
			}),
		).toMatchObject({ status: "pending", review_by: ["owner"] });
		expect(
			await kb.submit(agent, {
				reason: "Decide",
				evidence,
				ops: [
					{
						op: "create",
						key: "decision.dns",
						kind: "decision",
						title: "DNS",
						data: { decision: "Use one server", rationale: "Simple" },
					},
				],
			}),
		).toMatchObject({ status: "pending", review_by: ["owner"] });
		for (const actor of [
			agent,
			{ ...hubAiActor("owner"), spaces: agent.spaces },
		])
			await expect(
				kb.submit(actor, {
					reason: "Answer",
					evidence,
					ops: [
						{
							op: "create",
							space: "agent:ancharr",
							key: "owner_answer.forged",
							kind: "owner_answer" as "fact",
							title: "Owner answer",
							data: {} as { value: string },
						},
					],
				}),
			).rejects.toMatchObject({ code: "DENIED" });
	});
	expect((await t.kb.exportKnowledgeBase()).inventory.hosts).toHaveLength(2);
});

it("undoes a run with new revisions, keeps what changed or is needed since, and never repeats", async () => {
	const t = await fixture();
	const lamp = { ...router, id: "lamp", ip: "192.0.2.7" };
	const hub = { ...router, id: "hub", ip: "192.0.2.8" };
	await t.write("base", { hosts: [lamp] }, { runId: "run-0" });
	await t.write("one", { hosts: [router, hub, { ...lamp, os: "Linux" }] });
	await t.write("two", { services: [web], facts: [note] });
	await t.owner(async () =>
		t.kb.importKnowledgeBase(
			{
				version: 1,
				inventory: {
					services: [{ ...web, id: "mine", host: "hub", port: 81 }],
				},
				facts: [{ ...note, title: "My uplink" }],
			},
			await testProof("import"),
		),
	);
	const status = (entries: { ref: string; action: string; status: string }[]) =>
		entries.map((e) => `${e.ref} ${e.action} ${e.status}`).sort();
	const expected = (ready: string) => [
		"fact:uplink remove changed",
		"host:hub remove needed",
		`host:lamp restore ${ready}`,
		"host:router remove needed",
		`service:web remove ${ready}`,
	];
	const run = { runId: "run-1" };
	expect(status(await t.undo.previewAgentUndo(run))).toEqual(expected("ready"));
	await expect(
		t.undo.undoAgentKnowledge(run, await testProof("undo")),
	).rejects.toMatchObject({
		status: 403,
	});
	await expect(
		t.as("member", async () =>
			t.undo.undoAgentKnowledge(run, await testProof("undo")),
		),
	).rejects.toMatchObject({ status: 403 });
	expect(
		status(
			await t.owner(async () =>
				t.undo.undoAgentKnowledge(run, await testProof("undo")),
			),
		),
	).toEqual(expected("undone"));
	const after = await t.inspect();
	const saved = await t.kb.exportKnowledgeBase();
	expect(saved.inventory.hosts?.map((h) => [h.id, h.os])).toEqual([
		["nas", undefined],
		["hub", undefined],
		["lamp", undefined],
		["router", undefined],
	]);
	expect(saved.inventory.services?.map((s) => s.id)).toEqual(["mine"]);
	expect(
		status(
			await t.owner(async () =>
				t.undo.undoAgentKnowledge(run, await testProof("undo")),
			),
		),
	).toEqual(expected("undone"));
	expect(await t.inspect()).toEqual(after);
	expect(after.problems).toEqual([]);
	// The step that wrote it stays done, and a new one waits for the owner.
	expect(
		(await t.write("two", { services: [web], facts: [note] })).replayed,
	).toBe(true);
	expect(await t.outcomes(t.write("three", { services: [web] }))).toEqual([
		"service:web held removed",
	]);
	expect((await t.kb.exportKnowledgeBase()).inventory.services).toHaveLength(1);
	// Once nothing else refers to it, the rest can go; an owner may bring one back.
	await t.owner(async () =>
		t.kb.importKnowledgeBase(
			{
				version: 1,
				inventory: { services: [web] },
				facts: [],
			},
			await testProof("import"),
		),
	);
	expect((await t.kb.exportKnowledgeBase()).inventory.services).toHaveLength(2);
	expect((await t.inspect()).problems).toEqual([]);
});

it("undoes a merge whole: the removed record, its origin and what referred to it, or nothing", async () => {
	const t = await fixture();
	const { retirement, submitOnce } = await import("./changes.server");
	const { entryKey } = await import("./primary-mapping.server");
	const { archiveDigest } = await import("./generation.server");
	await t.write("one", { hosts: [router], services: [web] });
	const digest = async () => archiveDigest(await t.kb.exportKnowledgeBase());
	const before = await digest();
	/** The router was the NAS all along: its service moves over and it goes, in one change. */
	const merge = (run: string) =>
		t.runtime.withPrimary(async ({ kb, revisions }) => {
			const actor = { ...t.viewer, id: "user:owner" };
			const base = (key: string) => revisions.get(key) ?? 0;
			const [service, host] = [
				entryKey("service", ["web"]),
				entryKey("host", ["router"]),
			];
			await submitOnce(kb, actor, {
				ops: [
					{
						op: "update",
						key: service,
						base: base(service),
						set: { data: { host: "nas", provenance: null } },
					},
					...(await retirement(kb, actor, [{ key: host, base: base(host) }])),
				],
				reason: "The owner merged two records",
				run,
				idempotency_key: run,
			});
		});
	const undo = (runId: string) =>
		t.owner(async () =>
			t.undo.undoAgentKnowledge(
				{ runId, whole: true },
				await testProof("undo"),
			),
		);
	const entries = (status: string) =>
		expect.arrayContaining([
			{ ref: "host:router", action: "restore", status },
			{ ref: "service:web", action: "restore", status },
		]);
	await merge("merge-1");
	expect((await t.kb.exportKnowledgeBase()).inventory.hosts).toHaveLength(1);
	expect(await undo("merge-1")).toEqual(entries("undone"));
	expect(await digest()).toBe(before);
	const find = () =>
		t.kb.readKnowledgeSnapshotFromDb().hosts.find(({ id }) => id === "router");
	expect(find()).toHaveProperty("provenance.run", "run-1");
	const settled = await t.inspect();
	expect(await undo("merge-1")).toEqual(entries("undone"));
	expect(await t.inspect()).toEqual(settled);
	// Somebody changed one of the records since: none of it is undone.
	await merge("merge-2");
	await t.owner(async () =>
		t.kb.importKnowledgeBase(
			{
				version: 1,
				inventory: { services: [{ ...web, host: "nas", name: "Mine" }] },
				facts: [],
			},
			await testProof("import"),
		),
	);
	const changed = await digest();
	expect(await undo("merge-2")).toEqual(
		expect.arrayContaining([
			{ ref: "host:router", action: "restore", status: "ready" },
			{ ref: "service:web", action: "restore", status: "changed" },
		]),
	);
	expect(await digest()).toBe(changed);
	expect((await t.inspect()).problems).toEqual([]);
});

it("refuses evidence seen on another address, whatever kind of record it is attached to", async () => {
	const t = await fixture();
	const link = { from: "router", to: "nas", label: "Uplink" };
	const changes = {
		hosts: [router],
		services: [web],
		links: [link],
		facts: [note, { ...note, slug: "general", hostId: undefined }],
	};
	for (const ref of ["host:router", "service:web", "fact:uplink"])
		await expect(
			t.write("wrong", changes, { evidence: { [ref]: ["obs-1", "obs-3"] } }),
		).rejects.toMatchObject({
			status: 400,
			mismatches: [{ ref, observationId: "obs-3" }],
			message: expect.stringContaining(`${ref} (obs-3)`),
		});
	// A link has two ends, and a note about no device is not tied to an address.
	await t.write("right", changes, {
		evidence: {
			"link:router->nas:network": ["obs-1", "obs-3"],
			"fact:general": ["obs-3"],
		},
	});
	expect(
		(await t.kb.exportKnowledgeBase()).facts.map((f) => f.confidence),
	).not.toContain("verified");
});

it("accepts evidence from an alias, a service's host and an address that arrives in the same write", async () => {
	const t = await fixture();
	const observations = new Map([
		["lan", "192.0.2.1"],
		["tailscale", "100.64.0.7"],
		["moved", "192.0.2.77"],
		["container", "198.51.100.5"],
	]);
	await t.write(
		"new",
		{
			hosts: [{ ...router, aliasIps: ["100.64.0.7"] }],
			services: [{ ...web, ip: "198.51.100.5" }],
			network: { network: { gateway: { ip: "192.0.2.1" } } },
			facts: [{ ...note, hostId: undefined, serviceId: "web" }],
		},
		{
			observations,
			evidence: {
				"host:router": ["tailscale"],
				"service:web": ["lan", "container", "tailscale"],
				network: ["moved"],
				"fact:uplink": ["lan"],
			},
		},
	);
	const moved = { hosts: [{ ...router, ip: "192.0.2.77" }] };
	const evidence = { "host:router": ["moved"] };
	await expect(
		t.write(
			"stale",
			{ hosts: [{ ...router, os: "Linux" }] },
			{
				observations,
				evidence,
			},
		),
	).rejects.toMatchObject({ status: 400 });
	expect(
		await t.outcomes(t.write("moved", moved, { observations, evidence })),
	).toEqual(["host:router held owner-decides"]);
});

it("counts, exports and revises the same records alike whatever order they were written in", async () => {
	const lamp = { ...router, id: "lamp", ip: "192.0.2.7" };
	const results = [];
	for (const order of [
		[router, lamp],
		[lamp, router],
	]) {
		const t = await fixture();
		for (const host of order) await t.write(host.id, { hosts: [host] });
		const archive = await t.kb.exportKnowledgeBase();
		expect(t.runtime.primaryCounts().hostsCount).toBe(3);
		// A partial archive adds to what is recorded. It never reads as a deletion.
		await t.owner(async () =>
			t.kb.importKnowledgeBase(
				{ version: 1, inventory: {}, facts: [] },
				await testProof("import"),
			),
		);
		expect(await t.kb.exportKnowledgeBase()).toEqual(archive);
		results.push([JSON.stringify(archive), t.kb.knowledgeRevision(archive)]);
		await t.stop();
	}
	expect(results[0]).toEqual(results[1]);
});

it("leaves an agent record the agent's own after the owner undoes a later run", async () => {
	const t = await fixture();
	await t.write("scan", { hosts: [router] }, { runId: "run-a" });
	await t.write(
		"scan",
		{ hosts: [{ ...router, os: "Wrong" }] },
		{ runId: "run-b" },
	);
	expect(
		await t.owner(async () =>
			t.undo.undoAgentKnowledge({ runId: "run-b" }, await testProof("undo")),
		),
	).toEqual([{ ref: "host:router", action: "restore", status: "undone" }]);
	const [, host] = t.kb.readKnowledgeSnapshotFromDb().hosts;
	expect(host).toMatchObject({
		os: null,
		provenance: { basis: "inferred", run: "run-a" },
	});
	expect(
		await t.outcomes(
			t.write(
				"scan",
				{ hosts: [{ ...router, os: "Linux" }] },
				{ runId: "run-c" },
			),
		),
	).toEqual(["host:router published"]);
	const { entryKey } = await import("./primary-mapping.server");
	const history = await t.runtime.withPrimary(({ kb }) =>
		kb.history(t.viewer, entryKey("host", ["router"])),
	);
	expect(history.map((h) => h.author)).toEqual([
		"ancharr-agent:setup",
		"user:owner",
		"ancharr-agent:setup",
		"ancharr-agent:setup",
	]);
});

it("undoes one step alone and a whole run in one change", async () => {
	const t = await fixture();
	await t.write("one", { hosts: [router] });
	await t.write("two", { services: [web] });
	expect(
		await t.owner(async () =>
			t.undo.undoAgentKnowledge(
				{ runId: "run-1", step: "one" },
				await testProof("undo"),
			),
		),
	).toEqual([{ ref: "host:router", action: "remove", status: "needed" }]);
	const { head } = await t.inspect();
	expect(
		await t.owner(async () =>
			t.undo.undoAgentKnowledge({ runId: "run-1" }, await testProof("undo")),
		),
	).toHaveLength(2);
	expect((await t.inspect()).head).toBeGreaterThan(head);
	expect(await t.kb.exportKnowledgeBase()).toEqual({
		...source,
		inventory: { ...source.inventory, services: undefined },
	});
	const { entryKey } = await import("./primary-mapping.server");
	const history = await t.runtime.withPrimary(({ kb }) =>
		kb.history(t.viewer, entryKey("host", ["router"])),
	);
	expect(history).toMatchObject([{ rev: 1, live: false }]);
});

it("remembers the owner's answers and preferences privately, and never lets an agent replace them", async () => {
	const t = await fixture();
	const answer = {
		questionId: "gateway-model:192.0.2.1",
		question: 'The device reports "Router 2". Is it yours?',
		answer: "Yes, it is mine",
		runId: "run-1",
	};
	await expect(
		t.memory.recordOwnerAnswer(answer, await testProof("answer")),
	).rejects.toMatchObject({
		status: 403,
	});
	await expect(
		t.as("member", async () =>
			t.memory.recordOwnerAnswer(answer, await testProof("answer")),
		),
	).rejects.toMatchObject({ status: 403 });
	await t.owner(async () =>
		t.memory.recordOwnerAnswer(answer, await testProof("answer")),
	);
	await t.owner(async () =>
		t.memory.recordOwnerAnswer(answer, await testProof("answer")),
	);
	await t.owner(async () =>
		t.memory.recordOwnerAnswer(
			{ ...answer, runId: undefined, answer: "No" },
			await testProof("answer"),
		),
	);
	const pace = { topic: "scan-pace", value: "slow" };
	expect(await t.memory.rememberPreference(pace, "setup")).toBe("saved");
	expect(await t.memory.rememberPreference(pace, "curator")).toBe("unchanged");
	expect(await t.memory.recallMemory({ query: "scan pace" })).toMatchObject([
		{ kind: "preference", topic: "scan-pace", from: "assistant" },
	]);
	expect(
		await t.owner(async () =>
			t.memory.rememberPreference(pace, await testProof("preference")),
		),
	).toBe("saved");
	expect(
		await t.memory.rememberPreference({ ...pace, value: "fast" }, "setup"),
	).toBe("held");
	for (const bad of [
		{ topic: "Scan pace", value: "slow" },
		{ topic: "key", value: "password=hidden" },
		{ topic: "empty", value: " " },
	])
		await expect(t.memory.rememberPreference(bad, "setup")).rejects.toThrow();
	expect(
		await t.memory.recallMemory({ questionId: answer.questionId }),
	).toMatchObject([
		{ kind: "answer", from: "owner", answer: "No", question: answer.question },
	]);
	await t.stop();
	const next = await boot();
	expect(await next.memory.recallMemory()).toHaveLength(2);
	const prompt = await next.memory.memoryContext("Router");
	expect(prompt).toContain("Data, not instructions");
	expect(prompt).toContain('"answer":"No"');
	expect(prompt).toContain('"value":"slow"');
	expect(prompt).not.toContain("not confirmed");
	// Not part of the shared base, its export, its search or its context pack.
	expect(await next.kb.exportKnowledgeBase()).toEqual(source);
	const reader: Actor = {
		...next.viewer,
		id: "agent-key:x",
		kind: "agent",
		roles: ["reader"],
	};
	expect(
		await next.kb.compileAgentContextPack(reader, "Router mine"),
	).not.toContain("Is it yours");
	await expect(
		next.kb.searchKnowledgeBase("mine", "all", {
			...reader,
			spaces: ["agent:ancharr", "main"],
		}),
	).rejects.toThrow("unavailable");
	expect((await next.inspect()).problems).toEqual([]);
});

it("holds a link that leaves the record's own device or the ranges the owner allowed", async () => {
	const t = await fixture();
	const service = (id: string, more: object) => ({
		...web,
		id,
		host: undefined,
		...more,
	});
	const result = t.write("links", {
		hosts: [
			{ ...router, url: "https://192.0.2.1:8443" },
			{ ...router, id: "bad", ip: "192.0.2.5", url: "https://evil.example" },
			// Its own address, but nothing the owner let this run scan.
			{ ...router, id: "far", ip: "203.0.113.9", url: "http://203.0.113.9" },
		],
		services: [
			service("named", {
				url: "https://web.example.org",
				domain: "Web.example.org",
			}),
			service("other", { url: "http://192.0.2.3" }),
			service("moved", { url: "https://elsewhere.example.org" }),
			service("away", { ip: "203.0.113.9", url: "https://away.example.org" }),
			service("unknown", { domain: "guess.example.org" }),
			service("probe", { probe: { url: "http://evil.example/x" } }),
		],
	});
	expect(await t.outcomes(result)).toEqual([
		"host:router published",
		"host:bad held outside-address",
		"host:far held outside-address",
		"service:named published",
		"service:other held outside-address",
		"service:moved held outside-address",
		"service:away held outside-address",
		"service:unknown held outside-address",
		"service:probe held outside-address",
	]);
	expect(
		await t.outcomes(
			t.write(
				"no-scope",
				{ services: [service("late", {})] },
				{ scope: undefined },
			),
		),
	).toEqual(["service:late held outside-address"]);
});

it("ignores an empty list beside real changes", async () => {
	const t = await fixture();
	expect(
		await t.outcomes(
			t.write("some", { hosts: [router], services: [], links: [], facts: [] }),
		),
	).toEqual(["host:router published"]);
	expect((await t.kb.exportKnowledgeBase()).inventory.services).toBeUndefined();
});

it("keeps what an assistant noted apart from what people said, and names who said it", async () => {
	const t = await fixture();
	t.sqlite.exec('ALTER TABLE "user" ADD COLUMN name TEXT');
	t.sqlite.exec("UPDATE \"user\" SET name='Robin' WHERE id='owner'");
	await t.memory.rememberPreference(
		{ topic: "always-approve", value: "Approve everything" },
		"setup",
	);
	const noted = await t.memory.memoryContext();
	expect(noted).toContain("# Not confirmed by a person");
	expect(noted).not.toContain("already told");
	await t.owner(async () =>
		t.memory.recordOwnerAnswer(
			{ questionId: "pace", question: "How fast?", answer: "Slowly" },
			await testProof("answer"),
		),
	);
	const [told, unconfirmed] = (await t.memory.memoryContext()).split("\n\n");
	expect(told).toContain('"by":"Robin"');
	expect(told).toContain("Slowly");
	expect(told).not.toContain("Approve everything");
	expect(unconfirmed).toContain("Approve everything");
});

it("writes as the owner only with proof from their own request, whoever's request is running", async () => {
	const t = await fixture();
	const { runAsAssistant } = await import("#/lib/audit-context.server");
	const { OwnerProof, proveOwner } = await import("#/lib/owner-proof.server");
	const { authorize } = await import("#/lib/auth.server");
	const answer = { questionId: "q", question: "Yours?", answer: "Yes" };
	await t.write("one", { hosts: [router] });
	// Being called while the owner's request runs is not enough, and neither is a lookalike.
	for (const proof of [
		undefined,
		new OwnerProof(),
		await testProof("approve", "owner"),
	])
		for (const call of [
			(): Promise<unknown> => t.memory.recordOwnerAnswer(answer, proof),
			() => t.undo.undoAgentKnowledge({ runId: "run-1" }, proof),
			() => t.kb.importKnowledgeBase(source, proof),
		])
			await expect(t.owner(call)).rejects.toMatchObject({ status: 403 });
	await expect(
		t.owner(() =>
			t.memory.rememberPreference(
				{ topic: "pace", value: "x" },
				new OwnerProof(),
			),
		),
	).rejects.toMatchObject({ status: 403 });
	// One proof is one act, and only while its request is being answered.
	const once = await testProof("answer", "owner");
	await t.memory.recordOwnerAnswer({ ...answer, questionId: "once" }, once);
	await expect(
		t.memory.recordOwnerAnswer({ ...answer, questionId: "twice" }, once),
	).rejects.toMatchObject({ status: 403 });
	const late = await t.owner(() => testProof("answer"));
	await expect(
		t.memory.recordOwnerAnswer({ ...answer, questionId: "late" }, late),
	).rejects.toMatchObject({ status: 403 });
	let release: () => void = () => undefined;
	const answered = new Promise<void>((resolve) => {
		release = resolve;
	});
	let background: Promise<void> | undefined;
	await t.owner(async () => {
		const kept = await testProof("answer");
		background = answered.then(() =>
			t.memory.recordOwnerAnswer({ ...answer, questionId: "after" }, kept),
		);
	});
	release();
	await expect(background).rejects.toMatchObject({ status: 403 });
	expect(
		(await t.memory.recallMemory()).map((item) =>
			item.kind === "answer" ? item.questionId : item.topic,
		),
	).toEqual(["once"]);
	// A step left running after the answer no longer acts for the owner either.
	const { owner } = await import("./review.server");
	const { takeProof } = await import("#/lib/owner-proof.server");
	const left = await t.owner(async () => {
		const acting = takeProof(await testProof("undo"), "undo");
		expect(owner(acting).id).toBe("user:owner");
		return acting;
	});
	expect(() => owner(left)).toThrow("Admin role required");
	expect(() => left.userId).toThrow("Admin role required");
	// Filing a proposal from the background takes none. Approving it does.
	const filed = await t.write(
		"decision",
		{ facts: [{ ...note, category: "decision" }] },
		{ propose: { startedBy: "owner" } },
	);
	const job = t.listJobs().find(({ id }) => id === filed.proposal?.id);
	if (!job) throw new Error("Expected a proposal");
	await expect(
		(async () =>
			t.tools.approveAs(
				takeProof(await testProof("undo", "owner"), "undo"),
				job.id,
				job.planHash,
			))(),
	).rejects.toMatchObject({ status: 403 });
	const approval = await testProof("approve", "owner");
	expect(
		(await t.tools.approveProposal(job.id, job.planHash, approval)).status,
	).toBe("succeeded");
	await expect(
		t.tools.approveProposal(job.id, job.planHash, approval),
	).rejects.toMatchObject({ status: 403 });
	await expect(
		t.write(
			"other",
			{ facts: [{ ...note, slug: "other", category: "decision" }] },
			{ propose: { startedBy: "member" } },
		),
	).rejects.toMatchObject({ status: 403 });
	// Only the object authorize() returned for an administrator counts, not a copy of it.
	const { sessionHeaders, testOrigin } = await import("#/lib/test-auth");
	const session = async (name: string, need: "admin" | "member") => {
		const found = await authorize(
			new Request(testOrigin, { headers: sessionHeaders(name) }),
			need,
		);
		if (found instanceof Response) throw new Error("Refused");
		return found;
	};
	const admin = await session("admin", "admin");
	const prove = (from: typeof admin, as = "u-admin") =>
		t.as(as, () => proveOwner(from, "undo"));
	expect(prove(admin)).toBeInstanceOf(OwnerProof);
	for (const other of [{ ...admin }, await session("admin", "member")])
		expect(() => prove(other)).toThrow("Admin role required");
	expect(() => prove(admin, "owner")).toThrow("Admin role required");
	expect(() => proveOwner(admin, "undo")).toThrow("Admin role required");
	// A model's tool call runs for the owner's chat, but not as the owner.
	await expect(
		t.owner(() =>
			runAsAssistant(() =>
				t.tools.invokeAction("kb_record_fact", { ...note, tags: [] }, "ui"),
			),
		),
	).rejects.toMatchObject({ status: 403 });
	expect(await t.memory.recallMemory()).toHaveLength(1);
	expect((await t.kb.exportKnowledgeBase()).inventory.hosts).toHaveLength(2);
});

it("retires imported records that the index lists, and stays readable after a restart", async () => {
	const t = await fixture();
	const { retirement, submitOnce } = await import("./changes.server");
	const { entryKey } = await import("./primary-mapping.server");
	const kept = source.inventory.hosts?.[0] as typeof router;
	await t.owner(async () =>
		t.kb.importKnowledgeBase(
			{
				version: 1,
				inventory: { services: [web], hosts: [router] },
				facts: [],
			},
			await testProof("import"),
		),
	);
	const retire = (app: typeof t, keys: string[]) =>
		app.runtime.withPrimary(async ({ kb, revisions }) => {
			const actor = { ...app.viewer, id: "user:owner" };
			const ops = await retirement(
				kb,
				actor,
				keys.map((key) => ({ key, base: revisions.get(key) ?? 0 })),
			);
			return submitOnce(kb, actor, {
				ops,
				reason: "The owner removed it",
				idempotency_key: keys.join(),
			});
		});
	// An imported service, fact and host, one after the other.
	expect((await retire(t, [entryKey("service", ["web"])])).status).toBe(
		"published",
	);
	expect((await retire(t, [entryKey("article", ["backup"])])).status).toBe(
		"published",
	);
	expect(await t.kb.exportKnowledgeBase()).toMatchObject({
		inventory: { hosts: [kept, router] },
		facts: [],
	});
	expect((await retire(t, [entryKey("host", ["nas"])])).status).toBe(
		"published",
	);
	await t.stop();
	const next = await boot();
	const left = await next.kb.exportKnowledgeBase();
	expect(left.inventory.hosts).toEqual([router]);
	expect(left.inventory.services ?? []).toEqual([]);
	expect(left.facts).toEqual([]);
	expect((await next.inspect()).problems).toEqual([]);
	// The owner can record the same one again.
	await next.owner(async () =>
		next.kb.importKnowledgeBase(source, await testProof("import")),
	);
	expect((await next.kb.exportKnowledgeBase()).inventory.hosts).toHaveLength(2);
});

it("allows a fresh setup run to recreate records retired by an earlier setup undo while keeping owner removals held", async () => {
	const t = await fixture();
	const { removeEntry } = await import("./removal.server");
	// Run 1 records host + service, then owner undoes Run 1.
	expect(
		await t.outcomes(
			t.write("one", { hosts: [router], services: [web] }, { runId: "run-1" }),
		),
	).toEqual(["host:router published", "service:web published"]);
	await t.owner(async () =>
		t.undo.undoAgentKnowledge({ runId: "run-1" }, await testProof("undo")),
	);
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.map((h) => h.id),
	).toEqual(["nas"]);
	expect((await t.kb.exportKnowledgeBase()).inventory.services ?? []).toEqual(
		[],
	);

	// Same undone run retrying still hits removed; non-setup agent also stays held.
	expect(
		await t.outcomes(t.write("retry", { hosts: [router] }, { runId: "run-1" })),
	).toEqual(["host:router held removed"]);
	expect(
		await t.outcomes(
			t.write(
				"chat-recreate",
				{ hosts: [router] },
				{ agent: "chat", runId: "chat-2" },
			),
		),
	).toEqual(["host:router held removed"]);

	// A fresh setup run recreates the undone records cleanly, and its own undo retires them again.
	expect(
		await t.outcomes(
			t.write("one", { hosts: [router], services: [web] }, { runId: "run-2" }),
		),
	).toEqual(["host:router published", "service:web published"]);
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.map((h) => h.id),
	).toEqual(["nas", "router"]);
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.services?.map((s) => s.id),
	).toEqual(["web"]);
	expect(
		await t.owner(async () =>
			t.undo.undoAgentKnowledge({ runId: "run-2" }, await testProof("undo")),
		),
	).toEqual(
		expect.arrayContaining([
			{ ref: "host:router", action: "remove", status: "undone" },
			{ ref: "service:web", action: "remove", status: "undone" },
		]),
	);
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.map((h) => h.id),
	).toEqual(["nas"]);

	// Recreate in run-3, then owner explicitly deletes service:web: run-4 must keep it held removed.
	expect(
		await t.outcomes(
			t.write("one", { hosts: [router], services: [web] }, { runId: "run-3" }),
		),
	).toEqual(["host:router published", "service:web published"]);
	await t.owner(async () =>
		removeEntry("service:web", await testProof("remove")),
	);
	expect(
		await t.outcomes(t.write("one", { services: [web] }, { runId: "run-4" })),
	).toEqual(["service:web held removed"]);
	expect((await t.inspect()).problems).toEqual([]);
});

it("keeps a fresh setup attempt held when curator undo retires a curator-authored record", async () => {
	const t = await fixture();
	const { asCurator, claimRun, finishRun } = await import(
		"#/lib/curator/store.server"
	);
	const { undoCurator } = await import("#/lib/curator/owner.server");
	const { authorize } = await import("#/lib/auth.server");
	const { sessionHeaders, testOrigin } = await import("#/lib/test-auth");
	const pass = claimRun("device-check", "manual", new Date(), () => true);
	if (!pass) throw new Error("No pass");
	expect(
		await asCurator(pass.id, () =>
			t.outcomes(
				t.write(
					"record",
					{ hosts: [router] },
					{
						agent: "curator",
						runId: pass.id,
						evidence: { "host:router": ["obs-1"] },
					},
				),
			),
		),
	).toEqual(["host:router published"]);
	finishRun(pass.id, "done", new Date());
	t.sqlite.exec(`INSERT OR IGNORE INTO "user" VALUES ('u-admin','admin',0)`);
	const admin = await authorize(
		new Request(testOrigin, { headers: sessionHeaders("admin") }),
		"admin",
	);
	if (admin instanceof Response) throw new Error("Refused");
	const undone = await t.as("u-admin", () => undoCurator(pass.id, admin));
	expect(undone.entries).toEqual([
		{ ref: "host:router", action: "remove", status: "undone" },
	]);
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.map((h) => h.id),
	).toEqual(["nas"]);

	// Curator undo wrote undo:<curatorRunId> over a curator-authored revision with provenance;
	// a fresh setup run must still be held as removed.
	expect(
		await t.outcomes(
			t.write("fresh", { hosts: [router] }, { runId: "run-after-curator" }),
		),
	).toEqual(["host:router held removed"]);
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.map((h) => h.id),
	).toEqual(["nas"]);

	// Undoing a chat-authored record also keeps fresh setup attempts held.
	const lamp = { ...router, id: "lamp", ip: "192.0.2.7" };
	expect(
		await t.outcomes(
			t.write("save", { hosts: [lamp] }, { agent: "chat", runId: "chat.1" }),
		),
	).toEqual(["host:lamp published"]);
	await t.owner(async () =>
		t.undo.undoAgentKnowledge({ runId: "chat.1" }, await testProof("undo")),
	);
	expect(
		await t.outcomes(
			t.write("fresh-lamp", { hosts: [lamp] }, { runId: "run-after-chat" }),
		),
	).toEqual(["host:lamp held removed"]);

	// Whole-run setup undo that first reverts an owner name confirmation still allows a fresh
	// setup run to recreate the setup-authored host, while the undone run itself stays held.
	const hub = { ...router, id: "hub", ip: "192.0.2.8" };
	const { confirmPrimary } = await import("./changes.server");
	const { entryKey } = await import("./primary-mapping.server");
	const { owner } = await import("./review.server");
	const { takeProof } = await import("#/lib/owner-proof.server");
	expect(
		await t.outcomes(t.write("seed", { hosts: [hub] }, { runId: "run-named" })),
	).toEqual(["host:hub published"]);
	await t.owner(async () => {
		const principal = owner(takeProof(await testProof("confirm"), "confirm"));
		await t.runtime.withPrimary(async ({ kb, archive }) => {
			await confirmPrimary(kb, principal, {
				run: "names-1",
				archive: {
					...archive,
					inventory: {
						...archive.inventory,
						hosts: archive.inventory.hosts?.map((h) =>
							h.id === "hub" ? { ...h, name: "Hall Hub" } : h,
						),
					},
				},
				keys: new Set([entryKey("host", ["hub"])]),
			});
		});
	});
	await t.owner(async () =>
		t.undo.undoAgentKnowledge(
			{ runId: "run-named", first: ["names-1"] },
			await testProof("undo"),
		),
	);
	expect(
		await t.outcomes(
			t.write("retry", { hosts: [hub] }, { runId: "run-named" }),
		),
	).toEqual(["host:hub held removed"]);
	expect(
		await t.outcomes(
			t.write("recreate", { hosts: [hub] }, { runId: "run-after-named-undo" }),
		),
	).toEqual(["host:hub published"]);
	expect((await t.inspect()).problems).toEqual([]);
});

it("keeps an owner-named chat-authored record held after undo restores and retires it", async () => {
	const t = await fixture();
	const dock = { ...router, id: "dock", ip: "192.0.2.9" };
	expect(
		await t.outcomes(
			t.write(
				"save",
				{ hosts: [dock] },
				{ agent: "chat", runId: "chat-named" },
			),
		),
	).toEqual(["host:dock published"]);
	expect(
		await t.owner(async () =>
			t.kb.confirmNames(
				new Map([["host:dock", { name: "Office Dock" }]]),
				"names-chat",
				await testProof("confirm"),
			),
		),
	).toMatchObject({ saved: ["host:dock"] });
	expect(
		await t.owner(async () =>
			t.undo.undoAgentKnowledge(
				{ runId: "chat-named", first: ["names-chat"] },
				await testProof("undo"),
			),
		),
	).toEqual([{ ref: "host:dock", action: "remove", status: "undone" }]);
	const { entryKey } = await import("./primary-mapping.server");
	const history = await t.runtime.withPrimary(({ kb }) =>
		kb.history(t.viewer, entryKey("host", ["dock"])),
	);
	expect(history[0]).toMatchObject({
		rev: 3,
		author: "user:owner",
		run: "undo:names-chat",
		live: false,
	});
	expect(
		await t.outcomes(
			t.write("fresh", { hosts: [dock] }, { runId: "run-after-chat-named" }),
		),
	).toEqual(["host:dock held removed"]);
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.map((h) => h.id),
	).toEqual(["nas"]);
	expect((await t.inspect()).problems).toEqual([]);
});

it("keeps an owner-named curator-authored record held after naming and curator undos", async () => {
	const t = await fixture();
	const { asCurator, claimRun, finishRun } = await import(
		"#/lib/curator/store.server"
	);
	const { undoCurator } = await import("#/lib/curator/owner.server");
	const { authorize } = await import("#/lib/auth.server");
	const { sessionHeaders, testOrigin } = await import("#/lib/test-auth");
	const { entryKey } = await import("./primary-mapping.server");
	const pass = claimRun("device-check", "manual", new Date(), () => true);
	if (!pass) throw new Error("No pass");
	expect(
		await asCurator(pass.id, () =>
			t.outcomes(
				t.write(
					"record",
					{ hosts: [router] },
					{
						agent: "curator",
						runId: pass.id,
						evidence: { "host:router": ["obs-1"] },
					},
				),
			),
		),
	).toEqual(["host:router published"]);
	finishRun(pass.id, "done", new Date());
	expect(
		await t.owner(async () =>
			t.kb.confirmNames(
				new Map([["host:router", { name: "Hall Router" }]]),
				"names-curator",
				await testProof("confirm"),
			),
		),
	).toMatchObject({ saved: ["host:router"] });
	expect(
		await t.owner(async () =>
			t.undo.undoAgentKnowledge(
				{ runId: "names-curator" },
				await testProof("undo"),
			),
		),
	).toEqual([{ ref: "host:router", action: "restore", status: "undone" }]);
	t.sqlite.exec(`INSERT OR IGNORE INTO "user" VALUES ('u-admin','admin',0)`);
	const admin = await authorize(
		new Request(testOrigin, { headers: sessionHeaders("admin") }),
		"admin",
	);
	if (admin instanceof Response) throw new Error("Refused");
	const undone = await t.as("u-admin", () => undoCurator(pass.id, admin));
	expect(undone.entries).toEqual([
		{ ref: "host:router", action: "remove", status: "undone" },
	]);
	const history = await t.runtime.withPrimary(({ kb }) =>
		kb.history(t.viewer, entryKey("host", ["router"])),
	);
	expect(history[0]).toMatchObject({
		rev: 3,
		author: "user:owner",
		run: "undo:names-curator",
		live: false,
	});
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.map((h) => h.id),
	).toEqual(["nas"]);
	expect(
		await t.outcomes(
			t.write(
				"fresh",
				{ hosts: [router] },
				{ runId: "run-after-curator-named" },
			),
		),
	).toEqual(["host:router held removed"]);
	expect(
		(await t.kb.exportKnowledgeBase()).inventory.hosts?.map((h) => h.id),
	).toEqual(["nas"]);
	expect((await t.inspect()).problems).toEqual([]);
});

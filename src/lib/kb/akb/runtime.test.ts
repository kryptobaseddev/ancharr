import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Actor, Akb } from "@cleocode/akb-core";
import Database from "better-sqlite3";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { stubAuth, testProof } from "#/lib/test-auth";
import { parseKnowledgeArchive } from "../archive";
import type { ArchiveOp } from "./changes.server";
import { archiveDigest, readPrimary } from "./generation.server";
import { entryKey, PROVENANCE, primaryBundle } from "./primary-mapping.server";
import { projectArchive } from "./projection.server";

const source = parseKnowledgeArchive({
	version: 1,
	inventory: {
		updated: "2026-12-22",
		owner: "Office",
		hosts: [
			{
				id: "NAS",
				name: "Archive",
				role: "Storage",
				ip: "192.0.2.3",
				drives: [{ bay: "04", serial: "bay-code" }],
			},
		],
		services: [
			{
				id: "files",
				host: "NAS",
				name: "Files",
				ip: "192.0.2.3",
				port: 443,
				category: "Storage",
				url: "https://files.example.org",
				probe: { type: "https" },
			},
		],
	},
	facts: [
		{
			slug: "restore",
			category: "runbook",
			title: "Disaster recovery",
			summary: "Restore files",
			content: "Use the backup.",
			hostId: "NAS",
			tags: ["b", "a", "b"],
		},
	],
});
const reader: Actor = {
	id: "agent-key:test",
	kind: "agent",
	roles: ["reader"],
	spaces: ["main"],
	audience: "internal",
};

afterEach(() => vi.unstubAllEnvs());

async function boot() {
	vi.resetModules();
	stubAuth();
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		if (sqlite.open) sqlite.close();
	});
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, role TEXT, banned INTEGER);
		INSERT OR IGNORE INTO "user" VALUES ('owner', 'admin', 0);
	`);
	const kb = await import("../engine.server");
	const runtime = await import("./runtime.server");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	onTestFinished(() => runtime.closePrimary());
	function owner<T>(work: () => T) {
		return runAsSignedInUser({ user: { id: "owner" } }, work);
	}
	return { kb, runtime, sqlite, owner };
}

async function fixture(archive = source) {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "ancharr-runtime-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	const dbPath = path.join(dir, "ancharr.db");
	const kbDir = path.join(dir, "kb");
	vi.stubEnv("DATABASE_URL", dbPath);
	vi.stubEnv("ANCHARR_KB_DIR", kbDir);
	fs.mkdirSync(kbDir);
	vi.resetModules();
	const { sqlite } = await import("#/db");
	await (await import("./activation.server")).createGeneration(
		dbPath,
		sqlite,
		archive,
	);
	sqlite.close();
	// Once this database has its knowledge file, nothing reads the knowledge folder.
	fs.writeFileSync(path.join(kbDir, "inventory.json"), "{broken");
	fs.writeFileSync(path.join(kbDir, "facts.json"), "{broken");
	function unread() {
		expect(fs.readdirSync(dir).sort()).toEqual(
			expect.arrayContaining(["akb-primary.db", "ancharr.db", "kb"]),
		);
		expect(fs.readdirSync(kbDir).sort()).toEqual([
			"facts.json",
			"inventory.json",
		]);
		expect(fs.readFileSync(path.join(kbDir, "inventory.json"), "utf8")).toBe(
			"{broken",
		);
	}
	return {
		...(await boot()),
		unread,
		file: path.join(dir, "akb-primary.db"),
	};
}

// Retain the previous reader here as an independent reference for every row and search key.
async function previousState(kb: Akb, actor: Actor) {
	const archive = await readPrimary(kb, actor);
	const snapshot = projectArchive(archive);
	const listed = await kb.list(actor, { spaces: ["main"], limit: 1_000_000 });
	const revisions = new Map(
		listed.map(({ key, citation }) => [
			key,
			Number(citation.split("@").at(-1)),
		]),
	);
	const rows = new Map<string, unknown>();
	const hosts = snapshot.hosts.values();
	const services = snapshot.services.values();
	const links = snapshot.links.values();
	const facts = new Map(snapshot.facts.map((fact) => [fact.slug, fact]));
	for (const { key, kind, data } of primaryBundle(archive).entries) {
		if (kind === "host") rows.set(key, hosts.next().value);
		if (kind === "service") rows.set(key, services.next().value);
		if (kind === "link") rows.set(key, links.next().value);
		if (kind === "network") rows.set(key, snapshot.network);
		if (kind === "article") rows.set(key, facts.get(String(data.slug)));
	}
	for (const [key, row] of rows) {
		const entry = await kb.get(actor, key, { spaces: ["main"] });
		const provenance = (entry?.data as Record<string, unknown> | undefined)?.[
			PROVENANCE
		];
		if (row && provenance) Object.assign(row, { provenance });
	}
	return {
		archive,
		snapshot,
		revisions,
		rows,
		expected: archiveDigest(archive),
	};
}

it.each([
	{ home: "small", hosts: 2, services: 2, links: 2, facts: 2 },
	{ home: "T181", hosts: 301, services: 1501, links: 3001, facts: 5001 },
])("matches the previous reader after a head change on a $home home without per-row reads", {
	timeout: 180_000,
}, async ({ home, hosts, services, links, facts }) => {
	const host = source.inventory.hosts?.[0];
	const service = source.inventory.services?.[0];
	assert(host && service);
	const seed = parseKnowledgeArchive({
		...source,
		inventory: {
			...source.inventory,
			hosts: Array.from({ length: hosts }, (_, i) => ({
				...host,
				id: `h${i}`,
				name: `Archive ${i}`,
			})),
			services: Array.from({ length: services }, (_, i) => ({
				...service,
				id: `s${i}`,
				host: `h${i % hosts}`,
			})),
			links: Array.from({ length: links }, (_, i) => ({
				from: `h${i % hosts}`,
				to: `h${(i + 1 + Math.floor(i / hosts)) % hosts}`,
				label: `Uplink ${i}`,
				...(i % 2 && { type: "Fiber / LAN" }),
			})),
		},
		facts: Array.from({ length: facts }, (_, i) => ({
			...source.facts[0],
			slug: `restore-${facts - i}`,
			hostId: `h${i % hosts}`,
			serviceId: `s${i % services}`,
		})),
	});
	const { runtime, owner } = await fixture(seed);
	const actor: Actor = { ...reader, id: "user:owner", kind: "human" };
	const { submitOnce } = await import("./changes.server");
	if (home === "small") {
		const memory = await import("./memory.server");
		expect(
			await memory.rememberPreference(
				{ topic: "scan-pace", value: "confidentialpace" },
				"setup",
			),
		).toBe("saved");
	}
	const before = await owner(() =>
		runtime.withPrimary(async ({ kb, refresh }) => {
			const byKind = new Map(
				primaryBundle(seed).entries.map(({ kind, key }) => [kind, key]),
			);
			byKind.delete("archive");
			const ops: ArchiveOp[] = [...byKind].map(([kind, key]) => ({
				op: "update",
				key,
				base: 1,
				set: {
					data: {
						provenance:
							kind === "network"
								? { basis: "inferred", run: "setup" }
								: {
										basis: "observed",
										run: kind,
										observations: [`scan-${kind}`],
									},
					},
				},
			}));
			// A scheduled entry is in the portable export but is not yet in force.
			if (home === "small") {
				const later = primaryBundle(source).entries.find(
					(e) => e.kind === "host",
				);
				assert(later);
				ops.push({
					...later,
					op: "create",
					valid: { from: "2099-01-01T00:00:00.000Z" },
					data: {
						...later.data,
						provenance: { basis: "inferred", run: "later" },
					},
				});
			}
			const result = await submitOnce(
				kb,
				{ ...actor, roles: ["owner"] },
				{ ops, reason: "Record observations", idempotency_key: "refresh" },
			);
			expect(result.status).toBe("published");
			const get = vi.spyOn(kb, "get");
			await refresh();
			expect(get).not.toHaveBeenCalled();
			get.mockRestore();
			const state = await previousState(kb, actor);
			// Supply every key once, bypassing only the search engine's ranking and result cap.
			const [hit] = await kb.search(reader, "Archive", { limit: 1 });
			assert(hit);
			const search = vi
				.spyOn(kb, "search")
				.mockResolvedValueOnce(
					[...state.rows.keys()].map((key) => ({ ...hit, key })),
				);
			return { ...state, search };
		}),
	);
	const expectedRows = hosts + services + links + facts + 1;
	expect(before.rows.size).toBe(expectedRows + Number(home === "small"));
	expect(before.revisions.size).toBe(expectedRows + 1);
	expect(
		[...before.revisions.values()].filter((rev) => rev === 2),
	).toHaveLength(5);
	expect(JSON.stringify(before.archive)).not.toContain(PROVENANCE);
	expect(JSON.stringify(before.snapshot).match(/"provenance":/g)).toHaveLength(
		5,
	);
	const { snapshot, found } = await runtime.primarySearch("Archive", reader);
	before.search.mockRestore();
	assert(
		isDeepStrictEqual(snapshot, structuredClone(before.snapshot)),
		"all projected fields and provenance",
	);
	assert(
		isDeepStrictEqual([...found], structuredClone([...before.rows.values()])),
		"every search key resolves to the same row",
	);
	expect(found.has(snapshot.hosts[0])).toBe(true);
	await runtime.withPrimary(async ({ archive, expected, revisions }) => {
		assert(
			isDeepStrictEqual(archive, structuredClone(before.archive)),
			"portable archive",
		);
		assert(
			isDeepStrictEqual(revisions, before.revisions),
			"all revisions in force",
		);
		expect(expected).toBe(before.expected);
	});
	if (home === "small") {
		expect(
			(await runtime.primarySearch("confidentialpace", reader)).found.size,
		).toBe(0);
		await expect(
			runtime.primarySearch("scan pace", {
				...reader,
				spaces: ["agent:ancharr", "main"],
			}),
		).rejects.toThrow("unavailable");
	}
});

it("loads only the active generation, isolates cached readers and scopes AKB search and context", async () => {
	const { kb, runtime, unread } = await fixture();
	expect(() => kb.readKnowledgeSnapshotFromDb()).toThrow();
	expect(await kb.ensureKnowledgeBaseLoaded()).toMatchObject({
		hostsCount: 1,
		servicesCount: 1,
		factsCount: 1,
	});
	const snapshot = kb.readKnowledgeSnapshotFromDb();
	snapshot.hosts[0].drives.length = 0;
	const archive = await kb.exportKnowledgeBase();
	archive.facts[0].title = "mutated";
	expect(kb.readKnowledgeSnapshotFromDb().hosts[0].drives).toHaveLength(1);
	expect(await kb.exportKnowledgeBase()).toEqual(source);
	expect(
		await kb.searchKnowledgeBase("bay-code", "storage", reader),
	).toMatchObject({ hosts: [{ id: "NAS" }], services: [], facts: [] });
	expect(
		await kb.searchKnowledgeBase("Files", "services", reader),
	).toMatchObject({ hosts: [], services: [{ id: "files" }], facts: [] });
	expect(
		await kb.searchKnowledgeBase("recovery disaster", "facts", reader),
	).toMatchObject({ hosts: [], services: [], facts: [{ slug: "restore" }] });
	const text = await kb.compileAgentContextPack(reader, "recovery");
	expect(text).toContain("Disaster recovery");
	expect(text).toMatch(/article\.[a-p]+@1/);
	expect(text.length).toBeLessThanOrEqual(8192);
	expect(await kb.compileAgentContextPack()).toContain("Archive");
	// A question that matches no record still tells the assistant what this home is.
	const unmatched = await kb.compileAgentContextPack(reader, "xyzzy");
	expect(unmatched).toContain("Archive");
	expect(unmatched.match(/article\.[a-p]+@1\]/g)).toHaveLength(1);
	const denied = { ...reader, spaces: ["other"] };
	await expect(kb.searchKnowledgeBase("", "all", denied)).rejects.toThrow();
	await expect(kb.compileAgentContextPack(denied)).rejects.toThrow();
	await runtime.closePrimary();
	expect(await kb.exportKnowledgeBase()).toEqual(source);
	unread();
});

it("shows a newly saved fact immediately in the live context pack", async () => {
	const { kb, owner } = await fixture();
	const fact = {
		slug: "live-context",
		category: "runbook",
		title: "T005 AC4 live mutation",
		summary: "Visible immediately",
		content: "Read directly from AKB.",
	};
	await owner(async () =>
		kb.importKnowledgeBase(
			{ version: 1, inventory: {}, facts: [fact] },
			await testProof("import"),
		),
	);
	expect(
		await kb.compileAgentContextPack(reader, "T005 AC4 live mutation"),
	).toContain(fact.title);
}, 15_000);

it("binds registry reads and citation checks to the authenticated user or key", async () => {
	const { runtime, owner } = await fixture();
	const { invokeAction } = await import("#/lib/mcp/tools");
	const { check, search } = await runtime.withPrimary(async ({ kb }) => ({
		check: vi.spyOn(kb, "check"),
		search: vi.spyOn(kb, "search"),
	}));
	const key = (name: string, input = {}) =>
		invokeAction(name, input, "mcp", "test");
	expect(await key("kb_get_context_pack")).toMatchObject({
		result: { markdown: expect.stringContaining("Archive") },
	});
	expect(check).toHaveBeenCalledWith(reader, {
		citations: expect.arrayContaining([expect.stringMatching(/@1$/)]),
		reference: "ancharr:context",
	});
	await owner(() => invokeAction("kb_get_context_pack", {}, "hub-ai"));
	expect(check.mock.lastCall?.[0]).toEqual({ ...reader, id: "hub-ai:owner" });
	expect(
		await key("kb_search", { query: "Files", scope: "services" }),
	).toMatchObject({
		result: { services: [{ id: "files" }] },
	});
	expect(search.mock.lastCall?.[0]).toEqual(reader);
	expect(await key("kb_revision")).toEqual({
		result: { revision: archiveDigest(source) },
	});
	for (const name of ["kb_list_hosts", "kb_list_services", "kb_list_facts"]) {
		expect((await key(name)).result).toHaveLength(1);
		await expect(invokeAction(name, {}, "mcp")).rejects.toThrow();
		await expect(
			invokeAction(name, {}, "hub-ai", "borrowed"),
		).rejects.toThrow();
	}
});

it("withholds unverified context, replaced citations and wider private-space reads", async () => {
	const { kb, runtime } = await fixture();
	const { check, context } = await runtime.withPrimary(async ({ kb }) => ({
		check: vi.spyOn(kb, "check"),
		context: vi.spyOn(kb, "context"),
	}));
	const compile = () => kb.compileAgentContextPack(reader, "recovery");
	await expect(
		runtime.primaryContext({ ...reader, spaces: ["main", "user:other"] }),
	).rejects.toThrow("unavailable");
	expect(context).not.toHaveBeenCalled();
	check.mockResolvedValueOnce({
		ok: false,
		replaced: [{ cited: "example@1", now: "example@2" }],
	});
	await expect(compile()).rejects.toThrow("no longer current");
	context.mockResolvedValueOnce({
		text: "Unverified",
		citations: [],
		head: 1,
		expires_at: null,
		left_out: [],
	});
	await expect(compile()).rejects.toThrow("no longer current");
	await expect(compile()).resolves.toContain("Disaster recovery");
});

// A separate connection publishes during the reader's real export/list sequence.
async function changingStore() {
	const { runtime, file, owner, kb } = await fixture();
	const { openGeneration } = await import("./generation.server");
	const { Akb: Store } = await import("@cleocode/akb-core");
	const { retirement, submitOnce } = await import("./changes.server");
	const writer = await openGeneration(file);
	onTestFinished(() => writer.close());
	const principal: Actor = {
		...reader,
		id: "user:owner",
		kind: "human",
		roles: ["owner"],
	};
	const key = entryKey("article", ["restore"]);
	let base = 1;
	async function update() {
		const result = await writer.submit(principal, {
			reason: "Update the runbook",
			ops: [
				{
					op: "update",
					key,
					base,
					set: {
						data: {
							body: `Revision ${base + 1}`,
							provenance: { basis: "inferred", run: `run-${base + 1}` },
						},
					},
				},
			],
		});
		expect(result.status).toBe("published");
		base++;
	}
	async function retire() {
		const result = await submitOnce(writer, principal, {
			reason: "Retire the runbook",
			ops: await retirement(writer, principal, [{ key, base }]),
			idempotency_key: "retire-runbook",
		});
		expect(result.status).toBe("published");
	}
	const beforeList = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
	const list = Store.prototype.list;
	const spy = vi
		.spyOn(Store.prototype, "list")
		.mockImplementation(async function (this: Akb, ...args) {
			await beforeList();
			return list.apply(this, args);
		});
	onTestFinished(() => {
		spy.mockRestore();
	});
	return { runtime, owner, beforeList, update, retire, key, kb };
}

it("retries a concurrent update between export and list before publishing text, provenance and revision", async () => {
	const { runtime, beforeList, update, key } = await changingStore();
	beforeList.mockImplementationOnce(update);
	await runtime.withPrimary(
		async ({ archive, snapshot, revisions, expected }) => {
			expect(archive.facts[0].content).toBe("Revision 2");
			expect(snapshot.facts[0]).toMatchObject({
				content: "Revision 2",
				provenance: { basis: "inferred", run: "run-2" },
			});
			expect(revisions.get(key)).toBe(2);
			expect(expected).toBe(archiveDigest(archive));
		},
	);
	expect(beforeList).toHaveBeenCalledTimes(2);
});

it("retries a concurrent retirement between export and list instead of dropping the note's label", async () => {
	const { runtime, beforeList, update, retire, key } = await changingStore();
	await update();
	beforeList.mockImplementationOnce(retire);
	await runtime.withPrimary(async ({ archive, snapshot, revisions }) => {
		expect(archive.facts).toEqual([]);
		expect(snapshot.facts).toEqual([]);
		expect(revisions.has(key)).toBe(false);
	});
	expect(beforeList).toHaveBeenCalledTimes(2);
});

it.each([
	true,
	false,
])("bounds a moving head to three attempts and recovers on next access (prior snapshot %s)", async (prior) => {
	const { runtime, beforeList, update, key } = await changingStore();
	if (prior) {
		await runtime.ensurePrimary();
		await update();
	}
	beforeList.mockClear().mockImplementation(update);
	if (prior) {
		await runtime.ensurePrimary();
		expect(runtime.primaryArchive()).toEqual(source);
		expect(runtime.primarySnapshot().facts[0]).not.toHaveProperty("provenance");
	} else {
		await expect(runtime.ensurePrimary()).rejects.toMatchObject({
			status: 503,
		});
		expect(() => runtime.primarySnapshot()).toThrow();
	}
	expect(beforeList).toHaveBeenCalledTimes(3);
	beforeList.mockResolvedValue(undefined);
	const revision = prior ? 5 : 4;
	await runtime.withPrimary(async ({ snapshot, revisions }) => {
		expect(snapshot.facts[0]).toMatchObject({
			content: `Revision ${revision}`,
			provenance: { run: `run-${revision}` },
		});
		expect(revisions.get(key)).toBe(revision);
	});
	expect(beforeList).toHaveBeenCalledTimes(4);
});

it("withholds the last snapshot from other readers, live queries and writers while the head keeps moving", async () => {
	const { runtime, owner, beforeList, update } = await changingStore();
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	await owner(() => runtime.ensurePrimary());
	await update();
	beforeList.mockImplementation(update);
	await expect(
		runAsSignedInUser({ user: { id: "other" } }, () => runtime.ensurePrimary()),
	).rejects.toMatchObject({ status: 503 });
	await expect(
		owner(() => runtime.primarySearch("restore", reader)),
	).rejects.toMatchObject({ status: 503 });
	const write = vi.fn(async () => undefined);
	await expect(owner(() => runtime.withPrimary(write))).rejects.toMatchObject({
		status: 503,
	});
	expect(write).not.toHaveBeenCalled();
	expect(owner(() => runtime.primaryArchive())).toEqual(source);
});

it("refuses a moving head during write verification and never hides a real list failure", async () => {
	const { runtime, beforeList, update } = await changingStore();
	await expect(
		runtime.withPrimary(async ({ refresh }) => {
			await update();
			beforeList.mockClear().mockImplementation(update);
			await refresh();
		}),
	).rejects.toMatchObject({ status: 503 });
	expect(beforeList).toHaveBeenCalledTimes(3);
	expect(() => runtime.primaryArchive()).toThrow();
	beforeList.mockRejectedValueOnce(new Error("list failed"));
	await expect(runtime.ensurePrimary()).rejects.toMatchObject({ status: 503 });
	expect(() => runtime.primaryArchive()).toThrow();
});

it("discards pre-write data even when a caller handles a failed explicit refresh", async () => {
	const { runtime, kb, update, beforeList } = await changingStore();
	const result = await runtime.withPrimary(async ({ refresh }) => {
		await update();
		beforeList.mockClear().mockImplementation(update);
		try {
			await refresh();
			return "verified";
		} catch (error) {
			expect(error).toMatchObject({ status: 503 });
			return "unverified";
		}
	});
	expect(result).toBe("unverified");
	expect(beforeList).toHaveBeenCalledTimes(3);
	expect(() => runtime.primarySnapshot()).toThrow();
	await expect(kb.getFullKnowledgeSnapshot()).rejects.toMatchObject({
		status: 503,
	});
	beforeList.mockResolvedValue(undefined);
	expect((await kb.exportKnowledgeBase()).facts[0].content).toBe("Revision 8");
});

// The competing writer changes a different entry at each list, after the owner
// published. The operation's receipt must not depend on caching the new head.
async function duringRefresh() {
	const { runtime, kb, owner, update, beforeList } = await changingStore();
	await owner(() => runtime.ensurePrimary());
	function move() {
		beforeList.mockClear().mockImplementation(update);
	}
	async function recover() {
		expect(beforeList).toHaveBeenCalledTimes(3);
		expect(() => runtime.primarySnapshot()).toThrow();
		await expect(kb.getFullKnowledgeSnapshot()).rejects.toMatchObject({
			status: 503,
		});
		beforeList.mockResolvedValue(undefined);
		return kb.exportKnowledgeBase();
	}
	return { kb, owner, move, recover };
}

it("keeps a published import and returns its new counts while the head moves", async () => {
	const { kb, owner, move, recover } = await duringRefresh();
	const fact = {
		slug: "backup",
		category: "runbook",
		title: "Backup",
		summary: "Save files",
		content: "Copy to storage.",
	};
	await owner(async () => {
		move();
		const counts = await kb.importKnowledgeBase(
			{ version: 1, inventory: {}, facts: [fact] },
			await testProof("import"),
			archiveDigest(source),
		);
		expect(counts).toEqual({ hostsCount: 1, servicesCount: 1, factsCount: 2 });
		expect((await recover()).facts).toContainEqual(
			expect.objectContaining(fact),
		);
	});
});

it.each([
	"remove",
	"undo",
])("verifies a published %s while the head moves", async (action) => {
	const { owner, move, recover } = await duringRefresh();
	const { removeEntry } = await import("./removal.server");
	const { undoAgentKnowledge } = await import("./agent-undo.server");
	await owner(async () => {
		if (action === "remove") move();
		const ref = "service:files";
		const runId = await removeEntry(ref, await testProof("remove"));
		expect(runId).toMatch(/^remove\./);
		if (action === "undo") {
			move();
			await expect(
				undoAgentKnowledge({ runId }, await testProof("undo")),
			).resolves.toMatchObject([{ ref, action: "restore", status: "undone" }]);
		}
		expect((await recover()).inventory.services ?? []).toEqual(
			action === "remove" ? [] : source.inventory.services,
		);
	});
});

it("verifies a published route against the saved service while the head moves", async () => {
	const { kb, owner, move, recover } = await duringRefresh();
	const guard = vi.fn();
	await owner(async () => {
		move();
		await kb.recordVerifiedRoute(
			{
				targetType: "service",
				targetId: "files",
				fqdn: "files.example.org",
				recordIp: "192.0.2.3",
				upstream: "",
				proxied: false,
			},
			guard,
			await acting(),
		);
		expect(guard).toHaveBeenCalledOnce();
		expect((await recover()).inventory.services).toMatchObject([
			{ id: "files", domain: "files.example.org" },
		]);
	});
});

it.each([
	"kb_set_network",
	"kb_import_propose",
])("keeps a verified %s receipt when a later cache refresh cannot settle", async (action) => {
	const { owner, move, recover } = await duringRefresh();
	const { invokeAction, approveProposal } = await import("#/lib/mcp/tools");
	await owner(async () => {
		const zone = "home.arpa";
		const input =
			action === "kb_set_network"
				? { zone }
				: { data: { version: 1, inventory: { domain: zone }, facts: [] } };
		const { job } = await invokeAction(action, input, "hub-ai");
		assert(job);
		move();
		const receipt = await approveProposal(
			job.id,
			job.planHash,
			await testProof("approve"),
		);
		expect(receipt).toMatchObject({
			status: "succeeded",
			result: action === "kb_set_network" ? { zone } : { records: ["network"] },
		});
		expect(
			receipt.steps.filter((step) => step.name === "akb.sequence"),
		).toHaveLength(1);
		expect((await recover()).inventory.domain).toBe(zone);
	});
});

it("keeps a completed save when the trailing refresh keeps moving and discards pre-write data", async () => {
	const { runtime, kb, update, beforeList } = await changingStore();
	const receipt = { saved: true };
	const save = vi.fn(async () => {
		await update();
		beforeList.mockClear().mockImplementation(update);
		return receipt;
	});
	await expect(runtime.withPrimary(save)).resolves.toBe(receipt);
	expect(beforeList).toHaveBeenCalledTimes(3);
	expect(() => runtime.primaryArchive()).toThrow();
	await expect(kb.getFullKnowledgeSnapshot()).rejects.toMatchObject({
		status: 503,
	});
	beforeList.mockResolvedValue(undefined);
	// The seed, one save and three competing writes on each of the two reads.
	expect((await kb.exportKnowledgeBase()).facts[0].content).toBe("Revision 8");
	expect(save).toHaveBeenCalledTimes(1);
});

it("preserves the original work error when the trailing refresh keeps moving", async () => {
	const { runtime, update, beforeList } = await changingStore();
	const original = new Error("Work failed");
	await expect(
		runtime.withPrimary(async () => {
			await update();
			beforeList.mockClear().mockImplementation(update);
			throw original;
		}),
	).rejects.toBe(original);
	expect(beforeList).toHaveBeenCalledTimes(3);
	expect(() => runtime.primarySnapshot()).toThrow();
});

it("still refuses a real list failure during the trailing refresh", async () => {
	const { runtime, update, beforeList } = await changingStore();
	await expect(
		runtime.withPrimary(async () => {
			await update();
			beforeList.mockRejectedValueOnce(new Error("list failed"));
		}),
	).rejects.toMatchObject({ status: 503 });
	expect(() => runtime.primarySnapshot()).toThrow();
});

it("requires fresh knowledge for route and tag guards even for the same reader", async () => {
	const { kb, owner, update, beforeList } = await changingStore();
	await owner(async () => {
		const previous = await kb.getFullKnowledgeSnapshot();
		await update();
		beforeList.mockImplementation(update);
		expect(await kb.getFullKnowledgeSnapshot()).toEqual(previous);
		await expect(kb.ensureKnowledgeBaseLoaded()).rejects.toMatchObject({
			status: 503,
		});
		beforeList.mockResolvedValue(undefined);
		await kb.ensureKnowledgeBaseLoaded();
		expect(kb.readKnowledgeSnapshotFromDb().facts[0].content).toBe(
			"Revision 8",
		);
	});
});

it("rechecks a signed-in owner for demotion or suspension before direct publication", async () => {
	const { kb, owner, sqlite } = await fixture();
	const patch = { version: 1, inventory: { domain: "example.org" }, facts: [] };
	for (const [role, banned] of [
		["user", 0],
		["admin", 1],
	] as const) {
		sqlite
			.prepare('UPDATE "user" SET role=?, banned=? WHERE id=?')
			.run(role, banned, "owner");
		await expect(
			owner(async () =>
				kb.importKnowledgeBase(patch, await testProof("import")),
			),
		).rejects.toMatchObject({ status: 403 });
		expect(await kb.exportKnowledgeBase()).toEqual(source);
	}
});

it("refuses a published owner import when the stored archive differs at that same head", async () => {
	const { kb, runtime, owner, sqlite } = await fixture();
	await runtime.withPrimary(async ({ kb: store }) => {
		const submit = store.submit.bind(store);
		// A real publication at the expected sequence, with a different value on disk.
		vi.spyOn(store, "submit").mockImplementationOnce((actor, change) => {
			const [op] = change.ops;
			assert(op.op === "update" && op.key === "network.primary");
			return submit(actor, {
				...change,
				ops: [
					{
						...op,
						set: {
							...op.set,
							data: { ...op.set.data, domain: "stored.example.org" },
						},
					},
				],
			});
		});
	});
	const patch = {
		version: 1,
		inventory: { domain: "planned.example.org" },
		facts: [],
	};
	await expect(
		owner(async () =>
			kb.importKnowledgeBase(
				patch,
				await testProof("import"),
				archiveDigest(source),
			),
		),
	).rejects.toThrow("Invalid or stale AKB change");
	expect((await kb.exportKnowledgeBase()).inventory.domain).toBe(
		"stored.example.org",
	);
	expect(
		sqlite
			.prepare(
				"SELECT 1 FROM audit_log WHERE action='kb.import' AND outcome='ok'",
			)
			.get(),
	).toBeUndefined();
});

it("rejects a decoded store with drive bays that collide only after projection", async () => {
	const seed = structuredClone(source);
	const host = seed.inventory.hosts?.[0];
	assert(host);
	host.drives = [{ bay: "Bay 1" }, { bay: "bay-1" }];
	const { kb, runtime } = await fixture(seed);
	await expect(kb.ensureKnowledgeBaseLoaded()).rejects.toThrow();
	expect(() => runtime.primarySnapshot()).toThrow();
});

it("serializes racing owner imports at the preview digest and preserves the winner across restart", async () => {
	const { kb, runtime, owner, sqlite, unread } = await fixture();
	const expected = archiveDigest(source);
	const patch = { version: 1, inventory: { domain: "example.org" }, facts: [] };
	await expect(
		kb.importKnowledgeBase(patch, await testProof("import"), expected),
	).rejects.toThrow();
	const attempts = await owner(async () =>
		Promise.allSettled([
			kb.importKnowledgeBase(patch, await testProof("import"), expected),
			kb.importKnowledgeBase(
				{ ...patch, inventory: { owner: "Other" } },
				await testProof("import"),
				expected,
			),
		]),
	);
	expect(attempts[0].status).toBe("fulfilled");
	expect(attempts[1]).toMatchObject({
		status: "rejected",
		reason: expect.any(kb.KnowledgeChangedError),
	});
	const saved = await kb.exportKnowledgeBase();
	expect(saved.inventory).toEqual({
		...source.inventory,
		domain: "example.org",
	});
	await owner(async () =>
		kb.importKnowledgeBase(
			patch,
			await testProof("import"),
			archiveDigest(saved),
		),
	);
	await runtime.withPrimary(async ({ kb: store }) => {
		const history = await store.history(
			{ ...reader, kind: "human", id: "user:owner", roles: ["owner"] },
			"network.primary",
		);
		expect(history).toHaveLength(2);
		expect(history).toContainEqual(
			expect.objectContaining({ author: "user:owner", rev: 2 }),
		);
	});
	await runtime.closePrimary();
	sqlite.close();
	const restart = await boot();
	expect(JSON.stringify(await restart.kb.exportKnowledgeBase())).toBe(
		JSON.stringify(saved),
	);
	expect(
		restart.sqlite.prepare("SELECT actor,action,user_id FROM audit_log").all(),
	).toEqual([
		{ actor: "ui", action: "kb.import", user_id: "owner" },
		{ actor: "ui", action: "kb.import", user_id: "owner" },
	]);
	unread();
});

it("plans all four patches against live projected records, never writes outside AKB and verifies publication", async () => {
	const { kb, owner, unread } = await fixture();
	await kb.ensureKnowledgeBaseLoaded();
	const fact = kb.prepareKnowledgeFact({
		...source.facts[0],
		title: "Restore guide",
	});
	expect(fact.current).toMatchObject({
		slug: "restore",
		title: "Disaster recovery",
	});
	expect(() =>
		kb.prepareKnowledgeFact({ ...source.facts[0], hostId: "missing" }),
	).toThrow();
	const plans = [
		fact,
		kb.prepareKnowledgeDevice({
			id: "router",
			name: "Router",
			ip: "192.0.2.1",
			role: "gateway",
			url: "http://192.0.2.1",
		}),
		kb.prepareKnowledgeNetwork({ zone: "example.org", ingress: "192.0.2.1" }),
		kb.prepareKnowledgeService({
			id: "catalog",
			name: "Catalog",
			category: "Media",
			host: "NAS",
			port: 8080,
			scheme: "http",
		}),
	];
	for (const plan of plans) {
		assert(plan);
		const verified = vi.fn();
		expect(() => plan.execute()).toThrow("Approve this change");
		expect(verified).not.toHaveBeenCalled();
		await owner(async () =>
			kb.importKnowledgeBase(plan.patch, await testProof("import")),
		);
		plan.verify(kb.readKnowledgeSnapshotFromDb(), verified);
		expect(verified).toHaveBeenCalledOnce();
	}
	expect((await kb.exportKnowledgeBase()).inventory.hosts).toHaveLength(2);
	unread();
});

/** The owner's approval, as approveProposal hands it to its steps. */
async function acting() {
	const { takeProof } = await import("#/lib/owner-proof.server");
	return takeProof(await testProof("approve"), "approve");
}

it("runs the provider guard once under the lock and records only successful verified routes", async () => {
	const { kb, owner, unread } = await fixture();
	const route = {
		targetType: "service" as const,
		targetId: "files",
		fqdn: "files.example.org",
		recordIp: "192.0.2.3",
		upstream: "",
		proxied: false,
	};
	const failed = vi.fn(() => {
		throw new Error("Changed");
	});
	await expect(
		owner(async () => kb.recordVerifiedRoute(route, failed, await acting())),
	).rejects.toThrow("Changed");
	expect(failed).toHaveBeenCalledOnce();
	expect(await kb.exportKnowledgeBase()).toEqual(source);
	const guard = vi.fn();
	await owner(async () => kb.recordVerifiedRoute(route, guard, await acting()));
	await owner(async () =>
		kb.recordVerifiedRoute(
			{
				...route,
				targetType: "host",
				targetId: "NAS",
				fqdn: "nas.example.org",
			},
			guard,
			await acting(),
		),
	);
	expect(guard).toHaveBeenCalledTimes(2);
	const saved = await kb.exportKnowledgeBase();
	expect(saved.inventory.services).toMatchObject([
		{ domain: route.fqdn, probe: { type: "https" } },
	]);
	expect(saved.facts[1]).toMatchObject({
		hostId: "NAS",
		slug: "private-route-nas-example-org",
	});
	unread();
});

it("fails closed on a broken marker even after a successful load and on a fresh boot", async () => {
	const { kb, sqlite, unread } = await fixture();
	await kb.ensureKnowledgeBaseLoaded();
	sqlite.exec("DELETE FROM ancharr_akb_activation");
	await expect(kb.exportKnowledgeBase()).rejects.toMatchObject({ status: 503 });
	expect(() => kb.readKnowledgeSnapshotFromDb()).toThrow();
	const again = await boot();
	await expect(again.kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringContaining("does not belong to this database"),
	});
	unread();
});

it("refuses a missing knowledge file until it is back, and never starts an empty one", async () => {
	const { kb, runtime, file, owner } = await fixture();
	await kb.ensureKnowledgeBaseLoaded();
	await runtime.closePrimary();
	fs.renameSync(file, `${file}.away`);
	await expect(kb.ensureKnowledgeBaseLoaded()).rejects.toMatchObject({
		status: 503,
	});
	await expect(
		owner(async () =>
			kb.importKnowledgeBase(
				{
					version: 1,
					inventory: { owner: "New" },
					facts: [],
				},
				await testProof("import"),
			),
		),
	).rejects.toMatchObject({ status: 503 });
	const again = await boot();
	await expect(again.kb.exportKnowledgeBase()).rejects.toMatchObject({
		status: 503,
	});
	expect(fs.existsSync(file)).toBe(false);
	fs.renameSync(`${file}.away`, file);
	await again.runtime.retryPrimary();
	expect(await again.kb.exportKnowledgeBase()).toEqual(source);
});

/** One hub whose knowledge file can be put aside and put back, as a restore of only one file does. */
async function restorable() {
	const app = await fixture();
	const { file } = app;
	let now: Awaited<ReturnType<typeof boot>> = app;
	async function stop() {
		await now.runtime.closePrimary();
		now.sqlite.close();
	}
	const save = (name: string) =>
		now.owner(async () =>
			now.kb.importKnowledgeBase(
				{ version: 1, inventory: { owner: name }, facts: [] },
				await testProof("import"),
			),
		);
	return {
		get now() {
			return now;
		},
		save,
		/** Restart, with this copy of the knowledge file if one is given. */
		async restart(copy?: string) {
			await stop();
			if (copy) fs.copyFileSync(copy, file);
			now = await boot();
		},
		/** Set a copy of the knowledge file aside, and go on. */
		async copy(name: string) {
			await stop();
			fs.copyFileSync(file, `${file}.${name}`);
			now = await boot();
			return `${file}.${name}`;
		},
		async home() {
			return (await now.kb.exportKnowledgeBase()).inventory.owner;
		},
		async told() {
			const { listNotices } = await import("./notices.server");
			return listNotices(now.sqlite).filter(
				({ kind }) => kind === "earlier-backup",
			);
		},
	};
}

it("opens a knowledge file from an earlier backup, and tells the administrator once what is missing", async () => {
	const hub = await restorable();
	await hub.save("Yesterday");
	const yesterday = await hub.copy("yesterday");
	await hub.save("Today");
	await hub.restart();
	expect(await hub.home()).toBe("Today");
	expect(await hub.told()).toEqual([]);
	const today = await hub.copy("today");
	await hub.restart(yesterday);
	expect(await hub.home()).toBe("Yesterday");
	const [notice, ...others] = await hub.told();
	expect(others).toEqual([]);
	const [file, known] = notice.detail.map((at) => Date.parse(at));
	expect(file).toBeLessThan(known);
	await hub.restart();
	expect(await hub.home()).toBe("Yesterday");
	expect(await hub.told()).toHaveLength(1);
	// The way back works as long as nothing else was saved.
	await hub.restart(today);
	expect(await hub.home()).toBe("Today");
	await hub.restart(yesterday);
	await hub.save("Went on");
	expect(await hub.told()).toHaveLength(2);
	// Two histories from the same point never mix.
	await hub.restart(today);
	await expect(hub.home()).rejects.toMatchObject({
		detail: expect.stringContaining("does not belong to this database"),
	});
});

it("accepts a file that is ahead of what was noted, and a save whose note fails", async () => {
	const hub = await restorable();
	await hub.save("First");
	const note = hub.now.sqlite
		.prepare("SELECT seq,hash,at FROM ancharr_akb_position")
		.get();
	hub.now.sqlite.exec(
		"CREATE TRIGGER die BEFORE INSERT ON ancharr_akb_position BEGIN SELECT RAISE(ABORT,'full'); END",
	);
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
	await hub.save("Second");
	expect(error).toHaveBeenCalled();
	error.mockRestore();
	hub.now.sqlite.exec("DROP TRIGGER die");
	expect(
		hub.now.sqlite
			.prepare("SELECT seq,hash,at FROM ancharr_akb_position")
			.get(),
	).toEqual(note);
	await hub.restart();
	expect(await hub.home()).toBe("Second");
	expect(await hub.told()).toEqual([]);
});

it("does not take a file for another history because a second process moved the note first", async () => {
	const hub = await restorable();
	await hub.save("Yesterday");
	const yesterday = await hub.copy("yesterday");
	await hub.save("Today");
	const select = "SELECT seq,hash,at FROM ancharr_akb_position";
	const stale = hub.now.sqlite.prepare(select).get();
	await hub.restart(yesterday);
	await hub.save("Went on");
	await hub.restart();
	// This process read the note just before the other one opened the older file and published.
	const { sqlite } = hub.now;
	const prepare = sqlite.prepare.bind(sqlite);
	let reads = 0;
	vi.spyOn(sqlite, "prepare").mockImplementation(((sql: string) => {
		const statement = prepare(sql);
		if (sql === select && reads++ === 0)
			vi.spyOn(statement, "get").mockReturnValue(stale);
		return statement;
	}) as typeof sqlite.prepare);
	expect(await hub.home()).toBe("Went on");
	expect(reads).toBeGreaterThan(1);
	expect(await hub.told()).toHaveLength(1);
});

it("opens an earlier file whose notice cannot be written, saves nothing in it, and tells it at the next change", async () => {
	const hub = await restorable();
	await hub.save("Yesterday");
	const yesterday = await hub.copy("yesterday");
	await hub.save("Today");
	await hub.restart(yesterday);
	hub.now.sqlite.exec(
		"CREATE TRIGGER die BEFORE INSERT ON ancharr_akb_position BEGIN SELECT RAISE(ABORT,'full'); END",
	);
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
	for (let start = 0; start < 2; start++) {
		expect(await hub.home()).toBe("Yesterday");
		// One change here could reach the noted number with another hash.
		await expect(hub.save("Too early")).rejects.toMatchObject({
			status: 503,
			message: "Ancharr could not save this right now. Try again.",
		});
		expect(await hub.home()).toBe("Yesterday");
		expect(await hub.told()).toEqual([]);
		await hub.restart();
	}
	expect(error).toHaveBeenCalled();
	error.mockRestore();
	expect(await hub.home()).toBe("Yesterday");
	hub.now.sqlite.exec("DROP TRIGGER die");
	await hub.save("Went on");
	expect(await hub.told()).toHaveLength(1);
	await hub.restart();
	expect(await hub.home()).toBe("Went on");
	expect(await hub.told()).toHaveLength(1);
});

it("tells of an earlier file at the next start when nothing was changed in between", async () => {
	const hub = await restorable();
	await hub.save("Yesterday");
	const yesterday = await hub.copy("yesterday");
	await hub.save("Today");
	await hub.restart(yesterday);
	hub.now.sqlite.exec(
		"CREATE TRIGGER die BEFORE INSERT ON ancharr_akb_position BEGIN SELECT RAISE(ABORT,'full'); END",
	);
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
	expect(await hub.home()).toBe("Yesterday");
	error.mockRestore();
	hub.now.sqlite.exec("DROP TRIGGER die");
	await hub.restart();
	expect(await hub.home()).toBe("Yesterday");
	expect(await hub.told()).toHaveLength(1);
});

it("refuses a store without any event where a note exists", async () => {
	const { kb, runtime, sqlite, file } = await fixture();
	await kb.ensureKnowledgeBaseLoaded();
	const { checkPosition } = await import("./position.server");
	let refused: unknown;
	const work = runtime.withPrimary(async ({ kb: store }) => {
		const raw = new Database(file);
		for (const name of raw
			.prepare<[], string>(
				"SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='akb_event'",
			)
			.pluck()
			.all())
			raw.exec(`DROP TRIGGER ${name}`);
		raw.exec("DELETE FROM akb_event");
		raw.close();
		refused = await checkPosition(sqlite, store).catch((error) => error);
	});
	// Nothing can be read from such a store after that either.
	await work.catch(() => undefined);
	expect(refused).toMatchObject({ condition: "mismatched" });
});

it("takes what an earlier knowledge file does not have as changed, for undo and proposals", async () => {
	const hub = await restorable();
	await hub.save("Before");
	const before = await hub.copy("before");
	const tools = await import("#/lib/mcp/tools");
	const { removeEntry } = await import("./removal.server");
	const [run, approve, reject] = await hub.now.owner(async () => {
		const run = await removeEntry("service:files", await testProof("remove"));
		const jobs = [];
		for (const zone of ["one.example.org", "two.example.org"])
			jobs.push(
				(await tools.invokeAction("kb_set_network", { zone }, "hub-ai")).job,
			);
		return [run, ...jobs] as const;
	});
	assert(approve && reject);
	await hub.restart(before);
	const again = await import("#/lib/mcp/tools");
	const { undoAgentKnowledge, undoRefusal } = await import(
		"./agent-undo.server"
	);
	const { listJobs } = await import("#/lib/actions/journal.server");
	const status = (id: string) => listJobs().find((job) => job.id === id);
	await hub.now.owner(async () => {
		const entries = await undoAgentKnowledge(
			{ runId: run, whole: true },
			await testProof("undo"),
		);
		expect(undoRefusal(entries)).toContain("This has changed since");
		await expect(
			again.approveProposal(
				approve.id,
				approve.planHash,
				await testProof("approve"),
			),
		).rejects.toMatchObject({ status: 409 });
		expect(status(approve.id)).toMatchObject({ status: "stale" });
		for (const { id, planHash } of [reject, approve])
			expect(
				await again.rejectPrimaryProposal(
					id,
					planHash,
					await testProof("approve"),
				),
			).toMatchObject({ status: "failed", result: { rejected: true } });
	});
	expect((await hub.now.kb.exportKnowledgeBase()).inventory).toMatchObject({
		owner: "Before",
		services: [{ id: "files" }],
	});
});

it("says that a store of another table format needs a conversion, not that it is damaged", async () => {
	const { kb, runtime, file } = await fixture();
	await kb.ensureKnowledgeBaseLoaded();
	await runtime.closePrimary();
	const store = new Database(file);
	store.exec("UPDATE akb_meta SET format=99");
	store.close();
	await expect(kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringMatching(
			/another version of Ancharr and needs a conversion.*did not change it/,
		),
	});
	const note = path.join(path.dirname(file), "ancharr-knowledge-failure");
	expect(fs.readFileSync(note, "utf8")).toBe("format\n");
});

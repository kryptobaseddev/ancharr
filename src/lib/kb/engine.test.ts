import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { WritePlan } from "#/lib/actions/journal.server";
import { sessionHeaders, stubAuth, testMcpKeys } from "#/lib/test-auth";

const nas = {
	id: "nas",
	name: "Archive NAS",
	role: "Storage",
	ip: "192.0.2.10",
	hardware: { memory: { slots: [8, 16] } },
	volumes: [{ name: "Archive", raid: "RAID 5", state: "degraded" }],
	drives: [{ bay: "04", serial: "BAY04", status: "removed" }],
};
const service = {
	id: "media",
	name: "Media Library",
	category: "Media",
	host: nas.id,
	ip: nas.ip,
	port: 8080,
	url: "https://media.example.org",
	probe: { type: "http", expected: { statuses: [200, 204] } },
};
const inventory = {
	domain: "example.org",
	network: { subnet: "192.0.2.0/24", gateway: { ip: "192.0.2.1" } },
	hosts: [
		nas,
		{ id: "gateway", name: "Gateway", role: "Router", ip: "192.0.2.1" },
	],
	services: [service],
	links: [{ from: "gateway", to: nas.id, label: "LAN" }],
};
const fact = {
	slug: "mirror-first",
	category: "caveat",
	title: "Degraded array",
	summary: "Mirror before replacing disks.",
	content: "Verify the backup on another host.",
	hostId: nas.id,
	serviceId: service.id,
	tags: ["recovery"],
};
const backup = { version: 1, inventory, facts: [fact] };
const counts = { hostsCount: 2, servicesCount: 1, factsCount: 1 };
const ownerToken = "admin";
const mcpToken = testMcpKeys.propose;

afterEach(() => {
	vi.unstubAllEnvs();
});

async function openKb() {
	// Each import must open only the new disposable database and file mirror.
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-kb-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const kb = await import("./engine.server");
	const { handleKbRequest } = await import("./http.server");
	function request(
		query = "",
		body?: unknown,
		token = ownerToken,
		origin?: string | null,
	) {
		const headers = sessionHeaders(token, origin);
		return handleKbRequest(
			new Request(`https://hub.example.org/api/kb${query}`, {
				method: body === undefined ? "GET" : "POST",
				headers,
				body: typeof body === "string" ? body : JSON.stringify(body),
			}),
		);
	}
	return {
		dir,
		sqlite,
		kb,
		handleKbRequest,
		request,
		read: (name: string) => readFileSync(join(dir, name), "utf8"),
	};
}

it("loads a file seed repeatedly and searches its storage, services and caveats", async () => {
	const { dir, kb, read, request } = await openKb();
	writeFileSync(join(dir, "inventory.json"), JSON.stringify(inventory));
	writeFileSync(join(dir, "facts.json"), JSON.stringify([fact]));
	expect(await kb.ensureKnowledgeBaseLoaded()).toMatchObject(counts);
	expect(await kb.ensureKnowledgeBaseLoaded(true)).toMatchObject(counts);
	const result = await request("?q=bay04&scope=storage");
	expect(await result.json()).toMatchObject({
		hosts: [nas],
		services: [],
		facts: [],
	});
	const storage = await request("?scope=storage");
	expect(await storage.json()).toMatchObject({
		hosts: [nas],
		services: [],
		facts: [],
	});
	expect(
		await kb.searchKnowledgeBase("MEDIA LIBRARY", "services"),
	).toMatchObject({
		hosts: [],
		services: [{ hostId: nas.id }],
		facts: [],
	});
	expect(await kb.searchKnowledgeBase("recovery", "facts")).toMatchObject({
		hosts: [],
		services: [],
		facts: [fact],
	});
	const markdown = await (await request("?format=markdown")).text();
	expect(markdown).toBe(read("compiled-context.md"));
	for (const text of [
		nas.name,
		"degraded",
		"BAY04",
		service.name,
		fact.summary,
	]) {
		expect(markdown).toContain(text);
	}
	expect(markdown).not.toContain(fact.content);
});

it("keeps pre-upgrade SQLite edits while hydrating new rows from stale seed files", async () => {
	const { dir, kb, read, sqlite } = await openKb();
	await kb.importKnowledgeBase(backup);
	sqlite.exec(`
		UPDATE hosts SET status = 'degraded' WHERE id = 'nas';
		UPDATE kb_facts SET source = 'user', summary = 'Owner correction'
		WHERE slug = 'mirror-first';
	`);
	const added = { ...fact, slug: "new-note", summary: "New seed note" };
	const seed = JSON.stringify([fact, added]);
	writeFileSync(join(dir, "facts.json"), seed);

	vi.resetModules();
	const restarted = await import("./engine.server");
	const database = await import("#/db");
	onTestFinished(() => {
		database.sqlite.close();
	});
	const restored = await restarted.exportKnowledgeBase();
	const edited = { ...fact, source: "user", summary: "Owner correction" };
	expect(restored.facts).toMatchObject([edited, added]);
	expect(
		restored.inventory.hosts?.find((host) => host.id === nas.id),
	).toMatchObject({
		status: "degraded",
	});
	expect(read("facts.json")).toBe(seed);
	expect(read("compiled-context.md")).toContain(edited.summary);
	expect(read("compiled-context.md")).toContain(added.summary);
});

it("round-trips authenticated backups into a fresh database without credentials or duplicates", async () => {
	const source = await openKb();
	source.sqlite.exec(`
		INSERT INTO providers (id, kind, driver, name, base_url, config_json)
		VALUES ('dns', 'dns', 'example', 'DNS', 'https://dns.example.org', '{"token":"PRIVATE-DNS"}');
		INSERT INTO ai_settings (api_key_enc) VALUES ('PRIVATE-AI');
	`);
	await source.kb.importKnowledgeBase(backup);
	const response = await source.request("?format=export");
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	const data: unknown = await response.json();
	expect(data).toMatchObject(backup);
	expect(JSON.stringify(data)).not.toContain("PRIVATE-");
	expect(source.read("compiled-context.md")).not.toContain("PRIVATE-");

	const target = await openKb();
	for (let i = 0; i < 2; i++) {
		const restored = await target.request("", { action: "import", data });
		expect(restored.status).toBe(200);
		expect(await restored.json()).toMatchObject({ ok: true, ...counts });
	}
	expect(await target.kb.exportKnowledgeBase()).toEqual(data);
	expect(JSON.parse(target.read("inventory.json"))).toMatchObject(inventory);
	expect(JSON.parse(target.read("facts.json"))).toMatchObject([fact]);
	expect(target.read("compiled-context.md")).toContain(fact.summary);
	expect(
		target.sqlite
			.prepare("SELECT * FROM audit_log WHERE action = 'kb.import'")
			.all(),
	).toHaveLength(2);
});

it("updates a fact once by slug, refreshes both mirrors, and audits it without its body", async () => {
	const { kb, read, request, sqlite } = await openKb();
	await kb.importKnowledgeBase(backup);
	const edit = { ...fact, summary: "Mirror verified. Read only." };
	expect((await request("", edit)).status).toBe(201);
	expect(read("compiled-context.md")).toContain(edit.summary);
	expect(read("compiled-context.md")).not.toContain(fact.summary);
	expect(JSON.parse(read("facts.json"))).toMatchObject([
		{ ...edit, source: "user" },
	]);
	expect((await request("", { action: "resync" })).status).toBe(200);
	expect((await kb.getFullKnowledgeSnapshot()).facts).toMatchObject([edit]);
	const audit = sqlite.prepare("SELECT * FROM audit_log").all();
	expect(audit).toContainEqual(
		expect.objectContaining({ actor: "ui", action: "kb.record_fact" }),
	);
	expect(audit).toContainEqual(
		expect.objectContaining({ action: "kb.resync" }),
	);
	expect(JSON.stringify(audit)).not.toContain(fact.content);
});

it("lets members browse, keeps export, agent pack and writes admin-only and refuses cross-site writes", async () => {
	const { request, sqlite } = await openKb();
	const write = { action: "import", data: backup };
	for (const token of ["", "incorrect", mcpToken]) {
		expect((await request("", undefined, token)).status).toBe(401);
		expect((await request("", write, token)).status).toBe(401);
	}
	expect((await request("", undefined, "member")).status).toBe(200);
	expect((await request("?q=nas", undefined, "member")).status).toBe(200);
	const workspace = await request("?format=workspace", undefined, "member");
	expect(workspace.status).toBe(200);
	expect(workspace.headers.get("Content-Disposition")).toBeNull();
	expect(await workspace.json()).toMatchObject({ version: 1 });
	for (const query of ["?format=export", "?format=markdown"])
		expect((await request(query, undefined, "member")).status).toBe(403);
	for (const token of ["member", "banned"])
		expect((await request("", write, token)).status).toBe(403);
	for (const origin of [null, "https://evil.example.net"])
		expect((await request("", write, ownerToken, origin)).status).toBe(403);
	expect(sqlite.prepare("SELECT * FROM hosts").all()).toHaveLength(0);
	expect((await request("", write)).status).toBe(200);
});

it("maps every KB method, format and write to anonymous, member and admin", async () => {
	const { handleKbRequest, request, sqlite } = await openKb();
	const memberReads = [
		"",
		"?q=nas",
		"?scope=storage",
		"?format=json",
		"?format=workspace",
	];
	for (const query of [
		...memberReads,
		"?format=export",
		"?format=markdown",
		"?format=bogus",
	]) {
		expect((await request(query, undefined, "")).status).toBe(401);
		expect((await request(query, undefined, "banned")).status).toBe(403);
		expect((await request(query, undefined, "member")).status).toBe(
			memberReads.includes(query) ? 200 : 403,
		);
		expect((await request(query)).status).toBe(
			query === "?format=bogus" ? 400 : 200,
		);
	}
	const writes = [
		{ action: "import", data: backup },
		fact,
		{ action: "resync" },
	];
	for (const body of writes) {
		expect((await request("", body, "")).status).toBe(401);
		for (const token of ["member", "banned"])
			expect((await request("", body, token)).status).toBe(403);
	}
	expect(sqlite.prepare("SELECT * FROM hosts").all()).toHaveLength(0);
	expect(sqlite.prepare("SELECT * FROM kb_facts").all()).toHaveLength(0);
	expect((await request("", writes[0])).status).toBe(200);
	expect((await request("", { ...fact, slug: "admin-fact" })).status).toBe(201);
	expect((await request("", writes[2])).status).toBe(200);

	const call = (
		method: string,
		token: string,
		headers: Record<string, string> = {},
	) => {
		const init = sessionHeaders(token);
		for (const [key, value] of Object.entries(headers)) init.set(key, value);
		return handleKbRequest(
			new Request("https://hub.example.org/api/kb", { method, headers: init }),
		);
	};
	for (const method of ["PUT", "PATCH", "DELETE", "HEAD"]) {
		expect((await call(method, "")).status).toBe(401);
		expect((await call(method, "member")).status).toBe(403);
		expect((await call(method, ownerToken)).status).toBe(405);
	}
	// Machine credentials are refused even beside a valid admin session.
	for (const method of ["GET", "POST"])
		for (const header of [
			{ Authorization: `Bearer ${mcpToken}` },
			{ "x-api-key": "ak_synthetic_key" },
		] as Record<string, string>[])
			expect((await call(method, ownerToken, header)).status).toBe(401);
});

it("rejects malformed, oversized and invalid imports before modifying any state", async () => {
	const { kb, request, read } = await openKb();
	await kb.importKnowledgeBase(backup);
	const before = await kb.exportKnowledgeBase();
	const mirror = read("inventory.json");
	expect((await request("?scope=invalid&q=nas")).status).toBe(400);
	expect((await request("", "{")).status).toBe(400);
	expect((await request("", "x".repeat(4 * 1024 * 1024 + 1))).status).toBe(413);
	for (const change of [
		{ version: 2 },
		{ facts: [{ ...fact, hostId: "missing" }] },
		{ facts: [{ ...fact, content: "api_key=PRIVATE" }] },
		{ inventory: { ...inventory, hosts: [...inventory.hosts, nas] } },
		{ inventory: { ...inventory, services: [{ ...service, port: 65536 }] } },
		{
			inventory: { ...inventory, services: [{ ...service, url: "not a URL" }] },
		},
		{
			inventory: {
				...inventory,
				services: [{ ...service, probe: { options: { apiKey: "PRIVATE" } } }],
			},
		},
		{
			inventory: {
				...inventory,
				services: [{ ...service, url: "https://user:PRIVATE@example.org" }],
			},
		},
		{ inventory: { ...inventory, token: "PRIVATE" } },
	]) {
		const result = await request("", {
			action: "import",
			data: { ...backup, ...change },
		});
		expect(result.status).toBe(400);
		expect(await result.text()).not.toContain("PRIVATE");
	}
	expect(await kb.exportKnowledgeBase()).toEqual(before);
	expect(read("inventory.json")).toBe(mirror);
});

it("rolls back earlier rows and mirrors when SQLite or the filesystem rejects a write", async () => {
	const { dir, kb, read, request, sqlite } = await openKb();
	await kb.importKnowledgeBase(backup);
	const original = await kb.exportKnowledgeBase();
	const inventoryFile = read("inventory.json");
	const factsFile = read("facts.json");
	const change = {
		action: "import",
		data: {
			...backup,
			inventory: { ...inventory, domain: "edited.example.org" },
			facts: [{ ...fact, slug: "another" }],
		},
	};
	sqlite.exec(
		"CREATE TRIGGER reject_fact BEFORE INSERT ON kb_facts BEGIN SELECT RAISE(ABORT, 'PRIVATE'); END",
	);
	const failed = await request("", change);
	expect(failed.status).toBe(500);
	expect(await failed.text()).not.toContain("PRIVATE");
	expect(await kb.exportKnowledgeBase()).toEqual(original);
	sqlite.exec("DROP TRIGGER reject_fact");
	const path = join(dir, "compiled-context.md");
	rmSync(path);
	mkdirSync(path);
	expect((await request("", change)).status).toBe(500);
	expect(await kb.exportKnowledgeBase()).toEqual(original);
	expect(read("inventory.json")).toBe(inventoryFile);
	expect(read("facts.json")).toBe(factsFile);
});

it("restores every mirror when an approved action rolls back after its KB write returns", async () => {
	const { kb, read } = await openKb();
	await kb.importKnowledgeBase(backup);
	const { approveAction, proposeAction } = await import(
		"#/lib/actions/journal.server"
	);
	const mirrors = ["inventory.json", "facts.json", "compiled-context.md"];
	const before = mirrors.map(read);
	const original = await kb.exportKnowledgeBase();
	const added = {
		...fact,
		category: "caveat" as const,
		slug: "approved-note",
		summary: "Approved note",
	};
	const plan = (failAfterMerge: boolean): WritePlan => {
		const inner = kb.prepareKnowledgeFact({ ...added, actor: "ui" });
		return {
			action: "kb_record_fact",
			version: 1,
			actor: "ui",
			target: inner.target,
			input: added,
			current: inner.current,
			execute(verified) {
				inner.execute(verified);
				if (failAfterMerge) throw new Error("outer action failed");
			},
		};
	};
	const failed = proposeAction(plan(true));
	expect(() =>
		approveAction(failed.id, failed.planHash, () => plan(true)),
	).toThrow("Action could not be verified");
	expect(await kb.exportKnowledgeBase()).toEqual(original);
	expect(mirrors.map(read)).toEqual(before);

	const approved = proposeAction(plan(false));
	approveAction(approved.id, approved.planHash, () => plan(false));
	expect((await kb.exportKnowledgeBase()).facts).toContainEqual(
		expect.objectContaining({ slug: added.slug }),
	);
	expect(read("facts.json")).toContain(added.summary);
	expect(read("compiled-context.md")).toContain(added.summary);
});

it("never resurrects a rolled-back KB write from mirrors left by a crash", async () => {
	const { dir, kb, read } = await openKb();
	await kb.importKnowledgeBase(backup);
	const { approveAction, proposeAction } = await import(
		"#/lib/actions/journal.server"
	);
	const mirrors = ["inventory.json", "facts.json", "compiled-context.md"];
	const before = mirrors.map(read);
	const added = {
		...fact,
		category: "caveat" as const,
		slug: "crashed-note",
		summary: "Crashed note",
	};
	const plan = (): WritePlan => {
		const inner = kb.prepareKnowledgeFact({ ...added, actor: "ui" });
		return {
			action: "kb_record_fact",
			version: 1,
			actor: "ui",
			target: inner.target,
			input: added,
			current: inner.current,
			execute(verified) {
				inner.execute(verified);
				throw new Error("outer action failed");
			},
		};
	};
	const job = proposeAction(plan());
	expect(() => approveAction(job.id, job.planHash, plan)).toThrow();
	// A crash here, before any deferred work runs, leaves exactly these files on disk.
	const onDisk = readdirSync(dir)
		.filter((name) => !name.startsWith("test.db"))
		.map((name) => [name, read(name)] as const);
	expect(read("facts.json")).toContain(added.summary);
	await Promise.resolve();
	for (const [name, content] of onDisk) writeFileSync(join(dir, name), content);

	vi.resetModules();
	const database = await import("#/db");
	onTestFinished(() => {
		database.sqlite.close();
	});
	const restarted = await import("./engine.server");
	await restarted.ensureKnowledgeBaseLoaded();
	expect((await restarted.exportKnowledgeBase()).facts).not.toContainEqual(
		expect.objectContaining({ slug: added.slug }),
	);
	expect(mirrors.map(read)).toEqual(before);
	expect(readdirSync(dir).filter((name) => name.includes("journal"))).toEqual(
		[],
	);
});

it("refuses a crafted or malformed mirror journal without writing anywhere", async () => {
	const { dir, kb } = await openKb();
	const kbDir = join(dir, "kb");
	vi.stubEnv("ANCHARR_KB_DIR", kbDir);
	await kb.importKnowledgeBase(backup);
	const listing = (path: string) =>
		readdirSync(path)
			.sort()
			.map((name) => [
				name,
				name.startsWith("test.db") || name === "kb"
					? null
					: readFileSync(join(path, name), "utf8"),
			]);
	const outside = listing(dir);
	const inside = listing(kbDir);
	const journal = join(kbDir, `.mirror-journal-${"0".repeat(8)}.json`);
	for (const body of [
		{ seq: 1, files: { "..": "PWNED" } },
		{ seq: 1, files: { "../escape.txt": "PWNED" } },
		{ seq: 1, files: { "../facts.json": "PWNED" } },
		{ seq: 1, files: { "test.db": null } },
		{ seq: 1, files: { "facts.json": 5 } },
		{ seq: -1, files: {} },
		{ seq: 1.5, files: {} },
		{ seq: "1", files: {} },
		{ seq: 1, files: ["facts.json"] },
		{ seq: 1 },
		null,
		"{",
	]) {
		writeFileSync(
			journal,
			typeof body === "string" ? body : JSON.stringify(body),
		);
		await expect(kb.ensureKnowledgeBaseLoaded(true)).rejects.toBeInstanceOf(
			kb.KnowledgeValidationError,
		);
		expect(listing(dir)).toEqual(outside);
		rmSync(journal);
		expect(listing(kbDir)).toEqual(inside);
	}
});

it("rejects a link type that collides with a recorded one after slugging", async () => {
	const { kb, read } = await openKb();
	const withLink = (type: string) => ({
		...backup,
		inventory: {
			...inventory,
			links: [{ from: "gateway", to: nas.id, label: "Core", type }],
		},
	});
	await kb.importKnowledgeBase(withLink("uplink/core"));
	const mirrors = ["inventory.json", "facts.json", "compiled-context.md"];
	const before = mirrors.map(read);
	const original = await kb.exportKnowledgeBase();
	expect(original.inventory.links).toContainEqual(
		expect.objectContaining({ type: "uplink/core" }),
	);
	await expect(
		kb.importKnowledgeBase(withLink("uplink core")),
	).rejects.toBeInstanceOf(kb.KnowledgeValidationError);
	expect(await kb.exportKnowledgeBase()).toEqual(original);
	expect(mirrors.map(read)).toEqual(before);
});

it("stores no invented subnet or gateway for a fresh KB and keeps owner-supplied ones", async () => {
	const fresh = await openKb();
	writeFileSync(
		join(fresh.dir, "inventory.json"),
		JSON.stringify({ domain: "example.org", hosts: [] }),
	);
	await fresh.kb.ensureKnowledgeBaseLoaded(true);
	const empty = await fresh.kb.exportKnowledgeBase();
	expect(empty.inventory.network?.subnet).toBeUndefined();
	expect(empty.inventory.network?.gateway?.ip).toBeUndefined();
	expect(JSON.stringify(empty)).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);

	const owned = await openKb();
	writeFileSync(join(owned.dir, "inventory.json"), JSON.stringify(inventory));
	await owned.kb.ensureKnowledgeBaseLoaded(true);
	expect(
		(await owned.kb.exportKnowledgeBase()).inventory.network,
	).toMatchObject(inventory.network);
});

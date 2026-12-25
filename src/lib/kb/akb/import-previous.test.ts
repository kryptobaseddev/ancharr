import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { editKnowledge, seedAccounts, stubAuth } from "#/lib/test-auth";

const tables = [
	"hosts",
	"kb_drives",
	"kb_facts",
	"kb_links",
	"kb_networks",
	"kb_volumes",
	"services",
];

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function home() {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "ancharr-import-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	const data = path.join(dir, "data");
	const kbDir = path.join(dir, "kb");
	const dbPath = path.join(data, "ancharr.db");
	fs.mkdirSync(data);
	fs.mkdirSync(kbDir);
	vi.stubEnv("DATABASE_URL", dbPath);
	vi.stubEnv("ANCHARR_KB_DIR", kbDir);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	return {
		data,
		kbDir,
		dbPath,
		file: path.join(data, "akb-primary.db"),
		/** What the upgrade script would read about a failure. */
		noted: () => {
			const note = path.join(data, "ancharr-knowledge-failure");
			return fs.existsSync(note) ? fs.readFileSync(note, "utf8") : undefined;
		},
		/** Finished backups with this prefix. */
		backups: (prefix = "") => {
			const root = path.join(data, "knowledge-backups");
			return fs.existsSync(root)
				? fs
						.readdirSync(root)
						.filter((name) => name.startsWith(prefix))
						.map((name) => path.join(root, name))
				: [];
		},
		put: (name: string, value: unknown) =>
			fs.writeFileSync(
				path.join(kbDir, name),
				typeof value === "string" ? value : JSON.stringify(value),
			),
	};
}

/** The database release 0.3.1 leaves behind, made by its own statements. */
function previousDatabase(dbPath: string, rows = true) {
	const db = new Database(dbPath);
	db.pragma("journal_mode=WAL");
	db.exec(
		fs.readFileSync("src/lib/kb/akb/fixtures/previous-tables.sql", "utf8"),
	);
	if (rows)
		db.exec(`
			INSERT INTO kb_networks(id,owner,domain,subnet,gateway_ip,primary_dns,port_forwards_json)
				VALUES('primary','Office','example.org','192.0.2.0/24','192.0.2.1','192.0.2.2','[{"external":443,"target":"nas:443","service":"https"}]');
			INSERT INTO hosts(id,name,role,ip,alias_ips_json,ssh_command,status,hardware_json)
				VALUES('nas','Storage','NAS','192.0.2.3','["192.0.2.4"]','ssh nas','degraded','{"slots":[8,16]}'),
				('router','Router','Gateway','192.0.2.1','[]',NULL,'online','{}');
			INSERT INTO kb_volumes(id,host_id,name,raid,state) VALUES('nas:data','nas','Data','RAID 5','degraded');
			INSERT INTO kb_drives(id,host_id,bay,serial,status) VALUES('nas:04','nas','04','BAY04','removed');
			INSERT INTO services(id,name,category,host_id,ip,port,url,probe_json)
				VALUES('media','Media','Media','nas','192.0.2.3',8080,'https://media.example.org','{"type":"http"}');
			INSERT INTO kb_links(id,from_host_id,to_host_id,label) VALUES('router->nas:network','router','nas','LAN');
			INSERT INTO kb_facts(id,slug,category,title,summary,content,tags_json,source,host_id)
				VALUES('fact-backup','backup','runbook','Backup','Nightly','Check the disks.','["b","a"]','user','nas');
		`);
	db.close();
}

const imported = {
	version: 1,
	inventory: {
		owner: "Office",
		domain: "example.org",
		network: {
			subnet: "192.0.2.0/24",
			gateway: {
				ip: "192.0.2.1",
				portForwards: [{ external: 443, target: "nas:443", service: "https" }],
			},
			dns: { primary: "192.0.2.2" },
		},
		hosts: [
			{
				id: "nas",
				aliasIps: ["192.0.2.4"],
				ssh: "ssh nas",
				status: "degraded",
				hardware: { slots: [8, 16] },
				volumes: [{ name: "Data", raid: "RAID 5", state: "degraded" }],
				drives: [{ bay: "04", serial: "BAY04", status: "removed" }],
			},
			{ id: "router", volumes: [], drives: [] },
		],
		services: [{ id: "media", host: "nas", probe: { type: "http" } }],
		links: [{ from: "router", to: "nas", label: "LAN", type: "network" }],
	},
	facts: [{ slug: "backup", tags: ["b", "a"], source: "user", hostId: "nas" }],
};

async function start() {
	vi.resetModules();
	stubAuth();
	const { sqlite } = await import("#/db");
	seedAccounts(sqlite);
	const kb = await import("../engine.server");
	const runtime = await import("./runtime.server");
	async function stop() {
		await runtime.closePrimary();
		if (sqlite.open) sqlite.close();
	}
	onTestFinished(stop);
	const notices = await import("./notices.server");
	return {
		kb,
		runtime,
		sqlite,
		stop,
		notices: () => notices.listNotices(sqlite),
		noticeFile: (id: number) =>
			JSON.parse(notices.noticeFile(sqlite, id) ?? "null"),
		tables: () =>
			sqlite
				.prepare<[], string>(
					"SELECT name FROM sqlite_schema WHERE type='table' AND (name LIKE 'kb_%' OR name IN ('hosts','services')) ORDER BY name",
				)
				.pluck()
				.all(),
		audit: (action = "kb.import_previous") =>
			sqlite
				.prepare("SELECT detail FROM audit_log WHERE action=?")
				.pluck()
				.all(action),
	};
}

/** Stop the last transaction just before it would remove the old tables. */
function refuseDrop(sqlite: Database.Database) {
	const exec = sqlite.exec.bind(sqlite);
	return vi.spyOn(sqlite, "exec").mockImplementation((sql) => {
		if (sql.startsWith("DROP TABLE")) throw new Error("Stopped");
		return exec(sql);
	});
}

function contents(dir: string) {
	return fs
		.readdirSync(dir)
		.sort()
		.map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]);
}

it("imports every table once, keeps a readable backup and removes the old tables", async () => {
	const { data, dbPath, backups, file } = home();
	previousDatabase(dbPath);
	fs.writeFileSync(path.join(data, "akb.db"), "disposable copy");
	const first = await start();
	const archive = await first.kb.exportKnowledgeBase();
	expect(archive).toMatchObject(imported);
	expect(first.tables()).toEqual([]);
	expect(first.audit()).toEqual([expect.stringContaining("before-akb")]);
	expect(fs.readdirSync(data).filter((n) => /^(akb|\.)/.test(n))).toEqual(
		expect.arrayContaining(["akb-primary.db"]),
	);
	expect(fs.existsSync(path.join(data, "akb.db"))).toBe(false);
	const [backup] = backups("before-akb-");
	expect(first.audit()[0]).toContain(path.basename(backup));
	expect(first.notices()).toMatchObject([
		{
			kind: "imported",
			count: 6,
			detail: [],
			backup: `knowledge-backups/${path.basename(backup)}`,
			file: false,
		},
	]);
	expect(fs.statSync(backup).mode & 0o077).toBe(0);
	expect(fs.readdirSync(backup)).toEqual(["ancharr.db"]);
	expect(fs.readdirSync(backups("previous-copy-")[0])).toEqual(["akb.db"]);
	const copy = new Database(path.join(backup, "ancharr.db"));
	try {
		expect(copy.prepare("SELECT slug FROM kb_facts").pluck().all()).toEqual([
			"backup",
		]);
	} finally {
		copy.close();
	}
	await editKnowledge({ inventory: { owner: "Home" } });
	await first.stop();
	const again = await start();
	expect((await again.kb.exportKnowledgeBase()).inventory.owner).toBe("Home");
	expect(again.audit()).toHaveLength(1);
	expect(fs.existsSync(file)).toBe(true);
});

it("adds file records the database never loaded, and ignores an uncommitted file write", async () => {
	const { dbPath, kbDir, put, backups } = home();
	previousDatabase(dbPath);
	put("inventory.json", {
		domain: "ignored.example.org",
		hosts: [
			{
				id: "nas",
				name: "Edited by hand",
				role: "NAS",
				ip: "192.0.2.3",
				volumes: [{ name: "data" }, { name: "Spare" }],
			},
			{ id: "ap", name: "Access point", role: "Wi-Fi", ip: "192.0.2.5" },
		],
		services: [],
		links: [{ from: "ap", to: "router", label: "Uplink" }],
	});
	const note = {
		slug: "zones",
		category: "network",
		title: "Zones",
		summary: "One zone",
		content: "Keep it simple.",
	};
	put("facts.json", [note, { ...note, slug: "never-committed" }]);
	put(".mirror-journal-1.json", {
		seq: 1,
		files: { "facts.json": JSON.stringify([note]) },
	});
	put("notes.md", "mine");
	const before = contents(kbDir);
	const { kb } = await start();
	const { inventory, facts } = await kb.exportKnowledgeBase();
	expect(inventory.domain).toBe("example.org");
	expect(inventory.hosts?.map((h) => [h.id, h.name])).toEqual([
		["nas", "Storage"],
		["router", "Router"],
		["ap", "Access point"],
	]);
	expect(inventory.hosts?.[0].volumes?.map((v) => v.name)).toEqual([
		"Data",
		"Spare",
	]);
	expect(inventory.links).toHaveLength(2);
	expect(facts.map((f) => f.slug)).toEqual(["backup", "zones"]);
	expect(contents(kbDir)).toEqual(before);
	expect(fs.readdirSync(backups("before-akb-")[0]).sort()).toEqual([
		".mirror-journal-1.json",
		"ancharr.db",
		"facts.json",
		"inventory.json",
	]);
});

it("starts a new installation empty or from its seed file, with nothing to back up", async () => {
	const fresh = home();
	const app = await start();
	expect(await app.kb.exportKnowledgeBase()).toEqual({
		version: 1,
		inventory: { hosts: [], services: [], links: [] },
		facts: [],
	});
	expect(fs.existsSync(path.join(fresh.data, "knowledge-backups"))).toBe(false);
	expect(app.audit()).toEqual([]);
	await app.stop();
	const seeded = home();
	seeded.put("inventory.example.json", { owner: "Example" });
	expect((await (await start()).kb.exportKnowledgeBase()).inventory.owner).toBe(
		"Example",
	);
});

it.each([
	[
		"files",
		"The file facts.json in the knowledge folder could not be read",
		"files\nfacts.json\n",
	],
	["space", "free disk space", "space\n"],
	["link", "could not be imported and verified", "unknown\n"],
	["commit", "could not be imported and verified", "unknown\n"],
])("leaves the old records untouched when %s fails, refuses writes, and imports on retry", async (fault, reason, note) => {
	const { dbPath, kbDir, put, data, noted } = home();
	previousDatabase(dbPath);
	if (fault === "files") put("facts.json", "{broken");
	if (fault === "space")
		vi.spyOn(fs, "statfsSync").mockReturnValue({
			bavail: 10,
			bsize: 4096,
		} as fs.StatsFs);
	if (fault === "link")
		vi.spyOn(fs, "linkSync").mockImplementation(() => {
			throw new Error("No hard links");
		});
	const { kb, runtime, sqlite, tables: present } = await start();
	if (fault === "commit") refuseDrop(sqlite);
	const rows = () => sqlite.prepare("SELECT * FROM kb_facts").all();
	const before = rows();
	for (let i = 0; i < 2; i++)
		await expect(kb.exportKnowledgeBase()).rejects.toMatchObject({
			status: 503,
			message: expect.not.stringContaining(reason),
			detail: expect.stringContaining(reason),
		});
	await expect(
		editKnowledge({ inventory: { owner: "New" } }),
	).rejects.toMatchObject({ status: 503 });
	expect(() => kb.readKnowledgeSnapshotFromDb()).toThrow(
		expect.objectContaining({ detail: expect.stringContaining(reason) }),
	);
	expect(noted()).toBe(note);
	expect(present()).toEqual(tables);
	expect(rows()).toEqual(before);
	// Everything else in the database still works.
	const { auditAction } = await import("#/lib/actions/journal.server");
	auditAction("ui", "test", "ok");

	vi.restoreAllMocks();
	if (fault === "files") fs.rmSync(path.join(kbDir, "facts.json"));
	await runtime.retryPrimary();
	expect(await kb.exportKnowledgeBase()).toMatchObject(imported);
	expect(noted()).toBeUndefined();
	expect(present()).toEqual([]);
	expect(fs.readdirSync(data).filter((n) => n.startsWith("."))).toEqual([]);
});

it.each([
	"building",
	"backup",
	"commit",
])("finishes on the next start after a process died during %s", async (point) => {
	const { dbPath, data, file, backups } = home();
	previousDatabase(dbPath);
	if (point === "building") {
		fs.mkdirSync(path.join(data, ".ancharr-akb-dead"));
		fs.writeFileSync(
			path.join(data, ".ancharr-akb-dead", "candidate.db"),
			"half",
		);
	}
	if (point === "backup") {
		const dead = path.join(data, "knowledge-backups", "before-akb-x.partial");
		fs.mkdirSync(dead, { recursive: true });
		fs.writeFileSync(path.join(dead, "ancharr.db"), "half");
	}
	if (point === "commit") {
		// A verified file that its database never got to pin.
		const { sqlite, kb, stop } = await start();
		refuseDrop(sqlite);
		await expect(kb.exportKnowledgeBase()).rejects.toThrow();
		expect(fs.existsSync(file)).toBe(true);
		await stop();
	}
	const next = await start();
	expect(await next.kb.exportKnowledgeBase()).toMatchObject(imported);
	expect(next.tables()).toEqual([]);
	expect(backups()).toEqual(backups("before-akb-"));
	expect(backups()).toHaveLength(1);
	expect(fs.readdirSync(data).filter((n) => n.startsWith("."))).toEqual([]);
});

it("imports today's records when they changed after an import died, and keeps the unused file", async () => {
	const { dbPath, kbDir, put, backups } = home();
	previousDatabase(dbPath);
	const { sqlite, kb, stop } = await start();
	refuseDrop(sqlite);
	await expect(kb.exportKnowledgeBase()).rejects.toThrow();
	await stop();
	put("inventory.json", {
		hosts: [{ id: "ap", name: "AP", role: "Wi-Fi", ip: "192.0.2.5" }],
	});
	const next = await start();
	expect((await next.kb.exportKnowledgeBase()).inventory.hosts).toHaveLength(3);
	expect(backups("before-akb-")).toHaveLength(2);
	const [kept] = backups("set-aside-").map((name) => path.basename(name));
	expect(next.audit("kb.set_aside")).toEqual([expect.stringContaining(kept)]);
	expect(next.notices()).toMatchObject([
		{ kind: "set-aside", detail: [`knowledge-backups/${kept}`], file: false },
		{ kind: "imported", count: 7 },
	]);
	expect(fs.existsSync(kbDir)).toBe(true);
});

it.each([
	"older",
	"new",
])("refuses a used knowledge file beside an %s database, and never replaces or empties it", async (kind) => {
	const { dbPath, file } = home();
	const used = await start();
	await editKnowledge({ inventory: { owner: "Precious" } });
	await used.stop();
	const bytes = fs.readFileSync(file);
	for (const suffix of ["", "-wal", "-shm"])
		fs.rmSync(dbPath + suffix, { force: true });
	if (kind === "older") previousDatabase(dbPath);
	const { kb, tables: present } = await start();
	await expect(kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringMatching(/same backup.*move akb-primary\.db/),
	});
	expect(fs.readFileSync(file)).toEqual(bytes);
	expect(present()).toEqual(kind === "older" ? tables : []);
});

it("shares one queue, one refusal and one retry between the two copies the server build holds", async () => {
	const { dbPath, kbDir, put } = home();
	previousDatabase(dbPath);
	put("facts.json", "{broken");
	const plugin = await start();
	const routes = await start();
	await expect(plugin.kb.exportKnowledgeBase()).rejects.toThrow("could not be");
	fs.rmSync(path.join(kbDir, "facts.json"));
	await expect(routes.kb.exportKnowledgeBase()).rejects.toThrow("could not be");
	await routes.runtime.retryPrimary();
	expect(await plugin.kb.exportKnowledgeBase()).toMatchObject(imported);
	// A write in one copy waits for the other's whole read, compare and submit cycle.
	const order: string[] = [];
	const first = plugin.runtime.withPrimary(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
		order.push("plugin");
	});
	const second = editKnowledge({ inventory: { owner: "Home" } }).then(() =>
		order.push("routes"),
	);
	await Promise.all([first, second]);
	expect(order).toEqual(["plugin", "routes"]);
	// A read that waits for nothing sees it in the other copy too.
	expect(plugin.runtime.primaryArchive().inventory.owner).toBe("Home");
	expect((await plugin.kb.exportKnowledgeBase()).inventory.owner).toBe("Home");
});

it("names the backup when a row holds something knowledge has no place for", async () => {
	const { dbPath } = home();
	previousDatabase(dbPath);
	const db = new Database(dbPath);
	db.exec("UPDATE hosts SET metadata_json='{\"rack\":1}' WHERE id='nas'");
	db.close();
	const app = await start();
	await app.kb.exportKnowledgeBase();
	const [entry] = app.audit();
	expect(entry).toContain("host:nas");
	expect(entry).toContain("knowledge-backups/before-akb-");
	expect(entry).not.toContain("rack");
	// So the notice cannot say that nothing was left out.
	expect(app.notices()).toMatchObject([
		{
			kind: "imported",
			detail: [
				"Extra details of 1 record had no place in the new knowledge base. They are only in the backup.",
			],
		},
	]);
});

it("drops tables an older release created again when they hold only what was imported", async () => {
	const { dbPath, backups } = home();
	previousDatabase(dbPath);
	const first = await start();
	const archive = await first.kb.exportKnowledgeBase();
	await first.stop();
	previousDatabase(dbPath);
	const next = await start();
	expect(await next.kb.exportKnowledgeBase()).toEqual(archive);
	expect(next.tables()).toEqual([]);
	expect(next.notices()).toMatchObject([{ kind: "imported" }]);
	// Its own copy goes too: nothing names it and the knowledge base has every row.
	expect(backups("before-table-removal-")).toEqual([]);
	expect(backups()).toHaveLength(1);
	expect(next.audit("kb.older_release")).toEqual([]);
});

it("never names a backup that would take newer settings back with it", async () => {
	const { dbPath, backups } = home();
	previousDatabase(dbPath);
	const change = (sql: string) => {
		const db = new Database(dbPath);
		db.exec(sql);
		db.close();
	};
	/** The setting each copy holds, oldest first. */
	const held = (prefix: string) =>
		backups(prefix)
			.map((dir) => {
				const copy = new Database(path.join(dir, "ancharr.db"), {
					readonly: true,
				});
				try {
					return copy
						.prepare("SELECT group_concat(name) FROM setting")
						.pluck()
						.get();
				} finally {
					copy.close();
				}
			})
			.sort();
	change(
		"CREATE TABLE setting(name TEXT); INSERT INTO setting VALUES('first')",
	);
	// An import that failed long ago left a copy nothing refers to.
	const failed = await start();
	refuseDrop(failed.sqlite);
	await expect(failed.kb.exportKnowledgeBase()).rejects.toThrow();
	await failed.stop();
	vi.restoreAllMocks();
	const old = new Date(Date.now() - 86_400_000);
	fs.utimesSync(backups("before-akb-")[0], old, old);
	change("INSERT INTO setting VALUES('second')");
	const first = await start();
	await first.kb.exportKnowledgeBase();
	expect(held("before-akb-")).toEqual(["first", "first,second"]);
	const [named] = first.audit() as string[];
	const newest = backups("before-akb-").find((dir) =>
		named.includes(path.basename(dir)),
	);
	expect(newest && fs.readdirSync(newest)).toEqual(["ancharr.db"]);
	await first.stop();
	// The same older-release edit twice, with a setting changed in between.
	for (const name of ["third", "fourth"]) {
		change("DROP TABLE IF EXISTS hosts");
		previousDatabase(dbPath);
		change(
			`UPDATE hosts SET name='Edited' WHERE id='nas'; INSERT INTO setting VALUES('${name}')`,
		);
		const next = await start();
		await next.kb.exportKnowledgeBase();
		await next.stop();
	}
	expect(held("before-table-removal-")).toEqual([
		"first,second,third",
		"first,second,third,fourth",
	]);
});

it("saves what an older release recorded after the import, every time, for the owner to review", async () => {
	const { dbPath, backups } = home();
	previousDatabase(dbPath);
	const first = await start();
	await editKnowledge({ inventory: { owner: "Edited since" } });
	const archive = await first.kb.exportKnowledgeBase();
	await first.stop();
	const before = new Map(
		backups().map((dir) => [
			dir,
			fs.readFileSync(path.join(dir, "ancharr.db")),
		]),
	);
	for (const [round, name] of ["Renamed", "Renamed again"].entries()) {
		previousDatabase(dbPath);
		const older = new Database(dbPath);
		older.prepare("UPDATE hosts SET name=? WHERE id='nas'").run(name);
		older.exec(
			"INSERT INTO kb_facts(id,slug,category,title,summary,content) VALUES('fact-new','new','caveat','New','Only here','Written by the older release.')",
		);
		older.close();
		const next = await start();
		// Nothing is added behind the owner's back, and the newer edit is not replaced.
		expect(await next.kb.exportKnowledgeBase()).toEqual(archive);
		expect(next.tables()).toEqual([]);
		const [clean, ...notices] = next.notices();
		expect(clean.kind).toBe("imported");
		expect(notices).toHaveLength(round + 1);
		expect(notices[round]).toMatchObject({
			kind: "older-release",
			count: 2,
			detail: ["host:nas", "fact:new"],
			file: true,
		});
		const changes = next.noticeFile(notices[round].id);
		expect(changes.inventory.owner).toBeUndefined();
		expect(changes.inventory.hosts).toMatchObject([{ id: "nas", name }]);
		expect(changes.facts).toMatchObject([{ slug: "new" }]);
		expect(next.audit("kb.older_release")).toHaveLength(round + 1);
		// The owner's review is the ordinary import.
		if (round) {
			await editKnowledge(changes);
			const { inventory, facts } = await next.kb.exportKnowledgeBase();
			expect(inventory.owner).toBe("Edited since");
			expect(inventory.hosts?.[0].name).toBe(name);
			expect(facts).toHaveLength(2);
		}
		await next.stop();
	}
	expect(backups("before-table-removal-")).toHaveLength(2);
	for (const [dir, bytes] of before)
		expect(fs.readFileSync(path.join(dir, "ancharr.db"))).toEqual(bytes);
});

it("keeps an older release's records when the knowledge file cannot be used", async () => {
	const { dbPath, file, noted } = home();
	previousDatabase(dbPath);
	const first = await start();
	await first.kb.exportKnowledgeBase();
	await first.stop();
	previousDatabase(dbPath);
	fs.rmSync(file);
	const next = await start();
	await expect(next.kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringMatching(/file is missing\..*knowledge-backups/),
	});
	expect(noted()).toBe("missing\n");
	expect(next.tables()).toEqual(tables);
	fs.writeFileSync(file, "not a database");
	await expect(next.kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringContaining("is damaged"),
	});
	expect(noted()).toBe("damaged\n");
});

it("calls part of a knowledge file without the file itself a mismatch", async () => {
	const { dbPath, file, noted } = home();
	previousDatabase(dbPath);
	fs.writeFileSync(`${file}-wal`, "left behind");
	const app = await start();
	await expect(app.kb.exportKnowledgeBase()).rejects.toThrow();
	expect(noted()).toBe("mismatch\n");
});

it.each([
	["EACCES", "unknown\n"],
	["EIO", "unknown\n"],
	["ENOSPC", "space\n"],
])("never calls a knowledge file damaged or foreign because of %s", async (code, note) => {
	const { dbPath, file, noted } = home();
	previousDatabase(dbPath);
	const first = await start();
	refuseDrop(first.sqlite);
	await expect(first.kb.exportKnowledgeBase()).rejects.toThrow();
	const look = fs.lstatSync;
	const pinned = path.join(
		fs.realpathSync(path.dirname(file)),
		"akb-primary.db",
	);
	async function refused(app: Awaited<ReturnType<typeof start>>) {
		const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((
			...args: Parameters<typeof fs.lstatSync>
		) => {
			if (args[0] === pinned)
				throw Object.assign(new Error("refused"), { code });
			return look(...args);
		}) as typeof fs.lstatSync);
		await expect(app.kb.exportKnowledgeBase()).rejects.toMatchObject({
			detail: expect.not.stringMatching(/damaged|same backup|does not belong/),
		});
		expect(noted()).toBe(note);
		spy.mockRestore();
	}
	await first.stop();
	// A file no database has pinned yet, then the pinned one.
	const second = await start();
	await refused(second);
	await second.stop();
	const third = await start();
	await third.kb.exportKnowledgeBase();
	await third.stop();
	await refused(await start());
});

it("forgets the reason of an earlier start before it opens the folder", async () => {
	const { dbPath, data, noted } = home();
	previousDatabase(dbPath);
	fs.writeFileSync(path.join(data, "ancharr-knowledge-failure"), "space\n");
	const holder = new Database(path.join(data, "ancharr-knowledge.lock"));
	holder.exec("BEGIN EXCLUSIVE");
	const begun = Date.now();
	let calls = 0;
	const app = await start();
	vi.spyOn(Date, "now").mockImplementation(() => begun + calls++ * 20_000);
	await expect(app.kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringContaining("Another Ancharr"),
	});
	expect(noted()).toBeUndefined();
	holder.close();
});

it.each([
	"damaged",
	"dependent-only",
	"extra network only",
	"mixed",
	"blank primary network",
	"returning older release",
	"returning older release with only a volume",
])("preserves every old row and explains omissions after reopening a %s database", async (kind) => {
	const { dbPath, backups, put } = home();
	const volumeOnly = kind === "returning older release with only a volume";
	const returning = volumeOnly || kind === "returning older release";
	const blank = kind === "blank primary network";
	const hasOrphans = returning || kind === "dependent-only" || kind === "mixed";
	if (returning) {
		const current = await start();
		await current.kb.exportKnowledgeBase();
		await current.stop();
	}
	previousDatabase(dbPath, false);
	const db = new Database(dbPath);
	if (kind === "extra network only")
		db.exec("INSERT INTO kb_networks(id,owner) VALUES('other','Extra')");
	if (kind === "mixed" || kind === "damaged" || blank)
		db.exec(`
			INSERT INTO hosts(id,name,role,ip) VALUES('bad','Storage','NAS','broken');
		`);
	if (blank) db.exec("INSERT INTO kb_networks DEFAULT VALUES");
	if (hasOrphans) {
		// Simulate a damaged database whose parent row is gone.
		db.pragma("foreign_keys=OFF");
		db.exec(`
			INSERT INTO kb_volumes(id,host_id,name) VALUES('nas:data','nas','Data');
		`);
		if (!volumeOnly)
			db.exec(`
				INSERT INTO kb_drives(id,host_id,bay,serial) VALUES('nas:04','nas','04','BAY04');
			`);
	}
	if (kind === "mixed") {
		// A file-only device with the same ID is not proof of ownership.
		put("inventory.json", {
			hosts: [
				{
					id: "nas",
					name: "Other",
					role: "Server",
					ip: "192.0.2.7",
					drives: [],
					volumes: [],
				},
			],
		});
		db.exec(`
			INSERT INTO kb_volumes(id,host_id,name) VALUES('bad:pool','bad','Pool');
			INSERT INTO kb_drives(id,host_id,bay,serial) VALUES('bad:01','bad','01','BAY01');
			INSERT INTO hosts(id,name,role,ip) VALUES('ap','Access point','Wi-Fi','192.0.2.5');
		`);
	}
	const rows = (source: Database.Database) =>
		Object.fromEntries(
			tables.map((t) => [
				t,
				source.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all(),
			]),
		);
	const originals = rows(db);
	db.close();

	const first = await start();
	const archive = await first.kb.exportKnowledgeBase();
	expect(archive.inventory.hosts).toMatchObject(
		kind === "mixed"
			? [
					{ id: "ap", drives: [], volumes: [] },
					{ id: "nas", name: "Other", drives: [], volumes: [] },
				]
			: [],
	);
	const notices = first.notices();
	await first.stop();
	const next = await start();
	expect(await next.kb.exportKnowledgeBase()).toEqual(archive);
	expect(next.tables()).toEqual([]);
	const [backup, ...others] = backups(
		returning ? "before-table-removal-" : "before-akb-",
	);
	expect(others).toEqual([]);
	expect(
		next.audit(returning ? "kb.older_release" : "kb.import_previous"),
	).toEqual([expect.stringContaining(path.basename(backup))]);
	const copy = new Database(path.join(backup, "ancharr.db"), {
		readonly: true,
		fileMustExist: true,
	});
	try {
		expect(rows(copy)).toEqual(originals);
	} finally {
		copy.close();
	}

	const orphans = `The device “nas” was not in the old database. ${
		volumeOnly
			? "1 record that belongs to it was left out: volume “Data”"
			: "2 records that belong to it were left out: volume “Data” and drive “04”"
	}.`;
	const words: Record<string, string> = {
		"network:other":
			"Network “Extra”: only the primary network can be imported.",
		"host:bad": "Device “Storage”: its address is not valid.",
	};
	const omitted = [];
	if (kind === "extra network only")
		omitted.push({
			ref: "network:other",
			reason: "only the primary network can be imported",
			record: originals.kb_networks[0],
		});
	if (hasOrphans) {
		const reason = "its device (host:nas) was not in the old database";
		omitted.push({
			ref: "volume:nas:data",
			reason,
			record: originals.kb_volumes[0],
		});
		if (!volumeOnly)
			omitted.push({
				ref: "drive:nas:04",
				reason,
				record: originals.kb_drives[0],
			});
	}
	if (kind === "mixed" || kind === "damaged" || blank)
		omitted.push({
			ref: "host:bad",
			reason: "not valid: ip",
			record: {
				ip: "broken",
				drives: kind === "mixed" ? [{ serial: "BAY01" }] : [],
				volumes: kind === "mixed" ? [{ name: "Pool" }] : [],
			},
		});
	expect(next.notices()).toEqual(notices);
	expect(notices).toMatchObject([
		{
			kind: "not-imported",
			count: omitted.length,
			detail: [
				...(hasOrphans ? [orphans] : []),
				...omitted.flatMap(({ ref }) => words[ref] ?? []),
			],
			file: true,
		},
	]);
	const [notice] = notices;
	const location = `knowledge-backups/${path.basename(backup)}`;
	expect(notice.backup).toBe(location);
	expect(notice.emptyImportBackup).toBe(
		kind === "mixed" || blank ? undefined : location,
	);
	expect(next.noticeFile(notice.id)).toMatchObject({ records: omitted });
	expect(next.audit("kb.not_imported")).toEqual([
		expect.stringContaining("could not be imported"),
	]);

	const { dismissNotice } = await import("./notices.server");
	expect(dismissNotice(next.sqlite, notice.id)).toBe(true);
	expect(next.notices()).toEqual([]);
	expect(next.noticeFile(notice.id)).toMatchObject({ records: omitted });
	expect(fs.existsSync(path.join(backup, "ancharr.db"))).toBe(true);
});

it("says nothing about an import to a new hub that only has files of its own", async () => {
	const { put } = home();
	put("inventory.json", { owner: "New" });
	const app = await start();
	expect((await app.kb.exportKnowledgeBase()).inventory.owner).toBe("New");
	expect(app.notices()).toEqual([]);
});

it("names the journal when the text it kept is what cannot be read", async () => {
	const { put } = home();
	const journal = ".mirror-journal-0b.json";
	put("facts.json", []);
	put(journal, { seq: 1, files: { "facts.json": "{broken" } });
	await expect((await start()).kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringContaining(
			`The file ${journal} in the knowledge folder`,
		),
	});
});

it("keeps an older notice's first reason separate from the backup location", async () => {
	home();
	const app = await start();
	const { recordKnowledgeEvent } = await import("./notices.server");
	const detail = ["knowledge-backups/before-akb-example"];
	recordKnowledgeEvent(app.sqlite, {
		action: "kb.not_imported",
		detail: "Old import",
		notice: { kind: "not-imported", count: 1, detail },
	});
	const [notice] = app.notices();
	expect(notice.detail).toEqual(detail);
	expect(notice.backup).toBeUndefined();
});

it("imports every valid record and keeps the others, with what depends on them, as a file", async () => {
	const { dbPath, put, backups } = home();
	previousDatabase(dbPath);
	const db = new Database(dbPath);
	db.exec(`
		UPDATE services SET port=0;
		INSERT INTO hosts(id,name,role,ip,hardware_json) VALUES('odd','Odd','Server','not an address','{broken');
		INSERT INTO kb_links(id,from_host_id,to_host_id,label) VALUES('odd','odd','nas','Cable');
		INSERT INTO kb_facts(id,slug,category,title,summary,content,host_id) VALUES('f','odd-note','caveat','Odd','Odd','Odd','odd');
		INSERT INTO kb_facts(id,slug,category,title,summary,content) VALUES('s','login','caveat','Login','Login','password: hidden');
	`);
	db.close();
	put("facts.json", [{ slug: "Bad Slug" }]);
	const app = await start();
	const { inventory, facts } = await app.kb.exportKnowledgeBase();
	expect(inventory.hosts?.map((h) => h.id)).toEqual(["nas", "router"]);
	expect(inventory.services).toEqual([]);
	expect(facts.map((f) => f.slug)).toEqual(["backup"]);
	expect(app.tables()).toEqual([]);
	const [notice] = app.notices();
	expect(notice).toMatchObject({ kind: "not-imported", count: 6, file: true });
	expect(notice.detail).toEqual([
		"Device “Odd”: its address and hardware are not valid. 2 records that belong to it were left out too: link “Cable” and note “Odd”.",
		"Service “Media”: its port is not valid.",
		"Note “Login”: it holds text that looks like a password or key.",
		"Note “Bad Slug”: its short name, category, title, summary and text are not valid.",
	]);
	expect(app.noticeFile(notice.id).records).toHaveLength(6);
	expect(JSON.stringify(app.audit("kb.not_imported"))).not.toContain("hidden");
	expect(backups("before-akb-")).toHaveLength(1);
});

it("imports a record without its damaged optional columns and keeps their original text", async () => {
	const { dbPath, backups } = home();
	previousDatabase(dbPath);
	const db = new Database(dbPath);
	db.exec(`
		UPDATE kb_networks SET port_forwards_json='[{"external":443';
		UPDATE hosts SET hardware_json='{torn', probe_json='{"port":99999999}', alias_ips_json='["nope"]' WHERE id='nas';
		UPDATE services SET probe_json='x';
		UPDATE kb_facts SET tags_json='[1]';
	`);
	db.close();
	const app = await start();
	const { inventory, facts } = await app.kb.exportKnowledgeBase();
	expect(inventory).toMatchObject({
		domain: "example.org",
		network: { gateway: { ip: "192.0.2.1" }, dns: { primary: "192.0.2.2" } },
		hosts: [
			{ id: "nas", ssh: "ssh nas", drives: [{ bay: "04" }] },
			{ id: "router", hardware: {} },
		],
		services: [{ id: "media", host: "nas" }],
		links: [{ from: "router", to: "nas" }],
	});
	expect(inventory.network?.gateway).not.toHaveProperty("portForwards");
	expect(inventory.hosts?.[0]).not.toHaveProperty("hardware");
	expect(facts).toMatchObject([{ slug: "backup", hostId: "nas" }]);
	const [notice, ...others] = app.notices();
	expect(others).toEqual([]);
	expect(notice).toMatchObject({
		kind: "imported-partly",
		backup: `knowledge-backups/${path.basename(backups("before-akb-")[0])}`,
		count: 4,
		detail: [
			"Network “Office”: imported without its port forwards.",
			"Device “Storage”: imported without its other addresses, hardware and check settings.",
			"Service “Media”: imported without its check settings.",
			"Note “Backup”: imported without its tags.",
		],
	});
	expect(
		app
			.noticeFile(notice.id)
			.records.map(({ record }: { record: unknown }) => record),
	).toEqual([
		{ portForwards: '[{"external":443' },
		{ aliasIps: ["nope"], hardware: "{torn", probe: { port: 99999999 } },
		{ probe: "x" },
		{ tags: [1] },
	]);
});

it("backs up before it adopts an unused file, including what only the backup keeps", async () => {
	const a = home();
	previousDatabase(a.dbPath);
	const first = await start();
	await first.kb.exportKnowledgeBase();
	await first.stop();
	const b = home();
	previousDatabase(b.dbPath);
	const db = new Database(b.dbPath);
	db.exec("UPDATE hosts SET metadata_json='{\"rack\":\"U12\"}' WHERE id='nas'");
	db.close();
	fs.copyFileSync(a.file, b.file);
	const next = await start();
	expect(await next.kb.exportKnowledgeBase()).toMatchObject(imported);
	expect(next.tables()).toEqual([]);
	const [backup, ...others] = b.backups();
	expect(others).toEqual([]);
	expect(next.audit()).toEqual([
		expect.stringContaining(path.basename(backup)),
	]);
	const copy = new Database(path.join(backup, "ancharr.db"));
	try {
		expect(
			copy
				.prepare("SELECT metadata_json FROM hosts WHERE id='nas'")
				.pluck()
				.get(),
		).toBe('{"rack":"U12"}');
	} finally {
		copy.close();
	}
});

it.each([
	"import",
	"adoption",
	"older release",
])("never removes a table whose backup is gone or differs, on the %s path", async (way) => {
	const { dbPath, backups } = home();
	previousDatabase(dbPath);
	if (way === "older release") {
		const first = await start();
		await first.kb.exportKnowledgeBase();
		await first.stop();
		previousDatabase(dbPath);
		const older = new Database(dbPath);
		older.exec("UPDATE hosts SET name='Edited' WHERE id='router'");
		older.close();
	}
	if (way === "adoption") {
		const first = await start();
		refuseDrop(first.sqlite);
		await expect(first.kb.exportKnowledgeBase()).rejects.toThrow();
		await first.stop();
		vi.restoreAllMocks();
		vi.spyOn(console, "error").mockImplementation(() => undefined);
	}
	const app = await start();
	// The last look before the tables go finds the copy changed.
	const prepare = app.sqlite.prepare.bind(app.sqlite);
	let spoiled = false;
	vi.spyOn(app.sqlite, "prepare").mockImplementation(((sql: string) => {
		if (!spoiled && sql.startsWith("INSERT INTO audit_log(")) {
			spoiled = true;
			const [newest] = backups(
				way === "older release" ? "before-table-removal-" : "before-akb-",
			);
			const copy = new Database(path.join(newest, "ancharr.db"));
			copy.exec("UPDATE hosts SET metadata_json='{\"changed\":1}'");
			copy.close();
		}
		return prepare(sql);
	}) as typeof app.sqlite.prepare);
	await expect(app.kb.exportKnowledgeBase()).rejects.toMatchObject({
		status: 503,
	});
	expect(spoiled).toBe(true);
	expect(app.tables()).toEqual(tables);
	expect(app.audit("kb.older_release")).toEqual([]);
	vi.restoreAllMocks();
	await app.runtime.retryPrimary();
	expect(await app.kb.exportKnowledgeBase()).toMatchObject(imported);
	expect(app.tables()).toEqual([]);
});

it("tells how to go on when an empty database has an unused file beside it", async () => {
	const { dbPath, file } = home();
	previousDatabase(dbPath);
	const first = await start();
	await first.kb.exportKnowledgeBase();
	await first.stop();
	for (const suffix of ["", "-wal", "-shm"])
		fs.rmSync(dbPath + suffix, { force: true });
	const app = await start();
	await expect(app.kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringMatching(
			/holds no knowledge.*restore the ancharr\.db.*start empty.*move akb-primary\.db/,
		),
	});
	fs.renameSync(file, `${file}.away`);
	await app.runtime.retryPrimary();
	expect((await app.kb.exportKnowledgeBase()).facts).toEqual([]);
});

it("opens as soon as another process lets go, without anyone pressing Try again", async () => {
	const { dbPath, data, noted } = home();
	previousDatabase(dbPath);
	const holder = new Database(path.join(data, "ancharr-knowledge.lock"));
	holder.exec("BEGIN EXCLUSIVE");
	const now = vi.spyOn(Date, "now");
	const app = await start();
	// Let the first wait run out at once.
	const begun = Date.now();
	let calls = 0;
	now.mockImplementation(() => begun + calls++ * 20_000);
	await expect(app.kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringContaining("Another Ancharr"),
	});
	now.mockRestore();
	// That is no failure of this data.
	expect(noted()).toBeUndefined();
	const again = performance.now();
	await expect(app.kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringContaining("Another Ancharr"),
	});
	expect(performance.now() - again).toBeLessThan(5_000);
	holder.close();
	expect(await app.kb.exportKnowledgeBase()).toMatchObject(imported);
});

it("never calls a knowledge file damaged while another process holds it", async () => {
	const { dbPath, file } = home();
	previousDatabase(dbPath);
	const first = await start();
	await first.kb.exportKnowledgeBase();
	await first.stop();
	// As a process does while it closes the file.
	const holder = new Database(file);
	holder.pragma("locking_mode=EXCLUSIVE");
	holder.exec("BEGIN EXCLUSIVE");
	const app = await start();
	await expect(app.kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringContaining("Another Ancharr"),
	});
	// Calls that queue up meanwhile share one wait of two seconds.
	const begun = performance.now();
	const queued = await Promise.allSettled(
		Array.from({ length: 5 }, () => app.kb.exportKnowledgeBase()),
	);
	expect(performance.now() - begun).toBeLessThan(6_000);
	expect(queued.map(({ status }) => status)).toEqual(Array(5).fill("rejected"));
	holder.exec("ROLLBACK");
	holder.close();
	expect(await app.kb.exportKnowledgeBase()).toMatchObject(imported);
}, 20_000);

it.each([
	["NFS", 0x6969, "network-share"],
	["SMB", 0xfe534d42, "network-share"],
	["9p", 0x01021997, "network-share"],
	["FUSE", 0x65735546, "fuse-folder"],
])("warns once when the data folder is on %s", async (_name, type, kind) => {
	const { dbPath } = home();
	previousDatabase(dbPath);
	const real = fs.statfsSync;
	vi.spyOn(fs, "statfsSync").mockImplementation(((dir: string) => ({
		...real(dir),
		type,
	})) as typeof fs.statfsSync);
	for (let i = 0; i < 2; i++) {
		const app = await start();
		await app.kb.exportKnowledgeBase();
		expect(app.notices()).toMatchObject([{ kind: "imported" }, { kind }]);
		await app.stop();
	}
});

it("opens although the data folder's file system cannot be read", async () => {
	const { dbPath } = home();
	previousDatabase(dbPath);
	const first = await start();
	await first.kb.exportKnowledgeBase();
	await first.stop();
	vi.spyOn(fs, "statfsSync").mockImplementation(() => {
		throw new Error("Not supported");
	});
	const app = await start();
	expect(await app.kb.exportKnowledgeBase()).toMatchObject(imported);
	expect(app.notices()).toMatchObject([{ kind: "imported" }]);
});

it("reports a disk that fills up during the import as missing space", async () => {
	const { dbPath } = home();
	previousDatabase(dbPath);
	vi.spyOn(fs, "linkSync").mockImplementation(() => {
		throw Object.assign(new Error("full"), { code: "ENOSPC" });
	});
	const { kb, tables: present } = await start();
	await expect(kb.exportKnowledgeBase()).rejects.toMatchObject({
		detail: expect.stringContaining("free disk space"),
	});
	expect(present()).toEqual(tables);
});

it("copies a database without holding it in memory", async () => {
	const { dbPath } = home();
	previousDatabase(dbPath);
	const app = await start();
	const serialize = vi.spyOn(app.sqlite, "serialize");
	expect(await app.kb.exportKnowledgeBase()).toMatchObject(imported);
	expect(serialize).not.toHaveBeenCalled();
});

/** A real process of its own, which opens the knowledge base in this home. */
function open(env: Record<string, string> = {}) {
	const child: ChildProcess = spawn(
		process.execPath,
		[
			"--import",
			path.resolve("src/lib/kb/akb/fixtures/pause-at.mjs"),
			path.resolve("src/lib/kb/akb/fixtures/open-knowledge.mjs"),
		],
		{
			env: {
				PATH: process.env.PATH,
				DATABASE_URL: process.env.DATABASE_URL,
				ANCHARR_KB_DIR: process.env.ANCHARR_KB_DIR,
				...env,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	let output = "";
	child.stdout?.on("data", (text) => {
		output += text;
	});
	child.stderr?.on("data", (text) => {
		output += text;
	});
	const exited = new Promise<void>((resolve) =>
		child.once("exit", () => resolve()),
	);
	onTestFinished(async () => {
		child.kill("SIGKILL");
		await exited;
	});
	return {
		child,
		exited,
		output: () => output,
		until: async (text: string) => {
			await vi.waitFor(() => expect(output).toContain(text), {
				timeout: 30_000,
				interval: 20,
			});
		},
	};
}

it("lets one of two processes import while the other waits, and both use the same file", async () => {
	const { dbPath, backups } = home();
	previousDatabase(dbPath);
	const both = [open({ WAIT_FOR_GO: "1" }), open({ WAIT_FOR_GO: "1" })];
	await Promise.all(both.map(({ until }) => until("READY")));
	for (const { child } of both) child.stdin?.write("go\n");
	await Promise.all(both.map(({ exited }) => exited));
	for (const { output } of both) {
		expect(output()).toContain("OPENED");
		expect(output()).toContain('"slug":"backup"');
	}
	expect(backups()).toHaveLength(1);
	expect(await (await start()).kb.exportKnowledgeBase()).toMatchObject(
		imported,
	);
}, 60_000);

it("never moves a live knowledge file away, whatever a second process has read before", async () => {
	const { dbPath, data, put, backups } = home();
	previousDatabase(dbPath);
	// The first process has its complete file but has not pinned it yet.
	const first = open({ PAUSE_AT: "file-linked" });
	await first.until("PAUSED file-linked");
	// The records change, so a second process would set that file aside if it could.
	put("inventory.json", {
		hosts: [{ id: "ap", name: "AP", role: "Wi-Fi", ip: "192.0.2.5" }],
	});
	const second = open();
	await second.until("READY");
	await new Promise((resolve) => setTimeout(resolve, 1500));
	expect(second.output()).not.toContain("OPENED");
	expect(fs.existsSync(path.join(data, "akb-primary.db"))).toBe(true);
	expect(backups("set-aside-")).toEqual([]);
	// The system releases the lock with the process that held it.
	first.child.kill("SIGKILL");
	await second.until("OPENED");
	expect(second.output()).toContain('"id":"ap"');
	expect(backups("set-aside-")).toHaveLength(1);
}, 60_000);

it.each([
	"backup-copied",
	"backup-saved",
	"file-staged",
	"file-linked",
	"before-marker",
	"before-commit",
	"after-commit",
])("keeps or finishes the import when its process is killed at %s", async (point) => {
	const { dbPath, data } = home();
	previousDatabase(dbPath);
	const { child, until, exited } = open({ PAUSE_AT: point });
	await until(`PAUSED ${point}`);
	child.kill("SIGKILL");
	await exited;
	const db = new Database(dbPath);
	const present = db
		.prepare(
			"SELECT count(*) FROM sqlite_schema WHERE name IN ('hosts','kb_facts')",
		)
		.pluck()
		.get();
	const pinned = db
		.prepare(
			"SELECT count(*) FROM sqlite_schema WHERE name='ancharr_akb_activation'",
		)
		.pluck()
		.get();
	db.close();
	// Either everything old is in place, or everything new is.
	expect([present, pinned]).toEqual(point === "after-commit" ? [0, 1] : [2, 0]);
	const next = await start();
	expect(await next.kb.exportKnowledgeBase()).toMatchObject(imported);
	expect(next.tables()).toEqual([]);
	expect(next.audit()).toHaveLength(1);
	expect(fs.readdirSync(data).filter((n) => n.startsWith("."))).toEqual([]);
}, 60_000);

import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import {
	type Actor,
	Akb,
	betterSqlite3,
	importBundle,
	parseSchema,
} from "@cleocode/akb-core";
import Database from "better-sqlite3";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseKnowledgeArchive } from "../archive";
import {
	activeGeneration,
	commitGeneration,
	upgradeGeneration,
} from "./activation.server";
import {
	archiveDigest,
	migrateGeneration,
	openGeneration,
	prepareGeneration,
	readPrimary,
} from "./generation.server";
import { primaryBundle, primarySchema } from "./primary-mapping.server";

const reader: Actor = {
	id: "member",
	kind: "human",
	roles: ["reader"],
	audience: "internal",
	spaces: ["main"],
};
const empty = parseKnowledgeArchive({ version: 1, inventory: {}, facts: [] });
function fixture() {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "ancharr-generation-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	const source = parseKnowledgeArchive({
		version: 1,
		inventory: {
			$schema: "https://example.org/kb",
			updated: "2026-12-23",
			owner: "private-owner",
			network: {
				gateway: {
					portForwards: [
						{ external: 443, target: "nas:443", service: "https" },
					],
				},
			},
			hosts: [
				{
					id: "Z_NAS",
					name: "NAS 2026",
					role: "server",
					ip: "192.0.2.1",
					hardware: { z: [{ b: true, a: null }], a: 42 },
					drives: [],
				},
				{ id: "a", name: "AP", role: "wifi", ip: "192.0.2.2" },
			],
			links: [{ from: "Z_NAS", to: "a", label: "Uplink" }],
			services: [
				{
					id: "s",
					name: "Library",
					category: "Media",
					host: "Z_NAS",
					ip: "192.0.2.1",
					port: 443,
					url: "https://nas.example.org",
				},
			],
		},
		facts: [
			{
				slug: "backup",
				category: "runbook",
				title: "Backup 2026",
				summary: "Nightly",
				content: "First check the NAS.",
				hostId: "Z_NAS",
				serviceId: "s",
				tags: ["z", "a", "z"],
			},
		],
	});
	const digest = createHash("sha256")
		.update(JSON.stringify(source))
		.digest("hex");
	return { dir, file: path.join(dir, "generation.db"), source, digest };
}

it("publishes the full archive once, verifies a real unchanged repeat, and reopens the closed file", async () => {
	const { dir, file, source, digest } = fixture();
	expect(archiveDigest(source)).toBe(digest);
	const seal = await prepareGeneration(file, source, digest);
	expect(seal).toMatchObject({ digest, entries: 7 });
	expect(JSON.stringify(seal)).not.toContain("private-owner");
	expect(fs.readdirSync(dir)).toEqual(["generation.db"]);
	expect(fs.statSync(file).mode & 0o077).toBe(0);
	const kb = await openGeneration(file, digest);
	try {
		expect(kb.schema.digest).toBe(seal.schemaDigest);
		expect(await kb.head()).toBe(seal.head);
		expect(await kb.verifyIntegrity()).toEqual([]);
		const { tables } = await kb.dump();
		expect(
			tables.akb_event.filter((e) => e.action === "package.imported"),
		).toHaveLength(2);
		expect(tables.akb_revision).toHaveLength(7);
		expect(tables.akb_changeset).toMatchObject([
			{ status: "published", author_kind: "system" },
		]);
		expect(JSON.stringify(await readPrimary(kb, reader))).toBe(
			JSON.stringify(source),
		);
		await expect(
			readPrimary(kb, { ...reader, spaces: ["other"] }),
		).rejects.toThrow("complete AKB archive");
	} finally {
		await kb.close();
	}
});

it("gives the same content the same revision in any order, and an empty collection its own", () => {
	const { source } = fixture();
	const shuffled = structuredClone(source);
	shuffled.inventory.hosts?.reverse();
	shuffled.facts.push({ ...source.facts[0], slug: "alpha" });
	const ordered = structuredClone(source);
	ordered.facts.unshift({ ...source.facts[0], slug: "alpha" });
	expect(archiveDigest(shuffled)).toBe(archiveDigest(ordered));
	expect(archiveDigest(shuffled)).not.toBe(archiveDigest(source));
	expect(archiveDigest({ ...empty, inventory: { hosts: [] } })).not.toBe(
		archiveDigest(empty),
	);
});

it("keeps a valid empty archive distinct from a missing or uninitialized generation", async () => {
	const { dir, file } = fixture();
	await expect(openGeneration(file)).rejects.toThrow("verification");
	expect(fs.readdirSync(dir)).toEqual([]);
	const seed = archiveDigest(empty);
	expect((await prepareGeneration(file, empty, seed)).entries).toBe(1);
	const kb = await openGeneration(file, seed);
	try {
		expect(await readPrimary(kb, reader)).toEqual(empty);
	} finally {
		await kb.close();
	}
	const blank = path.join(dir, "blank.db");
	const unsealed = await Akb.open(betterSqlite3(new Database(blank)), {
		schema: primarySchema,
	});
	await unsealed.close();
	const before = fs.readFileSync(blank);
	await expect(openGeneration(blank)).rejects.toThrow("verification");
	expect(fs.readFileSync(blank)).toEqual(before);
});

it("leaves the old file and unrelated sidecars intact even when two candidates race", async () => {
	const { dir, file, source, digest } = fixture();
	const sidecar = `${file}-wal`;
	fs.writeFileSync(sidecar, "keep");
	await expect(prepareGeneration(file, source, digest)).rejects.toThrow(
		"verified AKB",
	);
	expect(fs.readFileSync(sidecar, "utf8")).toBe("keep");
	expect(fs.existsSync(file)).toBe(false);
	fs.unlinkSync(sidecar);
	const race = await Promise.allSettled([
		prepareGeneration(file, source, digest),
		prepareGeneration(file, source, digest),
	]);
	expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	const before = fs.readFileSync(file);
	await expect(
		prepareGeneration(file, empty, archiveDigest(empty)),
	).rejects.toThrow("verified AKB");
	await expect(openGeneration(file, archiveDigest(empty))).rejects.toThrow(
		"verification",
	);
	expect(fs.readFileSync(file)).toEqual(before);
	expect(fs.readdirSync(dir)).toEqual(["generation.db"]);
});

it("rejects stale, colliding, unsafe and AKB-incompatible inputs without naming them or leaving staging files", async () => {
	const { dir, file, source, digest } = fixture();
	await expect(prepareGeneration(file, empty, digest)).rejects.toThrow(
		"verified AKB",
	);
	for (const invalid of [
		{ ...source, facts: [...source.facts, ...source.facts] },
		{ ...source, inventory: { owner: "password=hidden" } },
		{ ...source, inventory: { owner: "private-owner\u0000" } },
	]) {
		await expect(
			prepareGeneration(file, invalid, archiveDigest(invalid)),
		).rejects.toThrow(/^Could not prepare a verified AKB generation$/);
	}
	expect(fs.readdirSync(dir)).toEqual([]);
});

it("keeps the original seed binding after a later publication and fails closed on damage", async () => {
	const { file, source, digest } = fixture();
	await prepareGeneration(file, source, digest);
	const kb = await openGeneration(file);
	try {
		const network = await kb.get(reader, "network.primary");
		const result = await kb.submit(
			{
				id: "maintainer",
				kind: "human",
				roles: ["owner"],
				audience: "internal",
				spaces: ["main"],
			},
			{
				reason: "Update network owner",
				ops: [
					{
						op: "update",
						key: "network.primary",
						base: network?.rev ?? 0,
						set: { data: { owner: "new-owner" } },
					},
				],
				evidence: [{ type: "human", ref: "owner" }],
			},
		);
		expect(result.status).toBe("published");
	} finally {
		await kb.close();
	}
	await expect(openGeneration(file, archiveDigest(empty))).rejects.toThrow(
		"verification",
	);
	const reopened = await openGeneration(file, digest);
	try {
		expect((await readPrimary(reopened, reader)).inventory.owner).toBe(
			"new-owner",
		);
	} finally {
		await reopened.close();
	}
	const raw = new Database(file);
	raw.exec("UPDATE akb_entry SET key='broken.key' WHERE key='network.primary'");
	raw.close();
	const before = fs.readFileSync(file);
	await expect(openGeneration(file, digest)).rejects.toThrow("verification");
	expect(fs.readFileSync(file)).toEqual(before);
});

async function previousGeneration(file: string, source: typeof empty) {
	const db = new Database(file);
	const kb = await Akb.open(betterSqlite3(db), {
		schema: parseSchema(
			fs.readFileSync(
				"src/lib/kb/akb/fixtures/primary.schema.previous.yaml",
				"utf8",
			),
		),
	});
	const { result } = await importBundle(
		kb,
		{
			id: "ancharr-primary-migration",
			kind: "system",
			audience: "internal",
			spaces: ["main"],
		},
		primaryBundle(source),
	);
	const agent: Actor = { ...reader, id: "bot", kind: "agent", roles: [] };
	await kb.submit(agent, {
		reason: "Waiting for the owner",
		evidence: [{ type: "system", ref: "test" }],
		ops: [
			{
				op: "update",
				key: "network.primary",
				base: 1,
				set: { data: { domain: "example.org" } },
			},
		],
	});
	db.exec(
		"CREATE TABLE ancharr_generation (id INTEGER PRIMARY KEY CHECK (id=1), digest TEXT NOT NULL, schemaDigest TEXT NOT NULL, entries INTEGER NOT NULL, head INTEGER NOT NULL)",
	);
	db.prepare("INSERT INTO ancharr_generation VALUES (1,?,?,?,?)").run(
		// Sealed in stored order, as that release did.
		createHash("sha256").update(JSON.stringify(source)).digest("hex"),
		kb.schema.digest,
		primaryBundle(source).entries.length,
		result?.seq,
	);
	await kb.close();
}

it("adopts this release's schema and re-seals its digest together, keeping records and pending reviews", async () => {
	const { file, source } = fixture();
	source.inventory.hosts?.reverse();
	const digest = createHash("sha256")
		.update(JSON.stringify(source))
		.digest("hex");
	expect(digest).not.toBe(archiveDigest(source));
	await previousGeneration(file, source);
	await expect(openGeneration(file, digest)).rejects.toThrow("verification");
	await expect(migrateGeneration(file, archiveDigest(empty))).rejects.toThrow();
	// Dying inside the transaction leaves the old sealed generation, complete.
	const db = new Database(file);
	db.exec(
		"CREATE TRIGGER die BEFORE UPDATE ON ancharr_generation BEGIN SELECT RAISE(ABORT,'interrupted'); END",
	);
	db.close();
	await expect(migrateGeneration(file, digest)).rejects.toThrow("migrate");
	const after = new Database(file);
	expect(
		after
			.prepare(
				"SELECT (SELECT count(*) FROM akb_schema) AS schemas, schemaDigest=(SELECT digest FROM akb_schema) AS sealed FROM ancharr_generation",
			)
			.get(),
	).toEqual({ schemas: 1, sealed: 1 });
	after.exec("DROP TRIGGER die");
	after.close();
	const sealed = await migrateGeneration(file, digest);
	expect(await migrateGeneration(file, digest)).toBe(sealed);
	const kb = await openGeneration(file, digest);
	try {
		expect(kb.schema.digest).toBe(sealed);
		expect(await readPrimary(kb, reader)).toEqual(source);
		expect(await kb.verifyIntegrity()).toEqual([]);
		const owner: Actor = { ...reader, id: "owner", roles: ["owner"] };
		const [pending] = await kb.pending(owner);
		expect((await kb.review(owner, pending.id, "approve")).status).toBe(
			"published",
		);
	} finally {
		await kb.close();
	}
});

/** Make AKB work out other digests from here on, as any later release of its core does. */
async function otherCore() {
	const file = fs.realpathSync(
		"node_modules/@cleocode/akb-core/dist/core-schema.js",
	);
	const { CORE_SCHEMA } = await import(pathToFileURL(file).href);
	const { version } = CORE_SCHEMA;
	CORE_SCHEMA.version = "99.0.0";
	onTestFinished(() => {
		CORE_SCHEMA.version = version;
	});
}

/** A store that Ancharr made with akb-core 0.3.1, with one later change by the owner. */
function storeOf031(file: string) {
	fs.writeFileSync(
		file,
		gunzipSync(
			fs.readFileSync("src/lib/kb/akb/fixtures/store-akb-0.3.1.db.gz"),
		),
	);
	const db = new Database(file);
	// As every store in use has it. The fixture is one file, so it was kept without a journal.
	db.pragma("journal_mode=WAL");
	const row = db
		.prepare<[], { digest: string; schemaDigest: string }>(
			"SELECT digest,schemaDigest FROM ancharr_generation",
		)
		.get();
	db.close();
	if (!row) throw new Error("No seal");
	return row;
}

it.each([
	"the installed",
	"another",
])("opens and writes a store of akb-core 0.3.1 with %s core, and leaves its seal", async (core) => {
	const { file, source } = fixture();
	const seal = storeOf031(file);
	expect(seal.schemaDigest).toBe(
		"sha256:20eb80e6de0dc4b784d59a6b21aaf1029b1232b1066b214ec3b421ee6b665513",
	);
	if (core === "another") await otherCore();
	for (const domain of ["first.example.org", "second.example.org"]) {
		const kb = await openGeneration(file, seal.digest);
		try {
			if (core === "another")
				expect(kb.schema.digest).not.toBe(seal.schemaDigest);
			const { inventory, facts } = await readPrimary(kb, reader);
			expect(inventory).toMatchObject({
				...source.inventory,
				owner: "changed-owner",
			});
			expect(facts).toEqual(source.facts);
			const network = await kb.get(reader, "network.primary");
			const { status } = await kb.submit(
				{ ...reader, id: "owner", roles: ["owner"] },
				{
					reason: "Change the domain",
					evidence: [{ type: "human", ref: "owner" }],
					ops: [
						{
							op: "update",
							key: "network.primary",
							base: network?.rev ?? 0,
							set: { data: { domain } },
						},
					],
				},
			);
			expect(status).toBe("published");
			expect(await kb.verifyIntegrity()).toEqual([]);
		} finally {
			await kb.close();
		}
	}
	const db = new Database(file);
	expect(
		db.prepare("SELECT digest,schemaDigest FROM ancharr_generation").get(),
	).toEqual(seal);
	db.close();
});

const zero = "'sha256:' || lower(hex(zeroblob(32)))";
it.each([
	[
		"a foreign schema, sealed as its own",
		`INSERT INTO akb_schema SELECT seq+1,${zero},json_set(body,'$.name','another-app'),at FROM akb_schema;
		UPDATE ancharr_generation SET schemaDigest=${zero}`,
	],
	[
		"a schema that is not the sealed one",
		`INSERT INTO akb_schema SELECT seq+1,${zero},body,at FROM akb_schema`,
	],
	[
		"a changed digest in its seal",
		`UPDATE ancharr_generation SET schemaDigest=${zero}`,
	],
])("refuses a store with %s, whichever core is installed", async (_, sql) => {
	const { file } = fixture();
	const { digest } = storeOf031(file);
	const db = new Database(file);
	db.exec(sql);
	db.close();
	const before = fs.readFileSync(file);
	await expect(openGeneration(file, digest)).rejects.toThrow("verification");
	await otherCore();
	await expect(openGeneration(file, digest)).rejects.toThrow("verification");
	expect(fs.readFileSync(file)).toEqual(before);
});

it.each([
	"finishes",
	"dies before the marker",
	"dies, and starts again with yet another core",
])("upgrades an earlier schema under a later core when the process %s", async (end) => {
	const { dir, source, digest } = fixture();
	const app = path.join(dir, "ancharr.db");
	const primary = path.join(dir, "akb-primary.db");
	const sqlite = new Database(app);
	onTestFinished(() => {
		sqlite.close();
	});
	await previousGeneration(primary, source);
	commitGeneration(app, sqlite);
	const named = () =>
		sqlite
			.prepare("SELECT schemaDigest FROM ancharr_akb_activation")
			.pluck()
			.get();
	const before = named();
	if (end !== "dies, and starts again with yet another core") await otherCore();
	if (end !== "finishes") {
		await migrateGeneration(primary, digest);
		expect(named()).toBe(before);
		if (end !== "dies before the marker") await otherCore();
	}
	expect(activeGeneration(app, sqlite)?.digest).toBe(digest);
	expect(await upgradeGeneration(app, sqlite)).toBe(true);
	const store = new Database(primary);
	expect(
		store
			.prepare(
				"SELECT s.digest=g.schemaDigest AS sealed, s.digest FROM akb_schema s, ancharr_generation g ORDER BY s.seq DESC LIMIT 1",
			)
			.get(),
	).toEqual({ sealed: 1, digest: named() });
	store.close();
	expect(named()).not.toBe(before);
	// Nothing is left to do, and only a real upgrade makes a copy first.
	expect(await upgradeGeneration(app, sqlite)).toBe(false);
	const backups = path.join(dir, "knowledge-backups");
	expect(fs.existsSync(backups) ? fs.readdirSync(backups).length : 0).toBe(
		end === "finishes" ? 1 : 0,
	);
	const kb = await openGeneration(primary, digest);
	expect(await readPrimary(kb, reader)).toEqual(source);
	await kb.close();
	// A schema this file never held is not a step behind.
	sqlite.exec(
		"UPDATE ancharr_akb_activation SET schemaDigest='sha256:' || lower(hex(zeroblob(32)))",
	);
	expect(() => activeGeneration(app, sqlite)).toThrow("mismatched");
});

it("knows the schema file of this release, so that the next one can upgrade from it", () => {
	// If this fails, the schema file changed. Every store in use holds the old one: add this hash
	// to earlierSchemas and keep the old file as a fixture, then name the new one here.
	expect(
		createHash("sha256").update(JSON.stringify(primarySchema)).digest("hex"),
	).toBe("321e3aeb42b5e85cb881abfe2f251852571a64d81bf47461e4bd2792f5c0c0bd");
});

it.each([
	"UPDATE ancharr_generation SET head = 0",
	"UPDATE ancharr_generation SET entries = entries + 1",
	"UPDATE akb_meta SET format = 99",
	"DROP TABLE akb_schema",
])("refuses a broken seal or layout without repair: %s", async (sql) => {
	const { file } = fixture();
	const seed = archiveDigest(empty);
	await prepareGeneration(file, empty, seed);
	const db = new Database(file);
	db.exec(sql);
	db.close();
	const before = fs.readFileSync(file);
	await expect(openGeneration(file, seed)).rejects.toThrow("verification");
	expect(fs.readFileSync(file)).toEqual(before);
});

it("keeps generations separate from the app database and its SQLite sidecars", async () => {
	const { dir, file, source, digest } = fixture();
	const app = path.join(dir, "custom-hub.db");
	vi.stubEnv("DATABASE_URL", app);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	for (const target of [app, path.join(dir, "ancharr.db"), `${app}-wal`]) {
		await expect(prepareGeneration(target, source, digest)).rejects.toThrow(
			"verified AKB",
		);
	}
	expect(fs.readdirSync(dir)).toEqual([]);
	await prepareGeneration(file, source, digest);
	fs.linkSync(file, app);
	await expect(openGeneration(file, digest)).rejects.toThrow("verification");
	await expect(openGeneration(app, digest)).rejects.toThrow("verification");
});

it("leaves no replacement or staging files when atomic hard links are unavailable", async () => {
	const { dir, file, source, digest } = fixture();
	const link = vi.spyOn(fs, "linkSync").mockImplementationOnce(() => {
		throw Object.assign(new Error("No hard links"), { code: "ENOTSUP" });
	});
	try {
		await expect(prepareGeneration(file, source, digest)).rejects.toThrow(
			"verified AKB",
		);
		expect(link).toHaveBeenCalledTimes(1);
		expect(fs.readdirSync(dir)).toEqual([]);
	} finally {
		link.mockRestore();
	}
});

it("lets the native driver retry a contended write while another connection releases its lock", async () => {
	const { file } = fixture();
	const db = new Database(file);
	const driver = betterSqlite3(db);
	const lock = new Database(file);
	try {
		expect(db.pragma("busy_timeout", { simple: true })).toBe(0);
		await driver.write((sql) =>
			sql.script("CREATE TABLE proof (id INTEGER PRIMARY KEY)"),
		);
		lock.exec("BEGIN IMMEDIATE");
		const release = setTimeout(() => lock.exec("ROLLBACK"), 30);
		try {
			await driver.write((sql) => sql.script("INSERT INTO proof VALUES(1)"));
		} finally {
			clearTimeout(release);
		}
		expect(lock.prepare("SELECT id FROM proof").get()).toEqual({ id: 1 });
	} finally {
		lock.close();
		await driver.close();
	}
});

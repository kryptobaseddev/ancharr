import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	type Actor,
	Akb,
	type BundleEntry,
	betterSqlite3,
	type Driver,
	exportBundle,
	type ImportPlan,
	importBundle,
} from "@cleocode/akb-core";
import Database from "better-sqlite3";
import { type KnowledgeArchive, parseKnowledgeArchive } from "../archive";
import { isOldDefaultKind, OLD_DEFAULT_KIND } from "../unconfirmed";
import {
	decodePrimary,
	PROVENANCE,
	primaryBundle,
	primarySchema,
} from "./primary-mapping.server";

const migration: Actor = {
	id: "ancharr-primary-migration",
	kind: "system",
	audience: "internal",
	spaces: ["main"],
};

interface Generation {
	digest: string;
	schemaDigest: string;
	entries: number;
	head: number;
}

function rawDigest(archive: KnowledgeArchive): string {
	return createHash("sha256").update(JSON.stringify(archive)).digest("hex");
}

/**
 * Revision of what an archive says. Records count by their own IDs, so the same content gives the
 * same revision whatever order it was imported or written in.
 */
export function archiveDigest({
	version,
	inventory,
	facts,
}: KnowledgeArchive): string {
	function sorted<T>(rows: T[] | undefined, id: (row: T) => unknown) {
		return rows
			?.map((row) => ({ row, id: JSON.stringify(id(row)) }))
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			.map(({ row }) => row);
	}
	return rawDigest({
		version,
		inventory: {
			...inventory,
			hosts: sorted(inventory.hosts, (h) => h.id),
			services: sorted(inventory.services, (s) => s.id),
			links: sorted(inventory.links, (l) => [
				l.from,
				l.to,
				l.type ?? "network",
			]),
		},
		facts: sorted(facts, (f) => f.slug) ?? [],
	});
}

async function exported(kb: Akb, actor: Actor) {
	const { entries } = await exportBundle(kb, actor, {
		name: primarySchema.name,
		version: primarySchema.version,
		spaces: ["main"],
	});
	return {
		archive: decodePrimary(entries, await toldServers(kb, entries)),
		entries,
	};
}

/**
 * Hosts whose last writer was an agent, but whose word "Server" goes back to a person or a chat.
 * Only an earlier release left such records, so the history is read for those alone.
 */
async function toldServers(
	kb: Akb,
	entries: BundleEntry[],
): Promise<Set<string>> {
	const keys = entries
		.filter(
			({ kind, data }) =>
				kind === "host" &&
				isOldDefaultKind({
					role: data?.role,
					provenance: data?.[PROVENANCE],
				}),
		)
		.map(({ key }) => key);
	const told = new Set<string>();
	if (!keys.length) return told;
	const rows = await readStore(
		kb,
		`SELECT e.key, r.data, c.run FROM akb_entry e
			JOIN akb_revision r ON r.entry_id=e.id JOIN akb_changeset c ON c.id=r.changeset_id
		WHERE e.space='main' AND c.status='published' AND e.key IN (SELECT value FROM json_each(?))
		ORDER BY e.key, r.rev`,
		[JSON.stringify(keys)],
	);
	const revisions = new Map<string, typeof rows>();
	for (const row of rows) {
		const list = revisions.get(row.key);
		if (list) list.push(row);
		else revisions.set(row.key, [row]);
	}
	for (const [key, list] of revisions)
		for (let at = list.length - 1; at >= 0; ) {
			const data = JSON.parse(list[at].data);
			if (data.role !== OLD_DEFAULT_KIND) break;
			if (
				!isOldDefaultKind({ role: data.role, provenance: data[PROVENANCE] })
			) {
				told.add(key);
				break;
			}
			// An undo goes on from the revision it brought back, not from what it undid.
			const back = String(list[at].run).startsWith("undo:")
				? list
						.slice(0, at)
						.map((row) => row.data)
						.lastIndexOf(list[at].data)
				: -1;
			at = back < 0 ? at - 1 : back;
		}
	return told;
}

/** The checked archive and the same reader's visible entries, including server metadata. */
export async function readPrimaryExport(kb: Akb, actor: Actor) {
	try {
		return await exported(kb, actor);
	} catch {
		throw new Error("Unable to read a complete AKB archive");
	}
}

/** The portable archive never contains server metadata. */
export async function readPrimary(
	kb: Akb,
	actor: Actor,
): Promise<KnowledgeArchive> {
	return (await readPrimaryExport(kb, actor)).archive;
}

function exactPlan(
	plan: ImportPlan,
	expected: "create" | "unchanged",
	keys: Set<string>,
) {
	return (
		plan[expected].length === keys.size &&
		new Set(plan[expected]).size === keys.size &&
		plan[expected].every((key) => keys.has(key)) &&
		Object.entries(plan).every(
			([name, rows]) => name === expected || rows.length === 0,
		)
	);
}

const drivers = new WeakMap<Akb, Driver>();

async function open(db: Database.Database): Promise<Akb> {
	const driver = betterSqlite3(db);
	const kb = await Akb.open(driver, { schema: primarySchema, migrate: false });
	drivers.set(kb, driver);
	return kb;
}

/**
 * Read AKB's own records of who changed what, which its API lists only by entry. Goes through its
 * driver, so the query takes a turn between transactions. Never write here.
 */
export function readStore(kb: Akb, query: string, params: unknown[] = []) {
	const driver = drivers.get(kb);
	if (!driver) throw new Error("AKB generation is not open");
	return driver.read((sql) => sql.all(query, params));
}

async function build(
	file: string,
	source: KnowledgeArchive,
	digest: string,
): Promise<Generation> {
	const bundle = primaryBundle(source);
	const keys = new Set(bundle.entries.map((entry) => `main/${entry.key}`));
	if (!keys.size || keys.size !== bundle.entries.length)
		throw new Error("Incomplete AKB mapping");
	fs.closeSync(fs.openSync(file, "wx", 0o600));
	const db = new Database(file, { fileMustExist: true });
	try {
		const kb = await open(db);
		const options = { conflicts: "stop", prune: false } as const;
		const applied = await importBundle(kb, migration, bundle, options);
		const head = await kb.head();
		if (
			applied.result?.status !== "published" ||
			applied.result.seq !== head ||
			!exactPlan(applied.plan, "create", keys)
		)
			throw new Error("Incomplete AKB publication");
		// A repeat records a package event but must not publish another revision.
		const repeat = await importBundle(kb, migration, bundle, options);
		if (
			repeat.result ||
			!exactPlan(repeat.plan, "unchanged", keys) ||
			(await kb.head()) !== head ||
			(await kb.pending(migration)).length ||
			(await kb.verifyIntegrity()).length
		)
			throw new Error("AKB verification failed");

		const { archive, entries } = await exported(kb, migration);
		if (
			entries.length !== keys.size ||
			JSON.stringify(archive) !== JSON.stringify(source) ||
			archiveDigest(archive) !== digest
		)
			throw new Error("AKB export differs");

		const seal = {
			digest,
			schemaDigest: kb.schema.digest,
			entries: entries.length,
			head,
		};
		db.exec(
			"CREATE TABLE ancharr_generation (id INTEGER PRIMARY KEY CHECK (id=1), digest TEXT NOT NULL, schemaDigest TEXT NOT NULL, entries INTEGER NOT NULL, head INTEGER NOT NULL)",
		);
		db.prepare(
			"INSERT INTO ancharr_generation VALUES (1, @digest, @schemaDigest, @entries, @head)",
		).run(seal);
		if (db.pragma("wal_checkpoint(TRUNCATE)", { simple: true }) !== 0)
			throw new Error("AKB checkpoint failed");
		return seal;
	} finally {
		db.close();
	}
}

// Offline callers must not initialize the application's database just to resolve its path.
function checkTarget(file: string) {
	const app = process.env.DATABASE_URL;
	if (
		/^ancharr\.db$/i.test(path.basename(file)) ||
		/-(?:wal|shm|journal)$/i.test(file) ||
		(app && path.resolve(file) === path.resolve(app))
	)
		throw new Error();
}

/**
 * Open a sealed generation without adopting schemas, creating tables or repairing damaged stores.
 *
 * The seal names the schema as the file stores it. It catches another file, a store whose schema
 * or first import is not the sealed one, and AKB's own checks catch changed records. A schema
 * that is not this release's is refused by `Akb.open`. The seal says nothing about which AKB core
 * is installed: `kb.schema.digest` covers that core too, so it moves with every update of the
 * package while the file stays as it was. Never compare the two.
 */
export async function openGeneration(
	file: string,
	expectedDigest?: string,
): Promise<Akb> {
	let db: Database.Database | undefined;
	try {
		checkTarget(file);
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1) throw new Error();
		db = new Database(file, { fileMustExist: true, timeout: 2_000 });
		// Akb.open initializes an empty database if akb_schema is absent.
		const seal = db
			.prepare<[string], Generation>(
				`SELECT g.* FROM ancharr_generation g JOIN akb_event e ON e.seq=g.head
				  WHERE g.id=1 AND e.action='changeset.published'
				    AND e.actor_kind='system' AND e.actor_id=?
				    AND g.entries=json_array_length(e.details,'$.revisions')
				    AND g.schemaDigest=(SELECT digest FROM akb_schema ORDER BY seq DESC LIMIT 1)`,
			)
			.get(migration.id);
		if (
			!seal ||
			!/^[a-f0-9]{64}$/.test(seal.digest) ||
			(expectedDigest !== undefined && expectedDigest !== seal.digest) ||
			db.pragma("integrity_check", { simple: true }) !== "ok" ||
			db.prepare("PRAGMA foreign_key_check").get()
		)
			throw new Error();
		const kb = await open(db);
		const head = await kb.head();
		if (head < seal.head || (await kb.verifyIntegrity()).length)
			throw new Error();
		const { archive, entries } = await exported(kb, migration);
		if (
			head === seal.head &&
			(entries.length !== seal.entries ||
				// Earlier releases sealed the records in their stored order.
				![archiveDigest(archive), rawDigest(archive)].includes(seal.digest))
		)
			throw new Error();
		return kb;
	} catch (cause) {
		db?.close();
		throw new Error("AKB generation is unavailable or failed verification", {
			cause,
		});
	}
}

/**
 * Our schema files of earlier releases, whose stores hold the same records and can be migrated in
 * place. Each is named by the text AKB stores, because its digest differs with every AKB core.
 */
const earlierSchemas = new Set([
	"ba654c56d9ade9264a908966a748bbe24001c22abc3bc8d0c4f70643a15c3aae",
]);

/** Whether a stored schema, as AKB wrote it, is one an earlier release used. */
export function isEarlierSchema(body: string) {
	return earlierSchemas.has(createHash("sha256").update(body).digest("hex"));
}

/**
 * Move a sealed generation to this release's schema. Adopting it, checking every record against
 * it and re-sealing its digest commit in one transaction under AKB's writer lock, so a process
 * that dies leaves either the old sealed generation or the new one. Returns the digest in force.
 */
export async function migrateGeneration(
	file: string,
	expectedDigest: string,
): Promise<string> {
	let db: Database.Database | undefined;
	try {
		checkTarget(file);
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1) throw new Error();
		db = new Database(file, { fileMustExist: true, timeout: 0 });
		const seal = db
			.prepare<[], Generation & { body: string }>(
				"SELECT g.*,s.body FROM ancharr_generation g JOIN akb_schema s ON s.digest=g.schemaDigest WHERE g.id=1 AND s.seq=(SELECT max(seq) FROM akb_schema)",
			)
			.get();
		if (seal?.digest !== expectedDigest) throw new Error();
		if (!isEarlierSchema(seal.body)) {
			db.close();
			return seal.schemaDigest;
		}
		const base = betterSqlite3(db);
		const driver: Driver = {
			...base,
			write: (work) =>
				base.write(async (sql) => {
					const result = await work(sql);
					await sql.all(
						"UPDATE ancharr_generation SET schemaDigest=(SELECT digest FROM akb_schema ORDER BY seq DESC LIMIT 1) WHERE id=1",
					);
					return result;
				}),
		};
		const kb = await Akb.open(driver);
		// The one earlier schema has no provenance. Records of a later one need the history read here.
		drivers.set(kb, driver);
		if ((await kb.verifyIntegrity()).length) throw new Error();
		const before = archiveDigest((await exported(kb, migration)).archive);
		const { status } = await kb.setSchema(migration, primarySchema, {
			reason: `Adopt ${primarySchema.name} ${primarySchema.version}`,
		});
		if (
			status !== "published" ||
			(await kb.verifyIntegrity()).length ||
			archiveDigest((await exported(kb, migration)).archive) !== before
		)
			throw new Error();
		const { digest } = kb.schema;
		db.close();
		return digest;
	} catch {
		db?.close();
		throw new Error("Could not migrate the AKB generation");
	}
}

/** Rehearse a real import in private staging and expose a closed, verified file only once. */
export async function prepareGeneration(
	file: string,
	archive: KnowledgeArchive,
	expectedDigest: string,
): Promise<Generation> {
	try {
		checkTarget(file);
		const source = parseKnowledgeArchive(archive);
		if (
			archiveDigest(source) !== expectedDigest ||
			fs.lstatSync(file, { throwIfNoEntry: false })
		)
			throw new Error();
		const parent = path.dirname(file);
		const dir = fs.mkdtempSync(path.join(parent, ".ancharr-akb-"));
		try {
			const candidate = path.join(dir, "candidate.db");
			const seal = await build(candidate, source, expectedDigest);
			const check = await openGeneration(candidate, expectedDigest);
			await check.close();
			// Never attach stale SQLite sidecars, or replace a file created by another writer.
			for (const suffix of ["-wal", "-shm", "-journal"])
				if (fs.lstatSync(file + suffix, { throwIfNoEntry: false }))
					throw new Error();
			// Atomic no-clobber publication. Unsupported volumes must fail here, without a rename fallback.
			fs.linkSync(candidate, file);
			const fd = fs.openSync(parent, "r");
			try {
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			return seal;
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	} catch (cause) {
		// AKB validation errors may contain private names, titles and rejected values. Only the
		// cause's code is ever read, to tell a full disk from anything else.
		throw new Error("Could not prepare a verified AKB generation", { cause });
	}
}

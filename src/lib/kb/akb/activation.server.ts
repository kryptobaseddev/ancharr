import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type Database from "better-sqlite3";
import Sqlite from "better-sqlite3";
import type { KnowledgeArchive } from "../archive";
import {
	archiveDigest,
	isEarlierSchema,
	migrateGeneration,
	prepareGeneration,
} from "./generation.server";
import { decodePrimary } from "./primary-mapping.server";

/** Pins the one knowledge file this database belongs to. */
interface Marker {
	file: string;
	digest: string;
	schemaDigest: string;
	eventHash: string;
}

const primary = "akb-primary.db";
export const sidecars = ["-wal", "-shm", "-journal"];
/** Private copies made before a knowledge file is created or upgraded. */
export const backupFolder = "knowledge-backups";

/** Another process holds this data folder's knowledge. */
export class DataFolderBusy extends Error {}

/** Why a pinned knowledge file cannot be used. */
export class GenerationProblem extends Error {
	constructor(
		readonly condition: "missing" | "damaged" | "mismatched" | "unconverted",
	) {
		super(`The knowledge base is ${condition}`);
	}
}

/**
 * Hold this data folder's knowledge for one process while it is imported or upgraded. The lock is
 * SQLite's own, on an empty file, so the operating system releases it when its process dies.
 */
export async function withDataLock<T>(
	dbPath: string,
	work: () => Promise<T>,
	wait = 30_000,
): Promise<T> {
	const lock = new Sqlite(
		path.join(path.dirname(dbPath), "ancharr-knowledge.lock"),
		{ timeout: 0 },
	);
	try {
		for (const until = Date.now() + wait; ; await delay(100)) {
			try {
				lock.exec("BEGIN EXCLUSIVE");
				break;
			} catch (error) {
				if (!isBusy(error)) throw error;
				if (Date.now() >= until) throw new DataFolderBusy();
			}
		}
		return await work();
	} finally {
		lock.close();
	}
}

export function requireValid(condition: unknown): asserts condition {
	if (!condition) throw new Error("AKB verification failed");
}

function exists(file: string) {
	return !!fs.lstatSync(file, { throwIfNoEntry: false });
}

function regular(file: string) {
	const stat = fs.lstatSync(file);
	requireValid(stat.isFile() && stat.nlink === 1);
}

/** Another connection holds the file for a moment, such as a process that is just closing it. */
export function isBusy(error: unknown): boolean {
	const { code, cause } = (error ?? {}) as { code?: string; cause?: unknown };
	return (
		/^SQLITE_BUSY/.test(String(code)) || (cause !== undefined && isBusy(cause))
	);
}

/** SQLite itself read the file and found it broken. */
export function isCorrupt(error: unknown): boolean {
	const { code, cause } = (error ?? {}) as { code?: string; cause?: unknown };
	return (
		/^SQLITE_(CORRUPT|NOTADB|IOERR_CORRUPTFS)/.test(String(code)) ||
		(cause !== undefined && isCorrupt(cause))
	);
}

const refused =
	/^(E(ACCES|BUSY|DQUOT|IO|MFILE|NFILE|NOMEM|NOSPC|PERM|ROFS|STALE)|SQLITE_(AUTH|BUSY|CANTOPEN|FULL|IOERR|LOCKED|NOMEM|PERM|PROTOCOL|READONLY)(_\w+)?)$/;

/**
 * The system refused the access: a missing right, a full disk, an I/O error. That proves nothing
 * about the file, so it is never called damaged and nobody is told to restore a backup. A file that
 * is not there is no refusal.
 */
export function accessFailed(error: unknown): boolean {
	if (isCorrupt(error)) return false;
	const { code, cause } = (error ?? {}) as { code?: string; cause?: unknown };
	return (
		refused.test(String(code)) || (cause !== undefined && accessFailed(cause))
	);
}

/** How long to wait for that moment to pass, in milliseconds. */
export const busyWait = 2_000;

export function primaryFile(dbPath: string) {
	return path.join(path.dirname(dbPath), primary);
}

/** True when a knowledge file or any part of one is beside the database. */
export function primaryPresent(dbPath: string) {
	return ["", ...sidecars].some((s) => exists(primaryFile(dbPath) + s));
}

export function openFile(file: string, readonly: boolean) {
	regular(file);
	for (const suffix of sidecars) {
		// One look, because a process that closes the file removes these at any time.
		const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
		requireValid(!stat || (stat.isFile() && stat.nlink === 1));
	}
	return new Sqlite(file, { readonly, fileMustExist: true, timeout: busyWait });
}

function seed(db: Database.Database) {
	const seal = db
		.prepare<[], Omit<Marker, "file">>(
			"SELECT g.digest,g.schemaDigest,e.hash AS eventHash FROM ancharr_generation g JOIN akb_event e ON e.seq=g.head WHERE g.id=1",
		)
		.get();
	requireValid(seal);
	return seal;
}

/** Every schema this file has held, the one in force last. AKB never removes one. */
function schemas(db: Database.Database) {
	return db
		.prepare<[], { digest: string; body: string }>(
			"SELECT digest,body FROM akb_schema ORDER BY seq",
		)
		.all();
}

export function hasMarker(sqlite: Database.Database) {
	return !!sqlite
		.prepare(
			"SELECT 1 FROM main.sqlite_schema WHERE name='ancharr_akb_activation' COLLATE NOCASE",
		)
		.get();
}

/** The checked marker, with the schema its file holds now. */
function marker(sqlite: Database.Database, dbPath: string) {
	regular(dbPath);
	requireValid(fs.realpathSync(sqlite.name) === fs.realpathSync(dbPath));
	const rows = sqlite
		.prepare<[], Marker>(
			"SELECT file,digest,schemaDigest,eventHash FROM main.ancharr_akb_activation",
		)
		.all();
	const row = rows[0];
	requireValid(
		rows.length === 1 &&
			row.file === primary &&
			/^sha256:[a-f0-9]{64}$/.test(row.schemaDigest) &&
			[row.digest, row.eventHash].every((v) => /^[a-f0-9]{64}$/.test(v)),
	);
	const file = primaryFile(dbPath);
	if (!exists(file)) throw new GenerationProblem("missing");
	let seal: ReturnType<typeof seed>;
	let held: ReturnType<typeof schemas>;
	try {
		const db = openFile(file, true);
		try {
			seal = seed(db);
			held = schemas(db);
		} finally {
			db.close();
		}
	} catch (error) {
		if (isBusy(error)) throw new DataFolderBusy();
		if (accessFailed(error)) throw error;
		throw new GenerationProblem("damaged");
	}
	if (
		seal.digest !== row.digest ||
		// A generation re-seals its own schema first, then this marker follows. Until it does, it
		// names a schema the same file held before.
		!held.some(({ digest }) => digest === row.schemaDigest) ||
		seal.eventHash !== row.eventHash
	)
		throw new GenerationProblem("mismatched");
	return { ...row, seal, body: held.at(-1)?.body ?? "" };
}

/**
 * The knowledge file pinned by this database, or null before it has one. Throws when the two do
 * not belong together or the file is missing or damaged.
 */
export function activeGeneration(
	dbPath: string,
	sqlite: Database.Database,
): { file: string; digest: string } | null {
	if (!hasMarker(sqlite)) return null;
	try {
		const { digest } = marker(sqlite, dbPath);
		return { file: primaryFile(dbPath), digest };
	} catch (error) {
		throw error instanceof GenerationProblem ||
			error instanceof DataFolderBusy ||
			accessFailed(error)
			? error
			: new GenerationProblem("mismatched");
	}
}

function sync(file: string) {
	const fd = fs.openSync(file, "r");
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** A name no earlier copy has. Backups are never replaced or removed. */
export function backupName(prefix: string) {
	const time = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
	return `${prefix}-${time}-${randomUUID().slice(0, 8)}`;
}

export function backupRoot(dbPath: string) {
	const root = path.join(path.dirname(dbPath), backupFolder);
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	return root;
}

/**
 * Copy a database page by page, including committed pages still in its journal, and text files
 * into a new private folder. The folder gets its name only once the copy has been checked. Call it
 * with the data lock held. Returns the folder's name.
 */
export async function saveBackup(
	dbPath: string,
	prefix: string,
	source: { file: string; db: Database.Database },
	check: (copy: Database.Database) => void,
	texts: ReadonlyMap<string, string> = new Map(),
): Promise<string> {
	const root = backupRoot(dbPath);
	const name = backupName(prefix);
	const partial = path.join(root, `${name}.partial`);
	// Unfinished copies of a process that died. A finished backup never has this ending.
	for (const old of fs.readdirSync(root))
		if (old.endsWith(".partial"))
			fs.rmSync(path.join(root, old), { recursive: true, force: true });
	fs.mkdirSync(partial, { mode: 0o700 });
	try {
		const target = path.join(partial, source.file);
		fs.closeSync(fs.openSync(target, "wx", 0o600));
		await source.db.backup(target);
		const copy = new Sqlite(target, { fileMustExist: true, timeout: 0 });
		try {
			// Without its own journal files, a finished backup can be read and never written.
			requireValid(
				copy.pragma("journal_mode=DELETE", { simple: true }) === "delete",
			);
			requireValid(copy.pragma("integrity_check", { simple: true }) === "ok");
			check(copy);
		} finally {
			copy.close();
		}
		sync(target);
		for (const [file, text] of texts) {
			const saved = path.join(partial, file);
			fs.writeFileSync(saved, text, { flag: "wx", mode: 0o600, flush: true });
			requireValid(fs.readFileSync(saved, "utf8") === text);
		}
		sync(partial);
		fs.renameSync(partial, path.join(root, name));
	} catch (error) {
		fs.rmSync(partial, { recursive: true, force: true });
		throw error;
	}
	sync(root);
	return name;
}

/** Pin a verified knowledge file. `finish` shares the transaction, so both happen or neither. */
export function commitGeneration(
	dbPath: string,
	sqlite: Database.Database,
	finish: () => void = () => undefined,
) {
	sqlite
		.transaction(() => {
			requireValid(!hasMarker(sqlite));
			const db = openFile(primaryFile(dbPath), true);
			let seal: ReturnType<typeof seed>;
			try {
				seal = seed(db);
			} finally {
				db.close();
			}
			sqlite.exec(
				"CREATE TABLE ancharr_akb_activation (id INTEGER PRIMARY KEY CHECK(id=1),file TEXT NOT NULL,digest TEXT NOT NULL,schemaDigest TEXT NOT NULL,eventHash TEXT NOT NULL) STRICT",
			);
			sqlite
				.prepare(
					"INSERT INTO ancharr_akb_activation VALUES(1,@file,@digest,@schemaDigest,@eventHash)",
				)
				.run({ file: primary, ...seal });
			finish();
			marker(sqlite, dbPath);
		})
		.immediate();
}

/** Exactly the records that were imported, whatever has changed in the knowledge base since. */
export function importedArchive(dbPath: string): KnowledgeArchive {
	const db = openFile(primaryFile(dbPath), true);
	try {
		const rows = db
			.prepare<
				[],
				{ key: string; kind: string; title: string; tags: string; data: string }
			>(
				"SELECT e.key,e.kind,r.title,r.tags,r.data FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id JOIN akb_changeset c ON c.id=r.changeset_id WHERE e.space='main' AND c.published_seq=(SELECT head FROM ancharr_generation WHERE id=1)",
			)
			.all();
		return decodePrimary(
			rows.map(({ tags, data, ...row }) => ({
				...row,
				tags: JSON.parse(tags),
				data: JSON.parse(data),
			})),
		);
	} finally {
		db.close();
	}
}

/** Create the knowledge file for a database that has none, holding exactly this archive. */
export async function createGeneration(
	dbPath: string,
	sqlite: Database.Database,
	archive: KnowledgeArchive,
	finish?: () => void,
) {
	const digest = archiveDigest(archive);
	await prepareGeneration(primaryFile(dbPath), archive, digest);
	commitGeneration(dbPath, sqlite, finish);
}

/**
 * Bring the knowledge file from an earlier release to this release's schema, after copying it. The
 * file commits first and the marker follows, so a process that dies between the two finishes on
 * its next start. What the file holds decides, never the marker or the installed AKB core.
 */
export async function upgradeGeneration(
	dbPath: string,
	sqlite: Database.Database,
): Promise<boolean> {
	const { digest, schemaDigest: named, seal, body } = marker(sqlite, dbPath);
	let { schemaDigest } = seal;
	if (isEarlierSchema(body)) {
		const file = primaryFile(dbPath);
		const db = openFile(file, false);
		try {
			await saveBackup(
				dbPath,
				"before-schema-upgrade",
				{ file: primary, db },
				(copy) =>
					requireValid(JSON.stringify(seed(copy)) === JSON.stringify(seal)),
			);
		} finally {
			db.close();
		}
		schemaDigest = await migrateGeneration(file, digest);
	}
	if (schemaDigest === named) return false;
	sqlite
		.prepare("UPDATE ancharr_akb_activation SET schemaDigest=? WHERE id=1")
		.run(schemaDigest);
	return true;
}

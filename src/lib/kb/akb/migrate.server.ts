import fs from "node:fs";
import path from "node:path";
import {
	Akb,
	AkbError,
	type Bundle,
	type BundleEntry,
	betterSqlite3,
	type Driver,
	type ImportPlan,
	importBundle,
	parseSchema,
} from "akb-core";
import Database from "better-sqlite3";
import { dbPath } from "#/db";
import { authReady } from "#/lib/better-auth.server";
import type { KnowledgeArchive } from "../archive";
import { kbSyncActor } from "./actors.server";
import schemaYaml from "./ancharr.schema.yaml?raw";
import { planMirror, type SkippedEntry } from "./mapping";

export const ancharrSchema = parseSchema(schemaYaml);

/**
 * akb has its own file beside Ancharr's database, in the same /data volume. Sharing one file
 * deadlocks: akb holds a write open across awaits while a synchronous better-sqlite3 write on
 * another connection spins in busy_timeout on the same thread.
 */
export function akbPath(): string {
	return path.join(path.dirname(dbPath), "akb.db");
}

// Ancharr's own bookkeeping in akb.db: the archive revision akb last mirrored, and what it left out.
const MIRROR_TABLE =
	"CREATE TABLE IF NOT EXISTS ancharr_akb_mirror (id INTEGER PRIMARY KEY CHECK (id = 1), revision TEXT NOT NULL, skipped TEXT NOT NULL DEFAULT '[]')";

export interface AkbStore {
	kb: Akb;
	/** The archive revision akb holds, or null when it has never been filled. */
	revision(): Promise<string | null>;
	/** Entries the last mirror left out. */
	skipped(): Promise<SkippedEntry[]>;
	setRevision(revision: string, skipped: SkippedEntry[]): Promise<void>;
}

async function open(file: string): Promise<AkbStore> {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// No wait here: a lock held by another process fails at once and the next mirror retries,
	// instead of akb's own retries holding the thread in 200 ms busy waits for about 15 seconds.
	const db = new Database(file, { timeout: 0 });
	try {
		db.exec("BEGIN IMMEDIATE; ROLLBACK");
		const driver: Driver = betterSqlite3(db);
		// akb sets a 200 ms busy_timeout, which blocks the thread on each retry under a lock;
		// with none, its retries are async pauses and requests keep running.
		db.pragma("busy_timeout = 0");
		const kb = await Akb.open(driver, { schema: ancharrSchema, migrate: true });
		// A store from an older akb layout can open and then fail on its first read; checking it
		// now sends it to the rebuild instead.
		const problems = await kb.verifyIntegrity().catch(async (error) => {
			await kb.close();
			throw error;
		});
		if (problems.length) {
			await kb.close();
			throw Object.assign(new Error("akb store failed its integrity check"), {
				code: "AKB_INTEGRITY",
			});
		}
		// Through akb's driver, so these statements take their turn with akb's own transactions.
		await driver.write((sql) => sql.script(MIRROR_TABLE));
		const row = async () =>
			(
				await driver.read((sql) =>
					sql.all(
						"SELECT revision, skipped FROM ancharr_akb_mirror WHERE id = 1",
					),
				)
			)[0] as { revision: string; skipped: string } | undefined;
		return {
			kb,
			revision: async () => (await row())?.revision ?? null,
			skipped: async () => JSON.parse((await row())?.skipped ?? "[]"),
			setRevision: async (revision, skipped) => {
				await driver.write((sql) =>
					sql.all(
						"INSERT INTO ancharr_akb_mirror (id, revision, skipped) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, skipped = excluded.skipped",
						[revision, JSON.stringify(skipped)],
					),
				);
			},
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

// Tables the akb-core 0.2.2 layout has and the 0.2.0 test build did not. Update this with every
// akb layout change, or stores from the older layout will not be recognised and rebuilt.
const CURRENT_TABLES = ["akb_identity", "akb_successor"];

/**
 * True only when the error or the file itself proves akb.db is bad: not a database, corrupt,
 * failing akb's integrity check, or an older akb layout. Busy, locked, full, read-only and other
 * I/O errors prove nothing about the file, so they never cause a rebuild.
 */
function provenBad(file: string, error: unknown): boolean {
	const code = (error as { code?: unknown }).code;
	if (code === "AKB_INTEGRITY" || code === "SQLITE_NOTADB") return true;
	if (typeof code === "string" && code.startsWith("SQLITE_CORRUPT"))
		return true;
	if (code !== "SQLITE_ERROR") return false;
	try {
		const db = new Database(file, { readonly: true, fileMustExist: true });
		try {
			const tables = new Set(
				db
					.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
					.all()
					.map((r) => (r as { name: string }).name),
			);
			return (
				tables.has("akb_meta") && CURRENT_TABLES.some((t) => !tables.has(t))
			);
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

/**
 * akb only mirrors the archive this slice, so a store proven bad is set aside and started again;
 * the next mirror refills it. Any other failure leaves the file alone and rejects, and the next
 * mirror retries. An older set-aside copy is removed only once the new store has opened.
 */
async function openOrRebuild(file: string): Promise<AkbStore> {
	try {
		return await open(file);
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		const label = typeof code === "string" ? code : "error";
		if (!provenBad(file, error)) {
			console.error("akb store could not open, will retry:", label);
			throw error;
		}
		console.error("akb store unreadable, rebuilding from the archive:", label);
		const dir = path.dirname(file);
		const base = path.basename(file);
		const asideName = `${base}.broken-${Date.now()}`;
		for (const suffix of ["", "-wal", "-shm"])
			if (fs.existsSync(file + suffix))
				fs.renameSync(file + suffix, path.join(dir, asideName + suffix));
		const rebuilt = await open(file);
		for (const old of fs.readdirSync(dir))
			if (old.startsWith(`${base}.broken-`) && !old.startsWith(asideName))
				fs.rmSync(path.join(dir, old), { force: true });
		return rebuilt;
	}
}

let store: Promise<AkbStore> | undefined;
let opened: AkbStore | undefined;

/** The store if it is already open; never waits for one. */
export function openedStore(): AkbStore | undefined {
	return opened;
}

/**
 * The shared store, opened once and only after Better Auth has migrated, so akb never competes
 * with sign-in setup at boot. Awaiting authReady here cannot change how authReady settles.
 */
export function akbStoreState(): Promise<AkbStore> {
	if (!store) {
		const opening = authReady
			.catch(() => {})
			.then(() => openOrRebuild(akbPath()));
		store = opening;
		opening.then(
			(s) => {
				if (store === opening) opened = s;
			},
			// A failed open is retried by the next caller instead of cached.
			() => {
				if (store === opening) store = undefined;
			},
		);
	}
	return store;
}

export async function akbStore(): Promise<Akb> {
	return (await akbStoreState()).kb;
}

/** Closes the store if it was opened; the next caller opens it again. */
export async function closeAkbStore(): Promise<void> {
	const open = store;
	store = undefined;
	opened = undefined;
	const closing = await open?.catch(() => undefined);
	await closing?.kb.close();
}

export interface MigrationResult {
	applied: boolean;
	status: "published" | "pending" | null;
	counts: Record<keyof ImportPlan, number>;
	plan: ImportPlan;
	/** Entries left out because akb would refuse them; the rest are mirrored. */
	skipped: SkippedEntry[];
}

/**
 * Brings the archive into akb as a system import. The archive wins where both changed, and
 * entries it no longer holds are retired. A dry run, or an archive akb already matches, writes nothing.
 */
export async function migrateArchive(
	archive: KnowledgeArchive,
	{ dryRun = false, kb }: { dryRun?: boolean; kb?: Akb } = {},
): Promise<MigrationResult> {
	const target = kb ?? (await akbStore());
	const { bundle, skipped } = planMirror(archive);
	for (;;) {
		try {
			return await mirrorBundle(target, bundle, skipped, dryRun);
		} catch (error) {
			// akb's own name check is the authority: leave out what it refuses and try the rest.
			const refused = refusedEntry(error, bundle.entries);
			if (!refused) throw error;
			bundle.entries = bundle.entries.filter((e) => e !== refused);
			skipped.push({ key: refused.key, reason: "versioned-name" });
		}
	}
}

/** The entry whose key, title, tag or named field holds the name a VERSIONED_NAME error found. */
function refusedEntry(error: unknown, entries: BundleEntry[]) {
	if (!(error instanceof AkbError) || error.code !== "VERSIONED_NAME") return;
	const { found, in: field } = (error.detail ?? {}) as {
		found?: unknown;
		in?: unknown;
	};
	if (typeof found !== "string" || !found || typeof field !== "string") return;
	// The whole found part, so "v2" never matches "v2ray".
	const part = new RegExp(
		`(?<![a-z0-9])${found.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`,
		"i",
	);
	const names = (e: BundleEntry): unknown[] =>
		field === "key"
			? [e.key]
			: field === "title"
				? [e.title]
				: field === "tag"
					? (e.tags ?? [])
					: [(e.data as Record<string, unknown> | undefined)?.[field]];
	return entries.find((e) =>
		names(e).some((v) => typeof v === "string" && part.test(v)),
	);
}

async function mirrorBundle(
	target: Akb,
	bundle: Bundle,
	skipped: SkippedEntry[],
	dryRun: boolean,
): Promise<MigrationResult> {
	const options = {
		conflicts: "theirs",
		prune: true,
		reason: "Mirror the Ancharr knowledge archive",
	} as const;
	const actor = kbSyncActor();
	const { plan } = await importBundle(target, actor, bundle, {
		...options,
		dryRun: true,
	});
	const counts = Object.fromEntries(
		Object.entries(plan).map(([k, v]) => [k, v.length]),
	) as MigrationResult["counts"];
	if (dryRun || !(counts.create || counts.update || counts.dropped))
		return { applied: false, status: null, counts, plan, skipped };
	const { plan: applied, result } = await importBundle(
		target,
		actor,
		bundle,
		options,
	);
	return {
		applied: true,
		status: result?.status ?? null,
		counts,
		plan: applied,
		skipped,
	};
}

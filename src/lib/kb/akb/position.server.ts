import type { Akb } from "@cleocode/akb-core";
import type Database from "better-sqlite3";
import { GenerationProblem } from "./activation.server";
import { readStore } from "./generation.server";
import { recordKnowledgeEvent } from "./notices.server";

/**
 * How far the knowledge file had come when this database last looked: AKB's last event, whose hash
 * covers every event before it. It is written after AKB commits, so it may lag behind the file but
 * never lead it. A file without that event is therefore from an earlier backup.
 */
interface Position {
	seq: number;
	hash: string;
	at: string;
}

const stored = (sqlite: Database.Database) => {
	sqlite.exec(
		"CREATE TABLE IF NOT EXISTS ancharr_akb_position (id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER NOT NULL, hash TEXT NOT NULL, at TEXT NOT NULL)",
	);
	return sqlite
		.prepare<[], Position>("SELECT seq,hash,at FROM ancharr_akb_position")
		.get();
};

async function reached(kb: Akb): Promise<Position> {
	const [last] = await readStore(
		kb,
		"SELECT seq,hash,at FROM akb_event ORDER BY seq DESC LIMIT 1",
	);
	if (!last) throw new GenerationProblem("mismatched");
	return last as Position;
}

function put(sqlite: Database.Database, { seq, hash, at }: Position) {
	sqlite
		.prepare("INSERT OR REPLACE INTO ancharr_akb_position VALUES (1,?,?,?)")
		.run(seq, hash, at);
}

/** Open files whose check could not be finished. Nothing is published to one before it is. */
const unsettled = new WeakSet<Akb>();

/** Say once that this file is older, and let the note follow it. False if the note has moved on. */
function tell(
	sqlite: Database.Database,
	{ known, last }: { known: Position; last: Position },
) {
	return sqlite
		.transaction(() => {
			// Another process that opened the same file has told it already.
			if (stored(sqlite)?.hash !== known.hash) return false;
			recordKnowledgeEvent(sqlite, {
				action: "kb.earlier_backup",
				detail: `The knowledge base file is from an earlier backup. Its last change is from ${last.at}; changes up to ${known.at} had been saved.`,
				notice: {
					kind: "earlier-backup",
					count: 0,
					detail: [last.at, known.at],
				},
			});
			put(sqlite, last);
			return true;
		})
		.immediate();
}

/** Remember how far the file has come. A change is saved without this, so it never fails one. */
export async function savePosition(sqlite: Database.Database, kb: Akb) {
	if (unsettled.has(kb)) return;
	try {
		const last = await reached(kb);
		sqlite
			.transaction(() => {
				if ((stored(sqlite)?.seq ?? 0) < last.seq) put(sqlite, last);
			})
			.immediate();
	} catch {
		console.error("[ancharr] Could not note how far the knowledge base is");
	}
}

/** Whether the file fits the note. False when another process moved the note meanwhile. */
async function compare(sqlite: Database.Database, kb: Akb): Promise<boolean> {
	// Read before the file: another process may publish and note it in between.
	const known = stored(sqlite);
	if (!known) return true;
	const [same] = await readStore(kb, "SELECT hash FROM akb_event WHERE seq=?", [
		known.seq,
	]);
	if (same?.hash === known.hash) return true;
	if (same) {
		// A process that opened this older file first moves the note before it publishes, so a second
		// look shows whether this is another history. It only reads: it must work on a full disk.
		if (stored(sqlite)?.hash !== known.hash) return false;
		throw new GenerationProblem("mismatched");
	}
	return tell(sqlite, { known, last: await reached(kb) });
}

async function settle(sqlite: Database.Database, kb: Akb) {
	for (let attempt = 0; attempt < 3; attempt++)
		if (await compare(sqlite, kb)) return;
	throw new Error("The note keeps moving");
}

/**
 * Finish a check that failed when the file was opened. Every write asks for it first and is
 * refused if this throws: a change published to an older file before the note has moved would
 * look like another history from the next start on.
 */
export async function finishCheck(sqlite: Database.Database, kb: Akb) {
	if (!unsettled.has(kb)) return;
	await settle(sqlite, kb);
	unsettled.delete(kb);
}

/**
 * Compare a file that was just opened with what this database saw last. A file from an earlier
 * backup is used, and an administrator is told once. One with another history is refused. A note
 * that cannot be read or written keeps reading open: the next write or start looks again.
 */
export async function checkPosition(sqlite: Database.Database, kb: Akb) {
	try {
		await settle(sqlite, kb);
		return;
	} catch (error) {
		if (error instanceof GenerationProblem) throw error;
	}
	unsettled.add(kb);
	console.error("[ancharr] Could not check how far the knowledge base is");
}

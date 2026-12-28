import fs from "node:fs";
import path from "node:path";
import { type Actor, type Akb, AkbError } from "@cleocode/akb-core";
import {
	currentOrganization,
	HOME_ORGANIZATION,
	organizationDbPath,
	sqlite,
} from "#/db";
import { notesRead, signedInUserId } from "#/lib/audit-context.server";
import type { KnowledgeArchive } from "../archive";
import { assistantBlock, isUnconfirmed } from "../unconfirmed";
import {
	accessFailed,
	activeGeneration,
	backupFolder,
	DataFolderBusy,
	GenerationProblem,
	isBusy,
	upgradeGeneration,
	withDataLock,
} from "./activation.server";
import { clearFailure, noteFailure } from "./failure-note.server";
import { archiveDigest, openGeneration } from "./generation.server";
import {
	ImportFailure,
	importPrevious,
	importRefusal,
} from "./import-previous.server";
import { recordKnowledgeEvent } from "./notices.server";
import { checkPosition, finishCheck, savePosition } from "./position.server";
import { entryKey, NETWORK, PROVENANCE } from "./primary-mapping.server";
import {
	type projectArchive,
	readPrimaryProjection,
} from "./projection.server";
import { KnowledgeUnavailable } from "./store-status.server";

type Snapshot = ReturnType<typeof projectArchive>;
interface State {
	archive: KnowledgeArchive;
	snapshot: Snapshot;
	expected: string;
	/** Revision in force of every shared entry, by key. */
	revisions: ReadonlyMap<string, number>;
}
export interface PrimaryRuntime extends State {
	kb: Akb;
	refresh: () => Promise<void>;
}

/**
 * The server build holds this module twice: once for startup plugins and once for routes. Both
 * open the same file, so they share one queue, and a reason or a retry seen by one counts for both.
 */
interface Shared {
	tail: Promise<unknown>;
	/** Why the import was refused. Kept until an admin tries again, so no request repeats it. */
	failure?: string;
	/** The note of an earlier start, or of a backup, is gone. */
	begun?: boolean;
	/** Another process held the folder last time. Try again at once instead of waiting for it. */
	busy?: boolean;
	/** Calls made so far, and how many of them share the last wait for that process. */
	calls?: number;
	waited?: number;
	closers: Set<() => Promise<void>>;
	/** The records as last read or written by either copy, so neither reads older ones. */
	published?: State & {
		head: number;
		readerId: string;
		rows: Map<string, unknown>;
	};
}
const registry = globalThis as typeof globalThis & {
	__ancharrKnowledge?: Map<string, Shared>;
};
registry.__ancharrKnowledge ??= new Map();
const files = registry.__ancharrKnowledge;

/** One organization's knowledge file, as this copy of the module holds it. */
interface Opened {
	dbPath: string;
	shared: Shared;
	selected?: { file: string; digest: string };
	store?: Akb;
	close: () => Promise<void>;
}
const openedFiles = new Map<string, Opened>();

/** The current organization's. No function reads another's, and each has its own queue. */
function here(): Opened {
	const dbPath = organizationDbPath();
	const known = openedFiles.get(dbPath);
	if (known) return known;
	const shared: Shared = files.get(dbPath) ?? {
		tail: Promise.resolve(),
		closers: new Set(),
	};
	files.set(dbPath, shared);
	// Another copy, working for another organization, may be the one that calls close.
	const opened: Opened = { dbPath, shared, close: () => close(opened) };
	openedFiles.set(dbPath, opened);
	return opened;
}

function current() {
	const { shared } = here();
	const { published } = shared;
	if (!published)
		throw shared.failure
			? KnowledgeUnavailable.because(shared.failure)
			: new KnowledgeUnavailable("The knowledge base is not open.");
	return published;
}

// Never hand a mutable reference to the cache to a planner or a transport.
export function primarySnapshot(): Snapshot {
	return structuredClone(current().snapshot);
}
export function primaryArchive(): KnowledgeArchive {
	return structuredClone(current().archive);
}

export function primaryCounts({ inventory, facts } = current().archive) {
	return {
		hostsCount: inventory.hosts?.length ?? 0,
		servicesCount: inventory.services?.length ?? 0,
		factsCount: facts.length,
	};
}

function reader(): Actor {
	const id = signedInUserId();
	return {
		id: id ? `user:${id}` : "ancharr-primary-reader",
		kind: id ? "human" : "system",
		roles: ["reader"],
		spaces: ["main"],
		audience: "internal",
	};
}

function ordered<T>(work: (call: number) => Promise<T>) {
	const { shared } = here();
	const call = (shared.calls ?? 0) + 1;
	shared.calls = call;
	const result = shared.tail.then(() => work(call));
	shared.tail = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

async function close(opened: Opened) {
	const { shared, store: kb } = opened;
	opened.store = undefined;
	shared.published = undefined;
	shared.closers.delete(opened.close);
	await kb?.close();
}

/** Wait for every queued read and write, then close each open copy. */
export function closePrimary() {
	const { shared } = here();
	return ordered(async () => {
		shared.failure = undefined;
		for (const closer of [...shared.closers]) await closer();
	});
}

/** NFS, the three SMB file systems and 9p, as Linux numbers them. */
const networkShares = new Set([
	0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x01021997,
]);
/** FUSE, which Unraid's /mnt/user and other combined folders use. */
const fuse = 0x65735546;

/** Say once that this folder may not keep file locks. Only advice: it never closes anything. */
function warnNetworkShare(file: string) {
	try {
		const type = Number(fs.statfsSync(path.dirname(file)).type) >>> 0;
		const kind = networkShares.has(type)
			? ("network-share" as const)
			: type === fuse
				? ("fuse-folder" as const)
				: undefined;
		const action =
			kind === "fuse-folder" ? "kb.fuse_folder" : "kb.network_share";
		if (
			kind &&
			!sqlite.prepare("SELECT 1 FROM audit_log WHERE action=?").get(action)
		)
			recordKnowledgeEvent(sqlite, {
				action,
				detail:
					kind === "fuse-folder"
						? "The data folder is on a combined (FUSE) folder."
						: "The data folder is on a network share.",
				notice: { kind, count: 0, detail: [] },
			});
	} catch {
		console.error("[ancharr] Could not check the data folder's file system");
	}
}

/** Find this database's knowledge file, creating or importing it on the very first start. */
function select() {
	const { shared } = here();
	// Asking for the name opens the database, which creates the file of a new organization.
	const real = fs.realpathSync(sqlite.name);
	return withDataLock(
		real,
		async () => {
			await importPrevious(
				real,
				sqlite,
				// An earlier release's folder has the home organization's records. Others start empty.
				currentOrganization() === HOME_ORGANIZATION
					? path.resolve(process.env.ANCHARR_KB_DIR || "./kb/local")
					: path.join(path.dirname(real), "kb"),
			);
			if (!activeGeneration(real, sqlite))
				throw new Error("Missing AKB generation");
			await upgradeGeneration(real, sqlite);
			const active = activeGeneration(real, sqlite);
			if (!active) throw new Error("Missing AKB generation");
			warnNetworkShare(real);
			return active;
		},
		shared.busy ? 0 : undefined,
	);
}

/** Which condition closed the knowledge base, for the owner. */
function closedReason(error: unknown) {
	if (!(error instanceof GenerationProblem)) return undefined;
	if (error.condition === "unconverted")
		return "This knowledge base was made by another version of Ancharr and needs a conversion. Ancharr did not change it. Start the version that made it, or restore the data folder from a backup of this version.";
	const why = {
		missing: "The knowledge base file is missing.",
		damaged: "The knowledge base file is damaged.",
		mismatched: "The knowledge base file does not belong to this database.",
	}[error.condition];
	const folder = path.join(path.dirname(here().dbPath), backupFolder);
	const copies =
		fs.existsSync(folder) && fs.readdirSync(folder).length
			? ` Ancharr's own earlier copies are in the data folder, under ${backupFolder}.`
			: "";
	return `${why} Ancharr did not change it. Restore the data folder from one backup, then try again.${copies}`;
}

/** AKB reads only its own table format, and names a store of any other. */
function otherFormat({ cause }: { cause?: unknown }) {
	return cause instanceof AkbError && cause.code === "STORE_FORMAT";
}

/** The store opened, but another writer moved the head during every attempt. */
export class KnowledgeBusy extends KnowledgeUnavailable {
	constructor() {
		super("Knowledge is changing. Try again.");
	}
}

async function refresh(
	call = Number.POSITIVE_INFINITY,
	mode: "live" | "snapshot" | "trailing" | "health" = "live",
) {
	const opened = here();
	const { dbPath, shared } = opened;
	if (shared.failure) throw KnowledgeUnavailable.because(shared.failure);
	// Queued while an earlier call waited for another process in vain. One wait answers them all.
	if (call <= (shared.waited ?? 0))
		throw KnowledgeUnavailable.because(new ImportFailure("busy").message);
	if (!shared.begun) clearFailure(dbPath);
	shared.begun = true;
	try {
		opened.selected ??= await select();
		const { selected } = opened;
		shared.busy = false;
		if (
			activeGeneration(fs.realpathSync(dbPath), sqlite)?.digest !==
			selected.digest
		)
			throw new Error("Missing AKB generation");
		if (!opened.store) {
			opened.store = await openGeneration(selected.file, selected.digest).catch(
				(error: Error) => {
					if (isBusy(error)) throw new DataFolderBusy();
					if (accessFailed(error)) throw error;
					throw new GenerationProblem(
						otherFormat(error) ? "unconverted" : "damaged",
					);
				},
			);
			shared.closers.add(opened.close);
			await checkPosition(sqlite, opened.store);
		}
		const kb = opened.store;
		const actor = reader();
		for (let attempt = 0; attempt < 3; attempt++) {
			const head = await kb.head();
			if (shared.published?.head === head) return kb;
			const { archive, entries, snapshot } = await readPrimaryProjection(
				kb,
				actor,
			);
			const listed = await kb.list(actor, {
				spaces: ["main"],
				limit: 1_000_000,
			});
			// Another process can publish between export and list. Never combine
			// the old text and provenance with a new revision or a retirement.
			if ((await kb.head()) !== head) continue;
			const state = {
				archive,
				snapshot,
				expected: archiveDigest(archive),
				revisions: new Map(
					listed.map(({ key, citation }) => [
						key,
						Number(citation.slice(citation.lastIndexOf("@") + 1)),
					]),
				),
			};
			const rows = indexRows(snapshot);
			// Export includes scheduled entries. Only a revision in force for this reader
			// may mark a projected record as coming from the assistant.
			for (const { key, data } of entries) {
				const provenance = data[PROVENANCE];
				if (!provenance || !state.revisions.has(key)) continue;
				const row = rows.get(key);
				if (row) Object.assign(row, { provenance });
			}
			shared.published = { ...state, rows, head, readerId: actor.id };
			await savePosition(sqlite, kb);
			clearFailure(dbPath);
			return kb;
		}
		// The work has settled. A moving head during cleanup must not invite a
		// second write or replace the original error. Discard any pre-write snapshot.
		if (mode === "trailing") {
			shared.published = undefined;
			return kb;
		}
		// A status-only probe may report an already open store. It returns no records.
		if (mode === "health" && shared.published) return kb;
		// Only a standalone snapshot can reuse an earlier read by the same reader.
		// A writer, live query or verification must never act on it.
		if (mode === "snapshot" && shared.published?.readerId === actor.id)
			return kb;
	} catch (error) {
		await opened.close();
		opened.selected = undefined;
		noteFailure(dbPath, error);
		const refused = importRefusal(error);
		if (!refused) throw KnowledgeUnavailable.because(closedReason(error));
		if (!shared.busy) console.error(`[ancharr] ${refused.message}`);
		// Another process lets go by itself, so only a refusal that stays true is kept.
		shared.busy = refused.reason === "busy";
		if (shared.busy) shared.waited = shared.calls;
		else shared.failure = refused.message;
		throw KnowledgeUnavailable.because(refused.message);
	}
	// A moving head is temporary. Keep the last complete snapshot and retry on the next access.
	throw new KnowledgeBusy();
}

export function ensureKnowledgeBaseForHealth(): Promise<void> {
	return ordered(async (call) => {
		await refresh(call, "health");
	});
}

export function ensurePrimary(
	mode: "live" | "snapshot" = "snapshot",
): Promise<void> {
	return ordered(async (call) => {
		await refresh(call, mode);
	});
}

/** An admin asked to try the import or the open again. */
export function retryPrimary(): Promise<void> {
	const { shared } = here();
	return ordered(async (call) => {
		shared.failure = undefined;
		await refresh(call);
	});
}

/** Serialize the entire read/compare/submit cycle, including owner review and any failed read-back. */
export function withPrimary<T>(
	work: (runtime: PrimaryRuntime) => Promise<T>,
): Promise<T> {
	const { shared } = here();
	return ordered(async (call) => {
		const kb = await refresh(call);
		await finishCheck(sqlite, kb).catch(() => {
			throw new KnowledgeUnavailable(
				"Ancharr could not save this right now. Try again.",
			);
		});
		let reloadFailed = false;
		const reload = async () => {
			try {
				await refresh();
				reloadFailed = false;
			} catch (error) {
				// Even if the caller handles the refusal, a write may have committed.
				shared.published = undefined;
				reloadFailed = true;
				throw error;
			}
		};
		try {
			return await work({
				kb,
				archive: primaryArchive(),
				expected: current().expected,
				revisions: current().revisions,
				snapshot: primarySnapshot(),
				refresh: reload,
			});
		} finally {
			// A failed explicit readback already spent its attempts.
			if (!reloadFailed) await refresh(undefined, "trailing");
		}
	});
}

function readShared<T>(actor: Actor, work: (kb: Akb) => Promise<T>) {
	return ordered(async (call) => {
		if (
			actor.spaces?.length !== 1 ||
			actor.spaces[0] !== "main" ||
			actor.audience !== "internal"
		)
			throw new Error("Shared knowledge is unavailable");
		const kb: Akb = await refresh(call);
		kb.assertActor(actor);
		return work(kb);
	});
}

export function primaryRevision(actor: Actor) {
	return readShared(actor, async () => current().expected);
}

/** Index the projected rows by stable key. Export order differs from inventory and slug order. */
function indexRows(snapshot: Snapshot) {
	const rows = new Map<string, unknown>();
	if (snapshot.network) rows.set(NETWORK, snapshot.network);
	for (const host of snapshot.hosts)
		rows.set(entryKey("host", [host.id]), host);
	for (const service of snapshot.services)
		rows.set(entryKey("service", [service.id]), service);
	for (const link of snapshot.links)
		rows.set(
			entryKey("link", [link.fromHostId, link.toHostId, link.linkType]),
			link,
		);
	for (const fact of snapshot.facts)
		rows.set(entryKey("article", [fact.slug]), fact);
	return rows;
}

/** Supplement the facade's substring and storage matches with scoped AKB search hits. */
export async function primarySearch(
	query: string,
	actor: Actor = reader(),
	kind?: string,
) {
	return readShared(actor, async (kb) => {
		const state = current();
		const found = new Set<unknown>();
		if (query.trim()) {
			const hits = await kb.search(actor, query, {
				spaces: ["main"],
				limit: 100,
				kind,
			});
			for (const { key } of hits)
				if (state.rows.has(key)) found.add(state.rows.get(key));
		}
		// Clone together so the hit set refers to the returned rows and cannot mutate the cache.
		return structuredClone({ snapshot: state.snapshot, found });
	});
}

export async function primaryContext(actor: Actor = reader(), query = "") {
	// Loaded here because that module needs this one.
	const { datedReadings, readingTitles } = await import(
		"./provider-sync.server"
	);
	return readShared(actor, async (kb) => {
		const { snapshot } = current();
		const { network, hosts, services, facts } = snapshot;
		// What this home is, whatever was asked: a question that matches nothing still needs it.
		const overview =
			[
				network?.domain,
				...hosts.slice(0, 4).map((h) => h.name),
				...services.slice(0, 4).map((s) => s.name),
				...facts.slice(0, 4).map((f) => f.title),
			]
				.join(" ")
				.trim() || "network";
		const asked = query.trim();
		const syncedTerms = asked ? "" : readingTitles(6).join(" ").trim();
		const dated = datedReadings();
		const entries = new Set<string>();
		const cited = new Set<string>();
		const passes: readonly (readonly [string, number])[] = asked
			? [
					[asked, 1300],
					[overview, 500],
				]
			: syncedTerms
				? [
						[overview, 1400],
						[syncedTerms, 400],
					]
				: [[overview, 1800]];
		for (const [terms, budget] of passes) {
			const { text, citations } = await kb.context(actor, {
				query: terms.slice(0, 512),
				budget,
				spaces: ["main"],
			});
			if (text && !citations.length)
				throw new Error("AKB context is no longer current");
			// One entry per block. Both passes may find the same one.
			for (const entry of text.split("\n\n"))
				if (entry) entries.add(dated(entry));
			for (const citation of citations) cited.add(citation);
		}
		// AKB writes one entry as its citation, title and a line of JSON. What no person confirmed
		// leaves the shared part and goes into the assistant's own block.
		const { rows } = current();
		const notes: { ref: string; text: string }[] = [];
		for (const entry of entries) {
			const key = /^\[([^\]@]+)@\d+\]/.exec(entry)?.[1] ?? "";
			const row = rows.get(key);
			if (!row || !isUnconfirmed(row)) continue;
			entries.delete(entry);
			const { slug, id } = row as { slug?: string; id?: string };
			notes.push({ ref: slug ?? id ?? key, text: entry });
		}
		notesRead(notes.map(({ ref }) => ref));
		if (cited.size) {
			const { ok } = await kb.check(actor, {
				citations: [...cited],
				reference: "ancharr:context",
			});
			if (!ok) throw new Error("AKB context is no longer current");
		}
		const block = assistantBlock(notes.map(({ text }) => text)).slice(0, 4096);
		const shared = [
			"# Ancharr Homelab Knowledge Base — Live Context Pack",
			`AKB · ${hosts.length} hosts · ${services.length} services · ${facts.length} facts`,
			...entries,
		]
			.join("\n\n")
			.slice(0, block ? 8190 - block.length : 8192);
		return block ? `${shared}\n\n${block}` : shared;
	});
}

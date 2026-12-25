import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import {
	archiveProblem,
	type KnowledgeArchive,
	parseKnowledgeArchive,
} from "../archive";
import {
	accessFailed,
	activeGeneration,
	backupFolder,
	backupName,
	backupRoot,
	commitGeneration,
	createGeneration,
	DataFolderBusy,
	hasMarker,
	importedArchive,
	openFile,
	primaryFile,
	primaryPresent,
	requireValid,
	saveBackup,
	sidecars,
} from "./activation.server";
import { archiveDigest } from "./generation.server";
import { describeSkipped, type Skipped } from "./import-words";
import { recordKnowledgeEvent } from "./notices.server";
import { projectArchive } from "./projection.server";

// The one-way import of what releases before 0.4.0 stored: tables in the app database and JSON
// files in the knowledge folder. Nothing else in Ancharr knows either of them.

/** Children first, so no row is removed through a foreign key. */
const tables = [
	"kb_facts",
	"kb_links",
	"services",
	"kb_volumes",
	"kb_drives",
	"hosts",
	"kb_networks",
] as const;
type Table = (typeof tables)[number];
type Row = Record<string, string | number | null>;

const reasons = {
	files:
		"A file in the knowledge folder could not be read. In Docker that folder is /kb, otherwise the one set as ANCHARR_KB_DIR. Correct the file, or move it out of the folder and keep it. Then try again. Nothing was changed.",
	space:
		"There is not enough free disk space to back up and import your knowledge. Free some space, then try again. Nothing was changed.",
	mismatch:
		"The database and the knowledge base beside it are not from the same backup. Restore both from one backup, then try again. To go on with the records in this database instead, move akb-primary.db, and akb-primary.db-wal if it is there, out of the data folder first. Nothing was changed.",
	empty:
		"This database holds no knowledge yet, but there is a knowledge base file beside it that it has never used. To use that file, restore the ancharr.db from the same backup. To start empty instead, move akb-primary.db, and akb-primary.db-wal if it is there, out of the data folder. Then try again. Nothing was changed.",
	busy: "Another Ancharr is opening this data folder. Stop it or let it finish, then try again. Nothing was changed.",
	failed:
		"Your knowledge could not be imported and verified. It is still in place, unchanged. Try again.",
} as const;

/** Fixed, owner-visible text. Never a path, a record or an error message; at most our own file name. */
export class ImportFailure extends Error {
	constructor(
		readonly reason: keyof typeof reasons,
		readonly file?: string,
		options?: ErrorOptions,
	) {
		super(
			file
				? reasons[reason].replace("A file in", () => `The file ${file} in`)
				: reasons[reason],
			options,
		);
	}
}

const some = (value: Row[string]) => value ?? undefined;
/** A damaged column stays as its text, which no field accepts, so only its own record is refused. */
function json(value: Row[string]): unknown {
	try {
		return JSON.parse(String(value));
	} catch {
		return String(value);
	}
}

function slugify(value: unknown) {
	return String(value)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

const referenceName = (name: unknown) =>
	typeof name === "string" ? name.slice(0, 128) : "unnamed";

/** Records as they were stored, before any of them is checked. */
interface Records {
	omitted?: Skipped[];
	network?: Row | Record<string, unknown>;
	hosts: Record<string, unknown>[];
	services: Record<string, unknown>[];
	links: Record<string, unknown>[];
	facts: Record<string, unknown>[];
}

function readTables(sqlite: Database.Database): {
	saved: Records;
	left: string[];
} {
	return sqlite.transaction(() => tableRecords(sqlite)).deferred();
}

function tableRecords(sqlite: Database.Database) {
	const present = new Set(
		sqlite
			.prepare<[], string>(
				"SELECT name FROM main.sqlite_schema WHERE type='table'",
			)
			.pluck()
			.all(),
	);
	const rows = (table: Table) =>
		present.has(table)
			? sqlite.prepare<[], Row>(`SELECT * FROM ${table} ORDER BY rowid`).all()
			: [];
	const networks = rows("kb_networks");
	const network = networks.find((row) => row.id === "primary");
	const volumes = rows("kb_volumes");
	const drives = rows("kb_drives");
	const services = rows("services");
	const hosts = rows("hosts");
	// A damaged host keeps its children. Only an absent parent leaves them unaccounted for.
	const hostIds = new Set(hosts.map((h) => h.id));
	const orphans = (kind: "volume" | "drive", children: Row[]) =>
		children
			.filter((row) => !hostIds.has(row.host_id))
			.map((record) => ({
				ref: `${kind}:${referenceName(record.id)}`,
				name: kind === "volume" ? record.name : record.bay,
				reason: `its device (host:${referenceName(record.host_id)}) was not in the old database`,
				record,
			}));
	const saved: Records = {
		omitted: [
			...networks
				.filter((row) => row !== network)
				.map((record) => ({
					ref: `network:${referenceName(record.id)}`,
					name: record.owner || record.id,
					reason: "only the primary network can be imported",
					record,
				})),
			...orphans("volume", volumes),
			...orphans("drive", drives),
		],
		...(network && {
			network: {
				owner: network.owner || undefined,
				domain: network.domain || undefined,
				network: {
					subnet: network.subnet || undefined,
					gateway: {
						ip: network.gateway_ip || undefined,
						device: some(network.gateway_device),
						dhcpPool: some(network.dhcp_pool),
						portForwards: json(network.port_forwards_json),
					},
					dns: {
						primary: some(network.primary_dns),
						secondary: some(network.secondary_dns),
						provider: some(network.dns_provider),
						wildcardTarget: some(network.wildcard_target),
						sslCert: some(network.ssl_summary),
					},
				},
			},
		}),
		hosts: hosts.map((h) => ({
			id: h.id,
			name: h.name,
			role: h.role,
			ip: h.ip,
			aliasIps: json(h.alias_ips_json),
			mac: some(h.mac),
			os: some(h.os),
			url: some(h.admin_url),
			ssh: some(h.ssh_command),
			status: h.status,
			statusNote: some(h.status_note),
			hardware: json(h.hardware_json),
			probe: json(h.probe_json),
			volumes: volumes
				.filter((v) => v.host_id === h.id)
				.map((v) => ({
					name: v.name,
					raid: v.raid,
					filesystem: some(v.filesystem),
					capacity: some(v.capacity),
					state: v.state,
					note: some(v.note),
				})),
			drives: drives
				.filter((d) => d.host_id === h.id)
				.map((d) => ({
					bay: d.bay,
					dev: some(d.dev),
					model: some(d.model),
					size: some(d.size),
					serial: some(d.serial),
					pool: some(d.pool),
					status: d.status,
				})),
		})),
		services: services.map((s) => ({
			id: s.id,
			name: s.name,
			category: s.category,
			host: some(s.host_id),
			container: some(s.container_name),
			ip: s.ip,
			port: s.port,
			domain: some(s.domain),
			url: s.url,
			probe: json(s.probe_json),
			desc: some(s.description),
		})),
		links: rows("kb_links").map((l) => ({
			from: l.from_host_id,
			to: l.to_host_id,
			label: l.label,
			type: l.link_type,
		})),
		facts: rows("kb_facts").map((f) => ({
			slug: f.slug,
			category: f.category,
			title: f.title,
			summary: f.summary,
			content: f.content,
			tags: json(f.tags_json),
			source: f.source,
			confidence: f.confidence,
			hostId: some(f.host_id),
			serviceId: some(f.service_id),
		})),
	};
	// No release wrote these columns, but the backup must be named if someone else did.
	const left = [
		...(network && network.tailscale_json !== "{}" ? ["network"] : []),
		...hosts.filter((h) => h.metadata_json !== "{}").map((h) => `host:${h.id}`),
		...services
			.filter((s) => s.provider_id !== null)
			.map((s) => `service:${s.id}`),
	];
	return { saved, left };
}

/**
 * The knowledge files as the previous release would have read them. It kept the original of a file
 * it was replacing in a journal; one that outlived its process means the write never committed.
 */
function readFiles(kbDir: string, reading: (file: string) => void) {
	const texts = new Map<string, string>();
	const names = fs.existsSync(kbDir) ? fs.readdirSync(kbDir) : [];
	const originals = new Map<string, string | null>();
	/** The journal an original came from: the file to correct when it cannot be read. */
	const journals = new Map<string, string>();
	names
		.filter((name) => /^\.mirror-journal-[0-9a-f-]+\.json$/.test(name))
		.map((name) => {
			reading(name);
			const text = fs.readFileSync(path.join(kbDir, name), "utf8");
			texts.set(name, text);
			const { seq, files } = JSON.parse(text) as {
				seq: unknown;
				files: Record<string, unknown>;
			};
			requireValid(Number.isSafeInteger(seq) && files);
			return { journal: name, seq: Number(seq), files };
		})
		.sort((a, b) => b.seq - a.seq)
		.forEach(({ journal, files }) => {
			reading(journal);
			for (const [name, text] of Object.entries(files)) {
				requireValid(text === null || typeof text === "string");
				originals.set(name, text);
				journals.set(name, journal);
			}
		});
	function read(name: string): unknown {
		if (names.includes(name)) reading(name);
		if (names.includes(name))
			texts.set(name, fs.readFileSync(path.join(kbDir, name), "utf8"));
		const text = originals.has(name) ? originals.get(name) : texts.get(name);
		const journal = journals.get(name);
		if (journal) reading(journal);
		return text == null ? undefined : JSON.parse(text);
	}
	const inventory = object(
		read("inventory.json") ?? read("inventory.example.json") ?? {},
	);
	const {
		$schema: _schema,
		updated: _updated,
		hosts,
		services,
		links,
		...network
	} = inventory;
	const files: Records = {
		...(Object.keys(network).length && { network }),
		hosts: list(hosts),
		services: list(services),
		links: list(links),
		facts: list(read("facts.json")),
	};
	return { files, texts };
}

function object(value: unknown) {
	requireValid(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function list(value: unknown = []) {
	requireValid(Array.isArray(value));
	return value.map(object);
}

/** Saved rows win whole, exactly as a cold start treated them. Files only add what is missing. */
function fill(
	saved: unknown,
	files: unknown,
	id: (row: Record<string, unknown>) => unknown,
): Record<string, unknown>[] {
	// A damaged list is not filled. Its record is refused whole and kept.
	if (saved !== undefined && !Array.isArray(saved)) return saved as never;
	const rows = (saved ?? []) as Record<string, unknown>[];
	const held = new Set(rows.map(id));
	const more = Array.isArray(files) ? files : [];
	return [...rows, ...more.filter((row) => !held.has(id(row ?? {})))];
}

const linkOf = ({ from, to, type }: Record<string, unknown>) =>
	JSON.stringify([from, to, slugify(type ?? "network")]);

function combine(saved: Records, files: Records): Records {
	const byId = new Map(files.hosts.map((h) => [h.id, h]));
	const network = saved.network ?? files.network;
	return {
		omitted: saved.omitted,
		...(network && { network }),
		hosts: fill(
			saved.hosts.map((host) => ({
				...host,
				volumes: fill(host.volumes, byId.get(host.id)?.volumes, (v) =>
					slugify(v.name),
				),
				drives: fill(host.drives, byId.get(host.id)?.drives, (d) =>
					slugify(d.bay),
				),
			})),
			files.hosts,
			(h) => h.id,
		),
		services: fill(saved.services, files.services, (s) => s.id),
		links: fill(saved.links, files.links, linkOf),
		facts: fill(saved.facts, files.facts, (f) => f.slug),
	};
}

type Kind = "network" | "host" | "service" | "link" | "fact";

/** Stored as JSON text of their own. A record is still worth having without one of them. */
const optional: Record<Kind, readonly string[]> = {
	network: ["portForwards"],
	host: ["aliasIps", "hardware", "probe"],
	service: ["probe"],
	link: [],
	fact: ["tags"],
};

/** The record without some of its optional fields. */
function without(
	kind: Kind,
	record: Record<string, unknown>,
	fields: readonly string[],
): Record<string, unknown> {
	const drop = (from: object) =>
		Object.fromEntries(
			Object.entries(from).filter(([name]) => !fields.includes(name)),
		);
	if (kind !== "network") return drop(record);
	const { network } = record as { network?: { gateway?: object } };
	return network?.gateway
		? { ...record, network: { ...network, gateway: drop(network.gateway) } }
		: record;
}

function fieldOf(kind: Kind, record: Record<string, unknown>, name: string) {
	const { network } = record as {
		network?: { gateway?: Record<string, unknown> };
	};
	return kind === "network" ? network?.gateway?.[name] : record[name];
}

/** Check one record alone, dropping only the optional fields that are damaged. */
function mend(
	kind: Kind,
	record: Record<string, unknown>,
	alone: (record: Record<string, unknown>) => Parameters<typeof problem>[0],
): { record: Record<string, unknown>; reason?: string; damaged: string[] } {
	const whole = problem(alone(record));
	if (!whole) return { record, damaged: [] };
	const names = optional[kind].filter(
		(name) => fieldOf(kind, record, name) !== undefined,
	);
	const damaged = names.filter((name) =>
		problem(
			alone(
				without(
					kind,
					record,
					names.filter((other) => other !== name),
				),
			),
		),
	);
	const mended = without(kind, record, damaged);
	return problem(alone(mended))
		? { record, reason: whole, damaged: [] }
		: { record: mended, damaged };
}

const stub = (id: unknown) => ({ id, name: "x", role: "x", ip: "192.0.2.1" });

/**
 * Keep every record that can be stored and set the others aside, each with its reason. A record
 * that points at one set aside goes with it, because knowledge never holds a broken reference.
 */
function sift(records: Records): {
	archive: KnowledgeArchive;
	skipped: Skipped[];
} {
	const skipped = records.omitted?.slice() ?? [];
	const kept = new Set<string>();
	/** One record as it can be stored, if its references are kept too. */
	function keep(
		kind: Kind,
		name: unknown,
		record: Record<string, unknown>,
		needs: string[],
		alone: (record: Record<string, unknown>) => Parameters<typeof problem>[0],
	): Record<string, unknown>[] {
		const ref = kind === "network" ? kind : `${kind}:${referenceName(name)}`;
		const { name: title, title: heading, label, owner } = record;
		const shown = title ?? heading ?? label ?? owner ?? name;
		const missing = needs.find((need) => !kept.has(need));
		const mended = mend(kind, record, alone);
		const reason = kept.has(ref)
			? "repeats another entry"
			: (mended.reason ??
				(missing &&
					`refers to ${missing.slice(0, 140)}, which is not imported`));
		if (reason) {
			const alone = kept.has(ref) || mended.reason;
			skipped.push({
				ref,
				name: shown,
				...(!alone && missing && { because: missing }),
				reason,
				record,
			});
			return [];
		}
		kept.add(ref);
		if (mended.damaged.length)
			skipped.push({
				ref,
				name: shown,
				reason: `imported without ${mended.damaged.join(", ")}`,
				record: Object.fromEntries(
					mended.damaged.map((field) => [field, fieldOf(kind, record, field)]),
				),
				partly: true,
			});
		return [mended.record];
	}
	const refs = (host: unknown, service?: unknown) => [
		...(host === undefined ? [] : [`host:${host}`]),
		...(service === undefined ? [] : [`service:${service}`]),
	];
	const [network] = records.network
		? keep("network", "", records.network, [], (inventory) => ({ inventory }))
		: [];
	const hosts = records.hosts.flatMap((h) =>
		keep("host", h.id, h, [], (host) => ({ inventory: { hosts: [host] } })),
	);
	const services = records.services.flatMap((s) =>
		keep("service", s.id, s, refs(s.host), ({ host: _host, ...service }) => ({
			inventory: { services: [service] },
		})),
	);
	const links = records.links.flatMap((l) =>
		keep(
			"link",
			`${l.from}->${l.to}:${slugify(l.type ?? "network")}`,
			l,
			[...refs(l.from), ...refs(l.to)],
			(link) => ({
				inventory: {
					hosts: [...new Set([l.from, l.to])].map(stub),
					links: [link],
				},
			}),
		),
	);
	const facts = records.facts.flatMap((f) =>
		keep(
			"fact",
			f.slug,
			f,
			refs(f.hostId, f.serviceId),
			({ hostId: _host, serviceId: _service, ...fact }) => ({ facts: [fact] }),
		),
	);
	const archive = parseKnowledgeArchive({
		version: 1,
		inventory: { ...network, hosts, services, links },
		facts,
	});
	// Every reference and public ID must resolve before anything is created.
	projectArchive(archive);
	return { archive, skipped };
}

/** SQLite and AKB cannot give back a half character or a NUL exactly as it was. */
const unstorable = (value: unknown) =>
	typeof value === "string" && /[\p{Surrogate}\0]/u.test(value);

/** Why one record cannot be stored, or null. Never a value from it. */
function problem(part: { inventory?: object; facts?: object[] }) {
	const archive = { version: 1, inventory: {}, facts: [], ...part };
	const refused = archiveProblem(archive);
	if (refused) return refused;
	try {
		const parsed = parseKnowledgeArchive(archive);
		JSON.stringify(parsed, (key, value) => {
			requireValid(![key, value].some(unstorable));
			return value;
		});
		projectArchive(parsed);
		return null;
	} catch {
		return "has names or text the knowledge base cannot store";
	}
}

function readPrevious(sqlite: Database.Database, kbDir: string) {
	const { saved, left } = readTables(sqlite);
	let read: ReturnType<typeof readFiles>;
	let file: string | undefined;
	try {
		read = readFiles(kbDir, (name) => {
			file = name;
		});
	} catch {
		throw new ImportFailure("files", file);
	}
	const { archive, skipped } = sift(combine(saved, read.files));
	const { hosts, services, links, ...network } = archive.inventory;
	const empty =
		![hosts, services, links, archive.facts, skipped].some(
			(rows) => rows?.length,
		) && Object.values(network).every((value) => value === undefined);
	return { archive, skipped, texts: read.texts, left, empty };
}

/** Every row of every old table, in full. */
function allRows(sqlite: Database.Database) {
	return sqlite
		.transaction(() =>
			tables.map((table) =>
				hasTable(sqlite, table)
					? sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
					: [],
			),
		)
		.deferred();
}

const hasRows = (sqlite: Database.Database) =>
	allRows(sqlite).some((rows) => rows.length);

/** Whether a finished backup holds exactly the old tables, and these files, as they are now. */
function isBackupOf(
	dbPath: string,
	sqlite: Database.Database,
	name: string,
	texts: ReadonlyMap<string, string> = new Map(),
) {
	const dir = path.join(path.dirname(dbPath), backupFolder, name);
	try {
		const copy = openFile(path.join(dir, "ancharr.db"), true);
		try {
			return (
				JSON.stringify(allRows(copy)) === JSON.stringify(allRows(sqlite)) &&
				[...texts].every(
					([file, text]) =>
						fs.readFileSync(path.join(dir, file), "utf8") === text,
				)
			);
		} finally {
			copy.close();
		}
	} catch {
		return false;
	}
}

/** How long a copy may finish an import that died. Later the rest of the database has moved on. */
const reusable = 10 * 60_000;

/**
 * A copy that an import left when it died just now, and that nothing refers to yet. A backup is of
 * the whole database, so one that is older or already named would take newer accounts, keys and
 * settings back with it.
 */
function unfinished(dbPath: string, sqlite: Database.Database, name: string) {
	const { mtimeMs } = fs.statSync(path.join(backupRoot(dbPath), name));
	return (
		Math.abs(Date.now() - mtimeMs) < reusable &&
		!sqlite
			.prepare("SELECT 1 FROM audit_log WHERE instr(detail, ?) > 0")
			.get(name)
	);
}

/** Copy the database and the old files, unless an import that just died already did. */
async function backUp(
	dbPath: string,
	sqlite: Database.Database,
	prefix: string,
	texts?: ReadonlyMap<string, string>,
): Promise<{ name: string; made: boolean }> {
	const earlier = fs
		.readdirSync(backupRoot(dbPath))
		.filter(
			(name) =>
				name.startsWith(`${prefix}-`) &&
				!name.endsWith(".partial") &&
				unfinished(dbPath, sqlite, name),
		)
		.sort()
		.reverse()
		.find((name) => isBackupOf(dbPath, sqlite, name, texts));
	if (earlier) return { name: earlier, made: false };
	requireSpace(dbPath);
	const name = await saveBackup(
		dbPath,
		prefix,
		{ file: "ancharr.db", db: sqlite },
		(copy) =>
			requireValid(
				JSON.stringify(allRows(copy)) === JSON.stringify(allRows(sqlite)),
			),
		texts,
	);
	return { name, made: true };
}

/**
 * The only place that removes the old tables. It looks at the backup itself, so no caller can
 * remove a row that is not saved. Tables without a single row need none.
 */
function dropPrevious(
	dbPath: string,
	sqlite: Database.Database,
	backup: string | undefined,
) {
	requireValid(backup ? isBackupOf(dbPath, sqlite, backup) : !hasRows(sqlite));
	for (const table of tables) sqlite.exec(`DROP TABLE IF EXISTS ${table}`);
}

const setAside = "set-aside-knowledge";

/** Tell the owner about files moved aside, once each, also when a process died after moving one. */
function reportSetAside(dbPath: string, sqlite: Database.Database) {
	const root = path.join(path.dirname(dbPath), backupFolder);
	if (!fs.existsSync(root)) return;
	const told = sqlite.prepare(
		"SELECT 1 FROM audit_log WHERE action='kb.set_aside' AND detail LIKE '%' || ? || '%'",
	);
	for (const name of fs.readdirSync(root))
		if (name.startsWith(setAside) && !told.get(name))
			recordKnowledgeEvent(sqlite, {
				action: "kb.set_aside",
				detail: `An unused knowledge file did not match this database and was kept as ${backupFolder}/${name}.`,
				notice: {
					kind: "set-aside",
					count: 1,
					detail: [`${backupFolder}/${name}`],
				},
			});
}

/** Half-built files of an import that died before it had a complete one. */
function clearStages(dbPath: string) {
	const dir = path.dirname(dbPath);
	for (const name of fs.readdirSync(dir))
		if (
			name.startsWith(".ancharr-akb-") &&
			fs.lstatSync(path.join(dir, name)).isDirectory()
		)
			fs.rmSync(path.join(dir, name), { recursive: true, force: true });
}

function size(file: string) {
	return fs.lstatSync(file, { throwIfNoEntry: false })?.size ?? 0;
}

/** Room for one backup, one staged copy and SQLite's own work. */
function requireSpace(dbPath: string) {
	const used = ["", ...sidecars].reduce((n, s) => n + size(dbPath + s), 0);
	const { bavail, bsize } = fs.statfsSync(path.dirname(dbPath));
	if (bavail * bsize < used * 3 + 8 * 1024 * 1024)
		throw new ImportFailure("space");
}

/**
 * Settle a knowledge file that no database marker owns. An import that died just before its commit
 * left it, unused, and is finished when it holds exactly today's records. A file with any later
 * change, or beside a database without knowledge, may be the only copy there is: it stays where it
 * is and the import refuses. Returns whether the file is ready to be used as it is.
 */
function settleInterrupted(
	dbPath: string,
	sqlite: Database.Database,
	archive: KnowledgeArchive,
	empty: boolean,
): boolean {
	const file = primaryFile(dbPath);
	let same: boolean;
	let flushed: boolean;
	try {
		const db = openFile(file, false);
		try {
			const unused = db
				.prepare<[], string>(
					"SELECT digest FROM ancharr_generation g WHERE g.id=1 AND NOT EXISTS(SELECT 1 FROM akb_changeset WHERE status<>'published' OR published_seq IS NOT g.head)",
				)
				.pluck()
				.get();
			same = unused === archiveDigest(archive);
			if (!same && unused && empty) throw new ImportFailure("empty");
			requireValid(same || unused);
			flushed = db.pragma("wal_checkpoint(TRUNCATE)", { simple: true }) === 0;
		} finally {
			db.close();
		}
	} catch (error) {
		if (error instanceof ImportFailure || accessFailed(error)) throw error;
		throw new ImportFailure(empty ? "empty" : "mismatch");
	}
	// Somebody still reads the file, which says nothing against it.
	requireValid(flushed);
	if (!same) {
		// The records changed after that import died, or an older database was restored beside it.
		// Keep its copy and import today's. No other process may pin the file meanwhile.
		const kept = path.join(backupRoot(dbPath), `${backupName(setAside)}.db`);
		sqlite
			.transaction(() => {
				requireValid(!hasMarker(sqlite));
				fs.renameSync(file, kept);
			})
			.immediate();
	}
	return same;
}

/** The previous release also kept a disposable copy of its records in a second database. */
function retireCopy(dbPath: string) {
	const copy = path.join(path.dirname(dbPath), "akb.db");
	if (!fs.existsSync(copy)) return;
	const dir = path.join(backupRoot(dbPath), backupName("previous-copy"));
	fs.mkdirSync(dir, { mode: 0o700 });
	for (const suffix of [...sidecars, ""])
		if (fs.existsSync(copy + suffix))
			fs.renameSync(copy + suffix, path.join(dir, `akb.db${suffix}`));
}

/** Each record of an archive under its own reference. */
function pieces({ inventory, facts }: KnowledgeArchive) {
	const { hosts, services, links, $schema, updated, ...network } = inventory;
	const all = new Map<string, unknown>();
	if (Object.keys(network).length) all.set("network", network);
	for (const h of hosts ?? []) all.set(`host:${h.id}`, h);
	for (const s of services ?? []) all.set(`service:${s.id}`, s);
	for (const l of links ?? []) all.set(`link:${linkOf(l)}`, l);
	for (const f of facts) all.set(`fact:${f.slug}`, f);
	return all;
}

/** How many records an owner would count, so without a network nobody filled in. */
function recordCount({ inventory, facts }: KnowledgeArchive) {
	const { owner, domain, network, hosts, services, links } = inventory;
	const filled = (value: unknown): boolean =>
		value && typeof value === "object"
			? Object.values(value).some(filled)
			: !!value;
	return (
		[hosts, services, links, facts].reduce(
			(n, rows) => n + (rows?.length ?? 0),
			0,
		) + Number(filled([owner, domain, network]))
	);
}

/** The records that are new or different since the import. */
function changedSince(
	before: KnowledgeArchive,
	{ version, inventory, facts }: KnowledgeArchive,
) {
	const held = pieces(before);
	const differs = (ref: string, record: unknown) =>
		JSON.stringify(held.get(ref)) !== JSON.stringify(record);
	const { hosts, services, links, ...network } = inventory;
	const archive: KnowledgeArchive = {
		version,
		inventory: {
			...(Object.keys(network).length && differs("network", network)
				? network
				: {}),
			hosts: hosts?.filter((h) => differs(`host:${h.id}`, h)),
			services: services?.filter((s) => differs(`service:${s.id}`, s)),
			links: links?.filter((l) => differs(`link:${linkOf(l)}`, l)),
		},
		facts: facts.filter((f) => differs(`fact:${f.slug}`, f)),
	};
	return { archive, refs: [...pieces(archive).keys()] };
}

function reportSkipped(
	sqlite: Database.Database,
	all: Skipped[],
	archive: KnowledgeArchive,
	backup: string | undefined,
) {
	if (!all.length) return;
	requireValid(backup);
	const location = `${backupFolder}/${backup}`;
	const emptyImportBackup = pieces(archive).size ? undefined : location;
	for (const partly of [false, true]) {
		const some = all.filter((entry) => !!entry.partly === partly);
		if (!some.length) continue;
		const reasons = some.map(({ ref, reason }) => `${ref}: ${reason}`);
		recordKnowledgeEvent(sqlite, {
			action: partly ? "kb.imported_partly" : "kb.not_imported",
			detail: `${some.length} records ${partly ? "were imported without a damaged detail" : "could not be imported"}. Knowledge lists them and has the rest as a file. ${reasons.slice(0, 20).join("; ")}`,
			notice: {
				kind: partly ? "imported-partly" : "not-imported",
				count: some.length,
				detail: describeSkipped(some),
				backup: location,
				emptyImportBackup,
				file: { records: some },
			},
		});
	}
}

/**
 * An older release, started by mistake after the import, creates its tables again and accepts
 * edits. Save what differs from the import for the owner to review, then remove the tables.
 */
async function settleOlderRelease(dbPath: string, sqlite: Database.Database) {
	const present = tables.filter((table) => hasTable(sqlite, table));
	if (!present.length) return;
	// Refuses here, with those tables still in place, when the knowledge file cannot be used.
	activeGeneration(dbPath, sqlite);
	const read = () => {
		const { saved, left } = readTables(sqlite);
		return { ...sift(saved), left };
	};
	const { archive, skipped, left } = read();
	const { archive: changed, refs } = changedSince(
		importedArchive(dbPath),
		archive,
	);
	const backup = hasRows(sqlite)
		? await backUp(dbPath, sqlite, "before-table-removal")
		: undefined;
	const kept = backup?.name;
	// Nothing to say when it only wrote again what was imported.
	const news = refs.length + left.length + skipped.length > 0;
	const expected = JSON.stringify(archive);
	sqlite
		.transaction(() => {
			requireValid(JSON.stringify(read().archive) === expected);
			if (kept && news)
				recordKnowledgeEvent(sqlite, {
					action: "kb.older_release",
					detail: `An older release ran after the import. The database is in ${backupFolder}/${kept}.${
						refs.length
							? ` It changed ${refs.length} records, which were not added to the knowledge base: ${refs.slice(0, 50).join(", ")}.`
							: ""
					}${
						left.length
							? ` Extra details of these records are only in that copy: ${left.slice(0, 50).join(", ")}.`
							: ""
					}`,
					...(refs.length && {
						notice: {
							kind: "older-release",
							count: refs.length,
							detail: refs,
							file: changed,
						},
					}),
				});
			reportSkipped(sqlite, skipped, archive, kept);
			dropPrevious(dbPath, sqlite, kept);
		})
		.immediate();
	// Every row is in the knowledge base already, so this run's own copy holds nothing more.
	if (backup?.made && !news)
		fs.rmSync(path.join(backupRoot(dbPath), backup.name), {
			recursive: true,
			force: true,
		});
}

/** A full disk, however deep the error that reports it is wrapped. */
function outOfSpace(error: unknown): boolean {
	const { code, cause } = (error ?? {}) as { code?: string; cause?: unknown };
	return (
		["ENOSPC", "EDQUOT", "SQLITE_FULL"].includes(String(code)) ||
		(cause !== undefined && outOfSpace(cause))
	);
}

/**
 * Give this database its knowledge file, once. Backs up, imports and verifies an exact read-back,
 * then pins the file and removes the old tables in one transaction. Until that commit the old
 * records are untouched, so a process that dies anywhere starts again or finishes next time. The
 * knowledge folder is only read, and never read again. The caller holds the data lock throughout.
 */
export async function importPrevious(
	dbPath: string,
	sqlite: Database.Database,
	kbDir: string,
): Promise<void> {
	if (hasMarker(sqlite)) {
		await settleOlderRelease(dbPath, sqlite);
		retireCopy(dbPath);
		return;
	}
	try {
		const { archive, skipped, texts, left, empty } = readPrevious(
			sqlite,
			kbDir,
		);
		const expected = archiveDigest(archive);
		// First: a process that died while publishing left its file linked from there too.
		clearStages(dbPath);
		const ready =
			primaryPresent(dbPath) &&
			settleInterrupted(dbPath, sqlite, archive, empty);
		const backup =
			!empty || hasRows(sqlite)
				? (await backUp(dbPath, sqlite, "before-akb", texts)).name
				: undefined;
		const finish = () => {
			// Nothing may have changed the source while its copy was being verified.
			requireValid(
				archiveDigest(readPrevious(sqlite, kbDir).archive) === expected,
			);
			reportSkipped(sqlite, skipped, archive, backup);
			reportSetAside(dbPath, sqlite);
			// Files alone may be a new hub's own seed. Rows are always from an earlier release.
			const count = hasRows(sqlite) ? recordCount(archive) : 0;
			if (backup)
				recordKnowledgeEvent(sqlite, {
					...(!skipped.length &&
						count && {
							notice: {
								kind: "imported",
								count,
								detail: left.length
									? [
											`Extra details of ${left.length === 1 ? "1 record" : `${left.length} records`} had no place in the new knowledge base. They are only in the backup.`,
										]
									: [],
								backup: `${backupFolder}/${backup}`,
							},
						}),
					action: "kb.import_previous",
					detail: `The previous database is in ${backupFolder}/${backup}.${
						left.length
							? ` Extra details of these records had no place in the knowledge base and are only there: ${left.slice(0, 50).join(", ")}${left.length > 50 ? ` and ${left.length - 50} more` : ""}.`
							: ""
					}`,
				});
			dropPrevious(dbPath, sqlite, backup);
		};
		if (ready) commitGeneration(dbPath, sqlite, finish);
		else {
			requireSpace(dbPath);
			await createGeneration(dbPath, sqlite, archive, finish);
		}
	} catch (error) {
		if (!hasMarker(sqlite))
			throw error instanceof ImportFailure
				? error
				: // Only the cause's code is ever read, to tell a damaged file from anything else.
					new ImportFailure(outOfSpace(error) ? "space" : "failed", undefined, {
						cause: error,
					});
	}
	retireCopy(dbPath);
}

/** The reason to show when the import, or a copy made before an upgrade, was refused. */
export function importRefusal(error: unknown): ImportFailure | undefined {
	if (error instanceof ImportFailure) return error;
	if (error instanceof DataFolderBusy) return new ImportFailure("busy");
	return outOfSpace(error) ? new ImportFailure("space") : undefined;
}

function hasTable(sqlite: Database.Database, table: string) {
	return !!sqlite
		.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?")
		.get(table);
}

import { BlockList, isIP } from "node:net";
import type { Actor } from "@cleocode/akb-core";
import { z } from "zod";
import { db } from "#/db";
import { auditLog } from "#/db/schema";
import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import { needsOwner } from "#/lib/actions/watching";
import { isLivePass, setupWrites } from "#/lib/curator/store.server";
import {
	type KnowledgeArchive,
	KnowledgeValidationError,
	parseKnowledgeArchive,
} from "../archive";
import { publishedByAkb } from "../engine.server";
import { isBehindProxy } from "../named-service";
import { isOldDefaultKind, isToldServer, UNKNOWN_KIND } from "../unconfirmed";
import { type AgentName, agentNames, publishingAgent } from "./actors.server";
import {
	changedEntries,
	findChange,
	operations,
	type Provenance,
	requireChange,
	sha,
	submitOnce,
	wellFormedArchive,
} from "./changes.server";
import { archiveDigest, readPrimary, readStore } from "./generation.server";
import { entryKey, NETWORK, PROVENANCE } from "./primary-mapping.server";
import { mergeArchive } from "./projection.server";
import { proposePrimaryAction } from "./review.server";
import {
	type PrimaryRuntime,
	primaryArchive,
	withPrimary,
} from "./runtime.server";
import { KnowledgeUnavailable } from "./store-status.server";

type Fact = KnowledgeArchive["facts"][number];

/** Records in the portable archive's shape. The server sets each fact's source and confidence. */
export interface AgentChanges {
	hosts?: NonNullable<KnowledgeArchive["inventory"]["hosts"]>;
	services?: NonNullable<KnowledgeArchive["inventory"]["services"]>;
	links?: NonNullable<KnowledgeArchive["inventory"]["links"]>;
	network?: Pick<KnowledgeArchive["inventory"], "owner" | "domain" | "network">;
	facts?: Omit<Fact, "source" | "confidence">[];
}

export interface AgentWrite {
	agent: AgentName;
	/** The run that did the work. Its writes are undone together. */
	runId: string;
	/** Stable name of this step within the run. Repeating it never writes twice. */
	step: string;
	changes: AgentChanges;
	/** Observation IDs behind each record, by reference such as host:nas or fact:backup. */
	evidence?: Readonly<Record<string, readonly string[]>>;
	/**
	 * Every observation stored for this run and the address it was seen on, loaded by the server
	 * and never by a model. A record's evidence must come from that record's own address.
	 */
	observations?: ReadonlyMap<string, string>;
	/** Where the owner let this run look, loaded by the server and never by a model. */
	scope?: {
		/** Private ranges as CIDR. */
		ranges: readonly string[];
		/** Host names this run saw resolve, or a proxy's route pass on, each with its address. */
		names?: ReadonlyMap<string, string>;
	};
	/**
	 * File what is held as a proposal, in the name of the administrator who started this run, or of
	 * Ancharr itself (null) for scheduled work. Plain data kept with the run: filing changes
	 * nothing, and only an approval needs the owner's proof.
	 */
	propose?: { startedBy: string | null };
	/** Only say what would become of each record. Writes and files nothing. */
	dryRun?: boolean;
}

export type HeldReason =
	/** A person wrote, imported or approved the current record. */
	| "owner-confirmed"
	/** Decisions are the owner's. */
	| "decision"
	/** The record sets a field agents may not write, such as an SSH command. */
	| "restricted-field"
	/** It has a link or address that is not the record's own, or lies outside the run's ranges. */
	| "outside-address"
	/** A chat would move the record or change how it is judged. Only a scan may do that by itself. */
	| "owner-decides"
	/** The record was removed or undone before. */
	| "removed"
	/** It refers to a new record that is itself held. */
	| "depends-on-held"
	/** This step already ran, and the record has changed since. */
	| "changed-since";

export interface AgentWriteEntry {
	/** host:<id>, service:<id>, link:<from>-><to>:<type>, fact:<slug> or network. */
	ref: string;
	outcome: "published" | "unchanged" | "held";
	basis: Provenance["basis"];
	reason?: HeldReason;
}

export interface AgentWriteResult {
	/** The step had already been published; nothing was written this time. */
	replayed: boolean;
	entries: AgentWriteEntry[];
	/** The owner's pending decision on everything held, when one was filed. */
	proposal: { id: string; expiresAt: string } | null;
}

export const AGENT_CHANGE_ACTION = "kb_agent_change";
const proposalLifetime = 7 * 24 * 60 * 60_000;

interface Row {
	ref: string;
	key: string;
	/** References of the records this one points at. */
	needs: string[];
	restricted: boolean;
	decision: boolean;
	part: KnowledgeArchive;
}

function archiveOf(
	inventory: KnowledgeArchive["inventory"],
	facts: Fact[] = [],
): KnowledgeArchive {
	return { version: 1, inventory, facts };
}

function join(rows: Row[]): KnowledgeArchive {
	const inventory: KnowledgeArchive["inventory"] = {};
	for (const {
		part: { inventory: part },
	} of rows) {
		const { hosts, services, links, ...network } = part;
		Object.assign(inventory, network);
		if (hosts) inventory.hosts = [...(inventory.hosts ?? []), ...hosts];
		if (services)
			inventory.services = [...(inventory.services ?? []), ...services];
		if (links) inventory.links = [...(inventory.links ?? []), ...links];
	}
	return archiveOf(
		inventory,
		rows.flatMap(({ part }) => part.facts),
	);
}

/** One row per record, with the reference callers use for it. */
export function recordRows(archive: KnowledgeArchive): Row[] {
	const {
		hosts,
		services,
		links,
		$schema: _schema,
		updated: _updated,
		...network
	} = archive.inventory;
	const base = { restricted: false, decision: false };
	return [
		...(Object.keys(network).length
			? [
					{
						...base,
						ref: "network",
						key: NETWORK,
						needs: [],
						restricted: network.owner !== undefined,
						part: archiveOf(network),
					},
				]
			: []),
		...(hosts ?? []).map((host) => ({
			...base,
			ref: `host:${host.id}`,
			key: entryKey("host", [host.id]),
			needs: [],
			// The owner copies this into a terminal.
			restricted: host.ssh !== undefined,
			part: archiveOf({ hosts: [host] }),
		})),
		...(services ?? []).map((service) => ({
			...base,
			ref: `service:${service.id}`,
			key: entryKey("service", [service.id]),
			needs: service.host ? [`host:${service.host}`] : [],
			part: archiveOf({ services: [service] }),
		})),
		...(links ?? []).map((link) => {
			const type = link.type ?? "network";
			return {
				...base,
				ref: `link:${link.from}->${link.to}:${type}`,
				key: entryKey("link", [link.from, link.to, type]),
				needs: [`host:${link.from}`, `host:${link.to}`],
				part: archiveOf({ links: [link] }),
			};
		}),
		...archive.facts.map((fact) => ({
			...base,
			ref: `fact:${fact.slug}`,
			key: entryKey("article", [fact.slug]),
			needs: [
				...(fact.hostId ? [`host:${fact.hostId}`] : []),
				...(fact.serviceId ? [`service:${fact.serviceId}`] : []),
			],
			decision: fact.category === "decision",
			part: archiveOf({}, [fact]),
		})),
	];
}

/**
 * Evidence that does not support the record it is attached to. Names the record and the
 * observation, so the caller can correct its call; nothing of the write was saved.
 */
export class EvidenceMismatch extends ActionFailure {
	constructor(readonly mismatches: { ref: string; observationId: string }[]) {
		super(
			400,
			`Evidence does not match its record: ${mismatches
				.slice(0, 10)
				.map(({ ref, observationId }) => `${ref} (${observationId})`)
				.join(
					", ",
				)}. Use observations of this run from that record's own address.`,
		);
	}
}

function checkedWrite(write: AgentWrite) {
	if (
		!agentNames.includes(write.agent) ||
		![write.runId, write.step].every((v) => /^[\w.:-]{1,90}$/.test(v))
	)
		throw new KnowledgeValidationError();
	const evidence = new Map(Object.entries(write.evidence ?? {}));
	// An empty list says nothing to record. It must not refuse the rest of the write.
	const { hosts, services, links, network, facts } = Object.fromEntries(
		Object.entries(write.changes).filter(
			([, value]) => !Array.isArray(value) || value.length,
		),
	) as AgentChanges;
	function basisOf(ref: string): Provenance["basis"] {
		return evidence.get(ref)?.length ? "observed" : "inferred";
	}
	const archive = wellFormedArchive(
		archiveOf(
			{
				...network,
				...(hosts && {
					hosts: hosts.map((host) =>
						// The curator guesses no "Server": what it hands on is what a person said.
						write.agent !== "curator" &&
						isOldDefaultKind({
							role: host.role,
							provenance: { run: write.runId },
						})
							? { ...host, role: UNKNOWN_KIND }
							: host,
					),
				}),
				...(services && { services }),
				...(links && { links }),
			},
			(facts ?? []).map((fact) => {
				const observed = basisOf(`fact:${fact.slug}`) === "observed";
				return {
					...fact,
					// An observation shows where a note came from, not that its wording is right.
					source: observed ? "autodiscovery" : "agent",
					confidence: "inferred",
				} as const;
			}),
		),
	);
	const rows = recordRows(archive);
	const refs = new Set(rows.map(({ ref }) => ref));
	// Evidence must be this run's own, for a record in this write. Never quietly downgrade it.
	for (const [ref, ids] of evidence)
		if (!refs.has(ref) || ids.length > 100)
			throw new KnowledgeValidationError();
	refuseMismatch(evidence, (_ref, id) => write.observations?.has(id) ?? false);
	if (!rows.length || refs.size !== rows.length)
		throw new KnowledgeValidationError();
	function provenance(ref: string): Provenance {
		const observations = [...new Set(evidence.get(ref))].sort();
		return {
			basis: basisOf(ref),
			run: write.runId,
			...(observations.length && { observations }),
		};
	}
	return { rows, provenance };
}

function refuseMismatch(
	evidence: Iterable<[string, readonly string[]]>,
	fits: (ref: string, observationId: string) => boolean,
) {
	const mismatches = [...evidence].flatMap(([ref, ids]) =>
		ids
			.filter((id) => !fits(ref, id))
			.map((observationId) => ({ ref, observationId })),
	);
	if (mismatches.length) throw new EvidenceMismatch(mismatches);
}

/**
 * Every address a record may be observed on once it is written: its own, its aliases and those of
 * the host it runs on. Null when the record is not tied to a device.
 */
function addressesOf({ inventory }: KnowledgeArchive, { part }: Row) {
	const [fact] = part.facts;
	const [host] = part.inventory.hosts ?? [];
	const [link] = part.inventory.links ?? [];
	const serviceId = part.inventory.services?.[0]?.id ?? fact?.serviceId;
	const service = inventory.services?.find(({ id }) => id === serviceId);
	const ids = [host?.id, link?.from, link?.to, fact?.hostId, service?.host];
	if (!service && !ids.some(Boolean)) return null;
	return new Set([
		...(service ? [service.ip] : []),
		...(inventory.hosts ?? [])
			.filter(({ id }) => ids.includes(id))
			.flatMap(({ ip, aliasIps = [] }) => [ip, ...aliasIps]),
	]);
}

/** Every address and name a person could follow from this record, or Ancharr could contact. */
function followed({ part }: Row) {
	const records = [
		...(part.inventory.hosts ?? []),
		...(part.inventory.services ?? []),
	];
	return records.flatMap((record) => {
		const { url, probe } = record;
		const urls = [url, probe?.url].filter((value) => value !== undefined);
		return [
			...urls.map((value) => new URL(value).hostname.replace(/^\[|\]$/g, "")),
			...("domain" in record && record.domain ? [record.domain] : []),
			...(probe?.host ? [probe.host] : []),
		];
	});
}

/** Whether every link leads to the record's own device, inside the ranges the owner allowed. */
function staysHome(
	archive: KnowledgeArchive,
	row: Row,
	scope: AgentWrite["scope"],
) {
	const targets = followed(row);
	if (!targets.length) return true;
	const own = addressesOf(archive, row);
	const allowed = new BlockList();
	for (const range of scope?.ranges ?? []) {
		const [network, prefix] = range.split("/");
		if (isIP(network) && prefix)
			allowed.addSubnet(
				network,
				Number(prefix),
				isIP(network) === 6 ? "ipv6" : "ipv4",
			);
	}
	return targets.every((target) => {
		const address = isIP(target)
			? target
			: scope?.names?.get(target.toLowerCase().replace(/\.$/, ""));
		return (
			!!address &&
			!!own?.has(address) &&
			allowed.check(address, isIP(address) === 6 ? "ipv6" : "ipv4")
		);
	});
}

/**
 * The empty fields a setup run may fill on a recorded device or service, because it saw the record
 * at its own address. Links count only when they lead to an address the record had before this
 * write, and a host only when that device is recorded there too. Where a service runs besides
 * that, such as its container, is for the owner to say.
 */
function fillable(
	before: KnowledgeArchive,
	row: Row,
	ip: string | undefined,
	{ agent, evidence, observations, scope }: AgentWrite,
): string[] {
	if (
		agent !== "setup" ||
		!ip ||
		!evidence?.[row.ref]?.some((id) => observations?.get(id) === ip)
	)
		return [];
	const hostId = row.part.inventory.services?.[0]?.host;
	const host = before.inventory.hosts?.find(({ id }) => id === hostId);
	return [
		...(staysHome(before, row, scope) ? ["url", "domain", "probe"] : []),
		...(host && [host.ip, ...(host.aliasIps ?? [])].includes(ip)
			? ["host"]
			: []),
	];
}

/** Whether the write changes where a recorded device or service is, or how it is judged. */
function moves(
	before: KnowledgeArchive,
	after: KnowledgeArchive,
	row: Row,
	write: AgentWrite,
) {
	const record = (archive: KnowledgeArchive) => {
		const part = recordRows(archive).find(({ ref }) => ref === row.ref)?.part;
		return part?.inventory.hosts?.[0] ?? part?.inventory.services?.[0] ?? null;
	};
	const [old, next] = [record(before), record(after)];
	if (!next) return false;
	const filled = fillable(before, row, old?.ip, write).filter(
		(name) => old && !Reflect.get(old, name),
	);
	return needsOwner({
		kind: "record",
		before: old,
		after: Object.fromEntries(
			Object.entries(next).filter(([name]) => !filled.includes(name)),
		),
	});
}

/**
 * Setup's own way to give a service that is known only by its name its device: the record gets the
 * device, address and port together, the device was seen at that address in this run, and nothing
 * else of where it leads changes.
 */
function findsDevice(
	before: KnowledgeArchive,
	after: KnowledgeArchive,
	{ ref }: Row,
	{ agent, evidence, observations }: AgentWrite,
): boolean {
	const service = (archive: KnowledgeArchive) =>
		recordRows(archive).find((one) => one.ref === ref)?.part.inventory
			.services?.[0];
	const [old, next] = [service(before), service(after)];
	if (agent !== "setup" || !old || !next?.host || !isBehindProxy(old))
		return false;
	const device = after.inventory.hosts?.find(({ id }) => id === next.host);
	const { ip, port, host } = old;
	return (
		!!device &&
		[device.ip, ...(device.aliasIps ?? [])].includes(next.ip) &&
		!!evidence?.[ref]?.some((id) => observations?.get(id) === next.ip) &&
		!needsOwner({
			kind: "record",
			before: old,
			after: { ...next, ip, port, host },
		})
	);
}

/**
 * The curator's own way to follow a device: only inside its running pass, and only for a record it
 * saw at the very address the write gives it. The same goes for every other address the write adds
 * or leads a link to. An old or second address proves nothing.
 */
function isFollowed(
	before: KnowledgeArchive,
	after: KnowledgeArchive,
	{ ref }: Row,
	{ agent, runId, evidence, observations }: AgentWrite,
): boolean {
	if (agent !== "curator" || !isLivePass(runId)) return false;
	const places = (archive: KnowledgeArchive) => {
		const row = recordRows(archive).find((one) => one.ref === ref);
		const [host] = row?.part.inventory.hosts ?? [];
		const [service] = row?.part.inventory.services ?? [];
		return {
			ip: (host ?? service)?.ip,
			aliases: host?.aliasIps ?? [],
			links: row ? followed(row) : [],
		};
	};
	const [old, next] = [places(before), places(after)];
	const seen = new Set(
		(evidence?.[ref] ?? []).map((id) => observations?.get(id)),
	);
	return [
		next.ip,
		...next.aliases.filter((ip) => !old.aliases.includes(ip)),
		...next.links.filter((to) => !old.links.includes(to)),
	].every((place) => place !== undefined && seen.has(place));
}

/** What says where a record is. A name or a kind does not. */
const places = ["ip", "aliasIps", "port", "url", "domain", "probe"];

const part = (data: unknown, where: boolean) =>
	JSON.stringify(
		Object.entries(data as object)
			.filter(([k]) => k !== PROVENANCE && places.includes(k) === where)
			.sort(([a], [b]) => (a < b ? -1 : 1)),
	);

/** Whether a person's record still is where Ancharr's own look put it: they changed other things. */
async function placedByLook(
	kb: PrimaryRuntime["kb"],
	actor: Actor,
	key: string,
): Promise<boolean> {
	const [live, ...older] = await kb.history(actor, key);
	if (!live?.live || Reflect.get(live.data as object, PROVENANCE)) return false;
	// A revision that ended no other began the record, for the first time or after a removal.
	const followed = new Set(
		(
			await readStore(
				kb,
				`SELECT r.rev FROM akb_revision r JOIN akb_entry e ON e.id=r.entry_id JOIN akb_changeset c ON c.id=r.changeset_id
				WHERE e.space='main' AND e.key=? AND EXISTS(SELECT 1 FROM akb_publication p
					WHERE p.entry_id=e.id AND p.retired_seq=c.published_seq AND p.published_seq<c.published_seq)`,
				[key],
			)
		).map(({ rev }) => rev),
	);
	// Each part of it by itself: a link that setup added does not make a typed address its own.
	return places.every((field) => {
		const value = (data: unknown) =>
			JSON.stringify(Reflect.get(data as object, field));
		const here = value(live.data);
		if (here === undefined) return true;
		let first = live;
		for (const revision of older) {
			if (!followed.has(first.rev) || value(revision.data) !== here) break;
			first = revision;
		}
		return (
			!first.approved_by.length &&
			(["curator", "setup"] as const).some(
				(name) => publishingAgent(name).id === first.author,
			)
		);
	});
}

/** Whether the curator may follow this device without asking: no person gave it its address. */
export function mayFollow(keys: readonly string[]): Promise<boolean> {
	return withPrimary(async ({ kb }) => {
		for (const key of keys)
			if (!(await placedByLook(kb, publishingAgent("curator"), key)))
				return false;
		return true;
	});
}

/** Canonical JSON of an entry's top-level fields so restored revisions match regardless of key order. */
function canonicalData(raw: unknown): string {
	return JSON.stringify(
		Object.entries(JSON.parse(String(raw)) as Record<string, unknown>).sort(
			([a], [b]) => (a < b ? -1 : 1),
		),
	);
}

/**
 * Whether a retired entry was removed solely by undoing a different setup run's own unconfirmed
 * write, rather than by an owner deletion, a curator/chat undo, or an undo of this same run. A
 * fresh setup run may record it again; all other removals remain held.
 */
async function retiredOnlyByOtherSetupUndo(
	kb: PrimaryRuntime["kb"],
	key: string,
	write: Pick<AgentWrite, "agent" | "runId">,
): Promise<boolean> {
	if (write.agent !== "setup") return false;
	const [latest] = await readStore(
		kb,
		`SELECT
			c.run AS retired_run,
			r.rev AS retired_rev,
			r.author_id AS retired_author,
			r.data AS retired_data,
			a.author_id AS authored_author,
			a.run AS authored_run
		FROM akb_entry e
		JOIN akb_publication p ON p.entry_id = e.id
		JOIN akb_changeset c ON c.published_seq = p.retired_seq
		JOIN akb_revision r ON r.id = p.revision_id
		JOIN akb_changeset a ON a.id = r.changeset_id
		WHERE e.space = 'main'
			AND e.key = ?
			AND c.status = 'published'
			AND a.status = 'published'
			AND p.retired_seq IS NOT NULL
			AND NOT EXISTS (
				SELECT 1 FROM akb_revision nr
				WHERE nr.entry_id = e.id AND nr.changeset_id = c.id
			)
		ORDER BY p.retired_seq DESC, r.rev DESC
		LIMIT 1`,
		[key],
	);
	if (!latest || typeof latest.retired_run !== "string") return false;
	if (!latest.retired_run.startsWith("undo:")) return false;
	const undoneRun = latest.retired_run.slice("undo:".length);
	if (!undoneRun || undoneRun === write.runId) return false;
	const data = JSON.parse(String(latest.retired_data)) as Record<
		string,
		unknown
	>;
	const provenance = data[PROVENANCE];
	if (
		!provenance ||
		typeof provenance !== "object" ||
		(provenance as { run?: unknown }).run !== undoneRun
	)
		return false;
	const setupAuthor = publishingAgent("setup").id;
	if (
		latest.retired_author === setupAuthor &&
		latest.authored_author === setupAuthor &&
		latest.authored_run === undoneRun
	)
		return true;
	// A whole-run setup undo that first reverted a later edit or name batch restores setup's
	// revision as an owner-authored undo:* revision before retiring it under undo:<setupRunId>.
	// Prove from stored changeset history that the restored revision came from setup in that run.
	if (
		typeof latest.authored_run !== "string" ||
		!latest.authored_run.startsWith("undo:")
	)
		return false;
	const authored = await readStore(
		kb,
		`SELECT r.author_id AS rev_author, c.author_id AS changeset_author, r.data AS rev_data
		FROM akb_entry e
		JOIN akb_revision r ON r.entry_id = e.id
		JOIN akb_changeset c ON c.id = r.changeset_id
		WHERE e.space = 'main'
			AND e.key = ?
			AND r.rev < ?
			AND c.status = 'published'
			AND c.run = ?
		ORDER BY r.rev DESC`,
		[key, latest.retired_rev, undoneRun],
	);
	return (
		authored.length > 0 &&
		authored.every(
			(row) =>
				row.rev_author === setupAuthor && row.changeset_author === setupAuthor,
		) &&
		canonicalData(authored[0].rev_data) === canonicalData(latest.retired_data)
	);
}

async function heldReason(
	{ kb, archive }: PrimaryRuntime,
	actor: Actor,
	row: Row,
	write: Pick<AgentWrite, "agent" | "runId">,
	next: unknown,
): Promise<HeldReason | undefined> {
	const { agent } = write;
	const live = await kb.get(actor, row.key, { spaces: ["main"], raw: true });
	if (
		!live &&
		(await kb.history(actor, row.key)).length &&
		!(await retiredOnlyByOtherSetupUndo(kb, row.key, write))
	)
		return "removed";
	const data = live?.data as Record<string, unknown> | undefined;
	// Following a device changes only where it is. All a person said about it stays, and stays theirs.
	if (
		agent === "curator" &&
		data &&
		next &&
		part(data, false) === part(next, false) &&
		(await placedByLook(kb, actor, row.key))
	)
		return row.restricted ? "restricted-field" : undefined;
	// Every write a person makes or approves clears the provenance. An owner's undo that brings an
	// agent's earlier version back keeps it: undoing a run confirms nothing about what was there.
	if (live && !data?.[PROVENANCE]) return "owner-confirmed";
	// As knowledge reads the record: its raw word may be Ancharr's old default.
	const role = archive.inventory.hosts?.find(
		({ id }) => row.ref === `host:${id}`,
	)?.role;
	if (agent !== "chat" && isToldServer({ ...data, role }))
		return "owner-confirmed";
	if (row.decision || data?.category === "decision") return "decision";
	if (row.restricted) return "restricted-field";
	return undefined;
}

/** Split a write into what may publish now and what waits for the owner. */
async function classify(
	ctx: PrimaryRuntime,
	actor: Actor,
	rows: Row[],
	write: AgentWrite,
) {
	// Validates every reference, so a record that points at nothing refuses the whole write.
	const target = mergeArchive(ctx.archive, join(rows));
	const changed = new Map(
		changedEntries(ctx.archive, target).map(({ entry }) => [
			entry.key,
			entry.data,
		]),
	);
	const held = new Map<string, HeldReason>();
	const moving = rows.filter(({ key }) => changed.has(key));
	for (const row of moving) {
		const reason =
			(await heldReason(ctx, actor, row, write, changed.get(row.key))) ??
			(staysHome(target, row, write.scope) ? undefined : "outside-address") ??
			(moves(ctx.archive, target, row, write) &&
			!isFollowed(ctx.archive, target, row, write) &&
			!findsDevice(ctx.archive, target, row, write)
				? "owner-decides"
				: undefined);
		if (reason) held.set(row.ref, reason);
	}
	const missing = new Set(
		moving.filter(({ key }) => !ctx.revisions.has(key)).map(({ ref }) => ref),
	);
	for (let size = -1; size !== held.size; ) {
		size = held.size;
		for (const { ref, needs } of moving)
			if (
				!held.has(ref) &&
				needs.some((need) => missing.has(need) && held.has(need))
			)
				held.set(ref, "depends-on-held");
	}
	return { held, moving, target };
}

/**
 * Record what a run observed or inferred. New records and the agent's own earlier ones publish at
 * once, with who, which run and what evidence in AKB's history. Anything a person confirmed, any
 * decision and anything removed before is held, untouched, and optionally filed for the owner.
 */
export async function writeAgentKnowledge(
	write: AgentWrite,
): Promise<AgentWriteResult> {
	// Only a pass that holds the curator's lease right now may write as the curator.
	if (write.agent === "curator" && !isLivePass(write.runId))
		throw new ActionFailure(403, "Not a running curator pass");
	const { rows, provenance } = checkedWrite(write);
	const { agent, runId, step, changes, evidence = {} } = write;
	const actor = publishingAgent(agent);
	const request = {
		type: "system" as const,
		ref: `ancharr:step:${sha({ changes, evidence })}`,
	};
	const { replayed, entries, waiting } = await withPrimary(async (ctx) => {
		const earlier = await findChange(ctx.kb, actor.id, `${runId}:${step}`);
		// A step name stands for one write. Reusing it for another is a caller's mistake.
		requireChange(
			!earlier || earlier.evidence.some(({ ref }) => ref === request.ref),
		);
		const {
			held,
			moving,
			target: proposed,
		} = await classify(ctx, actor, rows, write);
		if (!earlier) {
			const known = new Map(
				rows.map((row) => [row.ref, addressesOf(proposed, row)]),
			);
			refuseMismatch(
				Object.entries(evidence),
				(ref, id) =>
					known.get(ref)?.has(write.observations?.get(id) ?? "") ?? true,
			);
		}
		const done = new Set(earlier?.ops.map((op) => ("key" in op ? op.key : "")));
		const direct = moving.filter(({ ref }) => !held.has(ref));
		if (write.dryRun) for (const { key } of direct) done.add(key);
		else if (!earlier && direct.length) {
			const target = mergeArchive(ctx.archive, join(direct));
			const refs = new Map(direct.map(({ key, ref }) => [key, ref]));
			const theirs = new Set<string>();
			for (const { key } of direct) {
				const live = await ctx.kb.get(actor, key, {
					spaces: ["main"],
					raw: true,
				});
				if (live && !Reflect.get(live.data as object, PROVENANCE))
					theirs.add(key);
			}
			const ops = await operations(
				ctx.kb,
				actor,
				ctx.archive,
				target,
				(key) => {
					const ref = refs.get(key);
					requireChange(ref);
					return theirs.has(key) ? undefined : provenance(ref);
				},
			);
			const observed = new Set(
				direct.flatMap(({ ref }) => provenance(ref).observations ?? []),
			);
			// Asked again here, where knowledge is written one change at a time: a setup run that starts
			// after this writes after it.
			if (agent === "curator") {
				if (!isLivePass(runId))
					throw new ActionFailure(403, "Not a running curator pass");
				if (setupWrites())
					throw new KnowledgeUnavailable("Setup is at work. Try again.");
			}
			const { status } = await submitOnce(ctx.kb, actor, {
				ops,
				reason: `Ancharr ${agent} run ${runId}`,
				evidence: [
					request,
					...[...observed].map((id) => ({
						type: "system" as const,
						ref: `ancharr:observation:${id}`,
					})),
				],
				run: runId,
				idempotency_key: `${runId}:${step}`,
			});
			requireChange(
				status === "published" &&
					archiveDigest(await readPrimary(ctx.kb, actor)) ===
						archiveDigest(target),
			);
			if (agent === "curator")
				db.insert(auditLog)
					.values({
						actor: "curator",
						action: "kb.agent_write",
						target: `${runId}:${step}`,
						outcome: "ok",
						userId: null,
					})
					.run();
			else auditAction("hub-ai", "kb.agent_write", "ok", `${runId}:${step}`);
			for (const { key } of direct) done.add(key);
		}
		const waiting: Row[] = [];
		const entries = rows.map((row): AgentWriteEntry => {
			const { ref, key } = row;
			const { basis } = provenance(ref);
			if (done.has(key)) return { ref, outcome: "published", basis };
			if (!moving.includes(row)) return { ref, outcome: "unchanged", basis };
			const reason = held.get(ref) ?? "changed-since";
			if (reason !== "changed-since") waiting.push(row);
			return { ref, outcome: "held", basis, reason };
		});
		return { replayed: !!earlier, entries, waiting };
	});
	if (write.dryRun || !write.propose || !waiting.length)
		return { replayed, entries, proposal: null };
	const input = { runId, changes: join(waiting) };
	const { startedBy } = write.propose;
	const job = await proposePrimaryAction(
		() => ({
			action: AGENT_CHANGE_ACTION,
			version: 1,
			actor: "hub-ai",
			input,
			// Each record is bound to its own revision, so a run's proposal can wait for its owner.
			expiresInMs: proposalLifetime,
			...prepareAgentChange(input),
		}),
		startedBy,
	);
	auditAction("hub-ai", `kb.propose.${agent}`, "ok", `${runId}:${job.id}`);
	return {
		replayed,
		entries,
		proposal: { id: job.id, expiresAt: job.expiresAt.toISOString() },
	};
}

export const agentChangeInputSchema = z.strictObject({
	runId: z.string().regex(/^[\w.:-]{1,90}$/),
	changes: z.unknown(),
});

/** Rebuild a held change against today's records, for its preview and the owner's approval. */
export function prepareAgentChange({
	changes,
}: z.infer<typeof agentChangeInputSchema>) {
	return prepareRecords(changes);
}

/** The one record a row holds, out of the archive shape around it, for a card. */
export function recordOf({ inventory, facts }: KnowledgeArchive): unknown {
	const {
		hosts,
		services,
		links,
		$schema: _schema,
		updated: _updated,
		...network
	} = inventory;
	return hosts?.[0] ?? services?.[0] ?? links?.[0] ?? facts[0] ?? network;
}

/** A proposal to add or change records, in the portable archive's shape. Never removes any. */
export function prepareRecords(changes: unknown) {
	const patch = parseKnowledgeArchive(changes);
	const rows = recordRows(patch);
	const recorded = new Map(
		recordRows(primaryArchive()).map(({ ref, part }) => [ref, part]),
	);
	const target = rows.length === 1 ? rows[0].ref : `${rows.length} records`;
	return {
		target,
		current: rows.map(({ ref }) => recorded.get(ref) ?? null),
		patch,
		verify(
			_snapshot: unknown,
			verified: (resourceId: string, result: unknown) => void,
			saved: KnowledgeArchive,
		) {
			if (archiveDigest(mergeArchive(saved, patch)) !== archiveDigest(saved))
				throw new Error("KB agent change read-back mismatch");
			verified(target, { records: rows.map(({ ref }) => ref) });
		},
		execute: publishedByAkb,
	};
}

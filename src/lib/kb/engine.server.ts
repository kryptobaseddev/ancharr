import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { count, desc, eq, sql } from "drizzle-orm";

import { db, sqlite } from "#/db";
import {
	auditLog,
	hosts,
	kbDrives,
	kbFacts,
	kbLinks,
	kbNetworks,
	kbVolumes,
	services,
} from "#/db/schema";
import { auditUserId } from "#/lib/audit-context.server";
import type { MirrorStatus } from "./akb/mirror.server";
import {
	assertSafeKnowledge,
	type KnowledgeArchive,
	KnowledgeValidationError,
	parseKnowledgeArchive,
} from "./archive";

export { KnowledgeValidationError };

let hydratedDir: string | undefined;

// A merge nested in an outer transaction writes its mirrors before that transaction settles.
// It records a token in the same transaction; a token gone after settling means a rollback.
sqlite.exec(
	"CREATE TEMP TABLE IF NOT EXISTS kb_mirror_commits (token TEXT PRIMARY KEY)",
);
const pendingMirrors: {
	token: string;
	journal: string;
	originals: Map<string, string | null>;
}[] = [];
// Each merge saves the originals of its mirrors in a journal before replacing them, and removes
// it once the write is settled. A journal left by a crash marks mirrors that may be uncommitted.
const mirrorNames = new Set([
	"inventory.json",
	"facts.json",
	"compiled-context.md",
]);
const journalName = /^\.mirror-journal-[0-9a-f-]+\.json$/;
let journalSeq = 0;

/** Mirrors are private instance data and must never be written into templates. */
export function resolveKbDir(): string {
	return path.resolve(process.env.ANCHARR_KB_DIR || "./kb/local");
}

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!slug) throw new KnowledgeValidationError();
	return slug;
}

function readSeed(file: string, fallback: unknown): unknown {
	if (!fs.existsSync(file)) return fallback;
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (error instanceof SyntaxError) throw new KnowledgeValidationError();
		throw error;
	}
}

function counts() {
	return {
		hostsCount: db.select({ total: count() }).from(hosts).get()?.total ?? 0,
		servicesCount:
			db.select({ total: count() }).from(services).get()?.total ?? 0,
		factsCount: db.select({ total: count() }).from(kbFacts).get()?.total ?? 0,
	};
}

/** Validate both seed files before changing SQLite, including on forced resync. */
export async function ensureKnowledgeBaseLoaded(force = false) {
	const kbDir = resolveKbDir();
	const compiledPath = path.join(kbDir, "compiled-context.md");
	if (hydratedDir !== kbDir || force) {
		// Seeds are read only after interrupted mirror writes are undone.
		settleMirrors();
		recoverMirrorJournals(kbDir);
		const inventoryFile = path.join(kbDir, "inventory.json");
		const seed = parseKnowledgeArchive({
			version: 1,
			inventory: readSeed(
				fs.existsSync(inventoryFile)
					? inventoryFile
					: path.join(kbDir, "inventory.example.json"),
				{},
			),
			facts: readSeed(path.join(kbDir, "facts.json"), []),
		});
		mergeKnowledge(seed, force ? "kb.resync" : "kb.hydrate", "kb-sync");
		hydratedDir = kbDir;
	} else if (!fs.existsSync(compiledPath)) {
		await writeCompiledContextFile(kbDir);
	}
	return { kbDir, ...counts(), compiledPath };
}

type MergeAction =
	| "kb.import"
	| "kb.hydrate"
	| "kb.resync"
	| "kb.record_fact"
	| "kb.add_device"
	| "kb.add_service"
	| "kb.record_route"
	| "kb.set_network";

function syncInventoryIntoDb(
	{ inventory: inv, facts }: KnowledgeArchive,
	action: MergeAction,
) {
	// Cold starts fill gaps only. Replacing newer SQLite records requires an explicit write.
	const setWhere = action === "kb.hydrate" ? sql`false` : undefined;
	const gateway = inv.network?.gateway;
	const dns = inv.network?.dns;
	if (inv.network || inv.owner || inv.domain) {
		const network = {
			id: "primary",
			owner: inv.owner,
			domain: inv.domain,
			subnet: inv.network?.subnet,
			gatewayIp: gateway?.ip,
			gatewayDevice: gateway?.device,
			dhcpPool: gateway?.dhcpPool,
			primaryDns: dns?.primary,
			secondaryDns: dns?.secondary,
			dnsProvider: dns?.provider,
			wildcardTarget: dns?.wildcardTarget,
			sslSummary: dns?.sslCert,
			portForwardsJson: JSON.stringify(gateway?.portForwards),
		};
		// New rows store blanks, never column defaults; updates only touch supplied fields.
		db.insert(kbNetworks)
			.values({
				...network,
				owner: network.owner ?? "",
				domain: network.domain ?? "",
				subnet: network.subnet ?? "",
				gatewayIp: network.gatewayIp ?? "",
			})
			.onConflictDoUpdate({ target: kbNetworks.id, set: network, setWhere })
			.run();
	}

	const seen = new Set<string>();
	function unique(key: string) {
		if (seen.has(key)) throw new KnowledgeValidationError();
		seen.add(key);
	}
	const validHosts = new Set(
		db
			.select({ id: hosts.id })
			.from(hosts)
			.all()
			.map((h) => h.id),
	);
	const validServices = new Set(
		db
			.select({ id: services.id })
			.from(services)
			.all()
			.map((s) => s.id),
	);
	for (const h of inv.hosts ?? []) {
		unique("host:" + h.id);
		validHosts.add(h.id);
		const host = {
			id: h.id,
			name: h.name,
			role: h.role,
			ip: h.ip,
			aliasIpsJson: JSON.stringify(h.aliasIps),
			mac: h.mac,
			os: h.os,
			adminUrl: h.url,
			sshCommand: h.ssh,
			status: h.status,
			statusNote: h.statusNote,
			hardwareJson: JSON.stringify(h.hardware),
			probeJson: JSON.stringify(h.probe),
		};
		db.insert(hosts)
			.values(host)
			.onConflictDoUpdate({ target: hosts.id, set: host, setWhere })
			.run();

		for (const volume of h.volumes ?? []) {
			const id = h.id + ":" + slugify(volume.name);
			unique("volume:" + id);
			const previous = db
				.select({ name: kbVolumes.name })
				.from(kbVolumes)
				.where(eq(kbVolumes.id, id))
				.get();
			if (previous && previous.name !== volume.name)
				throw new KnowledgeValidationError();
			db.insert(kbVolumes)
				.values({ id, hostId: h.id, ...volume })
				.onConflictDoUpdate({ target: kbVolumes.id, set: volume, setWhere })
				.run();
		}
		for (const drive of h.drives ?? []) {
			const id = h.id + ":" + slugify(drive.bay);
			unique("drive:" + id);
			const previous = db
				.select({ bay: kbDrives.bay })
				.from(kbDrives)
				.where(eq(kbDrives.id, id))
				.get();
			if (previous && previous.bay !== drive.bay)
				throw new KnowledgeValidationError();
			db.insert(kbDrives)
				.values({ id, hostId: h.id, ...drive })
				.onConflictDoUpdate({ target: kbDrives.id, set: drive, setWhere })
				.run();
		}
	}

	for (const s of inv.services ?? []) {
		unique("service:" + s.id);
		validServices.add(s.id);
		if (s.host && !validHosts.has(s.host)) throw new KnowledgeValidationError();
		const service = {
			id: s.id,
			name: s.name,
			category: s.category,
			hostId: s.host,
			ip: s.ip,
			port: s.port,
			domain: s.domain,
			url: s.url,
			containerName: s.container,
			probeJson: JSON.stringify(s.probe),
			description: s.desc,
		};
		db.insert(services)
			.values(service)
			.onConflictDoUpdate({ target: services.id, set: service, setWhere })
			.run();
	}

	for (const { from, to, label, type = "network" } of inv.links ?? []) {
		if (!validHosts.has(from) || !validHosts.has(to))
			throw new KnowledgeValidationError();
		const id = from + "->" + to + ":" + slugify(type);
		unique("link:" + id);
		const previous = db
			.select({ linkType: kbLinks.linkType })
			.from(kbLinks)
			.where(eq(kbLinks.id, id))
			.get();
		if (previous && previous.linkType !== type)
			throw new KnowledgeValidationError();
		db.insert(kbLinks)
			.values({ id, fromHostId: from, toHostId: to, label, linkType: type })
			.onConflictDoUpdate({
				target: kbLinks.id,
				set: { label, linkType: type },
				setWhere,
			})
			.run();
	}
	for (const { tags, ...fact } of facts) {
		unique("fact:" + fact.slug);
		if (
			(fact.hostId && !validHosts.has(fact.hostId)) ||
			(fact.serviceId && !validServices.has(fact.serviceId))
		)
			throw new KnowledgeValidationError();
		const row = {
			...fact,
			tagsJson: JSON.stringify(tags),
			updatedAt: action === "kb.record_fact" ? new Date() : undefined,
		};
		db.insert(kbFacts)
			.values({ id: "fact-" + fact.slug, ...row })
			.onConflictDoUpdate({ target: kbFacts.slug, set: row, setWhere })
			.run();
	}
}

/** Synchronous snapshot of the loaded KB; callers must have awaited ensureKnowledgeBaseLoaded. */
export function readKnowledgeSnapshotFromDb() {
	const network = db
		.select()
		.from(kbNetworks)
		.where(eq(kbNetworks.id, "primary"))
		.get();
	const volumes = db.select().from(kbVolumes).all();
	const drives = db.select().from(kbDrives).all();
	const snapshot = {
		network: network
			? {
					id: network.id,
					owner: network.owner,
					domain: network.domain,
					subnet: network.subnet,
					gatewayIp: network.gatewayIp,
					gatewayDevice: network.gatewayDevice,
					dhcpPool: network.dhcpPool,
					primaryDns: network.primaryDns,
					secondaryDns: network.secondaryDns,
					dnsProvider: network.dnsProvider,
					wildcardTarget: network.wildcardTarget,
					sslSummary: network.sslSummary,
					portForwards: JSON.parse(network.portForwardsJson) as unknown,
					updatedAt: network.updatedAt,
				}
			: null,
		hosts: db
			.select()
			.from(hosts)
			.all()
			.map(
				({
					aliasIpsJson,
					hardwareJson,
					probeJson,
					metadataJson: _metadata,
					...h
				}) => ({
					...h,
					aliasIps: JSON.parse(aliasIpsJson) as string[],
					hardware: JSON.parse(hardwareJson) as Record<string, unknown>,
					probe: JSON.parse(probeJson) as Record<string, unknown>,
					volumes: volumes.filter((v) => v.hostId === h.id),
					drives: drives.filter((d) => d.hostId === h.id),
				}),
			),
		services: db
			.select()
			.from(services)
			.all()
			.map(({ probeJson, ...s }) => ({
				...s,
				probe: JSON.parse(probeJson) as Record<string, unknown>,
			})),
		links: db.select().from(kbLinks).all(),
		facts: db
			.select()
			.from(kbFacts)
			.orderBy(desc(kbFacts.updatedAt), kbFacts.slug)
			.all()
			.map(({ tagsJson, ...f }) => ({
				...f,
				tags: JSON.parse(tagsJson) as string[],
			})),
	};
	assertSafeKnowledge(snapshot);
	return snapshot;
}

type Snapshot = ReturnType<typeof readKnowledgeSnapshotFromDb>;

function toArchive({
	network,
	hosts,
	services,
	links,
	facts,
}: Snapshot): KnowledgeArchive {
	return parseKnowledgeArchive({
		version: 1,
		inventory: {
			owner: network?.owner || undefined,
			domain: network?.domain || undefined,
			network: network
				? {
						subnet: network.subnet || undefined,
						gateway: {
							ip: network.gatewayIp || undefined,
							device: network.gatewayDevice ?? undefined,
							dhcpPool: network.dhcpPool ?? undefined,
							portForwards: network.portForwards,
						},
						dns: {
							primary: network.primaryDns ?? undefined,
							secondary: network.secondaryDns ?? undefined,
							provider: network.dnsProvider ?? undefined,
							wildcardTarget: network.wildcardTarget ?? undefined,
							sslCert: network.sslSummary ?? undefined,
						},
					}
				: undefined,
			hosts: hosts.map((h) => ({
				id: h.id,
				name: h.name,
				role: h.role,
				ip: h.ip,
				aliasIps: h.aliasIps,
				mac: h.mac ?? undefined,
				os: h.os ?? undefined,
				url: h.adminUrl ?? undefined,
				ssh: h.sshCommand ?? undefined,
				status: h.status,
				statusNote: h.statusNote ?? undefined,
				hardware: h.hardware,
				probe: h.probe,
				volumes: h.volumes.map((v) => ({
					name: v.name,
					raid: v.raid,
					filesystem: v.filesystem ?? undefined,
					capacity: v.capacity ?? undefined,
					state: v.state,
					note: v.note ?? undefined,
				})),
				drives: h.drives.map((d) => ({
					bay: d.bay,
					dev: d.dev ?? undefined,
					model: d.model ?? undefined,
					size: d.size ?? undefined,
					serial: d.serial ?? undefined,
					pool: d.pool ?? undefined,
					status: d.status,
				})),
			})),
			services: services.map((s) => ({
				id: s.id,
				name: s.name,
				category: s.category,
				host: s.hostId ?? undefined,
				container: s.containerName ?? undefined,
				ip: s.ip,
				port: s.port,
				domain: s.domain ?? undefined,
				url: s.url,
				probe: s.probe,
				desc: s.description ?? undefined,
			})),
			links: links.map((l) => ({
				from: l.fromHostId,
				to: l.toHostId,
				label: l.label,
				type: l.linkType,
			})),
		},
		facts: facts
			.map((f) => ({
				slug: f.slug,
				category: f.category,
				title: f.title,
				summary: f.summary,
				content: f.content,
				tags: f.tags,
				source: f.source,
				confidence: f.confidence,
				hostId: f.hostId ?? undefined,
				serviceId: f.serviceId ?? undefined,
			}))
			.sort((a, b) => a.slug.localeCompare(b.slug)),
	});
}

/** Returns the normalized home inventory without private provider configuration. */
export async function getFullKnowledgeSnapshot() {
	await ensureKnowledgeBaseLoaded();
	return readKnowledgeSnapshotFromDb();
}

/** Portable backup excluding providers, credentials, AI settings and audit records. */
export async function exportKnowledgeBase(): Promise<KnowledgeArchive> {
	return toArchive(await getFullKnowledgeSnapshot());
}

/** Revision of an exported archive, so an import can refuse a preview that has gone stale. */
export function knowledgeRevision(archive: KnowledgeArchive): string {
	return createHash("sha256").update(JSON.stringify(archive)).digest("hex");
}

/** The archive changed after the owner previewed the import. */
export class KnowledgeChangedError extends Error {}

/** Merge by stable ID or fact slug, preserving entries omitted from the archive. */
export async function importKnowledgeBase(input: unknown, expected?: string) {
	const archive = parseKnowledgeArchive(input);
	await ensureKnowledgeBaseLoaded();
	// Compared inside the single-writer transaction, after loading, against what export returns.
	mergeKnowledge(archive, "kb.import", "ui", undefined, () => {
		if (
			expected &&
			knowledgeRevision(toArchive(readKnowledgeSnapshotFromDb())) !== expected
		)
			throw new KnowledgeChangedError();
	});
	// The mirror finishes in the background; the import reports it only if it settles quickly.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const akbMirror = await Promise.race([
		akbMirrorSettled(),
		new Promise<"queued">((done) => {
			timer = setTimeout(done, 2000, "queued");
		}),
	]);
	clearTimeout(timer);
	return { ...counts(), akbMirror };
}

/** Compact homelab briefing for the Hub AI and MCP context resource. */
export async function compileAgentContextPack(
	skipHydrate = false,
): Promise<string> {
	return renderContext(
		skipHydrate
			? readKnowledgeSnapshotFromDb()
			: await getFullKnowledgeSnapshot(),
	);
}

function renderContext(snap: Snapshot): string {
	const lines: string[] = [];

	lines.push("# Ancharr Homelab Knowledge Base — Live Context Pack");
	lines.push(
		`> Auto-compiled from Ancharr SQLite KB | Domain: \`${snap.network?.domain || "home.local"}\` | Subnet: \`${snap.network?.subnet || "unknown"}\``,
	);
	lines.push("");

	if (snap.network) {
		lines.push("## Network & Ingress");
		lines.push(
			`- **Gateway:** \`${snap.network.gatewayIp}\` (${snap.network.gatewayDevice || "Router"}) | DHCP: \`${snap.network.dhcpPool || "n/a"}\``,
		);
		lines.push(
			`- **DNS:** Primary \`${snap.network.primaryDns}\` (${snap.network.dnsProvider}) | Secondary: \`${snap.network.secondaryDns || "none"}\``,
		);
		lines.push(
			`- **Wildcard Ingress:** \`${snap.network.wildcardTarget}\` | SSL: ${snap.network.sslSummary || "n/a"}`,
		);
		lines.push("");
	}

	lines.push(`## Hosts & Storage (${snap.hosts.length})`);
	for (const h of snap.hosts) {
		const aliases =
			h.aliasIps.length > 0 ? ` (aliases: ${h.aliasIps.join(", ")})` : "";
		lines.push(
			`### ${h.name} [\`${h.id}\`] — \`${h.ip}\`${aliases} (${h.status})`,
		);
		lines.push(`- **Role:** ${h.role}`);
		if (h.os) lines.push(`- **OS:** ${h.os}`);
		if (h.sshCommand)
			lines.push(
				`- **SSH:** \`${h.sshCommand}\` | **Admin:** ${h.adminUrl ?? "n/a"}`,
			);
		if (h.statusNote) lines.push(`- **Status Note:** ${h.statusNote}`);
		for (const v of h.volumes) {
			lines.push(
				`  - Volume \`${v.name}\`: ${v.raid} | ${v.capacity} | **${v.state}**${v.note ? ` — ${v.note}` : ""}`,
			);
		}
		const flaggedDrives = h.drives.filter(
			(d) => !d.status.startsWith("healthy"),
		);
		for (const d of flaggedDrives) {
			lines.push(
				`  - ⚠️ Drive ${d.bay} (\`${d.dev}\`, SN \`${d.serial}\`, ${d.size}): **${d.status}**`,
			);
		}
	}
	lines.push("");

	if (snap.links.length > 0) {
		lines.push("## Topology");
		for (const link of snap.links) {
			lines.push(
				`- ${link.fromHostId} → ${link.toHostId} (${link.linkType}): ${link.label}`,
			);
		}
		lines.push("");
	}

	lines.push(`## Services (${snap.services.length})`);
	lines.push("| Service | Category | Host | Endpoint | Domain | Container |");
	lines.push("|---|---|---|---|---|---|");
	for (const s of snap.services) {
		lines.push(
			`| ${s.name} | ${s.category} | ${s.hostId ?? "-"} | \`${s.ip}:${s.port}\` | ${s.domain ?? "-"} | ${s.containerName ?? "-"} |`,
		);
	}
	lines.push("");

	lines.push(
		`## Operational Facts, Caveats & Decisions (${snap.facts.length})`,
	);
	for (const f of snap.facts) {
		lines.push(
			`- **[${f.category.toUpperCase()} / ${f.confidence}] ${f.title}** (\`${f.slug}\`): ${f.summary}`,
		);
	}
	lines.push("");

	return lines.join("\n");
}

function replaceFile(file: string, content: string) {
	const tmp = file + "." + randomUUID();
	try {
		fs.writeFileSync(tmp, content, {
			encoding: "utf8",
			flag: "wx",
			mode: 0o600,
		});
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

function restoreMirrors(originals: Map<string, string | null>) {
	for (const [file, original] of originals) {
		if (original === null) fs.rmSync(file, { force: true });
		else replaceFile(file, original);
	}
}

/** Undo, newest first, mirror writes whose journal outlived its process; committed rows stay in SQLite. */
function recoverMirrorJournals(kbDir: string) {
	if (!fs.existsSync(kbDir)) return;
	const live = new Set(pendingMirrors.map((entry) => entry.journal));
	const journals = fs
		.readdirSync(kbDir)
		.filter((name) => journalName.test(name))
		.map((name) => path.join(kbDir, name))
		.filter((journal) => !live.has(journal))
		// Every journal is checked before any file is restored; a malformed one stops startup.
		.map((journal) => ({ journal, ...readMirrorJournal(kbDir, journal) }))
		.sort((a, b) => b.seq - a.seq);
	for (const { journal, originals } of journals) {
		restoreMirrors(originals);
		fs.rmSync(journal, { force: true });
	}
}

/** A journal is filesystem input: only the mirrors this engine writes, inside kbDir. */
function readMirrorJournal(kbDir: string, journal: string) {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(journal, "utf8"));
	} catch (error) {
		if (error instanceof SyntaxError) throw new KnowledgeValidationError();
		throw error;
	}
	const { seq, files } = (parsed ?? {}) as { seq?: unknown; files?: unknown };
	if (
		!Number.isSafeInteger(seq) ||
		(seq as number) < 0 ||
		typeof files !== "object" ||
		files === null ||
		Array.isArray(files)
	)
		throw new KnowledgeValidationError();
	const originals = new Map<string, string | null>();
	for (const [name, original] of Object.entries(files)) {
		if (
			!mirrorNames.has(name) ||
			(original !== null && typeof original !== "string")
		)
			throw new KnowledgeValidationError();
		originals.set(path.join(kbDir, name), original);
	}
	return { seq: seq as number, originals };
}

/** Once no transaction is open, undo the mirror writes of nested merges that rolled back. */
function settleMirrors() {
	if (sqlite.inTransaction) return;
	const kept = new Set<string>();
	for (const { token, journal, originals } of pendingMirrors
		.splice(0)
		.reverse()) {
		const committed =
			sqlite
				.prepare("DELETE FROM temp.kb_mirror_commits WHERE token = ?")
				.run(token).changes > 0;
		// A later committed write already holds the file's current content.
		for (const file of originals.keys())
			if (committed) kept.add(file);
			else if (kept.has(file)) originals.delete(file);
		if (!committed) restoreMirrors(originals);
		fs.rmSync(journal, { force: true });
	}
}

/** Persist just the readable mirror when a missing file needs regeneration. */
export async function writeCompiledContextFile(
	kbDir = resolveKbDir(),
): Promise<string> {
	const file = path.join(kbDir, "compiled-context.md");
	fs.mkdirSync(kbDir, { recursive: true, mode: 0o700 });
	replaceFile(file, renderContext(readKnowledgeSnapshotFromDb()));
	return file;
}

function mergeKnowledge(
	data: KnowledgeArchive,
	action: MergeAction,
	actor: string,
	verify?: (snapshot: Snapshot) => void,
	precheck?: () => void,
) {
	settleMirrors();
	const nested = sqlite.inTransaction;
	const token = randomUUID();
	const kbDir = resolveKbDir();
	fs.mkdirSync(kbDir, { recursive: true, mode: 0o700 });
	const originals = new Map<string, string | null>();
	const journal = path.join(kbDir, `.mirror-journal-${token}.json`);
	const seq = Date.now() * 1000 + (journalSeq++ % 1000);
	function publish(name: string, value: string) {
		const file = path.join(kbDir, name);
		const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
		if (original === value) return;
		originals.set(file, original);
		// The journal holds every original before the mirror changes.
		const files = Object.fromEntries(
			[...originals].map(([entry, text]) => [path.basename(entry), text]),
		);
		replaceFile(journal, JSON.stringify({ seq, files }));
		replaceFile(file, value);
	}

	try {
		// No await inside a better-sqlite3 transaction. Serialize all mirror writes with the DB writer.
		db.transaction(
			() => {
				precheck?.();
				syncInventoryIntoDb(data, action);
				db.insert(auditLog)
					.values({
						actor,
						action,
						target:
							action === "kb.record_fact"
								? data.facts[0].slug
								: "knowledge-base",
						argsJson: JSON.stringify({
							hosts: data.inventory.hosts?.length ?? 0,
							services: data.inventory.services?.length ?? 0,
							facts: data.facts.length,
						}),
						outcome: "ok",
						userId: auditUserId(),
					})
					.run();
				const snapshot = readKnowledgeSnapshotFromDb();
				verify?.(snapshot);
				if (action !== "kb.hydrate") {
					const { inventory, facts } = toArchive(snapshot);
					if (action !== "kb.record_fact") {
						publish(
							"inventory.json",
							JSON.stringify(
								{
									$schema:
										data.inventory.$schema ??
										"https://ancharr.dev/schemas/homelab-inventory.v1.json",
									updated: new Date().toISOString().slice(0, 10),
									...inventory,
								},
								null,
								2,
							) + "\n",
						);
					}
					if (
						action !== "kb.add_device" &&
						action !== "kb.add_service" &&
						action !== "kb.set_network"
					)
						publish("facts.json", JSON.stringify(facts, null, 2) + "\n");
				}
				publish("compiled-context.md", renderContext(snapshot));
				if (nested && originals.size > 0)
					sqlite
						.prepare("INSERT INTO temp.kb_mirror_commits (token) VALUES (?)")
						.run(token);
			},
			{ behavior: "immediate" },
		);
	} catch (error) {
		restoreMirrors(originals);
		fs.rmSync(journal, { force: true });
		throw error;
	}
	if (!nested) fs.rmSync(journal, { force: true });
	else if (originals.size > 0) {
		pendingMirrors.push({ token, journal, originals });
		// Transactions never await, so the outer one has settled before this runs.
		queueMicrotask(settleMirrors);
	}
	// Every write and every cold start mirrors into akb, in the background (T062).
	void mirrorToAkb();
}

let akbMirror: Promise<MirrorStatus> = Promise.resolve("ok");

/** akb mirrors the committed archive, one run at a time, while the archive stays the record. */
function mirrorToAkb(): Promise<MirrorStatus> {
	const read = () => toArchive(readKnowledgeSnapshotFromDb());
	akbMirror = akbMirror
		.then(() => import("./akb/mirror.server"))
		.then((m) => m.mirrorArchive(read))
		.catch(() => {
			// The mirror module did not load; akb's stale revision makes the next run retry.
			console.error("akb mirror failed: load");
			return "failed" as const;
		});
	return akbMirror;
}

/** Owner-only: whether akb is current and which entries it left out. */
export async function akbMirrorStatus() {
	const archive = await exportKnowledgeBase();
	return (await import("./akb/mirror.server")).mirrorStatus(archive);
}

/** Settles once every queued akb mirror has run. */
export function akbMirrorSettled(): Promise<MirrorStatus> {
	return akbMirror;
}

/** Search the hydrated network with an optional inventory scope. */
export async function searchKnowledgeBase(
	query: string,
	scope: "all" | "hosts" | "services" | "storage" | "facts" = "all",
) {
	const snap = await getFullKnowledgeSnapshot();
	const q = query.trim().toLowerCase();
	const match = (value: unknown) =>
		!q || JSON.stringify(value).toLowerCase().includes(q);

	return {
		query,
		scope,
		network: scope === "all" && match(snap.network) ? snap.network : null,
		links: scope === "all" ? snap.links.filter(match) : [],
		hosts:
			scope === "storage"
				? snap.hosts.filter(
						(h) => h.volumes.some(match) || h.drives.some(match),
					)
				: scope === "all" || scope === "hosts"
					? snap.hosts.filter((h) => match(h))
					: [],
		services:
			scope === "all" || scope === "services"
				? snap.services.filter((s) => match(s))
				: [],
		facts:
			scope === "all" || scope === "facts"
				? snap.facts.filter((f) => match(f))
				: [],
	};
}

type FactInput = Omit<KnowledgeArchive["facts"][number], "slug"> & {
	slug?: string;
	actor?: "ui" | "hub-ai" | "mcp" | "kb-sync";
};

/** Resolve a proposed update without writing. Caller holds the approval lock during execution. */
export function prepareKnowledgeFact(input: FactInput) {
	const { actor = "mcp", source = "agent", ...fact } = input;
	const slug = slugify(input.slug || input.title);
	const archive = parseKnowledgeArchive({
		version: 1,
		inventory: {},
		facts: [{ ...fact, slug, source }],
	});
	const expected = archive.facts[0];
	if (
		(expected.hostId &&
			!db
				.select({ id: hosts.id })
				.from(hosts)
				.where(eq(hosts.id, expected.hostId))
				.get()) ||
		(expected.serviceId &&
			!db
				.select({ id: services.id })
				.from(services)
				.where(eq(services.id, expected.serviceId))
				.get())
	)
		throw new KnowledgeValidationError();
	const current =
		db.select().from(kbFacts).where(eq(kbFacts.slug, slug)).get() ?? null;
	return {
		target: slug,
		current,
		execute(verified: (resourceId: string, result: unknown) => void) {
			mergeKnowledge(archive, "kb.record_fact", actor, (snapshot) => {
				const saved = snapshot.facts.find((row) => row.slug === slug);
				if (
					!saved ||
					Object.entries(expected).some(
						([key, value]) =>
							value !== undefined &&
							JSON.stringify(Reflect.get(saved, key)) !== JSON.stringify(value),
					)
				) {
					throw new Error("KB fact read-back mismatch");
				}
				const { id, title, category } = saved;
				verified(id, { id, slug, title, category });
			});
		},
	};
}

/** Add a local inventory entry only after checking all primary and alias addresses. */
export function prepareKnowledgeDevice(
	device: { id: string; name: string; ip: string; role: string; url: string },
	actor: string,
) {
	const conflicts = readKnowledgeSnapshotFromDb().hosts.filter(
		(h) =>
			h.id === device.id ||
			h.ip === device.ip ||
			h.aliasIps.includes(device.ip),
	);
	if (
		conflicts.some(
			(h) => h.status !== "planned" || h.id !== device.id || h.ip !== device.ip,
		)
	)
		return null;
	const archive = parseKnowledgeArchive({
		version: 1,
		inventory: { hosts: [{ ...device, status: "unverified" }] },
		facts: [],
	});
	return {
		target: device.id,
		current: conflicts,
		execute(verified: (resourceId: string, result: unknown) => void) {
			mergeKnowledge(archive, "kb.add_device", actor, (snapshot) => {
				const saved = snapshot.hosts.find((h) => h.id === device.id);
				if (
					!saved ||
					saved.name !== device.name ||
					saved.ip !== device.ip ||
					saved.role !== device.role ||
					saved.adminUrl !== device.url ||
					saved.status !== "unverified"
				)
					throw new Error("KB device read-back mismatch");
				verified(device.id, {
					id: device.id,
					ip: device.ip,
					status: saved.status,
				});
			});
		},
	};
}

/**
 * Record the private zone and optional ingress once. A different recorded value is never
 * replaced here, because routes and hostnames already depend on it.
 */
export function prepareKnowledgeNetwork(
	profile: { zone: string; ingress?: string },
	actor: string,
) {
	const recorded = readKnowledgeSnapshotFromDb().network;
	const zone = recorded?.domain ?? "";
	const ingress = recorded?.wildcardTarget ?? "";
	if (
		(zone && zone !== profile.zone) ||
		(profile.ingress && ingress && ingress !== profile.ingress) ||
		(zone === profile.zone && (!profile.ingress || ingress === profile.ingress))
	)
		return null;
	const archive = parseKnowledgeArchive({
		version: 1,
		inventory: {
			domain: profile.zone,
			...(profile.ingress && {
				network: { dns: { wildcardTarget: profile.ingress } },
			}),
		},
		facts: [],
	});
	return {
		target: "network:primary",
		current: recorded ? { zone, ingress } : null,
		execute(verified: (resourceId: string, result: unknown) => void) {
			mergeKnowledge(archive, "kb.set_network", actor, (snapshot) => {
				const saved = snapshot.network;
				if (
					saved?.domain !== profile.zone ||
					(profile.ingress && saved.wildcardTarget !== profile.ingress)
				)
					throw new Error("KB network read-back mismatch");
				verified("network:primary", {
					zone: saved.domain,
					ingress: saved.wildcardTarget || null,
				});
			});
		},
	};
}

/** Deterministic fact slug for a verified private route name. */
export function privateRouteFactSlug(fqdn: string): string {
	return `private-route-${fqdn.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

interface VerifiedRoute {
	targetType: "host" | "service";
	targetId: string;
	fqdn: string;
	recordIp: string;
	upstream: string;
	proxied: boolean;
}

/** The exact fact Ancharr writes for a host route; any other fact on that slug is not ours. */
export function privateRouteFact(route: VerifiedRoute) {
	const proxied = route.proxied ? `, proxied to ${route.upstream}` : "";
	return {
		slug: privateRouteFactSlug(route.fqdn),
		category: "network" as const,
		title: `Private route ${route.fqdn}`,
		summary: `${route.fqdn} resolves to ${route.recordIp} on the private LAN${proxied}.`,
		content: `Verified by provider read-back after an owner-approved change in Ancharr. DNS A record ${route.fqdn} -> ${route.recordIp}.${route.proxied ? ` Reverse proxy host ${route.fqdn} -> ${route.upstream}.` : ""}`,
		tags: ["private-route"],
		source: "user" as const,
		confidence: "verified" as const,
		hostId: route.targetId,
	};
}

/** True only for a fact identical to the one Ancharr would write for this route. */
export function isOwnRouteFact(
	fact: {
		slug: string;
		hostId: string | null;
		summary: string;
		content: string;
		tags: string[];
	},
	route: VerifiedRoute,
): boolean {
	const own = privateRouteFact(route);
	return (
		route.targetType === "host" &&
		fact.slug === own.slug &&
		fact.hostId === own.hostId &&
		fact.summary === own.summary &&
		fact.content === own.content &&
		fact.tags.includes("private-route")
	);
}

/**
 * Record a provider-verified private route: the name on a service, or a route fact scoped to
 * a host. Never replaces another name or changes a host's status; read back before commit.
 */
export function recordVerifiedRoute(
	route: VerifiedRoute,
	actor: string,
	guard: () => void,
): void {
	const snap = readKnowledgeSnapshotFromDb();
	if (route.targetType === "service") {
		const s = snap.services.find((entry) => entry.id === route.targetId);
		if (!s || (s.domain && s.domain.toLowerCase() !== route.fqdn))
			throw new Error("KB route target changed");
		const archive = parseKnowledgeArchive({
			version: 1,
			inventory: {
				services: [
					{
						id: s.id,
						name: s.name,
						category: s.category,
						host: s.hostId ?? undefined,
						container: s.containerName ?? undefined,
						ip: s.ip,
						port: s.port,
						url: s.url,
						desc: s.description ?? undefined,
						domain: route.fqdn,
					},
				],
			},
			facts: [],
		});
		mergeKnowledge(
			archive,
			"kb.record_route",
			actor,
			(snapshot) => {
				const saved = snapshot.services.find((entry) => entry.id === s.id);
				if (
					saved?.domain !== route.fqdn ||
					saved.ip !== s.ip ||
					saved.port !== s.port
				)
					throw new Error("KB route read-back mismatch");
			},
			guard,
		);
		return;
	}
	const host = snap.hosts.find((h) => h.id === route.targetId);
	const fact = privateRouteFact(route);
	const sameSlug = () =>
		readKnowledgeSnapshotFromDb().facts.find((f) => f.slug === fact.slug);
	if (!host) throw new Error("KB route target changed");
	// An identical fact is already recorded; never rewrite it or any other fact on this slug.
	const existing = sameSlug();
	if (existing) {
		if (!isOwnRouteFact(existing, route))
			throw new Error("KB route slug is taken");
		return;
	}
	mergeKnowledge(
		parseKnowledgeArchive({ version: 1, inventory: {}, facts: [fact] }),
		"kb.record_route",
		actor,
		(snapshot) => {
			const saved = snapshot.facts.find((f) => f.slug === fact.slug);
			if (saved?.hostId !== host.id || saved.summary !== fact.summary)
				throw new Error("KB route read-back mismatch");
		},
		() => {
			guard();
			// Re-read inside the write lock: a fact added meanwhile is never overwritten.
			if (sameSlug()) throw new Error("KB route slug is taken");
		},
	);
}

/** Plan one unverified service on a recorded host; null when the ID, host or address is unavailable. */
export function prepareKnowledgeService(
	service: {
		id: string;
		name: string;
		category: string;
		host: string;
		port: number;
		scheme: "http" | "https";
		container?: string;
	},
	actor: string,
) {
	const snap = readKnowledgeSnapshotFromDb();
	const host = snap.hosts.find((h) => h.id === service.host);
	if (!host || host.status === "planned") return null;
	const taken = snap.services.some(
		(s) =>
			s.id === service.id ||
			(s.port === service.port &&
				(s.ip === host.ip || host.aliasIps.includes(s.ip))),
	);
	if (taken) return null;
	const address = host.ip.includes(":") ? `[${host.ip}]` : host.ip;
	const record = {
		id: service.id,
		name: service.name,
		category: service.category,
		host: host.id,
		ip: host.ip,
		port: service.port,
		url: `${service.scheme}://${address}:${service.port}`,
		container: service.container,
	};
	const archive = parseKnowledgeArchive({
		version: 1,
		inventory: { services: [record] },
		facts: [],
	});
	return {
		target: service.id,
		current: { host: { id: host.id, ip: host.ip, status: host.status } },
		execute(verified: (resourceId: string, result: unknown) => void) {
			mergeKnowledge(archive, "kb.add_service", actor, (snapshot) => {
				const saved = snapshot.services.find((s) => s.id === record.id);
				if (
					!saved ||
					saved.name !== record.name ||
					saved.category !== record.category ||
					saved.hostId !== record.host ||
					saved.ip !== record.ip ||
					saved.port !== record.port ||
					saved.url !== record.url ||
					(saved.containerName ?? undefined) !== record.container
				)
					throw new Error("KB service read-back mismatch");
				verified(record.id, {
					id: record.id,
					host: record.host,
					url: record.url,
				});
			});
		},
	};
}

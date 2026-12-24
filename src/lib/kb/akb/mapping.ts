import type { Bundle, BundleEntry } from "akb-core";
import type { KnowledgeArchive } from "../archive";

/** The archive is imported as one package, so later runs update, keep or retire what it brought. */
/** Bump when the mapping changes, so every store mirrors again. */
export const MAPPING_VERSION = 2;

export const ARCHIVE_PACKAGE = { name: "ancharr-archive", version: "1.0.0" };

/**
 * Each kind keeps its own key namespace, and the rest names the subject: host.<id>,
 * service.<host>.<id>, link.<from>.<to>.<type>, network.primary and fact.<slug>
 * (fact.backup-window), so kinds never collide. Archive ids allow
 * capitals and underscores; akb keys do not. Clashes within a kind are found by planMirror.
 */
function part(id: string): string {
	return id
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** Drops undefined fields so the same archive always gives the same entries. */
function plain<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** Converts the archive into akb entries: same input, same entries, field for field. */
export function archiveToEntries({
	inventory: inv,
	facts,
}: KnowledgeArchive): BundleEntry[] {
	const entries: BundleEntry[] = [];
	const add = (
		key: string,
		kind: string,
		title: string,
		data: object,
		tags?: string[],
	) => entries.push(plain({ key, kind, title, tags, data }) as BundleEntry);

	if (inv.network || inv.owner || inv.domain)
		add("network.primary", "network", "Home network", {
			name: "primary",
			owner: inv.owner,
			domain: inv.domain,
			...inv.network,
		});
	for (const h of inv.hosts ?? [])
		add(`host.${part(h.id)}`, "host", h.name, {
			hostname: h.id,
			name: h.name,
			role: h.role,
			ip: h.ip,
			alias_ips: h.aliasIps,
			mac: h.mac,
			os: h.os,
			hardware: h.hardware,
			probe: h.probe,
			url: h.url,
			ssh: h.ssh,
			volumes: h.volumes,
			drives: h.drives,
		});
	for (const s of inv.services ?? [])
		add(
			`service.${s.host ? `${part(s.host)}.` : ""}${part(s.id)}`,
			"service",
			s.name,
			{
				service_id: s.id,
				name: s.name,
				category: s.category,
				host: s.host,
				container: s.container,
				ip: s.ip,
				port: s.port,
				domain: s.domain,
				url: s.url,
				probe: s.probe,
				desc: s.desc,
			},
		);
	// The old engine defaults a link's type to "network" and keys it by both ends and type.
	for (const { from, to, label, type = "network" } of inv.links ?? [])
		add(`link.${part(from)}.${part(to)}.${part(type)}`, "link", label, {
			from,
			to,
			label,
			type,
		});
	for (const f of facts)
		add(
			`fact.${f.slug}`,
			"article",
			f.title,
			{
				summary: f.summary,
				body: f.content,
				category: f.category,
				source: f.source,
				host: f.hostId,
				service: f.serviceId,
			},
			f.tags,
		);

	entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return entries;
}

// akb-core 0.2.2 refuses names (keys, titles, tags) that carry a version or a date. Its check is
// internal (compiled into its kernel), so these patterns reproduce it for the cases mirror.test and
// migrate.test pin against the real engine; migrateArchive still skips anything akb refuses anyway.
const anyName = [
	/\bv\d+(?![a-z])/i, // v2, v1.4; not v2ray
	/\b(?:rev|release|version|ver)[-_ ]?\d+\b/i, // rev2, release-1, ver 2
	/\d+\.\d+\.\d+/, // 1.2.3, and dotted addresses such as 192.168.1.10
	/\b(?:19|20)\d{2}\b/, // years, and so ISO dates
];
// A title or tag may name a release mid-sentence ("Ubuntu 22.04 VM"); a key never may.
const titleOnly = [/(?<=\S\s+)\d+\.\d+(?=$|[.,)-])/]; // "Plex 1.40", "Plex 1.40-beta"
const keyOnly = [/\d+\.\d+/];

export interface NameProblem {
	key: string;
	field: "key" | "title" | "tag";
	value: string;
	found: string;
}

/** Every key, title and tag that akb would refuse as versioned or dated. */
export function nameProblems(entries: BundleEntry[]): NameProblem[] {
	const out: NameProblem[] = [];
	for (const e of entries) {
		const names: [NameProblem["field"], string][] = [
			["key", e.key],
			["title", e.title],
			...(e.tags ?? []).map((t): [NameProblem["field"], string] => ["tag", t]),
		];
		for (const [field, value] of names) {
			const rules = [...anyName, ...(field === "key" ? keyOnly : titleOnly)];
			const found = rules.map((re) => re.exec(value)?.[0]).find(Boolean);
			if (found) out.push({ key: e.key, field, value, found });
		}
	}
	return out;
}

const KEY = /^[a-z0-9]+([._-][a-z0-9]+)*$/;

export interface SkippedEntry {
	key: string;
	reason: "invalid-key" | "collision" | "duplicate" | "versioned-name";
}

/**
 * The entries akb would accept. One bad entry never fails the rest: keys that are invalid or
 * shared (NAS and nas), services with the same host and name, and names that carry a version or
 * date are left out and listed, so the owner can rename them in Ancharr.
 */
export function planMirror(archive: KnowledgeArchive): {
	bundle: Bundle;
	skipped: SkippedEntry[];
} {
	const all = archiveToEntries(archive);
	const reasons = new Map<BundleEntry, SkippedEntry["reason"]>();
	const count = (of: (e: BundleEntry) => string | undefined) => {
		const n = new Map<string, number>();
		for (const e of all) {
			const id = of(e);
			if (id !== undefined) n.set(id, (n.get(id) ?? 0) + 1);
		}
		return (e: BundleEntry) => (n.get(of(e) ?? "") ?? 0) > 1;
	};
	const sharedKey = count((e) => e.key);
	const service = (e: BundleEntry) => {
		const d = e.data as { host?: string; name?: string };
		return e.kind === "service" && d.host !== undefined
			? `${d.host}|${d.name?.toLowerCase()}`
			: undefined;
	};
	const sharedService = count(service);
	const named = new Set(nameProblems(all).map((p) => p.key));
	for (const e of all) {
		if (!KEY.test(e.key)) reasons.set(e, "invalid-key");
		else if (sharedKey(e)) reasons.set(e, "collision");
		else if (service(e) && sharedService(e)) reasons.set(e, "duplicate");
		else if (named.has(e.key)) reasons.set(e, "versioned-name");
	}
	return {
		bundle: {
			akb: "1.0",
			package: ARCHIVE_PACKAGE,
			entries: all.filter((e) => !reasons.has(e)),
		},
		skipped: [...reasons].map(([e, reason]) => ({ key: e.key, reason })),
	};
}

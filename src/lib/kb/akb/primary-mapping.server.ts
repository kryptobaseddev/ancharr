import { createHash } from "node:crypto";
import {
	type Bundle,
	type BundleEntry,
	parseSchema,
	Schema,
} from "@cleocode/akb-core";
import {
	type KnowledgeArchive,
	KnowledgeValidationError,
	parseKnowledgeArchive,
} from "../archive";
import { isOldDefaultKind, UNKNOWN_KIND } from "../unconfirmed";
import schemaYaml from "./primary.schema.yaml?raw";

/** Schema for a separate, verified primary generation. */
export const primarySchema = parseSchema(schemaYaml);
const schema = new Schema(primarySchema);
export const INDEX = "archive.index";
export const NETWORK = "network.primary";
const collections = ["hosts", "services", "links", "facts"] as const;
/** Written by the server beside the portable fields, which cannot hold it. */
export const PROVENANCE = "provenance";

function requireValid(condition: unknown): asserts condition {
	if (!condition) throw new KnowledgeValidationError();
}

// AKB folds case and punctuation in identities and rejects dates in keys.
function identity(parts: unknown[]): string {
	return createHash("sha256")
		.update(JSON.stringify(parts))
		.digest("hex")
		.replace(/[0-9]/g, (digit) => String.fromCharCode(103 + Number(digit)));
}

/** Key and identity of one record kind that is not part of the portable archive. */
export function recordKey(kind: string, parts: string[]) {
	const id = identity(parts);
	return { key: `${kind}.${id}`, identity: id };
}

/** Stable key of a host or service ID, a fact slug, or a link's from, to and type. */
export function entryKey(
	kind: "host" | "service" | "link" | "article",
	parts: string[],
) {
	return `${kind}.${identity(parts)}`;
}

function fields(
	data: object,
	names: Record<string, string>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(data).map(([key, value]) => [names[key] ?? key, value]),
	);
}

const hostFields = { aliasIps: "alias_ips", statusNote: "status_note" };
const factFields = { content: "body", hostId: "host", serviceId: "service" };

function checkedArchive(input: unknown) {
	const archive = parseKnowledgeArchive(input);
	const { hosts, services, links } = archive.inventory;
	const hostIds = new Set(hosts?.map((h) => h.id));
	const serviceIds = new Set(services?.map((s) => s.id));
	for (const s of services ?? []) requireValid(!s.host || hostIds.has(s.host));
	for (const link of links ?? [])
		requireValid(hostIds.has(link.from) && hostIds.has(link.to));
	for (const fact of archive.facts)
		requireValid(
			(!fact.hostId || hostIds.has(fact.hostId)) &&
				(!fact.serviceId || serviceIds.has(fact.serviceId)),
		);
	return archive;
}

// AKB's version/date detector is private. It also refuses "(old)" or "-final" but not the bare
// word, so punctuation becomes a space here. Keep digits in
// the searchable data, never in headers, and avoid splitting a surrogate pair at the title limit.
export function header(title: string, kind: string) {
	const label = title
		.replace(/(?:\bv)?\p{N}+(?:[._:/-]\p{N}+)*/giu, " ")
		.replace(/[^\p{L}\p{M}\p{N}'’]+/gu, " ")
		.replace(/\s+/g, " ")
		.slice(0, 500)
		.replace(/\p{Surrogate}$/u, "")
		.trim();
	return /\p{L}/u.test(label) ? label : kind;
}

/** Convert a complete v1 archive, retaining order and absent vs empty arrays. */
export function primaryBundle(archive: KnowledgeArchive): Bundle {
	const { inventory, facts, version } = checkedArchive(archive);
	const { $schema, updated, hosts, services, links, ...network } = inventory;
	const entries = new Map<string, BundleEntry>();
	function record(
		kind: string,
		parts: string[],
		title: string,
		data: object,
		tags?: string[],
	) {
		const id = identity(parts);
		const key = `${kind}.${id}`;
		requireValid(!entries.has(key));
		// Original names and ordered tags stay in data, independent of the searchable header.
		const entry: BundleEntry = {
			key,
			kind,
			title: header(title, kind),
			data: schema.check(kind, { ...data, identity: id }),
		};
		const safeTags = tags?.filter(
			(tag) => tag.length <= 100 && tag.trim() && !/\p{N}/u.test(tag),
		);
		if (safeTags?.length)
			entry.tags = [...new Set(safeTags)].sort().slice(0, 100);
		entries.set(key, entry);
		return key;
	}
	const haveNetwork = !!(network.owner || network.domain || network.network);
	if (haveNetwork)
		entries.set(NETWORK, {
			key: NETWORK,
			kind: "network",
			title: "Home network",
			data: schema.check("network", { name: "primary", ...network }),
		});
	const index = {
		name: "primary",
		version,
		schema_url: $schema,
		updated,
		network: haveNetwork,
		hosts: hosts?.map((h) =>
			record("host", [h.id], h.name, fields(h, hostFields)),
		),
		services: services?.map((s) => record("service", [s.id], s.name, s)),
		links: links?.map((link) =>
			record(
				"link",
				[link.from, link.to, link.type ?? "network"],
				link.label,
				link,
			),
		),
		facts: facts.map((f) =>
			record("article", [f.slug], f.title, fields(f, factFields), f.tags),
		),
	};
	entries.set(INDEX, {
		key: INDEX,
		kind: "archive",
		title: "Ancharr inventory",
		data: schema.check("archive", index),
	});
	return {
		akb: "1.0",
		package: { name: primarySchema.name, version: primarySchema.version },
		entries: [...entries.values()],
	};
}

/**
 * What a write must change in the stored index. The index lists the imported records in their
 * original order and is then left alone, so two unrelated new records never share a revision.
 * Only metadata and an explicitly empty collection still belong to it.
 */
export function indexPatch(
	before: BundleEntry["data"],
	after: BundleEntry["data"],
): BundleEntry["data"] {
	const patch: BundleEntry["data"] = {};
	for (const name of ["schema_url", "updated"])
		if (before[name] !== after[name]) patch[name] = after[name] ?? null;
	for (const name of collections)
		if (!before[name] && Array.isArray(after[name]) && !after[name].length)
			patch[name] = [];
	return patch;
}

/**
 * Reconstruct the complete v1 export, refusing missing, duplicate or mismatched records. Records
 * published after the import are not in the index; they follow it in the order of their own IDs.
 */
export function decodePrimary(
	entries: BundleEntry[],
	/** Keys of hosts that somebody said are servers, though an agent wrote them last. */
	told: ReadonlySet<string> = new Set(),
): KnowledgeArchive {
	const records = new Map<string, BundleEntry>();
	for (const entry of entries) {
		requireValid(schema.kinds.has(entry.kind));
		if (
			!["archive", "network", "host", "service", "link", "article"].includes(
				entry.kind,
			)
		)
			continue;
		requireValid(
			!records.has(entry.key) &&
				(entry.space ?? "main") === "main" &&
				!entry.override,
		);
		records.set(entry.key, entry);
	}
	function take(key: string, kind: string) {
		const entry = records.get(key);
		requireValid(entry?.kind === kind);
		records.delete(key);
		const { [PROVENANCE]: provenance, ...data } = schema.check(
			kind,
			entry.data,
		);
		// Read as what it means everywhere, so no later write can turn it into somebody's own word.
		if (
			kind === "host" &&
			isOldDefaultKind({ role: data.role, provenance }) &&
			!told.has(key)
		)
			data.role = UNKNOWN_KIND;
		return data;
	}
	const index = take(INDEX, "archive");
	function rows(
		name: (typeof collections)[number],
		kind: string,
		names: Record<string, string> = {},
	) {
		const inverse = Object.fromEntries(
			Object.entries(names).map(([k, v]) => [v, k]),
		);
		function row(key: string) {
			const { identity: id, ...data } = take(key, kind);
			const parts =
				kind === "link"
					? [data.from, data.to, data.type ?? "network"]
					: [kind === "article" ? data.slug : data.id];
			requireValid(key === `${kind}.${id}` && id === identity(parts));
			return { order: JSON.stringify(parts), value: fields(data, inverse) };
		}
		const listed = index[name] ?? [];
		requireValid(Array.isArray(listed));
		const imported = listed.map((key) => row(key).value);
		const later = [...records.values()]
			.filter((entry) => entry.kind === kind)
			.map((entry) => row(entry.key))
			.sort((a, b) => (a.order < b.order ? -1 : 1))
			.map(({ value }) => value);
		return name in index || later.length
			? { [name]: [...imported, ...later] }
			: {};
	}
	const { name: _name, ...network } =
		index.network || records.has(NETWORK) ? take(NETWORK, "network") : {};
	requireValid(!index.network || Object.keys(network).length);
	const archive = checkedArchive({
		version: index.version,
		inventory: {
			...("schema_url" in index && { $schema: index.schema_url }),
			...("updated" in index && { updated: index.updated }),
			...network,
			...rows("hosts", "host", hostFields),
			...rows("services", "service"),
			...rows("links", "link"),
		},
		...rows("facts", "article", factFields),
	});
	requireValid(!records.size);
	return archive;
}

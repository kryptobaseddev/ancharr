import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	assertSafeKnowledge,
	KnowledgeValidationError,
} from "#/lib/kb/knowledge-safety";
import { readWorkspaceArchive } from "#/lib/kb/workspace-query";
import { clearPrivateOfflineSnapshot } from "#/lib/offline-snapshot";
import { assertOnlineForWrite } from "#/lib/offline-status";

/** Matches the server HTTP import limit in src/lib/kb/http.server.ts. */
export const MAX_IMPORT_BYTES = 4 * 1024 * 1024;

/** Maximum rows displayed per preview group before showing an overflow count. */
export const MAX_PREVIEW_ITEMS = 8;

const MAX_VALUE_CHARS = 72;

/** Top-level knowledge record kinds tracked in import diffs. */
export type KnowledgeRecordKind = "host" | "service" | "link" | "fact";

/** Record and nested storage kinds that can raise merge conflicts or duplicates. */
export type KnowledgeIssueKind = KnowledgeRecordKind | "volume" | "drive";

/** Summary entry for an added, unchanged, or preserved knowledge record. */
export type KnowledgeImportRecord = {
	kind: KnowledgeRecordKind;
	id: string;
	label: string;
	detail?: string;
};

/** Summary entry for a matched record whose supplied fields differ from current state. */
export type KnowledgeImportUpdate = KnowledgeImportRecord & {
	fields: string[];
};

/** Blocking merge conflict or blocking/warning duplicate finding. */
export type KnowledgeImportIssue = {
	kind: KnowledgeIssueKind;
	id: string;
	label: string;
	reason: string;
	blocking: boolean;
};

/** Field-level difference in the primary network profile. */
export type NetworkFieldChange = {
	field: string;
	label: string;
	before: string;
	after: string;
};

/** Network section diff separating changed, unchanged, and preserved fields. */
export type KnowledgeNetworkDiff = {
	changes: NetworkFieldChange[];
	unchangedFields: string[];
	preservedFields: string[];
};

/** Bounded slice of preview items with exact total and omitted counts. */
export type BoundedList<T> = {
	items: T[];
	total: number;
	omitted: number;
};

/** Complete client-side preview derived from the current archive and an uploaded archive. */
export type KnowledgeImportSummary = {
	network: KnowledgeNetworkDiff;
	additions: KnowledgeImportRecord[];
	updates: KnowledgeImportUpdate[];
	unchanged: KnowledgeImportRecord[];
	preserved: KnowledgeImportRecord[];
	conflicts: KnowledgeImportIssue[];
	duplicates: KnowledgeImportIssue[];
	blockingDuplicateCount: number;
	warningDuplicateCount: number;
	hasChanges: boolean;
	canImport: boolean;
	requiresAcknowledgement: boolean;
};

/** Result of parsing, validating, and diffing a selected JSON file before any write. */
export type StagedKnowledgeImport =
	| {
			ok: true;
			fileName: string;
			archive: KnowledgeArchive;
			review: KnowledgeImportSummary;
	  }
	| { ok: false; error: string };

type ArchiveHost = NonNullable<KnowledgeArchive["inventory"]["hosts"]>[number];
type ArchiveVolume = NonNullable<ArchiveHost["volumes"]>[number];
type ArchiveDrive = NonNullable<ArchiveHost["drives"]>[number];
type ArchiveService = NonNullable<
	KnowledgeArchive["inventory"]["services"]
>[number];
type ArchiveLink = NonNullable<KnowledgeArchive["inventory"]["links"]>[number];
type ArchiveFact = KnowledgeArchive["facts"][number];
type PortForward = NonNullable<
	NonNullable<
		NonNullable<KnowledgeArchive["inventory"]["network"]>["gateway"]
	>["portForwards"]
>[number];

function slugify(value: string): string | null {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || null;
}

function truncate(value: string, max = MAX_VALUE_CHARS): string {
	const compact = value.replace(/\s+/g, " ").trim();
	return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`;
}

export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => a.localeCompare(b));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

function normalizeText(value: string): string {
	return value.trim().toLowerCase();
}

function normalizeUrl(value: string): string {
	try {
		const parsed = new URL(value);
		const pathname = parsed.pathname.replace(/\/+$/, "");
		return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}`;
	} catch {
		return value.trim().toLowerCase();
	}
}

function formatPortForwards(rules?: readonly PortForward[]): string {
	if (!rules?.length) return "None";
	const preview = rules
		.slice(0, 2)
		.map((rule) => `${rule.external} → ${rule.target}`)
		.join(", ");
	const suffix = rules.length > 2 ? `, +${rules.length - 2} more` : "";
	return truncate(
		`${rules.length} ${rules.length === 1 ? "rule" : "rules"} (${preview}${suffix})`,
	);
}

function linkKey(link: ArchiveLink): { key: string | null; type: string } {
	const type = link.type ?? "network";
	const slug = slugify(type);
	return {
		key: slug ? `${link.from}->${link.to}:${slug}` : null,
		type,
	};
}

function diffNetwork(
	current: KnowledgeArchive["inventory"],
	incoming: KnowledgeArchive["inventory"],
): KnowledgeNetworkDiff {
	const changes: NetworkFieldChange[] = [];
	const unchangedFields: string[] = [];
	const preservedFields: string[] = [];
	const touchesNetwork = Boolean(
		incoming.network || incoming.owner || incoming.domain,
	);
	const stringFields: Array<
		[string, string, string | undefined, string | undefined]
	> = [
		["owner", "Owner", current.owner, incoming.owner],
		["domain", "Domain", current.domain, incoming.domain],
		["subnet", "Subnet", current.network?.subnet, incoming.network?.subnet],
		[
			"gateway.ip",
			"Gateway IP",
			current.network?.gateway?.ip,
			incoming.network?.gateway?.ip,
		],
		[
			"gateway.device",
			"Gateway device",
			current.network?.gateway?.device,
			incoming.network?.gateway?.device,
		],
		[
			"gateway.dhcpPool",
			"DHCP pool",
			current.network?.gateway?.dhcpPool,
			incoming.network?.gateway?.dhcpPool,
		],
		[
			"dns.primary",
			"Primary DNS",
			current.network?.dns?.primary,
			incoming.network?.dns?.primary,
		],
		[
			"dns.secondary",
			"Secondary DNS",
			current.network?.dns?.secondary,
			incoming.network?.dns?.secondary,
		],
		[
			"dns.provider",
			"DNS provider",
			current.network?.dns?.provider,
			incoming.network?.dns?.provider,
		],
		[
			"dns.wildcardTarget",
			"Wildcard ingress",
			current.network?.dns?.wildcardTarget,
			incoming.network?.dns?.wildcardTarget,
		],
		[
			"dns.sslCert",
			"SSL summary",
			current.network?.dns?.sslCert,
			incoming.network?.dns?.sslCert,
		],
	];

	for (const [field, label, curVal, incVal] of stringFields) {
		if (!touchesNetwork || incVal === undefined) {
			if (curVal) preservedFields.push(label);
			continue;
		}
		const before = curVal ?? "";
		if (before === incVal) unchangedFields.push(label);
		else
			changes.push({
				field,
				label,
				before: before ? truncate(before) : "Not set",
				after: incVal ? truncate(incVal) : "Cleared",
			});
	}

	const curForwards = current.network?.gateway?.portForwards;
	const incForwards = incoming.network?.gateway?.portForwards;
	if (!touchesNetwork || incForwards === undefined) {
		if (curForwards?.length) preservedFields.push("Port forwards");
	} else if (canonicalJson(curForwards ?? []) === canonicalJson(incForwards)) {
		unchangedFields.push("Port forwards");
	} else {
		changes.push({
			field: "gateway.portForwards",
			label: "Port forwards",
			before: formatPortForwards(curForwards),
			after: formatPortForwards(incForwards),
		});
	}

	return { changes, unchangedFields, preservedFields };
}

function volumeChanged(cur: ArchiveVolume, inc: ArchiveVolume): boolean {
	if (inc.raid !== undefined && inc.raid !== (cur.raid ?? "")) return true;
	if (inc.filesystem !== undefined && inc.filesystem !== (cur.filesystem ?? ""))
		return true;
	if (inc.capacity !== undefined && inc.capacity !== (cur.capacity ?? ""))
		return true;
	if (inc.state !== undefined && inc.state !== (cur.state ?? "healthy"))
		return true;
	if (inc.note !== undefined && inc.note !== (cur.note ?? "")) return true;
	return false;
}

function driveChanged(cur: ArchiveDrive, inc: ArchiveDrive): boolean {
	if (inc.dev !== undefined && inc.dev !== (cur.dev ?? "")) return true;
	if (inc.model !== undefined && inc.model !== (cur.model ?? "")) return true;
	if (inc.size !== undefined && inc.size !== (cur.size ?? "")) return true;
	if (inc.serial !== undefined && inc.serial !== (cur.serial ?? ""))
		return true;
	if (inc.pool !== undefined && inc.pool !== (cur.pool ?? "")) return true;
	if (inc.status !== undefined && inc.status !== (cur.status ?? "healthy"))
		return true;
	return false;
}

function hostDiffFields(cur: ArchiveHost, inc: ArchiveHost): string[] {
	const fields: string[] = [];
	if (inc.name !== cur.name) fields.push("name");
	if (inc.role !== cur.role) fields.push("role");
	if (inc.ip !== cur.ip) fields.push("ip");
	if (
		inc.aliasIps !== undefined &&
		canonicalJson(inc.aliasIps) !== canonicalJson(cur.aliasIps ?? [])
	)
		fields.push("aliasIps");
	if (inc.mac !== undefined && inc.mac !== cur.mac) fields.push("mac");
	if (inc.os !== undefined && inc.os !== cur.os) fields.push("os");
	if (inc.url !== undefined && inc.url !== cur.url) fields.push("url");
	if (inc.ssh !== undefined && inc.ssh !== cur.ssh) fields.push("ssh");
	if (inc.status !== undefined && inc.status !== (cur.status ?? "online"))
		fields.push("status");
	if (inc.statusNote !== undefined && inc.statusNote !== (cur.statusNote ?? ""))
		fields.push("statusNote");
	if (
		inc.hardware !== undefined &&
		canonicalJson(inc.hardware) !== canonicalJson(cur.hardware ?? {})
	)
		fields.push("hardware");
	if (
		inc.probe !== undefined &&
		canonicalJson(inc.probe) !== canonicalJson(cur.probe ?? {})
	)
		fields.push("probe");
	return fields;
}

function serviceDiffFields(cur: ArchiveService, inc: ArchiveService): string[] {
	const fields: string[] = [];
	if (inc.name !== cur.name) fields.push("name");
	if (inc.category !== cur.category) fields.push("category");
	if (inc.host !== undefined && inc.host !== cur.host) fields.push("host");
	if (inc.container !== undefined && inc.container !== cur.container)
		fields.push("container");
	if (inc.ip !== cur.ip) fields.push("ip");
	if (inc.port !== cur.port) fields.push("port");
	if (inc.domain !== undefined && inc.domain !== cur.domain)
		fields.push("domain");
	if (inc.url !== cur.url) fields.push("url");
	if (
		inc.probe !== undefined &&
		canonicalJson(inc.probe) !== canonicalJson(cur.probe ?? {})
	)
		fields.push("probe");
	if (inc.desc !== undefined && inc.desc !== (cur.desc ?? ""))
		fields.push("desc");
	return fields;
}

function factDiffFields(cur: ArchiveFact, inc: ArchiveFact): string[] {
	const fields: string[] = [];
	if (inc.category !== cur.category) fields.push("category");
	if (inc.title !== cur.title) fields.push("title");
	if (inc.summary !== cur.summary) fields.push("summary");
	if (inc.content !== cur.content) fields.push("content");
	if (
		inc.tags !== undefined &&
		canonicalJson(inc.tags) !== canonicalJson(cur.tags ?? [])
	)
		fields.push("tags");
	if (inc.source !== undefined && inc.source !== (cur.source ?? "seed"))
		fields.push("source");
	if (
		inc.confidence !== undefined &&
		inc.confidence !== (cur.confidence ?? "verified")
	)
		fields.push("confidence");
	if (inc.hostId !== undefined && inc.hostId !== cur.hostId)
		fields.push("hostId");
	if (inc.serviceId !== undefined && inc.serviceId !== cur.serviceId)
		fields.push("serviceId");
	return fields;
}

/** Cap a preview list to a bounded slice while preserving exact totals. */
export function boundSummary<T>(
	items: readonly T[],
	limit = MAX_PREVIEW_ITEMS,
): BoundedList<T> {
	return {
		items: items.slice(0, limit),
		total: items.length,
		omitted: Math.max(0, items.length - limit),
	};
}

/**
 * Compute an exact merge preview against the current archive using the same
 * ID, slug, reference, and omitted-field preservation rules as the KB engine.
 */
export function reviewKnowledgeImport(
	current: KnowledgeArchive,
	incoming: KnowledgeArchive,
): KnowledgeImportSummary {
	const additions: KnowledgeImportRecord[] = [];
	const updates: KnowledgeImportUpdate[] = [];
	const unchanged: KnowledgeImportRecord[] = [];
	const preserved: KnowledgeImportRecord[] = [];
	const conflicts: KnowledgeImportIssue[] = [];
	const duplicates: KnowledgeImportIssue[] = [];

	const currentHosts = new Map(
		(current.inventory.hosts ?? []).map((host) => [host.id, host]),
	);
	const currentServices = new Map(
		(current.inventory.services ?? []).map((service) => [service.id, service]),
	);
	const currentLinks = new Map<string, ArchiveLink>();
	for (const link of current.inventory.links ?? []) {
		const { key } = linkKey(link);
		if (key) currentLinks.set(key, link);
	}
	const currentFacts = new Map(current.facts.map((fact) => [fact.slug, fact]));

	const validHosts = new Set(currentHosts.keys());
	const validServices = new Set(currentServices.keys());
	const seen = new Set<string>();
	const importedHostIds = new Set<string>();
	const importedServiceIds = new Set<string>();
	const importedLinkKeys = new Set<string>();
	const importedFactSlugs = new Set<string>();

	const hostByIp = new Map<
		string,
		{ id: string; name: string; source: string }
	>();
	const hostByName = new Map<
		string,
		{ id: string; name: string; source: string }
	>();
	for (const host of currentHosts.values()) {
		const ref = { id: host.id, name: host.name, source: "existing" };
		hostByIp.set(host.ip, ref);
		for (const alias of host.aliasIps ?? []) hostByIp.set(alias, ref);
		hostByName.set(normalizeText(host.name), ref);
	}

	for (const host of incoming.inventory.hosts ?? []) {
		const hostKey = `host:${host.id}`;
		if (seen.has(hostKey)) {
			duplicates.push({
				kind: "host",
				id: host.id,
				label: truncate(host.name),
				reason: `Duplicate host ID "${host.id}" appears more than once in this file.`,
				blocking: true,
			});
			continue;
		}
		seen.add(hostKey);
		validHosts.add(host.id);
		importedHostIds.add(host.id);

		const existing = currentHosts.get(host.id);
		const existingVolumes = new Map<string, ArchiveVolume>();
		for (const volume of existing?.volumes ?? []) {
			const slug = slugify(volume.name);
			if (slug) existingVolumes.set(`${host.id}:${slug}`, volume);
		}
		const existingDrives = new Map<string, ArchiveDrive>();
		for (const drive of existing?.drives ?? []) {
			const slug = slugify(drive.bay);
			if (slug) existingDrives.set(`${host.id}:${slug}`, drive);
		}

		let volumesUpdated = false;
		for (const volume of host.volumes ?? []) {
			const slug = slugify(volume.name);
			if (!slug) {
				conflicts.push({
					kind: "volume",
					id: host.id,
					label: truncate(volume.name),
					reason: `Volume name on host "${host.id}" cannot form a valid identifier.`,
					blocking: true,
				});
				continue;
			}
			const key = `${host.id}:${slug}`;
			if (seen.has(`volume:${key}`)) {
				duplicates.push({
					kind: "volume",
					id: key,
					label: truncate(`${host.name} · ${volume.name}`),
					reason: `Duplicate volume key "${key}" in this file.`,
					blocking: true,
				});
				continue;
			}
			seen.add(`volume:${key}`);
			const prev = existingVolumes.get(key);
			if (prev && prev.name !== volume.name) {
				conflicts.push({
					kind: "volume",
					id: key,
					label: truncate(`${host.name} · ${volume.name}`),
					reason: `Collides with existing volume "${truncate(prev.name, 40)}" after slugging.`,
					blocking: true,
				});
			} else if (existing && (!prev || volumeChanged(prev, volume))) {
				volumesUpdated = true;
			}
		}

		let drivesUpdated = false;
		for (const drive of host.drives ?? []) {
			const slug = slugify(drive.bay);
			if (!slug) {
				conflicts.push({
					kind: "drive",
					id: host.id,
					label: truncate(drive.bay),
					reason: `Drive bay on host "${host.id}" cannot form a valid identifier.`,
					blocking: true,
				});
				continue;
			}
			const key = `${host.id}:${slug}`;
			if (seen.has(`drive:${key}`)) {
				duplicates.push({
					kind: "drive",
					id: key,
					label: truncate(`${host.name} · Bay ${drive.bay}`),
					reason: `Duplicate drive bay key "${key}" in this file.`,
					blocking: true,
				});
				continue;
			}
			seen.add(`drive:${key}`);
			const prev = existingDrives.get(key);
			if (prev && prev.bay !== drive.bay) {
				conflicts.push({
					kind: "drive",
					id: key,
					label: truncate(`${host.name} · Bay ${drive.bay}`),
					reason: `Collides with existing drive bay "${truncate(prev.bay, 40)}" after slugging.`,
					blocking: true,
				});
			} else if (existing && (!prev || driveChanged(prev, drive))) {
				drivesUpdated = true;
			}
		}

		if (existing) {
			const fields = hostDiffFields(existing, host);
			if (volumesUpdated) fields.push("volumes");
			if (drivesUpdated) fields.push("drives");
			if (fields.length > 0) {
				updates.push({
					kind: "host",
					id: host.id,
					label: truncate(host.name),
					detail: truncate(host.ip),
					fields,
				});
			} else {
				unchanged.push({
					kind: "host",
					id: host.id,
					label: truncate(host.name),
					detail: truncate(host.ip),
				});
			}
		} else {
			additions.push({
				kind: "host",
				id: host.id,
				label: truncate(host.name),
				detail: truncate(`${host.ip} · ${host.role}`),
			});
		}

		const checkIdentity =
			!existing ||
			existing.ip !== host.ip ||
			normalizeText(existing.name) !== normalizeText(host.name) ||
			(host.aliasIps !== undefined &&
				canonicalJson(host.aliasIps) !==
					canonicalJson(existing.aliasIps ?? []));
		if (checkIdentity) {
			const ips = [host.ip, ...(host.aliasIps ?? [])];
			const ipCollision = ips
				.map((ip) => ({ ip, ref: hostByIp.get(ip) }))
				.find(({ ref }) => ref && ref.id !== host.id);
			const nameRef = hostByName.get(normalizeText(host.name));
			if (ipCollision?.ref) {
				duplicates.push({
					kind: "host",
					id: host.id,
					label: truncate(host.name),
					reason: `Shares IP ${ipCollision.ip} with ${ipCollision.ref.source} host ${truncate(ipCollision.ref.name, 40)} (${ipCollision.ref.id}).`,
					blocking: false,
				});
			} else if (nameRef && nameRef.id !== host.id) {
				duplicates.push({
					kind: "host",
					id: host.id,
					label: truncate(host.name),
					reason: `Matches ${nameRef.source} host name ${truncate(nameRef.name, 40)} (${nameRef.id}).`,
					blocking: false,
				});
			}
		}

		const importedRef = { id: host.id, name: host.name, source: "imported" };
		if (!hostByIp.has(host.ip)) hostByIp.set(host.ip, importedRef);
		for (const alias of host.aliasIps ?? [])
			if (!hostByIp.has(alias)) hostByIp.set(alias, importedRef);
		const normName = normalizeText(host.name);
		if (!hostByName.has(normName)) hostByName.set(normName, importedRef);
	}

	const serviceByUrl = new Map<
		string,
		{ id: string; name: string; source: string }
	>();
	const serviceByDomain = new Map<
		string,
		{ id: string; name: string; source: string }
	>();
	const serviceByEndpoint = new Map<
		string,
		{ id: string; name: string; domain?: string; source: string }
	>();
	for (const service of currentServices.values()) {
		const ref = { id: service.id, name: service.name, source: "existing" };
		serviceByUrl.set(normalizeUrl(service.url), ref);
		if (service.domain) serviceByDomain.set(normalizeText(service.domain), ref);
		serviceByEndpoint.set(`${service.ip}:${service.port}`, {
			...ref,
			domain: service.domain ? normalizeText(service.domain) : undefined,
		});
	}

	for (const service of incoming.inventory.services ?? []) {
		const key = `service:${service.id}`;
		if (seen.has(key)) {
			duplicates.push({
				kind: "service",
				id: service.id,
				label: truncate(service.name),
				reason: `Duplicate service ID "${service.id}" appears more than once in this file.`,
				blocking: true,
			});
			continue;
		}
		seen.add(key);
		validServices.add(service.id);
		importedServiceIds.add(service.id);

		if (service.host && !validHosts.has(service.host)) {
			conflicts.push({
				kind: "service",
				id: service.id,
				label: truncate(service.name),
				reason: `References missing host "${service.host}".`,
				blocking: true,
			});
			continue;
		}

		const existing = currentServices.get(service.id);
		const endpoint = `${service.ip}:${service.port}`;
		if (existing) {
			const fields = serviceDiffFields(existing, service);
			if (fields.length > 0) {
				updates.push({
					kind: "service",
					id: service.id,
					label: truncate(service.name),
					detail: truncate(service.domain ?? endpoint),
					fields,
				});
			} else {
				unchanged.push({
					kind: "service",
					id: service.id,
					label: truncate(service.name),
					detail: truncate(service.domain ?? endpoint),
				});
			}
		} else {
			additions.push({
				kind: "service",
				id: service.id,
				label: truncate(service.name),
				detail: truncate(service.domain ?? endpoint),
			});
		}

		const normUrl = normalizeUrl(service.url);
		const normDomain = service.domain
			? normalizeText(service.domain)
			: undefined;
		const checkIdentity =
			!existing ||
			normalizeUrl(existing.url) !== normUrl ||
			(existing.domain ? normalizeText(existing.domain) : undefined) !==
				normDomain ||
			existing.ip !== service.ip ||
			existing.port !== service.port;
		if (checkIdentity) {
			const urlRef = serviceByUrl.get(normUrl);
			const domainRef = normDomain
				? serviceByDomain.get(normDomain)
				: undefined;
			const epRef = serviceByEndpoint.get(endpoint);
			if (urlRef && urlRef.id !== service.id) {
				duplicates.push({
					kind: "service",
					id: service.id,
					label: truncate(service.name),
					reason: `Shares URL ${truncate(service.url, 48)} with ${urlRef.source} service ${truncate(urlRef.name, 40)} (${urlRef.id}).`,
					blocking: false,
				});
			} else if (domainRef && domainRef.id !== service.id) {
				duplicates.push({
					kind: "service",
					id: service.id,
					label: truncate(service.name),
					reason: `Shares domain ${truncate(service.domain ?? "", 48)} with ${domainRef.source} service ${truncate(domainRef.name, 40)} (${domainRef.id}).`,
					blocking: false,
				});
			} else if (
				epRef &&
				epRef.id !== service.id &&
				(!normDomain || !epRef.domain || normDomain === epRef.domain)
			) {
				duplicates.push({
					kind: "service",
					id: service.id,
					label: truncate(service.name),
					reason: `Shares endpoint ${endpoint} with ${epRef.source} service ${truncate(epRef.name, 40)} (${epRef.id}).`,
					blocking: false,
				});
			}
		}

		const importedRef = {
			id: service.id,
			name: service.name,
			source: "imported",
		};
		if (!serviceByUrl.has(normUrl)) serviceByUrl.set(normUrl, importedRef);
		if (normDomain && !serviceByDomain.has(normDomain))
			serviceByDomain.set(normDomain, importedRef);
		if (!serviceByEndpoint.has(endpoint))
			serviceByEndpoint.set(endpoint, { ...importedRef, domain: normDomain });
	}

	for (const link of incoming.inventory.links ?? []) {
		const { key, type } = linkKey(link);
		const label = truncate(`${link.from} → ${link.to} (${type})`);
		if (!validHosts.has(link.from) || !validHosts.has(link.to)) {
			conflicts.push({
				kind: "link",
				id: key ?? `${link.from}->${link.to}`,
				label,
				reason: `References missing host (${!validHosts.has(link.from) ? link.from : link.to}).`,
				blocking: true,
			});
			continue;
		}
		if (!key) {
			conflicts.push({
				kind: "link",
				id: `${link.from}->${link.to}`,
				label,
				reason: `Link type "${truncate(type, 40)}" cannot form a valid identifier.`,
				blocking: true,
			});
			continue;
		}
		if (seen.has(`link:${key}`)) {
			duplicates.push({
				kind: "link",
				id: key,
				label,
				reason: `Duplicate link key "${key}" appears more than once in this file.`,
				blocking: true,
			});
			continue;
		}
		seen.add(`link:${key}`);
		importedLinkKeys.add(key);

		const existing = currentLinks.get(key);
		if (existing && (existing.type ?? "network") !== type) {
			conflicts.push({
				kind: "link",
				id: key,
				label,
				reason: `Link type "${truncate(type, 32)}" collides with existing type "${truncate(existing.type ?? "network", 32)}".`,
				blocking: true,
			});
			continue;
		}
		if (existing) {
			if (existing.label !== link.label) {
				updates.push({
					kind: "link",
					id: key,
					label,
					detail: truncate(link.label),
					fields: ["label"],
				});
			} else {
				unchanged.push({
					kind: "link",
					id: key,
					label,
					detail: truncate(link.label),
				});
			}
		} else {
			additions.push({
				kind: "link",
				id: key,
				label,
				detail: truncate(link.label),
			});
		}
	}

	const factByTitle = new Map<
		string,
		{ slug: string; title: string; source: string }
	>();
	for (const fact of currentFacts.values()) {
		factByTitle.set(normalizeText(fact.title), {
			slug: fact.slug,
			title: fact.title,
			source: "existing",
		});
	}

	for (const fact of incoming.facts) {
		const key = `fact:${fact.slug}`;
		if (seen.has(key)) {
			duplicates.push({
				kind: "fact",
				id: fact.slug,
				label: truncate(fact.title),
				reason: `Duplicate fact slug "${fact.slug}" appears more than once in this file.`,
				blocking: true,
			});
			continue;
		}
		seen.add(key);
		importedFactSlugs.add(fact.slug);

		if (fact.hostId && !validHosts.has(fact.hostId)) {
			conflicts.push({
				kind: "fact",
				id: fact.slug,
				label: truncate(fact.title),
				reason: `References missing host "${fact.hostId}".`,
				blocking: true,
			});
			continue;
		}
		if (fact.serviceId && !validServices.has(fact.serviceId)) {
			conflicts.push({
				kind: "fact",
				id: fact.slug,
				label: truncate(fact.title),
				reason: `References missing service "${fact.serviceId}".`,
				blocking: true,
			});
			continue;
		}

		const existing = currentFacts.get(fact.slug);
		if (existing) {
			const fields = factDiffFields(existing, fact);
			if (fields.length > 0) {
				updates.push({
					kind: "fact",
					id: fact.slug,
					label: truncate(fact.title),
					detail: fact.category,
					fields,
				});
			} else {
				unchanged.push({
					kind: "fact",
					id: fact.slug,
					label: truncate(fact.title),
					detail: fact.category,
				});
			}
		} else {
			additions.push({
				kind: "fact",
				id: fact.slug,
				label: truncate(fact.title),
				detail: fact.category,
			});
		}

		const normTitle = normalizeText(fact.title);
		const checkTitle = !existing || normalizeText(existing.title) !== normTitle;
		if (checkTitle) {
			const titleRef = factByTitle.get(normTitle);
			if (titleRef && titleRef.slug !== fact.slug) {
				duplicates.push({
					kind: "fact",
					id: fact.slug,
					label: truncate(fact.title),
					reason: `Matches ${titleRef.source} fact title (${titleRef.slug}).`,
					blocking: false,
				});
			}
		}
		if (!factByTitle.has(normTitle)) {
			factByTitle.set(normTitle, {
				slug: fact.slug,
				title: fact.title,
				source: "imported",
			});
		}
	}

	for (const host of currentHosts.values()) {
		if (!importedHostIds.has(host.id)) {
			preserved.push({
				kind: "host",
				id: host.id,
				label: truncate(host.name),
				detail: truncate(host.ip),
			});
		}
	}
	for (const service of currentServices.values()) {
		if (!importedServiceIds.has(service.id)) {
			preserved.push({
				kind: "service",
				id: service.id,
				label: truncate(service.name),
				detail: truncate(service.domain ?? `${service.ip}:${service.port}`),
			});
		}
	}
	for (const [key, link] of currentLinks) {
		if (!importedLinkKeys.has(key)) {
			preserved.push({
				kind: "link",
				id: key,
				label: truncate(
					`${link.from} → ${link.to} (${link.type ?? "network"})`,
				),
				detail: truncate(link.label),
			});
		}
	}
	for (const fact of currentFacts.values()) {
		if (!importedFactSlugs.has(fact.slug)) {
			preserved.push({
				kind: "fact",
				id: fact.slug,
				label: truncate(fact.title),
				detail: fact.category,
			});
		}
	}

	const network = diffNetwork(current.inventory, incoming.inventory);
	const blockingDuplicateCount = duplicates.filter(
		(item) => item.blocking,
	).length;
	const warningDuplicateCount = duplicates.length - blockingDuplicateCount;
	const hasChanges =
		additions.length > 0 || updates.length > 0 || network.changes.length > 0;
	const canImport =
		conflicts.length === 0 && blockingDuplicateCount === 0 && hasChanges;
	const requiresAcknowledgement =
		canImport &&
		(updates.length > 0 ||
			network.changes.length > 0 ||
			warningDuplicateCount > 0);

	return {
		network,
		additions,
		updates,
		unchanged,
		preserved,
		conflicts,
		duplicates,
		blockingDuplicateCount,
		warningDuplicateCount,
		hasChanges,
		canImport,
		requiresAcknowledgement,
	};
}

export async function requestKnowledge(
	format:
		| ""
		| "?format=export"
		| "?format=markdown"
		| `?format=memory${string}`,
	body?: string,
) {
	if (body !== undefined) assertOnlineForWrite();
	const response = await fetch(`/api/kb${format}`, {
		method: body ? "POST" : "GET",
		credentials: "same-origin",
		headers: body ? { "Content-Type": "application/json" } : undefined,
		body,
		redirect: "error",
		cache: "no-store",
	});
	if (response.status === 401) clearPrivateOfflineSnapshot();
	if (!response.ok) throw response;
	return response;
}

/**
 * Parse and validate an uploaded archive file text without writing anything.
 * Rejects oversized files, malformed JSON, invalid shapes, and secret-like content
 * with fixed messages that never echo rejected input.
 */
export async function stageKnowledgeImport(
	current: KnowledgeArchive,
	fileName: string,
	rawText: string,
	byteSize = new TextEncoder().encode(rawText).byteLength,
): Promise<StagedKnowledgeImport> {
	if (byteSize > MAX_IMPORT_BYTES) {
		return {
			ok: false,
			error: "Choose a JSON export smaller than 4 MiB.",
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return {
			ok: false,
			error: "Choose a valid Ancharr JSON archive. No changes were written.",
		};
	}
	try {
		assertSafeKnowledge(parsed);
		const body = JSON.stringify({ action: "preview", data: parsed });
		if (new TextEncoder().encode(body).length > MAX_IMPORT_BYTES)
			return { ok: false, error: importTooLargeNotice };
		const response = await requestKnowledge("", body);
		const validated = readWorkspaceArchive(await response.json());
		return {
			ok: true,
			fileName: truncate(fileName || "import.json", 80),
			archive: validated,
			review: reviewKnowledgeImport(current, validated),
		};
	} catch (error) {
		const status = error instanceof Response ? error.status : undefined;
		if (status === 401) throw error;
		if (status === 413) return { ok: false, error: importTooLargeNotice };
		if (status === 403)
			return {
				ok: false,
				error: "Administrator access is required to review this import.",
			};
		return {
			ok: false,
			error:
				error instanceof KnowledgeValidationError || status === 400
					? "Import rejected: invalid archive structure or restricted secret-like content. No changes were written."
					: "Could not verify the preview with your hub. No changes were written.",
		};
	}
}

/** Return true only when a reviewed archive is eligible and explicitly acknowledged if needed. */
export function canConfirmKnowledgeImport(
	review: KnowledgeImportSummary,
	acknowledged: boolean,
): boolean {
	return review.canImport && (!review.requiresAcknowledgement || acknowledged);
}

/** Build the exact POST /api/kb import payload for an approved archive. */
export function createImportRequestBody(
	archive: KnowledgeArchive,
	expected: string,
) {
	return {
		action: "import" as const,
		data: archive,
		expected,
	};
}

export type ConfirmedImport =
	| { kind: "changed" }
	| { kind: "unverified" }
	| { kind: "too-large" }
	| { kind: "send"; body: string };

/**
 * Decide, right before writing, whether the reviewed preview still holds: the archive it was
 * built from must equal a fresh export, and the request body must fit the server limit.
 */
export function prepareConfirmedImport(
	previewedAgainst: KnowledgeArchive,
	fresh: KnowledgeArchive,
	incoming: KnowledgeArchive,
	revision: string | null,
): ConfirmedImport {
	if (canonicalJson(previewedAgainst) !== canonicalJson(fresh))
		return { kind: "changed" };
	if (!revision || !/^[0-9a-f]{64}$/.test(revision))
		return { kind: "unverified" };
	const body = JSON.stringify(createImportRequestBody(incoming, revision));
	return new TextEncoder().encode(body).length > MAX_IMPORT_BYTES
		? { kind: "too-large" }
		: { kind: "send", body };
}

export const importChangedNotice =
	"The knowledge base changed since you reviewed this import. Review the updated preview, then confirm again.";
export const importTooLargeNotice =
	"This import is larger than the hub accepts (4 MiB including the request). No changes were written.";

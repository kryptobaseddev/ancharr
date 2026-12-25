import type { Actor, Akb } from "@cleocode/akb-core";
import {
	type KnowledgeArchive,
	KnowledgeValidationError,
	parseKnowledgeArchive,
} from "../archive";
import { readPrimaryExport } from "./generation.server";
import { primaryBundle } from "./primary-mapping.server";

type Inventory = KnowledgeArchive["inventory"];
type Host = NonNullable<Inventory["hosts"]>[number];
type Link = NonNullable<Inventory["links"]>[number];

function slugify(value: string) {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!slug) throw new KnowledgeValidationError();
	return slug;
}

function linkId({ from, to, type = "network" }: Link) {
	return `${from}->${to}:${slugify(type)}`;
}

function unique(ids: string[]) {
	if (new Set(ids).size !== ids.length) throw new KnowledgeValidationError();
}

function validateRowIds(archive: KnowledgeArchive) {
	// Public row IDs also fold punctuation and case in storage names, drive bays and link types.
	const { hosts, links } = archive.inventory;
	if (links) unique(links.map(linkId));
	for (const { volumes, drives } of hosts ?? []) {
		if (volumes) unique(volumes.map((v) => slugify(v.name)));
		if (drives) unique(drives.map((d) => slugify(d.bay)));
	}
}

// The archive only records an inventory revision, never row creation dates.
// Exclude local times so every reader sees the same instant.
function revision(updated?: string) {
	if (
		!updated ||
		!/^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d\d:\d\d))?$/.test(updated)
	)
		return null;
	const date = new Date(updated);
	return Number.isNaN(date.getTime()) ? null : date;
}

/** Public snapshot of the portable records. */
export function projectArchive(archive: KnowledgeArchive) {
	const parsed = parseKnowledgeArchive(archive);
	primaryBundle(parsed);
	return projectChecked(parsed);
}

/** Decode and project the same reader's export. The decoder checks schema, identities and references. */
export async function readPrimaryProjection(kb: Akb, actor: Actor) {
	const { archive, entries } = await readPrimaryExport(kb, actor);
	return { archive, entries, snapshot: projectChecked(archive) };
}

function projectChecked(archive: KnowledgeArchive) {
	validateRowIds(archive);
	const { inventory, facts } = archive;
	const { owner, domain, network } = inventory;
	const gateway = network?.gateway;
	const dns = network?.dns;
	const updatedAt = revision(inventory.updated);
	return {
		network:
			network || owner || domain
				? {
						id: "primary",
						owner: owner ?? "",
						domain: domain ?? "",
						subnet: network?.subnet ?? "",
						gatewayIp: gateway?.ip ?? "",
						gatewayDevice: gateway?.device ?? "",
						dhcpPool: gateway?.dhcpPool ?? "",
						primaryDns: dns?.primary ?? "",
						secondaryDns: dns?.secondary ?? "",
						dnsProvider: dns?.provider ?? "",
						wildcardTarget: dns?.wildcardTarget ?? "",
						sslSummary: dns?.sslCert ?? "",
						portForwards: gateway?.portForwards ?? [],
						updatedAt,
					}
				: null,
		hosts: (inventory.hosts ?? []).map((h) => ({
			id: h.id,
			name: h.name,
			role: h.role,
			ip: h.ip,
			aliasIps: h.aliasIps ?? [],
			mac: h.mac ?? null,
			os: h.os ?? null,
			adminUrl: h.url ?? null,
			sshCommand: h.ssh ?? null,
			status: h.status ?? "online",
			statusNote: h.statusNote ?? "",
			hardware: h.hardware ?? {},
			probe: h.probe ?? {},
			createdAt: null,
			updatedAt,
			volumes: (h.volumes ?? []).map((v) => ({
				id: `${h.id}:${slugify(v.name)}`,
				hostId: h.id,
				name: v.name,
				raid: v.raid ?? "",
				filesystem: v.filesystem ?? "",
				capacity: v.capacity ?? "",
				state: v.state ?? "healthy",
				note: v.note ?? "",
				updatedAt,
			})),
			drives: (h.drives ?? []).map((d) => ({
				id: `${h.id}:${slugify(d.bay)}`,
				hostId: h.id,
				bay: d.bay,
				dev: d.dev ?? "",
				model: d.model ?? "",
				size: d.size ?? "",
				serial: d.serial ?? "",
				pool: d.pool ?? "",
				status: d.status ?? "healthy",
				updatedAt,
			})),
		})),
		services: (inventory.services ?? []).map((s) => ({
			id: s.id,
			name: s.name,
			category: s.category,
			hostId: s.host ?? null,
			providerId: null,
			ip: s.ip,
			port: s.port,
			domain: s.domain ?? null,
			url: s.url,
			containerName: s.container ?? null,
			description: s.desc ?? "",
			probe: s.probe ?? {},
			createdAt: null,
			updatedAt,
		})),
		links: (inventory.links ?? []).map((link) => ({
			id: linkId(link),
			fromHostId: link.from,
			toHostId: link.to,
			label: link.label,
			linkType: link.type ?? "network",
			updatedAt,
		})),
		facts: [...facts]
			.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
			.map((f) => ({
				...f,
				id: `fact-${f.slug}`,
				tags: f.tags ?? [],
				source: f.source ?? "seed",
				confidence: f.confidence ?? "verified",
				hostId: f.hostId ?? null,
				serviceId: f.serviceId ?? null,
				createdAt: null,
				updatedAt,
			})),
	};
}

// An omitted field, including an explicit undefined from internal callers, keeps its old value.
// JSON columns are replaced as a unit.
function overlay<T extends object>(base: T, patch: T): T {
	const result = { ...base };
	for (const key of Object.keys(patch) as (keyof T)[]) {
		if (patch[key] !== undefined) result[key] = patch[key];
	}
	return result;
}

function mergeRows<T extends object>(
	base: T[] = [],
	patch: T[],
	key: (row: T) => string,
	update: (before: T, edit: T) => T = overlay,
): T[] {
	const rows = new Map(base.map((row) => [key(row), row]));
	if (rows.size !== base.length) throw new KnowledgeValidationError();
	unique(patch.map(key));
	for (const edit of patch) {
		const id = key(edit);
		const before = rows.get(id);
		rows.set(id, before ? update(before, edit) : edit);
	}
	return Array.from(rows.values());
}

function mergeHost(before: Host, edit: Host) {
	const host = overlay(before, edit);
	if (edit.volumes)
		host.volumes = mergeRows(before.volumes, edit.volumes, (v) => v.name);
	if (edit.drives)
		host.drives = mergeRows(before.drives, edit.drives, (d) => d.bay);
	return host;
}

/** Merge non-destructive edits in archive order. Only the result must resolve patch references. */
export function mergeArchive(
	base: KnowledgeArchive,
	patch: KnowledgeArchive,
): KnowledgeArchive {
	const current = parseKnowledgeArchive(base);
	const change = parseKnowledgeArchive(patch);
	const before = current.inventory;
	const edit = change.inventory;
	const inventory = overlay(before, edit);
	if (edit.network) {
		const network = overlay(before.network ?? {}, edit.network);
		if (edit.network.gateway)
			network.gateway = overlay(
				before.network?.gateway ?? {},
				edit.network.gateway,
			);
		if (edit.network.dns)
			network.dns = overlay(before.network?.dns ?? {}, edit.network.dns);
		inventory.network = network;
	}
	if (edit.hosts)
		inventory.hosts = mergeRows(
			before.hosts,
			edit.hosts,
			(h) => h.id,
			mergeHost,
		);
	if (edit.services)
		inventory.services = mergeRows(before.services, edit.services, (s) => s.id);
	if (edit.links)
		inventory.links = mergeRows(
			before.links,
			edit.links,
			({ from, to, type = "network" }) => JSON.stringify([from, to, type]),
		);
	const facts = mergeRows(current.facts, change.facts, (f) => f.slug);
	// Restore schema field order for the archive digest before publication.
	const merged = parseKnowledgeArchive({ version: 1, inventory, facts });
	primaryBundle(merged);
	validateRowIds(merged);
	return merged;
}

import { randomUUID } from "node:crypto";
import type { Actor } from "@cleocode/akb-core";
import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import {
	type ActingOwner,
	type OwnerProof,
	takeProof,
} from "#/lib/owner-proof.server";
import { confirmPrimary, submitPrimary } from "./akb/changes.server";
import { archiveDigest } from "./akb/generation.server";
import { entryKey } from "./akb/primary-mapping.server";
import { mergeArchive } from "./akb/projection.server";
import {
	ensurePrimary,
	type PrimaryRuntime,
	primaryArchive,
	primaryContext,
	primaryCounts,
	primarySearch,
	primarySnapshot,
	withPrimary,
} from "./akb/runtime.server";
import {
	type KnowledgeArchive,
	KnowledgeValidationError,
	parseKnowledgeArchive,
} from "./archive";
import { isBehindProxy } from "./named-service";
import {
	isMark,
	isUnconfirmed,
	markOf,
	OLD_DEFAULT_KIND,
	UNKNOWN_KIND,
} from "./unconfirmed";

export {
	ensureKnowledgeBaseForHealth,
	KnowledgeBusy,
} from "./akb/runtime.server";
export { KnowledgeValidationError };

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!slug) throw new KnowledgeValidationError();
	return slug;
}

/** Action guards need a current snapshot, including after first-start import. */
export async function ensureKnowledgeBaseLoaded() {
	await ensurePrimary("live");
	return primaryCounts();
}

type Snapshot = ReturnType<typeof primarySnapshot>;

/** Synchronous snapshot for guards after ensureKnowledgeBaseLoaded. */
export const readKnowledgeSnapshotFromDb = primarySnapshot;

/** Returns the normalized home inventory without private provider configuration. */
export async function getFullKnowledgeSnapshot() {
	await ensurePrimary();
	return primarySnapshot();
}

/** Portable backup excluding providers, credentials, AI settings and audit records. */
export async function exportKnowledgeBase(): Promise<KnowledgeArchive> {
	await ensurePrimary();
	return primaryArchive();
}

/** The same records for a reader outside the hub, with every unconfirmed note marked by a tag. */
export async function exportMarked(
	exported?: KnowledgeArchive,
): Promise<KnowledgeArchive> {
	const archive = exported ?? (await exportKnowledgeBase());
	const notes = new Map(
		primarySnapshot()
			.facts.filter(isUnconfirmed)
			.map((fact) => [fact.slug, markOf(fact)]),
	);
	return {
		...archive,
		facts: archive.facts.map((fact) => {
			const mark = notes.get(fact.slug);
			return mark && !isUnconfirmed(fact)
				? { ...fact, tags: [...(fact.tags ?? []), mark] }
				: fact;
		}),
	};
}

/**
 * A mark on a note this hub already holds as unconfirmed is only our own export coming back. On a
 * note from elsewhere it stays, so an import never turns it into something a person said. The same
 * goes for the old word "Server" on a device whose kind is still not known: an export of an earlier
 * release says it of every device Ancharr could not tell.
 */
function withoutOwnMarks(
	archive: KnowledgeArchive,
	{ facts, hosts }: Snapshot,
): KnowledgeArchive {
	const held = new Map(facts.map((fact) => [fact.slug, fact]));
	const guessed = new Set(
		hosts
			.filter((host) => host.role === UNKNOWN_KIND && isUnconfirmed(host))
			.map(({ id }) => id),
	);
	return {
		...archive,
		inventory: {
			...archive.inventory,
			...(archive.inventory.hosts && {
				hosts: archive.inventory.hosts.map((host) =>
					host.role === OLD_DEFAULT_KIND && guessed.has(host.id)
						? { ...host, role: UNKNOWN_KIND }
						: host,
				),
			}),
		},
		facts: archive.facts.map((fact) => {
			const mine = held.get(fact.slug);
			if (!mine || !("provenance" in mine) || !isUnconfirmed(fact)) return fact;
			const tags = fact.tags?.filter((tag) => !isMark(tag));
			const { tags: _tags, ...rest } = fact;
			return { ...rest, ...(tags?.length && { tags }) };
		}),
	};
}

/** The owner says a note is right. It becomes theirs, and the assistant may no longer change it. */
export async function confirmNote(
	slug: string,
	proof: OwnerProof | undefined,
): Promise<void> {
	const acting = takeProof(proof, "confirm");
	await withPrimary(async (runtime) => {
		const shown = runtime.snapshot.facts.find((fact) => fact.slug === slug);
		const fact = runtime.archive.facts.find((entry) => entry.slug === slug);
		if (!fact || !shown || !isUnconfirmed(shown))
			throw new ActionFailure(409, "This note is not waiting for you");
		await publishOwnerPatch(
			runtime,
			{
				version: 1,
				inventory: {},
				facts: [
					{
						...fact,
						confidence: "verified",
						tags: (fact.tags ?? []).filter((tag) => !isMark(tag)),
					},
				],
			},
			"kb.confirm",
			acting,
		);
	});
}

export interface ConfirmedNames {
	/** The references this run changed. */
	saved: string[];
	/** Those a person had already confirmed under the same name. */
	already: string[];
	/** Those a person confirmed meanwhile under another name, with that name. */
	taken: Map<string, string>;
}

/**
 * The owner's names for devices and services, by reference such as host:nas, as one change under
 * its own run. A name somebody else gave since the one shown stays. What is not recorded is left out.
 */
export async function confirmNames(
	names: ReadonlyMap<string, { name: string; shown?: string }>,
	run: string,
	proof: OwnerProof | undefined,
): Promise<ConfirmedNames> {
	const acting = takeProof(proof, "confirm");
	return withPrimary(async (runtime) => {
		const result: ConfirmedNames = { saved: [], already: [], taken: new Map() };
		const keys = new Set<string>();
		const { snapshot } = runtime;
		const confirmed = new Set(
			[
				...snapshot.hosts.map((h) => ({ ref: `host:${h.id}`, record: h })),
				...snapshot.services.map((s) => ({
					ref: `service:${s.id}`,
					record: s,
				})),
			].flatMap(({ ref, record }) => (isUnconfirmed(record) ? [] : [ref])),
		);
		const named = <T extends { id: string; name: string }>(
			kind: "host" | "service",
			records: readonly T[] = [],
		) =>
			records.flatMap((record) => {
				const ref = `${kind}:${record.id}`;
				const given = names.get(ref);
				if (!given) return [];
				const { name, shown } = given;
				if (confirmed.has(ref) && record.name === name) {
					result.already.push(ref);
					return [];
				}
				if (confirmed.has(ref) && record.name !== shown) {
					result.taken.set(ref, record.name);
					return [];
				}
				result.saved.push(ref);
				keys.add(entryKey(kind, [record.id]));
				return [{ ...record, name }];
			});
		const { inventory } = runtime.archive;
		const hosts = named("host", inventory.hosts);
		const services = named("service", inventory.services);
		if (!keys.size) return result;
		const { owner } = await import("./akb/review.server");
		await confirmPrimary(runtime.kb, owner(acting), {
			run,
			archive: mergeArchive(runtime.archive, {
				version: 1,
				inventory: {
					...(hosts.length && { hosts }),
					...(services.length && { services }),
				},
				facts: [],
			}),
			keys,
		});
		auditAction("ui", "kb.confirm", "ok", "knowledge-base");
		return result;
	});
}

/** Revision of an exported archive, so an import can refuse a preview that has gone stale. */
export function knowledgeRevision(archive: KnowledgeArchive): string {
	return archiveDigest(archive);
}

/** The archive changed after the owner previewed the import. */
export class KnowledgeChangedError extends Error {}

/** Only direct, already authorized owner imports and verified provider read-backs use this path. */
async function publishOwnerPatch(
	runtime: PrimaryRuntime,
	patch: KnowledgeArchive,
	action: "kb.import" | "kb.record_route" | "kb.confirm",
	acting: ActingOwner,
) {
	const { owner } = await import("./akb/review.server");
	const principal = owner(acting);
	const archive = mergeArchive(runtime.archive, patch);
	if (archiveDigest(archive) !== runtime.expected) {
		await submitPrimary(runtime.kb, principal, {
			jobId: randomUUID(),
			expected: runtime.expected,
			archive,
		});
	}
	// submitPrimary has already compared a fresh store export with this archive.
	auditAction("ui", action, "ok", "knowledge-base");
	return archive;
}

/** Merge by stable ID or fact slug, preserving entries omitted from the archive. */
export async function importKnowledgeBase(
	input: unknown,
	proof: OwnerProof | undefined,
	expected?: string,
) {
	const acting = takeProof(proof, "import");
	const archive = parseKnowledgeArchive(input);
	return withPrimary(async (runtime) => {
		if (expected !== undefined && expected !== runtime.expected)
			throw new KnowledgeChangedError();
		const saved = await publishOwnerPatch(
			runtime,
			withoutOwnMarks(archive, runtime.snapshot),
			"kb.import",
			acting,
		);
		return primaryCounts(saved);
	});
}

/** Compact, cited homelab briefing for the Hub AI and MCP context resource. */
export function compileAgentContextPack(
	actor?: Actor,
	query?: string,
): Promise<string> {
	return primaryContext(actor, query);
}

/** Search the network with an optional inventory scope. */
export async function searchKnowledgeBase(
	query: string,
	scope: "all" | "hosts" | "services" | "storage" | "facts" = "all",
	actor?: Actor,
) {
	const kind = {
		all: undefined,
		hosts: "host",
		services: "service",
		facts: "article",
		storage: "host",
	}[scope];
	const { snapshot: snap, found } = await primarySearch(query, actor, kind);
	const q = query.trim().toLowerCase();
	const match = (value: unknown) =>
		!q || found.has(value) || JSON.stringify(value).toLowerCase().includes(q);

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

type Verified = (resourceId: string, result: unknown) => void;

/** Knowledge changes publish through AKB, never inside the journal's own transaction. */
export function publishedByAkb(): never {
	throw new ActionFailure(409, "Approve this change in Ancharr");
}

function knowledgePlan<T>(
	target: string,
	current: T,
	patch: KnowledgeArchive,
	verify: (snapshot: Snapshot, verified: Verified) => void,
) {
	return { target, current, patch, verify, execute: publishedByAkb };
}

type FactInput = Omit<KnowledgeArchive["facts"][number], "slug"> & {
	slug?: string;
};

/** Resolve a proposed update without writing. */
export function prepareKnowledgeFact(input: FactInput) {
	const { source = "agent", ...fact } = input;
	const slug = slugify(input.slug || input.title);
	const archive = parseKnowledgeArchive({
		version: 1,
		inventory: {},
		facts: [{ ...fact, slug, source }],
	});
	const expected = archive.facts[0];
	const snapshot = readKnowledgeSnapshotFromDb();
	if (
		(expected.hostId &&
			!snapshot.hosts.some((h) => h.id === expected.hostId)) ||
		(expected.serviceId &&
			!snapshot.services.some((s) => s.id === expected.serviceId))
	)
		throw new KnowledgeValidationError();
	const current = snapshot.facts.find((f) => f.slug === slug) ?? null;
	return knowledgePlan(slug, current, archive, (snapshot, verified) => {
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
}

/** Add a local inventory entry only after checking all primary and alias addresses. */
export function prepareKnowledgeDevice(device: {
	id: string;
	name: string;
	ip: string;
	role: string;
	url: string;
}) {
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
	return knowledgePlan(device.id, conflicts, archive, (snapshot, verified) => {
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
}

/**
 * Record the private zone and optional ingress once. A different recorded value is never
 * replaced here, because routes and hostnames already depend on it.
 */
export function prepareKnowledgeNetwork(profile: {
	zone: string;
	ingress?: string;
}) {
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
	return knowledgePlan(
		"network:primary",
		recorded ? { zone, ingress } : null,
		archive,
		(snapshot, verified) => {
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
		},
	);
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
 * a host. Never replaces another name or changes a host's status; read back before it returns.
 */
export function recordVerifiedRoute(
	route: VerifiedRoute,
	guard: () => void,
	acting: ActingOwner,
): Promise<void> {
	return withPrimary(async (runtime) => {
		const change = routeChange(route, runtime.snapshot);
		guard();
		if (!change) return;
		const saved = await publishOwnerPatch(
			runtime,
			change.patch,
			"kb.record_route",
			acting,
		);
		change.verify(saved);
	});
}

function routeChange(route: VerifiedRoute, snap: Snapshot) {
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
		return {
			patch: archive,
			verify({ inventory }: KnowledgeArchive) {
				const saved = inventory.services?.find((entry) => entry.id === s.id);
				if (
					saved?.domain !== route.fqdn ||
					saved.ip !== s.ip ||
					saved.port !== s.port
				)
					throw new Error("KB route read-back mismatch");
			},
		};
	}
	const host = snap.hosts.find((h) => h.id === route.targetId);
	const fact = privateRouteFact(route);
	if (!host) throw new Error("KB route target changed");
	// An identical fact is already recorded; never rewrite it or any other fact on this slug.
	const existing = snap.facts.find((f) => f.slug === fact.slug);
	if (existing) {
		if (!isOwnRouteFact(existing, route))
			throw new Error("KB route slug is taken");
		return;
	}
	return {
		patch: parseKnowledgeArchive({ version: 1, inventory: {}, facts: [fact] }),
		verify({ facts }: KnowledgeArchive) {
			const saved = facts.find((f) => f.slug === fact.slug);
			if (saved?.hostId !== host.id || saved.summary !== fact.summary)
				throw new Error("KB route read-back mismatch");
		},
	};
}

/** Plan one unverified service on a recorded host; null when the ID, host or address is unavailable. */
export function prepareKnowledgeService(service: {
	id: string;
	name: string;
	category: string;
	host: string;
	port: number;
	scheme: "http" | "https";
	container?: string;
}) {
	const snap = readKnowledgeSnapshotFromDb();
	const host = snap.hosts.find((h) => h.id === service.host);
	if (!host || host.status === "planned") return null;
	const taken = snap.services.some(
		(s) =>
			s.id === service.id ||
			(s.port === service.port &&
				!isBehindProxy(s) &&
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
	return knowledgePlan(
		service.id,
		{ host: { id: host.id, ip: host.ip, status: host.status } },
		archive,
		(snapshot, verified) => {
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
		},
	);
}

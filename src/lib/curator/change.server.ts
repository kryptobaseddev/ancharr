import { sqlite } from "#/db";
import { recordRows } from "#/lib/kb/akb/agent-lane.server";
import { sha } from "#/lib/kb/akb/changes.server";
import { mergeArchive } from "#/lib/kb/akb/projection.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { sentence } from "./types";

/**
 * The changes the curator can make or suggest. Each is rebuilt from today's records whenever it is
 * shown, written or approved, so an old suggestion never brings an old value back.
 */
export type ChangeSpec =
	/** `notes`: correct what names the old address too. Only an owner's answer covers their notes. */
	| { type: "move"; hostId: string; from: string; to: string; notes?: true }
	/** Notes a person wrote that still name an address a device has left. */
	| { type: "notes"; from: string; to: string }
	| {
			type: "service";
			serviceId: string;
			name: string;
			category: string;
			scheme: "http" | "https";
	  }
	| { type: "status"; hostId: string; status: string }
	| { type: "merge"; keep: string; drop: string }
	/** A held change nobody answered in time, by the journal's own id. */
	| { type: "refile"; jobId: string };

export const keepLabel = "Leave it as it is";

/** The id memory keeps an answer under, the same whenever the same difference is seen again. */
export const memoryId = (key: string) => `curator:${key}`;

export interface Change {
	patch: KnowledgeArchive;
	/** References of records that go away. Only an owner's answer can do that. */
	retire: string[];
}

type Facts = KnowledgeArchive["facts"];

const patchOf = (
	inventory: KnowledgeArchive["inventory"],
	facts: Facts = [],
): KnowledgeArchive => ({ version: 1, inventory, facts });

/** Replace an address only where it stands alone: 10.0.0.1 is not part of 10.0.0.12. */
export function swapAddress(text: string, from: string, to: string): string {
	return text.replace(
		new RegExp(`(?<![\\d.])${from.replaceAll(".", "\\.")}(?!\\d|\\.\\d)`, "g"),
		() => to,
	);
}

/** Notes about one past run say what was true then. They are never rewritten. */
const isHistory = (slug: string) => slug.startsWith("setup-run-");

function notesNaming(archive: KnowledgeArchive, from: string, to: string) {
	return archive.facts.flatMap((fact) => {
		if (fact.category === "decision" || isHistory(fact.slug)) return [];
		const next = {
			...fact,
			title: swapAddress(fact.title, from, to),
			summary: swapAddress(fact.summary, from, to),
			content: swapAddress(fact.content, from, to),
		};
		return JSON.stringify(next) === JSON.stringify(fact) ? [] : [next];
	});
}

export function buildChange(
	spec: ChangeSpec,
	archive: KnowledgeArchive,
): Change | null {
	const { hosts = [], services = [], links = [] } = archive.inventory;
	switch (spec.type) {
		case "move": {
			const host = hosts.find(({ id }) => id === spec.hostId);
			if (host?.ip !== spec.from) return null;
			const swap = (value: string) => swapAddress(value, spec.from, spec.to);
			const swapProbe = <T>(probe: T): T =>
				JSON.parse(swap(JSON.stringify(probe))) as T;
			return {
				retire: [],
				patch: patchOf(
					{
						hosts: [
							{
								id: host.id,
								name: host.name,
								role: host.role,
								ip: spec.to,
								...(host.url && { url: swap(host.url) }),
								...(host.probe && { probe: swapProbe(host.probe) }),
							},
						],
						services: services
							.filter(
								(s) => s.ip === spec.from && (!s.host || s.host === host.id),
							)
							.map((s) => ({
								id: s.id,
								name: s.name,
								category: s.category,
								...(s.host && { host: s.host }),
								ip: spec.to,
								port: s.port,
								url: swap(s.url),
								...(s.probe && { probe: swapProbe(s.probe) }),
							})),
					},
					spec.notes ? notesNaming(archive, spec.from, spec.to) : [],
				),
			};
		}
		case "notes": {
			const facts = notesNaming(archive, spec.from, spec.to);
			return facts.length ? { patch: patchOf({}, facts), retire: [] } : null;
		}
		case "service": {
			const service = services.find(({ id }) => id === spec.serviceId);
			if (!service || service.name === spec.name) return null;
			return {
				retire: [],
				patch: patchOf({
					services: [
						{
							id: service.id,
							name: spec.name,
							category: spec.category,
							ip: service.ip,
							port: service.port,
							url: service.url.replace(/^https?(?=:)/, spec.scheme),
						},
					],
				}),
			};
		}
		case "status": {
			const host = hosts.find(({ id }) => id === spec.hostId);
			if (!host || host.status === spec.status) return null;
			const { id, name, role, ip } = host;
			return {
				retire: [],
				patch: patchOf({
					hosts: [{ id, name, role, ip, status: spec.status }],
				}),
			};
		}
		case "merge": {
			const refs = recordRows(archive).map(({ ref }) => ref);
			if (!refs.includes(spec.keep) || !refs.includes(spec.drop)) return null;
			const [kind, ...rest] = spec.drop.split(":");
			const drop = rest.join(":");
			const keep = spec.keep.slice(kind.length + 1);
			const moved = (id: string) => (id === drop ? keep : id);
			if (kind === "fact") return { patch: patchOf({}), retire: [spec.drop] };
			if (kind === "service")
				return {
					retire: [spec.drop],
					patch: patchOf(
						{},
						archive.facts
							.filter(({ serviceId }) => serviceId === drop)
							.map((fact) => ({ ...fact, serviceId: keep })),
					),
				};
			const old = links.filter(({ from, to }) => from === drop || to === drop);
			const id = ({ from, to, type = "network" }: (typeof links)[number]) =>
				`link:${from}->${to}:${type}`;
			const held = new Set(links.map(id));
			const renewed = old
				.map((link) => ({
					...link,
					from: moved(link.from),
					to: moved(link.to),
				}))
				.filter((link) => link.from !== link.to && !held.has(id(link)));
			return {
				retire: [spec.drop, ...old.map(id)],
				patch: patchOf(
					{
						services: services
							.filter(({ host }) => host === drop)
							.map(({ id, name, category, ip, port, url }) => ({
								id,
								name,
								category,
								host: keep,
								ip,
								port,
								url,
							})),
						// Two old links can become the same new one.
						links: [...new Map(renewed.map((l) => [id(l), l])).values()],
					},
					archive.facts
						.filter(({ hostId }) => hostId === drop)
						.map((fact) => ({ ...fact, hostId: keep })),
				),
			};
		}
		case "refile": {
			const row = sqlite
				.prepare("SELECT input_json FROM jobs WHERE id = ?")
				.get(spec.jobId) as { input_json: string } | undefined;
			if (!row) return null;
			const { changes } = JSON.parse(row.input_json) as {
				changes: KnowledgeArchive;
			};
			return { patch: changes, retire: [] };
		}
	}
}

const maxLines = 8;
const short = (value: unknown) => {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return !text ? "nothing" : text.length > 80 ? `${text.slice(0, 79)}…` : text;
};

const labels: Record<string, string> = {
	ip: "address",
	url: "link",
	content: "text",
	hostId: "device",
	host: "device",
	serviceId: "service",
};

function record(part: KnowledgeArchive | undefined): Record<string, unknown> {
	const { hosts, services, links, ...network } = part?.inventory ?? {};
	return (part?.facts[0] ??
		hosts?.[0] ??
		services?.[0] ??
		links?.[0] ??
		network) as Record<string, unknown>;
}

/** What a change does to today's records, for the owner, with a hash of exactly that. */
export function describeChange(
	{ patch, retire }: Change,
	archive: KnowledgeArchive,
	/** What to call records no person confirmed, by reference. */
	plain: ReadonlyMap<string, string> = new Map(),
): { lines: string[]; hash: string } | null {
	const before = new Map(
		recordRows(archive).map(({ ref, part }) => [ref, part]),
	);
	const after = new Map(
		recordRows(mergeArchive(archive, patch)).map(({ ref, part }) => [
			ref,
			part,
		]),
	);
	const lines: string[] = [];
	const covered: unknown[] = [];
	for (const { ref } of recordRows(patch)) {
		const old = before.get(ref);
		const next = after.get(ref);
		if (JSON.stringify(old) === JSON.stringify(next)) continue;
		covered.push([ref, old ?? null, next]);
		const was = record(old);
		const now = record(next);
		const name = sentence(
			plain.get(ref) ?? short(now.name ?? now.title ?? now.label ?? ref),
		);
		if (!old) {
			lines.push(`${name}: added`);
			continue;
		}
		for (const field of Object.keys(now))
			if (JSON.stringify(was[field]) !== JSON.stringify(now[field]))
				lines.push(
					`${name}, ${labels[field] ?? field}: ${short(was[field])} → ${short(now[field])}`,
				);
	}
	for (const ref of retire) {
		const old = before.get(ref);
		if (!old) continue;
		covered.push([ref, old, null]);
		const was = record(old);
		lines.push(
			`${sentence(plain.get(ref) ?? short(was.name ?? was.title ?? was.label ?? ref))}: removed`,
		);
	}
	if (!covered.length) return null;
	return {
		lines:
			lines.length > maxLines
				? [
						...lines.slice(0, maxLines - 1),
						`and ${lines.length - maxLines + 1} more`,
					]
				: lines,
		hash: sha(covered),
	};
}

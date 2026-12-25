import type { Provider } from "#/lib/adapters/providers";
import { connectionAddress } from "#/lib/discovery/seeds";
import { untrusted } from "#/lib/discovery/text";
import { textLimits, type UntrustedText } from "#/lib/discovery/types";
import { isBehindProxy } from "#/lib/kb/named-service";
import { proposeLinks } from "./propose";
import type { TopologySnapshot } from "./types";
import { buildView, urlHost } from "./view";

export const relationKinds = [
	"proxy",
	"dns",
	"vpn",
	"network",
	"storage",
	"media",
	"runs-on",
] as const;
export type RelationKind = (typeof relationKinds)[number];

/**
 * One line of the network map between two recorded hosts or services. A proxy points to what it
 * forwards to, a DNS server to what its names point to, a subnet router to what it reaches, a user
 * of storage to the storage, a sender of media to its receiver, and a service to its host.
 */
export interface Relation {
	/** Record ids. */
	from: string;
	to: string;
	kind: RelationKind;
	/** True unless the owner recorded it. */
	inferred: boolean;
	/** The domain name this line stands for, on proxy and DNS lines. Network text. */
	name?: UntrustedText;
}

const maxRelations = 1000;
const label = (name: string) => untrusted(name, textLimits.observation);

/** Records an agent wrote carry provenance until a person writes or approves them. */
const byAgent = (record: object): boolean =>
	Boolean((record as { provenance?: unknown }).provenance);

/** Every relation the inventory and the connections' readings show, as one list. */
export function relationsOf(
	snapshot: TopologySnapshot,
	connections: readonly Provider[],
): Relation[] {
	const input = { snapshot, connections, now: new Date(0) };
	const view = buildView(input);
	const out = new Map<string, Relation>();
	const add = (relation: Relation) => {
		const { from, to, kind, name } = relation;
		const key = JSON.stringify([from, to, kind, name?.text]);
		if (from !== to && !out.has(key) && out.size < maxRelations)
			out.set(key, relation);
	};
	const hostOf = (id: string) =>
		snapshot.services.find((s) => s.id === id)?.hostId ?? id;
	const at = (ip: string | undefined, ...ports: number[]) =>
		snapshot.services.find(
			(s) => s.ip === ip && ports.includes(s.port) && !isBehindProxy(s),
		)?.id ?? (ip ? view.hostAt(ip)?.id : undefined);
	const own = (connection: Provider) =>
		at(connectionAddress(connection), urlHost(connection.baseUrl)?.port ?? 0);

	for (const route of view.routes) {
		const from = own(route.connection);
		for (const { ip, port } of route.endpoints) {
			const to = at(ip, port);
			if (!from || !to) continue;
			for (const name of route.names)
				add({ from, to, kind: "proxy", inferred: true, name: label(name) });
		}
	}
	// Known only by its name: the proxy is the way there, and no device is.
	for (const service of snapshot.services) {
		const from = isBehindProxy(service) && at(service.ip, service.port);
		if (from && service.domain)
			add({
				from,
				to: service.id,
				kind: "proxy",
				inferred: byAgent(service),
				name: label(service.domain),
			});
	}
	for (const record of view.records) {
		const from = own(record.connection);
		const found = view.fromRecords(record.name, record.connection.id);
		for (const ip of found?.addresses ?? []) {
			const to = at(ip, 443, 80);
			if (from && to)
				add({
					from,
					to,
					kind: "dns",
					inferred: true,
					name: label(record.name),
				});
		}
	}
	const drawn = new Set(
		[...out.values()].map((r) =>
			JSON.stringify([hostOf(r.from), hostOf(r.to), r.kind]),
		),
	);
	const hostLink = (
		from: string,
		to: string,
		type: string,
		inferred: boolean,
	) => {
		const kind = relationKinds.find((k) => k === type) ?? "network";
		// The lines above say the same with names and services; only the owner's own link stays.
		if (inferred && drawn.has(JSON.stringify([from, to, kind]))) return;
		add({ from, to, kind, inferred });
	};
	for (const link of snapshot.links)
		hostLink(link.fromHostId, link.toHostId, link.linkType, byAgent(link));
	for (const proposal of proposeLinks(input))
		if (proposal.kind === "host-link") {
			const { fromHostId, toHostId, type } = proposal.input;
			hostLink(fromHostId, toHostId, type, true);
		}
	for (const service of snapshot.services)
		if (service.hostId)
			add({
				from: service.id,
				to: service.hostId,
				kind: "runs-on",
				inferred: byAgent(service),
			});
	return [...out.values()];
}

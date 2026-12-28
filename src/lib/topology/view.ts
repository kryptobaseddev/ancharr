import { matchAdGuardA } from "#/lib/adapters/adguard";
import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import {
	type CheckedScope,
	inScope,
	isIpv4,
	leadHost,
	validateScope,
} from "#/lib/discovery/scope";
import {
	connectionAddress,
	containerPorts,
	containersOnHost,
	nameCovers,
	type ProxyUpstream,
	routeNames,
	routeUpstream,
} from "#/lib/discovery/seeds";
import {
	discoveryPorts,
	livenessPorts,
	type Observation,
	type ObservationKind,
} from "#/lib/discovery/types";
import type {
	TopologyEvidence,
	TopologyInput,
	TopologySnapshot,
} from "./types";

export type Host = TopologySnapshot["hosts"][number];

export interface ProxyRoute {
	connection: Provider;
	item: ReadingItem;
	/** Addresses that reach this proxy: its connection's address and that host's other ones. */
	proxyIps: string[];
	/** Valid names; "*.zone" stays a pattern. */
	names: string[];
	upstream: ProxyUpstream | null;
	/** Addresses to look for the upstream at; a published container is on its Docker host. */
	endpoints: { ip: string; port: number }[];
	container?: ReadingItem;
	tls: boolean;
	evidence: TopologyEvidence;
}

export interface Resolution {
	addresses: string[];
	evidence: TopologyEvidence[];
}

export const webPorts = new Set([80, 443]);

export function urlHost(url: string): { host: string; port: number } | null {
	try {
		const { hostname, port, protocol } = new URL(url);
		return {
			host: hostname.toLowerCase(),
			port: Number(port) || (protocol === "https:" ? 443 : 80),
		};
	} catch {
		return null;
	}
}

export function readingEvidence(
	connection: Provider,
	item: ReadingItem,
	text: string,
): TopologyEvidence {
	return {
		source: "reading",
		ref: `${connection.id}/${item.id}`,
		text,
		...(connection.reading && { at: connection.reading.checkedAt }),
	};
}

export const recordEvidence = (
	ref: string,
	text: string,
): TopologyEvidence => ({ source: "knowledge", ref, text });

export const observationEvidence = (
	o: Observation,
	text: string,
): TopologyEvidence => ({ source: "discovery", ref: o.id, text, at: o.at });

const inactive = new Set(["planned", "retired"]);

/** Everything the assessments look up, indexed once. */
export function buildView(input: TopologyInput) {
	const { snapshot, connections, discovery } = input;
	const hosts = snapshot.hosts.filter((h) => !inactive.has(h.status));
	const hostAt = (ip: string): Host | undefined =>
		hosts.find((h) => h.ip === ip) ??
		hosts.find((h) => h.aliasIps.includes(ip));

	const observations = discovery?.observations ?? [];
	const observed = (ip: string, kind: ObservationKind, port?: number) =>
		observations.find(
			(o) =>
				o.ip === ip &&
				o.kind === kind &&
				(port === undefined || o.port === port),
		);
	const answered = (ip: string) =>
		observed(ip, "port-open") ?? observed(ip, "port-refused");

	let scope: CheckedScope | null = null;
	if (discovery?.run?.status === "completed")
		try {
			scope = validateScope(discovery.run.scope);
		} catch {
			scope = null;
		}
	const scanned = (ip: string) => scope !== null && inScope(ip, scope);
	/** The finished scan tried this port, so no answer means something. */
	const tried = (ip: string, port: number) =>
		scanned(ip) &&
		((discoveryPorts as readonly number[]).includes(port) ||
			(livenessPorts as readonly number[]).includes(port) ||
			(discovery?.leads ?? []).some(
				(l) => l.port === port && l.addresses.includes(ip),
			));

	const readable = connections.filter((c) => c.reading?.ok);
	const items = (driver: Provider["driver"], kind: ReadingItem["kind"]) =>
		readable
			.filter((c) => c.driver === driver)
			.flatMap((connection) =>
				(connection.reading?.items ?? [])
					.filter((item) => item.kind === kind)
					.map((item) => ({ connection, item })),
			);

	const routes: ProxyRoute[] = [
		...items("npm", "route"),
		...items("caddy", "route"),
		...items("traefik", "route"),
	]
		.filter(({ item }) => item.status !== "disabled")
		.map(({ connection, item }) => {
			const own = connectionAddress(connection) ?? "";
			const host = hostAt(own);
			const proxyIps = isIpv4(own)
				? [...new Set([own, ...(host ? [host.ip, ...host.aliasIps] : [])])]
				: [];
			const containers = containersOnHost(connections, proxyIps);
			const upstream = routeUpstream(item);
			const matches = upstream ? containers(upstream.host) : [];
			const published = matches.flatMap((c) =>
				containerPorts(c.item)
					.filter(({ internal }) => internal === upstream?.port)
					.map((p) => ({ ip: c.dockerHost, port: p.published })),
			);
			const direct =
				upstream && matches.length === 0 && isIpv4(upstream.host)
					? [{ ip: upstream.host, port: upstream.port }]
					: [];
			return {
				connection,
				item,
				proxyIps,
				names: routeNames(item),
				upstream,
				endpoints: [...direct, ...published],
				...(matches[0] && { container: matches[0].item }),
				tls: item.labels?.tls === "on",
				evidence: readingEvidence(connection, item, "Proxy route"),
			};
		});

	/** Address and alias records from the DNS servers' own readings. */
	const dnsItems = [
		...items("technitium", "dns"),
		...items("pihole", "dns"),
		...items("adguard", "dns"),
	].filter(
		({ item }) =>
			!item.id.startsWith("zone:") &&
			item.status.trim().toLowerCase() !== "disabled",
	);
	const exceptions = dnsItems
		.filter(
			({ item }) =>
				item.labels?.exception === "true" &&
				["A", "CNAME"].includes(item.labels?.type ?? ""),
		)
		.map(({ connection, item }) => ({
			connectionId: connection.id,
			name: item.name.trim().toLowerCase(),
			type: item.labels?.type,
		}));
	const passesThrough = (name: string, connectionId: string, type?: string) =>
		exceptions.some(
			(exception) =>
				exception.connectionId === connectionId &&
				(exception.type === "CNAME" || exception.type === type) &&
				nameCovers(exception.name, name.toLowerCase()),
		);
	const records = dnsItems
		.filter(({ item }) => item.labels?.exception !== "true")
		.flatMap(({ connection, item }) => {
			const wildcard = item.name.startsWith("*.");
			const base = leadHost(wildcard ? item.name.slice(2) : item.name);
			if (!base) return [];
			const alias = /^CNAME\s+(\S+)$/i.exec(item.detail ?? "")?.[1];
			const target = alias ? leadHost(alias) : null;
			const address = isIpv4(item.detail ?? "") ? item.detail : undefined;
			if (!target && !address) return [];
			return [
				{
					name: wildcard ? `*.${base}` : base,
					type: item.labels?.type,
					...(target && { target }),
					...(address && { address }),
					connection,
					evidence: readingEvidence(connection, item, "DNS record"),
				},
			];
		});
	const adguardRecords = dnsItems
		.filter(({ connection }) => connection.driver === "adguard")
		.flatMap(({ connection, item }) => {
			const wildcard = item.name.startsWith("*.");
			const base = leadHost(wildcard ? item.name.slice(2) : item.name);
			if (!base) return [];
			const alias = /^CNAME\s+(\S+)$/i.exec(item.detail ?? "")?.[1];
			const target = alias ? (leadHost(alias) ?? undefined) : undefined;
			const address = isIpv4(item.detail ?? "") ? item.detail : undefined;
			return [
				{
					name: wildcard ? `*.${base}` : base,
					type: item.labels?.type,
					exception: item.labels?.exception === "true",
					target,
					address,
					connection,
					evidence: readingEvidence(connection, item, "DNS record"),
				},
			];
		});
	const zones = items("technitium", "dns").filter(({ item }) =>
		item.id.startsWith("zone:"),
	);
	/**
	 * Proof that DNS does not know a name: the most specific zone that would hold it was read
	 * completely and has no such record. An empty lookup alone proves nothing, because a timeout
	 * looks the same. Null means Ancharr could not tell, or the name exists.
	 */
	function missingFromDns(name: string): TopologyEvidence | null {
		if (fromRecords(name) || fromLookup(name)?.addresses.length) return null;
		// Any other record for the name, or one that hands its branch to another server.
		const elsewhere = dnsItems.some(({ connection, item }) => {
			if (connection.driver === "adguard") {
				return nameCovers(item.name.toLowerCase(), name);
			}
			if (item.labels?.exception === "true") return false;
			const own = item.name.toLowerCase();
			return (
				nameCovers(own, name) ||
				(["NS", "DNAME", "FWD"].includes(item.labels?.type ?? "") &&
					name.endsWith(`.${own}`))
			);
		});
		if (elsewhere) return null;
		const holding = zones.filter(({ item }) =>
			name.endsWith(`.${item.name.toLowerCase()}`),
		);
		const depth = Math.max(0, ...holding.map(({ item }) => item.name.length));
		const closest = holding.filter(({ item }) => item.name.length === depth);
		if (closest.length === 0) return null;
		if (closest.some(({ item }) => item.labels?.records !== "read"))
			return null;
		return readingEvidence(
			closest[0].connection,
			closest[0].item,
			"Zone with every record read",
		);
	}

	/** What non-AdGuard records say about a name, following aliases inside them. */
	function fromStandardRecords(
		name: string,
		connectionId?: string,
	): Resolution | null {
		const evidence: TopologyEvidence[] = [];
		let current = name;
		for (let hop = 0; hop < 8; hop++) {
			const own = records.filter(
				(r) =>
					r.connection.driver !== "adguard" &&
					(!connectionId || r.connection.id === connectionId),
			);
			const exact = own.filter((r) => r.name === current);
			const found = exact.length
				? exact
				: own.filter(
						(r) => r.name.startsWith("*.") && nameCovers(r.name, current),
					);
			if (found.length === 0) return null;
			evidence.push(...found.map((r) => r.evidence));
			const addresses = found.flatMap((r) => (r.address ? [r.address] : []));
			if (addresses.length > 0)
				return { addresses: [...new Set(addresses)], evidence };
			current = found[0].target ?? "";
		}
		return null;
	}

	function fromAdGuardRecords(
		name: string,
		connectionId: string,
	): Resolution | null {
		const evidence: TopologyEvidence[] = [];
		const seen = new Set<string>();
		let current = name;
		for (let hop = 0; hop < 8; hop++) {
			if (seen.has(current)) return null;
			seen.add(current);
			const found = matchAdGuardA(
				current,
				adguardRecords.filter(
					(record) => record.connection.id === connectionId,
				),
			);
			if (found.kind === "none" || found.kind === "upstream") return null;
			evidence.push(...found.rows.map((row) => row.evidence));
			if (found.kind === "empty") return { addresses: [], evidence };
			if (found.kind === "answer")
				return { addresses: found.addresses, evidence };
			current = found.target;
		}
		return null;
	}

	/** What one DNS server's records say about a name, following aliases inside them. */
	function fromRecords(name: string, connectionId?: string): Resolution | null {
		if (connectionId) {
			const connection = connections.find(({ id }) => id === connectionId);
			return connection?.driver === "adguard"
				? fromAdGuardRecords(name, connectionId)
				: fromStandardRecords(name, connectionId);
		}
		const answers = [
			fromStandardRecords(name),
			...[...new Set(adguardRecords.map((record) => record.connection.id))].map(
				(id) => fromAdGuardRecords(name, id),
			),
		].filter((answer) => answer !== null);
		if (!answers.length) return null;
		return {
			addresses: [...new Set(answers.flatMap((answer) => answer.addresses))],
			evidence: answers.flatMap((answer) => answer.evidence),
		};
	}

	/** What the scan's one lookup of a name returned; null when it never asked. */
	function fromLookup(name: string): Resolution | null {
		const leads = (discovery?.leads ?? []).filter((l) => l.host.text === name);
		if (leads.length === 0) return null;
		const seen = observations.find(
			(o) => o.kind === "forward-dns" && o.value.text === name,
		);
		return {
			addresses: [...new Set(leads.flatMap((l) => l.addresses))],
			evidence: [
				seen
					? observationEvidence(seen, "Name lookup during the scan")
					: {
							source: "discovery",
							ref: `lead:${name}`,
							text: "Name lookup during the scan",
						},
			],
		};
	}

	return {
		input,
		hosts,
		hostAt,
		observations,
		observed,
		answered,
		scanned,
		tried,
		readable,
		items,
		routes,
		records,
		missingFromDns,
		fromRecords,
		fromLookup,
		passesThrough,
		resolve: (name: string) => fromRecords(name) ?? fromLookup(name),
		candidates: discovery?.candidates ?? [],
	};
}

export type View = ReturnType<typeof buildView>;

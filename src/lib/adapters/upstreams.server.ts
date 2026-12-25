import { sqlite } from "#/db";
import { isIpv4 } from "#/lib/discovery/scope";
import {
	connectionAddress,
	containerAddresses,
	containersOnHost,
	type LeadConnection,
	nameCovers,
	routeNames,
	routeUpstream,
} from "#/lib/discovery/seeds";
import type { Lead } from "#/lib/discovery/types";
import type { OriginPin } from "./named-origin";

/**
 * The devices a proxy at this address passes a connection's name on to, from the proxy's own
 * reading. Where that says nothing, or not all of it, from the scan that found the name and from
 * what was known before: a proxy that cannot be read now still leads where it led. Empty for a
 * connection saved by its address, null when nothing ever said where the name leads.
 */
export function upstreamsOf(
	origin: string,
	{ address, upstreams: before = [] }: Pick<OriginPin, "address" | "upstreams">,
	connections: readonly LeadConnection[],
): string[] | null {
	const { hostname } = new URL(origin);
	if (isIpv4(hostname)) return [];
	const routes = connections
		.filter((c) => c.reading?.ok && connectionAddress(c) === address)
		.flatMap((c) => c.reading?.items ?? [])
		.filter((item) => item.kind === "route" && item.status !== "disabled");
	const exact = routes.filter((r) => routeNames(r).includes(hostname));
	const covering = exact.length
		? exact
		: routes.filter((r) => routeNames(r).some((n) => nameCovers(n, hostname)));
	const containers = containersOnHost(connections, [address]);
	const read = covering.map((route) => {
		const host = routeUpstream(route)?.host ?? "";
		return isIpv4(host)
			? [host]
			: containers(host).flatMap(({ item }) => containerAddresses(item));
	});
	if (read.length && read.every((ips) => ips.length))
		return unique(read.flat());
	const row = sqlite
		.prepare<[string, string], { lead: string }>(
			`SELECT lead_json AS lead FROM discovery_candidates
       WHERE host = ? AND ip = ? AND json_extract(lead_json, '$.upstreams') IS NOT NULL
       ORDER BY rowid DESC LIMIT 1`,
		)
		.get(hostname, address);
	const scanned = row ? ((JSON.parse(row.lead) as Lead).upstreams ?? []) : [];
	const known = unique([...read.flat(), ...scanned, ...before]);
	return known.length ? known : null;
}

const unique = (ips: string[]) => [...new Set(ips)].sort();

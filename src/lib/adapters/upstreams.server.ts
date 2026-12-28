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
import { maxItems } from "./infra.server";
import type { OriginPin } from "./named-origin";
import type { ReadingItem } from "./providers";

/**
 * The devices a proxy at this address passes a connection's name on to, from the proxy's own
 * reading. Where that says nothing, or not all of it, from the scan that found the name and from
 * what was known before: a proxy that cannot be read now still leads where it led. Empty for a
 * connection saved by its address, null when nothing ever said where the name leads.
 */
export function upstreamsOf(
	origin: string,
	{ address, upstreams: before }: Pick<OriginPin, "address" | "upstreams">,
	connections: readonly LeadConnection[],
): string[] | null {
	return whereItLeads(origin, { address, upstreams: before }, connections).ips;
}

/** The connections that pass names on. */
const forwards: ReadonlySet<string> = new Set(["npm", "caddy", "traefik"]);

/** The same, and whether the proxies' own readings name every device the name may lead to. */
export function whereItLeads(
	origin: string,
	{ address, upstreams: before = [] }: Pick<OriginPin, "address" | "upstreams">,
	connections: readonly LeadConnection[],
): {
	ips: string[] | null;
	/**
	 * Every device a request for the name may reach, whichever proxy or route at the address takes
	 * it. Null unless the proxies' own readings say all of it.
	 */
	devices: string[] | null;
	/** A proxy has a route for the name, but not all of where it leads can be told. */
	partly: boolean;
} {
	const { hostname } = new URL(origin);
	if (isIpv4(hostname)) return { ips: [], devices: [], partly: false };
	const proxies = connections.filter(
		(c) => forwards.has(c.driver) && connectionAddress(c) === address,
	);
	const containers = containersOnHost(connections, [address]);
	const placesOf = (route: ReadingItem) => {
		const host = routeUpstream(route)?.host ?? "";
		return isIpv4(host)
			? [host]
			: containers(host).flatMap(({ item }) => containerAddresses(item));
	};
	const names = proxies.map(({ reading }) => {
		const active = (reading?.ok ? reading.items : []).filter(
			(item) => item.kind === "route" && item.status !== "disabled",
		);
		const exact = active.filter((r) => routeNames(r).includes(hostname));
		const wild = active.filter((r) =>
			routeNames(r).some((n) => nameCovers(n, hostname)),
		);
		return {
			covering: exact.length ? exact : wild,
			// The order of the routes decides too, and one without a name takes every name.
			others: active.filter(
				(r) =>
					wild.includes(r) ||
					r.labels?.unread === "names" ||
					(!routeNames(r).length && (routeUpstream(r) || r.labels?.unread)),
			),
		};
	});
	const read = names.flatMap(({ covering }) => covering.map(placesOf));
	const complete = read.length > 0 && read.every((ips) => ips.length);
	const all = names.flatMap(({ covering, others }) => [...covering, ...others]);
	const told =
		complete &&
		proxies.every(
			({ reading }) =>
				reading?.ok &&
				reading.items.length < maxItems &&
				!reading.items.some((item) => item.labels?.truncated === "true"),
		) &&
		all.every((r) => !r.labels?.unread && placesOf(r).length);
	const devices = told ? unique(all.flatMap(placesOf)) : null;
	if (complete)
		return { ips: unique(read.flat()), devices, partly: devices === null };
	const row = sqlite
		.prepare<[string, string], { lead: string }>(
			`SELECT lead_json AS lead FROM discovery_candidates
       WHERE host = ? AND ip = ? AND json_extract(lead_json, '$.upstreams') IS NOT NULL
       ORDER BY rowid DESC LIMIT 1`,
		)
		.get(hostname, address);
	const scanned = row ? ((JSON.parse(row.lead) as Lead).upstreams ?? []) : [];
	const known = unique([...read.flat(), ...scanned, ...before]);
	return {
		ips: known.length ? known : null,
		devices: null,
		// The scan placed what the reading leaves open.
		partly: read.length > 0 && !scanned.length,
	};
}

const unique = (ips: string[]) => [...new Set(ips)].sort();

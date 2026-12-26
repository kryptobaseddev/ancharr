import { listPublicProviders } from "#/lib/adapters/registry.server";
import { whereItLeads } from "#/lib/adapters/upstreams.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { isBehindProxy } from "#/lib/kb/named-service";
import type { AppQuestion, Approval } from "./look.server";
import type { Sighting } from "./sightings";
import { readState, writeState } from "./store.server";

/**
 * Apps known only by a name behind a proxy. The proxy answers for them even when they are down, and
 * then says so with a gateway error.
 */
export interface AppAnswer {
	/** Gateway errors in a row, and since when. */
	misses: number;
	missedSince: string | null;
}

/** By service id. Only an app Ancharr may ask is in it. */
export const readApps = (): Record<string, AppAnswer> => readState("apps", {});

/** The bad gateway, unavailable and timeout answers a proxy gives in place of an app. */
export const isGatewayError = (status: number): boolean =>
	status >= 502 && status <= 504;

/**
 * The apps that may be asked by their name. A proxy passes a request on, so its own reading must
 * name every device the name leads to, and the owner must allow each of them. An app with a saved
 * connection is watched through that.
 */
export function askableApps(
	{ inventory }: KnowledgeArchive,
	allows: Approval["allows"],
): AppQuestion[] {
	const connections = listPublicProviders();
	const connected = new Set(
		connections.map(({ baseUrl }) => new URL(baseUrl).hostname),
	);
	return (inventory.services ?? []).flatMap((service) => {
		const { id, ip, port, url } = service;
		if (!isBehindProxy(service) || !allows(ip)) return [];
		const { hostname, protocol, origin } = new URL(url);
		if (connected.has(hostname)) return [];
		const { devices } = whereItLeads(origin, { address: ip }, connections);
		if (!devices?.length || !devices.every(allows)) return [];
		return [
			{
				id,
				ip,
				port,
				name: hostname,
				scheme: protocol === "https:" ? "https" : "http",
				upstreams: devices,
			},
		];
	});
}

/** Whether the proxy itself answers at that port. When it does not, that is the one thing to report. */
export const proxyAnswers = (
	{ ip, port }: { ip: string; port: number },
	sightings: ReadonlyMap<string, Sighting>,
): boolean => {
	const row = sightings.get(ip);
	return row?.misses === 0 && row.ports[port]?.misses === 0;
};

/** Keep what the names answered. One that gave no answer at all proves nothing about its app. */
export function saveApps(
	askable: readonly AppQuestion[],
	statuses: ReadonlyMap<string, number>,
	now: Date,
): void {
	const before = readApps();
	writeState(
		"apps",
		Object.fromEntries(
			askable.flatMap(({ id }): [string, AppAnswer][] => {
				const status = statuses.get(id);
				const last = before[id];
				if (status === undefined) return last ? [[id, last]] : [];
				if (!isGatewayError(status))
					return [[id, { misses: 0, missedSince: null }]];
				return [
					[
						id,
						{
							misses: (last?.misses ?? 0) + 1,
							missedSince: last?.missedSince ?? now.toISOString(),
						},
					],
				];
			}),
		),
	);
}

import { listPublicProviders } from "#/lib/adapters/registry.server";
import { inScope, parseRange } from "#/lib/discovery/scope";
import {
	connectionAddress,
	containerPorts,
	containersOnHost,
	routeNames,
	routeUpstream,
} from "#/lib/discovery/seeds";
import { urlHost, webPorts } from "#/lib/topology/view";
import { listWork } from "./store.server";
import type { WorkItem } from "./types";

/** 172.17.0.0/16 to 172.31.0.0/16, where Docker makes its networks unless told otherwise. */
const dockerPools = Array.from({ length: 15 }, (_, i) =>
	parseRange(`172.${17 + i}.0.0/16`),
).filter((range) => range !== null);
const proxies: ReadonlySet<string> = new Set(["npm", "caddy", "traefik"]);

/** Whether a saved or found reverse proxy is at this address: what answers there can be elsewhere. */
export function isProxyAddress(runId: string, ip: string): boolean {
	return (
		listPublicProviders().some(
			(p) => proxies.has(p.driver) && connectionAddress(p) === ip,
		) ||
		listWork(runId, "candidate").some(
			(w) => w.ip === ip && proxies.has(String(w.detail.service)),
		)
	);
}

/** Whether a reverse proxy itself answers there, so what is behind that port is still not known. */
export function isProxyPort(
	runId: string,
	{ ip, port }: { ip: string; port: number },
): boolean {
	return (
		(webPorts.has(port) && isProxyAddress(runId, ip)) ||
		listWork(runId, "candidate").some(
			(w) =>
				!w.detail.hostHeader &&
				w.ip === ip &&
				w.port === port &&
				proxies.has(String(w.detail.service)),
		)
	);
}

/**
 * Whether everything the proxies forward to at this address is already reached at a published port
 * on the proxy's own host, so its container network needs no question. The Docker reading says so.
 * Without one, a service the scan proved at the same port does, for an address in Docker's own
 * pools: on the proxy's host, or elsewhere when the first label of the route's name is exactly that
 * product. A reverse proxy never counts: it answers there for itself.
 *
 * One found service stands for one container only. When routes lead to several places it could be,
 * the one named exactly like the product is it, and when that does not decide, none is: a second
 * instance is worth a question.
 */
export function reachedByPublishedPort(runId: string, ip: string): boolean {
	const connections = listPublicProviders();
	const found = listWork(runId, "candidate").filter(
		(w) =>
			!w.detail.hostHeader &&
			w.status !== "skipped" &&
			typeof w.detail.service === "string" &&
			!proxies.has(w.detail.service) &&
			!connections.some(
				(c) =>
					proxies.has(c.driver) &&
					connectionAddress(c) === w.ip &&
					urlHost(c.baseUrl)?.port === w.port,
			),
	);
	const isPool = (address: string) =>
		inScope(address, { ranges: dockerPools, excluded: [] });
	const routes = connections.flatMap((proxy) => {
		const host = connectionAddress(proxy);
		return (proxy.reading?.ok ? proxy.reading.items : [])
			.filter((item) => item.kind === "route" && item.status !== "disabled")
			.flatMap((item) => {
				const upstream = routeUpstream(item);
				const labels = routeNames(item).map((name) => name.split(".")[0]);
				return upstream
					? [{ host, to: upstream.host, port: upstream.port, labels }]
					: [];
			});
	});
	type Route = (typeof routes)[number];
	// Where a route leads. A container address says so only together with its proxy's host.
	const place = (r: Route) => (isPool(r.to) ? `${r.host}|${r.to}` : r.to);
	// One container can have several names; each of them names it.
	const named = (route: Route, w: WorkItem) =>
		routes.some(
			(r) =>
				r.port === route.port &&
				place(r) === place(route) &&
				r.labels.includes(String(w.detail.service)),
		);
	const stands = (route: Route, w: WorkItem): boolean => {
		const could = routes.filter(
			(r) =>
				r.port === w.port &&
				(r.to === w.ip || (isPool(r.to) && (r.host === w.ip || named(r, w)))),
		);
		if (!could.includes(route)) return false;
		const places = (of: Route[]) => new Set(of.map(place)).size;
		const exact = could.filter((r) => r.to === w.ip || named(r, w));
		return (
			places(could) === 1 || (exact.includes(route) && places(exact) === 1)
		);
	};
	const here = routes.filter((route) => route.to === ip);
	return (
		here.length > 0 &&
		here.every((route) => {
			const containers = containersOnHost(connections, [route.host])(ip);
			return containers.length > 0
				? containers.some(({ item }) =>
						containerPorts(item).some((p) => p.internal === route.port),
					)
				: isPool(ip) && found.some((w) => stands(route, w));
		})
	);
}

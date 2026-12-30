import { ChevronRight } from "lucide-react";
import type { Driver, Provider, ReadingItem } from "#/lib/adapters/providers";
import { isIpv4 } from "#/lib/discovery/scope";
import {
	connectionAddress,
	nameCovers,
	routeUpstream,
} from "#/lib/discovery/seeds";
import { isBehindProxy } from "#/lib/kb/named-service";
import { buildView, urlHost } from "#/lib/topology/view";
import { relativeTime } from "./briefing";
import { DriverIcon } from "./connections";
import type { HubHost, HubService } from "./hub-data";
import {
	CheckedLine,
	type MediaConnectionsModel,
	SummaryState,
} from "./hub-media";
import type { DesktopPage } from "./hub-navigation";
import type { Inspect } from "./hub-panels";
import { appCounts, summarizeMediaSources } from "./media-model";

interface Recorded {
	hosts: readonly HubHost[];
	services: readonly HubService[];
}

/** The saved readings beside the recorded devices, indexed the way the topology checks read them. */
const viewOf = (providers: readonly Provider[], recorded: Recorded) =>
	buildView({
		snapshot: {
			network: null,
			hosts: recorded.hosts.map((host) => ({
				id: host.id,
				name: host.name,
				role: host.role,
				ip: host.ip,
				aliasIps: host.aliasIps ?? [],
				status: host.status ?? "active",
				volumes: [],
			})),
			services: [],
			links: [],
		},
		connections: providers,
		now: new Date(0),
	});

const notReported = "Not reported";

type View = ReturnType<typeof viewOf>;
type Route = View["routes"][number];

/** Loopback and Docker's default bridge: the same address on every device, so it names none. */
const shared = /^(?:127|172\.17)\./;
const endpointsOf = (route: Route | undefined) =>
	route?.endpoints.filter(({ ip }) => !shared.test(ip)) ?? [];

/** What the recorded inventory has at the far end of a route. */
function leadsTo(
	view: View,
	route: Route | undefined,
	services: readonly HubService[],
): string | undefined {
	const ends = endpointsOf(route);
	const named = services.find(
		(s) =>
			s.domain &&
			route?.names.includes(s.domain.toLowerCase()) &&
			// The name alone decides nothing once the proxy says where the route goes.
			(isBehindProxy(s) || ends.length === 0),
	);
	return (
		services.find(
			(s) =>
				!isBehindProxy(s) &&
				ends.some((e) => e.ip === s.ip && e.port === s.port),
		)?.name ??
		named?.name ??
		ends.map((e) => view.hostAt(e.ip)?.name).find(Boolean)
	);
}

interface DnsAnswer {
	text: string;
	/** The addresses, when the records lead to any. */
	to?: string;
	elsewhere?: boolean;
	at?: string;
}

/** What each DNS server's saved records say about one name, and whether that is this proxy. */
function dnsAnswers(
	view: View,
	name: string,
	proxyIps: readonly string[],
): DnsAnswer[] {
	const servers = view.readable.filter(({ driver }) =>
		["technitium", "pihole", "adguard"].includes(driver),
	);
	const answers = servers.flatMap((server): DnsAnswer[] => {
		const at = server.reading?.checkedAt;
		const found = view.fromRecords(name, server.id);
		if (found?.addresses.length) {
			const to = found.addresses.join(", ");
			const elsewhere =
				proxyIps.length > 0 &&
				!found.addresses.every((ip) => proxyIps.includes(ip));
			return [
				{
					to,
					elsewhere,
					at,
					text: `${name} points to ${to}${servers.length > 1 ? ` in ${server.name}` : ""}${elsewhere ? `. Ancharr reaches this proxy at ${proxyIps[0]}.` : ""}`,
				},
			];
		}
		// An IPv6 record, or an alias to a name that is not in the readings.
		const other = server.reading?.items.find(
			(item) =>
				item.kind === "dns" &&
				!item.id.startsWith("zone:") &&
				item.status.trim().toLowerCase() !== "disabled" &&
				item.labels?.exception !== "true" &&
				(!item.name.startsWith("*.") ||
					!view.passesThrough(name, server.id, item.labels?.type)) &&
				nameCovers(item.name.toLowerCase(), name),
		);
		return other
			? [
					{
						at,
						text: `${name} is saved in ${server.name} as ${other.detail ?? "another record"}`,
					},
				]
			: found
				? [
						{
							at,
							text: `${name} has an empty A answer in ${server.name}`,
						},
					]
				: [];
	});
	return answers.length || !servers.length
		? answers
		: [
				{
					text: `${name} has no record in the saved DNS readings`,
				},
			];
}

function certificateOf(driver: Driver, item: ReadingItem): string {
	const tls = item.labels?.tls;
	if (tls === "on") return "HTTPS on";
	// Caddy may serve HTTPS on another port or with a certificate of the owner's own.
	const plain =
		driver === "npm" ||
		driver === "traefik" ||
		item.detail?.split(", ").every((listen) => /:80$/.test(listen));
	return tls === "off" && plain ? "No HTTPS" : notReported;
}

/** Every proxy route in the saved readings. Says only what the proxy and DNS servers reported. */
export function privateRoutes(
	providers: readonly Provider[],
	recorded: Recorded,
) {
	const view = viewOf(providers, recorded);
	return (["npm", "caddy", "traefik"] as const).flatMap((driver) =>
		view.items(driver, "route").map(({ connection, item }) => {
			// The view leaves out routes that are turned off; they are listed here as such.
			const route = view.routes.find(
				(r) => r.connection === connection && r.item === item,
			);
			const labels = item.labels ?? {};
			const to = routeUpstream(item);
			const raw = labels.upstream ?? (driver === "npm" ? item.detail : "");
			const more = labels.unread === "upstreams" ? " and others" : "";
			const dns = (route?.names ?? []).flatMap((name) =>
				dnsAnswers(view, name, route?.proxyIps ?? []),
			);
			const answers = [...new Set(dns.flatMap((d) => d.to ?? []))];
			return {
				id: `${connection.id}:${item.id}`,
				connection,
				name: `${item.name}${labels.unread === "names" ? " and more" : ""}`,
				upstream: to ? `${to.host}:${to.port}${more}` : raw || notReported,
				/** With its scheme, as the proxy wrote it. */
				forwards: raw ? `${raw}${more}` : notReported,
				listens: driver === "caddy" ? item.detail : undefined,
				certificate: certificateOf(driver, item),
				access: labels.accessListId
					? (labels.accessList ?? "Access list")
					: driver === "npm"
						? "No access list"
						: notReported,
				state:
					item.status === "disabled"
						? "Turned off"
						: item.status === "error"
							? "The proxy reports an error"
							: undefined,
				target: leadsTo(view, route, recorded.services),
				wrong: dns.find((d) => d.elsewhere)?.text,
				dnsLine: answers.length ? `DNS: ${answers.join(", ")}` : undefined,
				dns: dns.map((d) => d.text).join("\n") || undefined,
				dnsAt: dns.flatMap((d) => d.at ?? []).sort()[0],
				proxyIp: route?.proxyIps[0],
				ends: endpointsOf(route),
			};
		}),
	);
}

/**
 * The recorded device an app runs on. One saved by name may sit behind the proxy at its address, so
 * only a route for that name says where it runs; as in the proxy, an exact name beats a wildcard.
 */
function deviceOf(view: View, provider: Provider): string | undefined {
	const name = urlHost(provider.baseUrl)?.host ?? "";
	if (isIpv4(name)) return view.hostAt(name)?.name;
	const address = connectionAddress(provider) ?? "";
	const here = view.routes.filter((r) => r.proxyIps.includes(address));
	const exact = here.filter((r) => r.names.includes(name));
	return (
		exact.length
			? exact
			: here.filter((r) => r.names.some((n) => nameCovers(n, name)))
	)
		.flatMap(endpointsOf)
		.map(({ ip }) => view.hostAt(ip)?.name)
		.find(Boolean);
}

const when = (at: string | undefined) => at && new Date(at).toLocaleString();

interface TableProps extends Recorded {
	model: MediaConnectionsModel;
	manage?: () => void;
	now?: number;
}

/** Signed-in Network card (offline screens 25 & 39), from saved readings only. */
export function PrivateRoutes({
	model,
	hosts,
	services,
	inspect,
	manage,
	now,
}: TableProps & { inspect: Inspect }) {
	const providers = model.failed ? [] : model.providers;
	const sources = summarizeMediaSources(
		providers,
		["npm", "caddy", "traefik"],
		now,
	);
	const routes = privateRoutes(providers, { hosts, services });
	// A reading keeps 200 items at most, or a driver may signal server-side truncation.
	const cut = sources.some(
		({ provider }) =>
			(provider.reading?.items.length ?? 0) >= 200 ||
			provider.reading?.items.some((item) => item.labels?.truncated === "true"),
	);
	return (
		<section className="hub-queue" aria-labelledby="network-routes">
			<header className="flex items-center justify-between gap-2">
				<div>
					<h2 id="network-routes" className="hub-heading">
						Private routes
					</h2>
					<CheckedLine sources={sources} />
				</div>
				{routes.length > 0 && (
					<span className="hub-caption">
						{`${routes.length}${cut ? "+" : ""} ${routes.length === 1 ? "route" : "routes"}`}
					</span>
				)}
			</header>
			<div className="hub-list">
				{routes.length > 0 && (
					<div className="queue-line queue-head table-line">
						<span>Hostname</span>
						<span>Upstream</span>
						<span>Certificate</span>
						<span>Access</span>
					</div>
				)}
				{routes.map((route) => (
					<div
						className="queue-line table-line min-h-[66px]"
						data-route-row={route.id}
						key={route.id}
					>
						<button
							type="button"
							className="hub-row @max-[860px]:col-span-2"
							onClick={() =>
								inspect(route.name, [
									["Proxy", route.connection.name],
									["Leads to", route.target],
									["Upstream", route.forwards],
									["Listens on", route.listens],
									["Certificate", route.certificate],
									["Access", route.access],
									["State", route.state],
									["Private DNS", route.dns],
									["DNS checked", when(route.dnsAt)],
									["Checked", when(route.connection.reading?.checkedAt)],
								])
							}
						>
							<DriverIcon driver={route.connection.driver} />
							<span className="min-w-0">
								<strong className="block">{route.name}</strong>
								<span className="hub-caption block @min-[860px]:hidden">
									{[
										route.upstream,
										route.certificate && `Certificate: ${route.certificate}`,
										route.access,
										route.target,
										!route.wrong && route.dnsLine,
									]
										.filter(Boolean)
										.join(" · ")}
								</span>
								{(route.target || route.dnsLine) && (
									<span className="hub-caption hidden @min-[860px]:block">
										{[route.target, !route.wrong && route.dnsLine]
											.filter(Boolean)
											.join(" · ")}
									</span>
								)}
								{[route.state, route.wrong].map(
									(text) =>
										text && (
											<span
												key={text}
												className="block text-sm text-(--ancharr-warning)"
											>
												{text}
											</span>
										),
								)}
							</span>
						</button>
						{[route.upstream, route.certificate, route.access].map(
							(text, column) => (
								<span
									// biome-ignore lint/suspicious/noArrayIndexKey: three fixed columns
									key={column}
									className="hidden min-w-0 wrap-anywhere @min-[860px]:block"
								>
									{text}
								</span>
							),
						)}
					</div>
				))}
				<SummaryState
					model={model}
					sources={sources}
					manage={manage}
					empty={routes.length ? undefined : "No routes in the last check."}
					unknown="Routes are unknown until a check succeeds."
					connect="Connect NGINX Proxy Manager, Caddy or Traefik to see your routes."
					disconnected="No reverse proxy is connected yet."
				/>
			</div>
		</section>
	);
}

/** What each connected app is for, and the page that shows its readings. Members may open all of them. */
export const appPages: Record<
	Driver,
	{ job: string; page: DesktopPage; open: string }
> = {
	technitium: { job: "Private DNS", page: "network", open: "View network" },
	pihole: { job: "Private DNS", page: "network", open: "View network" },
	adguard: { job: "Private DNS", page: "network", open: "View network" },
	npm: { job: "HTTPS routes", page: "network", open: "View network" },
	caddy: { job: "HTTPS routes", page: "network", open: "View network" },
	traefik: { job: "HTTPS routes", page: "network", open: "View network" },
	tailscale: { job: "Private mesh", page: "network", open: "View network" },
	unifi: { job: "Router", page: "network", open: "View network" },
	opnsense: { job: "Router", page: "network", open: "View network" },
	docker: { job: "Containers", page: "containers", open: "View containers" },
	beszel: { job: "Host metrics", page: "devices", open: "View devices" },
	radarr: { job: "Movies", page: "downloads", open: "View queue" },
	sonarr: { job: "Series", page: "downloads", open: "View queue" },
	lidarr: { job: "Music", page: "downloads", open: "View queue" },
	bazarr: { job: "Subtitles", page: "media", open: "View media" },
	prowlarr: { job: "Indexers", page: "media", open: "View media" },
	overseerr: { job: "Requests", page: "requests", open: "View requests" },
	plex: { job: "Playback", page: "media", open: "View media" },
	tautulli: { job: "Plex activity", page: "media", open: "View media" },
	jellyfin: { job: "Playback", page: "media", open: "View media" },
	"home-assistant": {
		job: "Rooms and scenes",
		page: "smart",
		open: "View smart home",
	},
	sabnzbd: { job: "Download client", page: "downloads", open: "View queue" },
	nzbget: { job: "Download client", page: "downloads", open: "View queue" },
	qbittorrent: {
		job: "Download client",
		page: "downloads",
		open: "View queue",
	},
	synology: { job: "Storage", page: "devices", open: "View devices" },
	ugreen: { job: "Storage", page: "devices", open: "View devices" },
};

/** What waits in an app, only when its last check reported it. */
function waiting({ driver, reading }: Provider): string | undefined {
	const kind = driver === "overseerr" ? "request" : "transfer";
	const count = reading?.ok
		? reading.items.filter((item) => item.kind === kind).length
		: 0;
	if (!count) return undefined;
	// These hand over one page of 50; every other reading keeps 200 items at most.
	const page = [
		"radarr",
		"sonarr",
		"lidarr",
		"qbittorrent",
		"overseerr",
	].includes(driver)
		? 50
		: 200;
	const label =
		kind === "transfer"
			? "in queue"
			: count === 1
				? "pending request"
				: "pending requests";
	return `${count}${count >= page ? "+" : ""} ${label}`;
}

/** Signed-in Services card (offline screens 27 & 41): one row per saved connection. */
export function ConnectedServices({
	model,
	hosts,
	services,
	open,
	manage,
	now,
}: TableProps & { open: (page: DesktopPage) => void }) {
	const providers = model.failed ? [] : model.providers;
	const view = viewOf(providers, { hosts, services });
	const apps = summarizeMediaSources(
		providers,
		Object.keys(appPages) as Driver[],
		now,
	);
	return (
		<section className="hub-queue" aria-labelledby="services-connected">
			<header className="flex items-center justify-between gap-2">
				<h2 id="services-connected" className="hub-heading">
					Connected services
				</h2>
				{apps.length > 0 && (
					<span className="hub-caption">
						{apps.length} {apps.length === 1 ? "item" : "items"}
					</span>
				)}
			</header>
			<div className="hub-list">
				{apps.length > 0 && (
					<div className="queue-line queue-head table-line">
						<span>Service</span>
						<span>Function</span>
						<span>Source</span>
						<span>Status</span>
					</div>
				)}
				{apps.map(({ provider, health }) => {
					const app = appPages[provider.driver];
					const source = deviceOf(view, provider) ?? "Device not known";
					const waitingText = waiting(provider);
					const countsText = appCounts(provider);
					return (
						<div
							className="queue-line table-line min-h-[66px] @min-[860px]:min-h-[72px]"
							data-service-row={provider.id}
							key={provider.id}
						>
							<button
								type="button"
								className="hub-row min-w-0"
								data-service-row-open={provider.id}
								aria-label={`${app.open} for ${provider.name}`}
								onClick={() => open(app.page)}
							>
								<DriverIcon driver={provider.driver} />
								<span className="min-w-0 wrap-anywhere">
									<strong className="block font-medium text-foreground">
										{provider.name}
									</strong>
									<span
										className={
											health.state === "failed"
												? "block text-sm text-(--ancharr-warning) @min-[860px]:hidden"
												: "hub-caption block @min-[860px]:hidden"
										}
									>
										{[
											app.job,
											source,
											waitingText,
											countsText,
											provider.reading?.ok && health.state === "ok"
												? `Checked ${relativeTime(provider.reading.checkedAt)}`
												: !provider.reading?.ok || health.state !== "ok"
													? health.label
													: undefined,
										]
											.filter(Boolean)
											.join(" · ")}
									</span>
									<span
										className={
											health.state === "failed"
												? "hidden text-sm text-(--ancharr-warning) @min-[860px]:block"
												: "hub-caption hidden @min-[860px]:block"
										}
									>
										{[
											waitingText,
											countsText,
											provider.reading?.ok
												? `Checked ${relativeTime(provider.reading.checkedAt)}`
												: health.label,
											provider.reading?.ok && health.state !== "ok"
												? health.label
												: undefined,
										]
											.filter(Boolean)
											.join(" · ")}
									</span>
								</span>
							</button>
							<span className="hidden @min-[860px]:block">{app.job}</span>
							<span className="hidden min-w-0 wrap-anywhere @min-[860px]:block">
								{source}
							</span>
							<button
								type="button"
								className="hub-link @max-[860px]:size-11 @max-[860px]:shrink-0 @max-[860px]:justify-center"
								data-service-action={provider.id}
								aria-label={`${app.open} for ${provider.name}`}
								onClick={() => open(app.page)}
							>
								<span className="@max-[860px]:hidden">{app.open}</span>
								<ChevronRight
									aria-hidden
									className="size-5 @min-[860px]:hidden"
								/>
							</button>
						</div>
					);
				})}
				{!apps.length && (
					<SummaryState
						model={model}
						sources={[]}
						manage={manage}
						unknown=""
						connect="Connect an app to see it here."
						disconnected="No app is connected yet."
					/>
				)}
			</div>
		</section>
	);
}

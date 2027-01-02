import { type Provider, scheduleLabels } from "#/lib/adapters/providers";
import {
	acceptsNasReadings,
	isNasRole,
	matchDeviceProviders,
	matchNasProviders,
} from "#/lib/match-providers";
import { relativeTime } from "./briefing";
import { connectionHealth } from "./connection-health";
import { DriverIcon } from "./connections";
import {
	containerCap,
	containerInventory,
	type ServiceSuggestion,
} from "./container-inventory-model";
import { deriveDeviceDetailModel } from "./device-detail";

import type { HubHost, HubService } from "./hub-data";
import {
	CheckedLine,
	type MediaConnectionsModel,
	SummaryState,
} from "./hub-media";
import { connectionHash } from "./hub-navigation";
import { Details } from "./hub-panels";
import { summarizeMediaSources } from "./media-model";
import { appPages, privateRoutes } from "./network-tables";

interface CardProps {
	model: MediaConnectionsModel;
	manage?: () => void;
	now?: number;
}

const networkDrivers = [
	"technitium",
	"pihole",
	"adguard",
	"npm",
	"caddy",
	"traefik",
	"tailscale",
	"unifi",
	"opnsense",
] as const;

/** The device the network and device cards are about: the first one with storage. */
const mainNas = (
	hosts: readonly HubHost[],
	providers: Provider[],
): HubHost | undefined =>
	hosts.find((host) => host.drives?.length || host.volumes?.length) ??
	hosts.find((host) => matchNasProviders(host, providers).length > 0) ??
	hosts.find((host) => isNasRole(host.role));

/** "6 records", from a check that worked. A reading keeps 200 items at most. */
function heldBy({ driver, reading }: Provider): string | undefined {
	if (!reading?.ok) return undefined;
	const [kind, one] =
		driver === "tailscale"
			? ["device", "device"]
			: driver === "npm" || driver === "caddy" || driver === "traefik"
				? ["route", "route"]
				: ["dns", "record"];
	const count = reading.items.filter(
		(item) =>
			item.kind === kind &&
			!item.id.startsWith("zone:") &&
			item.labels?.exception !== "true",
	).length;
	// A zone whose records could not be read, or a truncated proxy list, may hold more.
	const unread = reading.items.some(
		({ id, labels }) => id.startsWith("zone:") && labels?.records !== "read",
	);
	const truncated =
		reading.items.length >= containerCap ||
		reading.items.some((item) => item.labels?.truncated === "true");
	if (!count && (unread || truncated)) return undefined;
	return `${count}${unread || truncated ? "+" : ""} ${one}${count === 1 ? "" : "s"}`;
}

/** Name servers, proxies and the private mesh (offline screens 1 & 25), from saved readings. */
export function NetworkAdapters({
	model,
	title,
	link,
	manage,
	now,
	showSchedule = false,
}: CardProps & {
	title: string;
	link?: { label: string; open: () => void };
	showSchedule?: boolean;
}) {
	const sources = summarizeMediaSources(
		model.failed ? [] : model.providers,
		networkDrivers,
		now,
	);
	return (
		<section className="hub-card" aria-labelledby="network-adapters">
			<header className="flex items-center justify-between gap-2">
				<h2 id="network-adapters" className="hub-heading">
					{title}
				</h2>
				{link && (
					<button type="button" className="hub-link" onClick={link.open}>
						{link.label}
					</button>
				)}
			</header>
			{sources.length > 0 && (
				<ul>
					{sources.map(({ provider, health }) => (
						<li
							key={provider.id}
							className="hub-row border-b py-3 last:border-b-0"
						>
							<DriverIcon driver={provider.driver} />
							<span className="min-w-0 flex-1">
								{manage ? (
									<a
										className="hub-link"
										href={`#${connectionHash(provider.id)}`}
									>
										{provider.name}
									</a>
								) : (
									<strong className="block">{provider.name}</strong>
								)}
								<span className="hub-caption block">
									{[appPages[provider.driver].job, heldBy(provider)]
										.filter(Boolean)
										.join(" · ")}
								</span>
								<span
									className={
										health.state === "failed"
											? "block text-sm text-(--ancharr-warning)"
											: "hub-caption block"
									}
								>
									{health.state === "ok" && provider.reading
										? `Checked ${relativeTime(provider.reading.checkedAt, now)}`
										: health.label}
									{showSchedule && (
										<span
											className="hub-caption block"
											data-connection-schedule
										>
											{provider.schedule
												? `Connection checks · ${scheduleLabels[provider.schedule.intervalMinutes]}`
												: "Automatic connection checks off"}
										</span>
									)}
								</span>
							</span>
						</li>
					))}
				</ul>
			)}
			{!sources.length && (
				<SummaryState
					model={model}
					sources={[]}
					manage={manage}
					unknown=""
					connect="Connect your DNS server, proxy or Tailscale to see them here."
					disconnected="No DNS server, proxy or Tailscale is connected yet."
				/>
			)}
		</section>
	);
}

/** The way to the main NAS, step by step (offline screens 25 & 39). Says only what was reported. */
export function NasRoute({
	model,
	hosts,
	services,
	select,
	manage,
	now,
}: CardProps & {
	hosts: readonly HubHost[];
	services: readonly HubService[];
	select: (host: HubHost) => void;
}) {
	const nas = mainNas(hosts, model.providers);
	if (!nas) return null;
	const providers = model.failed ? [] : model.providers;
	const ips = [nas.ip, ...(nas.aliasIps ?? [])];
	// A route to an app on the NAS is not the way to the NAS itself.
	const route = privateRoutes(providers, { hosts, services }).find(
		({ ends, target, state }) =>
			!state && target === nas.name && ends.some(({ ip }) => ips.includes(ip)),
	);
	const sources = summarizeMediaSources(
		providers,
		["npm", "caddy", "traefik"],
		now,
	);
	const names = summarizeMediaSources(
		providers,
		["technitium", "pihole", "adguard"],
		now,
	);
	const used = [
		...sources.filter(({ provider }) => provider.id === route?.connection.id),
		...names,
	];
	return (
		<section className="hub-card" aria-labelledby="nas-route">
			<h2 id="nas-route" className="hub-heading">
				Route to {nas.name}
			</h2>
			{route ? (
				<>
					<CheckedLine sources={used} />
					<ol>
						<li className="border-b py-3">
							<strong className="block font-medium wrap-anywhere">
								{route.name}
							</strong>
							<span
								className={
									route.wrong
										? "block text-sm text-(--ancharr-warning)"
										: "hub-caption block"
								}
							>
								{route.wrong ??
									route.dnsLine ??
									route.dns ??
									(names.length
										? "DNS is unknown until a check succeeds"
										: "No DNS server is connected")}
							</span>
						</li>
						<li className="border-b py-3">
							<strong className="block font-medium wrap-anywhere">
								{route.connection.name}
							</strong>
							<span className="hub-caption block">
								{[
									route.proxyIp,
									route.certificate === "Not reported"
										? "HTTPS not reported"
										: route.certificate,
								]
									.filter(Boolean)
									.join(" · ")}
							</span>
						</li>
						<li className="pt-3">
							<strong className="block font-medium wrap-anywhere">
								{route.upstream}
							</strong>
							<button
								type="button"
								className="hub-link"
								onClick={() => select(nas)}
							>
								View {nas.name}
							</button>
						</li>
					</ol>
				</>
			) : null}
			<SummaryState
				model={model}
				sources={route ? used : sources}
				manage={manage}
				empty={route ? undefined : `No route to ${nas.name} in the last check.`}
				unknown="The route is unknown until a check succeeds."
				connect="Connect NGINX Proxy Manager, Caddy or Traefik to see the route."
				disconnected="No reverse proxy is connected yet."
			/>
		</section>
	);
}

/** Address, containers and last check of the main NAS (offline screen 38). */
export function NasSummary({
	model,
	inventory,
	select,
	now = Date.now(),
}: CardProps & {
	inventory: Parameters<typeof deriveDeviceDetailModel>[0]["inventory"];
	select: (host: HubHost) => void;
}) {
	const nas = mainNas(inventory.hosts ?? [], model.providers);
	if (!nas) return null;
	const providers = model.failed ? [] : model.providers;
	const { access, connector } = deriveDeviceDetailModel({
		host: nas,
		inventory,
		providers,
		sample: false,
		now,
	});
	const sources = matchDeviceProviders(
		nas,
		providers,
		acceptsNasReadings(nas.role)
			? ["synology", "ugreen", "docker"]
			: ["docker"],
	).map((provider) => ({
		provider,
		health: connectionHealth(provider, now),
	}));
	const docker = sources.find(
		({ provider }) => provider.driver === "docker" && provider.reading?.ok,
	)?.provider;
	const containers = docker?.reading?.items.filter(
		(item) => item.kind === "container",
	).length;
	const dockerLine =
		containers !== undefined
			? `${containers}${containers >= containerCap ? "+" : ""} ${containers === 1 ? "container" : "containers"}`
			: connector?.kind === "docker"
				? connector.subtitle
				: undefined;
	return (
		<section className="hub-card" aria-labelledby="nas-summary">
			<header className="flex items-center justify-between gap-2">
				<h2 id="nas-summary" className="hub-heading">
					{nas.name} details
				</h2>
				<button type="button" className="hub-link" onClick={() => select(nas)}>
					View device
				</button>
			</header>
			<Details
				fields={[
					[
						"Management address",
						access && (
							<>
								{access.title}{" "}
								<a className="hub-link" href="#network">
									View network
								</a>
							</>
						),
					],
					["Local address", nas.ip],
					[
						"Docker",
						dockerLine && (
							<a className="hub-link" href="#containers">
								{dockerLine}
							</a>
						),
					],
					...sources.map(({ provider, health }): [string, string] => [
						`${provider.name} check`,
						health.state === "ok" && provider.reading
							? relativeTime(provider.reading.checkedAt)
							: health.label,
					]),
				]}
			/>
			{!sources.length && (
				<p className="hub-caption">
					{model.failed
						? model.notice || "Saved readings are unavailable."
						: model.busy
							? "Loading saved connections…"
							: "No connection reports this device yet."}
				</p>
			)}
		</section>
	);
}

/** Enough to act on without repeating the Containers page. */
const listed = 8;

/** Running containers no recorded service has the name of (offline screen 27), per Docker host. */
export function AvailableContainers({
	model,
	services,
	onLink,
	onContainers,
	now = Date.now(),
}: CardProps & {
	services: HubService[];
	onLink?: (suggestion: ServiceSuggestion) => void;
	onContainers: () => void;
}) {
	if (model.failed) return null;
	const { rows } = containerInventory(model.providers, services, now);
	return summarizeMediaSources(model.providers, ["docker"], now).map(
		({ provider, health }) => {
			const free = rows.filter(
				(row) =>
					row.providerId === provider.id &&
					row.state === "running" &&
					!row.candidates.length,
			);
			const id = `available-${provider.id}`;
			return (
				<section className="hub-card" aria-labelledby={id} key={provider.id}>
					<header className="flex items-center justify-between gap-2">
						<div>
							<h2 id={id} className="hub-heading">
								Available on {provider.name}
							</h2>
							<CheckedLine sources={[{ provider, health }]} />
						</div>
						<button type="button" className="hub-link" onClick={onContainers}>
							View containers
						</button>
					</header>
					<ul>
						{free.slice(0, listed).map((row) => {
							const { suggestion } = row;
							return (
								<li
									key={row.key}
									className="hub-row justify-between border-b py-3 last:border-b-0"
								>
									<span className="min-w-0">
										<strong className="block">{row.name}</strong>
										<span className="hub-caption block">
											Running · Not linked yet
										</span>
									</span>
									{onLink && suggestion && (
										<button
											type="button"
											className="hub-link shrink-0"
											aria-label={`Add ${row.name} as a service`}
											onClick={() => onLink(suggestion)}
										>
											Add service
										</button>
									)}
								</li>
							);
						})}
					</ul>
					{free.length > listed && (
						<p className="hub-caption">
							And {free.length - listed} more on the Containers page.
						</p>
					)}
					<SummaryState
						model={model}
						sources={[{ provider, health }]}
						empty={
							free.length
								? undefined
								: "No running container is left to link in the last check."
						}
						unknown="Containers are unknown until a check succeeds."
						connect=""
						disconnected=""
					/>
				</section>
			);
		},
	);
}

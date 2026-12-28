import { ArrowRight, Globe, Network, Search, Server, X } from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import type { HubHost, HubService } from "./hub-data";
import type { Fields, Inspect } from "./hub-panels";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type Inventory = KnowledgeArchive["inventory"];
type InventoryLink = NonNullable<Inventory["links"]>[number];
type LinkEndpoint = {
	id: string;
	name: string;
	detail: string;
	resolved: boolean;
};
type OverviewCard = {
	id: "network" | "gateway" | "dns";
	title: string;
	summary: string;
	fields: Fields;
};

function hasValues(fields: Fields) {
	return fields.some(([, value]) => value);
}

/** Derive only recorded inventory relationships and filter them without network access. */
export function topologyModel(inventory: Inventory, query = "") {
	const hosts = inventory.hosts ?? [];
	const services = inventory.services ?? [];
	const links = inventory.links ?? [];
	const hostById = new Map(hosts.map((host) => [host.id, host]));
	const serviceById = new Map(services.map((service) => [service.id, service]));
	const servicesByHost = new Map<string, HubService[]>();
	for (const service of services) {
		if (!service.host || !hostById.has(service.host)) continue;
		const group = servicesByHost.get(service.host);
		if (group) group.push(service);
		else servicesByHost.set(service.host, [service]);
	}

	const term = query.trim().toLowerCase();
	const matches = (...values: (string | number | undefined)[]) =>
		!term || values.filter(Boolean).join(" ").toLowerCase().includes(term);
	const serviceMatches = (service: HubService) =>
		matches(
			service.id,
			service.name,
			service.category,
			service.host,
			service.container,
			service.ip,
			service.port,
			service.domain,
			service.url,
			service.desc,
		);
	const endpoint = (id: string): LinkEndpoint => {
		const host = hostById.get(id);
		if (host)
			return {
				id,
				name: host.name,
				detail: `Device · ${host.ip}`,
				resolved: true,
			};
		const service = serviceById.get(id);
		if (service)
			return {
				id,
				name: service.name,
				detail: `Service · ${service.ip}:${service.port}`,
				resolved: true,
			};
		return {
			id,
			name: `Unresolved: ${id}`,
			detail: "No matching device or service record",
			resolved: false,
		};
	};
	const linkModels = links.map((link: InventoryLink) => {
		const from = endpoint(link.from);
		const to = endpoint(link.to);
		return {
			link,
			from,
			to,
			unresolved: !from.resolved || !to.resolved,
		};
	});

	const overview: OverviewCard[] = [
		{
			id: "network",
			title: "Network",
			summary:
				[inventory.domain, inventory.network?.subnet]
					.filter(Boolean)
					.join(" · ") || "Not recorded",
			fields: [
				["Domain", inventory.domain],
				["Subnet", inventory.network?.subnet],
			],
		},
		{
			id: "gateway",
			title: "Gateway",
			summary:
				[inventory.network?.gateway?.device, inventory.network?.gateway?.ip]
					.filter(Boolean)
					.join(" · ") || "Not recorded",
			fields: [
				["Device", inventory.network?.gateway?.device],
				["IP address", inventory.network?.gateway?.ip],
				["DHCP range", inventory.network?.gateway?.dhcpPool],
				[
					"Port forwards",
					inventory.network?.gateway?.portForwards
						?.map(
							(forward) =>
								`${forward.external} → ${forward.target} · ${forward.service}`,
						)
						.join("\n"),
				],
			],
		},
		{
			id: "dns",
			title: "DNS",
			summary:
				[inventory.network?.dns?.provider, inventory.network?.dns?.primary]
					.filter(Boolean)
					.join(" · ") || "Not recorded",
			fields: [
				["Provider", inventory.network?.dns?.provider],
				["Primary", inventory.network?.dns?.primary],
				["Secondary", inventory.network?.dns?.secondary],
				["Wildcard target", inventory.network?.dns?.wildcardTarget],
				["Certificate", inventory.network?.dns?.sslCert],
			],
		},
	];
	const visibleOverview = overview.filter(
		(card) =>
			matches(card.title, card.summary) ||
			(!!term && card.fields.some(([label, value]) => matches(label, value))),
	);
	const visibleHosts = hosts.flatMap((host) => {
		const assigned = servicesByHost.get(host.id) ?? [];
		if (
			matches(
				host.id,
				host.name,
				host.role,
				host.ip,
				host.os,
				...(host.aliasIps ?? []),
			)
		) {
			return [{ host, services: assigned }];
		}
		const matchingServices = assigned.filter(serviceMatches);
		return matchingServices.length
			? [{ host, services: matchingServices }]
			: [];
	});
	const unassigned = services.filter(
		(service) =>
			(!service.host || !hostById.has(service.host)) && serviceMatches(service),
	);
	const visibleLinks = linkModels.filter(
		({ link, from, to }) =>
			matches(link.label, link.type, link.from, link.to, from.name, to.name) ||
			(from.resolved && to.resolved && matches(from.detail, to.detail)),
	);
	const resultCount =
		visibleOverview.length +
		visibleHosts.length +
		visibleHosts.reduce((count, group) => count + group.services.length, 0) +
		unassigned.length +
		visibleLinks.length;
	const unresolvedCount =
		linkModels.filter((link) => link.unresolved).length +
		services.filter((service) => service.host && !hostById.has(service.host))
			.length;

	return {
		hosts: visibleHosts,
		links: visibleLinks,
		overview: visibleOverview,
		unassigned,
		resultCount,
		unresolvedCount,
		hasRecords:
			hosts.length > 0 ||
			services.length > 0 ||
			links.length > 0 ||
			overview.some((card) => hasValues(card.fields)),
	};
}

function ServiceRow({
	service,
	select,
	detail,
}: {
	service: HubService;
	select: (service: HubService) => void;
	detail?: string;
}) {
	return (
		<button
			type="button"
			className="topology-service"
			aria-label={`Inspect service ${service.name}`}
			onClick={() => select(service)}
		>
			<span className="min-w-0 grow">
				<strong className="block">{service.name}</strong>
				<span className="hub-caption block">
					{detail ??
						[
							service.category,
							service.domain ?? `${service.ip}:${service.port}`,
						]
							.filter(Boolean)
							.join(" · ")}
				</span>
			</span>
			<ArrowRight aria-hidden className="size-4 shrink-0" />
		</button>
	);
}

/** Searchable, inventory-only network relationships for screens 25 and 39. */
export function NetworkTopology({
	inventory,
	inspect,
	selectDevice,
	selectService,
	loading = false,
	error = false,
}: {
	inventory: Inventory;
	inspect: Inspect;
	selectDevice: (host: HubHost) => void;
	selectService: (service: HubService) => void;
	loading?: boolean;
	error?: boolean;
}) {
	const [query, setQuery] = useState("");
	const titleId = useId();
	const filterId = useId();
	const model = useMemo(
		() => topologyModel(inventory, query),
		[inventory, query],
	);

	if (loading) {
		return (
			<section className="hub-card" aria-busy="true" aria-labelledby={titleId}>
				<h2 id={titleId} className="hub-heading">
					Inventory topology
				</h2>
				<output className="hub-caption mt-3 block">
					Loading recorded network relationships…
				</output>
			</section>
		);
	}
	if (error) {
		return (
			<section className="hub-card" aria-labelledby={titleId}>
				<h2 id={titleId} className="hub-heading">
					Inventory topology
				</h2>
				<p role="alert" className="hub-caption mt-3">
					Topology is unavailable. Reload the knowledge base to try again.
				</p>
			</section>
		);
	}

	return (
		<section className="hub-card topology-panel" aria-labelledby={titleId}>
			<header className="topology-header">
				<div>
					<h2 id={titleId} className="hub-heading">
						Inventory topology
					</h2>
					<p className="hub-caption mt-1">
						Recorded relationships only · No live connectivity checks
					</p>
				</div>
				{model.unresolvedCount > 0 && (
					<span className="hub-status warn">
						{model.unresolvedCount} unresolved
					</span>
				)}
			</header>
			{model.hasRecords ? (
				<>
					<div className="topology-toolbar">
						<div className="topology-search">
							<label className="sr-only" htmlFor={filterId}>
								Filter network topology
							</label>
							<Search aria-hidden className="size-4" />
							<Input
								id={filterId}
								type="search"
								value={query}
								onChange={(event) => setQuery(event.target.value)}
								placeholder="Filter devices, services, addresses or links"
								className="h-11 px-10"
							/>
							{query && (
								<Button
									type="button"
									variant="ghost"
									size="icon"
									className="topology-clear"
									aria-label="Clear topology filter"
									onClick={() => setQuery("")}
								>
									<X aria-hidden />
								</Button>
							)}
						</div>
						<p className="hub-caption" aria-live="polite">
							{model.resultCount}{" "}
							{model.resultCount === 1 ? "record" : "records"}
							{query ? " in this view" : ""}
						</p>
					</div>
					{model.resultCount === 0 ? (
						<div className="topology-empty">
							<p>No topology records match this filter.</p>
							<Button variant="outline" onClick={() => setQuery("")}>
								Clear filter
							</Button>
						</div>
					) : (
						<>
							{model.overview.length > 0 && (
								<div className="topology-overview">
									{model.overview.map((card) => {
										const Icon =
											card.id === "dns"
												? Globe
												: card.id === "gateway"
													? Server
													: Network;
										const content = (
											<>
												<span className="hub-icon text-primary">
													<Icon aria-hidden />
												</span>
												<span className="min-w-0">
													<strong className="block">{card.title}</strong>
													<span className="hub-caption block">
														{card.summary}
													</span>
												</span>
											</>
										);
										return hasValues(card.fields) ? (
											<button
												type="button"
												key={card.id}
												className="topology-card"
												aria-label={`Inspect ${card.title.toLowerCase()} record`}
												onClick={() => inspect(card.title, card.fields)}
											>
												{content}
											</button>
										) : (
											<div className="topology-card" key={card.id}>
												{content}
											</div>
										);
									})}
								</div>
							)}
							{(model.hosts.length > 0 ||
								model.unassigned.length > 0 ||
								model.links.length > 0) && (
								<div className="topology-content">
									<div className="topology-hosts">
										{model.hosts.map(({ host, services }) => (
											<article className="topology-host" key={host.id}>
												<button
													type="button"
													className="hub-row topology-node"
													aria-label={`Inspect device ${host.name}`}
													onClick={() => selectDevice(host)}
												>
													<span className="hub-icon text-primary">
														<Server aria-hidden />
													</span>
													<span className="min-w-0 grow">
														<strong className="block">{host.name}</strong>
														<span className="hub-caption block">
															{host.ip} · {host.role}
														</span>
														{host.aliasIps && host.aliasIps.length > 0 && (
															<span className="topology-aliases">
																Aliases · {host.aliasIps.join(" · ")}
															</span>
														)}
													</span>
												</button>
												{services.length > 0 ? (
													<ul
														className="topology-services"
														aria-label={`Services assigned to ${host.name}`}
													>
														{services.map((service) => (
															<li key={service.id}>
																<ServiceRow
																	service={service}
																	select={selectService}
																/>
															</li>
														))}
													</ul>
												) : (
													<p className="hub-caption topology-no-services">
														{query
															? "No matching assigned services."
															: "No services recorded here."}
													</p>
												)}
											</article>
										))}
										{model.unassigned.length > 0 && (
											<article className="topology-host">
												<div className="topology-unassigned">
													<h3>Unassigned services</h3>
													<p className="hub-caption">
														No resolved host assignment in the inventory.
													</p>
												</div>
												<ul className="topology-services">
													{model.unassigned.map((service) => (
														<li key={service.id}>
															<ServiceRow
																service={service}
																select={selectService}
																detail={
																	service.host
																		? `Unresolved host: ${service.host}`
																		: "No host assigned"
																}
															/>
														</li>
													))}
												</ul>
											</article>
										)}
									</div>
									<aside
										className="topology-links"
										aria-label="Documented links"
									>
										<h3>Documented links</h3>
										{model.links.length > 0 ? (
											<ul>
												{model.links.map(
													({ link, from, to, unresolved }, index) => (
														<li
															// biome-ignore lint/suspicious/noArrayIndexKey: identical documented links may repeat; the position keeps keys unique and the list is never reordered
															key={`${link.from}:${link.to}:${link.label}:${index}`}
														>
															<button
																type="button"
																className="topology-link"
																aria-label={`Inspect link ${link.label}, ${from.name} to ${to.name}`}
																onClick={() =>
																	inspect(link.label, [
																		["From", `${from.name} · ${from.detail}`],
																		["To", `${to.name} · ${to.detail}`],
																		["Type", link.type],
																		[
																			"Resolution",
																			unresolved
																				? "At least one endpoint is missing from the inventory"
																				: "Both endpoints are recorded",
																		],
																	])
																}
															>
																<span className="topology-link-heading">
																	<strong>{link.label}</strong>
																	{unresolved && (
																		<span className="hub-status warn">
																			Unresolved
																		</span>
																	)}
																</span>
																<span className="topology-endpoints">
																	<span>{from.name}</span>
																	<ArrowRight
																		aria-hidden
																		className="size-4 shrink-0"
																	/>
																	<span>{to.name}</span>
																</span>
																{link.type && (
																	<span className="hub-caption">
																		{link.type}
																	</span>
																)}
															</button>
														</li>
													),
												)}
											</ul>
										) : (
											<p className="hub-caption">
												No documented links in this view.
											</p>
										)}
									</aside>
								</div>
							)}
						</>
					)}
				</>
			) : (
				<div className="topology-empty">
					<p>No network, device, service or link records are available.</p>
					<p className="hub-caption">
						Add a device or import a knowledge base to build the topology.
					</p>
				</div>
			)}
		</section>
	);
}

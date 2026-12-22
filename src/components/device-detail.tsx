import {
	Activity,
	AlertCircle,
	ArrowLeft,
	Box,
	ChevronRight,
	HardDrive,
	Lock,
	Plus,
	Server,
	X,
} from "lucide-react";
import type { Provider } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { type HubHost, type HubService, needsAttention } from "./hub-data";
import { Details, type Fields, type Inspect } from "./hub-panels";
import {
	freshnessText,
	groupNasItems,
	NasReadings,
	nasFreshness,
	needsAttention as nasItemNeedsAttention,
} from "./nas-readings";
import { tagNasHostEligible } from "./tailscale-tagging-plan";
import { Button } from "./ui/button";

type Inventory = KnowledgeArchive["inventory"];
type Fact = KnowledgeArchive["facts"][number];

const UNAVAILABLE_VITALS = [
	["CPU", "Unavailable"],
	["Memory", "Unavailable"],
	["Temperature", "Unavailable"],
	["I/O", "Unavailable"],
] as const;

const WARNING_TEXT =
	/degraded|removed|failed|offline|fault|critical|unhealthy|^\s*warning\s*$/i;

export type DeviceDetailSource =
	| "devices"
	| "overview"
	| "network"
	| "onboarding";

export interface DeviceDetailReturn {
	page: "devices" | "overview" | "network";
	label: string;
	ariaLabel: string;
}

const VALID_SOURCES = new Set<DeviceDetailSource>([
	"devices",
	"overview",
	"network",
	"onboarding",
]);

/** Parse `#devices` and `#devices/<encoded-id>[?from=<source>]` without throwing on malformed hashes. */
export function parseDevicesHash(hash: string): {
	isDevices: boolean;
	deviceId?: string;
	from?: DeviceDetailSource;
} {
	const raw = hash.startsWith("#") ? hash.slice(1) : hash;
	if (raw === "devices" || raw === "devices/") return { isDevices: true };
	if (!raw.startsWith("devices/")) return { isDevices: false };
	const rest = raw.slice("devices/".length);
	const queryIndex = rest.indexOf("?");
	const segment = queryIndex === -1 ? rest : rest.slice(0, queryIndex);
	if (!segment) return { isDevices: true };
	const rawFrom =
		queryIndex === -1
			? null
			: new URLSearchParams(rest.slice(queryIndex + 1)).get("from");
	const from: DeviceDetailSource =
		rawFrom && VALID_SOURCES.has(rawFrom as DeviceDetailSource)
			? (rawFrom as DeviceDetailSource)
			: "devices";
	try {
		return { isDevices: true, deviceId: decodeURIComponent(segment), from };
	} catch {
		return { isDevices: true, deviceId: segment, from };
	}
}

/** Stable hash route for a device detail surface, preserving source-aware return navigation. */
export function deviceDetailHash(
	hostId: string,
	from: DeviceDetailSource = "devices",
): string {
	const encoded = encodeURIComponent(hostId);
	return from === "devices"
		? `devices/${encoded}`
		: `devices/${encoded}?from=${from}`;
}

/**
 * Resolve Back/Close return destination by entry source and mockup variant:
 * - From Devices list (or direct URL): return to `#devices`.
 * - From Network topology: return to `#network`.
 * - From Overview or wizard completion: Screen 15 (UGREEN) returns to Overview (`14`),
 *   while Screens 16 (Synology) and 17 (Direct access) return to Home lab (`01`, `#overview`).
 */
export function resolveDeviceReturn(
	from: DeviceDetailSource = "devices",
	variant?: DeviceDetailModel["variant"],
): DeviceDetailReturn {
	if (from === "network")
		return { page: "network", label: "Network", ariaLabel: "Back to network" };
	if (from === "overview")
		return {
			page: "overview",
			label: "Overview",
			ariaLabel: "Back to overview",
		};
	if (from === "onboarding") {
		if (variant === "synology" || variant === "direct")
			return {
				page: "overview",
				label: "Home lab",
				ariaLabel: "Back to home lab",
			};
		return {
			page: "overview",
			label: "Overview",
			ariaLabel: "Back to overview",
		};
	}
	return { page: "devices", label: "Devices", ariaLabel: "Back to devices" };
}

function parseUrl(raw?: string): URL | null {
	if (!raw) return null;
	try {
		return new URL(raw);
	} catch {
		return null;
	}
}

function isIpLiteral(hostname: string, host: HubHost): boolean {
	const lower = hostname.toLowerCase();
	return (
		lower === host.ip.toLowerCase() ||
		(host.aliasIps ?? []).some((ip) => ip.toLowerCase() === lower) ||
		/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower) ||
		lower.includes(":")
	);
}

function hostIps(host: HubHost): Set<string> {
	return new Set(
		[host.ip, ...(host.aliasIps ?? [])]
			.map((ip) => ip.trim().toLowerCase())
			.filter(Boolean),
	);
}

/** Match already-loaded NAS providers strictly by exact host or alias IP; never makes network calls. */
function matchNasProviders(
	host: HubHost,
	providers: Provider[],
	sample: boolean,
): Provider[] {
	if (sample) return [];
	const ips = hostIps(host);
	return providers.filter((provider) => {
		if (provider.driver !== "synology" && provider.driver !== "ugreen")
			return false;
		const parsed = parseUrl(provider.baseUrl);
		return parsed ? ips.has(parsed.hostname.toLowerCase()) : false;
	});
}

function formatHardware(hardware?: Record<string, unknown>): Fields {
	if (!hardware) return [];
	return Object.entries(hardware).flatMap(([key, value]) => {
		if (value === null || value === undefined) return [];
		const text =
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
				? String(value)
				: JSON.stringify(value);
		return text ? [[key, text] as [string, string]] : [];
	});
}

export interface DeviceDetailModel {
	variant: "ugreen" | "synology" | "direct";
	planned: boolean;
	hasWarning: boolean;
	statusLabel: string;
	access: {
		kind: "route" | "direct";
		title: string;
		subtitle: string;
	};
	connector: {
		kind: "synology" | "docker";
		title: string;
		subtitle: string;
		warning: boolean;
	};
	health: {
		title: string;
		subtitle: string;
		warning: boolean;
	};
	services: HubService[];
	links: NonNullable<Inventory["links"]>;
	matchedNasProviders: Provider[];
	okNasProviders: Provider[];
	failedNasProviders: Provider[];
	uncheckedNasProviders: Provider[];
	collectorWarnings: string[];
}

/** Pure derivation from authorized KB snapshot and already-loaded saved provider readings. */
export function deriveDeviceDetailModel({
	host,
	inventory,
	facts = [],
	providers = [],
	sample,
	now = Date.now(),
}: {
	host: HubHost;
	inventory: Inventory;
	facts?: Fact[];
	providers?: Provider[];
	sample: boolean;
	now?: number;
}): DeviceDetailModel {
	const planned = host.status === "planned";
	const services = (inventory.services ?? []).filter((s) => s.host === host.id);
	const containers = services.filter((s) => s.container);
	const links = (inventory.links ?? []).filter(
		(link) => link.from === host.id || link.to === host.id,
	);
	const matchedNasProviders = matchNasProviders(host, providers, sample);
	const okNasProviders = matchedNasProviders.filter((p) => p.reading?.ok);
	const failedNasProviders = matchedNasProviders.filter(
		(p) => p.reading && !p.reading.ok,
	);
	const uncheckedNasProviders = matchedNasProviders.filter((p) => !p.reading);

	const collectorWarnings: string[] = [];
	let latestFreshSummary: string | undefined;
	for (const provider of failedNasProviders) {
		collectorWarnings.push(
			`${provider.name}: last check failed${provider.reading?.detail ? ` (${provider.reading.detail})` : ""}`,
		);
	}
	for (const provider of okNasProviders) {
		const items = provider.reading?.items ?? [];
		const freshness = nasFreshness(items, now);
		const text = freshnessText(freshness);
		if (freshness.state !== "fresh") {
			collectorWarnings.push(`${provider.name}: ${text}`);
		} else if (!latestFreshSummary) {
			latestFreshSummary = text;
		}
		const { disks, storage, collectors } = groupNasItems(items);
		for (const item of [...disks, ...storage]) {
			if (nasItemNeedsAttention(item.status)) {
				collectorWarnings.push(`${provider.name}: ${item.name} ${item.status}`);
			}
		}
		for (const collector of collectors) {
			collectorWarnings.push(
				`${provider.name}: ${collector.name} (${collector.status})`,
			);
		}
	}

	const isSynology =
		matchedNasProviders.some((p) => p.driver === "synology") ||
		/\bsynology\b|\bdsm\b/i.test(`${host.os ?? ""} ${host.role}`);

	// Resolve private route vs LAN-only direct access strictly from KB snapshot data.
	const adminUrl = parseUrl(host.url);
	const routeFact = facts.find(
		(f) => f.hostId === host.id && f.tags?.includes("private-route"),
	);
	const dnsProvider = inventory.network?.dns?.provider || "Private DNS";
	let access: DeviceDetailModel["access"];
	if (adminUrl && !isIpLiteral(adminUrl.hostname, host)) {
		access = {
			kind: "route",
			title: adminUrl.hostname,
			subtitle: `Private route · ${dnsProvider}`,
		};
	} else if (routeFact) {
		const routeName = routeFact.title.replace(/^Private route\s+/i, "").trim();
		access = {
			kind: "route",
			title: routeName || routeFact.title,
			subtitle: `Private route · ${dnsProvider}`,
		};
	} else if (adminUrl) {
		const proto =
			adminUrl.protocol === "https:" ? "Direct HTTPS" : "Direct HTTP";
		const port =
			adminUrl.port || (adminUrl.protocol === "https:" ? "443" : "80");
		access = {
			kind: "direct",
			title: proto,
			subtitle: `LAN only · Port ${port}`,
		};
	} else {
		access = {
			kind: "direct",
			title: "Direct LAN",
			subtitle: `LAN only · ${host.ip}`,
		};
	}

	const variant: DeviceDetailModel["variant"] = isSynology
		? "synology"
		: access.kind === "direct"
			? "direct"
			: "ugreen";

	// Connector row (Screen 16 Synology connector vs Screens 15 & 17 Docker Engine).
	let connector: DeviceDetailModel["connector"];
	if (isSynology) {
		const synoFailed = failedNasProviders.some((p) => p.driver === "synology");
		const synoOk = okNasProviders.find((p) => p.driver === "synology");
		const synoUnchecked = uncheckedNasProviders.some(
			(p) => p.driver === "synology",
		);
		const synoFresh = synoOk
			? nasFreshness(synoOk.reading?.items ?? [], now)
			: undefined;
		connector = {
			kind: "synology",
			title: "Synology connector",
			subtitle: sample
				? "Sample · No live connection"
				: synoFailed
					? "Last check failed · Storage export unavailable"
					: synoOk && synoFresh
						? `Read-only export · ${freshnessText(synoFresh)}`
						: synoUnchecked
							? "Saved connection · Not checked yet"
							: "Not paired in Connections",
			warning: synoFailed || Boolean(synoFresh && synoFresh.state !== "fresh"),
		};
	} else {
		connector = {
			kind: "docker",
			title: "Docker Engine",
			subtitle: planned
				? "Planned · No containers recorded"
				: containers.length > 0
					? `${containers.length} recorded ${containers.length === 1 ? "container" : "containers"}`
					: services.length > 0
						? `${services.length} recorded ${services.length === 1 ? "service" : "services"}`
						: "No recorded containers",
			warning: false,
		};
	}

	const kbWarning = needsAttention(host);
	const hasWarning = kbWarning || collectorWarnings.length > 0;
	const statusLabel = hasWarning
		? "Check storage"
		: planned
			? "Planned"
			: (host.status ?? "Recorded");

	const health: DeviceDetailModel["health"] = {
		title: "Health and storage",
		subtitle: hasWarning
			? (collectorWarnings[0] ??
				host.statusNote ??
				"Storage warning recorded in inventory")
			: latestFreshSummary
				? `Saved export · ${latestFreshSummary}`
				: planned
					? "Planned · Monitoring not active"
					: "Inventory only · No live health check",
		warning: hasWarning,
	};

	return {
		variant,
		planned,
		hasWarning,
		statusLabel,
		access,
		connector,
		health,
		services,
		links,
		matchedNasProviders,
		okNasProviders,
		failedNasProviders,
		uncheckedNasProviders,
		collectorWarnings,
	};
}

/** Dedicated read-only device detail surface covering Figma screens 15, 16 and 17. */
export function DeviceDetail({
	host,
	requestedId,
	from = "devices",
	inventory,
	facts = [],
	providers = [],
	sample,
	isAdmin,
	inspect,
	onBack,
	onNetwork,
	onContainers,
	onNotifications,
	onConnections,
	onSelectService,
	onAddService,
	onSetupRoute,
	onTagNas,
	now,
}: {
	host?: HubHost;
	requestedId?: string;
	from?: DeviceDetailSource;
	inventory: Inventory;
	facts?: Fact[];
	providers?: Provider[];
	sample: boolean;
	isAdmin: boolean;
	inspect: Inspect;
	onBack: (target: DeviceDetailReturn["page"]) => void;
	onNetwork: () => void;
	onContainers: () => void;
	onNotifications: () => void;
	onConnections?: () => void;
	onSelectService: (service: HubService) => void;
	onAddService?: (host: HubHost) => void;
	onSetupRoute?: (host: HubHost) => void;
	onTagNas?: (host: HubHost) => void;
	/** Test hook: fixed clock for export freshness checks. */
	now?: number;
}) {
	const model = host
		? deriveDeviceDetailModel({
				host,
				inventory,
				facts,
				providers,
				sample,
				now,
			})
		: undefined;
	const returnTarget = resolveDeviceReturn(from, model?.variant);
	const handleReturn = () => onBack(returnTarget.page);
	const headerNav = (
		<div className="device-detail-nav">
			<button
				type="button"
				className="hub-row device-back"
				onClick={handleReturn}
				aria-label={returnTarget.ariaLabel}
			>
				<ArrowLeft aria-hidden className="size-5 shrink-0" />
				<span>{returnTarget.label}</span>
			</button>
			<button
				type="button"
				className="grid size-11 place-items-center rounded-lg hover:text-primary"
				onClick={handleReturn}
				aria-label={`Close device details and return to ${returnTarget.label.toLowerCase()}`}
			>
				<X aria-hidden className="size-5" />
			</button>
		</div>
	);

	if (!host || !model) {
		const hasAnyHosts = (inventory.hosts ?? []).length > 0;
		return (
			<section
				className="device-detail"
				aria-labelledby="device-detail-missing"
				data-device-state="empty"
				data-device-return={returnTarget.page}
			>
				{headerNav}
				<div className="hub-card space-y-3">
					<h1 id="device-detail-missing" className="hub-title">
						{hasAnyHosts ? "Device not found" : "No devices recorded"}
					</h1>
					<p className="hub-caption">
						{hasAnyHosts
							? `No device with ID "${requestedId ?? ""}" is in this knowledge base snapshot.`
							: "Import a knowledge base or add a device to view host, drive and volume details."}
					</p>
					<Button type="button" className="h-11" onClick={handleReturn}>
						{returnTarget.ariaLabel}
					</Button>
				</div>
			</section>
		);
	}
	const drives = host.drives ?? [];
	const volumes = host.volumes ?? [];
	const bayColumns = Math.min(Math.max(drives.length, 1), 8);
	const hardwareFields = formatHardware(host.hardware);
	const canAddService = (sample || isAdmin) && !model.planned && !!onAddService;
	const canRoute = !sample && isAdmin && !model.planned && !!onSetupRoute;
	const canTag =
		!sample &&
		isAdmin &&
		!model.planned &&
		tagNasHostEligible(host) &&
		!!onTagNas;

	return (
		<section
			className="device-detail"
			aria-labelledby="device-detail-title"
			data-device-variant={model.variant}
			data-device-return={returnTarget.page}
			data-device-state={
				model.hasWarning ? "warning" : model.planned ? "planned" : "available"
			}
		>
			{headerNav}
			<header className="device-detail-header">
				<div className="min-w-0">
					<h1 id="device-detail-title" className="hub-title">
						{host.name}
					</h1>
					<p className="mt-1 text-sm text-(--ancharr-secondary) wrap-anywhere">
						{host.os ?? host.role}
					</p>
					<p className="hub-caption mt-0.5 wrap-anywhere">
						{host.ip}
						{host.aliasIps?.length
							? ` · Aliases: ${host.aliasIps.join(", ")}`
							: ""}
						{" · "}
						{host.status ?? "Recorded"}
					</p>
				</div>
				<span
					className={
						model.hasWarning || model.planned ? "hub-status warn" : "hub-status"
					}
				>
					{model.statusLabel}
				</span>
			</header>

			{model.planned && (
				<section className="hub-card space-y-2" role="note">
					<h2 className="hub-heading">Planned device</h2>
					<p className="hub-caption">
						This host is recorded as planned in the knowledge base. Drives,
						volumes and live collector checks are not active until the device is
						onboarded.
					</p>
				</section>
			)}

			<div className="device-detail-grid">
				<div className="space-y-4 min-w-0">
					<section
						className="hub-card space-y-4"
						aria-labelledby="device-storage-heading"
					>
						<header className="flex items-center justify-between gap-2">
							<h2 id="device-storage-heading" className="hub-heading">
								Storage and drives
							</h2>
							<span
								className={model.hasWarning ? "hub-status warn" : "hub-status"}
							>
								{drives.length
									? `${drives.length} ${drives.length === 1 ? "bay" : "bays"}`
									: volumes.length
										? `${volumes.length} ${volumes.length === 1 ? "volume" : "volumes"}`
										: "No storage"}
							</span>
						</header>

						{drives.length > 0 ? (
							<section
								className="hub-bays"
								style={{
									gridTemplateColumns: `repeat(${bayColumns}, minmax(0, 1fr))`,
								}}
								aria-label={`${host.name} drive bays`}
							>
								{drives.map((drive) => {
									const warn = WARNING_TEXT.test(drive.status ?? "");
									const bayNumber =
										drive.bay.match(/\d+$/)?.[0].padStart(2, "0") ?? drive.bay;
									return (
										<button
											type="button"
											key={drive.bay}
											aria-label={`Bay ${drive.bay}, ${drive.status ?? "status unknown"}`}
											className={warn ? "warn" : ""}
											onClick={() =>
												inspect(`Bay ${drive.bay}`, [
													["Device", host.name],
													["Status", drive.status ?? "Not reported"],
													["Device path", drive.dev],
													["Model", drive.model],
													["Capacity", drive.size],
													["Serial", drive.serial],
													["Pool", drive.pool],
													["Temperature", "Unavailable in KB snapshot"],
													["SMART", "Unavailable in KB snapshot"],
												])
											}
										>
											<span>{bayNumber}</span>
											<i />
										</button>
									);
								})}
							</section>
						) : (
							<p className="hub-caption">
								{model.planned
									? "No drive bays recorded for this planned host."
									: "No drive bays recorded in the knowledge base snapshot."}
							</p>
						)}

						{volumes.length > 0 ? (
							<ul
								className="divide-y border-t"
								aria-label={`${host.name} storage volumes`}
							>
								{volumes.map((volume) => {
									const warn = WARNING_TEXT.test(volume.state ?? "");
									return (
										<li
											key={volume.name}
											className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"
										>
											<div className="min-w-0">
												<strong className="block font-medium">
													{volume.name}
												</strong>
												<p className="hub-caption">
													{[
														volume.raid,
														volume.filesystem,
														volume.capacity,
														volume.note,
													]
														.filter(Boolean)
														.join(" · ") || "Recorded volume"}
												</p>
											</div>
											<span className={warn ? "hub-status warn" : "hub-status"}>
												{volume.state ?? "Recorded"}
											</span>
										</li>
									);
								})}
							</ul>
						) : (
							<p className="hub-caption">
								No storage volumes recorded in the knowledge base snapshot.
							</p>
						)}

						{model.failedNasProviders.map((provider) => (
							<div
								key={provider.id}
								role="alert"
								className="rounded-xl border border-(--ancharr-warning) p-3 text-sm"
							>
								<p className="flex items-center gap-2 font-medium text-(--ancharr-warning)">
									<AlertCircle aria-hidden className="size-4 shrink-0" />
									{provider.name} · Last export check failed
								</p>
								{provider.reading?.detail && (
									<p className="hub-caption mt-1">{provider.reading.detail}</p>
								)}
							</div>
						))}

						{model.uncheckedNasProviders.map((provider) => (
							<p key={provider.id} className="hub-caption">
								{provider.name} · Saved storage export has not been checked yet.
							</p>
						))}

						{model.okNasProviders.length > 0 && (
							<NasReadings
								sources={model.okNasProviders}
								inspect={inspect}
								now={now}
							/>
						)}
					</section>

					<section
						className="hub-card space-y-3"
						aria-labelledby="device-telemetry-heading"
					>
						<header className="flex items-center justify-between gap-2">
							<h2 id="device-telemetry-heading" className="hub-heading">
								Host telemetry
							</h2>
							<span className="hub-caption">Read-only snapshot</span>
						</header>
						<dl className="device-vitals">
							{UNAVAILABLE_VITALS.map(([label, status]) => (
								<div key={label}>
									<dt>{label}</dt>
									<dd>{status}</dd>
								</div>
							))}
						</dl>
						<p className="hub-caption">
							Live CPU, memory, temperature and I/O telemetry are not included
							in the knowledge base snapshot.
						</p>
					</section>
				</div>

				<div className="space-y-4 min-w-0">
					<section
						className="space-y-2"
						aria-labelledby="device-connections-heading"
					>
						<h2 id="device-connections-heading" className="hub-heading">
							Connections
						</h2>
						<div className="hub-list divide-y device-connections">
							<button
								type="button"
								className="hub-row w-full py-3"
								onClick={onNetwork}
							>
								<span className="hub-icon text-primary">
									<Lock aria-hidden />
								</span>
								<span className="min-w-0 grow">
									<strong className="block">{model.access.title}</strong>
									<span className="hub-caption block">
										{model.access.subtitle}
									</span>
								</span>
								<ChevronRight
									aria-hidden
									className="size-4 shrink-0 text-muted-foreground"
								/>
							</button>

							{model.connector.kind === "synology" ? (
								onConnections && !sample && isAdmin ? (
									<button
										type="button"
										className="hub-row w-full py-3"
										onClick={onConnections}
									>
										<span
											className={`hub-icon ${model.connector.warning ? "text-(--ancharr-warning)" : "text-primary"}`}
										>
											<HardDrive aria-hidden />
										</span>
										<span className="min-w-0 grow">
											<strong className="block">{model.connector.title}</strong>
											<span className="hub-caption block">
												{model.connector.subtitle}
											</span>
										</span>
										<ChevronRight
											aria-hidden
											className="size-4 shrink-0 text-muted-foreground"
										/>
									</button>
								) : (
									<div className="hub-row w-full py-3">
										<span
											className={`hub-icon ${model.connector.warning ? "text-(--ancharr-warning)" : "text-primary"}`}
										>
											<HardDrive aria-hidden />
										</span>
										<span className="min-w-0 grow">
											<strong className="block">{model.connector.title}</strong>
											<span className="hub-caption block">
												{model.connector.subtitle}
											</span>
										</span>
									</div>
								)
							) : (
								<button
									type="button"
									className="hub-row w-full py-3"
									onClick={onContainers}
								>
									<span className="hub-icon text-primary">
										<Box aria-hidden />
									</span>
									<span className="min-w-0 grow">
										<strong className="block">{model.connector.title}</strong>
										<span className="hub-caption block">
											{model.connector.subtitle}
										</span>
									</span>
									<ChevronRight
										aria-hidden
										className="size-4 shrink-0 text-muted-foreground"
									/>
								</button>
							)}

							<button
								type="button"
								className="hub-row w-full py-3"
								onClick={onNotifications}
							>
								<span
									className={`hub-icon ${model.health.warning ? "text-(--ancharr-warning)" : "text-primary"}`}
								>
									<Activity aria-hidden />
								</span>
								<span className="min-w-0 grow">
									<strong className="block">{model.health.title}</strong>
									<span className="hub-caption block">
										{model.health.subtitle}
									</span>
								</span>
								<ChevronRight
									aria-hidden
									className="size-4 shrink-0 text-muted-foreground"
								/>
							</button>
						</div>
					</section>

					<section
						className="hub-card space-y-3"
						aria-labelledby="device-record-heading"
					>
						<h2 id="device-record-heading" className="hub-heading">
							Recorded details
						</h2>
						<Details
							fields={[
								["Role", host.role],
								["IP address", host.ip],
								["Aliases", host.aliasIps?.join(", ")],
								["System", host.os],
								["MAC address", host.mac],
								["Management", host.url],
								["Notes", host.statusNote],
								[
									"Topology links",
									model.links.length
										? model.links
												.map((l) => `${l.from} → ${l.to} · ${l.label}`)
												.join("\n")
										: undefined,
								],
								...hardwareFields,
							]}
						/>
						{model.services.length > 0 && (
							<div className="space-y-2 border-t pt-3">
								<h3 className="text-sm font-semibold text-(--ancharr-secondary)">
									Recorded services ({model.services.length})
								</h3>
								<div className="divide-y">
									{model.services.map((service) => (
										<button
											type="button"
											key={service.id}
											className="hub-row w-full py-2.5"
											onClick={() => onSelectService(service)}
										>
											<span className="hub-icon text-primary">
												<Server aria-hidden />
											</span>
											<span className="min-w-0 grow">
												<strong className="block">{service.name}</strong>
												<span className="hub-caption block">
													{service.domain ?? `${service.ip}:${service.port}`} ·{" "}
													{service.category}
												</span>
											</span>
											<ChevronRight
												aria-hidden
												className="size-4 shrink-0 text-muted-foreground"
											/>
										</button>
									))}
								</div>
							</div>
						)}
					</section>

					{(canAddService || canRoute || canTag) && (
						<div className="space-y-2">
							{canAddService && (
								<Button
									type="button"
									className="h-12 w-full"
									onClick={() => onAddService(host)}
								>
									<Plus aria-hidden />
									Add service
								</Button>
							)}
							{canRoute && (
								<Button
									type="button"
									variant="outline"
									className="h-11 w-full"
									onClick={() => onSetupRoute(host)}
								>
									Set up private route (optional)
								</Button>
							)}
							{canTag && (
								<Button
									type="button"
									variant="outline"
									className="h-11 w-full"
									data-tag-nas-open={host.id}
									onClick={() => onTagNas(host)}
								>
									Tag NAS with Tailscale (optional)
								</Button>
							)}
						</div>
					)}
				</div>
			</div>
		</section>
	);
}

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
import { useRef, useState } from "react";
import type { Driver, Provider, Vitals } from "#/lib/adapters/providers";
import {
	type DeviceAt,
	type DeviceObservation,
	macAddress,
	ownWords,
} from "#/lib/discovery/identity";
import { inItsWords } from "#/lib/discovery/self-description";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import { useOnlineStatus } from "#/lib/offline-status";
import { connectionHealth } from "./connection-health";
import { matchDeviceProviders, matchNasProviders } from "./device-receipt";
import { type HubHost, type HubService, needsAttention } from "./hub-data";
import type { DeviceDetailSource } from "./hub-navigation";
import {
	collectNasDriveItems,
	Details,
	diskTemperatureC,
	type Fields,
	type Inspect,
	matchDiskForBay,
} from "./hub-panels";
import { KindChoice } from "./kind-choice";
import {
	freshnessText,
	groupNasItems,
	NasReadings,
	nasFreshness,
	needsAttention as nasItemNeedsAttention,
} from "./nas-readings";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { tagNasHostEligible } from "./tailscale-tagging-plan";
import { Button } from "./ui/button";

type Inventory = KnowledgeArchive["inventory"];
type Fact = KnowledgeArchive["facts"][number];

const WARNING_TEXT =
	/degraded|removed|failed|offline|fault|critical|unhealthy|^\s*warning\s*$/i;

export {
	type DeviceDetailSource,
	deviceDetailHash,
	parseDevicesHash,
} from "./hub-navigation";

export interface DeviceDetailReturn {
	page: "devices" | "overview" | "network";
	label: string;
	ariaLabel: string;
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

/** What one server said about the device at its recorded address, and when. */
function sightingText(
	{ source, name, at, leased }: DeviceObservation,
	called: string | null,
): string {
	const when = at ? new Date(at).toLocaleString() : "time not known";
	const kept = at ? "has kept this address since " : "keeps this address, ";
	return `${source}${name && name !== called ? ` as ${name}` : ""}, ${leased ? kept : ""}${when}`;
}

/**
 * What connected servers know about the device, apart from what is recorded, which always stays as
 * it is. The maker belongs to the MAC address, so it is left out when the record has another one.
 */
function NetworkDetails({ host, known }: { host: HubHost; known: DeviceAt }) {
	const { mac, randomMac, maker, name, observations } = known;
	const own = ownWords(known, host.ip);
	const says =
		own && inItsWords({ kind: own.kind ?? null, product: own.product ?? null });
	const differs = Boolean(host.mac && mac && macAddress(host.mac) !== mac);
	const made = Object.keys(host.hardware ?? {}).some((key) =>
		/^(?:maker|manufacturer|vendor|brand)$/i.test(key),
	);
	return (
		<section
			className="hub-card space-y-3"
			aria-labelledby="device-network-heading"
		>
			<h2 id="device-network-heading" className="hub-heading">
				From your network
			</h2>
			{differs && (
				<p className="hub-caption">
					This MAC address is not the one in your records. Your record stays as
					it is.
				</p>
			)}
			<Details
				fields={[
					[
						"MAC address",
						mac
							? `${mac}${randomMac ? " (made up by the device for privacy, so it can change)" : ""}`
							: undefined,
					],
					[
						"Maker",
						maker && !made && !differs
							? `${maker} (a hint from the MAC address, not proof)`
							: undefined,
					],
					[
						"Known as",
						name && known.ownName
							? `${name} (name the device gives itself, not confirmed)`
							: (name ?? undefined),
					],
					[
						"In its own words",
						says
							? `${says}, asked ${own.at ? new Date(own.at).toLocaleString() : "before"} (not confirmed)`
							: undefined,
					],
					[
						"Last seen by",
						observations
							.filter(({ ip, by }) => ip === host.ip && by !== "device")
							.map((one) => sightingText(one, name))
							.join("\n"),
					],
				]}
			/>
		</section>
	);
}

export interface DeviceDetailModel {
	variant: "ugreen" | "synology" | "direct";
	planned: boolean;
	hasWarning: boolean;
	statusLabel: string;
	/** Rows about a way in, a connection or health are there only when something is known. */
	access?: {
		kind: "route" | "direct";
		title: string;
		subtitle: string;
	};
	connector?: {
		kind: "synology" | "docker";
		title: string;
		subtitle: string;
		warning: boolean;
	};
	health?: {
		title: string;
		subtitle: string;
		warning: boolean;
	};
	/** The one thing worth doing about what is missing. */
	missing?: "kind" | "connection";
	/** Processor, memory and temperature, only what a connection at this address reported. */
	vitals?: {
		values: [label: string, value: string][];
		at: string;
		source: string;
		old: boolean;
	};
	hasStorage: boolean;
	services: HubService[];
	links: NonNullable<Inventory["links"]>;
	matchedNasProviders: Provider[];
	okNasProviders: Provider[];
	failedNasProviders: Provider[];
	uncheckedNasProviders: Provider[];
	collectorWarnings: string[];
}

const vitalsDrivers: readonly Driver[] = ["docker", "synology"];

function vitalsValues({ cpu, memory, temperature }: Vitals) {
	return [
		["CPU", cpu, "%"],
		["Memory", memory, "%"],
		["Temperature", temperature, " °C"],
	].flatMap(([label, value, unit]): [string, string][] =>
		typeof value === "number"
			? [[String(label), `${Math.round(value)}${unit}`]]
			: [],
	);
}

/** What one connection said last, with the time it was true: an export has its own. */
function deviceVitals(
	{ driver, name, reading, ...provider }: Provider,
	now: number,
): DeviceDetailModel["vitals"] {
	if (!reading?.ok || !reading.vitals) return;
	const values = vitalsValues(reading.vitals);
	if (!values.length) return;
	const exported = reading.items.find(({ labels }) => labels?.exported)?.labels
		?.exported;
	return {
		values,
		at: exported ?? reading.checkedAt,
		// Docker proves which machine it is by Ancharr's own container, not by the address.
		source:
			driver === "docker"
				? `The machine Ancharr runs on, through ${name}`
				: name,
		old: exported
			? nasFreshness(reading.items, now).state !== "fresh"
			: connectionHealth({ ...provider, reading }, now).state !== "ok",
	};
}

const reportedVital = (
	raw: string | undefined,
	unit: "%" | "°C",
	max: number,
): number | undefined => {
	if (!raw?.endsWith(unit)) return;
	const number = raw.slice(0, -unit.length);
	if (!number) return;
	const value = Number(number);
	return Number.isFinite(value) &&
		value >= (unit === "%" ? 0 : -40) &&
		value <= max
		? value
		: undefined;
};

/** Vitals from the one Beszel system whose address is this host's own. A shared name proves nothing. */
function beszelVitals(
	host: HubHost,
	inventory: Inventory,
	providers: Provider[],
	now: number,
): DeviceDetailModel["vitals"] {
	const hosts = inventory.hosts?.length ? inventory.hosts : [host];
	const matches = providers.flatMap((provider) => {
		if (provider.driver !== "beszel" || !provider.reading?.ok) return [];
		return provider.reading.items.flatMap((item) => {
			if (item.kind !== "device") return [];
			const address = item.labels?.host?.trim().toLowerCase() ?? "";
			const matchedHosts = hosts.filter((candidate) => {
				const ips = [candidate.ip, ...(candidate.aliasIps ?? [])].map((ip) =>
					ip.toLowerCase(),
				);
				let adminName = "";
				try {
					adminName = candidate.url
						? new URL(candidate.url).hostname.toLowerCase()
						: "";
				} catch {
					// An invalid inventory URL proves no name.
				}
				return (
					(Boolean(address) && ips.includes(address)) ||
					(Boolean(address) && Boolean(adminName) && address === adminName)
				);
			});
			return matchedHosts.length === 1 && matchedHosts[0]?.id === host.id
				? [{ provider, item, at: provider.reading?.checkedAt ?? "" }]
				: [];
		});
	});
	if (matches.length !== 1) return;
	const match = matches[0];
	if (!match) return;
	const values = vitalsValues({
		cpu: reportedVital(match.item.labels?.cpu, "%", 100),
		memory: reportedVital(match.item.labels?.memory, "%", 100),
		temperature: reportedVital(match.item.labels?.temperature, "°C", 150),
	});
	if (!values.length) return;
	return {
		values,
		at: match.at,
		source: `${match.provider.name} · ${match.item.name}`,
		old: connectionHealth(match.provider, now).state !== "ok",
	};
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
	const matchedNasProviders = sample ? [] : matchNasProviders(host, providers);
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
	}

	const variant: DeviceDetailModel["variant"] = isSynology
		? "synology"
		: access?.kind === "route"
			? "ugreen"
			: "direct";

	// Connector row (Screen 16 Synology connector vs Screens 15 & 17 Docker Engine).
	let connector: DeviceDetailModel["connector"];
	if (
		matchedNasProviders.some((p) => p.driver === "synology") ||
		(sample && isSynology)
	) {
		const synoFailed = failedNasProviders.some((p) => p.driver === "synology");
		const synoOk = okNasProviders.find((p) => p.driver === "synology");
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
						: "Saved connection · Not checked yet",
			warning: synoFailed || Boolean(synoFresh && synoFresh.state !== "fresh"),
		};
	} else if (containers.length > 0) {
		connector = {
			kind: "docker",
			title: "Docker Engine",
			subtitle: `${containers.length} recorded ${containers.length === 1 ? "container" : "containers"}`,
			warning: false,
		};
	}

	const hasStorage =
		!!host.drives?.length ||
		!!host.volumes?.length ||
		matchedNasProviders.length > 0;
	const hasWarning = needsAttention(host) || collectorWarnings.length > 0;
	const statusLabel =
		hasWarning && hasStorage
			? "Check storage"
			: planned
				? "Planned"
				: (host.status ?? "Recorded");
	const health: DeviceDetailModel["health"] =
		hasStorage && (hasWarning || latestFreshSummary)
			? {
					title: "Health and storage",
					subtitle: hasWarning
						? (collectorWarnings[0] ??
							host.statusNote ??
							"Storage warning recorded in inventory")
						: `Saved export · ${latestFreshSummary}`,
					warning: hasWarning,
				}
			: undefined;

	const reportedVitals = sample
		? []
		: matchDeviceProviders(host, providers, vitalsDrivers).flatMap(
				(provider) => deviceVitals(provider, now) ?? [],
			);
	const reporterVitals = sample
		? undefined
		: beszelVitals(host, inventory, providers, now);
	const vitals = [
		...reportedVitals,
		...(reporterVitals ? [reporterVitals] : []),
	].sort(
		(a, b) =>
			Number(a.old) - Number(b.old) || Date.parse(b.at) - Date.parse(a.at),
	)[0];

	const missing =
		sample || planned
			? undefined
			: host.role === UNKNOWN_KIND
				? "kind"
				: !matchedNasProviders.length &&
						(isSynology || tagNasHostEligible(host))
					? "connection"
					: undefined;

	return {
		variant,
		planned,
		hasWarning,
		statusLabel,
		access,
		connector,
		health,
		missing,
		vitals,
		hasStorage,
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
	known,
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
	onKindSaved,
	onUnauthorized,
	now,
}: {
	host?: HubHost;
	/** What connected servers know about it. Holds a MAC address: shown here and nowhere else. */
	known?: DeviceAt;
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
	/** Reads the records again once an administrator said what the device is. */
	onKindSaved?: () => Promise<void>;
	onUnauthorized?: () => void;
	/** Test hook: fixed clock for export freshness checks. */
	now?: number;
}) {
	/** The device whose recorded kind is being changed. */
	const [changing, setChanging] = useState<string>();
	const changeKind = useRef<HTMLButtonElement>(null);
	const online = useOnlineStatus();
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
	const offlineWritesDisabled = !sample && !online;
	const drives = host.drives ?? [];
	const volumes = host.volumes ?? [];
	const { disks: nasDisks } = collectNasDriveItems(model.okNasProviders);
	const bayColumns = Math.min(Math.max(drives.length, 1), 8);
	const hardwareFields = formatHardware(host.hardware);
	const canAddService = (sample || isAdmin) && !model.planned && !!onAddService;
	// A route leads to the device's own page, so there must be one.
	const canRoute =
		!sample && isAdmin && !model.planned && !!host.url && !!onSetupRoute;
	const canTag =
		!sample &&
		isAdmin &&
		!model.planned &&
		tagNasHostEligible(host) &&
		!!onTagNas;
	const kindKnown = host.role !== UNKNOWN_KIND;
	const canSayKind =
		!sample &&
		isAdmin &&
		!offlineWritesDisabled &&
		!!onKindSaved &&
		!!onUnauthorized;
	const connect =
		isAdmin && model.missing === "connection" ? onConnections : undefined;
	const hasNextStep = !!connect || (canSayKind && model.missing === "kind");
	const recorded = (
		<section
			className="hub-card space-y-3"
			aria-labelledby="device-record-heading"
		>
			<h2 id="device-record-heading" className="hub-heading">
				Recorded details
			</h2>
			<Details
				fields={[
					[
						"Kind",
						kindKnown && canSayKind ? (
							<>
								{host.role}
								<button
									ref={changeKind}
									type="button"
									className="-my-3 ml-2 min-h-11 min-w-11 text-primary underline underline-offset-4"
									aria-label="Change kind"
									onClick={() => setChanging(host.id)}
								>
									Change
								</button>
							</>
						) : kindKnown ? (
							host.role
						) : undefined,
					],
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
	);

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
						{
							// The pill beside it says the status, unless it warns about storage.
							model.statusLabel === "Check storage" && host.status
								? ` · ${host.status}`
								: ""
						}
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
						This device is not set up yet. What Ancharr learns about it appears
						here once it is.
					</p>
				</section>
			)}

			<div className="device-detail-grid">
				<div className="space-y-4 min-w-0">
					{model.vitals && (
						<section className="hub-card" aria-label="Processor and memory">
							<dl className="grid grid-cols-2 gap-3 min-[360px]:grid-cols-3">
								{model.vitals.values.map(([label, value]) => (
									<div key={label} className="min-w-0">
										<dt className="hub-caption">{label}</dt>
										<dd className="mt-1 text-xl font-semibold">{value}</dd>
									</div>
								))}
							</dl>
							<p className="hub-caption mt-3 wrap-anywhere">
								{model.vitals.source} ·{" "}
								<time dateTime={model.vitals.at}>
									{new Date(model.vitals.at).toLocaleString()}
								</time>
								{model.vitals.old && (
									<span className="text-(--ancharr-warning)">
										{" "}
										· Out of date
									</span>
								)}
							</p>
						</section>
					)}
					{model.hasStorage ? (
						<section
							className="hub-card space-y-4"
							aria-labelledby="device-storage-heading"
						>
							<header className="flex items-center justify-between gap-2">
								<h2 id="device-storage-heading" className="hub-heading">
									Storage and drives
								</h2>
								{(drives.length > 0 || volumes.length > 0) && (
									<span
										className={
											model.hasWarning ? "hub-status warn" : "hub-status"
										}
									>
										{drives.length
											? `${drives.length} ${drives.length === 1 ? "bay" : "bays"}`
											: `${volumes.length} ${volumes.length === 1 ? "volume" : "volumes"}`}
									</span>
								)}
							</header>

							{drives.length === 0 && nasDisks.length === 0 && (
								<p className="hub-caption">
									No drive details yet. They appear after a storage connection
									reports them.
								</p>
							)}

							{drives.length > 0 && (
								<section
									className="hub-bays"
									style={{
										gridTemplateColumns: `repeat(${bayColumns}, minmax(0, 1fr))`,
									}}
									aria-label={`${host.name} drive bays`}
								>
									{drives.map((drive) => {
										const matched = matchDiskForBay(drive, nasDisks);
										const temp = matched
											? diskTemperatureC(matched)
											: undefined;
										const reportedWarn = matched
											? nasItemNeedsAttention(matched.status)
											: false;
										const warn =
											WARNING_TEXT.test(drive.status ?? "") || reportedWarn;
										const status = reportedWarn
											? matched?.status
											: (drive.status ?? matched?.status);
										const bayNumber =
											drive.bay.match(/\d+$/)?.[0].padStart(2, "0") ??
											drive.bay;
										return (
											<button
												type="button"
												key={drive.bay}
												aria-label={`Bay ${drive.bay}, ${status ?? "status unknown"}${temp !== undefined ? `, ${temp} °C` : ""}`}
												className={warn ? "warn" : ""}
												onClick={() =>
													inspect(`Bay ${drive.bay}`, [
														["Device", host.name],
														["Status", status ?? "Not reported"],
														["Device path", drive.dev],
														["Model", drive.model],
														["Capacity", drive.size],
														["Serial", drive.serial],
														["Pool", drive.pool],
														[
															"Temperature",
															temp !== undefined ? `${temp} °C` : undefined,
														],
													])
												}
											>
												<span>{bayNumber}</span>
												{temp !== undefined && <strong>{temp}°</strong>}
												<i />
											</button>
										);
									})}
								</section>
							)}

							{volumes.length > 0 && (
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
												<span
													className={warn ? "hub-status warn" : "hub-status"}
												>
													{volume.state ?? "Recorded"}
												</span>
											</li>
										);
									})}
								</ul>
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
										<p className="hub-caption mt-1">
											{provider.reading.detail}
										</p>
									)}
								</div>
							))}

							{model.uncheckedNasProviders.map((provider) => (
								<p key={provider.id} className="hub-caption">
									{provider.name} · Saved storage export has not been checked
									yet.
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
					) : (
						recorded
					)}
				</div>

				<div className="space-y-4 min-w-0">
					{(model.access || model.connector || model.health) && (
						<section
							className="space-y-2"
							aria-labelledby="device-connections-heading"
						>
							<h2 id="device-connections-heading" className="hub-heading">
								Connections
							</h2>
							<div className="hub-list divide-y device-connections">
								{model.access && (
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
								)}

								{model.connector?.kind === "synology" ? (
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
												<strong className="block">
													{model.connector.title}
												</strong>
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
												<strong className="block">
													{model.connector.title}
												</strong>
												<span className="hub-caption block">
													{model.connector.subtitle}
												</span>
											</span>
										</div>
									)
								) : (
									model.connector && (
										<button
											type="button"
											className="hub-row w-full py-3"
											onClick={onContainers}
										>
											<span className="hub-icon text-primary">
												<Box aria-hidden />
											</span>
											<span className="min-w-0 grow">
												<strong className="block">
													{model.connector.title}
												</strong>
												<span className="hub-caption block">
													{model.connector.subtitle}
												</span>
											</span>
											<ChevronRight
												aria-hidden
												className="size-4 shrink-0 text-muted-foreground"
											/>
										</button>
									)
								)}

								{model.health && (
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
								)}
							</div>
						</section>
					)}

					{model.hasStorage && recorded}

					{known && <NetworkDetails host={host} known={known} />}

					{canSayKind && (
						<KindChoice
							key={host.id}
							hostId={host.id}
							unknown={model.missing === "kind"}
							kind={host.role}
							proposed={known && ownWords(known, host.ip)}
							change={{
								asked: changing === host.id,
								button: changeKind,
								onDone: () => setChanging(undefined),
							}}
							onSaved={onKindSaved}
							onUnauthorized={onUnauthorized}
						/>
					)}

					{connect && (
						<section
							className="hub-card space-y-3"
							aria-labelledby="device-next-heading"
						>
							<h2 id="device-next-heading" className="hub-heading">
								Next step
							</h2>
							<p className="hub-caption">
								Once a Synology or UGREEN NAS is connected, Ancharr shows how
								its drives and storage are doing.
							</p>
							<Button type="button" className="h-12 w-full" onClick={connect}>
								Connect this NAS
							</Button>
						</section>
					)}

					{(canAddService || canRoute || canTag) && (
						<div className="space-y-2">
							{!sample && (
								<OfflineReadOnlyNotice message="Adding services, setting up private routes, and tagging devices are disabled while offline." />
							)}
							{canAddService && (
								<Button
									type="button"
									variant={hasNextStep ? "outline" : "default"}
									className="h-12 w-full"
									disabled={offlineWritesDisabled}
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
									disabled={offlineWritesDisabled}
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
									disabled={offlineWritesDisabled}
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

import {
	type Driver,
	driverLabels,
	isHomeEntity,
	type Provider,
	type ReadingItem,
} from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { type DeviceProfile, slug } from "./add-device-plan";
import { serviceHosts } from "./add-service-plan";
import {
	clockSkewMs,
	connectionHealth,
	staleAfterMs,
} from "./connection-health";
import {
	containerCap,
	containerInventory,
	portSummary,
	type ServiceSuggestion,
} from "./container-inventory-model";
import type { HubHost, HubService } from "./hub-data";
import type { Fields } from "./hub-panels";

/** Allowed clock difference between the hub's clock and this browser's (from T037). */
export const CLOCK_SKEW_MS = clockSkewMs;

/** Default freshness window when automatic checks are off (from T037). */
export const DEFAULT_STALE_MS = staleAfterMs({});

/** Maximum duplicate links stored per suggestion so large inventories stay bounded. */
export const MAX_DUPLICATES_PER_ITEM = 5;

export type SuggestionDomain = "network" | "media" | "compute" | "smart-home";

export const suggestionDomainLabels: Record<SuggestionDomain, string> = {
	network: "Network",
	media: "Media",
	compute: "Compute",
	"smart-home": "Smart home",
};

export type SuggestionKind = "device" | "service";

export type SuggestionViewFilter =
	| "active"
	| "duplicates"
	| "uncertain"
	| "stale"
	| "dismissed";

export type SuggestionMatchCertainty = "exact" | "possible";

export type ReadingFreshness = "fresh" | "stale" | "clock-skew" | "missing";

/** Match against an already-recorded device or service in the knowledge base. */
export interface SuggestionMatch<T> {
	record: T;
	certainty: SuggestionMatchCertainty;
	reason: string;
}

/** Link to another saved-reading suggestion that shares a strong identity token. */
export interface DuplicateLink {
	id: string;
	title: string;
	sourceName: string;
	driver: Driver;
	reason: string;
}

/** Strictly observed device values safe to hand to AddDevice; never inferred. */
export interface DeviceSuggestionDraft {
	key: string;
	sourceName: string;
	driverLabel: string;
	name: string;
	/** Present only when a saved local DNS A record explicitly reported a valid IPv4 address. */
	ip?: string;
	/** Present only when an observed FQDN matches the recorded inventory zone. */
	label?: string;
	profile?: DeviceProfile;
	note: string;
	caveats: string[];
}

/** Strictly observed service values safe to hand to AddService; never inferred. */
export interface ServiceSuggestionDraft {
	key: string;
	sourceName: string;
	driverLabel: string;
	name: string;
	/** Present only when clearly defined by the provider driver; otherwise chosen by the admin. */
	category?: string;
	/** Present only when a single non-planned recorded host matched with exact certainty. */
	hostId?: string;
	/** Present only when an unambiguous TCP port was explicitly reported. */
	port?: string;
	scheme?: "http" | "https";
	container?: string;
	/** Present only when an observed domain matches the recorded inventory zone. */
	label?: string;
	note: string;
	caveats: string[];
}

/** Observed fields quoted directly from a saved provider record or reading. */
export interface ObservedEvidence {
	address?: string;
	addressLabel?: string;
	port?: string;
	domain?: string;
	container?: string;
	image?: string;
	state?: string;
	detail?: string;
}

/** One attributed, reviewable device or service candidate derived from a saved reading. */
export interface SourceSuggestion {
	id: string;
	/** Opaque hash of `id` used for local dismissal storage so private names are never persisted. */
	dismissKey: string;
	kind: SuggestionKind;
	domain: SuggestionDomain;
	title: string;
	summary: string;
	providerId: string;
	sourceName: string;
	driver: Driver;
	checkedAt: string;
	trigger?: "manual" | "scheduled";
	freshness: Exclude<ReadingFreshness, "missing">;
	stale: boolean;
	observed: ObservedEvidence;
	matchedHosts: SuggestionMatch<HubHost>[];
	matchedServices: SuggestionMatch<HubService>[];
	/** Present only when a single non-planned recorded host matched with exact certainty. */
	exactHost?: HubHost;
	inInventory: boolean;
	/** Bounded list of duplicate peers (at most MAX_DUPLICATES_PER_ITEM). */
	duplicates: DuplicateLink[];
	/** Total duplicate peers detected across strong identity tokens. */
	duplicateCount: number;
	identity: "matched" | "uncertain";
	uncertaintyReasons: string[];
	/** Validated Docker prefill compatible with AddService `suggestion` prop (fresh unlinked only). */
	dockerSuggestion?: ServiceSuggestion;
	/** Strictly observed AddDevice handoff (fresh device suggestions only). */
	deviceDraft?: DeviceSuggestionDraft;
	/** Strictly observed AddService handoff (fresh service suggestions only). */
	serviceDraft?: ServiceSuggestionDraft;
}

/** Per-provider coverage and health status so stale, failed, or unchecked sources stay explicit. */
export interface SourceCoverageStatus {
	providerId: string;
	name: string;
	driver: Driver;
	domain: SuggestionDomain;
	state:
		| "ready"
		| "no-candidates"
		| "stale"
		| "clock-skew"
		| "failed"
		| "pending";
	checkedAt?: string;
	trigger?: "manual" | "scheduled";
	candidateCount: number;
	truncated: boolean;
	note?: string;
}

/** Complete deterministic report returned by `buildSourceSuggestions`. */
export interface SourceSuggestionsReport {
	suggestions: SourceSuggestion[];
	sources: SourceCoverageStatus[];
	counts: {
		total: number;
		duplicates: number;
		uncertain: number;
		stale: number;
		byDomain: Record<SuggestionDomain, number>;
	};
}

const ipv4Pattern =
	/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const ipv6Pattern = /^[0-9a-f:]+$/i;
const dnsLabelPattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;
const containerNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const genericSlugs = new Set([
	"device",
	"host",
	"node",
	"proxy",
	"route",
	"server",
	"service",
]);

const networkDrivers = new Set<Driver>([
	"technitium",
	"pihole",
	"adguard",
	"npm",
	"caddy",
	"traefik",
	"tailscale",
	"unifi",
	"opnsense",
]);
const computeDrivers = new Set<Driver>([
	"docker",
	"beszel",
	"synology",
	"ugreen",
]);
const mediaDrivers = new Set<Driver>([
	"radarr",
	"sonarr",
	"lidarr",
	"bazarr",
	"prowlarr",
	"overseerr",
	"plex",
	"tautulli",
	"jellyfin",
	"sabnzbd",
	"nzbget",
	"qbittorrent",
]);

const mediaCategoryByDriver: Partial<Record<Driver, string>> = {
	plex: "Media",
	tautulli: "Media",
	jellyfin: "Media",
	radarr: "Automation",
	sonarr: "Automation",
	lidarr: "Automation",
	bazarr: "Automation",
	prowlarr: "Automation",
	overseerr: "Requests",
	sabnzbd: "Downloads",
	nzbget: "Downloads",
	qbittorrent: "Downloads",
};

/** A reading counts as stale after two missed automatic intervals, or 24h without a schedule. */
export function readingStaleAfterMs(
	provider: Pick<Provider, "schedule">,
): number {
	return staleAfterMs(provider);
}

/** Classify saved reading freshness via shared T037 connectionHealth rules. */
export function readingFreshness(
	provider: Pick<Provider, "reading" | "schedule">,
	now: number,
): ReadingFreshness {
	const reading = provider.reading;
	if (!reading) return "missing";
	const health = connectionHealth(
		{
			schedule: provider.schedule,
			reading: reading.ok ? reading : { ...reading, ok: true },
		},
		now,
	);
	if (health.state === "ok") return "fresh";
	const checked = Date.parse(reading.checkedAt);
	if (Number.isFinite(checked) && now - checked < -clockSkewMs) {
		return "clock-skew";
	}
	return "stale";
}

function domainOfDriver(driver: Driver): SuggestionDomain {
	if (networkDrivers.has(driver)) return "network";
	if (computeDrivers.has(driver)) return "compute";
	if (driver === "home-assistant") return "smart-home";
	return "media";
}

function isIpv4(value: string): boolean {
	return ipv4Pattern.test(value.trim());
}

function isIpLiteral(value: string): boolean {
	const cleaned = value.trim().replace(/^\[|\]$/g, "");
	if (ipv4Pattern.test(cleaned)) return true;
	return cleaned.includes(":") && ipv6Pattern.test(cleaned);
}

function isValidPort(value: number): boolean {
	return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function hostnameOf(url?: string): string {
	try {
		return url
			? new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "")
			: "";
	} catch {
		return "";
	}
}

function safeName(raw: string): string {
	const trimmed = raw.trim().slice(0, 80);
	return trimmed.length >= 2 && /[a-z0-9]/i.test(trimmed) ? trimmed : "";
}

function zoneLabelFor(
	fqdn: string | undefined,
	domain: string | undefined,
): string | undefined {
	if (!fqdn || !domain) return undefined;
	const suffix = `.${domain.trim().toLowerCase()}`;
	const normalized = fqdn.trim().toLowerCase();
	if (!normalized.endsWith(suffix)) return undefined;
	const label = normalized.slice(0, -suffix.length);
	if (
		!label ||
		label.length > 63 ||
		label.includes(".") ||
		!dnsLabelPattern.test(label)
	) {
		return undefined;
	}
	return label;
}

function parseUrlEndpoint(rawUrl: string): {
	scheme?: "http" | "https";
	hostname?: string;
	port?: number;
	isIp: boolean;
} {
	try {
		const parsed = new URL(rawUrl);
		const scheme =
			parsed.protocol === "https:"
				? "https"
				: parsed.protocol === "http:"
					? "http"
					: undefined;
		const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		const portNumber = parsed.port ? Number(parsed.port) : Number.NaN;
		return {
			scheme,
			hostname: hostname || undefined,
			port: isValidPort(portNumber) ? portNumber : undefined,
			isIp: hostname ? isIpLiteral(hostname) : false,
		};
	} catch {
		return { isIp: false };
	}
}

/** Deterministic non-cryptographic 64-bit hex hash, so dismissed keys are not stored in plain text. Not a privacy guarantee: ids that embed private IPs can be guessed. */
export function hashDismissKey(id: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x811c9dc5 ^ 0x9e3779b9;
	for (let i = 0; i < id.length; i += 1) {
		const code = id.charCodeAt(i);
		h1 ^= code;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= code + i;
		h2 = Math.imul(h2, 0x01000193);
	}
	return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/** Format an ISO timestamp for display without failing on invalid dates. */
export function formatCheckedAt(iso?: string): string {
	if (!iso) return "Never checked";
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

interface InventoryIndex {
	eligibleServiceHostIds: Set<string>;
	hostsByPrimaryIp: Map<string, HubHost[]>;
	hostsByAliasIp: Map<string, HubHost[]>;
	hostsByUrlHost: Map<string, HubHost[]>;
	hostsBySlug: Map<string, HubHost[]>;
	servicesByEndpoint: Map<string, HubService[]>;
	servicesByHostPort: Map<string, HubService[]>;
	servicesByDomain: Map<string, HubService[]>;
	servicesByContainer: Map<string, HubService[]>;
	servicesBySlug: Map<string, HubService[]>;
}

function pushMap<K, V>(map: Map<K, V[]>, key: K, value: V) {
	const existing = map.get(key);
	if (existing) existing.push(value);
	else map.set(key, [value]);
}

function indexInventory(
	hosts: HubHost[],
	services: HubService[],
): InventoryIndex {
	const hostsByPrimaryIp = new Map<string, HubHost[]>();
	const hostsByAliasIp = new Map<string, HubHost[]>();
	const hostsByUrlHost = new Map<string, HubHost[]>();
	const hostsBySlug = new Map<string, HubHost[]>();
	const servicesByEndpoint = new Map<string, HubService[]>();
	const servicesByHostPort = new Map<string, HubService[]>();
	const servicesByDomain = new Map<string, HubService[]>();
	const servicesByContainer = new Map<string, HubService[]>();
	const servicesBySlug = new Map<string, HubService[]>();

	for (const host of hosts) {
		if (host.ip) pushMap(hostsByPrimaryIp, host.ip, host);
		for (const alias of host.aliasIps ?? []) {
			if (alias) pushMap(hostsByAliasIp, alias, host);
		}
		const urlHost = hostnameOf(host.url);
		if (urlHost) pushMap(hostsByUrlHost, urlHost, host);
		const idKey = host.id.toLowerCase();
		if (idKey.length >= 2 && !genericSlugs.has(idKey)) {
			pushMap(hostsBySlug, idKey, host);
		}
		const nameKey = slug(host.name);
		if (
			nameKey.length >= 2 &&
			!genericSlugs.has(nameKey) &&
			nameKey !== idKey
		) {
			pushMap(hostsBySlug, nameKey, host);
		}
	}

	for (const service of services) {
		if (service.ip && service.port) {
			pushMap(servicesByEndpoint, `${service.ip}:${service.port}`, service);
		}
		if (service.host && service.port) {
			pushMap(servicesByHostPort, `${service.host}:${service.port}`, service);
		}
		const domainKey = service.domain?.toLowerCase();
		if (domainKey) pushMap(servicesByDomain, domainKey, service);
		const urlHost = hostnameOf(service.url);
		if (urlHost && urlHost !== domainKey) {
			pushMap(servicesByDomain, urlHost, service);
		}
		if (service.container) {
			pushMap(servicesByContainer, service.container, service);
		}
		const keys = new Set(
			[
				service.id.toLowerCase(),
				slug(service.name),
				service.container ? slug(service.container) : "",
			].filter((value) => value.length >= 2 && !genericSlugs.has(value)),
		);
		for (const key of keys) {
			pushMap(servicesBySlug, key, service);
		}
	}

	return {
		eligibleServiceHostIds: new Set(
			serviceHosts({ hosts }).map((host) => host.id),
		),
		hostsByPrimaryIp,
		hostsByAliasIp,
		hostsByUrlHost,
		hostsBySlug,
		servicesByEndpoint,
		servicesByHostPort,
		servicesByDomain,
		servicesByContainer,
		servicesBySlug,
	};
}

function dedupeMatches<T extends { id: string }>(
	matches: SuggestionMatch<T>[],
): SuggestionMatch<T>[] {
	const seen = new Map<string, SuggestionMatch<T>>();
	for (const match of matches) {
		const existing = seen.get(match.record.id);
		if (
			!existing ||
			(existing.certainty === "possible" && match.certainty === "exact")
		) {
			seen.set(match.record.id, match);
		}
	}
	return [...seen.values()];
}

function matchHosts(
	index: InventoryIndex,
	criteria: {
		ip?: string;
		ipCertainty?: SuggestionMatchCertainty;
		ipReason?: string;
		hostname?: string;
		name?: string;
	},
): SuggestionMatch<HubHost>[] {
	const results: SuggestionMatch<HubHost>[] = [];
	if (criteria.ip) {
		for (const host of index.hostsByPrimaryIp.get(criteria.ip) ?? []) {
			results.push({
				record: host,
				certainty: criteria.ipCertainty ?? "exact",
				reason: criteria.ipReason ?? `Exact IP match (${criteria.ip})`,
			});
		}
		for (const host of index.hostsByAliasIp.get(criteria.ip) ?? []) {
			results.push({
				record: host,
				certainty: criteria.ipCertainty ?? "exact",
				reason: criteria.ipReason ?? `Alias IP match (${criteria.ip})`,
			});
		}
	}
	const normalizedHost = criteria.hostname?.toLowerCase();
	if (normalizedHost) {
		for (const host of index.hostsByUrlHost.get(normalizedHost) ?? []) {
			results.push({
				record: host,
				certainty: "possible",
				reason: `Matches recorded URL host (${normalizedHost})`,
			});
		}
		const hostLabel = normalizedHost.split(".")[0];
		if (hostLabel && hostLabel.length >= 2 && !genericSlugs.has(hostLabel)) {
			for (const host of index.hostsBySlug.get(hostLabel) ?? []) {
				results.push({
					record: host,
					certainty: "possible",
					reason: "Hostname match only (IP not confirmed)",
				});
			}
		}
	}
	const nameKey = criteria.name ? slug(criteria.name) : "";
	if (nameKey && nameKey.length >= 2 && !genericSlugs.has(nameKey)) {
		for (const host of index.hostsBySlug.get(nameKey) ?? []) {
			results.push({
				record: host,
				certainty: "possible",
				reason: "Name match only (IP not confirmed)",
			});
		}
	}
	return dedupeMatches(results);
}

function matchServices(
	index: InventoryIndex,
	criteria: {
		ip?: string;
		port?: number;
		domains?: string[];
		container?: string;
		names?: string[];
	},
): SuggestionMatch<HubService>[] {
	const results: SuggestionMatch<HubService>[] = [];
	if (criteria.ip && criteria.port) {
		for (const service of index.servicesByEndpoint.get(
			`${criteria.ip}:${criteria.port}`,
		) ?? []) {
			results.push({
				record: service,
				certainty: "exact",
				reason: `Matches recorded endpoint (${criteria.ip}:${criteria.port})`,
			});
		}
		// Also detect services on a host whose alias IP (or primary IP) matches the observed endpoint.
		const ipHosts = [
			...(index.hostsByPrimaryIp.get(criteria.ip) ?? []),
			...(index.hostsByAliasIp.get(criteria.ip) ?? []),
		];
		for (const host of ipHosts) {
			for (const service of index.servicesByHostPort.get(
				`${host.id}:${criteria.port}`,
			) ?? []) {
				if (service.ip === criteria.ip) continue;
				results.push({
					record: service,
					certainty: "possible",
					reason: `Matches host alias endpoint (${criteria.ip}:${criteria.port} → ${host.name})`,
				});
			}
		}
	}
	for (const rawDomain of criteria.domains ?? []) {
		const domainKey = rawDomain.trim().toLowerCase();
		if (!domainKey) continue;
		for (const service of index.servicesByDomain.get(domainKey) ?? []) {
			results.push({
				record: service,
				certainty: "exact",
				reason: `Matches recorded domain (${domainKey})`,
			});
		}
	}
	if (criteria.container) {
		for (const service of index.servicesByContainer.get(criteria.container) ??
			[]) {
			results.push({
				record: service,
				certainty: "possible",
				reason: "Same container name only (not verified)",
			});
		}
	}
	for (const rawName of criteria.names ?? []) {
		// Route names without a domain (Caddy "srv0 route 1") carry no label to match.
		if (!rawName) continue;
		const nameKey = slug(rawName);
		if (nameKey.length < 2 || genericSlugs.has(nameKey)) continue;
		for (const service of index.servicesBySlug.get(nameKey) ?? []) {
			results.push({
				record: service,
				certainty: "possible",
				reason: "Name match only (endpoint not verified)",
			});
		}
	}
	return dedupeMatches(results);
}

function uniqueExactHost(
	index: InventoryIndex,
	matches: SuggestionMatch<HubHost>[],
): HubHost | undefined {
	const exact = matches.filter(
		(match) =>
			match.certainty === "exact" &&
			index.eligibleServiceHostIds.has(match.record.id),
	);
	return exact.length === 1 ? exact[0].record : undefined;
}

function parseNpmUpstream(detail?: string): {
	scheme?: "http" | "https";
	host?: string;
	port?: number;
} {
	const match = /^(https?):\/\/(\[[^\]]+\]|[^:/\s]+):(\d{1,5})$/.exec(
		(detail ?? "").trim(),
	);
	if (!match) return {};
	const port = Number(match[3]);
	if (!isValidPort(port)) return {};
	return {
		scheme: match[1] === "https" ? "https" : "http",
		host: match[2].replace(/^\[|\]$/g, "").toLowerCase(),
		port,
	};
}

function parseRouteDomains(name: string): string[] {
	return name
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.filter((part) => /^[a-z0-9.-]+\.[a-z0-9-]+$/i.test(part));
}

function summarizeReadingItems(
	driver: Provider["driver"],
	reported: ReadingItem[],
): string {
	// Prowlarr and Bazarr report plain counts under this kind, not libraries.
	const items = reported.filter(
		({ kind }) =>
			kind !== "activity" &&
			(kind !== "library" || !["prowlarr", "bazarr"].includes(driver)),
	);
	if (!items.length) return "Confirmed check · no items reported";
	const byKind = new Map<string, number>();
	for (const item of items) {
		byKind.set(item.kind, (byKind.get(item.kind) ?? 0) + 1);
	}
	const parts = [...byKind.entries()]
		.slice(0, 3)
		.map(([kind, count]) =>
			count === 1
				? `1 ${kind}`
				: `${count} ${kind === "library" ? "libraries" : `${kind}s`}`,
		);
	return `Confirmed check · ${parts.join(" · ")}`;
}

interface TokenEntry {
	token: string;
	reason: string;
}

interface InternalCandidate {
	suggestion: SourceSuggestion;
	/** Strong identity tokens only; generic names are never indexed so unrelated sources stay separate. */
	strongTokens: TokenEntry[];
}

function addToken(tokens: TokenEntry[], token: string, reason: string) {
	if (!tokens.some((entry) => entry.token === token)) {
		tokens.push({ token, reason });
	}
}

/**
 * Derive attributed, reviewable device and service suggestions from authorized saved
 * provider readings and recorded inventory without contacting any host or provider.
 */
export function buildSourceSuggestions(
	providers: Provider[],
	inventory: KnowledgeArchive["inventory"],
	now = Date.now(),
): SourceSuggestionsReport {
	const hosts = inventory.hosts ?? [];
	const services = inventory.services ?? [];
	const inv = indexInventory(hosts, services);
	const sources: SourceCoverageStatus[] = [];
	const candidates: InternalCandidate[] = [];

	// Reuse the Docker inventory model for port parsing and validated ServiceSuggestion shaping.
	const dockerModel = containerInventory(providers, services, now);
	const dockerSourceById = new Map(
		dockerModel.sources.map((source) => [source.id, source]),
	);
	const dockerRowsByProvider = new Map<string, typeof dockerModel.rows>();
	for (const row of dockerModel.rows) {
		pushMap(dockerRowsByProvider, row.providerId, row);
	}

	for (const provider of providers) {
		const domain = domainOfDriver(provider.driver);
		const reading = provider.reading;
		const health = connectionHealth(provider, now);
		const truncated =
			(reading?.items.length ?? 0) >= containerCap ||
			Boolean(reading?.items.some((item) => item.labels?.truncated === "true"));

		if (health.state === "unchecked" || !reading) {
			sources.push({
				providerId: provider.id,
				name: provider.name,
				driver: provider.driver,
				domain,
				state: "pending",
				candidateCount: 0,
				truncated: false,
				note:
					health.hint ?? "Not checked yet — select Check to read this source.",
			});
			continue;
		}
		if (health.state === "failed") {
			sources.push({
				providerId: provider.id,
				name: provider.name,
				driver: provider.driver,
				domain,
				state: "failed",
				checkedAt: reading.checkedAt,
				trigger: reading.trigger,
				candidateCount: 0,
				truncated: false,
				note:
					reading.detail ||
					health.hint ||
					"Last check failed. Earlier readings are not retained until a new check succeeds.",
			});
			continue;
		}
		const freshness: Exclude<ReadingFreshness, "missing"> =
			health.state === "ok"
				? "fresh"
				: Number.isFinite(Date.parse(reading.checkedAt)) &&
						now - Date.parse(reading.checkedAt) < -clockSkewMs
					? "clock-skew"
					: "stale";
		const stale = health.state !== "ok";

		const beforeCount = candidates.length;
		let sourceNote: string | undefined;

		if (provider.driver === "docker") {
			const rows = dockerRowsByProvider.get(provider.id) ?? [];
			const dockerSource = dockerSourceById.get(provider.id);
			for (const row of rows) {
				const matchedServices = matchServices(inv, {
					container: row.name,
					names: [row.name],
				});
				const uncertaintyReasons: string[] = [
					"Host device is not proven by the Docker connector — choose the host in Add Service.",
				];
				if (row.ports.length > 1) {
					uncertaintyReasons.push(
						"Multiple published TCP ports reported — choose the service port.",
					);
				} else if (!row.portsKnown) {
					uncertaintyReasons.push(
						"Published ports were not recorded in this Docker reading.",
					);
				}
				if (matchedServices.some((match) => match.certainty === "possible")) {
					uncertaintyReasons.push(
						"Matched by container or service name only — verify before treating as identical.",
					);
				}
				const id = `docker:${row.key}`;
				const hostPorts = [...new Set(row.ports.map((pair) => pair.host))];
				const singlePort =
					hostPorts.length === 1 ? String(hostPorts[0]) : undefined;
				const strongTokens: TokenEntry[] = [
					{
						token: `service:container:${row.name.toLowerCase()}`,
						reason: `Same container (${row.name})`,
					},
				];
				const validContainer = containerNamePattern.test(row.name)
					? row.name
					: undefined;
				const serviceDraft: ServiceSuggestionDraft | undefined = !stale
					? {
							key: id,
							sourceName: provider.name,
							driverLabel: driverLabels.docker,
							name: safeName(row.name),
							port: singlePort,
							container: validContainer,
							note: `From saved check of ${provider.name} (Docker): container ${row.name} (${portSummary(row.ports, row.portsKnown)}).`,
							caveats: uncertaintyReasons,
						}
					: undefined;
				candidates.push({
					strongTokens,
					suggestion: {
						id,
						dismissKey: hashDismissKey(id),
						kind: "service",
						domain: "compute",
						title: row.name,
						summary: [
							row.state ? `Container ${row.state}` : "Container",
							row.health ? `healthcheck ${row.health}` : undefined,
							portSummary(row.ports, row.portsKnown),
						]
							.filter(Boolean)
							.join(" · "),
						providerId: provider.id,
						sourceName: provider.name,
						driver: provider.driver,
						checkedAt: reading.checkedAt,
						trigger: reading.trigger,
						freshness,
						stale,
						observed: {
							container: row.name,
							image: row.image,
							port: row.ports.length
								? portSummary(row.ports, row.portsKnown)
								: undefined,
							state: row.state,
							detail: row.detail,
						},
						matchedHosts: [],
						matchedServices,
						inInventory: matchedServices.length > 0,
						duplicates: [],
						duplicateCount: 0,
						identity: "uncertain",
						uncertaintyReasons,
						dockerSuggestion: !stale ? row.suggestion : undefined,
						serviceDraft,
					},
				});
			}
			if (dockerSource?.truncated) {
				sourceNote =
					"Source reached the 200-item reading cap; more containers may exist.";
			}
		} else if (provider.driver === "tailscale") {
			for (const item of reading.items) {
				if (item.kind !== "device") continue;
				const parts = (item.detail ?? "")
					.split("·")
					.map((part) => part.trim())
					.filter(Boolean);
				const tailnetAddress =
					parts[0] && isIpLiteral(parts[0]) ? parts[0] : undefined;
				const os = tailnetAddress ? parts[1] : parts[0];
				const matchedHosts = matchHosts(inv, {
					ip: tailnetAddress,
					ipCertainty: "exact",
					ipReason: `Matches recorded Tailnet IP (${tailnetAddress})`,
					hostname: item.name,
					name: item.name,
				});
				const uncertaintyReasons: string[] = [
					"Tailnet address is not assumed to be a LAN admin IP — enter the private LAN address in Add Device.",
				];
				if (
					matchedHosts.length > 0 &&
					matchedHosts.every((match) => match.certainty === "possible")
				) {
					uncertaintyReasons.push(
						"Matched by hostname only — verify this is the same recorded device.",
					);
				}
				const id = `tailscale:${provider.id}:${item.id}`;
				const strongTokens: TokenEntry[] = [];
				if (tailnetAddress) {
					addToken(
						strongTokens,
						`device:tailnet:${tailnetAddress}`,
						`Same Tailnet address (${tailnetAddress})`,
					);
				}
				candidates.push({
					strongTokens,
					suggestion: {
						id,
						dismissKey: hashDismissKey(id),
						kind: "device",
						domain: "network",
						title: item.name,
						summary: [
							`Tailscale node (${item.status})`,
							os,
							tailnetAddress ? `Tailnet ${tailnetAddress}` : undefined,
						]
							.filter(Boolean)
							.join(" · "),
						providerId: provider.id,
						sourceName: provider.name,
						driver: provider.driver,
						checkedAt: reading.checkedAt,
						trigger: reading.trigger,
						freshness,
						stale,
						observed: {
							address: tailnetAddress,
							addressLabel: tailnetAddress ? "Tailnet address" : undefined,
							state: item.status,
							detail: item.detail,
						},
						matchedHosts,
						matchedServices: [],
						exactHost: uniqueExactHost(inv, matchedHosts),
						inInventory: matchedHosts.length > 0,
						duplicates: [],
						duplicateCount: 0,
						identity: "uncertain",
						uncertaintyReasons,
						deviceDraft: !stale
							? {
									key: id,
									sourceName: provider.name,
									driverLabel: driverLabels.tailscale,
									name: safeName(item.name),
									label: zoneLabelFor(item.name, inventory.domain),
									note: `From saved check of ${provider.name} (Tailscale): node ${item.name}${tailnetAddress ? ` (Tailnet ${tailnetAddress})` : ""}.`,
									caveats: uncertaintyReasons,
								}
							: undefined,
					},
				});
			}
		} else if (provider.driver === "pihole" || provider.driver === "adguard") {
			for (const item of reading.items) {
				if (
					item.kind !== "dns" ||
					item.status === "disabled" ||
					item.labels?.exception === "true"
				)
					continue;
				if (item.id.startsWith("cname:") || item.labels?.type === "CNAME") {
					const target = item.detail?.replace(/^CNAME\s+/i, "").trim();
					const domainName = item.name.trim().toLowerCase();
					const firstLabel = domainName.split(".")[0];
					const matchedServices = matchServices(inv, {
						domains: [domainName],
						names: firstLabel ? [firstLabel] : [],
					});
					const uncertaintyReasons = [
						"CNAME alias only — upstream device, IP, and port are not reported in DNS.",
					];
					const id = `${provider.driver}:${provider.id}:${item.id}`;
					const strongTokens: TokenEntry[] = [
						{
							token: `service:domain:${domainName}`,
							reason: `Same domain (${domainName})`,
						},
					];
					candidates.push({
						strongTokens,
						suggestion: {
							id,
							dismissKey: hashDismissKey(id),
							kind: "service",
							domain: "network",
							title: item.name,
							summary: target
								? `Local DNS CNAME → ${target}`
								: "Local DNS CNAME record",
							providerId: provider.id,
							sourceName: provider.name,
							driver: provider.driver,
							checkedAt: reading.checkedAt,
							trigger: reading.trigger,
							freshness,
							stale,
							observed: {
								domain: domainName,
								detail: item.detail,
								state: item.status,
							},
							matchedHosts: [],
							matchedServices,
							inInventory: matchedServices.length > 0,
							duplicates: [],
							duplicateCount: 0,
							identity: "uncertain",
							uncertaintyReasons,
							serviceDraft: !stale
								? {
										key: id,
										sourceName: provider.name,
										driverLabel: driverLabels[provider.driver],
										name: safeName(firstLabel || item.name),
										label: zoneLabelFor(domainName, inventory.domain),
										note: `From saved check of ${provider.name} (${driverLabels[provider.driver]}): CNAME ${domainName}${target ? ` → ${target}` : ""}.`,
										caveats: uncertaintyReasons,
									}
								: undefined,
						},
					});
					continue;
				}
				const rawIp = item.detail?.replace(/^AAAA\s+/i, "").trim();
				const ip = rawIp && isIpLiteral(rawIp) ? rawIp : undefined;
				const ipv4 = ip && isIpv4(ip) ? ip : undefined;
				const fqdn = item.name.trim().toLowerCase();
				const firstLabel = fqdn.split(".")[0];
				const matchedHosts = matchHosts(inv, {
					ip,
					hostname: fqdn,
					name: firstLabel,
				});
				const matchedServices = matchServices(inv, {
					domains: [fqdn],
					names: firstLabel ? [firstLabel] : [],
				});
				const uncertaintyReasons: string[] = [
					"Local DNS record could point to a reverse proxy, alias, or host — confirm before saving.",
				];
				if (!ip) {
					uncertaintyReasons.push(
						"No valid IP address was reported in this DNS record.",
					);
				} else if (!ipv4) {
					uncertaintyReasons.push(
						"IPv6 DNS record — Add Device requires an IPv4 address, so enter the IPv4 address manually.",
					);
				}
				const id = `${provider.driver}:${provider.id}:${item.id}`;
				const strongTokens: TokenEntry[] = [];
				if (ip) {
					addToken(strongTokens, `device:ip:${ip}`, `Same reported IP (${ip})`);
				}
				addToken(
					strongTokens,
					`service:domain:${fqdn}`,
					`Same domain (${fqdn})`,
				);
				candidates.push({
					strongTokens,
					suggestion: {
						id,
						dismissKey: hashDismissKey(id),
						kind: "device",
						domain: "network",
						title: item.name,
						summary: ip ? `Local DNS host → ${ip}` : "Local DNS host record",
						providerId: provider.id,
						sourceName: provider.name,
						driver: provider.driver,
						checkedAt: reading.checkedAt,
						trigger: reading.trigger,
						freshness,
						stale,
						observed: {
							address: ip,
							addressLabel: ip ? "DNS record address" : undefined,
							domain: fqdn,
							state: item.status,
							detail: item.detail,
						},
						matchedHosts,
						matchedServices,
						exactHost: uniqueExactHost(inv, matchedHosts),
						inInventory: matchedHosts.length > 0 || matchedServices.length > 0,
						duplicates: [],
						duplicateCount: 0,
						identity: "uncertain",
						uncertaintyReasons,
						deviceDraft: !stale
							? {
									key: id,
									sourceName: provider.name,
									driverLabel: driverLabels[provider.driver],
									name: safeName(firstLabel || item.name),
									ip: ipv4,
									label: zoneLabelFor(fqdn, inventory.domain),
									note: `From saved check of ${provider.name} (${driverLabels[provider.driver]}): local DNS ${fqdn}${ip ? ` → ${ip}` : ""}.`,
									caveats: uncertaintyReasons,
								}
							: undefined,
					},
				});
			}
		} else if (provider.driver === "npm" || provider.driver === "traefik") {
			for (const item of reading.items) {
				if (item.kind !== "route") continue;
				const domains = parseRouteDomains(item.name);
				const primaryDomain = domains[0];
				const firstLabel = primaryDomain?.split(".")[0];
				const routeDetail =
					provider.driver === "traefik"
						? item.labels?.upstream
						: (item.labels?.upstream ?? item.detail);
				const upstream = parseNpmUpstream(routeDetail);
				const matchedHosts = upstream.host
					? matchHosts(inv, {
							ip: isIpLiteral(upstream.host) ? upstream.host : undefined,
							hostname: isIpLiteral(upstream.host) ? undefined : upstream.host,
						})
					: [];
				const exactHost = uniqueExactHost(inv, matchedHosts);
				const matchedServices = matchServices(inv, {
					ip:
						upstream.host && isIpLiteral(upstream.host)
							? upstream.host
							: undefined,
					port: upstream.port,
					domains,
					names: firstLabel ? [firstLabel] : [],
				});
				const uncertaintyReasons: string[] = [];
				if (!upstream.host || !upstream.port) {
					uncertaintyReasons.push(
						"Upstream host and port could not be parsed cleanly from the saved proxy record.",
					);
				} else if (!exactHost) {
					uncertaintyReasons.push(
						`Proxy forward target (${upstream.host}:${upstream.port}) does not match a unique recorded device — choose the host in Add Service.`,
					);
				}
				if (domains.length > 1) {
					uncertaintyReasons.push(
						`Multiple domains (${domains.length}) share this proxy host entry.`,
					);
				}
				if (
					matchedServices.length > 0 &&
					matchedServices.every((match) => match.certainty === "possible")
				) {
					uncertaintyReasons.push(
						"Matched by name or host alias only — verify endpoint before treating as identical.",
					);
				}
				const id = `${provider.driver}:${provider.id}:${item.id}`;
				const strongTokens: TokenEntry[] = [];
				if (upstream.host && isIpLiteral(upstream.host) && upstream.port) {
					addToken(
						strongTokens,
						`service:endpoint:${upstream.host}:${upstream.port}`,
						`Same endpoint (${upstream.host}:${upstream.port})`,
					);
				}
				for (const domainName of domains) {
					addToken(
						strongTokens,
						`service:domain:${domainName}`,
						`Same domain (${domainName})`,
					);
				}
				candidates.push({
					strongTokens,
					suggestion: {
						id,
						dismissKey: hashDismissKey(id),
						kind: "service",
						domain: "network",
						title: primaryDomain ?? item.name,
						summary: [
							`Proxy route (${item.status})`,
							routeDetail,
							item.labels?.tls === "on" ? "TLS on" : undefined,
						]
							.filter(Boolean)
							.join(" · "),
						providerId: provider.id,
						sourceName: provider.name,
						driver: provider.driver,
						checkedAt: reading.checkedAt,
						trigger: reading.trigger,
						freshness,
						stale,
						observed: {
							address: upstream.host,
							addressLabel: upstream.host ? "Forward target" : undefined,
							port: upstream.port ? String(upstream.port) : undefined,
							domain: domains.join(", ") || undefined,
							state: item.status,
							detail: routeDetail,
						},
						matchedHosts,
						matchedServices,
						exactHost,
						inInventory: matchedServices.length > 0,
						duplicates: [],
						duplicateCount: 0,
						identity: uncertaintyReasons.length === 0 ? "matched" : "uncertain",
						uncertaintyReasons,
						serviceDraft: !stale
							? {
									key: id,
									sourceName: provider.name,
									driverLabel: driverLabels[provider.driver],
									name: safeName(firstLabel || item.name),
									hostId: exactHost?.id,
									port: upstream.port ? String(upstream.port) : undefined,
									scheme: upstream.scheme,
									label:
										domains.length === 1
											? zoneLabelFor(primaryDomain, inventory.domain)
											: undefined,
									note: `From saved check of ${provider.name} (${driverLabels[provider.driver]}): route ${item.name}${routeDetail ? ` → ${routeDetail}` : ""}.`,
									caveats: uncertaintyReasons,
								}
							: undefined,
					},
				});
			}
		} else if (provider.driver === "caddy") {
			for (const item of reading.items) {
				if (item.kind !== "route") continue;
				const domains = parseRouteDomains(item.name);
				const primaryDomain = domains[0];
				const firstLabel = primaryDomain?.split(".")[0];
				const matchedHosts = primaryDomain
					? matchHosts(inv, { hostname: primaryDomain })
					: [];
				const matchedServices = matchServices(inv, {
					domains,
					names: firstLabel ? [firstLabel] : [],
				});
				const uncertaintyReasons = [
					item.labels?.upstream
						? `Caddy forwards to ${item.labels.upstream} — confirm which device that is.`
						: "Caddy route lists the matched hostname only — upstream host and port are not included in this reading.",
				];
				const id = `caddy:${provider.id}:${item.id}`;
				const strongTokens: TokenEntry[] = [];
				for (const domainName of domains) {
					addToken(
						strongTokens,
						`service:domain:${domainName}`,
						`Same domain (${domainName})`,
					);
				}
				candidates.push({
					strongTokens,
					suggestion: {
						id,
						dismissKey: hashDismissKey(id),
						kind: "service",
						domain: "network",
						title: primaryDomain ?? item.name,
						summary: [
							"Caddy route",
							item.detail ? `listen ${item.detail}` : undefined,
							item.labels?.server ? `server ${item.labels.server}` : undefined,
						]
							.filter(Boolean)
							.join(" · "),
						providerId: provider.id,
						sourceName: provider.name,
						driver: provider.driver,
						checkedAt: reading.checkedAt,
						trigger: reading.trigger,
						freshness,
						stale,
						observed: {
							domain: domains.join(", ") || undefined,
							state: item.status,
							detail: item.detail,
						},
						matchedHosts,
						matchedServices,
						inInventory: matchedServices.length > 0,
						duplicates: [],
						duplicateCount: 0,
						identity: "uncertain",
						uncertaintyReasons,
						serviceDraft: !stale
							? {
									key: id,
									sourceName: provider.name,
									driverLabel: driverLabels.caddy,
									name: safeName(firstLabel || item.name),
									label:
										domains.length === 1
											? zoneLabelFor(primaryDomain, inventory.domain)
											: undefined,
									note: `From saved check of ${provider.name} (Caddy): route ${item.name}.`,
									caveats: uncertaintyReasons,
								}
							: undefined,
					},
				});
			}
		} else if (provider.driver === "technitium") {
			const endpoint = parseUrlEndpoint(provider.baseUrl);
			const matchedHosts = endpoint.hostname
				? matchHosts(inv, {
						ip: endpoint.isIp ? endpoint.hostname : undefined,
						hostname: endpoint.isIp ? undefined : endpoint.hostname,
					})
				: [];
			const exactHost = uniqueExactHost(inv, matchedHosts);
			const matchedServices = matchServices(inv, {
				ip: endpoint.isIp ? endpoint.hostname : undefined,
				port: endpoint.port,
				domains: endpoint.hostname && !endpoint.isIp ? [endpoint.hostname] : [],
				names: [provider.name, "technitium"],
			});
			const zoneCount = reading.items.filter(
				(item) => item.kind === "dns" && !item.id.startsWith("record:"),
			).length;
			const uncertaintyReasons: string[] = [
				"Only the DNS service is suggested here — its zone records are not listed as devices.",
			];
			if (!exactHost) {
				uncertaintyReasons.push(
					"Saved connection address does not match a unique recorded device — choose or add the host in Add Service.",
				);
			}
			const id = `technitium:${provider.id}:service`;
			const strongTokens: TokenEntry[] = [];
			if (endpoint.isIp && endpoint.hostname && endpoint.port) {
				addToken(
					strongTokens,
					`service:endpoint:${endpoint.hostname}:${endpoint.port}`,
					`Same endpoint (${endpoint.hostname}:${endpoint.port})`,
				);
			}
			candidates.push({
				strongTokens,
				suggestion: {
					id,
					dismissKey: hashDismissKey(id),
					kind: "service",
					domain: "network",
					title: provider.name,
					summary: `${driverLabels.technitium} · ${zoneCount} ${zoneCount === 1 ? "zone" : "zones"} in saved reading`,
					providerId: provider.id,
					sourceName: provider.name,
					driver: provider.driver,
					checkedAt: reading.checkedAt,
					trigger: reading.trigger,
					freshness,
					stale,
					observed: {
						address: endpoint.hostname,
						addressLabel: "Saved connection host",
						port: endpoint.port ? String(endpoint.port) : undefined,
						state: "confirmed",
						detail:
							zoneCount > 0
								? `${zoneCount} DNS ${zoneCount === 1 ? "zone" : "zones"}`
								: reading.detail,
					},
					matchedHosts,
					matchedServices,
					exactHost,
					inInventory: matchedServices.length > 0,
					duplicates: [],
					duplicateCount: 0,
					identity: "uncertain",
					uncertaintyReasons,
					serviceDraft: !stale
						? {
								key: id,
								sourceName: provider.name,
								driverLabel: driverLabels.technitium,
								name: safeName(provider.name),
								category: "DNS",
								hostId: exactHost?.id,
								port: endpoint.port ? String(endpoint.port) : undefined,
								scheme: endpoint.scheme,
								note: `From saved check of ${provider.name} (Technitium DNS): ${zoneCount} DNS ${zoneCount === 1 ? "zone" : "zones"}.`,
								caveats: uncertaintyReasons,
							}
						: undefined,
				},
			});
			sourceNote =
				"Service only — individual DNS records are not suggested as devices.";
		} else if (provider.driver === "home-assistant") {
			const endpoint = parseUrlEndpoint(provider.baseUrl);
			const matchedHosts = endpoint.hostname
				? matchHosts(inv, {
						ip: endpoint.isIp ? endpoint.hostname : undefined,
						hostname: endpoint.isIp ? undefined : endpoint.hostname,
					})
				: [];
			const exactHost = uniqueExactHost(inv, matchedHosts);
			const matchedServices = matchServices(inv, {
				ip: endpoint.isIp ? endpoint.hostname : undefined,
				port: endpoint.port,
				domains: endpoint.hostname && !endpoint.isIp ? [endpoint.hostname] : [],
				names: [provider.name, "home-assistant", "homeassistant"],
			});
			const groups = reading.items.filter((item) => !isHomeEntity(item));
			const entityHighlights = groups
				.slice(0, 3)
				.map((item) => `${item.name} (${item.status})`)
				.join(", ");
			const uncertaintyReasons: string[] = [
				"Smart-home devices are listed under Smart home and are not suggested one by one.",
			];
			if (!exactHost) {
				uncertaintyReasons.push(
					"Saved connection address does not match a unique recorded device — choose or add the host in Add Service.",
				);
			}
			if (
				matchedServices.length > 0 &&
				matchedServices.every((match) => match.certainty === "possible")
			) {
				uncertaintyReasons.push(
					"Matched by name or host alias only — verify endpoint before treating as identical.",
				);
			}
			const id = `home-assistant:${provider.id}:service`;
			const strongTokens: TokenEntry[] = [];
			if (endpoint.isIp && endpoint.hostname && endpoint.port) {
				addToken(
					strongTokens,
					`service:endpoint:${endpoint.hostname}:${endpoint.port}`,
					`Same endpoint (${endpoint.hostname}:${endpoint.port})`,
				);
			}
			candidates.push({
				strongTokens,
				suggestion: {
					id,
					dismissKey: hashDismissKey(id),
					kind: "service",
					domain: "smart-home",
					title: provider.name,
					summary: entityHighlights
						? `Home Assistant · ${entityHighlights}`
						: "Home Assistant · Confirmed check with no returned entities",
					providerId: provider.id,
					sourceName: provider.name,
					driver: provider.driver,
					checkedAt: reading.checkedAt,
					trigger: reading.trigger,
					freshness,
					stale,
					observed: {
						address: endpoint.hostname,
						addressLabel: "Saved connection host",
						port: endpoint.port ? String(endpoint.port) : undefined,
						state: `${groups.length} ${groups.length === 1 ? "group" : "groups"}`,
						detail: entityHighlights || reading.detail,
					},
					matchedHosts,
					matchedServices,
					exactHost,
					inInventory: matchedServices.length > 0,
					duplicates: [],
					duplicateCount: 0,
					identity: "uncertain",
					uncertaintyReasons,
					serviceDraft: !stale
						? {
								key: id,
								sourceName: provider.name,
								driverLabel: driverLabels["home-assistant"],
								name: safeName(provider.name),
								category: "Smart home",
								hostId: exactHost?.id,
								port: endpoint.port ? String(endpoint.port) : undefined,
								scheme: endpoint.scheme,
								note: `From saved check of ${provider.name} (Home Assistant): ${entityHighlights || "confirmed reading"}.`,
								caveats: uncertaintyReasons,
							}
						: undefined,
				},
			});
		} else if (mediaDrivers.has(provider.driver)) {
			const endpoint = parseUrlEndpoint(provider.baseUrl);
			const matchedHosts = endpoint.hostname
				? matchHosts(inv, {
						ip: endpoint.isIp ? endpoint.hostname : undefined,
						hostname: endpoint.isIp ? undefined : endpoint.hostname,
					})
				: [];
			const exactHost = uniqueExactHost(inv, matchedHosts);
			const matchedServices = matchServices(inv, {
				ip: endpoint.isIp ? endpoint.hostname : undefined,
				port: endpoint.port,
				domains: endpoint.hostname && !endpoint.isIp ? [endpoint.hostname] : [],
				names: [provider.name, provider.driver],
			});
			const uncertaintyReasons: string[] = [];
			if (!exactHost) {
				uncertaintyReasons.push(
					"Saved connection address does not match a unique recorded device — choose or add the host in Add Service.",
				);
			}
			if (!endpoint.port) {
				uncertaintyReasons.push(
					"No explicit port in the saved connection URL — enter the service port in Add Service.",
				);
			}
			if (
				matchedServices.length > 0 &&
				matchedServices.every((match) => match.certainty === "possible")
			) {
				uncertaintyReasons.push(
					"Matched by name or host alias only — verify endpoint before treating as identical.",
				);
			}
			const id = `media:${provider.id}:service`;
			const strongTokens: TokenEntry[] = [];
			if (endpoint.isIp && endpoint.hostname && endpoint.port) {
				addToken(
					strongTokens,
					`service:endpoint:${endpoint.hostname}:${endpoint.port}`,
					`Same endpoint (${endpoint.hostname}:${endpoint.port})`,
				);
			}
			const category = mediaCategoryByDriver[provider.driver] ?? "Media";
			candidates.push({
				strongTokens,
				suggestion: {
					id,
					dismissKey: hashDismissKey(id),
					kind: "service",
					domain: "media",
					title: provider.name,
					summary: `${driverLabels[provider.driver]} · ${summarizeReadingItems(provider.driver, reading.items)}`,
					providerId: provider.id,
					sourceName: provider.name,
					driver: provider.driver,
					checkedAt: reading.checkedAt,
					trigger: reading.trigger,
					freshness,
					stale,
					observed: {
						address: endpoint.hostname,
						addressLabel: "Saved connection host",
						port: endpoint.port ? String(endpoint.port) : undefined,
						state: "confirmed",
						detail: summarizeReadingItems(provider.driver, reading.items),
					},
					matchedHosts,
					matchedServices,
					exactHost,
					inInventory: matchedServices.length > 0,
					duplicates: [],
					duplicateCount: 0,
					identity: uncertaintyReasons.length === 0 ? "matched" : "uncertain",
					uncertaintyReasons,
					serviceDraft: !stale
						? {
								key: id,
								sourceName: provider.name,
								driverLabel: driverLabels[provider.driver],
								name: safeName(provider.name),
								category,
								hostId: exactHost?.id,
								port: endpoint.port ? String(endpoint.port) : undefined,
								scheme: endpoint.scheme,
								note: `From saved check of ${provider.name} (${driverLabels[provider.driver]}): ${summarizeReadingItems(provider.driver, reading.items)}.`,
								caveats: uncertaintyReasons,
							}
						: undefined,
				},
			});
		} else if (provider.driver === "beszel") {
			for (const item of reading.items) {
				if (item.kind !== "device") continue;
				const rawHost = item.labels?.host?.trim();
				const ip = rawHost && isIpLiteral(rawHost) ? rawHost : undefined;
				const ipv4 = ip && isIpv4(ip) ? ip : undefined;
				const hostname = rawHost && !ip ? rawHost.toLowerCase() : undefined;
				const matchedHosts = matchHosts(inv, {
					ip,
					hostname,
					name: item.name,
				});
				const uncertaintyReasons: string[] = [
					"Beszel agent host address may differ from the device's LAN admin address — verify before saving.",
				];
				if (!ipv4) {
					uncertaintyReasons.push(
						"No IPv4 address was reported for this monitored system — enter the private LAN IPv4 address in Add Device.",
					);
				}
				const id = `beszel:${provider.id}:${item.id}`;
				const strongTokens: TokenEntry[] = [];
				if (ip) {
					addToken(strongTokens, `device:ip:${ip}`, `Same reported IP (${ip})`);
				}
				candidates.push({
					strongTokens,
					suggestion: {
						id,
						dismissKey: hashDismissKey(id),
						kind: "device",
						domain: "compute",
						title: item.name,
						summary: [`Beszel system (${item.status})`, item.detail]
							.filter(Boolean)
							.join(" · "),
						providerId: provider.id,
						sourceName: provider.name,
						driver: provider.driver,
						checkedAt: reading.checkedAt,
						trigger: reading.trigger,
						freshness,
						stale,
						observed: {
							address: ip ?? hostname,
							addressLabel: rawHost ? "Beszel agent host" : undefined,
							state: item.status,
							detail: item.detail,
						},
						matchedHosts,
						matchedServices: [],
						exactHost: uniqueExactHost(inv, matchedHosts),
						inInventory: matchedHosts.length > 0,
						duplicates: [],
						duplicateCount: 0,
						identity: "uncertain",
						uncertaintyReasons,
						deviceDraft: !stale
							? {
									key: id,
									sourceName: provider.name,
									driverLabel: driverLabels.beszel,
									name: safeName(item.name),
									ip: ipv4,
									label: zoneLabelFor(hostname ?? item.name, inventory.domain),
									note: `From saved check of ${provider.name} (Beszel): system ${item.name}${item.detail ? ` (${item.detail})` : ""}.`,
									caveats: uncertaintyReasons,
								}
							: undefined,
					},
				});
			}
		} else if (provider.driver === "synology" || provider.driver === "ugreen") {
			const endpoint = parseUrlEndpoint(provider.baseUrl);
			const matchedHosts = matchHosts(inv, {
				ip: endpoint.isIp ? endpoint.hostname : undefined,
				ipCertainty: "possible",
				ipReason: `Same address as saved export (${endpoint.hostname}) — export may run on another host`,
				name: provider.name,
			});
			const driveCount = reading.items.filter(
				(item) => item.kind === "drive",
			).length;
			const uncertaintyReasons = [
				"Saved NAS export address may be an exporter host rather than the NAS admin IP — enter and verify the device address in Add Device.",
			];
			const id = `nas:${provider.id}:device`;
			candidates.push({
				strongTokens: [],
				suggestion: {
					id,
					dismissKey: hashDismissKey(id),
					kind: "device",
					domain: "compute",
					title: provider.name,
					summary: `${driverLabels[provider.driver]} export · ${driveCount} storage ${driveCount === 1 ? "item" : "items"}`,
					providerId: provider.id,
					sourceName: provider.name,
					driver: provider.driver,
					checkedAt: reading.checkedAt,
					trigger: reading.trigger,
					freshness,
					stale,
					observed: {
						address: endpoint.hostname,
						addressLabel: "Saved export host (not assumed to be NAS admin IP)",
						state: "confirmed",
						detail: reading.detail || `${driveCount} exported storage items`,
					},
					matchedHosts,
					matchedServices: [],
					inInventory: matchedHosts.length > 0,
					duplicates: [],
					duplicateCount: 0,
					identity: "uncertain",
					uncertaintyReasons,
					deviceDraft: !stale
						? {
								key: id,
								sourceName: provider.name,
								driverLabel: driverLabels[provider.driver],
								name: safeName(provider.name),
								profile:
									provider.driver === "synology" ? "synology" : "generic",
								note: `From saved ${driverLabels[provider.driver]} export (${provider.name}): ${driveCount} storage ${driveCount === 1 ? "item" : "items"}.`,
								caveats: uncertaintyReasons,
							}
						: undefined,
				},
			});
		}

		const candidateCount = candidates.length - beforeCount;
		const freshnessNote = health.state === "stale" ? health.hint : undefined;
		sources.push({
			providerId: provider.id,
			name: provider.name,
			driver: provider.driver,
			domain,
			state:
				freshness === "clock-skew"
					? "clock-skew"
					: freshness === "stale"
						? "stale"
						: candidateCount > 0
							? "ready"
							: "no-candidates",
			checkedAt: reading.checkedAt,
			trigger: reading.trigger,
			candidateCount,
			truncated,
			note:
				freshnessNote ??
				sourceNote ??
				(truncated
					? "Source reached the 200-item reading cap; more items may exist."
					: undefined),
		});
	}

	// O(N) indexed duplicate linking using strong identity tokens only, with bounded per-item details.
	const tokenIndex = new Map<
		string,
		{ candidate: InternalCandidate; reason: string }[]
	>();
	for (const candidate of candidates) {
		for (const entry of candidate.strongTokens) {
			pushMap(tokenIndex, entry.token, { candidate, reason: entry.reason });
		}
	}

	for (const candidate of candidates) {
		const seenPeers = new Set<string>();
		let maxBucketPeers = 0;
		for (const entry of candidate.strongTokens) {
			const bucket = tokenIndex.get(entry.token);
			if (!bucket || bucket.length <= 1) continue;
			maxBucketPeers = Math.max(maxBucketPeers, bucket.length - 1);
			// Inspect at most MAX_DUPLICATES_PER_ITEM + 1 peers per bucket to guarantee O(N) runtime.
			const scanLimit = Math.min(bucket.length, MAX_DUPLICATES_PER_ITEM + 1);
			for (let k = 0; k < scanLimit; k += 1) {
				const peer = bucket[k].candidate.suggestion;
				if (peer.id === candidate.suggestion.id || seenPeers.has(peer.id)) {
					continue;
				}
				seenPeers.add(peer.id);
				if (candidate.suggestion.duplicates.length < MAX_DUPLICATES_PER_ITEM) {
					candidate.suggestion.duplicates.push({
						id: peer.id,
						title: peer.title,
						sourceName: peer.sourceName,
						driver: peer.driver,
						reason: entry.reason,
					});
				}
			}
		}
		candidate.suggestion.duplicateCount = Math.max(
			seenPeers.size,
			maxBucketPeers,
		);
	}

	const suggestions = candidates.map((entry) => entry.suggestion);
	const byDomain: Record<SuggestionDomain, number> = {
		network: 0,
		media: 0,
		compute: 0,
		"smart-home": 0,
	};
	for (const item of suggestions) {
		byDomain[item.domain] += 1;
	}

	return {
		suggestions,
		sources,
		counts: {
			total: suggestions.length,
			duplicates: suggestions.filter(
				(item) => item.inInventory || item.duplicateCount > 0,
			).length,
			uncertain: suggestions.filter((item) => item.identity === "uncertain")
				.length,
			stale: suggestions.filter((item) => item.stale).length,
			byDomain,
		},
	};
}

/** Filter suggestions by domain, view bucket (including dismissed), and text search. */
export function filterSourceSuggestions(
	suggestions: SourceSuggestion[],
	options: {
		domain: "all" | SuggestionDomain;
		view: SuggestionViewFilter;
		query: string;
		dismissedKeys: ReadonlySet<string>;
	},
): SourceSuggestion[] {
	const needle = options.query.trim().toLowerCase();
	return suggestions.filter((item) => {
		const isDismissed = options.dismissedKeys.has(item.dismissKey);
		if (options.view === "dismissed") {
			if (!isDismissed) return false;
		} else {
			if (isDismissed) return false;
			if (
				options.view === "duplicates" &&
				!item.inInventory &&
				item.duplicateCount === 0
			) {
				return false;
			}
			if (options.view === "uncertain" && item.identity !== "uncertain") {
				return false;
			}
			if (options.view === "stale" && !item.stale) {
				return false;
			}
		}
		if (options.domain !== "all" && item.domain !== options.domain) {
			return false;
		}
		if (!needle) return true;
		return [
			item.title,
			item.summary,
			item.sourceName,
			driverLabels[item.driver],
			suggestionDomainLabels[item.domain],
			item.kind,
			item.observed.address,
			item.observed.domain,
			item.observed.container,
			item.observed.image,
			...item.matchedHosts.map((match) => match.record.name),
			...item.matchedServices.map((match) => match.record.name),
			...item.duplicates.map((dup) => `${dup.title} ${dup.sourceName}`),
		]
			.filter(Boolean)
			.some((value) => value?.toLowerCase().includes(needle));
	});
}

/** Build detailed provenance, last-seen, match, and caveat fields for Ancharr's Details dialog. */
export function suggestionFields(suggestion: SourceSuggestion): Fields {
	const extraDuplicates =
		suggestion.duplicateCount - suggestion.duplicates.length;
	return [
		["Suggested type", suggestion.kind === "device" ? "Device" : "Service"],
		["Domain", suggestionDomainLabels[suggestion.domain]],
		["Source", `${suggestion.sourceName} (${driverLabels[suggestion.driver]})`],
		[
			"Last seen",
			`${formatCheckedAt(suggestion.checkedAt)}${
				suggestion.freshness === "clock-skew"
					? " · Check time is unclear"
					: suggestion.stale
						? " · Stale"
						: ""
			}${suggestion.trigger ? ` · ${suggestion.trigger} check` : ""}`,
		],
		[
			suggestion.observed.addressLabel ?? "Observed address",
			suggestion.observed.address,
		],
		["Observed port", suggestion.observed.port],
		["Observed domain", suggestion.observed.domain],
		["Container", suggestion.observed.container],
		["Image", suggestion.observed.image],
		["Observed state", suggestion.observed.state],
		["Reading detail", suggestion.observed.detail],
		[
			"Matching devices",
			suggestion.matchedHosts.length
				? suggestion.matchedHosts
						.map((match) => `${match.record.name} — ${match.reason}`)
						.join("\n")
				: "None matched in inventory",
		],
		[
			"Matching services",
			suggestion.matchedServices.length
				? suggestion.matchedServices
						.map((match) => `${match.record.name} — ${match.reason}`)
						.join("\n")
				: "None matched in inventory",
		],
		[
			"Other source sightings",
			suggestion.duplicates.length
				? [
						...suggestion.duplicates.map(
							(dup) => `${dup.title} in ${dup.sourceName} (${dup.reason})`,
						),
						...(extraDuplicates > 0
							? [`+${extraDuplicates} more matching source sightings`]
							: []),
					].join("\n")
				: undefined,
		],
		[
			"Identity caveats",
			suggestion.uncertaintyReasons.length
				? suggestion.uncertaintyReasons.join("\n")
				: "Exact recorded match",
		],
		[
			"Save behavior",
			"Review only · Nothing is saved or probed until you approve in Add Device or Add Service.",
		],
	];
}

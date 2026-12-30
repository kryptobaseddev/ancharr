import {
	classifyTransferStatus,
	type DownloadOperation,
	extractDownloadTransferId,
	isSupportedDownloadDriver,
} from "#/lib/adapters/download-control";
import {
	type Driver,
	driverLabels,
	MEDIA_AUTOMATION_DRIVERS,
	type Provider,
	type ReadingItem,
} from "#/lib/adapters/providers";
import type { SearchList } from "#/lib/inventory-search";
import { type ConnectionHealth, connectionHealth } from "./connection-health";

export const mediaRequestsQueryRoot = ["media-requests"] as const;
export const mediaRequestsQueryKey = (userId?: string) =>
	[...mediaRequestsQueryRoot, userId ?? "current"] as const;

export const downloadsControlQueryRoot = ["downloads-control"] as const;
export const downloadsControlQueryKey = (userId?: string) =>
	[...downloadsControlQueryRoot, userId ?? "current"] as const;

/** Drivers that report active playback streams. */
export const MEDIA_STREAM_DRIVERS: readonly Driver[] = [
	"plex",
	"tautulli",
	"jellyfin",
];

export { MEDIA_AUTOMATION_DRIVERS };

/** Dedicated download client drivers. */
export const DOWNLOAD_CLIENT_DRIVERS: readonly Driver[] = [
	"sabnzbd",
	"nzbget",
	"qbittorrent",
];

/** Drivers that contribute transfer items or queue summaries to Downloads. */
export const QUEUE_SOURCE_DRIVERS: readonly Driver[] = [
	"sabnzbd",
	"nzbget",
	"qbittorrent",
	"radarr",
	"sonarr",
	"lidarr",
];

/** Managers that report their history and the download each queue entry belongs to. */
export const ARR_DRIVERS: readonly Driver[] = ["radarr", "sonarr", "lidarr"];

/** Drivers that report pending media requests. */
export const REQUEST_DRIVERS: readonly Driver[] = ["overseerr"];

/** All media-group drivers across Media, Downloads, and Requests. */
export const ALL_MEDIA_DRIVERS: readonly Driver[] = [
	...MEDIA_STREAM_DRIVERS,
	...MEDIA_AUTOMATION_DRIVERS,
	...DOWNLOAD_CLIENT_DRIVERS,
	...REQUEST_DRIVERS,
];

export type TransferState =
	| "paused"
	| "active"
	| "queued"
	| "warning"
	| "unknown";

export interface MediaSourceStatus {
	provider: Provider;
	health: ConnectionHealth;
}

export interface MediaReadingEntry {
	id: string;
	provider: Provider;
	health: ConnectionHealth;
	item: ReadingItem;
	checkedAt: string;
	stale: boolean;
}

export interface TransferEntry extends MediaReadingEntry {
	transferState: TransferState;
}

export interface PendingRequestEntry extends MediaReadingEntry {
	requestId: number | null;
	mediaType: "movie" | "tv" | null;
	tmdbId: number | null;
}

export {
	classifyTransferStatus,
	type DownloadOperation,
	extractDownloadTransferId,
	isSupportedDownloadDriver,
};

export type TransferControlCapability =
	| {
			supported: true;
			operation: DownloadOperation;
			reason: string;
	  }
	| {
			supported: false;
			reason: string;
	  };

/**
 * Policy boundary for signed-in per-download pause/resume controls.
 * Shares the exact server classifier (`download_control_transfer`):
 * admin-only, SABnzbd/NZBGet only, opt-in per connection (off by default),
 * and restricted to driver-specific pausable/paused statuses with a verified transfer ID.
 */
export function transferControlCapability(
	provider: Pick<Provider, "driver" | "name">,
	isAdmin: boolean,
	options?: {
		controlsEnabled?: boolean;
		controlsUnavailable?: boolean;
		status?: string;
		transferId?: string | null;
	},
): TransferControlCapability {
	if (!isAdmin) {
		return {
			supported: false,
			reason: "Read-only view. Transfer controls are unavailable to members.",
		};
	}
	const clientLabel = driverLabels[provider.driver];
	if (!isSupportedDownloadDriver(provider.driver)) {
		return {
			supported: false,
			reason: `Per-download pause and resume are only supported for SABnzbd and NZBGet connections. Manage transfers in ${clientLabel}.`,
		};
	}
	if (options?.controlsUnavailable) {
		return {
			supported: false,
			reason:
				"Download control settings could not be loaded from Ancharr. Select Refresh and try again.",
		};
	}
	if (!options?.controlsEnabled) {
		return {
			supported: false,
			reason: `Download controls are off for ${provider.name}. Turn on download controls above to propose pause or resume.`,
		};
	}
	if (!options.transferId) {
		return {
			supported: false,
			reason: `Transfer has no verified ${clientLabel} ID in the last check; select Check in Connections and try again.`,
		};
	}
	const controlState = classifyTransferStatus(
		provider.driver,
		options.status ?? "",
	);
	if (controlState === "paused") {
		return {
			supported: true,
			operation: "resume",
			reason: `Propose resuming this transfer in ${provider.name} (requires admin confirmation).`,
		};
	}
	if (controlState === "pausable") {
		return {
			supported: true,
			operation: "pause",
			reason: `Propose pausing this transfer in ${provider.name} (requires admin confirmation).`,
		};
	}
	return {
		supported: false,
		reason: `Transfer cannot be paused or resumed in its current state. Manage transfers in ${clientLabel}.`,
	};
}

/** Classify transfer status text strictly from a confirmed provider reading. */
export function classifyTransferState(status: string): TransferState {
	const text = status.trim().toLowerCase();
	if (!text) return "unknown";
	if (/pause|stop|hold/.test(text)) return "paused";
	if (/error|fail|warn|stall|block|importpending/.test(text)) return "warning";
	if (/queue|wait|delay|pending/.test(text)) return "queued";
	if (/download|active|grab|fetch|run|import|extract|verify|moving/.test(text))
		return "active";
	return "unknown";
}

/** Assess freshness and health of saved providers matching a driver set. */
export function summarizeMediaSources(
	providers: readonly Provider[],
	allowedDrivers: readonly Driver[],
	now = Date.now(),
): MediaSourceStatus[] {
	const allowed = new Set<Driver>(allowedDrivers);
	return providers
		.filter((provider) => allowed.has(provider.driver))
		.map((provider) => ({
			provider,
			health: connectionHealth(provider, now),
		}));
}

function collectByKind(
	sources: readonly MediaSourceStatus[],
	kinds: readonly ReadingItem["kind"][],
): MediaReadingEntry[] {
	const allowed = new Set(kinds);
	return sources.flatMap(({ provider, health }) => {
		const reading = provider.reading;
		if (!reading?.ok) return [];
		const stale = health.state === "stale";
		return reading.items
			.filter((item) => allowed.has(item.kind))
			.map((item) => ({
				id: `${provider.id}:${item.kind}:${item.id}`,
				provider,
				health,
				item,
				checkedAt: reading.checkedAt,
				stale,
			}));
	});
}

/** Active playback streams from confirmed Plex/Tautulli readings. */
export function collectStreams(
	providers: readonly Provider[],
	now = Date.now(),
): { sources: MediaSourceStatus[]; streams: MediaReadingEntry[] } {
	const sources = summarizeMediaSources(providers, MEDIA_STREAM_DRIVERS, now);
	return {
		sources,
		streams: collectByKind(sources, ["stream"]),
	};
}

/** Library totals. Tautulli repeats what its Plex reports, so the same library is listed once. */
export function collectLibraries(
	providers: readonly Provider[],
	now = Date.now(),
): MediaReadingEntry[] {
	const all = collectByKind(
		summarizeMediaSources(providers, MEDIA_STREAM_DRIVERS, now),
		["library"],
	);
	// The same number, name and total: another server's "Movies" stays listed beside it.
	const same = ({ item }: MediaReadingEntry) =>
		[item.id.split(":").at(-1), item.name, item.status].join("\n");
	const inPlex = new Set(
		all.filter(({ provider }) => provider.driver === "plex").map(same),
	);
	return all.filter(
		(entry) => entry.provider.driver !== "tautulli" || !inPlex.has(same(entry)),
	);
}

/** What Prowlarr and Bazarr count, from the last successful check: "Indexers: 12 enabled". */
export function appCounts({
	driver,
	reading,
}: Pick<Provider, "driver" | "reading">): string | undefined {
	if (!reading?.ok || !["prowlarr", "bazarr"].includes(driver))
		return undefined;
	return (
		reading.items
			.filter(({ kind }) => kind === "library")
			.map(({ name, status }) => `${name}: ${status}`)
			.join(" · ") || undefined
	);
}

/** Confirmed transfers and downloader queue summaries for the Downloads screen. */
export function collectDownloads(
	providers: readonly Provider[],
	now = Date.now(),
): {
	sources: MediaSourceStatus[];
	/** One entry per download. */
	transfers: TransferEntry[];
	/** Every entry the apps report, for the way of one download. */
	reported: TransferEntry[];
	queueSummaries: MediaReadingEntry[];
	counts: Record<TransferState, number>;
} {
	const sources = summarizeMediaSources(providers, QUEUE_SOURCE_DRIVERS, now);
	const reported: TransferEntry[] = collectByKind(sources, ["transfer"]).map(
		(entry) => ({
			...entry,
			transferState: classifyTransferState(entry.item.status),
		}),
	);
	const downloadClients = sources.filter(({ provider }) =>
		DOWNLOAD_CLIENT_DRIVERS.includes(provider.driver),
	);
	// The download app knows its own download best. A manager that needs attention, or was asked
	// more recently, has something else to say and stays.
	const inClient = new Map(
		reported
			.filter(({ provider }) =>
				DOWNLOAD_CLIENT_DRIVERS.includes(provider.driver),
			)
			.map((entry) => [downloadKey(entry), entry]),
	);
	const transfers = reported.filter((entry) => {
		if (!ARR_DRIVERS.includes(entry.provider.driver)) return true;
		const key = downloadKey(entry);
		const client = key ? inClient.get(key) : undefined;
		return (
			!client ||
			entry.transferState === "warning" ||
			(client.stale && !entry.stale)
		);
	});
	const queueSummaries = collectByKind(downloadClients, ["service"]);
	const counts: Record<TransferState, number> = {
		active: 0,
		paused: 0,
		queued: 0,
		warning: 0,
		unknown: 0,
	};
	for (const transfer of transfers) counts[transfer.transferState] += 1;
	return { sources, transfers, reported, queueSummaries, counts };
}

/** Every state a transfer can be in, in the order the queue offers them as filters. */
export const transferStates = [
	"active",
	"paused",
	"queued",
	"warning",
	"unknown",
] as const satisfies readonly TransferState[];

/** A transfer as the Downloads queue lists, searches and filters it. */
export interface DownloadQueueRow {
	id: string;
	name: string;
	source: string;
	status: string;
	state: TransferState;
}

export function downloadQueueRow(entry: TransferEntry): DownloadQueueRow {
	return {
		id: entry.id,
		name: entry.item.name,
		source: `${entry.provider.name} ${driverLabels[entry.provider.driver]}`,
		// What the queue shows beside a transfer: its status, the time left and the app's own note.
		status: [entry.item.status, entry.item.labels?.timeLeft, entry.item.detail]
			.filter(Boolean)
			.join(" "),
		state: entry.transferState,
	};
}

/** The Downloads queue, one row per download, in the order the page lists them. */
export function downloadQueueRows(
	providers: readonly Provider[],
	now = Date.now(),
): DownloadQueueRow[] {
	return collectDownloads(providers, now).transfers.map(downloadQueueRow);
}

/** What the Downloads queue searches and filters by. /api/kb and the agent tools use it too. */
export const downloadSearch: SearchList<DownloadQueueRow> = {
	label: "Download queue from the latest confirmed checks",
	id: (row) => row.id,
	fields: {
		name: { label: "Title", type: "text", read: (row) => row.name },
		source: { label: "Source", type: "text", read: (row) => row.source },
		status: { label: "Status", type: "text", read: (row) => row.status },
		state: {
			label: "State",
			type: "choice",
			values: transferStates,
			unsearched: true,
			read: (row) => row.state,
		},
	},
};

/** Download starts and completed library imports reported by Radarr, Sonarr or Lidarr. */
export function collectQueueHistory(
	providers: readonly Provider[],
	now = Date.now(),
): MediaReadingEntry[] {
	return collectByKind(summarizeMediaSources(providers, ARR_DRIVERS, now), [
		"activity",
	]).sort((a, b) =>
		(b.item.labels?.at ?? "").localeCompare(a.item.labels?.at ?? ""),
	);
}

export interface TransferPathSegment {
	role: "Manager" | "Download app" | "Device" | "Library folder";
	value: string;
}

/** The address of a device, never a name: that can be a proxy or a container. */
function deviceAddress(provider: Provider): string | undefined {
	try {
		const { hostname } = new URL(provider.baseUrl);
		return /^\d+(?:\.\d+){3}$/.test(hostname) && !hostname.startsWith("127.")
			? hostname
			: undefined;
	} catch {
		return undefined;
	}
}

/** The download both apps mean. Managers write a torrent's hash in capitals. */
function downloadKey({ provider, item }: TransferEntry): string | undefined {
	const prefix = `${provider.driver}:transfer:`;
	const id = ARR_DRIVERS.includes(provider.driver)
		? item.labels?.downloadId
		: item.id.startsWith(prefix)
			? item.id.slice(prefix.length)
			: undefined;
	return id?.trim().toLowerCase() || undefined;
}

/**
 * The way of one download, joined only by its ID in the manager and in the download app.
 * What no app reported, or more than one app claims, stays out.
 */
export function transferPath(
	selected: TransferEntry,
	transfers: readonly TransferEntry[],
): TransferPathSegment[] {
	const key = downloadKey(selected);
	if (!key) return [];
	const joined = transfers.filter((entry) => downloadKey(entry) === key);
	const only = (drivers: readonly Driver[]) => {
		if (drivers.includes(selected.provider.driver)) return selected;
		const found = joined.filter(({ provider }) =>
			drivers.includes(provider.driver),
		);
		return new Set(found.map(({ provider }) => provider.id)).size === 1
			? found[0]
			: undefined;
	};
	const manager = only(ARR_DRIVERS);
	const client = only(DOWNLOAD_CLIENT_DRIVERS);
	const address = client && deviceAddress(client.provider);
	const folder = manager?.item.labels?.libraryFolder?.trim();
	return [
		...(manager
			? [{ role: "Manager" as const, value: manager.provider.name }]
			: []),
		...(client
			? [{ role: "Download app" as const, value: client.provider.name }]
			: []),
		...(address ? [{ role: "Device" as const, value: address }] : []),
		...(folder ? [{ role: "Library folder" as const, value: folder }] : []),
	];
}

/** Confirmed *arr missing counts, missing titles, upcoming calendar items, and health alerts. */
export function collectLibraryActivity(
	providers: readonly Provider[],
	now = Date.now(),
): {
	sources: MediaSourceStatus[];
	missingTotals: MediaReadingEntry[];
	missingItems: MediaReadingEntry[];
	upcoming: MediaReadingEntry[];
	healthAlerts: MediaReadingEntry[];
} {
	const sources = summarizeMediaSources(
		providers,
		MEDIA_AUTOMATION_DRIVERS,
		now,
	);
	const missing = collectByKind(sources, ["missing"]);
	return {
		sources,
		missingTotals: missing.filter((entry) =>
			entry.item.id.endsWith(":missing:total"),
		),
		missingItems: missing.filter(
			(entry) => !entry.item.id.endsWith(":missing:total"),
		),
		upcoming: collectByKind(sources, ["upcoming"]),
		healthAlerts: collectByKind(sources, ["service"]),
	};
}

/** Pending Overseerr requests from saved provider readings (safe for both members and admins). */
export function collectPendingRequests(
	providers: readonly Provider[],
	now = Date.now(),
): {
	sources: MediaSourceStatus[];
	requests: PendingRequestEntry[];
} {
	const sources = summarizeMediaSources(providers, REQUEST_DRIVERS, now);
	const requests = collectByKind(sources, ["request"]).map((entry) => {
		const idMatch = /^overseerr:request:(\d{1,10})$/.exec(entry.item.id);
		const rawMediaType = entry.item.labels?.mediaType;
		const mediaType: "movie" | "tv" | null =
			rawMediaType === "movie" ? "movie" : rawMediaType === "tv" ? "tv" : null;
		const rawTmdb = entry.item.labels?.tmdbId;
		const parsedTmdb =
			rawTmdb && /^\d{1,10}$/.test(rawTmdb) ? Number(rawTmdb) : Number.NaN;
		const tmdbId =
			Number.isSafeInteger(parsedTmdb) && parsedTmdb > 0 ? parsedTmdb : null;
		return {
			...entry,
			requestId: idMatch ? Number(idMatch[1]) : null,
			mediaType,
			tmdbId,
		};
	});
	return { sources, requests };
}

/** Human-readable subtitle for the signed-in Media page header from actual saved state only. */
export function mediaHeaderSummary(
	providers: readonly Provider[],
	failed: boolean,
	busy: boolean,
	now = Date.now(),
): string {
	if (failed) return "Saved readings unavailable";
	const allSources = summarizeMediaSources(providers, ALL_MEDIA_DRIVERS, now);
	if (busy && allSources.length === 0) return "Loading saved media sources…";
	if (allSources.length === 0) return "No media apps connected";
	const { streams } = collectStreams(providers, now);
	const { requests } = collectPendingRequests(providers, now);
	const staleCount = allSources.filter(
		(s) => s.health.state === "stale",
	).length;
	const failedCount = allSources.filter(
		(s) => s.health.state === "failed",
	).length;
	const uncheckedCount = allSources.filter(
		(s) => s.health.state === "unchecked",
	).length;
	const parts: string[] = [
		`${streams.length} ${streams.length === 1 ? "stream" : "streams"}`,
		`${requests.length} pending ${requests.length === 1 ? "request" : "requests"}`,
	];
	if (staleCount > 0) parts.push(`${staleCount} out of date`);
	if (failedCount > 0) parts.push(`${failedCount} failed`);
	if (uncheckedCount > 0) parts.push(`${uncheckedCount} unchecked`);
	return parts.join(" · ");
}

/** Human-readable subtitle for the signed-in Downloads page header from actual saved state only. */
export function downloadsHeaderSummary(
	providers: readonly Provider[],
	failed: boolean,
	busy: boolean,
	now = Date.now(),
): string {
	if (failed) return "Saved readings unavailable";
	const { sources, counts } = collectDownloads(providers, now);
	if (busy && sources.length === 0) return "Loading saved downloaders…";
	if (sources.length === 0) return "No download app connected";
	const parts: string[] = [];
	if (counts.paused > 0) parts.push(`${counts.paused} paused`);
	if (counts.active > 0) parts.push(`${counts.active} active`);
	if (counts.queued > 0) parts.push(`${counts.queued} queued`);
	if (counts.warning > 0) parts.push(`${counts.warning} attention`);
	if (counts.unknown > 0) parts.push(`${counts.unknown} reported`);
	if (parts.length === 0) {
		const checkedOk = sources.some(
			(s) => s.health.state === "ok" || s.health.state === "stale",
		);
		parts.push(checkedOk ? "0 downloads in the last check" : "Not checked yet");
	}
	const staleCount = sources.filter((s) => s.health.state === "stale").length;
	const failedCount = sources.filter((s) => s.health.state === "failed").length;
	if (staleCount > 0) parts.push(`${staleCount} out of date`);
	if (failedCount > 0) parts.push(`${failedCount} failed`);
	return parts.join(" · ");
}

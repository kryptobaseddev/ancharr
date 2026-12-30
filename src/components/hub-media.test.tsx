import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { useConnections } from "./connections";
import type { HubService } from "./hub-data";
import {
	DownloadsView,
	type MediaConnectionsModel,
	MediaView,
	MemberRequestsView,
	NowPlaying,
	Queue,
	RequestReview,
} from "./hub-media";
import {
	classifyTransferState,
	collectDownloads,
	collectLibraries,
	collectLibraryActivity,
	collectPendingRequests,
	collectQueueHistory,
	collectStreams,
	downloadsHeaderSummary,
	extractDownloadTransferId,
	mediaHeaderSummary,
	transferControlCapability,
	transferPath,
} from "./media-model";

beforeEach(() => {
	// Radix Switch checks `instanceof HTMLFormElement` in its mount effect under Node.
	if (typeof globalThis.HTMLFormElement === "undefined") {
		vi.stubGlobal("HTMLFormElement", class HTMLFormElement {});
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function nodeText(node: ReactTestInstance | string): string {
	if (typeof node === "string") return node;
	return node.children.map((child) => nodeText(child)).join(" ");
}

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const FRESH_AT = "2026-06-01T11:45:00.000Z";
const STALE_AT = "2026-05-30T10:00:00.000Z";

const plexProvider: Provider = {
	id: "prov-plex",
	driver: "plex",
	name: "Home Plex",
	baseUrl: "http://192.0.2.10:32400",
	updatedAt: FRESH_AT,
	reading: {
		ok: true,
		checkedAt: FRESH_AT,
		detail: "2 items reported.",
		items: [
			{
				id: "plex:stream:1",
				name: "Arrival",
				kind: "stream",
				status: "Playing",
				detail: "Movie · 3840×2160",
				progress: 64,
			},
			{
				id: "plex:stream:2",
				name: "Andor — Episode 1",
				kind: "stream",
				status: "Paused",
				detail: "Episode",
			},
		],
	},
};

const sabProvider: Provider = {
	id: "prov-sab",
	driver: "sabnzbd",
	name: "Main SABnzbd",
	baseUrl: "http://192.0.2.11:8080",
	updatedAt: FRESH_AT,
	reading: {
		ok: true,
		checkedAt: FRESH_AT,
		detail: "3 items reported.",
		items: [
			{
				id: "sabnzbd:queue",
				name: "Download queue",
				kind: "service",
				status: "Downloading",
				detail: "2 jobs · 0 warnings",
			},
			{
				id: "sabnzbd:transfer:nzo-1",
				name: "Documentary.2026.1080p",
				kind: "transfer",
				status: "Downloading",
				detail: "1.4 GB · 00:09:12",
				progress: 72,
			},
			{
				id: "sabnzbd:transfer:nzo-2",
				name: "Concert.2026.FLAC",
				kind: "transfer",
				status: "Paused",
				detail: "800 MB · Paused",
				progress: 35,
			},
		],
	},
};

const qbittorrentProvider: Provider = {
	id: "prov-qbit",
	driver: "qbittorrent",
	name: "Main qBittorrent",
	baseUrl: "http://192.0.2.15:8080",
	updatedAt: FRESH_AT,
	reading: {
		ok: true,
		checkedAt: FRESH_AT,
		detail: "1 item reported.",
		items: [
			{
				id: "qbittorrent:transfer:synthetic-hash",
				name: "Synthetic qBittorrent transfer",
				kind: "transfer",
				status: "Downloading",
				detail: "2.8 GB left",
				progress: 72,
				labels: {
					size: "7.2 GB of 10 GB transferred",
					timeLeft: "12 min left",
				},
			},
		],
	},
};

const sonarrStaleProvider: Provider = {
	id: "prov-sonarr",
	driver: "sonarr",
	name: "TV Sonarr",
	baseUrl: "http://192.0.2.12:8989",
	updatedAt: STALE_AT,
	reading: {
		ok: true,
		checkedAt: STALE_AT,
		detail: "3 items reported.",
		items: [
			{
				id: "sonarr:missing:total",
				name: "Missing monitored items",
				kind: "missing",
				status: "4 missing",
			},
			{
				id: "sonarr:missing:12",
				name: "Silo S02E04",
				kind: "missing",
				status: "Missing",
				detail: "Monitored and not downloaded",
			},
			{
				id: "sonarr:calendar:10",
				name: "Silo S02E05",
				kind: "upcoming",
				status: "Due 2026-06-03",
				labels: { date: "2026-06-03" },
			},
			{
				id: "sonarr:health:1",
				name: "IndexerStatusCheck",
				kind: "service",
				status: "Warning",
				detail: "One indexer unavailable",
			},
		],
	},
};

const sonarrLineageProvider: Provider = {
	id: "prov-sonarr-lineage",
	driver: "sonarr",
	name: "Synthetic Sonarr",
	baseUrl: "http://192.0.2.16:8989",
	updatedAt: FRESH_AT,
	reading: {
		ok: true,
		checkedAt: FRESH_AT,
		detail: "4 items reported.",
		items: [
			{
				id: "sonarr:queue:77",
				name: "Synthetic series download",
				kind: "transfer",
				status: "Downloading",
				progress: 72,
				labels: {
					downloadId: "nzo-1",
					libraryFolder: "/synthetic/tv",
				},
			},
			{
				id: "sonarr:history:1",
				name: "Synthetic started title",
				kind: "activity",
				status: "Download started",
				labels: {
					eventType: "grabbed",
					at: "2026-06-01T11:59:00.000Z",
					downloadId: "nzo-1",
				},
			},
			{
				id: "sonarr:history:2",
				name: "Synthetic imported title",
				kind: "activity",
				status: "Library import complete",
				labels: {
					eventType: "downloadFolderImported",
					at: "2026-06-01T11:56:00.000Z",
				},
			},
		],
	},
};

const radarrFailedProvider: Provider = {
	id: "prov-radarr",
	driver: "radarr",
	name: "Movie Radarr",
	baseUrl: "http://192.0.2.13:7878",
	updatedAt: FRESH_AT,
	reading: {
		ok: false,
		checkedAt: FRESH_AT,
		detail: "Connection refused on port 7878",
		items: [
			{
				id: "radarr:queue:99",
				name: "Should never render from failed reading",
				kind: "transfer",
				status: "Downloading",
				progress: 50,
			},
		],
	},
};

const overseerrProvider: Provider = {
	id: "prov-seerr",
	driver: "overseerr",
	name: "Family Seerr",
	baseUrl: "http://192.0.2.14:5055",
	updatedAt: FRESH_AT,
	reading: {
		ok: true,
		checkedAt: FRESH_AT,
		detail: "1 item reported.",
		items: [
			{
				id: "overseerr:request:42",
				name: "Movie request #42",
				kind: "request",
				status: "Pending",
				detail: "Movie",
				labels: { mediaType: "movie", tmdbId: "603" },
			},
		],
	},
};

const kbMediaServices: HubService[] = [
	{
		id: "plex",
		name: "Plex",
		category: "Media",
		host: "nas",
		port: 32400,
		ip: "192.0.2.10",
		url: "http://192.0.2.10:32400",
	},
];

function makeModel(
	overrides: Partial<MediaConnectionsModel> = {},
): MediaConnectionsModel {
	return {
		sample: false,
		isAdmin: true,
		busy: false,
		failed: false,
		notice: "",
		providers: [
			plexProvider,
			sabProvider,
			sonarrStaleProvider,
			radarrFailedProvider,
			overseerrProvider,
		],
		...overrides,
	};
}

it("derives streams, transfers, library activity, and pending requests strictly from ok readings", () => {
	const providers = [
		plexProvider,
		sabProvider,
		sonarrStaleProvider,
		radarrFailedProvider,
		overseerrProvider,
	];

	const { streams } = collectStreams(providers, NOW);
	expect(streams.map((entry) => entry.item.name)).toEqual([
		"Arrival",
		"Andor — Episode 1",
	]);

	const downloads = collectDownloads(providers, NOW);
	// Failed radarr reading items must never leak into transfers.
	expect(downloads.transfers.map((entry) => entry.item.name)).toEqual([
		"Documentary.2026.1080p",
		"Concert.2026.FLAC",
	]);
	expect(downloads.counts).toMatchObject({
		active: 1,
		paused: 1,
		queued: 0,
	});
	expect(downloads.queueSummaries.map((entry) => entry.item.status)).toEqual([
		"Downloading",
	]);

	const library = collectLibraryActivity(providers, NOW);
	expect(library.missingTotals[0]?.stale).toBe(true);
	expect(library.upcoming[0]?.item.name).toBe("Silo S02E05");
	expect(library.healthAlerts[0]?.item.name).toBe("IndexerStatusCheck");

	const pending = collectPendingRequests(providers, NOW);
	expect(pending.requests).toHaveLength(1);
	expect(pending.requests[0]).toMatchObject({
		requestId: 42,
		mediaType: "movie",
		tmdbId: 603,
	});

	expect(classifyTransferState("Downloading")).toBe("active");
	expect(classifyTransferState("Paused")).toBe("paused");
	expect(classifyTransferState("Queued")).toBe("queued");
	expect(classifyTransferState("Warning")).toBe("warning");
	expect(classifyTransferState("")).toBe("unknown");

	expect(mediaHeaderSummary(providers, false, false, NOW)).toContain(
		"2 streams · 1 pending request · 1 out of date · 1 failed",
	);
	expect(downloadsHeaderSummary(providers, false, false, NOW)).toContain(
		"1 paused · 1 active · 1 out of date · 1 failed",
	);
});

it("keeps the state and source of a row in a narrow page, where its columns are gone", () => {
	const provider: Provider = {
		...plexProvider,
		reading: {
			ok: true,
			checkedAt: STALE_AT,
			detail: "",
			items: [
				{
					id: "s1",
					name: "Quiet film",
					kind: "stream",
					status: "Paused",
					detail: "Living room",
				},
			],
		},
	};
	const html = renderToStaticMarkup(
		<MediaView
			model={makeModel({
				providers: [
					provider,
					{
						...plexProvider,
						id: "prov-sonarr",
						driver: "sonarr",
						name: "Home Sonarr",
						reading: {
							ok: true,
							checkedAt: STALE_AT,
							detail: "",
							items: [
								{
									id: "sonarr:health:1",
									name: "Disk almost full",
									kind: "service",
									status: "Warning",
									detail: "Free some space",
								},
							],
						},
					},
				],
			})}
			services={[]}
			inspect={() => {}}
			onOpenDownloads={() => {}}
			onOpenRequests={() => {}}
			onSelectService={() => {}}
			now={NOW}
		/>,
	);
	expect(html).toMatch(
		/Living room · Home Plex<span class="@min-\[860px\]:hidden"> · Paused<\/span>/,
	);
	expect(html).toMatch(
		/Free some space<\/span><span class="[^"]*@min-\[860px\]:hidden">Home Sonarr[^<]*· Out of date<\/span>/,
	);
});

it("lists each library once with its source and age, and none from a failed check", () => {
	const library = (driver: string, key: string, name: string) => ({
		id: `${driver}:library:${key}`,
		name,
		kind: "library" as const,
		status: "428 movies",
	});
	const reading = (checkedAt: string, items: ReturnType<typeof library>[]) => ({
		ok: true,
		checkedAt,
		detail: "",
		items,
	});
	const plex = {
		...plexProvider,
		reading: reading(STALE_AT, [library("plex", "1", "Movies")]),
	};
	const tautulli: Provider = {
		...plexProvider,
		id: "prov-tautulli",
		driver: "tautulli",
		name: "Tautulli",
		reading: reading(FRESH_AT, [
			library("tautulli", "1", "Movies"),
			library("tautulli", "2", "Music"),
		]),
	};
	const listed = (providers: Provider[]) =>
		collectLibraries(providers, NOW).map(
			({ provider, item }) => `${provider.driver} ${item.name}`,
		);
	expect(listed([plex, tautulli])).toEqual(["plex Movies", "tautulli Music"]);
	expect(
		listed([{ ...plex, reading: { ...plex.reading, ok: false } }, tautulli]),
	).toEqual(["tautulli Movies", "tautulli Music"]);
	const show = (providers: Provider[]) =>
		renderToStaticMarkup(
			<MediaView
				model={makeModel({ providers })}
				services={[]}
				inspect={() => {}}
				onOpenDownloads={() => {}}
				onOpenRequests={() => {}}
				onSelectService={() => {}}
				now={NOW}
			/>,
		);
	expect(show([plex])).toMatch(/Movies.*Home Plex · 428 movies.*Out of date/s);
	expect(show([plexProvider])).toContain("holds no library totals");
	const failed = { ...plex, reading: { ...plex.reading, ok: false } };
	expect(show([failed])).toContain("unknown until a check succeeds");
	expect(show([failed])).not.toContain("0 collections");
	expect(show([radarrFailedProvider])).not.toContain(
		"Should never render from failed reading",
	);
	// Another server's library of the same name has another total: both stay.
	const cabin = {
		...tautulli,
		reading: reading(FRESH_AT, [
			{ ...library("tautulli", "1", "Movies"), status: "96 movies" },
		]),
	};
	expect(listed([plex, cabin])).toEqual(["plex Movies", "tautulli Movies"]);
});

it("joins a selected transfer only by its download ID, from either app", () => {
	const providers = [sonarrLineageProvider, sabProvider];
	const { reported } = collectDownloads(providers, NOW);
	const selected = reported.find(
		(entry) => entry.provider.id === sonarrLineageProvider.id,
	);
	if (!selected) throw new Error("synthetic manager transfer missing");
	expect(transferPath(selected, reported)).toEqual([
		{ role: "Manager", value: "Synthetic Sonarr" },
		{ role: "Download app", value: "Main SABnzbd" },
		{ role: "Device", value: "192.0.2.11" },
		{ role: "Library folder", value: "/synthetic/tv" },
	]);
	const html = renderToStaticMarkup(
		<DownloadsView
			model={makeModel({ isAdmin: false, providers })}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);
	expect(html).toContain('aria-label="Transfer path"');
	expect(html).toContain("Matched by download ID");
	const client = reported.find(({ item }) => item.id.endsWith(":nzo-1"));
	if (!client) throw new Error("synthetic client transfer missing");
	expect(transferPath(client, reported)).toEqual(
		transferPath(selected, reported),
	);
	// A second manager with the same ID proves neither, and a name is no device.
	const cabin = {
		...selected,
		provider: { ...selected.provider, id: "prov-sonarr-cabin" },
	};
	const named = {
		...client,
		provider: { ...client.provider, baseUrl: "https://sab.home.example" },
	};
	expect(transferPath(named, [named, selected, cabin])).toEqual([
		{ role: "Download app", value: "Main SABnzbd" },
	]);
	// Radarr and Sonarr write the hash of a torrent in capitals, qBittorrent does not.
	const hash = "0123456789abcdef0123456789abcdef01234567";
	const torrent = {
		provider: { ...client.provider, driver: "qbittorrent" as const },
		item: { ...client.item, id: `qbittorrent:transfer:${hash}` },
	};
	const queued = {
		...selected,
		item: {
			...selected.item,
			labels: { downloadId: hash.toUpperCase() },
		},
	};
	expect(
		transferPath(queued, [{ ...client, ...torrent }]).map(({ role }) => role),
	).toEqual(["Manager", "Download app", "Device"]);
	expect(html).toContain("Download started");
	expect(html).toContain("Synthetic started title · Synthetic Sonarr");
	expect(html).toContain("Library import complete");
	expect(html).toContain("4 min ago");

	const withoutId = {
		...selected,
		item: {
			...selected.item,
			labels: { libraryFolder: "/synthetic/tv" },
		},
	};
	expect(transferPath(withoutId, reported)).toEqual([]);
	expect(
		transferPath(
			{
				...selected,
				item: {
					...selected.item,
					labels: { ...selected.item.labels, downloadId: "different-id" },
				},
			},
			reported,
		),
	).toEqual([
		{ role: "Manager", value: "Synthetic Sonarr" },
		{ role: "Library folder", value: "/synthetic/tv" },
	]);
	expect(
		collectQueueHistory(providers, NOW).map((entry) => entry.item.status),
	).toEqual(["Download started", "Library import complete"]);
	expect(collectQueueHistory([radarrFailedProvider], NOW)).toEqual([]);
});

it("lists and counts a download once when its manager and its download app report it", () => {
	const providers = [sonarrLineageProvider, sabProvider];
	const { transfers, reported, counts } = collectDownloads(providers, NOW);
	expect(reported.length).toBe(transfers.length + 1);
	expect(transfers.map(({ provider }) => provider.id)).toEqual([
		sabProvider.id,
		sabProvider.id,
	]);
	expect(counts).toMatchObject({ active: 1, paused: 1 });
	// Without the download app, or with an older answer from it, the manager is what is known.
	expect(collectDownloads([sonarrLineageProvider], NOW).transfers).toHaveLength(
		1,
	);
	const old = {
		...sabProvider,
		reading: sabProvider.reading && {
			...sabProvider.reading,
			checkedAt: "2026-05-01T00:00:00.000Z",
		},
	};
	expect(
		collectDownloads([sonarrLineageProvider, old], NOW).transfers.map(
			({ provider }) => provider.id,
		),
	).toContain(sonarrLineageProvider.id);
});

it("keeps the manager's own error and attention beside its downloader, whose status decides pause and resume", () => {
	const blocked = "No files found are eligible for import";
	const manager: Provider = {
		...sonarrLineageProvider,
		reading: {
			ok: true,
			checkedAt: FRESH_AT,
			detail: "",
			items: [
				{
					id: "sonarr:queue:77",
					name: "Synthetic blocked episode",
					kind: "transfer",
					status: "Import blocked",
					detail: blocked,
					labels: { downloadId: "NZO-1" },
				},
			],
		},
	};
	const providers = [manager, sabProvider];
	const { transfers, counts } = collectDownloads(providers, NOW);
	// Both apps report nzo-1. Neither entry hides the other.
	const reported = transfers.find(({ provider }) => provider.id === manager.id);
	expect(reported).toMatchObject({
		transferState: "warning",
		item: { status: "Import blocked", detail: blocked },
	});
	expect(counts).toMatchObject({ active: 1, paused: 1, warning: 1 });
	const page = renderToStaticMarkup(
		<DownloadsView
			model={makeModel({ isAdmin: false, providers })}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);
	expect(page).toContain("Import blocked");
	expect(page).toContain(blocked);

	const client = transfers.find(({ item }) => item.id.endsWith(":nzo-1"));
	if (!client) throw new Error("synthetic client transfer missing");
	for (const [status, operation] of [
		[client.item.status, "pause"],
		["Paused", "resume"],
	]) {
		expect(
			transferControlCapability(client.provider, true, {
				controlsEnabled: true,
				status,
				transferId: "nzo-1",
			}),
		).toMatchObject({ supported: true, operation });
	}
});

it("enforces admin opt-in, supported-driver, and driver-specific status boundaries in transferControlCapability", () => {
	const memberCap = transferControlCapability(sabProvider, false, {
		controlsEnabled: true,
		status: "Downloading",
		transferId: "nzo-1",
	});
	expect(memberCap.supported).toBe(false);
	expect(memberCap.reason).toContain("Read-only view");
	expect(memberCap.reason).toContain("unavailable to members");

	const arrCap = transferControlCapability(sonarrStaleProvider, true, {
		controlsEnabled: true,
		status: "Downloading",
		transferId: "9",
	});
	expect(arrCap.supported).toBe(false);
	expect(arrCap.reason).toContain("SABnzbd and NZBGet");

	const unavailableCap = transferControlCapability(sabProvider, true, {
		controlsEnabled: true,
		controlsUnavailable: true,
		status: "Downloading",
		transferId: "nzo-1",
	});
	expect(unavailableCap.supported).toBe(false);
	expect(unavailableCap.reason).toContain(
		"Download control settings could not be loaded",
	);

	const optOutCap = transferControlCapability(sabProvider, true, {
		controlsEnabled: false,
		status: "Downloading",
		transferId: "nzo-1",
	});
	expect(optOutCap.supported).toBe(false);
	expect(optOutCap.reason).toContain("Download controls are off");

	// SABnzbd driver-specific pausable, paused, and non-controllable statuses.
	for (const status of [
		"Downloading",
		"Queued",
		"Grabbing",
		"Fetching",
		"Propagating",
	]) {
		expect(
			transferControlCapability(sabProvider, true, {
				controlsEnabled: true,
				status,
				transferId: "nzo-1",
			}),
			`sabnzbd:${status}`,
		).toMatchObject({ supported: true, operation: "pause" });
	}
	expect(
		transferControlCapability(sabProvider, true, {
			controlsEnabled: true,
			status: "Paused",
			transferId: "nzo-2",
		}),
	).toMatchObject({ supported: true, operation: "resume" });
	for (const status of [
		"Extracting",
		"Verifying",
		"Repairing",
		"Running",
		"Waiting",
		"Stopped",
		"Hold",
		"Paused post-processing",
		"Warning",
	]) {
		expect(
			transferControlCapability(sabProvider, true, {
				controlsEnabled: true,
				status,
				transferId: "nzo-3",
			}).supported,
			`sabnzbd:${status}`,
		).toBe(false);
	}

	// NZBGet driver-specific pausable, paused, and non-controllable statuses.
	const nzbProvider: Pick<Provider, "driver" | "name"> = {
		driver: "nzbget",
		name: "Main NZBGet",
	};
	for (const status of ["Downloading", "Queued", "Fetching"]) {
		expect(
			transferControlCapability(nzbProvider, true, {
				controlsEnabled: true,
				status,
				transferId: "42",
			}),
			`nzbget:${status}`,
		).toMatchObject({ supported: true, operation: "pause" });
	}
	expect(
		transferControlCapability(nzbProvider, true, {
			controlsEnabled: true,
			status: "Paused",
			transferId: "43",
		}),
	).toMatchObject({ supported: true, operation: "resume" });
	for (const status of [
		"Grabbing",
		"Propagating",
		"PP_QUEUED",
		"Pp queued",
		"Unpacking",
		"Verifying",
		"Stopped",
		"Hold",
		"Waiting",
		"Running",
	]) {
		expect(
			transferControlCapability(nzbProvider, true, {
				controlsEnabled: true,
				status,
				transferId: "44",
			}).supported,
			`nzbget:${status}`,
		).toBe(false);
	}

	expect(extractDownloadTransferId("sabnzbd", "sabnzbd:transfer:nzo-1")).toBe(
		"nzo-1",
	);
	expect(extractDownloadTransferId("nzbget", "nzbget:transfer:42")).toBe("42");
	expect(extractDownloadTransferId("radarr", "radarr:queue:1")).toBeNull();
});

it("renders signed-in MediaView with real streams, pipeline activity, stale/failed truth, and zero iframes", () => {
	const adminHtml = renderToStaticMarkup(
		<MediaView
			model={makeModel({ isAdmin: true })}
			services={kbMediaServices}
			inspect={() => undefined}
			manage={() => undefined}
			onOpenDownloads={() => undefined}
			onOpenRequests={() => undefined}
			onSelectService={() => undefined}
			now={NOW}
		/>,
	);

	expect(adminHtml).toContain("Arrival");
	expect(adminHtml).toContain("3840×2160");
	expect(adminHtml).toContain("64%");
	expect(adminHtml).toContain("Progress not reported");
	expect(adminHtml).toContain("Documentary.2026.1080p");
	expect(adminHtml).toContain("View queue");
	expect(adminHtml).toContain("Movie request #42");
	expect(adminHtml).toContain("Review request");
	expect(adminHtml).toContain("Silo S02E05");
	expect(adminHtml).toContain("Silo S02E04");
	expect(adminHtml).toContain("Reading is out of date");
	expect(adminHtml).toContain("Connection refused on port 7878");
	expect(adminHtml).toContain("Connections");
	expect(adminHtml).toContain("from the last check");
	expect(adminHtml).toContain("recorded in the knowledge base");
	expect(adminHtml).not.toContain("recorded in KB");
	expect(adminHtml).not.toContain("from saved checks");
	expect(adminHtml).not.toContain("latest confirmed check");
	expect(adminHtml).not.toContain("Should never render from failed reading");
	// Never fabricate library counts from mockups.
	expect(adminHtml).not.toContain("428 available");
	expect(adminHtml).not.toContain("86 series");
	expect(adminHtml).not.toContain("<iframe");

	const emptyAdminHtml = renderToStaticMarkup(
		<MediaView
			model={makeModel({ isAdmin: true, providers: [] })}
			services={[]}
			inspect={() => undefined}
			manage={() => undefined}
			onOpenDownloads={() => undefined}
			onOpenRequests={() => undefined}
			onSelectService={() => undefined}
			now={NOW}
		/>,
	);
	expect(emptyAdminHtml).toContain("Connect Plex, Jellyfin or Tautulli to see");
	expect(emptyAdminHtml).toContain("Add them in Connections.");
	expect(emptyAdminHtml).not.toContain("Pair ");
	expect(emptyAdminHtml).not.toContain("paired");

	const memberHtml = renderToStaticMarkup(
		<MediaView
			model={makeModel({ isAdmin: false })}
			services={kbMediaServices}
			inspect={() => undefined}
			onOpenDownloads={() => undefined}
			onOpenRequests={() => undefined}
			onSelectService={() => undefined}
			now={NOW}
		/>,
	);

	expect(memberHtml).toContain("View requests");
	expect(memberHtml).not.toContain("Review request");
	expect(memberHtml).not.toContain("Open Connections");
	expect(memberHtml).not.toContain("<iframe");
});

it("renders explicit unavailable, loading, empty, and unchecked states on MediaView and DownloadsView", () => {
	const failedMedia = renderToStaticMarkup(
		<MediaView
			model={makeModel({
				failed: true,
				providers: [],
				notice: "DB read failed",
			})}
			services={[]}
			inspect={() => undefined}
			onOpenDownloads={() => undefined}
			onOpenRequests={() => undefined}
			onSelectService={() => undefined}
			now={NOW}
		/>,
	);
	expect(failedMedia).toContain('role="alert"');
	expect(failedMedia).toContain("Media readings unavailable");
	expect(failedMedia).toContain("DB read failed");

	const loadingDownloads = renderToStaticMarkup(
		<DownloadsView
			model={makeModel({ busy: true, providers: [] })}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);
	expect(loadingDownloads).toContain('aria-busy="true"');
	expect(loadingDownloads).toContain("Loading saved downloader connections");

	const uncheckedDownloads = renderToStaticMarkup(
		<DownloadsView
			model={makeModel({
				providers: [{ ...sabProvider, reading: undefined }],
			})}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);
	expect(uncheckedDownloads).toContain("Not checked yet");
	expect(uncheckedDownloads).toContain(
		"Queue state is unknown until a downloader or *arr check succeeds",
	);
});

it("renders signed-in DownloadsView omitting disabled Unavailable buttons, explaining why in the detail card, with queue summary and role boundaries (K, L)", () => {
	const adminHtml = renderToStaticMarkup(
		<DownloadsView
			model={makeModel({ isAdmin: true })}
			inspect={() => undefined}
			manage={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);

	expect(adminHtml).toContain("Documentary.2026.1080p");
	expect(adminHtml).toContain("Concert.2026.FLAC");
	expect(adminHtml).toContain("72%");
	expect(adminHtml).toContain("1.4 GB · 00:09:12");
	expect(adminHtml).toContain(
		"Ancharr can pause and resume downloads in SABnzbd and NZBGet once you allow it above",
	);
	// Item K: omit disabled Unavailable action buttons; explain why in the detail card.
	expect(adminHtml).not.toContain("Unavailable");
	expect(adminHtml).not.toContain("unavailable");
	expect(adminHtml).toContain(
		"Download controls are off for Main SABnzbd. Turn on download controls above to propose pause or resume.",
	);
	expect(adminHtml).toContain("Downloader status");
	expect(adminHtml).toContain("2 jobs · 0 warnings");
	expect(adminHtml).toContain("Review requests");
	expect(adminHtml).toContain("in the last check.");
	expect(adminHtml).not.toContain("Paused by Keaton");
	expect(adminHtml).not.toContain("<iframe");

	const memberHtml = renderToStaticMarkup(
		<DownloadsView
			model={makeModel({ isAdmin: false })}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);
	expect(memberHtml).toContain("Read-only view from the last check");
	expect(memberHtml).toContain("Transfer controls are unavailable to members.");
	expect(memberHtml).not.toContain(">Unavailable<");
	expect(memberHtml).toContain("View requests");
	expect(memberHtml).not.toContain("Open Connections");
	expect(memberHtml).not.toContain("Review requests");

	const emptyAdminDownloads = renderToStaticMarkup(
		<DownloadsView
			model={makeModel({ isAdmin: true, providers: [] })}
			inspect={() => undefined}
			manage={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);
	expect(emptyAdminDownloads).toContain(
		"Open Connections to connect one and run Check.",
	);
	expect(emptyAdminDownloads).not.toContain("paired");
});

it("shows reported transfer size and qBittorrent time left to members without actor names", () => {
	const html = renderToStaticMarkup(
		<DownloadsView
			model={makeModel({ isAdmin: false, providers: [qbittorrentProvider] })}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);
	expect(html).toContain("7.2 GB of 10 GB transferred");
	expect(html).toContain("12 min left");
	expect(html).not.toContain("Paused by");
	expect(html).not.toContain("Queue activity");
	expect(html).not.toContain("Keaton");
});

it("updates the selected transfer detail card when a user selects another transfer row", () => {
	const inspect = vi.fn();
	let renderer: ReturnType<typeof create> | undefined;
	act(() => {
		renderer = create(
			<DownloadsView
				model={makeModel({ isAdmin: true })}
				inspect={inspect}
				onOpenRequests={() => undefined}
				now={NOW}
			/>,
		);
	});
	if (!renderer) throw new Error("renderer missing");

	const selectSecond = renderer.root.find(
		(node) =>
			node.type === "button" &&
			node.props["aria-pressed"] === false &&
			nodeText(node).includes("Concert.2026.FLAC"),
	);
	act(() => {
		selectSecond.props.onClick();
	});

	const detailSection = renderer.root.find(
		(node) =>
			node.type === "section" &&
			node.props["aria-label"] === "Transfer details for Concert.2026.FLAC",
	);
	expect(detailSection).toBeDefined();

	const inspectBtn = detailSection.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Inspect details"),
	);
	act(() => {
		inspectBtn.props.onClick();
	});
	expect(inspect).toHaveBeenCalledWith(
		"Concert.2026.FLAC",
		expect.arrayContaining([
			["Pause / Resume", expect.stringContaining("Download controls are off")],
		]),
	);
});

it("wires signed-in admin DownloadsView to /api/actions for opt-in, plan-bound pause, and verified outcome while blocking member calls", async () => {
	const planHash = "a".repeat(64);
	let controlsEnabled = false;
	let jobs: unknown[] = [];
	const requests: { method: string; body: unknown }[] = [];

	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			if (url === "/api/providers" && body?.action === "poll") {
				const pausedReading = {
					ok: true,
					checkedAt: "2026-06-01T11:46:00.000Z",
					detail: "3 items reported.",
					items:
						sabProvider.reading?.items.map((item) =>
							item.id === "sabnzbd:transfer:nzo-1"
								? { ...item, status: "Paused" }
								: item,
						) ?? [],
				};
				return Response.json({
					provider: { ...sabProvider, reading: pausedReading },
					reading: pausedReading,
				});
			}
			expect(url).toBe("/api/actions");
			requests.push({ method, body });
			if (method === "GET") return Response.json({ jobs });
			if (body?.action === "downloads_list_transfers") {
				return Response.json({
					result: {
						connections: [
							{
								providerId: sabProvider.id,
								providerName: sabProvider.name,
								driver: "sabnzbd",
								controlsEnabled,
								lastCheck: "ok",
								checkedAt: FRESH_AT,
							},
						],
						transfers: [],
					},
				});
			}
			if (body?.downloadAccess) {
				controlsEnabled = Boolean(body.downloadAccess.enabled);
				return Response.json({
					providerId: sabProvider.id,
					controlsEnabled,
				});
			}
			if (body?.action === "download_control_transfer") {
				const job = {
					id: "11111111-1111-4111-8111-111111111111",
					action: "download_control_transfer",
					actor: "ui",
					target: `sabnzbd:${sabProvider.id}:transfer:nzo-1`,
					status: "pending",
					planHash,
					expiresAt: "2026-06-01T12:15:00.000Z",
					input: body.input,
					result: null,
					steps: [{ name: "preview", status: "ok", createdAt: FRESH_AT }],
				};
				jobs = [job];
				return Response.json({ job });
			}
			if (body?.approve) {
				const settled = {
					id: "11111111-1111-4111-8111-111111111111",
					action: "download_control_transfer",
					actor: "ui",
					target: `sabnzbd:${sabProvider.id}:transfer:nzo-1`,
					status: "succeeded",
					planHash,
					createdAt: FRESH_AT,
					expiresAt: "2026-06-01T12:15:00.000Z",
					input: {
						providerId: sabProvider.id,
						transferId: "nzo-1",
						operation: "pause",
					},
					result: {
						applied: "accepted",
						observed: "paused",
						verifiedAt: FRESH_AT,
					},
					steps: [
						{ name: "preview", status: "ok", createdAt: FRESH_AT },
						{ name: "apply", status: "accepted", createdAt: FRESH_AT },
						{ name: "verify", status: "succeeded", createdAt: FRESH_AT },
					],
				};
				jobs = [settled];
				return Response.json({ job: settled });
			}
			throw new Error(`Unexpected request: ${JSON.stringify(body)}`);
		}),
	);

	// Member view must never call /api/actions even when onUnauthorized is passed.
	renderToStaticMarkup(
		<DownloadsView
			model={makeModel({ isAdmin: false })}
			userId="u-member"
			onUnauthorized={() => undefined}
			inspect={() => undefined}
			onOpenRequests={() => undefined}
			now={NOW}
		/>,
	);
	expect(requests).toHaveLength(0);

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let renderer: ReturnType<typeof create> | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<DownloadsView
					model={makeModel({ isAdmin: true })}
					userId="u-admin"
					onUnauthorized={() => undefined}
					inspect={() => undefined}
					onOpenRequests={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
		await Promise.resolve();
		await Promise.resolve();
	});
	if (!renderer) throw new Error("renderer missing");

	const flush = async () => {
		for (let i = 0; i < 6; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	};
	await act(flush);

	// Opt-in switch starts off; Pause button starts disabled.
	const optInSwitch = renderer.root.find(
		(node) => node.props?.["aria-labelledby"] === "downloads-access-prov-sab",
	);
	expect(optInSwitch.props.checked).toBe(false);

	// Enable download controls via switch.
	await act(async () => {
		optInSwitch.props.onCheckedChange(true);
		await flush();
	});
	expect(controlsEnabled).toBe(true);

	// Click Pause on the active SABnzbd transfer -> opens Confirm pause plan card.
	const pauseBtn = renderer.root.find(
		(node) =>
			node.type === "button" &&
			node.props["aria-label"] === "Pause Documentary.2026.1080p",
	);
	expect(pauseBtn.props.disabled).toBe(false);
	await act(async () => {
		pauseBtn.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("Confirm pause");
	expect(nodeText(renderer.root)).toContain(planHash.slice(0, 12));

	// Confirm the plan -> single-shot approve -> Verified outcome card.
	const confirmBtn = renderer.root.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Pause transfer"),
	);
	await act(async () => {
		confirmBtn.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("Transfer paused");
	expect(nodeText(renderer.root)).toContain("Verified in Main SABnzbd");
	expect(
		requests.filter((entry) =>
			Boolean((entry.body as { approve?: string } | undefined)?.approve),
		),
	).toHaveLength(1);

	const backBtn = renderer.root.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Back to downloads"),
	);
	await act(async () => {
		backBtn.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("Queue activity");
	expect(nodeText(renderer.root)).toContain("Transfer paused");
	expect(nodeText(renderer.root)).toContain("by an administrator");
	expect(nodeText(renderer.root)).toMatch(
		/Last paused in Ancharr by\s+an administrator/,
	);
	expect(nodeText(renderer.root)).toContain("15 min ago");
});

it("shows a visible admin error state when action/control metadata fails to load and recovers on Refresh (M4)", async () => {
	let failActions = true;
	const onUnauthorized = vi.fn();

	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(String(input)).toBe("/api/actions");
			if (failActions) {
				return new Response(JSON.stringify({ error: "Action unavailable" }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}
			const method = init?.method ?? "GET";
			if (method === "GET") return Response.json({ jobs: [] });
			return Response.json({
				result: {
					connections: [
						{
							providerId: sabProvider.id,
							providerName: sabProvider.name,
							driver: "sabnzbd",
							controlsEnabled: true,
							lastCheck: "ok",
							checkedAt: FRESH_AT,
						},
					],
					transfers: [],
				},
			});
		}),
	);

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let renderer: ReturnType<typeof create> | undefined;
	const flush = async () => {
		for (let i = 0; i < 6; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	};

	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<DownloadsView
					model={makeModel({ isAdmin: true })}
					userId="u-admin-err"
					onUnauthorized={onUnauthorized}
					inspect={() => undefined}
					onOpenRequests={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
		await Promise.resolve();
		await Promise.resolve();
	});
	if (!renderer) throw new Error("renderer missing");
	await act(flush);

	const alert = renderer.root.find(
		(node) => node.type === "section" && node.props.role === "alert",
	);
	expect(nodeText(alert)).toContain("Download controls unavailable");
	expect(nodeText(alert)).toContain(
		"Could not load download control settings or pending proposals from Ancharr",
	);
	// Saved readings stay visible while controls are explicitly marked unavailable (never falsely "off").
	expect(nodeText(renderer.root)).toContain("Documentary.2026.1080p");
	expect(nodeText(renderer.root)).toContain(
		"Download control settings could not be loaded from Ancharr",
	);
	expect(nodeText(renderer.root)).not.toContain(
		"Turn on download controls above",
	);
	expect(
		renderer.root.findAll(
			(node) =>
				node.type === "button" &&
				String(node.props["aria-label"] ?? "").includes(
					"Documentary.2026.1080p",
				),
		),
	).toHaveLength(0);
	expect(nodeText(renderer.root)).not.toContain("Unavailable");
	expect(onUnauthorized).not.toHaveBeenCalled();

	// Recover on Refresh -> alert clears and enabled control becomes interactive.
	failActions = false;
	const refreshBtn = renderer.root.find(
		(node) => node.type === "button" && nodeText(node).includes("Refresh"),
	);
	await act(async () => {
		refreshBtn.props.onClick();
		await flush();
	});

	expect(
		renderer.root.findAll(
			(node) => node.type === "section" && node.props.role === "alert",
		),
	).toHaveLength(0);
	const readyPauseBtn = renderer.root.find(
		(node) =>
			node.type === "button" &&
			node.props["aria-label"] === "Pause Documentary.2026.1080p",
	);
	expect(readyPauseBtn.props.disabled).toBe(false);
});

it("renders driver-specific pause/resume availability accurately in DownloadsView (M1)", async () => {
	const sabParityProvider: Provider = {
		id: "prov-sab-parity",
		driver: "sabnzbd",
		name: "Parity SABnzbd",
		baseUrl: "http://192.0.2.21:8080",
		updatedAt: FRESH_AT,
		reading: {
			ok: true,
			checkedAt: FRESH_AT,
			detail: "2 items reported.",
			items: [
				{
					id: "sabnzbd:transfer:nzo-prop",
					name: "SAB Propagating Release",
					kind: "transfer",
					status: "Propagating",
					progress: 5,
				},
				{
					id: "sabnzbd:transfer:nzo-ext",
					name: "SAB Extracting Release",
					kind: "transfer",
					status: "Extracting",
					progress: 100,
				},
			],
		},
	};
	const nzbParityProvider: Provider = {
		id: "prov-nzb-parity",
		driver: "nzbget",
		name: "Parity NZBGet",
		baseUrl: "http://192.0.2.22:6789",
		updatedAt: FRESH_AT,
		reading: {
			ok: true,
			checkedAt: FRESH_AT,
			detail: "2 items reported.",
			items: [
				{
					id: "nzbget:transfer:71",
					name: "NZB Fetching Release",
					kind: "transfer",
					status: "Fetching",
					progress: 15,
				},
				{
					id: "nzbget:transfer:72",
					name: "NZB Grabbing Release",
					kind: "transfer",
					status: "Grabbing",
					progress: 20,
				},
			],
		},
	};

	vi.stubGlobal(
		"fetch",
		vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if ((init?.method ?? "GET") === "GET") return Response.json({ jobs: [] });
			return Response.json({
				result: {
					connections: [
						{
							providerId: sabParityProvider.id,
							providerName: sabParityProvider.name,
							driver: "sabnzbd",
							controlsEnabled: true,
							lastCheck: "ok",
							checkedAt: FRESH_AT,
						},
						{
							providerId: nzbParityProvider.id,
							providerName: nzbParityProvider.name,
							driver: "nzbget",
							controlsEnabled: true,
							lastCheck: "ok",
							checkedAt: FRESH_AT,
						},
					],
					transfers: [],
				},
			});
		}),
	);

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	let renderer: ReturnType<typeof create> | undefined;
	const flush = async () => {
		for (let i = 0; i < 6; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	};

	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<DownloadsView
					model={makeModel({
						isAdmin: true,
						providers: [sabParityProvider, nzbParityProvider],
					})}
					userId="u-admin-parity"
					onUnauthorized={() => undefined}
					inspect={() => undefined}
					onOpenRequests={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
		await Promise.resolve();
		await Promise.resolve();
	});
	if (!renderer) throw new Error("renderer missing");
	await act(flush);

	expect(
		renderer.root.find(
			(node) =>
				node.type === "button" &&
				node.props["aria-label"] === "Pause SAB Propagating Release",
		).props.disabled,
	).toBe(false);
	// Item K: non-controllable transfers omit disabled Unavailable buttons and explain why in the detail card.
	expect(
		renderer.root.findAll(
			(node) =>
				node.type === "button" &&
				String(node.props["aria-label"] ?? "").includes(
					"SAB Extracting Release",
				),
		),
	).toHaveLength(0);
	expect(
		renderer.root.find(
			(node) =>
				node.type === "button" &&
				node.props["aria-label"] === "Pause NZB Fetching Release",
		).props.disabled,
	).toBe(false);
	expect(
		renderer.root.findAll(
			(node) =>
				node.type === "button" &&
				String(node.props["aria-label"] ?? "").includes("NZB Grabbing Release"),
		),
	).toHaveLength(0);
	expect(nodeText(renderer.root)).not.toContain("Unavailable");

	const selectExtracting = renderer.root.find(
		(node) =>
			node.type === "button" &&
			node.props["aria-pressed"] === false &&
			nodeText(node).includes("SAB Extracting Release"),
	);
	act(() => {
		selectExtracting.props.onClick();
	});
	const extractingDetail = renderer.root.find(
		(node) =>
			node.type === "section" &&
			node.props["aria-label"] ===
				"Transfer details for SAB Extracting Release",
	);
	expect(nodeText(extractingDetail)).toContain(
		"Transfer cannot be paused or resumed in its current state. Manage transfers in SABnzbd.",
	);
});

it("keeps MemberRequestsView strictly read-only without calling /api/actions or rendering write controls", () => {
	const fetchSpy = vi.fn();
	vi.stubGlobal("fetch", fetchSpy);
	try {
		const staleOverseerr: Provider = {
			...overseerrProvider,
			reading: overseerrProvider.reading
				? { ...overseerrProvider.reading, checkedAt: STALE_AT }
				: undefined,
		};
		const html = renderToStaticMarkup(
			<MemberRequestsView
				model={makeModel({ isAdmin: false, providers: [staleOverseerr] })}
				inspect={() => undefined}
				onOpenDownloads={() => undefined}
				now={NOW}
			/>,
		);

		expect(fetchSpy).not.toHaveBeenCalled();
		expect(html).toContain(
			"Only administrators can enable request reviews or approve and decline Overseerr requests",
		);
		expect(html).toContain("Movie request #42");
		expect(html).toContain("603");
		expect(html).toContain("Out of date");
		expect(html).toContain("Approval and decline require administrator access");
		expect(html).not.toContain("Approve request");
		expect(html).not.toContain("Allow request reviews");
		expect(html).not.toContain("<iframe");
	} finally {
		vi.unstubAllGlobals();
	}
});

it("isolates sample NowPlaying, Queue, and RequestReview with explicit sample labels and local state", () => {
	const sampleHtml = renderToStaticMarkup(
		<>
			<NowPlaying inspect={() => undefined} open={() => undefined} />
			<Queue
				paused={[]}
				toggle={() => undefined}
				approved={false}
				inspect={() => undefined}
				review={() => undefined}
			/>
			<RequestReview
				approved={false}
				approve={() => undefined}
				open={() => undefined}
				openMedia={() => undefined}
			/>
		</>,
	);

	expect(sampleHtml).toContain("Sample · Local to this tab");
	expect(sampleHtml).toContain("Review requests");
	expect(sampleHtml).toContain("North Shore");
	expect(sampleHtml).toContain("Approve request");
	expect(sampleHtml).toContain("Decline");
	expect(sampleHtml.split("Decide later")).toHaveLength(2);
	expect(sampleHtml).not.toContain("<iframe");
});

it("opens the queue at the pressed transfer, and requests, from Media rows", () => {
	const onOpenDownloads = vi.fn();
	const onOpenRequests = vi.fn();
	const inspect = vi.fn();
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<MediaView
				model={makeModel({ isAdmin: true })}
				services={kbMediaServices}
				inspect={inspect}
				onOpenDownloads={onOpenDownloads}
				onOpenRequests={onOpenRequests}
				onSelectService={() => undefined}
				now={NOW}
			/>,
		);
	});
	const row = (name: string) => {
		const found = tree?.root
			.findAllByProps({ className: "hub-row min-w-0" })
			.find((button) =>
				button
					.findAllByType("strong")
					.some((title) => title.children.join("") === name),
			);
		if (!found) throw new Error(`no row ${name}`);
		return found;
	};
	const { transfers } = collectDownloads(makeModel().providers, NOW);
	const concert = transfers.find(
		({ item }) => item.name === "Concert.2026.FLAC",
	);
	expect(concert).toBeDefined();
	expect(concert?.id).not.toBe(transfers[0]?.id);
	act(() => row("Concert.2026.FLAC").props.onClick());
	expect(onOpenDownloads.mock.calls).toEqual([[concert?.id]]);
	act(() => row("Movie request #42").props.onClick());
	expect(onOpenRequests).toHaveBeenCalledTimes(1);
	expect(inspect).not.toHaveBeenCalled();
	act(() => tree?.unmount());
});

it("gives every signed-in transfer one cell per column, also without a control", () => {
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(
			<DownloadsView
				model={makeModel({ isAdmin: false })}
				inspect={() => undefined}
				onOpenRequests={() => undefined}
				now={NOW}
			/>,
		);
	});
	const table = tree?.root.findByType("table");
	expect(
		table?.findAllByType("th").map((head) => head.children.join("")),
	).toEqual(["Title", "Source", "Progress", "Status", ""]);
	const rows = table?.findByType("tbody").findAllByType("tr") ?? [];
	expect(rows.length).toBeGreaterThan(1);
	for (const row of rows) {
		const cells = row.findAllByType("td");
		expect(cells).toHaveLength(5);
		expect(cells[4].findAllByType("button")).toHaveLength(0);
	}
	act(() => tree?.unmount());
});

it("gives the sample queue real table rows and says aloud what was paused", () => {
	let paused: string[] = [];
	const queue = () => (
		<Queue
			paused={paused}
			toggle={(name) => {
				paused = paused.includes(name) ? [] : [name];
			}}
			approved={false}
			inspect={() => undefined}
		/>
	);
	let tree: ReactTestRenderer | undefined;
	act(() => {
		tree = create(queue());
	});
	if (!tree) throw new Error("Queue did not mount");
	const { root } = tree;
	const heads = root.findAllByType("th");
	expect(heads.map((head) => head.children.join(""))).toEqual([
		"Title",
		"Client",
		"Progress",
		"Time left",
		"Action",
	]);
	for (const row of root.findByType("tbody").findAllByType("tr"))
		expect(row.findAllByType("td")).toHaveLength(heads.length);
	const pause = root
		.findAllByType("button")
		.find(({ props }) => props["aria-label"] === "Pause Planet Earth III");
	act(() => pause?.props.onClick());
	act(() => tree?.update(queue()));
	expect(root.findByType("output").children.join("")).toBe(
		"Planet Earth III paused",
	);
	act(() => tree?.unmount());
});

it("refreshes the provider via /api/providers poll after pause confirms so Paused shows and Resume can be proposed and confirmed without visiting Connections (J)", async () => {
	const pauseHash = "b".repeat(64);
	const resumeHash = "c".repeat(64);
	const PAUSED_AT = "2026-06-01T11:46:00.000Z";
	const RESUMED_AT = "2026-06-01T11:47:00.000Z";

	let liveStatus: "Downloading" | "Paused" = "Downloading";
	let savedStatus: "Downloading" | "Paused" = "Downloading";
	let savedCheckedAt = FRESH_AT;
	let jobs: unknown[] = [];
	const polls: string[] = [];

	const makeSab = (
		status: "Downloading" | "Paused",
		checkedAt: string,
	): Provider => ({
		...sabProvider,
		updatedAt: checkedAt,
		reading: {
			ok: true,
			checkedAt,
			detail: "2 items reported.",
			items: [
				{
					id: "sabnzbd:transfer:nzo-1",
					name: "Documentary.2026.1080p",
					kind: "transfer",
					status,
					detail: status === "Paused" ? "1.4 GB · Paused" : "1.4 GB · 00:09:12",
					progress: 72,
				},
			],
		},
	});

	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;

			if (url === "/api/providers" && method === "GET") {
				return Response.json({
					providers: [makeSab(savedStatus, savedCheckedAt)],
					canSave: true,
				});
			}
			if (url === "/api/providers" && body?.action === "poll") {
				polls.push(String(body.id));
				savedStatus = liveStatus;
				savedCheckedAt = liveStatus === "Paused" ? PAUSED_AT : RESUMED_AT;
				const updated = makeSab(savedStatus, savedCheckedAt);
				return Response.json({
					provider: updated,
					reading: updated.reading,
				});
			}
			if (url === "/api/actions" && method === "GET") {
				return Response.json({ jobs });
			}
			if (
				url === "/api/actions" &&
				body?.action === "downloads_list_transfers"
			) {
				return Response.json({
					result: {
						connections: [
							{
								providerId: sabProvider.id,
								providerName: sabProvider.name,
								driver: "sabnzbd",
								controlsEnabled: true,
								lastCheck: "ok",
								checkedAt: savedCheckedAt,
							},
						],
						transfers: [],
					},
				});
			}
			if (
				url === "/api/actions" &&
				body?.action === "download_control_transfer"
			) {
				const op = body.input.operation;
				// Mirror server prepareDownloadControl: reject resume unless saved reading is Paused.
				if (op === "resume" && savedStatus !== "Paused") {
					return Response.json(
						{ error: "Transfer is not paused in the last check" },
						{ status: 409 },
					);
				}
				const job = {
					id:
						op === "pause"
							? "22222222-2222-4222-8222-222222222221"
							: "22222222-2222-4222-8222-222222222222",
					action: "download_control_transfer",
					actor: "ui",
					target: `sabnzbd:${sabProvider.id}:transfer:nzo-1`,
					status: "pending",
					planHash: op === "pause" ? pauseHash : resumeHash,
					expiresAt: "2026-06-01T12:15:00.000Z",
					input: body.input,
					result: null,
					steps: [{ name: "preview", status: "ok", createdAt: savedCheckedAt }],
				};
				jobs = [job, ...jobs];
				return Response.json({ job });
			}
			if (url === "/api/actions" && body?.approve) {
				const isPause = body.planHash === pauseHash;
				// Mirror server approveDownloadControl: writes to downloader only, does not update saved reading.
				liveStatus = isPause ? "Paused" : "Downloading";
				const activityAt = isPause ? PAUSED_AT : RESUMED_AT;
				const settled = {
					id: body.approve,
					action: "download_control_transfer",
					actor: "ui",
					target: `sabnzbd:${sabProvider.id}:transfer:nzo-1`,
					status: "succeeded",
					planHash: body.planHash,
					createdAt: activityAt,
					expiresAt: "2026-06-01T12:15:00.000Z",
					input: {
						providerId: sabProvider.id,
						transferId: "nzo-1",
						operation: isPause ? "pause" : "resume",
					},
					result: {
						applied: "accepted",
						observed: isPause ? "paused" : "pausable",
						verifiedAt: isPause ? PAUSED_AT : RESUMED_AT,
					},
					steps: [
						{ name: "preview", status: "ok", createdAt: savedCheckedAt },
						{ name: "apply", status: "accepted", createdAt: savedCheckedAt },
						{ name: "verify", status: "succeeded", createdAt: savedCheckedAt },
					],
				};
				jobs = [
					settled,
					...jobs.filter(
						(entry) => (entry as { id?: string }).id !== settled.id,
					),
				];
				return Response.json({ job: settled });
			}
			throw new Error(
				`Unexpected fetch: ${method} ${url} ${JSON.stringify(body)}`,
			);
		}),
	);

	function Harness() {
		const connections = useConnections({
			userId: "u-admin-j",
			sample: false,
			isAdmin: true,
			onUnauthorized: () => undefined,
		});
		return (
			<DownloadsView
				model={connections}
				userId="u-admin-j"
				onUnauthorized={() => undefined}
				inspect={() => undefined}
				onOpenRequests={() => undefined}
				now={NOW}
			/>
		);
	}

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const flush = async () => {
		for (let i = 0; i < 8; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	};

	let renderer: ReturnType<typeof create> | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<Harness />
			</QueryClientProvider>,
		);
		await Promise.resolve();
		await Promise.resolve();
	});
	if (!renderer) throw new Error("renderer missing");
	await act(flush);

	// 1. Propose and confirm Pause.
	const pauseBtn = renderer.root.find(
		(node) =>
			node.type === "button" &&
			node.props["aria-label"] === "Pause Documentary.2026.1080p",
	);
	await act(async () => {
		pauseBtn.props.onClick();
		await flush();
	});
	const confirmPauseBtn = renderer.root.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Pause transfer"),
	);
	await act(async () => {
		confirmPauseBtn.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("Transfer paused");
	expect(polls).toEqual([sabProvider.id]);

	// 2. Return to Downloads: row must show Paused and offer Resume without visiting Connections.
	const backBtn = renderer.root.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Back to downloads"),
	);
	await act(async () => {
		backBtn.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("Paused");
	const resumeBtn = renderer.root.find(
		(node) =>
			node.type === "button" &&
			node.props["aria-label"] === "Resume Documentary.2026.1080p",
	);
	expect(resumeBtn.props.disabled).toBe(false);

	// 3. Propose and confirm Resume.
	await act(async () => {
		resumeBtn.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("Confirm resume");
	const confirmResumeBtn = renderer.root.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Resume transfer"),
	);
	await act(async () => {
		confirmResumeBtn.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("Transfer resumed");
	expect(polls).toEqual([sabProvider.id, sabProvider.id]);

	const backBtn2 = renderer.root.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Back to downloads"),
	);
	await act(async () => {
		backBtn2.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("Downloading");
	expect(
		renderer.root.find(
			(node) =>
				node.type === "button" &&
				node.props["aria-label"] === "Pause Documentary.2026.1080p",
		).props.disabled,
	).toBe(false);
	expect(nodeText(renderer.root)).toContain("Queue activity");
	expect(nodeText(renderer.root)).toContain("Transfer resumed");
	expect(nodeText(renderer.root)).toContain("Transfer paused");
});

it("keeps the download control outcome shown and warns that the list is older if the post-write check fails (J)", async () => {
	const planHash = "d".repeat(64);
	let jobs: unknown[] = [];

	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;

			if (url === "/api/providers" && body?.action === "poll") {
				return Response.json(
					{ error: "Downloader unreachable" },
					{ status: 500 },
				);
			}
			if (url === "/api/actions" && method === "GET") {
				return Response.json({ jobs });
			}
			if (
				url === "/api/actions" &&
				body?.action === "downloads_list_transfers"
			) {
				return Response.json({
					result: {
						connections: [
							{
								providerId: sabProvider.id,
								providerName: sabProvider.name,
								driver: "sabnzbd",
								controlsEnabled: true,
								lastCheck: "ok",
								checkedAt: FRESH_AT,
							},
						],
						transfers: [],
					},
				});
			}
			if (
				url === "/api/actions" &&
				body?.action === "download_control_transfer"
			) {
				const job = {
					id: "33333333-3333-4333-8333-333333333333",
					action: "download_control_transfer",
					actor: "ui",
					target: `sabnzbd:${sabProvider.id}:transfer:nzo-1`,
					status: "pending",
					planHash,
					expiresAt: "2026-06-01T12:15:00.000Z",
					input: body.input,
					result: null,
					steps: [{ name: "preview", status: "ok", createdAt: FRESH_AT }],
				};
				jobs = [job];
				return Response.json({ job });
			}
			if (url === "/api/actions" && body?.approve) {
				const settled = {
					id: "33333333-3333-4333-8333-333333333333",
					action: "download_control_transfer",
					actor: "ui",
					target: `sabnzbd:${sabProvider.id}:transfer:nzo-1`,
					status: "succeeded",
					planHash,
					expiresAt: "2026-06-01T12:15:00.000Z",
					input: {
						providerId: sabProvider.id,
						transferId: "nzo-1",
						operation: "pause",
					},
					result: {
						applied: "accepted",
						observed: "paused",
						verifiedAt: FRESH_AT,
					},
					steps: [
						{ name: "preview", status: "ok", createdAt: FRESH_AT },
						{ name: "apply", status: "accepted", createdAt: FRESH_AT },
						{ name: "verify", status: "succeeded", createdAt: FRESH_AT },
					],
				};
				jobs = [settled];
				return Response.json({ job: settled });
			}
			throw new Error(`Unexpected fetch: ${method} ${url}`);
		}),
	);

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const flush = async () => {
		for (let i = 0; i < 8; i++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	};

	let renderer: ReturnType<typeof create> | undefined;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={queryClient}>
				<DownloadsView
					model={makeModel({ isAdmin: true })}
					userId="u-admin-j-fail"
					onUnauthorized={() => undefined}
					inspect={() => undefined}
					onOpenRequests={() => undefined}
					now={NOW}
				/>
			</QueryClientProvider>,
		);
		await Promise.resolve();
		await Promise.resolve();
	});
	if (!renderer) throw new Error("renderer missing");
	await act(flush);

	const pauseBtn = renderer.root.find(
		(node) =>
			node.type === "button" &&
			node.props["aria-label"] === "Pause Documentary.2026.1080p",
	);
	await act(async () => {
		pauseBtn.props.onClick();
		await flush();
	});
	const confirmBtn = renderer.root.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Pause transfer"),
	);
	await act(async () => {
		confirmBtn.props.onClick();
		await flush();
	});

	// Result stays shown AND user is told the list is from an older check.
	expect(nodeText(renderer.root)).toContain("Transfer paused");
	expect(nodeText(renderer.root)).toContain("Verified in Main SABnzbd");
	expect(nodeText(renderer.root)).toContain("older check");

	const backBtn = renderer.root.find(
		(node) =>
			node.type === "button" && nodeText(node).includes("Back to downloads"),
	);
	await act(async () => {
		backBtn.props.onClick();
		await flush();
	});
	expect(nodeText(renderer.root)).toContain("older check");
	expect(nodeText(renderer.root)).toContain("Documentary.2026.1080p");
});

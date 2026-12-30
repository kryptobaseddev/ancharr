import { expect, it, vi } from "vitest";
import { readMedia } from "./media.server";
import { createProviderRequest } from "./provider-fetch.server";
import {
	type BackupReading,
	type Driver,
	homeRoomsMissingId,
} from "./providers";

type Call = { path: string; options?: RequestInit };

async function read(
	driver: Driver,
	responses: Map<string, unknown>,
	options?: { homeStates?: boolean; homeRooms?: boolean },
) {
	const calls: Call[] = [];
	const request = vi.fn(async (path: string, options?: RequestInit) => {
		calls.push({ path, options });
		if (!responses.has(path)) throw new Error("Unexpected synthetic path");
		const response = responses.get(path);
		if (response instanceof Error) throw response;
		return response;
	});
	let backups: BackupReading[] | undefined;
	const items = await readMedia(
		{
			driver,
			baseUrl: "https://provider.example.test",
			identity: "synthetic-user",
			token: "synthetic-token",
			...options,
		},
		request,
		undefined,
		undefined,
		(read) => {
			backups = read;
		},
	);
	return { items, calls, backups };
}

const arrCases = [
	["radarr", "v3"],
	["sonarr", "v3"],
	["lidarr", "v1"],
] satisfies [Driver, "v1" | "v3"][];

const includes: Record<string, string> = {
	radarr: "",
	sonarr: "&includeSeries=true",
	lidarr: "&includeArtist=true",
};
const queueIncludes: Record<string, string> = {
	radarr: "&includeMovie=true",
	sonarr: "&includeSeries=true",
	lidarr: "&includeArtist=true",
};
const arrTitles: Record<string, string> = {
	radarr: "Synthetic Title (2025)",
	sonarr: "Synthetic Show S01E02",
	lidarr: "Synthetic Artist – Synthetic Title",
};
const arrRecord = {
	title: "Synthetic Title",
	year: 2025,
	seasonNumber: 1,
	episodeNumber: 2,
	series: { title: "Synthetic Show", path: "/private/path" },
	artist: { artistName: "Synthetic Artist" },
};

it.each(
	arrCases,
)("reads %s queue, missing, upcoming and health readings", async (driver, version) => {
	vi.useFakeTimers({ now: new Date("2026-01-10T00:00:00.000Z") });
	try {
		const include = includes[driver];
		const calendar = `/api/${version}/calendar?start=2026-01-10T00%3A00%3A00.000Z&end=2026-01-24T00%3A00%3A00.000Z${include}`;
		const missing = `/api/${version}/wanted/missing?page=1&pageSize=20&monitored=true${include}`;
		const { items, calls, backups } = await read(
			driver,
			new Map<string, unknown>([
				[
					`/api/${version}/queue?pageSize=50${queueIncludes[driver]}`,
					{
						records: [
							{
								id: 9,
								title: "Synthetic download",
								trackedDownloadState: "downloading",
								size: 200,
								sizeleft: 50,
								statusMessages: [
									{ title: null, messages: null },
									{ title: "Synthetic download", messages: [] },
									{ title: "File", messages: ["Not an upgrade"] },
								],
								outputPath: "/private/path",
							},
						],
					},
				],
				[
					`/api/${version}/health`,
					[
						{
							id: 2,
							source: "Synthetic check",
							type: "warning",
							message: "Example alert",
						},
					],
				],
				[missing, { totalRecords: 3, records: [{ id: 5, ...arrRecord }] }],
				[
					`/api/${version}/system/backup`,
					[
						{ name: "older.zip", time: "2026-01-08T00:00:00Z" },
						{ name: "newest.zip", time: "2026-01-09T23:00:00Z" },
					],
				],
				[
					calendar,
					[
						{
							id: 7,
							...arrRecord,
							inCinemas: "2025-12-01T00:00:00Z",
							releaseDate: "2026-01-12T00:00:00Z",
							airDateUtc: "2026-01-12T00:00:00Z",
							hasFile: false,
						},
						{ id: 8, ...arrRecord, releaseDate: "2026-03-01T00:00:00Z" },
					],
				],
			]),
		);
		expect(calls.map((call) => call.path).sort()).toEqual(
			[
				`/api/${version}/health`,
				`/api/${version}/queue?pageSize=50${queueIncludes[driver]}`,
				`/api/${version}/history?page=1&pageSize=50&sortKey=date&sortDirection=descending`,
				`/api/${version}/system/backup`,
				missing,
				calendar,
			].sort(),
		);
		for (const call of calls) {
			expect(call.options?.method).toBeUndefined();
			expect(call.options?.headers).toEqual({ "X-Api-Key": "synthetic-token" });
		}
		expect(backups).toEqual([
			{
				name: "System backup",
				lastSuccessAt: "2026-01-09T23:00:00.000Z",
				lastAttemptAt: null,
			},
		]);
		expect(items).toEqual([
			{
				id: `${driver}:health:2`,
				name: "Synthetic check",
				kind: "service",
				status: "Warning",
				detail: "Example alert",
			},
			{
				id: `${driver}:queue:9`,
				name: "Synthetic download",
				kind: "transfer",
				status: "Downloading",
				detail: "Not an upgrade",
				progress: 75,
				labels: { size: "150 B of 200 B transferred" },
			},
			{
				id: `${driver}:missing:total`,
				name: "Missing monitored items",
				kind: "missing",
				status: "3 missing",
				detail: "Showing the first 1",
			},
			{
				id: `${driver}:missing:5`,
				name: arrTitles[driver],
				kind: "missing",
				status: "Missing",
				detail: "Monitored and not downloaded",
			},
			{
				id: `${driver}:calendar:7`,
				name: arrTitles[driver],
				kind: "upcoming",
				status: "Due 2026-01-12",
				labels: { date: "2026-01-12" },
			},
		]);
		expect(JSON.stringify(items)).not.toContain("/private/path");
	} finally {
		vi.useRealTimers();
	}
});

it.each(
	arrCases,
)("marks %s backup dates not known without losing other readings", async (driver, version) => {
	vi.useFakeTimers({ now: new Date("2026-01-10T00:00:00.000Z") });
	try {
		const include = includes[driver];
		const backupPath = `/api/${version}/system/backup`;
		const base = new Map<string, unknown>([
			[
				`/api/${version}/queue?pageSize=50${queueIncludes[driver]}`,
				{ records: [] },
			],
			[`/api/${version}/health`, []],
			[
				`/api/${version}/wanted/missing?page=1&pageSize=20&monitored=true${include}`,
				{ totalRecords: 0, records: [] },
			],
			[
				`/api/${version}/calendar?start=2026-01-10T00%3A00%3A00.000Z&end=2026-01-24T00%3A00%3A00.000Z${include}`,
				[],
			],
		]);
		const cases: [string, unknown][] = [
			["empty", []],
			["future", [{ name: "future.zip", time: "2026-01-11T00:00:00Z" }]],
			["malformed", [{ name: "bad.zip", time: "yesterday" }]],
			["invalid", { records: [] }],
			...([401, 403, 404] as const).map((status): [string, unknown] => [
				`HTTP ${status}`,
				new Error(`Provider returned HTTP ${status}`),
			]),
		];
		for (const [kind, response] of cases) {
			const { items, backups } = await read(
				driver,
				new Map([...base, [backupPath, response]]),
			);
			expect(items, kind).toHaveLength(1);
			expect(items[0]?.status, kind).toBe("0 missing");
			expect(backups, kind).toEqual([
				{
					name: expect.any(String),
					lastSuccessAt: null,
					lastAttemptAt: null,
				},
			]);
			expect(JSON.stringify(items), kind).not.toContain("backups");
		}
		// A file dated in the future does not hide the older one that is real.
		const { backups } = await read(
			driver,
			new Map([
				...base,
				[
					backupPath,
					[{ time: "2026-01-11T00:00:00Z" }, { time: "2026-01-08T00:00:00Z" }],
				],
			]),
		);
		expect(backups?.[0]?.lastSuccessAt).toBe("2026-01-08T00:00:00.000Z");
	} finally {
		vi.useRealTimers();
	}
});

it.each(
	arrCases,
)("reads %s download history and ID-bound library paths", async (driver, version) => {
	vi.useFakeTimers({ now: new Date("2026-01-10T00:00:00.000Z") });
	try {
		const include = includes[driver];
		const calendar = `/api/${version}/calendar?start=2026-01-10T00%3A00%3A00.000Z&end=2026-01-24T00%3A00%3A00.000Z${include}`;
		const missing = `/api/${version}/wanted/missing?page=1&pageSize=20&monitored=true${include}`;
		const imported =
			driver === "lidarr" ? "downloadImported" : "downloadFolderImported";
		const entity =
			driver === "radarr"
				? { movie: { rootFolderPath: "/synthetic/movies" } }
				: driver === "sonarr"
					? { series: { rootFolderPath: "/synthetic/shows" } }
					: { artist: { rootFolderPath: "/synthetic/music" } };
		const { items } = await read(
			driver,
			new Map<string, unknown>([
				[
					`/api/${version}/queue?pageSize=50${queueIncludes[driver]}`,
					{
						records: [
							{
								id: 9,
								title: "Synthetic queued title",
								downloadId: "download-9",
								outputPath: "/private/download/path",
								size: 200,
								sizeleft: 50,
								...entity,
							},
						],
					},
				],
				[`/api/${version}/health`, []],
				[missing, { totalRecords: 0, records: [] }],
				[calendar, []],
				[
					`/api/${version}/history?page=1&pageSize=50&sortKey=date&sortDirection=descending`,
					{
						records: [
							{
								id: 1,
								eventType: "grabbed",
								sourceTitle: "Synthetic start",
								date: "2026-01-09T23:59:00Z",
								downloadId: "download-9",
							},
							{
								id: 2,
								eventType: imported,
								sourceTitle: "Synthetic import",
								date: "2026-01-09T23:58:00Z",
							},
							// The next episode or track of the same import.
							{
								id: 5,
								eventType: imported,
								sourceTitle: "Synthetic import",
								date: "2026-01-09T23:57:30Z",
							},
							{
								id: 3,
								eventType: "downloadFailed",
								sourceTitle: "Not queue activity",
								date: "2026-01-09T23:57:00Z",
							},
							{
								id: 4,
								eventType: "grabbed",
								sourceTitle: "No event time",
							},
						],
					},
				],
			]),
		);
		const transfer = items.find((item) => item.kind === "transfer");
		expect(transfer?.labels).toMatchObject({
			downloadId: "download-9",
			libraryFolder:
				driver === "radarr"
					? "/synthetic/movies"
					: driver === "sonarr"
						? "/synthetic/shows"
						: "/synthetic/music",
		});
		expect(JSON.stringify(items)).not.toContain("/private/download/path");
		// Their totals need the whole library list; the media server reports them.
		expect(items.some((item) => item.kind === "library")).toBe(false);
		expect(items.filter((item) => item.kind === "activity")).toEqual([
			{
				id: `${driver}:history:1`,
				name: "Synthetic start",
				kind: "activity",
				status: "Download started",
				labels: {
					eventType: "grabbed",
					at: "2026-01-09T23:59:00.000Z",
					downloadId: "download-9",
				},
			},
			{
				id: `${driver}:history:2`,
				name: "Synthetic import",
				kind: "activity",
				status: "Library import complete",
				labels: {
					eventType: imported,
					at: "2026-01-09T23:58:00.000Z",
				},
			},
		]);
	} finally {
		vi.useRealTimers();
	}
});

it("still reads the queue when the answer with library folders is too large", async () => {
	vi.useFakeTimers({ now: new Date("2026-01-10T00:00:00.000Z") });
	try {
		const { items } = await read(
			"radarr",
			new Map<string, unknown>([
				[
					"/api/v3/queue?pageSize=50",
					{ records: [{ id: 9, title: "Synthetic download" }] },
				],
				["/api/v3/health", []],
				[
					"/api/v3/wanted/missing?page=1&pageSize=20&monitored=true",
					{ totalRecords: 0, records: [] },
				],
				[
					"/api/v3/calendar?start=2026-01-10T00%3A00%3A00.000Z&end=2026-01-24T00%3A00%3A00.000Z",
					[],
				],
			]),
		);
		expect(items[0]).toMatchObject({
			name: "Synthetic download",
			kind: "transfer",
		});
	} finally {
		vi.useRealTimers();
	}
});

it("reports an empty missing list as zero without inventing items", async () => {
	vi.useFakeTimers({ now: new Date("2026-01-10T00:00:00.000Z") });
	try {
		const { items } = await read(
			"radarr",
			new Map<string, unknown>([
				["/api/v3/queue?pageSize=50&includeMovie=true", { records: [] }],
				["/api/v3/health", []],
				[
					"/api/v3/wanted/missing?page=1&pageSize=20&monitored=true",
					{ totalRecords: 0, records: [] },
				],
				[
					"/api/v3/calendar?start=2026-01-10T00%3A00%3A00.000Z&end=2026-01-24T00%3A00%3A00.000Z",
					[],
				],
			]),
		);
		expect(items).toEqual([
			{
				id: "radarr:missing:total",
				name: "Missing monitored items",
				kind: "missing",
				status: "0 missing",
			},
		]);
	} finally {
		vi.useRealTimers();
	}
});

it("rejects a malformed missing list instead of guessing", async () => {
	vi.useFakeTimers({ now: new Date("2026-01-10T00:00:00.000Z") });
	try {
		await expect(
			read(
				"sonarr",
				new Map<string, unknown>([
					["/api/v3/queue?pageSize=50&includeSeries=true", { records: [] }],
					["/api/v3/health", []],
					[
						"/api/v3/wanted/missing?page=1&pageSize=20&monitored=true&includeSeries=true",
						{ records: "not-a-list" },
					],
					[
						"/api/v3/calendar?start=2026-01-10T00%3A00%3A00.000Z&end=2026-01-24T00%3A00%3A00.000Z&includeSeries=true",
						[],
					],
				]),
			),
		).rejects.toThrow("Invalid sonarr response");
	} finally {
		vi.useRealTimers();
	}
});

it("reads Prowlarr alerts and enabled indexers, and the subtitles Bazarr still misses", async () => {
	const prowlarr = await read(
		"prowlarr",
		new Map([
			[
				"/api/v1/health",
				[{ source: "Indexer", type: "error", message: "Synthetic failure" }],
			],
			[
				"/api/v1/indexer",
				[
					{ enable: true, name: "Synthetic private indexer", fields: [] },
					{ enable: false },
					{ enable: true },
				],
			],
			[
				"/api/v1/system/backup",
				[{ name: "prowlarr.zip", time: "2026-01-09T00:00:00Z" }],
			],
		]),
	);
	expect(prowlarr.backups).toEqual([
		{
			name: "System backup",
			lastSuccessAt: "2026-01-09T00:00:00.000Z",
			lastAttemptAt: null,
		},
	]);
	expect(prowlarr.items[0]).toMatchObject({
		kind: "service",
		status: "Error",
		detail: "Synthetic failure",
	});
	expect(prowlarr.items[1]).toEqual({
		id: "prowlarr:indexers:enabled",
		name: "Indexers",
		kind: "library",
		status: "2 enabled",
	});
	expect(JSON.stringify(prowlarr.items)).not.toContain(
		"Synthetic private indexer",
	);

	const bazarr = await read(
		"bazarr",
		new Map([
			["/api/system/status", { data: { bazarr_version: "1.0-test" } }],
			[
				"/api/movies/wanted?start=0&length=1",
				{ total: 7, data: [{ title: "Synthetic private title" }] },
			],
			["/api/episodes/wanted?start=0&length=1", { total: 4, data: [{}] }],
		]),
	);
	expect(bazarr.calls).toEqual(
		[
			"/api/system/status",
			"/api/movies/wanted?start=0&length=1",
			"/api/episodes/wanted?start=0&length=1",
		].map((path) => ({
			path,
			options: { headers: { "X-API-KEY": "synthetic-token" } },
		})),
	);
	expect(bazarr.items).toEqual([
		{
			id: "bazarr:status",
			name: "Subtitle service",
			kind: "service",
			status: "Ready",
			detail: "1.0-test",
		},
		{
			id: "bazarr:wanted:movies",
			name: "Movie subtitles",
			kind: "library",
			status: "7 missing",
		},
		{
			id: "bazarr:wanted:episodes",
			name: "Episode subtitles",
			kind: "library",
			status: "4 missing",
		},
	]);
	expect(JSON.stringify(bazarr.items)).not.toContain("Synthetic private title");
});

it("keeps existing readings when optional metadata endpoints fail or are unsupported", async () => {
	const prowlarr = await read(
		"prowlarr",
		new Map([
			[
				"/api/v1/health",
				[
					{
						source: "Synthetic health",
						type: "warning",
						message: "Still here",
					},
				],
			],
		]),
	);
	expect(prowlarr.items).toHaveLength(1);
	expect(prowlarr.items[0].detail).toBe("Still here");
	expect(prowlarr.backups).toEqual([
		{ name: "System backup", lastSuccessAt: null, lastAttemptAt: null },
	]);

	const bazarr = await read(
		"bazarr",
		new Map([
			["/api/system/status", { data: { bazarr_version: "1.0-test" } }],
			["/api/movies/wanted?start=0&length=1", { total: 2, data: [{}] }],
			["/api/episodes/wanted?start=0&length=1", { data: [{}] }],
		]),
	);
	expect(bazarr.items.map(({ id }) => id)).toEqual([
		"bazarr:status",
		"bazarr:wanted:movies",
	]);
});

it("lists pending Overseerr requests by number when no title is known", async () => {
	const { items, calls } = await read(
		"overseerr",
		new Map([
			[
				"/api/v1/request?filter=pending&take=50",
				{
					results: [
						{
							id: 7,
							status: 1,
							media: { mediaType: "tv" },
							seasons: [{ seasonNumber: 1 }, { seasonNumber: 2 }],
							requestedBy: { email: "private@example.test" },
						},
						{ id: 8, status: 2, media: { mediaType: "movie" } },
					],
				},
			],
		]),
	);
	expect(calls[0].options?.headers).toEqual({ "X-Api-Key": "synthetic-token" });
	expect(items).toEqual([
		{
			id: "overseerr:request:7",
			name: "Series request #7",
			kind: "request",
			status: "Pending",
			detail: "Series · Seasons 1, 2",
		},
	]);
	expect(JSON.stringify(items)).not.toContain("private@example.test");
});

it("labels Overseerr requests with their public TMDB identity when reported", async () => {
	const { items } = await read(
		"overseerr",
		new Map([
			[
				"/api/v1/request?filter=pending&take=50",
				{
					results: [
						{ id: 9, status: 1, media: { mediaType: "movie", tmdbId: 603 } },
						{ id: 10, status: 1, media: { mediaType: "music", tmdbId: 5 } },
						{ id: 11, status: 1, media: { mediaType: "tv", tmdbId: -1 } },
					],
				},
			],
		]),
	);
	expect(items.map((item) => item.labels)).toEqual([
		{ mediaType: "movie", tmdbId: "603" },
		undefined,
		undefined,
	]);
});

it("names Overseerr requests by title, bounded in number, time and text", async () => {
	const list = "/api/v1/request?filter=pending&take=50";
	const ask = (id: number, mediaType: string, tmdbId: number, rest = {}) => ({
		id,
		status: 1,
		media: { mediaType, tmdbId },
		...rest,
	});
	const { items, calls } = await read(
		"overseerr",
		new Map<string, unknown>([
			[
				list,
				{
					results: [
						ask(1, "movie", 603, {
							requestedBy: { username: "Sam", email: "sam@example.test" },
						}),
						ask(2, "tv", 95396, {
							seasons: [{ seasonNumber: 2 }, { seasonNumber: 0 }],
							requestedBy: { plexUsername: "sam@example.test" },
						}),
						ask(3, "movie", 5),
						ask(4, "movie", 6),
						ask(5, "movie", 603, {
							requestedBy: {
								username: "kim@example.test",
								jellyfinUsername: "Kim",
							},
						}),
					],
				},
			],
			[
				"/api/v1/movie/603",
				{ id: 603, title: "Film", releaseDate: "1999-03-31" },
			],
			[
				"/api/v1/tv/95396",
				{ id: 95396, name: "Bad\u202e\nshow", firstAirDate: "" },
			],
			// Another title's answer names nothing, and movie 6 fails.
			["/api/v1/movie/5", { id: 50, title: "Wrong" }],
		]),
	);
	expect(items.map(({ name, detail }) => [name, detail])).toEqual([
		["Film (1999)", "Movie · Request #1"],
		["Bad show", "Series · Season 2 · Specials · Request #2"],
		["Movie request #3", "Movie"],
		["Movie request #4", "Movie"],
		["Film (1999)", "Movie · Request #5"],
	]);
	expect(items[0].labels).toEqual({
		mediaType: "movie",
		tmdbId: "603",
		requestedBy: "Sam",
	});
	expect(items[4].labels?.requestedBy).toBe("Kim");
	expect(JSON.stringify(items)).not.toContain("example.test");
	// One title is asked for once, with the key and a time limit, and each kind of server once.
	expect(calls).toHaveLength(7);
	expect(calls[1].options).toMatchObject({
		headers: { "X-Api-Key": "synthetic-token" },
		signal: expect.any(AbortSignal),
	});

	const many = await read(
		"overseerr",
		new Map([
			[
				list,
				{
					results: Array.from({ length: 60 }, (_, i) => ask(i, "movie", i + 1)),
				},
			],
		]),
	);
	expect(many.items).toHaveLength(60);
	expect(many.calls).toHaveLength(52);

	const spent = vi
		.spyOn(AbortSignal, "timeout")
		.mockReturnValue(AbortSignal.abort());
	const late = await read(
		"overseerr",
		new Map([[list, { results: [ask(1, "movie", 603)] }]]),
	);
	spent.mockRestore();
	expect(late.calls).toHaveLength(1);
	expect(late.items[0].name).toBe("Movie request #1");
});

it("says where an Overseerr request goes, only as far as Overseerr reports it", async () => {
	const server = (id: number, name: string, rest = {}) => ({
		id,
		name,
		is4k: false,
		isDefault: false,
		activeDirectory: "/data/movies",
		activeProfileId: 4,
		apiKey: "leaked-key",
		...rest,
	});
	const movie = (id: number, rest = {}) => ({
		id,
		status: 1,
		media: { mediaType: "movie" },
		serverId: null,
		profileId: null,
		rootFolder: null,
		is4k: false,
		...rest,
	});
	const series = (id: number, rest = {}) =>
		movie(id, { media: { mediaType: "tv" }, ...rest });
	const profiles = [
		{ id: 4, name: "HD 1080p" },
		{ id: 5, name: "Ultra HD" },
	];
	const { items, calls } = await read(
		"overseerr",
		new Map<string, unknown>([
			[
				"/api/v1/request?filter=pending&take=50",
				{
					results: [
						movie(1),
						movie(2, { serverId: 1, profileId: 5, rootFolder: "/data/kids/" }),
						movie(3, { is4k: true }),
						movie(4, { serverId: 9 }),
						series(5),
						series(6, { profileId: 4, rootFolder: "/data/tv" }),
					],
				},
			],
			[
				"/api/v1/service/radarr",
				[
					server(0, "Radarr", { isDefault: true }),
					server(1, "Radarr Kids"),
					server(2, "Radarr 4K", { isDefault: true, is4k: true }),
				],
			],
			[
				"/api/v1/service/radarr/0",
				{
					profiles,
					rootFolders: [{ path: "/data/movies/", freeSpace: 2 * 1024 ** 4 }],
				},
			],
			[
				"/api/v1/service/radarr/1",
				{ profiles, rootFolders: [{ path: "/data/kids" }] },
			],
			// Radarr 4K does not answer, so only its name and folder are known.
			[
				"/api/v1/service/sonarr",
				[
					server(0, "Sonarr", {
						isDefault: true,
						activeDirectory: "/data/tv",
						activeAnimeDirectory: "/data/anime",
						activeAnimeProfileId: 5,
					}),
				],
			],
			["/api/v1/service/sonarr/0", { profiles, rootFolders: [] }],
		]),
	);
	expect(items.map(({ labels }) => labels)).toEqual([
		{
			manager: "Radarr",
			profile: "HD 1080p",
			folder: "/data/movies",
			freeSpace: "2 TB",
		},
		{ manager: "Radarr Kids", profile: "Ultra HD", folder: "/data/kids/" },
		{ manager: "Radarr 4K", folder: "/data/movies" },
		// A server Overseerr no longer lists, so nothing is known.
		undefined,
		// Overseerr picks its anime or its usual defaults only at approval.
		{ manager: "Sonarr" },
		{ manager: "Sonarr", profile: "HD 1080p", folder: "/data/tv" },
	]);
	expect(JSON.stringify(items)).not.toContain("leaked-key");
	expect(calls).toHaveLength(7);

	const many = await read(
		"overseerr",
		new Map<string, unknown>([
			[
				"/api/v1/request?filter=pending&take=50",
				{
					results: Array.from({ length: 9 }, (_, i) =>
						movie(i, { serverId: i }),
					),
				},
			],
			[
				"/api/v1/service/radarr",
				Array.from({ length: 9 }, (_, i) => server(i, `Radarr ${i}`)),
			],
		]),
	);
	expect(many.items[8].labels?.manager).toBe("Radarr 8");
	expect(many.calls).toHaveLength(6);
});

it("maps Plex sessions to playback without user or device details", async () => {
	const { items, calls } = await read(
		"plex",
		new Map<string, unknown>([
			["/library/sections", { MediaContainer: {} }],
			[
				"/status/sessions",
				{
					MediaContainer: {
						Metadata: [
							{
								sessionId: "session-1",
								title: "Episode title",
								grandparentTitle: "Synthetic series",
								type: "episode",
								duration: 1000,
								viewOffset: 250,
								Player: { state: "paused", address: "192.0.2.10" },
								User: { title: "Private viewer" },
								Media: [
									{
										videoResolution: "4k",
										width: 3840,
										height: 2160,
										file: "/private/path",
									},
								],
							},
						],
					},
				},
			],
		]),
	);
	expect(calls[0]).toEqual({
		path: "/status/sessions",
		options: {
			headers: {
				Accept: "application/json",
				"X-Plex-Token": "synthetic-token",
			},
		},
	});
	expect(items).toEqual([
		{
			id: "plex:stream:session-1",
			name: "Synthetic series — Episode title",
			kind: "stream",
			status: "Paused",
			detail: "Episode · 3840×2160",
			progress: 25,
		},
	]);
	expect(JSON.stringify(items)).not.toContain("Private viewer");
	expect(JSON.stringify(items)).not.toContain("192.0.2.10");
});

it("maps Tautulli activity and rejects an unsuccessful result safely", async () => {
	const path = "/api/v2?cmd=get_activity";
	const { items, calls } = await read(
		"tautulli",
		new Map([
			[
				path,
				{
					response: {
						result: "success",
						data: {
							sessions: [
								{
									session_key: "12",
									title: "Synthetic movie",
									media_type: "movie",
									state: "playing",
									duration: "2000",
									view_offset: "1000",
									stream_video_full_resolution: "1080p",
									stream_video_width: "1920",
									stream_video_height: "1080",
									video_full_resolution: "4k",
									video_width: "3840",
									video_height: "2160",
								},
							],
						},
					},
				},
			],
		]),
	);
	expect(calls[0].options?.headers).toEqual({ "X-Api-Key": "synthetic-token" });
	expect(items[0]).toEqual({
		id: "tautulli:stream:12",
		name: "Synthetic movie",
		kind: "stream",
		status: "Playing",
		detail: "Movie · 1920×1080",
		progress: 50,
	});
	await expect(
		read("tautulli", new Map([[path, { response: { result: "error" } }]])),
	).rejects.toThrow("Tautulli activity request failed");
});

it("reads named Home Assistant rooms without states, people or presence", async () => {
	const { items, calls } = await read(
		"home-assistant",
		new Map([
			[
				"/api/template",
				{
					total: 3,
					entities: [
						{
							entity_id: "light.one",
							area_id: "living",
							area_name: "Living room",
							attributes: { friendly_name: "Kitchen lamp" },
						},
						{ entity_id: "light.two_left", attributes: {} },
						{
							entity_id: "person.sam",
							state: "home",
							attributes: { friendly_name: "Private person" },
						},
						{ entity_id: "device_tracker.phone", state: "home" },
						{ entity_id: "presence.sam", state: "home" },
						{
							entity_id: "sensor.bedroom",
							state: "21.5",
							attributes: { friendly_name: "Private sensor" },
						},
						{
							entity_id: "scene.movie",
							attributes: { entity_id: ["light.one"] },
						},
					],
				},
			],
		]),
		{ homeRooms: true },
	);
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({
		path: "/api/template",
		options: {
			method: "POST",
			headers: {
				Authorization: "Bearer synthetic-token",
				"Content-Type": "application/json",
			},
		},
	});
	const template = JSON.parse(String(calls[0].options?.body)).template;
	expect(template).toContain('{% if false or entity.state == "unavailable" %}');
	expect(template).not.toMatch(/brightness|temperature|color|percentage/);
	expect(template).toContain("length < 200");
	expect(template).not.toMatch(/person|device_tracker|presence/);
	expect(items).toEqual([
		{
			id: "home-assistant:room:living",
			name: "Living room",
			kind: "room",
			status: "1 device",
			labels: { area: "living" },
		},
		{
			id: "home-assistant:entity:light.one",
			name: "Kitchen lamp",
			kind: "service",
			status: "Light",
			labels: { domain: "light", area: "living" },
		},
		{
			id: "home-assistant:entity:light.two_left",
			name: "Two left",
			kind: "service",
			status: "Light",
			labels: { domain: "light" },
		},
		{
			id: "home-assistant:entity:scene.movie",
			name: "Movie",
			kind: "scene",
			status: "Scene",
			labels: {
				domain: "scene",
				changes: "light.one",
				members: expect.stringMatching(/^[0-9a-f]{64}$/),
			},
		},
	]);
	expect(JSON.stringify(items)).not.toMatch(
		/Private|21\.5|brightness|sam|phone/i,
	);
});

const homeConfig = {
	driver: "home-assistant" as const,
	baseUrl: "https://provider.example.test",
	token: "synthetic-token",
};
const homeStateList = [
	{
		entity_id: "switch.fan",
		state: "unavailable",
		attributes: { friendly_name: "Fan" },
	},
	{
		entity_id: "light.one",
		state: "on",
		attributes: { friendly_name: "Lamp", brightness: 255 },
	},
	{ entity_id: "scene.movie", state: "2026-12-24T20:15:00+00:00" },
	{ entity_id: "person.sam", state: "home", attributes: {} },
	{ entity_id: "device_tracker.phone", state: "home" },
	{ entity_id: "sensor.bedroom", state: "21.5" },
	{
		entity_id: "sensor.backup_last_successful_automatic_backup",
		state: "2026-01-09T23:00:00+00:00",
		attributes: { friendly_name: "Translated success name" },
	},
	{
		entity_id: "sensor.backup_last_attempted_automatic_backup",
		state: "2026-01-10T00:00:00Z",
		attributes: { friendly_name: "Translated attempt name" },
	},
];

it.each([
	[false, undefined],
	[true, "100%"],
])("lists devices without asking for rooms unless told to, states saved: %s", async (homeStates, lamp) => {
	const request = vi.fn(async (_path: string) => homeStateList);
	const onBackups = vi.fn();
	const items = await readMedia(
		{ ...homeConfig, homeStates },
		request,
		undefined,
		undefined,
		onBackups,
	);
	// A template request with an ordinary token would count as a failed sign-in at every check.
	expect(request.mock.calls.map(([path]) => path)).toEqual(["/api/states"]);
	expect(items.map(({ name, detail }) => [name, detail])).toEqual([
		["Lamp", lamp],
		["Fan", "Not reachable"],
		["Movie", undefined],
	]);
	expect(onBackups).toHaveBeenCalledWith([
		{
			name: "Home Assistant automatic backup",
			lastSuccessAt: "2026-01-09T23:00:00.000Z",
			lastAttemptAt: "2026-01-10T00:00:00.000Z",
		},
	]);
	expect(JSON.stringify(items)).not.toMatch(
		/2026-12-24|sam|phone|21\.5|Translated/,
	);
});

it.each([
	"unknown",
	"unavailable",
	"2026-01-11T00:00:00Z",
	"not-a-date",
])("marks a Home Assistant backup state of %s as not known", async (state) => {
	vi.useFakeTimers({ now: new Date("2026-01-10T00:00:00.000Z") });
	try {
		const onBackups = vi.fn();
		const items = await readMedia(
			homeConfig,
			async () => [
				{
					entity_id: "sensor.backup_last_successful_automatic_backup",
					state,
				},
				{
					entity_id: "sensor.backup_last_attempted_automatic_backup",
					state: "unavailable",
				},
			],
			undefined,
			undefined,
			onBackups,
		);
		expect(items).toEqual([]);
		expect(onBackups).toHaveBeenCalledWith([
			{
				name: "Home Assistant automatic backup",
				lastSuccessAt: null,
				lastAttemptAt: null,
			},
		]);
	} finally {
		vi.useRealTimers();
	}
});

it("reads backup sensors beside, not inside, Home Assistant room items", async () => {
	const onBackups = vi.fn();
	const items = await readMedia(
		{ ...homeConfig, homeRooms: true },
		async (_path, options) => {
			const template = JSON.parse(String(options?.body)).template;
			expect(template).toContain(
				"sensor.backup_last_successful_automatic_backup",
			);
			expect(template).toContain(
				"sensor.backup_last_attempted_automatic_backup",
			);
			return {
				total: 0,
				entities: [],
				backupEntities: [
					{
						entity_id: "sensor.backup_last_successful_automatic_backup",
						state: "2026-01-09T23:00:00Z",
					},
				],
			};
		},
		undefined,
		undefined,
		onBackups,
	);
	expect(items).toEqual([]);
	expect(onBackups).toHaveBeenCalledWith([
		{
			name: "Home Assistant automatic backup",
			lastSuccessAt: "2026-01-09T23:00:00.000Z",
			lastAttemptAt: null,
		},
	]);
});

it.each([
	401, 403,
])("says what to do when the token may not read rooms (%i), and asks nothing more", async (status) => {
	const request = vi.fn(async () => {
		throw new Error(`Provider returned HTTP ${status}`);
	});
	await expect(
		readMedia({ ...homeConfig, homeRooms: true }, request),
	).rejects.toThrow("Use an administrator's token, or turn rooms off");
	expect(request).toHaveBeenCalledTimes(1);
});

it("lists devices without rooms when Home Assistant refuses the template itself", async () => {
	const items = await readMedia(
		{ ...homeConfig, homeRooms: true },
		async (path) => {
			if (path === "/api/template")
				throw new Error("Provider returned HTTP 400");
			return homeStateList;
		},
	);
	expect(items.map(({ name }) => name)).toEqual([
		"Lamp",
		"Fan",
		"Movie",
		"Rooms",
	]);
	// Nobody has to guess why the rooms are gone.
	expect(items.at(-1)).toMatchObject({
		id: homeRoomsMissingId,
		status: "Not read",
		detail: expect.stringContaining("refused"),
	});
});

it("asks for an attribute only where it has a value", async () => {
	const { calls } = await read(
		"home-assistant",
		new Map([["/api/template", { total: 0, entities: [] }]]),
		{ homeStates: true, homeRooms: true },
	);
	const { template } = JSON.parse(String(calls[0].options?.body));
	expect(template).toContain("entity.attributes.get(name) is not none");
	expect(template).toContain('"color_mode"');
	expect(template).not.toMatch(/=entity\.attributes\.get/);
});

it("keeps every member of a long scene, so a lock in it is never hidden", async () => {
	const members = [
		...Array.from({ length: 200 }, (_, index) => `light.lamp_${index}`),
		"lock.front_door",
	];
	const [scene] = await readMedia(homeConfig, async () => [
		{
			entity_id: "scene.leave",
			state: "unknown",
			attributes: { entity_id: members },
		},
	]);
	expect(scene?.labels?.changes).toContain("lock.front_door");
	const [other] = await readMedia(homeConfig, async () => [
		{
			entity_id: "scene.leave",
			state: "unknown",
			attributes: { entity_id: members.slice(1) },
		},
	]);
	expect(other?.labels?.members).not.toBe(scene?.labels?.members);
});

it("shows only selected state attributes when an administrator opts in", async () => {
	const { items, calls } = await read(
		"home-assistant",
		new Map([
			[
				"/api/template",
				{
					total: 3,
					entities: [
						{
							entity_id: "light.lamps",
							state: "on",
							area_id: "living",
							area_name: "Living room",
							attributes: { friendly_name: "Lamps", brightness: 204 },
						},
						{
							entity_id: "cover.shades",
							state: "open",
							area_id: "living",
							area_name: "Living room",
							attributes: { friendly_name: "Shades", private: "not returned" },
						},
						{
							entity_id: "climate.thermostat",
							state: "heat",
							area_id: "living",
							area_name: "Living room",
							attributes: {
								friendly_name: "Thermostat",
								current_temperature: 71,
							},
						},
					],
				},
			],
		]),
		{ homeStates: true, homeRooms: true },
	);
	const { template } = JSON.parse(String(calls[0].options?.body));
	expect(template).toContain('{% if true or entity.state == "unavailable" %}');
	expect(template).toContain('"brightness"');
	expect(items[0]).toMatchObject({
		name: "Living room",
		status: "3 devices",
		detail: "2 active",
	});
	expect(items.map((item) => item.detail)).toEqual([
		"2 active",
		"80%",
		"Open",
		"71°",
	]);
	expect(JSON.stringify(items)).not.toContain("private");
});

it("saves a thermostat's own values and what a device says it lacks, from the one request", async () => {
	const states = [
		[
			"climate.hall",
			"heat",
			{
				current_temperature: 21.5,
				temperature: 20,
				min_temp: 7,
				max_temp: 35,
				supported_features: 1,
			},
		],
		[
			"climate.loft",
			"heat_cool",
			{
				current_temperature: 22,
				temperature: null,
				target_temp_low: 20,
				target_temp_high: 24,
				min_temp: 7,
				max_temp: 35,
				supported_features: 10,
			},
		],
		[
			"climate.gone",
			"unavailable",
			{ min_temp: 7, max_temp: 35, supported_features: 0 },
		],
		["fan.simple", "on", { supported_features: 0 }],
		["fan.full", "on", { supported_features: 5, percentage: 66.6 }],
		["fan.still", "off", { supported_features: 5, percentage: 0 }],
		["fan.wrong", "on", { supported_features: 5, percentage: 400 }],
		["fan.back", "on", { supported_features: 5, direction: "reverse" }],
		["fan.odd", "on", { supported_features: 5, direction: "up" }],
		["fan.silent", "on", {}],
		["light.plain", "on", { supported_color_modes: ["onoff"] }],
		[
			"light.white",
			"on",
			{ brightness: 255, supported_color_modes: ["color_temp"] },
		],
		["light.colour", "off", { supported_color_modes: ["color_temp", "xy"] }],
		[
			"light.blue",
			"on",
			{
				rgb_color: [0, 9, 255],
				color_mode: "xy",
				supported_color_modes: ["xy"],
			},
		],
		[
			"light.white_now",
			"on",
			{
				rgb_color: [255, 200, 120],
				color_mode: "color_temp",
				supported_color_modes: ["color_temp", "xy"],
			},
		],
		[
			"light.warm",
			"on",
			{
				rgb_color: [255, 200, 120],
				color_mode: "color_temp",
				supported_color_modes: ["color_temp"],
			},
		],
		[
			"light.wrong",
			"on",
			{
				rgb_color: [0, 9, 256],
				color_mode: "xy",
				supported_color_modes: ["xy"],
			},
		],
		["light.silent", "on", {}],
	].map(([entity_id, state, attributes]) => ({ entity_id, state, attributes }));
	const labels = async (homeStates: boolean) => {
		const { items, calls } = await read(
			"home-assistant",
			new Map([["/api/states", states]]),
			{ homeStates },
		);
		expect(calls).toHaveLength(1);
		return Object.fromEntries(
			items.map(({ id, labels: { domain: _, ...rest } = {} }) => [
				id.slice("home-assistant:entity:".length),
				rest,
			]),
		);
	};
	expect(await labels(true)).toEqual({
		"climate.hall": {
			mode: "Heat",
			measured: "21.5°",
			wanted: "20°",
			range: "7° to 35°",
			without: "fan",
		},
		"climate.loft": {
			mode: "Heat cool",
			measured: "22°",
			wanted: "20° to 24°",
			range: "7° to 35°",
		},
		"climate.gone": {},
		"fan.simple": { without: "speed, direction" },
		"fan.full": { speed: "67%" },
		"fan.still": {},
		"fan.wrong": {},
		"fan.back": { direction: "Reverse" },
		"fan.odd": {},
		"fan.silent": {},
		"light.plain": { without: "dimmer, color" },
		"light.white": { without: "color" },
		"light.colour": {},
		"light.blue": { color: "#0009ff" },
		"light.warm": { without: "color" },
		"light.white_now": { light: "White" },
		"light.wrong": {},
		"light.silent": {},
	});
	// Without permission to save states nothing of this is kept.
	expect(
		Object.values(await labels(false)).every(
			(kept) => Object.keys(kept ?? {}).length === 0,
		),
	).toBe(true);
});

it("bounds a home to 200 lines and says what was left out", async () => {
	const { items } = await read(
		"home-assistant",
		new Map([
			[
				"/api/template",
				{
					total: 263,
					entities: Array.from({ length: 200 }, (_, index) => ({
						entity_id: `light.lamp_${index}`,
						area_id: `area_${index % 41}`,
						area_name: `Room ${index % 41}`,
						attributes: {},
					})),
				},
			],
		]),
		{ homeRooms: true },
	);
	expect(items).toHaveLength(200);
	expect(items.filter(({ kind }) => kind === "room")).toHaveLength(40);
	expect(items[0]?.status).toBe("5 listed");
	expect(items.at(-1)).toMatchObject({
		id: "home-assistant:more",
		status: "104 devices not listed · 1 room not listed",
	});
});

it("reads SABnzbd queue status and clamps transfer progress", async () => {
	const { items, calls } = await read(
		"sabnzbd",
		new Map([
			[
				"/api?mode=queue&output=json&apikey=synthetic-token",
				{
					queue: {
						status: "Downloading",
						noofslots: 1,
						have_warnings: "1",
						slots: [
							{
								nzo_id: "job-1",
								filename: "Synthetic queue item",
								status: "Downloading",
								percentage: "140",
								mb: "10",
								mbleft: "2.8",
								sizeleft: "500 MB",
								timeleft: "0:10:00",
								password: "private-password",
							},
						],
					},
				},
			],
		]),
	);
	expect(calls).toHaveLength(1);
	expect(calls[0].options).toBeUndefined();
	expect(items).toEqual([
		{
			id: "sabnzbd:queue",
			name: "Download queue",
			kind: "service",
			status: "Downloading",
			detail: "1 job · 1 warning",
		},
		{
			id: "sabnzbd:transfer:job-1",
			name: "Synthetic queue item",
			kind: "transfer",
			status: "Downloading",
			detail: "500 MB · 0:10:00",
			progress: 100,
			labels: { size: "7.2 MB of 10 MB transferred" },
		},
	]);
	expect(JSON.stringify(items)).not.toContain("private-password");
});

it("uses read-only NZBGet RPC methods and maps queue status", async () => {
	const calls: Call[] = [];
	const items = await readMedia(
		{
			driver: "nzbget",
			baseUrl: "https://provider.example.test",
			identity: "synthetic-user",
			token: "synthetic-token",
		},
		async (path, options) => {
			calls.push({ path, options });
			const body = JSON.parse(String(options?.body));
			if (body.method === "status")
				return {
					result: {
						DownloadPaused: false,
						DownloadRate: 10,
						RemainingSizeMB: 50,
					},
				};
			if (body.method === "listgroups")
				return {
					result: [
						{
							NZBID: 4,
							NZBName: "Synthetic NZB",
							Status: "DOWNLOADING",
							FileSizeMB: 100,
							RemainingSizeMB: 50,
						},
					],
				};
			throw new Error("Unexpected synthetic RPC method");
		},
	);
	expect(calls).toHaveLength(2);
	expect(calls.every((call) => call.path === "/jsonrpc")).toBe(true);
	expect(calls.every((call) => call.options?.method === "POST")).toBe(true);
	expect(calls[0].options?.headers).toEqual({
		"Content-Type": "application/json",
		Authorization: `Basic ${Buffer.from("synthetic-user:synthetic-token").toString("base64")}`,
	});
	expect(
		calls.map((call) => JSON.parse(String(call.options?.body)).method).sort(),
	).toEqual(["listgroups", "status"]);
	expect(items).toEqual([
		{
			id: "nzbget:status",
			name: "Download status",
			kind: "service",
			status: "Running",
			detail: "1 queued · 50 MB remaining",
		},
		{
			id: "nzbget:transfer:4",
			name: "Synthetic NZB",
			kind: "transfer",
			status: "Downloading",
			progress: 50,
			labels: { size: "50 MB of 100 MB transferred" },
		},
	]);
});

it("reads library totals as a courtesy and names the app that plays, not the person", async () => {
	const all = (key: string) =>
		`/library/sections/${key}/all?X-Plex-Container-Start=0&X-Plex-Container-Size=0`;
	const { items, calls } = await read(
		"plex",
		new Map<string, unknown>([
			[
				"/status/sessions",
				{
					MediaContainer: {
						Metadata: [
							{
								sessionId: "s",
								title: "Film",
								type: "movie",
								duration: 9_960_000,
								viewOffset: 6_120_000,
								Player: {
									state: "playing",
									product: "Plex for Apple TV",
									title: "Private room",
								},
								TranscodeSession: { videoDecision: "copy" },
								Media: [{ videoResolution: "1080" }],
							},
						],
					},
				},
			],
			[
				"/library/sections",
				{
					MediaContainer: {
						Directory: [
							{ key: "1", title: "Movies", type: "movie" },
							{ key: "2", title: "TV shows", type: "show" },
							{ key: "3", title: "Broken", type: "artist" },
							{ key: "../../odd" },
						],
					},
				},
			],
			[all("1"), { MediaContainer: { size: 0, totalSize: 1428 } }],
			[all("2"), { MediaContainer: { size: 0, totalSize: 1 } }],
			// An older server that names no total: said so, never guessed from the page.
			[all("3"), { MediaContainer: { size: 0 } }],
		]),
	);
	expect(items).toEqual([
		{
			id: "plex:stream:s",
			name: "Film",
			kind: "stream",
			status: "Playing",
			detail: "Movie · Plex for Apple TV · Direct stream · 1080p",
			progress: 61,
			labels: { position: "1h 42m of 2h 46m" },
		},
		{
			id: "plex:library:1",
			name: "Movies",
			kind: "library",
			status: "1428 movies",
		},
		{
			id: "plex:library:2",
			name: "TV shows",
			kind: "library",
			status: "1 series",
		},
		{
			id: "plex:library:3",
			name: "Broken",
			kind: "library",
			status: "Total not reported",
		},
		{
			id: "plex:library:more",
			name: "1 more library",
			kind: "library",
			status: "Could not be read",
		},
	]);
	expect(JSON.stringify(items)).not.toContain("Private room");
	expect(calls.slice(1).every(({ options }) => options?.signal)).toBe(true);

	const many = await read(
		"plex",
		new Map<string, unknown>([
			["/status/sessions", { MediaContainer: {} }],
			[
				"/library/sections",
				{
					MediaContainer: {
						Directory: Array.from({ length: 40 }, (_, i) => ({
							key: String(i),
							title: "L",
							type: "movie",
						})),
					},
				},
			],
		]),
	);
	expect(many.items).toHaveLength(13);
	expect(many.items.at(-1)?.name).toBe("28 more libraries");
	expect(many.calls).toHaveLength(14);

	const refused = await read(
		"plex",
		new Map([["/status/sessions", { MediaContainer: {} }]]),
	);
	expect(refused.items.map(({ name, status }) => [name, status])).toEqual([
		["Libraries", "Could not be read"],
	]);

	const tautulli = await read(
		"tautulli",
		new Map<string, unknown>([
			[
				"/api/v2?cmd=get_activity",
				{ response: { result: "success", data: { sessions: [] } } },
			],
			[
				"/api/v2?cmd=get_libraries",
				{
					response: {
						result: "success",
						data: [
							{
								section_id: 3,
								section_name: "Music",
								section_type: "artist",
								count: "215",
							},
							// What Tautulli writes when Plex told no total.
							{ section_id: 4, section_name: "Films", count: "" },
						],
					},
				},
			],
		]),
	);
	expect(tautulli.items).toEqual([
		{
			id: "tautulli:library:3",
			name: "Music",
			kind: "library",
			status: "215 artists",
		},
		{
			id: "tautulli:library:4",
			name: "Films",
			kind: "library",
			status: "Total not reported",
		},
	]);
});

it("shows a Tautulli file's own resolution only when the video is not converted", async () => {
	const file = { video_width: "3840", video_height: "2160" };
	const { items } = await read(
		"tautulli",
		new Map<string, unknown>([
			[
				"/api/v2?cmd=get_activity",
				{
					response: {
						result: "success",
						data: {
							sessions: [
								{ title: "Direct", transcode_decision: "direct play", ...file },
								{
									title: "Converted",
									transcode_decision: "transcode",
									...file,
								},
								{
									title: "Sent",
									transcode_decision: "transcode",
									stream_video_full_resolution: "",
									stream_video_resolution: "720",
									...file,
								},
							],
						},
					},
				},
			],
		]),
	);
	const detail = (name: string) =>
		items.find((item) => item.name === name)?.detail;
	expect(detail("Direct")).toBe("Direct play · 3840×2160");
	expect(detail("Converted")).toBe("Transcode");
	expect(detail("Sent")).toBe("Transcode · 720p");
});

it("shows the resolution that is sent: Jellyfin's output, and the version Plex marks", async () => {
	const session = (Id: string, TranscodingInfo?: unknown) => ({
		Id,
		NowPlayingItem: {
			Name: Id,
			MediaStreams: [{ Type: "Video", Width: 3840, Height: 2160 }],
		},
		TranscodingInfo,
	});
	const jellyfin = await read(
		"jellyfin",
		new Map<string, unknown>([
			[
				"/Sessions?activeWithinSeconds=960",
				[
					session("converted", { Width: 1280, Height: 720 }),
					session("unknown", { IsVideoDirect: false }),
					session("audio only", { IsVideoDirect: true }),
					session("direct"),
				],
			],
			["/Items/Counts", {}],
		]),
	);
	const details = Object.fromEntries(
		jellyfin.items.map(({ name, detail }) => [name, detail]),
	);
	expect(details.converted).toBe("1280×720");
	expect(details.unknown).toBeUndefined();
	expect(details["audio only"]).toBe("3840×2160");
	expect(details.direct).toBe("3840×2160");

	const plex = await read(
		"plex",
		new Map<string, unknown>([
			[
				"/status/sessions",
				{
					MediaContainer: {
						Metadata: [
							{
								title: "Film",
								Media: [
									{ width: 3840, height: 2160 },
									{ width: 1280, height: 720, selected: true },
								],
							},
						],
					},
				},
			],
		]),
	);
	expect(plex.items[0].detail).toBe("1280×720");
});

it("reads Jellyfin playback and totals without the person, device or address", async () => {
	const { items, calls } = await read(
		"jellyfin",
		new Map<string, unknown>([
			[
				"/Sessions?activeWithinSeconds=960",
				[
					{ Id: "idle", UserName: "Private viewer", Client: "Jellyfin Web" },
					{
						Id: "s1",
						UserName: "Private viewer",
						DeviceName: "Private device",
						RemoteEndPoint: "192.0.2.10",
						Client: "Jellyfin Web",
						NowPlayingItem: {
							Name: "Pilot",
							SeriesName: "Show",
							Type: "Episode",
							RunTimeTicks: 36_000_000_000,
							Path: "/private/path",
							MediaStreams: [
								{ Type: "Audio", Width: 1, Height: 1 },
								{ Type: "Video", Width: 3840, Height: 2160 },
							],
						},
						PlayState: {
							IsPaused: true,
							PositionTicks: 9_000_000_000,
							PlayMethod: "DirectPlay",
						},
					},
				],
			],
			["/Items/Counts", { MovieCount: 12, SeriesCount: 1, AlbumCount: 0 }],
		]),
	);
	expect(calls).toHaveLength(2);
	expect(calls[0].options?.headers).toEqual({
		Authorization: 'MediaBrowser Token="synthetic-token"',
	});
	expect(items).toEqual([
		{
			id: "jellyfin:stream:s1",
			name: "Show — Pilot",
			kind: "stream",
			status: "Paused",
			detail: "Episode · Jellyfin Web · Direct play · 3840×2160",
			progress: 25,
			labels: { position: "15m of 1h 0m" },
		},
		{
			id: "jellyfin:library:movies",
			name: "Movies",
			kind: "library",
			status: "12 movies",
		},
		{
			id: "jellyfin:library:shows",
			name: "TV shows",
			kind: "library",
			status: "1 series",
		},
	]);
	expect(JSON.stringify(items)).not.toMatch(/private|192\.0/i);
});

it("reads what qBittorrent has not finished, in its queue order, and no paths or trackers", async () => {
	const path = "/api/v2/torrents/info?sort=progress&limit=50";
	const torrent = (
		hash: string,
		state: string,
		progress: number,
		more = {},
	) => ({
		hash,
		name: hash,
		state,
		progress,
		save_path: "/private/path",
		tracker: "https://tracker.example.test/private",
		...more,
	});
	const { items, calls } = await read(
		"qbittorrent",
		new Map([
			[
				path,
				[
					torrent("b", "stoppedDL", 0, { priority: 2, eta: 8_640_000 }),
					torrent("a", "downloading", 0.5, {
						priority: 1,
						amount_left: 1024 ** 3,
						size: 2 * 1024 ** 3,
						total_size: 9 * 1024 ** 3,
						eta: 28 * 60,
					}),
					torrent("almost", "checkingUP", 0.996, {
						priority: 4,
						amount_left: 1,
					}),
					torrent("done", "stalledUP", 1),
					torrent("gone", "missingFiles", 1, { priority: 3 }),
				],
			],
		]),
	);
	expect(calls).toEqual([
		{ path, options: { headers: { Authorization: "Bearer synthetic-token" } } },
	]);
	expect(
		items.map(({ name, status, detail, progress, labels }) => [
			name,
			status,
			detail,
			progress,
			labels,
		]),
	).toEqual([
		["Download queue", "Ready", "4 unfinished", undefined, undefined],
		[
			"a",
			"Downloading",
			"1.0 GB left",
			50,
			{ size: "1 GB of 2 GB transferred", timeLeft: "28 min left" },
		],
		["b", "Paused", undefined, 0, undefined],
		["gone", "Failed", "Its files are missing", 100, undefined],
		["almost", "Verifying", "1 MB left", 99, undefined],
	]);
	expect(JSON.stringify(items)).not.toContain("private");
});

it("says what to do when an app refuses the key, and follows no redirect or endless answer", async () => {
	const answer = (driver: Driver, response: () => Response) =>
		readMedia(
			{ driver, baseUrl: "http://192.168.1.20:8080", token: "wrong-key" },
			createProviderRequest("http://192.168.1.20:8080", {
				fetchImpl: async () => response(),
			}),
		).then(
			() => "read",
			(error: Error) => error.message,
		);
	for (const status of [401, 403])
		expect(
			await answer("qbittorrent", () => new Response("", { status })),
		).toMatch(/refused the key.*5\.2 or newer.*save it here/);
	expect(
		await answer("jellyfin", () => new Response("", { status: 401 })),
	).toMatch(/refused the key.*API Keys.*save it here/);
	for (const driver of ["jellyfin", "qbittorrent"] as const) {
		expect(
			await answer(driver, () => new Response(null, { status: 302 })),
		).toBe("Provider redirect rejected");
		expect(
			await answer(driver, () => new Response("x".repeat(1024 * 1024 + 1))),
		).toMatch(
			driver === "jellyfin"
				? /long play queue.*Check again/
				: /^Provider response too large$/,
		);
		expect(
			await answer(driver, () => new Response("", { status: 404 })),
		).toMatch(/address/);
	}
});

it("handles empty and unsupported providers without inventing activity", async () => {
	const plex = await read(
		"plex",
		new Map([
			["/status/sessions", { MediaContainer: {} }],
			["/library/sections", { MediaContainer: {} }],
		]),
	);
	expect(plex.items).toEqual([]);
	const unsupported = await read("docker", new Map());
	expect(unsupported).toEqual({ items: [], calls: [] });
});

it("rejects malformed responses without exposing provider payloads", async () => {
	const error = await read(
		"home-assistant",
		new Map([["/api/states", { private: "synthetic-raw-payload" }]]),
	).catch((cause: unknown) => cause);
	expect(error).toBeInstanceOf(Error);
	expect((error as Error).message).toBe("Invalid Home Assistant response");
	expect((error as Error).message).not.toContain("synthetic-raw-payload");
	expect((error as Error).message).not.toContain("synthetic-token");
});

it("reads the devices a router told Home Assistant about only when an administrator turns it on", async () => {
	const devices = vi.fn();
	const templates: string[] = [];
	const request = async (path: string, options?: RequestInit) => {
		if (path !== "/api/template") return homeStateList;
		templates.push(JSON.parse(String(options?.body)).template);
		return [
			{ ip: "192.168.1.30", mac: "02:00:5E:00:00:0A", name: "Küche: Drucker" },
			{ ip: "203.0.113.7", mac: null, name: "Router" },
			{ ip: "not an address", mac: null, name: null },
		];
	};
	await readMedia(homeConfig, request, devices);
	expect(templates).toEqual([]);
	expect(devices).not.toHaveBeenCalled();

	const items = await readMedia(
		{ ...homeConfig, homeNetwork: true },
		request,
		devices,
	);
	expect(devices.mock.calls).toEqual([
		[
			[
				{
					mac: "02:00:5e:00:00:0a",
					addresses: [
						{
							ip: "192.168.1.30",
							name: "Kuche-Drucker",
							at: expect.any(String),
						},
					],
				},
			],
		],
	]);
	// Phones that report where they are use another kind of tracker, which is not asked about.
	expect(templates).toHaveLength(1);
	expect(templates[0]).toContain('"source_type") == "router"');
	expect(templates[0]).not.toMatch(/latitude|longitude|person/);
	expect(JSON.stringify(items)).not.toContain("Drucker");
	await expect(
		readMedia(
			{ ...homeConfig, homeNetwork: true },
			async (path) => {
				if (path === "/api/template")
					throw new Error("Provider returned HTTP 401");
				return homeStateList;
			},
			devices,
		),
	).rejects.toThrow(
		"Use an administrator's token, or turn network devices off",
	);
});

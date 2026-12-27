import { expect, it, vi } from "vitest";
import { readMedia } from "./media.server";
import type { Driver } from "./providers";

type Call = { path: string; options?: RequestInit };

async function read(driver: Driver, responses: Map<string, unknown>) {
	const calls: Call[] = [];
	const request = vi.fn(async (path: string, options?: RequestInit) => {
		calls.push({ path, options });
		if (!responses.has(path)) throw new Error("Unexpected synthetic path");
		return responses.get(path);
	});
	const items = await readMedia(
		{
			driver,
			baseUrl: "https://provider.example.test",
			identity: "synthetic-user",
			token: "synthetic-token",
		},
		request,
	);
	return { items, calls };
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
		const { items, calls } = await read(
			driver,
			new Map<string, unknown>([
				[
					`/api/${version}/queue?pageSize=50`,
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
				`/api/${version}/queue?pageSize=50`,
				missing,
				calendar,
			].sort(),
		);
		for (const call of calls) {
			expect(call.options?.method).toBeUndefined();
			expect(call.options?.headers).toEqual({ "X-Api-Key": "synthetic-token" });
		}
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

it("reports an empty missing list as zero without inventing items", async () => {
	vi.useFakeTimers({ now: new Date("2026-01-10T00:00:00.000Z") });
	try {
		const { items } = await read(
			"radarr",
			new Map<string, unknown>([
				["/api/v3/queue?pageSize=50", { records: [] }],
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
					["/api/v3/queue?pageSize=50", { records: [] }],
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

it("reads Prowlarr alerts and Bazarr version status", async () => {
	const prowlarr = await read(
		"prowlarr",
		new Map([
			[
				"/api/v1/health",
				[{ source: "Indexer", type: "error", message: "Synthetic failure" }],
			],
		]),
	);
	expect(prowlarr.items[0]).toMatchObject({
		kind: "service",
		status: "Error",
		detail: "Synthetic failure",
	});

	const bazarr = await read(
		"bazarr",
		new Map([["/api/system/status", { data: { bazarr_version: "1.0-test" } }]]),
	);
	expect(bazarr.calls).toEqual([
		{
			path: "/api/system/status",
			options: { headers: { "X-API-KEY": "synthetic-token" } },
		},
	]);
	expect(bazarr.items).toEqual([
		{
			id: "bazarr:status",
			name: "Subtitle service",
			kind: "service",
			status: "Ready",
			detail: "1.0-test",
		},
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
	// One title is asked for once, with the key and a time limit.
	expect(calls).toHaveLength(5);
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
	expect(many.calls).toHaveLength(51);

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

it("maps Plex sessions to playback without user or device details", async () => {
	const { items, calls } = await read(
		"plex",
		new Map([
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
			detail: "Episode",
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
		detail: "Movie",
		progress: 50,
	});
	await expect(
		read("tautulli", new Map([[path, { response: { result: "error" } }]])),
	).rejects.toThrow("Tautulli activity request failed");
});

it("summarizes Home Assistant entities without exposing attributes", async () => {
	const { items, calls } = await read(
		"home-assistant",
		new Map([
			[
				"/api/states",
				[
					{
						entity_id: "light.one",
						state: "on",
						attributes: { friendly_name: "Kitchen lamp", brightness: 200 },
					},
					{ entity_id: "light.two_left", state: "unavailable" },
					{
						entity_id: "person.sam",
						state: "home",
						attributes: { friendly_name: "Private person" },
					},
					{
						entity_id: "sensor.bedroom",
						state: "21.5",
						attributes: { friendly_name: "Private sensor" },
					},
					{ entity_id: "scene.movie", state: "unknown" },
				],
			],
		]),
	);
	expect(calls[0].options?.headers).toEqual({
		Authorization: "Bearer synthetic-token",
	});
	const group = (domain: string, name: string, active: number) => ({
		id: `home-assistant:${domain}`,
		name,
		kind: domain === "scene" ? "scene" : "service",
		status: domain === "light" ? "2 entities" : "1 entity",
		detail: `${active} active`,
	});
	expect(items).toEqual([
		group("light", "Light", 1),
		group("person", "Person", 1),
		group("sensor", "Sensor", 0),
		group("scene", "Scene", 0),
		{
			id: "home-assistant:entity:light.one",
			name: "Kitchen lamp",
			kind: "service",
			status: "Light",
			labels: { domain: "light" },
		},
		{
			id: "home-assistant:entity:light.two_left",
			name: "Two left",
			kind: "service",
			status: "Light",
			detail: "Not reachable",
			labels: { domain: "light" },
		},
		{
			id: "home-assistant:entity:scene.movie",
			name: "Movie",
			kind: "scene",
			status: "Scene",
			labels: { domain: "scene" },
		},
	]);
	expect(JSON.stringify(items)).not.toMatch(/Private|21\.5|brightness/);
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
		},
	]);
});

it("handles empty and unsupported providers without inventing activity", async () => {
	const plex = await read(
		"plex",
		new Map([["/status/sessions", { MediaContainer: {} }]]),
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

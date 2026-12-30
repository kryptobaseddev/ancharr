import { createHash } from "node:crypto";
import { z } from "zod";
import { untrusted } from "#/lib/discovery/text";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import { asHostName, seenDevice } from "./infra.server";
import {
	backupDate,
	ProviderError,
	type ProviderReader,
} from "./provider-fetch.server";
import {
	type BackupReading,
	type Driver,
	folderLabel,
	homeEntityPrefix,
	homeRoomsMissingId,
	maxSeenDevices,
	type ReadingItem,
	requesterLabel,
	type SeenDevice,
} from "./providers";

type Request = Parameters<ProviderReader>[1];
type Config = Parameters<ProviderReader>[0];

function parse<T>(schema: z.ZodType<T>, value: unknown, provider: string): T {
	const result = schema.safeParse(value);
	if (!result.success) throw new Error(`Invalid ${provider} response`);
	return result.data;
}

function human(value: string | undefined, fallback: string): string {
	const text = (value?.replaceAll("_", " ") || fallback).toLowerCase();
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function clampPercentage(value?: number): number | undefined {
	if (value === undefined || !Number.isFinite(value)) return;
	return Math.round(Math.min(100, Math.max(0, value)));
}

function percentage(total?: number, remaining?: number): number | undefined {
	if (total === undefined || remaining === undefined || total <= 0) return;
	return clampPercentage(((total - remaining) / total) * 100);
}

function byteSize(bytes: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const rounded =
		unit === 0 || value >= 100
			? Math.round(value)
			: Math.round(value * 10) / 10;
	return `${rounded} ${units[unit]}`;
}

function transferLabels(
	total?: number,
	remaining?: number,
	eta?: number,
): ReadingItem["labels"] {
	const labels: Record<string, string> = {};
	if (
		total !== undefined &&
		remaining !== undefined &&
		Number.isFinite(total) &&
		Number.isFinite(remaining) &&
		total <= Number.MAX_SAFE_INTEGER &&
		remaining <= Number.MAX_SAFE_INTEGER &&
		total > 0 &&
		total >= remaining &&
		remaining >= 0
	) {
		labels.size = `${byteSize(total - remaining)} of ${byteSize(total)} transferred`;
	}
	if (
		eta !== undefined &&
		Number.isFinite(eta) &&
		eta >= 0 &&
		eta < 8_640_000
	) {
		const minutes = Math.ceil(eta / 60);
		const hours = Math.floor(minutes / 60);
		const rest = minutes % 60;
		labels.timeLeft =
			minutes < 60
				? `${minutes} min left`
				: `${hours}h${rest ? ` ${rest}m` : ""} left`;
	}
	return Object.keys(labels).length > 0 ? labels : undefined;
}

function megabytes(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return;
	const parsed = Number(value) * 1024 ** 2;
	return Number.isFinite(parsed) &&
		parsed >= 0 &&
		parsed <= Number.MAX_SAFE_INTEGER
		? parsed
		: undefined;
}

function apiKey(token: string | undefined): Record<string, string> {
	return token ? { "X-Api-Key": token } : {};
}

async function optional<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read();
	} catch {
		return undefined;
	}
}

/** The newest backup the service still has; a file with a date is a backup that finished. */
const arrBackupSchema = z.array(z.object({ time: z.unknown().optional() }));

function arrBackups(value: unknown, now: number): BackupReading[] {
	const dates = (arrBackupSchema.safeParse(value).data ?? [])
		.map(({ time }) => backupDate(time, now))
		.filter((date) => date !== null)
		.sort();
	return [
		{
			name: "System backup",
			lastSuccessAt: dates.at(-1) ?? null,
			lastAttemptAt: null,
		},
	];
}

const healthSchema = z.array(
	z.object({
		id: z.number().optional(),
		source: z.string().optional(),
		type: z.string().optional(),
		message: z.string().optional(),
	}),
);

function healthItems(driver: string, value: unknown): ReadingItem[] {
	return parse(healthSchema, value, driver).map((alert, index) => ({
		id: `${driver}:health:${alert.id ?? index}`,
		name: alert.source || "Health alert",
		kind: "service",
		status: human(alert.type, "Info"),
		detail: alert.message || "Provider health alert",
	}));
}

const queueSchema = z.object({
	records: z
		.array(
			z.object({
				id: z.number().optional(),
				title: z.string().optional(),
				status: z.string().optional(),
				trackedDownloadState: z.string().optional(),
				downloadId: z.union([z.string(), z.number()]).optional(),
				size: z.number().optional(),
				sizeleft: z.number().optional(),
				errorMessage: z.string().optional(),
				movie: z
					.object({
						rootFolderPath: z.string().optional(),
						path: z.string().optional(),
					})
					.optional(),
				series: z
					.object({
						rootFolderPath: z.string().optional(),
						path: z.string().optional(),
					})
					.optional(),
				artist: z
					.object({
						rootFolderPath: z.string().optional(),
						path: z.string().optional(),
					})
					.optional(),
				statusMessages: z
					.array(
						z.object({
							title: z.string().nullish(),
							messages: z.array(z.string()).nullish(),
						}),
					)
					.nullish(),
			}),
		)
		.default([]),
});

const downloadIdLabel = (value: string | number | undefined) => {
	const text = String(value ?? "").trim();
	return text ? untrusted(text, 120).text : undefined;
};

const historySchema = z.object({
	records: z
		.array(
			z.object({
				id: z.union([z.string(), z.number()]).optional(),
				eventType: z.string().optional(),
				sourceTitle: z.string().optional(),
				title: z.string().optional(),
				date: z.string().optional(),
				downloadId: z.union([z.string(), z.number()]).optional(),
			}),
		)
		.default([]),
});

/** Radarr and Sonarr use the first name for a finished import, Lidarr the second. */
const importEvents = new Set(["downloadFolderImported", "downloadImported"]);

/** Only the two history facts the queue shows, with the app's own title and event time. */
function arrHistory(driver: string, value: unknown): ReadingItem[] {
	const seen = new Set<string>();
	return parse(historySchema, value, driver).records.flatMap((item, index) => {
		const event = item.eventType;
		const status =
			event === "grabbed"
				? "Download started"
				: event && importEvents.has(event)
					? "Library import complete"
					: undefined;
		const time = Date.parse(item.date ?? "");
		if (!status || !event || !Number.isFinite(time)) return [];
		const at = new Date(time).toISOString();
		const downloadId = downloadIdLabel(item.downloadId);
		// A season or an album has one event per episode or track, newest first: one line each.
		const once = `${event}:${downloadId ?? item.sourceTitle ?? item.id ?? index}`;
		if (seen.has(once)) return [];
		seen.add(once);
		return [
			{
				id: `${driver}:history:${item.id ?? index}`,
				name:
					untrusted(item.sourceTitle || item.title || "", 160).text ||
					`History item ${item.id ?? index + 1}`,
				kind: "activity" as const,
				status,
				labels: {
					eventType: event,
					at,
					...(downloadId && { downloadId }),
				},
			},
		];
	});
}

const pagingSchema = z.object({
	totalRecords: z.number().int().nonnegative().optional(),
	records: z.array(z.unknown()).default([]),
});
const arrRecordSchema = z.object({
	id: z.number().optional(),
	title: z.string().optional(),
	year: z.number().optional(),
	seasonNumber: z.number().optional(),
	episodeNumber: z.number().optional(),
	airDateUtc: z.string().optional(),
	inCinemas: z.string().optional(),
	digitalRelease: z.string().optional(),
	physicalRelease: z.string().optional(),
	releaseDate: z.string().optional(),
	hasFile: z.boolean().optional(),
	series: z.object({ title: z.string().optional() }).optional(),
	artist: z.object({ artistName: z.string().optional() }).optional(),
});
type ArrRecord = z.infer<typeof arrRecordSchema>;
const CALENDAR_DAYS = 14;
const pad = (value: number) => String(value).padStart(2, "0");

function arrTitle(driver: string, item: ArrRecord, index: number): string {
	const fallback = `Item ${item.id ?? index + 1}`;
	if (driver === "sonarr") {
		const episode =
			item.seasonNumber === undefined || item.episodeNumber === undefined
				? ""
				: ` S${pad(item.seasonNumber)}E${pad(item.episodeNumber)}`;
		return `${item.series?.title || item.title || fallback}${episode}`;
	}
	if (driver === "lidarr")
		return (
			[item.artist?.artistName, item.title].filter(Boolean).join(" – ") ||
			fallback
		);
	return item.year
		? `${item.title || fallback} (${item.year})`
		: item.title || fallback;
}

/** Earliest documented release date inside the calendar window, as YYYY-MM-DD. */
function arrDate(
	item: ArrRecord,
	start: number,
	end: number,
): string | undefined {
	return [
		item.airDateUtc,
		item.releaseDate,
		item.digitalRelease,
		item.physicalRelease,
		item.inCinemas,
	]
		.map((value) => (value ? Date.parse(value) : Number.NaN))
		.filter((time) => Number.isFinite(time) && time >= start && time <= end)
		.sort((a, b) => a - b)
		.map((time) => new Date(time).toISOString().slice(0, 10))[0];
}

function arrRecords(driver: string, value: unknown): ArrRecord[] {
	return parse(z.array(arrRecordSchema), value, driver);
}

async function readArr(
	config: Config,
	request: Request,
	version: "v1" | "v3",
	onBackups: Parameters<ProviderReader>[4],
): Promise<ReadingItem[]> {
	const driver = config.driver;
	const options = { headers: apiKey(config.token) };
	const include =
		driver === "sonarr"
			? "&includeSeries=true"
			: driver === "lidarr"
				? "&includeArtist=true"
				: "";
	const queueInclude =
		driver === "radarr"
			? "&includeMovie=true"
			: driver === "sonarr"
				? "&includeSeries=true"
				: "&includeArtist=true";
	const now = Date.now();
	const end = now + CALENDAR_DAYS * 86_400_000;
	const range = new URLSearchParams({
		start: new Date(now).toISOString(),
		end: new Date(end).toISOString(),
	});
	const queuePath = `/api/${version}/queue?pageSize=50`;
	const backups = optional(() =>
		request(`/api/${version}/system/backup`, options),
	);
	const [queue, health, missing, calendar, history] = await Promise.all([
		// With the library folders the answer can pass the size limit; the queue matters more.
		optional(() => request(`${queuePath}${queueInclude}`, options)).then(
			(full) => full ?? request(queuePath, options),
		),
		request(`/api/${version}/health`, options),
		request(
			`/api/${version}/wanted/missing?page=1&pageSize=20&monitored=true${include}`,
			options,
		),
		request(`/api/${version}/calendar?${range}${include}`, options),
		optional(async () =>
			arrHistory(
				driver,
				await request(
					`/api/${version}/history?page=1&pageSize=50&sortKey=date&sortDirection=descending`,
					options,
				),
			),
		),
	]);
	const transfers = parse(queueSchema, queue, driver).records.map(
		(item, index) => {
			const downloadId = downloadIdLabel(item.downloadId);
			const libraryFolder = untrusted(
				(item.movie ?? item.series ?? item.artist)?.rootFolderPath ||
					(item.movie ?? item.series ?? item.artist)?.path ||
					"",
				120,
			).text;
			const labels = {
				...transferLabels(item.size, item.sizeleft),
				...(downloadId && { downloadId }),
				...(downloadId && libraryFolder && { libraryFolder }),
			};
			return {
				id: `${driver}:queue:${item.id ?? index}`,
				name: item.title || `Queue item ${item.id ?? index + 1}`,
				kind: "transfer" as const,
				status: human(item.trackedDownloadState ?? item.status, "Queued"),
				detail:
					item.errorMessage ||
					(item.statusMessages
						?.flatMap(({ messages }) => messages ?? [])
						.find(Boolean) ??
						// Some reasons come as a title without messages.
						item.statusMessages?.find(({ title }) => title)?.title ??
						undefined),
				progress: percentage(item.size, item.sizeleft),
				...(Object.keys(labels).length > 0 && { labels }),
			};
		},
	);
	const paged = parse(pagingSchema, missing, driver);
	const wanted = arrRecords(driver, paged.records).map(
		(item, index): ReadingItem => ({
			id: `${driver}:missing:${item.id ?? index}`,
			name: arrTitle(driver, item, index),
			kind: "missing",
			status: "Missing",
			detail: "Monitored and not downloaded",
		}),
	);
	const total = paged.totalRecords ?? wanted.length;
	const upcoming = arrRecords(driver, calendar).flatMap(
		(item, index): ReadingItem[] => {
			const date = arrDate(item, now, end);
			if (!date) return [];
			return [
				{
					id: `${driver}:calendar:${item.id ?? index}`,
					name: arrTitle(driver, item, index),
					kind: "upcoming",
					status: item.hasFile ? `Downloaded · ${date}` : `Due ${date}`,
					labels: { date },
				},
			];
		},
	);
	onBackups?.(arrBackups(await backups, now));
	return [
		// First, so a full list never cuts a warning off.
		...healthItems(driver, health),
		...transfers,
		...(history ?? []),
		{
			id: `${driver}:missing:total`,
			name: "Missing monitored items",
			kind: "missing" as const,
			status: `${total} missing`,
			detail:
				total > wanted.length
					? `Showing the first ${wanted.length}`
					: undefined,
		},
		...wanted,
		...upcoming,
	].map(({ detail, ...item }) => (detail ? { ...item, detail } : item));
}

const overseerrSchema = z.object({
	results: z
		.array(
			z.object({
				id: z.number(),
				status: z.number(),
				createdAt: z.string().optional(),
				is4k: z.boolean().nullish().catch(undefined),
				serverId: z.number().nullish().catch(undefined),
				profileId: z.number().nullish().catch(undefined),
				rootFolder: z.string().nullish().catch(undefined),
				media: z
					.object({
						mediaType: z.string().optional(),
						tmdbId: z.number().optional(),
					})
					.optional(),
				seasons: z.array(z.object({ seasonNumber: z.number() })).optional(),
				requestedBy: z
					.object({
						username: z.string().nullish(),
						plexUsername: z.string().nullish(),
						jellyfinUsername: z.string().nullish(),
					})
					.nullish()
					.catch(undefined),
			}),
		)
		.default([]),
});

const overseerrTitleSchema = z.object({
	id: z.number(),
	title: z.string().nullish(),
	name: z.string().nullish(),
	releaseDate: z.string().nullish(),
	firstAirDate: z.string().nullish(),
});
/** Titles are a courtesy: at most this many, five at a time, and all within this time. */
const maxTitles = 50;
const titlesMs = 6_000;

/** Titles by "movie/603", from the request app itself. One that cannot be read is left out. */
async function overseerrTitles(
	paths: readonly string[],
	config: Config,
	request: Request,
): Promise<Map<string, string>> {
	const titles = new Map<string, string>();
	const queue = [...new Set(paths)].slice(0, maxTitles);
	const signal = AbortSignal.timeout(titlesMs);
	const next = async (): Promise<void> => {
		const path = queue.shift();
		if (!path || signal.aborted) return;
		try {
			const found = overseerrTitleSchema.parse(
				await request(`/api/v1/${path}`, {
					headers: apiKey(config.token),
					signal,
				}),
			);
			const title = untrusted(found.title || found.name || "", 140).text;
			const year = /^\d{4}/.exec(
				found.releaseDate || found.firstAirDate || "",
			)?.[0];
			if (title && path.endsWith(`/${found.id}`))
				titles.set(path, year ? `${title} (${year})` : title);
		} catch {
			// The request stays listed under its number.
		}
		return next();
	};
	await Promise.all(Array.from({ length: 5 }, next));
	return titles;
}

/** One entry of GET /service/radarr or /service/sonarr: no address and no key. */
export const overseerrServersSchema = z.array(
	z.object({
		id: z.number(),
		name: z.string(),
		is4k: z.boolean().catch(false),
		isDefault: z.boolean().catch(false),
		activeDirectory: z.string().nullish().catch(undefined),
		activeProfileId: z.number().nullish().catch(undefined),
		activeAnimeDirectory: z.string().nullish().catch(undefined),
		activeAnimeProfileId: z.number().nullish().catch(undefined),
	}),
);
const overseerrServerSchema = z.object({
	profiles: z.array(z.object({ id: z.number(), name: z.string() })),
	rootFolders: z.array(
		z.object({
			path: z.string(),
			freeSpace: z.number().nullish().catch(undefined),
		}),
	),
});
/** Overseerr asks Radarr or Sonarr for these, so only this many servers are asked about. */
const maxRequestServers = 4;

type AskedRequest = z.output<typeof overseerrSchema>["results"][number];
const requestApp = (item: AskedRequest) =>
	item.media?.mediaType === "tv" ? "sonarr" : "radarr";

/**
 * Where each request goes once it is approved, by request number. Overseerr takes what the request
 * names and else the default server (MediaRequestSubscriber.ts). It decides on its own anime defaults
 * only at approval, so where a server has them, an unnamed profile or folder is left out.
 */
async function overseerrDestinations(
	asked: readonly AskedRequest[],
	config: Config,
	request: Request,
): Promise<Map<number, Record<string, string>>> {
	const signal = AbortSignal.timeout(titlesMs);
	const get = async <T>(path: string, schema: z.ZodType<T>) => {
		if (signal.aborted) return;
		try {
			return schema.parse(
				await request(`/api/v1/service/${path}`, {
					headers: apiKey(config.token),
					signal,
				}),
			);
		} catch {
			// The request stays listed without what could not be read.
		}
	};
	const lists = new Map(
		await Promise.all(
			[...new Set(asked.map(requestApp))].map(
				async (app) => [app, await get(app, overseerrServersSchema)] as const,
			),
		),
	);
	const chosen = asked.flatMap((item) => {
		const app = requestApp(item);
		const { serverId } = item;
		const named = typeof serverId === "number" && serverId >= 0;
		const server = lists
			.get(app)
			?.find((entry) =>
				named
					? entry.id === serverId
					: entry.isDefault && entry.is4k === (item.is4k ?? false),
			);
		return server ? [{ item, server, path: `${app}/${server.id}` }] : [];
	});
	const details = new Map(
		await Promise.all(
			[...new Set(chosen.map(({ path }) => path))]
				.slice(0, maxRequestServers)
				.map(
					async (path) =>
						[path, await get(path, overseerrServerSchema)] as const,
				),
		),
	);
	const bare = (path: string) => path.replace(/[\\/]+$/, "");
	return new Map(
		chosen.map(({ item, server, path }) => {
			const detail = details.get(path);
			const profileId =
				item.profileId ||
				(server.activeAnimeProfileId ? undefined : server.activeProfileId);
			const folder =
				item.rootFolder ||
				(server.activeAnimeDirectory ? undefined : server.activeDirectory);
			const free =
				folder &&
				detail?.rootFolders.find((root) => bare(root.path) === bare(folder))
					?.freeSpace;
			const labels = {
				manager: untrusted(server.name, 80).text,
				profile: untrusted(
					detail?.profiles.find(({ id }) => id === profileId)?.name,
					80,
				).text,
				[folderLabel]: untrusted(folder, 120).text,
				freeSpace:
					typeof free === "number" && Number.isFinite(free) && free >= 0
						? byteSize(free)
						: "",
			};
			return [
				item.id,
				Object.fromEntries(Object.entries(labels).filter(([, text]) => text)),
			];
		}),
	);
}

function requestedSeasons(seasons: { seasonNumber: number }[] = []): string[] {
	const numbers = [...new Set(seasons.map((s) => s.seasonNumber))].sort(
		(a, b) => a - b,
	);
	const regular = numbers.filter((n) => n > 0);
	return [
		...(regular.length
			? [
					`${regular.length === 1 ? "Season" : "Seasons"} ${regular.slice(0, 20).join(", ")}${regular.length > 20 ? " and more" : ""}`,
				]
			: []),
		...(numbers.includes(0) ? ["Specials"] : []),
	];
}

async function readOverseerr(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const value = await request("/api/v1/request?filter=pending&take=50", {
		headers: apiKey(config.token),
	});
	const pending = parse(overseerrSchema, value, "Overseerr")
		.results.filter((item) => item.status === 1)
		.map((item) => {
			const { mediaType, tmdbId } = item.media ?? {};
			// The media identity binds a review to the exact title.
			const identity =
				(mediaType === "movie" || mediaType === "tv") &&
				Number.isSafeInteger(tmdbId) &&
				(tmdbId ?? 0) > 0
					? { mediaType, tmdbId: String(tmdbId) }
					: undefined;
			return {
				item,
				identity,
				path: identity && `${identity.mediaType}/${identity.tmdbId}`,
			};
		});
	const [titles, destinations] = await Promise.all([
		overseerrTitles(
			pending.flatMap(({ path }) => path ?? []),
			config,
			request,
		),
		overseerrDestinations(
			pending.map(({ item }) => item),
			config,
			request,
		),
	]);
	return pending.map(({ item, identity, path }) => {
		const type = item.media?.mediaType === "tv" ? "Series" : "Movie";
		const title = path && titles.get(path);
		const { username, plexUsername, jellyfinUsername } = item.requestedBy ?? {};
		// An email address is no name to show.
		const requestedBy = [username, plexUsername, jellyfinUsername]
			.map((name) => untrusted(name, 80).text)
			.find((name) => name && !name.includes("@"));
		const labels = {
			...identity,
			...(requestedBy && { [requesterLabel]: requestedBy }),
			...destinations.get(item.id),
		};
		return {
			id: `overseerr:request:${item.id}`,
			name: title ?? `${type} request #${item.id}`,
			kind: "request" as const,
			status: "Pending",
			detail: [
				type,
				...requestedSeasons(item.seasons),
				...(title ? [`Request #${item.id}`] : []),
			].join(" · "),
			...(Object.keys(labels).length > 0 && { labels }),
		};
	});
}

const dimension = z
	.number()
	.int()
	.positive()
	.max(16_384)
	.nullish()
	.catch(undefined);
const resolutionText = z
	.union([
		z.string().max(32),
		z.number().int().positive().max(16_384).transform(String),
	])
	.nullish()
	.catch(undefined);

const plexSchema = z.object({
	MediaContainer: z.object({
		Metadata: z
			.array(
				z.object({
					ratingKey: z.string().optional(),
					sessionId: z.string().optional(),
					title: z.string().optional(),
					grandparentTitle: z.string().optional(),
					type: z.string().optional(),
					viewOffset: z.number().optional(),
					duration: z.number().optional(),
					Player: z
						.object({
							state: z.string().optional(),
							product: z.string().optional(),
						})
						.optional(),
					TranscodeSession: z
						.object({ videoDecision: z.string().optional() })
						.optional(),
					Media: z
						.array(
							z.object({
								selected: z.unknown().optional(),
								videoResolution: resolutionText,
								width: dimension,
								height: dimension,
							}),
						)
						.nullish()
						.catch(undefined),
				}),
			)
			.optional(),
	}),
});

const clock = (ms: number) => {
	const minutes = Math.max(0, Math.round(ms / 60_000));
	return minutes < 60
		? `${minutes}m`
		: `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/** How far a stream is. The player's app is named, never the person, the device or its address. */
function playback(
	{
		type,
		app,
		method,
		resolution,
	}: Partial<Record<"type" | "app" | "method" | "resolution", string>>,
	at?: number,
	total?: number,
): Pick<ReadingItem, "detail" | "progress" | "labels"> {
	const known = !!total && at !== undefined;
	return {
		detail:
			[
				type && human(type, "Media"),
				untrusted(app, 60).text,
				method && human(method, ""),
				resolution,
			]
				.filter(Boolean)
				.join(" · ") || undefined,
		progress: known ? percentage(total, total - at) : undefined,
		// Shorter than a minute says nothing.
		...(known &&
			total >= 60_000 && {
				labels: {
					position: `${clock(Math.min(at, total))} of ${clock(total)}`,
				},
			}),
	};
}

/** Library totals are a courtesy: this many libraries, all within this time. */
const maxLibraries = 12;
const librariesMs = 5_000;
const libraryWords: Record<string, [one: string, many: string]> = {
	movie: ["movie", "movies"],
	show: ["series", "series"],
	artist: ["artist", "artists"],
	photo: ["photo album", "photo albums"],
	album: ["album", "albums"],
};
/** A whole number, or its digits. Tautulli writes "" for what Plex did not tell: never zero. */
const wholeNumber = z.union([
	z.number().int().nonnegative(),
	z
		.string()
		.regex(/^\d{1,15}$/)
		.transform(Number),
]);
type Library = { key: string; name: string; type?: string };

function reportedResolution(
	width: unknown,
	height: unknown,
	label?: unknown,
): string | undefined {
	const w = wholeNumber.safeParse(width).data;
	const h = wholeNumber.safeParse(height).data;
	if (
		w !== undefined &&
		h !== undefined &&
		w > 0 &&
		h > 0 &&
		w <= 16_384 &&
		h <= 16_384
	)
		return `${w}×${h}`;
	// Plex says "1080" and "4k", Tautulli "1080p".
	return typeof label === "string"
		? untrusted(label.trim(), 32).text.replace(/^\d+$/, "$&p") || undefined
		: undefined;
}

/** Without a total the library is still named, so nothing looks complete that is not. */
function libraryItem(
	source: Driver,
	{ key, name, type }: Library,
	total?: number,
): ReadingItem {
	const [one, many] = libraryWords[type ?? ""] ?? ["item", "items"];
	return {
		id: `${source}:library:${key}`,
		name: untrusted(name, 80).text || "Unnamed library",
		kind: "library",
		status:
			total === undefined
				? "Total not reported"
				: `${total} ${total === 1 ? one : many}`,
	};
}

/** The libraries of one server; those that are too many or cannot be read become one plain line. */
async function readLibraries<Row>(
	source: Driver,
	list: (signal: AbortSignal) => Promise<Row[]>,
	read: (row: Row, signal: AbortSignal) => Promise<ReadingItem>,
): Promise<ReadingItem[]> {
	const signal = AbortSignal.timeout(librariesMs);
	const missing = (name: string): ReadingItem => ({
		id: `${source}:library:more`,
		name,
		kind: "library",
		status: "Could not be read",
	});
	let rows: Row[];
	try {
		rows = await list(signal);
	} catch {
		return [missing("Libraries")];
	}
	const items = (
		await Promise.all(
			rows
				.slice(0, maxLibraries)
				.map((row) => read(row, signal).catch(() => null)),
		)
	).filter((item) => item !== null);
	const left = rows.length - items.length;
	return left
		? [
				...items,
				missing(`${left} more ${left === 1 ? "library" : "libraries"}`),
			]
		: items;
}

const plexSectionsSchema = z.object({
	MediaContainer: z.object({ Directory: z.array(z.unknown()).default([]) }),
});
const plexSectionSchema = z.object({
	key: z.string().regex(/^\d{1,9}$/),
	title: z.string(),
	type: z.string().optional(),
});
const plexTotalSchema = z.object({
	MediaContainer: z.object({ totalSize: wholeNumber }),
});

/** Asks each library for a page of nothing, which still names the total. */
const plexLibraries = (headers: Record<string, string>, request: Request) =>
	readLibraries(
		"plex",
		async (signal) =>
			plexSectionsSchema.parse(
				await request("/library/sections", { headers, signal }),
			).MediaContainer.Directory,
		async (row, signal) => {
			const { key, title, type } = plexSectionSchema.parse(row);
			const total = await request(
				`/library/sections/${key}/all?X-Plex-Container-Start=0&X-Plex-Container-Size=0`,
				{ headers, signal },
			).then(
				(page) => plexTotalSchema.safeParse(page).data,
				() => undefined,
			);
			return libraryItem(
				"plex",
				{ key, name: title, type },
				total?.MediaContainer.totalSize,
			);
		},
	);

async function readPlex(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const headers = {
		Accept: "application/json",
		...(config.token ? { "X-Plex-Token": config.token } : {}),
	};
	const value = await request("/status/sessions", { headers });
	const streams = (
		parse(plexSchema, value, "Plex").MediaContainer.Metadata ?? []
	).map((item, index) => {
		// A title can have several versions; Plex marks the one that plays.
		const media =
			item.Media?.find(({ selected }) =>
				[true, 1, "1"].includes(selected as string),
			) ?? item.Media?.[0];
		const resolution = reportedResolution(
			media?.width,
			media?.height,
			media?.videoResolution,
		);
		return {
			id: `plex:stream:${item.sessionId ?? item.ratingKey ?? index}`,
			name: item.grandparentTitle
				? `${item.grandparentTitle} — ${item.title || "Unknown episode"}`
				: item.title || "Unknown media",
			kind: "stream" as const,
			status: human(item.Player?.state, "Playing"),
			...playback(
				{
					type: item.type,
					app: item.Player?.product,
					method:
						item.TranscodeSession?.videoDecision === "copy"
							? "direct stream"
							: item.TranscodeSession?.videoDecision,
					resolution,
				},
				item.viewOffset,
				item.duration,
			),
		};
	});
	return [...streams, ...(await plexLibraries(headers, request))];
}

const tautulliSchema = z.object({
	response: z.object({
		result: z.string(),
		data: z
			.object({
				sessions: z
					.array(
						z.object({
							session_key: z.union([z.string(), z.number()]).optional(),
							rating_key: z.union([z.string(), z.number()]).optional(),
							title: z.string().optional(),
							grandparent_title: z.string().optional(),
							media_type: z.string().optional(),
							state: z.string().optional(),
							view_offset: wholeNumber.optional().catch(undefined),
							duration: wholeNumber.optional().catch(undefined),
							product: z.string().optional(),
							transcode_decision: z.string().optional(),
							stream_video_full_resolution: resolutionText,
							stream_video_resolution: resolutionText,
							stream_video_width: wholeNumber.optional().catch(undefined),
							stream_video_height: wholeNumber.optional().catch(undefined),
							video_full_resolution: resolutionText,
							video_resolution: resolutionText,
							video_width: wholeNumber.optional().catch(undefined),
							video_height: wholeNumber.optional().catch(undefined),
						}),
					)
					.optional(),
			})
			.optional(),
	}),
});

const tautulliLibrariesSchema = z.object({
	response: z.object({
		result: z.literal("success"),
		data: z.array(z.unknown()),
	}),
});
const tautulliLibrarySchema = z.object({
	section_id: wholeNumber,
	section_name: z.string(),
	section_type: z.string().optional(),
	count: z.unknown(),
});

const tautulliLibraries = (config: Config, request: Request) =>
	readLibraries(
		"tautulli",
		async (signal) =>
			tautulliLibrariesSchema.parse(
				await request("/api/v2?cmd=get_libraries", {
					headers: apiKey(config.token),
					signal,
				}),
			).response.data,
		async (row) => {
			const library = tautulliLibrarySchema.parse(row);
			return libraryItem(
				"tautulli",
				{
					key: String(library.section_id),
					name: library.section_name,
					type: library.section_type,
				},
				wholeNumber.safeParse(library.count).data,
			);
		},
	);

async function readTautulli(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const value = await request("/api/v2?cmd=get_activity", {
		headers: apiKey(config.token),
	});
	const response = parse(tautulliSchema, value, "Tautulli").response;
	if (response.result !== "success")
		throw new Error("Tautulli activity request failed");
	const streams = (response.data?.sessions ?? []).map((item, index) => ({
		id: `tautulli:stream:${item.session_key ?? item.rating_key ?? index}`,
		name: item.grandparent_title
			? `${item.grandparent_title} — ${item.title || "Unknown episode"}`
			: item.title || "Unknown media",
		kind: "stream" as const,
		status: human(item.state, "Playing"),
		...playback(
			{
				type: item.media_type,
				app: item.product,
				method:
					item.transcode_decision === "copy"
						? "direct stream"
						: item.transcode_decision,
				resolution:
					reportedResolution(
						item.stream_video_width,
						item.stream_video_height,
						item.stream_video_full_resolution || item.stream_video_resolution,
					) ??
					// The file's own size, unless the video is converted on the way.
					(item.transcode_decision === "transcode"
						? undefined
						: reportedResolution(
								item.video_width,
								item.video_height,
								item.video_full_resolution || item.video_resolution,
							)),
			},
			item.view_offset,
			item.duration,
		),
	}));
	return [...streams, ...(await tautulliLibraries(config, request))];
}

/** What to do next, in plain words, by how the answer ended; every other error stays as it was. */
const explained =
	(next: Record<string, string>) =>
	(error: unknown): never => {
		const known =
			error instanceof ProviderError &&
			Object.entries(next).find(([end]) => error.message.endsWith(end));
		throw known ? new ProviderError(error.status, known[1]) : error;
	};

const jellyfinKey =
	"Jellyfin refused the key. Make a new one in its Dashboard under API Keys and save it here.";
const jellyfinSchema = z.array(
	z.object({
		Id: z.string().nullish(),
		Client: z.string().nullish(),
		NowPlayingItem: z
			.object({
				Name: z.string().nullish(),
				SeriesName: z.string().nullish(),
				Type: z.string().nullish(),
				RunTimeTicks: z.number().nullish(),
				Width: dimension,
				Height: dimension,
				MediaStreams: z
					.array(
						z.object({
							Type: z.string().nullish(),
							Width: dimension,
							Height: dimension,
						}),
					)
					.nullish()
					.catch(undefined),
			})
			.nullish(),
		PlayState: z
			.object({
				IsPaused: z.boolean().nullish(),
				PositionTicks: z.number().nullish(),
				PlayMethod: z.string().nullish(),
			})
			.nullish(),
		TranscodingInfo: z
			.object({
				IsVideoDirect: z.boolean().nullish(),
				Width: dimension,
				Height: dimension,
			})
			.nullish()
			.catch(undefined),
	}),
);
const jellyfinCountsSchema = z.object({
	MovieCount: wholeNumber,
	SeriesCount: wholeNumber,
	AlbumCount: wholeNumber,
});

/** api.jellyfin.org: the key goes in the MediaBrowser header; 10,000 ticks are a millisecond. */
async function readJellyfin(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const headers = {
		Authorization: `MediaBrowser Token="${encodeURIComponent(config.token ?? "")}"`,
	};
	const ms = (ticks?: number | null) =>
		typeof ticks === "number" ? ticks / 10_000 : undefined;
	const value = await request("/Sessions?activeWithinSeconds=960", {
		headers,
	}).catch(
		explained({
			"HTTP 401": jellyfinKey,
			"HTTP 403": jellyfinKey,
			"HTTP 404":
				"Jellyfin has nothing at this address. If a Base URL is set in its Networking settings, clear it: Ancharr reads the address without a path.",
			"too large":
				"Jellyfin sent more than Ancharr reads at once, usually because of a very long play queue. Check again when that queue is over, or update Jellyfin.",
		}),
	);
	const streams = parse(jellyfinSchema, value, "Jellyfin").flatMap(
		(
			{
				Id,
				Client,
				NowPlayingItem: item,
				PlayState: state,
				TranscodingInfo: transcoding,
			},
			index,
		) => {
			if (!item) return [];
			// What is sent, not the file: a converted 4K film can arrive in 720p.
			const converted = transcoding && transcoding.IsVideoDirect !== true;
			const video = item.MediaStreams?.find(({ Type }) => Type === "Video");
			return {
				id: `jellyfin:stream:${Id ?? index}`,
				name: item.SeriesName
					? `${item.SeriesName} — ${item.Name || "Unknown episode"}`
					: item.Name || "Unknown media",
				kind: "stream" as const,
				status: state?.IsPaused ? "Paused" : "Playing",
				...playback(
					{
						type: item.Type ?? undefined,
						app: Client ?? undefined,
						method: state?.PlayMethod?.replace(/([a-z])([A-Z])/g, "$1 $2"),
						resolution: converted
							? reportedResolution(transcoding.Width, transcoding.Height)
							: reportedResolution(
									video?.Width ?? item.Width,
									video?.Height ?? item.Height,
								),
					},
					ms(state?.PositionTicks),
					ms(item.RunTimeTicks),
				),
			};
		},
	);
	const libraries = await readLibraries(
		"jellyfin",
		async (signal) => {
			const counts = jellyfinCountsSchema.parse(
				await request("/Items/Counts", { headers, signal }),
			);
			return [
				{
					key: "movies",
					name: "Movies",
					type: "movie",
					total: counts.MovieCount,
				},
				{
					key: "shows",
					name: "TV shows",
					type: "show",
					total: counts.SeriesCount,
				},
				{
					key: "music",
					name: "Music",
					type: "album",
					total: counts.AlbumCount,
				},
			].filter(({ total }) => total > 0);
		},
		async ({ total, ...library }) => libraryItem("jellyfin", library, total),
	);
	return [...streams, ...libraries];
}

export const homeEntitySchema = z.object({
	entity_id: z.string(),
	state: z.string(),
	attributes: z
		.object({
			friendly_name: z.string().nullish().catch(undefined),
			/** What a scene switches; not every maker's scenes say it. Never capped: a cut list hides a lock. */
			entity_id: z.array(z.string()).optional().catch(undefined),
		})
		.optional()
		.catch(undefined),
});
type HomeEntity = z.output<typeof homeEntitySchema>;
const homeDegrees = z.number().min(-100).max(200).nullish().catch(undefined);
const homeReadingSchema = homeEntitySchema.extend({
	state: z.string().max(160).optional().catch(undefined),
	area_id: z.string().max(120).nullish().catch(undefined),
	area_name: z.string().max(160).nullish().catch(undefined),
	attributes: homeEntitySchema.shape.attributes
		.unwrap()
		.unwrap()
		.extend({
			brightness: z.number().min(0).max(255).nullish().catch(undefined),
			temperature: homeDegrees,
			current_temperature: homeDegrees,
			target_temp_low: homeDegrees,
			target_temp_high: homeDegrees,
			min_temp: homeDegrees,
			max_temp: homeDegrees,
			color_mode: z.string().max(40).nullish().catch(undefined),
			direction: z.enum(["forward", "reverse"]).nullish().catch(undefined),
			rgb_color: z
				.array(z.number().int().min(0).max(255))
				.length(3)
				.nullish()
				.catch(undefined),
			percentage: z.number().min(0).max(100).nullish().catch(undefined),
			supported_features: z.number().int().min(0).nullish().catch(undefined),
			supported_color_modes: z
				.array(z.string().max(40))
				.nullish()
				.catch(undefined),
		})
		.optional()
		.catch(undefined),
});
type HomeReading = z.output<typeof homeReadingSchema>;
// Default IDs depend on the creation language; on other systems the sensors may be absent, so nothing is reported.
const homeBackupEntities = {
	lastSuccessAt: "sensor.backup_last_successful_automatic_backup",
	lastAttemptAt: "sensor.backup_last_attempted_automatic_backup",
} as const;
/** `total` counts every device of the listed domains, also those past the cap. */
const homeRoomsSchema = z.object({
	total: z.number().int().min(0),
	entities: z.array(homeReadingSchema),
	backupEntities: z.array(homeReadingSchema).max(2).optional().catch(undefined),
});

function homeBackups(
	entities: HomeReading[] | undefined,
	now: number,
): BackupReading[] | undefined {
	if (
		!entities?.some(
			({ entity_id }) =>
				entity_id === homeBackupEntities.lastSuccessAt ||
				entity_id === homeBackupEntities.lastAttemptAt,
		)
	)
		return;
	const date = (id: string) =>
		backupDate(entities.find((entity) => entity.entity_id === id)?.state, now);
	return [
		{
			name: "Home Assistant automatic backup",
			lastSuccessAt: date(homeBackupEntities.lastSuccessAt),
			lastAttemptAt: date(homeBackupEntities.lastAttemptAt),
		},
	];
}

export const homeEntityName = ({
	entity_id,
	attributes,
}: Pick<HomeEntity, "entity_id" | "attributes">) =>
	(
		attributes?.friendly_name?.trim() ||
		human(entity_id.slice(entity_id.indexOf(".") + 1), entity_id)
	)
		.slice(0, 160)
		.trim();

/** Kinds in the order a person needs them: what lets somebody in, then what is not told exactly. */
const sceneKinds = [
	"lock",
	"alarm_control_panel",
	"cover",
	"valve",
	"group",
	"script",
	"switch",
	"button",
];
const kindRank = (id: string) => {
	const rank = sceneKinds.indexOf(id.slice(0, id.indexOf(".")));
	return rank < 0 ? sceneKinds.length : rank;
};

/**
 * What a scene switches, for a person and for the comparison before it is turned on.
 * `changes` names as many things as fit; `kinds` has every kind that opens the home, may open it or stands
 * for other things, also when its name did not fit; `members` changes with any member, shown or not.
 */
export function sceneContents({ attributes }: Pick<HomeEntity, "attributes">) {
	const ids = [...new Set(attributes?.entity_id)].sort(
		(a, b) => kindRank(a) - kindRank(b) || (a < b ? -1 : 1),
	);
	const shown: string[] = [];
	for (const id of ids) {
		if (!/^[a-z_]+\.[a-z0-9_]+$/.test(id)) continue;
		// Room for the count of what is left out.
		if ([...shown, id].join(", ").length <= 105) shown.push(id);
	}
	const more = ids.length - shown.length;
	const changes = [...shown, ...(more ? [`+${more} more`] : [])].join(", ");
	const kinds = sceneKinds
		.filter((kind) => ids.some((id) => id.startsWith(`${kind}.`)))
		.join(", ");
	return {
		...(changes && { changes }),
		...(kinds && { kinds }),
		members: createHash("sha256").update(JSON.stringify(ids)).digest("hex"),
	};
}
/** Only controllable devices and scenes; people, trackers, sensors and calendars are never kept. */
const namedDomains = [
	"climate",
	"lock",
	"cover",
	"media_player",
	"vacuum",
	"fan",
	"humidifier",
	"water_heater",
	"light",
	"switch",
	"scene",
];
/** What one saved reading may hold, rooms included. */
const homeItems = 200;
const homeAreas = 40;
const activeStates = new Set([
	"active",
	"on",
	"open",
	"playing",
	"running",
	"true",
	"unlocked",
]);

/** Attributes that say what a device is doing or can do, asked for only when states are saved. */
const homeStateAttributes = [
	"brightness",
	"temperature",
	"current_temperature",
	"target_temp_low",
	"target_temp_high",
	"min_temp",
	"max_temp",
	"color_mode",
	"rgb_color",
	"percentage",
	"direction",
	"supported_features",
	"supported_color_modes",
];

/**
 * One documented, read-only template request returns JSON for the listed domains and the two fixed backup
 * sensors only, so no person or tracker is asked about. Attributes without a value are left out: Home Assistant
 * refuses an answer that is too long. Without states it still says which devices do not answer.
 */
function homeTemplate(includeStates: boolean): string {
	return `{% set domains = ${JSON.stringify(namedDomains)} %}
{% set backupIds = ${JSON.stringify(Object.values(homeBackupEntities))} %}
{% set names = ${JSON.stringify(["friendly_name", "entity_id", ...(includeStates ? homeStateAttributes : [])])} %}
{% set ns = namespace(entities=[], total=0, backups=[], attributes={}) %}
{% for domain in domains %}
  {% for entity in states[domain] | sort(attribute="entity_id") %}
    {% set ns.total = ns.total + 1 %}
    {% if ns.entities | length < ${homeItems} %}
      {% set ns.attributes = {} %}
      {% for name in names if entity.attributes.get(name) is not none %}
        {% set ns.attributes = dict(ns.attributes, **{name: entity.attributes.get(name)}) %}
      {% endfor %}
      {% set item = {"entity_id": entity.entity_id, "area_id": area_id(entity.entity_id), "area_name": area_name(entity.entity_id), "attributes": ns.attributes} %}
      {% if ${includeStates} or entity.state == "unavailable" %}
        {% set item = dict(item, state=entity.state) %}
      {% endif %}
      {% set ns.entities = ns.entities + [item] %}
    {% endif %}
  {% endfor %}
{% endfor %}
{% for entity in states.sensor if entity.entity_id in backupIds %}
  {% set ns.backups = ns.backups + [{"entity_id": entity.entity_id, "state": entity.state}] %}
{% endfor %}
{{ {"total": ns.total, "entities": ns.entities, "backupEntities": ns.backups} | to_json }}`;
}

function homeState(entity: HomeReading): string | undefined {
	if (entity.state === undefined) return;
	const state = entity.state.toLowerCase();
	if (state === "unavailable") return "Not reachable";
	// A scene's state is the time somebody last turned it on.
	if (entity.entity_id.startsWith("scene.")) return;
	if (entity.entity_id.startsWith("light.")) {
		if (state === "off") return "Off";
		if (
			entity.attributes?.brightness !== null &&
			entity.attributes?.brightness !== undefined
		) {
			return `${Math.round((entity.attributes.brightness / 255) * 100)}%`;
		}
	}
	if (entity.entity_id.startsWith("climate.")) {
		const temperature =
			entity.attributes?.current_temperature ?? entity.attributes?.temperature;
		if (temperature !== null && temperature !== undefined) {
			return `${temperature}°`;
		}
	}
	return human(entity.state, "Unknown").slice(0, 80);
}

const colorModes = new Set(["hs", "xy", "rgb", "rgbw", "rgbww"]);

/**
 * A thermostat's own values, a lamp's colour, a fan's speed, and what a device says it does not have. Home Assistant gives
 * climate temperatures without their unit, so none is claimed.
 */
function homeFacts({
	entity_id,
	state,
	attributes,
}: HomeReading): Record<string, string> {
	if (!attributes || state === undefined || state === "unavailable") return {};
	const domain = entity_id.slice(0, entity_id.indexOf("."));
	const facts: Record<string, string> = {};
	const lacks: string[] = [];
	const features = attributes.supported_features;
	const cannot = (bits: number) =>
		typeof features === "number" && (features & bits) === 0;
	if (domain === "light") {
		const modes = attributes.supported_color_modes ?? [];
		if (modes.length > 0 && !modes.includes("unknown")) {
			if (modes.every((mode) => mode === "onoff")) lacks.push("dimmer");
			if (!modes.some((mode) => colorModes.has(mode))) lacks.push("color");
		}
		if (
			state === "on" &&
			!lacks.includes("color") &&
			(attributes.color_mode === "color_temp" ||
				attributes.color_mode === "white")
		)
			facts.light = "White";
		// A lamp in a white mode reports the colour of its white; that is no colour it was given.
		if (
			state === "on" &&
			attributes.rgb_color &&
			colorModes.has(attributes.color_mode ?? "")
		)
			facts.color = `#${attributes.rgb_color
				.map((part) => part.toString(16).padStart(2, "0"))
				.join("")}`;
	}
	// The feature numbers of Home Assistant's fan and climate entities.
	if (domain === "fan") {
		if (cannot(1)) lacks.push("speed");
		if (cannot(4)) lacks.push("direction");
		if (state === "on" && attributes.percentage)
			facts.speed = `${Math.round(attributes.percentage)}%`;
		if (attributes.direction && !lacks.includes("direction"))
			facts.direction = human(attributes.direction, "Unknown");
	}
	if (domain === "climate") {
		if (state !== "unknown") facts.mode = human(state, "Unknown").slice(0, 80);
		const {
			current_temperature: measured,
			temperature: wanted,
			target_temp_low: low,
			target_temp_high: high,
			min_temp: min,
			max_temp: max,
		} = attributes;
		const known = (value?: number | null) => typeof value === "number";
		if (known(measured)) facts.measured = `${measured}°`;
		if (known(wanted)) facts.wanted = `${wanted}°`;
		else if (known(low) && known(high)) facts.wanted = `${low}° to ${high}°`;
		if (known(min) && known(max)) facts.range = `${min}° to ${max}°`;
		if (cannot(1 | 2)) lacks.push("wanted temperature");
		if (cannot(8)) lacks.push("fan");
	}
	return { ...facts, ...(lacks.length > 0 && { without: lacks.join(", ") }) };
}

const homeRank = ({ entity_id }: HomeReading) =>
	namedDomains.indexOf(entity_id.slice(0, entity_id.indexOf(".")));

/**
 * Home Assistant answers templates, and so rooms, only to an administrator's token, and counts any other
 * try as a failed sign-in that can ban this address. So rooms are asked for only when an administrator
 * says the token may. Otherwise, or when the template itself is refused, the plain state list is read.
 */
async function homeEntities(
	config: Config,
	request: Request,
): Promise<z.output<typeof homeRoomsSchema> & { roomsRefused?: true }> {
	const headers = config.token
		? { Authorization: `Bearer ${config.token}` }
		: undefined;
	if (config.homeRooms === true) {
		try {
			const value = await request("/api/template", {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					template: homeTemplate(config.homeStates === true),
				}),
			});
			return parse(homeRoomsSchema, value, "Home Assistant");
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			if (/HTTP 40[13]$/.test(message))
				throw new ProviderError(
					502,
					"Home Assistant refused this token for rooms. Use an administrator's token, or turn rooms off for this connection.",
				);
			if (!/HTTP 400$/.test(message)) throw error;
		}
	}
	const states = parse(
		z.array(homeReadingSchema),
		await request("/api/states", { headers }),
		"Home Assistant",
	);
	const backupEntities = states.filter(
		({ entity_id }) =>
			entity_id === homeBackupEntities.lastSuccessAt ||
			entity_id === homeBackupEntities.lastAttemptAt,
	);
	const listed = states
		.filter((entity) => homeRank(entity) >= 0)
		.sort(
			(a, b) =>
				homeRank(a) - homeRank(b) || (a.entity_id < b.entity_id ? -1 : 1),
		)
		.map((entity) =>
			config.homeStates === true || entity.state === "unavailable"
				? entity
				: { ...entity, state: undefined },
		);
	return {
		total: listed.length,
		entities: listed,
		backupEntities,
		...(config.homeRooms === true && { roomsRefused: true }),
	};
}

/**
 * The devices at home that a router reported to Home Assistant, with name, MAC and IP address. Phones that report
 * their own place are other trackers and never asked about. Templates need an administrator's token.
 */
const homeNetworkTemplate = `{% set ns = namespace(devices=[]) %}
{% for tracker in states.device_tracker if tracker.state == "home" and tracker.attributes.get("source_type") == "router" and tracker.attributes.get("ip") %}
  {% if ns.devices | length < ${maxSeenDevices} %}
    {% set ns.devices = ns.devices + [{"ip": tracker.attributes.get("ip"), "mac": tracker.attributes.get("mac"), "name": tracker.attributes.get("host_name") or tracker.attributes.get("friendly_name")}] %}
  {% endif %}
{% endfor %}
{{ ns.devices | to_json }}`;
const homeNetworkSchema = z.array(
	z.object({
		ip: z.string(),
		mac: z.string().nullish().catch(undefined),
		name: z.string().nullish().catch(undefined),
	}),
);

async function homeNetworkDevices(
	config: Config,
	request: Request,
): Promise<SeenDevice[]> {
	const value = await request("/api/template", {
		method: "POST",
		headers: {
			...(config.token && { Authorization: `Bearer ${config.token}` }),
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ template: homeNetworkTemplate }),
	}).catch((error: unknown) => {
		const refused =
			error instanceof Error && /HTTP 40[13]$/.test(error.message);
		throw refused
			? new ProviderError(
					502,
					"Home Assistant refused this token for network devices. Use an administrator's token, or turn network devices off for this connection.",
				)
			: error;
	});
	const at = new Date().toISOString();
	return parse(homeNetworkSchema, value, "Home Assistant").flatMap(
		({ ip, mac, name }) =>
			isPrivateIpv4(ip)
				? seenDevice(mac, [{ ip, name: asHostName(name ?? ""), at }])
				: [],
	);
}

async function readHomeAssistant(
	config: Config,
	request: Request,
	onDevices: Parameters<ProviderReader>[2],
	onBackups: Parameters<ProviderReader>[4],
): Promise<ReadingItem[]> {
	const {
		total,
		entities: listed,
		backupEntities,
		roomsRefused,
	} = await homeEntities(config, request);
	if (config.homeNetwork === true && onDevices)
		onDevices(await homeNetworkDevices(config, request));
	const entities = listed
		.filter(
			(entity) =>
				homeRank(entity) >= 0 && /^[a-z_]+\.[a-z0-9_]+$/.test(entity.entity_id),
		)
		.slice(0, homeItems);
	const areas = new Map<string, { name: string; entities: HomeReading[] }>();
	const roomsLeftOut = new Set<string>();
	for (const entity of entities) {
		const id = entity.area_id?.trim();
		const name = entity.area_name?.trim().slice(0, 160);
		if (!id || !name) continue;
		if (!areas.has(id) && areas.size >= homeAreas) {
			roomsLeftOut.add(id);
			continue;
		}
		const area = areas.get(id) ?? { name, entities: [] };
		area.entities.push(entity);
		areas.set(id, area);
	}
	const rooms: ReadingItem[] = [...areas.entries()].map(([id, area]) => {
		const active = area.entities.filter(
			(entity) =>
				entity.state !== undefined &&
				activeStates.has(entity.state.toLowerCase()),
		).length;
		return {
			id: `home-assistant:room:${id}`,
			name: area.name,
			kind: "room",
			// Past the cap a room may hold more than was read.
			status: `${area.entities.length} ${total > entities.length ? "listed" : area.entities.length === 1 ? "device" : "devices"}`,
			...(config.homeStates === true && { detail: `${active} active` }),
			labels: { area: id },
		};
	});
	const room = homeItems - rooms.length - (roomsRefused ? 1 : 0);
	const shown =
		total > room || roomsLeftOut.size > 0
			? entities.slice(0, room - 1)
			: entities;
	const left = [
		total > shown.length && `${total - shown.length} devices not listed`,
		roomsLeftOut.size > 0 &&
			`${roomsLeftOut.size} ${roomsLeftOut.size === 1 ? "room" : "rooms"} not listed`,
	].filter(Boolean);
	const named: ReadingItem[] = shown.map((entity) => {
		const domain = entity.entity_id.slice(0, entity.entity_id.indexOf("."));
		const state = homeState(entity);
		return {
			id: `${homeEntityPrefix}${entity.entity_id}`,
			name: homeEntityName(entity),
			kind: domain === "scene" ? ("scene" as const) : ("service" as const),
			status: human(domain, "Device"),
			...(state && { detail: state }),
			labels: {
				domain,
				...(entity.area_id &&
					areas.has(entity.area_id) && { area: entity.area_id }),
				...(domain === "scene" && sceneContents(entity)),
				...homeFacts(entity),
			},
		};
	});
	const backups = homeBackups(backupEntities, Date.now());
	if (backups) onBackups?.(backups);
	return [
		...rooms,
		...named,
		...(left.length > 0
			? [
					{
						id: "home-assistant:more",
						name: "More in Home Assistant",
						kind: "service" as const,
						status: left.join(" · "),
					},
				]
			: []),
		// Of the kind "room", so that it never counts as a service that changed.
		...(roomsRefused
			? [
					{
						id: homeRoomsMissingId,
						name: "Rooms",
						kind: "room" as const,
						status: "Not read",
						detail:
							"Rooms are missing: Home Assistant refused the request for them. Devices are listed without their room.",
					},
				]
			: []),
	];
}

const sabSchema = z.object({
	queue: z.object({
		status: z.string().optional(),
		noofslots: z.number().optional(),
		have_warnings: z.string().optional(),
		slots: z
			.array(
				z.object({
					nzo_id: z.string().optional(),
					filename: z.string().optional(),
					status: z.string().optional(),
					percentage: z.string().optional(),
					mb: z.string().optional(),
					mbleft: z.string().optional(),
					sizeleft: z.string().optional(),
					timeleft: z.string().optional(),
				}),
			)
			.default([]),
	}),
});

async function readSabnzbd(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const query = new URLSearchParams({
		mode: "queue",
		output: "json",
		apikey: config.token ?? "",
	});
	const value = await request(`/api?${query}`);
	const queue = parse(sabSchema, value, "SABnzbd").queue;
	const count = queue.noofslots ?? queue.slots.length;
	const summary: ReadingItem = {
		id: "sabnzbd:queue",
		name: "Download queue",
		kind: "service",
		status: human(queue.status, "Ready"),
		detail: `${count} ${count === 1 ? "job" : "jobs"}${queue.have_warnings === undefined ? "" : ` · ${queue.have_warnings} ${queue.have_warnings === "1" ? "warning" : "warnings"}`}`,
	};
	return [
		summary,
		...queue.slots.map((slot, index) => {
			const labels = transferLabels(megabytes(slot.mb), megabytes(slot.mbleft));
			return {
				id: `sabnzbd:transfer:${slot.nzo_id ?? index}`,
				name: slot.filename || `Download ${index + 1}`,
				kind: "transfer" as const,
				status: human(slot.status, "Queued"),
				detail: [slot.sizeleft, slot.timeleft].filter(Boolean).join(" · "),
				progress: clampPercentage(Number(slot.percentage)),
				...(labels && { labels }),
			};
		}),
	];
}

const nzbStatusSchema = z.object({
	result: z.object({
		DownloadPaused: z.boolean().optional(),
		DownloadRate: z.number().optional(),
		RemainingSizeMB: z.number().optional(),
	}),
});
const nzbGroupsSchema = z.object({
	result: z.array(
		z.object({
			NZBID: z.number().optional(),
			NZBName: z.string().optional(),
			Status: z.string().optional(),
			FileSizeMB: z.number().optional(),
			RemainingSizeMB: z.number().optional(),
		}),
	),
});

async function readNzbget(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	if (config.identity && config.token) {
		headers.Authorization = `Basic ${Buffer.from(`${config.identity}:${config.token}`).toString("base64")}`;
	}
	async function rpc<T>(method: "status" | "listgroups", schema: z.ZodType<T>) {
		return parse(
			schema,
			await request("/jsonrpc", {
				method: "POST",
				headers,
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: method,
					method,
					params: method === "listgroups" ? [0] : [],
				}),
			}),
			"NZBGet",
		);
	}
	const [status, groups] = await Promise.all([
		rpc("status", nzbStatusSchema),
		rpc("listgroups", nzbGroupsSchema),
	]);
	const summary: ReadingItem = {
		id: "nzbget:status",
		name: "Download status",
		kind: "service",
		status:
			status.result.DownloadPaused === undefined
				? "Ready"
				: status.result.DownloadPaused
					? "Paused"
					: "Running",
		detail: `${groups.result.length} queued${status.result.RemainingSizeMB === undefined ? "" : ` · ${status.result.RemainingSizeMB} MB remaining`}`,
	};
	return [
		summary,
		...groups.result.map((group, index) => {
			const labels = transferLabels(
				group.FileSizeMB === undefined
					? undefined
					: group.FileSizeMB * 1024 ** 2,
				group.RemainingSizeMB === undefined
					? undefined
					: group.RemainingSizeMB * 1024 ** 2,
			);
			return {
				id: `nzbget:transfer:${group.NZBID ?? index}`,
				name: group.NZBName || `Download ${group.NZBID ?? index + 1}`,
				kind: "transfer" as const,
				status: human(group.Status, "Queued"),
				progress: percentage(group.FileSizeMB, group.RemainingSizeMB),
				...(labels && { labels }),
			};
		}),
	];
}

const bazarrSchema = z.object({
	data: z.object({ bazarr_version: z.string().optional() }),
	version: z.string().optional(),
});
const bazarrWantedSchema = z.object({ total: wholeNumber });

/** How many subtitles Bazarr still looks for: one row is asked for, the total comes beside it. */
async function bazarrWanted(
	headers: Record<string, string>,
	request: Request,
	media: "movies" | "episodes",
): Promise<ReadingItem | undefined> {
	return optional(async () => {
		const { total } = parse(
			bazarrWantedSchema,
			await request(`/api/${media}/wanted?start=0&length=1`, { headers }),
			"Bazarr",
		);
		return {
			id: `bazarr:wanted:${media}`,
			name: media === "movies" ? "Movie subtitles" : "Episode subtitles",
			kind: "library" as const,
			status: `${total} missing`,
		};
	});
}

async function readBazarr(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	// Bazarr authenticates the X-API-KEY header (bazarr/api/utils.py), keeping the key out of URLs.
	const headers: Record<string, string> = config.token
		? { "X-API-KEY": config.token }
		: {};
	const [value, ...wanted] = await Promise.all([
		request("/api/system/status", { headers }),
		bazarrWanted(headers, request, "movies"),
		bazarrWanted(headers, request, "episodes"),
	]);
	const status = parse(bazarrSchema, value, "Bazarr");
	return [
		{
			id: "bazarr:status",
			name: "Subtitle service",
			kind: "service",
			status: "Ready",
			detail: status.data?.bazarr_version || status.version,
		},
		...wanted.filter((item) => item !== undefined),
	];
}

/** serialize_torrent.cpp of qBittorrent; versions before 5 say "paused" for "stopped". */
const torrentStates: Record<string, string> = {
	error: "Failed",
	missingFiles: "Failed",
	downloading: "Downloading",
	forcedDL: "Downloading",
	metaDL: "Fetching",
	forcedMetaDL: "Fetching",
	stalledDL: "Stalled",
	queuedDL: "Queued",
	stoppedDL: "Paused",
	pausedDL: "Paused",
	checkingDL: "Verifying",
	checkingUP: "Verifying",
	checkingResumeData: "Verifying",
	moving: "Moving",
};
const maxTorrents = 50;
const qbittorrentKey =
	"qBittorrent refused the key. It needs version 5.2 or newer: copy the API key from its WebUI options and save it here. After many wrong tries it also blocks an address for a while.";
/** What is left, never as nothing while something is. */
const left = (bytes: number) =>
	bytes < 1024 ** 3
		? `${Math.ceil(bytes / 1024 ** 2)} MB left`
		: `${(bytes / 1024 ** 3).toFixed(1)} GB left`;
const torrentsSchema = z.array(
	z.object({
		hash: z.string(),
		name: z.string(),
		state: z.string(),
		progress: z.number(),
		amount_left: z.number().optional(),
		/** The files chosen for download, as amount_left counts them; total_size has the others too. */
		size: z.number().optional(),
		eta: z.number().optional(),
		priority: z.number().optional(),
	}),
);

/** Reads only what is not finished yet: the least complete come first, and never all of them. */
async function readQbittorrent(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const value = await request(
		`/api/v2/torrents/info?sort=progress&limit=${maxTorrents}`,
		{ headers: { Authorization: `Bearer ${config.token ?? ""}` } },
	).catch(
		explained({
			"HTTP 401": qbittorrentKey,
			"HTTP 403": qbittorrentKey,
			"HTTP 404":
				"This address does not answer like qBittorrent. Save the address and port of its WebUI, without a path.",
		}),
	);

	const torrents = parse(torrentsSchema, value, "qBittorrent");
	const open = torrents
		.filter(
			({ progress, state }) =>
				progress < 1 || torrentStates[state] === "Failed",
		)
		// Without queuing every place is 0 or less, and the order of the answer stays.
		.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
	const items = open.map(
		({ hash, name, state, progress, amount_left, size, eta }) => {
			const labels = transferLabels(size, amount_left, eta);
			return {
				id: `qbittorrent:transfer:${hash}`,
				name: name || "Unnamed download",
				kind: "transfer" as const,
				status: torrentStates[state] ?? "Unknown",
				detail:
					state === "missingFiles"
						? "Its files are missing"
						: amount_left
							? left(amount_left)
							: undefined,
				progress: clampPercentage(Math.floor(progress * 100)),
				...(labels && { labels }),
			};
		},
	);
	const more = open.length === maxTorrents ? " or more" : "";
	return [
		{
			id: "qbittorrent:queue",
			name: "Download queue",
			kind: "service",
			// Its transfers say what happens; a status that flips with them would notify each time.
			status: "Ready",
			detail: `${open.length}${more} unfinished`,
		},
		...items,
	];
}

const prowlarrIndexersSchema = z.array(z.object({ enable: z.boolean() }));

/** Prowlarr's IndexerResource.Enable is the enabled state; names and credentials are discarded. */
async function readProwlarr(
	config: Config,
	request: Request,
	onBackups: Parameters<ProviderReader>[4],
): Promise<ReadingItem[]> {
	const options = { headers: apiKey(config.token) };
	const backups = optional(() => request("/api/v1/system/backup", options));
	const [health, indexers] = await Promise.all([
		request("/api/v1/health", options),
		optional(async () =>
			parse(
				prowlarrIndexersSchema,
				await request("/api/v1/indexer", options),
				"Prowlarr",
			),
		),
	]);
	const enabled = indexers?.filter(({ enable }) => enable).length;
	onBackups?.(arrBackups(await backups, Date.now()));
	return [
		...healthItems(config.driver, health),
		...(enabled === undefined
			? []
			: [
					{
						id: "prowlarr:indexers:enabled",
						name: "Indexers",
						kind: "library" as const,
						status: `${enabled} enabled`,
					},
				]),
	];
}

export const readMedia: ProviderReader = async (
	config,
	request,
	onDevices,
	_onVitals,
	onBackups,
) => {
	switch (config.driver) {
		case "radarr":
		case "sonarr":
			return readArr(config, request, "v3", onBackups);
		case "lidarr":
			return readArr(config, request, "v1", onBackups);
		case "prowlarr":
			return readProwlarr(config, request, onBackups);
		case "bazarr":
			return readBazarr(config, request);
		case "overseerr":
			return readOverseerr(config, request);
		case "plex":
			return readPlex(config, request);
		case "tautulli":
			return readTautulli(config, request);
		case "jellyfin":
			return readJellyfin(config, request);
		case "home-assistant":
			return readHomeAssistant(config, request, onDevices, onBackups);
		case "sabnzbd":
			return readSabnzbd(config, request);
		case "nzbget":
			return readNzbget(config, request);
		case "qbittorrent":
			return readQbittorrent(config, request);
		default:
			return [];
	}
};

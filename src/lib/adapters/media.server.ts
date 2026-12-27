import { z } from "zod";
import { untrusted } from "#/lib/discovery/text";
import type { ProviderReader } from "./provider-fetch.server";
import {
	homeEntityPrefix,
	type ReadingItem,
	requesterLabel,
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

function apiKey(token: string | undefined): Record<string, string> {
	return token ? { "X-Api-Key": token } : {};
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
				size: z.number().optional(),
				sizeleft: z.number().optional(),
				errorMessage: z.string().optional(),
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
): Promise<ReadingItem[]> {
	const driver = config.driver;
	const options = { headers: apiKey(config.token) };
	const include =
		driver === "sonarr"
			? "&includeSeries=true"
			: driver === "lidarr"
				? "&includeArtist=true"
				: "";
	const now = Date.now();
	const end = now + CALENDAR_DAYS * 86_400_000;
	const range = new URLSearchParams({
		start: new Date(now).toISOString(),
		end: new Date(end).toISOString(),
	});
	const [queue, health, missing, calendar] = await Promise.all([
		request(`/api/${version}/queue?pageSize=50`, options),
		request(`/api/${version}/health`, options),
		request(
			`/api/${version}/wanted/missing?page=1&pageSize=20&monitored=true${include}`,
			options,
		),
		request(`/api/${version}/calendar?${range}${include}`, options),
	]);
	const transfers = parse(queueSchema, queue, driver).records.map(
		(item, index) => ({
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
		}),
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
	return [
		// First, so a full list never cuts a warning off.
		...healthItems(driver, health),
		...transfers,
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
	const titles = await overseerrTitles(
		pending.flatMap(({ path }) => path ?? []),
		config,
		request,
	);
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
					Player: z.object({ state: z.string().optional() }).optional(),
				}),
			)
			.optional(),
	}),
});

async function readPlex(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const value = await request("/status/sessions", {
		headers: {
			Accept: "application/json",
			...(config.token ? { "X-Plex-Token": config.token } : {}),
		},
	});
	return (parse(plexSchema, value, "Plex").MediaContainer.Metadata ?? []).map(
		(item, index) => ({
			id: `plex:stream:${item.sessionId ?? item.ratingKey ?? index}`,
			name: item.grandparentTitle
				? `${item.grandparentTitle} — ${item.title || "Unknown episode"}`
				: item.title || "Unknown media",
			kind: "stream" as const,
			status: human(item.Player?.state, "Playing"),
			detail: item.type ? human(item.type, "Media") : undefined,
			progress:
				item.duration && item.viewOffset !== undefined
					? percentage(item.duration, item.duration - item.viewOffset)
					: undefined,
		}),
	);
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
							view_offset: z.coerce.number().optional(),
							duration: z.coerce.number().optional(),
						}),
					)
					.optional(),
			})
			.optional(),
	}),
});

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
	return (response.data?.sessions ?? []).map((item, index) => ({
		id: `tautulli:stream:${item.session_key ?? item.rating_key ?? index}`,
		name: item.grandparent_title
			? `${item.grandparent_title} — ${item.title || "Unknown episode"}`
			: item.title || "Unknown media",
		kind: "stream" as const,
		status: human(item.state, "Playing"),
		detail: item.media_type ? human(item.media_type, "Media") : undefined,
		progress:
			item.duration && item.view_offset !== undefined
				? percentage(item.duration, item.duration - item.view_offset)
				: undefined,
	}));
}

const homeSchema = z.array(
	z.object({
		entity_id: z.string(),
		state: z.string(),
		attributes: z
			.object({ friendly_name: z.string().optional().catch(undefined) })
			.optional()
			.catch(undefined),
	}),
);
/**
 * Entities listed by name: things in the home that can be switched. People, trackers and
 * calendars never are, sensors are only counted, and what a listed one is doing is not read.
 * In this order when there are too many: a home has few locks and many lamps.
 */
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
/** What one saved reading may hold, groups included. */
const homeItems = 200;
const activeStates = new Set([
	"active",
	"home",
	"on",
	"open",
	"playing",
	"running",
	"true",
	"unlocked",
]);

async function readHomeAssistant(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	const value = await request("/api/states", {
		headers: config.token ? { Authorization: `Bearer ${config.token}` } : {},
	});
	const groups = new Map<string, { total: number; active: number }>();
	const entities = parse(homeSchema, value, "Home Assistant");
	for (const entity of entities) {
		const domain = entity.entity_id.split(".")[0];
		if (!domain) continue;
		const group = groups.get(domain) ?? { total: 0, active: 0 };
		group.total += 1;
		if (activeStates.has(entity.state.toLowerCase())) group.active += 1;
		groups.set(domain, group);
	}
	const named = namedDomains
		.flatMap((domain) =>
			entities
				.filter(({ entity_id }) => entity_id.startsWith(`${domain}.`))
				.sort((a, b) => (a.entity_id < b.entity_id ? -1 : 1))
				.map((entity) => ({ domain, ...entity })),
		)
		.map((entity, index) => ({
			...entity,
			listed: index < homeItems - groups.size,
		}));
	return [
		...[...groups.entries()].map(([domain, group]) => {
			const left = named.filter(
				(entity) => entity.domain === domain && !entity.listed,
			).length;
			return {
				id: `home-assistant:${domain}`,
				name: human(domain, "Entities"),
				kind: domain === "scene" ? ("scene" as const) : ("service" as const),
				status: `${group.total} ${group.total === 1 ? "entity" : "entities"}`,
				detail: [`${group.active} active`, left && `${left} not listed by name`]
					.filter(Boolean)
					.join(" · "),
			};
		}),
		...named
			.filter(({ listed }) => listed)
			.map(({ domain, entity_id, state, attributes }) => ({
				id: `${homeEntityPrefix}${entity_id}`,
				name:
					attributes?.friendly_name?.trim() ||
					human(entity_id.slice(domain.length + 1), entity_id),
				kind: domain === "scene" ? ("scene" as const) : ("service" as const),
				// Its type, not its state: a lamp that is unplugged is no alert and no new knowledge.
				status: human(domain, "Entity"),
				...(state === "unavailable" && { detail: "Not reachable" }),
				labels: { domain },
			})),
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
		...queue.slots.map((slot, index) => ({
			id: `sabnzbd:transfer:${slot.nzo_id ?? index}`,
			name: slot.filename || `Download ${index + 1}`,
			kind: "transfer" as const,
			status: human(slot.status, "Queued"),
			detail: [slot.sizeleft, slot.timeleft].filter(Boolean).join(" · "),
			progress: clampPercentage(Number(slot.percentage)),
		})),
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
		...groups.result.map((group, index) => ({
			id: `nzbget:transfer:${group.NZBID ?? index}`,
			name: group.NZBName || `Download ${group.NZBID ?? index + 1}`,
			kind: "transfer" as const,
			status: human(group.Status, "Queued"),
			progress: percentage(group.FileSizeMB, group.RemainingSizeMB),
		})),
	];
}

const bazarrSchema = z.object({
	data: z.object({ bazarr_version: z.string().optional() }),
	version: z.string().optional(),
});

async function readBazarr(
	config: Config,
	request: Request,
): Promise<ReadingItem[]> {
	// Bazarr authenticates the X-API-KEY header (bazarr/api/utils.py), keeping the key out of URLs.
	const value = await request("/api/system/status", {
		headers: config.token ? { "X-API-KEY": config.token } : {},
	});
	const status = parse(bazarrSchema, value, "Bazarr");
	return [
		{
			id: "bazarr:status",
			name: "Subtitle service",
			kind: "service",
			status: "Ready",
			detail: status.data?.bazarr_version || status.version,
		},
	];
}

export const readMedia: ProviderReader = async (config, request) => {
	switch (config.driver) {
		case "radarr":
		case "sonarr":
			return readArr(config, request, "v3");
		case "lidarr":
			return readArr(config, request, "v1");
		case "prowlarr":
			return healthItems(
				config.driver,
				await request("/api/v1/health", {
					headers: apiKey(config.token),
				}),
			);
		case "bazarr":
			return readBazarr(config, request);
		case "overseerr":
			return readOverseerr(config, request);
		case "plex":
			return readPlex(config, request);
		case "tautulli":
			return readTautulli(config, request);
		case "home-assistant":
			return readHomeAssistant(config, request);
		case "sabnzbd":
			return readSabnzbd(config, request);
		case "nzbget":
			return readNzbget(config, request);
		default:
			return [];
	}
};

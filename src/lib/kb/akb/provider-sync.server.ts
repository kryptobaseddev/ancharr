import type { Actor } from "@cleocode/akb-core";
import {
	type Driver,
	driverLabels,
	isHomeEntity,
	type Provider,
	type Reading,
} from "#/lib/adapters/providers";
import {
	lastGoodReading,
	listPublicProviders,
} from "#/lib/adapters/registry.server";
import { assertSafeKnowledge } from "../knowledge-safety";
import {
	type ArchiveOp,
	replaceData,
	requireChange,
	sha,
	submitOnce,
} from "./changes.server";
import { header, recordKey } from "./primary-mapping.server";
import { withPrimary } from "./runtime.server";

/**
 * Drivers whose readings are kept in AKB as `provider_reading` entries. An entry holds only what
 * stays true between checks, because AKB keeps every revision for good: a new revision means that
 * durable knowledge changed, never that a check ran. Playback starts and stops keep one stable
 * entry; their current status, moving values and check time come from the saved reading when an
 * entry is read. What people watch is never written.
 */
export const KB_SYNC_DRIVERS = [
	"plex",
	"tautulli",
	"jellyfin",
	"synology",
	"ugreen",
	"home-assistant",
] as const satisfies readonly Driver[];
export type KbSyncedDriver = (typeof KB_SYNC_DRIVERS)[number];

const syncedDriverSet = new Set<string>(KB_SYNC_DRIVERS);

export function isKbSyncedDriver(driver: string): driver is KbSyncedDriver {
	return syncedDriverSet.has(driver);
}

const providerSyncActor: Actor = {
	id: "ancharr-provider-sync",
	kind: "system",
	audience: "internal",
	spaces: ["main"],
};

export interface SyncedProviderReading {
	citation: string;
	providerId: string;
	itemId: string;
	checkedAt: string;
	status: string;
	summary: string;
}

export interface ProviderSyncResult {
	synced: number;
	retired: number;
	unchanged: boolean;
}

function cleanText(raw: string, max: number): string {
	return raw
		.replace(/\p{Surrogate}/gu, "")
		.replace(/\0/g, "")
		.trim()
		.slice(0, max);
}

function isSafeText(value: string): boolean {
	try {
		assertSafeKnowledge(value);
		return true;
	} catch {
		return false;
	}
}

function safeField(raw: string, max: number, fallback: string): string {
	const value = cleanText(raw, max);
	if (!value || !isSafeText(value)) return fallback;
	return value;
}

type Source = Pick<
	Provider,
	"id" | "name" | "driver" | "baseUrl" | "updatedAt"
>;

function summarize(
	provider: Source,
	parts: readonly (string | undefined)[],
): string {
	return safeField(
		[provider.name, driverLabels[provider.driver], ...parts]
			.filter(Boolean)
			.join(" · "),
		400,
		`${driverLabels[provider.driver]} reading`,
	);
}

interface DesiredReading {
	title: string;
	/** What AKB keeps. */
	data: {
		provider_id: string;
		item_id: string;
		checked_at: string;
		status: string;
		summary: string;
	};
	/** The same with the values of this check, for readers. Never written. */
	live: string;
	liveStatus?: string;
}

function buildDesiredReadings(
	provider: Source,
	reading: Reading,
): Map<string, DesiredReading> {
	const desired = new Map<string, DesiredReading>();
	const label = driverLabels[provider.driver];
	const add = (
		rawId: string,
		name: string,
		status: string,
		kept: readonly (string | undefined)[],
		live: readonly (string | undefined)[] = [],
		storedStatus = status,
		measuredAt = reading.checkedAt,
	) => {
		const itemId = safeField(rawId, 160, `${provider.driver}:item`);
		const { key } = recordKey("provider_reading", [provider.id, itemId]);
		desired.set(key, {
			title: header(
				cleanText(`${provider.name} ${name}`, 500),
				`${label} reading`,
			),
			data: {
				provider_id: provider.id,
				item_id: itemId,
				checked_at: new Date(
					Math.min(Date.parse(measuredAt), Date.parse(reading.checkedAt)),
				).toISOString(),
				status: safeField(storedStatus, 80, "Reported"),
				summary: summarize(provider, kept),
			},
			live: summarize(provider, [...kept, ...live]),
			...(storedStatus !== status && {
				liveStatus: safeField(status, 80, "Reported"),
			}),
		});
	};

	if (!reading.ok) {
		add(
			statusItem(provider),
			`${label} status`,
			"Check failed",
			[],
			[reading.detail],
		);
		return desired;
	}
	const streams = reading.items.filter(({ kind }) => kind === "stream");
	if (
		provider.driver === "plex" ||
		provider.driver === "tautulli" ||
		provider.driver === "jellyfin"
	)
		add(
			`${provider.driver}:streams`,
			"playback",
			streams.length ? "Playing" : "Nothing playing",
			["Playback"],
			[`${streams.length} ${streams.length === 1 ? "stream" : "streams"}`],
			"Playback",
		);
	else if (reading.items.length === 0)
		add(statusItem(provider), `${label} status`, "Ready", []);
	for (const item of reading.items) {
		if (item.kind === "stream") continue;
		// A total that was not read is no knowledge.
		if (item.kind === "library" && !/^\d/.test(item.status)) continue;
		add(
			item.id,
			item.name,
			item.status,
			[item.kind, item.name],
			[
				item.detail,
				item.progress === undefined ? undefined : `${item.progress}%`,
				item.labels?.exported ? `exported ${item.labels.exported}` : undefined,
				item.labels?.freshness,
			],
			// A NAS export can be older than the check that read it.
			undefined,
			item.labels?.exported,
		);
	}
	return desired;
}

function statusItem(provider: Source): string {
	return `${provider.driver}:status`;
}

/** What to look up when nothing was asked: storage, playback and counts, not every lamp. */
export function readingTitles(limit: number): string[] {
	const order = (driver: string) =>
		KB_SYNC_DRIVERS.findIndex((synced) => synced === driver);
	const connections = listPublicProviders().sort(
		(a, b) => order(a.driver) - order(b.driver),
	);
	const titles = connections.flatMap((provider) =>
		provider.reading && isKbSyncedDriver(provider.driver)
			? [
					...buildDesiredReadings(provider, {
						...provider.reading,
						items: provider.reading.items.filter((item) => !isHomeEntity(item)),
					}).values(),
				].map(({ title }) => title)
			: [],
	);
	return titles.slice(0, limit);
}

/**
 * What the saved checks say about kept entries. After a check that failed, the entries it left in
 * place are as old as the last one that worked.
 */
function savedChecks() {
	const latest = new Map<string, DesiredReading>();
	for (const provider of listPublicProviders()) {
		if (!provider.reading || !isKbSyncedDriver(provider.driver)) continue;
		// During an outage the last good values stay, as old as they are, beside "Check failed".
		const kept = provider.reading.ok ? undefined : lastGoodReading(provider);
		for (const reading of [kept, provider.reading])
			if (reading)
				for (const [key, next] of buildDesiredReadings(provider, reading))
					latest.set(key, next);
	}
	return latest;
}

/**
 * Puts the time of the latest check that says the same into an entry of a context pack. AKB has
 * only the time its status last changed.
 */
export function datedReadings(): (entry: string) => string {
	const latest = savedChecks();
	return (entry) => {
		const key = /^\[([^\]@]+)@\d+\]/.exec(entry)?.[1] ?? "";
		const desired = latest.get(key);
		if (!desired || !entry.includes(JSON.stringify(desired.data.status)))
			return entry;
		const dated = entry.replace(
			/("checked_at":\s*)"[^"]*"/,
			(_, field) => field + JSON.stringify(desired.data.checked_at),
		);
		const told = dated.replace(
			/("summary":\s*)"(?:[^"\\]|\\.)*"/,
			(_, field) => field + JSON.stringify(desired.live),
		);
		const { liveStatus } = desired;
		return liveStatus
			? told.replace(
					/("status":\s*)"[^"]*"/,
					(_, field) => field + JSON.stringify(liveStatus),
				)
			: told;
	};
}

/**
 * Write what one check changed. A check that worked retires what it no longer reports; one that
 * failed says nothing about the rest, so the last good entries stay beside "Check failed".
 */
export async function syncProviderReadingToKb(
	provider: Source,
	reading: Reading,
): Promise<ProviderSyncResult> {
	if (!isKbSyncedDriver(provider.driver)) {
		return { synced: 0, retired: 0, unchanged: true };
	}
	const desired = buildDesiredReadings(provider, reading);
	return withPrimary(async ({ kb }) => {
		// A removed or edited connection must not regain a reading from its old target.
		const connections = listPublicProviders();
		const current = connections.find(({ id }) => id === provider.id);
		if (
			!current ||
			current.updatedAt !== provider.updatedAt ||
			current.driver !== provider.driver ||
			current.name !== provider.name ||
			current.baseUrl !== provider.baseUrl ||
			current.reading?.checkedAt !== reading.checkedAt
		)
			return { synced: 0, retired: 0, unchanged: true };
		const reporting = new Set(
			connections.flatMap(({ id, driver, reading }) =>
				isKbSyncedDriver(driver) && reading ? [id] : [],
			),
		);
		const listed = await kb.list(providerSyncActor, {
			spaces: ["main"],
			kind: "provider_reading",
			limit: 10_000,
		});
		const ops: ArchiveOp[] = [];
		let retired = 0;
		const liveByKey = new Map<
			string,
			{ rev: number; title: string; data: Record<string, unknown> }
		>();
		for (const item of listed) {
			const entry = await kb.get(providerSyncActor, item.key, {
				spaces: ["main"],
				raw: true,
			});
			if (!entry || entry.kind !== "provider_reading") continue;
			const data = entry.data as Record<string, unknown>;
			// Left behind by a connection that is gone or was changed, because its cleanup failed.
			if (!reporting.has(String(data.provider_id))) {
				ops.push({ op: "retire", key: item.key, base: entry.rev });
				retired += 1;
			}
			if (data.provider_id !== provider.id) continue;
			liveByKey.set(item.key, {
				rev: entry.rev,
				title: entry.title,
				data,
			});
		}

		for (const [key, live] of liveByKey) {
			// Without a check that worked since the connection was saved, the rest is of its old target.
			if ((reading.ok || !current.lastOkAt) && !desired.has(key)) {
				ops.push({ op: "retire", key, base: live.rev });
				retired += 1;
			}
		}

		for (const [key, next] of desired) {
			const live = liveByKey.get(key);
			if (live) {
				const same =
					live.title === next.title &&
					live.data.status === next.data.status &&
					live.data.summary === next.data.summary;
				if (same) continue;
				ops.push({
					op: "update",
					key,
					base: live.rev,
					set: {
						title: next.title,
						data: replaceData(live.data, next.data),
					},
				});
				continue;
			}
			const [last] = await kb.history(providerSyncActor, key);
			ops.push(
				last
					? {
							op: "update",
							key,
							base: last.rev,
							set: {
								title: next.title,
								data: replaceData(last.data, next.data),
							},
						}
					: {
							op: "create",
							key,
							kind: "provider_reading",
							title: next.title,
							data: next.data,
						},
			);
		}

		if (ops.length === 0) {
			return { synced: desired.size, retired: 0, unchanged: true };
		}

		const result = await submitOnce(kb, providerSyncActor, {
			ops,
			reason: `Sync ${driverLabels[provider.driver]} readings for ${provider.id}`,
			evidence: [
				{
					type: "system",
					ref: `ancharr:provider-sync:${provider.id}`,
				},
			],
			idempotency_key: `provider-sync:${sha(ops)}`,
		});
		requireChange(result.status === "published");
		return { synced: desired.size, retired, unchanged: false };
	});
}

/** Retire every KB `provider_reading` entry belonging to a removed provider. */
export async function retireProviderReadingsFromKb(
	providerId: string,
): Promise<number> {
	return withPrimary(async ({ kb }) => {
		const listed = await kb.list(providerSyncActor, {
			spaces: ["main"],
			kind: "provider_reading",
			limit: 10_000,
		});
		const ops: ArchiveOp[] = [];
		for (const item of listed) {
			const entry = await kb.get(providerSyncActor, item.key, {
				spaces: ["main"],
				raw: true,
			});
			if (!entry || entry.kind !== "provider_reading") continue;
			const data = entry.data as Record<string, unknown>;
			if (data.provider_id !== providerId) continue;
			ops.push({ op: "retire", key: item.key, base: entry.rev });
		}
		if (ops.length === 0) return 0;
		const result = await submitOnce(kb, providerSyncActor, {
			ops,
			reason: `Retire readings for removed provider ${providerId}`,
			evidence: [
				{
					type: "system",
					ref: `ancharr:provider-sync:${providerId}:retire`,
				},
			],
			idempotency_key: `provider-sync-retire:${sha(ops)}`,
		});
		requireChange(result.status === "published");
		return ops.length;
	});
}

/** Every kept reading with its citation, and the values and time of the latest check that has it. */
export async function listSyncedProviderReadings(options?: {
	providerId?: string;
	limit?: number;
}): Promise<SyncedProviderReading[]> {
	const limit = Math.min(Math.max(options?.limit ?? 200, 1), 1000);
	return withPrimary(async ({ kb }) => {
		const latest = savedChecks();
		const listed = await kb.list(providerSyncActor, {
			spaces: ["main"],
			kind: "provider_reading",
			limit: 10_000,
		});
		const rows: SyncedProviderReading[] = [];
		for (const item of listed) {
			const entry = await kb.get(providerSyncActor, item.key, {
				spaces: ["main"],
				raw: true,
			});
			if (!entry || entry.kind !== "provider_reading") continue;
			const data = entry.data as Record<string, unknown>;
			const providerId =
				typeof data.provider_id === "string" ? data.provider_id : "";
			if (options?.providerId && providerId !== options.providerId) continue;
			const now = latest.get(item.key);
			const text = (value: unknown) => (typeof value === "string" ? value : "");
			rows.push({
				citation: entry.citation,
				providerId,
				itemId: typeof data.item_id === "string" ? data.item_id : "",
				checkedAt: now?.data.checked_at ?? text(data.checked_at),
				status: now?.liveStatus ?? now?.data.status ?? text(data.status),
				summary: now?.live ?? text(data.summary),
			});
		}
		return rows
			.sort(
				(a, b) =>
					// Named lamps come last, so a cut list never loses the storage.
					Number(isHomeEntity({ id: a.itemId })) -
						Number(isHomeEntity({ id: b.itemId })) ||
					b.checkedAt.localeCompare(a.checkedAt) ||
					a.providerId.localeCompare(b.providerId) ||
					a.itemId.localeCompare(b.itemId),
			)
			.slice(0, limit);
	});
}

import { z } from "zod";
import { backupDate, type ProviderReader } from "./provider-fetch.server";
import type { BackupReading, Reading, ReadingItem } from "./providers";

/**
 * Read-only NAS telemetry from a user-configured local export (no vendor firmware endpoints).
 *
 * Neither vendor publishes an HTTP API for drive and pool health that Ancharr can call:
 * - Synology documents drive and storage health only as SNMP (Synology DiskStation MIB Guide:
 *   SYNOLOGY-DISK-MIB .1.3.6.1.4.1.6574.2, SYNOLOGY-RAID-MIB .1.3.6.1.4.1.6574.3).
 * - UGREEN documents storage volumes only through the UGOS Pro Local Open API, a Unix socket
 *   for native apps on the NAS (GET /v1/storage/volumes, permission STORAGE.GET_VOLUME).
 *
 * Neither vendor interface reports backup times. Only v1 accepts an optional owner-exported
 * "backups": [{ "name", "lastSuccessAt", "lastAttemptAt"? }] list; v2 remains unchanged.
 *
 * The admin runs their own exporter on the LAN that copies those official values and any backup outcomes
 * unchanged into this JSON document and serves it on a private address. Ancharr only GETs it:
 *
 *   GET <baseUrl>/ancharr-nas-export.json   (optional Authorization: Bearer <token>)
 *
 *   Synology: { "format": "ancharr.nas-export.v1", "source": "synology-snmp",
 *     "generatedAt": "<ISO 8601>",
 *     "disks": [{ "diskName", "diskModel"?, "diskStatus": 1-6, "diskHealthStatus"?: 1-4,
 *                 "diskTemperature"?: °C }],
 *     "raids": [{ "raidName", "raidStatus": 1-21, "raidFreeSize"?, "raidTotalSize"? }],
 *     "system"?: { "cpuUtilization"?: %, "memUtilization"?: %, "temperature"?: °C } }
 *     (SYNOLOGY-SYSTEM-MIB .1.3.6.1.4.1.6574.1, objects .7.1, .7.2 and .2)
 *   UGREEN: { "format": "ancharr.nas-export.v1", "source": "ugreen-openapi",
 *     "generatedAt": "<ISO 8601>",
 *     "volumes": [{ "name", "label"?, "total_bytes", "used_bytes", "available_bytes"?,
 *                   "usage_percent"? }] }
 *
 * Version 2 ("ancharr.nas-export.v2", written by the Ancharr NAS agent) is also accepted for
 * the same two drivers. Its agent.platform must match the connection; its normalized state is
 * shown as given, and a failed collector is listed as "Not collected".
 *
 * Readings only restate exported values. Unknown codes stay unknown and an old export is
 * marked stale; nothing is inferred or filled in.
 */
export const NAS_EXPORT_PATH = "/ancharr-nas-export.json";
const STALE_AFTER_MS = 15 * 60_000;
const MAX_ITEMS = 200;

// Synology DiskStation MIB Guide, Table 3-4 diskStatus.
const diskStatus: Record<number, string> = {
	1: "Normal",
	2: "Initialized",
	3: "Not initialized",
	4: "System partition failed",
	5: "Crashed",
	6: "Disconnected",
};
// Table 3-6 diskHealthStatus (DSM 7.1 and later).
const diskHealth: Record<number, string> = {
	1: "Healthy",
	2: "Warning",
	3: "Critical",
	4: "Failing",
};
// Table 3-8 raidStatus.
const raidStatus: Record<number, string> = {
	1: "Normal",
	2: "Repairing",
	3: "Migrating",
	4: "Expanding",
	5: "Deleting",
	6: "Creating",
	7: "RAID syncing",
	8: "Parity checking",
	9: "Assembling",
	10: "Canceling",
	11: "Degraded",
	12: "Crashed",
	13: "Data scrubbing",
	14: "Deploying volume",
	15: "Removing volume",
	16: "Mounting SSD cache",
	17: "Removing SSD cache",
	18: "Expansion unfinished",
	19: "Converting to multi-volume pool",
	20: "Migrating SHR-1 to SHR-2",
	21: "Unknown",
};

const name = z.string().trim().min(1).max(120);
const backup = z.object({
	name: z.unknown(),
	lastSuccessAt: z.unknown().optional(),
	lastAttemptAt: z.unknown().optional(),
});
const bytes = z.number().int().nonnegative().optional();
const exportBase = {
	format: z.literal("ancharr.nas-export.v1"),
	generatedAt: z.iso.datetime({ offset: true }),
};
const synologySchema = z.object({
	...exportBase,
	source: z.literal("synology-snmp"),
	disks: z
		.array(
			z.object({
				diskName: name,
				diskModel: z.string().trim().max(120).optional(),
				diskStatus: z.number().int(),
				diskHealthStatus: z.number().int().optional(),
				diskTemperature: z.number().int().min(-40).max(150).optional(),
			}),
		)
		.max(MAX_ITEMS)
		.default([]),
	raids: z
		.array(
			z.object({
				raidName: name,
				raidStatus: z.number().int(),
				raidFreeSize: bytes,
				raidTotalSize: bytes,
			}),
		)
		.max(MAX_ITEMS)
		.default([]),
	system: z
		.object({
			cpuUtilization: z.number().min(0).max(100).optional(),
			memUtilization: z.number().min(0).max(100).optional(),
			temperature: z.number().min(-40).max(150).optional(),
		})
		.optional(),
	backups: z.array(z.unknown()).optional().catch(undefined),
});
const ugreenSchema = z.object({
	...exportBase,
	source: z.literal("ugreen-openapi"),
	volumes: z
		.array(
			z.object({
				name,
				label: z.string().trim().max(120).optional(),
				total_bytes: z.number().int().nonnegative(),
				used_bytes: z.number().int().nonnegative(),
				available_bytes: bytes,
				usage_percent: z.number().min(0).max(100).optional(),
			}),
		)
		.max(MAX_ITEMS)
		.default([]),
	backups: z.array(z.unknown()).optional().catch(undefined),
});

/** Shown when DSM reports a Healthy disk whose own state is failed, uninitialized or unknown. */
export const HEALTH_CONFLICT =
	"DSM also reported “Healthy”. Check the disk in DSM.";

function code(table: Record<number, string>, value: number): string {
	return table[value] ?? `Unknown (code ${value})`;
}

function capacity(
	used?: number | null,
	total?: number | null,
): {
	progress?: number;
	labels?: { usedBytes: string; totalBytes: string };
} {
	if (used == null || total == null || total <= 0 || used < 0 || used > total)
		return {};
	return {
		progress: Math.round((used / total) * 100),
		labels: { usedBytes: String(used), totalBytes: String(total) },
	};
}

function usedCapacity(total?: number, free?: number) {
	if (total === undefined || free === undefined) return {};
	return capacity(total - free, total);
}

function freshness(generatedAt: string, now: number): Record<string, string> {
	const age = now - Date.parse(generatedAt);
	return {
		exported: generatedAt,
		...(age > STALE_AFTER_MS && { freshness: "Stale export" }),
	};
}

function nasBackups(
	value: unknown[] | undefined,
	now: number,
): BackupReading[] | undefined {
	const backups = value?.slice(0, MAX_ITEMS).map((entry, index) => {
		const parsed = backup.safeParse(entry);
		const fallback = `Backup ${index + 1}`;
		if (!parsed.success)
			return { name: fallback, lastSuccessAt: null, lastAttemptAt: null };
		return {
			name: name.safeParse(parsed.data.name).data ?? fallback,
			lastSuccessAt: backupDate(parsed.data.lastSuccessAt, now),
			lastAttemptAt: backupDate(parsed.data.lastAttemptAt, now),
		};
	});
	// The name is what tells backups apart over time, so each counts once.
	return backups?.filter(
		({ name }, index) =>
			backups.findIndex((other) => other.name === name) === index,
	);
}

/**
 * Status and detail of a v1 Synology disk. Health only leads while the disk itself is Normal
 * or Initialized; otherwise the disk state leads, and a contradicting "Healthy" moves to detail.
 */
function v1Disk(
	state: string,
	usable: boolean,
	health: string | undefined,
	rest: (string | undefined)[],
): Pick<ReadingItem, "status" | "detail"> {
	const conflict = health === "Healthy" && !usable;
	return {
		status:
			!health || conflict
				? state
				: usable
					? health
					: `${state} · health ${health}`,
		detail:
			[conflict && HEALTH_CONFLICT, health && usable && state, ...rest]
				.filter(Boolean)
				.join(" · ") || undefined,
	};
}

// Exact labels the v1 adapter writes, used only to recognise its own older saved rows.
const unknownCode = /^Unknown \(code -?\d+\)$/;
const unusableStates = new Set([3, 4, 5, 6].map((value) => diskStatus[value]));
const healthLabels = new Set(Object.values(diskHealth));
const isUnusable = (text: string) =>
	unusableStates.has(text) || unknownCode.test(text);
const isHealth = (text: string) =>
	healthLabels.has(text) || unknownCode.test(text);

/**
 * Rewrites v1 Synology disk rows saved by earlier releases into the current shape:
 * status "Healthy" with detail "Crashed · …" (0efd3d6) and status "Crashed · health Healthy" (3ec967c).
 * Only exact generated labels on synology:disk: drive rows are touched; v2 rows never are.
 */
export function normalizeStoredNasReading(
	driver: string,
	reading: Reading,
): Reading {
	if (driver !== "synology") return reading;
	let changed = false;
	const items = reading.items.map((item) => {
		if (
			item.kind !== "drive" ||
			item.labels?.type !== "drive" ||
			!item.id.startsWith("synology:disk:")
		)
			return item;
		const parts = item.detail ? item.detail.split(" · ") : [];
		if (isHealth(item.status) && parts.length && isUnusable(parts[0])) {
			changed = true;
			return {
				...item,
				...v1Disk(parts[0], false, item.status, parts.slice(1)),
			};
		}
		const composite = /^(.+) · health Healthy$/.exec(item.status);
		if (composite && isUnusable(composite[1])) {
			changed = true;
			return { ...item, ...v1Disk(composite[1], false, "Healthy", parts) };
		}
		return item;
	});
	return changed ? { ...reading, items } : reading;
}

function synology(
	value: unknown,
	now: number,
	onVitals: Parameters<ProviderReader>[3],
	onBackups: Parameters<ProviderReader>[4],
): ReadingItem[] {
	const parsed = synologySchema.safeParse(value);
	if (!parsed.success) throw new Error("Invalid Synology export");
	const { disks, raids, system, generatedAt, backups } = parsed.data;
	if (system)
		onVitals?.({
			cpu: system.cpuUtilization,
			memory: system.memUtilization,
			temperature: system.temperature,
		});
	const labels = freshness(generatedAt, now);
	const backupReadings = nasBackups(backups, now);
	if (backupReadings) onBackups?.(backupReadings);
	return [
		...disks.map((disk): ReadingItem => {
			const health =
				disk.diskHealthStatus === undefined
					? undefined
					: code(diskHealth, disk.diskHealthStatus);
			return {
				id: `synology:disk:${disk.diskName}`,
				name: disk.diskName,
				kind: "drive",
				...v1Disk(
					code(diskStatus, disk.diskStatus),
					disk.diskStatus === 1 || disk.diskStatus === 2,
					health,
					[
						disk.diskModel,
						disk.diskTemperature === undefined
							? undefined
							: `${disk.diskTemperature} °C`,
					],
				),
				labels: {
					...labels,
					type: "drive",
					...(disk.diskTemperature !== undefined && {
						temperatureC: String(disk.diskTemperature),
					}),
				},
			};
		}),
		...raids.map((raid): ReadingItem => {
			const cap = usedCapacity(raid.raidTotalSize, raid.raidFreeSize);
			return {
				id: `synology:storage:${raid.raidName}`,
				name: raid.raidName,
				kind: "drive",
				status: code(raidStatus, raid.raidStatus),
				...(cap.progress !== undefined && { progress: cap.progress }),
				labels: { ...labels, type: "storage", ...cap.labels },
			};
		}),
	].slice(0, MAX_ITEMS);
}

function ugreen(
	value: unknown,
	now: number,
	onBackups: Parameters<ProviderReader>[4],
): ReadingItem[] {
	const parsed = ugreenSchema.safeParse(value);
	if (!parsed.success) throw new Error("Invalid UGREEN export");
	const { volumes, generatedAt, backups } = parsed.data;
	const labels = freshness(generatedAt, now);
	const backupReadings = nasBackups(backups, now);
	if (backupReadings) onBackups?.(backupReadings);
	return volumes.slice(0, MAX_ITEMS).map((volume) => {
		const cap = capacity(volume.used_bytes, volume.total_bytes);
		const progress =
			volume.usage_percent !== undefined
				? Math.round(Math.min(100, Math.max(0, volume.usage_percent)))
				: cap.progress;
		return {
			id: `ugreen:volume:${volume.name}`,
			name: volume.label || volume.name,
			kind: "drive",
			// The official API lists ready volumes only and reports no health state.
			status: "Ready volume",
			detail: "Usage only · health not exported by UGOS Pro",
			...(progress !== undefined && { progress }),
			labels: { ...labels, type: "volume", ...cap.labels },
		};
	});
}

// Export contract v2, written by the Ancharr NAS agent (schema/nas-export.v2.schema.json).
// The agent already normalizes state; Ancharr shows it as given and never upgrades "unknown".
const platformFor = {
	synology: "synology-dsm",
	ugreen: "ugreen-ugos",
} as const;
const stateLabel = {
	healthy: "Healthy",
	warning: "Warning",
	degraded: "Degraded",
	critical: "Critical",
	failed: "Failed",
	unknown: "Unknown",
} as const;
const text = (max: number) => z.string().trim().max(max);
const optional = <T extends z.ZodType>(schema: T) => schema.nullish();
const count = optional(z.number().int().nonnegative());
const state = z.enum([
	"healthy",
	"warning",
	"degraded",
	"critical",
	"failed",
	"unknown",
]);
const raw = optional(
	z.strictObject({
		source: text(60),
		field: text(60),
		code: z.union([z.number().int(), text(60)]),
	}),
);
const v2Schema = z.strictObject({
	format: z.literal("ancharr.nas-export.v2"),
	agent: z.strictObject({
		version: text(60),
		platform: z.enum([
			"generic-linux",
			"synology-dsm",
			"ugreen-ugos",
			"truenas",
			"unraid",
			"omv",
		]),
	}),
	generatedAt: z.iso.datetime({ offset: true }),
	disks: z
		.array(
			z.strictObject({
				name,
				model: optional(text(120)),
				sizeBytes: count,
				rotational: optional(z.boolean()),
				temperatureCelsius: optional(z.number().min(-40).max(150)),
				state,
				raw,
			}),
		)
		.max(MAX_ITEMS),
	pools: z
		.array(
			z.strictObject({
				name,
				kind: z.enum(["md", "zfs"]),
				level: optional(text(40)),
				sizeBytes: count,
				allocatedBytes: count,
				freeBytes: count,
				raidDevices: count,
				degradedDevices: count,
				syncAction: optional(text(40)),
				statusMessage: optional(text(500)),
				state,
				raw,
			}),
		)
		.max(MAX_ITEMS),
	volumes: z
		.array(
			z.strictObject({
				mountPoint: name,
				totalBytes: count,
				usedBytes: count,
				availableBytes: count,
				state,
				raw,
			}),
		)
		.max(MAX_ITEMS),
	collectors: z
		.array(
			z.strictObject({
				name: text(60).min(1),
				ok: z.boolean(),
				error: optional(text(500)),
			}),
		)
		.max(MAX_ITEMS),
});
const mibTables: Record<string, Record<number, string>> = {
	diskStatus,
	diskHealthStatus: diskHealth,
	raidStatus,
};

/** The vendor's own code, worded from the official table when one applies. */
function rawText(value: z.infer<typeof raw>): string | undefined {
	if (!value) return;
	const table =
		value.source === "synology-mib" ? mibTables[value.field] : undefined;
	if (table && typeof value.code === "number") return code(table, value.code);
	return `${value.field} ${value.code}`;
}

const joined = (parts: unknown[]) =>
	parts
		.filter((part) => part !== undefined && part !== null && part !== "")
		.join(" · ") || undefined;

function v2(
	driver: keyof typeof platformFor,
	value: unknown,
	now: number,
): ReadingItem[] {
	const vendor = driver === "synology" ? "Synology" : "UGREEN";
	const parsed = v2Schema.safeParse(value);
	if (!parsed.success) throw new Error(`Invalid ${vendor} export`);
	const data = parsed.data;
	if (data.agent.platform !== platformFor[driver])
		throw new Error(`The export is not from a ${vendor} NAS`);
	const labels = freshness(data.generatedAt, now);
	const item = (
		type: string,
		key: string,
		entry: { state: keyof typeof stateLabel },
		rest: Partial<ReadingItem>,
		extraLabels?: Record<string, string>,
	): ReadingItem => ({
		id: `${driver}:${type}:${key}`,
		name: key,
		kind: "drive",
		status: stateLabel[entry.state],
		...rest,
		labels: { ...labels, type, ...extraLabels },
	});
	return [
		...data.disks.map((disk) => {
			const temp =
				disk.temperatureCelsius == null
					? undefined
					: Math.round(disk.temperatureCelsius);
			return item(
				"drive",
				disk.name,
				disk,
				{
					detail: joined([
						disk.model,
						temp === undefined ? undefined : `${temp} °C`,
						rawText(disk.raw),
					]),
				},
				temp === undefined ? undefined : { temperatureC: String(temp) },
			);
		}),
		...data.pools.map((pool) => {
			const cap = capacity(
				pool.allocatedBytes ??
					(pool.sizeBytes != null && pool.freeBytes != null
						? pool.sizeBytes - pool.freeBytes
						: undefined),
				pool.sizeBytes,
			);
			return item(
				"storage",
				pool.name,
				pool,
				{
					detail: joined([
						pool.level,
						pool.degradedDevices != null && pool.raidDevices != null
							? `${pool.degradedDevices} of ${pool.raidDevices} devices degraded`
							: undefined,
						pool.syncAction,
						pool.statusMessage,
						rawText(pool.raw),
					]),
					...(cap.progress !== undefined && { progress: cap.progress }),
				},
				cap.labels,
			);
		}),
		...data.volumes.map((volume) => {
			const cap = capacity(volume.usedBytes, volume.totalBytes);
			return item(
				"volume",
				volume.mountPoint,
				volume,
				{
					detail: rawText(volume.raw),
					...(cap.progress !== undefined && { progress: cap.progress }),
				},
				cap.labels,
			);
		}),
		// A collector that failed leaves its part of the reading empty: say so instead of implying health.
		...data.collectors
			.filter((collector) => !collector.ok)
			.map(
				(collector): ReadingItem => ({
					id: `${driver}:collector:${collector.name}`,
					name: `${collector.name} collector`,
					kind: "missing",
					status: "Not collected",
					detail: collector.error ?? undefined,
					labels: { ...labels, type: "collector" },
				}),
			),
	].slice(0, MAX_ITEMS);
}

/** Read the admin's local NAS export with a single GET. */
export const readNas: ProviderReader = async (
	config,
	request,
	_onDevices,
	onVitals,
	onBackups,
) => {
	const value = await request(
		NAS_EXPORT_PATH,
		config.token
			? { headers: { Authorization: `Bearer ${config.token}` } }
			: {},
	);
	const now = Date.now();
	const v2Export =
		typeof value === "object" &&
		value !== null &&
		(value as { format?: unknown }).format === "ancharr.nas-export.v2";
	if (config.driver === "synology")
		return v2Export
			? v2("synology", value, now)
			: synology(value, now, onVitals, onBackups);
	if (config.driver === "ugreen")
		return v2Export ? v2("ugreen", value, now) : ugreen(value, now, onBackups);
	throw new Error("Unsupported NAS driver");
};

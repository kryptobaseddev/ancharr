import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	HEALTH_CONFLICT,
	NAS_EXPORT_PATH,
	normalizeStoredNasReading,
	readNas,
} from "./nas.server";
import type { BackupReading, Driver, Reading, ReadingItem } from "./providers";

type Call = { path: string; options?: RequestInit };

beforeEach(() => {
	vi.useFakeTimers({ now: new Date("2026-01-10T12:00:00.000Z") });
});
afterEach(() => {
	vi.useRealTimers();
});

async function read(driver: Driver, value: unknown, token?: string) {
	const calls: Call[] = [];
	const request = vi.fn(async (path: string, options?: RequestInit) => {
		calls.push({ path, options });
		return value;
	});
	let backups: BackupReading[] | undefined;
	const items = await readNas(
		{ driver, baseUrl: "http://10.255.0.20:9180", token },
		request,
		undefined,
		undefined,
		(read) => {
			backups = read;
		},
	);
	return { items, calls, backups };
}

const synologyExport = {
	format: "ancharr.nas-export.v1",
	source: "synology-snmp",
	generatedAt: "2026-01-10T11:58:00.000Z",
	disks: [
		{
			diskName: "Drive 1",
			diskModel: "Synthetic HDD",
			diskStatus: 1,
			diskHealthStatus: 1,
			diskTemperature: 34,
		},
		{ diskName: "Drive 2", diskStatus: 5 },
		{ diskName: "Drive 3", diskStatus: 1, diskHealthStatus: 9 },
	],
	raids: [
		{
			raidName: "Storage Pool 1",
			raidStatus: 11,
			raidFreeSize: 250,
			raidTotalSize: 1000,
		},
		{ raidName: "Volume 1", raidStatus: 1 },
	],
};

it("reads the Synology export with one GET and maps official MIB codes", async () => {
	const { items, calls, backups } = await read(
		"synology",
		{
			...synologyExport,
			backups: [
				{
					name: "Overdue but successful",
					lastSuccessAt: "2025-12-01T00:00:00Z",
				},
				{
					name: "Failed attempt",
					lastSuccessAt: "2026-01-09T11:00:00Z",
					lastAttemptAt: "2026-01-10T11:00:00Z",
				},
			],
		},
		"synthetic-export-token",
	);
	expect(calls).toEqual([
		{
			path: NAS_EXPORT_PATH,
			options: { headers: { Authorization: "Bearer synthetic-export-token" } },
		},
	]);
	const labels = { exported: "2026-01-10T11:58:00.000Z" };
	expect(backups).toEqual([
		{
			name: "Overdue but successful",
			lastSuccessAt: "2025-12-01T00:00:00.000Z",
			lastAttemptAt: null,
		},
		{
			name: "Failed attempt",
			lastSuccessAt: "2026-01-09T11:00:00.000Z",
			lastAttemptAt: "2026-01-10T11:00:00.000Z",
		},
	]);
	expect(items).toEqual([
		{
			id: "synology:disk:Drive 1",
			name: "Drive 1",
			kind: "drive",
			status: "Healthy",
			detail: "Normal · Synthetic HDD · 34 °C",
			labels: { ...labels, type: "drive", temperatureC: "34" },
		},
		{
			id: "synology:disk:Drive 2",
			name: "Drive 2",
			kind: "drive",
			status: "Crashed",
			labels: { ...labels, type: "drive" },
		},
		{
			id: "synology:disk:Drive 3",
			name: "Drive 3",
			kind: "drive",
			status: "Unknown (code 9)",
			detail: "Normal",
			labels: { ...labels, type: "drive" },
		},
		{
			id: "synology:storage:Storage Pool 1",
			name: "Storage Pool 1",
			kind: "drive",
			status: "Degraded",
			progress: 75,
			labels: {
				...labels,
				type: "storage",
				usedBytes: "750",
				totalBytes: "1000",
			},
		},
		{
			id: "synology:storage:Volume 1",
			name: "Volume 1",
			kind: "drive",
			status: "Normal",
			labels: { ...labels, type: "storage" },
		},
	]);
});

it.each([
	[4, 1, "System partition failed", true],
	[5, 1, "Crashed", true],
	[6, 1, "Disconnected", true],
	[12, 1, "Unknown (code 12)", true],
	[3, 2, "Not initialized · health Warning", false],
	[5, 3, "Crashed · health Critical", false],
])("keeps a failed, uninitialized or unknown disk state visible beside health (%i, %i)", async (diskStatus, diskHealthStatus, status, conflict) => {
	const { items } = await read("synology", {
		...synologyExport,
		disks: [
			{
				diskName: "Drive 9",
				diskModel: "Synthetic HDD",
				diskStatus,
				diskHealthStatus,
			},
		],
		raids: [],
	});
	expect(items).toEqual([
		{
			id: "synology:disk:Drive 9",
			name: "Drive 9",
			kind: "drive",
			status,
			detail: conflict ? `${HEALTH_CONFLICT} · Synthetic HDD` : "Synthetic HDD",
			labels: { exported: "2026-01-10T11:58:00.000Z", type: "drive" },
		},
	]);
});

const stored = (items: ReadingItem[]): Reading => ({
	ok: true,
	checkedAt: "2026-01-10T12:00:00.000Z",
	detail: "Read",
	items,
});
const disk = (
	status: string,
	detail?: string,
	id = "synology:disk:Drive 9",
) => ({
	id,
	name: "Drive 9",
	kind: "drive" as const,
	status,
	...(detail && { detail }),
	labels: { exported: "2026-01-10T11:58:00.000Z", type: "drive" },
});

it.each([
	// 0efd3d6: health led the status and the failed state sat in the detail.
	[
		"Healthy",
		"Crashed · Synthetic HDD · 34 °C",
		"Crashed",
		`${HEALTH_CONFLICT} · Synthetic HDD · 34 °C`,
	],
	["Healthy", "Unknown (code 12)", "Unknown (code 12)", HEALTH_CONFLICT],
	[
		"Critical",
		"Disconnected · Synthetic HDD",
		"Disconnected · health Critical",
		"Synthetic HDD",
	],
	// 3ec967c: the composite status.
	[
		"Crashed · health Healthy",
		"Synthetic HDD",
		"Crashed",
		`${HEALTH_CONFLICT} · Synthetic HDD`,
	],
	[
		"Not initialized · health Healthy",
		undefined,
		"Not initialized",
		HEALTH_CONFLICT,
	],
])("normalizes an older saved v1 disk row %s / %s", (status, detail, nextStatus, nextDetail) => {
	const reading = normalizeStoredNasReading(
		"synology",
		stored([disk(status, detail)]),
	);
	expect(reading.items).toEqual([{ ...disk(nextStatus), detail: nextDetail }]);
});

it("leaves current, usable, v2 and non-Synology rows untouched", () => {
	const rows = [
		disk("Healthy", "Normal · Synthetic HDD"),
		disk("Crashed", `${HEALTH_CONFLICT} · Synthetic HDD`),
		disk("Crashed · health Critical", "Synthetic HDD"),
		disk("Healthy", "Crashed · Synthetic HDD", "synology:drive:Drive 9"),
		disk("Healthy", "Crashed disk noted by admin"),
		{ ...disk("Healthy", "Crashed · x"), labels: { type: "storage" } },
	];
	const reading = stored(rows);
	expect(normalizeStoredNasReading("synology", reading)).toBe(reading);
	const ugreen = stored([disk("Healthy", "Crashed · x")]);
	expect(normalizeStoredNasReading("ugreen", ugreen)).toBe(ugreen);
});

it("marks an old export stale instead of presenting it as current", async () => {
	const { items } = await read("synology", {
		...synologyExport,
		generatedAt: "2026-01-10T09:00:00.000Z",
	});
	expect(items.every((item) => item.labels?.freshness === "Stale export")).toBe(
		true,
	);
});

it("reads UGREEN volume usage without claiming drive health", async () => {
	const { items, calls, backups } = await read("ugreen", {
		format: "ancharr.nas-export.v1",
		source: "ugreen-openapi",
		generatedAt: "2026-01-10T11:59:00.000Z",
		volumes: [
			{
				name: "volume1",
				label: "Storage 1",
				total_bytes: 4000,
				used_bytes: 1000,
				available_bytes: 3000,
				usage_percent: 25,
			},
			{ name: "volume2", total_bytes: 0, used_bytes: 0 },
		],
		backups: [
			{
				name: "UGREEN owner export",
				lastSuccessAt: "2026-01-10T10:00:00Z",
			},
		],
	});
	expect(calls).toEqual([{ path: NAS_EXPORT_PATH, options: {} }]);
	expect(backups).toEqual([
		{
			name: "UGREEN owner export",
			lastSuccessAt: "2026-01-10T10:00:00.000Z",
			lastAttemptAt: null,
		},
	]);
	expect(items).toEqual([
		{
			id: "ugreen:volume:volume1",
			name: "Storage 1",
			kind: "drive",
			status: "Ready volume",
			detail: "Usage only · health not exported by UGOS Pro",
			progress: 25,
			labels: {
				exported: "2026-01-10T11:59:00.000Z",
				type: "volume",
				usedBytes: "1000",
				totalBytes: "4000",
			},
		},
		{
			id: "ugreen:volume:volume2",
			name: "volume2",
			kind: "drive",
			status: "Ready volume",
			detail: "Usage only · health not exported by UGOS Pro",
			labels: { exported: "2026-01-10T11:59:00.000Z", type: "volume" },
		},
	]);
});

it.each([
	["unknown", "unknown"],
	["future", "2026-01-11T00:00:00Z"],
	["malformed", "yesterday"],
	["wrong type", 42],
] satisfies [
	string,
	unknown,
][])("marks a %s NAS backup date as not known", async (_kind, lastSuccessAt) => {
	const { backups } = await read("synology", {
		...synologyExport,
		backups: [{ name: "Unknown date", lastSuccessAt }],
	});
	expect(backups).toEqual([
		{ name: "Unknown date", lastSuccessAt: null, lastAttemptAt: null },
	]);
});

it.each([
	["five minutes of clock difference", "2026-01-10T12:05:00.000Z", true],
	["more than five minutes", "2026-01-10T12:05:00.001Z", false],
] satisfies [
	string,
	string,
	boolean,
][])("accepts %s only within the shared backup date limit", async (_kind, lastSuccessAt, accepted) => {
	const { backups } = await read("synology", {
		...synologyExport,
		backups: [{ name: "Clock check", lastSuccessAt }],
	});
	expect(backups?.[0]?.lastSuccessAt).toBe(accepted ? lastSuccessAt : null);
});

it("turns a malformed individual NAS backup entry into an unknown reading", async () => {
	const { items, backups } = await read("synology", {
		...synologyExport,
		backups: [
			"not-an-entry",
			{ name: 42, lastSuccessAt: "yesterday" },
			{ name: "Still readable", lastSuccessAt: "2026-01-10T10:00:00Z" },
		],
	});
	expect(items).toHaveLength(5);
	expect(backups).toEqual([
		{ name: "Backup 1", lastSuccessAt: null, lastAttemptAt: null },
		{ name: "Backup 2", lastSuccessAt: null, lastAttemptAt: null },
		{
			name: "Still readable",
			lastSuccessAt: "2026-01-10T10:00:00.000Z",
			lastAttemptAt: null,
		},
	]);
});

it("bounds owner-exported backups without changing NAS item counts", async () => {
	const { items, backups } = await read("synology", {
		...synologyExport,
		backups: Array.from({ length: 201 }, (_, index) => ({
			name: `Backup ${index}`,
			lastSuccessAt: "2026-01-10T10:00:00Z",
		})),
	});
	expect(items).toHaveLength(5);
	expect(backups).toHaveLength(200);
	expect(backups?.at(-1)?.name).toBe("Backup 199");
	expect(JSON.stringify(items)).not.toContain("backups");
});

it.each([
	["synology", { ...synologyExport, format: "other" }],
	["synology", { ...synologyExport, source: "ugreen-openapi" }],
	["synology", { ...synologyExport, generatedAt: "yesterday" }],
	["ugreen", { ...synologyExport }],
	["ugreen", "<html>login</html>"],
] satisfies [
	Driver,
	unknown,
][])("rejects a %s export that does not match the documented format", async (driver, value) => {
	await expect(read(driver, value)).rejects.toThrow(
		/Invalid (Synology|UGREEN) export/,
	);
});

it("refuses drivers that are not NAS exports", async () => {
	await expect(read("docker", synologyExport)).rejects.toThrow(
		"Unsupported NAS driver",
	);
});

const v2Base = {
	format: "ancharr.nas-export.v2",
	generatedAt: "2026-01-10T11:58:00Z",
	disks: [],
	pools: [],
	volumes: [],
	collectors: [],
};
const synologyV2 = {
	...v2Base,
	agent: { version: "0.2.0", platform: "synology-dsm" },
	disks: [
		{
			name: "Drive 1",
			model: "Synthetic HDD",
			temperatureCelsius: 34.4,
			state: "healthy",
			raw: { source: "synology-mib", field: "diskHealthStatus", code: 1 },
		},
		{
			name: "Drive 2",
			state: "unknown",
			raw: { source: "synology-mib", field: "diskHealthStatus", code: 9 },
		},
	],
	pools: [
		{
			name: "md2",
			kind: "md",
			level: "raid5",
			sizeBytes: 1000,
			freeBytes: 250,
			raidDevices: 4,
			degradedDevices: 1,
			state: "degraded",
			raw: { source: "synology-mib", field: "raidStatus", code: 11 },
		},
	],
	volumes: [{ mountPoint: "/volume1", state: "unknown" }],
	collectors: [
		{ name: "smart", ok: true },
		{ name: "snmp", ok: false, error: "SNMP agent did not answer" },
	],
};

it("reads a Synology v2 agent export as given, including failed collectors", async () => {
	const { items, calls } = await read("synology", synologyV2);
	expect(calls).toEqual([{ path: NAS_EXPORT_PATH, options: {} }]);
	const exported = { exported: "2026-01-10T11:58:00Z" };
	expect(items).toEqual([
		{
			id: "synology:drive:Drive 1",
			name: "Drive 1",
			kind: "drive",
			status: "Healthy",
			detail: "Synthetic HDD · 34 °C · Healthy",
			labels: { ...exported, type: "drive", temperatureC: "34" },
		},
		{
			id: "synology:drive:Drive 2",
			name: "Drive 2",
			kind: "drive",
			status: "Unknown",
			detail: "Unknown (code 9)",
			labels: { ...exported, type: "drive" },
		},
		{
			id: "synology:storage:md2",
			name: "md2",
			kind: "drive",
			status: "Degraded",
			detail: "raid5 · 1 of 4 devices degraded · Degraded",
			progress: 75,
			labels: {
				...exported,
				type: "storage",
				usedBytes: "750",
				totalBytes: "1000",
			},
		},
		{
			id: "synology:volume:/volume1",
			name: "/volume1",
			kind: "drive",
			status: "Unknown",
			labels: { ...exported, type: "volume" },
		},
		{
			id: "synology:collector:snmp",
			name: "snmp collector",
			kind: "missing",
			status: "Not collected",
			detail: "SNMP agent did not answer",
			labels: { ...exported, type: "collector" },
		},
	]);
});

it("reads a UGREEN v2 agent export without adding health it did not report", async () => {
	const { items } = await read("ugreen", {
		...v2Base,
		generatedAt: "2026-01-10T09:00:00Z",
		agent: { version: "0.2.0", platform: "ugreen-ugos" },
		volumes: [
			{
				mountPoint: "/volume1",
				totalBytes: 4000,
				usedBytes: 1000,
				state: "unknown",
				raw: { source: "ugos-openapi", field: "status", code: "ready" },
			},
		],
		collectors: [{ name: "ugos-openapi", ok: false }],
	});
	const labels = {
		exported: "2026-01-10T09:00:00Z",
		freshness: "Stale export",
	};
	expect(items).toEqual([
		{
			id: "ugreen:volume:/volume1",
			name: "/volume1",
			kind: "drive",
			status: "Unknown",
			detail: "status ready",
			progress: 25,
			labels: {
				...labels,
				type: "volume",
				usedBytes: "1000",
				totalBytes: "4000",
			},
		},
		{
			id: "ugreen:collector:ugos-openapi",
			name: "ugos-openapi collector",
			kind: "missing",
			status: "Not collected",
			labels: { ...labels, type: "collector" },
		},
	]);
});

it.each([
	[
		"synology",
		{ ...synologyV2, agent: { version: "0.2.0", platform: "ugreen-ugos" } },
	],
	["ugreen", synologyV2],
	[
		"synology",
		{ ...synologyV2, agent: { version: "0.2.0", platform: "truenas" } },
	],
] satisfies [
	Driver,
	unknown,
][])("refuses a v2 export from another platform on a %s connection", async (driver, value) => {
	await expect(read(driver, value)).rejects.toThrow(
		/is not from a (Synology|UGREEN) NAS/,
	);
});

it.each([
	{ ...synologyV2, disks: [{ name: "Drive 1", state: "ok" }] },
	{ ...synologyV2, disks: [{ name: "Drive 1" }] },
	{ ...synologyV2, extra: true },
	{
		...synologyV2,
		backups: [{ name: "Not v2", lastSuccessAt: "2026-01-10T10:00:00Z" }],
	},
	{ ...synologyV2, collectors: undefined },
	{ ...synologyV2, pools: [{ ...synologyV2.pools[0], freeBytes: -1 }] },
	{ ...synologyV2, generatedAt: "soon" },
	{ ...synologyV2, agent: { platform: "synology-dsm" } },
])("rejects a malformed v2 export", async (value) => {
	await expect(read("synology", value)).rejects.toThrow(
		"Invalid Synology export",
	);
});

it("hands over the Synology system values an export has, and nothing for one without", async () => {
	const onVitals = vi.fn();
	const check = (value: unknown) =>
		readNas(
			{ driver: "synology", baseUrl: "http://10.255.0.20:9180" },
			async () => value,
			undefined,
			onVitals,
		);
	const without = await check(synologyExport);
	expect(onVitals).not.toHaveBeenCalled();
	expect(
		await check({
			...synologyExport,
			system: { cpuUtilization: 8, temperature: 38 },
		}),
	).toEqual(without);
	expect(onVitals).toHaveBeenCalledWith({ cpu: 8, temperature: 38 });
});

it("emits capacity and temperature labels only when reported and valid", async () => {
	const { items: synoV1 } = await read("synology", {
		...synologyExport,
		disks: [{ diskName: "Drive 1", diskStatus: 1, diskTemperature: 0 }],
		raids: [
			{ raidName: "Only Total", raidStatus: 1, raidTotalSize: 1000 },
			{ raidName: "Only Free", raidStatus: 1, raidFreeSize: 200 },
			{
				raidName: "Inconsistent",
				raidStatus: 1,
				raidTotalSize: 1000,
				raidFreeSize: 1200,
			},
		],
	});
	expect(synoV1[0]?.labels?.temperatureC).toBe("0");
	for (const raid of synoV1.slice(1)) {
		expect(raid.progress).toBeUndefined();
		expect(raid.labels?.usedBytes).toBeUndefined();
		expect(raid.labels?.totalBytes).toBeUndefined();
	}

	const { items: v2Items } = await read("synology", {
		...v2Base,
		agent: { version: "0.2.0", platform: "synology-dsm" },
		disks: [{ name: "Drive 1", temperatureCelsius: 0, state: "healthy" }],
		pools: [
			{
				name: "tank",
				kind: "zfs",
				sizeBytes: 16_000_000_000_000,
				allocatedBytes: 0,
				state: "healthy",
			},
			{
				name: "partial",
				kind: "md",
				sizeBytes: 16_000_000_000_000,
				state: "healthy",
			},
		],
		volumes: [
			{
				mountPoint: "/only-total",
				totalBytes: 8_000_000_000_000,
				state: "healthy",
			},
		],
	});
	expect(v2Items[0]?.labels?.temperatureC).toBe("0");
	expect(v2Items[1]?.progress).toBe(0);
	expect(v2Items[1]?.labels).toMatchObject({
		usedBytes: "0",
		totalBytes: "16000000000000",
	});
	expect(v2Items[2]?.labels?.usedBytes).toBeUndefined();
	expect(v2Items[2]?.labels?.totalBytes).toBeUndefined();
	expect(v2Items[3]?.labels?.usedBytes).toBeUndefined();
	expect(v2Items[3]?.labels?.totalBytes).toBeUndefined();

	const { items: badUgreen } = await read("ugreen", {
		format: "ancharr.nas-export.v1",
		source: "ugreen-openapi",
		generatedAt: "2026-01-10T11:59:00.000Z",
		volumes: [
			{
				name: "vol-over",
				total_bytes: 1000,
				used_bytes: 1500,
				usage_percent: 50,
			},
		],
	});
	expect(badUgreen[0]?.progress).toBe(50);
	expect(badUgreen[0]?.labels?.usedBytes).toBeUndefined();
	expect(badUgreen[0]?.labels?.totalBytes).toBeUndefined();
});

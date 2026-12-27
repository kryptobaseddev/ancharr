import { z } from "zod";
import { MEDIA_AUTOMATION_DRIVERS, type Provider } from "./providers";
import { listPublicProviders } from "./registry.server";

/** All media automation (*arr) drivers aggregated by the unified *arr overview. */
export { MEDIA_AUTOMATION_DRIVERS as ARR_DRIVERS };
export type ArrDriver = (typeof MEDIA_AUTOMATION_DRIVERS)[number];

const arrDriverSet = new Set<string>(MEDIA_AUTOMATION_DRIVERS);

export function isArrDriver(driver: string): driver is ArrDriver {
	return arrDriverSet.has(driver);
}

export const arrOverviewInputSchema = z.strictObject({
	driver: z
		.enum(MEDIA_AUTOMATION_DRIVERS)
		.optional()
		.describe("Optional *arr driver filter"),
	providerId: z
		.string()
		.trim()
		.min(1)
		.max(128)
		.optional()
		.describe("Optional saved provider ID filter"),
});

export const arrOverviewOutputSchema = z.object({
	connections: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			driver: z.enum(MEDIA_AUTOMATION_DRIVERS),
			lastCheck: z.enum(["ok", "failed", "unchecked"]),
			checkedAt: z.string().nullable(),
			detail: z.string(),
		}),
	),
	queues: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			driver: z.enum(MEDIA_AUTOMATION_DRIVERS),
			itemId: z.string(),
			name: z.string(),
			status: z.string(),
			detail: z.string(),
			progress: z.number().nullable(),
			checkedAt: z.string(),
		}),
	),
	missing: z.object({
		totals: z.array(
			z.object({
				providerId: z.string(),
				providerName: z.string(),
				driver: z.enum(MEDIA_AUTOMATION_DRIVERS),
				count: z.number().int().nonnegative().nullable(),
				status: z.string(),
				detail: z.string(),
				checkedAt: z.string(),
			}),
		),
		items: z.array(
			z.object({
				providerId: z.string(),
				providerName: z.string(),
				driver: z.enum(MEDIA_AUTOMATION_DRIVERS),
				itemId: z.string(),
				name: z.string(),
				status: z.string(),
				detail: z.string(),
				checkedAt: z.string(),
			}),
		),
	}),
	health: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			driver: z.enum(MEDIA_AUTOMATION_DRIVERS),
			itemId: z.string(),
			name: z.string(),
			status: z.string(),
			detail: z.string(),
			checkedAt: z.string(),
		}),
	),
	calendar: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			driver: z.enum(MEDIA_AUTOMATION_DRIVERS),
			itemId: z.string(),
			name: z.string(),
			date: z.string().nullable(),
			status: z.string(),
			checkedAt: z.string(),
		}),
	),
});

export type ArrOverview = z.output<typeof arrOverviewOutputSchema>;

function parseMissingCount(status: string): number | null {
	const match = /^(\d+)\s+missing\b/i.exec(status.trim());
	if (!match) return null;
	const parsed = Number(match[1]);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Pure aggregation over saved *arr provider readings: unifies queues, missing
 * media, health warnings/status, and calendar entries while excluding failed or
 * unchecked provider items.
 */
export function summarizeArrProviders(
	providers: readonly Provider[],
	filter?: { driver?: ArrDriver; providerId?: string },
): ArrOverview {
	const matched = providers.filter(
		(provider): provider is Provider & { driver: ArrDriver } =>
			isArrDriver(provider.driver) &&
			(!filter?.driver || provider.driver === filter.driver) &&
			(!filter?.providerId || provider.id === filter.providerId),
	);

	const connections: ArrOverview["connections"] = [];
	const queues: ArrOverview["queues"] = [];
	const missingTotals: ArrOverview["missing"]["totals"] = [];
	const missingItems: ArrOverview["missing"]["items"] = [];
	const health: ArrOverview["health"] = [];
	const calendar: ArrOverview["calendar"] = [];

	for (const provider of matched) {
		const reading = provider.reading;
		connections.push({
			providerId: provider.id,
			providerName: provider.name,
			driver: provider.driver,
			lastCheck: reading ? (reading.ok ? "ok" : "failed") : "unchecked",
			checkedAt: reading?.checkedAt ?? null,
			detail: reading?.detail ?? "Never checked",
		});
		if (!reading?.ok) continue;

		for (const item of reading.items) {
			if (item.kind === "transfer") {
				queues.push({
					providerId: provider.id,
					providerName: provider.name,
					driver: provider.driver,
					itemId: item.id,
					name: item.name,
					status: item.status,
					detail: item.detail ?? "",
					progress: item.progress ?? null,
					checkedAt: reading.checkedAt,
				});
			} else if (item.kind === "missing") {
				if (item.id.endsWith(":missing:total")) {
					missingTotals.push({
						providerId: provider.id,
						providerName: provider.name,
						driver: provider.driver,
						count: parseMissingCount(item.status),
						status: item.status,
						detail: item.detail ?? "",
						checkedAt: reading.checkedAt,
					});
				} else {
					missingItems.push({
						providerId: provider.id,
						providerName: provider.name,
						driver: provider.driver,
						itemId: item.id,
						name: item.name,
						status: item.status,
						detail: item.detail ?? "",
						checkedAt: reading.checkedAt,
					});
				}
			} else if (item.kind === "service") {
				health.push({
					providerId: provider.id,
					providerName: provider.name,
					driver: provider.driver,
					itemId: item.id,
					name: item.name,
					status: item.status,
					detail: item.detail ?? "",
					checkedAt: reading.checkedAt,
				});
			} else if (item.kind === "upcoming") {
				calendar.push({
					providerId: provider.id,
					providerName: provider.name,
					driver: provider.driver,
					itemId: item.id,
					name: item.name,
					date: item.labels?.date ?? null,
					status: item.status,
					checkedAt: reading.checkedAt,
				});
			}
		}
	}

	calendar.sort((a, b) => {
		if (a.date && b.date)
			return a.date.localeCompare(b.date) || a.name.localeCompare(b.name);
		if (a.date) return -1;
		if (b.date) return 1;
		return a.name.localeCompare(b.name);
	});

	return {
		connections,
		queues,
		missing: {
			totals: missingTotals,
			items: missingItems,
		},
		health,
		calendar,
	};
}

/** Read-only unified *arr overview from saved provider readings. Zero provider calls. */
export async function listArrOverview(
	input?: z.output<typeof arrOverviewInputSchema>,
): Promise<ArrOverview> {
	return summarizeArrProviders(listPublicProviders(), input);
}

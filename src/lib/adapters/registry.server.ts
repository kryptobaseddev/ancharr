import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { auditLog, providers as providersTable } from "#/db/schema";
import { auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize, isAdmin } from "#/lib/auth.server";
import { type AuthSession, authOrigin } from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import {
	broadcastPushEvent,
	type PushEvent,
	type PushTransport,
} from "#/lib/push.server";
import { hasMasterKey, openSecret, sealSecret } from "#/lib/secrets.server";
import { normalizeStoredNasReading } from "./nas.server";
import {
	allowedMethodsForDriver,
	createProviderRequest,
	type ProviderConfig,
	ProviderError,
	type ProviderReader,
	validateProviderOrigin,
} from "./provider-fetch.server";
import {
	type Driver,
	drivers,
	type Provider,
	type ProviderSchedule,
	type Reading,
	type ReadingItem,
	type ScheduleInterval,
	scheduleIntervals,
} from "./providers";
import type { ProviderKind } from "./types";

const noStore = { "Cache-Control": "no-store" };
const MAX_ITEMS = 200;
const activePolls = new Set<string>();
const serviceKinds = new Set<ReadingItem["kind"]>([
	"service",
	"container",
	"device",
	"drive",
]);
const mediaKinds = new Set<ReadingItem["kind"]>([
	"request",
	"transfer",
	"stream",
]);

const infraDrivers = new Set<Driver>([
	"technitium",
	"pihole",
	"npm",
	"caddy",
	"docker",
	"tailscale",
	"synology",
	"ugreen",
]);

const optionalCredentialDrivers = new Set<Driver>([
	"caddy",
	"docker",
	"synology",
	"ugreen",
]);
const identityDrivers = new Set<Driver>(["npm", "nzbget"]);

const driverKinds: Record<Driver, ProviderKind> = {
	technitium: "dns",
	pihole: "dns",
	npm: "proxy",
	caddy: "proxy",
	docker: "docker",
	tailscale: "vpn",
	radarr: "arr",
	sonarr: "arr",
	lidarr: "arr",
	bazarr: "arr",
	prowlarr: "arr",
	overseerr: "media",
	plex: "media",
	tautulli: "media",
	"home-assistant": "smarthome",
	sabnzbd: "downloader",
	nzbget: "downloader",
	synology: "nas",
	ugreen: "nas",
};

const driverSchema = z.enum(drivers);
const intervalSchema = z.literal(scheduleIntervals);
const scheduleSchema = z.object({
	intervalMinutes: intervalSchema,
	nextAt: z.iso.datetime(),
	failures: z.number().int().min(0).max(1000),
});
const MINUTE_MS = 60_000;
const MAX_BACKOFF_MINUTES = 1440;

/** Scheduled-check outcomes that are not provider failures (no backoff). */
export const CHECK_BUSY = "Check already in progress";
export const CHECK_CHANGED = "Provider changed during check; run Check again";
export const SCHEDULE_OFF = "Automatic checks are off for this provider";
export const PROVIDER_DISABLED = "Provider is disabled";

const commandSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("save"),
		id: z.string().trim().min(1).max(128).optional(),
		driver: driverSchema,
		name: z.string().trim().min(1).max(80),
		baseUrl: z.string().trim().min(1).max(256),
		identity: z.string().trim().min(1).max(256).optional(),
		token: z.string().min(1).max(4096).optional(),
	}),
	z.strictObject({
		action: z.literal("poll"),
		id: z.string().trim().min(1).max(128),
	}),
	z.strictObject({
		action: z.literal("delete"),
		id: z.string().trim().min(1).max(128),
	}),
	z.strictObject({
		action: z.literal("schedule"),
		id: z.string().trim().min(1).max(128),
		intervalMinutes: intervalSchema.nullable(),
	}),
]);

const readingItemSchema = z.object({
	id: z.string().trim().min(1).max(160),
	name: z.string().trim().min(1).max(160),
	kind: z.enum([
		"stream",
		"transfer",
		"request",
		"service",
		"container",
		"device",
		"drive",
		"dns",
		"route",
		"scene",
		"room",
		"missing",
		"upcoming",
	]),
	status: z.string().trim().min(1).max(80),
	detail: z.string().trim().max(240).optional(),
	progress: z.number().min(0).max(100).optional(),
	labels: z.record(z.string().max(40), z.string().max(120)).optional(),
});

const readingSchema = z.object({
	ok: z.boolean(),
	checkedAt: z.iso.datetime(),
	detail: z.string().max(240),
	items: z.array(readingItemSchema).max(MAX_ITEMS),
	trigger: z.enum(["manual", "scheduled"]).optional(),
});

interface StoredProviderConfig {
	credentialsEnc?: string;
	reading?: Reading;
	lastOkAt?: string;
	schedule?: ProviderSchedule;
}

interface StoredCredentials {
	identity?: string;
	token?: string;
}

/** Optional reader/fetch overrides for isolated synthetic tests. */
export interface ProviderRegistryDeps {
	readInfra?: ProviderReader;
	readMedia?: ProviderReader;
	fetchImpl?: typeof fetch;
	pushTransport?: PushTransport;
}

function statuses(reading: Reading, kinds: Set<ReadingItem["kind"]>): string {
	return reading.items
		.filter((item) => kinds.has(item.kind))
		.map((item) => `${item.id}:${item.status}`)
		.sort()
		.join("\n");
}

function changedPushEvents(
	previous: Reading | undefined,
	current: Reading,
): PushEvent[] {
	if (!previous) return [];
	const events: PushEvent[] = [];
	if (
		previous.ok !== current.ok ||
		statuses(previous, serviceKinds) !== statuses(current, serviceKinds)
	) {
		events.push("service-status");
	}
	if (
		previous.ok &&
		current.ok &&
		statuses(previous, mediaKinds) !== statuses(current, mediaKinds)
	) {
		events.push("media-activity");
	}
	return events;
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: noStore });
}

/** Saved connections with their latest readings, never their credentials. */
export function listPublicProviders(): Provider[] {
	return db
		.select()
		.from(providersTable)
		.orderBy(desc(providersTable.updatedAt))
		.all()
		.map((row) => toPublicProvider(row, parseStoredConfig(row.configJson)))
		.filter((entry): entry is Provider => entry !== null);
}

/** Server-only: decode the stored provider config without its credentials opened. */
export function parseStoredConfig(raw: string): StoredProviderConfig {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return {};
		const record = parsed as Record<string, unknown>;
		const credentialsEnc =
			typeof record.credentialsEnc === "string"
				? record.credentialsEnc
				: undefined;
		const readingParsed = readingSchema.safeParse(record.reading);
		const scheduleParsed = scheduleSchema.safeParse(record.schedule);
		const lastOkParsed = z.iso.datetime().safeParse(record.lastOkAt);
		return {
			...(credentialsEnc && { credentialsEnc }),
			...(readingParsed.success && { reading: readingParsed.data }),
			...(lastOkParsed.success && { lastOkAt: lastOkParsed.data }),
			...(scheduleParsed.success && { schedule: scheduleParsed.data }),
		};
	} catch {
		return {};
	}
}

function toPublicProvider(
	row: typeof providersTable.$inferSelect,
	stored: StoredProviderConfig,
): Provider | null {
	const driver = driverSchema.safeParse(row.driver);
	if (!driver.success) return null;
	return {
		id: row.id,
		driver: driver.data,
		name: row.name,
		baseUrl: row.baseUrl,
		updatedAt: (row.updatedAt ?? new Date(0)).toISOString(),
		...(stored.reading && {
			// Older saved Synology v1 disk rows are rewritten to the current shape for every consumer.
			reading: normalizeStoredNasReading(driver.data, stored.reading),
		}),
		...(lastOkAt(stored) && { lastOkAt: lastOkAt(stored) }),
		...(stored.schedule && { schedule: stored.schedule }),
	};
}

/** Readings saved before lastOkAt existed still count when they succeeded. */
function lastOkAt(stored: StoredProviderConfig): string | undefined {
	return (
		stored.lastOkAt ??
		(stored.reading?.ok ? stored.reading.checkedAt : undefined)
	);
}

function redactSecrets(text: string, secrets: string[]): string {
	let output = text;
	for (const secret of secrets) {
		if (secret.length >= 4 && output.includes(secret)) {
			output = output.split(secret).join("[redacted]");
		}
	}
	return output.slice(0, 240);
}

function sanitizeItems(
	rawItems: ReadingItem[],
	secrets: string[],
): ReadingItem[] {
	const clean: ReadingItem[] = [];
	for (const candidate of rawItems.slice(0, MAX_ITEMS)) {
		const parsed = readingItemSchema.safeParse(candidate);
		if (!parsed.success) continue;
		const item = parsed.data;
		const labels = item.labels
			? Object.fromEntries(
					Object.entries(item.labels)
						.slice(0, 12)
						.map(([key, value]) => [key, redactSecrets(value, secrets)]),
				)
			: undefined;
		clean.push({
			id: item.id,
			name: redactSecrets(item.name, secrets),
			kind: item.kind,
			status: redactSecrets(item.status, secrets),
			...(item.detail && { detail: redactSecrets(item.detail, secrets) }),
			...(item.progress !== undefined && {
				progress: Math.round(item.progress),
			}),
			...(labels && { labels }),
		});
	}
	return clean;
}

async function resolveReader(
	driver: Driver,
	deps?: ProviderRegistryDeps,
): Promise<ProviderReader> {
	if (infraDrivers.has(driver)) {
		if (deps?.readInfra) return deps.readInfra;
		const { readInfra } = await import("./infra.server");
		return readInfra;
	}
	if (deps?.readMedia) return deps.readMedia;
	const { readMedia } = await import("./media.server");
	return readMedia;
}

/** Server-only: open a provider's sealed credentials for one outbound call. */
export function decodeCredentials(
	id: string,
	credentialsEnc: string | undefined,
): StoredCredentials {
	if (!credentialsEnc) return {};
	if (!hasMasterKey()) {
		throw new ProviderError(
			409,
			"Configure ANCHARR_MASTER_KEY on the hub before reading saved credentials",
		);
	}
	try {
		const parsed: unknown = JSON.parse(
			openSecret(credentialsEnc, `provider:${id}`),
		);
		if (!parsed || typeof parsed !== "object") {
			throw new ProviderError(500, "Saved provider credentials are unreadable");
		}
		const record = parsed as Record<string, unknown>;
		return {
			...(typeof record.identity === "string" && { identity: record.identity }),
			...(typeof record.token === "string" && { token: record.token }),
		};
	} catch (error) {
		if (error instanceof ProviderError) throw error;
		throw new ProviderError(500, "Saved provider credentials are unreadable");
	}
}

function saveProvider(
	input: Extract<z.infer<typeof commandSchema>, { action: "save" }>,
): { provider: Provider; created: boolean } {
	const origin = validateProviderOrigin(input.driver, input.baseUrl);
	const result = db.transaction(
		(tx) => {
			const existing = input.id
				? tx
						.select()
						.from(providersTable)
						.where(eq(providersTable.id, input.id))
						.get()
				: undefined;
			if (input.id && !existing) {
				throw new ProviderError(404, "Provider not found");
			}
			const id = existing?.id ?? randomUUID();
			const priorConfig = existing
				? parseStoredConfig(existing.configJson)
				: {};
			const sameTarget =
				existing !== undefined &&
				existing.baseUrl === origin &&
				existing.driver === input.driver;

			const credentialOptional = optionalCredentialDrivers.has(input.driver);
			const needsIdentity = identityDrivers.has(input.driver);
			const hasNewCredential =
				input.token !== undefined || input.identity !== undefined;

			let credentialsEnc: string | undefined;
			if (input.driver === "caddy") {
				credentialsEnc = undefined;
			} else if (hasNewCredential) {
				if (!input.token || (needsIdentity && !input.identity)) {
					throw new ProviderError(400, "Provider credentials are required");
				}
				if (!hasMasterKey()) {
					throw new ProviderError(
						409,
						"Configure ANCHARR_MASTER_KEY on the hub before saving credentials",
					);
				}
				credentialsEnc = sealSecret(
					JSON.stringify({
						...(input.identity && { identity: input.identity }),
						token: input.token,
					}),
					`provider:${id}`,
				);
			} else if (sameTarget && priorConfig.credentialsEnc) {
				credentialsEnc = priorConfig.credentialsEnc;
			} else if (credentialOptional) {
				credentialsEnc = undefined;
			} else {
				throw new ProviderError(
					400,
					existing
						? "Re-enter credentials when changing the provider address"
						: "Provider credentials are required",
				);
			}

			// Never claim health before a real check succeeds against the saved target.
			// An admin's automatic-check choice survives edits only for the same target.
			const nextConfig: StoredProviderConfig = {
				...(credentialsEnc && { credentialsEnc }),
				...(sameTarget &&
					priorConfig.schedule && { schedule: priorConfig.schedule }),
			};
			const now = new Date();
			const values = {
				id,
				kind: driverKinds[input.driver],
				driver: input.driver,
				name: input.name,
				baseUrl: origin,
				enabled: true,
				configJson: JSON.stringify(nextConfig),
				updatedAt: now,
			};

			const saved = existing
				? tx
						.update(providersTable)
						.set(values)
						.where(eq(providersTable.id, id))
						.returning()
						.get()
				: tx
						.insert(providersTable)
						.values({ ...values, createdAt: now })
						.returning()
						.get();

			const provider = toPublicProvider(saved, nextConfig);
			if (!provider) {
				throw new ProviderError(500, "Could not serialize provider");
			}
			return { id, provider, created: !existing };
		},
		{ behavior: "immediate" },
	);

	auditAction("ui", "provider.save", "ok", result.id);
	return { provider: result.provider, created: result.created };
}

/** Server-only: guarded read-only poll. Scheduled polls require a live opt-in at start and commit. */
export async function pollProvider(
	id: string,
	deps?: ProviderRegistryDeps,
	trigger: "manual" | "scheduled" = "manual",
): Promise<{ provider: Provider; reading: Reading }> {
	if (activePolls.has(id)) {
		throw new ProviderError(409, CHECK_BUSY);
	}
	activePolls.add(id);
	try {
		const row = db
			.select()
			.from(providersTable)
			.where(eq(providersTable.id, id))
			.get();
		if (!row) throw new ProviderError(404, "Provider not found");
		// Disabled rows are never contacted, by Check or by a schedule.
		if (!row.enabled) throw new ProviderError(409, PROVIDER_DISABLED);

		const parsedDriver = driverSchema.safeParse(row.driver);
		if (!parsedDriver.success) {
			throw new ProviderError(500, "Unsupported provider driver");
		}
		const driver = parsedDriver.data;
		const origin = validateProviderOrigin(driver, row.baseUrl);
		const stored = parseStoredConfig(row.configJson);
		if (trigger === "scheduled" && !stored.schedule) {
			throw new ProviderError(409, SCHEDULE_OFF);
		}
		const credentials = decodeCredentials(id, stored.credentialsEnc);
		const secrets = [credentials.token, credentials.identity].filter(
			(value): value is string => Boolean(value),
		);
		const config: ProviderConfig = {
			driver,
			baseUrl: origin,
			...credentials,
		};

		const reader = await resolveReader(driver, deps);
		const request = createProviderRequest(origin, {
			fetchImpl: deps?.fetchImpl,
			allowedMethods: allowedMethodsForDriver(driver),
		});

		let reading: Reading;
		try {
			const rawItems = await reader(config, request);
			const items = sanitizeItems(rawItems, secrets);
			reading = {
				ok: true,
				checkedAt: new Date().toISOString(),
				detail:
					items.length === 1
						? "1 item reported."
						: `${items.length} items reported.`,
				items,
				trigger,
			};
		} catch (error) {
			const detail =
				error instanceof ProviderError
					? redactSecrets(error.message, secrets)
					: "Provider check failed";
			reading = {
				ok: false,
				checkedAt: new Date().toISOString(),
				detail,
				items: [],
				trigger,
			};
		}

		// Re-check row atomically so concurrent deletes or edits are never clobbered by a slow poll.
		const provider = db.transaction(
			(tx) => {
				const current = tx
					.select()
					.from(providersTable)
					.where(eq(providersTable.id, id))
					.get();
				if (!current) {
					throw new ProviderError(404, "Provider not found");
				}
				const currentConfig = parseStoredConfig(current.configJson);
				// A reading taken with an old endpoint or old credentials must never land.
				if (
					current.baseUrl !== origin ||
					current.driver !== driver ||
					currentConfig.credentialsEnc !== stored.credentialsEnc
				) {
					throw new ProviderError(409, CHECK_CHANGED);
				}
				if (!current.enabled) {
					throw new ProviderError(409, PROVIDER_DISABLED);
				}
				if (trigger === "scheduled" && !currentConfig.schedule) {
					throw new ProviderError(409, SCHEDULE_OFF);
				}
				const nextConfig: StoredProviderConfig = {
					...(currentConfig.credentialsEnc && {
						credentialsEnc: currentConfig.credentialsEnc,
					}),
					reading,
					...((reading.ok || lastOkAt(currentConfig)) && {
						lastOkAt: reading.ok ? reading.checkedAt : lastOkAt(currentConfig),
					}),
					...(currentConfig.schedule && { schedule: currentConfig.schedule }),
				};
				const updated = tx
					.update(providersTable)
					.set({
						configJson: JSON.stringify(nextConfig),
						updatedAt: new Date(),
					})
					.where(eq(providersTable.id, id))
					.returning()
					.get();
				const serialized = toPublicProvider(updated, nextConfig);
				if (!serialized) {
					throw new ProviderError(500, "Could not serialize provider");
				}
				return serialized;
			},
			{ behavior: "immediate" },
		);

		if (trigger === "scheduled") {
			auditSchedule("provider.poll", reading.ok ? "ok" : "error", id);
		} else {
			auditAction("ui", "provider.poll", reading.ok ? "ok" : "error", id);
		}
		for (const event of changedPushEvents(stored.reading, reading)) {
			void broadcastPushEvent(event, deps?.pushTransport).catch(
				() => undefined,
			);
		}
		return { provider, reading };
	} finally {
		activePolls.delete(id);
	}
}

/**
 * Scheduled work has no signed-in user: record it under an explicit system actor
 * with a null user ID, even if a timer somehow carries a request's async context.
 */
function auditSchedule(
	action: string,
	outcome: "ok" | "error",
	target: string,
): void {
	db.insert(auditLog)
		.values({
			actor: "provider-schedule",
			action,
			outcome,
			target,
			userId: null,
		})
		.run();
}

function writeConfig(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
	id: string,
	config: StoredProviderConfig,
) {
	return tx
		.update(providersTable)
		.set({ configJson: JSON.stringify(config) })
		.where(eq(providersTable.id, id))
		.returning()
		.get();
}

function setSchedule(
	id: string,
	intervalMinutes: ScheduleInterval | null,
	now = new Date(),
): Provider {
	const provider = db.transaction(
		(tx) => {
			const row = tx
				.select()
				.from(providersTable)
				.where(eq(providersTable.id, id))
				.get();
			if (!row) throw new ProviderError(404, "Provider not found");
			if (!row.enabled && intervalMinutes !== null) {
				throw new ProviderError(409, PROVIDER_DISABLED);
			}
			const { schedule: prior, ...rest } = parseStoredConfig(row.configJson);
			// Re-selecting the same interval keeps the existing slot instead of adding another.
			const schedule: ProviderSchedule | undefined =
				intervalMinutes === null
					? undefined
					: prior?.intervalMinutes === intervalMinutes
						? prior
						: {
								intervalMinutes,
								nextAt: new Date(
									now.getTime() + intervalMinutes * MINUTE_MS,
								).toISOString(),
								failures: 0,
							};
			const config: StoredProviderConfig = {
				...rest,
				...(schedule && { schedule }),
			};
			const serialized = toPublicProvider(writeConfig(tx, id, config), config);
			if (!serialized) {
				throw new ProviderError(500, "Could not serialize provider");
			}
			return serialized;
		},
		{ behavior: "immediate" },
	);
	auditAction("ui", "provider.schedule", "ok", id);
	return provider;
}

/**
 * Server-only: atomically claim up to `limit` due providers, pushing each claimed
 * slot one interval ahead so restarts or a second runner never fire it twice.
 */
export function claimDueProviders(now: Date, limit: number): string[] {
	return db.transaction(
		(tx) => {
			const due = tx
				.select()
				.from(providersTable)
				.all()
				.map((row) => ({ row, config: parseStoredConfig(row.configJson) }))
				.filter(
					(
						entry,
					): entry is typeof entry & {
						config: { schedule: ProviderSchedule };
					} =>
						entry.row.enabled &&
						entry.config.schedule !== undefined &&
						Date.parse(entry.config.schedule.nextAt) <= now.getTime(),
				)
				.sort((a, b) =>
					a.config.schedule.nextAt.localeCompare(b.config.schedule.nextAt),
				)
				.slice(0, Math.max(0, limit));
			for (const { row, config } of due) {
				writeConfig(tx, row.id, {
					...config,
					schedule: {
						...config.schedule,
						nextAt: new Date(
							now.getTime() + config.schedule.intervalMinutes * MINUTE_MS,
						).toISOString(),
					},
				});
			}
			return due.map(({ row }) => row.id);
		},
		{ behavior: "immediate" },
	);
}

/** Server-only: set the next slot after a scheduled check; no-op if the admin turned it off. */
export function recordScheduledResult(
	id: string,
	outcome: "ok" | "failed" | "skipped",
	now: Date,
): void {
	db.transaction(
		(tx) => {
			const row = tx
				.select()
				.from(providersTable)
				.where(eq(providersTable.id, id))
				.get();
			if (!row) return;
			const config = parseStoredConfig(row.configJson);
			if (!config.schedule) return;
			const { intervalMinutes } = config.schedule;
			const failures =
				outcome === "ok"
					? 0
					: outcome === "failed"
						? config.schedule.failures + 1
						: config.schedule.failures;
			// Exponential backoff on consecutive failures, capped at one day.
			const delay = Math.min(
				intervalMinutes * 2 ** Math.min(failures, 10),
				Math.max(intervalMinutes, MAX_BACKOFF_MINUTES),
			);
			writeConfig(tx, id, {
				...config,
				schedule: {
					intervalMinutes,
					failures,
					nextAt: new Date(now.getTime() + delay * MINUTE_MS).toISOString(),
				},
			});
		},
		{ behavior: "immediate" },
	);
}

function deleteProvider(id: string): Response {
	const deleted = db
		.delete(providersTable)
		.where(eq(providersTable.id, id))
		.returning({ id: providersTable.id })
		.get();
	if (!deleted) return json({ error: "Provider not found" }, 404);
	auditAction("ui", "provider.delete", "ok", id);
	return json({ ok: true, id });
}

/** Authenticated provider registry API: member-readable snapshots, admin-only mutations and checks. */
export async function handleProvidersRequest(
	request: Request,
	deps?: ProviderRegistryDeps,
): Promise<Response> {
	const method = request.method.toUpperCase();
	if (method !== "GET" && method !== "POST") {
		return json({ error: "Method not allowed" }, 405);
	}
	// Machine credentials (API keys or bearer tokens) must never enter provider APIs.
	if (
		request.headers.has("x-api-key") ||
		request.headers.has("authorization")
	) {
		return json({ error: "User session required" }, 401);
	}
	if (method === "POST") {
		const site = request.headers.get("sec-fetch-site");
		if (site !== null && site !== "same-origin") {
			return json({ error: "Cross-origin request rejected" }, 403);
		}
	}

	const viewer = await authorize(
		request,
		method === "GET" ? "member" : "admin",
	);
	if (viewer instanceof Response) return viewer;
	return runAsSignedInUser(viewer, () =>
		respond(request, method, viewer, deps),
	);
}

async function respond(
	request: Request,
	method: string,
	viewer: AuthSession,
	deps?: ProviderRegistryDeps,
): Promise<Response> {
	try {
		if (method === "GET") {
			const admin = isAdmin(viewer.user);
			return json({
				providers: listPublicProviders(),
				canSave: hasMasterKey() && admin,
				// The configured secure sign-in origin, for admins only.
				...(admin && { signInOrigin: authOrigin }),
			});
		}

		const parsed = commandSchema.safeParse(await readJson(request, 32 * 1024));
		if (!parsed.success) {
			return json({ error: "Invalid provider request" }, 400);
		}
		const command = parsed.data;
		if (command.action === "save") {
			const { provider, created } = saveProvider(command);
			return json({ provider }, created ? 201 : 200);
		}
		if (command.action === "poll") {
			return json(await pollProvider(command.id, deps));
		}
		if (command.action === "schedule") {
			return json({
				provider: setSchedule(command.id, command.intervalMinutes),
			});
		}
		return deleteProvider(command.id);
	} catch (error) {
		if (error instanceof Response) return error;
		if (error instanceof ProviderError) {
			return json({ error: error.message }, error.status);
		}
		return json({ error: "Provider registry unavailable" }, 500);
	}
}

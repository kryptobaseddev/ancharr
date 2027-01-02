import { createHash, randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db, organizationIds, runInOrganization } from "#/db";
import { auditLog, providers as providersTable } from "#/db/schema";
import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { type AuthSession, authOrigin } from "#/lib/better-auth.server";
import { forgetTold, noteTold } from "#/lib/curator/store.server";
import {
	approvedRanges,
	connectionRefusal,
	contactExceptions,
	effectStops,
	liftException,
	neverContact,
	type RangeEffect,
	rangeEffect,
	withdrawRange,
} from "#/lib/discovery/approved-scope.server";
import { joinObservations, type KnownDevice } from "#/lib/discovery/identity";
import { ScopeError } from "#/lib/discovery/scope";
import { untrusted } from "#/lib/discovery/text";
import { readJson } from "#/lib/json.server";
import {
	isKbSyncedDriver,
	retireProviderReadingsFromKb,
	syncProviderReadingToKb,
} from "#/lib/kb/akb/provider-sync.server";
import { canManageHub } from "#/lib/organization.server";
import { proveOwner } from "#/lib/owner-proof.server";
import {
	broadcastPushEvent,
	type PushEvent,
	type PushTransport,
} from "#/lib/push.server";
import {
	hasMasterKey,
	openSecret,
	sealSecret,
	secretDigest,
} from "#/lib/secrets.server";
import { dockerRestartCredentialsConflict } from "./docker-token.server";
import {
	namedOrigin,
	type OriginPin,
	plainOrigin,
	samePin,
} from "./named-origin";
import { normalizeStoredNasReading } from "./nas.server";
import {
	CERTIFICATE_CHANGED,
	connectionOrigin,
	connectionRequest,
	type Reach,
	transportFor,
} from "./pinned-fetch.server";
import {
	type ProviderConfig,
	ProviderError,
	type ProviderReader,
	type ProviderRequest,
} from "./provider-fetch.server";
import {
	type BackupReading,
	certificateProblems,
	type Driver,
	defaultBackoffMinutes,
	defaultIntervals,
	drivers,
	folderLabel,
	homeRoomsMissingId,
	maxSeenDevices,
	type Provider,
	type ProviderSchedule,
	type Reading,
	type ReadingItem,
	requesterLabel,
	type ScheduleInterval,
	type SeenDevice,
	scheduleIntervals,
	type Vitals,
} from "./providers";
import type { ProviderKind } from "./types";
import { upstreamsOf, whereItLeads } from "./upstreams.server";

const noStore = { "Cache-Control": "no-store" };
const MAX_ITEMS = 200;
// Shared by every loaded copy: the scheduler and the routes run in different ones.
const pollsKey = Symbol.for("ancharr.activePolls");
const pollsHolder = globalThis as { [pollsKey]?: Set<string> };
pollsHolder[pollsKey] ??= new Set();
const activePolls = pollsHolder[pollsKey];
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
	"adguard",
	"npm",
	"caddy",
	"traefik",
	"docker",
	"tailscale",
	"synology",
	"ugreen",
	"beszel",
	"unifi",
	"opnsense",
]);

const optionalCredentialDrivers = new Set<Driver>([
	"caddy",
	"traefik",
	"docker",
	"synology",
	"ugreen",
]);
const identityDrivers = new Set<Driver>([
	"npm",
	"nzbget",
	"adguard",
	"traefik",
	"beszel",
	"opnsense",
]);

const driverKinds: Record<Driver, ProviderKind> = {
	technitium: "dns",
	pihole: "dns",
	adguard: "dns",
	npm: "proxy",
	caddy: "proxy",
	traefik: "proxy",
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
	jellyfin: "media",
	"home-assistant": "smarthome",
	sabnzbd: "downloader",
	nzbget: "downloader",
	qbittorrent: "downloader",
	synology: "nas",
	ugreen: "nas",
	beszel: "monitoring",
	unifi: "router",
	opnsense: "router",
};

const driverSchema = z.enum(drivers);
const intervalSchema = z.literal(scheduleIntervals);
const scheduleSchema = z.object({
	intervalMinutes: intervalSchema,
	nextAt: z.iso.datetime(),
	failures: z.number().int().min(0).max(1000),
});
const pinSchema = z.object({
	address: z.ipv4(),
	tlsKeySha256: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
	trusted: z.literal(true).optional(),
	invalid: z.enum(certificateProblems).optional(),
	expiresAt: z.iso.datetime().optional(),
	renewed: z.literal(true).optional(),
	exact: z.literal(true).optional(),
	upstreams: z.array(z.ipv4()).optional(),
	pinnedAt: z.iso.datetime(),
});
const MINUTE_MS = 60_000;
const MAX_BACKOFF_MINUTES = 1440;

/** The longest a connection waits for its next check, however often it failed. */
function longestWait(driver: string, intervalMinutes: number): number {
	const known = driverSchema.safeParse(driver).data;
	return Math.max(
		intervalMinutes,
		known && defaultIntervals[known]
			? defaultBackoffMinutes
			: MAX_BACKOFF_MINUTES,
	);
}

/** Scheduled-check outcomes that are not provider failures (no backoff). */
export const CHECK_BUSY = "Check already in progress";
export const CHECK_CHANGED = "Provider changed during check; run Check again";
export const SCHEDULE_OFF = "Automatic checks are off for this provider";
export const PROVIDER_DISABLED = "Provider is disabled";

const commandSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.enum(["withdraw-range", "never-contact", "lift-exception"]),
		cidr: z.string().max(18),
	}),
	z.strictObject({
		action: z.literal("range-effect"),
		cidr: z.string().max(18),
		change: z.enum(["withdraw", "never-contact"]),
	}),
	z.strictObject({
		action: z.literal("save"),
		id: z.string().trim().min(1).max(128).optional(),
		driver: driverSchema,
		name: z.string().trim().min(1).max(80),
		baseUrl: z.string().trim().min(1).max(256),
		identity: z.string().trim().min(1).max(256).optional(),
		token: z.string().min(1).max(4096).optional(),
		homeStates: z.boolean().optional(),
		homeRooms: z.boolean().optional(),
		homeNetwork: z.boolean().optional(),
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
		"library",
		"activity",
	]),
	status: z.string().trim().min(1).max(80),
	detail: z.string().trim().max(240).optional(),
	progress: z.number().min(0).max(100).optional(),
	labels: z.record(z.string().max(40), z.string().max(120)).optional(),
});

const vitalsSchema = z.object({
	cpu: z.number().min(0).max(100).optional(),
	memory: z.number().min(0).max(100).optional(),
	temperature: z.number().min(-40).max(150).optional(),
});

const backupsSchema = z
	.array(
		z.object({
			name: z.string().trim().min(1).max(120),
			// An odd date is not known; it does not take the other backups with it.
			lastSuccessAt: z.iso.datetime().nullable().catch(null),
			lastAttemptAt: z.iso.datetime().nullable().catch(null),
		}),
	)
	.max(MAX_ITEMS);

const readingSchema = z.object({
	ok: z.boolean(),
	checkedAt: z.iso.datetime(),
	detail: z.string().max(240),
	items: z.array(readingItemSchema).max(MAX_ITEMS),
	backups: backupsSchema.optional().catch(undefined),
	vitals: vitalsSchema.optional().catch(undefined),
	certificate: z
		.object({
			expiresAt: z.iso.datetime(),
			renewed: z.literal(true).optional(),
			invalid: z.enum(certificateProblems).optional(),
		})
		.optional(),
	trigger: z.enum(["manual", "scheduled"]).optional(),
});

const seenDeviceSchema = z.object({
	mac: z
		.string()
		.regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/)
		.optional(),
	addresses: z
		.array(
			z.object({
				ip: z.union([z.ipv4(), z.ipv6()]),
				name: z.string().trim().max(160).optional(),
				at: z.iso.datetime().optional(),
				leased: z.literal(true).optional(),
			}),
		)
		.min(1)
		.max(8),
	maker: z.string().trim().max(120).optional(),
});
const seenDevicesSchema = z.array(seenDeviceSchema).max(maxSeenDevices);

interface StoredProviderConfig {
	credentialsEnc?: string;
	reading?: Reading;
	/**
	 * The devices the server knew at its last good reading. Beside it and never in a public provider, so
	 * a phone that comes home changes no status and no page carries the household's MAC addresses.
	 */
	devices?: SeenDevice[];
	lastOkAt?: string;
	/** Kept only while checks fail: what the last one that worked said, and when. */
	lastGood?: Reading;
	schedule?: ProviderSchedule;
	/** Home Assistant only: the administrator's choice to save room/entity states. */
	homeStates?: boolean;
	/** Home Assistant only: the token is an administrator's, so rooms are read. */
	homeRooms?: boolean;
	/** Home Assistant only: its administrator's token may also list the devices its routers know. */
	homeNetwork?: boolean;
	/** The one address, and for HTTPS the certificate key, this connection may use. */
	pin?: OriginPin;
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
	reach?: Reach;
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

/** Server-only: what the last check that worked said, while the ones after it fail. */
export function lastGoodReading({
	id,
	driver,
}: Pick<Provider, "id" | "driver">): Reading | undefined {
	const row = db
		.select({ configJson: providersTable.configJson })
		.from(providersTable)
		.where(eq(providersTable.id, id))
		.get();
	const reading = row && parseStoredConfig(row.configJson).lastGood;
	return reading && publicReading(driver, reading);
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
		const devicesParsed = seenDevicesSchema.safeParse(record.devices);
		const scheduleParsed = scheduleSchema.safeParse(record.schedule);
		const lastOkParsed = z.iso.datetime().safeParse(record.lastOkAt);
		const lastGoodParsed = readingSchema.safeParse(record.lastGood);
		const homeStates = z.boolean().safeParse(record.homeStates);
		const homeRooms = z.boolean().safeParse(record.homeRooms);
		const homeNetwork = z.boolean().safeParse(record.homeNetwork);
		// A damaged pin is dropped, and a name without a pin is refused.
		const pinParsed = pinSchema.safeParse(record.pin);
		return {
			...(credentialsEnc && { credentialsEnc }),
			...(readingParsed.success && { reading: readingParsed.data }),
			...(devicesParsed.success && { devices: devicesParsed.data }),
			...(lastOkParsed.success && { lastOkAt: lastOkParsed.data }),
			...(lastGoodParsed.success && { lastGood: lastGoodParsed.data }),
			...(scheduleParsed.success && { schedule: scheduleParsed.data }),
			...(homeStates.success && { homeStates: homeStates.data }),
			...(homeRooms.success && { homeRooms: homeRooms.data }),
			...(homeNetwork.success && { homeNetwork: homeNetwork.data }),
			...(pinParsed.success && { pin: pinParsed.data }),
		};
	} catch {
		return {};
	}
}

const privateHomeItem = (id: string) =>
	/^home-assistant:(?:entity:)?(?:person|device_tracker|presence)(?:\.|$)/.test(
		id,
	);

/** Members, routines, AI and agent keys all read this: never who asked for a title, where it goes or who is home. */
function publicReading(driver: Driver, reading: Reading): Reading {
	const normalized = normalizeStoredNasReading(driver, reading);
	const shown =
		driver === "home-assistant"
			? {
					...normalized,
					items: normalized.items.filter((item) => !privateHomeItem(item.id)),
				}
			: normalized;
	if (driver !== "overseerr") return shown;
	return {
		...shown,
		items: shown.items.map(({ labels, ...item }) => {
			const { [requesterLabel]: _, [folderLabel]: __, ...rest } = labels ?? {};
			return Object.keys(rest).length ? { ...item, labels: rest } : item;
		}),
	};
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
		...(stored.pin && { address: stored.pin.address }),
		updatedAt: (row.updatedAt ?? new Date(0)).toISOString(),
		...(driver.data === "home-assistant" && {
			homeStates: stored.homeStates === true,
			homeRooms: stored.homeRooms === true,
			homeNetwork: stored.homeNetwork === true,
		}),
		...(stored.reading && {
			// Older saved Synology v1 disk rows are rewritten to the current shape for every consumer.
			reading: publicReading(driver.data, stored.reading),
		}),
		...(lastOkAt(stored) && { lastOkAt: lastOkAt(stored) }),
		...(stored.schedule && { schedule: stored.schedule }),
	};
}

/** A server remembers a device for months. After this long without a sign, its address may be another's. */
const deviceHeardMs = 24 * 60 * 60_000;
export const isHeardLongAgo = (at: string, now = new Date()): boolean =>
	now.getTime() - Date.parse(at) > deviceHeardMs;

/**
 * One record per device from every connected server that knows devices, as of now. It holds MAC
 * addresses: for signed-in people who may see the inventory and for Ancharr's own rules, never for
 * a prompt.
 */
export function knownDevices(now = new Date()): KnownDevice[] {
	const old = (at: string) => isHeardLongAgo(at, now);
	return joinObservations(
		db
			.select()
			.from(providersTable)
			.all()
			.flatMap((row) => {
				const stored = parseStoredConfig(row.configJson);
				const readAt = lastOkAt(stored);
				if (!row.enabled || !readAt || old(readAt)) return [];
				return (stored.devices ?? []).flatMap(({ addresses, ...device }) =>
					addresses.flatMap(({ at: said, ...address }) => {
						const at = said && said > readAt ? readAt : (said ?? null);
						// A lease can be months old and still hold: the server lists it.
						return at && !address.leased && old(at)
							? []
							: [{ ...device, ...address, source: row.name, at }];
					}),
				);
			}),
	);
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
	driver: Driver,
): ReadingItem[] {
	const clean: ReadingItem[] = [];
	for (const candidate of rawItems.slice(0, MAX_ITEMS)) {
		if (driver === "home-assistant" && privateHomeItem(candidate.id)) continue;
		// A long explanation is shortened. Dropping it would hide the warning it explains.
		const detail = redactSecrets(candidate.detail ?? "", secrets);
		const parsed = readingItemSchema.safeParse({
			...candidate,
			name: redactSecrets(candidate.name, secrets).trim().slice(0, 160),
			detail: detail || undefined,
		});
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

function sanitizeDevices(raw: SeenDevice[], secrets: string[]): SeenDevice[] {
	return raw.slice(0, maxSeenDevices).flatMap((candidate) => {
		const parsed = seenDeviceSchema.safeParse(candidate);
		if (!parsed.success) return [];
		const clean = (text = "", max: number) =>
			redactSecrets(untrusted(text, max).text, secrets);
		const { mac, ...device } = parsed.data;
		const maker = clean(device.maker, 120);
		return [
			{
				...(mac && { mac }),
				addresses: device.addresses.map(({ name: raw, ...address }) => {
					const name = clean(raw, 160);
					return { ...address, ...(name && { name }) };
				}),
				...(maker && { maker }),
			},
		];
	});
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

/**
 * What a credential is sealed to. With a pin that includes the origin, address and key, so it
 * opens for nothing else even if the stored row is changed. Without one it is the record alone,
 * as it always was.
 */
function sealedFor(id: string, origin: string, pin?: OriginPin): string {
	return pin
		? `provider:${id}:${JSON.stringify([origin, pin.address, pin.tlsKeySha256 ?? null])}`
		: `provider:${id}`;
}

/**
 * Server-only: open a provider's sealed credentials for one outbound call. Pinned connections
 * open only through openSavedConnection and pollProvider, which pass their own purpose.
 */
export function decodeCredentials(
	id: string,
	credentialsEnc: string | undefined,
	purpose = `provider:${id}`,
): StoredCredentials {
	if (!credentialsEnc) return {};
	if (!hasMasterKey()) {
		throw new ProviderError(
			409,
			"Configure ANCHARR_MASTER_KEY on the hub before reading saved credentials",
		);
	}
	try {
		const parsed: unknown = JSON.parse(openSecret(credentialsEnc, purpose));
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

const CADDY_ROUTE_TOKEN_CONFLICT =
	"ANCHARR_CADDY_ROUTE_TOKEN must differ from every token or identity saved for Docker or plaintext providers";

export function caddyRouteCredentialsConflict(credentials: {
	token?: string;
	identity?: string;
}): string | null {
	const configured = process.env.ANCHARR_CADDY_ROUTE_TOKEN?.trim().replace(
		/=+$/,
		"",
	);
	if (!configured) return null;
	return [credentials.token, credentials.identity].some((value) =>
		value?.includes(configured),
	)
		? CADDY_ROUTE_TOKEN_CONFLICT
		: null;
}

const TAILSCALE_TAG_TOKEN_CONFLICT =
	"ANCHARR_TAILSCALE_TAG_TOKEN must differ from every saved provider token or identity";

export function tailscaleTagCredentialsConflict(
	credentials: {
		token?: string;
		identity?: string;
	},
	tagToken = process.env.ANCHARR_TAILSCALE_TAG_TOKEN,
): string | null {
	const configured = tagToken?.trim().replace(/=+$/, "");
	if (!configured) return null;
	return [credentials.token, credentials.identity].some((value) =>
		value?.includes(configured),
	)
		? TAILSCALE_TAG_TOKEN_CONFLICT
		: null;
}

function providerCredentialsConflict(
	driver: Driver,
	origin: string,
	credentials: {
		token?: string;
		identity?: string;
	},
): string | null {
	return (
		(driver === "docker" || origin.startsWith("http://")
			? (dockerRestartCredentialsConflict(credentials) ??
				caddyRouteCredentialsConflict(credentials))
			: null) ?? tailscaleTagCredentialsConflict(credentials)
	);
}

/** Refuse restart key reuse by saved Docker or plaintext providers. */
export function savedDockerRestartCredentialConflict(
	restartToken = process.env.ANCHARR_DOCKER_RESTART_TOKEN,
): string | null {
	if (!restartToken?.trim()) return null;
	for (const row of db.select().from(providersTable).all()) {
		const driver = driverSchema.safeParse(row.driver);
		if (!driver.success) continue;
		const stored = parseStoredConfig(row.configJson);
		if (!stored.credentialsEnc) continue;
		const origin = connectionOrigin(driver.data, row.baseUrl, stored.pin);
		if (driver.data !== "docker" && !origin.startsWith("http://")) continue;
		const conflict = dockerRestartCredentialsConflict(
			decodeCredentials(
				row.id,
				stored.credentialsEnc,
				sealedFor(row.id, origin, stored.pin),
			),
			restartToken,
		);
		if (conflict) return conflict;
	}
	return null;
}

/** Whether a key saved for Docker or a plaintext connection equals or carries this server-set key. */
export function savedCredentialCarries(key: string): boolean {
	return savedDockerRestartCredentialConflict(key) !== null;
}

/**
 * Refuse Tailscale write key reuse by any saved provider connection of any organization, regardless
 * of driver or scheme: the key is the whole hub's, so each organization's connections count.
 */
export function savedTailscaleTagCredentialConflict(
	tagToken = process.env.ANCHARR_TAILSCALE_TAG_TOKEN,
): string | null {
	if (!tagToken?.trim()) return null;
	for (const id of organizationIds()) {
		const conflict = runInOrganization(id, () => tagConflictHere(tagToken));
		if (conflict) return conflict;
	}
	return null;
}

/** The same for the connections of the current organization. */
function tagConflictHere(tagToken: string): string | null {
	for (const row of db.select().from(providersTable).all()) {
		const rawConfig = row.configJson.trim();
		let parsedRaw: unknown;
		try {
			parsedRaw = rawConfig ? JSON.parse(rawConfig) : {};
		} catch {
			throw new ProviderError(500, "Saved provider credentials are unreadable");
		}
		if (
			!parsedRaw ||
			typeof parsedRaw !== "object" ||
			Array.isArray(parsedRaw)
		) {
			throw new ProviderError(500, "Saved provider credentials are unreadable");
		}
		const record = parsedRaw as Record<string, unknown>;
		if (
			record.credentialsEnc !== undefined &&
			typeof record.credentialsEnc !== "string"
		) {
			throw new ProviderError(500, "Saved provider credentials are unreadable");
		}
		const stored = parseStoredConfig(row.configJson);
		if (!stored.credentialsEnc) continue;
		const driver = driverSchema.safeParse(row.driver);
		if (!driver.success) {
			throw new ProviderError(500, "Saved provider credentials are unreadable");
		}
		const origin = connectionOrigin(driver.data, row.baseUrl, stored.pin);
		const conflict = tailscaleTagCredentialsConflict(
			decodeCredentials(
				row.id,
				stored.credentialsEnc,
				sealedFor(row.id, origin, stored.pin),
			),
			tagToken,
		);
		if (conflict) return conflict;
	}
	return null;
}

/**
 * The origin a save would store. A name is accepted only for the connection already saved under
 * it, whose pin a scan recorded; everything else needs a private address.
 */
export function savedOrigin(input: {
	id?: string;
	driver: Driver;
	baseUrl: string;
}): string {
	const existing = input.id
		? db
				.select()
				.from(providersTable)
				.where(eq(providersTable.id, input.id))
				.get()
		: undefined;
	const pin =
		existing?.driver === input.driver &&
		existing.baseUrl === plainOrigin(input.baseUrl)
			? parseStoredConfig(existing.configJson).pin
			: undefined;
	return connectionOrigin(input.driver, input.baseUrl, pin);
}

/** What a scan bound this connection to, for putting the connection back as it was. */
export function connectionPin(id: string): OriginPin | undefined {
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, id))
		.get();
	return row && parseStoredConfig(row.configJson).pin;
}

/** What the owner must type before a connection to this target can be saved. */
export function connectionKey(input: {
	id?: string;
	driver: Driver;
	baseUrl: string;
}): {
	key: "none" | "optional" | "required";
	identity: boolean;
	/** Saving without a new key would drop the saved one. */
	loses: boolean;
} {
	const identity = identityDrivers.has(input.driver);
	const existing = input.id
		? db
				.select()
				.from(providersTable)
				.where(eq(providersTable.id, input.id))
				.get()
		: undefined;
	const sealed =
		existing && parseStoredConfig(existing.configJson).credentialsEnc;
	const kept =
		sealed !== undefined &&
		existing?.driver === input.driver &&
		existing.baseUrl === plainOrigin(input.baseUrl);
	const loses = sealed !== undefined && !kept;
	if (input.driver === "caddy") return { key: "none", identity, loses };
	return {
		key:
			kept || optionalCredentialDrivers.has(input.driver)
				? "optional"
				: "required",
		identity,
		loses,
	};
}

export type ProviderSaveInput = Extract<
	z.infer<typeof commandSchema>,
	{ action: "save" }
>;

/**
 * Server-only save. The setup agent passes its own actor; credentials arrive already resolved.
 * pin comes only from connectionTarget, never from a request: without one a name is refused.
 */
export function saveProvider(
	input: ProviderSaveInput,
	actor: "ui" | "hub-ai" = "ui",
	pin?: OriginPin,
): { provider: Provider; created: boolean } {
	const result = db.transaction(
		(tx) => {
			rememberUpstreams(tx);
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
			// Renaming or re-keying a pinned connection keeps the pin of that exact origin.
			const kept =
				existing?.driver === input.driver &&
				existing.baseUrl === plainOrigin(input.baseUrl)
					? priorConfig.pin
					: undefined;
			// The same address and key keep what is known about them, a proven certificate included.
			const target =
				kept && samePin(kept, pin ?? kept)
					? kept
					: // Another certificate at the same address: its proxy still leads where it led.
						pin && kept?.upstreams && kept.address === pin.address
						? { ...pin, upstreams: kept.upstreams }
						: pin;
			const origin = approvedOrigin(input.driver, input.baseUrl, target);
			const sameTarget =
				existing !== undefined &&
				existing.baseUrl === origin &&
				existing.driver === input.driver &&
				samePin(priorConfig.pin, target);

			const credentialOptional = optionalCredentialDrivers.has(input.driver);
			const needsIdentity = identityDrivers.has(input.driver);
			const hasNewCredential =
				input.token !== undefined || input.identity !== undefined;
			// Only the owner moves a pinned connection to another address or certificate.
			if (kept && target !== kept && actor !== "ui" && !hasNewCredential)
				throw new ProviderError(409, CERTIFICATE_CHANGED);

			let credentialsEnc: string | undefined;
			if (input.driver === "caddy") {
				if (hasNewCredential) {
					const conflict = tailscaleTagCredentialsConflict({
						token: input.token,
						identity: input.identity,
					});
					if (conflict) throw new ProviderError(409, conflict);
				}
				credentialsEnc = undefined;
			} else if (hasNewCredential) {
				if (!input.token || (needsIdentity && !input.identity)) {
					throw new ProviderError(400, "Provider credentials are required");
				}
				const conflict = providerCredentialsConflict(input.driver, origin, {
					token: input.token,
					identity: input.identity,
				});
				if (conflict) throw new ProviderError(409, conflict);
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
					sealedFor(id, origin, target),
				);
			} else if (sameTarget && priorConfig.credentialsEnc) {
				const checkPrivileged =
					((input.driver === "docker" || origin.startsWith("http://")) &&
						Boolean(
							process.env.ANCHARR_DOCKER_RESTART_TOKEN?.trim() ||
								process.env.ANCHARR_CADDY_ROUTE_TOKEN?.trim(),
						)) ||
					Boolean(process.env.ANCHARR_TAILSCALE_TAG_TOKEN?.trim());
				if (checkPrivileged) {
					const existingCredentials = decodeCredentials(
						id,
						priorConfig.credentialsEnc,
						sealedFor(id, origin, target),
					);
					const conflict = providerCredentialsConflict(
						input.driver,
						origin,
						existingCredentials,
					);
					if (conflict) throw new ProviderError(409, conflict);
				}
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
			// An admin's automatic-check choice survives edits only for the same target, except where
			// a new connection is checked by default: there it stays on, or off, at another target too.
			const now = new Date();
			const byDefault = defaultIntervals[input.driver];
			const interval = existing
				? priorConfig.schedule?.intervalMinutes
				: byDefault;
			const schedule = sameTarget
				? priorConfig.schedule
				: byDefault && interval && firstSchedule(interval, now);
			const nextConfig: StoredProviderConfig = {
				...(credentialsEnc && { credentialsEnc }),
				...(target && { pin: target }),
				...(schedule && { schedule }),
				...(input.driver === "home-assistant" && {
					homeStates: input.homeStates ?? priorConfig.homeStates ?? false,
					homeRooms: input.homeRooms ?? priorConfig.homeRooms ?? false,
					homeNetwork: input.homeNetwork ?? priorConfig.homeNetwork ?? false,
				}),
			};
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
			const retireReadings =
				existing !== undefined &&
				(isKbSyncedDriver(existing.driver) || isKbSyncedDriver(input.driver));
			return { id, provider, created: !existing, retireReadings };
		},
		{ behavior: "immediate" },
	);

	auditAction(actor, "provider.save", "ok", result.id);
	if (result.retireReadings) reconcileProviderReadings(result.id, actor);
	return { provider: result.provider, created: result.created };
}

/**
 * What the owner can change on a connection: driver, origin, address, the certificate it was
 * confirmed with, name, credential (as a keyed digest), on or off, and its automatic checks. The
 * certificate counts by when it was confirmed, not by its key: a renewal Ancharr records itself
 * keeps that time, and confirming another certificate sets a new one. Null when it is gone.
 */
export function connectionPrint(id: string): string | null {
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, id))
		.get();
	if (!row) return null;
	const { pin, credentialsEnc, schedule } = parseStoredConfig(row.configJson);
	let credential = "none";
	if (credentialsEnc)
		try {
			const { identity, token } = decodeCredentials(
				id,
				credentialsEnc,
				sealedFor(id, row.baseUrl, pin),
			);
			credential = secretDigest(
				JSON.stringify([identity ?? null, token ?? null]),
				`connection-print:${id}`,
			);
		} catch {
			credential = "unreadable";
		}
	return createHash("sha256")
		.update(
			JSON.stringify([
				row.driver,
				row.baseUrl,
				pin?.address ?? null,
				pin?.pinnedAt ?? null,
				row.name,
				credential,
				Boolean(row.enabled),
				schedule?.intervalMinutes ?? null,
			]),
		)
		.digest("hex");
}

/** Where a proxy passes a connection saved by name on to, as far as that is known. */
const passedOnTo = (origin: string, pin?: OriginPin): string[] =>
	(pin && upstreamsOf(origin, pin, listPublicProviders())) ?? [];

/**
 * Keep with every connection saved by name where its proxy passes it on to. Called before a
 * reading is replaced or a connection goes, so what the owner ruled out stays stopped after it.
 */
function rememberUpstreams(
	tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
): void {
	const connections = listPublicProviders();
	for (const row of tx.select().from(providersTable).all()) {
		const config = parseStoredConfig(row.configJson);
		if (!config.pin || !namedOrigin(row.baseUrl)) continue;
		const upstreams = upstreamsOf(row.baseUrl, config.pin, connections);
		if (upstreams && upstreams.join() !== config.pin.upstreams?.join())
			writeConfig(tx, row.id, { ...config, pin: { ...config.pin, upstreams } });
	}
}

/** The origin a connection may use now: a pinned address is approved, and none is excepted. */
function approvedOrigin(
	driver: Driver,
	baseUrl: string,
	pin?: OriginPin,
): string {
	const origin = connectionOrigin(driver, baseUrl, pin);
	const refusal = connectionRefusal(
		origin,
		pin?.address,
		passedOnTo(origin, pin),
	);
	if (refusal) throw new ProviderError(409, refusal);
	return origin;
}

/**
 * Record a pin the certificate rule updated, before the request that showed it is sent, and
 * seal the credential to its new key. Fails when the connection was edited meanwhile, so
 * nothing goes out on an outdated pin. Returns the sealed credential as it is stored now.
 */
function rememberPin(
	id: string,
	next: OriginPin,
	used: OriginPin,
): string | undefined {
	return db.transaction(
		(tx) => {
			const row = tx
				.select()
				.from(providersTable)
				.where(eq(providersTable.id, id))
				.get();
			const config = parseStoredConfig(row?.configJson ?? "");
			// Another request may have recorded the same renewal first.
			if (
				config.pin?.trusted &&
				!config.pin.exact &&
				samePin(config.pin, next) &&
				config.pin.expiresAt === next.expiresAt &&
				config.pin.invalid === next.invalid
			)
				return config.credentialsEnc;
			if (!row || !config.pin || !samePin(config.pin, used))
				throw new ProviderError(409, CHECK_CHANGED);
			let { credentialsEnc } = config;
			if (credentialsEnc && !samePin(used, next))
				credentialsEnc = sealSecret(
					openSecret(credentialsEnc, sealedFor(id, row.baseUrl, used)),
					sealedFor(id, row.baseUrl, next),
				);
			// Its proxy may have been read since this request took the pin.
			const { upstreams } = config.pin;
			writeConfig(tx, id, {
				...config,
				credentialsEnc,
				pin: { ...next, ...(upstreams && { upstreams }) },
			});
			return credentialsEnc;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Server-only: a GET-only request bound to a saved connection, with its opened credentials.
 * Use it instead of fetching baseUrl, which would look a name up again and skip the
 * certificate check.
 */
export function openSavedConnection(
	id: string,
	deps?: Pick<ProviderRegistryDeps, "fetchImpl" | "reach">,
): {
	request: ProviderRequest;
	credentials: StoredCredentials;
	/** For adapters that build their own requests: bound to this connection's pin, if it has one. */
	fetchImpl: typeof fetch | undefined;
} {
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, id))
		.get();
	const driver = driverSchema.safeParse(row?.driver);
	if (!row || !driver.success)
		throw new ProviderError(404, "Provider not found");
	if (!row.enabled) throw new ProviderError(409, PROVIDER_DISABLED);
	const { pin, credentialsEnc } = parseStoredConfig(row.configJson);
	const origin = approvedOrigin(driver.data, row.baseUrl, pin);
	const credentials = decodeCredentials(
		id,
		credentialsEnc,
		sealedFor(id, origin, pin),
	);
	const conflict = providerCredentialsConflict(
		driver.data,
		origin,
		credentials,
	);
	if (conflict) throw new ProviderError(409, conflict);
	const fetchImpl = transportFor(origin, pin, {
		...deps,
		remember: (next, used) => rememberPin(id, next, used),
	});
	return {
		fetchImpl,
		credentials,
		request: connectionRequest(driver.data, origin, pin, {
			fetchImpl,
			allowedMethods: ["GET"],
		}),
	};
}

/** Server-only: guarded read-only poll. Scheduled polls require a live schedule at start and commit. */
export async function pollProvider(
	id: string,
	deps?: ProviderRegistryDeps,
	trigger: "manual" | "scheduled" = "manual",
	/** Who asked for a manual check: the owner ("ui") or the setup agent ("hub-ai"). */
	actor: "ui" | "hub-ai" = "ui",
): Promise<{
	provider: Provider;
	reading: Reading;
	/** The app answered and refused the saved sign-in, so another key can help. */
	signInRefused?: true;
}> {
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
		const stored = parseStoredConfig(row.configJson);
		const origin = connectionOrigin(driver, row.baseUrl, stored.pin);
		if (trigger === "scheduled" && !stored.schedule) {
			throw new ProviderError(409, SCHEDULE_OFF);
		}
		// A refusal becomes the reading, so the owner sees why the connection stopped.
		const refusal = connectionRefusal(
			origin,
			stored.pin?.address,
			passedOnTo(origin, stored.pin),
		);
		const credentials = refusal
			? {}
			: decodeCredentials(
					id,
					stored.credentialsEnc,
					sealedFor(id, origin, stored.pin),
				);
		const credentialConflict = providerCredentialsConflict(
			driver,
			origin,
			credentials,
		);
		const present = (value?: string): value is string => Boolean(value);
		const errorSecrets = [
			credentials.token,
			credentials.identity,
			process.env.ANCHARR_CADDY_ROUTE_TOKEN?.trim(),
			process.env.ANCHARR_TAILSCALE_TAG_TOKEN?.trim(),
			...(driver === "docker" || origin.startsWith("http://")
				? [process.env.ANCHARR_DOCKER_RESTART_TOKEN?.trim()]
				: []),
		].filter(present);
		// Names are all these two report, and "home" in nas.home.example is not a user name.
		const secrets = ["adguard", "traefik"].includes(driver)
			? [credentials.token].filter(present)
			: errorSecrets;
		const config: ProviderConfig = {
			driver,
			baseUrl: origin,
			...credentials,
			...(driver === "home-assistant" && {
				homeStates: stored.homeStates === true,
				homeRooms: stored.homeRooms === true,
				homeNetwork: stored.homeNetwork === true,
			}),
		};

		const reader = await resolveReader(driver, deps);
		let { pin, credentialsEnc } = stored;
		const request = connectionRequest(driver, origin, pin, {
			fetchImpl: deps?.fetchImpl,
			reach: deps?.reach,
			remember: (next, used) => {
				credentialsEnc = rememberPin(id, next, used);
				pin = next;
			},
		});

		let reading: Reading;
		let devices: SeenDevice[] | undefined;
		let vitals: Vitals | undefined;
		let backups: BackupReading[] | undefined;
		let noAnswer = false;
		let signInRefused = false as boolean;
		// Read here, before a reader puts the status in its own words. Beszel says 400.
		const refusals = driver === "beszel" ? /HTTP 40[013]$/ : /HTTP 40[13]$/;
		const watched: typeof request = async (...call) => {
			try {
				return await request(...call);
			} catch (error) {
				if (error instanceof ProviderError && refusals.test(error.message))
					signInRefused = true;
				throw error;
			}
		};
		try {
			if (refusal) throw new ProviderError(409, refusal);
			if (credentialConflict) throw new ProviderError(409, credentialConflict);
			const rawItems = await reader(
				config,
				watched,
				(seen) => {
					devices = sanitizeDevices(seen, secrets);
				},
				(said) => {
					vitals = vitalsSchema.safeParse(said).data;
				},
				(said) => {
					backups = backupsSchema.safeParse(said).data?.map((backup) => ({
						...backup,
						// Hiding a key can make a name longer than what may be kept.
						name: redactSecrets(backup.name, secrets).slice(0, 120).trim(),
					}));
				},
			);
			const items = sanitizeItems(rawItems, secrets, driver);
			reading = {
				ok: true,
				checkedAt: new Date().toISOString(),
				detail: [
					items.length === 1
						? "1 item reported."
						: `${items.length} items reported.`,
					items.find((item) => item.id === homeRoomsMissingId)?.detail,
				]
					.filter(Boolean)
					.join(" "),
				items,
				...(backups && { backups }),
				...(vitals && { vitals }),
				trigger,
			};
		} catch (error) {
			const detail =
				error instanceof ProviderError
					? redactSecrets(error.message, errorSecrets)
					: "Provider check failed";
			noAnswer = error instanceof ProviderError && error.noAnswer;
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
				rememberUpstreams(tx);
				const current = tx
					.select()
					.from(providersTable)
					.where(eq(providersTable.id, id))
					.get();
				if (!current) {
					throw new ProviderError(404, "Provider not found");
				}
				const currentConfig = parseStoredConfig(current.configJson);
				if (pin?.expiresAt)
					reading.certificate = {
						expiresAt: pin.expiresAt,
						...(pin.renewed && { renewed: true }),
						...(pin.invalid && { invalid: pin.invalid }),
					};
				// A reading taken with an old endpoint, old credentials or old choices must never land.
				if (
					current.baseUrl !== origin ||
					current.driver !== driver ||
					currentConfig.credentialsEnc !== credentialsEnc ||
					!samePin(currentConfig.pin, pin) ||
					currentConfig.homeStates !== stored.homeStates ||
					currentConfig.homeRooms !== stored.homeRooms ||
					currentConfig.homeNetwork !== stored.homeNetwork
				) {
					throw new ProviderError(409, CHECK_CHANGED);
				}
				if (!current.enabled) {
					throw new ProviderError(409, PROVIDER_DISABLED);
				}
				if (trigger === "scheduled" && !currentConfig.schedule) {
					throw new ProviderError(409, SCHEDULE_OFF);
				}
				// A check that failed says nothing new about devices. They stay, as old as `lastOkAt`.
				const known = reading.ok ? devices : currentConfig.devices;
				const before = currentConfig.reading;
				const lastGood = before?.ok ? before : currentConfig.lastGood;
				const nextConfig: StoredProviderConfig = {
					...(currentConfig.credentialsEnc && {
						credentialsEnc: currentConfig.credentialsEnc,
					}),
					reading,
					...(known && { devices: known }),
					...((reading.ok || lastOkAt(currentConfig)) && {
						lastOkAt: reading.ok ? reading.checkedAt : lastOkAt(currentConfig),
					}),
					...(!reading.ok && lastGood && { lastGood }),
					...(currentConfig.schedule && { schedule: currentConfig.schedule }),
					...(currentConfig.pin && { pin: currentConfig.pin }),
					...(driver === "home-assistant" && {
						homeStates: currentConfig.homeStates === true,
						homeRooms: currentConfig.homeRooms === true,
						homeNetwork: currentConfig.homeNetwork === true,
					}),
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
			// One line for one outage, however often it is tried again.
			if (reading.ok || stored.reading?.ok !== false)
				auditSchedule("provider.poll", reading.ok ? "ok" : "error", id);
		} else {
			auditAction(actor, "provider.poll", reading.ok ? "ok" : "error", id);
		}
		if (isKbSyncedDriver(driver)) {
			// The saved reading stands on its own: knowledge that cannot be written now is written later.
			// Scheduled checks hand off KB sync so a busy or initializing archive cannot stall cadence or backoff.
			const synced = syncProviderReadingToKb(provider, reading).catch(
				() => undefined,
			);
			if (trigger === "manual") await synced;
		}
		for (const event of changedPushEvents(stored.reading, reading)) {
			// The curator may find the whole device silent soon. That is the same outage.
			const ip = provider.address ?? new URL(origin).hostname;
			if (event === "service-status" && noAnswer) noteTold(ip, new Date());
			const news =
				event === "service-status" && stored.reading?.ok !== reading.ok
					? reading.ok
						? "connection-back"
						: "connection-failed"
					: undefined;
			// This takes the place of the push that stood for the outage, so it stands no more.
			if (news === "connection-back") forgetTold(ip);
			void broadcastPushEvent(
				event,
				deps?.pushTransport,
				news && {
					news,
					problem: `provider:${id}`,
					at: new Date(reading.checkedAt),
				},
			).catch(() => undefined);
		}
		return {
			provider,
			reading: publicReading(driver, reading),
			...(!reading.ok && signInRefused && { signInRefused: true as const }),
		};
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

/** Automatic checks from now on, the first after one interval. */
function firstSchedule(
	intervalMinutes: ScheduleInterval,
	now: Date,
): ProviderSchedule {
	return {
		intervalMinutes,
		nextAt: new Date(now.getTime() + intervalMinutes * MINUTE_MS).toISOString(),
		failures: 0,
	};
}

/** Server-only: set or turn off a connection's automatic check. */
export function setSchedule(
	id: string,
	intervalMinutes: ScheduleInterval | null,
	actor: "ui" | "hub-ai" = "ui",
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
						: firstSchedule(intervalMinutes, now);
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
	auditAction(actor, "provider.schedule", "ok", id);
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
					} => {
						const { schedule } = entry.config;
						if (!entry.row.enabled || !schedule) return false;
						const wait = Date.parse(schedule.nextAt) - now.getTime();
						// No check is planned that far ahead: the clock was wrong when it was set.
						return (
							wait <= 0 ||
							wait >
								longestWait(entry.row.driver, schedule.intervalMinutes) *
									MINUTE_MS
						);
					},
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
			// Exponential backoff on consecutive failures, up to a cap.
			const delay = Math.min(
				intervalMinutes * 2 ** Math.min(failures, 10),
				longestWait(row.driver, intervalMinutes),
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

/** What fails here is cleared at the next check of any connection that reports to the knowledge base. */
function reconcileProviderReadings(id: string, actor: "ui" | "hub-ai"): void {
	void retireProviderReadingsFromKb(id).catch(() =>
		auditAction(actor, "provider.readings.cleanup", "error", id),
	);
}

/** Server-only delete; false when no such provider exists. */
export function removeProvider(
	id: string,
	actor: "ui" | "hub-ai" = "ui",
): boolean {
	const deleted = db.transaction(
		(tx) => {
			rememberUpstreams(tx);
			return tx
				.delete(providersTable)
				.where(eq(providersTable.id, id))
				.returning({ id: providersTable.id, driver: providersTable.driver })
				.get();
		},
		{ behavior: "immediate" },
	);
	if (deleted) {
		auditAction(actor, "provider.delete", "ok", id);
		if (isKbSyncedDriver(deleted.driver)) reconcileProviderReadings(id, actor);
	}
	return deleted !== undefined;
}

function deleteProvider(id: string): Response {
	if (!removeProvider(id)) return json({ error: "Provider not found" }, 404);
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

const rangeLists = () => ({
	approvedRanges: approvedRanges(),
	exceptions: contactExceptions(),
});

/** The effect of a range change with the saved connections there: which stop, which keep working. */
function withConnections(effect: RangeEffect) {
	const stops: { id: string; name: string }[] = [];
	const keeps: { id: string; name: string }[] = [];
	// Saved by a name whose proxy does not say which device answers.
	const unknown: { id: string; name: string; host: string }[] = [];
	const providers = listPublicProviders();
	for (const { id, name, baseUrl, address } of providers) {
		const host = new URL(baseUrl).hostname;
		const pin = connectionPin(id);
		const { ips, partly } = pin
			? whereItLeads(baseUrl, pin, providers)
			: { ips: [], partly: false };
		const results = [address ?? host, ...(ips ?? [])].map((ip) =>
			effectStops(effect, ip, address !== undefined),
		);
		if (results.includes(true)) stops.push({ id, name });
		// One route may still lead there, whatever the others do.
		else if ((!ips || partly) && effect.exceptionAdded)
			unknown.push({ id, name, host });
		else if (results.includes(false)) keeps.push({ id, name });
	}
	return { ...effect, stops, keeps, unknown };
}

async function respond(
	request: Request,
	method: string,
	viewer: AuthSession,
	deps?: ProviderRegistryDeps,
): Promise<Response> {
	try {
		if (method === "GET") {
			const admin = canManageHub(viewer.user);
			return json({
				providers: listPublicProviders(),
				canSave: hasMasterKey() && admin,
				// The configured secure sign-in origin, for admins only.
				...(admin && {
					signInOrigin: authOrigin,
					...rangeLists(),
				}),
			});
		}

		const parsed = commandSchema.safeParse(await readJson(request, 32 * 1024));
		if (!parsed.success) {
			return json({ error: "Invalid provider request" }, 400);
		}
		const command = parsed.data;
		if (command.action === "delete") return deleteProvider(command.id);
		if (command.action === "range-effect") {
			const effect = rangeEffect(command.cidr, command.change);
			return effect
				? json(withConnections(effect))
				: json({ error: "That is not a private range or address" }, 400);
		}
		if (command.action === "lift-exception")
			return liftException(command.cidr, proveOwner(viewer, "ranges"))
				? json(rangeLists())
				: json({ error: "That exception does not exist" }, 404);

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
		const change =
			command.action === "never-contact" ? neverContact : withdrawRange;
		const effect = change(command.cidr, proveOwner(viewer, "ranges"));
		return effect
			? json({ ...withConnections(effect), ...rangeLists() })
			: json({ error: "That range is not approved" }, 404);
	} catch (error) {
		if (error instanceof Response) return error;
		if (error instanceof ProviderError || error instanceof ActionFailure)
			return json({ error: error.message }, error.status);
		if (error instanceof ScopeError) return json({ error: error.message }, 400);
		return json({ error: "Provider registry unavailable" }, 500);
	}
}

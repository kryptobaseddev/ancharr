import { useEffect, useReducer, useSyncExternalStore } from "react";
import type { KnowledgeArchive } from "#/lib/kb/archive";

export const PRIVATE_OFFLINE_SNAPSHOT_KEY = "ancharr.privateOfflineSnapshot.v1";
export const PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY =
	"ancharr.privateOfflineSignOut.v1";

/** Maximum lifetime for an offline read-only owner snapshot (always capped by Better Auth session expiry). */
export const MAX_OFFLINE_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000;
/** Tolerance for minor client/server clock skew when validating capturedAt. */
export const MAX_OFFLINE_CLOCK_SKEW_MS = 5 * 60 * 1000;

const MAX_SNAPSHOT_BYTES = 1_500_000;
/** The longest wait a browser timer can hold. */
export const MAX_TIMER_MS = 2_147_483_647;

export interface PrivateOfflineSnapshot {
	version: 1;
	role: "owner";
	userId: string;
	sessionId: string;
	/** The organization the records belong to. */
	organizationId: string;
	ownerName: string;
	capturedAt: string;
	sessionExpiresAt: string;
	expiresAt: string;
	inventory: KnowledgeArchive["inventory"];
	facts: KnowledgeArchive["facts"];
}

export interface PrivateSnapshotReadToken {
	epoch: number;
	userId: string;
	sessionId: string;
	/** The organization the records are from; empty while unknown, and then they are never saved. */
	organizationId: string;
	signOutMarker: string;
}

export type ActiveSnapshotOwner = {
	userId: string;
	sessionId: string;
	organizationId: string;
	ownerName: string;
	sessionExpiresAt: string;
};

export type SnapshotValidationResult =
	| { ok: true; snapshot: PrivateOfflineSnapshot; expiresMs: number }
	| { ok: false; reason: "missing" | "invalid" | "expired" };

let snapshotEpoch = 0;
/** Moves only when somebody else, or a new session, takes over; never because a copy was cleared. */
let sessionEpoch = 0;
/** The last session this page was told about: null for no owner, undefined before the first answer. */
let knownSession: string | null | undefined;
let activeOwner: ActiveSnapshotOwner | null = null;
let cachedRaw: string | null | undefined;
let cachedParsed: PrivateOfflineSnapshot | null = null;
let boundStorage = false;
const listeners = new Set<() => void>();

function notifySnapshotListeners() {
	cachedRaw = undefined;
	for (const listener of listeners) listener();
}

function getStorage(): Storage | null {
	try {
		if (typeof window === "undefined" || !window.localStorage) return null;
		return window.localStorage;
	} catch {
		return null;
	}
}

function ensureStorageListener() {
	if (
		boundStorage ||
		typeof window === "undefined" ||
		typeof window.addEventListener !== "function"
	)
		return;
	boundStorage = true;
	window.addEventListener("storage", (event) => {
		// Another tab signed out or removed the copy. This tab's own session check decides who is
		// signed in here, so the owner stays bound and only the copy and pending reads end.
		if (
			event.key === null ||
			event.key === PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY ||
			(event.key === PRIVATE_OFFLINE_SNAPSHOT_KEY && event.newValue === null)
		)
			clearPrivateOfflineSnapshot({ keepOwner: true });
		else if (event.key === PRIVATE_OFFLINE_SNAPSHOT_KEY)
			notifySnapshotListeners();
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalize a Better Auth session `expiresAt` (Date, ISO string, or epoch ms) to an ISO string. */
export function normalizeSessionExpiresAt(value: unknown): string | null {
	let ms = Number.NaN;
	if (value instanceof Date) ms = value.getTime();
	else if (typeof value === "number" && Number.isFinite(value)) ms = value;
	else if (typeof value === "string" && value.trim()) ms = Date.parse(value);
	if (!Number.isFinite(ms)) return null;
	return new Date(ms).toISOString();
}

/** Compute the effective offline snapshot expiry, bounded by Better Auth session expiry and 24h cap. */
export function computeOfflineSnapshotExpiresAt(
	capturedAtIso: string,
	sessionExpiresAtIso: string,
	now = Date.now(),
): string | null {
	const capturedMs = Date.parse(capturedAtIso);
	const sessionExpiresMs = Date.parse(sessionExpiresAtIso);
	if (!Number.isFinite(capturedMs) || !Number.isFinite(sessionExpiresMs)) {
		return null;
	}
	const boundedMs = Math.min(
		sessionExpiresMs,
		capturedMs + MAX_OFFLINE_SNAPSHOT_AGE_MS,
	);
	if (boundedMs <= now) return null;
	return new Date(boundedMs).toISOString();
}

function sanitizeArchiveForOffline(archive: KnowledgeArchive): {
	inventory: KnowledgeArchive["inventory"];
	facts: KnowledgeArchive["facts"];
} {
	const inv = archive.inventory;
	const network = inv.network
		? {
				...(inv.network.subnet ? { subnet: inv.network.subnet } : {}),
				...(inv.network.gateway
					? {
							gateway: {
								...(inv.network.gateway.ip
									? { ip: inv.network.gateway.ip }
									: {}),
								...(inv.network.gateway.device
									? { device: inv.network.gateway.device }
									: {}),
								...(inv.network.gateway.dhcpPool
									? { dhcpPool: inv.network.gateway.dhcpPool }
									: {}),
							},
						}
					: {}),
				...(inv.network.dns
					? {
							dns: {
								...(inv.network.dns.primary
									? { primary: inv.network.dns.primary }
									: {}),
								...(inv.network.dns.secondary
									? { secondary: inv.network.dns.secondary }
									: {}),
								...(inv.network.dns.provider
									? { provider: inv.network.dns.provider }
									: {}),
								...(inv.network.dns.wildcardTarget
									? { wildcardTarget: inv.network.dns.wildcardTarget }
									: {}),
								...(inv.network.dns.sslCert
									? { sslCert: inv.network.dns.sslCert }
									: {}),
							},
						}
					: {}),
			}
		: undefined;

	const hosts = inv.hosts?.map((host) => ({
		id: host.id,
		name: host.name,
		role: host.role,
		ip: host.ip,
		...(host.aliasIps?.length ? { aliasIps: [...host.aliasIps] } : {}),
		...(host.os ? { os: host.os } : {}),
		...(host.status ? { status: host.status } : {}),
		...(host.statusNote ? { statusNote: host.statusNote } : {}),
		...(host.url ? { url: host.url } : {}),
		...(host.volumes?.length
			? {
					volumes: host.volumes.map((volume) => ({
						name: volume.name,
						...(volume.raid ? { raid: volume.raid } : {}),
						...(volume.filesystem ? { filesystem: volume.filesystem } : {}),
						...(volume.capacity ? { capacity: volume.capacity } : {}),
						...(volume.state ? { state: volume.state } : {}),
						...(volume.note ? { note: volume.note } : {}),
					})),
				}
			: {}),
		...(host.drives?.length
			? {
					drives: host.drives.map((drive) => ({
						bay: drive.bay,
						...(drive.model ? { model: drive.model } : {}),
						...(drive.size ? { size: drive.size } : {}),
						...(drive.pool ? { pool: drive.pool } : {}),
						...(drive.status ? { status: drive.status } : {}),
					})),
				}
			: {}),
	}));

	const services = inv.services?.map((service) => ({
		id: service.id,
		name: service.name,
		category: service.category,
		...(service.host ? { host: service.host } : {}),
		...(service.container ? { container: service.container } : {}),
		ip: service.ip,
		port: service.port,
		...(service.domain ? { domain: service.domain } : {}),
		url: service.url,
		...(service.desc ? { desc: service.desc } : {}),
	}));

	const links = inv.links?.map((link) => ({
		from: link.from,
		to: link.to,
		label: link.label,
		...(link.type ? { type: link.type } : {}),
	}));

	const facts = archive.facts.map((fact) => ({
		slug: fact.slug,
		category: fact.category,
		title: fact.title,
		summary: fact.summary,
		content: fact.summary,
		...(fact.tags?.length ? { tags: [...fact.tags] } : {}),
		...(fact.source ? { source: fact.source } : {}),
		...(fact.confidence ? { confidence: fact.confidence } : {}),
		...(fact.hostId ? { hostId: fact.hostId } : {}),
		...(fact.serviceId ? { serviceId: fact.serviceId } : {}),
	}));

	return {
		inventory: {
			...(inv.updated ? { updated: inv.updated } : {}),
			...(inv.owner ? { owner: inv.owner } : {}),
			...(inv.domain ? { domain: inv.domain } : {}),
			...(network ? { network } : {}),
			...(hosts ? { hosts } : {}),
			...(services ? { services } : {}),
			...(links ? { links } : {}),
		},
		facts,
	};
}

/**
 * Validate a stored private offline snapshot against the shared local authorization and expiry rule.
 * Must stay identical to `validateSnapshot` in `public/offline-workspace.js`.
 */
export function validatePrivateOfflineSnapshot(
	raw: string | null,
	now = Date.now(),
): SnapshotValidationResult {
	if (!raw) return { ok: false, reason: "missing" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { ok: false, reason: "invalid" };
	}
	if (
		!isRecord(parsed) ||
		parsed.version !== 1 ||
		parsed.role !== "owner" ||
		typeof parsed.userId !== "string" ||
		!parsed.userId.trim() ||
		typeof parsed.sessionId !== "string" ||
		!parsed.sessionId.trim() ||
		// Copies from before organizations were named in them could be any organization's.
		typeof parsed.organizationId !== "string" ||
		!parsed.organizationId.trim() ||
		typeof parsed.ownerName !== "string" ||
		typeof parsed.capturedAt !== "string" ||
		typeof parsed.sessionExpiresAt !== "string" ||
		typeof parsed.expiresAt !== "string" ||
		!isRecord(parsed.inventory) ||
		!Array.isArray(parsed.facts)
	) {
		return { ok: false, reason: "invalid" };
	}

	const capturedMs = Date.parse(parsed.capturedAt);
	const sessionExpiresMs = Date.parse(parsed.sessionExpiresAt);
	const expiresMs = Date.parse(parsed.expiresAt);
	if (
		!Number.isFinite(capturedMs) ||
		!Number.isFinite(sessionExpiresMs) ||
		!Number.isFinite(expiresMs)
	) {
		return { ok: false, reason: "invalid" };
	}
	if (capturedMs > now + MAX_OFFLINE_CLOCK_SKEW_MS) {
		return { ok: false, reason: "invalid" };
	}
	if (
		expiresMs > sessionExpiresMs ||
		expiresMs > capturedMs + MAX_OFFLINE_SNAPSHOT_AGE_MS
	) {
		return { ok: false, reason: "invalid" };
	}
	if (sessionExpiresMs <= now || expiresMs <= now) {
		return { ok: false, reason: "expired" };
	}

	return {
		ok: true,
		snapshot: parsed as unknown as PrivateOfflineSnapshot,
		expiresMs,
	};
}

function removeStoredSnapshot(storage: Storage) {
	try {
		storage.removeItem(PRIVATE_OFFLINE_SNAPSHOT_KEY);
	} catch {
		// Ignore restricted storage.
	}
}

/** Names the last sign-out or account change in this browser, whichever tab made it. */
function storedSignOutMarker(): string {
	try {
		return getStorage()?.getItem(PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY) ?? "";
	} catch {
		return "";
	}
}

/**
 * Read the persisted private owner snapshot for the current browser origin, if valid and unexpired.
 * Expired or unauthorized snapshots are immediately purged from browser storage. One that another tab
 * saved for another organization is that tab's: it stays stored, and is never given to this page.
 */
export function readPrivateOfflineSnapshot(
	now = Date.now(),
): PrivateOfflineSnapshot | null {
	const snapshot = readStoredSnapshot(now);
	return snapshot &&
		activeOwner &&
		snapshot.organizationId !== activeOwner.organizationId
		? null
		: snapshot;
}

function readStoredSnapshot(now: number): PrivateOfflineSnapshot | null {
	const storage = getStorage();
	if (!storage) return null;
	let raw: string | null = null;
	try {
		raw = storage.getItem(PRIVATE_OFFLINE_SNAPSHOT_KEY);
	} catch {
		return null;
	}
	if (raw === cachedRaw && cachedParsed) {
		const cachedExpires = Date.parse(cachedParsed.expiresAt);
		const cachedSessionExpires = Date.parse(cachedParsed.sessionExpiresAt);
		if (cachedExpires > now && cachedSessionExpires > now) {
			return cachedParsed;
		}
		// Expired while held in memory cache: purge immediately.
		removeStoredSnapshot(storage);
		cachedRaw = null;
		cachedParsed = null;
		return null;
	}
	const result = validatePrivateOfflineSnapshot(raw, now);
	if (!result.ok) {
		if (raw !== null) removeStoredSnapshot(storage);
		cachedRaw = null;
		cachedParsed = null;
		return null;
	}
	const sanitized = sanitizeArchiveForOffline({
		version: 1,
		inventory: result.snapshot.inventory,
		facts: result.snapshot.facts,
	});
	cachedParsed = { ...result.snapshot, ...sanitized };
	cachedRaw = JSON.stringify(cachedParsed);
	if (cachedRaw !== raw) {
		try {
			storage.setItem(PRIVATE_OFFLINE_SNAPSHOT_KEY, cachedRaw);
		} catch {
			// Storage still holds the old text: remember that, or every read would parse it anew.
			cachedRaw = raw;
		}
	}
	return cachedParsed;
}

/**
 * Mark the currently authenticated owner/admin who is allowed to persist an offline snapshot.
 * Passing `null` (member, anonymous, signed out, or expired session) immediately clears any
 * cached snapshot and invalidates every pending read.
 */
export function setActiveSnapshotOwner(
	owner: ActiveSnapshotOwner | null,
	now = Date.now(),
): void {
	const nextSession = owner?.sessionId || null;
	if (knownSession !== undefined && knownSession !== nextSession)
		sessionEpoch += 1;
	knownSession = nextSession;
	if (!owner) {
		if (activeOwner !== null || readPrivateOfflineSnapshot(now) !== null) {
			clearPrivateOfflineSnapshot();
		} else {
			snapshotEpoch += 1;
		}
		activeOwner = null;
		return;
	}

	const normalizedExpiry = normalizeSessionExpiresAt(owner.sessionExpiresAt);
	if (
		!owner.userId.trim() ||
		!owner.sessionId.trim() ||
		!owner.organizationId.trim() ||
		!normalizedExpiry
	) {
		clearPrivateOfflineSnapshot();
		activeOwner = null;
		return;
	}
	if (Date.parse(normalizedExpiry) <= now) {
		clearPrivateOfflineSnapshot();
		return;
	}

	const changedOwnerOrSession =
		activeOwner !== null &&
		(activeOwner.userId !== owner.userId ||
			activeOwner.sessionId !== owner.sessionId ||
			activeOwner.organizationId !== owner.organizationId);

	if (changedOwnerOrSession) {
		clearPrivateOfflineSnapshot();
	} else {
		const existing = readPrivateOfflineSnapshot(now);
		if (
			existing &&
			(existing.userId !== owner.userId ||
				existing.sessionId !== owner.sessionId ||
				existing.organizationId !== owner.organizationId)
		) {
			clearPrivateOfflineSnapshot();
		}
	}

	activeOwner = {
		userId: owner.userId,
		sessionId: owner.sessionId,
		organizationId: owner.organizationId,
		ownerName: owner.ownerName.trim() || "Owner",
		sessionExpiresAt: normalizedExpiry,
	};
}

/** Return the active owner authorized for snapshot persistence, if unexpired. */
export function getActiveSnapshotOwner(
	now = Date.now(),
): ActiveSnapshotOwner | null {
	if (!activeOwner) return null;
	if (Date.parse(activeOwner.sessionExpiresAt) <= now) {
		clearPrivateOfflineSnapshot();
		return null;
	}
	return activeOwner;
}

/**
 * Clear the private offline snapshot synchronously and advance the epoch so
 * no in-flight read started before this transition can repopulate the cache.
 */
export function clearPrivateOfflineSnapshot(options?: {
	/** Keep the authenticated owner binding: the same person is still signed in, so a later read may save again. */
	keepOwner?: boolean;
}): void {
	snapshotEpoch += 1;
	if (!options?.keepOwner) activeOwner = null;
	const storage = getStorage();
	if (storage) removeStoredSnapshot(storage);
	cachedRaw = null;
	cachedParsed = null;
	notifySnapshotListeners();
}

/**
 * Before and after this browser's account changes: drop the copy and end pending reads in every tab.
 * The marker reaches a tab that had nothing stored yet, which a removed copy cannot.
 * The owner stays bound until the session check says otherwise, because a sign-out can fail.
 */
export function markPrivateOfflineSignOut(): void {
	try {
		getStorage()?.setItem(
			PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY,
			`${Date.now()}-${Math.random()}`,
		);
	} catch {
		// The epoch still ends the reads of this tab.
	}
	sessionEpoch += 1;
	clearPrivateOfflineSnapshot({ keepOwner: true });
}

/** Who a request is sent for. */
export interface SessionToken {
	sessionEpoch: number;
	signOutMarker: string;
}

/** Capture who is signed in when a request starts. */
export function beginSessionRequest(): SessionToken {
	return { sessionEpoch, signOutMarker: storedSignOutMarker() };
}

/**
 * True while nobody else has signed in or out since the request started. Unlike a snapshot token it
 * outlives a cleared copy, so the first of several 401s for one session does not hide the others.
 */
export function isSessionRequestCurrent(token: SessionToken): boolean {
	return (
		token.sessionEpoch === sessionEpoch &&
		token.signOutMarker === storedSignOutMarker()
	);
}

/** Capture an epoch token before starting a private workspace read. */
export function beginPrivateSnapshotRead(
	userId: string,
): PrivateSnapshotReadToken {
	const owner = activeOwner?.userId === userId ? activeOwner : undefined;
	return {
		epoch: snapshotEpoch,
		userId,
		sessionId: owner?.sessionId ?? "",
		organizationId: owner?.organizationId ?? "",
		signOutMarker: storedSignOutMarker(),
	};
}

/** True only if no sign-out, expiry, account switch, or sample switch occurred since this read started. */
export function isPrivateSnapshotReadCurrent(
	token: PrivateSnapshotReadToken,
): boolean {
	if (
		token.epoch !== snapshotEpoch ||
		token.signOutMarker !== storedSignOutMarker()
	)
		return false;
	if (activeOwner && activeOwner.userId !== token.userId) return false;
	if (
		token.sessionId &&
		(!activeOwner || activeOwner.sessionId !== token.sessionId)
	) {
		return false;
	}
	if (
		token.organizationId &&
		activeOwner?.organizationId !== token.organizationId
	)
		return false;
	return true;
}

/** Like isPrivateSnapshotReadCurrent, and ends a session that ran out while the write was under way. */
export function isPrivateWriteCurrent(
	token: PrivateSnapshotReadToken,
): boolean {
	getActiveSnapshotOwner();
	return isPrivateSnapshotReadCurrent(token);
}

/**
 * Persist a sanitized owner snapshot only if the read token is still current,
 * belongs to the active authenticated owner session in the organization the records are from, and
 * that session has not expired.
 */
export function savePrivateOfflineSnapshot(
	token: PrivateSnapshotReadToken,
	archive: KnowledgeArchive,
	capturedAt = new Date().toISOString(),
	now = Date.now(),
): boolean {
	if (
		token.epoch !== snapshotEpoch ||
		token.signOutMarker !== storedSignOutMarker()
	)
		return false;
	if (!activeOwner || activeOwner.userId !== token.userId) return false;
	if (token.sessionId && token.sessionId !== activeOwner.sessionId)
		return false;
	if (token.organizationId !== activeOwner.organizationId) return false;

	const expiresAt = computeOfflineSnapshotExpiresAt(
		capturedAt,
		activeOwner.sessionExpiresAt,
		now,
	);
	// Too old to keep. The next read of the same owner may be saved.
	if (!expiresAt) return false;

	const storage = getStorage();
	if (!storage) return false;

	const sanitized = sanitizeArchiveForOffline(archive);
	const payload: PrivateOfflineSnapshot = {
		version: 1,
		role: "owner",
		userId: activeOwner.userId,
		sessionId: activeOwner.sessionId,
		organizationId: activeOwner.organizationId,
		ownerName: activeOwner.ownerName || sanitized.inventory.owner || "Owner",
		capturedAt,
		sessionExpiresAt: activeOwner.sessionExpiresAt,
		expiresAt,
		inventory: sanitized.inventory,
		facts: sanitized.facts,
	};

	const serialized = JSON.stringify(payload);
	if (serialized.length > MAX_SNAPSHOT_BYTES) {
		return false;
	}

	try {
		storage.setItem(PRIVATE_OFFLINE_SNAPSHOT_KEY, serialized);
	} catch {
		return false;
	}
	cachedRaw = serialized;
	cachedParsed = payload;
	for (const listener of listeners) listener();
	return true;
}

/** Persist the latest archive for the active owner (used on in-app archive sync), if it is from their organization. */
export function syncActiveOwnerOfflineSnapshot(
	userId: string,
	organizationId: string | undefined,
	archive: KnowledgeArchive,
	capturedAt = new Date().toISOString(),
	now = Date.now(),
): boolean {
	if (!organizationId || activeOwner?.userId !== userId) return false;
	return savePrivateOfflineSnapshot(
		{
			epoch: snapshotEpoch,
			userId,
			sessionId: activeOwner.sessionId,
			organizationId,
			signOutMarker: storedSignOutMarker(),
		},
		archive,
		capturedAt,
		now,
	);
}

/** Subscribe to private offline snapshot updates (including cross-tab removal). */
export function subscribePrivateOfflineSnapshot(
	listener: () => void,
): () => void {
	ensureStorageListener();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Reactive reader for the currently stored private offline snapshot. */
export function usePrivateOfflineSnapshot(): PrivateOfflineSnapshot | null {
	return useSyncExternalStore(
		subscribePrivateOfflineSnapshot,
		() => readPrivateOfflineSnapshot(),
		() => null,
	);
}

/**
 * True once the known end of a session has passed, without waiting for a touch or the network.
 * A session that was extended or replaced brings a later end, which turns this off again.
 */
export function useSessionExpired(expiresAt: unknown): boolean {
	const [, look] = useReducer((count: number) => count + 1, 0);
	const endsAt = Date.parse(normalizeSessionExpiresAt(expiresAt) ?? "");
	useEffect(() => {
		if (!Number.isFinite(endsAt)) return;
		let timer: number | undefined;
		const wait = () => {
			window.clearTimeout(timer);
			const left = endsAt - Date.now();
			if (left > 0)
				timer = window.setTimeout(wait, Math.min(left, MAX_TIMER_MS));
			else look();
		};
		wait();
		// A sleeping device stops timers, so look again when it wakes.
		document.addEventListener("visibilitychange", wait);
		window.addEventListener("focus", wait);
		return () => {
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", wait);
			window.removeEventListener("focus", wait);
		};
	}, [endsAt]);
	return endsAt <= Date.now();
}

/** Format a snapshot timestamp with explicit local time and relative age. */
export function formatSnapshotTimestamp(
	iso: string,
	now = Date.now(),
): { absolute: string; relative: string; label: string } {
	const parsed = Date.parse(iso);
	if (Number.isNaN(parsed)) {
		return {
			absolute: "Unknown time",
			relative: "age unknown",
			label: "Unknown time",
		};
	}
	const date = new Date(parsed);
	const absolute = date.toLocaleString([], {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
	const diffMs = Math.max(0, now - parsed);
	const diffMin = Math.floor(diffMs / 60_000);
	let relative: string;
	if (diffMin < 1) relative = "just now";
	else if (diffMin < 60)
		relative = `${diffMin} ${diffMin === 1 ? "minute" : "minutes"} ago`;
	else {
		const diffHr = Math.floor(diffMin / 60);
		if (diffHr < 24)
			relative = `${diffHr} ${diffHr === 1 ? "hour" : "hours"} ago`;
		else {
			const diffDays = Math.floor(diffHr / 24);
			relative = `${diffDays} ${diffDays === 1 ? "day" : "days"} ago`;
		}
	}
	return {
		absolute,
		relative,
		label: `${absolute} (${relative})`,
	};
}

/** Reset module state for deterministic unit tests. */
export function resetOfflineSnapshotStateForTests(): void {
	snapshotEpoch = 0;
	sessionEpoch = 0;
	knownSession = undefined;
	activeOwner = null;
	cachedRaw = undefined;
	cachedParsed = null;
	boundStorage = false;
	const storage = getStorage();
	if (storage) {
		removeStoredSnapshot(storage);
		try {
			storage.removeItem(PRIVATE_OFFLINE_SIGNOUT_MARKER_KEY);
		} catch {
			// Ignore restricted storage.
		}
	}
	for (const listener of listeners) listener();
}

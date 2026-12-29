import { APIError } from "better-auth/api";
import type Database from "better-sqlite3";
import { z } from "zod";
import { pruneExpiredOAuthCodeGrants } from "#/lib/oauth-grants.server";

const storageSchema = z.enum(["memory", "database"]).default("memory");

export type SessionPolicy = {
	expiresIn: number;
	updateAge: number;
	freshAge: number;
	cookieCacheEnabled: false;
	storeSessionInDatabase: true;
	rateLimitStorage: "memory" | "database";
};

function readPositiveInt(
	raw: string | undefined,
	fallback: number,
	min: number,
	max: number,
	name: string,
): number {
	if (!raw?.trim()) return fallback;
	const value = Number(raw.trim());
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new Error(
			`${name} must be an integer between ${min} and ${max} seconds`,
		);
	}
	return value;
}

/**
 * Explicit production session and rate-limit storage policy.
 * Defaults match single-process homelab installs (7d session, 1d refresh, 1d fresh step-up,
 * SQLite sessions, cookie cache disabled for immediate revocation). Setting
 * ANCHARR_RATE_LIMIT_STORAGE=database enables shared SQLite rate-limit storage.
 */
export function readSessionPolicy(
	env: NodeJS.ProcessEnv = process.env,
): SessionPolicy {
	const expiresIn = readPositiveInt(
		env.ANCHARR_SESSION_EXPIRES_IN,
		7 * 86_400,
		300,
		30 * 86_400,
		"ANCHARR_SESSION_EXPIRES_IN",
	);
	const updateAge = readPositiveInt(
		env.ANCHARR_SESSION_UPDATE_AGE,
		86_400,
		60,
		expiresIn,
		"ANCHARR_SESSION_UPDATE_AGE",
	);
	const freshAge = readPositiveInt(
		env.ANCHARR_SESSION_FRESH_AGE,
		86_400,
		60,
		expiresIn,
		"ANCHARR_SESSION_FRESH_AGE",
	);
	const rateLimitStorage = storageSchema.parse(
		env.ANCHARR_RATE_LIMIT_STORAGE?.trim() || undefined,
	);
	return {
		expiresIn,
		updateAge,
		freshAge,
		cookieCacheEnabled: false,
		storeSessionInDatabase: true,
		rateLimitStorage,
	};
}

/** True when a session was created within `freshAgeSeconds`. */
export function isSessionFresh(
	createdAt: Date | string | number | undefined,
	freshAgeSeconds: number,
	nowMs = Date.now(),
): boolean {
	if (createdAt === undefined) return false;
	const createdMs =
		createdAt instanceof Date
			? createdAt.getTime()
			: typeof createdAt === "number"
				? createdAt
				: Date.parse(createdAt);
	if (!Number.isFinite(createdMs)) return false;
	return (nowMs - createdMs) / 1000 <= freshAgeSeconds;
}

/** Throw SESSION_NOT_FRESH (403) when a sensitive mutation arrives on a stale session. */
export function assertFreshSession(
	createdAt: Date | string | number | undefined,
	freshAgeSeconds: number,
	nowMs = Date.now(),
): void {
	if (!isSessionFresh(createdAt, freshAgeSeconds, nowMs)) {
		throw new APIError("FORBIDDEN", {
			code: "SESSION_NOT_FRESH",
			message: "Session is not fresh",
		});
	}
}

const pruneKey = Symbol.for("ancharr.auth-lifecycle.prune");

function pruneState(): { last: number } {
	const holder = globalThis as { [pruneKey]?: { last: number } };
	holder[pruneKey] ??= { last: 0 };
	return holder[pruneKey];
}

/** Reset the hourly throttle across all loaded copies (used in tests). */
export function resetSessionPruneThrottle(): void {
	pruneState().last = 0;
}

/**
 * Delete expired sessions regardless of whether SQLite stored `expiresAt` as epoch
 * milliseconds (integer/real, Better Auth's default SQLite adapter format) or ISO-8601 text.
 */
export function pruneExpiredSessions(
	db: Database.Database,
	nowMs = Date.now(),
): number {
	const isoNow = new Date(nowMs).toISOString();
	let changes = 0;
	db.transaction(() => {
		changes = db
			.prepare(
				`DELETE FROM session
				 WHERE (typeof(expiresAt) IN ('integer', 'real') AND expiresAt <= ?)
				    OR (typeof(expiresAt) = 'text' AND expiresAt <= ?)`,
			)
			.run(nowMs, isoNow).changes;
		if (tableExists(db, "oauthClientAssertion"))
			db.prepare(
				`DELETE FROM oauthClientAssertion
				 WHERE (typeof(expiresAt) IN ('integer', 'real') AND expiresAt <= ?)
				    OR (typeof(expiresAt) = 'text' AND expiresAt <= ?)`,
			).run(nowMs, isoNow);
		if (tableExists(db, "verification"))
			db.prepare(
				`DELETE FROM verification WHERE identifier LIKE 'dpop-proof:%'
				 AND ((typeof(expiresAt) IN ('integer', 'real') AND expiresAt <= ?)
				    OR (typeof(expiresAt) = 'text' AND expiresAt <= ?))`,
			).run(nowMs, isoNow);
		if (tableExists(db, "ancharr_oauth_code_grants"))
			pruneExpiredOAuthCodeGrants(db, nowMs);
	}).immediate();
	pruneState().last = nowMs;
	return changes;
}

/** Prune expired sessions at most once per hour across all loaded copies on hot auth paths. */
export function pruneExpiredSessionsThrottled(
	db: Database.Database,
	nowMs = Date.now(),
	intervalMs = 60 * 60 * 1000,
): number {
	if (nowMs - pruneState().last < intervalMs) return 0;
	return pruneExpiredSessions(db, nowMs);
}

export type UsableAuthMethodCounts = {
	password: number;
	oauth: number;
	passkeys: number;
	total: number;
};

function tableExists(db: Database.Database, name: string): boolean {
	return !!db
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
		)
		.get(name);
}

/** True when an email belongs to a banned user account. */
export function isUserBannedByEmail(
	db: Database.Database,
	email: string,
): boolean {
	if (!email || !tableExists(db, "user")) return false;
	const row = db
		.prepare('SELECT banned FROM "user" WHERE lower(email) = ? LIMIT 1')
		.get(email.toLowerCase()) as
		| { banned: number | boolean | null }
		| undefined;
	return Boolean(row?.banned);
}

/** True when a phone number belongs to a banned user account. */
export function isUserBannedByPhone(
	db: Database.Database,
	phoneNumber: string,
): boolean {
	if (!phoneNumber || !tableExists(db, "user")) return false;
	const row = db
		.prepare('SELECT banned FROM "user" WHERE phoneNumber = ? LIMIT 1')
		.get(phoneNumber) as { banned: number | boolean | null } | undefined;
	return Boolean(row?.banned);
}

/**
 * Count active sign-in methods that actually let a user sign in today.
 * Links to disabled or deleted OAuth providers are NOT counted as usable methods, so a user
 * cannot lock themselves out by deleting their last passkey while holding a dead OAuth link.
 */
export function countUsableAuthMethods(
	db: Database.Database,
	userId: string,
	activeOAuthProviders?: ReadonlySet<string>,
): UsableAuthMethodCounts {
	const password = tableExists(db, "account")
		? (
				db
					.prepare(
						`SELECT COUNT(*) AS count FROM account
						 WHERE userId = ? AND providerId = 'credential'
						   AND password IS NOT NULL AND length(trim(password)) > 0`,
					)
					.get(userId) as { count: number }
			).count
		: 0;
	let oauth = 0;
	if (tableExists(db, "account")) {
		const rows = db
			.prepare(
				`SELECT providerId FROM account
				 WHERE userId = ? AND providerId <> 'credential'`,
			)
			.all(userId) as Array<{ providerId: string }>;
		oauth = activeOAuthProviders
			? rows.filter((row) => activeOAuthProviders.has(row.providerId)).length
			: rows.length;
	}
	const passkeys = tableExists(db, "passkey")
		? (
				db
					.prepare("SELECT COUNT(*) AS count FROM passkey WHERE userId = ?")
					.get(userId) as { count: number }
			).count
		: 0;
	return {
		password,
		oauth,
		passkeys,
		total: password + oauth + passkeys,
	};
}

/**
 * Refuse deleting a passkey or unlinking an account when it is the user's final usable sign-in
 * method so nobody can accidentally lock themselves out of their own account.
 */
export function assertNotRemovingFinalAuthMethod(
	db: Database.Database,
	userId: string,
	target:
		| { kind: "passkey"; passkeyId: string }
		| { kind: "account"; providerId?: string; accountId?: string },
	activeOAuthProviders?: ReadonlySet<string>,
): void {
	const counts = countUsableAuthMethods(db, userId, activeOAuthProviders);
	if (target.kind === "passkey") {
		if (!tableExists(db, "passkey")) return;
		const exists = db
			.prepare("SELECT 1 FROM passkey WHERE id = ? AND userId = ?")
			.get(target.passkeyId, userId);
		if (!exists) return;
		if (counts.total <= 1) {
			throw new APIError("BAD_REQUEST", {
				code: "CANNOT_REMOVE_LAST_AUTH_METHOD",
				message:
					"Keep at least one sign-in method on your account before removing this passkey.",
			});
		}
		return;
	}

	if (!tableExists(db, "account")) return;
	const matchingRows = target.accountId
		? (db
				.prepare(
					`SELECT providerId, password FROM account
					 WHERE userId = ? AND (id = ? OR accountId = ?)`,
				)
				.all(userId, target.accountId, target.accountId) as Array<{
				providerId: string;
				password: string | null;
			}>)
		: target.providerId
			? (db
					.prepare(
						`SELECT providerId, password FROM account
						 WHERE userId = ? AND providerId = ?`,
					)
					.all(userId, target.providerId) as Array<{
					providerId: string;
					password: string | null;
				}>)
			: [];

	const usableRemoved = matchingRows.filter((row) =>
		row.providerId === "credential"
			? Boolean(row.password?.trim())
			: activeOAuthProviders
				? activeOAuthProviders.has(row.providerId)
				: true,
	).length;

	if (usableRemoved === 0) return;
	if (counts.total - usableRemoved < 1) {
		throw new APIError("BAD_REQUEST", {
			code: "CANNOT_REMOVE_LAST_AUTH_METHOD",
			message:
				"Keep at least one sign-in method on your account before unlinking this provider.",
		});
	}
}

/**
 * Refuse disabling or deleting an OAuth provider if doing so would leave any active
 * administrator with zero usable sign-in methods.
 */
export function assertDisablingProviderKeepsAdminAccess(
	db: Database.Database,
	providerId: string,
	activeOAuthProviders: ReadonlySet<string>,
	ownerRole: string,
): void {
	if (!tableExists(db, "user") || !tableExists(db, "account")) return;
	if (!activeOAuthProviders.has(providerId)) return;
	const remaining = new Set(activeOAuthProviders);
	remaining.delete(providerId);
	const admins = db
		.prepare('SELECT id, role, banned FROM "user" WHERE banned IS NOT 1')
		.all() as Array<{ id: string; role: string | null; banned: number | null }>;
	for (const user of admins) {
		const isAdmin = (user.role ?? "")
			.split(",")
			.some((r) => r.trim() === ownerRole);
		if (!isAdmin) continue;
		const before = countUsableAuthMethods(db, user.id, activeOAuthProviders);
		if (before.total === 0) continue;
		const after = countUsableAuthMethods(db, user.id, remaining);
		if (after.total < 1) {
			throw new APIError("BAD_REQUEST", {
				code: "CANNOT_LOCK_OUT_ADMIN",
				message:
					"Cannot disable or remove this provider because an active administrator would have no sign-in method left.",
			});
		}
	}
}

/** Refuse self-deletion or admin removal that would leave zero active administrators. */
export function assertCanDeleteUser(
	db: Database.Database,
	userId: string,
	ownerRole: string,
): void {
	if (!tableExists(db, "user")) return;
	const users = db
		.prepare('SELECT id, role, banned FROM "user"')
		.all() as Array<{
		id: string;
		role?: string | null;
		banned?: number | boolean | null;
	}>;
	const hasOwner = (role: string | null | undefined) =>
		String(role ?? "")
			.split(",")
			.some((entry) => entry.trim() === ownerRole);
	const target = users.find((user) => user.id === userId);
	if (!target || !hasOwner(target.role) || Boolean(target.banned)) return;
	const remainingAdmins = users.filter(
		(user) => user.id !== userId && hasOwner(user.role) && !user.banned,
	);
	if (remainingAdmins.length === 0) {
		throw new APIError("BAD_REQUEST", {
			code: "LAST_ADMIN",
			message: "Keep at least one active admin",
		});
	}
}

/** Clean up account-owned security state when a user account is deleted. */
export function cleanupDeletedAccountState(
	db: Database.Database,
	userId: string,
): void {
	if (tableExists(db, "verification")) {
		db.prepare(
			"DELETE FROM verification WHERE identifier LIKE 'trust-device-%' AND value = ?",
		).run(userId);
	}
	if (tableExists(db, "push_subscriptions")) {
		db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").run(userId);
	}
	if (tableExists(db, "apikey")) {
		db.prepare("DELETE FROM apikey WHERE referenceId = ?").run(userId);
	}
	// A code this person approved must not sign a device in after the account is gone.
	if (tableExists(db, "deviceCode")) {
		db.prepare("DELETE FROM deviceCode WHERE userId = ?").run(userId);
	}
}

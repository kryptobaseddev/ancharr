import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
	pendingDeviceGrantIds,
	revokeUserDeviceCodes,
} from "#/lib/device-codes.server";
import {
	mcpProposeScope,
	mcpReadScope,
} from "#/lib/oauth-provider-policy.server";

function hasTable(db: Database.Database, name: string): boolean {
	return !!db
		.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
		.get(name);
}

function hasOAuthTables(db: Database.Database): boolean {
	return hasTable(db, "oauthAccessToken");
}

/** Unused authorization codes whose JSON value has `path` equal to `value`. */
const pendingCodes = (path: string, value: string) =>
	`DELETE FROM verification WHERE CASE WHEN json_valid(value) THEN json_extract(value, '$.type') = 'authorization_code' AND json_extract(value, '${path}') = ${value} END`;

const cascadeConsent = (userId: string, clientId: string) => `
	DELETE FROM oauthAccessToken WHERE userId = ${userId} AND clientId = ${clientId};
	DELETE FROM oauthRefreshToken WHERE userId = ${userId} AND clientId = ${clientId};
	DELETE FROM ancharr_oauth_code_grants WHERE userId = ${userId} AND clientId = ${clientId};
	DELETE FROM verification WHERE CASE WHEN json_valid(value) THEN
		json_extract(value, '$.type') = 'authorization_code'
		AND json_extract(value, '$.userId') = ${userId}
		AND json_extract(value, '$.query.client_id') = ${clientId}
	END;`;

/**
 * A ban ends every OAuth grant of that user, whichever code path sets it, also while the provider
 * is switched off. SQLite serializes writers, so an exchange already under way cannot add a token
 * after the ban or after its client was disabled. Apps other people use outlive the owner who
 * added them: deleting that account leaves them to the remaining owners.
 */
export function installOAuthGrantGuards(db: Database.Database): void {
	if (!hasOAuthTables(db)) return;
	const hasMemberTable = hasTable(db, "member");
	const hasOrganizationTable = hasTable(db, "organization");
	const guard = (table: string) => `
		DROP TRIGGER IF EXISTS ancharr_guard_${table};
		CREATE TRIGGER ancharr_guard_${table} BEFORE INSERT ON ${table}
		WHEN EXISTS (SELECT 1 FROM "user" WHERE id = NEW.userId AND banned = 1)
			OR EXISTS (SELECT 1 FROM oauthClient WHERE clientId = NEW.clientId AND disabled = 1)
			OR (NEW.authorizationCodeId IS NOT NULL AND NOT EXISTS (
				SELECT 1 FROM ancharr_oauth_code_grants
				WHERE authorizationCodeId = NEW.authorizationCodeId
					AND userId = NEW.userId
					AND clientId = NEW.clientId
			))
		BEGIN SELECT RAISE(ABORT, 'OAuth access was revoked'); END;`;
	const memberGuardSql = hasMemberTable
		? `
		DROP TRIGGER IF EXISTS ancharr_revoke_removed_member_oauth;
		CREATE TRIGGER ancharr_revoke_removed_member_oauth AFTER DELETE ON member
		WHEN NOT EXISTS (SELECT 1 FROM member WHERE userId = OLD.userId)
			AND NOT (
				OLD.organizationId = 'home'
				AND EXISTS (
					SELECT 1 FROM "user" u
					WHERE u.id = OLD.userId
						AND (',' || REPLACE(COALESCE(u.role, ''), ' ', '') || ',') LIKE '%,admin,%'
				)
			)
		BEGIN
			DELETE FROM oauthAccessToken WHERE userId = OLD.userId;
			DELETE FROM oauthRefreshToken WHERE userId = OLD.userId;
			DELETE FROM oauthConsent WHERE userId = OLD.userId;
			DELETE FROM ancharr_oauth_code_grants WHERE userId = OLD.userId;
			${pendingCodes("$.userId", "OLD.userId")};
		END;`
		: "";
	const memberBackfillFilter =
		hasMemberTable && hasOrganizationTable
			? `AND (NOT EXISTS (SELECT 1 FROM organization) OR EXISTS (SELECT 1 FROM member m WHERE m.userId = r.userId))`
			: "";
	// Grants from before MCP access have no organization and so never open the MCP server.
	if (
		hasTable(db, "ancharr_oauth_code_grants") &&
		!db
			.prepare(
				"SELECT 1 FROM pragma_table_info('ancharr_oauth_code_grants') WHERE name = 'organizationId'",
			)
			.get()
	)
		db.exec(
			"ALTER TABLE ancharr_oauth_code_grants ADD COLUMN organizationId TEXT",
		);
	db.exec(`
		CREATE TABLE IF NOT EXISTS ancharr_oauth_code_grants (
			authorizationCodeId TEXT PRIMARY KEY,
			userId TEXT NOT NULL,
			clientId TEXT NOT NULL,
			sessionId TEXT,
			expiresAt INTEGER,
			organizationId TEXT
		);
		INSERT OR IGNORE INTO ancharr_oauth_code_grants (authorizationCodeId, userId, clientId, sessionId, expiresAt)
		SELECT r.authorizationCodeId, r.userId, r.clientId, r.sessionId, r.expiresAt
		FROM oauthRefreshToken r
		JOIN "user" u ON u.id = r.userId AND u.banned IS NOT 1
		JOIN oauthClient c ON c.clientId = r.clientId AND c.disabled IS NOT 1
		WHERE r.authorizationCodeId IS NOT NULL
			AND r.revoked IS NULL
			AND (c.skipConsent = 1 OR EXISTS (
				SELECT 1 FROM oauthConsent g WHERE g.userId = r.userId AND g.clientId = r.clientId
			))
			AND (
				(json_valid(r.scopes) AND EXISTS (SELECT 1 FROM json_each(r.scopes) WHERE value = 'offline_access'))
				OR r.sessionId IS NULL
				OR EXISTS (SELECT 1 FROM session s WHERE s.id = r.sessionId)
			)
			${memberBackfillFilter};
		INSERT OR IGNORE INTO ancharr_oauth_code_grants (authorizationCodeId, userId, clientId, sessionId, expiresAt)
		SELECT v.identifier,
			json_extract(v.value, '$.userId'),
			json_extract(v.value, '$.query.client_id'),
			json_extract(v.value, '$.sessionId'),
			v.expiresAt
		FROM verification v
		WHERE json_valid(v.value)
			AND json_extract(v.value, '$.type') = 'authorization_code'
			AND json_extract(v.value, '$.userId') IS NOT NULL
			AND json_extract(v.value, '$.query.client_id') IS NOT NULL;
		DROP TRIGGER IF EXISTS ancharr_track_oauth_code;
		CREATE TRIGGER ancharr_track_oauth_code AFTER INSERT ON verification
		WHEN json_valid(NEW.value) AND json_extract(NEW.value, '$.type') = 'authorization_code'
		BEGIN
			INSERT INTO ancharr_oauth_code_grants (authorizationCodeId, userId, clientId, sessionId, expiresAt)
			VALUES (NEW.identifier, json_extract(NEW.value, '$.userId'), json_extract(NEW.value, '$.query.client_id'), json_extract(NEW.value, '$.sessionId'), NEW.expiresAt)
			ON CONFLICT(authorizationCodeId) DO NOTHING;
		END;
		DROP TRIGGER IF EXISTS ancharr_revoke_banned_oauth;
		CREATE TRIGGER ancharr_revoke_banned_oauth AFTER UPDATE OF banned ON "user"
		WHEN NEW.banned = 1
		BEGIN
			DELETE FROM oauthAccessToken WHERE userId = NEW.id;
			DELETE FROM oauthRefreshToken WHERE userId = NEW.id;
			DELETE FROM ancharr_oauth_code_grants WHERE userId = NEW.id;
			${pendingCodes("$.userId", "NEW.id")};
		END;
		${memberGuardSql}
		DROP TRIGGER IF EXISTS ancharr_end_session_oauth;
		CREATE TRIGGER ancharr_end_session_oauth BEFORE DELETE ON session
		BEGIN
			DELETE FROM oauthAccessToken WHERE sessionId = OLD.id;
			DELETE FROM oauthRefreshToken WHERE sessionId = OLD.id
				AND (NOT json_valid(scopes) OR NOT EXISTS (
					SELECT 1 FROM json_each(scopes) WHERE value = 'offline_access'
				));
			DELETE FROM ancharr_oauth_code_grants WHERE sessionId = OLD.id
				AND NOT EXISTS (
					SELECT 1 FROM oauthRefreshToken r
					WHERE r.authorizationCodeId = ancharr_oauth_code_grants.authorizationCodeId
						AND json_valid(r.scopes)
						AND EXISTS (SELECT 1 FROM json_each(r.scopes) WHERE value = 'offline_access')
				);
			${pendingCodes("$.sessionId", "OLD.id")};
		END;
		DROP TRIGGER IF EXISTS ancharr_end_refresh_family_oauth;
		CREATE TRIGGER ancharr_end_refresh_family_oauth AFTER DELETE ON oauthRefreshToken
		WHEN OLD.authorizationCodeId IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM oauthRefreshToken WHERE authorizationCodeId = OLD.authorizationCodeId
		)
		BEGIN
			DELETE FROM ancharr_oauth_code_grants WHERE authorizationCodeId = OLD.authorizationCodeId;
		END;
		DROP TRIGGER IF EXISTS ancharr_delete_consent_oauth;
		CREATE TRIGGER ancharr_delete_consent_oauth AFTER DELETE ON oauthConsent
		BEGIN ${cascadeConsent("OLD.userId", "OLD.clientId")} END;
		DROP TRIGGER IF EXISTS ancharr_update_consent_oauth;
		CREATE TRIGGER ancharr_update_consent_oauth AFTER UPDATE OF scopes, resources ON oauthConsent
		WHEN NEW.scopes IS NOT OLD.scopes OR NEW.resources IS NOT OLD.resources
		BEGIN ${cascadeConsent("OLD.userId", "OLD.clientId")} END;
		CREATE TRIGGER IF NOT EXISTS ancharr_keep_owner_oauth_clients BEFORE DELETE ON "user"
		BEGIN UPDATE oauthClient SET userId = NULL WHERE userId = OLD.id; END;
		${guard("oauthAccessToken")}
		${guard("oauthRefreshToken")}
	`);
}

/** Prune code grants after the access-token grace period, retaining live offline families. */
export function pruneExpiredOAuthCodeGrants(
	db: Database.Database,
	nowMs = Date.now(),
): void {
	const cutoffMs = nowMs - 300_000;
	const isoCutoff = new Date(cutoffMs).toISOString();
	db.prepare(
		`DELETE FROM ancharr_oauth_code_grants WHERE
			((typeof(expiresAt) IN ('integer', 'real') AND expiresAt <= ?)
			OR (typeof(expiresAt) = 'text' AND expiresAt <= ?))
			AND NOT EXISTS (
				SELECT 1 FROM oauthRefreshToken r
				WHERE r.authorizationCodeId = ancharr_oauth_code_grants.authorizationCodeId
					AND r.revoked IS NULL
					AND ((typeof(r.expiresAt) IN ('integer', 'real') AND r.expiresAt > ?)
					OR (typeof(r.expiresAt) = 'text' AND r.expiresAt > ?))
			)`,
	).run(cutoffMs, isoCutoff, nowMs, new Date(nowMs).toISOString());
}

/** Delete a consumed or expired code grant and any tokens it issued after replay rejection. */
export function deleteConsumedOAuthCodeGrant(
	db: Database.Database,
	authorizationCodeId: string,
): void {
	db.transaction(() => {
		if (
			db
				.prepare("SELECT 1 FROM verification WHERE identifier = ?")
				.get(authorizationCodeId)
		)
			return;
		db.prepare(
			"DELETE FROM oauthAccessToken WHERE authorizationCodeId = ?",
		).run(authorizationCodeId);
		db.prepare(
			"DELETE FROM oauthRefreshToken WHERE authorizationCodeId = ?",
		).run(authorizationCodeId);
		db.prepare(
			"DELETE FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ?",
		).run(authorizationCodeId);
	}).immediate();
}

export type OAuthAccessTokenClaims = {
	sub?: unknown;
	azp?: unknown;
	client_id?: unknown;
	sid?: unknown;
	jti?: unknown;
	ancharr_grant?: unknown;
	aud?: unknown;
};

/** Live authorization state that a stateless access token cannot prove by itself. */
export function isOAuthTokenActive(
	db: Database.Database,
	claims: OAuthAccessTokenClaims,
	expectedResource?: string,
	nowMs = Date.now(),
	requiredScope = "ancharr:read",
): boolean {
	const clientId =
		typeof claims.azp === "string"
			? claims.azp
			: typeof claims.client_id === "string"
				? claims.client_id
				: "";
	const userId = typeof claims.sub === "string" ? claims.sub : "";
	if (!clientId || !userId) return false;
	if (
		!db
			.prepare(
				"SELECT 1 FROM oauthClient WHERE clientId = ? AND disabled IS NOT 1",
			)
			.get(clientId)
	)
		return false;

	if (claims.sid !== undefined && claims.sid !== null) {
		if (typeof claims.sid !== "string" || !claims.sid) return false;
		const isoNow = new Date(nowMs).toISOString();
		if (
			!db
				.prepare(
					`SELECT 1 FROM session WHERE id = ? AND userId = ? AND (
						(typeof(expiresAt) IN ('integer', 'real') AND expiresAt > ?)
						OR (typeof(expiresAt) = 'text' AND expiresAt > ?)
					)`,
				)
				.get(claims.sid, userId, nowMs, isoNow)
		)
			return false;
	}

	const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	const resources = expectedResource
		? [expectedResource]
		: audience.filter(
				(value): value is string =>
					typeof value === "string" && !value.endsWith("/oauth2/userinfo"),
			);
	for (const resource of resources) {
		if (
			!db
				.prepare(
					`SELECT 1 FROM oauthResource r
					 JOIN oauthClientResource link ON link.resourceId = r.identifier
					 WHERE r.identifier = ? AND link.clientId = ? AND r.disabled IS NOT 1`,
				)
				.get(resource, clientId)
		)
			return false;
	}

	if (userId === clientId)
		return (
			claims.jti === undefined ||
			(typeof claims.jti === "string" && !!claims.jti)
		);
	if (
		!db
			.prepare(
				`SELECT 1 FROM "user" u WHERE u.id = ? AND u.banned IS NOT 1 AND u.isAnonymous IS NOT 1
				 AND EXISTS (SELECT 1 FROM member m WHERE m.userId = u.id)`,
			)
			.get(userId)
	)
		return false;
	if (claims.jti === undefined && !expectedResource && resources.length === 0)
		return true;
	const consent = db
		.prepare(
			"SELECT scopes, resources FROM oauthConsent WHERE userId = ? AND clientId = ?",
		)
		.get(userId, clientId) as
		| { scopes: string | null; resources: string | null }
		| undefined;
	if (!consent) return false;
	if (
		!resources.every((resource) => list(consent.resources).includes(resource))
	)
		return false;
	if (
		expectedResource &&
		!db
			.prepare("SELECT 1 FROM json_each(?) WHERE value = ? LIMIT 1")
			.get(consent.scopes ?? "[]", requiredScope)
	)
		return false;
	if (claims.jti === undefined) return true;
	if (typeof claims.jti !== "string" || !claims.jti) return false;
	if (typeof claims.ancharr_grant !== "string" || !claims.ancharr_grant)
		return false;

	const grant = db
		.prepare(
			"SELECT 1 FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ? AND userId = ? AND clientId = ?",
		)
		.get(claims.ancharr_grant, userId, clientId);
	if (!grant) return false;
	const isoNow = new Date(nowMs).toISOString();
	const family = db
		.prepare(
			`SELECT COUNT(*) AS total, SUM(CASE WHEN revoked IS NULL AND (
				(typeof(expiresAt) IN ('integer', 'real') AND expiresAt > ?)
				OR (typeof(expiresAt) = 'text' AND expiresAt > ?)
			) THEN 1 ELSE 0 END) AS live
			FROM oauthRefreshToken WHERE authorizationCodeId = ? AND userId = ? AND clientId = ?`,
		)
		.get(nowMs, isoNow, claims.ancharr_grant, userId, clientId) as {
		total: number;
		live: number | null;
	};
	return family.total === 0 || !!family.live;
}

/** Tie the code a person just allowed to the organization they allowed it for. */
export function bindMcpGrant(
	db: Database.Database,
	code: string,
	organizationId: string,
): void {
	db.prepare(
		"UPDATE ancharr_oauth_code_grants SET organizationId = ? WHERE authorizationCodeId = ?",
	).run(organizationId, createHash("sha256").update(code).digest("base64url"));
}

/** Marks an MCP caller that signed in with OAuth; machine key ids never contain a hyphen. */
const mcpIssuerPrefix = "oauth-";
export const isOAuthMcpIssuer = (id: string): boolean =>
	id.startsWith(mcpIssuerPrefix);

/** Who an access token already checked by isOAuthTokenActive acts for at the MCP server. */
export function readMcpGrant(
	db: Database.Database,
	claims: OAuthAccessTokenClaims,
): { issuer: string; userId: string; organizationId: string } | undefined {
	const row = db
		.prepare(
			`SELECT c.id, c.userId, g.organizationId FROM ancharr_oauth_code_grants g
			 JOIN oauthConsent c ON c.userId = g.userId AND c.clientId = g.clientId
			 WHERE g.authorizationCodeId = ? AND g.userId = ? AND g.clientId = ?
			   AND g.organizationId IS NOT NULL`,
		)
		.get(claims.ancharr_grant ?? null, claims.sub, claims.azp) as
		| { id: string; userId: string; organizationId: string }
		| undefined;
	return (
		row && {
			issuer: mcpIssuerPrefix + row.id,
			userId: row.userId,
			organizationId: row.organizationId,
		}
	);
}

/**
 * The person behind an application's proposal, while the application may still propose for them in
 * this organization. Like a machine key, an ended connection takes its open proposals with it.
 */
export function mcpProposer(
	db: Database.Database,
	issuer: string,
	organizationId: string,
): string | undefined {
	if (!isOAuthMcpIssuer(issuer) || !hasOAuthTables(db)) return undefined;
	const row = db
		.prepare(
			`SELECT c.userId, c.scopes FROM oauthConsent c
			 JOIN oauthClient o ON o.clientId = c.clientId AND o.disabled IS NOT 1
			 WHERE c.id = ? AND EXISTS (
				SELECT 1 FROM ancharr_oauth_code_grants g
				WHERE g.userId = c.userId AND g.clientId = c.clientId AND g.organizationId = ?
			 )`,
		)
		.get(issuer.slice(mcpIssuerPrefix.length), organizationId) as
		| { userId: string; scopes: string | null }
		| undefined;
	const scopes = list(row?.scopes ?? null);
	return scopes.includes(mcpReadScope) && scopes.includes(mcpProposeScope)
		? row?.userId
		: undefined;
}

/**
 * End a user's OAuth grants and device codes, for a password reset or sign-out everywhere that
 * already ends their sessions. Device codes go first: they exist without the OAuth provider too.
 */
export function revokeUserOAuthGrants(
	db: Database.Database,
	userId: string,
): void {
	revokeUserDeviceCodes(db, userId);
	if (!hasOAuthTables(db)) return;
	db.transaction(() => {
		db.prepare("DELETE FROM oauthAccessToken WHERE userId = ?").run(userId);
		db.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").run(userId);
		db.prepare("DELETE FROM ancharr_oauth_code_grants WHERE userId = ?").run(
			userId,
		);
		db.prepare(pendingCodes("$.userId", "?")).run(userId);
	}).immediate();
}

export type OAuthConsentSummary = {
	consent_id: string;
	client_id: string;
	client_name: string | null;
	scopes: string[];
	resources: string[];
	offline_access: boolean;
	dpop_bound_access_tokens: boolean;
	active_token_count: number;
	active_expires_at: string | null;
	updated_at: string | null;
};

/** Connected-app metadata only; token values and hashes never leave the database. */
export function listUserOAuthConsents(
	db: Database.Database,
	userId: string,
): OAuthConsentSummary[] {
	const rows = db
		.prepare(
			`SELECT c.id, c.clientId, c.scopes, c.resources, c.updatedAt, o.name, o.dpopBoundAccessTokens
			 FROM oauthConsent c JOIN oauthClient o ON o.clientId = c.clientId
			 WHERE c.userId = ? ORDER BY c.updatedAt DESC, c.id`,
		)
		.all(userId) as {
		id: string;
		clientId: string;
		scopes: string | null;
		resources: string | null;
		updatedAt: string | number | null;
		name: string | null;
		dpopBoundAccessTokens: number | null;
	}[];
	const nowMs = Date.now();
	const isoNow = new Date(nowMs).toISOString();
	const hasGrantTable = hasTable(db, "ancharr_oauth_code_grants");
	// An approved device code nobody collected yet has issued nothing.
	const uncollected = pendingDeviceGrantIds(db, userId);
	const parseExpiry = (value: string | number | null): number =>
		typeof value === "number" ? value : Date.parse(value ?? "");
	return rows.map((row) => {
		const storedExpiries = [
			...(db
				.prepare(
					"SELECT expiresAt FROM oauthAccessToken WHERE userId = ? AND clientId = ? AND revoked IS NULL",
				)
				.all(userId, row.clientId) as { expiresAt: string | number | null }[]),
			...(db
				.prepare(
					"SELECT expiresAt FROM oauthRefreshToken WHERE userId = ? AND clientId = ? AND revoked IS NULL",
				)
				.all(userId, row.clientId) as { expiresAt: string | number | null }[]),
		]
			.map((value) => parseExpiry(value.expiresAt))
			.filter((value) => Number.isFinite(value) && value > nowMs);
		const statelessExpiries = hasGrantTable
			? (
					db
						.prepare(
							`SELECT g.expiresAt, g.authorizationCodeId
							 FROM ancharr_oauth_code_grants g
							 WHERE g.userId = ? AND g.clientId = ?
							   AND NOT EXISTS (SELECT 1 FROM verification v WHERE v.identifier = g.authorizationCodeId)
							   AND NOT EXISTS (SELECT 1 FROM oauthAccessToken a WHERE a.authorizationCodeId = g.authorizationCodeId)
							   AND NOT EXISTS (SELECT 1 FROM oauthRefreshToken r WHERE r.authorizationCodeId = g.authorizationCodeId)
							   AND (
							     g.sessionId IS NULL
							     OR EXISTS (
							       SELECT 1 FROM session s
							       WHERE s.id = g.sessionId AND s.userId = g.userId
							         AND ((typeof(s.expiresAt) IN ('integer', 'real') AND s.expiresAt > ?)
							           OR (typeof(s.expiresAt) = 'text' AND s.expiresAt > ?))
							     )
							   )`,
						)
						.all(userId, row.clientId, nowMs, isoNow) as {
						expiresAt: string | number | null;
						authorizationCodeId: string;
					}[]
				)
					.filter((value) => !uncollected.has(value.authorizationCodeId))
					.map((value) => parseExpiry(value.expiresAt) + 300_000)
					.filter((value) => Number.isFinite(value) && value > nowMs)
			: [];
		const expiries = [...storedExpiries, ...statelessExpiries];
		const scopes = list(row.scopes);
		return {
			consent_id: row.id,
			client_id: row.clientId,
			client_name: row.name,
			scopes,
			resources: list(row.resources),
			offline_access: scopes.includes("offline_access"),
			dpop_bound_access_tokens: Boolean(row.dpopBoundAccessTokens),
			active_token_count: expiries.length,
			active_expires_at: expiries.length
				? new Date(Math.max(...expiries)).toISOString()
				: null,
			updated_at:
				row.updatedAt === null ? null : new Date(row.updatedAt).toISOString(),
		};
	});
}

/** Revoke one connected app and every grant it holds for this user. */
export function revokeUserClientGrant(
	db: Database.Database,
	userId: string,
	clientId: string,
): boolean {
	return db
		.transaction(
			() =>
				db
					.prepare("DELETE FROM oauthConsent WHERE userId = ? AND clientId = ?")
					.run(userId, clientId).changes > 0,
		)
		.immediate();
}

export type OAuthClientSummary = {
	client_id: string;
	client_name: string | null;
	disabled: boolean;
	created_at: string | null;
	owner_user_id: string | null;
	application_type: string | null;
	token_endpoint_auth_method: string | null;
	redirect_uris: string[];
	grant_types: string[];
	scopes: string[];
	resources: string[];
	dpop_bound_access_tokens: boolean;
	requires_consent: boolean;
};

const list = (value: string | null): string[] =>
	value ? (JSON.parse(value) as string[]) : [];

/** Every registered client, whoever registered it. Never includes a secret or its hash. */
export function listOAuthClients(db: Database.Database): OAuthClientSummary[] {
	const rows = db
		.prepare(
			"SELECT clientId, name, disabled, createdAt, userId, applicationType, tokenEndpointAuthMethod, redirectUris, grantTypes, scopes, dpopBoundAccessTokens, skipConsent FROM oauthClient ORDER BY createdAt DESC, clientId",
		)
		.all() as {
		clientId: string;
		name: string | null;
		disabled: number | null;
		createdAt: string | number | null;
		userId: string | null;
		applicationType: string | null;
		tokenEndpointAuthMethod: string | null;
		redirectUris: string | null;
		grantTypes: string | null;
		scopes: string | null;
		dpopBoundAccessTokens: number | null;
		skipConsent: number | null;
	}[];
	const links = db
		.prepare("SELECT clientId, resourceId FROM oauthClientResource")
		.all() as { clientId: string; resourceId: string }[];
	return rows.map((row) => ({
		client_id: row.clientId,
		client_name: row.name,
		disabled: Boolean(row.disabled),
		created_at:
			row.createdAt === null ? null : new Date(row.createdAt).toISOString(),
		owner_user_id: row.userId,
		application_type: row.applicationType,
		token_endpoint_auth_method: row.tokenEndpointAuthMethod,
		redirect_uris: list(row.redirectUris),
		grant_types: list(row.grantTypes),
		scopes: list(row.scopes),
		resources: links
			.filter((link) => link.clientId === row.clientId)
			.map((link) => link.resourceId),
		dpop_bound_access_tokens: Boolean(row.dpopBoundAccessTokens),
		requires_consent: !row.skipConsent,
	}));
}

/** Disable a client, or delete it with everything it was granted. False when it does not exist. */
export function endOAuthClient(
	db: Database.Database,
	clientId: string,
	mode: "revoke" | "delete",
): boolean {
	return db
		.transaction(() => {
			const known = db
				.prepare(
					"UPDATE oauthClient SET disabled = 1, updatedAt = ? WHERE clientId = ?",
				)
				.run(new Date().toISOString(), clientId).changes;
			if (!known) return false;
			for (const table of [
				"oauthAccessToken",
				"oauthRefreshToken",
				"oauthConsent",
				"ancharr_oauth_code_grants",
			])
				db.prepare(`DELETE FROM ${table} WHERE clientId = ?`).run(clientId);
			db.prepare(pendingCodes("$.query.client_id", "?")).run(clientId);
			if (mode === "delete") {
				db.prepare("DELETE FROM oauthClientResource WHERE clientId = ?").run(
					clientId,
				);
				db.prepare("DELETE FROM oauthClient WHERE clientId = ?").run(clientId);
			}
			return true;
		})
		.immediate();
}

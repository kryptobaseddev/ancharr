import type Database from "better-sqlite3";

function hasOAuthTables(db: Database.Database): boolean {
	return !!db
		.prepare(
			"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'oauthAccessToken'",
		)
		.get();
}

/** Unused authorization codes whose JSON value has `path` equal to `value`. */
const pendingCodes = (path: string, value: string) =>
	`DELETE FROM verification WHERE CASE WHEN json_valid(value) THEN json_extract(value, '$.type') = 'authorization_code' AND json_extract(value, '${path}') = ${value} END`;

/**
 * A ban ends every OAuth grant of that user, whichever code path sets it, also while the provider
 * is switched off. SQLite serializes writers, so an exchange already under way cannot add a token
 * after the ban or after its client was disabled. Apps other people use outlive the owner who
 * added them: deleting that account leaves them to the remaining owners.
 */
export function installOAuthGrantGuards(db: Database.Database): void {
	if (!hasOAuthTables(db)) return;
	const guard = (table: string) => `
		CREATE TRIGGER IF NOT EXISTS ancharr_guard_${table} BEFORE INSERT ON ${table}
		WHEN EXISTS (SELECT 1 FROM "user" WHERE id = NEW.userId AND banned = 1)
			OR EXISTS (SELECT 1 FROM oauthClient WHERE clientId = NEW.clientId AND disabled = 1)
		BEGIN SELECT RAISE(ABORT, 'OAuth access was revoked'); END;`;
	db.exec(`
		CREATE TRIGGER IF NOT EXISTS ancharr_revoke_banned_oauth AFTER UPDATE OF banned ON "user"
		WHEN NEW.banned = 1
		BEGIN
			DELETE FROM oauthAccessToken WHERE userId = NEW.id;
			DELETE FROM oauthRefreshToken WHERE userId = NEW.id;
			${pendingCodes("$.userId", "NEW.id")};
		END;
		CREATE TRIGGER IF NOT EXISTS ancharr_keep_owner_oauth_clients BEFORE DELETE ON "user"
		BEGIN UPDATE oauthClient SET userId = NULL WHERE userId = OLD.id; END;
		${guard("oauthAccessToken")}
		${guard("oauthRefreshToken")}
	`);
}

/** End a user's OAuth grants, for a password reset that already ends their sessions. */
export function revokeUserOAuthGrants(
	db: Database.Database,
	userId: string,
): void {
	if (!hasOAuthTables(db)) return;
	db.transaction(() => {
		db.prepare("DELETE FROM oauthAccessToken WHERE userId = ?").run(userId);
		db.prepare("DELETE FROM oauthRefreshToken WHERE userId = ?").run(userId);
		db.prepare(pendingCodes("$.userId", "?")).run(userId);
	}).immediate();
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
	requires_consent: boolean;
};

const list = (value: string | null): string[] =>
	value ? (JSON.parse(value) as string[]) : [];

/** Every registered client, whoever registered it. Never includes a secret or its hash. */
export function listOAuthClients(db: Database.Database): OAuthClientSummary[] {
	const rows = db
		.prepare(
			"SELECT clientId, name, disabled, createdAt, userId, applicationType, tokenEndpointAuthMethod, redirectUris, grantTypes, skipConsent FROM oauthClient ORDER BY createdAt DESC, clientId",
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
		skipConsent: number | null;
	}[];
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

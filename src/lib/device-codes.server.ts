import { createHash } from "node:crypto";
import { APIError } from "better-auth/api";
import type Database from "better-sqlite3";
import { splitScopes } from "#/lib/oauth-provider-policy.server";

/** The RFC 8628 grant, as the OAuth token endpoint names it. */
export const deviceCodeGrantType =
	"urn:ietf:params:oauth:grant-type:device_code";

export type DeviceAuthorizationConfig = {
	/** Exact client names whose approved code becomes a full sign-in session. */
	sessionClients: string[];
	/** Registered OAuth clients may exchange an approved code for scoped tokens. */
	oauth: boolean;
	enabled: boolean;
};

/**
 * Device authorization is off until an owner names what an approved code may become: a sign-in
 * session for the listed device clients, scoped OAuth tokens for registered clients, or both.
 * The two never mix: each has its own clients and its own token endpoint.
 */
export function readDeviceAuthorizationConfig(
	env: NodeJS.ProcessEnv = process.env,
): DeviceAuthorizationConfig {
	const sessionClients = (env.ANCHARR_DEVICE_AUTH_SESSION_CLIENTS ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (
		sessionClients.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(id))
	)
		throw new Error(
			"ANCHARR_DEVICE_AUTH_SESSION_CLIENTS takes client names of 3 to 64 letters, digits, dots, hyphens and underscores, separated by commas",
		);
	if (new Set(sessionClients).size !== sessionClients.length)
		throw new Error(
			"ANCHARR_DEVICE_AUTH_SESSION_CLIENTS names a client more than once",
		);
	if (sessionClients.length && env.ANCHARR_BEARER_AUTH !== "true")
		throw new Error(
			"ANCHARR_DEVICE_AUTH_SESSION_CLIENTS requires ANCHARR_BEARER_AUTH=true: a device holds its session as a bearer token",
		);
	const oauth = env.ANCHARR_DEVICE_AUTH_OAUTH === "true";
	if (oauth && env.ANCHARR_OAUTH_PROVIDER_AUTH !== "true")
		throw new Error(
			"ANCHARR_DEVICE_AUTH_OAUTH requires ANCHARR_OAUTH_PROVIDER_AUTH=true",
		);
	return { sessionClients, oauth, enabled: oauth || sessionClients.length > 0 };
}

/**
 * Review, approval and denial happen on Ancharr's own /device page, which checks who decides and
 * records it. Better Auth's bare endpoints for them are never served.
 */
export const deviceApprovalPaths = [
	"/device",
	"/device/approve",
	"/device/deny",
];

/** A code as the device shows it, without the spaces and hyphens people add; undefined when it cannot be one. */
export function normalizeUserCode(value: string): string | undefined {
	const code = value.replace(/[\s-]/g, "").toUpperCase();
	return /^[A-HJ-NP-Z2-9]{8}$/.test(code) ? code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const refused = (error: string, error_description: string) =>
	new APIError("BAD_REQUEST", { error, error_description });

/** Fields a request may carry once. Only `resource` may repeat (RFC 8707). */
const singleFields = [
	"client_id",
	"user_id",
	"scope",
	"client_secret",
	"client_assertion",
	"client_assertion_type",
] as const;

/** One of the two media types a device may send, alone or with a charset; nothing else. */
const plainMediaType =
	/^\s*(application\/json|application\/x-www-form-urlencoded)\s*(?:;\s*charset\s*=\s*"?[\w.:-]+"?\s*)?$/i;

export type DeviceRequest = {
	/** The client the request names, in its body or in an Authorization header. */
	clientId?: string;
	/** The body carries a signed client assertion. */
	assertion: boolean;
	scopes: string[];
	/** Every resource the request names, together. */
	resources: string[];
};

/**
 * What a device asks for, read from what it sent. A parsed form body keeps only the last of a
 * repeated field while the provider takes the one that is not empty, so a field sent twice could
 * show a check one value and the provider another. A repeated field is therefore refused, and so is
 * user_id in any form: a device never chooses whose approval it gets. The same goes for how the
 * body is read: the router decides by the media type alone, the provider by whether the header
 * mentions a form anywhere, so a header that could be read both ways is refused.
 */
export async function readDeviceRequest(
	request: Request | undefined,
	body: unknown,
): Promise<DeviceRequest> {
	const fields = new Map<string, string>();
	let resources: string[];
	const record = isRecord(body) ? body : {};
	const mediaType = request
		? plainMediaType.exec(request.headers.get("content-type") ?? "")?.[1]
		: "application/json";
	if (!mediaType)
		throw refused(
			"invalid_request",
			"Content-Type must be application/x-www-form-urlencoded or application/json, with no parameter but a charset",
		);
	if (request && mediaType.toLowerCase() !== "application/json") {
		const sent = new URLSearchParams(await request.clone().text());
		for (const field of singleFields) {
			const values = sent.getAll(field);
			if (values.length > 1)
				throw refused("invalid_request", `${field} must not be repeated`);
			if (values[0]) fields.set(field, values[0]);
		}
		if (sent.has("user_id")) fields.set("user_id", "sent");
		resources = sent.getAll("resource");
	} else {
		for (const field of singleFields) {
			const value = record[field];
			if (value === undefined || value === "") continue;
			if (typeof value !== "string")
				throw refused("invalid_request", `${field} must be a string`);
			fields.set(field, value);
		}
		const named = [record.resource ?? []].flat();
		if (named.some((resource) => typeof resource !== "string"))
			throw refused("invalid_target", "Invalid resource indicator");
		resources = named as string[];
	}
	if (fields.has("user_id") || "user_id" in record)
		throw refused("invalid_request", "user_id is not supported");
	// A client may name itself only in an Authorization header, which the provider would look up
	// before any later check. It is read here as the provider reads it (RFC 6749 section 2.3.1).
	const authorization = request?.headers.get("authorization");
	let clientId = fields.get("client_id");
	if (authorization) {
		const credentials = Buffer.from(
			/^Basic +(.*)$/i.exec(authorization)?.[1] ?? "",
			"base64",
		).toString("utf8");
		const named = new URLSearchParams(
			`v=${credentials.slice(0, Math.max(credentials.indexOf(":"), 0))}`,
		).get("v");
		if (!named || (clientId !== undefined && clientId !== named))
			throw refused("invalid_client", "Invalid client credentials");
		clientId = named;
	}
	return {
		clientId,
		assertion:
			fields.has("client_assertion") || fields.has("client_assertion_type"),
		scopes: splitScopes(fields.get("scope")),
		resources: resources.filter(Boolean),
	};
}

/**
 * Checked before the provider looks at the request. A client the request names must already be one
 * that may use a device, so no other client is ever looked up or fetched for a device. An
 * assertion must come with that name in the body, which the provider then holds the assertion to.
 */
export function enforceDeviceRequestPolicy(
	db: Database.Database,
	config: DeviceAuthorizationConfig,
	{ clientId, assertion, scopes, resources }: DeviceRequest,
): void {
	if (clientId !== undefined) {
		assertDeviceClient(db, config, clientId, scopes.join(" "));
		if (config.sessionClients.includes(clientId) && resources.length)
			throw refused("invalid_scope", sessionHasNoScopes);
	} else if (assertion)
		throw refused(
			"invalid_request",
			"client_id is required with a client assertion",
		);
}

const sessionHasNoScopes =
	"A device sign-in has no scopes; scoped access needs a registered OAuth client";

/** A registered OAuth client an owner added for devices; never one that described itself. */
export function readDeviceClient(
	db: Database.Database,
	clientId: string,
): { name: string | null; device: boolean } | undefined {
	if (!hasTable(db, "oauthClient")) return undefined;
	const row = db
		.prepare(
			"SELECT name, grantTypes FROM oauthClient WHERE clientId = ? AND disabled IS NOT 1 AND clientDiscoveryId IS NULL",
		)
		.get(clientId) as
		| { name: string | null; grantTypes: string | null }
		| undefined;
	return (
		row && {
			name: row.name,
			device: (JSON.parse(row.grantTypes ?? "[]") as unknown[]).includes(
				deviceCodeGrantType,
			),
		}
	);
}

/**
 * The last word on who gets a code: the plugin calls this with the client it settled on, however
 * the request named or proved it, just before it stores the code.
 */
export function assertDeviceClient(
	db: Database.Database,
	config: DeviceAuthorizationConfig,
	clientId: string,
	scope: string | undefined,
): void {
	const scopes = splitScopes(scope);
	if (config.sessionClients.includes(clientId)) {
		// A name cannot be both: the provider would make a registered client's code a scoped one,
		// and this rule would let it through without a scope.
		if (config.oauth && isRegisteredClient(db, clientId))
			throw refused("invalid_client", "Invalid client ID");
		if (scopes.length) throw refused("invalid_scope", sessionHasNoScopes);
		return;
	}
	const client = config.oauth ? readDeviceClient(db, clientId) : undefined;
	if (!client) throw refused("invalid_client", "Invalid client ID");
	if (!client.device)
		throw refused(
			"unauthorized_client",
			"An owner has not added this client for devices",
		);
	if (!scopes.length)
		throw refused("invalid_scope", "Name the scopes the device asks for");
}

/** Any registered OAuth client with this id, whatever its state. */
function isRegisteredClient(db: Database.Database, clientId: string): boolean {
	return (
		hasTable(db, "oauthClient") &&
		!!db.prepare("SELECT 1 FROM oauthClient WHERE clientId = ?").get(clientId)
	);
}

function hasTable(db: Database.Database, name: string): boolean {
	return !!db
		.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
		.get(name);
}

export type DeviceCodeRow = {
	id: string;
	deviceCode: string;
	userCode: string;
	userId: string | null;
	status: string;
	/** The client that asked, whichever kind it is. */
	clientId: string | null;
	/** Set only for a registered OAuth client: this code can never become a session. */
	oauthClientId: string | null;
	scopes: string[];
	resources: string[];
	expiresAtMs: number;
};

/** One device code by the code the device polls with, or by the one a person types. */
export function readDeviceCode(
	db: Database.Database,
	by: "deviceCode" | "userCode",
	value: string,
): DeviceCodeRow | undefined {
	if (!hasTable(db, "deviceCode")) return undefined;
	const row = db
		.prepare(`SELECT * FROM deviceCode WHERE ${by} = ?`)
		.get(value) as Record<string, unknown> | undefined;
	if (!row) return undefined;
	const text = (key: string) =>
		typeof row[key] === "string" && row[key] ? (row[key] as string) : null;
	const resources: unknown = JSON.parse(text("resources") ?? "[]");
	return {
		id: String(row.id),
		deviceCode: String(row.deviceCode),
		userCode: String(row.userCode),
		userId: text("userId"),
		status: String(row.status),
		clientId: text("clientId"),
		oauthClientId: text("oauthClientId"),
		scopes: splitScopes(text("scope")),
		resources: Array.isArray(resources)
			? resources.filter(
					(resource): resource is string => typeof resource === "string",
				)
			: [],
		expiresAtMs:
			typeof row.expiresAt === "number"
				? row.expiresAt
				: Date.parse(String(row.expiresAt)),
	};
}

/** The grant an approved device code stands for; never the code itself. */
export function deviceGrantId(deviceCode: string): string {
	return `device:${createHash("sha256").update(deviceCode).digest("base64url")}`;
}

/**
 * Record that this person approved this code for this client, in which sign-in, and for which
 * organization when it opens the MCP server. Every way an OAuth grant ends (a ban, a revoked
 * consent, a disabled client, a password reset) removes this row, and the code is then worth
 * nothing. Signing out of the session that approved ends it too, as it ends any other OAuth grant:
 * always before a device has collected, and afterwards unless the device holds a refresh token it
 * was allowed to keep while the person is away (offline_access).
 */
export function bindDeviceGrant(
	db: Database.Database,
	code: Pick<DeviceCodeRow, "deviceCode" | "expiresAtMs">,
	userId: string,
	clientId: string,
	sessionId: string,
	organizationId?: string,
): void {
	db.prepare(
		`INSERT OR REPLACE INTO ancharr_oauth_code_grants
			(authorizationCodeId, userId, clientId, sessionId, expiresAt, organizationId)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	).run(
		deviceGrantId(code.deviceCode),
		userId,
		clientId,
		sessionId,
		code.expiresAtMs,
		organizationId ?? null,
	);
}

export function unbindDeviceGrant(
	db: Database.Database,
	deviceCode: string,
): void {
	db.prepare(
		"DELETE FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ?",
	).run(deviceGrantId(deviceCode));
}

export function hasDeviceGrant(
	db: Database.Database,
	deviceCode: string,
	userId: string,
	clientId: string,
): boolean {
	return !!db
		.prepare(
			"SELECT 1 FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ? AND userId = ? AND clientId = ?",
		)
		.get(deviceGrantId(deviceCode), userId, clientId);
}

/** The grants of this person's approved codes that no device has collected yet. */
export function pendingDeviceGrantIds(
	db: Database.Database,
	userId: string,
): Set<string> {
	if (!hasTable(db, "deviceCode")) return new Set();
	const rows = db
		.prepare("SELECT deviceCode FROM deviceCode WHERE userId = ?")
		.all(userId) as { deviceCode: string }[];
	return new Set(rows.map((row) => deviceGrantId(row.deviceCode)));
}

/** An account that could approve a device now: not banned, not a guest, still in an organization. */
const couldApprove = `u.banned IS NOT 1 AND u.isAnonymous IS NOT 1
	AND EXISTS (SELECT 1 FROM member m WHERE m.userId = u.id)`;

/**
 * An approved code is collected only while the approval behind it still stands: an account that
 * could approve one now and, for OAuth tokens, the grant the approval made. A code given to a
 * registered OAuth client is never collected as a session, whichever plugin is running: the plain
 * one, which a server runs once scoped device access is switched off, would not refuse it. The
 * plugin answers every other state itself.
 */
export function assertDeviceApprovalStands(
	db: Database.Database,
	deviceCode: unknown,
	asSession: boolean,
): void {
	if (typeof deviceCode !== "string") return;
	const row = readDeviceCode(db, "deviceCode", deviceCode);
	if (asSession && row?.oauthClientId)
		throw refused(
			"invalid_grant",
			"This device code must be exchanged at the OAuth token endpoint",
		);
	if (!row || row.status !== "approved") return;
	if (
		row.userId &&
		db
			.prepare(`SELECT 1 FROM "user" u WHERE u.id = ? AND ${couldApprove}`)
			.get(row.userId) &&
		(!row.oauthClientId ||
			hasDeviceGrant(db, deviceCode, row.userId, row.oauthClientId))
	)
		return;
	db.prepare("DELETE FROM deviceCode WHERE id = ?").run(row.id);
	throw refused("access_denied", "Access denied");
}

/**
 * Runs when a device code has become a session, before its token leaves the server. Between the
 * check above and the session being stored the code is spent, so a person who loses their last
 * organization in that moment has no code left for the triggers to delete. In one transaction the
 * session is kept only for an account that could still approve; otherwise it is deleted, and the
 * caller delivers nothing.
 */
export function settleDeviceSession(
	db: Database.Database,
	token: string,
): boolean {
	return db
		.transaction(() => {
			const stands = !!db
				.prepare(
					`SELECT 1 FROM session s JOIN "user" u ON u.id = s.userId
					 WHERE s.token = ? AND ${couldApprove}`,
				)
				.get(token);
			if (!stands) db.prepare("DELETE FROM session WHERE token = ?").run(token);
			return stands;
		})
		.immediate();
}

/**
 * Runs when a device code has become OAuth tokens, before they leave the server. The precheck
 * above cannot stop a grant ending while the tokens are made, and a stored token made for a device
 * names no grant. So in one transaction each stored token joins the approval's grant, and whatever
 * ends the grant from then on ends it. When the grant is already gone, or a token the provider
 * stored is not found to join it, the tokens are deleted and the caller delivers nothing. A stored
 * access token also joins the sign-in that approved it and ends with it, like one issued for an
 * authorization code. A signed access token is not stored, so the caller names none: it names the
 * grant itself and is held to it on every use.
 */
export function settleDeviceTokens(
	db: Database.Database,
	deviceCode: string,
	/** Digests of the tokens the provider stored for this exchange. */
	stored: { access?: string; refresh?: string },
): boolean {
	const grantId = deviceGrantId(deviceCode);
	return db
		.transaction(() => {
			const grant = db
				.prepare(
					"SELECT userId, clientId, sessionId FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ?",
				)
				.get(grantId) as
				| { userId: string; clientId: string; sessionId: string | null }
				| undefined;
			const joined =
				!!grant &&
				(stored.access === undefined ||
					db
						.prepare(
							"UPDATE oauthAccessToken SET authorizationCodeId = ?, sessionId = (SELECT id FROM session WHERE id = ?) WHERE token = ? AND userId = ? AND clientId = ?",
						)
						.run(
							grantId,
							grant.sessionId,
							stored.access,
							grant.userId,
							grant.clientId,
						).changes === 1) &&
				(stored.refresh === undefined ||
					db
						.prepare(
							"UPDATE oauthRefreshToken SET authorizationCodeId = ? WHERE token = ? AND userId = ? AND clientId = ?",
						)
						.run(grantId, stored.refresh, grant.userId, grant.clientId)
						.changes === 1);
			if (!joined) {
				if (stored.access !== undefined)
					db.prepare("DELETE FROM oauthAccessToken WHERE token = ?").run(
						stored.access,
					);
				if (stored.refresh !== undefined)
					db.prepare("DELETE FROM oauthRefreshToken WHERE token = ?").run(
						stored.refresh,
					);
			}
			return joined;
		})
		.immediate();
}

/**
 * The device code a request tries to collect on, at either token endpoint; undefined for every
 * other request. The checks before and after the exchange both ask here, so they cannot disagree
 * about which requests are device exchanges. The provider trims grant_type, so this does too.
 */
export function deviceCodeExchange(path: string, body: unknown): unknown {
	if (!isRecord(body)) return undefined;
	const grant = body.grant_type;
	return path === "/device/token" ||
		(path === "/oauth2/token" &&
			typeof grant === "string" &&
			grant.trim() === deviceCodeGrantType)
		? (body.device_code ?? null)
		: undefined;
}

/**
 * A ban, or losing the last organization, ends every code a person approved or was reviewing,
 * whichever code path does it. Nothing brings a code back: not an unban, not a new membership.
 */
export function installDeviceCodeGuards(db: Database.Database): void {
	if (!hasTable(db, "deviceCode")) return;
	db.exec(`
		DROP TRIGGER IF EXISTS ancharr_end_banned_device_codes;
		CREATE TRIGGER ancharr_end_banned_device_codes AFTER UPDATE OF banned ON "user"
		WHEN NEW.banned = 1
		BEGIN DELETE FROM deviceCode WHERE userId = NEW.id; END;
		DROP TRIGGER IF EXISTS ancharr_end_memberless_device_codes;
		CREATE TRIGGER ancharr_end_memberless_device_codes AFTER DELETE ON member
		WHEN NOT EXISTS (SELECT 1 FROM member WHERE userId = OLD.userId)
		BEGIN DELETE FROM deviceCode WHERE userId = OLD.userId; END;
	`);
}

/** The longest a device is ever told to wait between two polls. */
const slowestPollMs = 60_000;

/**
 * RFC 8628 section 3.5: a device told to slow down waits five seconds longer from then on. The
 * server keeps that count itself, so a device that ignores it only hears slow_down again.
 */
export function slowDeviceCodePolling(
	db: Database.Database,
	deviceCode: unknown,
): void {
	if (typeof deviceCode !== "string" || !hasTable(db, "deviceCode")) return;
	db.prepare(
		"UPDATE deviceCode SET pollingInterval = MIN(COALESCE(pollingInterval, 5000) + 5000, ?) WHERE deviceCode = ?",
	).run(slowestPollMs, deviceCode);
}

/** Whatever ends a person's delegated access also ends the codes they approved or were reviewing. */
export function revokeUserDeviceCodes(
	db: Database.Database,
	userId: string,
): void {
	if (!hasTable(db, "deviceCode")) return;
	db.prepare("DELETE FROM deviceCode WHERE userId = ?").run(userId);
}

/** Forget codes ten minutes after they ran out; until then a late device still hears expired_token. */
export function pruneExpiredDeviceCodes(
	db: Database.Database,
	nowMs = Date.now(),
): void {
	if (!hasTable(db, "deviceCode")) return;
	const cutoffMs = nowMs - 600_000;
	db.prepare(
		`DELETE FROM deviceCode WHERE
			(typeof(expiresAt) IN ('integer', 'real') AND expiresAt <= ?)
			OR (typeof(expiresAt) = 'text' AND expiresAt <= ?)`,
	).run(cutoffMs, new Date(cutoffMs).toISOString());
}

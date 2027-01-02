import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

import * as schema from "./schema.ts";
import {
	currentOrganization,
	HOME_ORGANIZATION,
	runInOrganization,
} from "./tenant.ts";

export { currentOrganization, HOME_ORGANIZATION, runInOrganization };

export const dbPath = path.resolve(
	process.env.DATABASE_URL || "./data/ancharr.db",
);

function openFile(file: string) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const connection = new Database(file);
	connection.pragma("journal_mode = WAL");
	connection.pragma("foreign_keys = ON");
	return connection;
}

/**
 * The main database, whichever organization is current: accounts, sessions, organizations, API keys
 * and sign-in settings. The home organization's own data is in it too.
 */
export const controlSqlite = openFile(dbPath);

/**
 * Ensures all of Ancharr's own tables exist on cold start. Knowledge lives in AKB, never here
 * (works seamlessly alongside Drizzle migrations for zero-config self-hosting).
 */
function createTables(sqlite: Database.Database): void {
	sqlite.exec(`
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    driver TEXT NOT NULL,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS ai_settings (
    id TEXT PRIMARY KEY DEFAULT 'default',
    provider TEXT NOT NULL DEFAULT 'ollama',
    model TEXT NOT NULL DEFAULT 'llama3.2',
    cloud_context_allowed INTEGER NOT NULL DEFAULT 0,
    api_key_enc TEXT,
    base_url TEXT,
    reasoning TEXT,
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS ai_threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'New Homelab Session',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS ai_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES ai_threads(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    parts_json TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    events_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(user_id);

  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    version INTEGER NOT NULL,
    actor TEXT NOT NULL,
    target TEXT NOT NULL,
    revision TEXT NOT NULL,
    input_json TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    plan_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    result_json TEXT,
    agent_key_id TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS jobs_pending_key ON jobs(idempotency_key) WHERE status = 'pending';

  CREATE TABLE IF NOT EXISTS provider_write_grants (
    provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
    capability TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at INTEGER NOT NULL
  );

  -- An administrator's yes or no to "is this your proxy?", for one address and the container at it.
  CREATE TABLE IF NOT EXISTS proxy_answers (
    address TEXT PRIMARY KEY,
    container TEXT NOT NULL,
    trusted INTEGER NOT NULL,
    answered_by TEXT NOT NULL,
    answered_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS job_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    resource_id TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS routine_settings (
    id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    interval_minutes INTEGER NOT NULL,
    next_at INTEGER,
    last_run_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS routine_checks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    severity TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    match_json TEXT NOT NULL,
    when_json TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS findings (
    fingerprint TEXT PRIMARY KEY,
    routine TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    subject_json TEXT NOT NULL,
    source TEXT NOT NULL,
    ask TEXT NOT NULL,
    status TEXT NOT NULL,
    acknowledged_at INTEGER,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS findings_status ON findings (status, routine);

  CREATE TABLE IF NOT EXISTS routine_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    routine TEXT NOT NULL,
    trigger TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    found INTEGER NOT NULL,
    opened INTEGER NOT NULL,
    resolved INTEGER NOT NULL,
    ok INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS checkups (
    id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    headline TEXT NOT NULL,
    report_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS checkups_history_idx ON checkups(started_at, id);

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    args_json TEXT NOT NULL DEFAULT '{}',
    outcome TEXT NOT NULL,
    detail TEXT,
    created_at INTEGER DEFAULT (unixepoch()),
    user_id TEXT
  );
  -- Whose change a finding is about is looked up here for each finding.
  CREATE INDEX IF NOT EXISTS audit_log_target ON audit_log(target);

  CREATE TABLE IF NOT EXISTS discovery_runs (
    id TEXT PRIMARY KEY,
    scope_json TEXT NOT NULL,
    budget_json TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    error TEXT,
    started_at TEXT,
    finished_at TEXT,
    heartbeat_at TEXT,
    claim TEXT,
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS discovery_observations (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES discovery_runs(id) ON DELETE CASCADE,
    ip TEXT NOT NULL,
    port INTEGER,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    truncated INTEGER NOT NULL DEFAULT 0,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS discovery_observations_run ON discovery_observations(run_id);

  CREATE TABLE IF NOT EXISTS discovery_candidates (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES discovery_runs(id) ON DELETE CASCADE,
    ip TEXT NOT NULL,
    port INTEGER NOT NULL,
    host TEXT NOT NULL DEFAULT '',
    driver TEXT,
    service TEXT,
    name TEXT NOT NULL,
    confidence REAL NOT NULL,
    evidence_json TEXT NOT NULL,
    needs_credential INTEGER NOT NULL,
    scheme TEXT,
    tls_key TEXT,
    lead_json TEXT,
    possible_json TEXT,
    specific INTEGER NOT NULL DEFAULT 0,
    changed INTEGER NOT NULL DEFAULT 0,
    previous_tls_key TEXT,
    not_seen_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS discovery_candidates_target ON discovery_candidates(run_id, ip, port, host);

  CREATE TABLE IF NOT EXISTS discovery_leads (
    run_id TEXT NOT NULL REFERENCES discovery_runs(id) ON DELETE CASCADE,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL,
    in_scope INTEGER NOT NULL,
    addresses_json TEXT NOT NULL DEFAULT '[]',
    probe TEXT,
    PRIMARY KEY (run_id, host, port)
  );

  CREATE TABLE IF NOT EXISTS discovery_hosts (
    run_id TEXT NOT NULL REFERENCES discovery_runs(id) ON DELETE CASCADE,
    ip TEXT NOT NULL,
    state TEXT NOT NULL,
    mac TEXT,
    PRIMARY KEY (run_id, ip)
  );

  CREATE TABLE IF NOT EXISTS contact_exceptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cidr TEXT NOT NULL,
    added_by TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    lifted_at INTEGER
  );
  -- Raised with every change to the approved ranges or exceptions. The server build loads its code
  -- more than once, so a scan learns of a change from here and never from its own copy's memory.
  CREATE TABLE IF NOT EXISTS contact_rules (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO contact_rules (id, version) VALUES (1, 0);
  CREATE UNIQUE INDEX IF NOT EXISTS contact_exceptions_active ON contact_exceptions(cidr) WHERE lifted_at IS NULL;
`);
}

/**
 * Ensure Ancharr's dynamic auth configuration, OAuth provider registry, and shared rate-limit
 * tables exist in `db`. Centralized here so fresh and upgraded databases share an identical schema.
 */
export function ensureAuthAuxTables(dbConn: Database.Database): void {
	dbConn.exec(`
		CREATE TABLE IF NOT EXISTS ancharr_oauth_providers (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			kind TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 0,
			validated_at INTEGER,
			config_json TEXT NOT NULL,
			secret_sealed TEXT,
			created_at INTEGER NOT NULL DEFAULT (unixepoch()),
			updated_at INTEGER NOT NULL DEFAULT (unixepoch())
		);

		CREATE TABLE IF NOT EXISTS ancharr_auth_settings (
			id TEXT PRIMARY KEY CHECK (id = 'default'),
			config_json TEXT NOT NULL DEFAULT '{}',
			secrets_sealed TEXT,
			updated_at INTEGER NOT NULL DEFAULT (unixepoch())
		);

		CREATE TABLE IF NOT EXISTS ancharr_rate_limit (
			bucket TEXT NOT NULL,
			key TEXT NOT NULL,
			window_start INTEGER NOT NULL,
			count INTEGER NOT NULL,
			PRIMARY KEY (bucket, key)
		);
		CREATE INDEX IF NOT EXISTS idx_ancharr_rate_limit_start
			ON ancharr_rate_limit (bucket, window_start);
	`);
}

ensureAuthAuxTables(controlSqlite);

/**
 * SQLite's ALTER TABLE ADD COLUMN cannot add UNIQUE constraints and emits default values
 * differently from CREATE TABLE. After Better Auth upgrades a 0.3.1 / 0.4.0 "user" table,
 * rebuild it atomically when its unique autoindexes or isAnonymous default diverge from a fresh DB.
 */
export function reconcileUpgradedUserTable(dbConn: Database.Database): void {
	const cols = dbConn
		.prepare("SELECT name, dflt_value FROM pragma_table_info('user')")
		.all() as Array<{ name: string; dflt_value: string | null }>;
	if (cols.length === 0) return;

	const indexes = dbConn
		.prepare("SELECT name, \"unique\", origin FROM pragma_index_list('user')")
		.all() as Array<{ name: string; unique: number; origin: string }>;
	const uniqueAutoCols = new Set<string>();
	for (const idx of indexes) {
		if (idx.unique !== 1 || idx.origin !== "u") continue;
		const idxCols = dbConn
			.prepare("SELECT name FROM pragma_index_info(?)")
			.all(idx.name) as Array<{ name: string | null }>;
		if (idxCols.length === 1 && idxCols[0]?.name) {
			uniqueAutoCols.add(idxCols[0].name);
		}
	}

	const isAnonCol = cols.find((col) => col.name === "isAnonymous");
	const exactMatch =
		uniqueAutoCols.has("email") &&
		uniqueAutoCols.has("phoneNumber") &&
		uniqueAutoCols.has("username") &&
		isAnonCol !== undefined &&
		isAnonCol.dflt_value === null;
	if (exactMatch) return;

	const targetCols = [
		"id",
		"name",
		"email",
		"emailVerified",
		"image",
		"createdAt",
		"updatedAt",
		"phoneNumber",
		"phoneNumberVerified",
		"username",
		"displayUsername",
		"isAnonymous",
		"role",
		"banned",
		"banReason",
		"banExpires",
		"twoFactorEnabled",
	];
	const existingNames = new Set(cols.map((col) => col.name));
	const copyCols = targetCols.filter((name) => existingNames.has(name));
	const quotedCols = copyCols.map((name) => `"${name}"`).join(", ");

	dbConn.pragma("foreign_keys = OFF");
	try {
		dbConn
			.transaction(() => {
				dbConn.exec(`
					CREATE TABLE "user_reconcile_tmp" (
						"id" text not null primary key,
						"name" text not null,
						"email" text not null unique,
						"emailVerified" integer not null,
						"image" text,
						"createdAt" date not null,
						"updatedAt" date not null,
						"phoneNumber" text unique,
						"phoneNumberVerified" integer,
						"username" text unique,
						"displayUsername" text,
						"isAnonymous" integer,
						"role" text,
						"banned" integer,
						"banReason" text,
						"banExpires" date,
						"twoFactorEnabled" integer
					);
					INSERT INTO "user_reconcile_tmp" (${quotedCols})
					SELECT ${quotedCols} FROM "user";
					DROP TABLE "user";
					ALTER TABLE "user_reconcile_tmp" RENAME TO "user";
				`);
			})
			.immediate();
	} finally {
		dbConn.pragma("foreign_keys = ON");
	}
}

/** Bring tables of an earlier version up to date. */
function upgradeTables(sqlite: Database.Database): void {
	// The list of approved ranges. A stored scan is not an approval, so the first start carries over
	// only the ranges of completed setup runs that a current owner started.
	sqlite
		.transaction(() => {
			const has = (table: string) =>
				sqlite
					.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
					.get(table) !== undefined;
			if (has("approved_ranges")) return;
			sqlite.exec(`
  CREATE TABLE approved_ranges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cidr TEXT NOT NULL,
    kind TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    approved_at INTEGER NOT NULL,
    withdrawn_at INTEGER
  );
  CREATE UNIQUE INDEX approved_ranges_active ON approved_ranges(cidr) WHERE withdrawn_at IS NULL;
`);
			if (!has("setup_runs") || !has("user")) return;
			sqlite.exec(`
  INSERT INTO approved_ranges (cidr, kind, approved_by, approved_at)
  SELECT range.value,
    CASE WHEN range.value LIKE '100.%' THEN 'tailscale' ELSE 'lan' END,
    run.user_id,
    MAX(run.created_at)
  FROM setup_runs AS run
  JOIN "user" AS owner ON owner.id = run.user_id
  JOIN json_each(
    CASE WHEN json_valid(run.scope_json) THEN run.scope_json ELSE '{}' END, '$.ranges'
  ) AS range
  WHERE run.status = 'completed'
    AND range.type = 'text'
    AND ',' || REPLACE(COALESCE(owner.role, ''), ' ', '') || ',' LIKE '%,admin,%'
    AND NOT COALESCE(owner.banned, 0)
  GROUP BY range.value;
`);
		})
		.immediate();

	// Existing installations must opt in again before any household data leaves the hub.
	sqlite
		.transaction(() => {
			if (
				!sqlite
					.prepare(
						"SELECT 1 FROM pragma_table_info('ai_settings') WHERE name='cloud_context_allowed'",
					)
					.get()
			) {
				sqlite.exec(
					"ALTER TABLE ai_settings ADD COLUMN cloud_context_allowed INTEGER NOT NULL DEFAULT 0",
				);
			}
			if (
				!sqlite
					.prepare(
						"SELECT 1 FROM pragma_table_info('audit_log') WHERE name='user_id'",
					)
					.get()
			) {
				sqlite.exec("ALTER TABLE audit_log ADD COLUMN user_id TEXT");
			}
			if (
				!sqlite
					.prepare(
						"SELECT 1 FROM pragma_table_info('ai_settings') WHERE name='reasoning'",
					)
					.get()
			) {
				sqlite.exec("ALTER TABLE ai_settings ADD COLUMN reasoning TEXT");
			}
			// Older proposals keep a null issuer and their original approval hashes.
			if (
				!sqlite
					.prepare(
						"SELECT 1 FROM pragma_table_info('jobs') WHERE name='agent_key_id'",
					)
					.get()
			) {
				sqlite.exec("ALTER TABLE jobs ADD COLUMN agent_key_id TEXT");
			}
			// Discovery tables created before these columns (integrate builds of 0.4.0).
			const added: [table: string, column: string, type: string][] = [
				["discovery_runs", "heartbeat_at", "TEXT"],
				["discovery_runs", "claim", "TEXT"],
				["discovery_candidates", "specific", "INTEGER NOT NULL DEFAULT 0"],
				["discovery_candidates", "changed", "INTEGER NOT NULL DEFAULT 0"],
				["discovery_candidates", "previous_tls_key", "TEXT"],
				["discovery_candidates", "not_seen_at", "TEXT"],
				["discovery_hosts", "mac", "TEXT"],
			];
			for (const [table, column, type] of added)
				if (
					!sqlite
						.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`)
						.get(column)
				)
					sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
		})
		.immediate();
}

function connect(sqlite: Database.Database) {
	return { sqlite, db: drizzle(sqlite, { schema }) };
}
type Connection = ReturnType<typeof connect>;
type DatabaseSetup = (sqlite: Database.Database) => void;
interface SharedDatabases {
	connections: Map<string, Connection>;
	setups: DatabaseSetup[];
	retired: Set<string>;
}

// Nitro's route and plugin copies share connections, setup callbacks and deletion tombstones.
const registryKey = Symbol.for("ancharr.organizationDatabases");
const registry = globalThis as { [registryKey]?: SharedDatabases };
registry[registryKey] ??= {
	connections: new Map(),
	setups: [],
	retired: new Set(),
};
const { connections: others, setups, retired } = registry[registryKey];

const home = connect(controlSqlite);

/** Create a module's own tables: now in every open database, later in each one that opens. */
export function onDatabaseOpen(
	setup: (sqlite: Database.Database) => void,
): void {
	setups.push(setup);
	for (const { sqlite } of [home, ...others.values()]) setup(sqlite);
}
onDatabaseOpen(createTables);
onDatabaseOpen(upgradeTables);

/** The database file of the current organization. Its knowledge and backups are beside it. */
export function organizationDbPath(id = currentOrganization()): string {
	return id === HOME_ORGANIZATION
		? dbPath
		: path.join(path.dirname(dbPath), "organizations", id, "ancharr.db");
}

function connection(): Connection {
	const id = currentOrganization();
	if (id === HOME_ORGANIZATION) return home;
	const file = organizationDbPath(id);
	// Deletion starts before the control row goes away: no copy may keep using a cached handle.
	if (retired.has(file)) throw new Error("This organization no longer exists");
	const known = others.get(file);
	if (known) return known;
	// Work left over from a deleted organization must not start its database again.
	if (!organizationIds().includes(id))
		throw new Error("This organization no longer exists");
	const sqlite = openFile(file);
	try {
		for (const setup of setups) setup(sqlite);
	} catch (error) {
		sqlite.close();
		throw error;
	}
	const opened = connect(sqlite);
	others.set(file, opened);
	return opened;
}

/** Every organization, the home one first. Background work runs once in each. */
export function organizationIds(): string[] {
	const exists = controlSqlite
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type='table' AND name='organization'",
		)
		.get();
	const ids = exists
		? controlSqlite
				.prepare<[string], string>(
					"SELECT id FROM organization WHERE id <> ? ORDER BY createdAt, id",
				)
				.pluck()
				.all(HOME_ORGANIZATION)
		: [];
	return [HOME_ORGANIZATION, ...ids];
}

/** Do the same work for every organization. One that fails stops no other, and is reported last. */
export async function inEveryOrganization(work: () => unknown): Promise<void> {
	const results = await Promise.allSettled(
		organizationIds().map((id) =>
			runInOrganization(id, async () => {
				await work();
			}),
		),
	);
	for (const result of results)
		if (result.status === "rejected") throw result.reason;
}

/** Stop every module copy from using an organization before its control row is deleted. */
export function retireOrganization(id: string): void {
	retired.add(organizationDbPath(id));
}

/** Close a deleted organization's database. Its files stay on disk. */
export function closeOrganization(id: string): void {
	retireOrganization(id);
	const file = organizationDbPath(id);
	others.get(file)?.sqlite.close();
	others.delete(file);
}

/** Stands for the current organization's connection, chosen anew at each use. */
function current<T extends object>(first: T, pick: () => T): T {
	return new Proxy(first, {
		get(_, name) {
			const target = pick();
			const value: unknown = Reflect.get(target, name, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/**
 * The current organization's data. Never keep a statement prepared from it in a module variable:
 * it would belong to one organization for good.
 */
export const sqlite = current(home.sqlite, () => connection().sqlite);
export const db = current(home.db, () => connection().db);

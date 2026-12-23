import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

import * as schema from "./schema.ts";

export const dbPath = path.resolve(
	process.env.DATABASE_URL || "./data/ancharr.db",
);
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const sqlite = new Database(dbPath);
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");

/**
 * Ensures all Ancharr core & Knowledge Base tables exist on cold start
 * (works seamlessly alongside Drizzle migrations for zero-config self-hosting).
 */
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

  CREATE TABLE IF NOT EXISTS kb_networks (
    id TEXT PRIMARY KEY DEFAULT 'primary',
    owner TEXT NOT NULL DEFAULT '',
    domain TEXT NOT NULL DEFAULT '',
    subnet TEXT NOT NULL DEFAULT '',
    gateway_ip TEXT NOT NULL DEFAULT '',
    gateway_device TEXT DEFAULT '',
    dhcp_pool TEXT DEFAULT '',
    primary_dns TEXT DEFAULT '',
    secondary_dns TEXT DEFAULT '',
    dns_provider TEXT DEFAULT '',
    wildcard_target TEXT DEFAULT '',
    ssl_summary TEXT DEFAULT '',
    port_forwards_json TEXT NOT NULL DEFAULT '[]',
    tailscale_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    ip TEXT NOT NULL,
    alias_ips_json TEXT NOT NULL DEFAULT '[]',
    mac TEXT,
    os TEXT,
    admin_url TEXT,
    ssh_command TEXT,
    status TEXT NOT NULL DEFAULT 'online',
    status_note TEXT DEFAULT '',
    hardware_json TEXT NOT NULL DEFAULT '{}',
    probe_json TEXT NOT NULL DEFAULT '{}',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_volumes (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    raid TEXT NOT NULL DEFAULT '',
    filesystem TEXT DEFAULT '',
    capacity TEXT DEFAULT '',
    state TEXT NOT NULL DEFAULT 'healthy',
    note TEXT DEFAULT '',
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_drives (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    bay TEXT NOT NULL,
    dev TEXT DEFAULT '',
    model TEXT DEFAULT '',
    size TEXT DEFAULT '',
    serial TEXT DEFAULT '',
    pool TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'healthy',
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS services (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
    ip TEXT NOT NULL,
    port INTEGER NOT NULL,
    domain TEXT,
    url TEXT NOT NULL,
    container_name TEXT,
    probe_json TEXT NOT NULL DEFAULT '{}',
    description TEXT DEFAULT '',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_links (
    id TEXT PRIMARY KEY,
    from_host_id TEXT NOT NULL,
    to_host_id TEXT NOT NULL,
    label TEXT NOT NULL,
    link_type TEXT NOT NULL DEFAULT 'network',
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_facts (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    content TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'seed',
    confidence TEXT NOT NULL DEFAULT 'verified',
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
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
`);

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
	})
	.immediate();

export const db = drizzle(sqlite, { schema });

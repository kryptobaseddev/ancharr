CREATE TABLE "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);

CREATE TABLE ai_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES ai_threads(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    parts_json TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
  );

CREATE TABLE ai_settings (
    id TEXT PRIMARY KEY DEFAULT 'default',
    provider TEXT NOT NULL DEFAULT 'ollama',
    model TEXT NOT NULL DEFAULT 'llama3.2',
    cloud_context_allowed INTEGER NOT NULL DEFAULT 0,
    api_key_enc TEXT,
    base_url TEXT,
    updated_at INTEGER DEFAULT (unixepoch())
  );

CREATE TABLE ai_threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'New Homelab Session',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

CREATE TABLE ancharr_owner_setup (id INTEGER PRIMARY KEY CHECK (id = 1), claimed_at INTEGER NOT NULL DEFAULT (unixepoch()));

CREATE TABLE "apikey" ("id" text not null primary key, "configId" text not null, "name" text, "start" text, "referenceId" text not null, "prefix" text, "key" text not null, "refillInterval" integer, "refillAmount" integer, "lastRefillAt" date, "enabled" integer, "rateLimitEnabled" integer, "rateLimitTimeWindow" integer, "rateLimitMax" integer, "requestCount" integer, "remaining" integer, "lastRequest" date, "expiresAt" date, "createdAt" date not null, "updatedAt" date not null, "permissions" text, "metadata" text);

CREATE TABLE audit_log (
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

CREATE TABLE findings (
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

CREATE TABLE hosts (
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

CREATE TABLE job_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    resource_id TEXT,
    created_at INTEGER NOT NULL
  );

CREATE TABLE jobs (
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

CREATE TABLE kb_drives (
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

CREATE TABLE kb_facts (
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

CREATE TABLE kb_links (
    id TEXT PRIMARY KEY,
    from_host_id TEXT NOT NULL,
    to_host_id TEXT NOT NULL,
    label TEXT NOT NULL,
    link_type TEXT NOT NULL DEFAULT 'network',
    updated_at INTEGER DEFAULT (unixepoch())
  );

CREATE TABLE kb_networks (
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

CREATE TABLE kb_volumes (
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

CREATE TABLE "passkey" ("id" text not null primary key, "name" text, "publicKey" text not null, "userId" text not null references "user" ("id") on delete cascade, "credentialID" text not null, "counter" integer not null, "deviceType" text not null, "backedUp" integer not null, "transports" text, "createdAt" date, "aaguid" text);

CREATE TABLE provider_write_grants (
    provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
    capability TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    granted_by TEXT NOT NULL,
    granted_at INTEGER NOT NULL
  );

CREATE TABLE providers (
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

CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    events_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

CREATE TABLE routine_checks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    severity TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    match_json TEXT NOT NULL,
    when_json TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

CREATE TABLE routine_runs (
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

CREATE TABLE routine_settings (
    id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    interval_minutes INTEGER NOT NULL,
    next_at INTEGER,
    last_run_at INTEGER
  );

CREATE TABLE services (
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

CREATE TABLE "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade, "impersonatedBy" text);

CREATE TABLE "twoFactor" ("id" text not null primary key, "secret" text not null, "backupCodes" text not null, "userId" text not null references "user" ("id") on delete cascade, "verified" integer, "failedVerificationCount" integer, "lockedUntil" date);

CREATE TABLE "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "role" text, "banned" integer, "banReason" text, "banExpires" date, "twoFactorEnabled" integer);

CREATE TABLE "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);

CREATE INDEX "account_userId_idx" on "account" ("userId");

CREATE INDEX "apikey_configId_idx" on "apikey" ("configId");

CREATE INDEX "apikey_key_idx" on "apikey" ("key");

CREATE INDEX "apikey_referenceId_idx" on "apikey" ("referenceId");

CREATE INDEX findings_status ON findings (status, routine);

CREATE UNIQUE INDEX jobs_pending_key ON jobs(idempotency_key) WHERE status = 'pending';

CREATE INDEX "passkey_credentialID_idx" on "passkey" ("credentialID");

CREATE INDEX "passkey_userId_idx" on "passkey" ("userId");

CREATE INDEX push_subscriptions_user_idx ON push_subscriptions(user_id);

CREATE INDEX "session_userId_idx" on "session" ("userId");

CREATE INDEX "twoFactor_secret_idx" on "twoFactor" ("secret");

CREATE INDEX "twoFactor_userId_idx" on "twoFactor" ("userId");

CREATE INDEX "verification_identifier_idx" on "verification" ("identifier");

CREATE TRIGGER ancharr_keep_admin_delete BEFORE DELETE ON "user"
		WHEN (OLD.banned IS NOT 1 AND (',' || REPLACE(COALESCE(OLD.role, ''), ' ', '') || ',') LIKE '%,admin,%') AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id <> OLD.id AND (u.banned IS NOT 1 AND (',' || REPLACE(COALESCE(u.role, ''), ' ', '') || ',') LIKE '%,admin,%')) BEGIN SELECT RAISE(ABORT, 'Keep at least one active admin'); END;

CREATE TRIGGER ancharr_keep_admin_update BEFORE UPDATE OF role, banned ON "user"
		WHEN (OLD.banned IS NOT 1 AND (',' || REPLACE(COALESCE(OLD.role, ''), ' ', '') || ',') LIKE '%,admin,%') AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id <> OLD.id AND (u.banned IS NOT 1 AND (',' || REPLACE(COALESCE(u.role, ''), ' ', '') || ',') LIKE '%,admin,%')) AND NOT (NEW.banned IS NOT 1 AND (',' || REPLACE(COALESCE(NEW.role, ''), ' ', '') || ',') LIKE '%,admin,%') BEGIN SELECT RAISE(ABORT, 'Keep at least one active admin'); END;

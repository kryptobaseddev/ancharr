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
    reasoning TEXT,
    updated_at INTEGER DEFAULT (unixepoch())
  );

CREATE TABLE ai_threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'New Homelab Session',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

CREATE TABLE ancharr_notices (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, count INTEGER NOT NULL, detail_json TEXT NOT NULL, file_json TEXT, dismissed_at INTEGER);

CREATE TABLE ancharr_owner_setup (id INTEGER PRIMARY KEY CHECK (id = 1), claimed_at INTEGER NOT NULL DEFAULT (unixepoch()));

CREATE TABLE "apikey" ("id" text not null primary key, "configId" text not null, "name" text, "start" text, "referenceId" text not null, "prefix" text, "key" text not null, "refillInterval" integer, "refillAmount" integer, "lastRefillAt" date, "enabled" integer, "rateLimitEnabled" integer, "rateLimitTimeWindow" integer, "rateLimitMax" integer, "requestCount" integer, "remaining" integer, "lastRequest" date, "expiresAt" date, "createdAt" date not null, "updatedAt" date not null, "permissions" text, "metadata" text);

CREATE TABLE approved_ranges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cidr TEXT NOT NULL,
    kind TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    approved_at INTEGER NOT NULL,
    withdrawn_at INTEGER
  );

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

CREATE TABLE contact_exceptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cidr TEXT NOT NULL,
    added_by TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    lifted_at INTEGER
  );

CREATE TABLE contact_rules (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL
  );

CREATE TABLE curator_declined (
    key TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );

CREATE TABLE curator_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    level TEXT NOT NULL,
    drift_key TEXT NOT NULL,
    step TEXT,
    text TEXT NOT NULL,
    reported_json TEXT NOT NULL DEFAULT '[]'
  );

CREATE TABLE curator_lease (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    run_id TEXT NOT NULL,
    until INTEGER NOT NULL
  );

CREATE TABLE curator_notices (
    key TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );

CREATE TABLE curator_questions (
    key TEXT PRIMARY KEY,
    spec_json TEXT NOT NULL,
    title TEXT NOT NULL,
    why TEXT NOT NULL,
    lines_json TEXT NOT NULL,
    hash TEXT NOT NULL,
    job_id TEXT,
    status TEXT NOT NULL,
    asks INTEGER NOT NULL,
    asked_at INTEGER NOT NULL
  );

CREATE TABLE curator_removed (
    host_id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  );

CREATE TABLE curator_runs (
    id TEXT PRIMARY KEY,
    job TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    note TEXT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    looked_at INTEGER,
    undone_at INTEGER
  );

CREATE TABLE curator_sightings (
    ip TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  );

CREATE TABLE curator_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
  );

CREATE TABLE curator_tokens (
    at INTEGER NOT NULL,
    tokens INTEGER NOT NULL
  );

CREATE TABLE curator_watch (
    host_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL
  );

CREATE TABLE discovery_candidates (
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

CREATE TABLE discovery_hosts (
    run_id TEXT NOT NULL REFERENCES discovery_runs(id) ON DELETE CASCADE,
    ip TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (run_id, ip)
  );

CREATE TABLE discovery_leads (
    run_id TEXT NOT NULL REFERENCES discovery_runs(id) ON DELETE CASCADE,
    host TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL,
    in_scope INTEGER NOT NULL,
    addresses_json TEXT NOT NULL DEFAULT '[]',
    probe TEXT,
    PRIMARY KEY (run_id, host, port)
  );

CREATE TABLE discovery_observations (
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

CREATE TABLE discovery_runs (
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

CREATE TABLE kb_saves (job_id TEXT PRIMARY KEY, until INTEGER NOT NULL);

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

CREATE TABLE "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade, "impersonatedBy" text);

CREATE TABLE setup_changes (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    job_id TEXT,
    status TEXT NOT NULL,
    at INTEGER NOT NULL,
    UNIQUE (run_id, kind, target),
    UNIQUE (run_id, seq)
  );

CREATE TABLE setup_credentials (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    work_id TEXT NOT NULL,
    question_id TEXT,
    driver TEXT NOT NULL,
    base_url TEXT NOT NULL,
    tls_key TEXT,
    source TEXT NOT NULL,
    sealed TEXT,
    created_at INTEGER NOT NULL,
    used_at INTEGER
  );

CREATE TABLE setup_discoveries (
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    discovery_run TEXT NOT NULL,
    PRIMARY KEY (run_id, discovery_run)
  );

CREATE TABLE setup_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    phase TEXT NOT NULL,
    text TEXT NOT NULL,
    data_json TEXT NOT NULL,
    at INTEGER NOT NULL
  );

CREATE TABLE setup_observations (
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    ip TEXT NOT NULL,
    PRIMARY KEY (run_id, id)
  );

CREATE TABLE setup_plans (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    system TEXT NOT NULL,
    summary TEXT NOT NULL,
    action TEXT,
    input_json TEXT NOT NULL DEFAULT 'null',
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    revision TEXT,
    previewed_at INTEGER,
    status TEXT NOT NULL,
    reason TEXT,
    options_json TEXT, job_id TEXT,
    UNIQUE (run_id, key)
  );

CREATE TABLE setup_questions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    batch INTEGER NOT NULL,
    kind TEXT NOT NULL,
    prompt TEXT NOT NULL,
    choices_json TEXT NOT NULL,
    allow_text INTEGER NOT NULL,
    text_purpose TEXT,
    work_id TEXT,
    status TEXT NOT NULL,
    answer_json TEXT,
    credential_json TEXT,
    reported_json TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (run_id, key)
  );

CREATE TABLE setup_revisits (
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    phase TEXT NOT NULL,
    PRIMARY KEY (run_id, phase)
  );

CREATE TABLE setup_runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    status TEXT NOT NULL,
    phase TEXT NOT NULL,
    pause_reason TEXT,
    scope_json TEXT NOT NULL,
    budget_json TEXT NOT NULL,
    usage_json TEXT NOT NULL,
    model INTEGER NOT NULL DEFAULT 0,
    pace TEXT NOT NULL DEFAULT 'normal',
    pace_confirmed INTEGER NOT NULL DEFAULT 0,
    progress_json TEXT,
    phase_state_json TEXT NOT NULL DEFAULT '{}',
    lease_owner TEXT,
    lease_until INTEGER,
    active_since INTEGER,
    progress_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    error TEXT
  , undo_owner TEXT, undo_until INTEGER, undo_from TEXT, undo_change TEXT);

CREATE TABLE setup_steer (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0
  );

CREATE TABLE setup_work (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES setup_runs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    ip TEXT,
    port INTEGER,
    driver TEXT,
    label TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 0,
    detail_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    UNIQUE (run_id, key)
  );

CREATE TABLE "twoFactor" ("id" text not null primary key, "secret" text not null, "backupCodes" text not null, "userId" text not null references "user" ("id") on delete cascade, "verified" integer, "failedVerificationCount" integer, "lockedUntil" date);

CREATE TABLE "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "role" text, "banned" integer, "banReason" text, "banExpires" date, "twoFactorEnabled" integer);

CREATE TABLE "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);

CREATE INDEX "account_userId_idx" on "account" ("userId");

CREATE INDEX "apikey_configId_idx" on "apikey" ("configId");

CREATE INDEX "apikey_key_idx" on "apikey" ("key");

CREATE INDEX "apikey_referenceId_idx" on "apikey" ("referenceId");

CREATE UNIQUE INDEX approved_ranges_active ON approved_ranges(cidr) WHERE withdrawn_at IS NULL;

CREATE UNIQUE INDEX contact_exceptions_active ON contact_exceptions(cidr) WHERE lifted_at IS NULL;

CREATE INDEX curator_events_at ON curator_events (at);

CREATE INDEX curator_runs_started ON curator_runs (started_at);

CREATE UNIQUE INDEX discovery_candidates_target ON discovery_candidates(run_id, ip, port, host);

CREATE INDEX discovery_observations_run ON discovery_observations(run_id);

CREATE INDEX findings_status ON findings (status, routine);

CREATE UNIQUE INDEX jobs_pending_key ON jobs(idempotency_key) WHERE status = 'pending';

CREATE INDEX "passkey_credentialID_idx" on "passkey" ("credentialID");

CREATE INDEX "passkey_userId_idx" on "passkey" ("userId");

CREATE INDEX push_subscriptions_user_idx ON push_subscriptions(user_id);

CREATE INDEX "session_userId_idx" on "session" ("userId");

CREATE INDEX setup_events_run ON setup_events (run_id, seq);

CREATE INDEX setup_runs_status ON setup_runs (status);

CREATE INDEX "twoFactor_secret_idx" on "twoFactor" ("secret");

CREATE INDEX "twoFactor_userId_idx" on "twoFactor" ("userId");

CREATE INDEX "verification_identifier_idx" on "verification" ("identifier");

CREATE TRIGGER ancharr_keep_admin_delete BEFORE DELETE ON "user"
		WHEN (OLD.banned IS NOT 1 AND (',' || REPLACE(COALESCE(OLD.role, ''), ' ', '') || ',') LIKE '%,admin,%') AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id <> OLD.id AND (u.banned IS NOT 1 AND (',' || REPLACE(COALESCE(u.role, ''), ' ', '') || ',') LIKE '%,admin,%')) BEGIN SELECT RAISE(ABORT, 'Keep at least one active admin'); END;

CREATE TRIGGER ancharr_keep_admin_update BEFORE UPDATE OF role, banned ON "user"
		WHEN (OLD.banned IS NOT 1 AND (',' || REPLACE(COALESCE(OLD.role, ''), ' ', '') || ',') LIKE '%,admin,%') AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id <> OLD.id AND (u.banned IS NOT 1 AND (',' || REPLACE(COALESCE(u.role, ''), ' ', '') || ',') LIKE '%,admin,%')) AND NOT (NEW.banned IS NOT 1 AND (',' || REPLACE(COALESCE(NEW.role, ''), ' ', '') || ',') LIKE '%,admin,%') BEGIN SELECT RAISE(ABORT, 'Keep at least one active admin'); END;

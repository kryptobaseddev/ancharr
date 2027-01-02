import { sql } from "drizzle-orm";
import {
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * Pluggable integration providers (DNS, Reverse Proxy, VPN, Media, *arr, Downloaders, Docker, NAS, Home Assistant).
 * Credentials live in `configJson` (server-only; encrypt with ANCHARR_MASTER_KEY before multi-user deployment).
 */
export const providers = sqliteTable("providers", {
	id: text("id").primaryKey(),
	kind: text("kind").notNull(), // 'dns' | 'proxy' | 'vpn' | 'media' | 'arr' | 'downloader' | 'docker' | 'nas' | 'smarthome'
	driver: text("driver").notNull(), // 'technitium' | 'pihole' | 'npm' | 'caddy' | 'tailscale' | 'plex' | 'tautulli' | 'overseerr' | 'radarr' | 'sonarr' | 'lidarr' | 'bazarr' | 'prowlarr' | 'sabnzbd' | 'nzbget' | 'docker' | 'synology' | 'ugreen' | 'home-assistant'
	name: text("name").notNull(),
	baseUrl: text("base_url").notNull(),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	configJson: text("config_json").notNull().default("{}"),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

export const aiSettings = sqliteTable("ai_settings", {
	id: text("id").primaryKey().default("default"),
	provider: text("provider").notNull().default("ollama"),
	model: text("model").notNull().default("llama3.2"),
	cloudContextAllowed: integer("cloud_context_allowed", { mode: "boolean" })
		.notNull()
		.default(false),
	apiKeyEnc: text("api_key_enc"),
	baseUrl: text("base_url"),
	reasoning: text("reasoning"),
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

export const aiThreads = sqliteTable("ai_threads", {
	id: text("id").primaryKey(),
	title: text("title").notNull().default("New Homelab Session"),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

export const aiMessages = sqliteTable("ai_messages", {
	id: text("id").primaryKey(),
	threadId: text("thread_id")
		.notNull()
		.references(() => aiThreads.id, { onDelete: "cascade" }),
	role: text("role").notNull(), // 'user' | 'assistant' | 'system'
	partsJson: text("parts_json").notNull(),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

export const pushSubscriptions = sqliteTable(
	"push_subscriptions",
	{
		endpoint: text("endpoint").primaryKey(),
		userId: text("user_id").notNull(),
		p256dh: text("p256dh").notNull(),
		auth: text("auth").notNull(),
		eventsJson: text("events_json").notNull(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [index("push_subscriptions_user_idx").on(table.userId)],
);

/** A pending proposal is immutable until an owner approves that exact revision. */
export const jobs = sqliteTable(
	"jobs",
	{
		id: text("id").primaryKey(),
		action: text("action").notNull(),
		version: integer("version").notNull(),
		actor: text("actor", { enum: ["ui", "hub-ai", "mcp"] }).notNull(),
		target: text("target").notNull(),
		revision: text("revision").notNull(),
		inputJson: text("input_json").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		planHash: text("plan_hash").notNull().unique(),
		status: text("status", {
			enum: [
				"pending",
				"running",
				"succeeded",
				"failed",
				"unverified",
				"expired",
				"stale",
			],
		})
			.notNull()
			.default("pending"),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		resultJson: text("result_json"),
		/** Issuing MCP key; server-set, never returned to tools or approvals. Null for older rows. */
		agentKeyId: text("agent_key_id"),
	},
	(table) => [
		uniqueIndex("jobs_pending_key")
			.on(table.idempotencyKey)
			.where(sql`status = 'pending'`),
	],
);

/**
 * Admin opt-in for one provider write capability. The grant is void once the connection's
 * address, driver or saved credential changes, because the fingerprint no longer matches.
 */
export const providerWriteGrants = sqliteTable("provider_write_grants", {
	providerId: text("provider_id")
		.primaryKey()
		.references(() => providers.id, { onDelete: "cascade" }),
	capability: text("capability").notNull(),
	fingerprint: text("fingerprint").notNull(),
	grantedBy: text("granted_by").notNull(),
	grantedAt: integer("granted_at", { mode: "timestamp_ms" }).notNull(),
});

/** Step receipts never contain raw action arguments or credentials. */
export const jobSteps = sqliteTable("job_steps", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	jobId: text("job_id")
		.notNull()
		.references(() => jobs.id, { onDelete: "cascade" }),
	name: text("name").notNull(),
	status: text("status").notNull(),
	resourceId: text("resource_id"),
	createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/** Admin cadence and on/off for each built-in routine; absent rows use the defaults. */
export const routineSettings = sqliteTable("routine_settings", {
	id: text("id").primaryKey(),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	intervalMinutes: integer("interval_minutes").notNull(),
	nextAt: integer("next_at", { mode: "timestamp_ms" }),
	lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
});

/** Admin-defined rules over the latest provider readings. */
export const routineChecks = sqliteTable("routine_checks", {
	id: text("id").primaryKey(),
	title: text("title").notNull(),
	severity: text("severity", {
		enum: ["critical", "warning", "info"],
	}).notNull(),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	matchJson: text("match_json").notNull(),
	whenJson: text("when_json").notNull(),
	createdBy: text("created_by").notNull(),
	createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/** One row per distinct problem; it reopens rather than duplicating. */
export const findings = sqliteTable(
	"findings",
	{
		fingerprint: text("fingerprint").primaryKey(),
		routine: text("routine").notNull(),
		severity: text("severity", {
			enum: ["critical", "warning", "info"],
		}).notNull(),
		title: text("title").notNull(),
		detail: text("detail").notNull(),
		subjectJson: text("subject_json").notNull(),
		source: text("source").notNull(),
		ask: text("ask").notNull(),
		status: text("status", { enum: ["open", "resolved"] }).notNull(),
		acknowledgedAt: integer("acknowledged_at", { mode: "timestamp_ms" }),
		firstSeen: integer("first_seen", { mode: "timestamp_ms" }).notNull(),
		lastSeen: integer("last_seen", { mode: "timestamp_ms" }).notNull(),
		resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
	},
	(table) => [index("findings_status").on(table.status, table.routine)],
);

export const routineRuns = sqliteTable("routine_runs", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	routine: text("routine").notNull(),
	trigger: text("trigger", {
		enum: ["scheduled", "manual", "hub-ai", "mcp"],
	}).notNull(),
	startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
	durationMs: integer("duration_ms").notNull(),
	found: integer("found").notNull(),
	opened: integer("opened").notNull(),
	resolved: integer("resolved").notNull(),
	ok: integer("ok", { mode: "boolean" }).notNull(),
});

/** Whole-home checkups (T317): dated snapshots that later routine runs never change. */
export const checkups = sqliteTable(
	"checkups",
	{
		id: text("id").primaryKey(),
		startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
		status: text("status", {
			enum: ["critical", "attention", "incomplete", "clear"],
		}).notNull(),
		headline: text("headline").notNull(),
		reportJson: text("report_json").notNull(),
	},
	(t) => [index("checkups_history_idx").on(t.startedAt, t.id)],
);

/** Discovery runs (T172). Rows survive restarts; a run left "running" is marked interrupted at boot. */
export const discoveryRuns = sqliteTable("discovery_runs", {
	id: text("id").primaryKey(),
	scopeJson: text("scope_json").notNull(),
	budgetJson: text("budget_json").notNull(),
	/** Seeds, gateway, resolvers and ports, kept so a resume repeats the same request. */
	optionsJson: text("options_json").notNull().default("{}"),
	status: text("status").notNull(),
	error: text("error"),
	startedAt: text("started_at"),
	finishedAt: text("finished_at"),
	/** Written every 10 s by the process driving the run; older than 60 s means abandoned. */
	heartbeatAt: text("heartbeat_at"),
	/** Which start or resume drives the run; a process whose claim was replaced stops. */
	claim: text("claim"),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Ranges the owner allowed Ancharr to contact. Written only for an owner's own request; a
 * withdrawn row stays as history, and approving the range again adds a new one.
 */
export const approvedRanges = sqliteTable(
	"approved_ranges",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		cidr: text("cidr").notNull(),
		kind: text("kind", { enum: ["lan", "tailscale"] }).notNull(),
		approvedBy: text("approved_by").notNull(),
		approvedAt: integer("approved_at", { mode: "timestamp_ms" }).notNull(),
		withdrawnAt: integer("withdrawn_at", { mode: "timestamp_ms" }),
	},
	(t) => [
		uniqueIndex("approved_ranges_active")
			.on(t.cidr)
			.where(sql`withdrawn_at IS NULL`),
	],
);

/** Ranges and addresses the owner never lets Ancharr contact. An active one wins over every approval. */
export const contactExceptions = sqliteTable(
	"contact_exceptions",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		cidr: text("cidr").notNull(),
		addedBy: text("added_by").notNull(),
		addedAt: integer("added_at", { mode: "timestamp_ms" }).notNull(),
		liftedAt: integer("lifted_at", { mode: "timestamp_ms" }),
	},
	(t) => [
		uniqueIndex("contact_exceptions_active")
			.on(t.cidr)
			.where(sql`lifted_at IS NULL`),
	],
);

/** What the network said. value is untrusted, capped and control-stripped text. */
export const discoveryObservations = sqliteTable(
	"discovery_observations",
	{
		id: text("id").primaryKey(),
		runId: text("run_id")
			.notNull()
			.references(() => discoveryRuns.id, { onDelete: "cascade" }),
		ip: text("ip").notNull(),
		port: integer("port"),
		source: text("source").notNull(),
		kind: text("kind").notNull(),
		value: text("value").notNull(),
		truncated: integer("truncated", { mode: "boolean" })
			.notNull()
			.default(false),
		at: text("at").notNull(),
	},
	(t) => [index("discovery_observations_run").on(t.runId)],
);

export const discoveryCandidates = sqliteTable(
	"discovery_candidates",
	{
		id: text("id").primaryKey(),
		runId: text("run_id")
			.notNull()
			.references(() => discoveryRuns.id, { onDelete: "cascade" }),
		ip: text("ip").notNull(),
		port: integer("port").notNull(),
		/** Host header used, for a name-based lead; empty otherwise. */
		host: text("host").notNull().default(""),
		driver: text("driver"),
		service: text("service"),
		name: text("name").notNull(),
		confidence: real("confidence").notNull(),
		evidenceJson: text("evidence_json").notNull(),
		needsCredential: integer("needs_credential", { mode: "boolean" }).notNull(),
		scheme: text("scheme"),
		/** SHA-256 of the TLS public key seen; credentials bind to origin plus this key. */
		tlsKey: text("tls_key"),
		leadJson: text("lead_json"),
		/** Services suggested but not proven; driver stays null. */
		possibleJson: text("possible_json"),
		/** The claim rests on a protocol-specific rule. */
		specific: integer("specific", { mode: "boolean" }).notNull().default(false),
		/** A later look saw another key or service; see Candidate.changed. */
		changed: integer("changed", { mode: "boolean" }).notNull().default(false),
		previousTlsKey: text("previous_tls_key"),
		/** When a later look got no answer. */
		notSeenAt: text("not_seen_at"),
	},
	(t) => [
		uniqueIndex("discovery_candidates_target").on(
			t.runId,
			t.ip,
			t.port,
			t.host,
		),
	],
);

export const discoveryLeads = sqliteTable(
	"discovery_leads",
	{
		runId: text("run_id")
			.notNull()
			.references(() => discoveryRuns.id, { onDelete: "cascade" }),
		host: text("host").notNull(),
		port: integer("port").notNull().default(0),
		reason: text("reason").notNull(),
		inScope: integer("in_scope", { mode: "boolean" }).notNull(),
		addressesJson: text("addresses_json").notNull().default("[]"),
		/** full | root-only | blocked, for name leads. */
		probe: text("probe"),
	},
	(t) => [primaryKey({ columns: [t.runId, t.host, t.port] })],
);

/** Swept hosts a run finished; a resume skips them. */
export const discoveryHosts = sqliteTable(
	"discovery_hosts",
	{
		runId: text("run_id")
			.notNull()
			.references(() => discoveryRuns.id, { onDelete: "cascade" }),
		ip: text("ip").notNull(),
		/** answered | unanswered; unanswered hosts may be alive behind a firewall. */
		state: text("state").notNull(),
		/** From the host's own device table, when the owner shared it. Never goes into a prompt. */
		mac: text("mac"),
	},
	(t) => [primaryKey({ columns: [t.runId, t.ip] })],
);

export const auditLog = sqliteTable("audit_log", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	actor: text("actor").notNull(), // 'ui' | 'hub-ai' | 'mcp' | 'kb-sync'
	action: text("action").notNull(),
	target: text("target"),
	argsJson: text("args_json").notNull().default("{}"),
	outcome: text("outcome").notNull(), // 'ok' | 'error' | 'denied'
	detail: text("detail"),
	// Immutable internal Better Auth user ID of the signed-in proposer or approver; null for MCP and sync.
	userId: text("user_id"),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

import { sql } from "drizzle-orm";
import {
	index,
	integer,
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

/**
 * Canonical homelab network profile (subnet, gateway, DHCP, primary/secondary DNS, domain, SSL, Tailscale).
 */
export const kbNetworks = sqliteTable("kb_networks", {
	id: text("id").primaryKey().default("primary"),
	owner: text("owner").notNull().default(""),
	domain: text("domain").notNull().default(""),
	subnet: text("subnet").notNull().default(""),
	gatewayIp: text("gateway_ip").notNull().default(""),
	gatewayDevice: text("gateway_device").default(""),
	dhcpPool: text("dhcp_pool").default(""),
	primaryDns: text("primary_dns").default(""),
	secondaryDns: text("secondary_dns").default(""),
	dnsProvider: text("dns_provider").default(""),
	wildcardTarget: text("wildcard_target").default(""),
	sslSummary: text("ssl_summary").default(""),
	portForwardsJson: text("port_forwards_json").notNull().default("[]"),
	tailscaleJson: text("tailscale_json").notNull().default("{}"),
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Physical & virtual homelab hosts (NASes, compute nodes, routers, smart-home boxes, planned hardware).
 */
export const hosts = sqliteTable("hosts", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	role: text("role").notNull(),
	ip: text("ip").notNull(),
	aliasIpsJson: text("alias_ips_json").notNull().default("[]"),
	mac: text("mac"),
	os: text("os"),
	adminUrl: text("admin_url"),
	sshCommand: text("ssh_command"),
	status: text("status").notNull().default("online"), // 'online' | 'degraded' | 'planned' | 'offline' | 'retired'
	statusNote: text("status_note").default(""),
	hardwareJson: text("hardware_json").notNull().default("{}"),
	probeJson: text("probe_json").notNull().default("{}"),
	metadataJson: text("metadata_json").notNull().default("{}"),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Storage pools & volumes attached to homelab hosts.
 */
export const kbVolumes = sqliteTable("kb_volumes", {
	id: text("id").primaryKey(),
	hostId: text("host_id")
		.notNull()
		.references(() => hosts.id, { onDelete: "cascade" }),
	name: text("name").notNull(),
	raid: text("raid").notNull().default(""),
	filesystem: text("filesystem").default(""),
	capacity: text("capacity").default(""),
	state: text("state").notNull().default("healthy"),
	note: text("note").default(""),
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Physical disk / bay inventory for rapid troubleshooting and failure tracking.
 */
export const kbDrives = sqliteTable("kb_drives", {
	id: text("id").primaryKey(),
	hostId: text("host_id")
		.notNull()
		.references(() => hosts.id, { onDelete: "cascade" }),
	bay: text("bay").notNull(),
	dev: text("dev").default(""),
	model: text("model").default(""),
	size: text("size").default(""),
	serial: text("serial").default(""),
	pool: text("pool").default(""),
	status: text("status").notNull().default("healthy"),
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Services & containers running across the homelab.
 */
export const services = sqliteTable("services", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	category: text("category").notNull(), // 'Media' | 'Automation' | 'Downloads' | 'Storage' | 'Infra' | 'Apps' | 'SmartHome'
	hostId: text("host_id").references(() => hosts.id, { onDelete: "set null" }),
	providerId: text("provider_id").references(() => providers.id, {
		onDelete: "set null",
	}),
	ip: text("ip").notNull(),
	port: integer("port").notNull(),
	domain: text("domain"),
	url: text("url").notNull(),
	containerName: text("container_name"),
	probeJson: text("probe_json").notNull().default("{}"),
	description: text("description").default(""),
	createdAt: integer("created_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Network, NFS/SMB storage, VPN, and planned migration links between hosts.
 */
export const kbLinks = sqliteTable("kb_links", {
	id: text("id").primaryKey(),
	fromHostId: text("from_host_id").notNull(),
	toHostId: text("to_host_id").notNull(),
	label: text("label").notNull(),
	linkType: text("link_type").notNull().default("network"), // 'network' | 'storage' | 'vpn' | 'planned'
	updatedAt: integer("updated_at", { mode: "timestamp" }).default(
		sql`(unixepoch())`,
	),
});

/**
 * Durable homelab knowledge facts, caveats, architecture decisions, and runbooks.
 * Queryable by both the UI and any AI agent via MCP or Hub AI so nothing has to be re-explained.
 */
export const kbFacts = sqliteTable("kb_facts", {
	id: text("id").primaryKey(),
	slug: text("slug").notNull().unique(),
	category: text("category").notNull(), // 'topology' | 'hardware' | 'storage' | 'network' | 'runbook' | 'decision' | 'caveat' | 'planned'
	title: text("title").notNull(),
	summary: text("summary").notNull(),
	content: text("content").notNull(),
	tagsJson: text("tags_json").notNull().default("[]"),
	source: text("source").notNull().default("seed"), // 'seed' | 'user' | 'agent' | 'autodiscovery'
	confidence: text("confidence").notNull().default("verified"), // 'verified' | 'inferred' | 'planned'
	hostId: text("host_id").references(() => hosts.id, { onDelete: "set null" }),
	serviceId: text("service_id").references(() => services.id, {
		onDelete: "set null",
	}),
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

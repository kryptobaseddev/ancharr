import { toolDefinition } from "@tanstack/ai";
import { z } from "zod";
import {
	type ActionActor,
	ActionFailure,
	approveAction,
	auditAction,
	proposeAction,
	readJob,
	type WritePlan,
} from "#/lib/actions/journal.server";
import {
	approvePrivateRoute,
	PRIVATE_ROUTE_ACTION,
	type PrivateRouteDeps,
	provisionRouteInputSchema,
} from "#/lib/actions/private-route.server";
import {
	approveTailscaleTag,
	TAILSCALE_TAG_ACTION,
	type TailscaleTagDeps,
	tailscaleTagInputSchema,
} from "#/lib/actions/tailscale-tag.server";
import {
	approveOverseerrReview,
	listOverseerrRequests,
	OVERSEERR_REVIEW_ACTION,
	type OverseerrReviewDeps,
	overseerrRequestRows,
	overseerrReviewInputSchema,
	prepareOverseerrReview,
} from "#/lib/adapters/overseerr-review.server";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import { keepAuditContext } from "#/lib/audit-context.server";
import {
	assertSafeKnowledge,
	KnowledgeValidationError,
} from "#/lib/kb/archive";
import {
	compileAgentContextPack,
	ensureKnowledgeBaseLoaded,
	getFullKnowledgeSnapshot,
	prepareKnowledgeDevice,
	prepareKnowledgeFact,
	prepareKnowledgeNetwork,
	prepareKnowledgeService,
	searchKnowledgeBase,
} from "#/lib/kb/engine.server";
import { networkProfileSchema } from "#/lib/kb/network-profile";
import { readingKinds, severities } from "#/lib/routines/catalog";
import {
	isScheduleId,
	listChecks,
	listFindings,
	listRoutines,
	prepareCustomCheck,
	readBriefing,
	readFindingEvidence,
	runRoutines,
	scheduleIds,
} from "#/lib/routines/engine.server";
import { customCheckInputSchema } from "#/lib/routines/schema";

export const kbSearchInputSchema = z.strictObject({
	query: z
		.string()
		.max(4096)
		.describe(
			"Search query across hosts, storage volumes, drives, services, and operational facts",
		),
	scope: z
		.enum(["all", "hosts", "services", "storage", "facts"])
		.default("all")
		.describe("Optional filter to narrow results"),
});

export const kbRecordFactInputSchema = z.strictObject({
	title: z
		.string()
		.min(3)
		.describe(
			"Concise title of the homelab fact, decision, caveat, or runbook",
		),
	category: z
		.enum([
			"topology",
			"hardware",
			"storage",
			"network",
			"runbook",
			"decision",
			"caveat",
			"planned",
		])
		.describe("Fact category"),
	summary: z
		.string()
		.min(5)
		.describe("One-line takeaway for fast agent context injection"),
	content: z
		.string()
		.min(10)
		.describe("Full details so future sessions never have to re-ask the user"),
	slug: z
		.string()
		.optional()
		.describe("Optional stable kebab-case identifier for updates"),
	tags: z.array(z.string()).optional().describe("Optional searchable tags"),
	confidence: z.enum(["verified", "inferred", "planned"]).default("verified"),
	hostId: z
		.string()
		.optional()
		.describe("Optional related host ID (e.g. example-host, nas-01)"),
	serviceId: z
		.string()
		.optional()
		.describe("Optional related service ID (e.g. plex, radarr, npm)"),
});

export const onboardDevicePlanInputSchema = z.strictObject({
	deviceName: z
		.string()
		.min(2)
		.describe(
			"Human name of the new NAS, server, or appliance (e.g. Backup NAS)",
		),
	hostId: z
		.string()
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.max(128)
		.describe("Short slug ID"),
	ip: z.ipv4().describe("Planned static LAN IPv4 address (e.g. 192.0.2.10)"),
	subdomain: z
		.string()
		.regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i)
		.describe("Short subdomain under the homelab domain (e.g. example-host)"),
	adminPort: z
		.number()
		.int()
		.positive()
		.max(65535)
		.default(9443)
		.describe("Admin UI port"),
	adminScheme: z.enum(["http", "https"]).default("https"),
	role: z.string().default("NAS / Compute Node"),
	exposeViaTailscale: z.boolean().default(false),
});

export const addServiceInputSchema = z.strictObject({
	serviceName: z
		.string()
		.trim()
		.min(2)
		.max(80)
		.describe("Human name of an existing service (e.g. Tautulli)"),
	serviceId: z
		.string()
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.max(128)
		.describe("Short slug ID"),
	hostId: z
		.string()
		.regex(/^[\w.-]{1,128}$/)
		.describe("ID of a recorded, non-planned host"),
	port: z.number().int().min(1).max(65535).describe("Service port"),
	scheme: z.enum(["http", "https"]).default("http"),
	category: z.string().trim().min(2).max(40).describe("Category (e.g. Media)"),
	container: z
		.string()
		.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)
		.optional()
		.describe("Optional existing container name"),
});

async function buildOnboardDevicePlan(
	input: z.infer<typeof onboardDevicePlanInputSchema>,
) {
	const snap = await getFullKnowledgeSnapshot();
	const domain = snap.network?.domain || "home.local";
	const fqdn = `${input.subdomain}.${domain}`;
	const wildcardTarget = snap.network?.wildcardTarget || "the configured proxy";
	const dnsIp = snap.network?.primaryDns || "unconfigured";
	const ipConflict = snap.hosts.find(
		(h) =>
			h.id !== input.hostId &&
			(h.ip === input.ip || h.aliasIps.includes(input.ip)),
	);

	const plan = {
		dryRun: true,
		device: {
			hostId: input.hostId,
			name: input.deviceName,
			role: input.role,
			ip: input.ip,
			fqdn,
			adminTarget: `${input.adminScheme}://${input.ip}:${input.adminPort}`,
		},
		conflictCheck: ipConflict
			? {
					ok: false,
					warning: `IP ${input.ip} is already assigned to ${ipConflict.name} (${ipConflict.id})`,
				}
			: { ok: true, warning: null },
		steps: [
			{
				step: 1,
				system: "Router / DHCP",
				action: `Create static DHCP reservation for ${input.deviceName} -> ${input.ip} on ${snap.network?.gatewayDevice || snap.network?.gatewayIp || "gateway"}`,
				automatable: false,
			},
			{
				step: 2,
				system: `DNS (${snap.network?.dnsProvider || "Technitium"} @ ${dnsIp})`,
				action: `Create A record ${fqdn} -> ${wildcardTarget} (proxied) or ${input.ip} (direct LAN)`,
				automatable: false,
			},
			{
				step: 3,
				system: "Reverse Proxy (NPM / Caddy)",
				action: `Create Proxy Host ${fqdn} -> ${input.adminScheme}://${input.ip}:${input.adminPort} with wildcard SSL (*.${domain}) and WebSockets enabled`,
				automatable: false,
			},
			{
				step: 4,
				system: "Tailscale",
				action: input.exposeViaTailscale
					? `Advertise ${input.ip}/32 via subnet router or join ${input.deviceName} directly to tailnet`
					: "Skip remote Tailscale exposure (LAN only)",
				automatable: false,
			},
			{
				step: 5,
				system: "Ancharr Knowledge Base",
				action: `Register host '${input.hostId}', TCP probe ${input.ip}:${input.adminPort}, service '${fqdn}', and refresh compiled-context.md`,
				automatable: false,
			},
		],
	};

	return plan;
}

interface Action {
	name: string;
	version: number;
	description: string;
	capability: string;
	input: z.ZodObject;
	output: z.ZodType;
	risk: "read" | "write";
	read?: (input: unknown, actor: ActionActor) => Promise<unknown>;
	plan?: (input: unknown, actor: ActionActor) => WritePlan;
	/** Signed-in admin UI only: never an AI tool, MCP tool or machine-key action. */
	uiOnly?: boolean;
}

function readAction<T extends z.ZodObject>(
	name: string,
	description: string,
	input: T,
	output: z.ZodType,
	read: (args: z.output<T>, actor: ActionActor) => Promise<unknown>,
	capability = "kb.read",
): Action {
	return {
		name,
		description,
		input,
		output,
		version: 1,
		risk: "read",
		capability,
		read: (args, actor) => read(input.parse(args), actor),
	};
}

const empty = z.strictObject({});
const serviceFilter = z.strictObject({
	serviceId: z.string().max(128).optional(),
});
const hostRows = z.array(
	z.looseObject({ id: z.string(), name: z.string(), ip: z.string() }),
);
const serviceRows = z.array(
	z.looseObject({ id: z.string(), name: z.string(), port: z.number() }),
);
const factRows = z.array(
	z.looseObject({ slug: z.string(), title: z.string() }),
);

function writeAction<T extends z.ZodObject>(
	name: string,
	description: string,
	input: T,
	prepare: (
		args: z.output<T>,
		actor: ActionActor,
	) => Pick<WritePlan, "current" | "execute" | "target">,
): Action {
	return {
		name,
		description,
		input,
		version: 1,
		capability: "kb.propose",
		risk: "write",
		output: z.object({
			id: z.string(),
			status: z.literal("pending"),
			target: z.string(),
			expiresAt: z.string(),
		}),
		plan(rawInput, actor) {
			const args = input.parse(rawInput);
			return {
				action: name,
				version: this.version,
				input: args,
				actor,
				...prepare(args, actor),
			};
		},
	};
}

const briefingOutput = z.looseObject({
	status: z.enum(["clear", "attention", "critical", "unchecked"]),
	headline: z.string(),
	findings: z.array(
		z.looseObject({ fingerprint: z.string(), title: z.string() }),
	),
});
const findingsInput = z.strictObject({
	status: z.enum(["open", "resolved", "all"]).default("open"),
	severity: z.enum(severities).optional(),
	routine: z.string().max(64).optional().describe("Routine ID, or custom"),
	limit: z.number().int().min(1).max(200).default(50),
});
const readingsInput = z.strictObject({
	providerId: z.string().max(128).optional(),
	kind: z.enum(readingKinds).optional(),
	limit: z.number().int().min(1).max(200).default(100),
});
const runInput = z.strictObject({
	routines: z
		.array(z.string().refine(isScheduleId))
		.max(scheduleIds.length)
		.optional()
		.describe("Routine IDs to run; omit to run all enabled routines"),
});

/** Routines did the watching; agents read their results instead of re-deriving them. */
const routineActions: Action[] = [
	readAction(
		"hub_briefing",
		"Read the hub briefing first: overall status, open findings from built-in routines with their sources, and pending approvals. Cheap and current.",
		empty,
		briefingOutput,
		async () => readBriefing(),
		"routines.read",
	),
	readAction(
		"findings_list",
		"List routine findings by status, severity or routine, with source and a suggested follow-up question.",
		findingsInput,
		z.array(
			z.looseObject({
				fingerprint: z.string(),
				severity: z.string(),
				title: z.string(),
			}),
		),
		async ({ status, severity, routine, limit }) =>
			listFindings({ status, limit: 200 })
				.filter(
					(row) =>
						(!severity || row.severity === severity) &&
						(!routine || row.routine === routine),
				)
				.slice(0, limit),
		"routines.read",
	),
	readAction(
		"finding_evidence",
		"Show what one finding rests on: the saved reading and its freshness, linked inventory with how certain each link is, notes already recorded and what is unknown. For a stalled download it includes a kb_record_fact proposal an agent with proposal scope can submit for owner approval. Reads saved data only.",
		z.strictObject({
			fingerprint: z
				.string()
				.min(1)
				.max(512)
				.describe("From hub_briefing or findings_list"),
		}),
		z.looseObject({
			finding: z.looseObject({ fingerprint: z.string() }),
			sources: z.array(z.looseObject({ freshness: z.string() })),
			links: z.array(z.looseObject({ certainty: z.string() })),
			unknowns: z.array(z.string()),
		}),
		async ({ fingerprint }) => readFindingEvidence(fingerprint),
		"routines.read",
	),
	readAction(
		"routines_list",
		"List built-in routines and custom checks with their cadence, last run and open findings.",
		empty,
		z.looseObject({
			routines: z.array(z.looseObject({ id: z.string() })),
			checks: z.array(z.looseObject({ id: z.string() })),
		}),
		async () => ({ routines: listRoutines(), checks: listChecks() }),
		"routines.read",
	),
	{
		// Persists runs and opens/resolves findings, so it is not a read: admins run it in Ancharr.
		...readAction(
			"routines_run",
			"Re-run built-in routines now over saved readings and the inventory. Local only: no device or provider is contacted.",
			runInput,
			z.looseObject({
				ran: z.array(z.string()),
				opened: z.number(),
				resolved: z.number(),
			}),
			async ({ routines }, actor) => {
				const summary = await runRoutines(
					routines?.length ? routines.filter(isScheduleId) : "all",
					actor === "ui" ? "manual" : actor,
				);
				return {
					ran: summary.ran,
					found: summary.found,
					opened: summary.opened,
					resolved: summary.resolved,
					status: summary.briefing.status,
					headline: summary.briefing.headline,
				};
			},
			"routines.run",
		),
		uiOnly: true,
	},
	readAction(
		"connections_readings",
		"Read the latest saved readings of connections (services, containers, drives, downloads, requests). Saved results only; no provider is contacted.",
		readingsInput,
		z.array(
			z.looseObject({
				providerId: z.string(),
				items: z.array(z.looseObject({ id: z.string() })),
			}),
		),
		async ({ providerId, kind, limit }) =>
			listPublicProviders()
				.filter((provider) => !providerId || provider.id === providerId)
				.map((provider) => ({
					providerId: provider.id,
					name: provider.name,
					driver: provider.driver,
					ok: provider.reading?.ok ?? null,
					checkedAt: provider.reading?.checkedAt ?? null,
					detail: provider.reading?.detail ?? "Never checked",
					items: (provider.reading?.items ?? [])
						.filter((item) => !kind || item.kind === kind)
						.slice(0, limit),
				})),
		"providers.read",
	),
	{
		...writeAction(
			"custom_check_propose",
			"Propose a custom check over connection readings, e.g. warn when a container status is not running. The owner approves it in Ancharr before it runs.",
			customCheckInputSchema,
			(input, actor) => prepareCustomCheck(input, actor),
		),
		capability: "routines.propose",
	},
];

/** Shared versioned action catalog for the owner UI, TanStack AI and MCP. */
export const actionRegistry: readonly Action[] = [
	...routineActions,
	readAction(
		"kb_get_context_pack",
		"Read the live homelab Markdown briefing.",
		empty,
		z.object({ markdown: z.string() }),
		async () => ({ markdown: await compileAgentContextPack() }),
	),
	readAction(
		"kb_search",
		"Search the local knowledge base.",
		kbSearchInputSchema,
		z.looseObject({ hosts: hostRows, services: serviceRows, facts: factRows }),
		({ query, scope }) => searchKnowledgeBase(query, scope),
	),
	readAction(
		"kb_list_hosts",
		"List hosts with drives and volumes.",
		empty,
		hostRows,
		async () => (await getFullKnowledgeSnapshot()).hosts,
	),
	readAction(
		"kb_list_services",
		"List registered services.",
		empty,
		serviceRows,
		async () => (await getFullKnowledgeSnapshot()).services,
	),
	readAction(
		"kb_list_facts",
		"Read operational facts and runbooks.",
		empty,
		factRows,
		async () => (await getFullKnowledgeSnapshot()).facts,
	),
	writeAction(
		"kb_record_fact",
		"Propose a fact or runbook for owner approval.",
		kbRecordFactInputSchema,
		(input, actor) =>
			prepareKnowledgeFact({
				...input,
				source: actor === "ui" ? "user" : "agent",
				actor,
			}),
	),
	writeAction(
		"kb_add_device",
		"Propose an unverified inventory entry only. No network or disk changes.",
		onboardDevicePlanInputSchema.omit({
			subdomain: true,
			exposeViaTailscale: true,
		}),
		(input, actor) => {
			const plan = prepareKnowledgeDevice(
				{
					id: input.hostId,
					name: input.deviceName,
					role: input.role,
					ip: input.ip,
					url: `${input.adminScheme}://${input.ip}:${input.adminPort}`,
				},
				actor,
			);
			if (!plan)
				throw new ActionFailure(409, "Device ID or IP is already assigned");
			return plan;
		},
	),
	writeAction(
		"kb_set_network",
		"Propose the private DNS zone and optional private ingress IPv4 for a new network profile. Inventory only; a different recorded value is never replaced. No DNS, proxy or device changes.",
		networkProfileSchema,
		(input, actor) => {
			const plan = prepareKnowledgeNetwork(input, actor);
			if (!plan)
				throw new ActionFailure(
					409,
					"A different network profile is already recorded, or nothing would change",
				);
			return plan;
		},
	),
	writeAction(
		"kb_add_service",
		"Propose an unverified service entry on a recorded host only. No DNS, proxy, network or container changes.",
		addServiceInputSchema,
		(input, actor) => {
			const plan = prepareKnowledgeService(
				{
					id: input.serviceId,
					name: input.serviceName,
					category: input.category,
					host: input.hostId,
					port: input.port,
					scheme: input.scheme,
					container: input.container,
				},
				actor,
			);
			if (!plan)
				throw new ActionFailure(
					409,
					"Service ID, host or address is unavailable",
				);
			return plan;
		},
	),
	readAction(
		"onboard_device_plan",
		"Preview a proposed device and check for address conflicts. No network changes.",
		onboardDevicePlanInputSchema,
		z.looseObject({
			dryRun: z.literal(true),
			steps: z.array(z.looseObject({ action: z.string() })),
		}),
		buildOnboardDevicePlan,
	),
	readAction(
		"dns_list_records",
		"Read cached DNS mappings from the home inventory.",
		z.strictObject({ domain: z.string().max(255).optional() }),
		z.array(
			z.object({
				domain: z.string(),
				serviceId: z.string(),
				proxyTarget: z.string().nullable(),
			}),
		),
		async ({ domain }) => {
			const snap = await getFullKnowledgeSnapshot();
			return snap.services.flatMap((s) =>
				s.domain && (!domain || s.domain === domain)
					? [
							{
								domain: s.domain,
								serviceId: s.id,
								proxyTarget: snap.network?.wildcardTarget || null,
							},
						]
					: [],
			);
		},
	),
	readAction(
		"proxy_list_routes",
		"Inspect cached reverse-proxy destinations by service ID.",
		serviceFilter,
		z.array(
			z.object({
				serviceId: z.string(),
				domain: z.string(),
				ip: z.string(),
				port: z.number(),
			}),
		),
		async ({ serviceId }) =>
			(await getFullKnowledgeSnapshot()).services.flatMap((s) =>
				s.domain && (!serviceId || serviceId === s.id)
					? [{ serviceId: s.id, domain: s.domain, ip: s.ip, port: s.port }]
					: [],
			),
	),
	readAction(
		"arr_list_services",
		"List registered media automation services from the local inventory.",
		serviceFilter,
		serviceRows,
		async ({ serviceId }) =>
			(await getFullKnowledgeSnapshot()).services.filter(
				(s) =>
					(!serviceId || serviceId === s.id) &&
					/(?:radarr|sonarr|lidarr|bazarr|prowlarr|readarr)/i.test(
						s.name + " " + s.id,
					),
			),
	),
	readAction(
		"overseerr_list_requests",
		"List pending Overseerr requests from the last confirmed check. No provider calls.",
		empty,
		overseerrRequestRows,
		listOverseerrRequests,
	),
	{
		...writeAction(
			OVERSEERR_REVIEW_ACTION,
			"Propose approving or declining one pending Overseerr request. An admin must confirm it in Ancharr.",
			overseerrReviewInputSchema,
			prepareOverseerrReview,
		),
		capability: "media.propose",
	},
	{
		...writeAction(
			PRIVATE_ROUTE_ACTION,
			"Create a private LAN DNS name, and optionally an HTTPS proxy host, for a recorded host or service. Admin UI only, after a route preview and an explicit confirmation.",
			provisionRouteInputSchema,
			() => {
				// Proposals go through the async preview-bound path in the admin UI handler.
				throw new ActionFailure(403, "Use the route preview in Ancharr");
			},
		),
		capability: "network.route.propose",
		uiOnly: true,
	},
	{
		...writeAction(
			TAILSCALE_TAG_ACTION,
			"Replace one untagged NAS node's user identity with tag:nas. Admin UI only, when the server enables it, after a device preview, an ownership acknowledgement and a typed confirmation.",
			tailscaleTagInputSchema,
			() => {
				// Proposals go through the async preview-bound path in the admin UI handler.
				throw new ActionFailure(403, "Use the Tailscale preview in Ancharr");
			},
		),
		capability: "network.tailscale.tag.propose",
		uiOnly: true,
	},
];

/** Actions an AI model or MCP machine key may see or call. */
export const agentActions: readonly Action[] = actionRegistry.filter(
	(action) => !action.uiOnly,
);

function findAction(name: string) {
	const action = actionRegistry.find((entry) => entry.name === name);
	if (!action) throw new ActionFailure(404, "Unknown action");
	return action;
}

function resolvePlan(name: string, input: unknown, actor: ActionActor) {
	const action = findAction(name);
	if (action.risk !== "write" || !action.plan)
		throw new ActionFailure(403, "Action cannot be approved");
	return action.plan(input, actor);
}

/** Resolve against current state after restart before consuming the owner's approval. */
export async function approveProposal(
	id: string,
	planHash: string,
	deps?: OverseerrReviewDeps & PrivateRouteDeps & TailscaleTagDeps,
) {
	const job = readJob(id);
	if (job?.action === TAILSCALE_TAG_ACTION)
		return approveTailscaleTag(id, planHash, job, deps);
	if (job?.action === OVERSEERR_REVIEW_ACTION)
		return approveOverseerrReview(id, planHash, job, deps);
	if (job?.action === PRIVATE_ROUTE_ACTION)
		return approvePrivateRoute(id, planHash, job, deps);
	await ensureKnowledgeBaseLoaded();
	return approveAction(id, planHash, resolvePlan);
}

/** No caller-controlled actor, permissions, destinations or approval parameters are accepted in input. */
export async function invokeAction(
	name: string,
	rawInput: unknown,
	actor: ActionActor,
) {
	const action = findAction(name);
	if (action.uiOnly && actor !== "ui") {
		auditAction(actor, name, "denied");
		throw new ActionFailure(404, "Unknown action");
	}
	try {
		assertSafeKnowledge(rawInput);
		if (action.risk === "write") {
			await ensureKnowledgeBaseLoaded();
			const job = proposeAction(resolvePlan(name, rawInput, actor));
			auditAction(actor, name, "ok", job.id);
			return { job };
		}
		if (!action.read) throw new ActionFailure(403, "Unavailable action");
		const result = action.output.parse(await action.read(rawInput, actor));
		auditAction(actor, name, "ok");
		return { result };
	} catch (error) {
		if (error instanceof ActionFailure) {
			auditAction(actor, name, "denied");
			throw error;
		}
		const invalid =
			error instanceof z.ZodError || error instanceof KnowledgeValidationError;
		auditAction(actor, name, invalid ? "denied" : "error");
		throw new ActionFailure(
			invalid ? 400 : 500,
			invalid ? "Invalid action input" : "Action unavailable",
		);
	}
}

/** Agent calls get a proposal reference only. Approvals are not tools. */
export async function invokeTool(
	action: Action,
	input: unknown,
	actor: "mcp" | "hub-ai",
) {
	const response = await invokeAction(action.name, input, actor);
	if (!response.job) return response.result;
	const { id, target, status, expiresAt } = response.job;
	return action.output.parse({
		id,
		target,
		status,
		expiresAt: expiresAt.toISOString(),
	});
}

/** Derive model tools from the same schemas, including server-side validation. */
export function createAncharrAiTools() {
	return agentActions.map((action) =>
		toolDefinition({
			name: action.name,
			description: action.description,
			inputSchema: action.input,
			outputSchema: action.output,
		}).server(keepAuditContext((input) => invokeTool(action, input, "hub-ai"))),
	);
}

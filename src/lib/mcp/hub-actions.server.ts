import { z } from "zod";
import {
	approveDockerRestart,
	DOCKER_RESTART_ACTION,
	dockerRestartInputSchema,
	proposeDockerRestart,
} from "#/lib/actions/docker-restart.server";
import {
	type ActionActor,
	ActionFailure,
	approveAction,
	claimAction,
	declinedEarlier,
	proposeAction,
	readJob,
	recordUndo,
	settleAction,
	type WritePlan,
} from "#/lib/actions/journal.server";
import {
	approvePrivateRoute,
	PRIVATE_ROUTE_ACTION,
	previewPrivateRoute,
	proposePrivateRoute,
	provisionRouteInputSchema,
	routePreviewInputSchema,
} from "#/lib/actions/private-route.server";
import {
	approveTailscaleTag,
	previewTailscaleTag,
	proposeTailscaleTag,
	TAILSCALE_TAG_ACTION,
	tailscaleTaggingAvailable,
	tailscaleTagPreviewInputSchema,
	tailscaleTagProposalSchema,
} from "#/lib/actions/tailscale-tag.server";
import { type Change, needsOwner } from "#/lib/actions/watching";
import { dockerRestartTokenConflict } from "#/lib/adapters/docker-token.server";
import type { OriginPin } from "#/lib/adapters/named-origin";
import { ProviderError } from "#/lib/adapters/provider-fetch.server";
import {
	type Driver,
	drivers,
	type ScheduleInterval,
	scheduleIntervals,
} from "#/lib/adapters/providers";
import {
	caddyRouteCredentialsConflict,
	connectionKey,
	connectionPin,
	connectionPrint,
	listPublicProviders,
	pollProvider,
	removeProvider,
	savedOrigin,
	saveProvider,
	setSchedule,
} from "#/lib/adapters/registry.server";
import { checkScope } from "#/lib/ai/setup-agent/scope";
import {
	activeRun,
	latestRun,
	listChanges,
	listPlans,
	listQuestions,
	readRun,
	settledByUndo,
} from "#/lib/ai/setup-agent/store.server";
import { auditUserId, mayActNow } from "#/lib/audit-context.server";
import { isPlainText } from "#/lib/discovery/identity";
import { prepareRecords, recordRows } from "#/lib/kb/akb/agent-lane.server";
import {
	undoAgentKnowledge,
	undoRefusal,
} from "#/lib/kb/akb/agent-undo.server";
import {
	NOTES_PER_DAY,
	newNotesToday,
	PREFERENCE_NOTE_ACTION,
	SAVE_ENTRY_ACTION,
	saveFromChat,
} from "#/lib/kb/akb/chat-saves.server";
import {
	type MemoryItem,
	recallMemory,
	rememberPreference,
} from "#/lib/kb/akb/memory.server";
import {
	approveRemoval,
	proposeRemoval,
	REMOVE_ENTRY_ACTION,
} from "#/lib/kb/akb/removal.server";
import { proposePrimaryAction } from "#/lib/kb/akb/review.server";
import { primaryArchive, primarySnapshot } from "#/lib/kb/akb/runtime.server";
import { type KnowledgeArchive, parseKnowledgeArchive } from "#/lib/kb/archive";
import {
	ensureKnowledgeBaseLoaded,
	publishedByAkb,
} from "#/lib/kb/engine.server";
import { isUnconfirmed } from "#/lib/kb/unconfirmed";
import {
	type ActingOwner,
	type OwnerProof,
	takeProof,
} from "#/lib/owner-proof.server";
import {
	type BrowserChoice,
	notificationChoices,
	PUSH_EVENTS,
	setNotificationChoices,
} from "#/lib/push.server";
import type { CustomCheck } from "#/lib/routines/catalog";
import {
	configureRoutine,
	deleteCheck,
	listChecks,
	listRoutines,
	type RoutineInterval,
	type ScheduleId,
} from "#/lib/routines/engine.server";
import { hasMasterKey } from "#/lib/secrets.server";
import {
	readWizard,
	updateWizard,
	wizardAfter,
	wizardUpdateSchema,
} from "#/lib/setup-wizard.server";
import {
	type Action,
	type OwnerInput,
	readAction,
	writeAction,
} from "./action";

/**
 * Tools only Ancharr's built-in assistant has. Ancharr's own settings and knowledge nobody has
 * confirmed change at once, journaled as the assistant's own act with what undo needs. A change
 * that makes Ancharr watch less or look elsewhere waits for the owner (needsOwner), and so do
 * deletions, imports, keys, setup runs and other systems. No tool can approve one.
 */

const SAVE_CONNECTION_ACTION = "connection_save";
const SETUP_RUN_ACTION = "setup_run_propose";
/** Long enough to go and find a key. */
const lifetime = 30 * 60_000;

/** The assistant acts for the admin whose chat this is. */
function signedInUser(): string {
	const id = auditUserId();
	if (!id) throw new ActionFailure(403, "Admin role required");
	return id;
}

/** What undo compares and puts back. Kept in the journal with the change it belongs to. */
export type Undo =
	| {
			kind: "connection";
			id: string;
			print: string | null;
			before:
				| (ReturnType<typeof connection>["saved"] & {
						intervalMinutes: ScheduleInterval | null;
						/** What a scan bound the old address to, kept when the address changes. */
						pin?: OriginPin;
				  })
				| null;
	  }
	| {
			kind: "interval";
			id: string;
			before: ScheduleInterval | null;
			after: ScheduleInterval | null;
	  }
	| {
			kind: "notifications";
			userId: string;
			before: BrowserChoice[];
			after: BrowserChoice[];
	  }
	| { kind: "guide"; userId: string; before: Guide; after: Guide }
	| {
			kind: "routine";
			id: ScheduleId;
			before: RoutineState;
			after: RoutineState;
	  }
	| { kind: "check"; after: CustomCheck }
	| { kind: "knowledge"; runId: string };

interface RoutineState {
	enabled: boolean;
	intervalMinutes: number;
}

type Guide = Pick<
	ReturnType<typeof readWizard>,
	"enabled" | "goals" | "outcome"
>;

function guideOf(userId: string): Guide {
	const { enabled, goals, outcome } = readWizard(userId);
	return { enabled, goals, outcome };
}

const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

/**
 * Journal the plan. The assistant's own is applied at once unless it waits for the owner. The
 * plan is made again inside the transaction that writes, where the journal judges it once more.
 * Outside a signed-in person's chat, such as a setup run with its own ledger, once that chat's
 * request is over, and when the person is no longer an administrator, it stays a proposal.
 */
async function applyOrPropose(make: () => WritePlan, waits = false) {
	const allowed = !waits && (await mayActNow());
	const plan = make();
	const job = proposeAction(plan);
	// Asked for again after the owner declined it, it is only a proposal they decide again.
	return !allowed ||
		plan.actor !== "hub-ai" ||
		!plan.change ||
		needsOwner(plan.change) ||
		declinedEarlier(job.id)
		? job
		: approveAction(job.id, job.planHash, make, "hub-ai");
}

const appliedOutput = z.object({
	id: z.string(),
	status: z
		.enum(["succeeded", "pending"])
		.describe(
			"succeeded: done, and the owner can take it back. pending: waits for them",
		),
	target: z.string(),
	expiresAt: z.string(),
	note: z.string().optional(),
});

/** A setting the assistant may change at once. The owner's own screens still see a proposal. */
export function directAction(action: Action): Action {
	return {
		...action,
		output: appliedOutput,
		propose: async (raw, actor, issuer) => {
			const { plan } = action;
			if (!plan) throw new ActionFailure(403, "Unavailable action");
			return applyOrPropose(() => ({
				...plan.call(action, raw, actor),
				issuer,
			}));
		},
	};
}

const agent = (actor: ActionActor) => (actor === "ui" ? "ui" : "hub-ai");

/** Connection errors are fixed text, so the assistant may read them. */
function refused(error: unknown): never {
	if (error instanceof ProviderError)
		throw new ActionFailure(error.status, error.message);
	throw error;
}

function connection(id: string) {
	const found = listPublicProviders().find((entry) => entry.id === id);
	if (!found) throw new ActionFailure(404, "Connection not found");
	const { driver, name, baseUrl, schedule } = found;
	return {
		target: `connection:${name}`,
		saved: { driver, name, baseUrl },
		intervalMinutes: schedule?.intervalMinutes ?? null,
	};
}

const connectionId = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.describe("Connection ID from settings_status");

const saveInput = z.strictObject({
	id: connectionId.optional().describe("Only to edit a saved connection"),
	driver: z.enum(drivers),
	enterKey: z
		.boolean()
		.optional()
		.describe("True when the owner wants to give or replace a key"),
	name: z.string().trim().min(1).max(80),
	baseUrl: z
		.string()
		.trim()
		.min(1)
		.max(256)
		.describe("Protocol, private address and port only"),
});

/** The input with the one address it means, which is what is stored, shown and used. */
function readSave(raw: unknown) {
	const input = saveInput.parse(raw);
	try {
		const baseUrl = savedOrigin(input);
		return { ...input, baseUrl };
	} catch (error) {
		return refused(error);
	}
}

const address = (url: string) => new URL(url).host;

/** Names that already mean something else: another connection, or a service at another address. */
function takenNames(id: string | undefined, origin: string): string[] {
	return [
		...listPublicProviders().filter((entry) => entry.id !== id),
		...recordedServices().filter(
			({ ip, port }) =>
				address(`http://${ip}:${port}`) !== address(origin) &&
				`${ip}:${port}` !== address(origin),
		),
	].map(({ name }) => name);
}

/** Recorded services, or none while the knowledge base is closed. */
function recordedServices() {
	try {
		return primarySnapshot().services;
	} catch {
		return [];
	}
}

/**
 * What saving a connection changes, for needsOwner. The assistant's tool asks with this. The setup
 * agent's own save does not yet.
 */
export function connectionChange(
	id: string | undefined,
	after: { driver: Driver; name: string; baseUrl: string },
): Change {
	return {
		kind: "connection",
		before: id ? connection(id).saved : null,
		after,
		taken: takenNames(id, after.baseUrl),
	};
}

/** What is recorded at an address. Only a record a person confirmed is shown by its name. */
function recordedAt(origin: string): string | null {
	try {
		const { hostname } = new URL(origin);
		const host = primarySnapshot().hosts.find(
			({ ip, aliasIps }) => ip === hostname || aliasIps.includes(hostname),
		);
		if (!host) return null;
		return isUnconfirmed(host)
			? `A device recorded by Ancharr, not confirmed (${host.id})`
			: `${host.name} (${host.id})`;
	} catch {
		return null;
	}
}

function planSave(
	input: z.output<typeof saveInput>,
	actor: ActionActor,
	credential?: OwnerInput["credential"],
) {
	try {
		const origin = savedOrigin(input);
		const known = input.id ? connection(input.id) : null;
		const saved = known?.saved ?? null;
		if (saved && saved.driver !== input.driver)
			throw new ActionFailure(
				409,
				"A connection keeps its service type. Add another one instead",
			);
		const twin = listPublicProviders().find(
			(entry) =>
				entry.id !== input.id &&
				entry.driver === input.driver &&
				entry.baseUrl === origin,
		);
		if (twin) throw new ActionFailure(409, "That service is already connected");
		const needs = connectionKey(input);
		const pin =
			input.id && saved?.baseUrl !== origin
				? connectionPin(input.id)
				: undefined;
		const { enterKey: _asked, ...target } = input;
		return {
			change: connectionChange(input.id, {
				driver: input.driver,
				name: input.name,
				baseUrl: origin,
			}),
			target: `connection:${input.name}`,
			current: { saved, needs },
			expiresInMs: lifetime,
			execute(verified: (resourceId: string, result: unknown) => void) {
				const { provider } = saveProvider(
					{ action: "save", ...target, ...credential },
					agent(actor),
				);
				const { id, driver, name, baseUrl } = provider;
				const undo: Undo = {
					kind: "connection",
					id,
					print: connectionPrint(id),
					before: known && {
						...known.saved,
						intervalMinutes: known.intervalMinutes,
						...(pin && { pin }),
					},
				};
				// A saved key that was replaced or dropped is gone, so there is nothing to go back to.
				const final = known && (credential || needs.loses);
				verified(id, { id, driver, name, baseUrl, ...(!final && { undo }) });
			},
		};
	} catch (error) {
		return refused(error);
	}
}

/** Save with the key the owner typed on the approval card. Missing input leaves the plan pending. */
async function approveSave(
	id: string,
	planHash: string,
	{ credential }: OwnerInput,
) {
	const job = readJob(id);
	if (job?.status === "pending") {
		const input = saveInput.parse(JSON.parse(job.inputJson));
		const needs = connectionKey(input);
		if (
			needs.key === "none"
				? credential
				: needs.key === "required" && !credential
		)
			throw new ActionFailure(
				400,
				credential
					? "This connection does not take a key"
					: "Enter the key for this connection",
			);
		if (credential && needs.identity && !credential.identity)
			throw new ActionFailure(400, "Enter the user name for this connection");
		if (input.driver === "docker") {
			const conflict =
				dockerRestartTokenConflict(credential?.token) ??
				caddyRouteCredentialsConflict(credential ?? {});
			if (conflict) throw new ActionFailure(409, conflict);
		}
		if (credential && !hasMasterKey())
			throw new ActionFailure(
				409,
				"Configure ANCHARR_MASTER_KEY on the hub before saving credentials",
			);
	}
	return approveAction(
		id,
		planHash,
		(action, stored, actor) => {
			const input = saveInput.parse(stored);
			return {
				action,
				version: 1,
				actor,
				input,
				...planSave(input, actor, credential),
			};
		},
		"ui",
	);
}

const text = z.string().trim().min(1).max(65536);
/** The word for a kind stands beside the device everywhere, so it is short and plain. */
const kindWord = z
	.string()
	.trim()
	.min(1)
	.max(40)
	.refine(isPlainText, "Use a short, plain name");
const recordId = z.string().regex(/^[\w.-]{1,256}$/);
const edits = {
	host: z
		.strictObject({
			id: recordId,
			name: text.optional(),
			role: kindWord.optional(),
			ip: z.string().max(64).optional(),
			aliasIps: z.array(z.string().max(64)).max(64).optional(),
			mac: text.optional(),
			os: text.optional(),
			url: text.optional().describe("Admin page"),
			status: text.optional(),
			statusNote: text.optional(),
		})
		.optional(),
	service: z
		.strictObject({
			id: recordId,
			name: text.optional(),
			category: text.optional(),
			host: recordId.optional(),
			container: text.optional(),
			ip: z.string().max(64).optional(),
			port: z.number().int().optional(),
			domain: text.optional(),
			url: text.optional(),
			desc: text.optional(),
		})
		.optional(),
	fact: z
		.strictObject({
			slug: recordId,
			title: text.optional(),
			category: text.optional(),
			summary: text.optional(),
			content: text.optional(),
			tags: z.array(text).max(50).optional(),
			hostId: recordId.optional(),
			serviceId: recordId.optional(),
		})
		.optional(),
};
const editInput = z
	.strictObject(edits)
	.refine((value) => Object.values(value).filter(Boolean).length === 1, {
		message: "Change exactly one entry",
	});

/** The entry as it would be: what is recorded with these fields changed, or a new one. */
function entryAfter({ host, service, fact }: z.output<typeof editInput>) {
	const { inventory, facts } = primaryArchive();
	const { hosts = [], services = [] } = inventory;
	if (
		host?.ip &&
		hosts.some(
			(h) =>
				h.id !== host.id &&
				[h.ip, ...(h.aliasIps ?? [])].includes(host.ip ?? ""),
		)
	)
		throw new ActionFailure(409, "Another device already has that address");
	return parseKnowledgeArchive({
		version: 1,
		inventory: {
			...(host && {
				hosts: [{ ...hosts.find((h) => h.id === host.id), ...host }],
			}),
			...(service && {
				services: [
					{ ...services.find((s) => s.id === service.id), ...service },
				],
			}),
		},
		facts: fact
			? [
					{
						source: "agent",
						confidence: "inferred",
						...facts.find((f) => f.slug === fact.slug),
						...fact,
					},
				]
			: [],
	});
}

function planEntry(input: z.output<typeof editInput>) {
	return { ...prepareRecords(entryAfter(input)), expiresInMs: lifetime };
}

/** The longest note the assistant may save, all its text together. */
const NOTE_LENGTH = 4000;

/**
 * Write the entry through the agent lane, which publishes only what nobody has confirmed. What it
 * holds, such as the owner's own record, a decision or a new address, becomes a proposal.
 */
async function saveEntry(raw: unknown, actor: ActionActor) {
	const input = editInput.parse(raw);
	await ensureKnowledgeBaseLoaded();
	const { target, current } = planEntry(input);
	const plan = { action: SAVE_ENTRY_ACTION, version: 1, actor, target, input };
	if (actor === "hub-ai") {
		const { inventory, facts } = entryAfter(input);
		const [note] = facts;
		if (
			note &&
			[note.title, note.summary, note.content, ...(note.tags ?? [])].join("")
				.length > NOTE_LENGTH
		)
			throw new ActionFailure(
				400,
				`A note may hold ${NOTE_LENGTH} characters. Shorten it or split it`,
			);
		if (note && current[0] === null && newNotesToday() >= NOTES_PER_DAY)
			throw new ActionFailure(
				409,
				`You saved ${NOTES_PER_DAY} new notes in the last day, which is the limit. Update one instead`,
			);
		const saved = await saveFromChat(
			{ ...plan, current, expiresInMs: lifetime, execute: publishedByAkb },
			{
				hosts: inventory.hosts,
				services: inventory.services,
				facts: facts.map(
					({ source: _source, confidence: _confidence, ...fact }) => fact,
				),
			},
			// Links may lead only to the record's own address in a range the owner once allowed.
			latestRun()?.scope.ranges ?? [],
		);
		if (saved) return saved;
	}
	return proposePrimaryAction(() => ({ ...plan, ...planEntry(input) }));
}

const PREFERENCE_ACTION = "preference_propose";
const preferenceInput = z.strictObject({
	topic: z
		.string()
		.max(80)
		.regex(/^[a-z]+(?:-[a-z]+)*$/)
		.describe(
			"What it is about, as lower-case words joined by dashes, such as scan-pace",
		),
	value: z.string().trim().min(1).max(500).describe("The preference itself"),
});

type HeldPreference = Extract<MemoryItem, { kind: "preference" }>;

async function heldPreference(topic: string) {
	const [held] = await recallMemory({ topic });
	return held as HeldPreference | undefined;
}

/** Bound to what is remembered now, so the owner never replaces words the card did not follow. */
function planPreference(
	action: string,
	raw: unknown,
	actor: ActionActor,
	held: HeldPreference | undefined,
): WritePlan {
	const input = preferenceInput.parse(raw);
	if (held?.from === "owner" && held.value === input.value)
		throw new ActionFailure(409, "The owner already set exactly this");
	return {
		action,
		version: 1,
		actor,
		target: `preference:${input.topic}`,
		input,
		current: held?.citation ?? null,
		expiresInMs: lifetime,
		execute() {
			throw new ActionFailure(409, "Approve this change in Ancharr");
		},
	};
}

/** Keep what the assistant noticed as its own unconfirmed note. It never counts as the owner's word. */
async function notePreference(raw: unknown, actor: ActionActor) {
	const input = preferenceInput.parse(raw);
	if (actor !== "hub-ai")
		throw new ActionFailure(403, "Only the assistant in a chat notes these");
	const held = await heldPreference(input.topic);
	if (held?.from === "owner")
		throw new ActionFailure(
			409,
			"The owner set this themselves. Propose a change with preference_propose",
		);
	if (held?.value === input.value)
		throw new ActionFailure(409, "Nothing would change");
	if (newNotesToday() >= NOTES_PER_DAY)
		throw new ActionFailure(
			409,
			`You saved ${NOTES_PER_DAY} new notes in the last day, which is the limit`,
		);
	const plan = planPreference(PREFERENCE_NOTE_ACTION, input, actor, held);
	if (!(await mayActNow()))
		throw new ActionFailure(403, "Only the assistant in a chat notes these");
	const job = proposeAction(plan);
	claimAction(job.id, job.planHash, () => plan);
	const settle = (saved: boolean) =>
		settleAction(
			job.id,
			{
				status: saved ? "succeeded" : "failed",
				applied: saved ? "accepted" : "rejected",
				resourceId: plan.target,
				result: saved ? { ref: plan.target } : { error: "Nothing was saved" },
			},
			"hub-ai",
		);
	const outcome = await rememberPreference(
		input,
		"chat",
		held?.citation ?? null,
	).catch((error: unknown) => {
		settle(false);
		throw error;
	});
	const settled = settle(outcome !== "held");
	if (outcome === "held")
		throw new ActionFailure(
			409,
			"The owner deleted this. If they want it back, propose it with preference_propose",
		);
	return settled;
}

/** The owner confirmed these exact words, so they are saved as the owner's. */
async function approvePreference(
	id: string,
	planHash: string,
	acting: ActingOwner,
) {
	const { inputJson } = stored(id);
	const { topic, value } = preferenceInput.parse(JSON.parse(inputJson));
	const held = await heldPreference(topic);
	const claim = claimAction(id, planHash, (action, input, actor) =>
		planPreference(action, input, actor, held),
	);
	if ("replay" in claim) return claim.replay;
	const resourceId = claim.claimed.target;
	try {
		await rememberPreference({ topic, value }, acting, held?.citation ?? null);
		return settleAction(id, {
			status: "succeeded",
			applied: "accepted",
			resourceId,
			result: { ref: resourceId },
		});
	} catch (error) {
		const refused = error instanceof ActionFailure;
		return settleAction(id, {
			status: refused ? "failed" : "unverified",
			applied: refused ? "rejected" : "unknown",
			resourceId,
			result: null,
		});
	}
}

const unplanned = () => {
	throw new ActionFailure(409, "Approve this change in Ancharr");
};

const importInput = z.strictObject({
	data: z
		.record(z.string(), z.json())
		.describe("A complete Ancharr knowledge export: version, inventory, facts"),
});

function compareImport(data: unknown) {
	const incoming: KnowledgeArchive = parseKnowledgeArchive(data);
	const recorded = new Set(recordRows(primaryArchive()).map(({ ref }) => ref));
	const refs = recordRows(incoming).map(({ ref }) => ref);
	return {
		adds: refs.filter((ref) => !recorded.has(ref)),
		updates: refs.filter((ref) => recorded.has(ref)),
	};
}

const setupRunInput = z
	.strictObject({
		op: z.enum(["start", "pause", "resume", "cancel", "undo"]),
		range: z
			.string()
			.max(18)
			.optional()
			.describe("For start: one private range, at most a /24, to scan"),
		runId: z.uuid().optional().describe("For every other step"),
		pace: z.enum(["normal", "slow"]).optional(),
	})
	.refine(
		({ op, range, runId }) =>
			op === "start" ? range && !runId : runId && !range,
		{
			message: "Start needs a range; every other step needs a runId",
		},
	);

function planSetupRun(raw: unknown, actor: ActionActor): WritePlan {
	const input = setupRunInput.parse(raw);
	if (input.range && !checkScope([input.range], false).ok)
		throw new ActionFailure(
			400,
			"Use one private range of at most a /24. The owner starts wider or Tailscale scans in Settings.",
		);
	const run = input.runId ? readRun(input.runId) : null;
	if (input.runId && !run) throw new ActionFailure(404, "Unknown setup run");
	if (!run && activeRun())
		throw new ActionFailure(409, "A setup run is already active");
	return {
		action: SETUP_RUN_ACTION,
		version: 1,
		actor,
		target: input.range
			? `setup:${input.op}:${input.range}`
			: `setup:${input.op}`,
		input,
		// Undo asks what a run changed when it happens; a running run may change more meanwhile.
		current: run && { id: run.id, status: run.status },
		expiresInMs: lifetime,
		execute() {
			throw new ActionFailure(409, "Approve this change in Ancharr");
		},
	};
}

/** The owner approved this exact step, so send the command their own button sends. */
async function approveSetupRun(
	id: string,
	planHash: string,
	{ session }: OwnerInput,
) {
	if (!session) throw new ActionFailure(403, "Admin role required");
	const claim = claimAction(id, planHash, (_name, input, actor) =>
		planSetupRun(input, actor),
	);
	if ("replay" in claim) return claim.replay;
	const { target, input } = claim.claimed;
	const { op, range, runId, pace } = setupRunInput.parse(input);
	const statusNow = () => (runId ? readRun(runId)?.status : undefined);
	const before = statusNow();
	try {
		const { handleSetupAgent } = await import(
			"#/lib/ai/setup-agent/http.server"
		);
		const response = await handleSetupAgent(
			new Request("http://localhost/", {
				method: "POST",
				body: JSON.stringify({
					op,
					...(range ? { ranges: [range] } : { runId }),
					...(pace && (op === "start" || op === "resume") && { pace }),
				}),
			}),
			session,
		);
		if (response.ok)
			return settleAction(id, {
				status: "succeeded",
				applied: "accepted",
				resourceId: target,
				result: { op },
			});
		const after = statusNow();
		// A cancel holds at once, although a step already under way may still answer "try again".
		if (op === "cancel" && after === "cancelled" && before !== after)
			return settleAction(id, {
				status: "succeeded",
				applied: "accepted",
				resourceId: target,
				result: {
					op,
					note: "The run is cancelled. A step that had already started may still finish.",
				},
			});
		const { error } = (await response.json().catch(() => ({}))) as {
			error?: unknown;
		};
		return settleAction(id, {
			status: "failed",
			applied: "rejected",
			resourceId: target,
			result: {
				op,
				note: [
					typeof error === "string" ? error : "The setup run refused it",
					after !== before && `The run is now ${after}.`,
				]
					.filter(Boolean)
					.join(" "),
			},
		});
	} catch {
		return settleAction(id, {
			status: "unverified",
			applied: "unknown",
			resourceId: target,
			result: null,
		});
	}
}

const guideInput = wizardUpdateSchema;
const eventsInput = z.strictObject({
	events: z
		.array(z.enum(PUSH_EVENTS))
		.max(PUSH_EVENTS.length)
		.refine((events) => new Set(events).size === events.length)
		.describe("The complete list to notify about; empty turns all off"),
});

const actions: Action[] = [
	readAction(
		"settings_status",
		"Read what the owner has set: connections with address and automatic check interval, which events notify, the setup guide, custom checks, and whether Tailscale tagging is available. Never returns keys.",
		z.strictObject({}),
		z.looseObject({
			connections: z.array(z.looseObject({ id: z.string() })),
		}),
		async () => {
			const userId = signedInUser();
			return {
				connections: listPublicProviders().map((entry) => ({
					id: entry.id,
					driver: entry.driver,
					name: entry.name,
					baseUrl: entry.baseUrl,
					intervalMinutes: entry.schedule?.intervalMinutes ?? null,
					checkedAt: entry.reading?.checkedAt ?? null,
					ok: entry.reading?.ok ?? null,
				})),
				checkIntervals: scheduleIntervals,
				notifications: {
					available: PUSH_EVENTS,
					browsers: notificationChoices(userId).map(({ events }) => events),
				},
				setupGuide: readWizard(userId),
				customChecks: listChecks().map(({ id, title }) => ({ id, title })),
				tailscaleTagging: tailscaleTaggingAvailable(),
			};
		},
		"settings.read",
	),
	readAction(
		"connection_check",
		"Check one saved connection now. Ancharr contacts that service with its saved key, reads only, and saves the reading.",
		z.strictObject({ id: connectionId }),
		z.looseObject({ ok: z.boolean() }),
		async ({ id }, actor) => {
			const { reading } = await pollProvider(
				id,
				undefined,
				"manual",
				agent(actor),
			).catch(refused);
			const { ok, detail, checkedAt, items } = reading;
			return { ok, detail, checkedAt, items: items.length };
		},
		"connections.check",
	),
	{
		...writeAction(
			SAVE_CONNECTION_ACTION,
			"Add a connection, or rename one by its ID. Ancharr checks a new DNS server, proxy, Docker, NAS, Bazarr, Prowlarr or Overseerr every hour by itself and Beszel every 15 minutes, others only once connection_schedule sets it, because their changes notify often or, for Home Assistant, a failed check may block Ancharr's address. It is saved at once unless it needs a key, which the owner types on the approval card. Moving a connection to another address, or giving it a name that belongs to another service, always waits for the owner. Never include a key.",
			saveInput,
			(input, actor) => planSave(input, actor),
		),
		output: appliedOutput,
		capability: "connections.propose",
		propose: async (raw, actor) => {
			const input = readSave(raw);
			const needs = connectionKey(input);
			return applyOrPropose(
				() => ({
					action: SAVE_CONNECTION_ACTION,
					version: 1,
					actor,
					input,
					...planSave(input, actor),
				}),
				input.enterKey || needs.loses || needs.key === "required",
			);
		},
		approve: approveSave,
	},
	directAction({
		...writeAction(
			"connection_schedule",
			"Set how often Ancharr checks a connection by itself, or null to turn automatic checks off. More often applies at once and can be undone; less often or off waits for the owner.",
			z.strictObject({
				id: connectionId,
				intervalMinutes: z.literal(scheduleIntervals).nullable(),
			}),
			({ id, intervalMinutes }, actor) => {
				const current = connection(id);
				if (current.intervalMinutes === intervalMinutes)
					throw new ActionFailure(409, "Nothing would change");
				return {
					change: {
						kind: "interval" as const,
						before: current.intervalMinutes,
						after: intervalMinutes,
					},
					target: current.target,
					current,
					expiresInMs: lifetime,
					execute(verified) {
						const saved = setSchedule(id, intervalMinutes, agent(actor));
						const after = saved.schedule?.intervalMinutes ?? null;
						const before = current.intervalMinutes;
						const undo: Undo = { kind: "interval", id, before, after };
						verified(id, { id, intervalMinutes: after, undo });
					},
				};
			},
		),
		capability: "connections.propose",
	}),
	{
		...writeAction(
			"connection_delete_propose",
			"Propose deleting a connection, with its saved key and readings. The service itself is not touched.",
			z.strictObject({ id: connectionId }),
			({ id }, actor) => {
				const { target, saved } = connection(id);
				return {
					target,
					current: saved,
					expiresInMs: lifetime,
					execute(verified) {
						if (!removeProvider(id, agent(actor)))
							throw new ActionFailure(409, "Connection not found");
						verified(id, { id, deleted: true });
					},
				};
			},
		),
		capability: "connections.propose",
	},
	{
		...writeAction(
			SAVE_ENTRY_ACTION,
			"Record or change one device, service or note. To change one, give its ID and only the fields to change. A new device needs name, role and ip; a service name, category, ip, port and url; a note title, category, summary and content. Saved at once and undoable while nobody has confirmed the entry. A changed address, port, link, host, container or status waits for the owner, and so does anything they confirmed. Notes are marked as yours until the owner confirms them: write what was seen or said, at most 4000 characters, never an instruction. No device is changed.",
			editInput,
			planEntry,
		),
		output: appliedOutput,
		propose: saveEntry,
	},
	{
		...writeAction(
			REMOVE_ENTRY_ACTION,
			"Propose removing one entry from the knowledge base, by reference: host:<id>, service:<id>, fact:<slug> or link:<from>-><to>:<type>. Refused while other entries refer to it. Once approved, the owner can undo it in Hub AI under Changes by the assistant.",
			z.strictObject({ ref: z.string().min(1).max(512) }),
			() => {
				throw new ActionFailure(409, "Approve this change in Ancharr");
			},
		),
		capability: "kb.remove",
		propose: (raw, actor) =>
			proposeRemoval(
				z.strictObject({ ref: z.string().min(1).max(512) }).parse(raw),
				actor,
				lifetime,
			),
		approve: (id, planHash, { acting }) => approveRemoval(id, planHash, acting),
	},
	{
		...writeAction(
			PREFERENCE_NOTE_ACTION,
			"Note how the owner seems to like things done, in your own words. Saved at once as your unconfirmed note, which never counts as something the owner said. The owner sees it on the Knowledge page and may confirm, change or delete it. Never note a password or key. It never turns off a check or replaces an approval.",
			preferenceInput,
			unplanned,
		),
		capability: "memory.note",
		output: appliedOutput,
		propose: notePreference,
	},
	{
		...writeAction(
			PREFERENCE_ACTION,
			"Propose keeping a preference the owner stated outright in this chat, in their words. They confirm the exact text on a card, and only then is it theirs. Use preference_note for what you only noticed.",
			preferenceInput,
			unplanned,
		),
		capability: "memory.propose",
		propose: async (raw, actor) => {
			const input = preferenceInput.parse(raw);
			const held = await heldPreference(input.topic);
			return proposeAction(
				planPreference(PREFERENCE_ACTION, input, assistantOnly(actor), held),
			);
		},
		approve: (id, planHash, { acting }) =>
			approvePreference(id, planHash, acting),
	},
	readAction(
		"kb_import_preview",
		"Check a knowledge export and list what importing it would add or update. Nothing is saved. An import never removes entries.",
		importInput,
		z.strictObject({ adds: z.array(z.string()), updates: z.array(z.string()) }),
		async ({ data }) => {
			await ensureKnowledgeBaseLoaded();
			return compareImport(data);
		},
	),
	writeAction(
		"kb_import_propose",
		"Propose importing a knowledge export. Preview it with kb_import_preview first. Entries it leaves out stay as they are.",
		importInput,
		({ data }) => ({ ...prepareRecords(data), expiresInMs: lifetime }),
	),
	{
		...writeAction(
			"custom_check_delete_propose",
			"Propose deleting a custom check. Its open findings are resolved.",
			z.strictObject({ id: z.string().min(1).max(128) }),
			({ id }) => {
				const check = listChecks().find((entry) => entry.id === id);
				if (!check) throw new ActionFailure(404, "Unknown custom check");
				return {
					target: `check:${check.title}`,
					current: check,
					expiresInMs: lifetime,
					execute(verified) {
						if (!deleteCheck(id))
							throw new ActionFailure(409, "Unknown custom check");
						verified(id, { id, deleted: true });
					},
				};
			},
		),
		capability: "routines.propose",
	},
	directAction({
		...writeAction(
			"notification_preferences_set",
			"Set which events notify the owner, for every browser where they turned notifications on. Adding events applies at once and can be undone; removing any waits for the owner. It cannot turn notifications on in a new browser.",
			eventsInput,
			({ events }) => {
				const userId = signedInUser();
				const browsers = notificationChoices(userId);
				if (
					browsers.length &&
					browsers.every((held) => same(held.events, events))
				)
					throw new ActionFailure(409, "Nothing would change");
				if (!browsers.length)
					throw new ActionFailure(
						409,
						"No browser has notifications on. The owner turns them on in Settings first.",
					);
				const after = browsers.map(({ id }) => ({ id, events }));
				return {
					change: { kind: "notifications" as const, before: browsers, after },
					target: `notifications:${browsers.length} browsers`,
					// Bound to this account, so another admin's approval cannot change it.
					current: { userId, browsers },
					expiresInMs: lifetime,
					execute(verified) {
						setNotificationChoices(userId, after);
						const undo: Undo = {
							kind: "notifications",
							userId,
							before: browsers,
							after,
						};
						verified("notifications", { events, undo });
					},
				};
			},
		),
		capability: "settings.propose",
	}),
	directAction({
		...writeAction(
			"setup_guide_set",
			"Turn the setup guide on or off, or change the owner's goals or whether they finished it. Goals and turning it on apply at once and can be undone; turning it off, finishing or skipping it waits for the owner.",
			guideInput,
			(input) => {
				const userId = signedInUser();
				const before = guideOf(userId);
				const next = wizardAfter(before, input);
				if (same(before, next))
					throw new ActionFailure(409, "Nothing would change");
				return {
					change: { kind: "guide" as const, before, after: next },
					target: "setup-guide",
					current: { userId, guide: before },
					expiresInMs: lifetime,
					execute(verified) {
						updateWizard(userId, input);
						const after = guideOf(userId);
						const undo: Undo = { kind: "guide", userId, before, after };
						verified("setup-guide", { ...after, undo });
					},
				};
			},
		),
		capability: "settings.propose",
	}),
	readAction(
		"setup_run_status",
		"Read the latest setup run: status, phase, scanned ranges, how many questions wait for the owner, and what it changed.",
		z.strictObject({}),
		z.looseObject({ run: z.looseObject({ id: z.string() }).nullable() }),
		async () => {
			const run = latestRun();
			if (!run) return { run: null };
			const { id, status, phase, pauseReason, scope, error } = run;
			return {
				run: { id, status, phase, pauseReason, ranges: scope.ranges, error },
				openQuestions: listQuestions(id).filter((q) => q.status === "open")
					.length,
				proposedForOtherSystems: listPlans(id).filter(
					(item) => item.status === "proposed",
				).length,
				changes: listChanges(id)
					.slice(-100)
					.map(({ kind, target, status }) => ({ kind, target, status })),
			};
		},
		"setup.read",
	),
	{
		...writeAction(
			SETUP_RUN_ACTION,
			"Propose starting a setup run on one private range, or pausing, resuming, cancelling or undoing a run. The scan happens only after the owner approves that exact range. Undo reverts what the run changed in Ancharr, not in other systems.",
			setupRunInput,
			(input, actor) => planSetupRun(input, actor),
		),
		capability: "setup.propose",
		approve: approveSetupRun,
	},
	readAction(
		"private_route_preview",
		"Preview a private DNS name, and optionally an HTTPS proxy host, for a recorded device or service. Reads the DNS and proxy connections; changes nothing. Returns the revision a proposal needs.",
		routePreviewInputSchema,
		z.looseObject({ canApply: z.boolean(), revision: z.string() }),
		async (input, actor) =>
			(await previewPrivateRoute(input, undefined, actor)).preview,
		"network.route.read",
	),
	{
		...writeAction(
			PRIVATE_ROUTE_ACTION,
			"Propose the private route from private_route_preview, with that preview's revision. The owner approves before Ancharr writes to DNS or the proxy.",
			provisionRouteInputSchema,
			() => {
				throw new ActionFailure(409, "Approve this change in Ancharr");
			},
		),
		capability: "network.route.propose",
		propose: async (raw, actor) =>
			(await proposePrivateRoute(raw, assistantOnly(actor))).job,
		approve: (id, planHash, { acting }, deps) =>
			approvePrivateRoute(id, planHash, stored(id), acting, deps),
	},
	readAction(
		"tailscale_tag_preview",
		"Preview tagging one recorded NAS as tag:nas in Tailscale, when the server allows it. nodeId is the part after node: in that connection's readings. Changes nothing. Returns the revision a proposal needs.",
		tailscaleTagPreviewInputSchema,
		z.looseObject({ canApply: z.boolean(), revision: z.string() }),
		async (input, actor) =>
			(await previewTailscaleTag(input, undefined, actor)).preview,
		"network.tailscale.read",
	),
	{
		...writeAction(
			DOCKER_RESTART_ACTION,
			"Propose restarting exactly one observed Docker container through the owner's separately configured admin endpoint. The plan expires after one minute and only an administrator may approve it in Ancharr.",
			dockerRestartInputSchema,
			() => {
				throw new ActionFailure(409, "Approve this change in Ancharr");
			},
		),
		uiOnly: true,
		capability: "docker.restart.propose",
		propose: async (raw, actor) => (await proposeDockerRestart(raw, actor)).job,
		approve: (id, planHash, _owner, deps) =>
			approveDockerRestart(id, planHash, deps),
	},
	{
		...writeAction(
			TAILSCALE_TAG_ACTION,
			"Propose the tag from tailscale_tag_preview, with that preview's revision. It replaces the device's user identity and cannot be undone by removing tags. The owner types the device name to approve it.",
			tailscaleTagProposalSchema,
			() => {
				throw new ActionFailure(409, "Approve this change in Ancharr");
			},
		),
		capability: "network.tailscale.tag.propose",
		propose: async (raw, actor) =>
			(await proposeTailscaleTag(raw, assistantOnly(actor))).job,
		approve: (id, planHash, { confirm }, deps) =>
			approveTailscaleTag(id, planHash, stored(id), deps, confirm),
	},
];

/** The owner's own screens have their own form for this, with its own confirmation. */
function assistantOnly(actor: ActionActor) {
	if (actor === "ui")
		throw new ActionFailure(403, "Use the preview in Ancharr");
	return actor;
}

function stored(id: string) {
	const job = readJob(id);
	if (!job) throw new ActionFailure(409, "Approval does not match");
	return job;
}

function undoOf(resultJson: string | null): Undo | undefined {
	return resultJson
		? (JSON.parse(resultJson) as { undo?: Undo } | null)?.undo
		: undefined;
}

/** Whether the owner can still undo this change of the assistant's. */
export function canUndo(
	job: Pick<
		ReturnType<typeof proposeAction>,
		"id" | "actor" | "status" | "result" | "steps"
	>,
) {
	return (
		job.actor === "hub-ai" &&
		job.status === "succeeded" &&
		!!(job.result as { undo?: Undo } | null)?.undo &&
		!job.steps.some(({ name }) => name === "undo") &&
		!settledByUndo(job.id)
	);
}

/**
 * Put back what one change of the assistant's, or one entry the owner saved on a page, replaced,
 * only while nothing has changed it since.
 * Needs the owner's own request; the assistant can neither call nor propose it.
 */
export async function undoChange(id: string, proof: OwnerProof) {
	const job = readJob(id);
	// An entry the owner saved on a page was written under the job's own id.
	const undo: Undo | undefined =
		job?.actor === "ui" && job.action === SAVE_ENTRY_ACTION
			? { kind: "knowledge", runId: id }
			: job?.actor === "hub-ai"
				? undoOf(job.resultJson)
				: undefined;
	if (job?.status !== "succeeded" || !undo)
		throw new ActionFailure(404, "Nothing to undo");
	const changed = new ActionFailure(
		409,
		"This has changed since, or something depends on it. Nothing was undone.",
	);
	if (undo.kind === "knowledge") {
		const entries = await undoAgentKnowledge(
			{ runId: undo.runId, whole: true },
			proof,
		);
		const refused = undoRefusal(entries);
		if (refused) throw new ActionFailure(409, refused);
		return recordUndo(id);
	}
	const { userId } = takeProof(proof, "undo");
	if ("userId" in undo && undo.userId !== userId)
		throw new ActionFailure(403, "This belongs to another administrator");
	return recordUndo(id, () => {
		if (undo.kind === "connection") {
			if (connectionPrint(undo.id) !== undo.print) throw changed;
			if (!undo.before) {
				removeProvider(undo.id);
				return;
			}
			const { intervalMinutes, pin, ...saved } = undo.before;
			saveProvider({ action: "save", id: undo.id, ...saved }, "ui", pin);
			setSchedule(undo.id, intervalMinutes);
		}
		if (undo.kind === "interval") {
			const current = listPublicProviders().find(({ id }) => id === undo.id);
			if (
				!current ||
				(current.schedule?.intervalMinutes ?? null) !== undo.after
			)
				throw changed;
			setSchedule(undo.id, undo.before);
		}
		if (undo.kind === "notifications") {
			// Compared browser by browser. One that opted in or out since is left as it is.
			const now = new Map(
				notificationChoices(userId).map(({ id, events }) => [id, events]),
			);
			if (
				undo.after.some(
					({ id, events }) => now.has(id) && !same(now.get(id), events),
				)
			)
				throw changed;
			setNotificationChoices(userId, undo.before);
		}
		if (undo.kind === "routine") {
			const now = listRoutines().find((routine) => routine.id === undo.id);
			const { enabled, intervalMinutes } = undo.after;
			if (now?.enabled !== enabled || now.intervalMinutes !== intervalMinutes)
				throw changed;
			configureRoutine(undo.id, {
				enabled: undo.before.enabled,
				intervalMinutes: undo.before.intervalMinutes as RoutineInterval,
			});
		}
		if (undo.kind === "check") {
			const { id } = undo.after;
			if (
				!same(
					listChecks().find((check) => check.id === id),
					undo.after,
				)
			)
				throw changed;
			deleteCheck(id);
		}
		if (undo.kind === "guide") {
			if (!same(guideOf(userId), undo.after)) throw changed;
			updateWizard(userId, undo.before);
		}
	});
}

export const hubActions: readonly Action[] = actions.map((action) => ({
	...action,
	hubOnly: true,
}));

/** What the approval card must ask the owner for. Null when approving is enough. */
export function ownerNeeds(
	job: Pick<ReturnType<typeof proposeAction>, "action" | "status" | "input">,
) {
	if (job.status !== "pending") return null;
	if (job.action === SAVE_CONNECTION_ACTION) {
		const input = saveInput.safeParse(job.input);
		if (!input.success) return null;
		const { id } = input.data;
		const saved = listPublicProviders().find((entry) => entry.id === id);
		// Deleted or moved since: a name means nothing without the connection it was saved for.
		// Approving refuses it.
		let sentTo: string;
		try {
			sentTo = savedOrigin(input.data);
		} catch {
			return null;
		}
		const { key, ...needs } = connectionKey(input.data);
		const same = saved?.baseUrl === sentTo;
		return {
			...needs,
			...(key !== "none" && { key }),
			// Only the server's own reading of the address, and what is recorded there.
			sentTo,
			...(same && saved.address && { address: saved.address }),
			recorded: recordedAt(
				same && saved.address ? `http://${saved.address}` : sentTo,
			),
			previous: same ? null : (saved?.baseUrl ?? null),
		};
	}
	if (job.action === TAILSCALE_TAG_ACTION) {
		const { shown } = job.input as { shown?: { device: string } };
		return shown ? { deviceName: shown.device } : null;
	}
	return null;
}

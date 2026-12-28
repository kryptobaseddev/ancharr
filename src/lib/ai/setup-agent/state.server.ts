import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { db, sqlite } from "#/db";
import { jobs } from "#/db/schema";
import {
	type ActionActor,
	ActionFailure,
	auditAction,
	waitsForOwner,
} from "#/lib/actions/journal.server";
import { needsOwner } from "#/lib/actions/watching";
import type { OriginPin } from "#/lib/adapters/named-origin";
import type { Driver } from "#/lib/adapters/providers";
import {
	connectionPrint,
	listPublicProviders,
	type ProviderRegistryDeps,
	pollProvider,
	removeProvider,
	saveProvider,
} from "#/lib/adapters/registry.server";
import {
	type AgentChanges,
	type AgentWriteResult,
	writeAgentKnowledge,
} from "#/lib/kb/akb/agent-lane.server";
import {
	previewAgentUndo,
	type UndoEntry,
	undoAgentKnowledge,
} from "#/lib/kb/akb/agent-undo.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import { KnowledgeValidationError } from "#/lib/kb/archive";
import {
	ensureKnowledgeBaseLoaded,
	readKnowledgeSnapshotFromDb,
} from "#/lib/kb/engine.server";
import { serviceAddress } from "#/lib/kb/named-service";
import { connectionChange } from "#/lib/mcp/hub-actions.server";
import { approveAsHubAi, invokeAction } from "#/lib/mcp/tools";
import type { OwnerProof } from "#/lib/owner-proof.server";
import {
	configureRoutine,
	deleteCheck,
	listChecks,
	listRoutines,
	type RoutineInterval,
	type ScheduleId,
} from "#/lib/routines/engine.server";
import { checkStarter } from "./starter.server";
import {
	appendEvent,
	ChangeCapReached,
	checkLease,
	closeProposals,
	holdsUndo,
	interruptedUndos,
	isApplied,
	knowledgeProposals,
	listChanges,
	listWork,
	MAX_CHANGES,
	observationMap,
	readRun,
	recordChange,
	setChangeStatus,
	settleApplied,
	settleInterruptedUndo,
	UndoLost,
} from "./store.server";
import { type ChangeKind, givenNames, type SetupChange } from "./types";

/**
 * Ancharr's own state, the tier the agent changes without asking. Knowledge goes through AKB's
 * agent lane with server-assigned provenance and one idempotency key per step; connections,
 * routines and checks go through the action journal and are approved here by server policy.
 * Every change lands in the run's ledger, which undo walks.
 */
const ACTOR = "hub-ai" satisfies ActionActor;

/** The model can fix this: evidence or a reference that does not belong to the record. */
export class KnowledgeRefused extends ActionFailure {
	constructor() {
		super(
			400,
			"Knowledge refused the write: every record must refer to recorded entries, and evidence must be this run's observations of that record's own address.",
		);
	}
}

const kindOfRef = (ref: string): ChangeKind =>
	ref === "network"
		? "network"
		: (ref.slice(0, ref.indexOf(":")) as ChangeKind);

/**
 * One knowledge step. The server supplies run, step, agent and the observations map; the same
 * step with the same input never writes twice, and a held record is left untouched.
 */
export async function writeKnowledge(
	runId: string,
	step: string,
	changes: AgentChanges,
	evidence: Record<string, string[]> = {},
	/** Names a record links to, each with the address this run knows it leads to. */
	names?: ReadonlyMap<string, string>,
): Promise<AgentWriteResult> {
	if (listChanges(runId).length >= MAX_CHANGES) throw new ChangeCapReached();
	checkLease(runId);
	let result: AgentWriteResult;
	try {
		result = await writeAgentKnowledge({
			agent: "setup",
			runId,
			step,
			changes,
			evidence,
			observations: observationMap(runId),
			// Records must lead to their own address inside the ranges the owner approved.
			scope: {
				ranges: readRun(runId)?.scope.ranges ?? [],
				...(names && { names }),
			},
			// A held record is filed for the administrator who started the run to approve.
			...(readRun(runId)?.userId && {
				propose: { startedBy: readRun(runId)?.userId as string },
			}),
		});
	} catch (error) {
		if (error instanceof KnowledgeValidationError) throw new KnowledgeRefused();
		throw error;
	}
	const phase = readRun(runId)?.phase ?? "correlate";
	for (const entry of result.entries) {
		if (entry.outcome === "published")
			recordChange(runId, {
				kind: kindOfRef(entry.ref),
				target: entry.ref,
				before: null,
				after: { step, basis: entry.basis },
				jobId: null,
			});
		if (entry.outcome === "held")
			appendEvent(
				runId,
				"note",
				phase,
				`Left ${entry.ref} as it is (${entry.reason ?? "held"}).`,
				{ ref: entry.ref, reason: entry.reason ?? null },
			);
	}
	if (result.entries.some((e) => e.outcome === "published"))
		appendEvent(runId, "change", phase, `Recorded ${step}.`, {
			step,
			refs: result.entries.map((e) => e.ref),
		});
	return result;
}

export async function applyHost(
	runId: string,
	host: { hostId: string; name: string; role: string; ip: string; url: string },
	evidence: string[],
): Promise<AgentWriteResult> {
	const ref = `host:${host.hostId}`;
	return writeKnowledge(
		runId,
		ref,
		{
			hosts: [
				{
					id: host.hostId,
					name: host.name,
					role: host.role,
					ip: host.ip,
					url: host.url,
					status: "unverified",
				},
			],
		},
		evidence.length ? { [ref]: evidence } : {},
	);
}

export async function applyService(
	runId: string,
	service: {
		serviceId: string;
		name: string;
		category: string;
		/** Not set for a service known only by its name: nobody knows its device yet. */
		hostId?: string;
		/** Its one name, when it was found or recorded by that. The link then uses it. */
		domain?: string;
		ip: string;
		port: number;
		scheme: "http" | "https";
		/** A recorded service keeps its own link; a changed one would wait for the owner. */
		url?: string;
	},
	evidence: string[],
): Promise<AgentWriteResult> {
	const ref = `service:${service.serviceId}`;
	return writeKnowledge(
		runId,
		ref,
		{
			services: [
				{
					id: service.serviceId,
					name: service.name,
					category: service.category,
					...(service.hostId && { host: service.hostId }),
					...(service.domain && { domain: service.domain }),
					ip: service.ip,
					port: service.port,
					url:
						service.url ??
						(service.domain
							? new URL(`${service.scheme}://${service.domain}:${service.port}`)
									.origin
							: `${service.scheme}://${service.ip}:${service.port}`),
				},
			],
		},
		evidence.length ? { [ref]: evidence } : {},
		service.domain ? new Map([[service.domain, service.ip]]) : undefined,
	);
}

/** Agent notes are never "verified": the server stores them as observed or inferred. */
export async function applyFact(
	runId: string,
	fact: {
		slug: string;
		title: string;
		category:
			| "topology"
			| "hardware"
			| "storage"
			| "network"
			| "runbook"
			| "caveat";
		summary: string;
		content: string;
		hostId?: string;
		serviceId?: string;
		tags?: string[];
	},
	evidence: string[] = [],
): Promise<AgentWriteResult> {
	const ref = `fact:${fact.slug}`;
	return writeKnowledge(
		runId,
		// A new wording is a new step; the same wording replays without writing.
		`${ref}:${createHash("sha256").update(fact.content).digest("hex").slice(0, 12)}`,
		{ facts: [{ ...fact, tags: [...(fact.tags ?? []), "setup-agent"] }] },
		evidence.length ? { [ref]: evidence } : {},
	);
}

export async function applyLink(
	runId: string,
	link: { from: string; to: string; label: string; type: string },
): Promise<AgentWriteResult> {
	return writeKnowledge(runId, `link:${link.from}.${link.to}.${link.type}`, {
		links: [link],
	});
}

const receiptSchema = z.looseObject({
	id: z.string(),
	planHash: z.string(),
	target: z.string(),
	status: z.string(),
});

/**
 * Propose as hub-ai and approve as hub-ai: server policy, not model input, grants it, and only
 * for the fixed allow list in approveAsHubAi. The owner is never the approver here.
 */
async function proposeAndApprove(
	runId: string,
	action: string,
	input: unknown,
	intentId?: string,
): Promise<{ id: string; target: string; held: boolean }> {
	const { job } = await invokeAction(action, input, ACTOR);
	if (!job) throw new ActionFailure(500, "Expected a proposal");
	const pending = receiptSchema.parse(job);
	// The job id is stored with the intent before approval: after a restart the journal says
	// whether this exact job ran and what it made. Nothing is ever settled by likeness.
	if (intentId) setChangeStatus(intentId, "intent", { jobId: pending.id });
	// The lease is checked again right before the write, so a paused or taken-over run applies
	// nothing; its proposal is expired rather than left for anyone to approve.
	try {
		checkLease(runId);
	} catch (error) {
		sqlite
			.prepare(
				"UPDATE jobs SET status = 'expired' WHERE id = ? AND status = 'pending' AND actor = ?",
			)
			.run(pending.id, ACTOR);
		throw error;
	}
	let approved: unknown;
	try {
		approved = approveAsHubAi(pending.id, pending.planHash);
	} catch (error) {
		if (!(error instanceof ActionFailure && error.message === waitsForOwner))
			throw error;
		// Ancharr's rules leave this one to the owner: the proposal stays for them, and the change
		// is held, not failed.
		if (intentId) setChangeStatus(intentId, "held", { jobId: pending.id });
		appendEvent(
			runId,
			"change",
			readRun(runId)?.phase ?? "schedule",
			"A change waits for your approval under Needs your review.",
			{ job: pending.id, target: pending.target, held: true },
		);
		return { id: pending.id, target: pending.target, held: true };
	}
	const done = receiptSchema.parse(approved);
	if (done.status !== "succeeded")
		throw new ActionFailure(409, "The change did not verify");
	auditAction(ACTOR, "setup.auto_approve", "ok", pending.id);
	appendEvent(
		runId,
		"change",
		readRun(runId)?.phase ?? "schedule",
		`Applied ${action}.`,
		{ job: pending.id, target: pending.target },
	);
	return { id: pending.id, target: pending.target, held: false };
}

export async function applyRoutine(
	runId: string,
	change: {
		id: ScheduleId;
		enabled?: boolean;
		intervalMinutes?: RoutineInterval;
	},
): Promise<SetupChange> {
	const current = listRoutines().find((r) => r.id === change.id);
	if (!current) throw new ActionFailure(404, "Unknown routine");
	// Intent first: a restart between the write and the ledger entry is settled on resume.
	const intent = recordChange(runId, {
		kind: "routine",
		target: change.id,
		before: {
			enabled: current.enabled,
			intervalMinutes: current.intervalMinutes,
		},
		after: { enabled: change.enabled, intervalMinutes: change.intervalMinutes },
		jobId: null,
		status: "intent",
	});
	if (intent.status === "intent" && intent.jobId) settleOne(intent);
	const settledRoutine = listChanges(runId).find((c) => c.id === intent.id);
	if (settledRoutine?.status === "applied") return settledRoutine;
	// What the owner decided stays decided: setup never proposes it again.
	if (
		(intent.status !== "intent" && intent.status !== "failed") ||
		intent.jobStatus
	)
		return intent;
	// A retry starts from the routine as it is now, so undo restores the right value.
	if (intent.status === "failed") {
		checkLease(runId);
		sqlite.prepare("UPDATE setup_changes SET before_json = ? WHERE id = ?").run(
			JSON.stringify({
				enabled: current.enabled,
				intervalMinutes: current.intervalMinutes,
			}),
			intent.id,
		);
	}
	const job = await failOnThrow(intent.id, () =>
		proposeAndApprove(runId, "routine_configure_propose", change, intent.id),
	);
	if (job.held)
		return listChanges(runId).find((c) => c.id === intent.id) as SetupChange;
	const after = listRoutines().find((r) => r.id === change.id);
	setChangeStatus(intent.id, "applied", {
		after: { enabled: after?.enabled, intervalMinutes: after?.intervalMinutes },
		jobId: job.id,
	});
	return listChanges(runId).find((c) => c.id === intent.id) as SetupChange;
}

const checkPrint = (check: unknown): string =>
	createHash("sha256").update(JSON.stringify(check)).digest("hex");

function checkTitle(input: unknown): string {
	const title = (input as { title?: unknown } | null)?.title;
	return typeof title === "string" ? title : "";
}

/** What a check does, without its name: two checks with the same definition are the same. */
function checkDefinition(check: unknown): string {
	const { severity, match, when } = (check ?? {}) as Record<string, unknown>;
	const sorted = (value: unknown): unknown =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(
					Object.entries(value)
						.filter(([, v]) => v !== undefined)
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([k, v]) => [k, sorted(v)]),
				)
			: value;
	return checkPrint(sorted({ severity, match, when }));
}

/**
 * Create a check, unless one with the same definition exists already. Then nothing is created
 * and nothing is recorded, so no undo can ever delete the owner's own check; null is returned
 * and the report says so.
 */
export async function applyCheck(
	runId: string,
	check: unknown,
): Promise<SetupChange | null> {
	const step = `intent:${checkPrint(check).slice(0, 24)}`;
	const mine = () =>
		listChanges(runId).find(
			(c) => c.kind === "check" && (c.after as { step?: string }).step === step,
		);
	// Our own open intent is settled by its job first, so the check it made is never taken for
	// the owner's.
	const open = mine();
	if (open?.status === "intent" && open.jobId) settleOne(open);
	const done = mine();
	// Applied, or decided by the owner: either way setup never proposes it again.
	if (done?.status === "applied" || done?.jobStatus) return done;
	const ours = new Set(
		listChanges(runId)
			.filter((c) => c.kind === "check")
			.map((c) => c.target),
	);
	const same = listChecks().find(
		(c) => !ours.has(c.id) && checkDefinition(c) === checkDefinition(check),
	);
	if (same) {
		appendEvent(
			runId,
			"note",
			readRun(runId)?.phase ?? "schedule",
			"You already have a check that does this; setup left it as it is and added none.",
			{ ownerCheck: same.id },
		);
		return null;
	}
	const intent = recordChange(runId, {
		kind: "check",
		target: step,
		before: null,
		after: { title: checkTitle(check), step },
		jobId: null,
		status: "intent",
	});
	if (intent.status !== "intent" && intent.status !== "failed") return intent;
	const job = await failOnThrow(intent.id, () =>
		proposeAndApprove(runId, "custom_check_propose", check, intent.id),
	);
	if (job.held)
		return listChanges(runId).find((c) => c.id === intent.id) as SetupChange;
	const made = listChecks().find((c) => c.id === job.target);
	setChangeStatus(intent.id, "applied", {
		target: job.target,
		after: { id: job.target, print: made ? checkPrint(made) : null, step },
		jobId: job.id,
	});
	return listChanges(runId).find((c) => c.id === intent.id) as SetupChange;
}

/**
 * Settle one open intent by the job id stored with it, never by likeness: if the journal shows
 * that job succeeded, its target is ours and the change is applied. Otherwise it failed and runs
 * again; a proposal of ours still pending is expired so nobody can approve it later.
 */
const readChangeRun = (id: string): string =>
	(
		sqlite.prepare("SELECT run_id FROM setup_changes WHERE id = ?").get(id) as
			| { run_id: string }
			| undefined
	)?.run_id ?? "";

function settleOne(change: SetupChange): void {
	const job = change.jobId
		? (sqlite
				.prepare("SELECT status, target FROM jobs WHERE id = ? AND actor = ?")
				.get(change.jobId, ACTOR) as
				| { status: string; target: string }
				| undefined)
		: undefined;
	if (job?.status !== "succeeded") {
		if (job?.status === "pending")
			sqlite
				.prepare(
					"UPDATE jobs SET status = 'expired' WHERE id = ? AND status = 'pending'",
				)
				.run(change.jobId);
		setChangeStatus(change.id, "failed");
		return;
	}
	if (change.kind === "routine") {
		// What the job set, from the intent itself, never what the routine shows now.
		const before = change.before as {
			enabled: boolean;
			intervalMinutes: number;
		};
		const want = change.after as {
			enabled?: boolean;
			intervalMinutes?: number;
		};
		setChangeStatus(change.id, "applied", {
			after: {
				enabled: want.enabled ?? before.enabled,
				intervalMinutes: want.intervalMinutes ?? before.intervalMinutes,
			},
		});
	} else if (change.kind === "check") {
		const made = listChecks().find((c) => c.id === job.target);
		setChangeStatus(change.id, "applied", {
			target: job.target,
			after: {
				id: job.target,
				print: made ? checkPrint(made) : null,
				step: (change.after as { step?: string }).step ?? change.target,
			},
		});
	} else setChangeStatus(change.id, "failed");
}

/**
 * A step that throws settles its intent at once: applied if its job already succeeded (an error
 * after approval), failed otherwise. Never left open for a later settle.
 */
async function failOnThrow<T>(
	intentId: string,
	step: () => Promise<T>,
): Promise<T> {
	try {
		return await step();
	} catch (error) {
		const change = listChanges(readChangeRun(intentId)).find(
			(c) => c.id === intentId,
		);
		try {
			if (change?.status === "intent") settleOne(change);
		} catch {
			// The lease is gone: the next runner settles it from the same job id.
		}
		throw error;
	}
}

/** Settle the intents a restart left open. Connections commit with their ledger entry. */
export function settleIntents(runId: string): number {
	let settled = 0;
	for (const change of listChanges(runId)) {
		if (change.status !== "intent") continue;
		settled++;
		settleOne(change);
	}
	return settled;
}

/**
 * Save a read-only connection. Credentials were opened from a reference by the caller. A
 * connection that already exists for the same driver and origin is reused, so a resumed step
 * never saves a second one.
 */
export function applyConnection(
	runId: string,
	connection: {
		driver: Driver;
		name: string;
		baseUrl: string;
		identity?: string;
		token?: string;
		/** From connectionTarget: the address and certificate key the connection is bound to. */
		pin?: OriginPin;
	},
): SetupChange {
	const { pin, ...input } = connection;
	const recorded = listChanges(runId).find(
		(c) =>
			c.kind === "provider" &&
			c.status === "applied" &&
			(c.after as { driver?: string; baseUrl?: string }).driver ===
				connection.driver &&
			(c.after as { baseUrl?: string }).baseUrl === connection.baseUrl,
	);
	if (recorded) return recorded;
	// One immediate transaction, fenced first: only the runner holding the lease looks up the
	// registry and saves, so a runner that lost its lease, or a second process driving the same
	// run, can never save a second connection for the same driver and origin.
	return sqlite
		.transaction((): SetupChange => {
			checkLease(runId);
			checkStarter(runId);
			const same = listPublicProviders().filter(
				(p) =>
					p.driver === connection.driver && p.baseUrl === connection.baseUrl,
			);
			// A connection that already exists is reused as it is: never duplicated or overwritten.
			if (same.length)
				return recordChange(runId, {
					kind: "provider",
					target: same[0].id,
					before: { existing: same.map((p) => p.id) },
					after: {
						id: same[0].id,
						driver: connection.driver,
						baseUrl: connection.baseUrl,
						reused: true,
					},
					jobId: null,
					status: "manual",
				});
			// The rule chat uses too: a name that belongs to another service waits for the owner.
			if (
				needsOwner(
					connectionChange(undefined, {
						driver: connection.driver,
						name: connection.name,
						baseUrl: connection.baseUrl,
					}),
				)
			) {
				const target = `held:${connection.driver}:${connection.baseUrl}`;
				// Noted once: asked again, the held change is returned as it is.
				const known = listChanges(runId).find((c) => c.target === target);
				if (known) return known;
				const held = recordChange(runId, {
					kind: "provider",
					target,
					before: { existing: [] },
					after: { driver: connection.driver, baseUrl: connection.baseUrl },
					jobId: null,
					status: "held",
				});
				appendEvent(
					runId,
					"note",
					readRun(runId)?.phase ?? "connect",
					"A connection was not saved: its name belongs to another service. Add it yourself under Connections.",
					{ held: held.id },
				);
				return held;
			}
			const intent = recordChange(runId, {
				kind: "provider",
				target: `intent:${connection.driver}:${connection.baseUrl}`,
				before: { existing: [] },
				after: { driver: connection.driver, baseUrl: connection.baseUrl },
				jobId: null,
				status: "intent",
			});
			if (intent.status === "applied") return intent;
			// The save and its ledger entry commit together: undo never has to guess which
			// connection is ours.
			const { provider } = saveProvider(
				{ action: "save", ...input },
				ACTOR,
				pin,
			);
			setChangeStatus(intent.id, "applied", {
				target: provider.id,
				after: {
					id: provider.id,
					driver: provider.driver,
					baseUrl: provider.baseUrl,
					print: connectionPrint(provider.id),
				},
			});
			journalSavedConnection(runId, provider.id, connection);
			return listChanges(runId).find((c) => c.id === intent.id) as SetupChange;
		})
		.immediate();
}

/**
 * The journal's record of a connection setup saved by itself, the same line the assistant's
 * direct changes get in the briefing: a succeeded connection_save approved by hub-ai. Inputs
 * hold no key. Runs inside the save's own transaction.
 */
function journalSavedConnection(
	runId: string,
	providerId: string,
	connection: { driver: Driver; name: string; baseUrl: string },
): void {
	const id = randomUUID();
	const input = {
		driver: connection.driver,
		name: connection.name,
		baseUrl: connection.baseUrl,
		runId,
	};
	const key = createHash("sha256")
		.update(JSON.stringify(["setup", runId, providerId]))
		.digest("hex");
	const now = new Date();
	db.insert(jobs)
		.values({
			id,
			action: "connection_save",
			version: 1,
			actor: ACTOR,
			target: providerId,
			revision: key,
			inputJson: JSON.stringify(input),
			idempotencyKey: key,
			planHash: key,
			status: "succeeded",
			createdAt: now,
			expiresAt: now,
			resultJson: JSON.stringify({ providerId }),
		})
		.run();
	auditAction(ACTOR, "actions.approve", "ok", id);
}

/**
 * The owner entered the key again on a card that showed a changed certificate: bind the connection
 * this run saved to it. A connection the owner made is theirs to confirm on the Connections screen.
 */
export function reconfirmConnection(
	runId: string,
	id: string,
	connection: Parameters<typeof applyConnection>[1],
): SetupChange {
	const { pin, ...input } = connection;
	const made = listChanges(runId).find(
		(c) => c.kind === "provider" && c.status === "applied" && c.target === id,
	);
	if (!made)
		throw new ActionFailure(409, "Confirm this connection in Connections.");
	sqlite
		.transaction(() => {
			checkLease(runId);
			checkStarter(runId);
			saveProvider({ action: "save", id, ...input }, ACTOR, pin);
			setChangeStatus(made.id, "applied", {
				after: { ...(made.after as object), print: connectionPrint(id) },
			});
		})
		.immediate();
	return made;
}

/** A read-only check through a saved connection (observe tier). */
export async function testConnection(
	providerId: string,
	deps?: ProviderRegistryDeps,
): Promise<{ ok: boolean; detail: string; signInRefused: boolean }> {
	const { reading, signInRefused = false } = await pollProvider(
		providerId,
		deps,
		"manual",
		ACTOR,
	);
	return { ok: reading.ok, detail: reading.detail, signInRefused };
}

export interface UndoReport {
	undone: number;
	conflicts: number;
	manual: number;
	/** Proposals that still waited for the owner, withdrawn by a whole-run undo. */
	declined: number;
	/** Names, with the address, of what stays because it changed since. */
	kept: string[];
	/** The same for what stays because a record that stays belongs to it. */
	needed: string[];
}

export interface UndoPreview {
	knowledge: UndoEntry[];
	other: { id: string; kind: ChangeKind; target: string }[];
}

const knowledgeKinds = new Set<ChangeKind>([
	"host",
	"service",
	"fact",
	"link",
	"network",
]);

/** What undo would do, without doing it. The agent may show this; only the owner presses Undo. */
export async function previewUndo(runId: string): Promise<UndoPreview> {
	return {
		knowledge: await previewAgentUndo({ runId }),
		other: listChanges(runId)
			.filter((c) => c.status === "applied" && !knowledgeKinds.has(c.kind))
			.map(({ id, kind, target }) => ({ id, kind, target })),
	};
}

/** A record's own name, or its id when it has none or knowledge is not open. */
function recordName(ref: string): string {
	try {
		const snap = readKnowledgeSnapshotFromDb();
		const [kind, id] = [
			ref.slice(0, ref.indexOf(":")),
			ref.slice(ref.indexOf(":") + 1),
		];
		if (kind === "host") return snap.hosts.find((h) => h.id === id)?.name ?? id;
		if (kind === "service")
			return snap.services.find((s) => s.id === id)?.name ?? id;
		if (kind === "fact")
			return snap.facts.find((f) => f.slug === id)?.title ?? id;
		return id;
	} catch (error) {
		if (error instanceof KnowledgeUnavailable) return ref;
		throw error;
	}
}

/** What the owner knows a change by. */
async function changeName(runId: string, changeId: string) {
	const change = listChanges(runId).find((c) => c.id === changeId);
	if (!change) return undefined;
	const { kind, target } = change;
	if (kind === "provider")
		return listPublicProviders().find((p) => p.id === target)?.name;
	if (kind === "routine")
		return listRoutines().find((r) => r.id === target)?.title;
	if (kind === "check") return listChecks().find((c) => c.id === target)?.title;
	// Knowledge may not be open yet at start. Without it the change keeps its record's id.
	await ensureKnowledgeBaseLoaded().catch(() => undefined);
	return recordName(target);
}

/** The same with its address, so two of one name can be told apart. */
function keptName(ref: string): string {
	const name = recordName(ref).slice(0, 60);
	const id = ref.slice(ref.indexOf(":") + 1);
	let address: string | undefined;
	try {
		const { hosts, services } = readKnowledgeSnapshotFromDb();
		const service = services.find((s) => ref === `service:${s.id}`);
		address = service
			? serviceAddress(service)
			: hosts.find((h) => ref.startsWith("host:") && h.id === id)?.ip;
	} catch (error) {
		if (!(error instanceof KnowledgeUnavailable)) throw error;
	}
	return address && !name.includes(address) ? `${name} (${address})` : name;
}

function keptLine(kept: readonly string[], why: string): string {
	if (kept.length === 0) return "";
	const names = kept.slice(0, 5).map((name) => name.slice(0, 90));
	const more = kept.length - names.length;
	return ` Kept: ${names.join(", ")}${more ? ` and ${more} more` : ""}, because ${why}.`;
}

/** The owner's names given in this run, newest first. Each is a change of its own. */
const nameBatches = (runId: string): string[] =>
	[
		...new Set(
			listWork(runId, "candidate").flatMap((work) =>
				givenNames(work).map(({ batch }) => batch),
			),
		),
	]
		.sort()
		.reverse();

/**
 * At start and in the timer: settle undos whose process died. Knowledge is asked too, because it
 * can hold a write the run's own list lost; when it cannot answer, the owner presses Undo again.
 */
export async function settleInterruptedUndos(
	/** Only claims that ran out before this time. */
	before = Date.now(),
): Promise<void> {
	for (const { id, changeId, nothingLeft } of interruptedUndos(before)) {
		const finished =
			nothingLeft &&
			(await previewAgentUndo({ runId: id }).then(
				(entries) => entries.every((entry) => entry.status !== "ready"),
				() => false,
			));
		settleInterruptedUndo(
			id,
			finished,
			before,
			changeId ? await changeName(id, changeId) : undefined,
		);
	}
}

/**
 * Owner-only: compensate everything a run changed, newest first. Knowledge reverts per entry
 * only while the run's own revision is still the newest; anything changed since stays and is
 * reported as a conflict. Changes to other systems are never undone here.
 */
export async function undoRun(
	runId: string,
	only: string | undefined,
	proof: OwnerProof | undefined,
	/** The undo claim this request holds; every compensation checks it in its own transaction. */
	claimant?: string,
): Promise<UndoReport> {
	const held = <T>(work: () => T): T =>
		sqlite
			.transaction(() => {
				if (claimant && !holdsUndo(runId, claimant)) throw new UndoLost();
				return work();
			})
			.immediate();
	const all = listChanges(runId);
	const picked = only ? all.find((c) => c.id === only) : undefined;
	// Knowledge reverts per step: undoing one such change undoes every change of its step.
	const pickedStep =
		picked && knowledgeKinds.has(picked.kind)
			? (picked.after as { step?: string }).step
			: undefined;
	const changes = all
		.filter(
			(c) =>
				c.status === "applied" &&
				(!only ||
					c.id === only ||
					(pickedStep !== undefined &&
						knowledgeKinds.has(c.kind) &&
						(c.after as { step?: string }).step === pickedStep)),
		)
		.reverse();
	const report: UndoReport = {
		undone: 0,
		conflicts: 0,
		manual: 0,
		declined: 0,
		kept: [],
		needed: [],
	};
	// Conditional: a change another undo already settled is neither touched nor counted again.
	const settle = (
		change: SetupChange,
		status: SetupChange["status"],
		name = change.target,
		stays = report.kept,
	) => {
		if (!settleApplied(change.id, status)) return;
		if (status === "conflict") stays.push(name);
		if (status === "undone") report.undone++;
		else if (status === "conflict") report.conflicts++;
		else if (status === "manual") report.manual++;
	};

	const knowledge = changes.filter((c) => knowledgeKinds.has(c.kind));
	const reverted = (entry: UndoEntry | undefined) =>
		!entry || entry.status === "ready" || entry.status === "undone";
	const staying = (entry: UndoEntry | undefined) =>
		entry?.status === "needed" ? report.needed : report.kept;
	// A whole-run undo always asks the knowledge base, which knows every write of this run even
	// when the ledger lost one; the ledger is then rebuilt from its answer.
	if (!only || knowledge.length) {
		const step = only
			? (knowledge[0].after as { step?: string }).step
			: undefined;
		held(() => undefined);
		const answer = await undoAgentKnowledge(
			{
				runId,
				...(step && { step }),
				// The owner's names lie on top of what the run wrote, so they go first.
				...(!only && { first: nameBatches(runId) }),
			},
			proof,
			// Asked again right before the knowledge base writes, which can be long after planning.
			() => held(() => undefined),
		);
		const entries = new Map(answer.map((entry) => [entry.ref, entry]));
		held(() => {
			for (const change of knowledge) {
				const entry = entries.get(change.target);
				if (reverted(entry)) settle(change, "undone");
				else
					settle(change, "conflict", keptName(change.target), staying(entry));
			}
		});
		if (!only) {
			const known = new Set(
				listChanges(runId)
					.filter((c) => knowledgeKinds.has(c.kind))
					.map((c) => c.target),
			);
			for (const entry of answer) {
				if (known.has(entry.ref)) continue;
				const status = reverted(entry) ? "undone" : "conflict";
				if (status === "undone") report.undone++;
				else {
					report.conflicts++;
					staying(entry).push(keptName(entry.ref));
				}
				try {
					recordChange(runId, {
						kind: "fact",
						target: entry.ref,
						before: null,
						after: { fromUndo: true },
						jobId: null,
						status,
					});
				} catch (error) {
					if (!(error instanceof ChangeCapReached)) throw error;
				}
			}
		}
	}

	for (const change of changes) held(() => compensate(change));
	function compensate(change: SetupChange): void {
		if (!isApplied(change.id)) return;
		if (change.kind === "provider") {
			const after = change.after as {
				driver: string;
				baseUrl: string;
				print?: string | null;
			};
			const current = listPublicProviders().find((p) => p.id === change.target);
			if (!current) settle(change, "undone");
			else if (
				current.driver !== after.driver ||
				current.baseUrl !== after.baseUrl ||
				// Renamed or given another key since the run: the owner's now, so it stays.
				(after.print != null && connectionPrint(change.target) !== after.print)
			)
				settle(change, "conflict", current.name);
			else
				settle(
					change,
					removeProvider(change.target, "ui") ? "undone" : "conflict",
				);
		}
		if (change.kind === "routine") {
			const before = change.before as {
				enabled: boolean;
				intervalMinutes: RoutineInterval;
			};
			const after = change.after as {
				enabled: boolean;
				intervalMinutes: number;
			};
			const current = listRoutines().find((r) => r.id === change.target);
			// Already back where it was, such as on a retry: that is undone, not a conflict.
			if (
				current &&
				current.enabled === before.enabled &&
				current.intervalMinutes === before.intervalMinutes
			)
				settle(change, "undone");
			else if (
				!current ||
				current.enabled !== after.enabled ||
				current.intervalMinutes !== after.intervalMinutes
			)
				settle(change, "conflict");
			else {
				configureRoutine(change.target as ScheduleId, before);
				settle(change, "undone");
			}
		}
		if (change.kind === "check") {
			const current = listChecks().find((c) => c.id === change.target);
			const print = (change.after as { print?: string | null }).print;
			if (!current) settle(change, "undone");
			else if (print != null && checkPrint(current) !== print)
				settle(change, "conflict", current.title);
			else {
				deleteCheck(change.target);
				settle(change, "undone");
			}
		}
	}
	// The owner's undo: nothing this run left open may still be approved.
	if (!only) report.declined = held(() => closeProposals(runId));
	const approved =
		listChanges(runId).some((c) => c.status === "approved") ||
		knowledgeProposals(runId, "succeeded").length > 0;
	auditAction("ui", "setup.undo", "ok", runId);
	appendEvent(
		runId,
		"undo",
		readRun(runId)?.phase ?? "report",
		`Undo: ${report.undone} reverted, ${report.conflicts} kept, ${report.manual} need review.${keptLine(report.kept, `${report.kept.length === 1 ? "it" : "they"} changed since`)}${keptLine(report.needed, "something that stays belongs there")}${report.declined ? ` ${report.declined === 1 ? "1 change that waited for approval is" : `${report.declined} changes that waited for approval are`} withdrawn.` : ""}${approved ? " What was approved stays." : ""} Changes to other systems are not undone by a run.`,
		{ ...report },
	);
	return report;
}

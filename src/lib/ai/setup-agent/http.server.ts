import { randomUUID } from "node:crypto";
import { z } from "zod";
import { currentOrganization, db, sqlite } from "#/db";
import { auditLog } from "#/db/schema";
import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import { auditUserId } from "#/lib/audit-context.server";
import { isAuthorizedAdmin, isStillAdmin } from "#/lib/auth.server";
import type { AuthSession } from "#/lib/better-auth.server";
import {
	approveRanges,
	rangeRefusal,
} from "#/lib/discovery/approved-scope.server";
import { isPlainText } from "#/lib/discovery/identity";
import { ScopeError } from "#/lib/discovery/scope";
import { nodeTransport } from "#/lib/discovery/transport.server";
import { readJson } from "#/lib/json.server";
import { undoAgentKnowledge } from "#/lib/kb/akb/agent-undo.server";
import {
	recallMemory,
	recordOwnerAnswer,
	rememberPreference,
} from "#/lib/kb/akb/memory.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import {
	confirmNames,
	ensureKnowledgeBaseLoaded,
} from "#/lib/kb/engine.server";
import { assertSafeKnowledge } from "#/lib/kb/knowledge-safety";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import { rejectPrimaryProposal } from "#/lib/mcp/tools";
import { proveOwner } from "#/lib/owner-proof.server";
import { limitActionRequest } from "#/lib/rate-limit.server";
import { CredentialFailure, fillCredential } from "./credentials.server";
import {
	browserAddress,
	previewDevices,
	suggestedRanges,
} from "./discovery.server";
import {
	approvePlan,
	choosePlan,
	refreshPlanPreviews,
	rejectPlan,
} from "./plan.server";
import { confirmPossible } from "./possible.server";
import {
	phaseForAnswers,
	phaseForQuestion,
	sharedRunner,
} from "./runner.server";
import { checkScope, defaultRangeFor, parseCidr } from "./scope";
import { isAdministrator } from "./starter.server";
import { undoRun } from "./state.server";
import {
	activeRun,
	addSteer,
	answerQuestion,
	appendEvent,
	applyingPlan,
	atChangeLimit,
	claimUndo,
	createRunIfIdle,
	credentialSlotsFor,
	finishUndo,
	knowledgeProposals,
	LIMIT_REACHED,
	latestRun,
	leaseReleased,
	listChanges,
	listRuns,
	listWork,
	questionKey,
	RUN_UNDONE,
	readQuestion,
	readRun,
	readWork,
	renewUndo,
	requestPhase,
	resumeRun,
	setBudget,
	setPhase,
	setScope,
	takeOverRun,
	transition,
	UNDO_CLAIM_MS,
	UndoLost,
	updateWork,
} from "./store.server";
import { memoryKey } from "./tools.server";
import { runView as viewRun } from "./topology.server";
import {
	defaultSetupBudget,
	givenNames,
	type SetupBudget,
	type SetupPhase,
	type WorkItem,
} from "./types";

const headers = { "Cache-Control": "no-store" };
const runId = z.string().uuid();
const pace = z.enum(["normal", "slow"]);
const budgetInput = z.strictObject({
	maxSteps: z.number().int().min(10).max(5000).optional(),
	maxTokens: z.number().int().min(1000).max(5_000_000).optional(),
	maxDurationMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60)
		.optional(),
});

// One scan at a time for each organization, also when the server loads this file twice.
const scanHolder = globalThis as typeof globalThis & {
	__ancharrDeviceScans?: Set<string>;
};
scanHolder.__ancharrDeviceScans ??= new Set();
const deviceScans = scanHolder.__ancharrDeviceScans;
const commandSchema = z.discriminatedUnion("op", [
	z.strictObject({
		op: z.literal("discover-devices"),
		cidr: z.string().max(18),
	}),
	z.strictObject({
		op: z.literal("check-bridge"),
		ip: z.string().max(15),
		port: z.int().min(1).max(65535),
	}),
	z.strictObject({
		op: z.literal("start"),
		ranges: z.array(z.string().max(18)).max(8).optional(),
		pace: pace.default("normal"),
		confirmWide: z.boolean().default(false),
		confirmTailscale: z.boolean().default(false),
		budget: budgetInput.optional(),
	}),
	z.strictObject({ op: z.enum(["pause", "cancel"]), runId }),
	z.strictObject({
		op: z.literal("resume"),
		runId,
		pace: pace.optional(),
		/** The owner approves the run's ranges again after a pause for "range". */
		approveRanges: z.boolean().default(false),
	}),
	z.strictObject({
		op: z.literal("plan"),
		runId,
		decision: z.enum(["approve", "reject"]),
		planHash: z.string().regex(/^[0-9a-f]{64}$/),
		/** The device name typed on each Tailscale item, as the tag action requires. */
		confirmNames: z
			.record(z.string().uuid(), z.string().min(1).max(253))
			.optional(),
		/** The items the owner's card counted as included; must be the server's own set. */
		items: z.array(z.string().uuid()).max(500).optional(),
	}),
	z.strictObject({
		op: z.literal("plan-choice"),
		runId,
		itemId: z.string().uuid(),
		dnsProviderId: z.string().min(1).max(128).optional(),
		proxyProviderId: z.string().min(1).max(128).optional(),
		accessListId: z.int().positive().optional(),
		certificateId: z.int().positive().optional(),
		tailscaleProviderId: z.string().min(1).max(128).optional(),
		nodeId: z
			.string()
			.regex(/^[A-Za-z0-9]{1,64}$/)
			.optional(),
		applyToAll: z.boolean().default(false),
	}),
	z.strictObject({
		op: z.literal("steer"),
		runId,
		text: z.string().trim().min(1).max(1000),
	}),
	z.strictObject({
		op: z.literal("answer"),
		runId,
		questionId: z.string().uuid(),
		choice: z.string().max(40).nullable(),
		text: z.string().trim().max(1000).nullable().default(null),
	}),
	z.strictObject({
		op: z.literal("credential"),
		runId,
		questionId: z.string().uuid(),
		identity: z.string().trim().min(1).max(256).optional(),
		token: z.string().min(1).max(4096).optional(),
	}),
	z.strictObject({
		op: z.literal("undo"),
		runId,
		changeId: z.string().uuid().optional(),
	}),
	z.strictObject({ op: z.literal("budget"), runId, budget: budgetInput }),
	z.strictObject({
		op: z.literal("confirm-service"),
		runId,
		workId: z.string().uuid(),
		/** One of the services the scan suggested for this device (detail.possible). */
		service: z.string().min(1).max(64),
	}),
	z.strictObject({
		op: z.literal("names"),
		runId,
		names: z
			.array(
				z.strictObject({
					workId: z.string().uuid(),
					name: z.string().trim().min(1),
					/** What the record was called on that screen. */
					shown: z.string().optional(),
				}),
			)
			.min(1)
			.max(300),
	}),
	z.strictObject({
		op: z.literal("undo-names"),
		runId,
		/** The one press to take back (detail.names). */
		batch: z.string().max(90),
	}),
]);

/** What the setup screen may send; its own command type is held to this. */
export type SetupAgentCommand = z.input<typeof commandSchema>;

const NAME_MAX = 80;
/** Enough for 300 names, each with the one it replaces. */
const COMMAND_BYTES = 256 * 1024;

/** A page of 0.4.0 still sends one name as its own command. */
const oldCommand = z.object({ op: z.literal("name") });

/** Owner text that looks like a key never reaches knowledge or the model. */
function safeText(value: string): boolean {
	try {
		assertSafeKnowledge(value);
		return true;
	} catch {
		return false;
	}
}

const ended = (status: string): boolean =>
	status === "cancelled" ||
	status === "failed" ||
	status === "undoing" ||
	status === "undone";

/**
 * Make a change that needs ranges approved, and record the owner's approval with it: both happen
 * or neither does. What is refused is fixed text for the owner. A falsy result approves nothing.
 */
function withApproval<T>(
	session: AuthSession,
	ranges: readonly string[],
	effect: () => T,
): T | Response {
	try {
		return sqlite
			.transaction(() => {
				const done = effect();
				if (done)
					approveRanges(
						ranges.map((cidr) => ({
							cidr,
							kind: parseCidr(cidr)?.kind ?? "lan",
						})),
						proveOwner(session, "ranges"),
					);
				return done;
			})
			.immediate();
	} catch (error) {
		if (error instanceof ScopeError) return fail(409, error.message);
		throw error;
	}
}

const applying =
	"A change to another system is being made. Try again in a moment.";

const countApplied = (runId: string): number =>
	listChanges(runId).filter((c) => c.status === "applied").length;

function fail(status: number, error: string): Response {
	return Response.json({ error }, { status, headers });
}

function auditNetworkCheck(
	action: string,
	outcome: "ok" | "denied" | "error",
	target: string,
	detail: string,
	args: Record<string, unknown>,
	userId: string,
): void {
	db.insert(auditLog)
		.values({
			actor: "ui",
			action,
			target,
			argsJson: JSON.stringify(args),
			outcome,
			detail,
			userId: auditUserId() ?? userId,
		})
		.run();
}

function withBudget(
	base: SetupBudget,
	input?: z.infer<typeof budgetInput>,
): SetupBudget {
	return {
		maxSteps: input?.maxSteps ?? base.maxSteps,
		maxTokens: input?.maxTokens ?? base.maxTokens,
		maxDurationMs: input?.maxDurationMinutes
			? input.maxDurationMinutes * 60_000
			: base.maxDurationMs,
	};
}

/** Resume a finished run when the owner's answers can move it forward. */
function continueAfterAnswer(id: string, questionId: string): void {
	const phase = phaseForAnswers(id, readQuestion(questionId) ?? undefined);
	if (phase) continueRun(id, phase);
}

function continueRun(id: string, phase: SetupPhase): void {
	if (readRun(id)?.status !== "completed") return;
	if (transition(id, ["completed"], "running")) {
		setPhase(id, phase);
		appendEvent(id, "status", phase, "Continuing with your answers.");
	}
}

/**
 * The setup agent's owner API. Starting approves the ranges shown. Add Device can only
 * read within an existing approval, without creating or changing a setup run.
 */
export async function handleSetupAgent(
	request: Request,
	session: AuthSession,
): Promise<Response> {
	const userId = session.user.id;
	if (request.method === "GET") {
		const query = new URL(request.url).searchParams;
		const id = query.get("run");
		const run = id ? readRun(id) : latestRun();
		const after = Number(query.get("after") ?? 0);
		// The map in the view reads knowledge; without it the rest of the view still loads.
		await ensureKnowledgeBaseLoaded().catch(() => undefined);
		// Previews run only here, inside the signed-in owner's request, at most once a minute.
		if (run) await refreshPlanPreviews(run.id).catch(() => undefined);
		const view = run
			? viewRun(run.id, Number.isSafeInteger(after) && after > 0 ? after : 0)
			: null;
		const suggested = await suggestedRange(request);
		const exclusions = await exclusionPlan(
			view?.run.scope.ranges ?? (suggested ? [suggested] : []),
		);
		return Response.json(
			{
				view,
				runs: listRuns(),
				suggestedRange: suggested,
				// What discovery itself leaves out (T172), shown on the Start screen.
				excludedRanges: exclusions.excluded,
				exclusions,
				// The pace the owner last chose, shown as chosen on the Start screen.
				preferredPace: await preferredPace(),
			},
			{ headers },
		);
	}
	if (request.method !== "POST")
		return new Response(null, { status: 405, headers });
	const sent = await readJson(request, COMMAND_BYTES);
	if (oldCommand.safeParse(sent).success)
		return fail(409, "Ancharr was updated. Reload this page.");
	const parsed = commandSchema.safeParse(sent);
	if (!parsed.success) return fail(400, "Invalid setup command");
	const command = parsed.data;

	if (
		(command.op === "check-bridge" || command.op === "discover-devices") &&
		!isAuthorizedAdmin(session)
	)
		return fail(403, "Administrator session required.");
	if (command.op === "check-bridge") {
		const limited = limitActionRequest(userId);
		if (limited) return limited;
		if (!isPrivateIpv4(command.ip) || rangeRefusal(command.ip))
			return fail(409, "Choose an address on an approved LAN.");
		const target = `${command.ip}:${command.port}`;
		const cancelled = () => {
			auditNetworkCheck(
				"setup.check_bridge",
				"ok",
				target,
				"cancelled",
				{ ip: command.ip, port: command.port },
				userId,
			);
			return fail(499, "Bridge check cancelled.");
		};
		if (request.signal.aborted) return cancelled();
		try {
			const result = await nodeTransport.connect(
				command.ip,
				command.port,
				2_000,
				request.signal,
			);
			if (request.signal.aborted) return cancelled();
			if (!(await isStillAdmin(session))) {
				auditNetworkCheck(
					"setup.check_bridge",
					"denied",
					target,
					"role_changed",
					{ ip: command.ip, port: command.port },
					userId,
				);
				return fail(403, "Administrator session changed.");
			}
			if (rangeRefusal(command.ip)) {
				auditNetworkCheck(
					"setup.check_bridge",
					"denied",
					target,
					"scope_changed",
					{ ip: command.ip, port: command.port },
					userId,
				);
				return fail(409, "Approval changed during the check.");
			}
			auditNetworkCheck(
				"setup.check_bridge",
				"ok",
				target,
				result,
				{ ip: command.ip, port: command.port, result },
				userId,
			);
			return Response.json({ result }, { headers });
		} catch (error) {
			if (request.signal.aborted) return cancelled();
			auditNetworkCheck(
				"setup.check_bridge",
				"error",
				target,
				"error",
				{ ip: command.ip, port: command.port },
				userId,
			);
			throw error;
		}
	}
	if (command.op === "discover-devices") {
		const organization = currentOrganization();
		if (deviceScans.has(organization))
			return fail(409, "Another device scan is running.");
		deviceScans.add(organization);
		let startedRange: string | null = null;
		try {
			const { status, ...reply } = await previewDevices(
				command.cidr,
				request.signal,
				(cidr) => {
					auditNetworkCheck(
						"setup.discover_devices.start",
						"ok",
						cidr,
						"started",
						{ cidr },
						userId,
					);
					startedRange = cidr;
				},
			);
			if (!(await isStillAdmin(session))) {
				if (startedRange)
					auditNetworkCheck(
						"setup.discover_devices.finish",
						"denied",
						startedRange,
						"role_changed",
						{ cidr: startedRange },
						userId,
					);
				return fail(403, "Administrator session changed.");
			}
			const finishDetail =
				status === "cancelled"
					? "cancelled"
					: reply.partial
						? "partial"
						: "completed";
			if (startedRange)
				auditNetworkCheck(
					"setup.discover_devices.finish",
					"ok",
					startedRange,
					finishDetail,
					{
						cidr: startedRange,
						partial: reply.partial,
						deviceCount: reply.devices.length,
					},
					userId,
				);
			return Response.json(reply, { headers });
		} catch (error) {
			if (error instanceof ScopeError) {
				if (startedRange)
					auditNetworkCheck(
						"setup.discover_devices.finish",
						"denied",
						startedRange,
						"scope_changed",
						{ cidr: startedRange },
						userId,
					);
				return fail(409, error.message);
			}
			if (startedRange)
				auditNetworkCheck(
					"setup.discover_devices.finish",
					"error",
					startedRange,
					"failed",
					{ cidr: startedRange },
					userId,
				);
			throw error;
		} finally {
			deviceScans.delete(organization);
		}
	}

	const runner = sharedRunner();
	if (command.op === "start") {
		const busy = (): Response =>
			fail(409, "A setup run is already active. Resume or cancel it first.");
		if (activeRun()) return busy();
		// Never a suggestion here: the owner approves only a range they saw and sent back.
		const ranges = command.ranges ?? [];
		const scope = checkScope(
			ranges,
			command.confirmWide,
			command.confirmTailscale,
		);
		if (!scope.ok)
			return Response.json(
				{
					error:
						scope.problem === "wide" || scope.problem === "extra"
							? "Confirm scanning more than one /24 range"
							: scope.problem === "tailscale"
								? "Confirm scanning your Tailscale network"
								: scope.problem === "empty"
									? "Enter the range to scan"
									: "Enter a private range such as 192.168.1.0/24",
					problem: scope.problem,
					...(scope.cidr && { cidr: scope.cidr }),
				},
				{ status: 400, headers },
			);
		// confirmedAt is the time this signed-in request arrived; nothing in the body sets it.
		// The active-run check and the insert share one transaction.
		const consented = scope.ranges.map((r) => r.cidr);
		const run = withApproval(session, consented, () =>
			createRunIfIdle({
				userId,
				ranges: consented,
				ownerConfirmedWide: command.confirmWide,
				budget: withBudget(defaultSetupBudget, command.budget),
				pace: command.pace,
			}),
		);
		if (run instanceof Response) return run;
		if (!run) return busy();
		auditAction(
			"ui",
			"setup.scope_confirm",
			"ok",
			`${run.id}:${run.scope.ranges.join(",")}`,
		);
		appendEvent(
			run.id,
			"status",
			run.phase,
			`Started with consent to scan ${ranges.join(", ")}.`,
		);
		void runner.kick(run.id);
		return Response.json({ view: viewRun(run.id) }, { status: 201, headers });
	}

	const run = readRun(command.runId);
	if (!run) return fail(404, "Unknown setup run");
	let notice: string | undefined;
	switch (command.op) {
		case "pause":
			if (!transition(run.id, ["running"], "paused", { pauseReason: "owner" }))
				return fail(409, "The run is not running");
			runner.interrupt(run.id);
			appendEvent(run.id, "status", run.phase, "Paused by you.");
			break;
		case "resume": {
			if (command.approveRanges && run.pauseReason !== "range")
				return fail(409, "This run is not waiting for a range");
			// Checked and changed together: a refused resume changes neither the status, the pace nor
			// the approved ranges.
			const go = (): boolean =>
				resumeRun(run.id, command.pace, () => {
					// The run acts for the person who started it, or for who takes over from them.
					if (!isAdministrator(run.userId)) takeOverRun(run.id, userId);
				});
			const resumed = command.approveRanges
				? withApproval(session, run.scope.ranges, go)
				: go();
			if (resumed instanceof Response) return resumed;
			if (!resumed) return fail(409, "The run is not paused");
			if (command.pace)
				// Only the resume that won: the scan pace holds beyond this run, as the owner's own
				// preference. The run goes on at that pace even if the knowledge base cannot take it.
				await rememberPreference(
					{ topic: "scan-pace", value: command.pace },
					proveOwner(session, "preference"),
				).catch((error: unknown) => {
					if (!(error instanceof KnowledgeUnavailable)) throw error;
				});
			appendEvent(
				run.id,
				"status",
				run.phase,
				command.pace === "slow" ? "Resumed at a slower pace." : "Resumed.",
			);
			// A runner still letting go of the paused run is waited for briefly, then kicked.
			void leaseReleased(run.id, 5000).then(() => runner.kick(run.id));
			break;
		}
		case "cancel":
			if (!transition(run.id, ["running", "paused"], "cancelled"))
				return fail(409, "The run already ended");
			appendEvent(
				run.id,
				"status",
				run.phase,
				"Cancelled. Changes so far stay until you undo them.",
			);
			// The step in flight settles before the answer, in this module copy or another. When it
			// takes longer, the run is cancelled all the same.
			if (!(await runner.settle(run.id)))
				return Response.json(
					{
						view: viewRun(run.id),
						notice: "Cancelled. A last step is still finishing.",
					},
					{ headers },
				);
			break;
		case "steer":
			if (run.status !== "running" && run.status !== "paused")
				return fail(409, "The run already ended");
			if (!safeText(command.text))
				return fail(400, "Do not type passwords or keys here");
			if (!addSteer(run.id, command.text))
				return fail(409, "The run already ended");
			appendEvent(
				run.id,
				"note",
				run.phase,
				run.model
					? "You added guidance for the agent."
					: "You added guidance. No model is connected, so the agent keeps it until one is.",
			);
			break;
		case "answer": {
			const question = readQuestion(command.questionId);
			if (!question || question.runId !== run.id)
				return fail(404, "Unknown question");
			if (ended(run.status)) return fail(409, "This setup run has ended");
			if (command.text && !question.textPurpose && !command.choice)
				return fail(400, "Choose one of the offered answers");
			if (command.text && !safeText(command.text))
				return fail(400, "Do not type passwords or keys here");
			if (question.kind === "credential" && command.choice !== "skip")
				return fail(400, "Enter keys on the secure card");
			if (
				command.choice &&
				!question.choices.some((c) => c.id === command.choice)
			)
				return fail(400, "Choose one of the offered answers");
			if (!command.choice && (!question.allowText || !command.text))
				return fail(400, "Choose an answer");
			if (atChangeLimit(run.id)) return fail(409, LIMIT_REACHED);
			const key = questionKey(question.id);
			const range =
				question.kind === "scope" &&
				command.choice === "add" &&
				key?.startsWith("scope:")
					? key.slice("scope:".length)
					: null;
			const answer = (): boolean =>
				answerQuestion(question.id, {
					choice: command.choice,
					// Free text only where the server labelled what it is for.
					text: question.textPurpose ? command.text : null,
				});
			const phase = phaseForQuestion(question.kind, key);
			const recorded = range
				? withApproval(session, [range], () => {
						if (!answer()) return false;
						widenScope(run.id, range);
						requestPhase(run.id, phase);
						return true;
					})
				: sqlite
						.transaction(() => {
							if (!answer()) return false;
							requestPhase(run.id, phase);
							return true;
						})
						.immediate();
			if (recorded instanceof Response) return recorded;
			if (!recorded)
				return fail(
					409,
					ended(readRun(run.id)?.status ?? "cancelled")
						? "This setup run has ended"
						: "That question was already answered",
				);
			// Only this handler records owner answers; memory reuses them in later runs.
			if (key && question.kind !== "credential" && question.kind !== "scope")
				await recordOwnerAnswer(
					{
						questionId: memoryKey(question, key) ?? key,
						question: question.prompt,
						// The chosen label on the first line (recall matches it), then free text only
						// where its purpose is labelled.
						answer: [
							question.choices.find((c) => c.id === command.choice)?.label ??
								"",
							question.textPurpose ? (command.text ?? "") : "",
						]
							.join("\n")
							.trim(),
						runId: run.id,
					},
					proveOwner(session, "answer"),
				).catch((error: unknown) => {
					if (!(error instanceof KnowledgeUnavailable)) throw error;
				});
			appendEvent(run.id, "question", run.phase, "You answered a question.", {
				question: question.id,
			});
			continueAfterAnswer(run.id, question.id);
			if (readRun(run.id)?.status === "running") void runner.kick(run.id);
			break;
		}
		case "credential": {
			const question = readQuestion(command.questionId);
			if (
				!question ||
				question.runId !== run.id ||
				question.kind !== "credential" ||
				!question.workId
			)
				return fail(404, "Unknown key request");
			if (ended(run.status)) return fail(409, "This setup run has ended");
			const slot = credentialSlotsFor(run.id, question.workId).find(
				(s) => s.questionId === question.id,
			);
			if (!slot) return fail(404, "Unknown key request");
			if (atChangeLimit(run.id)) return fail(409, LIMIT_REACHED);
			try {
				// Together, so a key that comes after its phase always sends the run back to it.
				sqlite
					.transaction(() => {
						fillCredential(run.id, slot.id, {
							...(command.identity && { identity: command.identity }),
							...(command.token && { token: command.token }),
						});
						requestPhase(run.id, "connect");
					})
					.immediate();
			} catch (error) {
				if (error instanceof CredentialFailure)
					return fail(error.status, error.message);
				throw error;
			}
			appendEvent(
				run.id,
				"question",
				run.phase,
				command.token
					? "You provided a key. It is sealed on the hub."
					: "You confirmed keyless access for this service.",
				{
					reference: slot.id,
				},
			);
			continueAfterAnswer(run.id, question.id);
			if (readRun(run.id)?.status === "running") void runner.kick(run.id);
			break;
		}
		case "undo": {
			if (run.status === "undone")
				return fail(409, "This setup run was already undone");
			// What refuses an undo is checked before the run is touched, and a run paused only for
			// this undo goes on when something refuses it after all.
			if (applyingPlan(run.id)) return fail(409, applying);
			const proof = proveOwner(session, "undo");
			const paused =
				run.status === "running" &&
				transition(run.id, ["running"], "paused", { pauseReason: "owner" });
			const refuse = (status: number, error: string): Response => {
				if (paused && transition(run.id, ["paused"], "running"))
					void leaseReleased(run.id, 5000).then(() => runner.kick(run.id));
				return fail(status, error);
			};
			// Undo starts only once no runner holds the run, so nothing is written behind it.
			if (!(await runner.settle(run.id)))
				return refuse(
					409,
					"Setup is still finishing a step. Try again shortly.",
				);
			// Its own claim, renewed while it works: two undo requests never run together.
			const claimant = randomUUID();
			const claim = claimUndo(
				run.id,
				claimant,
				UNDO_CLAIM_MS,
				Date.now(),
				command.changeId,
			);
			if (claim === "running")
				return refuse(409, "The run started again. Pause it to undo.");
			if (claim === "undone")
				return refuse(409, "This setup run was already undone");
			if (claim === "applying") return refuse(409, applying);
			if (claim !== "claimed")
				return refuse(409, "Undo is already in progress");
			// A renewal that fails ends the heartbeat; undoRun then stops at its next compensation.
			const heartbeat = setInterval(() => {
				try {
					if (!renewUndo(run.id, claimant, UNDO_CLAIM_MS))
						clearInterval(heartbeat);
				} catch {
					clearInterval(heartbeat);
				}
			}, UNDO_CLAIM_MS / 3);
			const whole = !command.changeId;
			let report: Awaited<ReturnType<typeof undoRun>> | undefined;
			let refused: ActionFailure | undefined;
			const applied = countApplied(run.id);
			try {
				report = await undoRun(run.id, command.changeId, proof, claimant);
			} catch (error) {
				if (error instanceof ActionFailure) refused = error;
				else if (error instanceof UndoLost)
					return fail(
						409,
						"Another undo took over this run. Check its result before trying again.",
					);
				else throw error;
			} finally {
				clearInterval(heartbeat);
				finishUndo(
					run.id,
					claimant,
					whole && report !== undefined,
					whole && report
						? {
								phase: run.phase,
								text: RUN_UNDONE,
							}
						: undefined,
				);
			}
			// Refused before it changed anything, such as while knowledge cannot open.
			if (refused) {
				// Its own words send people to an administrator, who is the one reading here.
				const reason =
					refused instanceof KnowledgeUnavailable
						? "The knowledge base could not be opened. Open Knowledge to see why."
						: refused.message;
				return countApplied(run.id) === applied
					? refuse(refused.status, reason)
					: fail(refused.status, reason);
			}
			// Already closed for approval; this also takes them out of the knowledge base's own list.
			// One it cannot take out now stays closed, and the owner can still dismiss it.
			if (whole)
				for (const { id, planHash } of knowledgeProposals(run.id, "expired"))
					await rejectPrimaryProposal(
						id,
						planHash,
						proveOwner(session, "approve"),
					).catch(() => undefined);
			return Response.json({ report, view: viewRun(run.id) }, { headers });
		}
		case "plan": {
			// The changes of an undone run never reach another system.
			if (run.status === "undoing" || run.status === "undone")
				return fail(409, "This setup run was undone");
			if (command.decision === "reject") {
				if (!rejectPlan(run.id, command.planHash))
					return Response.json(
						{
							error: "The plan changed since you saw it. Review the new plan.",
							view: viewRun(run.id),
						},
						{ status: 409, headers },
					);
				appendEvent(
					run.id,
					"change",
					run.phase,
					"You declined the plan. Nothing outside Ancharr was changed.",
				);
				break;
			}
			if (!command.items) return fail(400, "Send the items your plan includes");
			const outcome = await approvePlan(run.id, command.planHash, {
				items: command.items,
				confirmNames: command.confirmNames,
				proof: proveOwner(session, "approve"),
			});
			if (!outcome.ok)
				return Response.json(
					{
						error:
							outcome.reason === "changed"
								? "The plan changed since you saw it. Review the new plan."
								: "There is nothing to approve.",
						view: viewRun(run.id),
					},
					{ status: 409, headers },
				);
			break;
		}
		case "plan-choice": {
			const { op: _op, runId: _run, itemId, applyToAll, ...picks } = command;
			if (ended(run.status)) return fail(409, "This setup run has ended");
			// One choice per request, so a reply changes only what that choice touches.
			if (Object.values(picks).filter((v) => v !== undefined).length !== 1)
				return fail(400, "Make one choice at a time");
			if (!(await choosePlan(run.id, itemId, picks, applyToAll)))
				return fail(400, "Choose one of the offered options");
			break;
		}
		case "names": {
			if (run.status === "undoing" || run.status === "undone")
				return fail(409, "This setup run was undone");
			const names = command.names.map(({ workId, ...given }) => ({
				work: readWork(workId),
				...given,
			}));
			const works = names.flatMap(({ work, ...given }) =>
				work?.runId === run.id && work.kind === "candidate"
					? [{ work, ...given }]
					: [],
			);
			if (works.length < names.length) return fail(404, "Unknown device");
			const odd = works.find(
				({ name }) =>
					name.length > NAME_MAX || !isPlainText(name) || !safeText(name),
			);
			if (odd)
				return fail(
					400,
					`The name for ${whereNamed(odd.work)} cannot be saved. Use up to ${NAME_MAX} characters on one line, without hidden characters, keys or MAC addresses.`,
				);
			// Two people can press in the same moment, and each press can be undone alone.
			const batch = `names:${run.id}:${Date.now()}:${randomUUID().slice(0, 8)}`;
			let result: Awaited<ReturnType<typeof confirmNames>>;
			try {
				result = await confirmNames(
					new Map(
						works.flatMap(({ work, name, shown }) => {
							const ref = recordOf(work);
							return ref ? [[ref, { name, shown }]] : [];
						}),
					),
					batch,
					proveOwner(session, "confirm"),
				);
			} catch (error) {
				if (error instanceof KnowledgeUnavailable)
					return fail(503, "Knowledge is not available right now");
				throw error;
			}
			const { saved, already, taken } = result;
			const named: string[] = [];
			const others: string[] = [];
			let missing = 0;
			for (const { work, name } of works) {
				const ref = recordOf(work) ?? "";
				const theirs = taken.get(ref);
				if (theirs !== undefined)
					others.push(`“${theirs.slice(0, 80)}” (${whereNamed(work)})`);
				else if (saved.includes(ref) || already.includes(ref)) {
					if (saved.includes(ref)) named.push(work.id);
					updateWork(work.id, {
						detail: {
							...(saved.includes(ref) && {
								names: [
									...givenNames(readWork(work.id) ?? work),
									{ batch, name },
								],
							}),
							// A device carries its name itself: what answers there stays unknown.
							...(ref.startsWith("service:") && { ownerName: name }),
						},
					});
				} else missing++;
			}
			if (missing === works.length)
				return fail(
					409,
					"This device is not recorded yet. Try again when setup has finished.",
				);
			if (named.length)
				appendEvent(
					run.id,
					"note",
					run.phase,
					named.length === 1
						? "You named a device."
						: `You named ${named.length} devices.`,
					{ work: named },
				);
			const more = others.length - 5;
			notice = [
				others.length &&
					`${others.length === 1 ? "1 name was" : `${others.length} names were`} not saved, because somebody gave another name meanwhile, which stays: ${others.slice(0, 5).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`,
				missing &&
					`${missing === 1 ? "1 name was" : `${missing} names were`} not saved, because Ancharr has no record there.`,
			]
				.filter(Boolean)
				.join(" ");
			break;
		}
		case "undo-names": {
			const works = listWork(run.id, "candidate").filter((work) =>
				givenNames(work).some(({ batch }) => batch === command.batch),
			);
			if (!works.length) return fail(404, "Those names were already undone");
			let entries: Awaited<ReturnType<typeof undoAgentKnowledge>>;
			try {
				entries = await undoAgentKnowledge(
					{ runId: command.batch },
					proveOwner(session, "undo"),
				);
			} catch (error) {
				if (error instanceof KnowledgeUnavailable)
					return fail(503, "Knowledge is not available right now");
				throw error;
			}
			const kept = new Set(
				entries.flatMap(({ ref, status }) =>
					status === "undone" ? [] : [ref],
				),
			);
			for (const { id } of works) {
				const work = readWork(id);
				if (!work) continue;
				const ref = recordOf(work) ?? "";
				// One that stays can still be undone, once what changed it since is undone.
				const names = givenNames(work).flatMap((given) =>
					given.batch !== command.batch
						? [given]
						: kept.has(ref)
							? [{ ...given, kept: true as const }]
							: [],
				);
				updateWork(id, {
					detail: {
						names,
						...(ref.startsWith("service:") &&
							!kept.has(ref) && { ownerName: names.at(-1)?.name ?? null }),
					},
				});
			}
			if (kept.size < entries.length)
				appendEvent(run.id, "note", run.phase, "You took back names.");
			if (kept.size)
				notice = `${kept.size === 1 ? "1 name stays, because its device" : `${kept.size} names stay, because their devices`} changed since. Undo that change first, then undo the names again.`;
			break;
		}
		case "confirm-service": {
			const work = readWork(command.workId);
			if (!work || work.runId !== run.id || work.kind !== "candidate")
				return fail(404, "Unknown device");
			if (atChangeLimit(run.id)) return fail(409, LIMIT_REACHED);
			const done = sqlite
				.transaction(() =>
					ended(readRun(run.id)?.status ?? "cancelled")
						? null
						: confirmPossible(work, command.service),
				)
				.immediate();
			if (done === null) return fail(409, "This setup run has ended");
			if (!done)
				return fail(400, "Choose one of the services the scan suggested");
			appendEvent(
				run.id,
				"note",
				run.phase,
				"You confirmed what a device is.",
				{ work: work.id },
			);
			continueRun(run.id, "connect");
			if (readRun(run.id)?.status === "running") void runner.kick(run.id);
			break;
		}
		case "budget": {
			if (ended(run.status)) return fail(409, "This setup run has ended");
			if (!setBudget(run.id, withBudget(run.budget, command.budget)))
				return fail(409, "This setup run has ended");
			if (
				run.status === "paused" &&
				run.pauseReason === "budget" &&
				transition(run.id, ["paused"], "running")
			) {
				appendEvent(run.id, "budget", run.phase, "Budget raised; continuing.");
				void runner.kick(run.id);
			}
			break;
		}
	}
	return Response.json(
		{ view: viewRun(run.id), ...(notice && { notice }) },
		{ headers },
	);
}

/** The owner's saved scan pace; an assistant's note or an unreadable memory counts as none. */
async function preferredPace(): Promise<z.infer<typeof pace> | null> {
	const items = await recallMemory({ query: "scan pace" }).catch(() => []);
	const saved = items.find(
		(i) =>
			i.kind === "preference" && i.topic === "scan-pace" && i.from === "owner",
	);
	return (
		pace.safeParse(saved?.kind === "preference" ? saved.value : null).data ??
		null
	);
}

/** The first range T172 suggests from what the hub already knows; never scanned until confirmed. */
async function suggestedRange(request: Request): Promise<string | null> {
	const ranges = await suggestedRanges(browserAddress(request.headers)).catch(
		() => [],
	);
	return ranges.find((cidr) => checkScope([cidr], false).ok) ?? null;
}

/** The owner answered a scope question: add that /24 with the time their answer arrived. */
function widenScope(id: string, range: string): void {
	const run = readRun(id);
	const ranges = [...new Set([...(run?.scope.ranges ?? []), range])];
	if (
		!run ||
		defaultRangeFor(range.split("/")[0]) !== range ||
		!checkScope(ranges, true, true).ok
	)
		throw new ScopeError("That range cannot be added to this run.");
	setScope(id, {
		ranges,
		ownerConfirmedWide: true,
		confirmedAt: {
			...run.scope.confirmedAt,
			[range]: new Date().toISOString(),
		},
	});
	auditAction("ui", "setup.scope_confirm", "ok", `${id}:${range}`);
}

/** The record a found service has: its own, else that of the device it answers on. */
const recordOf = ({
	detail: { serviceId, hostId, hostHeader },
}: {
	detail: Record<string, unknown>;
}): string | null =>
	typeof serviceId === "string"
		? `service:${serviceId}`
		: // Behind a proxy that device is the proxy.
			typeof hostId === "string" && !hostHeader
			? `host:${hostId}`
			: null;

/** Where the thing answers that a name is for. */
const whereNamed = ({ ip, port, detail }: WorkItem): string =>
	typeof detail.hostHeader === "string"
		? detail.hostHeader
		: detail.serviceId
			? `${ip}:${port}`
			: String(ip);

/** T172's own exclusion plan for these ranges: what it leaves out and what overlaps the LAN. */
async function exclusionPlan(
	ranges: readonly string[],
): Promise<{ excluded: string[]; overlaps: string[]; hubAddresses: string[] }> {
	try {
		const { planExclusions } = await import("#/lib/discovery/host.server");
		const plan = planExclusions({
			ranges: ranges.map((cidr) => ({
				cidr,
				kind: parseCidr(cidr)?.kind ?? "lan",
				confirmedAt: new Date().toISOString(),
			})),
			excluded: [],
		});
		return {
			excluded: [...plan.excluded],
			overlaps: [...plan.overlaps],
			hubAddresses: [...plan.hubAddresses],
		};
	} catch {
		return { excluded: [], overlaps: [], hubAddresses: [] };
	}
}

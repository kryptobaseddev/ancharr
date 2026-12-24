import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, max } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { auditLog, jobs } from "#/db/schema";
import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import { auditUserId } from "#/lib/audit-context.server";
import { readJson } from "#/lib/json.server";
import { invokeAction } from "#/lib/mcp/tools";
import { limitActionRequest } from "#/lib/rate-limit.server";
import { type SetupProgress, type SetupStepId, setupSteps } from "./onboarding";
import { chatConfig, isModelChecked, setupModelReply } from "./settings.server";

const headers = { "Cache-Control": "no-store" };
const command = z.strictObject({
	step: z.enum(setupSteps.map(({ id }) => id)),
});
const preparing = new Set<string>();

function failure(status: number, error: string) {
	return Response.json({ error }, { status, headers });
}

// Use per-admin audit links even when the proposal has left the recent jobs list.
function progress(userId: string): SetupProgress {
	const latest = db
		.select({ id: max(auditLog.id) })
		.from(auditLog)
		.where(
			and(
				eq(auditLog.userId, userId),
				eq(auditLog.actor, "hub-ai"),
				eq(auditLog.outcome, "ok"),
				inArray(
					auditLog.action,
					setupSteps.map(({ id }) => `ai.setup.${id}`),
				),
			),
		)
		.groupBy(auditLog.action);
	const rows = db
		.select({
			step: auditLog.action,
			detail: auditLog.detail,
			id: jobs.id,
			action: jobs.action,
			actor: jobs.actor,
			target: jobs.target,
			inputJson: jobs.inputJson,
			status: jobs.status,
			planHash: jobs.planHash,
			createdAt: jobs.createdAt,
			expiresAt: jobs.expiresAt,
		})
		.from(auditLog)
		.innerJoin(jobs, eq(auditLog.target, jobs.id))
		.where(and(inArray(auditLog.id, latest), eq(jobs.actor, "hub-ai")))
		.all();
	const steps = setupSteps.map((step) => {
		const row = rows.find((r) => r.step === `ai.setup.${step.id}`);
		if (!row) return { ...step, job: null };
		const {
			step: _step,
			detail,
			inputJson,
			createdAt,
			expiresAt,
			status,
			...job
		} = row;
		return {
			...step,
			description: `${step.description} ${detail}`,
			job: {
				...job,
				input: JSON.parse(inputJson) as unknown,
				status:
					status === "pending" && expiresAt.getTime() <= Date.now()
						? "expired"
						: status,
				createdAt: createdAt.toISOString(),
				expiresAt: expiresAt.toISOString(),
			},
		};
	});
	return { steps };
}

async function inventoryCounts() {
	const { result } = await invokeAction("kb_search", { query: "" }, "hub-ai");
	const { hosts, services } = z
		.object({ hosts: z.array(z.unknown()), services: z.array(z.unknown()) })
		.parse(result);
	return `Recorded ${hosts.length} hosts and ${services.length} services.`;
}

const routineIds = {
	connections: ["connection-health"],
	network: ["inventory-hygiene"],
	config: ["inventory-drift", "stale-checks"],
	routines: [],
};

// Only counts and fixed descriptions can reach the selected model.
async function proposal(step: SetupStepId) {
	if (step === "knowledge") {
		const detail = await inventoryCounts();
		return {
			detail,
			action: "kb_record_fact",
			input: {
				title: "Ancharr setup baseline",
				slug: `ancharr-setup-${randomUUID()}`,
				category: "runbook",
				confidence: "planned",
				summary: `Setup snapshot. ${detail}`,
				content:
					"Record devices and services in Infrastructure or review an inventory import. Pair read-only providers in Connections and check the date of each reading. Resolve duplicate addresses and compare the container inventory with Docker. Review findings in Briefing after running routines.",
			},
		};
	}
	const { result } = await invokeAction("routines_list", {}, "hub-ai");
	const { routines } = z
		.object({
			routines: z.array(z.object({ id: z.string(), enabled: z.boolean() })),
		})
		.parse(result);
	const enabled = routines.filter((r) => r.enabled).map((r) => r.id);
	const wanted = routineIds[step];
	if (!enabled.length || wanted.some((id) => !enabled.includes(id)))
		throw new ActionFailure(
			409,
			"A required routine is off. Review Routines or continue by hand.",
		);
	let detail = `${enabled.length} routines enabled.`;
	if (step === "network") detail = await inventoryCounts();
	if (step === "connections" || step === "config") {
		const { result } = await invokeAction(
			"connections_readings",
			{ limit: 1 },
			"hub-ai",
		);
		const readings = z
			.array(z.object({ ok: z.boolean().nullable(), driver: z.string() }))
			.parse(result);
		detail = `${readings.length} saved connections. ${readings.filter((r) => r.ok).length} successful saved readings.`;
		if (
			step === "config" &&
			!readings.some((r) => r.driver === "docker" && r.ok)
		)
			detail += " No successful Docker reading is available to compare.";
	}
	return {
		detail,
		action: "routines_run_propose",
		input: { routines: wanted.length ? wanted : enabled },
	};
}

/** Called only inside the settings handler's authenticated admin context. */
export async function handleAISetup(request: Request): Promise<Response> {
	const userId = auditUserId();
	if (!userId) return failure(403, "Sign in as an administrator.");
	if (request.method === "GET")
		return Response.json(progress(userId), { headers });
	if (request.method !== "POST") return failure(405, "Method not allowed");
	const limited = limitActionRequest(userId);
	if (limited) return limited;
	const body = command.safeParse(await readJson(request, 1024));
	if (!body.success) return failure(400, "Invalid setup step.");
	if (!isModelChecked()) return failure(409, "Check your AI provider first.");
	const state = progress(userId);
	const index = state.steps.findIndex((s) => s.job?.status !== "succeeded");
	const step = state.steps[index];
	if (!step || step.id !== body.data.step)
		return failure(409, "Refresh setup and review the current step.");
	if (
		step.job &&
		["pending", "running", "unverified"].includes(step.job.status)
	)
		return Response.json(state, { headers });
	if (preparing.has(userId))
		return failure(409, "Already preparing this step.");
	preparing.add(userId);
	const action = `ai.setup.${step.id}`;
	try {
		const plan = await proposal(step.id);
		if (!isModelChecked()) return failure(409, "Check your AI provider first.");
		const config = chatConfig();
		const guidance = await setupModelReply(
			config,
			`Explain this proposed Ancharr setup step to its owner in two short plain text sentences. Suggest one check before approval. Never claim success or live coverage, give commands or ask for credentials. ${setupSteps[index].description} ${plan.detail}`,
			request.signal,
			192,
		);
		if (config.apiKey && guidance.includes(config.apiKey))
			throw new Error("Invalid guidance");
		if (
			request.signal.aborted ||
			!isModelChecked() ||
			!isDeepStrictEqual(config, chatConfig())
		)
			return failure(409, "Setup changed. Check your provider and try again.");
		const { job } = await invokeAction(plan.action, plan.input, "hub-ai");
		if (!job) throw new Error("Expected a proposal");
		db.insert(auditLog)
			.values({
				actor: "hub-ai",
				action,
				target: job.id,
				detail: plan.detail,
				outcome: "ok",
				userId,
			})
			.run();
		return Response.json(
			{ ...progress(userId), guidance: guidance.slice(0, 500) },
			{ headers },
		);
	} catch (error) {
		auditAction("hub-ai", action, "error");
		if (error instanceof ActionFailure && error.status === 409)
			return failure(409, error.message);
		return failure(
			503,
			"Could not prepare this step. Check the model and try again.",
		);
	} finally {
		preparing.delete(userId);
	}
}

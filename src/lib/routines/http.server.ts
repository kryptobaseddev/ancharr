import { z } from "zod";
import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import type { AuthSession } from "#/lib/better-auth.server";
import {
	answerCurator,
	markSeen,
	recordAgain,
	setDailyTokens,
	setWatch,
	undoCurator,
} from "#/lib/curator/owner.server";
import { removedDevices, watchedDevices } from "#/lib/curator/summary.server";
import { maxDailyTokens, watchModes } from "#/lib/curator/types";
import { readJson } from "#/lib/json.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import { canManageHub } from "#/lib/organization.server";
import { listCheckups, readCheckup, runCheckup } from "./checkup.server";
import {
	acknowledgeFindings,
	configureRoutine,
	currentBriefing,
	deleteCheck,
	isScheduleId,
	listChecks,
	listFindings,
	listRoutines,
	listRuns,
	readFindingEvidence,
	routineIntervals,
	runRoutines,
	saveCheck,
	scheduleIds,
} from "./engine.server";
import { customCheckInputSchema } from "./schema";

const noStore = { "Cache-Control": "no-store" };
const scheduleId = z.string().refine(isScheduleId);

const commandSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("checkup") }),
	z.strictObject({
		action: z.literal("run"),
		ids: z.array(scheduleId).max(scheduleIds.length).optional(),
	}),
	z.strictObject({
		action: z.literal("configure"),
		id: scheduleId,
		enabled: z.boolean().optional(),
		intervalMinutes: z
			.number()
			.refine((value) =>
				(routineIntervals as readonly number[]).includes(value),
			)
			.optional(),
	}),
	z.strictObject({
		action: z.literal("save-check"),
		id: z.string().max(128).optional(),
		check: customCheckInputSchema,
	}),
	z.strictObject({
		action: z.literal("delete-check"),
		id: z.string().max(128),
	}),
	z.strictObject({
		action: z.literal("acknowledge"),
		fingerprints: z.array(z.string().max(512)).min(1).max(200),
	}),
	z.strictObject({
		action: z.literal("curator-answer"),
		key: z.string().min(1).max(512),
		choice: z.enum(["apply", "keep"]),
		hash: z.string().regex(/^[0-9a-f]{64}$/),
	}),
	z.strictObject({
		action: z.literal("curator-undo"),
		runId: z
			.string()
			.regex(/^(?:curator-)?[0-9a-f-]{36}$|^curator-question:[0-9a-f]{32}$/),
	}),
	z.strictObject({ action: z.literal("curator-seen") }),
	z.strictObject({
		action: z.literal("curator-watch"),
		hostId: z.string().min(1).max(128),
		mode: z.enum(watchModes),
	}),
	z.strictObject({
		action: z.literal("curator-record-again"),
		hostId: z.string().min(1).max(128),
	}),
	z.strictObject({
		action: z.literal("curator-tokens"),
		limit: z.number().int().min(0).max(maxDailyTokens),
	}),
]);

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: noStore });
}

/** Members read the briefing; admins run, configure and manage custom checks. */
export async function handleRoutinesRequest(
	request: Request,
): Promise<Response> {
	const session = await authorize(
		request,
		request.method === "GET" ? "member" : "admin",
	);
	if (session instanceof Response) return session;
	return runAsSignedInUser(session, () => respond(request, session));
}

async function respond(
	request: Request,
	session: AuthSession,
): Promise<Response> {
	if (request.method === "GET") {
		const url = new URL(request.url);
		const fingerprint = url.searchParams.get("evidence");
		if (fingerprint !== null) {
			if (!fingerprint || fingerprint.length > 512)
				return json({ error: "Invalid finding" }, 400);
			try {
				// The note proposal is for agents with proposal scope; the Briefing only reads.
				const { proposal: _proposal, ...evidence } =
					await readFindingEvidence(fingerprint);
				return json({ evidence });
			} catch {
				return json({ error: "Finding not found" }, 404);
			}
		}
		const checkup = url.searchParams.get("checkup");
		if (checkup !== null) {
			try {
				return json({ checkup: readCheckup(checkup) });
			} catch (error) {
				if (!(error instanceof ActionFailure)) throw error;
				return json({ error: error.message }, error.status);
			}
		}
		const history = url.searchParams.get("findings") === "resolved";
		return json({
			briefing: await currentBriefing(),
			routines: listRoutines(),
			checks: listChecks(),
			runs: listRuns(30),
			checkups: listCheckups(),
			...(history && {
				resolved: listFindings({ status: "resolved", limit: 50 }),
			}),
			canManage: canManageHub(session.user),
			// Unavailable knowledge is reported by the briefing itself.
			...(canManageHub(session.user) && {
				devices: await watchedDevices().catch(() => []),
				removed: await removedDevices().catch(() => []),
			}),
		});
	}
	let command: z.infer<typeof commandSchema>;
	try {
		const parsed = commandSchema.safeParse(await readJson(request, 16 * 1024));
		if (!parsed.success) return json({ error: "Invalid routine request" }, 400);
		command = parsed.data;
	} catch {
		return json({ error: "Invalid routine request" }, 400);
	}
	return perform(command, session);
}

async function perform(
	command: z.infer<typeof commandSchema>,
	session: AuthSession,
): Promise<Response> {
	try {
		switch (command.action) {
			case "checkup": {
				const checkup = await runCheckup();
				auditAction("ui", "routines.checkup", "ok", checkup.id);
				return json({ checkup });
			}
			case "run": {
				const summary = await runRoutines(
					command.ids ?? "all",
					"manual",
					undefined,
					true,
				);
				auditAction("ui", "routines.run", "ok", summary.ran.join(","));
				return json(summary);
			}
			case "configure": {
				const routine = configureRoutine(command.id, {
					enabled: command.enabled,
					intervalMinutes: command.intervalMinutes as
						| (typeof routineIntervals)[number]
						| undefined,
				});
				auditAction("ui", "routines.configure", "ok", command.id);
				return json({ routine });
			}
			case "save-check": {
				const check = saveCheck(
					{ ...command.check, id: command.id },
					session.user.id,
				);
				auditAction("ui", "routines.save_check", "ok", check.id);
				return json({ check });
			}
			case "delete-check": {
				const removed = deleteCheck(command.id);
				auditAction(
					"ui",
					"routines.delete_check",
					removed ? "ok" : "denied",
					command.id,
				);
				return removed
					? json({ removed })
					: json({ error: "Check not found" }, 404);
			}
			case "acknowledge": {
				const count = acknowledgeFindings(command.fingerprints);
				auditAction("ui", "findings.acknowledge", "ok", String(count));
				return json({ acknowledged: count });
			}
			// These write as the owner, so each proves this very request.
			case "curator-answer":
				await answerCurator(command, session);
				return json({ ok: true });
			case "curator-undo":
				return json(await undoCurator(command.runId, session));
			case "curator-seen":
				markSeen();
				return json({ ok: true });
			case "curator-watch":
				await setWatch(command.hostId, command.mode);
				return json({ ok: true });
			case "curator-record-again":
				recordAgain(command.hostId);
				return json({ ok: true });
			case "curator-tokens":
				setDailyTokens(command.limit);
				return json({ ok: true });
		}
	} catch (error) {
		if (error instanceof ActionFailure)
			return json({ error: error.message }, error.status);
		if (error instanceof KnowledgeUnavailable)
			return json({ error: error.message }, 503);
		if (error instanceof RangeError) return json({ error: error.message }, 409);
		auditAction("ui", `routines.${command.action}`, "error");
		return json({ error: "Routine request failed" }, 500);
	}
}

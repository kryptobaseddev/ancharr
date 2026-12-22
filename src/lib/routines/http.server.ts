import { z } from "zod";
import { auditAction } from "#/lib/actions/journal.server";
import { authorize, isAdmin } from "#/lib/auth.server";
import { readJson } from "#/lib/json.server";
import {
	acknowledgeFindings,
	configureRoutine,
	deleteCheck,
	isScheduleId,
	listChecks,
	listFindings,
	listRoutines,
	listRuns,
	readBriefing,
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
		const history = url.searchParams.get("findings") === "resolved";
		return json({
			briefing: readBriefing(),
			routines: listRoutines(),
			checks: listChecks(),
			runs: listRuns(30),
			...(history && {
				resolved: listFindings({ status: "resolved", limit: 50 }),
			}),
			canManage: isAdmin(session.user),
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
	try {
		switch (command.action) {
			case "run": {
				const summary = await runRoutines(command.ids ?? "all", "manual");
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
		}
	} catch (error) {
		if (error instanceof RangeError) return json({ error: error.message }, 409);
		auditAction("ui", "routines." + command.action, "error");
		return json({ error: "Routine request failed" }, 500);
	}
}

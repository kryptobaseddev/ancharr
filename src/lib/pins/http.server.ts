import { z } from "zod";
import { ActionFailure } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import type { AuthSession } from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import { canManageHub } from "#/lib/organization.server";
import { limitActionRequest } from "#/lib/rate-limit.server";
import {
	approvalCommand,
	pinFailure,
	pinOverview,
	pinPerson,
	usablePins,
} from "./pins.server";

const headers = { "Cache-Control": "no-store" };
const id = z.string().min(1).max(256);
const pin = z.string().regex(/^(?:\d{4}|\d{6}|\d{8})$/);

const command = z.union([
	z.strictObject({
		check: z.strictObject({
			entityId: id,
			userId: id,
			pin,
			job: z.uuid(),
			planHash: z.string().regex(/^[0-9a-f]{64}$/),
			requestId: z.uuid(),
		}),
	}),
	// The first PIN of a person, or a new one after theirs was switched off.
	z.strictObject({ set: z.strictObject({ userId: id, pin }) }),
	// Another PIN for somebody who has one.
	z.strictObject({ change: z.strictObject({ userId: id, pin }) }),
	z.strictObject({ changeOwn: z.strictObject({ current: pin, pin }) }),
	z.strictObject({ disable: id }),
	z.strictObject({ resetLockout: id }),
	z.strictObject({
		protect: z.strictObject({ entityId: id, secure: z.boolean() }),
	}),
]);

const answer = (body: unknown, status = 200): Response =>
	Response.json(body, { status, headers });

/** A check is only good for an approval, so who cannot approve cannot try PINs either. */
function requireApprover({ user }: AuthSession): void {
	if (!canManageHub(user)) throw new ActionFailure(403, "Admin role required");
}

/** The keypad and the PIN settings. Members may use a PIN; Relay keeps the rest to owners. */
export async function handlePinRequest(request: Request): Promise<Response> {
	const viewer = await authorize(request, "member");
	if (viewer instanceof Response) return viewer;
	if (request.method !== "GET") {
		const limited = limitActionRequest(viewer.user.id);
		if (limited) return limited;
	}
	return runAsSignedInUser(viewer, () => respond(request, viewer));
}

async function respond(
	request: Request,
	viewer: AuthSession,
): Promise<Response> {
	try {
		if (request.method === "GET") {
			const entityId = new URL(request.url).searchParams.get("entity");
			if (entityId === null) return answer(await pinOverview(viewer));
			requireApprover(viewer);
			return answer({
				people: await usablePins().profiles(pinPerson(viewer), entityId),
			});
		}
		if (request.method !== "POST")
			return answer({ error: "Method not allowed" }, 405);
		const parsed = command.safeParse(await readJson(request, 8 * 1024));
		// Never say what was wrong with it: the body can hold a PIN.
		if (!parsed.success) return answer({ error: "Invalid PIN request" }, 400);
		const data = parsed.data;
		const pins = usablePins();
		const actor = pinPerson(viewer);
		if ("check" in data) {
			requireApprover(viewer);
			const { entityId, userId, job, planHash, requestId } = data.check;
			const result = await pins.verify(actor, {
				entityId,
				userId,
				pin: data.check.pin,
				command: approvalCommand(job, planHash, requestId),
			});
			return "grant" in result
				? answer(result)
				: answer(result, result.lockedUntil ? 429 : 403);
		}
		if ("changeOwn" in data) {
			const result = await pins.changeOwn(actor, data.changeOwn);
			return "ok" in result
				? answer(result)
				: answer(result, result.lockedUntil ? 429 : 403);
		}
		if ("set" in data) await pins.enroll(actor, data.set);
		else if ("change" in data) await pins.change(actor, data.change);
		else if ("disable" in data)
			await pins.disable(actor, { userId: data.disable });
		else if ("resetLockout" in data)
			await pins.resetLockout(actor, { userId: data.resetLockout });
		else await pins.setProtection(actor, data.protect);
		return answer({ ok: true });
	} catch (error) {
		if (error instanceof Response) return error;
		const known = pinFailure(error);
		return known instanceof ActionFailure
			? answer({ error: known.message }, known.status)
			: answer({ error: "PINs are unavailable" }, 500);
	}
}

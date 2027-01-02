import { randomBytes } from "node:crypto";
import {
	CommandRefused,
	createPins,
	type PinActor,
	PinError,
	type Pins,
} from "@kryptobaseddev/relay-ui/server";
import { controlSqlite, currentOrganization } from "#/db";
import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import type { AuthSession } from "#/lib/better-auth.server";
import { accountAccess } from "#/lib/organization.server";
import { roleNames } from "#/lib/organization-access";
import { pinFile, pinSecret, pinStore } from "./file.server";
import type { PinOverview, PinState } from "./overview";
import { madeByPerson } from "./person";

/**
 * The one name of a scene for its PIN rule. It leaves the connection out on purpose: a second or a
 * newly added connection to the same Home Assistant must not open a protected scene.
 */
export const scenePinId = (sceneId: string): string => `scene:${sceneId}`;

function memberOf(organizationId: string, userId: string) {
	const access = accountAccess(userId, organizationId);
	const row = controlSqlite
		.prepare<[string, string], { memberId: string; name: string }>(
			'SELECT m.id AS memberId, u.name FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND m.userId = ?',
		)
		.get(organizationId, userId);
	return access && row ? { ...row, role: access.role } : null;
}

/** Scenes are open until an owner asks for a PIN. */
const findEntity = (id: string) =>
	/^scene:scene\.[a-z0-9_]{1,140}$/.test(id)
		? { id, secure: false, view: false }
		: null;

/** What an administrator should find in the activity list. Each try is in Relay's own history. */
const reported = new Map([
	["locked", "denied"],
	["switched-off", "denied"],
	["enrolled", "ok"],
	["changed", "ok"],
	["changed-own", "ok"],
	["disabled", "ok"],
	["reset", "ok"],
	["protection-on", "ok"],
	["protection-off", "ok"],
] as const);
const openKey = Symbol.for("ancharr.pins.opened");
const shared = globalThis as typeof globalThis & {
	[openKey]?: Map<string, Pins>;
};

/** Relay counts quick tries in here, so the whole process has one for each file and key. */
function pins(): Pins {
	shared[openKey] ??= new Map();
	const opened = shared[openKey];
	const secret = pinSecret();
	const name = JSON.stringify([pinFile, secret]);
	const known = opened.get(name);
	if (known) return known;
	const made = createPins({
		store: pinStore(),
		// Without a key no PIN can be set or checked, but what is protected stays protected.
		secret: secret ?? randomBytes(32).toString("hex"),
		member: async (organizationId, userId) => memberOf(organizationId, userId),
		entity: async (organizationId, id) =>
			organizationId === currentOrganization() ? findEntity(id) : null,
		onEvent: ({ result, entityId, userId }) => {
			const outcome = reported.get(result as never);
			// For a person: whose PIN it was. The actor is recorded as always.
			if (outcome)
				auditAction("ui", `pin.${result}`, outcome, userId || entityId);
		},
	});
	opened.set(name, made);
	return made;
}

export const pinsAvailable = (): boolean => pinSecret() !== null;

/** For everything that sets or checks a PIN. */
export function usablePins(): Pins {
	if (!pinsAvailable())
		throw new ActionFailure(
			503,
			"PINs need ANCHARR_MASTER_KEY on the server. Set it and restart Ancharr.",
		);
	return pins();
}

/** Who is asking, read from the database for every request and never from the request body. */
export function pinActor(session: AuthSession): PinActor {
	const organizationId = currentOrganization();
	const member = memberOf(organizationId, session.user.id);
	const row = controlSqlite
		.prepare<
			[string, string],
			{
				createdAt: string | number;
				madeBy: string | null;
				impersonatedBy: string | null;
			}
		>(
			"SELECT createdAt, madeBy, impersonatedBy FROM session WHERE id = ? AND userId = ?",
		)
		.get(session.session.id, session.user.id);
	if (!member || !row)
		throw new ActionFailure(403, "Sign in again to use a PIN.");
	return {
		organizationId,
		userId: session.user.id,
		role: member.role,
		memberId: member.memberId,
		sessionId: session.session.id,
		signedInAt: new Date(row.createdAt).getTime(),
		person: !row.impersonatedBy && madeByPerson(row.madeBy),
	};
}

/** A little less than Relay's ten minutes, so that there is time left to type. */
const FRESH_MS = 9 * 60_000;

/** What the PIN settings show. Only an owner sees other people. Never a PIN or anything made from one. */
export async function pinOverview(session: AuthSession): Promise<PinOverview> {
	const actor = pinActor(session);
	const owner = roleNames(actor.role).includes("owner");
	const saved = new Map(
		(await pinStore().profiles(actor.organizationId)).map((profile) => [
			profile.userId,
			profile,
		]),
	);
	const stateOf = (userId: string, memberId: string): PinState => {
		const profile = saved.get(userId);
		// A PIN belongs to one membership: who left and came back has none.
		return profile?.memberId === memberId ? profile.state : "none";
	};
	const own = stateOf(actor.userId, actor.memberId);
	if (!pinsAvailable() || !actor.person)
		return {
			available: false,
			reason: pinsAvailable() ? "sign-in" : "key",
			owner,
			fresh: false,
			own,
			people: [],
		};
	const waits = new Map(
		owner
			? (await pins().profiles(actor)).map((person) => [
					person.id,
					person.lockedUntil,
				])
			: [],
	);
	const members = owner
		? controlSqlite
				.prepare<[string], { id: string; memberId: string; name: string }>(
					'SELECT u.id, m.id AS memberId, u.name FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY m.createdAt, m.id',
				)
				.all(actor.organizationId)
		: [];
	return {
		available: true,
		owner,
		fresh: Date.now() - actor.signedInAt < FRESH_MS,
		own,
		people: members.map(({ id, memberId, name }) => ({
			id,
			name,
			state: stateOf(id, memberId),
			lockedUntil: waits.get(id) ?? 0,
		})),
	};
}

export async function needsPin(entityId: string): Promise<boolean> {
	return (await pins().protection(currentOrganization(), entityId)).write;
}

/** What one PIN check allows: this plan, as it was shown, once. */
export const approvalCommand = (
	jobId: string,
	planHash: string,
	requestId: string,
) => ({
	action: "approve",
	args: { job: jobId, plan: planHash },
	expectedRevision: 0,
	requestId,
});

export interface PinProof {
	grant: string;
	requestId: string;
}

const notAPerson = "Sign out and sign in again to use PINs.";

/** The actor for setting or checking a PIN: a person at a screen, or a refusal that says what helps. */
export function pinPerson(session: AuthSession): PinActor {
	const actor = pinActor(session);
	if (!actor.person) throw new ActionFailure(403, notAPerson);
	return actor;
}

/** Sent, but nobody knows with what result. */
class Unclear extends Error {}

/**
 * Run an approved action, after its PIN check when it has one. The approval itself is checked by
 * the action as always: a PIN is an extra condition and never stands in for it. `work` calls what it
 * is given just before it acts, for a rule that was made while it was still looking.
 */
export async function withPin<T extends { status: string }>(
	entityId: string,
	plan: { id: string; planHash: string },
	owner: { session?: AuthSession; pin?: PinProof },
	work: (stillAllowed: () => Promise<void>) => Promise<T>,
): Promise<T> {
	const refuse = () =>
		new ActionFailure(403, "This needs a PIN. Turn it on in Smart Home.");
	if (!(await needsPin(entityId)))
		return work(async () => {
			if (await needsPin(entityId)) throw refuse();
		});
	if (!owner.session || !owner.pin) throw refuse();
	const { grant, requestId } = owner.pin;
	let failure: unknown;
	let notDone: T | undefined;
	try {
		return await usablePins().run(
			pinPerson(owner.session),
			{
				entityId,
				grant,
				command: approvalCommand(plan.id, plan.planHash, requestId),
			},
			async () => {
				try {
					const job = await work(async () => undefined);
					if (job.status === "succeeded") return job;
					// Relay must not remember as done what was refused or may not have happened.
					notDone = job;
				} catch (error) {
					failure = error;
					// Every refusal of an approval comes before anything is sent.
					throw error instanceof ActionFailure ? new CommandRefused() : error;
				}
				throw notDone.status === "failed"
					? new CommandRefused()
					: new Unclear();
			},
		);
	} catch (error) {
		if (notDone) return notDone;
		throw failure ?? pinFailure(error);
	}
}

/** Relay's messages are safe to show; they never hold a PIN or a grant. */
export function pinFailure(error: unknown): unknown {
	return error instanceof PinError
		? new ActionFailure(error.status, error.message)
		: error;
}

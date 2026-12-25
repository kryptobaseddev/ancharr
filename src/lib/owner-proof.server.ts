import { ActionFailure } from "#/lib/actions/journal.server";
import {
	type SignedInRequest,
	signedInRequest,
} from "#/lib/audit-context.server";
import { isAuthorizedAdmin } from "#/lib/auth.server";
import type { AuthSession } from "#/lib/better-auth.server";

/** What the owner is doing in this one request. Filing a proposal is not one of them. */
export type OwnerAct =
	| "answer"
	| "approve"
	| "confirm"
	| "import"
	| "preference"
	| "ranges"
	| "remove"
	| "undo";

const issued = new WeakMap<
	OwnerProof,
	{ request: SignedInRequest; act: OwnerAct }
>();

/**
 * Proof that the owner's own request asked for one act. It works once, for that act, and only
 * until the request is answered. Being called during a request proves nothing by itself.
 */
export class OwnerProof {
	// A private member keeps lookalike objects out at compile time. The map above decides.
	readonly #kind = "owner-proof";
	toString() {
		return this.#kind;
	}
}

/**
 * The owner, for the rest of the one act whose proof was taken, and only until the request is
 * answered. Only takeProof makes one.
 */
class ActingOwner {
	readonly #request: SignedInRequest;
	constructor(
		request: SignedInRequest,
		readonly act: OwnerAct,
	) {
		this.#request = request;
	}
	/** Refused once the request has ended, so a step left running cannot act as the owner. */
	get userId() {
		if (this.#request.ended) denied();
		return this.#request.userId;
	}
}
export type { ActingOwner };

function denied(): never {
	throw new ActionFailure(403, "Admin role required");
}

/**
 * Only an HTTP handler can call this, because it needs the very session object authorize()
 * returned to it for an administrator. Tool calls and background runs never hold one.
 */
export function proveOwner(session: AuthSession, act: OwnerAct): OwnerProof {
	const request = signedInRequest();
	if (!isAuthorizedAdmin(session) || request?.userId !== session.user.id)
		denied();
	const proof = new OwnerProof();
	issued.set(proof, { request, act });
	return proof;
}

/**
 * Use up a proof. Call it once, first thing in the function that performs the act, and pass the
 * result on to the steps of that act.
 */
export function takeProof(
	proof: OwnerProof | undefined,
	act: OwnerAct,
): ActingOwner {
	const held = proof && issued.get(proof);
	if (proof) issued.delete(proof);
	if (held?.act !== act || held.request.ended) denied();
	return new ActingOwner(held.request, act);
}

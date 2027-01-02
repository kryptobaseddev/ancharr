import {
	type CheckResult,
	PinHost as RelayPinHost,
	RelayRoot,
	requestPin,
} from "@kryptobaseddev/relay-ui";
import "@kryptobaseddev/relay-ui/styles.css";
import { useEffect } from "react";
import "./relay-cards.css";
import { sessionRequest } from "#/lib/owner-request";
import type { PinPeople } from "#/lib/pins/overview";
import { assertSecureForPin, PinUnavailable } from "#/lib/pins/overview";

/** Settled while a keypad is on the page. Relay refuses a request that comes before it. */
let mounted = false;
const waiting = new Set<() => void>();
const keypadReady = (): Promise<void> =>
	mounted
		? Promise.resolve()
		: new Promise((resolve) => void waiting.add(resolve));

/** Where the keypad opens, in Ancharr's colours. Mount one on a page that asks for a PIN. */
export function PinHost() {
	// Runs after Relay's own effects, so its keypad already listens.
	useEffect(() => {
		mounted = true;
		for (const go of waiting) go();
		waiting.clear();
		return () => {
			mounted = false;
		};
	}, []);
	return (
		<RelayRoot className="ancharr-relay" style={{ display: "contents" }}>
			<RelayPinHost />
		</RelayRoot>
	);
}

export interface PinProof {
	grant: string;
	requestId: string;
}

/** Ask for a PIN for one plan. Null when the person closes the keypad. */
export async function askForPin({
	entityId,
	job,
	planHash,
	title,
	subject,
}: {
	entityId: string;
	job: string;
	planHash: string;
	title: string;
	subject: string;
}): Promise<PinProof | null> {
	assertSecureForPin();
	const { people } = await sessionRequest<PinPeople>(
		`/api/pins?entity=${encodeURIComponent(entityId)}`,
	).catch(async (error: unknown) => {
		// Such as a session that has to sign in again: only the hub knows, and trying again is no help.
		if (error instanceof Response && [403, 503].includes(error.status)) {
			const body = (await error.json().catch(() => ({}))) as { error?: string };
			if (body.error) throw new PinUnavailable(body.error);
		}
		throw error;
	});
	if (!people.length)
		throw new PinUnavailable(
			"Nobody has a PIN yet. An owner can set one on the Account page.",
		);
	let proof: PinProof | null = null;
	const verify = async (userId: string, pin: string): Promise<CheckResult> => {
		const requestId = crypto.randomUUID();
		type Answer = { grant?: string; remaining?: number; lockedUntil?: number };
		const body = await sessionRequest<Answer>("/api/pins", {
			check: { entityId, userId, pin, job, planHash, requestId },
		}).catch((error: unknown) => {
			// A wrong PIN is a refusal with the tries that are left.
			if (error instanceof Response && [403, 429].includes(error.status))
				return error.json() as Promise<Answer>;
			throw error;
		});
		if (body.grant) {
			proof = { grant: body.grant, requestId };
			return { ok: true, message: "Verified", remaining: 0, lockedUntil: 0 };
		}
		// An answer without a count is no answer about the PIN.
		if (body.remaining === undefined || body.lockedUntil === undefined)
			throw new Error("The PIN was not checked");
		return {
			ok: false,
			message: "Not accepted",
			remaining: body.remaining,
			lockedUntil: body.lockedUntil,
		};
	};
	await keypadReady();
	const person = await requestPin({ title, subject, profiles: people, verify });
	return person ? proof : null;
}

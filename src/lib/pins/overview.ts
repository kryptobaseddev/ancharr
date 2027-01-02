/** `off`: an owner switched it off. `guessed`: too many wrong tries did. */
export type PinState = "none" | "on" | "off" | "guessed";

export interface PinOverview {
	/** False without a master key on the server, and for a session that no person signed in to. */
	available: boolean;
	/** Why not: no master key on the server, or a session from before this version or of a machine. */
	reason?: "key" | "sign-in";
	owner: boolean;
	/** Whether this sign-in is recent enough to change a PIN. */
	fresh: boolean;
	own: PinState;
	people: { id: string; name: string; state: PinState; lockedUntil: number }[];
}

/** The people a keypad offers for one protected action. */
export interface PinPeople {
	people: {
		id: string;
		name: string;
		length: 4 | 6 | 8;
		lockedUntil: number;
	}[];
}

/** Why a PIN cannot be asked for now, in words for the page. */
export class PinUnavailable extends Error {}

/** PINs travel only over HTTPS or to this computer itself. */
export function assertSecureForPin(): void {
	if (globalThis.isSecureContext === false)
		throw new PinUnavailable(
			"A PIN needs a secure connection. Open Ancharr at its HTTPS address.",
		);
}

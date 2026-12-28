import { accountAccess } from "#/lib/organization.server";
import { readRun } from "./store.server";

export const STARTER_GONE =
	"The person who started this setup is no longer an administrator. Another administrator can resume it.";

/** A run acts for the person who started it, so it waits when they may no longer decide. */
export class StarterGone extends Error {
	constructor() {
		super(STARTER_GONE);
	}
}

/** Whether this account exists now, is not banned and still manages this organization. */
export function isAdministrator(userId: string): boolean {
	return accountAccess(userId)?.canManage === true;
}

/** Asked before each phase, and inside the transaction of each saved connection. */
export function checkStarter(runId: string): void {
	const run = readRun(runId);
	if (run && !isAdministrator(run.userId)) throw new StarterGone();
}

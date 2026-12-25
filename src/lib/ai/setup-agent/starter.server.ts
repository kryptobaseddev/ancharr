import { sqlite } from "#/db";
import { isAdmin } from "#/lib/auth.server";
import { readRun } from "./store.server";

export const STARTER_GONE =
	"The person who started this setup is no longer an administrator. Another administrator can resume it.";

/** A run acts for the person who started it, so it waits when they may no longer decide. */
export class StarterGone extends Error {
	constructor() {
		super(STARTER_GONE);
	}
}

/** Whether this account exists now, is an administrator and is not banned. */
export function isAdministrator(userId: string): boolean {
	const user = sqlite
		.prepare('SELECT role, banned FROM "user" WHERE id = ?')
		.get(userId) as { role: string | null; banned: unknown } | undefined;
	return user !== undefined && !user.banned && isAdmin(user);
}

/** Asked before each phase, and inside the transaction of each saved connection. */
export function checkStarter(runId: string): void {
	const run = readRun(runId);
	if (run && !isAdministrator(run.userId)) throw new StarterGone();
}

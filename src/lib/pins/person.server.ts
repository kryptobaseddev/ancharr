import { controlSqlite } from "#/db";
import { madeByPerson } from "./person";

/** Whether somebody signed in to this session at a screen, as themselves. */
export function belongsToPerson(sessionId: string): boolean {
	const row = controlSqlite
		.prepare<
			[string],
			{ madeBy: string | null; impersonatedBy: string | null }
		>("SELECT madeBy, impersonatedBy FROM session WHERE id = ?")
		.get(sessionId);
	return !!row && !row.impersonatedBy && madeByPerson(row.madeBy);
}

/**
 * When a full scan runs, in the hub's own time zone. Pure. Backups and other jobs tend to start at
 * full hours, so a scan keeps ten minutes away from them.
 */

const minute = 60_000;

/** A random minute between 01:10 and 04:49 in the next night. */
export function nightSlot(now: Date, random: number): Date {
	const slot = Math.floor(random * 160);
	const at = new Date(now);
	at.setHours(1 + Math.floor(slot / 40), 10 + (slot % 40), 0, 0);
	if (at.getTime() - now.getTime() < 60 * minute) at.setDate(at.getDate() + 1);
	return at;
}

/** Half an hour to an hour and a half from now: after a start or setup, never right away. */
export function quietSlot(now: Date, random: number): Date {
	const at = new Date(now.getTime() + (30 + Math.floor(random * 60)) * minute);
	const past = at.getMinutes();
	if (past < 10) at.setMinutes(past + 10);
	if (past >= 50) at.setMinutes(past + 20);
	return at;
}

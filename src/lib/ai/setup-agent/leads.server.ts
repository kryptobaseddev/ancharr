import {
	appendEvent,
	listWork,
	readEvents,
	upsertWork,
	workKeys,
} from "./store.server";
import type { SetupPhase } from "./types";

/** A device or a connection can name any number of places, so what one run follows is bounded. */
export const MAX_LEADS = 2_000;
export const MAX_CONNECTION_LEADS = 500;
export const MAX_ROUNDS = 10;
/** The engine takes up to 500 names in one scan and finds some itself. */
export const LEADS_PER_SCAN = 400;

export interface NewLead {
	key: string;
	item: Parameters<typeof upsertWork>[2];
	/** The connection whose reading named it. */
	connectionId?: string;
}

/** Say once per run what bounded its search; the report repeats it. */
export function noteLimit(
	run: { id: string; phase: SetupPhase },
	limit: "leads" | "rounds" | "lookups",
	text: string,
): void {
	if (!limitsReached(run.id).some((e) => e.data.limit === limit))
		appendEvent(run.id, "note", run.phase, text, { limit });
}

export function limitsReached(runId: string) {
	return readEvents(runId, 0, 5000).filter((e) => e.data.limit);
}

/** Add leads the run does not hold yet, up to its limits. Returns how many were added. */
export function addLeads(
	run: { id: string; phase: SetupPhase },
	leads: readonly NewLead[],
): number {
	const keys = workKeys(run.id, "lead");
	const fromConnection = new Map<unknown, number>();
	for (const { detail } of listWork(run.id, "lead"))
		fromConnection.set(
			detail.connectionId,
			(fromConnection.get(detail.connectionId) ?? 0) + 1,
		);
	let added = 0;
	let left = 0;
	for (const { key, item, connectionId } of leads) {
		if (keys.has(key)) continue;
		const own = fromConnection.get(connectionId) ?? 0;
		if (
			keys.size >= MAX_LEADS ||
			(connectionId && own >= MAX_CONNECTION_LEADS)
		) {
			left++;
			continue;
		}
		upsertWork(run.id, key, {
			...item,
			detail: { ...item.detail, ...(connectionId && { connectionId }) },
		});
		keys.add(key);
		fromConnection.set(connectionId, own + 1);
		added++;
	}
	if (left)
		noteLimit(
			run,
			"leads",
			`A run follows at most ${MAX_LEADS} leads, and ${MAX_CONNECTION_LEADS} from one connection. Some leads were left out, so services may be missing.`,
		);
	return added;
}

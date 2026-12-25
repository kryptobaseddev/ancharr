import { type Driver, driverLabels } from "#/lib/adapters/providers";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import { connectionAddress } from "#/lib/discovery/seeds";
import { listWork, updateCard } from "./store.server";
import type { SetupQuestion, WorkItem } from "./types";

/**
 * Other addresses where this run found, or a connection already reads, the same product. Nothing
 * behind a proxy name counts: that is usually this very service.
 */
export function sameProductAt(runId: string, work: WorkItem): string[] {
	const found = listWork(runId, "candidate").filter(
		(w) =>
			w.driver === work.driver &&
			w.status !== "skipped" &&
			!w.detail.hostHeader &&
			!(w.detail.possible as unknown[] | null)?.length,
	);
	const connected = listPublicProviders().filter(
		(p) =>
			p.driver === work.driver &&
			new URL(p.baseUrl).hostname === connectionAddress(p),
	);
	const addresses = [
		...found.map((w) => w.ip),
		...connected.map(connectionAddress),
	];
	return [...new Set(addresses)]
		.filter((ip): ip is string => Boolean(ip) && ip !== work.ip)
		.sort()
		.slice(0, 5);
}

const opening = "needs a key so Ancharr can read it.";

function line(driver: Driver, addresses: readonly string[]): string {
	const last = addresses.at(-1);
	if (!last) return "";
	const rest = addresses.slice(0, -1).join(", ");
	return ` Another ${driverLabels[driver]} was found at ${rest ? `${rest} and ` : ""}${last}.`;
}

/** The card's first words. An imitation can look perfect, so the owner sees the other address. */
export function cardOpening(
	driver: Driver,
	origin: string,
	addresses: readonly string[],
): string {
	return `${driverLabels[driver]} at ${origin} ${opening}${line(driver, addresses)}`;
}

/** Keep an open card's line current: a later scan can find the other one. */
export function refreshCard(card: SetupQuestion, addresses: string[]): void {
	const { credential } = card;
	const before = credential?.sameProductAt ?? [];
	if (
		!credential ||
		card.status !== "open" ||
		before.join() === addresses.join()
	)
		return;
	const { driver } = credential;
	updateCard(card.id, {
		prompt: card.prompt.replace(
			`${opening}${line(driver, before)}`,
			() => `${opening}${line(driver, addresses)}`,
		),
		credential: { ...credential, sameProductAt: addresses },
	});
}

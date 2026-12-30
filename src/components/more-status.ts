import { homeRoomsMissingId, type Provider } from "#/lib/adapters/providers";
import { connectionHealth } from "./connection-health";
import type { HubPage } from "./hub-navigation";

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the saved records and readings say under each row of More. A page without data is left out. */
export function moreStatus(
	providers: readonly Provider[],
	now = Date.now(),
): Partial<Record<HubPage, string>> {
	const status: Partial<Record<HubPage, string>> = {};
	const health = providers.map((provider) => ({
		provider,
		state: connectionHealth(provider, now).state,
	}));
	const fresh = health.flatMap(({ provider, state }) =>
		state === "ok" ? [provider] : [],
	);
	const rooms = fresh.flatMap((provider) =>
		provider.driver === "home-assistant"
			? (provider.reading?.items ?? []).filter(
					({ id, kind }) => kind === "room" && id !== homeRoomsMissingId,
				)
			: [],
	).length;
	// A long reading may leave rooms out, so this is what it lists, not what the home has.
	if (rooms) status.smart = `Home Assistant · ${count(rooms, "room")} listed`;
	if (health.length) {
		const failed = health.filter(({ state }) => state === "failed").length;
		const stale = health.filter(({ state }) => state === "stale").length;
		status.connections = [
			count(health.length, "connection"),
			failed ? `${failed} failed` : "",
			stale ? `${stale} out of date` : "",
		]
			.filter(Boolean)
			.join(" · ");
	}
	return status;
}

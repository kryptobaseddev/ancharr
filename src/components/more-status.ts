import type { Provider } from "#/lib/adapters/providers";
import { connectionHealth } from "./connection-health";
import { containerInventory, matchesFilter } from "./container-inventory-model";
import type { HubPage } from "./hub-navigation";

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the saved records and readings say under each row of More. A page without data is left out. */
export function moreStatus({
	devices,
	services,
	providers,
	now = Date.now(),
}: {
	devices: number;
	services: number;
	providers: readonly Provider[];
	now?: number;
}): Partial<Record<HubPage, string>> {
	const status: Partial<Record<HubPage, string>> = {};
	if (devices) status.devices = `${count(devices, "device")} recorded`;
	if (services) status.services = `${count(services, "service")} recorded`;
	const health = providers.map((provider) => ({
		provider,
		state: connectionHealth(provider, now).state,
	}));
	const fresh = health.flatMap(({ provider, state }) =>
		state === "ok" ? [provider] : [],
	);
	const { sources, rows } = containerInventory(fresh, [], now);
	if (sources.length) {
		const running = rows.filter((row) => matchesFilter(row, "running")).length;
		status.containers = sources.some((source) => source.truncated)
			? `At least ${running} running`
			: `${running} of ${count(rows.length, "container")} running`;
	}
	const rooms = fresh.flatMap((provider) =>
		provider.driver === "home-assistant"
			? (provider.reading?.items ?? []).filter(({ kind }) => kind === "room")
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

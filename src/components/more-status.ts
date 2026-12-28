import type { Provider } from "#/lib/adapters/providers";
import { connectionHealth } from "./connection-health";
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
	const docker = health.filter(
		({ provider, state }) => provider.driver === "docker" && state === "ok",
	);
	if (docker.length) {
		const containers = docker.flatMap(({ provider }) =>
			(provider.reading?.items ?? []).filter(
				({ kind }) => kind === "container",
			),
		);
		const running = containers.filter(({ status }) => status === "running");
		status.containers = `${running.length} of ${count(containers.length, "container")} running`;
	}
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

import type { Driver, Provider } from "#/lib/adapters/providers";
import { connectionAddress } from "#/lib/discovery/seeds";
import { urlHost } from "#/lib/topology/view";
import { containerInventory } from "./container-inventory-model";
import {
	example,
	OLD,
	open,
	type Part,
	type ReceiptLine,
	type ServiceReceipt,
	savedLines,
	skipped,
} from "./device-receipt";
import type { HubHost, HubService } from "./hub-data";

const addressesOf = (service: HubService, host?: HubHost) =>
	new Set([service.ip, host?.ip, ...(host?.aliasIps ?? [])]);

/**
 * The saved connection to this very app: its address and port, or the private name recorded for it.
 * Two different apps there prove neither, and a name alone says nothing.
 */
export function appConnection(
	service: HubService,
	host: HubHost | undefined,
	providers: Provider[] = [],
): Provider | undefined {
	const addresses = addressesOf(service, host);
	const found = providers.filter(({ baseUrl }) => {
		const url = urlHost(baseUrl);
		return (
			url &&
			(url.host === service.domain?.toLowerCase() ||
				(addresses.has(url.host) && url.port === service.port))
		);
	});
	return new Set(found.map(({ driver }): Driver => driver)).size === 1
		? found[0]
		: undefined;
}

/** What the last check of the Docker connection on the same device says about the container. */
function containerPart(
	service: HubService,
	host: HubHost | undefined,
	providers: Provider[] | undefined,
	now: number,
): Part {
	const { container } = service;
	if (!container) return skipped("No container name was entered");
	if (!providers) return open("Your saved connections are not loaded.");
	const addresses = addressesOf(service, host);
	const here = providers.filter(
		(p) => p.driver === "docker" && addresses.has(connectionAddress(p) ?? ""),
	);
	const { sources, rows } = containerInventory(here, [], now);
	const row = rows.find(({ name }) => name === container);
	if (row) {
		const { source, checkedAt: at, stale, state, health } = row;
		if (stale) return { ...open(`${source} needs a new check.`), at };
		if (!state)
			return { ...open(`${source} did not say if ${container} runs.`), at };
		return state === "running" && health !== "unhealthy"
			? { state: "done", detail: `${source} · ${container}`, at }
			: {
					state: "attention",
					detail: `${source}: ${container} is ${state === "running" ? health : state}`,
					at,
				};
	}
	const [source] = sources;
	if (!source) return open("No Docker connection reports this device yet.");
	const { name, state, stale, truncated, checkedAt: at } = source;
	if (state === "failed")
		return { state: "failed", detail: `${name}: the last check failed.`, at };
	if (state === "pending") return open(`${name} has not been checked yet.`);
	return stale || truncated || sources.length > 1
		? { ...open(`${container} is not in the last check of ${name}.`), at }
		: {
				state: "attention",
				detail: `${name} has no container named ${container}.`,
				at,
			};
}

function checkPart(
	service: HubService,
	app: Provider | undefined,
	providers: Provider[] | undefined,
	now: number,
): Part {
	if (!providers) return open("Your saved connections are not loaded.");
	if (!app) return open(`Ancharr has no connection to ${service.name} yet.`);
	const { name, reading } = app;
	if (!reading) return open(`${name} has not been checked yet.`);
	const at = reading.checkedAt;
	if (!reading.ok)
		return { state: "failed", detail: `${name}: the last check failed.`, at };
	return now - Date.parse(at) > OLD
		? { ...open(`${name} needs a new check.`), at }
		: { state: "done", detail: `${name} answered`, at };
}

/** The five parts of an added service. Nothing reads done from a plan or an intention. */
export function serviceReceiptLines({
	receipt,
	service,
	host,
	providers,
	sample,
	now = Date.now(),
}: {
	receipt: ServiceReceipt;
	/** The service as the inventory has it now; undefined when it is not there. */
	service: HubService | undefined;
	/** The device it runs on. */
	host: HubHost | undefined;
	/** Undefined while saved connections could not be read. */
	providers?: Provider[];
	sample: boolean;
	now?: number;
}): ReceiptLine[] {
	const current = service ?? receipt.service;
	const [saved, ...route] = savedLines(receipt, service, sample, "service");
	return [
		saved,
		{
			id: "container",
			title: "Container",
			...(sample
				? example("A Docker connection would show if it runs")
				: containerPart(current, host, providers, now)),
		},
		...route,
		{
			id: "check",
			title: "First check",
			...(sample
				? example("A connection to the app would show its first answer")
				: checkPart(
						current,
						appConnection(current, host, providers),
						providers,
						now,
					)),
		},
	];
}

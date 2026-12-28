import type { Provider } from "#/lib/adapters/providers";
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
	worstOf,
} from "./device-receipt";
import type { HubHost, HubService } from "./hub-data";
import { appCounts } from "./media-model";

const addressesOf = (service: HubService, host?: HubHost) =>
	new Set<string | undefined>([
		service.ip,
		host?.ip,
		...(host?.aliasIps ?? []),
	]);

/**
 * The saved connections to this very app: its address and port, or the private name recorded for it.
 * Different apps there prove neither. An address a named connection is pinned to proves nothing: it
 * may be the proxy in front.
 */
export function appConnections(
	service: HubService,
	host: HubHost | undefined,
	providers: Provider[] = [],
): Provider[] {
	const addresses = addressesOf(service, host);
	const found = providers.filter(({ baseUrl }) => {
		const url = urlHost(baseUrl);
		if (!url) return false;
		return url.host === service.domain?.toLowerCase()
			? [80, 443, service.port].includes(url.port)
			: addresses.has(url.host) && url.port === service.port;
	});
	return new Set(found.map(({ driver }) => driver)).size === 1 ? found : [];
}

/** What the last check of one Docker connection says about the container. */
function reportedContainer(
	container: string,
	provider: Provider,
	now: number,
): Part {
	const { sources, rows } = containerInventory([provider], [], now);
	const [{ name, state: check, stale, truncated, checkedAt: at }] = sources;
	if (check === "failed")
		return { state: "failed", detail: `${name}: the last check failed.`, at };
	if (check === "pending") return open(`${name} has not been checked yet.`);
	if (stale) return { ...open(`${name} needs a new check.`), at };
	const row = rows.find((r) => r.name === container);
	if (!row)
		return truncated
			? { ...open(`${container} is not in the last check of ${name}.`), at }
			: {
					state: "attention",
					detail: `${name} has no container named ${container}.`,
					at,
				};
	const { state, health } = row;
	if (!state || health === "starting")
		return {
			...open(
				state
					? `${name}: ${container} is starting.`
					: `${name} did not say if ${container} runs.`,
			),
			at,
		};
	return state === "running" && health !== "unhealthy"
		? { state: "done", detail: `${name} · ${container}`, at }
		: {
				state: "attention",
				detail: `${name}: ${container} is ${state === "running" ? health : state}`,
				at,
			};
}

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
	return (
		worstOf(
			providers
				.filter(
					({ driver, baseUrl }) =>
						driver === "docker" && addresses.has(urlHost(baseUrl)?.host),
				)
				.map((provider) => reportedContainer(container, provider, now)),
		) ?? open("No Docker connection reports this device yet.")
	);
}

function checkPart(
	service: HubService,
	host: HubHost | undefined,
	providers: Provider[] | undefined,
	now: number,
): Part {
	if (!providers) return open("Your saved connections are not loaded.");
	return (
		worstOf(
			appConnections(service, host, providers).map(
				({ driver, name, reading }) => {
					if (!reading) return open(`${name} has not been checked yet.`);
					const at = reading.checkedAt;
					if (!reading.ok)
						return {
							state: "failed",
							detail: `${name}: the last check failed.`,
							at,
						};
					const counts = appCounts({ driver, reading });
					const suffix = counts ? ` ${counts}` : "";
					const age = now - Date.parse(at);
					// A time ahead of the clock proves nothing either.
					return age <= OLD && age > -5 * 60_000
						? { state: "done", detail: `${name} answered.${suffix}`, at }
						: { ...open(`${name} needs a new check.${suffix}`), at };
				},
			),
		) ?? open(`Ancharr has no connection to ${service.name} yet.`)
	);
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
				: checkPart(current, host, providers, now)),
		},
	];
}

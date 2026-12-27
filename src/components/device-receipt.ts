import type { Driver, Provider } from "#/lib/adapters/providers";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import type { HubHost, HubService } from "./hub-data";
import {
	freshnessText,
	groupNasItems,
	nasFreshness,
	needsAttention,
} from "./nas-readings";
import {
	type RouteJob,
	type RoutePreview,
	routeSucceeded,
} from "./route-setup-plan";
import { tagNasHostEligible } from "./tailscale-tagging-plan";
import {
	type TagNasJob,
	type TagNasPreview,
	tagNasSucceeded,
} from "./tailscale-tagging-validation";

/** What one approved change ended in; open while no answer came. Done needs a read-back time. */
interface PartResult {
	state: "done" | "failed" | "open";
	detail: string;
	at?: string;
}

/** One saved entry and what was really set up for it. Kept by the workspace, never stored. */
interface SavedReceipt {
	/** The form it came from: a suggestion's key, or "blank". */
	key: string;
	/** When the server read the saved entry back. */
	at?: string;
	job?: string;
	/** The private name that was asked for; empty means address only. */
	label: string;
	address?: PartResult;
	https?: PartResult;
}
export interface DeviceReceipt extends SavedReceipt {
	host: HubHost;
	tag?: PartResult;
}
export interface ServiceReceipt extends SavedReceipt {
	service: HubService;
}

export interface ReceiptLine {
	id:
		| "saved"
		| "address"
		| "https"
		| "tag"
		| "monitoring"
		| "container"
		| "check";
	title: string;
	state: "done" | "skipped" | "failed" | "open" | "attention" | "example";
	detail: string;
	at?: string;
}

/** The server's receipt, why there is none, or undefined: approved, and no answer yet. */
type Outcome<Job> = Job | string | undefined;

const NOT_STARTED = "Not started, because the private address stopped.";
const UNCONFIRMED =
	"The server did not confirm this. Check the action journal in Hub AI before trying again.";

/** The last thing the server journaled for each half of a route. */
const stepsOf = ({ steps }: RouteJob) => ({
	dns: steps.filter(({ name }) => name === "route.dns").at(-1),
	proxy: steps.filter(({ name }) => name === "route.proxy").at(-1),
});

/** What one approved change ended in. A stopped one shows the server's own account and undo steps. */
const unconfirmed = (
	outcome: Outcome<{ result?: { guidance?: string } | null }>,
): PartResult =>
	outcome === undefined
		? { state: "open", detail: "Approved. Waiting for the server to confirm." }
		: {
				state: "failed",
				detail:
					typeof outcome === "string"
						? outcome
						: outcome.result?.guidance || UNCONFIRMED,
			};

/** A later attempt never takes back what was already confirmed. */
const settle = (was: PartResult | undefined, now: PartResult) =>
	now.state !== "done" && was?.state === "done" ? was : now;

/** Add the end of an approved route change. */
export function recordRoute<R extends DeviceReceipt | ServiceReceipt>(
	receipt: R,
	preview: RoutePreview,
	outcome: Outcome<RouteJob>,
): R {
	const { input, fqdn } = preview;
	const [type, id] =
		"service" in receipt
			? ["service", receipt.service.id]
			: ["host", receipt.host.id];
	if (input.targetType !== type || input.targetId !== id) return receipt;
	const at =
		typeof outcome === "object" &&
		routeSucceeded(outcome) &&
		outcome.result?.fqdn === fqdn
			? outcome.result.verifiedAt
			: undefined;
	const part = (detail: string): PartResult =>
		at ? { state: "done", detail, at } : unconfirmed(outcome);
	const recorded = `${fqdn} → ${preview.recordIp}`;
	// The proxy stopped after the name was read back: the name stays, and the receipt says so.
	const stopped =
		!at && typeof outcome === "object" ? stepsOf(outcome) : undefined;
	const nameAt =
		stopped &&
		["succeeded", "skipped"].includes(stopped.dns?.status ?? "") &&
		["failed", "unverified"].includes(stopped.proxy?.status ?? "")
			? stopped.dns?.createdAt
			: undefined;
	return {
		...receipt,
		// HTTPS is added later to the name that was confirmed, not to the one first typed.
		label: at || nameAt ? input.label : receipt.label || input.label,
		address: settle(
			receipt.address,
			nameAt ? { state: "done", detail: recorded, at: nameAt } : part(recorded),
		),
		https: input.proxy
			? settle(
					receipt.https,
					stopped && !stopped.proxy
						? { state: "failed", detail: NOT_STARTED }
						: part(`${fqdn} → ${preview.upstream}`),
				)
			: receipt.https,
	};
}

/** A reviewed route that has not reached its own approval: under way, or why it stopped. */
export const routeParts = (
	https: boolean,
	problem?: string,
): Pick<SavedReceipt, "address" | "https"> => {
	const part = (detail: string): PartResult => ({
		state: problem === undefined ? "open" : "failed",
		detail,
	});
	return {
		address: part(problem ?? "Being set up now."),
		...(https && {
			https: part(
				problem === undefined
					? "Follows with the private address."
					: NOT_STARTED,
			),
		}),
	};
};

/** Add the end of an approved Tailscale tag. */
export function recordTag(
	receipt: DeviceReceipt,
	preview: TagNasPreview,
	outcome: Outcome<TagNasJob>,
): DeviceReceipt {
	if (preview.input.hostId !== receipt.host.id) return receipt;
	const now: PartResult =
		typeof outcome === "object" && tagNasSucceeded(outcome, preview)
			? {
					state: "done",
					detail: `${preview.tag} on ${preview.node.name}`,
					at: outcome.result?.verifiedAt,
				}
			: unconfirmed(outcome);
	return { ...receipt, tag: settle(receipt.tag, now) };
}

/**
 * Saved NAS connections at exactly this device's address or an alias; never a network call. One
 * saved by name matches nothing: the address it is pinned to may be the proxy in front of the NAS.
 */
export const matchNasProviders = (host: HubHost, providers: Provider[]) =>
	matchDeviceProviders(host, providers, ["synology", "ugreen"]);

/** Saved connections of these kinds at exactly this device's address or an alias. */
export function matchDeviceProviders(
	host: HubHost,
	providers: Provider[],
	drivers: readonly Driver[],
): Provider[] {
	const ips = new Set(
		[host.ip, ...(host.aliasIps ?? [])]
			.map((ip) => ip.trim().toLowerCase())
			.filter(Boolean),
	);
	return providers.filter(({ driver, baseUrl }) => {
		if (!drivers.includes(driver)) return false;
		try {
			return ips.has(new URL(baseUrl).hostname.toLowerCase());
		} catch {
			return false;
		}
	});
}

export type Part = Omit<ReceiptLine, "id" | "title">;
/** Older than the longest automatic interval, a day, with time for that check to finish. */
export const OLD = 26 * 3_600_000;
/** Not read is not good: the NAS itself could not say. */
const unsure = /unknown|not initiali[sz]ed/i;
/** The worst comes first, so a good connection never hides a bad one. */
const worst: ReceiptLine["state"][] = ["failed", "attention", "open", "done"];
export const worstOf = (parts: Part[]): Part | undefined =>
	parts.sort((a, b) => worst.indexOf(a.state) - worst.indexOf(b.state))[0];
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the last check of one connection says. */
function reported({ name, reading, schedule }: Provider, now: number): Part {
	if (!reading)
		return { state: "open", detail: `${name} has not been checked yet.` };
	const { checkedAt: at, items } = reading;
	if (!reading.ok)
		return { state: "failed", detail: `${name}: the last check failed.`, at };
	if (now - Date.parse(at) > OLD)
		return { state: "open", detail: `${name} needs a new check.`, at };
	// As old as it was when read: the time of the check is shown beside it.
	const freshness = nasFreshness(items, Date.parse(at));
	if (freshness.state !== "fresh")
		return {
			state: "failed",
			detail: `${name}: ${freshnessText(freshness)}`,
			at,
		};
	const { disks, storage, collectors } = groupNasItems(items);
	const trouble = [
		...[...disks, ...storage].filter(
			({ status }) => needsAttention(status) || unsure.test(status),
		),
		...collectors,
	];
	if (trouble.length)
		return {
			state: "attention",
			detail: `${name}: ${trouble.map((item) => `${item.name} ${item.status}`).join(", ")}`,
			at,
		};
	return {
		state: "done",
		detail: `${name}: ${count(disks.length, "disk")} and ${count(storage.length, "storage area")} read${schedule ? "" : ". Automatic checks are off"}`,
		at,
	};
}

function monitoring(
	host: HubHost,
	providers: Provider[] | undefined,
	now: number,
): Part {
	if (!providers)
		return { state: "open", detail: "Your saved connections are not loaded." };
	const found = worstOf(
		matchNasProviders(host, providers).map((provider) =>
			reported(provider, now),
		),
	);
	if (found) return found;
	return tagNasHostEligible(host) || host.role === UNKNOWN_KIND
		? { state: "open", detail: "No NAS connection reports this address yet." }
		: {
				state: "skipped",
				detail: "Ancharr takes readings from NAS devices only.",
			};
}

export const example = (detail: string): Part => ({ state: "example", detail });
export const skipped = (detail: string): Part => ({ state: "skipped", detail });
export const open = (detail: string): Part => ({ state: "open", detail });

/** The entry itself, its private address and HTTPS: the same for a device and a service. */
export function savedLines(
	{ label, address, https, at }: SavedReceipt,
	/** The entry as the inventory has it now; undefined when it is not there. */
	entry: { ip: string; url?: string } | undefined,
	sample: boolean,
	noun: "device" | "service",
): ReceiptLine[] {
	const saved = !entry
		? open("Not in the inventory shown here. Reload to look again.")
		: at
			? { state: "done" as const, detail: entry.url ?? entry.ip, at }
			: open("The server did not say when it read this back.");
	// What was tried is shown first, also when no name is wanted after all.
	const addressPart =
		address ??
		(!label
			? skipped("Reached by its IP address")
			: sample
				? example(`The name ${label} would point to this ${noun}`)
				: open(`The name ${label} is not set up yet`));
	const httpsPart =
		https ??
		(address
			? skipped("No HTTPS proxy was chosen")
			: !label
				? skipped("No private address to secure")
				: sample
					? example("Your proxy would secure it")
					: open("Set up together with the private address"));
	return [
		{
			id: "saved",
			title: "Saved in inventory",
			...(sample ? example("In this tab only") : saved),
		},
		{ id: "address", title: "Private address", ...addressPart },
		{ id: "https", title: "Secure connection (HTTPS)", ...httpsPart },
	];
}

/** The five parts in a fixed order. Nothing reads done from a plan or an intention. */
export function receiptLines({
	receipt,
	host,
	providers,
	sample,
	now = Date.now(),
}: {
	receipt: DeviceReceipt;
	/** The device as the inventory has it now; undefined when it is not there. */
	host: HubHost | undefined;
	/** Undefined while saved connections could not be read. */
	providers?: Provider[];
	sample: boolean;
	now?: number;
}): ReceiptLine[] {
	const { tag } = receipt;
	return [
		...savedLines(receipt, host, sample, "device"),
		{
			id: "tag",
			title: "Tailscale tag",
			...(tag ?? skipped("No tag requested")),
		},
		{
			id: "monitoring",
			title: "Monitoring",
			...(sample
				? example("A NAS connection would show its first reading")
				: monitoring(host ?? receipt.host, providers, now)),
		},
	];
}

/** Nothing left to do or to look at. */
export const receiptSettled = (lines: ReceiptLine[]): boolean =>
	lines.every(({ state }) => ["done", "skipped", "example"].includes(state));

/** Whether closing may forget a service's receipt: all but a route in progress is read again. */
export const routeSettled = (
	receipt: ServiceReceipt,
	sample: boolean,
): boolean =>
	receiptSettled(
		savedLines(receipt, receipt.service, sample, "service").filter(
			({ id }) => id !== "saved",
		),
	);

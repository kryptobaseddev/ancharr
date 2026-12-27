import type { Provider } from "#/lib/adapters/providers";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import type { HubHost } from "./hub-data";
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

/** One added device and what was really set up for it. Kept by the workspace, never stored. */
export interface DeviceReceipt {
	/** The form it came from: a suggestion's key, or "blank". */
	key: string;
	host: HubHost;
	/** When the server read the saved device back. */
	at?: string;
	job?: string;
	/** The private name that was asked for; empty means address only. */
	label: string;
	address?: PartResult;
	https?: PartResult;
	tag?: PartResult;
}

export interface ReceiptLine {
	id: "saved" | "address" | "https" | "tag" | "monitoring";
	title: string;
	state: "done" | "skipped" | "failed" | "open" | "attention" | "example";
	detail: string;
	at?: string;
}

/** The server's receipt, why there is none, or undefined: approved, and no answer yet. */
type Outcome<Job> = Job | string | undefined;

const unconfirmed = (outcome: Outcome<unknown>): PartResult =>
	outcome === undefined
		? { state: "open", detail: "Approved. Waiting for the server to confirm." }
		: {
				state: "failed",
				detail:
					typeof outcome === "string"
						? outcome
						: "The server did not confirm this. Check the action journal in Hub AI before trying again.",
			};

/** A later attempt never takes back what was already confirmed. */
const settle = (was: PartResult | undefined, now: PartResult) =>
	now.state !== "done" && was?.state === "done" ? was : now;

/** Add the end of an approved route change. */
export function recordRoute(
	receipt: DeviceReceipt,
	preview: RoutePreview,
	outcome: Outcome<RouteJob>,
): DeviceReceipt {
	const { input, fqdn } = preview;
	if (input.targetType !== "host" || input.targetId !== receipt.host.id)
		return receipt;
	const at =
		typeof outcome === "object" &&
		routeSucceeded(outcome) &&
		outcome.result?.fqdn === fqdn
			? outcome.result.verifiedAt
			: undefined;
	const part = (detail: string): PartResult =>
		at ? { state: "done", detail, at } : unconfirmed(outcome);
	return {
		...receipt,
		// HTTPS is added later to the name that was confirmed, not to the one first typed.
		label: at ? input.label : receipt.label || input.label,
		address: settle(receipt.address, part(`${fqdn} → ${preview.recordIp}`)),
		https: input.proxy
			? settle(receipt.https, part(`${fqdn} → ${preview.upstream}`))
			: receipt.https,
	};
}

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
export function matchNasProviders(
	host: HubHost,
	providers: Provider[],
): Provider[] {
	const ips = new Set(
		[host.ip, ...(host.aliasIps ?? [])]
			.map((ip) => ip.trim().toLowerCase())
			.filter(Boolean),
	);
	return providers.filter(({ driver, baseUrl }) => {
		if (driver !== "synology" && driver !== "ugreen") return false;
		try {
			return ips.has(new URL(baseUrl).hostname.toLowerCase());
		} catch {
			return false;
		}
	});
}

type Part = Omit<ReceiptLine, "id" | "title">;
/** Older than the longest automatic interval, a day, with time for that check to finish. */
const OLD = 26 * 3_600_000;
/** Not read is not good: the NAS itself could not say. */
const unsure = /unknown|not initiali[sz]ed/i;
/** The worst comes first, so a good connection never hides a bad one. */
const worst: ReceiptLine["state"][] = ["failed", "attention", "open", "done"];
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
	const [found] = matchNasProviders(host, providers)
		.map((provider) => reported(provider, now))
		.sort((a, b) => worst.indexOf(a.state) - worst.indexOf(b.state));
	if (found) return found;
	return tagNasHostEligible(host) || host.role === UNKNOWN_KIND
		? { state: "open", detail: "No NAS connection reports this address yet." }
		: {
				state: "skipped",
				detail: "Ancharr takes readings from NAS devices only.",
			};
}

const example = (detail: string): Part => ({ state: "example", detail });
const skipped = (detail: string): Part => ({ state: "skipped", detail });
const open = (detail: string): Part => ({ state: "open", detail });

function savedPart(host: HubHost | undefined, at?: string): Part {
	if (!host)
		return open("Not in the inventory shown here. Reload to look again.");
	return at
		? { state: "done", detail: host.url ?? host.ip, at }
		: open("The server did not say when it read this back.");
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
	const { label, address, https, tag } = receipt;
	// What was tried is shown first, also when no name is wanted after all.
	const addressPart =
		address ??
		(!label
			? skipped("Reached by its IP address")
			: sample
				? example(`The name ${label} would point to this device`)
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
			...(sample ? example("In this tab only") : savedPart(host, receipt.at)),
		},
		{ id: "address", title: "Private address", ...addressPart },
		{ id: "https", title: "Secure connection (HTTPS)", ...httpsPart },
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

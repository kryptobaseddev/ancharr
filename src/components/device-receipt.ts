import type { Provider } from "#/lib/adapters/providers";
import { UNKNOWN_KIND } from "#/lib/kb/unconfirmed";
import type { HubHost } from "./hub-data";
import { freshnessText, nasFreshness } from "./nas-readings";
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

/** What one approved change ended in. Done needs a read-back time from the server. */
interface PartResult {
	state: "done" | "failed";
	detail: string;
	at?: string;
}

/** One added device and what was really set up for it. Kept by the workspace, never stored. */
export interface DeviceReceipt {
	/** The form it came from: a suggestion's key, or "blank". */
	key: string;
	host: HubHost;
	at: string;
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
	state: "done" | "skipped" | "failed" | "open" | "example";
	detail: string;
	at?: string;
}

const unconfirmed =
	"The server did not confirm this. Check the action journal in Hub AI before trying again.";

/** A later failure never takes back what was already confirmed. */
const settle = (was: PartResult | undefined, now: PartResult) =>
	now.state === "failed" && was?.state === "done" ? was : now;

/** Add the end of an approved route change; text is what went wrong without a server result. */
export function recordRoute(
	receipt: DeviceReceipt,
	preview: RoutePreview,
	outcome: RouteJob | string,
): DeviceReceipt {
	const { input, fqdn } = preview;
	if (input.targetType !== "host" || input.targetId !== receipt.host.id)
		return receipt;
	const result = typeof outcome === "string" ? null : outcome.result;
	const at =
		typeof outcome !== "string" &&
		routeSucceeded(outcome) &&
		result?.fqdn === fqdn
			? result.verifiedAt
			: undefined;
	const part = (detail: string): PartResult =>
		at
			? { state: "done", detail, at }
			: {
					state: "failed",
					detail: typeof outcome === "string" ? outcome : unconfirmed,
				};
	return {
		...receipt,
		label: receipt.label || input.label,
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
	outcome: TagNasJob | string,
): DeviceReceipt {
	if (preview.input.hostId !== receipt.host.id) return receipt;
	const done = typeof outcome !== "string" && tagNasSucceeded(outcome, preview);
	return {
		...receipt,
		tag: settle(
			receipt.tag,
			done
				? {
						state: "done",
						detail: `${preview.tag} on ${preview.node.name}`,
						at: outcome.result?.verifiedAt,
					}
				: {
						state: "failed",
						detail: typeof outcome === "string" ? outcome : unconfirmed,
					},
		),
	};
}

/** Saved NAS connections at exactly this device's address or an alias; never a network call. */
export function matchNasProviders(
	host: HubHost,
	providers: Provider[],
): Provider[] {
	const ips = new Set(
		[host.ip, ...(host.aliasIps ?? [])]
			.map((ip) => ip.trim().toLowerCase())
			.filter(Boolean),
	);
	return providers.filter(({ driver, address, baseUrl }) => {
		if (driver !== "synology" && driver !== "ugreen") return false;
		if (address) return ips.has(address.toLowerCase());
		try {
			return ips.has(new URL(baseUrl).hostname.toLowerCase());
		} catch {
			return false;
		}
	});
}

function monitoringLine(
	host: HubHost,
	providers: Provider[] | undefined,
): Omit<ReceiptLine, "id" | "title"> {
	if (!providers)
		return { state: "open", detail: "Your saved connections are not loaded." };
	const lines = matchNasProviders(host, providers).map(
		({ name, reading, schedule }): Omit<ReceiptLine, "id" | "title"> => {
			if (!reading)
				return { state: "open", detail: `${name} has not been checked yet.` };
			const at = reading.checkedAt;
			if (!reading.ok)
				return {
					state: "failed",
					detail: `${name}: the last check failed.`,
					at,
				};
			// As old as it was when read: the time of the check is shown beside it.
			const freshness = nasFreshness(reading.items, Date.parse(at));
			if (freshness.state !== "fresh")
				return {
					state: "failed",
					detail: `${name}: ${freshnessText(freshness)}`,
					at,
				};
			return {
				state: "done",
				detail: `${name} reports this device${schedule ? "" : ". Automatic checks are off"}`,
				at,
			};
		},
	);
	const found = lines.find(({ state }) => state === "done") ?? lines[0];
	if (found) return found;
	return tagNasHostEligible(host) || host.role === UNKNOWN_KIND
		? {
				state: "open",
				detail: "No NAS connection reports this address yet.",
			}
		: {
				state: "skipped",
				detail: "Ancharr takes readings from NAS devices only.",
			};
}

/** The five parts in a fixed order. Nothing reads done from a plan or an intention. */
export function receiptLines({
	receipt,
	host = receipt.host,
	providers,
	sample,
}: {
	receipt: DeviceReceipt;
	/** The device as the inventory has it now. */
	host?: HubHost;
	/** Undefined while saved connections could not be read. */
	providers?: Provider[];
	sample: boolean;
}): ReceiptLine[] {
	const { label, address, https, tag } = receipt;
	const example = (detail: string) => ({ state: "example" as const, detail });
	const skipped = (detail: string) => ({ state: "skipped" as const, detail });
	const open = (detail: string) => ({ state: "open" as const, detail });
	return [
		{
			id: "saved",
			title: "Saved in inventory",
			...(sample
				? example("In this tab only")
				: { state: "done", detail: host.url ?? host.ip, at: receipt.at }),
		},
		{
			id: "address",
			title: "Private address",
			...(!label
				? skipped("Reached by its IP address")
				: sample
					? example(`The name ${label} would point to this device`)
					: (address ?? open(`The name ${label} is not set up yet`))),
		},
		{
			id: "https",
			title: "Secure connection (HTTPS)",
			...(!label
				? skipped("No private address to secure")
				: sample
					? example("Your proxy would secure it")
					: (https ??
						(address
							? skipped("No HTTPS proxy was chosen")
							: open("Set up together with the private address")))),
		},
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
				: monitoringLine(host, providers)),
		},
	];
}

/** Nothing left to do or to look at. */
export const receiptSettled = (lines: ReceiptLine[]): boolean =>
	lines.every(({ state }) => state !== "open" && state !== "failed");

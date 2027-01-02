import {
	array,
	type Infer,
	ipv4Pattern,
	isoDateTimePattern,
	oneOf,
	strictObject,
	string,
} from "#/lib/checks";
import { zonePattern } from "#/lib/kb/network-address";

export const DNS_DRIFT_STALE_AFTER_MS = 15 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;

const timestamp = () =>
	string().regex(isoDateTimePattern, "Use a UTC ISO timestamp.");

function credentialFreeSource(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			["http:", "https:"].includes(url.protocol) &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash
		);
	} catch {
		return false;
	}
}

/** Canonical IP text for comparison; IPv6 forms that name the same address compare equally. */
export function normalizeIp(value: string): string {
	const input = value.trim();
	if (ipv4Pattern.test(input)) return input;
	if (!input.includes(":")) return "";
	try {
		const hostname = new URL(`http://[${input}]/`).hostname;
		return hostname.startsWith("[") ? hostname.slice(1, -1).toLowerCase() : "";
	} catch {
		return "";
	}
}

const ip = () =>
	string()
		.trim()
		.max(45)
		.refine((value) => !!normalizeIp(value), "Use an IPv4 or IPv6 address.");

export const dnsDriftInputSchema = strictObject({
	hostname: string()
		.trim()
		.toLowerCase()
		.regex(zonePattern, "Enter a full hostname, such as home.example.invalid."),
	source: string()
		.trim()
		.max(2048)
		.refine(
			credentialFreeSource,
			"Use a credential-free HTTP(S) URL without a query or fragment.",
		),
	updater: string()
		.trim()
		.min(1, "Name the dynamic DNS updater you already use.")
		.max(160),
});
export type DnsDriftInput = Infer<typeof dnsDriftInputSchema>;

export const observationSchema = strictObject({
	address: ip(),
	observedAt: timestamp(),
});
export type PublicAddressObservation = Infer<typeof observationSchema>;

export const dnsDriftResultSchema = strictObject({
	state: oneOf(["match", "drift", "unavailable", "stale"]),
	hostname: string(),
	observationSource: string(),
	updater: string(),
	observedAddress: ip().optional(),
	observedAt: timestamp().optional(),
	dnsAddresses: array(ip()),
	dnsCheckedAt: timestamp(),
});
export type DnsDriftResult = Infer<typeof dnsDriftResultSchema>;
export type DnsDriftState = DnsDriftResult["state"];

export const dnsDriftResponseSchema = strictObject({
	result: dnsDriftResultSchema,
});

const sameFamily = (addresses: readonly string[], address: string) =>
	addresses.filter((one) => one.includes(":") === address.includes(":"));

/** Classify only complete, current readings; an unavailable input never implies drift. */
export function assessDnsDrift(
	input: DnsDriftInput,
	observation: PublicAddressObservation | undefined,
	dnsAddresses: readonly string[] | undefined,
	dnsCheckedAt: string,
	now: string,
): DnsDriftResult {
	const addresses = [
		...new Set((dnsAddresses ?? []).map(normalizeIp).filter(Boolean)),
	].sort();
	const base = {
		hostname: input.hostname,
		observationSource: input.source,
		updater: input.updater,
		...(observation && {
			observedAddress: observation.address,
			observedAt: observation.observedAt,
		}),
		dnsAddresses: addresses,
		dnsCheckedAt,
	};
	if (!observation || !addresses.length)
		return { ...base, state: "unavailable" };
	const age = Date.parse(now) - Date.parse(observation.observedAt);
	if (age > DNS_DRIFT_STALE_AFTER_MS || age < -CLOCK_SKEW_MS)
		return { ...base, state: "stale" };
	// An IPv6 address says nothing about a name that has only IPv4 ones, and the other way round.
	const family = sameFamily(addresses, observation.address);
	if (!family.length) return { ...base, state: "unavailable" };
	return {
		...base,
		state: family.includes(normalizeIp(observation.address))
			? "match"
			: "drift",
	};
}

export function dnsDriftMessage(result: DnsDriftResult): string {
	switch (result.state) {
		case "match": {
			const others = sameFamily(
				result.dnsAddresses,
				result.observedAddress ?? "",
			).filter((one) => one !== normalizeIp(result.observedAddress ?? ""));
			return others.length
				? `The observed public address is present in the DNS answer, but DNS also returns ${others.join(", ")}. Some visitors reach that address instead.`
				: "The observed public address is present in the DNS answer.";
		}
		case "drift":
			return `Check ${result.updater}. Ancharr did not change DNS or the updater.`;
		case "stale":
			return "The observation is too old or its clock is unclear. Refresh the configured updater observation before judging DNS.";
		case "unavailable":
			if (result.observedAddress && result.dnsAddresses.length)
				return `The source reports an ${result.observedAddress.includes(":") ? "IPv6" : "IPv4"} address, but DNS has none of that kind for this name. No match or drift conclusion is available.`;
			return "The observation or a public DNS answer is unavailable. A private address from your home DNS counts as no public answer. No match or drift conclusion is available.";
	}
}

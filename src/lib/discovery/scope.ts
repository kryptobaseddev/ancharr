import { isPrivateIpv4 } from "#/lib/kb/network-address";
import type { Cidr, DiscoveryScope, ScopeRange } from "./types";

/** At most this many addresses across all confirmed ranges. */
export const maxScopeHosts = 65_536;

export interface ParsedRange {
	cidr: Cidr;
	kind: ScopeRange["kind"];
	/** First and last address as unsigned 32-bit integers, inclusive. */
	start: number;
	end: number;
	prefix: number;
}

/** A checked scope: ranges to contact and ranges never to contact. */
export interface CheckedScope {
	ranges: ParsedRange[];
	excluded: ParsedRange[];
}

/** Canonical dotted IPv4: four parts, 0-255, no leading zeros. */
export function isIpv4(value: string): boolean {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
	return Boolean(
		match
			?.slice(1)
			.every((p) => Number(p) <= 255 && !(p.length > 1 && p.startsWith("0"))),
	);
}

export function ipToInt(ip: string): number {
	return ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

export function intToIp(n: number): string {
	return [24, 16, 8, 0]
		.map((shift) => Math.floor(n / 2 ** shift) % 256)
		.join(".");
}

const blocks: Record<ScopeRange["kind"], [number, number][]> = {
	lan: [
		[ipToInt("10.0.0.0"), ipToInt("10.255.255.255")],
		[ipToInt("172.16.0.0"), ipToInt("172.31.255.255")],
		[ipToInt("192.168.0.0"), ipToInt("192.168.255.255")],
	],
	tailscale: [[ipToInt("100.64.0.0"), ipToInt("100.127.255.255")]],
};

/** Any canonical IPv4 CIDR whose address is the range's first address. */
export function parseCidr(cidr: string): Omit<ParsedRange, "kind"> | null {
	const match = /^([\d.]+)\/(\d{1,2})$/.exec(cidr.trim());
	if (!match || !isIpv4(match[1])) return null;
	const prefix = Number(match[2]);
	if (prefix < 8 || prefix > 32) return null;
	const size = 2 ** (32 - prefix);
	const start = ipToInt(match[1]);
	if (start % size !== 0) return null;
	return {
		cidr: `${match[1]}/${prefix}`,
		start,
		end: start + size - 1,
		prefix,
	};
}

/** A canonical CIDR wholly inside the blocks its kind allows (RFC 1918 or 100.64.0.0/10). */
export function parseRange(
	cidr: string,
	kind: ScopeRange["kind"] = "lan",
): ParsedRange | null {
	const parsed = parseCidr(cidr);
	if (!parsed) return null;
	if (!blocks[kind].some(([lo, hi]) => parsed.start >= lo && parsed.end <= hi))
		return null;
	return { ...parsed, kind };
}

export class ScopeError extends Error {}

/** Add Device can check one approved private LAN of at most 256 addresses. */
export function isDeviceScanRange({
	cidr,
	kind,
}: Pick<ScopeRange, "cidr" | "kind">): boolean {
	return kind === "lan" && (parseRange(cidr)?.prefix ?? 0) >= 24;
}

/** The owner has not approved a range, withdrew it, or excepted it. Only they can change that. */
export class NotApproved extends ScopeError {}

/**
 * Check the scope the owner confirmed. Each range must carry its confirmation time and
 * lie inside the blocks for its kind. Messages are fixed text.
 */
export function validateScope(scope: DiscoveryScope): CheckedScope {
	if (!Array.isArray(scope.ranges) || scope.ranges.length === 0)
		throw new ScopeError("Choose at least one private range to scan.");
	const ranges = scope.ranges.map((range) => {
		if (!range.confirmedAt || Number.isNaN(Date.parse(range.confirmedAt)))
			throw new ScopeError("Every range needs the owner's confirmation.");
		const parsed = parseRange(range.cidr, range.kind);
		if (!parsed)
			throw new ScopeError(
				range.kind === "tailscale"
					? "A Tailscale range must lie inside 100.64.0.0/10."
					: "Each range must be a private RFC 1918 network, such as 192.168.1.0/24.",
			);
		return parsed;
	});
	const total = ranges.reduce((sum, r) => sum + (r.end - r.start + 1), 0);
	if (total > maxScopeHosts)
		throw new ScopeError("A scan can cover at most 65,536 addresses.");
	const excluded = (scope.excluded ?? []).map((cidr) => {
		const parsed = parseCidr(cidr);
		if (!parsed)
			throw new ScopeError("An excluded range is not a valid IPv4 range.");
		return { ...parsed, kind: "lan" as const };
	});
	return { ranges, excluded };
}

/** True only for a canonical address inside a confirmed range and outside every exclusion. */
export function inScope(ip: string, scope: CheckedScope): boolean {
	if (!isIpv4(ip)) return false;
	const n = ipToInt(ip);
	const inside = (r: ParsedRange) => n >= r.start && n <= r.end;
	return scope.ranges.some(inside) && !scope.excluded.some(inside);
}

/** Host addresses of a range, skipping the network and broadcast addresses of /30 and wider. */
export function* rangeHosts(range: ParsedRange): Generator<string> {
	const skipEdges = range.prefix <= 30;
	for (let n = range.start; n <= range.end; n++) {
		if (skipEdges && (n === range.start || n === range.end)) continue;
		yield intToIp(n);
	}
}

/** The /24 around a private address, for suggesting a scope from seeds. */
export function slash24(ip: string): Cidr | null {
	if (!isPrivateIpv4(ip)) return null;
	return `${ip.split(".").slice(0, 3).join(".")}.0/24`;
}

const hostnamePattern =
	/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** The host part of a lead or redirect target, if it is a plain hostname or IPv4. */
export function leadHost(value: string): string | null {
	const host = value.trim().toLowerCase().replace(/\.$/, "");
	if (/^[\d.]+$/.test(host)) return isIpv4(host) ? host : null;
	// A bare word ("synology") or localhost is never looked up: only dotted names are leads.
	// .local is multicast DNS, which a unicast resolver cannot answer.
	if (!host.includes(".") || /(^|\.)(localhost|local)$/.test(host)) return null;
	return hostnamePattern.test(host) ? host : null;
}

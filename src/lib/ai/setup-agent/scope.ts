/** RFC 1918 and Tailscale scope checks for setup runs. Pure and browser-safe. */

const privateBlocks: Array<[number, number]> = [
	[ip("10.0.0.0"), 8],
	[ip("172.16.0.0"), 12],
	[ip("192.168.0.0"), 16],
];

/** Tailscale's CGNAT block: a separate scope the owner confirms on its own. */
const tailscaleBlock: [number, number] = [ip("100.64.0.0"), 10];

/** Default widest range a run may scan without the owner confirming a larger one. */
export const DEFAULT_MAX_PREFIX = 24;

function ip(text: string): number {
	return text.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
}

/** Canonical dotted IPv4 only: four decimal parts, no leading zeros. */
export function parseIpv4(value: string): number | null {
	const parts = value.split(".");
	if (parts.length !== 4) return null;
	if (parts.some((part) => !/^(?:0|[1-9]\d{0,2})$/.test(part))) return null;
	const numbers = parts.map(Number);
	if (numbers.some((n) => n > 255)) return null;
	return numbers.reduce((sum, n) => sum * 256 + n, 0);
}

export function formatIpv4(value: number): string {
	return [24, 16, 8, 0]
		.map((shift) => Math.floor(value / 2 ** shift) % 256)
		.join(".");
}

export type RangeKind = "lan" | "tailscale";

export interface Range {
	cidr: string;
	start: number;
	prefix: number;
	kind: RangeKind;
}

const within = (
	base: number,
	prefix: number,
	[block, bits]: [number, number],
) =>
	prefix >= bits &&
	Math.floor(base / 2 ** (32 - bits)) === Math.floor(block / 2 ** (32 - bits));

/** Parse an aligned CIDR inside RFC 1918 (lan) or 100.64.0.0/10 (tailscale), never wider than its block. */
export function parseCidr(cidr: string): Range | null {
	const match = /^([\d.]+)\/(\d{1,2})$/.exec(cidr);
	if (!match) return null;
	const base = parseIpv4(match[1]);
	const prefix = Number(match[2]);
	if (base === null || prefix < 8 || prefix > 32) return null;
	const size = 2 ** (32 - prefix);
	if (base % size !== 0) return null;
	const kind: RangeKind | null = privateBlocks.some((block) =>
		within(base, prefix, block),
	)
		? "lan"
		: within(base, prefix, tailscaleBlock)
			? "tailscale"
			: null;
	return kind
		? { cidr: `${match[1]}/${prefix}`, start: base, prefix, kind }
		: null;
}

export function isPrivateAddress(value: string): boolean {
	return parseCidr(`${value}/32`)?.kind === "lan";
}

export function rangeContains(range: Range, address: number): boolean {
	return (
		Math.floor(address / 2 ** (32 - range.prefix)) ===
		Math.floor(range.start / 2 ** (32 - range.prefix))
	);
}

export type ScopeProblem = "invalid" | "wide" | "extra" | "empty" | "tailscale";

/**
 * Validate the ranges an owner is about to consent to. The first range may be at most a /24;
 * anything wider, or any additional range, needs the owner's explicit confirmation.
 */
export function checkScope(
	ranges: readonly string[],
	ownerConfirmedWide: boolean,
	confirmTailscale = false,
):
	| { ok: true; ranges: Range[] }
	| { ok: false; problem: ScopeProblem; cidr?: string } {
	if (!ranges.length) return { ok: false, problem: "empty" };
	const parsed: Range[] = [];
	for (const cidr of ranges) {
		const range = parseCidr(cidr);
		if (!range) return { ok: false, problem: "invalid", cidr };
		if (range.kind === "tailscale" && !confirmTailscale)
			return { ok: false, problem: "tailscale", cidr };
		if (range.prefix < DEFAULT_MAX_PREFIX && !ownerConfirmedWide)
			return { ok: false, problem: "wide", cidr };
		parsed.push(range);
	}
	// The Tailscale range is its own confirmation, so it does not count as an extra LAN range.
	if (parsed.filter((r) => r.kind === "lan").length > 1 && !ownerConfirmedWide)
		return { ok: false, problem: "extra" };
	return { ok: true, ranges: parsed };
}

/** Whether an address is inside one of the run's consented ranges. */
export function inScope(ranges: readonly string[], address: string): boolean {
	const value = parseIpv4(address);
	if (value === null) return false;
	return ranges.some((cidr) => {
		const range = parseCidr(cidr);
		return range !== null && rangeContains(range, value);
	});
}

/** The /24 that contains a private address, used to suggest a default scope. */
export function defaultRangeFor(address: string): string | null {
	const value = parseIpv4(address);
	if (value === null || !isPrivateAddress(address)) return null;
	return `${formatIpv4(value - (value % 256))}/24`;
}

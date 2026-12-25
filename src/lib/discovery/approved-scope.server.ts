import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { db, sqlite } from "#/db";
import {
	contactExceptions as exceptionTable,
	approvedRanges as table,
} from "#/db/schema";
import { auditAction } from "#/lib/actions/journal.server";
import { type OwnerProof, takeProof } from "#/lib/owner-proof.server";
import { type HostNetwork, hostNetwork, planExclusions } from "./host.server";
import {
	type CheckedScope,
	inScope,
	isIpv4,
	NotApproved,
	type ParsedRange,
	parseCidr,
	parseRange,
	ScopeError,
} from "./scope";
import type { Cidr, ScopeRange } from "./types";

const readVersion = sqlite
	.prepare("SELECT version FROM contact_rules WHERE id = 1")
	.pluck();
const raiseVersion = sqlite.prepare(
	"UPDATE contact_rules SET version = version + 1 WHERE id = 1",
);

/** Every change to either list goes through here, so a running scan sees it at its next contact. */
function change<T>(work: () => T): T {
	return sqlite
		.transaction(() => {
			const result = work();
			raiseVersion.run();
			return result;
		})
		.immediate();
}

export interface ApprovedRange extends ScopeRange {
	/** User id of the owner whose request approved it. */
	approvedBy: string;
}

function toRange(row: typeof table.$inferSelect): ApprovedRange[] {
	// A damaged row approves nothing.
	return parseRange(row.cidr, row.kind)
		? [
				{
					cidr: row.cidr,
					kind: row.kind,
					confirmedAt: row.approvedAt.toISOString(),
					approvedBy: row.approvedBy,
				},
			]
		: [];
}

/** The ranges the owner allows Ancharr to contact now. The one answer for every caller. */
export function approvedRanges(): ApprovedRange[] {
	return db
		.select()
		.from(table)
		.where(isNull(table.withdrawnAt))
		.orderBy(asc(table.id))
		.all()
		.flatMap(toRange);
}

/** Approve ranges in the owner's own request: starting a scan or answering a scope question. */
export function approveRanges(
	ranges: readonly Pick<ScopeRange, "cidr" | "kind">[],
	proof: OwnerProof | undefined,
): void {
	const approvedBy = takeProof(proof, "ranges").userId;
	for (const { cidr, kind } of ranges) {
		const range = parseRange(cidr, kind);
		if (range?.cidr !== cidr)
			throw new ScopeError(
				"Each range must be a private or Tailscale network.",
			);
		refuseExcepted(range);
	}
	change(() => {
		const added = db
			.insert(table)
			.values(
				ranges.map(({ cidr, kind }) => ({
					cidr,
					kind,
					approvedBy,
					approvedAt: new Date(),
				})),
			)
			.onConflictDoNothing()
			.returning({ cidr: table.cidr })
			.all();
		for (const { cidr } of added)
			auditAction("ui", "range.approve", "ok", cidr);
	});
}

export interface ContactException {
	cidr: Cidr;
	addedAt: string;
	/** User id of the owner whose request added it. */
	addedBy: string;
}

/** The ranges and addresses Ancharr must never contact, whatever else is approved. */
export function contactExceptions(): ContactException[] {
	return db
		.select()
		.from(exceptionTable)
		.where(isNull(exceptionTable.liftedAt))
		.orderBy(asc(exceptionTable.id))
		.all()
		.map(({ cidr, addedAt, addedBy }) => ({
			cidr,
			addedAt: addedAt.toISOString(),
			addedBy,
		}));
}

/** A private or Tailscale range; a bare address means that one address. */
function anyRange(value: string): ParsedRange | null {
	const cidr = isIpv4(value.trim()) ? `${value.trim()}/32` : value;
	return parseRange(cidr) ?? parseRange(cidr, "tailscale");
}

const holds = (outer: ParsedRange, inner: ParsedRange): boolean =>
	outer.start <= inner.start && outer.end >= inner.end;

const exceptionText = ({ cidr, addedAt }: ContactException): string =>
	`You told Ancharr never to contact ${cidr} on ${addedAt.slice(0, 10)}. Remove that exception to continue.`;

/** The exception that covers the whole range, as the reason to show the owner. */
function exceptionOver(range: ParsedRange | null): string | null {
	const found = contactExceptions().find((e) => {
		const excepted = anyRange(e.cidr);
		return range && excepted && holds(excepted, range);
	});
	return found ? exceptionText(found) : null;
}

function refuseExcepted(range: ParsedRange): void {
	const reason = exceptionOver(range);
	if (reason) throw new NotApproved(reason);
}

export type RangeChange = "withdraw" | "never-contact";

export interface RangeEffect {
	cidr: Cidr;
	/** The range becomes an exception: chosen by the owner, or because a wider range covers it. */
	exceptionAdded: boolean;
	/** Smaller approved ranges inside it that stay allowed. */
	stillCoveredBy: Cidr[];
}

/** What a change would do, without doing it. Null when it is no range Ancharr may contact. */
export function rangeEffect(
	value: string,
	change: RangeChange,
): RangeEffect | null {
	const range = anyRange(value);
	if (!range) return null;
	const others = approvedRanges().flatMap((r) => {
		const other = r.cidr === range.cidr ? null : parseRange(r.cidr, r.kind);
		return other ? [other] : [];
	});
	const exceptionAdded =
		change === "never-contact" || others.some((o) => holds(o, range));
	return {
		cidr: range.cidr,
		exceptionAdded,
		stillCoveredBy: exceptionAdded
			? []
			: others.filter((o) => holds(range, o)).map((o) => o.cidr),
	};
}

/** Whether a connection to this address stops once the change is made. */
export function effectStops(
	effect: RangeEffect,
	ip: string,
	pinned: boolean,
): boolean | null {
	const inside = (cidr: Cidr) => {
		const range = anyRange(cidr);
		return range !== null && inScope(ip, { ranges: [range], excluded: [] });
	};
	if (!inside(effect.cidr)) return null;
	// A connection saved by its address needs no approval, so only an exception stops it.
	return (
		effect.exceptionAdded || (pinned && !effect.stillCoveredBy.some(inside))
	);
}

function addException(cidr: Cidr, addedBy: string): void {
	const { changes } = db
		.insert(exceptionTable)
		.values({ cidr, addedBy, addedAt: new Date() })
		.onConflictDoNothing()
		.run();
	if (changes) auditAction("ui", "range.never-contact", "ok", cidr);
}

/** Never contact a range or one address, in the owner's own request, until they lift it. */
export function neverContact(
	value: string,
	proof: OwnerProof | undefined,
): RangeEffect {
	const addedBy = takeProof(proof, "ranges").userId;
	const effect = rangeEffect(value, "never-contact");
	if (!effect)
		throw new ScopeError(
			"Choose a private or Tailscale address, or a range such as 192.168.1.0/24.",
		);
	change(() => addException(effect.cidr, addedBy));
	return effect;
}

/** Remove an exception in the owner's own request. False when there is none. */
export function liftException(
	cidr: Cidr,
	proof: OwnerProof | undefined,
): boolean {
	takeProof(proof, "ranges");
	return change(() => {
		const { changes } = db
			.update(exceptionTable)
			.set({ liftedAt: new Date() })
			.where(
				and(eq(exceptionTable.cidr, cidr), isNull(exceptionTable.liftedAt)),
			)
			.run();
		if (changes) auditAction("ui", "range.lift-exception", "ok", cidr);
		return changes > 0;
	});
}

/**
 * Withdraw a range in the owner's own request. Scans, probes and pinned connections there stop
 * at their next contact or check; nothing recorded is deleted. Inside a wider approved range the
 * withdrawal would change nothing, so it also becomes an exception. Null when the range is not
 * approved.
 */
export function withdrawRange(
	cidr: Cidr,
	proof: OwnerProof | undefined,
): RangeEffect | null {
	const owner = takeProof(proof, "ranges").userId;
	const effect = rangeEffect(cidr, "withdraw");
	const done = change(() => {
		const { changes } = db
			.update(table)
			.set({ withdrawnAt: new Date() })
			.where(and(eq(table.cidr, cidr), isNull(table.withdrawnAt)))
			.run();
		if (!changes) return false;
		auditAction("ui", "range.withdraw", "ok", cidr);
		if (effect?.exceptionAdded) addException(effect.cidr, owner);
		return true;
	});
	return done ? effect : null;
}

export interface Refusal {
	/** Fixed text for the owner. */
	reason: string;
	/** An exception covers only its own addresses; a missing approval ends the whole scan. */
	exception: boolean;
	/** The owner approved this address once and took that back. */
	withdrawn: boolean;
}

/**
 * The check to make before each contact. It reads the lists once, and again after any change.
 * The container's own networks stay excluded, as they are in every scan. A change counts from the
 * next contact on: a request already under way, a connection's check or an approved change
 * included, still ends by itself.
 */
export function contactCheck(
	network: HostNetwork = hostNetwork(),
): (ip: string) => Refusal | null {
	const read = () => {
		const ranges = approvedRanges();
		const plan = planExclusions({ ranges, excluded: [] }, network);
		// Not validateScope: its size limit is for one scan, not for everything ever approved.
		const allowed: CheckedScope = {
			ranges: ranges.flatMap((r) => parseRange(r.cidr, r.kind) ?? []),
			excluded: plan.excluded.flatMap((cidr) => {
				const range = parseCidr(cidr);
				return range ? [{ ...range, kind: "lan" as const }] : [];
			}),
		};
		const exceptions = contactExceptions().flatMap((e) => {
			const range = anyRange(e.cidr);
			return range ? [{ range, reason: exceptionText(e) }] : [];
		});
		return { allowed, exceptions };
	};
	let seen = readVersion.get();
	let lists = read();
	return (ip) => {
		const version = readVersion.get();
		if (seen !== version) {
			seen = version;
			lists = read();
		}
		const exception = lists.exceptions.find((e) =>
			inScope(ip, { ranges: [e.range], excluded: [] }),
		);
		if (exception)
			return { reason: exception.reason, exception: true, withdrawn: false };
		if (inScope(ip, lists.allowed)) return null;
		const withdrawn = withdrawal(ip);
		return {
			reason:
				withdrawn ??
				"This address is not in the approved ranges. Approve its range first.",
			exception: false,
			withdrawn: withdrawn !== null,
		};
	};
}

/**
 * Whether names may not be looked up at all: the owner refused a configured DNS server, and no
 * configured one is left to ask. The hub's own resolver is no way round that, because at home it
 * usually forwards to the same device.
 */
export function lookupsRefused(
	resolvers: readonly string[],
	check: ReturnType<typeof contactCheck> = contactCheck(),
): boolean {
	const refusals = resolvers.map(check);
	return (
		refusals.every((r) => r !== null) &&
		refusals.some((r) => r?.exception || r?.withdrawn)
	);
}

function withdrawal(ip: string): string | null {
	const withdrawn = db
		.select()
		.from(table)
		.orderBy(desc(table.withdrawnAt), desc(table.id))
		.all()
		.find((row) => {
			const range = row.withdrawnAt && parseRange(row.cidr, row.kind);
			return range && inScope(ip, { ranges: [range], excluded: [] });
		});
	return withdrawn?.withdrawnAt
		? `You withdrew the range ${withdrawn.cidr} on ${withdrawn.withdrawnAt.toISOString().slice(0, 10)}, so scans and the connections a scan found stop there. Approve it again to continue.`
		: null;
}

/** Why Ancharr must not contact an address now, or null when it may. */
export function rangeRefusal(ip: string, network?: HostNetwork): string | null {
	return contactCheck(network)(ip)?.reason ?? null;
}

/** Whether the owner allows contact with this address now. */
export function addressApproved(ip: string): boolean {
	return rangeRefusal(ip) === null;
}

/**
 * Why a saved connection must not be used now, or null when it may. A pinned address must be
 * approved. One the owner saved by its address needs no approval, but an exception stops it too.
 * A device behind a proxy never needed approval of its own, so what stops there is only what the
 * owner took back or ruled out.
 */
export function connectionRefusal(
	origin: string,
	pinnedAddress?: string,
	/** The devices a proxy passes this connection on to, as far as they are known. */
	upstreams: readonly string[] = [],
): string | null {
	if (pinnedAddress) {
		const check = contactCheck();
		const refused = upstreams
			.map(check)
			.find((r) => r?.exception || r?.withdrawn);
		return (check(pinnedAddress) ?? refused)?.reason ?? null;
	}
	const { hostname } = new URL(origin);
	return isIpv4(hostname) ? exceptionOver(anyRange(hostname)) : null;
}

/** Refuse a scan unless each of its ranges lies inside one the owner approves now. */
export function requireApproved(ranges: readonly ScopeRange[]): void {
	const approved = approvedRanges().flatMap(
		(r) => parseRange(r.cidr, r.kind) ?? [],
	);
	for (const { cidr, kind } of ranges) {
		const range = parseRange(cidr, kind);
		if (!range || !approved.some((a) => holds(a, range)))
			throw new NotApproved(
				"A range in this scan is not approved, or its approval was withdrawn. Approve it first.",
			);
		refuseExcepted(range);
	}
}

import type { Driver } from "#/lib/adapters/providers";
import type { DiscoveryResult, ServiceId } from "#/lib/discovery/types";
import { thresholds } from "./types";

/**
 * What the curator remembers of each address: one small row per address however often it looks.
 * Pure: a look goes in, the new rows come out.
 */

/** What one look saw on one open port. */
export interface SeenPort {
	/** Null when this look could not tell, which says nothing about what was known before. */
	service: ServiceId | null;
	driver: Driver | null;
	name: string;
	confidence: number;
	scheme: "http" | "https";
	tlsKey: string | null;
	/** Its certificate does not name one machine, so other machines may have the same key. */
	shared?: boolean;
	/** The service showed something only it has, not just a title or a word. */
	proven?: boolean;
}

interface Seen {
	names: string[];
	ports: Map<number, SeenPort>;
	observations: string[];
}

export interface Look {
	at: Date;
	/** Every address it set out to check was checked to the end. */
	complete: boolean;
	/** Addresses checked to the end. Only there does silence, or a missing port, mean anything. */
	finished: ReadonlySet<string>;
	/** Ports tried on an address that answered. */
	tried: (ip: string) => ReadonlySet<number>;
	answered: ReadonlySet<string>;
	unanswered: ReadonlySet<string>;
	seen: ReadonlyMap<string, Seen>;
}

/** A different answer, held until another look agrees. */
interface Pending<T> {
	value: T;
	looks: number;
	since: string;
}

export interface PortSighting extends SeenPort {
	firstSeen: string;
	lastSeen: string;
	/** There before the first full scan of its range was done, so never reported as new. */
	baseline?: true;
	opens: number;
	misses: number;
	missedSince: string | null;
	/** When the certificate key was last seen here. */
	keySeen?: string;
	/** Since when it is seen here without a gap. Missing on rows from before this was kept. */
	keySince?: string;
	/** Another address showed the key at the same time, so it never identifies this device. */
	copied?: true;
	nextService?: Pending<Omit<SeenPort, "tlsKey">>;
	nextKey?: Pending<string>;
}

export interface Sighting {
	ip: string;
	firstSeen: string;
	lastSeen: string;
	/** See PortSighting. */
	baseline?: true;
	/** Finished looks that covered this address, and how many it answered. */
	looks: number;
	answers: number;
	misses: number;
	missedSince: string | null;
	/** Silence while Ancharr itself was cut off. It counts from its true start once that is over. */
	held?: { since: string; looks: number };
	/** Answers in a row, and since when. */
	streak: number;
	upSince: string;
	/** When it last answered again after it had been silent. */
	back?: string;
	/** Names from reverse DNS: network text. */
	names: string[];
	ports: Record<string, PortSighting>;
}

const maxNames = 5;

/**
 * Whether a certificate is made for one machine: it has a host name or an address, and no wildcard.
 * A factory certificate names only its maker, and every device of a series may have the same key.
 */
function namesOne(names: readonly string[]): boolean {
	return (
		!names.some((name) => name.includes("*")) &&
		names.some((name) => /^(?!localhost\b)[\w-]+(?:\.[\w-]+)+$/i.test(name))
	);
}

/** Turn a discovery result into a look. The time is the caller's, not the engine's. */
export function lookFrom(
	result: DiscoveryResult,
	checked: Pick<Look, "complete" | "finished" | "tried">,
	at: Date,
): Look {
	const seen = new Map<string, Seen>();
	const of = (ip: string) => {
		const entry: Seen = seen.get(ip) ?? {
			names: [],
			ports: new Map(),
			observations: [],
		};
		seen.set(ip, entry);
		return entry;
	};
	for (const { id, ip, port, kind, value } of result.observations) {
		// What a device or a name server says about an address is not a look at that address.
		if (kind === "forward-dns" || kind === "seed") continue;
		const entry = of(ip);
		entry.observations.push(id);
		if (kind === "reverse-dns" && entry.names.length < maxNames)
			entry.names.push(value.text.toLowerCase().replace(/\.$/, ""));
		if (kind === "port-open" && port !== null && !entry.ports.has(port))
			entry.ports.set(port, {
				service: null,
				driver: null,
				name: "Unknown service",
				confidence: 0,
				scheme: "http",
				tlsKey: null,
			});
	}
	const certificates = new Map<string, string[]>();
	for (const { ip, port, kind, value } of result.observations)
		if (kind === "tls-name") {
			const at = `${ip}:${port}`;
			certificates.set(at, [...(certificates.get(at) ?? []), value.text]);
		}
	for (const candidate of result.candidates) {
		// A name behind a proxy says what the name serves, not what the address is.
		if (candidate.hostHeader) continue;
		of(candidate.ip).ports.set(candidate.port, {
			service: candidate.service,
			driver: candidate.driver,
			name: candidate.name,
			confidence: candidate.confidence,
			scheme: candidate.scheme ?? "http",
			tlsKey: candidate.tlsKeySha256 ?? null,
			shared: !namesOne(
				certificates.get(`${candidate.ip}:${candidate.port}`) ?? [],
			),
			proven: candidate.specific === true,
		});
	}
	return {
		at,
		...checked,
		answered: new Set([...result.coverage.answered, ...seen.keys()]),
		unanswered: new Set(
			result.coverage.unanswered.filter((ip) => !seen.has(ip)),
		),
		seen,
	};
}

/**
 * Whether Ancharr itself looks cut off: the router and more than half of the devices that are
 * usually on went silent together. Strangers never count, because one of them could fake it.
 */
export function isBlind(
	known: ReadonlyMap<string, Sighting>,
	look: Look,
	/** Addresses of recorded devices that are usually on. */
	usual: ReadonlySet<string>,
	gateway: string | undefined,
): boolean {
	const checked = [...known.values()].filter(
		({ ip, misses }) =>
			// One that is reported silent already says nothing new.
			misses < thresholds.missedLooks &&
			(look.answered.has(ip) ||
				(look.unanswered.has(ip) && look.finished.has(ip))),
	);
	const steady = checked.filter(({ ip }) => usual.has(ip) && ip !== gateway);
	const silent = steady.filter(({ ip }) => look.unanswered.has(ip)).length;
	const router = checked.find(({ ip }) => ip === gateway);
	if (router)
		return (
			look.unanswered.has(router.ip) &&
			silent > 0 &&
			silent > steady.length * thresholds.blindShare
		);
	return steady.length >= thresholds.blindDevices && silent === steady.length;
}

function pending<T>(
	held: Pending<T> | undefined,
	value: T,
	same: boolean,
	at: string,
): Pending<T> {
	return held && same
		? { ...held, looks: held.looks + 1 }
		: { value, looks: 1, since: at };
}

function foldPort(
	before: PortSighting | undefined,
	seen: SeenPort,
	at: string,
	baseline: boolean,
	/** Since when the address answers without a gap. */
	upSince: string,
): PortSighting {
	if (!before)
		return {
			...seen,
			...(baseline && { baseline: true }),
			firstSeen: at,
			lastSeen: at,
			opens: 1,
			misses: 0,
			missedSince: null,
			...(seen.tlsKey && { keySeen: at, keySince: at }),
		};
	const { nextService, nextKey, ...rest } = before;
	const next: PortSighting = {
		...rest,
		lastSeen: at,
		opens: before.opens + 1,
		misses: 0,
		missedSince: null,
	};
	if (seen.service && before.service && seen.service !== before.service) {
		const { tlsKey: _key, shared: _shared, ...value } = seen;
		next.nextService = pending(
			nextService,
			value,
			nextService?.value.service === seen.service,
			at,
		);
	} else if (seen.service)
		Object.assign(next, {
			...seen,
			tlsKey: before.tlsKey,
			shared: before.shared,
		});
	// A look that could not tell neither confirms nor clears what is waiting.
	else if (nextService) next.nextService = nextService;
	if (seen.tlsKey && before.tlsKey && seen.tlsKey !== before.tlsKey)
		next.nextKey = pending(
			nextKey,
			seen.tlsKey,
			nextKey?.value === seen.tlsKey,
			at,
		);
	else if (seen.tlsKey)
		Object.assign(next, {
			tlsKey: seen.tlsKey,
			shared: seen.shared,
			keySeen: at,
			...((!before.tlsKey ||
				before.misses > 0 ||
				nextKey ||
				(before.keySeen ?? before.firstSeen) < upSince) && {
				keySince: at,
			}),
		});
	else if (nextKey) next.nextKey = nextKey;
	return next;
}

/** Since when an address shows a key, on any port and also while it waits to be believed. */
export function shownSince(
	row: Sighting,
	key: string,
	/** For rows from before the start was kept. */
	unknown = row.firstSeen,
): string | null {
	const times = Object.values(row.ports).flatMap((port) => [
		...(port.tlsKey === key ? [port.keySince ?? unknown] : []),
		...(port.nextKey?.value === key ? [port.nextKey.since] : []),
	]);
	return times.sort()[0] ?? null;
}

/**
 * Mark a key that two addresses showed at the same time, wherever it is. The mark goes with the key
 * and stays when one of them is forgotten or comes back later, so it is made at every look.
 */
function markCopies(
	known: ReadonlyMap<string, Sighting>,
	changed: readonly Sighting[],
): Sighting[] {
	const out = new Map(changed.map((row) => [row.ip, row]));
	const rows = [...new Map([...known, ...out]).values()];
	const spells = new Map<string, { from: string; to: string }[]>();
	const copied = new Set<string>();
	for (const row of rows) {
		const last = new Map<string, string>();
		const note = (key: string, at: string) =>
			last.set(key, [last.get(key) ?? "", at].sort()[1]);
		for (const port of Object.values(row.ports)) {
			if (port.tlsKey) note(port.tlsKey, port.keySeen ?? port.firstSeen);
			if (port.nextKey) note(port.nextKey.value, port.lastSeen);
			if (port.tlsKey && port.copied) copied.add(port.tlsKey);
		}
		for (const [key, to] of last) {
			// An old row does not tell of earlier gaps, and the mark is for good: only what is sure.
			const from = shownSince(row, key, row.upSince) ?? to;
			const others = spells.get(key) ?? [];
			// One time in common is no proof: a look takes a while, and a device can move meanwhile.
			if (others.some((other) => from < other.to && other.from < to))
				copied.add(key);
			spells.set(key, [...others, { from, to }]);
		}
	}
	const isNew = ({ tlsKey, copied: marked }: PortSighting) =>
		tlsKey !== null && copied.has(tlsKey) && !marked;
	for (const row of rows)
		if (Object.values(row.ports).some(isNew))
			out.set(row.ip, {
				...row,
				ports: Object.fromEntries(
					Object.entries(row.ports).map(([number, port]) => [
						number,
						isNew(port) ? { ...port, copied: true as const } : port,
					]),
				),
			});
	return [...out.values()];
}

/** The rows a look changes. With `blind`, answers count and silence does not. */
export function foldLook(
	known: ReadonlyMap<string, Sighting>,
	look: Look,
	blind = false,
	/** Whether an address lies in a range whose first full scan is done. */
	settled: (ip: string) => boolean = () => true,
): Sighting[] {
	const at = look.at.toISOString();
	const out: Sighting[] = [];
	for (const ip of look.answered) {
		const before = known.get(ip);
		const seen = look.seen.get(ip);
		const ports: Record<string, PortSighting> = {};
		for (const [port, held] of Object.entries(before?.ports ?? {})) {
			const missed =
				look.finished.has(ip) &&
				look.tried(ip).has(Number(port)) &&
				!seen?.ports.has(Number(port));
			ports[port] = missed
				? {
						...held,
						misses: held.misses + 1,
						missedSince: held.missedSince ?? at,
					}
				: held;
		}
		for (const [port, value] of seen?.ports ?? [])
			ports[port] = foldPort(
				before?.ports[port],
				value,
				at,
				!settled(ip),
				before?.streak ? before.upSince : at,
			);
		out.push({
			ip,
			firstSeen: before?.firstSeen ?? at,
			lastSeen: at,
			...((before ? before.baseline : !settled(ip)) && { baseline: true }),
			looks: (before?.looks ?? 0) + 1,
			answers: (before?.answers ?? 0) + 1,
			misses: 0,
			missedSince: null,
			...(before?.streak
				? { streak: before.streak + 1, upSince: before.upSince }
				: { streak: 1, upSince: at }),
			...(before && isSilent(before, look.at)
				? { back: at }
				: before?.back && { back: before.back }),
			names: seen?.names.length ? seen.names : (before?.names ?? []),
			ports,
		});
	}
	for (const ip of look.unanswered) {
		if (!look.finished.has(ip)) continue;
		const before = known.get(ip);
		// An address that never answered is not a device that went away.
		if (!before) continue;
		const { held, ...row } = before;
		if (blind) {
			out.push({
				...row,
				streak: 0,
				held: { since: held?.since ?? at, looks: (held?.looks ?? 0) + 1 },
			});
			continue;
		}
		const looks = 1 + (held?.looks ?? 0);
		out.push({
			...row,
			streak: 0,
			looks: before.looks + looks,
			misses: before.misses + looks,
			missedSince: before.missedSince ?? held?.since ?? at,
		});
	}
	return markCopies(known, out);
}

/** A clock that was wrong once leaves times in the future. They would break every comparison. */
export function withoutFuture(row: Sighting, now: Date): Sighting {
	const limit = now.toISOString();
	return JSON.parse(JSON.stringify(row), (key, value) =>
		/^(?:firstSeen|lastSeen|missedSince|upSince|back|keySeen|keySince|since)$/.test(
			key,
		) &&
		typeof value === "string" &&
		value > limit
			? limit
			: value,
	) as Sighting;
}

const since = (iso: string, now: Date) => now.getTime() - Date.parse(iso);

/** Silent long enough, over enough looks, to say so. */
export function isSilent(
	row: Pick<Sighting, "misses" | "missedSince">,
	now: Date,
): boolean {
	return (
		row.missedSince !== null &&
		row.misses >= thresholds.missedLooks &&
		since(row.missedSince, now) >= thresholds.missedForMs
	);
}

/** Seen often enough, over long enough, to believe it. */
export function isSettled(
	looks: number,
	firstSeen: string,
	now: Date,
): boolean {
	return (
		looks >= thresholds.seenLooks &&
		since(firstSeen, now) >= thresholds.seenForMs
	);
}

/** Devices that are normally on. Until there are enough looks, one that runs a service counts. */
export function isUsuallyOn(row: Sighting): boolean {
	const looks = row.looks - row.misses;
	return looks >= thresholds.usuallyOnLooks
		? row.answers / looks >= thresholds.usuallyOn
		: Object.values(row.ports).some((port) => port.service !== null);
}

/** Something a second look would settle: a first miss, a first sight or a different answer. */
export function needsAnotherLook(row: Sighting, now: Date): boolean {
	const unsure = (r: Pick<Sighting, "misses" | "missedSince">) =>
		r.misses > 0 && !isSilent(r, now);
	return (
		unsure(row) || (row.misses === 0 && Object.values(row.ports).some(unsure))
	);
}

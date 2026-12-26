import { sqlite } from "#/db";
import { covers } from "#/lib/ai/setup-agent/discovery.server";
import { inScope, parseCidr } from "#/lib/ai/setup-agent/scope";
import { latestRun } from "#/lib/ai/setup-agent/store.server";
import type { SetupPace } from "#/lib/ai/setup-agent/types";
import {
	type ApprovedRange,
	approvedRanges,
	contactExceptions,
} from "#/lib/discovery/approved-scope.server";
import { runDiscovery } from "#/lib/discovery/engine";
import {
	type HostNetwork,
	hostNetwork,
	planExclusions,
} from "#/lib/discovery/host.server";
import { intToIp } from "#/lib/discovery/scope";
import { guarded as contactGuard } from "#/lib/discovery/store.server";
import type { DiscoveryTransport } from "#/lib/discovery/transport";
import {
	type DiscoveryBudget,
	type DiscoveryResult,
	defaultBudget,
	discoveryPorts,
	livenessPorts,
	slowBudget,
} from "#/lib/discovery/types";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { readKnowledgeSnapshotFromDb } from "#/lib/kb/engine.server";
import { addressesOf } from "./drift";
import type { Sighting } from "./sightings";
import { guarded } from "./store.server";

/** Where the curator may look, and how fast. */
export interface Approval {
	ranges: string[];
	/** Whether Ancharr may contact this address: approved, and not one the owner told it to leave. */
	allows: (ip: string) => boolean;
	scope: ApprovedRange[];
	pace: SetupPace;
	/** The owner chose the pace after a gateway seemed to block a scan. */
	paceConfirmed: boolean;
	/** Changes whenever the owner's choice does. */
	signature: string;
}

/** The ranges the owner approves now, read each time and never kept, at the pace of their last setup. */
export function approval(): Approval | null {
	const scope = approvedRanges();
	if (!scope.length) return null;
	const run = latestRun();
	const ranges = scope.map(({ cidr }) => cidr);
	const pace = run?.pace ?? "normal";
	const never = contactExceptions().map(({ cidr }) => cidr);
	return {
		scope,
		ranges,
		allows: (ip) => inScope(ranges, ip) && !inScope(never, ip),
		pace,
		paceConfirmed: pace === "slow" || run?.paceConfirmed === true,
		signature: JSON.stringify([ranges, never, pace]),
	};
}

const maxTargets = 512;
const maxStrangers = 50;

export interface Target {
	ip: string;
	/** The ports recorded or seen on this very address, and no others. */
	ports: number[];
	/** Not recorded. A check is complete without it. */
	stranger?: true;
}

/**
 * What a device check looks at, the most important first: devices that should always be on, the
 * router, other recorded devices, and then some strangers that wait for a second look, others each
 * `turn`. `left` counts recorded addresses beyond the limit.
 */
export function knownTargets(
	{ inventory }: KnowledgeArchive,
	sightings: ReadonlyMap<string, Sighting>,
	allows: Approval["allows"],
	usual: ReadonlySet<string>,
	turn = 0,
): { targets: Target[]; left: number; recorded: number } {
	const services = inventory.services ?? [];
	const gateway = inventory.network?.gateway?.ip;
	const recorded = new Set(
		[
			...usual,
			...(gateway ? [gateway] : []),
			...(inventory.hosts ?? []).flatMap(addressesOf),
			...services.map(({ ip }) => ip),
		].filter(allows),
	);
	const strangers = [...sightings.values()]
		.filter(({ ip, baseline }) => !baseline && !recorded.has(ip) && allows(ip))
		.map(({ ip }) => ip)
		.sort();
	const from =
		strangers.length > maxStrangers
			? (turn * maxStrangers) % strangers.length
			: 0;
	const portsOf = (ip: string) => [
		...new Set([
			...services.filter((s) => s.ip === ip).map(({ port }) => port),
			...Object.keys(sightings.get(ip)?.ports ?? {}).map(Number),
		]),
	];
	const all: Target[] = [
		...[...recorded].slice(0, maxTargets).map((ip) => ({
			ip,
			ports: portsOf(ip),
		})),
		// What they are is for the full scan to find out.
		...[...strangers.slice(from), ...strangers.slice(0, from)]
			.slice(0, maxStrangers)
			.map((ip) => ({ ip, ports: portsOf(ip), stranger: true as const })),
	];
	return {
		targets: all,
		recorded: recorded.size,
		left: Math.max(0, recorded.size - maxTargets),
	};
}

/** The allowed ranges in pieces of at most a /24, so a large network is scanned over several passes. */
export function scanPieces(
	ranges: readonly string[],
	pace: SetupPace = "normal",
): string[] {
	// Small pieces at the slow pace, so that one that cannot be finished leaves a small gap.
	const pieceBits = pace === "slow" ? 26 : 24;
	const pieces = ranges.flatMap((cidr) => {
		const range = parseCidr(cidr);
		if (!range) return [];
		if (range.prefix >= pieceBits) return [range.cidr];
		return Array.from(
			{ length: 2 ** (pieceBits - range.prefix) },
			(_, n) =>
				`${intToIp(range.start + n * 2 ** (32 - pieceBits))}/${pieceBits}`,
		);
	});
	return [...new Set(pieces)];
}

interface LookOptions {
	runId: string;
	signal: AbortSignal;
	transport?: DiscoveryTransport;
	network?: HostNetwork;
	/** Only tests set this; the pace the owner chose decides otherwise. */
	budget?: Partial<DiscoveryBudget>;
	/** The look ends by then, in milliseconds. A later one goes on with what is left. */
	until?: number;
}

export interface Checked {
	result: DiscoveryResult;
	complete: boolean;
	/** Only the time of this look was over. What is finished counts, and the rest comes later. */
	cut: boolean;
	finished: ReadonlySet<string>;
	tried: (ip: string) => ReadonlySet<number>;
}

const withLiveness = (ports: readonly number[]) =>
	new Set<number>([...livenessPorts, ...ports]);

/** The discovery engine inside the approved ranges only. Every contact asks the owner's list again. */
async function engineFor(allowed: Approval, options: LookOptions) {
	const network = options.network ?? hostNetwork();
	// The approved ranges decide which of the hub's own container networks stay out.
	const { excluded } = planExclusions(
		{ ranges: allowed.scope, excluded: [] },
		network,
	);
	// Ends every run of this look at once: the range was withdrawn, or the contacts are used up.
	const over = new AbortController();
	let contacts = 0;
	const { primaryDns, secondaryDns } =
		readKnowledgeSnapshotFromDb().network ?? {};
	const resolvers = [primaryDns, secondaryDns].filter((ip) => !!ip) as string[];
	// The one guard every scan uses. An address the owner told Ancharr to leave is only skipped; a
	// range that is no longer approved ends the look.
	const inner = await contactGuard(
		options.transport,
		network,
		({ exception }) => {
			if (!exception) over.abort();
		},
		resolvers,
	);
	const count = () => {
		if (contacts >= budget.maxContacts) {
			over.abort();
			throw new Error("No contacts left");
		}
		contacts++;
	};
	const budget: DiscoveryBudget = {
		...(allowed.pace === "slow" ? slowBudget : defaultBudget),
		...options.budget,
	};
	if (options.until !== undefined)
		budget.maxDurationMs = Math.max(
			1,
			Math.min(budget.maxDurationMs, options.until - Date.now()),
		);
	const signal = AbortSignal.any([options.signal, over.signal]);
	const run = (
		ranges: readonly string[],
		ports: readonly number[],
		more: Partial<DiscoveryBudget> & {
			gateway?: string;
			/** Addresses to leave out, because they are known to answer. */
			skip?: readonly string[];
		} = {},
	) => {
		const { gateway, skip, ...limits } = more;
		return runDiscovery({
			scope: {
				excluded,
				ranges: ranges.flatMap((cidr) => {
					const parent = allowed.scope.find((r) => covers(r.cidr, cidr));
					return parent
						? [{ cidr, kind: parent.kind, confirmedAt: parent.confirmedAt }]
						: [];
				}),
			},
			seeds: [],
			...(resolvers.length && { resolvers }),
			ports,
			runId: options.runId,
			signal,
			budget: { ...budget, ...limits },
			transport: {
				connect: async (...args) => {
					count();
					return inner.connect(...args);
				},
				http: async (probe) => {
					count();
					return inner.http(probe);
				},
				reverseDns: async (...args) => {
					count();
					return inner.reverseDns(...args);
				},
				// A name in a certificate or a redirect is not looked up and never asked. A proxy would
				// pass that on to a device the owner may have ruled out, and nothing here uses the answer.
				resolve: async () => [],
			},
			...(skip && { finishedHosts: skip }),
			...(gateway && inScope(ranges, gateway) && { gateway }),
			...(allowed.paceConfirmed && { paceConfirmed: true }),
		});
	};
	/** One connection. Any answer counts, a refusal too. */
	const knock = async (ip: string, port: number): Promise<boolean> => {
		count();
		return (
			(await inner.connect(ip, port, budget.timeoutMs, signal)) !== "timeout"
		);
	};
	/** The status of "/" at a name. The guard asks the owner's list for the proxy and all behind it. */
	const status = async (app: AppQuestion, until: AbortSignal) => {
		count();
		const reply = await inner.http({
			scheme: app.scheme,
			ip: app.ip,
			port: app.port,
			path: "/",
			hostHeader: app.name,
			...(app.scheme === "https" && { sni: app.name }),
			upstreams: app.upstreams,
			timeoutMs: budget.timeoutMs,
			maxBytes: 1024,
			signal: AbortSignal.any([signal, until]),
		});
		return reply.status;
	};
	return { run, knock, status, budget, signal, spent: () => contacts };
}

/** A timer may fire a moment before its time. */
const isOver = ({ until }: LookOptions) =>
	until !== undefined && Date.now() >= until - 100;

/** Scan one piece of the approved ranges, without the addresses an earlier look finished. */
export async function scanPiece(
	allowed: Approval,
	piece: string,
	gateway: string | undefined,
	finished: readonly string[],
	options: LookOptions,
): Promise<Checked> {
	const { run } = await engineFor(allowed, options);
	const result = await run([piece], discoveryPorts, {
		gateway,
		// The router is asked each time: its silence is how a blocked scan is noticed.
		skip: finished.filter((ip) => ip !== gateway),
	});
	const complete = result.run.status === "completed";
	const cut = result.run.status === "budget-exhausted" && isOver(options);
	const tried = withLiveness(discoveryPorts);
	return {
		result,
		complete,
		cut,
		// Used up contacts or a router that blocks look like silence, so such a scan proves none.
		finished: new Set(
			complete || cut
				? [...result.coverage.answered, ...result.coverage.unanswered]
				: [],
		),
		tried: () => tried,
	};
}

/**
 * Ask each address for a sign of life with a single connection. Addresses that could not be asked
 * to the end are missing from the answer: nothing is known about them.
 */
export async function knockAt(
	allowed: Approval,
	doors: readonly { ip: string; port: number }[],
	options: LookOptions,
): Promise<ReadonlyMap<string, boolean>> {
	const { knock, budget, signal } = await engineFor(allowed, options);
	const answers = new Map<string, boolean>();
	const queue = [...doors];
	async function worker(): Promise<void> {
		for (let next = queue.shift(); next; next = queue.shift()) {
			if (signal.aborted) return;
			const answered = await knock(next.ip, next.port).catch(() => false);
			if (!signal.aborted) answers.set(next.ip, answered);
		}
	}
	await Promise.all(Array.from({ length: budget.concurrency }, worker));
	return answers;
}

/** One app behind a proxy, asked by its name. */
export interface AppQuestion {
	/** The recorded service. */
	id: string;
	/** Where its proxy answers. */
	ip: string;
	port: number;
	name: string;
	scheme: "http" | "https";
	/** Every device the proxy may pass the name on to. */
	upstreams: string[];
}

/** How many of them one look asks. */
export const maxApps = 64;

/** The HTTP status each name answers with. One that could not be asked, or gave none, is missing. */
export async function askApps(
	allowed: Approval,
	apps: readonly AppQuestion[],
	options: LookOptions,
): Promise<ReadonlyMap<string, number>> {
	const { status, signal } = await engineFor(allowed, options);
	const answers = new Map<string, number>();
	const queue = apps.slice(0, maxApps);
	// A proxy waits for an app that is down, so this has an end of its own.
	const until = AbortSignal.timeout(
		Math.max(1, Math.min(20_000, (options.until ?? Infinity) - Date.now())),
	);
	async function worker(): Promise<void> {
		for (let next = queue.shift(); next; next = queue.shift()) {
			if (signal.aborted || until.aborted) return;
			const { id } = next;
			await status(next, until).then(
				(code) => {
					if (code >= 100) answers.set(id, code);
				},
				() => undefined,
			);
		}
	}
	await Promise.all(Array.from({ length: 4 }, worker));
	return answers;
}

/** Which addresses of a piece answer that did not before, on the liveness ports alone. */
export async function sweepPiece(
	allowed: Approval,
	piece: string,
	alive: readonly string[],
	options: LookOptions,
): Promise<{
	complete: boolean;
	cut: boolean;
	swept: string[];
	found: string[];
}> {
	const { run } = await engineFor(allowed, options);
	const { run: ended, coverage } = await run([piece], [], { skip: alive });
	const before = new Set(alive);
	return {
		complete: ended.status === "completed",
		cut: ended.status === "budget-exhausted" && isOver(options),
		swept: [...coverage.answered, ...coverage.unanswered],
		found: coverage.answered.filter((ip) => !before.has(ip)),
	};
}

/**
 * Check known addresses one by one, each on its own ports, in the order given. Each is a small run
 * of its own, so when time or contacts end, it is known exactly which addresses were checked.
 */
export async function checkTargets(
	allowed: Approval,
	targets: readonly Target[],
	options: LookOptions,
): Promise<Checked> {
	const { run, budget, signal, spent } = await engineFor(allowed, options);
	const end = Date.now() + budget.maxDurationMs;
	const finished = new Set<string>();
	const parts: DiscoveryResult[] = [];
	async function worker(queue: Target[]): Promise<void> {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const left = end - Date.now();
			const contacts = budget.maxContacts - spent();
			if (signal.aborted || left <= 0 || contacts <= 0) return;
			const part = await run([`${next.ip}/32`], next.ports, {
				maxDurationMs: left,
				maxContacts: contacts,
				concurrency: 2,
			});
			parts.push(part);
			if (part.run.status === "completed") finished.add(next.ip);
		}
	}
	// Strangers get what time and contacts the recorded devices leave.
	for (const strange of [false, true]) {
		const queue = targets.filter(
			({ stranger }) => (stranger ?? false) === strange,
		);
		await Promise.all(
			Array.from(
				{ length: Math.max(1, Math.floor(budget.concurrency / 2)) },
				() => worker(queue),
			),
		);
	}
	const ports = new Map(targets.map((t) => [t.ip, withLiveness(t.ports)]));
	const complete = targets.every(
		({ ip, stranger }) => stranger || finished.has(ip),
	);
	const at = new Date().toISOString();
	return {
		complete,
		cut: !complete && isOver(options),
		finished,
		tried: (ip) => ports.get(ip) ?? new Set(),
		result: {
			run: {
				id: options.runId,
				scope: { ranges: allowed.scope, excluded: [] },
				status: complete ? "completed" : "budget-exhausted",
				budget,
				startedAt: parts[0]?.run.startedAt ?? at,
				finishedAt: at,
			},
			observations: parts.flatMap(({ observations }) => observations),
			candidates: parts.flatMap(({ candidates }) => candidates),
			leads: [],
			coverage: {
				total: targets.length,
				answered: parts.flatMap(({ coverage }) => coverage.answered),
				unanswered: parts.flatMap(({ coverage }) => coverage.unanswered),
			},
		},
	};
}

/**
 * Keep the observations a record cites, so its evidence can be opened later. Everything else a
 * repeated look saw is dropped: it only said that nothing changed.
 */
export function keepObservations(
	{ run, observations }: DiscoveryResult,
	ids: ReadonlySet<string>,
): void {
	const cited = observations.filter(({ id }) => ids.has(id));
	if (!cited.length) return;
	guarded(() => {
		sqlite
			.prepare(
				"INSERT OR IGNORE INTO discovery_runs (id, scope_json, budget_json, status, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(
				run.id,
				JSON.stringify(run.scope),
				JSON.stringify(run.budget),
				run.status,
				run.startedAt ?? null,
				run.finishedAt ?? null,
			);
		const save = sqlite.prepare(
			"INSERT OR IGNORE INTO discovery_observations (id, run_id, ip, port, source, kind, value, truncated, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		for (const o of cited)
			save.run(
				o.id,
				run.id,
				o.ip,
				o.port,
				o.source,
				o.kind,
				o.value.text,
				Number(o.value.truncated),
				o.at,
			);
	});
}

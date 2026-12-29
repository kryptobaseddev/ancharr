import { sqlite } from "#/db";
import { driverLabels } from "#/lib/adapters/providers";
import { listPublicProviders } from "#/lib/adapters/registry.server";
import { inScope } from "#/lib/ai/setup-agent/scope";
import { runWithoutSignedInUser } from "#/lib/audit-context.server";
import type { HostNetwork } from "#/lib/discovery/host.server";
import type { DiscoveryTransport } from "#/lib/discovery/transport";
import { type DiscoveryBudget, discoveryPorts } from "#/lib/discovery/types";
import { AGENT_CHANGE_ACTION } from "#/lib/kb/akb/agent-lane.server";
import { KnowledgeUnavailable } from "#/lib/kb/akb/store-status.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	ensureKnowledgeBaseLoaded,
	exportKnowledgeBase,
	readKnowledgeSnapshotFromDb,
} from "#/lib/kb/engine.server";
import {
	PUSH_NEWS,
	type PushDetail,
	type PushEvent,
	type PushNews,
} from "#/lib/push";
import { broadcastPushEvent } from "#/lib/push.server";
import { defaultRoutineOptions, type Finding } from "#/lib/routines/catalog";
import {
	dueRoutines,
	enabledIds,
	listFindings,
	listRoutines,
	namedByAssistant,
	type RunTrigger,
	scheduleRoutine,
	settleFindings,
} from "#/lib/routines/engine.server";
import { askableApps, proxyAnswers, readApps, saveApps } from "./apps.server";
import {
	addressesOf,
	type Drift,
	isEmptied,
	isWatched,
	movedTo,
} from "./drift";
import {
	configuredExplain,
	type Explain,
	explainChanges,
} from "./explain.server";
import {
	type Approval,
	approval,
	askApps,
	type Checked,
	checkTargets,
	knockAt,
	knownTargets,
	maxApps,
	scanPiece,
	scanPieces,
	sweepPiece,
} from "./look.server";
import { ownedRecords, plainNames, spoken, whereMoved } from "./naming.server";
import {
	askOwner,
	currentMacs,
	macsOf,
	type Pass,
	publish,
	reconcile,
	settleIntents,
	step,
	withdrawGone,
} from "./record.server";
import { nightSlot, quietSlot } from "./schedule";
import {
	foldLook,
	isBlind,
	isSilent,
	lookFrom,
	needsAnotherLook,
	type Sighting,
} from "./sightings";
import {
	addEvent,
	afterPass,
	asCurator,
	attemptsSince,
	CURATOR_PROPOSAL,
	type CuratorRun,
	CuratorStopped,
	checkSettings,
	claimNotices,
	claimRun,
	dayOf,
	eventsOf,
	eventsSince,
	finishRun,
	forgetSightings,
	isDeclined,
	lastLookAt,
	looksSince,
	markLooked,
	openSearch,
	pruneCurator,
	readSightings,
	readState,
	readWatch,
	renewLease,
	requestSearch,
	type Search,
	saveSearch,
	saveSightings,
	searchSince,
	setupWrites,
	syncQuestions,
	wantsNewDevices,
	wasTold,
	writeState,
} from "./store.server";
import { type Assess, assessTopology } from "./topology.server";
import {
	type CuratorJob,
	curatorJobs,
	isCuratorJob,
	isWatch,
	type PassJob,
	type QuietJob,
	routineOf,
	type Stalled,
	thresholds,
} from "./types";
import { findDuplicates, overviewFact, overviewSlug } from "./upkeep";
import {
	type BackupHistory,
	connectedHosts,
	findProblems,
	type OutageHistory,
	originOf,
	type Problem,
	type StorageHistory,
	trackBackupDates,
	trackBackups,
	trackConclusions,
	trackOutages,
	trackStorage,
	type WorkflowInput,
} from "./workflows";

/** Everything a pass touches outside the database, so tests never reach a network or a model. */
export interface CuratorDeps {
	transport?: DiscoveryTransport;
	network?: HostNetwork;
	budget?: Partial<DiscoveryBudget>;
	/** Only tests set this: how long one pass looks at the network. */
	lookMs?: number;
	/** Only tests set this: how long a pass has when the heartbeat is due already. */
	leastMs?: number;
	assess?: Assess;
	/** null: no model. Left out: the owner's checked model. */
	explain?: Explain | null;
	push?: (event: PushEvent, detail?: PushDetail) => Promise<unknown>;
	/** For the random part of the scan's time. */
	random?: () => number;
}

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
/** Pieces of a full scan in one pass. The rest follows in later passes. */
const piecesPerPass = 4;
const continueMs = 15 * minute;
/** How soon an open outage is looked at again. */
const outageMs = 15 * minute;

let deps: CuratorDeps = {};
/** For tests. Production uses the real network, model and push service. */
export function configureCurator(next: CuratorDeps): void {
	deps = next;
}

// Shared by both loaded copies of this module, so a shutdown also stops what "Run now" started.
const activeKey = Symbol.for("ancharr.curatorPasses");
type Active = Set<{ stop: AbortController; work: Promise<void> }>;
const shared = globalThis as { [activeKey]?: Active };
shared[activeKey] ??= new Set();
const active = shared[activeKey];

const untilSlot = (slot: typeof nightSlot, now: Date) =>
	slot(now, (deps.random ?? Math.random)()).getTime() - now.getTime();

/** The daily scan runs at night. A cadence the owner chose otherwise is kept. */
function scheduleNext(job: CuratorJob, now: Date): void {
	const daily =
		job === "network-scan" &&
		listRoutines().find(({ id }) => id === job)?.intervalMinutes === 1440;
	scheduleRoutine(job, now, daily ? untilSlot(nightSlot, now) : undefined);
}

/** The first scan, or one the hub was off for, waits for a quiet moment instead of running at boot. */
function missedScan(now: Date): boolean {
	const at = listRoutines().find(({ id }) => id === "network-scan")?.nextAt;
	if (at && now.getTime() - Date.parse(at) <= thresholds.missedScanMs)
		return false;
	scheduleRoutine("network-scan", now, untilSlot(quietSlot, now));
	return true;
}

/**
 * Start one job unless it is not due, setup is active or another pass holds the lease. The job
 * then stays due. The pass runs on its own: a long scan never delays the other routines.
 */
export function startCurator(
	job: PassJob,
	trigger: RunTrigger,
	now = new Date(),
): Promise<void> | null {
	const run = claimRun(job, trigger, now, () => {
		// A paused setup blocks nothing, and one at work never the watch over recorded devices.
		if (setupWrites() && !isWatch(job)) return false;
		if (!isCuratorJob(job)) {
			if (trigger === "scheduled" && !isQuietDue(job, now)) return false;
			if (job === "heartbeat") nextAt("beat", now, thresholds.beatMs);
			if (job === "watch-new") nextAt("watch-new", now, thresholds.watchNewMs);
			return true;
		}
		if (trigger === "scheduled") {
			if (!dueRoutines(now).includes(job)) return false;
			if (job === "network-scan" && missedScan(now)) return false;
		}
		scheduleNext(job, now);
		return true;
	});
	if (!run) return null;
	const stop = new AbortController();
	const work = runWithoutSignedInUser(() =>
		asCurator(run.id, () => drive(run, trigger, stop)),
	).catch(() => {
		// The database itself is the problem. The lease runs out and the job is due again.
		console.error("[ancharr] A curator pass could not be closed");
	});
	const entry = { stop, work };
	active.add(entry);
	return work.finally(() => active.delete(entry));
}

function nextAt(key: string, now: Date, ms: number): void {
	writeState(`next:${key}`, now.getTime() + ms);
}

/** The heartbeat comes this soon, or sooner if it was due before. No pass puts it off. */
function beatWithin(now: Date, ms: number): void {
	const due = readState("next:beat", 0);
	if (due > now.getTime() + ms) nextAt("beat", now, ms);
}

/** How long until the next heartbeat. Endless where none is sent. */
function untilBeat(now: Date): number {
	if (!approval() || !enabledIds().has("device-check")) return Infinity;
	return isPast("beat", now, thresholds.beatMs)
		? 0
		: readState("next:beat", 0) - now.getTime();
}
function isPast(key: string, now: Date, every: number): boolean {
	const wait = readState(`next:${key}`, 0) - now.getTime();
	// Further ahead than it is ever set: the clock was wrong.
	return wait <= 0 || wait > every;
}

function isQuietDue(job: QuietJob, now: Date): boolean {
	const allowed = approval();
	if (!allowed || !enabledIds().has(routineOf(job))) return false;
	if (job === "heartbeat") return isPast("beat", now, thresholds.beatMs);
	if (readState("blind", null)) return false;
	if (job === "search") return openSearch() !== null;
	const baseline = readState<string[]>("baseline", []);
	return (
		wantsNewDevices() &&
		// Before the first full scan everything would look new.
		allowed.ranges.every((cidr) => baseline.includes(cidr)) &&
		isPast("watch-new", now, thresholds.watchNewMs)
	);
}

/** Start the most urgent small job that is due. The lease leaves room for one at a time. */
export function startQuietJob(now: Date): void {
	for (const job of ["heartbeat", "search", "watch-new"] as const)
		if (isQuietDue(job, now) && startCurator(job, "scheduled", now)) return;
}

/** Stop every pass of this process, whichever copy started it, and wait for it. Its job runs again at the next start. */
export async function stopCurator(): Promise<void> {
	const running = [...active];
	for (const { stop } of running) stop.abort();
	await Promise.allSettled(running.map(({ work }) => work));
}

async function drive(
	run: CuratorRun,
	trigger: RunTrigger,
	stop: AbortController,
): Promise<void> {
	const { id, job, startedAt: now } = run;
	const allowed = approval();
	const until =
		job === "heartbeat"
			? Infinity
			: Date.now() +
				Math.max(deps.leastMs ?? thresholds.leastMs, untilBeat(now));
	const longest = Math.min(
		until + thresholds.graceMs,
		Date.now() + thresholds.longestBeatMs,
	);
	const proceed = () => {
		if (
			stop.signal.aborted ||
			Date.now() > longest ||
			(setupWrites() && !isWatch(job)) ||
			(approval()?.signature ?? null) !== (allowed?.signature ?? null) ||
			!enabledIds().has(routineOf(job)) ||
			!renewLease(id)
		)
			throw new CuratorStopped();
	};
	// Setup starting, a changed range or a lost lease ends a scan within a second.
	const watch = setInterval(() => {
		try {
			proceed();
		} catch {
			stop.abort();
		}
	}, 1000);
	watch.unref?.();
	const pass: Pass = {
		runId: id,
		now,
		allowed,
		signal: stop.signal,
		proceed,
		until,
		isDue: () => Date.now() >= until,
		...(job === "heartbeat" && { light: true as const }),
		results: [],
	};
	try {
		await perform(pass, job, trigger);
		finishRun(id, "done", now);
	} catch (error) {
		if (
			job === "device-check" &&
			!(error instanceof CuratorStopped) &&
			!stop.signal.aborted
		)
			await sayUnfinished(pass, trigger).catch(() => undefined);
		// A sign of life that was not asked for is due at the next tick, not in ten minutes.
		if (job === "heartbeat") afterPass(() => nextAt("beat", now, 0));
		finishRun(id, "stopped", now);
		// It did not finish, so it is due again. Another holder's schedule is left alone.
		if (isCuratorJob(job) && enabledIds().has(job))
			scheduleRoutine(job, now, continueMs, true);
		if (error instanceof CuratorStopped || stop.signal.aborted) return;
		if (error instanceof KnowledgeUnavailable) return;
		// The name only: a message can carry network text.
		console.error(
			"[ancharr] A curator pass stopped:",
			error instanceof Error ? error.name : "unknown",
		);
	} finally {
		clearInterval(watch);
	}
}

interface Unfinished {
	looks: number;
	since: string;
	stalled?: Stalled;
}

/** One more check that did not finish. Unknown since the last one that did. */
function countUnfinished(now: Date): Unfinished {
	const before = readState<Unfinished | null>("unfinished", null);
	const next = {
		looks: (before?.looks ?? 0) + 1,
		since: before?.since ?? (lastLookAt() ?? now).toISOString(),
	};
	writeState("unfinished", next);
	return next;
}

/** A check that failed outright cannot report, so this says at least that nothing is known. */
async function sayUnfinished(pass: Pass, trigger: RunTrigger): Promise<void> {
	const unfinished = countUnfinished(pass.now);
	if (
		unfinished.looks >= thresholds.unfinishedLooks &&
		enabledIds().has("device-check")
	)
		await tellUnfinished(pass, unfinished, trigger);
}

async function tellUnfinished(
	at: Pick<Pass, "runId" | "now">,
	unfinished: Unfinished,
	trigger: RunTrigger,
): Promise<void> {
	const { now } = at;
	const [problem] = findProblems({
		now,
		archive: { version: 1, inventory: {}, facts: [] },
		providers: [],
		drift: [],
		lastLook: lastLookAt(),
		cutOff: null,
		searchNote: () => "",
		unfinished,
		moreNew: 0,
		conclusions: [],
		forecasts: [],
		stoppedBackups: [],
		lateBackups: [],
		neverSeen: [],
		leftBehind: [],
		recent: [],
	});
	const open = listFindings({ status: "open" }).filter(
		({ routine, fingerprint }) =>
			routine === "device-check" && fingerprint !== problem.finding.fingerprint,
	);
	settleFindings(
		[{ routine: "device-check", findings: [...open, problem.finding] }],
		trigger,
		now,
	);
	const incidents = readState<Incidents>("incidents", {});
	if (!incidents[problem.finding.fingerprint]) {
		note(at, problem.finding.fingerprint, `${problem.finding.title}.`);
		const [[key, incident]] = Object.entries(incidentsOf([problem]));
		writeState("incidents", {
			...incidents,
			[key]: { ...incident, began: now.getTime() },
		});
	}
	if (claimNotices([problem.finding.fingerprint], now, incidentStart()).length)
		await send("service-status", {
			news: "unfinished",
			problem: problem.finding.fingerprint,
			at: now,
		});
}

/**
 * What of the watch has not finished for too long, and since when. Heartbeat and device check are
 * judged apart, so neither hides that the other stands still. `done` is what finishes right now.
 */
function overdue(
	now: Date,
	done: { watched?: true; checked?: true } = {},
): { stalled: Stalled; since: number } | null {
	const { up } = readState("up", { up: 0 });
	// Nobody counts the time, for instance outside a production server.
	if (!up) return null;
	const last = (key: string, just?: true) => {
		const at = just ? now.getTime() : readState(key, 0);
		return Math.max(up, at <= now.getTime() ? at : 0);
	};
	const beat = last("beat-done", done.watched);
	const check = last("check-done", done.checked);
	const late = (at: number, limit: number) => now.getTime() - at >= limit;
	const latest = Math.max(beat, check);
	if (late(latest, thresholds.stalledMs))
		return { stalled: "all", since: latest };
	if (late(beat, thresholds.stalledMs))
		return { stalled: "heartbeat", since: beat };
	const interval = checkSettings().intervalMinutes * minute;
	return late(check, Math.max(thresholds.stalledMs, 2 * interval))
		? { stalled: "check", since: check }
		: null;
}

/**
 * The watch over the watch. The scheduler calls it every minute on a timer of its own, so it also
 * notices when passes hang, knowledge is closed or another pass never lets go. It counts only time
 * in which Ancharr was up and supposed to look.
 */
export async function sayStalled(now: Date): Promise<void> {
	const { enabled, intervalMinutes: every } = checkSettings();
	const due = enabled && approval() !== null;
	const before = readState("up", { up: 0, last: 0, every });
	const gap = now.getTime() - before.last;
	const goesOn = due && gap >= 0 && gap < 5 * minute && before.every === every;
	writeState("up", {
		up: goesOn ? before.up : now.getTime(),
		last: now.getTime(),
		every,
	});
	const late = due ? overdue(now) : null;
	if (!late) return;
	const known = readState<Unfinished | null>("unfinished", null)?.stalled;
	const unfinished: Unfinished = {
		looks: thresholds.unfinishedLooks,
		since: new Date(late.since).toISOString(),
		stalled: late.stalled,
	};
	writeState("unfinished", unfinished);
	// Whatever it was, look as soon as it is over. A check cannot make up for the heartbeat.
	if (!known || late.stalled !== "heartbeat")
		scheduleRoutine("device-check", now, 0, true);
	await tellUnfinished(
		{ runId: "curator-watchdog", now },
		unfinished,
		"scheduled",
	);
}

async function perform(
	pass: Pass,
	job: PassJob,
	trigger: RunTrigger,
): Promise<void> {
	const { now } = pass;
	await ensureKnowledgeBaseLoaded();
	if (!pass.light) {
		await settleIntents();
		syncQuestions(now);
	}
	// An upkeep that gave way goes on with its own work.
	if (job === "knowledge-upkeep" && readState<string[]>("upkeep", []).length)
		pass.light = true;
	let again: number | null = null;
	// Without permission to look, nothing is known about being cut off either.
	if (!pass.allowed) {
		writeState("blind", null);
		writeState("unfinished", null);
	}
	// A clock that was wrong once must not break the comparisons.
	const stored = readSightings();
	saveSightings(
		[...readSightings(now).values()].filter(
			(row) => JSON.stringify(row) !== JSON.stringify(stored.get(row.ip)),
		),
	);
	// Everyone answered, as nearly always: nothing to compare, to write or to say.
	if (job === "heartbeat" && !(await beat(pass))) {
		if (!pass.watched) return;
		writeState("beat-done", now.getTime());
		// The device check closes the report that the watch stands still.
		if (
			readState<Unfinished | null>("unfinished", null)?.stalled &&
			!overdue(now)
		)
			scheduleRoutine("device-check", now, 0, true);
		return;
	}
	if (job === "search" || job === "watch-new") await sweep(pass, job);
	if (pass.allowed && job === "device-check") await checkDevices(pass);
	if (pass.allowed && job === "network-scan") again = await scanNetwork(pass);
	const left = await reconcile(pass);
	if (job === "knowledge-upkeep")
		await step(async () => {
			if (!(await upkeep(pass)))
				scheduleRoutine("knowledge-upkeep", now, minute, true);
		});
	pass.proceed();
	await report(
		pass,
		left.filter((d) => !isSearching(d, now)),
		trigger,
	);
	// A check is finished once it is reported. One that fails on the way counts as unfinished.
	if (pass.watched) writeState("beat-done", now.getTime());
	// A long check that got further is at work, too.
	if (pass.checked || pass.further) writeState("check-done", now.getTime());
	if (pass.checked) {
		markLooked(pass.runId, now);
		if (!overdue(now)) writeState("unfinished", null);
	}
	if (again !== null) scheduleRoutine("network-scan", now, again);
	await planNextLook(pass, left);
	// What it saw and could not write is seen again by the next check.
	if (pass.cutShort)
		scheduleRoutine("device-check", now, thresholds.recheckMs, true);
	if (!pass.isDue())
		await explainChanges(
			eventsOf(pass.runId),
			deps.explain === undefined ? await configuredExplain() : deps.explain,
			AbortSignal.any([
				pass.signal,
				AbortSignal.timeout(Math.min(minute, pass.until - Date.now())),
			]),
		);
	pruneCurator(now);
}

/**
 * Too early to call a device silent. A search may still find it elsewhere, for ten minutes at the
 * most. One that proves to be at another address is on, and only moving.
 */
function isSearching(d: Drift, now: Date): boolean {
	if (d.kind !== "silent" && !(d.kind === "service-down" && d.allGone))
		return false;
	const silentFor = now.getTime() - Date.parse(d.since);
	return (
		(d.kind === "silent" &&
			d.maybeMoved === "sure" &&
			silentFor < thresholds.movingMs) ||
		(silentFor < thresholds.missedForMs + thresholds.searchDelayMs &&
			// Beside a setup run no search goes on, so the alarm does not wait for one.
			searchSince(d.since) === "running" &&
			!setupWrites())
	);
}

const searchNotes = {
	none: "",
	running: " Ancharr is still looking for it at other addresses.",
	incomplete:
		" Ancharr looked for it at other addresses, but could not finish the search.",
	done: " It was not found at another address.",
};

interface Blind {
	since: string;
	looks: number;
	/** The devices and the router whose answer ends it. */
	ips: string[];
	router: boolean;
}

/** Addresses of recorded devices whose silence would be reported. */
function usualAddresses(
	archive: KnowledgeArchive,
	sightings: ReadonlyMap<string, Sighting>,
): Set<string> {
	const input = {
		archive,
		watch: readWatch(),
		connected: connectedHosts(archive, listPublicProviders()),
	};
	return new Set(
		(archive.inventory.hosts ?? [])
			.filter((host) => isWatched(host, sightings.get(host.ip), input))
			.map(({ ip }) => ip),
	);
}

/** The light look: recorded devices on their own ports, and addresses that wait for a second look. */
async function checkDevices(pass: Pass): Promise<void> {
	const { allowed, now } = pass;
	if (!allowed) {
		saveApps([], new Map(), now);
		return;
	}
	const known = readSightings();
	const archive = await exportKnowledgeBase();
	const usual = usualAddresses(archive, known);
	const gateway = archive.inventory.network?.gateway?.ip;
	const turn = readState("turn", 0);
	const { targets: all, left } = knownTargets(
		archive,
		known,
		allowed.allows,
		usual,
		turn,
	);
	// While a setup run looks at the network itself, only recorded devices are contacted.
	const beside = setupWrites();
	// A check that takes longer than one look goes on where the last one ended.
	const round = readState("check", { signature: "", finished: [] as string[] });
	const earlier = round.signature === allowed.signature ? round.finished : [];
	const targets = all.filter(
		({ ip, stranger }) => !(stranger && beside) && !earlier.includes(ip),
	);
	writeState("turn", turn + 1);
	if (!targets.length) {
		writeState("check", { signature: "", finished: [] });
		pass.checked = true;
		return;
	}
	pass.proceed();
	const { until, whole } = lookEnd(pass);
	const checked = await checkTargets(allowed, targets, {
		runId: crypto.randomUUID(),
		signal: pass.signal,
		...deps,
		until,
	});
	pass.proceed();
	const complete = checked.complete && left === 0;
	settle(pass, { known, usual, gateway, checked, complete });
	const goesOn = checked.cut && (checked.finished.size > 0 || !whole);
	if (!goesOn)
		await checkApps(pass, archive, [...earlier, ...checked.finished], turn);
	writeState(
		"check",
		goesOn
			? {
					signature: allowed.signature,
					finished: [...earlier, ...checked.finished],
				}
			: { signature: "", finished: [] },
	);
	if (goesOn) {
		if (checked.finished.size) pass.further = true;
		scheduleRoutine("device-check", now, minute, true);
	} else if (complete) pass.checked = true;
	else countUnfinished(now);
}

/**
 * Ask the apps behind the proxies this check finished, where Ancharr may and the proxy answers. The
 * heartbeat never waits for them.
 */
async function checkApps(
	pass: Pass,
	archive: KnowledgeArchive,
	finished: readonly string[],
	turn: number,
): Promise<void> {
	const { allowed, now } = pass;
	if (!allowed || readState("blind", null) || pass.isDue()) return;
	const askable = askableApps(archive, allowed.allows);
	const sightings = readSightings();
	const ready = askable.filter(
		(app) => finished.includes(app.ip) && proxyAnswers(app, sightings),
	);
	// More than one look asks: each starts where another part of them begins.
	const first = (turn * maxApps) % Math.max(ready.length, maxApps);
	const statuses = await askApps(
		allowed,
		[...ready.slice(first), ...ready.slice(0, first)],
		{
			runId: crypto.randomUUID(),
			signal: pass.signal,
			...deps,
			until: pass.until,
		},
	);
	pass.proceed();
	saveApps(askable, statuses, now);
}

/** Store what a check saw, after deciding whether Ancharr itself is cut off. */
function settle(
	pass: Pass,
	{
		known,
		usual,
		gateway,
		checked,
		complete,
		alive = [],
	}: {
		known: ReadonlyMap<string, Sighting>;
		usual: ReadonlySet<string>;
		gateway: string | undefined;
		checked: Checked;
		complete: boolean;
		/** Addresses that gave a sign of life without being checked. */
		alive?: readonly string[];
	},
): void {
	const { allowed, now } = pass;
	if (!allowed) return;
	const look = lookFrom(checked.result, checked, now);
	const everyone = {
		...look,
		answered: new Set([...look.answered, ...alive]),
	};
	const before = readState<Blind | null>("blind", null);
	const ips = [...usual, ...(gateway ? [gateway] : [])];
	const blind =
		isBlind(known, everyone, usual, gateway) ||
		// Only an answer ends it. A check that did not get that far proves nothing.
		(before !== null &&
			!complete &&
			!before.ips.some((ip) => everyone.answered.has(ip)));
	writeState(
		"blind",
		blind
			? {
					since: before?.since ?? now.toISOString(),
					looks: (before?.looks ?? 0) + 1,
					ips: before?.ips ?? ips,
					router:
						before?.router ?? (gateway !== undefined && known.has(gateway)),
				}
			: null,
	);
	saveSightings(foldLook(known, look, blind, isSettledRange(allowed)));
	pass.results.push(checked.result);
}

/** A port that is known to answer. Without one, port 80: most devices refuse it at least. */
function doorOf({ ports }: Sighting): number {
	const [best] = Object.entries(ports)
		.filter(([, port]) => port.misses === 0)
		.sort(([, a], [, b]) => b.opens - a.opens);
	return Number(best?.[0] ?? 80);
}

/**
 * One connection to each device that is always on, and to the router. Whoever does not answer, or
 * did not last time, is checked properly at once. False when everyone answered as before.
 */
async function beat(pass: Pass): Promise<boolean> {
	const { allowed } = pass;
	if (!allowed) return false;
	const known = readSightings();
	const archive = await exportKnowledgeBase();
	const usual = usualAddresses(archive, known);
	const gateway = archive.inventory.network?.gateway?.ip;
	const asked = [...new Set([...usual, ...(gateway ? [gateway] : [])])].flatMap(
		(ip) => {
			const row = known.get(ip);
			return row && allowed.allows(ip) ? [row] : [];
		},
	);
	const options = {
		runId: crypto.randomUUID(),
		signal: pass.signal,
		...deps,
	};
	const answers = await knockAt(
		allowed,
		asked.map((row) => ({ ip: row.ip, port: doorOf(row) })),
		options,
	);
	pass.proceed();
	// Contacts that ran out ask nobody, which is not the same as an answer. Where no device is always
	// on there is nobody to ask, and the device check alone says whether anything was looked at.
	const everyone = asked.every(({ ip }) => answers.has(ip));
	const doubtful = asked.filter(
		({ ip, streak }) =>
			answers.get(ip) === false || (answers.get(ip) && !streak),
	);
	if (everyone) pass.watched = true;
	if (!doubtful.length) return false;
	const services = archive.inventory.services ?? [];
	const checked = await checkTargets(
		allowed,
		doubtful.map(({ ip, ports }) => ({
			ip,
			ports: [
				...new Set([
					...Object.keys(ports).map(Number),
					...services.filter((s) => s.ip === ip).map(({ port }) => port),
				]),
			],
		})),
		options,
	);
	pass.proceed();
	if (!checked.complete) pass.watched = undefined;
	settle(pass, {
		known,
		usual,
		gateway,
		checked,
		complete: checked.complete && everyone,
		alive: [...answers].flatMap(([ip, answered]) => (answered ? [ip] : [])),
	});
	return true;
}

/**
 * When the look of this pass ends, so that the heartbeat has its turn. A look that is much shorter
 * than usual proves about no address that it takes too long.
 */
function lookEnd(pass: Pass): { until: number; whole: boolean } {
	const lookMs = deps.lookMs ?? thresholds.lookMs;
	const left = pass.until - Date.now();
	return {
		until: Date.now() + Math.min(lookMs, left),
		whole: left >= 0.8 * lookMs,
	};
}
/** Addresses that wait for a closer look. A flood waits for the next round. */
const closerLooks = 64;

/**
 * Find addresses that answer now and did not before: the liveness ports everywhere, and a closer
 * look only at those. What one pass does not get to, the next one goes on with.
 */
async function sweep(pass: Pass, job: "search" | "watch-new"): Promise<void> {
	const { allowed, now } = pass;
	if (!allowed) return;
	const search = job === "search" ? openSearch() : null;
	if (job === "search" && !search) return;
	const cursor: Pick<Search, "signature" | "next" | "swept" | "found"> =
		search ?? readState("watch-new", { signature: "", next: 0 });
	const pieces = scanPieces(allowed.ranges, allowed.pace);
	const same = cursor.signature === allowed.signature;
	let next = same ? cursor.next : 0;
	let swept = (same && cursor.swept) || [];
	let found = (same && cursor.found) || [];
	let gaps = search?.gaps ?? false;
	const { until, whole } = lookEnd(pass);
	const options = {
		runId: crypto.randomUUID(),
		signal: pass.signal,
		...deps,
		until,
	};
	/** Nothing was done in this pass yet, so what comes now has the whole time. */
	let fresh = whole;
	const lookCloser = async () => {
		if (!found.length) return;
		pass.proceed();
		const known = readSightings();
		const checked = await checkTargets(
			allowed,
			found.map((ip) => ({
				ip,
				ports: [
					...new Set([
						...Object.keys(known.get(ip)?.ports ?? {}).map(Number),
						...discoveryPorts,
					]),
				],
			})),
			options,
		);
		pass.proceed();
		saveSightings(
			foldLook(
				known,
				lookFrom(checked.result, checked, now),
				false,
				isSettledRange(allowed),
			),
		);
		pass.results.push(checked.result);
		// Something new is believed at its second look, half an hour on.
		scheduleRoutine("device-check", now, thresholds.seenForMs + minute, true);
		const left = found.filter((ip) => !checked.finished.has(ip));
		// One that a whole pass is not enough for would hold up all others.
		const stuck = fresh && left.length === found.length;
		if (left.length && (!checked.cut || stuck)) gaps = true;
		found = !checked.cut ? [] : stuck ? left.slice(1) : left;
		fresh = false;
	};
	await lookCloser();
	while (next < pieces.length && (fresh || Date.now() < until)) {
		pass.proceed();
		const alive = [...readSightings().values()]
			.filter(({ streak }) => streak > 0)
			.map(({ ip }) => ip);
		const piece = await sweepPiece(
			allowed,
			pieces[next],
			[...alive, ...swept],
			options,
		);
		found = [...new Set([...found, ...piece.found])].slice(0, closerLooks);
		if (piece.cut && (piece.swept.length || !fresh)) {
			swept = [...swept, ...piece.swept];
			break;
		}
		if (!piece.complete) gaps = true;
		next++;
		swept = [];
		fresh = false;
	}
	fresh = false;
	if (Date.now() < until) await lookCloser();
	pass.proceed();
	const done = next >= pieces.length && !found.length;
	const { signature } = allowed;
	if (search)
		saveSearch({ ...search, signature, next, swept, found, gaps, done });
	else {
		writeState(
			"watch-new",
			done ? { signature, next: 0 } : { signature, next, swept, found },
		);
		if (!done) nextAt("watch-new", now, 0);
	}
}

/** Ranges whose first full scan is done. What was there before that is the baseline, not news. */
function isSettledRange(allowed: Approval): (ip: string) => boolean {
	const done = readState<string[]>("baseline", []).filter((cidr) =>
		allowed.ranges.includes(cidr),
	);
	return (ip) => inScope(done, ip);
}

/** The first full scan of a range ends with one line, not with a report on every device in it. */
async function settleBaseline(pass: Pass, allowed: Approval): Promise<void> {
	const before = readState<string[]>("baseline", []);
	const fresh = allowed.ranges.filter((cidr) => !before.includes(cidr));
	// Withdrawn ranges are dropped, so approving one again starts from a new baseline.
	writeState("baseline", allowed.ranges);
	if (!fresh.length) return;
	const archive = await exportKnowledgeBase();
	const recorded = new Set(
		(archive.inventory.hosts ?? []).flatMap(addressesOf),
	);
	const here = [...readSightings().values()].filter(
		({ ip, misses }) => misses === 0 && inScope(fresh, ip),
	);
	const unknown = here.filter(({ ip }) => !recorded.has(ip)).length;
	addEvent({
		runId: pass.runId,
		at: pass.now,
		level: "changed",
		driftKey: "baseline",
		step: null,
		text: `First full look at ${fresh.join(", ")}: ${here.length} devices answer${unknown ? `, ${unknown} of them not recorded` : ""}. From now on only changes are reported.`,
		reported: [],
	});
}

/** The full scan, a few pieces at a time. Returns when to continue, or null when it is complete. */
async function scanNetwork(pass: Pass): Promise<number | null> {
	const { allowed, now } = pass;
	if (!allowed) return null;
	const pieces = scanPieces(allowed.ranges, allowed.pace);
	const slow = allowed.pace === "slow";
	// Nothing a scan could see now would mean anything.
	if (readState("blind", null)) return hour;
	const cursor = readState("scan", {
		signature: "",
		next: 0,
		gaps: false,
		finished: [] as string[],
	});
	const same = cursor.signature === allowed.signature;
	const start = same ? cursor.next : 0;
	/** Addresses of the next piece that an earlier pass finished. */
	let finished = (same && cursor.finished) || [];
	/** Some address was not reached in this round of pieces. */
	let gaps = same && cursor.gaps;
	const archive = await exportKnowledgeBase();
	const gateway = archive.inventory.network?.gateway?.ip;
	const { until, whole } = lookEnd(pass);
	let next = start;
	/** The time is over before the pieces of this pass are. */
	let waiting = false;
	const most = start + (slow ? 1 : piecesPerPass);
	for (let first = true; next < pieces.length && next < most; first = false) {
		if (!first && Date.now() >= until) {
			waiting = true;
			break;
		}
		pass.proceed();
		const checked = await scanPiece(allowed, pieces[next], gateway, finished, {
			runId: crypto.randomUUID(),
			signal: pass.signal,
			...deps,
			until,
		});
		pass.proceed();
		const known = readSightings();
		const look = lookFrom(checked.result, checked, now);
		// Silence that looks like being cut off counts against no device until a check has decided.
		const blind = isBlind(known, look, usualAddresses(archive, known), gateway);
		saveSightings(foldLook(known, look, blind, isSettledRange(allowed)));
		pass.results.push(checked.result);
		if (checked.result.run.status === "paused") {
			// The gateway may be blocking the hub. Never push on: try again on the usual day.
			writeState("scan", {
				signature: allowed.signature,
				next: 0,
				gaps: false,
			});
			writeState("scan-blocked", now.toISOString());
			return null;
		}
		if (checked.cut) {
			const more = [...checked.finished].filter((ip) => ip !== gateway);
			waiting = true;
			// A piece of which a whole pass finishes nothing would hold up all others.
			if (more.length || !first || !whole) {
				finished = [...finished, ...more];
				break;
			}
		}
		if (checked.complete) markLooked(pass.runId, now);
		else gaps = true;
		next++;
		finished = [];
	}
	const done = next >= pieces.length;
	writeState("scan", {
		signature: allowed.signature,
		next: done ? 0 : next,
		gaps: !done && gaps,
		finished,
	});
	if (done) {
		writeState("scan-blocked", null);
		writeState("scan-gaps", gaps);
		// What was not reached would later look new, so only a full round sets the baseline.
		if (!gaps) {
			writeState("scanned", now.toISOString());
			await settleBaseline(pass, allowed);
		}
	}
	return done ? null : slow || waiting ? minute : continueMs;
}

/**
 * Upkeep of the knowledge itself: the overview page, duplicates and expired proposals. False when
 * it gave way to the heartbeat. The next pass then goes on after the parts that are done.
 */
async function upkeep(pass: Pass): Promise<boolean> {
	const { now } = pass;
	let done = readState<string[]>("upkeep", []);
	/** Each pass does one part at least, so upkeep always comes to its end. */
	let some = !done.length;
	const parts: [key: string, work: () => Promise<unknown>][] = [];
	const archive = await exportKnowledgeBase();
	const overview = overviewFact(archive);
	const recorded = archive.facts.find(({ slug }) => slug === overviewSlug);
	const owned = ownedRecords();
	// A page the owner edited is theirs now, and one they undid stays gone.
	if (
		overview &&
		!isDeclined("overview") &&
		recorded?.content !== overview.content &&
		(!recorded || owned.has(`fact:${overviewSlug}`))
	)
		parts.push([
			"overview",
			() =>
				publish(pass, {
					key: "overview",
					text: recorded
						? "Updated the network overview page."
						: "Wrote a network overview page.",
					changes: { facts: [overview] },
				}),
		]);
	for (const { keep, drop, title, why } of findDuplicates(
		archive,
		owned,
		plainNames(),
	).slice(0, 5))
		parts.push([
			`merge:${keep}:${drop}`,
			() =>
				askOwner(
					pass,
					`merge:${keep}:${drop}`,
					{ type: "merge", keep, drop },
					title,
					why,
				),
		]);
	const expired = sqlite
		.prepare(
			"SELECT id FROM jobs WHERE action = ? AND status IN ('pending', 'expired') AND expires_at <= ? AND expires_at > ? AND json_extract(input_json, '$.runId') NOT LIKE ? ORDER BY expires_at DESC LIMIT 3",
		)
		.all(
			AGENT_CHANGE_ACTION,
			now.getTime(),
			now.getTime() - 30 * day,
			`${CURATOR_PROPOSAL}%`,
		) as {
		id: string;
	}[];
	for (const { id } of expired)
		parts.push([
			`refile:${id}`,
			() =>
				askOwner(
					pass,
					`refile:${id}`,
					{ type: "refile", jobId: id },
					"Still want this change?",
					"It waited for your approval and expired. It is asked again this once.",
				),
		]);
	for (const [key, work] of parts.filter(([key]) => !done.includes(key))) {
		if (some && pass.isDue()) {
			// Not empty even when nothing is done yet: the next pass starts with this work.
			writeState("upkeep", done.length ? done : ["begun"]);
			return false;
		}
		await step(work);
		some = true;
		done = [...done, key];
		writeState("upkeep", done);
	}
	writeState("upkeep", []);
	writeState("upkeep-done", now.toISOString());
	return true;
}

/** Turn what is left into findings, tell the owner what cannot wait, and note what began or ended. */
async function report(
	pass: Pass,
	drift: readonly Drift[],
	trigger: RunTrigger,
): Promise<void> {
	const { now, allowed } = pass;
	const byAssistant = namedByAssistant();
	const providers = listPublicProviders().map((provider) =>
		byAssistant.has(provider.id)
			? { ...provider, name: `the ${driverLabels[provider.driver]} connection` }
			: provider,
	);
	// Differences were found earlier in this pass. From here on nothing waits before the owner is
	// told, so what they removed meanwhile is neither reported, asked about nor pushed.
	const archive = await exportKnowledgeBase();
	withdrawGone(archive);
	const said = spoken(archive, whereMoved(drift));
	const assessed = (deps.assess ?? assessTopology)({
		snapshot: readKnowledgeSnapshotFromDb(),
		connections: providers,
		now,
	});
	// What was wrong before Ancharr started watching needs no second look.
	const first = !readState("reported", false);
	const conclusions = trackConclusions(
		first
			? Object.fromEntries(
					assessed.map(({ id }) => [id, new Date(0).toISOString()]),
				)
			: readState("conclusions", {}),
		assessed,
		now,
	);
	const storage = trackStorage(
		readState<StorageHistory>("storage", {}),
		providers,
		dayOf(now),
		defaultRoutineOptions.storageWarnPercent,
	);
	const backups = trackBackups(readState("backups", {}), providers, now);
	const backupDates = trackBackupDates(
		readState<BackupHistory>("backupDates", {}),
		providers,
	);
	const sightings = readSightings();
	const enoughLooks =
		looksSince(new Date(now.getTime() - 7 * day)) >= thresholds.absentLooks;
	const recorded = new Set(
		(archive.inventory.hosts ?? []).flatMap(addressesOf),
	);
	const blind = readState<Blind | null>("blind", null);
	const waiting = pass.crowded
		? drift.filter(({ kind }) => kind === "new-device").length
		: 0;
	const input: WorkflowInput = {
		now,
		archive: said,
		providers,
		drift,
		lastLook: pass.results.length ? now : lastLookAt(),
		searchNote: (since) => {
			const search = searchSince(since);
			return search === "running" && setupWrites() ? "" : searchNotes[search];
		},
		setup: setupWrites(),
		cutOff: blind && blind.looks >= 2 ? blind : null,
		unfinished:
			pass.checked && !overdue(now, pass)
				? null
				: readState<Unfinished | null>("unfinished", null),
		moreNew: waiting,
		conclusions: conclusions.confirmed,
		forecasts: storage.forecasts,
		stoppedBackups: backups.stopped,
		lateBackups: backupDates.late,
		neverSeen: enoughLooks
			? (said.inventory.hosts ?? [])
					.filter(
						(host) =>
							host.status !== "offline" &&
							host.status !== "planned" &&
							allowed?.allows(host.ip) &&
							!addressesOf(host).some((ip) => sightings.has(ip)),
					)
					.map(({ name }) => name)
			: [],
		recent: eventsSince(new Date(now.getTime() - 7 * day))
			.filter(
				({ driftKey }) =>
					/^(?:new|key):/.test(driftKey) &&
					!isDeclined(driftKey) &&
					// A new device is listed only while it is recorded.
					(!driftKey.startsWith("new:") ||
						recorded.has(driftKey.slice("new:".length))),
			)
			.map(({ driftKey, text }) => ({ key: driftKey, text })),
		leftBehind: providers.flatMap((provider) => {
			const ip = originOf(provider)?.ip ?? "";
			const row = sightings.get(ip);
			return row && isSilent(row, now) && !recorded.has(ip)
				? [{ id: provider.id, name: provider.name, ip }]
				: [];
		}),
	};
	const tracked = trackOutages(
		readState<OutageHistory>("outages", {}),
		findProblems(input),
		now,
	);
	const { history, replaced } = tracked;
	pass.proceed();
	// A routine that is off reports nothing, tells nobody and explains no other problem, whichever
	// job noticed it. Nothing waits after this, so the switches cannot change on the way.
	const enabled = enabledIds();
	const problems = tracked.problems.filter(({ finding }) =>
		enabled.has(finding.routine as CuratorJob),
	);
	if (first) {
		// Listed as findings, but neither pushed nor called news.
		claimNotices([...urgentOf(problems).keys()], now, () => 0);
		writeState("incidents", incidentsOf(problems));
		writeState("reported", true);
	}
	writeState("outages", history);
	writeState("conclusions", conclusions.since);
	writeState("storage", storage.history);
	writeState("backups", backups.since);
	writeState("backupDates", backupDates.history);
	// Watched devices that missed an answer and are not reported yet speak for their connections.
	const usual = usualAddresses(archive, sightings);
	writeState("held", {
		at: now.getTime(),
		covers: providers.flatMap((provider) => {
			const row = sightings.get(originOf(provider)?.ip ?? "");
			// Nothing follows up while the device check is off, so nothing may wait for it.
			return enabled.has("device-check") &&
				row &&
				row.misses > 0 &&
				usual.has(row.ip)
				? [`provider:${provider.id}`]
				: [];
		}),
	});
	writeState(
		"covers",
		Object.fromEntries(
			problems.map(({ finding, covers }) => [finding.fingerprint, covers]),
		),
	);
	settleFindings(
		curatorJobs.map((routine) => ({
			routine,
			findings: problems
				.map(({ finding }) => finding)
				.filter((finding) => finding.routine === routine),
		})),
		trigger,
		now,
	);
	if (waiting && !readRecent("more-new", now))
		note(
			pass,
			"more-new",
			`${waiting} more new devices answer than Ancharr records in a day.`,
		);
	noteIncidents(pass, problems, new Set(replaced), archive);
	await notify(pass, problems, archive);
}

type Incidents = Record<
	string,
	{
		over: string;
		name: string;
		proof?: Problem["proof"];
		/** When it was first reported, in milliseconds. */
		began?: number;
	}
>;

/** Since when each problem is there. One without a time was there before all pushes. */
const incidentStart = () => {
	const incidents = readState<Incidents>("incidents", {});
	return (key: string) => incidents[key]?.began ?? 0;
};

const incidentsOf = (problems: readonly Problem[]): Incidents =>
	Object.fromEntries(
		problems.flatMap(({ finding, over, proof }) =>
			over
				? [
						[
							finding.fingerprint,
							{ over, name: finding.subject.name, ...(proof && { proof }) },
						],
					]
				: [],
		),
	);

/** True once a day at most: remembers the day it said yes. */
function readRecent(key: string, now: Date): boolean {
	const last = readState(`said:${key}`, 0);
	if (Math.abs(now.getTime() - last) < day) return true;
	writeState(`said:${key}`, now.getTime());
	return false;
}

function note(
	pass: Pick<Pass, "runId" | "now">,
	key: string,
	text: string,
): void {
	addEvent({
		runId: pass.runId,
		at: pass.now,
		level: "changed",
		driftKey: key,
		step: null,
		text,
		reported: [],
	});
}

/** Whether what was silent has really answered since. A finding can also close for other reasons. */
function isBack(
	pass: Pass,
	proof: NonNullable<Problem["proof"]>,
	archive: KnowledgeArchive,
): boolean {
	if (!pass.allowed) return false;
	if ("finished" in proof) return pass.checked === true;
	const sightings = readSightings();
	const answers = (ip: string) => (sightings.get(ip)?.streak ?? 0) > 0;
	if ("ips" in proof) return proof.ips.some(answers);
	if ("appId" in proof) return readApps()[proof.appId]?.misses === 0;
	const { hosts = [], services = [] } = archive.inventory;
	if ("hostId" in proof)
		return hosts.some(
			(host) => host.id === proof.hostId && addressesOf(host).some(answers),
		);
	const service = services.find(({ id }) => id === proof.serviceId);
	return (
		service !== undefined &&
		answers(service.ip) &&
		sightings.get(service.ip)?.ports[service.port]?.misses === 0
	);
}

/** Everything open now that is worth interrupting someone for. */
function urgentOf(problems: readonly Problem[]): Map<string, PushNews> {
	const full = listFindings({ status: "open" }).filter(
		(f: Finding) =>
			f.routine === "storage-capacity" && f.severity === "critical",
	);
	return new Map([
		...problems.flatMap(({ urgent, finding }) =>
			urgent ? [[finding.fingerprint, urgent] as const] : [],
		),
		...full.map((f) => [f.fingerprint, "storage"] as const),
	]);
}

/** Why an outage is no longer listed although nothing answered. Null while another problem hides it. */
function whyClosed(
	pass: Pass,
	proof: { hostId: string } | { serviceId: string } | { appId: string },
	name: string,
	problems: readonly Problem[],
	archive: KnowledgeArchive,
): string | null {
	const { allowed } = pass;
	const { hosts = [], services = [] } = archive.inventory;
	const appId = "appId" in proof ? proof.appId : undefined;
	const service =
		"serviceId" in proof || appId
			? services.find(
					({ id }) => id === ("serviceId" in proof ? proof.serviceId : appId),
				)
			: undefined;
	const hostId =
		"hostId" in proof
			? proof.hostId
			: // A service known by its name has no device, but the proxy in front of it has.
				(service?.host ??
				hosts.find((h) => service && addressesOf(h).includes(service.ip))?.id);
	const host = hosts.find(({ id }) => id === hostId);
	const ips = service
		? [service.ip]
		: "hostId" in proof && host
			? addressesOf(host)
			: [];
	if (
		!enabledIds().has("device-check") ||
		!ips.some((ip) => allowed?.allows(ip)) ||
		(appId && !readApps()[appId])
	)
		return `Ancharr no longer checks ${name}, so it cannot tell whether it answers.`;
	const has = (code: string, id: string | undefined) =>
		problems.some(
			({ finding }) =>
				finding.fingerprint === `device-check:host:${id}:${code}`,
		);
	if (has("cut-off", "ancharr") || (service && has("silent", hostId)))
		return null;
	if (appId && service) {
		// Its proxy went silent. Only when that is reported or about to be is the app hidden by it.
		const sightings = readSightings();
		if (
			!proxyAnswers(service, sightings) &&
			(!host || usualAddresses(archive, sightings).has(service.ip))
		)
			return null;
	}
	if (has("moved", hostId))
		return `${name} may be at another address now.${setupWrites() ? "" : " See the question."}`;
	if (has("moving", hostId) || has("unclear", hostId))
		return `${name} may be at another address now.`;
	// Its device misses answers too, for too short a time to say so. The next looks settle it.
	const row = service && readSightings().get(service.ip);
	if (row && row.misses > 0 && !isSilent(row, pass.now)) return null;
	return `Ancharr no longer reports ${name}, because it does not have to be on all the time.`;
}

/** Say once that a problem began and once that it is over. */
function noteIncidents(
	pass: Pass,
	problems: readonly Problem[],
	/** Outages that "unstable" stands for now. */
	replaced: ReadonlySet<string>,
	archive: KnowledgeArchive,
): void {
	const before = readState<Incidents>("incidents", {});
	const current = incidentsOf(problems);
	for (const [key, incident] of Object.entries(current))
		incident.began = before[key] ? before[key].began : pass.now.getTime();
	for (const { finding } of problems)
		if (current[finding.fingerprint] && !before[finding.fingerprint])
			note(
				pass,
				finding.fingerprint,
				`${finding.title}.`.replace(/\.\.$/, "."),
			);
	for (const [key, { over, name, proof }] of Object.entries(before)) {
		if (current[key] || replaced.has(key)) continue;
		// Never call something recovered that has not answered.
		if (!proof || isBack(pass, proof, archive)) {
			note(pass, key, over);
			continue;
		}
		const text =
			"finished" in proof
				? "Ancharr no longer checks this range, so it cannot tell how your devices are."
				: "ips" in proof
					? "Ancharr no longer checks your devices, so it cannot tell whether it could reach them."
					: whyClosed(pass, proof, name, problems, archive);
		if (text) note(pass, key, text);
		else current[key] = before[key];
	}
	writeState("incidents", current);
}

const send = (...told: [event: PushEvent, detail?: PushDetail]) =>
	(
		deps.push ??
		((event: PushEvent, detail?: PushDetail) =>
			broadcastPushEvent(event, undefined, detail))
	)(...told).catch(() => undefined);

/** One push for everything urgent that is new. It says the weightiest, and names nothing. */
async function notify(
	pass: Pass,
	problems: readonly Problem[],
	{ inventory }: KnowledgeArchive,
): Promise<void> {
	const at = new Map(problems.map((p) => [p.finding.fingerprint, p]));
	const urgent = urgentOf(problems);
	// Only what this push tells of is claimed, so nothing else can be lost.
	const untold = claimNotices(
		[...urgent.keys()].filter((key) => {
			const { ip, since } = at.get(key) ?? {};
			// A connection without an answer speaks for its device, never for another service there.
			return (
				urgent.get(key) !== "device" ||
				!ip ||
				!since ||
				!wasTold(ip, since, pass.now)
			);
		}),
		pass.now,
		incidentStart(),
	);
	const [weightiest] = (Object.keys(PUSH_NEWS) as PushNews[]).flatMap((news) =>
		untold
			.filter((key) => urgent.get(key) === news)
			.map((problem) => ({ news, problem })),
	);
	if (weightiest) await send("service-status", { ...weightiest, at: pass.now });
	// A restored copy looks like a move, so the owner hears of each one.
	for (const { key, hostId, to } of pass.moved ?? [])
		if (inventory.hosts?.some(({ id, ip }) => id === hostId && ip === to))
			await send("service-status", {
				news: "moved",
				problem: key,
				at: pass.now,
			});
	// Only browsers that asked to be told of new devices at once get this one.
	if (
		eventsOf(pass.runId).some(
			({ level, driftKey }) => level === "did" && driftKey.startsWith("new:"),
		) &&
		!readRecent("new-device", pass.now)
	)
		await send("new-device");
}

/** Look again soon when something is unsettled, and find out where a silent device went. */
async function planNextLook(pass: Pass, left: readonly Drift[]): Promise<void> {
	const { now, allowed } = pass;
	if (!allowed) return;
	const sightings = readSightings();
	const archive = await exportKnowledgeBase();
	const hosts = archive.inventory.hosts ?? [];
	const recorded = new Set(hosts.flatMap(addressesOf));
	const stale = [...sightings.values()].filter(
		(row) =>
			!allowed.allows(row.ip) ||
			(!recorded.has(row.ip) &&
				row.missedSince !== null &&
				now.getTime() - Date.parse(row.missedSince) > 30 * day),
	);
	forgetSightings(stale.map(({ ip }) => ip));
	const rows = [...sightings.values()];
	const strangers = rows.filter(({ ip }) => !recorded.has(ip));
	const macs = currentMacs(archive, macsOf(pass));
	const arriving = rows.some(
		(row) =>
			recorded.has(row.ip) &&
			movedTo(
				row,
				strangers,
				sightings,
				hosts.find(({ ip }) => ip === row.ip)?.id,
				macs,
			) !== null,
	);
	const usual = usualAddresses(archive, sightings);
	const unsettled =
		rows.some(
			(row) =>
				recorded.has(row.ip) &&
				// The heartbeat asks these again by itself.
				!(row.misses > 0 && usual.has(row.ip)) &&
				needsAnotherLook(row, now),
		) ||
		Object.values(readApps()).some(
			(app) => app.misses > 0 && !isSilent(app, now),
		);
	const beatSoon =
		readState("blind", null) !== null ||
		rows.some(
			(row) =>
				usual.has(row.ip) && row.misses > 0 && needsAnotherLook(row, now),
		);
	if (beatSoon) beatWithin(now, thresholds.recheckMs);
	// An alarm that waits for a search goes out at the end of that wait, not up to ten minutes later.
	for (const d of left) {
		if (!("since" in d) || !isSearching(d, now)) continue;
		const wait =
			Date.parse(d.since) +
			thresholds.missedForMs +
			thresholds.searchDelayMs -
			now.getTime();
		beatWithin(now, Math.min(thresholds.recheckMs, Math.max(0, wait)));
	}
	const mayHurry =
		attemptsSince(new Date(now.getTime() - hour)) < thresholds.looksPerHour;
	if (unsettled && mayHurry)
		scheduleRoutine("device-check", now, thresholds.recheckMs, true);
	else if (
		// A move is believed after half an hour, so look often enough to notice.
		(arriving && !left.some(({ kind }) => /^(?:moved|unclear)$/.test(kind))) ||
		left.some(
			(d) =>
				(d.kind === "service-down" || d.kind === "app-down") && d.usuallyOn,
		)
	)
		scheduleRoutine("device-check", now, outageMs, true);
	// A device that misses a second look may have a new address: look for it before saying anything.
	const outages = readState<OutageHistory>("outages", {});
	const missing = hosts.filter((host) => {
		const own = rows.filter(({ ip }) => addressesOf(host).includes(ip));
		const silent =
			own.length > 0 &&
			own.every(({ misses }) => misses >= 2) &&
			usual.has(host.ip) &&
			// One that comes and goes is unstable, not somewhere else.
			(outages[`device-check:host:${host.id}:silent`]?.downs.length ?? 0) <
				thresholds.unstableDowns;
		return (
			silent ||
			// Another key or service here: the device itself may be at a new address.
			own.some(
				(row) =>
					isEmptied(row) ||
					Object.values(row.ports).some((p) => p.nextKey || p.nextService),
			)
		);
	});
	if (missing.length && !readState("blind", null) && !setupWrites())
		requestSearch(
			missing.map(({ id }) => id),
			allowed.signature,
			now,
		);
}

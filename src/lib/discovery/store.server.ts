import { and, desc, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { db } from "#/db";
import {
	discoveryCandidates,
	discoveryHosts,
	discoveryLeads,
	discoveryObservations,
	discoveryRuns,
} from "#/db/schema";
import type { Driver } from "#/lib/adapters/providers";
import {
	contactCheck,
	contactExceptions,
	type Refusal,
	requireApproved,
} from "./approved-scope.server";
import { runDiscovery, runFollowUp } from "./engine";
import {
	type HostNetwork,
	hardwareReader,
	hostNetwork,
	planExclusions,
} from "./host.server";
import { inScope, NotApproved, rangeHosts, validateScope } from "./scope";
import { type AskedHost, homeKinds } from "./self-description";
import { untrusted } from "./text";
import { ContactRefused, type DiscoveryTransport } from "./transport";
import type {
	Candidate,
	DiscoveryBudget,
	DiscoveryEvent,
	DiscoveryResult,
	DiscoveryRun,
	DiscoveryStatus,
	Evidence,
	Lead,
	Observation,
	ObservationKind,
	ObservationSource,
	ProbeRequest,
	RunDiscoveryOptions,
	ServiceId,
} from "./types";
import { textLimits } from "./types";

/**
 * A look at a name refused before any request, for this name only: its upstream is marked
 * "never contact", or it is unknown while any address is. The message is for the owner.
 */
export class LookRefused extends Error {
	override name = "LookRefused";
	constructor(
		message = 'This name\'s upstream is unknown and you have addresses marked "never contact" that it could lead to, so Ancharr asks nothing past "/" there.',
	) {
		super(message);
	}
}

/** The run is no longer this process's: another copy interrupted it or took it over. */
class RunTakenOver extends Error {
	constructor() {
		super("Another process took this scan over.");
	}
}

/**
 * Write the run row. An interrupted run is never written over; with a claim, only the start
 * or resume that holds it may write. Throws RunTakenOver when the row was not written.
 */
function saveRun(run: DiscoveryRun, claim?: string): void {
	const row = {
		id: run.id,
		scopeJson: JSON.stringify(run.scope),
		budgetJson: JSON.stringify(run.budget),
		status: run.status,
		error: run.error ?? null,
		startedAt: run.startedAt ?? null,
		finishedAt: run.finishedAt ?? null,
	};
	const notInterrupted = ne(discoveryRuns.status, "interrupted");
	const written = db
		.insert(discoveryRuns)
		.values(claim ? { ...row, claim } : row)
		.onConflictDoUpdate({
			target: discoveryRuns.id,
			set: row,
			setWhere: claim
				? and(eq(discoveryRuns.claim, claim), notInterrupted)
				: notInterrupted,
		})
		.run().changes;
	if (written === 0) throw new RunTakenOver();
}

/** Whether the start or resume holding claim still drives the run. */
function holdsRun(runId: string, claim: string): boolean {
	const row = db
		.select({ claim: discoveryRuns.claim, status: discoveryRuns.status })
		.from(discoveryRuns)
		.where(eq(discoveryRuns.id, runId))
		.get();
	return row?.claim === claim && row.status !== "interrupted";
}

/** Write one engine event. Network text is stored as the engine capped and stripped it. */
/** lookedFor: the one fingerprint a follow-up probe looked for; a full look has none. */
function persistEvent(
	runId: string,
	event: DiscoveryEvent,
	lookedFor?: string,
	claim?: string,
	hardwareAt?: ReturnType<typeof hardwareReader>,
): void {
	// Candidates and the run row are what a stale driver could spoil, so only they check the
	// claim. A late observation, host or lead from a driver that lost its claim can still land
	// until its next beat (at most 10 s): an extra observation row, a host counted as finished
	// (a resume then skips it) or an extra lead. None changes a candidate or the run's status.
	if (
		claim &&
		(event.type === "candidate" || event.type === "run") &&
		!holdsRun(runId, claim)
	)
		throw new RunTakenOver();
	switch (event.type) {
		case "run":
			saveRun(event.run, claim);
			return;
		case "observation": {
			const o = event.observation;
			db.insert(discoveryObservations)
				.values({
					id: o.id,
					runId: o.runId,
					ip: o.ip,
					port: o.port,
					source: o.source,
					kind: o.kind,
					value: o.value.text,
					truncated: o.value.truncated,
					at: o.at,
				})
				.onConflictDoNothing()
				.run();
			return;
		}
		case "candidate":
			saveCandidate(runId, event.candidate, lookedFor);
			return;
		case "lead":
			saveLead(runId, event.lead);
			return;
		case "host": {
			// Read at once: the host forgets a device soon after nothing talks to it.
			const { mac, shared } = (event.state === "answered" &&
				hardwareAt?.(event.ip)) || { mac: null, shared: [] };
			if (shared.length)
				db.update(discoveryHosts)
					.set({ mac: null })
					.where(
						and(
							eq(discoveryHosts.runId, runId),
							inArray(discoveryHosts.mac, shared),
						),
					)
					.run();
			db.insert(discoveryHosts)
				.values({
					runId,
					ip: event.ip,
					state: event.state,
					mac,
				})
				.onConflictDoNothing()
				.run();
			return;
		}
		case "progress":
		case "ips-suspected":
		case "gateway-ips":
			return;
	}
}

const sameTarget = (runId: string, c: Candidate) =>
	and(
		eq(discoveryCandidates.runId, runId),
		eq(discoveryCandidates.ip, c.ip),
		eq(discoveryCandidates.port, c.port),
		eq(discoveryCandidates.host, c.hostHeader ?? ""),
	);

/**
 * Upsert a candidate under its stored id. The candidate object is updated in place, so
 * events and results carry the stored row.
 * - Same TLS key (or TLS on neither look) and no other service proven: a later look (a
 *   follow-up probe, a resume) adds evidence and never downgrades a better identification.
 * - Another key, or another service proven: the new look is judged by itself. The same
 *   service proven again on a protocol-specific rule keeps the service; anything else
 *   replaces the identification. Either way the row is marked changed, with the old key.
 * - No answer: the row stays, marked not seen now, and asks for no credential.
 */
function saveCandidate(runId: string, c: Candidate, lookedFor?: string): void {
	const existing = db
		.select()
		.from(discoveryCandidates)
		.where(sameTarget(runId, c))
		.get();
	if (existing) {
		c.id = existing.id;
		const known = JSON.parse(existing.evidenceJson) as Evidence[];
		const added = c.evidence.filter(
			(e) => !known.some((k) => k.observationId === e.observationId),
		);
		const keep = (): void => {
			c.driver = existing.driver as Driver | null;
			c.service = existing.service as ServiceId | null;
			c.name = existing.name;
			c.confidence = existing.confidence;
			c.needsCredential = existing.needsCredential;
			c.evidence = [...known, ...added];
			if (existing.specific) c.specific = true;
			if (existing.scheme) c.scheme = existing.scheme as "http" | "https";
			if (existing.tlsKey) c.tlsKeySha256 = existing.tlsKey;
			else delete c.tlsKeySha256;
			if (existing.possibleJson && c.service === null)
				c.possible = JSON.parse(existing.possibleJson) as ServiceId[];
			else delete c.possible;
		};
		const keyChanged = (existing.tlsKey ?? null) !== (c.tlsKeySha256 ?? null);
		const otherService =
			c.service !== null &&
			existing.service !== null &&
			c.service !== existing.service;
		// No answer, or a proxy that says what is behind it is down: nothing about the device.
		if (c.unanswered || c.upstreamDown) {
			const newKey = c.tlsKeySha256;
			keep();
			c.needsCredential = false;
			c.notSeenAt = new Date().toISOString();
			// The key is a fact of this look even when the app behind the proxy is down.
			if (c.upstreamDown && newKey && newKey !== existing.tlsKey) {
				c.changed = true;
				if (existing.tlsKey) c.previousTlsKeySha256 = existing.tlsKey;
				c.tlsKeySha256 = newKey;
			}
		} else if (keyChanged || otherService) {
			const provenAgain =
				c.service !== null && c.service === existing.service && c.specific;
			if (existing.service !== null || existing.tlsKey) {
				c.changed = true;
				if (existing.tlsKey) c.previousTlsKeySha256 = existing.tlsKey;
			}
			// The same service on titles or words alone is not proven again: only possible now.
			if (
				!provenAgain &&
				c.service !== null &&
				c.service === existing.service
			) {
				c.possible = [c.service];
				c.name = `Possibly ${c.name}`;
				c.driver = null;
				c.service = null;
				c.confidence = 0;
				c.needsCredential = false;
			}
		} else if (
			existing.service !== null &&
			c.service === null &&
			(lookedFor === undefined || lookedFor === existing.service)
		) {
			// It answers but no longer proves the stored service: another device, at most possible.
			c.changed = true;
		} else if (
			existing.confidence > c.confidence ||
			(existing.confidence === c.confidence && existing.service !== null)
		) {
			const needsCredential = c.needsCredential;
			keep();
			// Proven again after a silent look: the new look says whether a key is needed.
			if (existing.notSeenAt) c.needsCredential = needsCredential;
		} else
			c.evidence = [
				...c.evidence,
				...known.filter(
					(k) => !c.evidence.some((e) => e.observationId === k.observationId),
				),
			];
		// A change stays visible until a new run looks again; not seen is only ever the latest look.
		if (existing.changed && !c.changed) {
			c.changed = true;
			if (existing.previousTlsKey)
				c.previousTlsKeySha256 = existing.previousTlsKey;
		}
	}
	const row = {
		id: c.id,
		runId,
		ip: c.ip,
		port: c.port,
		host: c.hostHeader ?? "",
		tlsKey: c.tlsKeySha256 ?? null,
		driver: c.driver,
		service: c.service,
		name: c.name,
		confidence: c.confidence,
		evidenceJson: JSON.stringify(c.evidence),
		needsCredential: c.needsCredential,
		scheme: c.scheme ?? null,
		leadJson: c.lead ? JSON.stringify(c.lead) : null,
		possibleJson: c.possible ? JSON.stringify(c.possible) : null,
		specific: c.specific === true,
		changed: c.changed === true,
		previousTlsKey: c.previousTlsKeySha256 ?? null,
		notSeenAt: c.notSeenAt ?? null,
	};
	const { id: _id, ...update } = row;
	db.insert(discoveryCandidates)
		.values(row)
		.onConflictDoUpdate({
			target: [
				discoveryCandidates.runId,
				discoveryCandidates.ip,
				discoveryCandidates.port,
				discoveryCandidates.host,
			],
			set: update,
		})
		.run();
}

function saveLead(runId: string, lead: Lead): void {
	db.insert(discoveryLeads)
		.values({
			runId,
			host: lead.host.text,
			port: lead.port ?? 0,
			reason: lead.reason,
			inScope: lead.inScope,
			addressesJson: JSON.stringify(lead.addresses),
			probe: lead.probe ?? null,
		})
		.onConflictDoNothing()
		.run();
}

/**
 * Ask before every contact, name lookups included, because the owner can change the approved
 * ranges and exceptions while a scan runs.
 */
export async function guarded(
	transport: DiscoveryTransport | undefined,
	network: HostNetwork,
	onRefused: (refusal: Refusal) => void,
	/** The configured DNS servers; the engine passes on only those it may ask. */
	resolvers: readonly string[] = [],
): Promise<DiscoveryTransport> {
	const inner = transport ?? (await import("./transport.server")).nodeTransport;
	const check = contactCheck(network);
	const allowed = (ip: string): void => {
		const refusal = check(ip);
		if (!refusal) return;
		onRefused(refusal);
		throw new ContactRefused();
	};
	const mayAsk = (servers: readonly string[] = []): void => {
		servers.forEach(allowed);
		// No server in this scan's reach: the hub's own resolver may lead to one the owner refused.
		if (
			servers.length === 0 &&
			resolvers.map(check).some((r) => r?.exception || r?.withdrawn)
		)
			throw new ContactRefused();
	};
	return {
		connect: async (ip, ...rest) => {
			allowed(ip);
			return inner.connect(ip, ...rest);
		},
		http: async (probe) => {
			allowed(probe.ip);
			// What a proxy passes on counts as a contact with its upstream too.
			probe.upstreams?.forEach(allowed);
			return inner.http(probe);
		},
		reverseDns: async (ip, signal, servers) => {
			allowed(ip);
			mayAsk(servers);
			return inner.reverseDns(ip, signal, servers);
		},
		resolve: async (name, servers, signal) => {
			mayAsk(servers);
			return inner.resolve(name, servers, signal);
		},
		...(inner.ask && {
			ask: async (question) => {
				allowed(question.ip);
				return inner.ask?.(question) ?? [];
			},
		}),
	};
}

/**
 * Start a run and keep it in the database as it goes: the run row first, then every
 * observation, candidate and lead as the engine reports it. The container's own networks
 * are excluded here, unless they overlap a range the owner confirmed. Every range must be
 * approved, and withdrawing one stops the run at its next contact there. Exceptions are excluded,
 * and one added during the run is skipped. If a write fails the run stops and is marked failed.
 */
export async function startDiscovery(
	options: RunDiscoveryOptions,
	network: HostNetwork = hostNetwork(),
): Promise<DiscoveryResult> {
	requireApproved(options.scope.ranges);
	return drive(options, network, crypto.randomUUID());
}

async function drive(
	options: RunDiscoveryOptions,
	network: HostNetwork,
	claim: string,
): Promise<DiscoveryResult> {
	const runId = options.runId ?? crypto.randomUUID();
	const plan = planExclusions(options.scope, network);
	const hardwareAt = network.deviceTable && hardwareReader(network.deviceTable);
	const scope = {
		...options.scope,
		excluded: [
			...new Set([
				...options.scope.excluded,
				...plan.excluded,
				...contactExceptions().map((e) => e.cidr),
			]),
		],
	};
	const stored: StoredOptions = {
		seeds: options.seeds,
		...(options.gateway && { gateway: options.gateway }),
		...(options.resolvers && { resolvers: [...options.resolvers] }),
		...(options.ports && { ports: [...options.ports] }),
		...(options.known && { known: [...options.known] }),
		...((!options.transport || options.transport.ask) && { asked: true }),
	};
	db.insert(discoveryRuns)
		.values({
			id: runId,
			scopeJson: JSON.stringify(scope),
			budgetJson: "{}",
			optionsJson: JSON.stringify(stored),
			status: "pending",
			claim,
		})
		.onConflictDoNothing()
		.run();
	const mine = and(
		eq(discoveryRuns.id, runId),
		eq(discoveryRuns.claim, claim),
		ne(discoveryRuns.status, "interrupted"),
	);
	// A heartbeat while this process drives the run, so a restart elsewhere leaves it alone.
	const writeFailed = new AbortController();
	let writeError: unknown;
	const beat = (): void => {
		let beaten: number;
		try {
			beaten = db
				.update(discoveryRuns)
				.set({ heartbeatAt: new Date().toISOString() })
				.where(mine)
				.run().changes;
		} catch {
			// A missed beat only makes the run look abandoned sooner.
			return;
		}
		// Interrupted or taken over elsewhere: this process stops driving it.
		if (beaten === 0 && !writeError) {
			writeError = new RunTakenOver();
			writeFailed.abort();
		}
	};
	// Everything after the first beat sits inside the try, so a throw anywhere (building the
	// transport included) still stops the heartbeat and leaves the run resumable.
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let result: DiscoveryResult;
	const withdrawn = new AbortController();
	let refusal: string | null = null;
	try {
		beat();
		heartbeat = setInterval(beat, heartbeatMs);
		heartbeat.unref?.();
		const transport = await guarded(
			options.transport,
			network,
			(refused) => {
				if (refused.exception) return;
				refusal ??= refused.reason;
				withdrawn.abort();
			},
			options.resolvers,
		);
		result = await runDiscovery({
			...options,
			scope,
			runId,
			transport,
			signal: AbortSignal.any([
				options.signal,
				writeFailed.signal,
				withdrawn.signal,
			]),
			onEvent: (event) => {
				if (writeError) return;
				try {
					// The claim check and the write commit together: a takeover lands before or after.
					db.transaction(
						() => persistEvent(runId, event, undefined, claim, hardwareAt),
						{ behavior: "immediate" },
					);
				} catch (error) {
					writeError = error;
					writeFailed.abort();
					return;
				}
				options.onEvent?.(event);
			},
		});
	} catch (error) {
		// Not even begun, or broken mid-way: interrupted, so a resume picks it up at once.
		try {
			db.update(discoveryRuns)
				.set({
					status: "interrupted",
					error: "The scan could not start or stopped unexpectedly.",
					// The finally below no longer matches an interrupted row.
					heartbeatAt: null,
				})
				.where(mine)
				.run();
		} catch {
			// The database is the problem; the heartbeat then ages out.
		}
		throw error;
	} finally {
		clearInterval(heartbeat);
		// Not driven any more: a resume may claim it at once.
		try {
			db.update(discoveryRuns).set({ heartbeatAt: null }).where(mine).run();
		} catch {
			// The database is the problem; the heartbeat then ages out.
		}
	}
	if (refusal && !writeError) {
		result.run.error = refusal;
		try {
			saveRun(result.run, claim);
		} catch (error) {
			writeError = error;
		}
	}
	if (writeError) {
		result.run.status = "failed";
		result.run.error =
			writeError instanceof RunTakenOver
				? writeError.message
				: "The scan stopped because its results could not be saved.";
		try {
			saveRun(result.run, claim);
		} catch {
			// The database is the problem; the returned run still says failed.
		}
	}
	return result;
}

type StoredOptions = Pick<
	RunDiscoveryOptions,
	"seeds" | "gateway" | "resolvers" | "ports" | "known"
> & {
	/** The scan asks devices what they are. A resume keeps what the first start wrote. */
	asked?: true;
};

const unfinished: DiscoveryStatus[] = ["pending", "running"];
/** States a run can be resumed from; completed and failed runs start again instead. */
const resumable: DiscoveryStatus[] = [
	"interrupted",
	"paused",
	"cancelled",
	"budget-exhausted",
];

/**
 * Resume a stopped run under the same id, scope and request, skipping every host it already
 * finished. budget may switch to the slow pace after a pause (with the owner's consent).
 * Returns null for an unknown run or one that cannot be resumed.
 */
export async function resumeDiscovery(
	runId: string,
	options: {
		signal: AbortSignal;
		transport?: DiscoveryTransport;
		budget?: Partial<DiscoveryBudget>;
		/** The owner chose this pace after a gateway-ips pause. */
		paceConfirmed?: boolean;
		onEvent?: RunDiscoveryOptions["onEvent"];
		network?: HostNetwork;
	},
): Promise<DiscoveryResult | null> {
	const row = db
		.select()
		.from(discoveryRuns)
		.where(eq(discoveryRuns.id, runId))
		.get();
	if (!row || !resumable.includes(row.status as DiscoveryStatus)) return null;
	const stored = JSON.parse(row.optionsJson) as StoredOptions;
	const finishedHosts = db
		.select({ ip: discoveryHosts.ip })
		.from(discoveryHosts)
		.where(eq(discoveryHosts.runId, runId))
		.all()
		.map((h) => h.ip);
	const run = toRun(row);
	// Refused before the claim, so a refused resume leaves the run as it was.
	requireApproved(run.scope.ranges);
	// One driver at a time: a fresh heartbeat means another process still drives this run.
	const claim = crypto.randomUUID();
	const cutoff = new Date(Date.now() - abandonedMs).toISOString();
	const claimed = db
		.update(discoveryRuns)
		.set({ claim, status: "running", heartbeatAt: new Date().toISOString() })
		.where(
			and(
				eq(discoveryRuns.id, runId),
				inArray(discoveryRuns.status, resumable),
				or(
					isNull(discoveryRuns.heartbeatAt),
					lt(discoveryRuns.heartbeatAt, cutoff),
				),
			),
		)
		.run().changes;
	if (claimed === 0)
		throw new Error(
			"This scan is still driven by another process. Try again in a minute.",
		);
	return drive(
		{
			...stored,
			seeds: stored.seeds ?? [],
			scope: run.scope,
			runId,
			finishedHosts,
			signal: options.signal,
			transport: options.transport,
			// A new pace starts from that pace's defaults, not from the old pace's numbers.
			budget:
				options.budget?.pace && options.budget.pace !== run.budget.pace
					? options.budget
					: { ...run.budget, ...options.budget },
			...(options.paceConfirmed && { paceConfirmed: true }),
			onEvent: options.onEvent,
		},
		options.network ?? hostNetwork(),
		claim,
	);
}

const heartbeatMs = 10_000;
/** A run whose heartbeat is older than this is abandoned: its process stopped. */
const abandonedMs = 60_000;

/**
 * At boot: a run whose process stopped (no heartbeat for a minute) is marked interrupted, not
 * resumed silently. A run with a fresh heartbeat belongs to another live process; it is left
 * alone. Returns how many were marked.
 */
export function markInterruptedRuns(now = Date.now()): number {
	const cutoff = new Date(now - abandonedMs).toISOString();
	const stopped = db
		.select({ id: discoveryRuns.id, heartbeatAt: discoveryRuns.heartbeatAt })
		.from(discoveryRuns)
		.where(inArray(discoveryRuns.status, unfinished))
		.all()
		.filter((r) => !r.heartbeatAt || r.heartbeatAt < cutoff)
		.map((r) => r.id);
	if (stopped.length === 0) return 0;
	return db
		.update(discoveryRuns)
		.set({
			status: "interrupted",
			error: "Interrupted by a restart. Resume the scan to continue.",
			finishedAt: new Date(now).toISOString(),
		})
		.where(
			and(
				inArray(discoveryRuns.id, stopped),
				inArray(discoveryRuns.status, unfinished),
			),
		)
		.run().changes;
}

const claimKinds = ["self-kind", "self-product", "self-name", "reverse-dns"];

/**
 * Every address whose newest scan got an answer, with what the device said about itself then. A
 * later scan it said nothing in, or gave no answer to, ends what it said before.
 */
export function askedHosts(runs?: readonly string[]): AskedHost[] {
	if (runs?.length === 0) return [];
	const last = new Map<
		string,
		{
			runId: string;
			state: string;
			mac: string | null;
			at: string | null;
			options: string;
		}
	>();
	for (const { ip, ...row } of db
		.select({
			ip: discoveryHosts.ip,
			state: discoveryHosts.state,
			mac: discoveryHosts.mac,
			runId: discoveryRuns.id,
			at: discoveryRuns.startedAt,
			options: discoveryRuns.optionsJson,
		})
		.from(discoveryHosts)
		.innerJoin(discoveryRuns, eq(discoveryRuns.id, discoveryHosts.runId))
		.where(runs && inArray(discoveryRuns.id, [...runs]))
		.orderBy(discoveryRuns.startedAt)
		.all())
		last.set(ip, row);
	const claims = db
		.select()
		.from(discoveryObservations)
		.where(
			and(
				inArray(discoveryObservations.runId, [
					...new Set([...last.values()].map(({ runId }) => runId)),
				]),
				inArray(discoveryObservations.kind, claimKinds),
			),
		)
		.orderBy(desc(discoveryObservations.at))
		.all();
	const answered = [...last].filter(([, { state }]) => state === "answered");
	// Also across a scan that was stopped and resumed: at two addresses it tells no device.
	const isShared = (mac: string) =>
		answered.filter(([, one]) => one.mac === mac).length > 1;
	return answered.map(([ip, { runId, mac, at, options }]) => {
		const said = claims.filter((o) => o.ip === ip && o.runId === runId);
		const by = (kind: ObservationKind) =>
			said.find((o) => o.kind === kind)?.value ?? null;
		const own = said.find(({ kind }) => kind !== "reverse-dns");
		return {
			ip,
			at: said[0]?.at ?? at ?? "",
			asked: (JSON.parse(options) as StoredOptions).asked === true,
			says: own
				? {
						kind: homeKinds.find((kind) => kind === by("self-kind")) ?? null,
						product: by("self-product"),
						name: by("self-name"),
						source: own.source === "upnp" ? "upnp" : "mdns",
					}
				: null,
			dnsName: by("reverse-dns"),
			...(mac && !isShared(mac) && { mac }),
		};
	});
}

/** At boot: mark abandoned runs, then look again a minute later while live ones remain. */
export function recoverInterruptedRuns(): void {
	markInterruptedRuns();
	const live = db
		.select({ id: discoveryRuns.id })
		.from(discoveryRuns)
		.where(inArray(discoveryRuns.status, unfinished))
		.all().length;
	if (live > 0) setTimeout(recoverInterruptedRuns, abandonedMs).unref?.();
}

function toRun(row: typeof discoveryRuns.$inferSelect): DiscoveryRun {
	return {
		id: row.id,
		scope: JSON.parse(row.scopeJson),
		budget: JSON.parse(row.budgetJson),
		status: row.status as DiscoveryStatus,
		...(row.startedAt && { startedAt: row.startedAt }),
		...(row.finishedAt && { finishedAt: row.finishedAt }),
		...(row.error && { error: row.error }),
	};
}

/** A stored run with everything it found; observation values stay marked untrusted. */
export function getDiscoveryRun(id: string): DiscoveryResult | null {
	const row = db
		.select()
		.from(discoveryRuns)
		.where(eq(discoveryRuns.id, id))
		.get();
	if (!row) return null;
	const observations: Observation[] = db
		.select()
		.from(discoveryObservations)
		.where(eq(discoveryObservations.runId, id))
		.all()
		.map((o) => ({
			id: o.id,
			runId: o.runId,
			ip: o.ip,
			port: o.port,
			source: o.source as ObservationSource,
			kind: o.kind as ObservationKind,
			value: { untrusted: true, text: o.value, truncated: o.truncated },
			at: o.at,
		}));
	const candidates: Candidate[] = db
		.select()
		.from(discoveryCandidates)
		.where(eq(discoveryCandidates.runId, id))
		.all()
		.map((c) => ({
			id: c.id,
			ip: c.ip,
			port: c.port,
			driver: c.driver as Driver | null,
			service: c.service as ServiceId | null,
			name: c.name,
			confidence: c.confidence,
			evidence: JSON.parse(c.evidenceJson) as Evidence[],
			needsCredential: c.needsCredential,
			...(c.scheme && { scheme: c.scheme as "http" | "https" }),
			...(c.host && { hostHeader: c.host }),
			...(c.tlsKey && { tlsKeySha256: c.tlsKey }),
			...(c.leadJson && { lead: JSON.parse(c.leadJson) as Lead }),
			...(c.possibleJson && {
				possible: JSON.parse(c.possibleJson) as ServiceId[],
			}),
			...(c.specific && { specific: true }),
			...(c.changed && { changed: true }),
			...(c.previousTlsKey && { previousTlsKeySha256: c.previousTlsKey }),
			...(c.notSeenAt && { notSeenAt: c.notSeenAt }),
		}));
	const leads: Lead[] = db
		.select()
		.from(discoveryLeads)
		.where(eq(discoveryLeads.runId, id))
		.all()
		.map(
			(l): Lead => ({
				host: untrusted(l.host, textLimits.observation),
				reason: l.reason,
				inScope: l.inScope,
				addresses: JSON.parse(l.addressesJson) as string[],
				...(l.port && { port: l.port }),
				...(l.probe && { probe: l.probe as Lead["probe"] }),
			}),
		);
	const run = toRun(row);
	const hosts = db
		.select()
		.from(discoveryHosts)
		.where(eq(discoveryHosts.runId, id))
		.all();
	return {
		run,
		observations,
		candidates,
		leads,
		coverage: {
			total: scopeSize(run),
			answered: hosts.filter((h) => h.state === "answered").map((h) => h.ip),
			unanswered: hosts
				.filter((h) => h.state === "unanswered")
				.map((h) => h.ip),
		},
	};
}

function scopeSize(run: DiscoveryRun): number {
	try {
		const scope = validateScope(run.scope);
		let total = 0;
		for (const range of scope.ranges)
			for (const ip of rangeHosts(range)) if (inScope(ip, scope)) total++;
		return total;
	} catch {
		return 0;
	}
}

export function listDiscoveryRuns(limit = 20): DiscoveryRun[] {
	return db
		.select()
		.from(discoveryRuns)
		.orderBy(desc(discoveryRuns.createdAt), desc(discoveryRuns.startedAt))
		.limit(Math.min(Math.max(limit, 1), 100))
		.all()
		.map(toRun);
}

/**
 * A follow-up probe: a stored candidate or observation plus a code-owned fingerprint id.
 * The target and the scope come from the stored run, never from the caller.
 */
export async function probeStored(
	request: ProbeRequest,
	options: {
		signal: AbortSignal;
		transport?: DiscoveryTransport;
		/**
		 * The owner said this name is that service: its paths may be asked behind an unknown
		 * upstream, that one fingerprint only. Only the setup's connect step sets it after the
		 * owner's yes; never a model tool. A blocked name stays blocked.
		 */
		ownerConfirmed?: true;
	},
): Promise<DiscoveryResult | null> {
	const row = db
		.select()
		.from(discoveryRuns)
		.where(eq(discoveryRuns.id, request.runId))
		.get();
	if (!row) return null;
	const target:
		| {
				ip: string;
				port: number | null;
				host?: string;
				leadJson?: string | null;
		  }
		| undefined =
		"candidateId" in request.target
			? db
					.select({
						ip: discoveryCandidates.ip,
						port: discoveryCandidates.port,
						host: discoveryCandidates.host,
						leadJson: discoveryCandidates.leadJson,
					})
					.from(discoveryCandidates)
					.where(
						and(
							eq(discoveryCandidates.runId, request.runId),
							eq(discoveryCandidates.id, request.target.candidateId),
						),
					)
					.get()
			: db
					.select({
						ip: discoveryObservations.ip,
						port: discoveryObservations.port,
					})
					.from(discoveryObservations)
					.where(
						and(
							eq(discoveryObservations.runId, request.runId),
							eq(discoveryObservations.id, request.target.observationId),
						),
					)
					.get();
	if (!target?.port) return null;
	// The mode the name had when it was found: blocked never, an unknown upstream "/" only.
	const lead = target.leadJson
		? (JSON.parse(target.leadJson) as Lead)
		: undefined;
	const mode = lead?.probe;
	const upstreams = lead?.upstreams ?? [];
	const network = hostNetwork();
	const check = contactCheck(network);
	// The proxy and every upstream it passes this name on to, as the owner's lists stand now.
	for (const ip of [target.ip, ...upstreams]) {
		const refusal = check(ip);
		// An excepted upstream concerns this name alone; approving a range again cannot lift it.
		if (refusal?.exception && ip !== target.ip)
			throw new LookRefused(refusal.reason);
		if (refusal) throw new NotApproved(refusal.reason);
	}
	let refused: string | null = null;
	const run = toRun(row);
	if (mode === "blocked")
		throw new Error("This name leads outside the confirmed scope.");
	// Nothing says where an unknown upstream is: any address the owner ruled out may be it.
	if (
		mode === "root-only" &&
		options.ownerConfirmed &&
		contactExceptions().length > 0
	)
		throw new LookRefused();
	const writeFailed = new AbortController();
	let writeError: unknown;
	const result = await runFollowUp(
		{
			scope: run.scope,
			seeds: [],
			signal: AbortSignal.any([options.signal, writeFailed.signal]),
			transport: await guarded(options.transport, network, ({ reason }) => {
				refused ??= reason;
			}),
			budget: run.budget,
			runId: run.id,
			// The probe adds to the stored run; it never rewrites the run's own status.
			onEvent: (event) => {
				if (writeError || event.type === "run") return;
				try {
					persistEvent(run.id, event, request.fingerprint);
				} catch (error) {
					writeError = error;
					writeFailed.abort();
				}
			},
		},
		{
			ip: target.ip,
			port: target.port,
			fingerprint: request.fingerprint,
			...(target.host && { hostHeader: target.host }),
			...(mode === "root-only" &&
				!options.ownerConfirmed && { rootOnly: true }),
			...(upstreams.length > 0 && { upstreams }),
		},
	);
	if (writeError) {
		result.run.status = "failed";
		result.run.error =
			"The scan stopped because its results could not be saved.";
		try {
			saveRun({ ...run, status: "failed", error: result.run.error });
		} catch {
			// The database is the problem; the returned run still says failed.
		}
	}
	if (refused) throw new NotApproved(refused);
	return result;
}

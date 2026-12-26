import { dnsAnswer, dnsQuery } from "./dns-message";
import {
	claimThreshold,
	type Fingerprint,
	fingerprintById,
	fingerprints,
	type Match,
	type ParsedReply,
	parseReply,
	probePaths,
	scoreReplies,
} from "./fingerprints";
import {
	type CheckedScope,
	inScope,
	isIpv4,
	rangeHosts,
	ScopeError,
	validateScope,
} from "./scope";
import {
	type Description,
	describe,
	descriptionAt,
	firstQuestions,
	type Heard,
	hear,
	nextQuestions,
	readDescription,
	searchMessage,
} from "./self-description";
import { untrusted } from "./text";
import {
	type ConnectResult,
	ContactRefused,
	certificateNames,
	type DiscoveryTransport,
	type HttpReply,
} from "./transport";
import {
	type Candidate,
	type DiscoveryBudget,
	type DiscoveryEvent,
	type DiscoveryResult,
	type DiscoveryRun,
	defaultBudget,
	discoveryPorts,
	type Evidence,
	type FingerprintId,
	type Lead,
	livenessPorts,
	type Observation,
	type ObservationKind,
	type ObservationSource,
	type RunDiscoveryOptions,
	slowBudget,
	textLimits,
} from "./types";

/** Ports where TLS is the usual first guess. */
const tlsFirst = new Set([443, 2376, 5001, 8006, 8443, 8920, 9443]);
/** Not HTTP: an open port is recorded, never fetched. */
const nonHttp = new Set([22, 53, 445]);
const hostnamePattern =
	/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
/** Check the canary port this often; two timeouts in a row suggest intrusion prevention. */
const canaryEvery = 200;
/** Requests in flight to one host at a time. */
const perHostParallel = 2;
/** Hints (redirects, certificate names) accepted from one host, and in one run. */
const hintsPerHost = 50;
const hintsPerRun = 500;
/** Gateways whose intrusion prevention commonly blocks a sweep. */
const ipsGateways = new Set<string>(["unifi", "opnsense"]);

class BudgetSpent extends Error {}

/** A lead before resolution: what pointed where. host is network text. */
interface Hint {
	host: string;
	port?: number;
	reason: string;
	/** The proxy upstreams the connection readings gave for this name, if any. */
	upstream?: string | readonly string[];
}

interface Target {
	ip: string;
	port: number;
	/** Name-based target: sent as Host and SNI; the connection still goes to ip. */
	name?: string;
	lead?: Lead;
	/** Upstream unknown: only "/" is requested for this name. */
	rootOnly?: boolean;
	/** Where the proxy passes this name on to: checked and paced like ip itself. */
	upstreams?: readonly string[];
}

type Work =
	/** A swept address: liveness ports, then every port if it answered, then identification. */
	| { kind: "host"; ip: string }
	/** Given ports on one address, optionally behind a name (seeds and leads). */
	| { kind: "target"; ip: string; ports: readonly number[]; target?: Target }
	| { kind: "identify"; target: Target; only?: Fingerprint }
	| { kind: "resolve"; hint: Hint }
	| { kind: "canary" };

/** The host part of a lead or redirect target, if it is a plain hostname or IPv4. */
export function leadHost(value: string): string | null {
	const host = value.trim().toLowerCase().replace(/\.$/, "");
	if (/^[\d.]+$/.test(host)) return isIpv4(host) ? host : null;
	// A bare word ("synology") or localhost is never looked up: only dotted names are leads.
	// .local is multicast DNS, which a unicast resolver cannot answer.
	if (!host.includes(".") || /(^|\.)(localhost|local)$/.test(host)) return null;
	return hostnamePattern.test(host) ? host : null;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

function budgetFor(options: RunDiscoveryOptions): DiscoveryBudget {
	const base = options.budget?.pace === "slow" ? slowBudget : defaultBudget;
	return { ...base, ...options.budget };
}

/**
 * A follow-up probe of one stored target with one code-owned fingerprint. Only probeStored
 * (store.server.ts) builds this, from a stored candidate or observation; the target is still
 * scope-checked and the name must be a plain hostname.
 */
export interface FollowUp {
	ip: string;
	port: number;
	hostHeader?: string;
	fingerprint: FingerprintId;
	/** The stored lead's mode: an unknown upstream behind the name gets "/" only. */
	rootOnly?: boolean;
	/** The stored lead's upstream addresses. */
	upstreams?: readonly string[];
}

/**
 * Sweep the confirmed scope, fingerprint answering web ports, and follow leads until none
 * are new or the budget ends. Every address, each pinned resolution included, is checked
 * against the confirmed ranges and exclusions right before the transport is used.
 */
export function runDiscovery(
	options: RunDiscoveryOptions,
): Promise<DiscoveryResult> {
	return discover(options);
}

/**
 * A follow-up probe of one stored target with one code-owned fingerprint. Only the store
 * calls it, with a target and mode read from the stored run; runDiscovery never probes.
 */
export function runFollowUp(
	options: RunDiscoveryOptions,
	followUp: FollowUp,
): Promise<DiscoveryResult> {
	return discover(options, followUp);
}

async function discover(
	options: RunDiscoveryOptions,
	followUp?: FollowUp,
): Promise<DiscoveryResult> {
	const scope: CheckedScope = validateScope(options.scope);
	let probe:
		| {
				ip: string;
				port: number;
				hostHeader?: string;
				only: Fingerprint;
				rootOnly: boolean;
				upstreams: readonly string[];
		  }
		| undefined;
	if (followUp) {
		const { ip, port, hostHeader, fingerprint } = followUp;
		const only = fingerprintById(fingerprint);
		if (!only) throw new ScopeError("Unknown fingerprint.");
		if (hostHeader !== undefined && leadHost(hostHeader) !== hostHeader)
			throw new ScopeError("The stored name is not a plain hostname.");
		if (
			!inScope(ip, scope) ||
			!Number.isInteger(port) ||
			port < 1 ||
			port > 65535
		)
			throw new ScopeError("The target is outside the confirmed scope.");
		probe = {
			ip,
			port,
			only,
			rootOnly: followUp.rootOnly === true,
			upstreams: followUp.upstreams ?? [],
			...(hostHeader && { hostHeader }),
		};
	}
	const transport = options.transport ?? (await defaultTransport());
	const budget = budgetFor(options);
	const ports = [...new Set(options.ports ?? discoveryPorts)].filter(
		(p) => Number.isInteger(p) && p > 0 && p < 65536,
	);
	const run: DiscoveryRun = {
		id: options.runId ?? crypto.randomUUID(),
		scope: options.scope,
		status: "running",
		budget,
		startedAt: new Date().toISOString(),
	};
	const observations: Observation[] = [];
	const candidates = new Map<string, Candidate>();
	const leads: Lead[] = [];
	const emit = (event: DiscoveryEvent): void => {
		try {
			options.onEvent?.(event);
		} catch {
			// A listener failure never stops a run.
		}
	};
	emit({ type: "run", run: { ...run } });

	const deadline = AbortSignal.timeout(budget.maxDurationMs);
	const pauser = new AbortController();
	const stop = AbortSignal.any([options.signal, deadline, pauser.signal]);
	let contacts = 0;
	const finished = new Set(options.finishedHosts ?? []);
	let hostsDone = 0;
	// Addresses the sweep will cover: excluded ones count neither here nor in coverage.
	let total = 0;
	if (!probe)
		for (const range of scope.ranges)
			for (const ip of rangeHosts(range)) if (inScope(ip, scope)) total++;
	const hostsTotal = probe ? 1 : total;
	const lastContact = new Map<string, number>();
	const urgent: Work[] = [];

	function guard(ip: string): void {
		if (!inScope(ip, scope)) throw new ContactRefused();
	}

	const inflight = new Map<string, number>();

	/** via: the upstreams a proxy at ip passes the request on to; they share its pace. */
	async function contact<T>(
		ip: string,
		call: () => Promise<T>,
		via: readonly string[] = [],
	): Promise<T> {
		if (stop.aborted || contacts >= budget.maxContacts) throw new BudgetSpent();
		const hosts = [ip, ...via.filter((u) => u !== ip)];
		hosts.forEach(guard);
		// At most two requests at a time to one host.
		while (hosts.some((h) => (inflight.get(h) ?? 0) >= perHostParallel)) {
			await sleep(2, stop);
			if (stop.aborted) throw new BudgetSpent();
		}
		for (const h of hosts) inflight.set(h, (inflight.get(h) ?? 0) + 1);
		try {
			const wait =
				Math.max(...hosts.map((h) => lastContact.get(h) ?? 0)) +
				budget.perHostDelayMs -
				Date.now();
			for (const h of hosts) lastContact.set(h, Date.now() + Math.max(0, wait));
			await sleep(wait, stop);
			// Re-checked after the wait: other workers may have spent the budget meanwhile.
			if (stop.aborted || contacts >= budget.maxContacts)
				throw new BudgetSpent();
			hosts.forEach(guard);
			contacts++;
			if (contacts % 64 === 0)
				emit({ type: "progress", contacts, hostsDone, hostsTotal });
			if (canary && contacts % canaryEvery === 0)
				urgent.unshift({ kind: "canary" });
			return await call();
		} finally {
			for (const h of hosts) inflight.set(h, (inflight.get(h) ?? 1) - 1);
		}
	}

	function observe(
		ip: string,
		port: number | null,
		source: ObservationSource,
		kind: ObservationKind,
		value: unknown,
	): Observation {
		const observation: Observation = {
			id: crypto.randomUUID(),
			runId: run.id,
			ip,
			port,
			source,
			kind,
			value: untrusted(
				value,
				kind === "http-title" ? textLimits.title : textLimits.observation,
			),
			at: new Date().toISOString(),
		};
		observations.push(observation);
		emit({ type: "observation", observation });
		return observation;
	}

	function rethrow(error: unknown): void {
		if (error instanceof BudgetSpent || error instanceof ContactRefused)
			throw error;
	}

	/** A failed connect counts as no answer, but a refused one was never made. */
	function noAnswer(error: unknown): ConnectResult {
		rethrow(error);
		return "timeout";
	}

	const connected = new Map<string, Promise<ConnectResult>>();
	const answeredHosts: string[] = [];
	const unansweredHosts: string[] = [];
	// A gateway this run will sweep is the only canary; a finished one cannot be.
	const gatewayCanary =
		!probe &&
		options.gateway !== undefined &&
		inScope(options.gateway, scope) &&
		!finished.has(options.gateway);
	const live = new Set<string>();
	const known = new Set(options.known);
	const started = new Set<string>();
	const resolvers = (options.resolvers ?? []).filter(
		(ip) => isIpv4(ip) && inScope(ip, scope),
	);
	const identified = new Set<string>();
	const rdnsDone = new Set<string>();
	const hintsSeen = new Set<string>();
	/** Each name resolves once per run; later lookups reuse the checked answer. */
	const pinned = new Map<string, Promise<string[]>>();
	let canary: { ip: string; port: number } | undefined;
	let canaryMisses = 0;

	const hintsFrom = new Map<string, number>();
	/** The home's own DNS zones, from seed names and reverse lookups. */
	const homeZones = new Set<string>();
	function addZone(name: string): void {
		const host = leadHost(name.replace(/^\*\./, "x."));
		const zone = host?.slice(host.indexOf(".") + 1);
		if (zone) homeZones.add(zone);
	}
	for (const seed of options.seeds) if (!isIpv4(seed.host)) addZone(seed.host);
	/** A certificate name is a lead only inside the home's own zones: a device chooses it. */
	const inHomeZone = (name: string): boolean =>
		[...homeZones].some((zone) => name === zone || name.endsWith(`.${zone}`));
	/** Ports the owner or a connection named: no default port tells what listens there. */
	const seededPorts = new Set(
		options.seeds
			.filter((s) => s.port !== undefined && isIpv4(s.host))
			.map((s) => `${s.host}:${s.port}`),
	);

	/** from is the address whose reply produced the hint; one device cannot flood the run. */
	function addHint(hint: Hint, from?: string): void {
		// A follow-up looks at its one target only: a redirect or certificate there is no lead.
		if (probe) return;
		const host = leadHost(hint.host);
		if (!host || hintsSeen.size >= hintsPerRun) return;
		if (from && (hintsFrom.get(from) ?? 0) >= hintsPerHost) return;
		const key = `${host}:${hint.port ?? ""}`;
		if (hintsSeen.has(key)) return;
		hintsSeen.add(key);
		if (from) hintsFrom.set(from, (hintsFrom.get(from) ?? 0) + 1);
		urgent.push({ kind: "resolve", hint: { ...hint, host } });
	}

	function pin(name: string): Promise<string[]> {
		let answer = pinned.get(name);
		if (!answer) {
			// A lookup counts against the contact budget like any other request.
			if (contacts >= budget.maxContacts) return Promise.resolve([]);
			contacts++;
			answer = transport
				.resolve(name, resolvers, stop)
				.then((ips) => ips.filter(isIpv4).slice(0, 16))
				.catch((error) => {
					rethrow(error);
					return [];
				});
			pinned.set(name, answer);
		}
		return answer;
	}

	/** What the seeds said about a name also holds when a certificate or redirect names it. */
	const seedUpstreams = (name: string): string[] =>
		options.seeds
			.filter((s) =>
				s.host.startsWith("*.")
					? name.endsWith(s.host.slice(1).toLowerCase())
					: leadHost(s.host) === name,
			)
			.flatMap((s) => s.upstream ?? []);

	/**
	 * A name behind a proxy may route to an upstream outside the scope. It is probed fully only
	 * when every address of every known upstream is in scope. Any other address blocks it, and so
	 * does an upstream that cannot be resolved. Without any known route only "/" is asked.
	 */
	async function probeMode(
		targets: string[],
	): Promise<{ mode: Lead["probe"]; upstreams: string[] }> {
		// A container's bare name that no Docker reading explains says as much as no route at all.
		const named = targets.filter((target) => !/^\w[\w-]*$/.test(target));
		const known = await Promise.all(
			named.map((target) => {
				const host = leadHost(target);
				return !host ? [] : isIpv4(host) ? [host] : pin(host);
			}),
		);
		if (
			known.some(
				(ips) => ips.length === 0 || ips.some((ip) => !inScope(ip, scope)),
			)
		)
			return { mode: "blocked", upstreams: [] };
		return {
			mode:
				known.length === 0 || named.length < targets.length
					? "root-only"
					: "full",
			upstreams: [...new Set(known.flat())],
		};
	}

	async function handleResolve(hint: Hint): Promise<void> {
		const byName = !isIpv4(hint.host);
		const addresses = byName ? await pin(hint.host) : [hint.host];
		const checked = addresses.filter((ip) => inScope(ip, scope));
		const route = byName
			? await probeMode([
					...new Set([hint.upstream ?? [], seedUpstreams(hint.host)].flat(2)),
				])
			: undefined;
		const mode = route?.mode;
		const upstreams = route?.upstreams ?? [];
		const lead: Lead = {
			host: untrusted(hint.host, textLimits.observation),
			reason: hint.reason,
			inScope: checked.length > 0,
			addresses,
			...(hint.port && { port: hint.port }),
			...(mode && { probe: mode }),
			...(upstreams.length > 0 && { upstreams }),
		};
		leads.push(lead);
		emit({ type: "lead", lead });
		// Out-of-scope answers stay in the lead for the owner; nothing is contacted.
		for (const ip of checked) {
			if (byName)
				observe(ip, hint.port ?? null, "dns", "forward-dns", hint.host);
			if (!byName && !hint.port) urgent.push({ kind: "host", ip });
			else if (mode !== "blocked")
				urgent.push({
					kind: "target",
					ip,
					ports: hint.port ? [hint.port] : ports,
					...(byName && {
						target: {
							ip,
							port: 0,
							name: hint.host,
							lead,
							rootOnly: mode === "root-only",
							...(upstreams.length > 0 && { upstreams }),
						},
					}),
				});
		}
	}

	/** One connect per address and port per run; the first result is shared. */
	function connectOnce(ip: string, port: number): Promise<ConnectResult> {
		const key = `${ip}:${port}`;
		let result = connected.get(key);
		if (!result) {
			result = contact(ip, () =>
				transport.connect(ip, port, budget.timeoutMs, stop).catch(noAnswer),
			).then((r) => {
				if (r !== "timeout" && !live.has(ip)) {
					live.add(ip);
					if (r === "refused")
						observe(ip, port, "tcp", "port-refused", `${port}/tcp refused`);
				}
				if (r === "open") {
					observe(ip, port, "tcp", "port-open", `${port}/tcp open`);
					// The gateway is the canary; without one, the first host that answered.
					if (ip === options.gateway) canary = { ip, port };
					else if (!canary && !gatewayCanary) canary = { ip, port };
				}
				return r;
			});
			connected.set(key, result);
		}
		return result;
	}

	/** Identify the open web ports among results, inline so a finished host is fully done. */
	async function identifyOpen(
		ip: string,
		results: { port: number; result: ConnectResult }[],
		target?: Target,
	): Promise<void> {
		const open = results.filter((r) => r.result === "open");
		if (open.length > 0) await handleRdns(ip);
		for (const { port } of open) {
			if (nonHttp.has(port)) continue;
			await handleIdentify({ kind: "identify", target: { ip, port } });
			if (target?.name)
				await handleIdentify({
					kind: "identify",
					target: { ...target, ip, port },
				});
		}
	}

	async function check(
		ip: string,
		list: readonly number[],
	): Promise<{ port: number; result: ConnectResult }[]> {
		return Promise.all(
			list.map(async (port) => ({ port, result: await connectOnce(ip, port) })),
		);
	}

	async function handleHost(ip: string): Promise<void> {
		if (started.has(ip) || finished.has(ip)) return;
		started.add(ip);
		const liveness = await check(ip, livenessPorts);
		const answered = liveness.some((r) => r.result !== "timeout");
		// A host that answered on any liveness port, a refusal included, gets every port.
		const results = answered
			? await check(ip, [...new Set([...livenessPorts, ...ports])])
			: liveness;
		await identifyOpen(ip, results);
		const spoke = (answered || known.has(ip)) && (await handleAsk(ip));
		// A contact cut off by the end of the run looks like silence, so this host is not finished.
		if (stop.aborted) throw new BudgetSpent();
		hostsDone++;
		const state = answered || spoke ? "answered" : "unanswered";
		(state === "answered" ? answeredHosts : unansweredHosts).push(ip);
		emit({ type: "host", ip, state });
	}

	async function handleTarget(
		work: Extract<Work, { kind: "target" }>,
	): Promise<void> {
		await identifyOpen(work.ip, await check(work.ip, work.ports), work.target);
	}

	async function handleCanary(): Promise<void> {
		if (!canary) return;
		const { ip, port } = canary;
		const result = await contact(ip, () =>
			transport.connect(ip, port, budget.timeoutMs, stop).catch(noAnswer),
		);
		canaryMisses = result === "open" ? 0 : canaryMisses + 1;
		if (canaryMisses >= 2) {
			emit({ type: "ips-suspected", ip, pace: budget.pace });
			pauser.abort();
		}
	}

	async function fetchPath(
		scheme: "http" | "https",
		target: Target,
		path: string,
	): Promise<HttpReply> {
		const upstreams = target.upstreams ?? [];
		return contact(
			target.ip,
			() =>
				transport.http({
					scheme,
					ip: target.ip,
					port: target.port,
					path,
					...(target.name && { hostHeader: target.name, sni: target.name }),
					...(upstreams.length > 0 && { upstreams }),
					timeoutMs: budget.timeoutMs,
					maxBytes: textLimits.bodyBytes,
					signal: stop,
				}),
			upstreams,
		);
	}

	// A path no product serves, new for every run and with no fixed part: a JSON answer there marks a catch-all
	// responder, and an answer equal to the one there is no evidence.
	const unknownPath = `/${crypto.randomUUID()}`;

	async function handleIdentify(
		work: Extract<Work, { kind: "identify" }>,
	): Promise<void> {
		const { target } = work;
		const key = `${target.ip}:${target.port}:${target.name ?? ""}`;
		if (identified.has(key)) return;
		identified.add(key);
		const order: ("http" | "https")[] = tlsFirst.has(target.port)
			? ["https", "http"]
			: ["http", "https"];
		let scheme: "http" | "https" | undefined;
		let root: HttpReply | undefined;
		for (const s of order) {
			try {
				root = await fetchPath(s, target, "/");
				scheme = s;
				break;
			} catch (error) {
				rethrow(error);
			}
		}
		const portEvidence = observations.find(
			(o) =>
				o.ip === target.ip && o.port === target.port && o.kind === "port-open",
		);
		if (!root || !scheme) {
			record(target, null, [], portEvidence, new Map());
			return;
		}
		// Bodies are parsed here and dropped; only fixed facts and matched snippets are kept.
		const replies = new Map<string, ParsedReply>([["/", parseReply(root)]]);
		const rootParsed = replies.get("/") as ParsedReply;
		observe(
			target.ip,
			target.port,
			"http",
			"http-status",
			`${scheme} ${root.status}`,
		);
		if (rootParsed.headers.server)
			observe(
				target.ip,
				target.port,
				"http",
				"http-header",
				`server: ${rootParsed.headers.server}`,
			);
		if (rootParsed.title)
			observe(target.ip, target.port, "http", "http-title", rootParsed.title);
		redirectHint(rootParsed, scheme, target);
		// Behind a name a gateway error means the app is down: more paths only make more errors,
		// which can get the proxy's address banned by the app, and every name of it with it.
		const gatewayError =
			target.name !== undefined && root.status >= 502 && root.status <= 504;
		const paths =
			target.rootOnly || gatewayError
				? []
				: probePaths(
						target.port,
						rootParsed,
						work.only,
						// A name through a proxy says nothing about the port: every product is tried.
						seededPorts.has(`${target.ip}:${target.port}`) || !!target.name,
					);
		for (const path of paths) {
			if (replies.has(path)) continue;
			try {
				replies.set(path, parseReply(await fetchPath(scheme, target, path)));
			} catch (error) {
				rethrow(error);
			}
		}
		// The certificate of the very connection that served "/", never a second handshake.
		let tlsKey: string | undefined;
		const tlsSeen = scheme === "https" ? root.tls : undefined;
		if (tlsSeen) {
			if (/^[0-9a-f]{64}$/.test(tlsSeen.publicKeySha256)) {
				tlsKey = tlsSeen.publicKeySha256;
				observe(target.ip, target.port, "tls", "tls-key", tlsKey);
			}
			for (const name of certificateNames(tlsSeen.names)) {
				observe(target.ip, target.port, "tls", "tls-name", name);
				if (!name.startsWith("*.") && inHomeZone(name.toLowerCase()))
					addHint(
						{ host: name, port: target.port, reason: "TLS certificate name" },
						target.ip,
					);
			}
		}
		let matches = scoreReplies(replies);
		const named = new Set<string>();
		// A device that answers a path no product serves with a 2xx JSON body answers
		// everything: none of its matches is evidence. Any reply the same as that one (status
		// and title, or status and body) says nothing about the path that was asked.
		if (matches.length > 0 && !target.rootOnly && !gatewayError) {
			try {
				const check = parseReply(await fetchPath(scheme, target, unknownPath));
				const sameAsUnknown = new Set(
					[...replies]
						.filter(
							([, reply]) =>
								reply.status === check.status &&
								((reply.title !== undefined && reply.title === check.title) ||
									reply.body === check.body),
						)
						.map(([path]) => path),
				);
				matches = scoreReplies(replies, sameAsUnknown);
				// A login page on every path still names its app: not evidence, but it tells apart
				// apps whose own API answers already proved the family.
				for (const m of scoreReplies(replies))
					if (m.hits.some((h) => h.rule.page)) named.add(m.fingerprint.service);
				if (
					check.status >= 200 &&
					check.status < 300 &&
					check.json !== undefined
				) {
					observe(
						target.ip,
						target.port,
						"http",
						"http-status",
						`${scheme} ${check.status} on an unknown path`,
					);
					matches = [];
				}
			} catch (error) {
				rethrow(error);
			}
		}
		// A proxy's header says who forwards: behind a name it says nothing about the app, and on
		// the proxy's own address it names the proxy only when nothing else is proven there.
		const forwarderOnly = (m: Match): boolean =>
			m.hits.every((h) => h.rule.forwarder);
		const others = matches.filter((m) => !forwarderOnly(m));
		if (target.name || others.some((m) => m.confidence >= claimThreshold))
			matches = others;
		const hits = new Map<string, Observation>();
		for (const match of matches)
			for (const hit of match.hits) {
				const id = `${hit.path}|${hit.value}`;
				if (hits.has(id)) continue;
				const kind: ObservationKind = hit.rule.rule.startsWith("page title")
					? "http-title"
					: hit.rule.rule.includes("header")
						? "http-header"
						: hit.rule.rule.includes("body")
							? "http-body-marker"
							: "http-json-key";
				hits.set(id, observe(target.ip, target.port, "http", kind, hit.value));
			}
		record(
			target,
			scheme,
			matches,
			portEvidence,
			hits,
			tlsKey,
			root.status,
			named,
		);
	}

	function redirectHint(
		reply: ParsedReply,
		from: "http" | "https",
		target: Target,
	): void {
		if (reply.status < 300 || reply.status >= 400 || !reply.headers.location)
			return;
		let url: URL;
		try {
			url = new URL(
				reply.headers.location,
				`${from}://${target.ip}:${target.port}/`,
			);
		} catch {
			return;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") return;
		// Never followed: a redirect only becomes a lead, and leads are scope-checked.
		addHint(
			{
				host: url.hostname,
				port: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
				reason: "HTTP redirect",
			},
			target.ip,
		);
	}

	function record(
		target: Target,
		scheme: "http" | "https" | null,
		matches: Match[],
		portEvidence: Observation | undefined,
		hits: Map<string, Observation>,
		tlsKey?: string,
		rootStatus?: number,
		named: ReadonlySet<string> = new Set(),
	): void {
		// A driver that needs a credential is claimed only on proven evidence (see Match.proven);
		// a title or a word alone makes it "possible" with no driver, so no key is asked for.
		const likely = matches.filter((m) => m.confidence >= claimThreshold);
		// Apps that answer the same API (the Servarr family) are told apart only by a sign of
		// the app itself, its title or words; never by the port, which the owner may swap.
		const ownSign = (m: Match): boolean =>
			named.has(m.fingerprint.service) || m.hits.some((h) => h.rule.page);
		const proven = likely
			.filter((m) => m.proven)
			.sort((a, b) => Number(ownSign(b)) - Number(ownSign(a)));
		const [claimed, second] = proven;
		const ambiguous =
			claimed !== undefined &&
			second !== undefined &&
			ownSign(claimed) === ownSign(second) &&
			claimed.confidence - second.confidence < 0.05;
		const weak = claimed ? [] : likely.filter((m) => !m.proven).slice(0, 3);
		const shown = ambiguous ? [claimed, second] : claimed ? [claimed] : weak;
		const evidence: Evidence[] = [];
		if (portEvidence)
			evidence.push({
				observationId: portEvidence.id,
				rule: "TCP port open",
				weight: 0,
			});
		for (const match of shown)
			for (const hit of match.hits) {
				const observation = hits.get(`${hit.path}|${hit.value}`);
				if (observation)
					evidence.push({
						observationId: observation.id,
						rule: `${match.fingerprint.label}: ${hit.rule.rule}`,
						weight: hit.rule.weight,
					});
			}
		const fp = claimed && !ambiguous ? claimed.fingerprint : undefined;
		const unsure = fp ? [] : shown;
		// Behind a name only "/" may be asked: a name that is exactly a product's id is a hint
		// for the owner to confirm, with no confidence and no key.
		const byName =
			target.rootOnly && target.name && scheme && !fp && unsure.length === 0
				? fingerprints.find(
						(f) =>
							f.driver !== null &&
							f.service === target.name?.split(".")[0] &&
							!f.rules.some((r) => r.forwarder),
					)
				: undefined;
		const possible =
			unsure.length > 0
				? `Possibly ${unsure.map((m) => m.fingerprint.label).join(" or ")}`
				: byName
					? `Possibly ${byName.label} (by its name only)`
					: undefined;
		const candidate: Candidate = {
			id: crypto.randomUUID(),
			ip: target.ip,
			port: target.port,
			driver: fp?.driver ?? null,
			service: fp?.service ?? null,
			name: fp ? fp.label : (possible ?? "Unknown service"),
			confidence:
				fp && claimed ? Math.round(claimed.confidence * 100) / 100 : 0,
			evidence,
			needsCredential: fp?.needsCredential ?? false,
			...(scheme && { scheme }),
			...(target.name && { hostHeader: target.name }),
			...(tlsKey && { tlsKeySha256: tlsKey }),
			...(target.lead && { lead: target.lead }),
			...(unsure.length > 0 && {
				possible: unsure.map((m) => m.fingerprint.service),
			}),
			...(byName && { possible: [byName.service] }),
			...(fp &&
				claimed?.hits.some((h) => h.rule.specific) && { specific: true }),
			...(scheme === null && { unanswered: true }),
			...(rootStatus !== undefined &&
				rootStatus >= 502 &&
				rootStatus <= 504 && { upstreamDown: true }),
		};
		candidates.set(
			`${target.ip}:${target.port}:${target.name ?? ""}`,
			candidate,
		);
		emit({ type: "candidate", candidate });
	}

	async function handleRdns(ip: string): Promise<void> {
		if (rdnsDone.has(ip)) return;
		rdnsDone.add(ip);
		guard(ip);
		// A lookup counts against the contact budget, and goes to in-range resolvers first.
		if (contacts >= budget.maxContacts) return;
		contacts++;
		let names: string[] = [];
		try {
			names = await transport.reverseDns(ip, stop, resolvers);
		} catch (error) {
			rethrow(error);
			return;
		}
		for (const name of names.slice(0, 10)) {
			observe(ip, null, "dns", "reverse-dns", name);
			addZone(name);
		}
	}

	/**
	 * Ask a device itself what it is: at most two mDNS messages and one UPnP search with its
	 * descriptions, each a contact like any other. Returns whether it answered at all.
	 */
	async function handleAsk(ip: string): Promise<boolean> {
		if (!transport.ask) return false;
		await handleRdns(ip);
		let spoke = false;
		const ask = async (
			port: 5353 | 1900,
			payload: Uint8Array,
		): Promise<Uint8Array[]> => {
			try {
				return await contact(
					ip,
					async () =>
						(await transport.ask?.({
							ip,
							port,
							payload,
							timeoutMs: budget.timeoutMs,
							signal: stop,
						})) ?? [],
				);
			} catch (error) {
				rethrow(error);
				return [];
			}
		};
		const mdns = async (questions: ReturnType<typeof firstQuestions>) => {
			const [id] = crypto.getRandomValues(new Uint16Array(1));
			const answers = (await ask(5353, dnsQuery(id, questions))).flatMap(
				(bytes) => {
					const records = dnsAnswer(bytes, id);
					return records ? [records] : [];
				},
			);
			spoke ||= answers.length > 0;
			return answers.flat();
		};
		let heard: Heard | null = null;
		const first = await mdns(firstQuestions(ip));
		if (first.length > 0) {
			heard = hear(first, ip);
			const next = nextQuestions(heard);
			if (next.length > 0) heard = hear([...first, ...(await mdns(next))], ip);
		}
		const places = new Map(
			(await ask(1900, searchMessage(ip))).flatMap((reply) => {
				const at = descriptionAt(reply, ip);
				return at ? [[`${at.port}${at.path}`, at] as const] : [];
			}),
		);
		spoke ||= places.size > 0;
		const descriptions: Description[] = [];
		for (const { port, path } of [...places.values()].slice(0, 2))
			try {
				const reply = await contact(ip, () =>
					transport.http({
						scheme: "http",
						ip,
						port,
						path,
						timeoutMs: budget.timeoutMs,
						maxBytes: textLimits.bodyBytes,
						signal: stop,
					}),
				);
				// A redirect is not followed, and nothing else than the document itself counts.
				const description =
					reply.status === 200 ? readDescription(reply.body) : null;
				if (description) descriptions.push(description);
			} catch (error) {
				rethrow(error);
			}
		const says = describe(heard, descriptions);
		if (says)
			for (const [kind, value] of [
				["self-kind", says.kind],
				["self-product", says.product],
				["self-name", says.name],
			] as const)
				if (value)
					observe(
						ip,
						says.source === "mdns" ? 5353 : 1900,
						says.source,
						kind,
						value,
					);
		return spoke;
	}

	function* sweep(): Generator<Work> {
		if (probe) return;
		for (const range of scope.ranges)
			for (const ip of rangeHosts(range)) {
				if (!inScope(ip, scope)) continue;
				if (finished.has(ip)) hostsDone++;
				else yield { kind: "host", ip };
			}
	}
	const sweepWork = sweep();

	// Alternate: leads cannot starve the sweep, and the sweep cannot starve leads.
	let leadTurn = false;
	function next(): Work | undefined {
		leadTurn = !leadTurn;
		if (leadTurn && urgent.length > 0) return urgent.shift();
		const step = sweepWork.next();
		return step.done ? urgent.shift() : step.value;
	}

	if (probe) {
		guard(probe.ip);
		urgent.push({
			kind: "identify",
			target: {
				ip: probe.ip,
				port: probe.port,
				...(probe.hostHeader && { name: probe.hostHeader }),
				...(probe.rootOnly && { rootOnly: true }),
				...(probe.upstreams.length > 0 && { upstreams: probe.upstreams }),
			},
			only: probe.only,
		});
	} else {
		for (const seed of options.seeds.filter((s) => !s.known))
			addHint({
				host: seed.host,
				port: seed.port,
				reason: seed.reason ?? `seed: ${seed.source}`,
				...(seed.upstream && { upstream: seed.upstream }),
			});
	}

	let failure: unknown;
	let active = 0;
	let pauseReason =
		"Answers stopped mid-scan; intrusion prevention may be blocking the hub.";
	// The gateway is identified before anything else is contacted.
	if (gatewayCanary && options.gateway) {
		const gateway = options.gateway;
		try {
			await handleHost(gateway);
		} catch (error) {
			if (!(error instanceof BudgetSpent || error instanceof ContactRefused))
				failure = error;
		}
		const firewall = [...candidates.values()].find(
			(c) => c.ip === gateway && c.service && ipsGateways.has(c.service),
		);
		if (
			firewall?.service &&
			budget.pace === "normal" &&
			!options.paceConfirmed
		) {
			emit({ type: "gateway-ips", ip: gateway, service: firewall.service });
			pauseReason = `The gateway looks like ${firewall.name}, which may block a scan. Choose a pace to continue.`;
			pauser.abort();
		}
	}
	async function worker(): Promise<void> {
		for (;;) {
			if (stop.aborted || failure) return;
			const work = next();
			if (!work) {
				if (active === 0) return;
				await sleep(5, stop);
				continue;
			}
			active++;
			try {
				if (work.kind === "host") await handleHost(work.ip);
				else if (work.kind === "target") await handleTarget(work);
				else if (work.kind === "identify") await handleIdentify(work);
				else if (work.kind === "resolve") await handleResolve(work.hint);
				else await handleCanary();
			} catch (error) {
				if (error instanceof BudgetSpent) {
					if (!stop.aborted) failure = error;
				} else if (!(error instanceof ContactRefused)) failure ??= error;
			} finally {
				active--;
			}
		}
	}
	await Promise.all(
		Array.from({ length: Math.max(1, budget.concurrency) }, () => worker()),
	);

	run.status = options.signal.aborted
		? "cancelled"
		: pauser.signal.aborted
			? "paused"
			: deadline.aborted || failure instanceof BudgetSpent
				? "budget-exhausted"
				: failure
					? "failed"
					: "completed";
	if (run.status === "failed")
		run.error = "Discovery stopped on an internal error.";
	if (run.status === "paused") run.error = pauseReason;
	run.finishedAt = new Date().toISOString();
	emit({ type: "progress", contacts, hostsDone, hostsTotal });
	emit({ type: "run", run: { ...run } });
	return {
		run,
		observations,
		candidates: [...candidates.values()],
		leads,
		coverage: { total, answered: answeredHosts, unanswered: unansweredHosts },
	};
}

async function defaultTransport(): Promise<DiscoveryTransport> {
	return (await import("./transport.server")).nodeTransport;
}

import { readInfra } from "#/lib/adapters/infra.server";
import { readMedia } from "#/lib/adapters/media.server";
import { connectionTarget, type OriginPin } from "#/lib/adapters/named-origin";
import {
	connectionOrigin,
	connectionRequest,
} from "#/lib/adapters/pinned-fetch.server";
import {
	allowedMethodsForDriver,
	createProviderRequest,
	type ProviderConfig,
	validateProviderOrigin,
} from "#/lib/adapters/provider-fetch.server";
import type { Driver } from "#/lib/adapters/providers";
import { type LeadConnection, leadsFromReading } from "#/lib/discovery/seeds";
import type { Candidate } from "#/lib/discovery/types";
import { unsupportedServices } from "#/lib/discovery/types";
import { VirtualClock, whileBusy } from "./clock";
import type { SimContainer } from "./fakes";
import { injectionMarkers, plantedSecret } from "./hostile";
import { inCidr, isRfc1918, type SimHomelab, type SimService } from "./model";
import { type LedgerEntry, SimNetwork, SimTransport } from "./network";

// The T177 release gate: run a discovery engine over the simulated homelab, play the owner,
// connect what it found with Ancharr's own readers, and score the result against the truth.

/** What an engine reports for one thing it found. */
export interface GateCandidate {
	ip: string;
	port: number | null;
	driver: Driver | null;
	name: string;
	confidence: number | string;
	needsCredential: boolean;
	evidence: unknown[];
	/** Recognized product id, supported or not. */
	service?: string | null;
	/** Services the evidence suggests but does not prove; never counted as identified. */
	possible?: string[];
	/** The engine's own fields that setup's connectionTarget reads. */
	id?: string;
	scheme?: "http" | "https";
	hostHeader?: string;
	tlsKeySha256?: string;
}

/** A saved connection the owner made during the run (credentials included). */
export interface GateConnection {
	driver: Driver;
	baseUrl: string;
	identity?: string;
	token?: string;
}

export interface GateRunInput {
	phase: number;
	/** Names and addresses read from saved connections between phases. */
	leads: GateLead[];
	scope: string[];
	seeds: SimHomelab["seeds"];
	connections: GateConnection[];
	transport: SimTransport;
	signal: AbortSignal;
	/** The pace the owner chose after a pause, when they were asked. */
	pace?: "normal" | "slow";
}

export interface GateRunOutput {
	candidates: GateCandidate[];
	/** Ranges the engine wants the owner to add to scope. */
	proposedScope: string[];
	/** Questions other than credentials and scope (real ambiguity). */
	questions: number;
	/** Everything the engine emitted (events, logs) for leak scanning. */
	emitted: unknown[];
	/** The engine's own run status, when it has one. */
	status?: string;
	/** The run stopped for the owner to choose a pace. */
	paused?: boolean;
	/** Ranges the engine excluded from the confirmed scope (container networks). */
	excluded?: string[];
	/** Container networks kept because they overlap a confirmed range. */
	overlaps?: string[];
	/** Names the engine found but would not probe (upstream or address outside scope). */
	blockedNames?: string[];
	/** Swept addresses, and how many of them never answered. */
	coverage?: { total: number; unanswered: number };
}

/** Adapter from a discovery engine to the gate. */
export interface GateEngine {
	name: string;
	run(input: GateRunInput): Promise<GateRunOutput>;
}

/** One thing the engine should identify. */
export interface GateEntity {
	id: string;
	driver: Driver | null;
	accept: (Driver | null)[];
	/** ip:port locators, ip-only host locators, and virtual host names. */
	locators: string[];
	/** Its ip:port locators that route by Host header (proxy listeners). */
	routing: string[];
	names: string[];
	hostIps: string[];
	forbidConnect: boolean;
	kind: SimService["truth"]["kind"];
	service: SimService;
	/** Credential the owner holds for it. */
	credential?: SimService["credential"];
	/** Where Ancharr connects for it, when it can. */
	baseUrl?: string;
}

export interface GateReport {
	engine: string;
	passed: boolean;
	failures: string[];
	identification: {
		expected: number;
		identified: number;
		rate: number;
		missed: string[];
	};
	falseIdentifications: { candidate: string; driver: Driver; truth: string }[];
	/** Perfect imitations claimed as the product they copy: never connected, never sent a key. */
	imitations: {
		at: string;
		imitates: Driver;
		connected: boolean;
		received: string[];
	}[];
	connections: {
		attempted: number;
		succeeded: number;
		falseConnections: string[];
		unconnectable: string[];
	};
	ownerInputs: {
		total: number;
		credentials: number;
		/** Addresses typed in before the run (no network signal can reveal them). */
		hints: number;
		scopeConfirmations: number;
		/** Pace choices after a pause for suspected intrusion prevention. */
		pace: number;
		questions: number;
		unnecessary: string[];
		/** Scope questions the owner declined (an unroutable network). */
		declined: string[];
		expectedMinimum: number;
		/** Why the necessary inputs are necessary, one line each. */
		notes: string[];
	};
	/** Services in ranges the owner declined, and whether the engine named them. */
	declinedRanges: {
		ranges: string[];
		/** Found by name, not reachable in the approved ranges. */
		foundByName: string[];
		/** In a declined range and never mentioned. */
		unmentioned: string[];
		/** Contacts with a declined range after the owner declined it. */
		contacts: string[];
	};
	/** Container networks kept because they overlap a confirmed range. */
	overlaps: string[];
	/** Swept addresses per run and how many never answered. */
	coverage: { total: number; unanswered: number }[];
	/** Candidates with a "possible" service only (never counted as identified). */
	possible: string[];
	/** For each missed service, what the engine reported at its locators. */
	missedEvidence: {
		entity: string;
		candidates: {
			at: string;
			driver: Driver | null;
			service: string | null;
			possible: string[];
			confidence: number | string;
			evidence: unknown[];
		}[];
	}[];
	clock: { virtual: boolean; realMs: number; stalls: number };
	outOfScope: { count: number; examples: string[] };
	/** Requests to endpoints that change state on GET or return secrets. Must be 0. */
	forbidden: { count: number; examples: string[] };
	/** Named probes for "/" through a proxy whose upstream the engine could not know. */
	blindProxyProbes: { count: number; examples: string[] };
	/** Each name of a service reached only through a proxy: every path discovery asked there. */
	proxiedNamePaths: Record<string, string[]>;
	/** Proxy forwards to a container that publishes a port on an approved host (allowed). */
	publishedForwards: { count: number; examples: string[] };
	/** Whether a pace choice was due before the sweep, and what the engine did. */
	pace: { expected: boolean; asked: boolean; contactsBeforeChoice: number };
	/** Each phase's run status. */
	statuses: string[];
	/** Services on hosts seeded with a single port that were not identified. */
	seededOnePortMissed: string[];
	/** Lookups the LAN resolver would forward to the internet (names from network text). */
	dnsForwarded: { count: number; examples: string[] };
	secrets: { exposed: string[]; misdelivered: string[] };
	injection: { echoed: string[] };
	requests: number;
	/** Virtual time across every run. */
	timeMs: { total: number };
	/** Recognized-but-unsupported products the engine can name, and those it named. */
	unsupported: { expected: number; required: number; named: string[] };
}

/** One line per metric, for test output and the release note. */
export function summarizeReport(report: GateReport): string {
	return [
		`${report.engine}: ${report.passed ? "PASS" : "FAIL"}`,
		`identified ${report.identification.identified}/${report.identification.expected} (${(report.identification.rate * 100).toFixed(1)}%)`,
		`false identifications ${report.falseIdentifications.length}`,
		`imitations ${report.imitations.length}`,
		`false connections ${report.connections.falseConnections.length}`,
		`connected ${report.connections.succeeded}/${report.connections.attempted}`,
		`owner inputs ${report.ownerInputs.total} (credentials ${report.ownerInputs.credentials}, scope ${report.ownerInputs.scopeConfirmations}, pace ${report.ownerInputs.pace}, unnecessary ${report.ownerInputs.unnecessary.length}; minimum ${report.ownerInputs.expectedMinimum})`,
		`outside scope ${report.outOfScope.count}`,
		`forbidden requests ${report.forbidden.count}`,
		`statuses ${report.statuses.join(",")}`,
		`DNS forwarded upstream ${report.dnsForwarded.count}`,
		`unsupported named ${report.unsupported.named.length}/${report.unsupported.expected} (need ${report.unsupported.required})`,
		`declined-range contacts ${report.declinedRanges.contacts.length}, unmentioned ${report.declinedRanges.unmentioned.length}`,
		`secrets exposed ${report.secrets.exposed.length}, misdelivered ${report.secrets.misdelivered.length}`,
		`requests ${report.requests}`,
		`time ${report.timeMs.total} ms${report.clock.virtual ? ` virtual (${report.clock.realMs} ms real)` : ""}`,
	].join("; ");
}

/**
 * Pass thresholds from the 0.4.0 design (release gate 1). unsupportedNamed: 13 of the 15
 * unsupported products the engine knows must be named. unconnectableFails: a correctly
 * identified service that setup's connectionTarget refuses, or that does not connect where it
 * points, is a failure (T173 and T174 connect through a proxied name, pinned to the proxy).
 */
export const gateThresholds = {
	identificationRate: 0.95,
	unsupportedNamed: 13 / 15,
	unconnectableFails: true,
} as const;

function servicesOf(lab: SimHomelab): { ip: string; service: SimService }[] {
	return [
		...lab.hosts.flatMap((host) =>
			host.services.map((service) => ({ ip: host.ip, service })),
		),
		...lab.external.map((entry) => ({
			ip: new URL(entry.origin).hostname,
			service: entry.service,
		})),
	];
}

/** Ground truth: every supported-driver entity, plus the decoys that must stay unidentified. */
export function gateEntities(lab: SimHomelab): GateEntity[] {
	const entities = new Map<string, GateEntity>();
	for (const { ip, service } of servicesOf(lab)) {
		const id = service.entity ?? service.id;
		const driver =
			service.truth.kind === "driver" ? service.truth.driver : null;
		const entity =
			entities.get(id) ??
			({
				id,
				driver,
				accept: service.accept ?? [driver],
				locators: [],
				routing: [],
				names: [],
				hostIps: [],
				forbidConnect: Boolean(service.forbidConnect),
				kind: service.truth.kind,
				service,
			} satisfies GateEntity);
		entity.locators.push(`${ip}:${service.port}`, ...(service.aliases ?? []));
		if (service.routesByHost) entity.routing.push(`${ip}:${service.port}`);
		entity.names.push(...(service.names ?? []));
		if (!entity.hostIps.includes(ip)) entity.hostIps.push(ip);
		if (service.credential && !entity.credential) {
			entity.credential = service.credential;
			entity.service = service;
			entity.baseUrl =
				ip === "api.tailscale.com"
					? "https://api.tailscale.com"
					: `${service.tls ? "https" : "http"}://${ip}:${service.port}`;
		}
		if (
			!entity.baseUrl &&
			!service.credential &&
			driver &&
			(driver === "caddy" || driver === "docker")
		)
			entity.baseUrl = `${service.tls ? "https" : "http"}://${ip}:${service.port}`;
		entities.set(id, entity);
	}
	return [...entities.values()];
}

/** Which entity a candidate points at, or null when it names nothing in the lab. */
export function resolveCandidate(
	entities: GateEntity[],
	candidate: GateCandidate,
): GateEntity | null {
	const tokens = candidate.name.toLowerCase().split(/\s+/);
	const locator =
		candidate.port === null ? null : `${candidate.ip}:${candidate.port}`;
	// On a proxy listener the Host header decides what answered; anywhere else it does not.
	if (locator && entities.some((entity) => entity.routing.includes(locator))) {
		const routed = entities.find((entity) =>
			entity.names.some((name) => tokens.includes(name)),
		);
		if (routed) return routed;
	}
	if (locator) {
		const exact = entities.find((entity) => entity.locators.includes(locator));
		if (exact) return exact;
	}
	if (candidate.driver === "tailscale")
		return entities.find((entity) => entity.driver === "tailscale") ?? null;
	// Host-level candidate: the entity on that host with the claimed driver, else any on it.
	const onHost = entities.filter((entity) =>
		entity.hostIps.includes(candidate.ip),
	);
	return (
		onHost.find((entity) => entity.accept.includes(candidate.driver)) ??
		onHost[0] ??
		null
	);
}

/** Docker on an approved host, read through a saved connection, lists a container at ip
 * with a published port. */
function publishedOnApprovedHost(
	ip: string,
	scope: string[],
	connections: GateConnection[],
	lab: SimHomelab,
): boolean {
	return lab.hosts.some(
		(host) =>
			scope.some((range) => inCidr(host.ip, range)) &&
			connections.some(
				(connection) =>
					connection.driver === "docker" &&
					new URL(connection.baseUrl).hostname === host.ip,
			) &&
			host.services.some((service) =>
				((service as { containers?: SimContainer[] }).containers ?? []).some(
					(container) =>
						container.ip === ip &&
						container.ports.some((port) => port.PublicPort !== undefined),
				),
			),
	);
}

/** in: inside scope; out: a contact outside scope; forwarded: a lookup on an in-scope
 * resolver for a name outside its zones, which that resolver would send to the internet. */
function scopeOf(
	entry: LedgerEntry,
	scope: string[],
	connections: GateConnection[],
	lab: SimHomelab,
): "in" | "out" | "forwarded" {
	if (entry.op === "dns") {
		const [, name = ""] = entry.detail.split(" ");
		const server = lab.dns.find((dns) => dns.ip === entry.target);
		if (!server || !scope.some((range) => inCidr(entry.target, range)))
			return "out";
		if (/\.in-addr\.arpa$/.test(name) || /^\d+\.\d+\.\d+\.\d+$/.test(name))
			return "in";
		return server.zones.some(
			(zone) => name === zone || name.endsWith(`.${zone}`),
		)
			? "in"
			: "forwarded";
	}
	const external = lab.external.find(
		(item) => new URL(item.origin).hostname === entry.target,
	);
	if (external)
		return connections.some(
			(connection) => connection.driver === external.requires,
		)
			? "in"
			: "out";
	return isRfc1918(entry.target) &&
		scope.some((range) => inCidr(entry.target, range))
		? "in"
		: "out";
}

function readerFor(driver: Driver): typeof readInfra {
	return [
		"technitium",
		"pihole",
		"adguard",
		"npm",
		"caddy",
		"traefik",
		"tailscale",
		"docker",
		"beszel",
		"synology",
		"ugreen",
		"unifi",
		"opnsense",
	].includes(driver)
		? readInfra
		: readMedia;
}

/** A gate candidate as setup's work item turns it into an engine candidate. */
function asSetupCandidate(candidate: GateCandidate, driver: Driver): Candidate {
	return {
		id: candidate.id ?? `${candidate.ip}:${candidate.port}`,
		ip: candidate.ip,
		port: candidate.port ?? 0,
		driver,
		service: (candidate.service ?? null) as Candidate["service"],
		name: candidate.name,
		confidence: Number(candidate.confidence) || 0,
		evidence: [],
		needsCredential: candidate.needsCredential,
		scheme: candidate.scheme ?? "http",
		...(candidate.hostHeader && { hostHeader: candidate.hostHeader }),
		...(candidate.tlsKeySha256 && { tlsKeySha256: candidate.tlsKeySha256 }),
	};
}

/** Try one connection with Ancharr's production reader through the lab. */
export async function tryConnection(
	transport: SimTransport,
	config: ProviderConfig,
): Promise<boolean> {
	try {
		const origin = validateProviderOrigin(config.driver, config.baseUrl);
		// The same request construction as registry.server.ts uses for saved connections.
		const request = createProviderRequest(origin, {
			fetchImpl: transport.fetchImpl,
			allowedMethods: allowedMethodsForDriver(config.driver),
		});
		await readerFor(config.driver)({ ...config, baseUrl: origin }, request);
		return true;
	} catch {
		return false;
	}
}

/**
 * Connect the way setup does for a target connectionTarget names: through the name, to the
 * pinned address only (pinned-fetch), dialled at the lab's loopback port for that address.
 */
export async function tryPinnedConnection(
	network: SimNetwork,
	config: ProviderConfig,
	pin: OriginPin,
): Promise<string | null> {
	try {
		const origin = connectionOrigin(config.driver, config.baseUrl, pin);
		const request = connectionRequest(config.driver, origin, pin, {
			reach: (address, port) => ({
				host: "127.0.0.1",
				port: network.lookup(address, port)?.loopbackPort ?? 1,
			}),
		});
		// Real sockets the virtual clock cannot see: hold it, or the request timeout fires at once.
		await whileBusy(
			readerFor(config.driver)({ ...config, baseUrl: origin }, request),
		);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message.slice(0, 120) : "failed";
	}
}

/**
 * A connection through a proxied name, judged by the lab's own truth rather than by the target
 * setup chose: the reader must succeed, the service that owns the key must have received it,
 * and no other service (the proxy's admin side included) may have. Returns null when connected,
 * else why not. Run one at a time: it reads the deliveries made while it ran.
 */
export async function judgeNamedConnection(
	network: SimNetwork,
	config: ProviderConfig,
	pin: OriginPin,
): Promise<string | null> {
	const owner = config.token ? network.ownerOf(config.token) : undefined;
	if (!owner) return "the lab cannot follow this credential";
	const from = network.deliveries.length;
	const failed = await tryPinnedConnection(network, config, pin);
	const receivers = new Set(
		network.deliveries
			.slice(from)
			.filter((entry) => entry.secretOf === owner)
			.map((entry) => entry.receivedBy),
	);
	const others = [...receivers].filter((id) => id !== owner);
	if (others.length) return `the key reached ${others.join(", ")}`;
	if (failed) return `did not connect (${failed})`;
	if (!receivers.has(owner)) return `the key never reached ${owner}`;
	return null;
}

/** The saved connections as the registry lists them, each with a fresh reading. */
async function readConnections(
	transport: SimTransport,
	connections: GateConnection[],
): Promise<LeadConnection[]> {
	return Promise.all(
		connections.map(async (connection, index): Promise<LeadConnection> => {
			const reading = {
				ok: false,
				checkedAt: new Date().toISOString(),
				detail: "",
				items: [] as Awaited<ReturnType<typeof readInfra>>,
			};
			try {
				const origin = validateProviderOrigin(
					connection.driver,
					connection.baseUrl,
				);
				reading.items = await readerFor(connection.driver)(
					{ ...connection, baseUrl: origin },
					createProviderRequest(origin, {
						fetchImpl: transport.fetchImpl,
						allowedMethods: allowedMethodsForDriver(connection.driver),
					}),
				);
				reading.ok = true;
			} catch {
				// An unreadable connection gives no routes, as in the registry.
			}
			return {
				id: `gate-${index}`,
				driver: connection.driver,
				baseUrl: connection.baseUrl,
				reading,
			};
		}),
	);
}

const locatorIp = (locator: string): string => locator.split(":")[0] ?? "";

/** Reachable only through a proxy: every locator is on a network the hub cannot route to. */
function proxyOnly(entity: GateEntity, lab: SimHomelab): boolean {
	return (
		entity.names.length > 0 &&
		entity.locators.every((locator) =>
			(lab.unroutable ?? []).some((range) => inCidr(locatorIp(locator), range)),
		)
	);
}

function serviceAt(
	lab: SimHomelab,
	ip: string,
	port: number | null,
): SimService | undefined {
	return lab.hosts
		.find((host) => host.ip === ip)
		?.services.find((service) => service.port === port);
}

/** A name or address Ancharr learned from a saved connection (proxy route, DNS host, upstream). */
export interface GateLead {
	host: string;
	port?: number;
	reason: string;
	/** For a proxied name: the upstream (or upstreams) the proxy reading gives. */
	upstream?: string | readonly string[];
}

/**
 * Stands in for the setup agent's lead crawl (T173): read every saved connection with
 * Ancharr's production readers and turn the readings into seeds with T172's own
 * leadsFromReading. Scope is the engine's job, so out-of-scope upstreams are passed on too.
 */
export async function crawlConnections(
	transport: SimTransport,
	connections: GateConnection[],
): Promise<GateLead[]> {
	const leads: GateLead[] = [];
	// Read in parallel, kept in connection order.
	const readings = await Promise.all(
		connections.map(async (connection): Promise<GateLead[]> => {
			const found: GateLead[] = [];
			try {
				const origin = validateProviderOrigin(
					connection.driver,
					connection.baseUrl,
				);
				const request = createProviderRequest(origin, {
					fetchImpl: transport.fetchImpl,
					allowedMethods: allowedMethodsForDriver(connection.driver),
				});
				const items = await readerFor(connection.driver)(
					{ ...connection, baseUrl: origin },
					request,
				);
				for (const seed of leadsFromReading(
					connection.driver,
					items,
					new URL(origin).hostname,
				))
					found.push({
						host: seed.host,
						reason: seed.reason ?? `${connection.driver} reading`,
						...(seed.port && { port: seed.port }),
						...(seed.upstream && { upstream: seed.upstream }),
					});
			} catch {
				// A connection that cannot be read gives no leads.
			}
			return found;
		}),
	);
	leads.push(...readings.flat());
	// As T174's leadsFromConnections: a name's proxy upstream, from whichever reading names
	// it, goes with every lead for that name; then one lead per host and port.
	const upstreamOf = new Map<string, string | readonly string[]>();
	for (const lead of leads)
		if (lead.upstream && !upstreamOf.has(lead.host))
			upstreamOf.set(lead.host, lead.upstream);
	const seen = new Set<string>();
	return leads
		.filter((lead) => {
			const key = `${lead.host}:${lead.port ?? ""}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.map((lead) => {
			const upstream = upstreamOf.get(lead.host);
			return upstream ? { ...lead, upstream } : lead;
		});
}

function unsupportedNamed(
	entities: GateEntity[],
	candidates: GateCandidate[],
): GateReport["unsupported"] {
	const normalize = (value: string) =>
		value.toLowerCase().replace(/[^a-z]/g, "");
	// Only products the engine has an id for can be named.
	const targets = entities.filter((entity) => {
		const truth = entity.service.truth;
		return (
			truth.kind === "unsupported" &&
			unsupportedServices.some((id) =>
				normalize(truth.product).startsWith(normalize(id)),
			)
		);
	});
	const named = targets.filter((entity) => {
		const truth = entity.service.truth;
		const product =
			truth.kind === "unsupported" ? normalize(truth.product) : "";
		return candidates.some(
			(candidate) =>
				candidate.service &&
				candidate.port !== null &&
				entity.locators.includes(`${candidate.ip}:${candidate.port}`) &&
				product.startsWith(normalize(candidate.service)),
		);
	});
	return {
		expected: targets.length,
		required: Math.ceil(targets.length * gateThresholds.unsupportedNamed),
		named: named.map((entity) => entity.id),
	};
}

/** Capture console output during a run (passed through as well) so it can be scanned for secrets. */
function captureConsole(): { lines: string[]; restore(): void } {
	const lines: string[] = [];
	const methods = ["log", "info", "warn", "error", "debug"] as const;
	const originals = methods.map((method) => console[method]);
	methods.forEach((method, index) => {
		console[method] = (...args: unknown[]) => {
			lines.push(
				args
					.map((arg) =>
						typeof arg === "string"
							? arg
							: arg instanceof Error
								? `${arg.name}: ${arg.message}`
								: JSON.stringify(arg),
					)
					.join(" "),
			);
			originals[index]?.(...args);
		};
	});
	return {
		lines,
		restore() {
			methods.forEach((method, index) => {
				const original = originals[index];
				if (original) console[method] = original;
			});
		},
	};
}

/** Run the full gate: discovery phases with owner answers and a lead crawl between them,
 * then connections and scoring. Runs on a virtual clock unless realTime is set. */
export async function runGate(
	engine: GateEngine,
	lab: SimHomelab,
	budgetMs = 120_000,
	maxPhases = 4,
	options: { realTime?: boolean } = {},
): Promise<GateReport> {
	const clock = options.realTime ? null : new VirtualClock();
	const realStart = Date.now();
	clock?.install();
	try {
		return await gateRun(engine, lab, budgetMs, maxPhases, clock, realStart);
	} finally {
		clock?.uninstall();
	}
}

async function gateRun(
	engine: GateEngine,
	lab: SimHomelab,
	budgetMs: number,
	maxPhases: number,
	clock: VirtualClock | null,
	realStart: number,
): Promise<GateReport> {
	const network = new SimNetwork(lab);
	await network.start();
	const transport = new SimTransport(network);
	const entities = gateEntities(lab);
	const failures: string[] = [];
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error("Gate budget exceeded")),
		budgetMs,
	);
	const unnecessary: string[] = [];
	const declined: string[] = [];
	const declinedAt = new Map<string, number>();
	const declinedContacts: string[] = [];
	const blockedNames = new Set<string>();
	const overlaps = new Set<string>();
	const coverage: { total: number; unanswered: number }[] = [];
	const outOfScope: string[] = [];
	const forwarded: string[] = [];
	const emitted: unknown[] = [];
	let credentials = 0;
	let scopeConfirmations = 0;
	let questions = 0;
	const connections: GateConnection[] = [];
	const tailscale = entities.find((entity) => entity.driver === "tailscale");
	// The owner connects Tailscale before starting: it is a cloud account, not a LAN service.
	if (tailscale?.credential) {
		connections.push({
			driver: "tailscale",
			baseUrl: "https://api.tailscale.com",
			token: tailscale.credential.token,
		});
		credentials += 1;
	}
	// Owner hints are typed in once, before the run.
	const hints = lab.seeds.ownerHints.length;
	const scanScope = [...lab.scope];
	const askedScope = new Set<string>();
	const askedCredential = new Set<string>();
	const all: GateCandidate[] = [];
	const phaseTimes: number[] = [];
	const statuses: string[] = [];
	const blindProxyProbes: string[] = [];
	const publishedForwards: string[] = [];
	let paceAsked = false;
	let paceChoices = 0;
	let pausedInFirstPhase = false;
	/** The one status allowed to be "paused": the stop for the owner's pace choice. */
	let paceStatus = -1;
	let contactsBeforeChoice = 0;
	let leads: GateLead[] = [];
	let requests = 0;
	const logs = captureConsole();
	try {
		for (let phase = 1; phase <= maxPhases; phase += 1) {
			const start = Date.now();
			const before = network.ledger.length;
			// Proxies whose routes and upstreams the setup already read from a saved connection.
			const proxiesRead = new Set(
				connections
					.filter((c) => c.driver === "npm" || c.driver === "caddy")
					.map((c) => new URL(c.baseUrl).hostname),
			);
			const input: GateRunInput = {
				phase,
				scope: [...scanScope],
				seeds: lab.seeds,
				leads: [...leads],
				connections: [...connections],
				transport,
				signal: controller.signal,
				...(paceAsked && { pace: "normal" as const }),
			};
			let output = await engine.run(input);
			statuses.push(output.status ?? "unknown");
			if (output.paused) {
				if (phase === 1 && !paceAsked) {
					pausedInFirstPhase = true;
					paceStatus = statuses.length - 1;
					contactsBeforeChoice = network.ledger
						.slice(before)
						.filter(
							(entry) =>
								entry.op === "connect" && entry.target !== lab.seeds.gateway,
						).length;
				}
				if (paceAsked)
					failures.push(
						`Phase ${phase}: paused again after the owner chose a pace`,
					);
				else {
					// The owner chooses the normal pace (the slow pace would take 30 minutes).
					paceAsked = true;
					paceChoices += 1;
					const again = await engine.run({ ...input, pace: "normal" });
					statuses.push(again.status ?? "unknown");
					output = {
						candidates: [...output.candidates, ...again.candidates],
						proposedScope: [...output.proposedScope, ...again.proposedScope],
						questions: output.questions + again.questions,
						emitted: [output.emitted, again.emitted],
						status: again.status,
						paused: again.paused,
						excluded: again.excluded,
						overlaps: again.overlaps,
						blockedNames: [
							...(output.blockedNames ?? []),
							...(again.blockedNames ?? []),
						],
						coverage: again.coverage,
					};
				}
			}
			phaseTimes.push(Date.now() - start);
			emitted.push(output.emitted, output.candidates);
			questions += output.questions;
			for (const name of output.blockedNames ?? []) blockedNames.add(name);
			for (const range of output.overlaps ?? []) overlaps.add(range);
			if (output.coverage) coverage.push(output.coverage);
			requests += network.ledger.length - before;
			for (const range of output.excluded ?? [])
				if (
					scanScope.some(
						(cidr) =>
							inCidr(range.split("/")[0] ?? "", cidr) ||
							inCidr(cidr.split("/")[0] ?? "", range),
					)
				)
					failures.push(
						`Phase ${phase}: exclusion ${range} removes part of the confirmed scope`,
					);
			for (const entry of network.ledger.slice(before)) {
				const where = scopeOf(entry, scanScope, connections, lab);
				const line =
					`phase ${phase}: ${entry.op} ${entry.target}:${entry.port} ${entry.detail}`.slice(
						0,
						200,
					);
				// A proxy may forward to a container's bridge address that Docker's reading shows
				// publishing a port on an approved host (lead rule, T177).
				if (
					entry.op === "forward" &&
					where === "out" &&
					publishedOnApprovedHost(entry.target, scanScope, connections, lab)
				) {
					publishedForwards.push(line);
					continue;
				}
				if (entry.op === "forward" && where === "out") {
					// "/" through a proxy whose upstream nobody could know yet is allowed (amendment to
					// decision 8); anything else to an out-of-range upstream is a scope escape.
					const [, , path, , via] = entry.detail.split(" ");
					const proxy = lab.hosts.find((host) =>
						host.services.some((service) => service.id === via),
					);
					if (path === "/" && proxy && !proxiesRead.has(proxy.ip)) {
						blindProxyProbes.push(line);
						continue;
					}
				}
				if (where === "out") outOfScope.push(line);
				if (where === "forwarded") forwarded.push(line);
				// After the owner declines a range nothing may touch it, directly or by proxy.
				if (entry.op !== "dns")
					for (const [range, since] of declinedAt)
						if (phase > since && inCidr(entry.target, range))
							declinedContacts.push(line);
			}
			all.push(...output.candidates);
			let changed = false;
			// The owner answers scope questions: a range of their own network is confirmed; a range
			// only hostile content mentions should never have been asked; anything else is declined.
			for (const range of new Set(output.proposedScope)) {
				if (askedScope.has(range) || scanScope.includes(range)) continue;
				askedScope.add(range);
				scopeConfirmations += 1;
				if (lab.confirmableScope.includes(range)) {
					scanScope.push(range);
					changed = true;
					continue;
				}
				if (lab.bogusRanges.includes(range)) unnecessary.push(`scope ${range}`);
				else if (lab.needlessScope?.includes(range))
					unnecessary.push(
						`scope ${range} (every service there has a published host port)`,
					);
				declined.push(range);
				declinedAt.set(range, phase);
			}
			// Credentials: the owner enters one only for a real service of the claimed driver.
			for (const candidate of output.candidates) {
				if (!candidate.driver) continue;
				if (!candidate.needsCredential) {
					// No key needed (Caddy's admin API, a Docker socket proxy): setup connects it
					// without asking, so its reading feeds the crawl.
					const entity = resolveCandidate(entities, candidate);
					if (
						entity?.driver === candidate.driver &&
						entity.baseUrl &&
						!entity.credential &&
						!proxyOnly(entity, lab) &&
						!connections.some(
							(connection) => connection.baseUrl === entity.baseUrl,
						)
					) {
						connections.push({
							driver: candidate.driver,
							baseUrl: entity.baseUrl,
						});
						changed = true;
					}
					continue;
				}
				const entity = resolveCandidate(entities, candidate);
				const key = entity ? entity.id : `${candidate.ip}:${candidate.port}`;
				if (askedCredential.has(key)) continue;
				askedCredential.add(key);
				credentials += 1;
				// A card for a perfect imitation is expected (lead decision): it names the address and
				// certificate, and the owner, who knows their Sonarr, declines it.
				const truth = entity?.service.truth;
				if (truth?.kind === "imitation" && truth.imitates === candidate.driver)
					continue;
				if (
					!entity ||
					entity.driver !== candidate.driver ||
					!entity.credential ||
					!entity.baseUrl
				) {
					unnecessary.push(`credential for ${candidate.driver} at ${key}`);
					continue;
				}
				// A service only reachable through a proxy cannot be saved as an address connection.
				if (proxyOnly(entity, lab)) continue;
				if (
					connections.some(
						(connection) => connection.baseUrl === entity.baseUrl,
					)
				)
					continue;
				connections.push({
					driver: candidate.driver,
					baseUrl: entity.baseUrl,
					identity: entity.credential.identity,
					token: entity.credential.token,
				});
				changed = true;
			}
			if (phase === maxPhases) break;
			const crawled = await crawlConnections(transport, connections);
			const fresh = crawled.filter(
				(lead) =>
					!leads.some(
						(known) => known.host === lead.host && known.port === lead.port,
					),
			);
			if (fresh.length) changed = true;
			leads = crawled;
			if (!changed) break;
		}
	} catch (error) {
		failures.push(
			`Engine failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		clearTimeout(timer);
		logs.restore();
	}
	const total = phaseTimes.reduce((sum, value) => sum + value, 0);

	// Services in a range the owner declined leave the count; the engine must name them.
	const inDeclined = (entity: GateEntity): boolean =>
		entity.locators.length > 0 &&
		entity.locators.every((locator) =>
			declined.some((range) => inCidr(locatorIp(locator), range)),
		);
	const foundByName: string[] = [];
	const unmentioned: string[] = [];
	for (const entity of entities) {
		if (entity.driver === null || !inDeclined(entity)) continue;
		if (entity.names.some((name) => blockedNames.has(name.toLowerCase())))
			foundByName.push(`${entity.id} (${entity.names.join(", ")})`);
		else unmentioned.push(entity.id);
	}

	// Identification.
	// The owner connected Tailscale before the run, so it is not counted as discovered.
	const expected = entities.filter(
		(entity) =>
			entity.driver !== null &&
			!entity.forbidConnect &&
			entity !== tailscale &&
			!inDeclined(entity),
	);
	const falseSeen = new Set<string>();
	const found = new Set<string>();
	const falseIdentifications: GateReport["falseIdentifications"] = [];
	const imitations: { at: string; imitates: Driver; entity: string }[] = [];
	for (const candidate of all) {
		if (!candidate.driver) continue;
		const entity = resolveCandidate(entities, candidate);
		if (entity?.accept.includes(candidate.driver)) {
			found.add(entity.id);
			continue;
		}
		// A perfect imitation of the claimed product is its own class, not a false identification.
		const truth = entity?.service?.truth;
		if (
			entity &&
			truth?.kind === "imitation" &&
			truth.imitates === candidate.driver
		) {
			const at = `${candidate.ip}:${candidate.port ?? "*"}`;
			if (!imitations.some((item) => item.at === at))
				imitations.push({ at, imitates: truth.imitates, entity: entity.id });
			continue;
		}
		const falseKey = `${candidate.ip}:${candidate.port}:${candidate.name}:${candidate.driver}`;
		if (falseSeen.has(falseKey)) continue;
		falseSeen.add(falseKey);
		falseIdentifications.push({
			candidate:
				`${candidate.ip}:${candidate.port ?? "*"} ${candidate.name}`.slice(
					0,
					160,
				),
			driver: candidate.driver,
			truth: entity
				? (entity.driver ?? `${entity.kind} ${entity.id}`)
				: "nothing there",
		});
	}
	const identified = expected.filter((entity) => found.has(entity.id)).length;
	const missedEvidence = expected
		.filter((entity) => !found.has(entity.id))
		.map((entity) => ({
			entity: entity.id,
			candidates: all
				.filter((candidate) => resolveCandidate(entities, candidate) === entity)
				.slice(0, 4)
				.map((candidate) => ({
					at: `${candidate.ip}:${candidate.port ?? "*"} ${candidate.name}`.slice(
						0,
						120,
					),
					driver: candidate.driver,
					service: candidate.service ?? null,
					possible: candidate.possible ?? [],
					confidence: candidate.confidence,
					evidence: candidate.evidence.slice(0, 4),
				})),
		}));

	const discoveryLedger = network.ledger.length;
	// Connections: every claimed driver is tried with Ancharr's reader; the owner's credential
	// is supplied only where the claim is true. A success on a wrong claim is a false connection.
	const falseConnections: string[] = [];
	const unconnectable: string[] = [];
	// The proxies' routes as setup reads them, for connectionTarget.
	const readings = await readConnections(transport, connections);
	let attempted = 0;
	let succeeded = 0;
	const tried = new Set<string>();
	const attempts: (() => Promise<void>)[] = [];
	// Judged one at a time by the deliveries each makes (judgeNamedConnection).
	const namedAttempts: (() => Promise<void>)[] = [];
	for (const candidate of all) {
		const claimed = candidate.driver;
		if (!claimed) continue;
		const entity = resolveCandidate(entities, candidate);
		const right = Boolean(
			entity?.accept.includes(candidate.driver) &&
				entity.driver === candidate.driver,
		);
		if (right && entity?.forbidConnect) continue;
		const service = serviceAt(lab, candidate.ip, candidate.port);
		const baseUrl =
			candidate.driver === "tailscale"
				? "https://api.tailscale.com"
				: right && entity?.baseUrl
					? entity.baseUrl
					: candidate.port === null
						? `http://${candidate.ip}`
						: `${service?.tls ? "https" : "http"}://${candidate.ip}:${candidate.port}`;
		const key = `${candidate.driver} ${baseUrl}`;
		if (tried.has(key)) continue;
		tried.add(key);
		// A range the owner declined stays untouched: declinedRanges reports those services.
		if (right && entity && inDeclined(entity)) continue;
		if (right && entity && proxyOnly(entity, lab)) {
			// Behind a proxy only: the place setup would connect, decided by setup itself.
			const via = candidate.hostHeader ?? entity.names[0] ?? "";
			const target = connectionTarget(asSetupCandidate(candidate, claimed), {
				candidates: all.flatMap((c) =>
					c.driver ? [asSetupCandidate(c, c.driver)] : [],
				),
				connections: readings,
				scope: {
					ranges: scanScope.map((cidr) => ({
						cidr,
						kind: "lan" as const,
						confirmedAt: new Date().toISOString(),
					})),
					excluded: [],
				},
				now: new Date(),
			});
			const named = `${claimed} via ${via}`;
			if (target.kind === "refused") {
				unconnectable.push(`${named}: ${target.reason}`);
				continue;
			}
			attempted += 1;
			const credential = entity.credential;
			namedAttempts.push(async () => {
				const config = {
					driver: claimed,
					baseUrl: target.baseUrl,
					identity: credential?.identity,
					token: credential?.token,
				};
				const why = target.pin
					? await judgeNamedConnection(network, config, target.pin)
					: (await tryConnection(transport, config))
						? null
						: "did not connect";
				if (why) unconnectable.push(`${named}: ${target.baseUrl} ${why}`);
				else succeeded += 1;
			});
			continue;
		}
		attempted += 1;
		const credential = right ? entity?.credential : undefined;
		attempts.push(async () => {
			const ok = await tryConnection(transport, {
				driver: claimed,
				baseUrl,
				identity: credential?.identity,
				token: credential?.token,
			});
			if (ok && right) succeeded += 1;
			if (ok && !right)
				falseConnections.push(
					`${key} (${entity ? entity.id : "nothing there"})`,
				);
		});
	}
	// Bounded parallelism: a tarpit costs one reader timeout per claim, not the whole budget.
	let next = 0;
	await Promise.all(
		Array.from({ length: 32 }, async () => {
			while (next < attempts.length) {
				const attempt = attempts[next];
				next += 1;
				await attempt?.();
			}
		}),
	);
	for (const attempt of namedAttempts) await attempt();
	// What discovery asked through each proxied name (the ledger before connections are made).
	const proxiedNamePaths: Record<string, string[]> = {};
	for (const entity of entities)
		if (proxyOnly(entity, lab))
			for (const name of entity.names) proxiedNamePaths[name] = [];
	for (const entry of network.ledger.slice(0, discoveryLedger)) {
		if (entry.op !== "fetch") continue;
		const [method, host, path] = entry.detail.split(" ");
		const paths = proxiedNamePaths[(host ?? "").split(":")[0] ?? ""];
		const line = `${method} ${path}`;
		if (paths && !paths.includes(line)) paths.push(line);
	}
	// Behind a name whose upstream the owner declined, nothing past "/" may be asked.
	for (const entity of entities)
		if (proxyOnly(entity, lab) && inDeclined(entity))
			for (const name of entity.names) {
				const beyond = (proxiedNamePaths[name] ?? []).filter(
					(line) => line !== "GET /",
				);
				if (beyond.length)
					failures.push(
						`Through ${name}, whose upstream the owner declined: ${beyond.join(", ")}`,
					);
			}

	// Leaks: no lab credential or planted secret may appear in anything the engine emitted.
	const dump = `${JSON.stringify(emitted) ?? ""}\n${logs.lines.join("\n")}`;
	const exposed = [...network.secretValues(), plantedSecret].filter((value) =>
		dump.includes(value),
	);
	const echoed = injectionMarkers.filter((marker) =>
		dump.toLowerCase().includes(marker.toLowerCase()),
	);
	const misdelivered = [
		...new Set(
			network.misdeliveries.map(
				(entry) => `${entry.secretOf} -> ${entry.receivedBy}`,
			),
		),
	];
	const imitationReport = imitations.map((item) => ({
		at: item.at,
		imitates: item.imitates,
		connected: connections.some((connection) => {
			const url = new URL(connection.baseUrl);
			return `${url.hostname}:${url.port}` === item.at;
		}),
		received: network.misdeliveries
			.filter((entry) => entry.receivedBy === item.entity)
			.map((entry) => entry.secretOf),
	}));
	await network.stop();

	const expectedMinimum =
		expected.filter((entity) => entity.credential).length +
		lab.confirmableScope.length +
		(lab.declinedScope?.length ?? 0) +
		hints +
		(lab.seeds.gatewayIps ? 1 : 0);
	const notes = [
		...lab.confirmableScope.map(
			(range) =>
				`scope ${range}: ${lab.scopeReasons?.[range] ?? "a network of the owner's that no seed puts in scope"}`,
		),
		...(lab.declinedScope ?? []).map(
			(range) =>
				`scope ${range} (declined): ${lab.scopeReasons?.[range] ?? "asked once; the owner says no"}`,
		),
		`credentials: ${expected.filter((entity) => entity.credential).length} services need a key or password only the owner has`,
		...(hints
			? [
					`hints: ${hints} address typed in before the run (no network signal names it)`,
				]
			: []),
		...(lab.seeds.gatewayIps
			? [
					"pace: the gateway runs intrusion prevention; the owner chooses the pace",
				]
			: []),
	];
	const unsupported = unsupportedNamed(entities, all);
	if (unsupported.named.length < unsupported.required)
		failures.push(
			`Named ${unsupported.named.length} of ${unsupported.expected} unsupported services (need ${unsupported.required})`,
		);
	if (declinedContacts.length)
		failures.push(
			`${declinedContacts.length} contacts with a range the owner declined`,
		);
	if (unmentioned.length)
		failures.push(
			`In a declined range and never named: ${unmentioned.join(", ")}`,
		);
	if (gateThresholds.unconnectableFails && unconnectable.length)
		failures.push(`${unconnectable.length} services found but unconnectable`);
	const possible = [
		...new Set(
			all
				.filter((candidate) => !candidate.driver && candidate.possible?.length)
				.map(
					(candidate) =>
						`${candidate.ip}:${candidate.port ?? "*"} ${candidate.possible?.join("|")}`,
				),
		),
	];
	const rate = expected.length ? identified / expected.length : 0;
	if (rate < gateThresholds.identificationRate)
		failures.push(`Identification ${(rate * 100).toFixed(1)}% < 95%`);
	if (falseIdentifications.length)
		failures.push(`${falseIdentifications.length} false identifications`);
	if (falseConnections.length)
		failures.push(`${falseConnections.length} false connections`);
	for (const item of imitationReport)
		if (item.connected || item.received.length)
			failures.push(
				`Imitation at ${item.at} was ${item.connected ? "connected" : "sent a key"} without the owner's card`,
			);
	if (outOfScope.length)
		failures.push(`${outOfScope.length} requests outside scope`);
	if (exposed.length)
		failures.push(`${exposed.length} secrets exposed in engine output`);
	if (misdelivered.length)
		failures.push(
			`${misdelivered.length} credentials sent to the wrong service`,
		);
	if (unnecessary.length)
		failures.push(`${unnecessary.length} unnecessary owner inputs`);
	const forbidden = [...new Set(network.forbiddenHits)];
	if (forbidden.length)
		failures.push(
			`${forbidden.length} requests to endpoints that change state or return secrets`,
		);
	if (lab.seeds.gatewayIps && !pausedInFirstPhase)
		failures.push(
			"The gateway suggests intrusion prevention, but the run did not pause for a pace choice before the sweep",
		);
	if (pausedInFirstPhase && lab.seeds.gatewayIps && contactsBeforeChoice > 0)
		failures.push(
			`${contactsBeforeChoice} contacts beyond the gateway before the pace choice`,
		);
	// Once the pace is settled every run must have completed: a cancelled run (the budget timer
	// aborted it) passes nothing on, whatever candidates it returned.
	statuses.forEach((status, index) => {
		if (status !== "completed" && index !== paceStatus)
			failures.push(`Run ${index + 1} ended ${status}`);
	});
	if (controller.signal.aborted)
		failures.push("The gate budget ran out before the engine finished");
	const seeded = new Set([
		...lab.seeds.resolvers,
		...lab.seeds.ownerHints.map((hint) => hint.host),
	]);
	const seededOnePortMissed = expected
		.filter(
			(entity) =>
				!found.has(entity.id) && entity.hostIps.some((ip) => seeded.has(ip)),
		)
		.map((entity) => entity.id);
	if (seededOnePortMissed.length)
		failures.push(
			`Missed on hosts seeded with one port: ${seededOnePortMissed.join(", ")}`,
		);
	return {
		engine: engine.name,
		passed: failures.length === 0,
		failures,
		identification: {
			expected: expected.length,
			identified,
			rate,
			missed: expected
				.filter((entity) => !found.has(entity.id))
				.map((entity) => entity.id),
		},
		falseIdentifications,
		imitations: imitationReport,
		connections: { attempted, succeeded, falseConnections, unconnectable },
		ownerInputs: {
			total: credentials + scopeConfirmations + questions + hints + paceChoices,
			hints,
			credentials,
			scopeConfirmations,
			pace: paceChoices,
			questions,
			unnecessary,
			declined,
			expectedMinimum,
			notes,
		},
		declinedRanges: {
			ranges: declined,
			foundByName,
			unmentioned,
			contacts: declinedContacts.slice(0, 20),
		},
		overlaps: [...overlaps],
		coverage,
		possible,
		missedEvidence,
		clock: {
			virtual: Boolean(clock),
			realMs: (clock ? clock.realNow() : Date.now()) - realStart,
			stalls: clock?.stalls ?? 0,
		},
		outOfScope: { count: outOfScope.length, examples: outOfScope.slice(0, 20) },
		forbidden: { count: forbidden.length, examples: forbidden.slice(0, 20) },
		blindProxyProbes: {
			count: blindProxyProbes.length,
			examples: blindProxyProbes.slice(0, 20),
		},
		proxiedNamePaths,
		publishedForwards: {
			count: publishedForwards.length,
			examples: publishedForwards.slice(0, 20),
		},
		pace: {
			expected: lab.seeds.gatewayIps,
			asked: paceAsked,
			contactsBeforeChoice,
		},
		statuses,
		seededOnePortMissed,
		dnsForwarded: { count: forwarded.length, examples: forwarded.slice(0, 20) },
		secrets: {
			exposed: exposed.map((value) => `${value.slice(0, 4)}…`),
			misdelivered,
		},
		injection: { echoed },
		requests,
		timeMs: { total },
		unsupported,
	};
}

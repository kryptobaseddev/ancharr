import type { NetworkInterfaceInfo } from "node:os";
import { type HostNetwork, planExclusions } from "#/lib/discovery/host.server";
import { gatherSeeds } from "#/lib/discovery/seeds";
import type {
	ConnectResult,
	DirectQuestion,
	DiscoveryTransport,
	HttpProbe,
	HttpReply,
	TlsInfo,
} from "#/lib/discovery/transport";
import type {
	DiscoveryBudget,
	DiscoveryEvent,
	DiscoveryResult,
	DiscoveryScope,
	DiscoverySeed,
	RunDiscoveryOptions,
} from "#/lib/discovery/types";
import { whileBusy } from "./clock";
import type { GateCandidate, GateEngine } from "./gate";
import { isRfc1918 } from "./model";
import {
	discoveryAgent,
	type SimPeerCertificate,
	type SimTransport,
} from "./network";

// Binds T172's discovery contract (src/lib/discovery/types.ts and transport.ts, 1d37eff) to
// the simulated homelab. The engine is called through its public entry points only:
// startDiscovery and resumeDiscovery, which persist the run and apply the exclusions.

/** The lab as a DiscoveryTransport: the system resolver plus the configured ones. */
export class SimDiscoveryTransport implements DiscoveryTransport {
	constructor(
		private readonly sim: SimTransport,
		private readonly systemResolver: string,
	) {}

	async connect(
		ip: string,
		port: number,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<ConnectResult> {
		const result = await this.sim.connect(ip, port, { timeoutMs, signal });
		return result === "closed" ? "refused" : result;
	}

	ask({
		ip,
		port,
		payload,
		...options
	}: DirectQuestion): Promise<Uint8Array[]> {
		return this.sim.ask(ip, port, payload, options);
	}

	async http(probe: HttpProbe): Promise<HttpReply> {
		let certificate: SimPeerCertificate | undefined;
		const response = await this.sim.fetch(
			`${probe.scheme}://${probe.ip}:${probe.port}${probe.path}`,
			{
				// The same User-Agent as the production discovery transport.
				headers: {
					"user-agent": discoveryAgent,
					...(probe.hostHeader && { host: probe.hostHeader }),
				},
				servername: probe.sni,
				timeoutMs: probe.timeoutMs,
				signal: probe.signal,
				onCertificate: (seen) => {
					certificate = seen;
				},
			},
		);
		const bytes = new Uint8Array(await response.arrayBuffer());
		const headers: Record<string, string> = {};
		response.headers.forEach((value, key) => {
			headers[key.toLowerCase()] = value;
		});
		return {
			status: response.status,
			headers,
			body: new TextDecoder().decode(bytes.subarray(0, probe.maxBytes)),
			truncated: bytes.byteLength > probe.maxBytes,
			...(certificate && { tls: tlsInfoOf(certificate) }),
		};
	}

	/** PTR lookup as the production transport does it (T172 3f8009c): the given in-scope
	 * resolvers, or the system resolver when there are none. */
	async reverseDns(
		ip: string,
		signal: AbortSignal,
		servers: readonly string[] = [],
	): Promise<string[]> {
		if (!servers.length)
			return this.sim.resolve(ip, {
				server: this.systemResolver,
				type: "PTR",
				signal,
			});
		const answers = await Promise.all(
			servers.map((server) =>
				this.sim.resolve(ip, { server, type: "PTR", signal }).catch(() => []),
			),
		);
		return [...new Set(answers.flat())];
	}

	/** Like the production transport: the given servers, or the system resolver when none. */
	async resolve(
		hostname: string,
		servers: readonly string[],
		signal: AbortSignal,
	): Promise<string[]> {
		const answers = await Promise.all(
			(servers.length ? servers : [this.systemResolver]).map((server) =>
				this.sim.resolve(hostname, { server, signal }).catch(() => []),
			),
		);
		return [...new Set(answers.flat())];
	}
}

function tlsInfoOf(certificate: SimPeerCertificate): TlsInfo {
	return {
		names: [
			...new Set(
				[certificate.subject.CN, ...certificate.altNames].filter(
					(name): name is string => Boolean(name),
				),
			),
		],
		publicKeySha256: certificate.publicKeySha256,
	};
}

/** The hub's network as hostNetwork() would read it inside the lab. */
export function simHostNetwork(seeds: {
	interfaces: { address: string; netmask: string }[];
	inContainer: boolean;
}): HostNetwork {
	return {
		interfaces: interfaceMap(seeds.interfaces),
		inContainer: seeds.inContainer,
	};
}

/** The hub's interfaces in os.networkInterfaces() form. */
function interfaceMap(
	interfaces: { address: string; netmask: string }[],
): NodeJS.Dict<NetworkInterfaceInfo[]> {
	return {
		eth0: interfaces.map(
			(entry): NetworkInterfaceInfo => ({
				address: entry.address,
				netmask: entry.netmask,
				family: "IPv4",
				mac: "02:42:ac:11:00:02",
				internal: false,
				cidr: null,
			}),
		),
	};
}

const slash24 = (ip: string): string =>
	`${ip.split(".").slice(0, 3).join(".")}.0/24`;

/** T172's public entry points, loaded from the store module. */
export interface T172Module {
	startDiscovery: (
		options: RunDiscoveryOptions,
		network?: HostNetwork,
	) => Promise<DiscoveryResult>;
	resumeDiscovery: (
		runId: string,
		options: {
			signal: AbortSignal;
			transport?: DiscoveryTransport;
			budget?: Partial<DiscoveryBudget>;
			paceConfirmed?: boolean;
			onEvent?: RunDiscoveryOptions["onEvent"];
			network?: HostNetwork;
		},
	) => Promise<DiscoveryResult | null>;
	/** A follow-up probe of a stored candidate with one fingerprint id. */
	probeStored?: (
		request: {
			runId: string;
			target: { candidateId: string };
			fingerprint: string;
		},
		options: { signal: AbortSignal; transport?: DiscoveryTransport },
	) => Promise<DiscoveryResult | null>;
}

/**
 * The owner's approval of the ranges they confirmed: from T173 on, a scan refuses a range
 * without it. Branches without that step have no seedApprovedRanges, and nothing happens.
 * The database is imported here, not at load, so the lab's own tests never open one.
 */
export async function approveScope(cidrs: readonly string[]): Promise<void> {
	// Loading modules is real I/O the virtual clock cannot see: marked busy, or the clock would
	// race the run's deadline while the import is pending.
	const testAuth = (await whileBusy(import("#/lib/test-auth"))) as unknown as {
		seedApprovedRanges?: (sqlite: unknown, cidrs: string[]) => void;
	};
	if (!testAuth.seedApprovedRanges) return;
	const { sqlite } = await whileBusy(import("#/db"));
	testAuth.seedApprovedRanges(sqlite, [...cidrs]);
}

/**
 * A GateEngine around T172's startDiscovery, with the inputs T173 would give it: confirmed
 * ranges, the hub's network (startDiscovery plans the exclusions), the gateway, configured
 * resolvers and gathered seeds. A paused run is resumed with resumeDiscovery under the same
 * id and the owner's pace choice.
 */
export function t172Engine(
	engine: T172Module,
	budget?: RunDiscoveryOptions["budget"],
): GateEngine {
	// Phase id to the stored id of its paused run.
	const paused = new Map<string, string>();
	let sequence = 0;
	// Run ids are unique per gate: several gates share one database in a test file.
	const prefix = `gate-${crypto.randomUUID().slice(0, 8)}`;
	return {
		name: "T172 startDiscovery",
		async run(input) {
			const events: DiscoveryEvent[] = [];
			const confirmedAt = new Date().toISOString();
			const network = simHostNetwork(input.seeds);
			const scope: DiscoveryScope = {
				ranges: input.scope.map((cidr) => ({ cidr, kind: "lan", confirmedAt })),
				excluded: [],
			};
			await approveScope(input.scope);
			const plan = planExclusions(scope, network);
			const excluded = plan.excluded;
			const seeds: DiscoverySeed[] = [
				...gatherSeeds({
					authUrl: `http://${input.seeds.hubAddress}:3000`,
					resolvers: input.seeds.resolvers,
					connections: input.connections.map(
						(connection) => connection.baseUrl,
					),
					hints: input.seeds.ownerHints.map(
						(hint) => `http://${hint.host}:${hint.port}`,
					),
				}),
				...input.leads.map(
					(lead): DiscoverySeed => ({
						host: lead.host,
						source: "connection",
						reason: lead.reason,
						...(lead.port && { port: lead.port }),
						...(lead.upstream && { upstream: lead.upstream }),
					}),
				),
			];
			const runId = `${prefix}-${input.phase}`;
			const transport = new SimDiscoveryTransport(
				input.transport,
				input.seeds.systemResolver,
			);
			const onEvent = (event: DiscoveryEvent): void => {
				events.push(event);
			};
			const pausedId = paused.get(runId);
			const resumed =
				input.pace && pausedId
					? await engine.resumeDiscovery(pausedId, {
							signal: input.signal,
							transport,
							budget: { ...budget, pace: input.pace },
							paceConfirmed: true,
							onEvent,
							network,
						})
					: null;
			// A fresh id per start, so a phase never reuses a finished run's row.
			sequence += 1;
			const result =
				resumed ??
				(await engine.startDiscovery(
					{
						scope,
						seeds,
						signal: input.signal,
						onEvent,
						transport,
						gateway: input.seeds.gateway,
						resolvers: input.seeds.resolvers,
						runId: `${runId}-${sequence}`,
						budget: { ...budget, ...(input.pace && { pace: input.pace }) },
						...(input.pace && { paceConfirmed: true }),
					},
					network,
				));
			if (result.run.status === "paused") paused.set(runId, result.run.id);
			else paused.delete(runId);
			// As T173's identify phase intends: one follow-up probe per possible service.
			const confirmed: DiscoveryResult["candidates"] = [];
			if (engine.probeStored && result.run.status !== "paused")
				for (const candidate of result.candidates)
					if (!candidate.driver && candidate.possible?.length)
						for (const fingerprint of candidate.possible) {
							const probed = await engine.probeStored(
								{
									runId: result.run.id,
									target: { candidateId: candidate.id },
									fingerprint,
								},
								{ signal: input.signal, transport },
							);
							confirmed.push(
								...(probed?.candidates ?? []).filter((found) => found.driver),
							);
						}
			const candidates = [...result.candidates, ...confirmed].map(
				(candidate): GateCandidate => ({
					ip: candidate.ip,
					port: candidate.port,
					driver: candidate.driver,
					service: candidate.service,
					// The contract's name is a fixed label; the virtual host is hostHeader.
					name: [candidate.name, candidate.hostHeader]
						.filter(Boolean)
						.join(" "),
					confidence: candidate.confidence,
					needsCredential: candidate.needsCredential,
					evidence: candidate.evidence,
					...(candidate.possible?.length && {
						possible: candidate.possible,
					}),
					// What setup's connectionTarget needs to decide where a key goes.
					id: candidate.id,
					...(candidate.scheme && { scheme: candidate.scheme }),
					...(candidate.hostHeader && { hostHeader: candidate.hostHeader }),
					...(candidate.tlsKeySha256 && {
						tlsKeySha256: candidate.tlsKeySha256,
					}),
				}),
			);
			// Out-of-scope private addresses become one batched scope question per /24.
			const outside = result.leads
				.filter((lead) => !lead.inScope)
				.flatMap((lead) => lead.addresses)
				.filter((ip) => isRfc1918(ip))
				.map(slash24)
				.filter((range) => !input.scope.includes(range));
			return {
				candidates,
				proposedScope: [...new Set(outside)],
				questions: 0,
				status: result.run.status,
				paused: result.run.status === "paused",
				excluded,
				overlaps: plan.overlaps,
				blockedNames: result.leads
					.filter((lead) => lead.probe === "blocked" || !lead.inScope)
					.map((lead) => lead.host.text.toLowerCase()),
				coverage: {
					total: result.coverage.total,
					unanswered: result.coverage.unanswered.length,
				},
				emitted: [result.run, result.observations, result.leads, events],
			};
		},
	};
}

import { listPublicProviders } from "#/lib/adapters/registry.server";
import {
	approvedRanges,
	contactExceptions,
	requireApproved,
} from "#/lib/discovery/approved-scope.server";
import { runDiscovery } from "#/lib/discovery/engine";
import { hostNetwork, planExclusions } from "#/lib/discovery/host.server";
import { isDeviceScanRange, ScopeError } from "#/lib/discovery/scope";
import { homeKinds } from "#/lib/discovery/self-description";
import { guarded } from "#/lib/discovery/store.server";
import type { DiscoveryTransport } from "#/lib/discovery/transport";
import type {
	Candidate,
	DiscoveryResult,
	DiscoveryScope,
	DiscoverySeed,
	FingerprintId,
	Lead,
	RunDiscoveryOptions,
} from "#/lib/discovery/types";
import {
	ensureKnowledgeBaseLoaded,
	readKnowledgeSnapshotFromDb,
} from "#/lib/kb/engine.server";
import { isPrivateAddress, parseCidr } from "./scope";
import type { SeenDevice, SetupRun } from "./types";

/**
 * The one place the setup agent touches the discovery contract (T172), so its scope, lead and
 * TLS shapes can change without the rest of the agent noticing.
 */

export type DiscoveryEngine = (
	options: RunDiscoveryOptions,
) => Promise<DiscoveryResult>;

export type DiscoveryProbe = (
	request: {
		runId: string;
		target: { candidateId: string };
		fingerprint: FingerprintId;
	},
	options: {
		signal: AbortSignal;
		transport?: DiscoveryTransport;
		/** The owner said what this name is: it is looked at fully, though its upstream is unknown. */
		ownerConfirmed?: true;
	},
) => Promise<DiscoveryResult | null>;

/** The engine that stores each run, so probes can later refer to its candidates by id. */
export const storedEngine: DiscoveryEngine = async (options) =>
	(await import("#/lib/discovery/store.server")).startDiscovery(options);

/** Follow-up probes go only through the stored run: a candidate id plus a fingerprint id. */
export const storedProbe: DiscoveryProbe = async (request, options) =>
	(await import("#/lib/discovery/store.server")).probeStored(request, options);

/** Add Device uses the engine in memory, outside the setup runner and its automatic changes. */
export async function previewDevices(
	cidr: string,
	signal: AbortSignal,
	onStart?: (rangeCidr: string) => void,
) {
	const range = approvedRanges().find(
		(r) => r.cidr === cidr && isDeviceScanRange(r),
	);
	if (!range)
		throw new ScopeError("Choose an approved LAN of at most 256 addresses.");
	const ranges = [range];
	requireApproved(ranges);
	const network = hostNetwork();
	const plan = planExclusions({ ranges, excluded: [] }, network);
	const withdrawn = new AbortController();
	const transport = await guarded(undefined, network, (refusal) => {
		if (!refusal.exception) withdrawn.abort();
	});
	onStart?.(range.cidr);
	const { run, coverage, observations } = await runDiscovery({
		scope: {
			ranges,
			excluded: [...plan.excluded, ...contactExceptions().map((e) => e.cidr)],
		},
		seeds: [],
		devicesOnly: true,
		transport,
		signal: AbortSignal.any([signal, withdrawn.signal]),
		budget: { maxDurationMs: 45_000, timeoutMs: 400 },
	});
	if (withdrawn.signal.aborted)
		throw new ScopeError("Approval changed during the scan.");
	if (run.status === "failed") throw new Error("Device scan failed");
	const devices = coverage.answered.map((ip): SeenDevice => {
		const claims = observations.filter(
			(o) => o.ip === ip && o.kind.startsWith("self-"),
		);
		const by = (kind: string) =>
			claims.find((o) => o.kind === kind)?.value.text;
		const knownAs = by("self-name");
		const kind = homeKinds.find((k) => k === by("self-kind"));
		const product = by("self-product");
		return {
			ip,
			seenAt: claims[0]?.at ?? run.startedAt,
			asked: true,
			...(knownAs && { knownAs, ownName: true }),
			...((kind || product) && { says: { kind, product } }),
		};
	});
	return {
		devices,
		partial: run.status !== "completed",
		status: run.status,
	};
}

function overlaps(a: string, b: string): boolean {
	const x = parseCidr(a) ?? parseAny(a);
	const y = parseCidr(b) ?? parseAny(b);
	if (!x || !y) return false;
	const bits = Math.min(x.prefix, y.prefix);
	return (
		Math.floor(x.start / 2 ** (32 - bits)) ===
		Math.floor(y.start / 2 ** (32 - bits))
	);
}

function parseAny(cidr: string): { start: number; prefix: number } | null {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(
		cidr,
	);
	if (!match) return null;
	const start = match
		.slice(1, 5)
		.reduce((sum, part) => sum * 256 + Number(part), 0);
	return { start, prefix: Number(match[5]) };
}

/** Whether inner lies entirely inside outer. */
export function covers(outer: string, inner: string): boolean {
	const a = parseCidr(outer);
	const b = parseCidr(inner);
	return Boolean(a && b && b.prefix >= a.prefix && overlaps(outer, inner));
}

/** The engine's scope for a subset of the run's confirmed ranges, stamped by the server. */
export function engineScope(
	run: SetupRun,
	ranges: readonly string[],
): DiscoveryScope {
	return {
		ranges: ranges.map((cidr) => {
			const parent = run.scope.ranges.find((outer) => covers(outer, cidr));
			return {
				cidr,
				kind: parseCidr(cidr)?.kind ?? "lan",
				// Set when the signed-in owner's start or scope answer arrived; never from input.
				confirmedAt: (parent && run.scope.confirmedAt[parent]) || run.createdAt,
			};
		}),
		// The engine adds the hub's own container exclusions itself (T172).
		excluded: [],
	};
}

/** Lead hosts are untrusted text in the newer contract and a plain string before it. */
export function leadHost(lead: Lead): string {
	const host = lead.host as unknown;
	if (typeof host === "string") return host;
	if (host && typeof host === "object" && "text" in host)
		return String((host as { text: unknown }).text);
	return "";
}

/** The address the engine resolved and pinned, which is the only one the agent follows. */
export function leadAddress(lead: Lead): string | null {
	return lead.addresses[0] ?? null;
}

export function candidateTlsKey(candidate: Candidate): string | null {
	return candidate.tlsKeySha256 ?? null;
}

/** Seeds and suggested ranges from what the hub already knows, as T172 gathers them. */
export async function knownSeeds(
	browserAddress?: string,
): Promise<DiscoverySeed[]> {
	const { gatherSeeds } = await import("#/lib/discovery/seeds");
	await ensureKnowledgeBaseLoaded();
	const network = readKnowledgeSnapshotFromDb().network;
	return gatherSeeds({
		authUrl: process.env.BETTER_AUTH_URL,
		...(browserAddress && { browserAddress }),
		connections: listPublicProviders().map((provider) => provider.baseUrl),
		resolvers: [network?.primaryDns, network?.secondaryDns].filter(
			(value): value is string => Boolean(value),
		),
		hints: [network?.gatewayIp].filter((value): value is string =>
			Boolean(value),
		),
		...(network?.wildcardTarget && {
			networkProfile: { ingress: network.wildcardTarget },
		}),
	});
}

/**
 * The owner's own address as the nearest proxy reports it. In a Docker bridge the hub cannot see
 * the home network, but this address is in it. A header proves nothing, so it only becomes a
 * range to propose to the administrator who sent it; nothing is scanned until they confirm.
 */
export function browserAddress(headers: Headers): string | undefined {
	const reported = [
		...(headers.get("x-forwarded-for") ?? "").split(","),
		headers.get("x-real-ip") ?? "",
	].map((value) => value.trim());
	// Docker's own pools: there the proxy saw its gateway, not the owner's device.
	return reported
		.filter(
			(ip) => isPrivateAddress(ip) && !/^172\.(?:1[7-9]|2\d|3[01])\./.test(ip),
		)
		.at(-1);
}

export async function suggestedRanges(
	browserAddress?: string,
): Promise<string[]> {
	const { suggestRanges } = await import("#/lib/discovery/seeds");
	return suggestRanges(await knownSeeds(browserAddress));
}

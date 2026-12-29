import {
	inScope,
	isIpv4,
	leadHost,
	validateScope,
} from "#/lib/discovery/scope";
import {
	connectionAddress,
	containerPorts,
	containersOnHost,
	type LeadConnection,
	nameCovers,
	routeNames,
	routeUpstream,
} from "#/lib/discovery/seeds";
import type { Candidate, DiscoveryScope } from "#/lib/discovery/types";
import { isPrivateIpv4 } from "#/lib/kb/network-address";
import type { CertificateProblem } from "./providers";

/**
 * What a connection was confirmed for. For a name, discovery resolved it once and checked the
 * answer; that address is kept here and the name is never looked up again. For an HTTPS service
 * at a bare address, it holds the certificate key. The registry checks the address against the
 * approved ranges on every use, and seals the credential to origin, address and key.
 */
export interface OriginPin {
	address: string;
	/** SHA-256 of the certificate's public key (SPKI, DER). Always present for HTTPS. */
	tlsKeySha256?: string;
	/** Set once a certificate here validated; the recorded key is then the last valid one. */
	trusted?: true;
	/** Why the certificate no longer validates, while its key is still that last valid one. */
	invalid?: CertificateProblem;
	/** End date of the certificate last accepted here (ISO). */
	expiresAt?: string;
	/**
	 * Until the first request: only the certificate the owner's key card showed will do, a valid one
	 * with another key included. The renewal rule starts once that certificate has answered.
	 */
	exact?: true;
	/** A valid certificate was replaced by a later valid one, so renewal works. */
	renewed?: true;
	/** For a name: the devices its proxy was last known to pass it on to. */
	upstreams?: string[];
	pinnedAt: string;
}

/** What a server presented on the connection that is about to carry a request. */
export interface SeenCertificate {
	/** Null when the key could not be read. */
	keySha256: string | null;
	/** Null when the chain validates against the trusted roots, in date, for exactly this name. */
	problem: CertificateProblem | null;
	/** End date (ISO), or null when it could not be read. */
	expiresAt: string | null;
}

/**
 * The certificate rule for pinned HTTPS connections. A valid certificate proves the name, so a
 * renewal with a new key is recorded silently. Any other certificate must have the recorded key:
 * the same key is the same device, even when its certificate has lapsed, and that is recorded to
 * be reported. Returns the pin to keep (the same object when nothing changed), or null: send
 * nothing and ask the owner to confirm again.
 */
export function acceptCertificate(
	pin: OriginPin,
	seen: SeenCertificate,
): OriginPin | null {
	if (!seen.keySha256) return null;
	const sameKey = seen.keySha256 === pin.tlsKeySha256;
	const valid = seen.problem === null;
	if ((!valid || pin.exact) && !sameKey) return null;
	const {
		trusted,
		invalid: before,
		expiresAt: ended,
		renewed,
		exact,
		...rest
	} = pin;
	const expiresAt = seen.expiresAt ?? ended;
	// A self-signed certificate never validated, so there is nothing to report about it.
	const invalid = trusted && seen.problem ? seen.problem : undefined;
	// Replaced in time by a later valid one. A certificate that lapsed shows the opposite.
	const replaced =
		valid &&
		trusted &&
		!before &&
		Date.parse(expiresAt ?? "") > Date.parse(ended ?? "");
	if (
		sameKey &&
		!exact &&
		expiresAt === ended &&
		invalid === before &&
		(!valid || trusted)
	)
		return pin;
	return {
		...rest,
		tlsKeySha256: seen.keySha256,
		...((valid || trusted) && { trusted: true as const }),
		...(invalid && { invalid }),
		...(expiresAt && { expiresAt }),
		...((replaced || (renewed && invalid !== "expired")) && {
			renewed: true as const,
		}),
	};
}

/** A privileged admin endpoint requires both a trusted certificate and the recorded key. */
export function acceptTrustedCertificate(
	pin: OriginPin,
	seen: SeenCertificate,
): boolean {
	return (
		seen.problem === null &&
		seen.keySha256 !== null &&
		seen.keySha256 === pin.tlsKeySha256
	);
}

export type ConnectionTarget =
	/** pin is present for HTTPS, where the credential must not go to another key. */
	| { kind: "address"; baseUrl: string; candidateId: string; pin?: OriginPin }
	| { kind: "named"; baseUrl: string; candidateId: string; pin: OriginPin }
	| { kind: "refused"; reason: string };

/** The normalized http(s) origin of a bare origin URL, or null. */
export function plainOrigin(raw: string): string | null {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username || url.password || url.search || url.hash) return null;
	if (url.pathname !== "/" && url.pathname !== "") return null;
	return url.origin;
}

/** An origin that uses a DNS name, normalized, or null. */
export function namedOrigin(raw: string): string | null {
	const origin = plainOrigin(raw);
	if (!origin) return null;
	const { hostname } = new URL(origin);
	if (leadHost(hostname) !== hostname || isIpv4(hostname)) return null;
	return hostname.includes(".") ? origin : null;
}

/**
 * The normalized origin this pin may be used for, or null: a name, or HTTPS at exactly the
 * pinned address. The address must be private, and HTTPS needs a recorded key.
 */
export function pinnedOrigin(raw: string, pin: OriginPin): string | null {
	const origin = plainOrigin(raw);
	if (!origin || !isPrivateIpv4(pin.address)) return null;
	const secure = origin.startsWith("https:");
	if (secure && !/^[0-9a-f]{64}$/.test(pin.tlsKeySha256 ?? "")) return null;
	const atAddress = secure && new URL(origin).hostname === pin.address;
	return atAddress || namedOrigin(origin) ? origin : null;
}

/** A Docker daemon's own ports: Ancharr connects only through a read-only socket proxy. */
export const dockerDaemonPorts: ReadonlySet<number> = new Set([2375, 2376]);

export function samePin(a?: OriginPin, b?: OriginPin): boolean {
	return a?.address === b?.address && a?.tlsKeySha256 === b?.tlsKeySha256;
}

/**
 * How to connect to a discovered service. One found behind a proxy name is reached at its
 * upstream address when a proxy reading gives one and discovery saw the same service there;
 * otherwise by name, pinned to the address and certificate key discovery recorded.
 */
export function connectionTarget(
	candidate: Candidate,
	context: {
		candidates: readonly Candidate[];
		connections: readonly LeadConnection[];
		scope: DiscoveryScope;
		now: Date;
	},
): ConnectionTarget {
	const refused = (reason: string) => ({ kind: "refused" as const, reason });
	let scope: ReturnType<typeof validateScope>;
	try {
		scope = validateScope(context.scope);
	} catch {
		return refused("The scan range is not confirmed.");
	}
	if (!candidate.driver)
		return refused("Ancharr has no driver for this service.");
	if (!isPrivateIpv4(candidate.ip) || !inScope(candidate.ip, scope))
		return refused("The address is outside the ranges the owner confirmed.");
	if (candidate.driver === "docker" && dockerDaemonPorts.has(candidate.port))
		return refused(
			"Ancharr does not connect to a Docker daemon directly. Use a read-only socket proxy.",
		);
	const at = (c: Candidate, host: string) =>
		new URL(`${c.scheme ?? "http"}://${host}:${c.port}`).origin;
	const noKey = "The server's certificate key was not recorded. Scan it again.";
	const pinFor = (c: Candidate): OriginPin => ({
		address: c.ip,
		...(c.scheme === "https" && { tlsKeySha256: c.tlsKeySha256 }),
		pinnedAt: context.now.toISOString(),
	});
	const byAddress = (c: Candidate): ConnectionTarget => {
		const target = {
			kind: "address" as const,
			baseUrl: at(c, c.ip),
			candidateId: c.id,
		};
		if (c.scheme !== "https") return target;
		const pin = pinFor(c);
		return pinnedOrigin(target.baseUrl, pin)
			? { ...target, pin }
			: refused(noKey);
	};
	const name = candidate.hostHeader;
	if (!name) return byAddress(candidate);

	// Only the proxy that answered for this name, and only containers on its own Docker host:
	// the choice decides where a credential goes.
	const containers = containersOnHost(context.connections, [candidate.ip]);
	const upstreams = context.connections
		.filter((c) => c.reading?.ok && connectionAddress(c) === candidate.ip)
		.flatMap((c) => c.reading?.items ?? [])
		.filter((item) => item.kind === "route" && item.status !== "disabled")
		.filter((item) =>
			routeNames(item).some((pattern) => nameCovers(pattern, name)),
		)
		.flatMap((item) => {
			const upstream = routeUpstream(item);
			if (!upstream) return [];
			const matches = containers(upstream.host);
			if (matches.length === 0)
				return [{ ip: upstream.host, port: upstream.port }];
			return matches.flatMap((c) =>
				containerPorts(c.item)
					.filter(({ internal }) => internal === upstream.port)
					.map((port) => ({ ip: c.dockerHost, port: port.published })),
			);
		});
	const direct = context.candidates.find(
		(c) =>
			!c.hostHeader &&
			c.driver === candidate.driver &&
			inScope(c.ip, scope) &&
			isPrivateIpv4(c.ip) &&
			upstreams.some((u) => u.ip === c.ip && u.port === c.port),
	);
	if (direct) return byAddress(direct);

	const baseUrl = namedOrigin(at(candidate, name));
	if (!baseUrl)
		return refused(
			"The service answers to a name that is not a full DNS name.",
		);
	const pin = pinFor(candidate);
	return pinnedOrigin(baseUrl, pin)
		? { kind: "named", baseUrl, candidateId: candidate.id, pin }
		: refused(noKey);
}

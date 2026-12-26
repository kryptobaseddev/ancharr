/**
 * The engine's network boundary (T172). Engine-internal: tools and the agent never build an
 * HttpProbe; they name a target and a fingerprint id (see ProbeRequest in ./types).
 */

/**
 * Transport-level request, built only by the engine from a fingerprint's fixed paths.
 * Never exposed to a tool.
 */
export interface HttpProbe {
	scheme: "http" | "https";
	/** The pinned, scope-checked address; the connection always goes here. */
	ip: string;
	port: number;
	path: string;
	/** Host header to send for a name-based target. */
	hostHeader?: string;
	/** TLS server name for a name-based target. */
	sni?: string;
	/**
	 * Where the proxy at ip passes this request on to, as far as known: never contacted by the
	 * transport, but checked before every request like ip itself.
	 */
	upstreams?: readonly string[];
	timeoutMs: number;
	maxBytes: number;
	signal: AbortSignal;
}

export interface HttpReply {
	status: number;
	headers: Record<string, string>;
	/** Raw body, already cut to maxBytes by the transport. */
	body: string;
	truncated: boolean;
	/** For https: the certificate of this same connection, so the key matches what was fingerprinted. */
	tls?: TlsInfo;
}

/**
 * This address must not be contacted. The engine skips the work and records nothing for it, so
 * a refusal never looks like a closed port or a silent host.
 */
export class ContactRefused extends Error {}

export type ConnectResult = "open" | "refused" | "timeout";

const maxNames = 20;

/** The first names of a certificate. A wildcard further down still counts, so it takes the last place. */
export function certificateNames(all: readonly string[]): string[] {
	const wildcard = all.slice(maxNames).find((name) => name.includes("*"));
	return wildcard
		? [...all.slice(0, maxNames - 1), wildcard]
		: all.slice(0, maxNames);
}

/** One question in one datagram, sent to the device itself and never to a group or a broadcast address. */
export interface DirectQuestion {
	/** The pinned, scope-checked address; the question goes nowhere else. */
	ip: string;
	/** mDNS or UPnP. */
	port: 5353 | 1900;
	payload: Uint8Array;
	timeoutMs: number;
	signal: AbortSignal;
}

export interface TlsInfo {
	/** Certificate subject CN and DNS subject alternative names; untrusted. */
	names: string[];
	/** SHA-256 of the certificate's public key (SPKI), lowercase hex. */
	publicKeySha256: string;
}

/**
 * Everything the engine does on the network. Production uses unicast TCP, UDP, HTTP and DNS only;
 * tests inject a simulated homelab. Each call receives the already-resolved private address.
 */
export interface DiscoveryTransport {
	connect(
		ip: string,
		port: number,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<ConnectResult>;
	/** timeoutMs is a wall-clock deadline for the whole request, not an idle timeout. */
	http(probe: HttpProbe): Promise<HttpReply>;
	/** PTR lookup; servers as for resolve: the given in-scope resolvers, else the system one. */
	reverseDns(
		ip: string,
		signal: AbortSignal,
		servers?: readonly string[],
	): Promise<string[]>;
	/**
	 * A-record lookup. servers are scope-checked resolver addresses, queried on port 53; the
	 * system resolver is used only when there are none. The engine pins and scope-checks
	 * every answer.
	 */
	resolve(
		hostname: string,
		servers: readonly string[],
		signal: AbortSignal,
	): Promise<string[]>;
	/**
	 * What came back from that address, raw and capped; empty when nothing did. Without it a run
	 * asks no device what it is, as the repeated checks for changes do.
	 */
	ask?(question: DirectQuestion): Promise<Uint8Array[]>;
}

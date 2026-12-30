/**
 * Discovery engine contract (T172). Browser-safe: types and constants only.
 * Everything read from the network is untrusted text: capped, control-stripped and
 * carried in {@link UntrustedText} so no caller mistakes it for an instruction.
 */
import type { Driver } from "#/lib/adapters/providers";
import type { DiscoveryTransport } from "./transport";

/** One IPv4 range in CIDR form, such as 192.168.1.0/24. */
export type Cidr = string;

/**
 * One range exactly as the owner saw and confirmed it on the Start screen. LAN ranges are
 * RFC 1918; the Tailscale range lies inside 100.64.0.0/10 and is confirmed separately.
 */
export interface ScopeRange {
	cidr: Cidr;
	kind: "lan" | "tailscale";
	/** When the owner confirmed this exact range. A range without it is refused. */
	confirmedAt: string;
}

export interface DiscoveryScope {
	/** The only ranges the engine may contact. Every target is checked against them. */
	ranges: ScopeRange[];
	/**
	 * Never contacted even inside a range: the container's own bridge ranges and gateway
	 * (as /32), which the hub's interfaces show instead of the LAN.
	 */
	excluded: Cidr[];
}

/**
 * normal: the conservative default. slow: lower concurrency and wider pacing, offered when
 * intrusion prevention is suspected.
 */
export type DiscoveryPace = "normal" | "slow";

export interface DiscoveryBudget {
	/** Wall-clock limit for the whole run. */
	maxDurationMs: number;
	/** Simultaneous TCP connects or HTTP requests across the run. */
	concurrency: number;
	/** Minimum gap between two contacts with the same host. */
	perHostDelayMs: number;
	/** Per-connect and per-request timeout. */
	timeoutMs: number;
	/** Hard cap on contacts (connects + requests) in one run. */
	maxContacts: number;
	pace: DiscoveryPace;
}

export type DiscoveryStatus =
	| "pending"
	| "running"
	| "completed"
	| "cancelled"
	| "failed"
	| "budget-exhausted"
	/** The process stopped mid-run; resumable without repeating finished hosts. */
	| "interrupted"
	/** Stopped on suspected intrusion prevention; resume in slow mode with the owner's consent. */
	| "paused";

export interface DiscoveryRun {
	id: string;
	scope: DiscoveryScope;
	status: DiscoveryStatus;
	budget: DiscoveryBudget;
	startedAt?: string;
	finishedAt?: string;
	/** Fixed text, never network text. */
	error?: string;
}

/** Where a seed or a lead came from. */
export type SeedSource =
	| "auth-url"
	| "browser"
	| "network-profile"
	| "resolver"
	| "connection"
	| "owner-hint"
	| "lead";

export interface DiscoverySeed {
	/**
	 * IPv4 address or hostname; resolved once, pinned and scope-checked before any contact.
	 * "*.zone" with an upstream is never looked up: it only says where names under it lead.
	 */
	host: string;
	port?: number;
	source: SeedSource;
	/** Fixed text, such as "npm upstream", for seeds built from a connection's reading. */
	reason?: string;
	/**
	 * For a name served by a reverse proxy: every upstream the proxy readings name. The name is
	 * never probed when one is out of scope or cannot be resolved. A name without any known
	 * upstream is limited to "/".
	 */
	upstream?: string | readonly string[];
	/** A fact, not a target: it says where a name leads, and is never looked up or contacted. */
	known?: true;
}

export type ObservationSource =
	| "tcp"
	| "http"
	| "tls"
	| "dns"
	| "seed"
	| "lead"
	/** The device itself, asked directly. */
	| "mdns"
	| "upnp";

export type ObservationKind =
	| "port-open"
	| "port-refused"
	| "http-status"
	| "http-header"
	| "http-title"
	| "http-body-marker"
	| "http-json-key"
	| "tls-name"
	| "tls-key"
	| "reverse-dns"
	| "forward-dns"
	| "seed"
	/** What a device says about itself: one of the fixed kinds, brand and model, its host name. */
	| "self-kind"
	| "self-product"
	| "self-name";

/** Network text after capping and control-character stripping. Never an instruction. */
export interface UntrustedText {
	untrusted: true;
	text: string;
	/** The original was longer than the cap. */
	truncated: boolean;
}

export interface Observation {
	id: string;
	runId: string;
	ip: string;
	port: number | null;
	source: ObservationSource;
	kind: ObservationKind;
	value: UntrustedText;
	at: string;
}

/** One piece of evidence behind a candidate: an observation and what it proved. */
export interface Evidence {
	observationId: string;
	/** Fixed rule text from the fingerprint table, never network text. */
	rule: string;
	weight: number;
}

/** Services the hub recognizes but has no driver for. */
export const unsupportedServices = [
	"emby",
	"portainer",
	"proxmox",
	"truenas",
	"unraid",
	"grafana",
	"immich",
	"transmission",
	"jellyseerr",
] as const;
export type UnsupportedService = (typeof unsupportedServices)[number];

export type ServiceId = Driver | UnsupportedService;

/**
 * A host or address something on the network pointed at. host came from the network: it is
 * a syntactically valid hostname or IPv4, nothing more, and stays untrusted. inScope is set
 * by the engine; an out-of-scope lead is reported, never contacted, so the agent can batch
 * a question to the owner.
 */
export interface Lead {
	host: UntrustedText;
	port?: number;
	/** Fixed text naming what produced the lead, such as "npm upstream". */
	reason: string;
	/** At least one address it resolved to (once, then pinned) lies inside the scope. */
	inScope: boolean;
	/** Every address it resolved to, in or out of scope; empty when it did not resolve. */
	addresses: string[];
	/**
	 * For a name lead: full when its proxy upstream is known to be in scope, root-only when the
	 * upstream is unknown (only "/" is requested), blocked when it is out of
	 * scope or cannot be resolved.
	 */
	probe?: "full" | "root-only" | "blocked";
	/** The upstream addresses known for the name, checked before every request. */
	upstreams?: string[];
}

export interface Candidate {
	id: string;
	ip: string;
	port: number;
	/** The hub driver, or null for a recognized unsupported service or an unknown one. */
	driver: Driver | null;
	/** Recognized service, supported or not; null when nothing positive matched. */
	service: ServiceId | null;
	/** Display name: a fixed label for known services, else "Unknown service". */
	name: string;
	/** 0..1; 0 means no positive evidence. */
	confidence: number;
	evidence: Evidence[];
	/** The driver needs a key or password before a reading. */
	needsCredential: boolean;
	scheme?: "http" | "https";
	/** The name sent as Host and SNI when the service was found behind a name lead. */
	hostHeader?: string;
	/** Public-key SHA-256 of the TLS certificate; credentials bind to origin plus this key. */
	tlsKeySha256?: string;
	lead?: Lead;
	/**
	 * Services the evidence suggests but does not prove (a title or a word only). driver and
	 * service stay null; a follow-up probe with one of these fingerprint ids may confirm it.
	 */
	possible?: ServiceId[];
	/** The claim rests on a protocol-specific rule, not only on titles or words. */
	specific?: boolean;
	/** This look got no HTTP answer at all. */
	unanswered?: boolean;
	/** "/" answered 502, 503 or 504: something behind a proxy is down, the device unknown. */
	upstreamDown?: boolean;
	/**
	 * A later look saw another TLS key or another service than the stored row. The row says
	 * what that look proved; trust bound to the old key does not carry over.
	 */
	changed?: boolean;
	/** The TLS key the stored row had before it changed. */
	previousTlsKeySha256?: string;
	/** A later look got no answer: the identity is the last one seen, not a current one. */
	notSeenAt?: string;
}

/** A code-owned fingerprint id: probes run only the paths that fingerprint defines. */
export type FingerprintId = ServiceId;

/**
 * A follow-up probe as a tool may ask for it: an existing target plus a fingerprint id.
 * Never a URL, path, method or header; the engine maps the id to its fixed requests.
 */
export interface ProbeRequest {
	runId: string;
	target: { candidateId: string } | { observationId: string };
	fingerprint: FingerprintId;
}

/**
 * answered: some liveness port was open or refused, so every curated port was tried.
 * unanswered: every liveness port timed out. The host may still be alive behind a firewall;
 * it is never reported as absent.
 */
export type HostState = "answered" | "unanswered";

export type DiscoveryEvent =
	| { type: "run"; run: DiscoveryRun }
	| { type: "observation"; observation: Observation }
	| { type: "candidate"; candidate: Candidate }
	| { type: "lead"; lead: Lead }
	/** A swept host is finished; a resumed run skips it. */
	| { type: "host"; ip: string; state: HostState }
	/**
	 * The gateway (or the first answering host) stopped answering mid-scan: intrusion
	 * prevention or the gateway may be blocking the hub. The run ends "paused".
	 */
	| { type: "ips-suspected"; ip: string; pace: DiscoveryPace }
	/**
	 * The gateway looks like a firewall with intrusion prevention (UniFi, OPNsense). The run
	 * pauses before the sweep until the owner chooses a pace (resume with paceConfirmed).
	 */
	| { type: "gateway-ips"; ip: string; service: ServiceId }
	| {
			type: "progress";
			contacts: number;
			hostsDone: number;
			hostsTotal: number;
	  };

export interface RunDiscoveryOptions {
	scope: DiscoveryScope;
	seeds: DiscoverySeed[];
	signal: AbortSignal;
	onEvent?: (event: DiscoveryEvent) => void;
	transport?: DiscoveryTransport;
	budget?: Partial<DiscoveryBudget>;
	/** Defaults to {@link discoveryPorts}. */
	ports?: readonly number[];
	/** Stop at liveness and direct device descriptions. No service checks, leads or DNS lookups. */
	devicesOnly?: boolean;
	/** Asked first, before the sweep; its going quiet is the intrusion-prevention signal. */
	gateway?: string;
	/** Configured DNS servers; only those inside the scope are queried, on port 53. */
	resolvers?: readonly string[];
	/**
	 * Addresses the home's own servers know a device at. In the sweep they are asked what they are
	 * even when no port answers; one outside the scope is never contacted.
	 */
	known?: readonly string[];
	/** Hosts a stored run already finished; a resume never contacts them in the sweep again. */
	finishedHosts?: readonly string[];
	/** The owner chose the pace knowing what the gateway is; no gateway-ips pause. */
	paceConfirmed?: boolean;
	runId?: string;
}

/** Which swept addresses were finished. Anything in scope but in neither list was not reached. */
export interface DiscoveryCoverage {
	/** Addresses in the confirmed ranges after exclusions. */
	total: number;
	answered: string[];
	/** Every liveness port timed out: "no answer", never "nothing there". */
	unanswered: string[];
}

export interface DiscoveryResult {
	run: DiscoveryRun;
	observations: Observation[];
	candidates: Candidate[];
	leads: Lead[];
	coverage: DiscoveryCoverage;
}

/**
 * Conservative normal pace. Worst case for an empty /24: 254 hosts x 6 liveness ports at
 * 16 in parallel with 1 s timeouts is about 95 s; only answering hosts get every port.
 */
export const defaultBudget: DiscoveryBudget = {
	maxDurationMs: 5 * 60_000,
	concurrency: 16,
	perHostDelayMs: 50,
	timeoutMs: 1_000,
	maxContacts: 20_000,
	pace: "normal",
};

export const slowBudget: DiscoveryBudget = {
	maxDurationMs: 30 * 60_000,
	concurrency: 2,
	perHostDelayMs: 1_000,
	timeoutMs: 2_000,
	maxContacts: 20_000,
	pace: "slow",
};

/** Quick pass on every address; any answer, a refusal included, marks the host live. */
export const livenessPorts = [80, 443, 22, 53, 445, 8080] as const;

/** Curated TCP ports: web UIs and APIs of the 19 drivers and the listed unsupported services. */
export const discoveryPorts = [
	53, 80, 81, 443, 2019, 2283, 2375, 3000, 5000, 5001, 5055, 5076, 5380, 6767,
	6789, 7878, 8006, 8080, 8081, 8090, 8096, 8123, 8181, 8384, 8443, 8686, 8920,
	8989, 9000, 9090, 9091, 9443, 9696, 9999, 32400,
] as const;

/** Text caps for network values. */
export const textLimits = {
	observation: 512,
	title: 200,
	bodyBytes: 64 * 1024,
} as const;

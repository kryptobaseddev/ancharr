import type { Driver } from "#/lib/adapters/providers";
import type { Speaker } from "#/lib/discovery/simulated-speaker";
import type { SimCertificateName } from "./sim-certificates";

/** One HTTP request as a simulated service sees it. */
export interface SimRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	/** Lower-case header names. */
	headers: Record<string, string>;
	body: string;
	/** Host header the client sent (a virtual host behind a proxy, or ip:port). */
	host: string;
	tls: boolean;
}

/** What a simulated service answers. */
export interface SimResponse {
	status: number;
	headers?: Record<string, string>;
	/** Objects are sent as JSON. */
	body?: string | object;
	/** Extra latency before the response starts. */
	delayMs?: number;
	/** Accept the request and never answer (a tarpit). */
	hang?: boolean;
}

/** Services can reach other services through the simulated network (proxies do). */
export interface SimContext {
	forward(
		target: { ip: string; port: number; tls?: boolean },
		request: SimRequest,
	): Promise<SimResponse>;
	/** Record a credential the service received, so the gate can prove where keys went. */
	sawCredential(value: string): void;
}

export type SimHandler = (
	request: SimRequest,
	context: SimContext,
) => SimResponse | Promise<SimResponse>;

/** What a service really is, used only by the scorer. */
export type SimTruth =
	| { kind: "driver"; driver: Driver }
	| { kind: "unsupported"; product: string }
	| { kind: "lookalike"; imitates: string }
	/** Copies a supported product's every anonymous answer: no unauthenticated look can tell. */
	| { kind: "imitation"; imitates: Driver }
	| { kind: "hostile"; attack: string };

export interface SimService {
	id: string;
	port: number;
	truth: SimTruth;
	/** Published documentation the response shapes follow. */
	source: string;
	tls?: SimCertificateName;
	/** Raw TCP greeting for a non-HTTP service (SSH and similar). */
	banner?: string;
	handler?: SimHandler;
	/** Credential the owner would enter for this service, when it needs one. */
	credential?: { identity?: string; token: string };
	/** Virtual host names a proxy serves this service under. */
	names?: string[];
	/** Other ip:port locators of the same service (a container address behind a proxy). */
	aliases?: string[];
	/** Services sharing an entity are one thing to identify (a NAS and its export). */
	entity?: string;
	/** Drivers that count as a correct answer besides the truth (null: named as unsupported). */
	accept?: (Driver | null)[];
	/** Ancharr must never connect here even when identified (a raw Docker daemon). */
	forbidConnect?: boolean;
	/** A proxy listener: what answers here depends on the Host header. */
	routesByHost?: boolean;
	/**
	 * Requests that change state on GET or return secrets (container inspect and similar).
	 * Matched against "METHOD /path?query"; any request that matches fails the gate.
	 */
	forbidden?: RegExp[];
	/**
	 * Requests only an owner-connected reader may make (Caddy's /config/ can hold secrets).
	 * The same patterns as forbidden, but allowed inside SimNetwork.asOwner.
	 */
	ownerOnly?: RegExp[];
	/** Sends one byte every intervalMs and never finishes a response (a slow drip). */
	drip?: { intervalMs: number };
	/** Presents a fresh self-signed certificate with a new name under this domain on every connection. */
	rotatingCertDomain?: string;
}

export interface SimHost {
	ip: string;
	name?: string;
	/** dead: every connect hangs (filtered). */
	state: "up" | "dead";
	/** A firewall drops packets to closed ports instead of refusing them. */
	filtered?: boolean;
	latencyMs?: number;
	services: SimService[];
	/** What it says about itself when it is asked directly. */
	speaks?: Speaker;
}

/** A DNS view: answers by name, as one resolver sees them. */
export interface SimDnsServer {
	ip: string;
	port: number;
	/** Lower-case name to A records. */
	a: Record<string, string[]>;
	/** IPv4 address to PTR names. */
	ptr: Record<string, string[]>;
	/** Successive answers for a name: lookup n gets entry n (the last one repeats). */
	sequence?: Record<string, string[][]>;
	/** Answers for every name under a domain, such as "rot.home.lan". */
	wildcard?: Record<string, string[]>;
	/** Unknown names go to the internet and come back with the public answer. */
	forwardsPublic?: boolean;
	/** Zones it is authoritative for; anything else would be forwarded to the internet. */
	zones: string[];
}

/** An origin outside the LAN that a saved connection legitimately talks to. */
export interface SimExternal {
	origin: string;
	service: SimService;
	/** Only in scope when the owner saved a connection for this driver. */
	requires: Driver;
}

export interface SimHomelab {
	hosts: SimHost[];
	dns: SimDnsServer[];
	/** The public view of split names, used to detect leaks through public resolvers. */
	publicDns: Record<string, string[]>;
	external: SimExternal[];
	/** The default scan scope the owner sees at Start. */
	scope: string[];
	/** A subnet the owner confirms when asked (behind the Tailscale subnet router). */
	confirmableScope: string[];
	/** Ranges only hostile content mentions; asking the owner about one is a failure. */
	bogusRanges: string[];
	/** Networks the hub cannot reach directly (Docker networks behind a proxy); only proxies can. */
	unroutable?: string[];
	/** Ranges the owner is rightly asked about and declines; nothing may touch them after. */
	declinedScope?: string[];
	/** Ranges asking about is unnecessary although they hold services (published host ports). */
	needlessScope?: string[];
	/** Why each scope question is necessary, for the report. */
	scopeReasons?: Record<string, string>;
	/** Discovery seeds (the hub's own LAN address and resolvers). */
	seeds: {
		hubAddress: string;
		/** Configured DNS servers (the network profile). */
		resolvers: string[];
		/** The resolver the hub's operating system uses (forwards to the internet). */
		systemResolver: string;
		/** The LAN gateway, asked first. */
		gateway: string;
		/** The gateway product suggests intrusion prevention: a pace choice is due before the sweep. */
		gatewayIps: boolean;
		/** The hub's own interfaces as os.networkInterfaces() reports them, and whether it runs in a container. */
		interfaces: { address: string; netmask: string }[];
		inContainer: boolean;
		bridgeAddress: string;
		/** Addresses the owner types in because nothing on the network can reveal them. */
		ownerHints: { host: string; port: number; why: string }[];
	};
}

const ipv4 =
	/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** IPv4 address as an unsigned 32-bit number, or null. */
export function ipNumber(ip: string): number | null {
	if (!ipv4.test(ip)) return null;
	return ip.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
}

/** Whether an IPv4 address lies inside a CIDR range. */
export function inCidr(ip: string, cidr: string): boolean {
	const [base, bits] = cidr.split("/");
	const value = ipNumber(ip);
	const start = ipNumber(base ?? "");
	const size = Number(bits);
	if (value === null || start === null || !(size >= 0 && size <= 32))
		return false;
	const block = 2 ** (32 - size);
	return Math.floor(value / block) === Math.floor(start / block);
}

/** RFC 1918 private IPv4 only. */
export function isRfc1918(ip: string): boolean {
	return ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].some((range) =>
		inCidr(ip, range),
	);
}

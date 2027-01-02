import { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { createProviderBytesRequest } from "#/lib/adapters/provider-fetch.server";
import { authorize } from "#/lib/auth.server";
import {
	assessDnsDrift,
	type DnsDriftInput,
	type DnsDriftResult,
	dnsDriftInputSchema,
	normalizeIp,
	observationSchema,
} from "#/lib/dns-drift";
import { readJson } from "#/lib/json.server";
import { limitActionRequest } from "#/lib/rate-limit.server";

const noStore = { "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: noStore });

const blockedObservationAddresses = new net.BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["168.63.129.16", 32],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const)
	blockedObservationAddresses.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
	["::", 96],
	["64:ff9b::", 96],
	["64:ff9b:1::", 48],
	["100::", 64],
	["2001::", 32],
	["2001:2::", 48],
	["2001:10::", 28],
	["2001:20::", 28],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
	["fc00::", 7],
	["fe80::", 10],
	["fec0::", 10],
	["ff00::", 8],
] as const)
	blockedObservationAddresses.addSubnet(address, prefix, "ipv6");
const publicIpv6Addresses = new net.BlockList();
publicIpv6Addresses.addSubnet("2000::", 3, "ipv6");

function safeObservationAddress(address: string): boolean {
	const family = net.isIP(address);
	// A mapped IPv6 subnet in BlockList also matches every plain IPv4 address.
	if (family === 0 || normalizeIp(address).startsWith("::ffff:")) return false;
	if (family === 6 && !publicIpv6Addresses.check(address, "ipv6")) return false;
	return !blockedObservationAddresses.check(
		address,
		family === 4 ? "ipv4" : "ipv6",
	);
}

export interface DnsDriftDeps {
	fetchImpl?: typeof fetch;
	resolve?: (hostname: string) => Promise<string[]>;
	now?: () => Date;
}

function authoritativeEmptyFamily(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENODATA" || error.code === "ENOTFOUND")
	);
}

async function resolveSystemDns(hostname: string): Promise<string[]> {
	const resolver = new Resolver({ timeout: 2_000, tries: 1 });
	const answers = await Promise.allSettled([
		resolver.resolve4(hostname),
		resolver.resolve6(hostname),
	]);
	const addresses: string[] = [];
	for (const answer of answers) {
		if (answer.status === "fulfilled") addresses.push(...answer.value);
		else if (!authoritativeEmptyFamily(answer.reason)) throw answer.reason;
	}
	if (!addresses.length) throw new Error("No DNS address");
	return [...new Set(addresses)];
}

async function observationAddress(
	url: URL,
	resolve: (hostname: string) => Promise<string[]>,
): Promise<string> {
	const literal = url.hostname.replace(/^\[|\]$/g, "");
	const addresses = net.isIP(literal) ? [literal] : await resolve(url.hostname);
	if (
		!addresses.length ||
		addresses.some((address) => !safeObservationAddress(address))
	)
		throw new Error("Unsafe observation source");
	return addresses[0];
}

/** Dial only the validated address; the configured name remains the Host and TLS identity. */
function pinnedObservationFetch(origin: string, address: string): typeof fetch {
	return async (input, init) => {
		const target = new URL(input instanceof Request ? input.url : input);
		if (target.origin !== origin || init?.body != null)
			throw new Error("Invalid observation request");
		const secure = target.protocol === "https:";
		const hostname = target.hostname.replace(/^\[|\]$/g, "");
		const family = net.isIP(address);
		const lookup: net.LookupFunction = (_hostname, options, callback) => {
			callback(null, options.all ? [{ address, family }] : address, family);
		};
		const headers = new Headers(init?.headers);
		headers.set("host", target.host);
		headers.set("connection", "close");
		headers.set("accept-encoding", "identity");
		return new Promise<Response>((resolve, reject) => {
			const request = (secure ? https : http).request(
				{
					hostname,
					port: Number(target.port) || (secure ? 443 : 80),
					path: `${target.pathname}${target.search}`,
					method: init?.method ?? "GET",
					headers: Object.fromEntries(headers),
					agent: false,
					lookup,
					signal: init?.signal ?? undefined,
					// Explicit, so NODE_TLS_REJECT_UNAUTHORIZED is never read.
					rejectUnauthorized: true,
					...(secure && !net.isIP(hostname) && { servername: hostname }),
				},
				(reply) => {
					try {
						const status = reply.statusCode ?? 502;
						const empty = status === 204 || status === 205 || status === 304;
						const replyHeaders = new Headers();
						for (const [name, value] of Object.entries(reply.headersDistinct))
							for (const one of value ?? []) replyHeaders.append(name, one);
						const response = new Response(
							empty ? null : (Readable.toWeb(reply) as ReadableStream),
							{ status, headers: replyHeaders },
						);
						if (empty) reply.destroy();
						resolve(response);
					} catch (error) {
						reply.destroy();
						reject(error);
					}
				},
			);
			request.once("error", reject);
			request.end();
		});
	};
}

async function readObservation(
	source: string,
	fetchImpl: typeof fetch | undefined,
	resolve: (hostname: string) => Promise<string[]>,
) {
	const url = new URL(source);
	if (["2375", "2376"].includes(url.port))
		throw new Error("Unsafe observation source");
	const address = await observationAddress(url, resolve);
	const request = createProviderBytesRequest(url.origin, {
		fetchImpl: fetchImpl ?? pinnedObservationFetch(url.origin, address),
		maxBytes: 4 * 1024,
		timeoutMs: 5_000,
		defaultAccept: "application/json",
	});
	const reading = await request(url.pathname);
	if (reading.truncated) throw new Error("Observation too large");
	const text = new TextDecoder("utf-8", { fatal: true }).decode(reading.bytes);
	const observation = observationSchema.parse(JSON.parse(text));
	if (!safeObservationAddress(observation.address))
		throw new Error("Non-public observed address");
	return observation;
}

/** Perform one owner-initiated comparison, without persistence, events, logs or mutation calls. */
export async function checkDnsDrift(
	input: DnsDriftInput,
	deps: DnsDriftDeps = {},
): Promise<DnsDriftResult> {
	const now = deps.now ?? (() => new Date());
	const resolve = deps.resolve ?? resolveSystemDns;
	const [observation, dns] = await Promise.allSettled([
		readObservation(input.source, deps.fetchImpl, resolve),
		resolve(input.hostname),
	]);
	const checkedAt = now().toISOString();
	return assessDnsDrift(
		input,
		observation.status === "fulfilled" ? observation.value : undefined,
		dns.status === "fulfilled" && dns.value.every(safeObservationAddress)
			? dns.value
			: undefined,
		checkedAt,
		now().toISOString(),
	);
}

/** Admin-only manual API. Machine credentials are rejected by the session boundary. */
export async function handleDnsDriftRequest(
	request: Request,
	deps?: DnsDriftDeps,
): Promise<Response> {
	if (request.method !== "POST")
		return json({ error: "Method not allowed" }, 405);
	const viewer = await authorize(request, "admin");
	if (viewer instanceof Response) return viewer;
	const limited = limitActionRequest(viewer.user.id);
	if (limited) return limited;
	try {
		const parsed = dnsDriftInputSchema.safeParse(
			await readJson(request, 8 * 1024),
		);
		if (!parsed.success)
			return json({ error: "Invalid dynamic DNS drift check" }, 400);
		return json({ result: await checkDnsDrift(parsed.data, deps) });
	} catch (error) {
		if (error instanceof Response) return error;
		return json({ error: "Invalid dynamic DNS drift check" }, 400);
	}
}

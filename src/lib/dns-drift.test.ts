import { Resolver } from "node:dns/promises";
import http, { IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DNS_DRIFT_STALE_AFTER_MS,
	dnsDriftInputSchema,
	dnsDriftMessage,
} from "./dns-drift";
import { checkDnsDrift, handleDnsDriftRequest } from "./dns-drift.server";

const auth = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock("#/lib/auth.server", () => auth);

const NOW = "2030-01-02T00:00:00.000Z";
const observedAt = "2030-01-01T23:59:00.000Z";
const input = {
	hostname: "home.example.invalid",
	source: "https://updater.example.invalid/public-address",
	updater: "Synthetic router updater",
};
const now = () => new Date(NOW);
const observation = (address = "1.1.1.1", at = observedAt) =>
	Response.json({ address, observedAt: at });
const dnsError = (code: string) => Object.assign(new Error(code), { code });

function syntheticReply(
	status: number,
	options: { body?: string; end?: boolean } = {},
): IncomingMessage {
	const reply = new IncomingMessage(new net.Socket());
	reply.statusCode = status;
	reply.headers = { "content-type": "application/json" };
	if (options.body) reply.push(Buffer.from(options.body));
	if (options.end ?? true) {
		reply.complete = true;
		reply.push(null);
	}
	return reply;
}

function mockPinnedReply(reply: IncomingMessage) {
	return vi.spyOn(https, "request").mockImplementation((...args) => {
		const options = args[0];
		if (typeof options === "string" || options instanceof URL || !options)
			throw new Error("Expected request options");
		const callback = args.find(
			(value): value is (response: IncomingMessage) => void =>
				typeof value === "function",
		);
		const pending = new http.ClientRequest({
			...options,
			agent: false,
			lookup: undefined,
			createConnection: () => new net.Socket(),
		});
		pending.end = vi.fn(() => {
			callback?.(reply);
			return pending;
		});
		pending.destroy = vi.fn(() => pending);
		return pending;
	});
}

beforeEach(() => {
	auth.authorize.mockReset();
	auth.authorize.mockResolvedValue({ user: { id: "synthetic-admin" } });
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("checkDnsDrift", () => {
	it("reports a match with source, observation and DNS timestamps using a credential-free GET", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async () => observation());
		const resolve = vi.fn(async () => ["1.1.1.1"]);
		const result = await checkDnsDrift(input, { fetchImpl, resolve, now });

		expect(result).toEqual({
			state: "match",
			hostname: input.hostname,
			observationSource: input.source,
			updater: input.updater,
			observedAddress: "1.1.1.1",
			observedAt,
			dnsAddresses: ["1.1.1.1"],
			dnsCheckedAt: NOW,
		});
		expect(resolve).toHaveBeenCalledWith(input.hostname);
		expect(fetchImpl).toHaveBeenCalledOnce();
		const [url, init] = fetchImpl.mock.calls[0] ?? [];
		expect(String(url)).toBe(input.source);
		expect(init).toMatchObject({ method: "GET", redirect: "error" });
		expect(init?.body).toBeUndefined();
		expect(new Headers(init?.headers).has("authorization")).toBe(false);
	});

	it.each([
		"http://127.0.0.1/public-address",
		"http://0x7f000001/public-address",
		"http://168.63.129.16/public-address",
		"http://169.254.169.254/latest/meta-data/",
		"http://192.0.2.1/public-address",
		"http://192.88.99.1/public-address",
		"http://172.17.0.1:2375/containers/json",
		"http://1.0.0.1:2376/containers/json",
		"http://[::1]/public-address",
		"http://[::ffff:127.0.0.1]/public-address",
		"http://[2001:db8::1]/public-address",
		"http://[3fff::1]/public-address",
		"http://[4000::1]/public-address",
		"http://[fd00::1]/public-address",
	])("makes no request to an unsafe literal source: %s", async (source) => {
		const fetchImpl = vi.fn<typeof fetch>(async () => observation());
		const resolve = vi.fn(async () => ["1.1.1.1"]);
		const result = await checkDnsDrift(
			{ ...input, source },
			{ fetchImpl, resolve, now },
		);
		expect(result.state).toBe("unavailable");
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(resolve).toHaveBeenCalledOnce();
		expect(resolve).toHaveBeenCalledWith(input.hostname);
	});

	it.each(
		[
			["0.0.0.0"],
			["10.0.0.5"],
			["64:ff9b::7f00:1"],
			["100.64.0.1"],
			["168.63.129.16"],
			["169.254.169.254"],
			["192.0.2.1"],
			["192.88.99.1"],
			["198.51.100.1"],
			["2001::1"],
			["2001:db8::1"],
			["2002:7f00:1::1"],
			["203.0.113.1"],
			["3fff::1"],
			["5f00::1"],
			["fe80::1"],
			["::ffff:7f00:1"],
			["224.0.0.1"],
			["1.0.0.1", "192.168.1.5"],
		].map((answers) => ({ answers })),
	)("makes no request when DNS resolves to an unsafe source: %j", async ({
		answers,
	}) => {
		const fetchImpl = vi.fn<typeof fetch>(async () => observation());
		const resolve = vi.fn(async (hostname: string) =>
			hostname === "updater.example.invalid" ? answers : ["1.1.1.1"],
		);
		const result = await checkDnsDrift(input, { fetchImpl, resolve, now });
		expect(result.state).toBe("unavailable");
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(resolve).toHaveBeenCalledWith("updater.example.invalid");
	});

	it("pins the source connection to the validated address and preserves its TLS name", async () => {
		const reply = syntheticReply(200, {
			body: JSON.stringify({ address: "1.1.1.1", observedAt }),
		});
		const request = mockPinnedReply(reply);
		const resolve = vi.fn(async (hostname: string) => [
			hostname === "updater.example.invalid" ? "1.0.0.1" : "1.1.1.1",
		]);
		const result = await checkDnsDrift(input, { resolve, now });
		expect(result.state).toBe("match");
		expect(
			resolve.mock.calls.filter(([host]) => host === "updater.example.invalid"),
		).toHaveLength(1);
		const options = request.mock.calls[0]?.[0] as RequestOptions;
		expect(options).toMatchObject({
			hostname: "updater.example.invalid",
			servername: "updater.example.invalid",
		});
		expect(options.headers).toMatchObject({ host: "updater.example.invalid" });
		const callbackOne = vi.fn();
		options.lookup?.("updater.example.invalid", {}, callbackOne);
		expect(callbackOne).toHaveBeenCalledWith(null, "1.0.0.1", 4);
		const callbackAll = vi.fn();
		options.lookup?.("updater.example.invalid", { all: true }, callbackAll);
		expect(callbackAll).toHaveBeenCalledWith(
			null,
			[{ address: "1.0.0.1", family: 4 }],
			4,
		);
	});

	it.each([
		205, 999,
	])("destroys a rejected or empty response with status %i", async (status) => {
		const reply = syntheticReply(status, { body: "unbounded", end: false });
		const destroy = vi.spyOn(reply, "destroy");
		mockPinnedReply(reply);
		const resolve = vi.fn(async (hostname: string) => [
			hostname === "updater.example.invalid" ? "1.0.0.1" : "1.1.1.1",
		]);
		const result = await checkDnsDrift(input, { resolve, now });
		expect(result.state).toBe("unavailable");
		expect(destroy).toHaveBeenCalled();
	});

	it("refuses a redirect without contacting its target", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async () =>
			Response.redirect("http://127.0.0.1/public-address", 302),
		);
		const resolve = vi.fn(async () => ["1.1.1.1"]);
		const result = await checkDnsDrift(input, { fetchImpl, resolve, now });
		expect(result.state).toBe("unavailable");
		expect(fetchImpl).toHaveBeenCalledOnce();
	});

	it("reports drift and points only to the configured updater", async () => {
		const result = await checkDnsDrift(input, {
			fetchImpl: async () => observation(),
			resolve: async () => ["8.8.8.8"],
			now,
		});
		expect(result.state).toBe("drift");
		expect(dnsDriftMessage(result)).toContain(input.updater);
		expect(dnsDriftMessage(result)).toContain(
			"did not change DNS or the updater",
		);
	});

	it.each([
		["2606:4700::1111", "8.8.8.8", "IPv6"],
		["1.1.1.1", "2606:4700::1111", "IPv4"],
	])("draws no conclusion across address families: %s and %s", async (observed, dns, kind) => {
		const result = await checkDnsDrift(input, {
			fetchImpl: async () => observation(observed),
			resolve: async (hostname) => [
				hostname === input.hostname ? dns : "1.0.0.1",
			],
			now,
		});
		expect(result.state).toBe("unavailable");
		expect(dnsDriftMessage(result)).toContain(`reports an ${kind} address`);
	});

	it("names the other addresses that visitors can reach on a match", async () => {
		const result = await checkDnsDrift(input, {
			fetchImpl: async () => observation(),
			resolve: async () => ["1.1.1.1", "8.8.8.8", "2606:4700::1111"],
			now,
		});
		expect(result.state).toBe("match");
		expect(dnsDriftMessage(result)).toContain("DNS also returns 8.8.8.8.");
	});

	it("reports unavailable without leaking source errors or claiming drift", async () => {
		const secret = "synthetic-source-secret";
		const sourceFailed = await checkDnsDrift(input, {
			fetchImpl: async () => {
				throw new Error(secret);
			},
			resolve: async () => ["1.1.1.1"],
			now,
		});
		const dnsFailed = await checkDnsDrift(input, {
			fetchImpl: async () => observation(),
			resolve: async () => {
				throw new Error(secret);
			},
			now,
		});
		for (const result of [sourceFailed, dnsFailed]) {
			expect(result.state).toBe("unavailable");
			expect(JSON.stringify(result)).not.toContain(secret);
			expect(dnsDriftMessage(result)).toContain(
				"No match or drift conclusion is available.",
			);
		}
	});

	it("reports stale observations even when the addresses differ", async () => {
		const staleAt = new Date(
			Date.parse(NOW) - DNS_DRIFT_STALE_AFTER_MS - 1,
		).toISOString();
		const result = await checkDnsDrift(input, {
			fetchImpl: async () => observation("1.1.1.1", staleAt),
			resolve: async () => ["8.8.8.8"],
			now,
		});
		expect(result).toMatchObject({
			state: "stale",
			observedAt: staleAt,
			dnsCheckedAt: NOW,
		});
	});

	it("compares equivalent IPv6 spellings and rejects malformed observations", async () => {
		const ipv6 = "2606:4700:0:0:0:0:0:1111";
		const match = await checkDnsDrift(input, {
			fetchImpl: async () => observation(ipv6),
			resolve: async () => ["2606:4700::1111"],
			now,
		});
		expect(match.state).toBe("match");
		const malformed = await checkDnsDrift(input, {
			fetchImpl: async () =>
				Response.json({ address: "not-an-ip", observedAt }),
			resolve: async () => ["1.1.1.1"],
			now,
		});
		expect(malformed.state).toBe("unavailable");
	});

	it("accepts an authoritative empty DNS family without discarding the other", async () => {
		vi.spyOn(Resolver.prototype, "resolve4").mockResolvedValue(["1.1.1.1"]);
		vi.spyOn(Resolver.prototype, "resolve6").mockRejectedValue(
			dnsError("ENODATA"),
		);
		const result = await checkDnsDrift(input, {
			fetchImpl: async () => observation(),
			now,
		});
		expect(result.state).toBe("match");
	});

	it("makes a partial DNS failure unavailable instead of drift", async () => {
		vi.spyOn(Resolver.prototype, "resolve4").mockImplementation(
			async (hostname) => {
				if (hostname === input.hostname) throw dnsError("SERVFAIL");
				return ["1.0.0.1"];
			},
		);
		vi.spyOn(Resolver.prototype, "resolve6").mockImplementation(
			async (hostname) => {
				if (hostname === input.hostname) return ["2606:4700::1111"];
				throw dnsError("ENODATA");
			},
		);
		const result = await checkDnsDrift(input, {
			fetchImpl: async () => observation(),
			now,
		});
		expect(result.state).toBe("unavailable");
	});

	it("rejects a non-public observed address", async () => {
		const result = await checkDnsDrift(input, {
			fetchImpl: async () => observation("192.168.1.5"),
			resolve: async () => ["1.1.1.1"],
			now,
		});
		expect(result.state).toBe("unavailable");
		expect(result.observedAddress).toBeUndefined();
	});

	it.each(
		[["192.168.1.5"], ["1.1.1.1", "10.0.0.5"]].map((answers) => ({
			answers,
		})),
	)("makes split-horizon or mixed private DNS unavailable: %j", async ({
		answers,
	}) => {
		const resolve = vi.fn(async (hostname: string) =>
			hostname === "updater.example.invalid" ? ["1.0.0.1"] : answers,
		);
		const result = await checkDnsDrift(input, {
			fetchImpl: async () => observation(),
			resolve,
			now,
		});
		expect(result.state).toBe("unavailable");
		expect(result.observedAddress).toBe("1.1.1.1");
		expect(result.dnsAddresses).toEqual([]);
	});
});

it("rejects credentials or extra secret fields instead of accepting a credentialed source", () => {
	for (const source of [
		"https://token@updater.example.invalid/public-address",
		"https://updater.example.invalid/public-address?token=secret",
		"https://updater.example.invalid/public-address#secret",
	]) {
		expect(dnsDriftInputSchema.safeParse({ ...input, source }).success).toBe(
			false,
		);
	}
	expect(
		dnsDriftInputSchema.safeParse({ ...input, token: "secret" }).success,
	).toBe(false);
});

it("keeps the API admin-only and makes no outbound read when authorization fails", async () => {
	auth.authorize.mockResolvedValue(
		Response.json({ error: "Sign in" }, { status: 401 }),
	);
	const fetchImpl = vi.fn<typeof fetch>(async () => observation());
	const resolve = vi.fn(async () => ["1.1.1.1"]);
	const response = await handleDnsDriftRequest(
		new Request("https://ancharr.example.invalid/api/dns-drift", {
			method: "POST",
			body: JSON.stringify(input),
		}),
		{ fetchImpl, resolve, now },
	);
	expect(response.status).toBe(401);
	expect(auth.authorize).toHaveBeenCalledWith(expect.any(Request), "admin");
	expect(fetchImpl).not.toHaveBeenCalled();
	expect(resolve).not.toHaveBeenCalled();
});

it("limits how often one administrator can start a check", async () => {
	auth.authorize.mockResolvedValue({ user: { id: "synthetic-limited" } });
	const fetchImpl = vi.fn<typeof fetch>(async () => observation());
	const resolve = vi.fn(async () => ["1.1.1.1"]);
	const send = () =>
		handleDnsDriftRequest(
			new Request("https://ancharr.example.invalid/api/dns-drift", {
				method: "POST",
				body: JSON.stringify(input),
			}),
			{ fetchImpl, resolve, now },
		);
	let last = await send();
	for (let i = 0; i < 100 && last.status === 200; i++) last = await send();
	expect(last.status).toBe(429);
	const reads = fetchImpl.mock.calls.length;
	expect((await send()).status).toBe(429);
	expect(fetchImpl).toHaveBeenCalledTimes(reads);
});

it("keeps blocked-source API responses no-store and makes no observation request", async () => {
	const fetchImpl = vi.fn<typeof fetch>(async () => observation());
	const resolve = vi.fn(async () => ["1.1.1.1"]);
	const response = await handleDnsDriftRequest(
		new Request("https://ancharr.example.invalid/api/dns-drift", {
			method: "POST",
			body: JSON.stringify({ ...input, source: "http://127.0.0.1:2375/" }),
		}),
		{ fetchImpl, resolve, now },
	);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toMatchObject({
		result: { state: "unavailable" },
	});
	expect(auth.authorize).toHaveBeenCalledWith(expect.any(Request), "admin");
	expect(fetchImpl).not.toHaveBeenCalled();
});

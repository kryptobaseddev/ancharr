import fs, { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testOrigin,
} from "#/lib/test-auth";

// Nginx Proxy Manager and Ancharr on one Docker network, as Docker's own DNS names them.
const proxy = "172.22.0.2";
const gateway = "172.22.0.1";
const dns = vi.hoisted(() => ({
	/** Containers Docker knows, by address. */
	names: {} as Record<string, string>,
	/** What the home network's DNS says about everything else. */
	upstream: undefined as string | undefined,
	lookups: 0,
}));
/** Docker's DNS: its own containers first, everything else from the home network's DNS. */
vi.mock("node:dns/promises", () => ({
	Resolver: class {
		setServers(servers: string[]) {
			expect(servers).toEqual(["127.0.0.11"]);
		}
		async resolvePtr(name: string) {
			dns.lookups++;
			const ip = name.replace(".in-addr.arpa", "").split(".").reverse();
			const found = dns.names[ip.join(".")] ?? dns.upstream;
			if (!found) throw new Error("ENOTFOUND");
			return [found];
		}
	},
}));

const head =
	"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n";
/** One line of /proc/net/route, whose numbers are written backwards. */
const route = (name: string, to: string, via: string, mask: string) =>
	`${[name, to, via, "0001\t0\t0\t0", mask, "0\t0\t0"].join("\t")}\n`;
const byDefault = route("eth0", "00000000", "010016AC", "00000000");
const npmNetwork = route("eth0", "000016AC", "00000000", "0000FFFF");
const secondNetwork = route("eth1", "000017AC", "00000000", "0000FFFF");
const oneNetwork = head + byDefault + npmNetwork;
const twoNetworks = oneNetwork + secondNetwork;
const secondGateway = "172.23.0.1";
/** What /proc/net/route holds; undefined when it cannot be read. */
let routes: string | undefined;

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(os.tmpdir(), "ancharr-proxy-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_TRUSTED_PROXIES", "");
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(os, "networkInterfaces").mockReturnValue({
		eth0: [
			{
				address: "172.22.0.3",
				netmask: "255.255.0.0",
				family: "IPv4",
				internal: false,
			},
		],
		eth1: [
			{
				address: "172.23.0.3",
				netmask: "255.255.0.0",
				family: "IPv4",
				internal: false,
			},
		],
	} as unknown as ReturnType<typeof os.networkInterfaces>);
	dns.names = {
		[proxy]: "npm-app-1.npm_default",
		"172.22.0.3": "ancharr.npm_default",
	};
	dns.upstream = undefined;
	routes = oneNetwork;
	const { readFileSync } = fs;
	vi.spyOn(fs, "readFileSync").mockImplementation(((...args: [string]) => {
		if (args[0] !== "/proc/net/route") return readFileSync(...args);
		if (routes === undefined) throw new Error("ENOENT");
		return routes;
	}) as typeof fs.readFileSync);
	const shared = globalThis as Record<symbol, unknown>;
	delete shared[Symbol.for("ancharr.rate-limit")];
	delete shared[Symbol.for("ancharr.rate-limit.warned")];
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.doUnmock("#/lib/better-auth.server");
});

/** One loaded copy of the server's modules, on the test's database. */
async function load() {
	vi.resetModules();
	stubAuth();
	const { sqlite } = await import("#/db");
	const { handleProxyQuestion, isTrustedProxy } = await import(
		"#/lib/trusted-proxy.server"
	);
	const { guardAuthRequest } = await import("#/lib/rate-limit.server");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	/** The page's own request as it arrives; the proxy added the browser's address. */
	const question = async (
		body?: unknown,
		{
			peer = proxy,
			session = "admin",
			origin = testOrigin as string | null,
			extra = {} as Record<string, string>,
		} = {},
	) => {
		const headers = sessionHeaders(session, origin);
		headers.set("Host", new URL(testOrigin).host);
		headers.set("X-Forwarded-For", "192.0.2.1, 192.168.1.50");
		for (const [name, value] of Object.entries(extra)) headers.set(name, value);
		const response = await handleProxyQuestion(
			new Request(`${testOrigin}/api/setup?proxy`, {
				method: body ? "POST" : "GET",
				headers,
				body: body ? JSON.stringify(body) : undefined,
			}),
			peer,
		);
		return { status: response.status, ...(await response.json()) };
	};
	/** The status of a wrong password from this peer, saying it forwards for this client. */
	const fail = async (peer: string, forwarded: string) =>
		(
			await guardAuthRequest(
				new Request(`${testOrigin}/api/auth/sign-in/email`, {
					method: "POST",
					headers: { "X-Forwarded-For": forwarded },
					body: "{}",
				}),
				peer,
				async () => new Response("{}", { status: 401 }),
				undefined,
				isTrustedProxy,
			)
		).status;
	/** Whether twenty wrong passwords, each with another forged address, are stopped after ten. */
	const forgeryStops = async (peer: string) => {
		const seen: number[] = [];
		for (let i = 1; i <= 20; i++) seen.push(await fail(peer, `6.6.6.${i}`));
		return seen.indexOf(429) === 10 && seen.lastIndexOf(401) === 9;
	};
	const audit = () =>
		sqlite
			.prepare(
				"SELECT action, target, user_id AS userId FROM audit_log WHERE action LIKE 'auth.proxy%' ORDER BY id",
			)
			.all();
	return { question, fail, forgeryStops, audit };
}

const ask = {
	state: "ask",
	address: proxy,
	container: "npm-app-1.npm_default",
	declined: false,
};
const yes = { answer: "yes", address: proxy, container: ask.container };
const no = { ...yes, answer: "no" };

it("asks about the proxy, and a yes counts each visitor alone at once, in every loaded copy", async () => {
	const startup = await load();
	const routes = await load();
	expect(await startup.forgeryStops(proxy)).toBe(true);
	expect(await routes.question()).toMatchObject(ask);
	expect(await routes.question(yes)).toMatchObject({ state: "trusted" });
	for (const copy of [startup, routes])
		expect(await copy.fail(proxy, "192.168.1.51")).toBe(401);
	// What a visitor wrote stays left of the address the proxy added, and is never read.
	const seen: number[] = [];
	for (let i = 1; i <= 12; i++)
		seen.push(await startup.fail(proxy, `6.6.6.${i}, 192.168.1.66`));
	expect(seen.slice(9)).toEqual([401, 429, 429]);
	expect(routes.audit()).toEqual([
		{ action: "auth.proxy.trusted", target: proxy, userId: "u-admin" },
	]);
});

it("remembers a no, and lets an administrator take a yes back", async () => {
	const { question, forgeryStops, audit } = await load();
	expect(await question(no)).toMatchObject({ ...ask, declined: true });
	expect(await question()).toMatchObject({ declined: true });
	await question(yes);
	// Also from an address without the proxy, where only the saved answer shows.
	const direct = { peer: "172.22.0.9", extra: { "X-Forwarded-For": "" } };
	expect(await question(undefined, direct)).toMatchObject({ state: "trusted" });
	expect(await question(no, direct)).toMatchObject({ state: "none" });
	expect(await question()).toMatchObject({ declined: true });
	expect(await forgeryStops(proxy)).toBe(true);
	expect(audit()).toMatchObject([
		{ action: "auth.proxy.declined" },
		{ action: "auth.proxy.trusted" },
		{ action: "auth.proxy.declined" },
	]);
});

it("never offers a gateway, Ancharr itself or an address outside its main network, whatever a DNS server says", async () => {
	const { question, forgeryStops, audit } = await load();
	const outside = ["127.0.0.1", "::1", "fd00::2", "192.168.1.3", "172.21.0.9"];
	const never = [gateway, "172.22.0.3", "172.22.0.0", "172.22.255.255"];
	// An honest server knows none of them; a hostile one names all like a container.
	for (const upstream of [undefined, "my-proxy.npm_default"])
		for (const table of [oneNetwork, twoNetworks]) {
			dns.upstream = upstream;
			routes = table;
			for (const peer of [...never, ...outside, secondGateway]) {
				expect(await question(undefined, { peer })).toMatchObject({
					state: "advice",
					address: peer,
				});
				for (const container of [undefined, "my-proxy.npm_default"])
					expect(
						await question(
							{ answer: "yes", address: peer, container },
							{ peer },
						),
					).toMatchObject({ status: 409 });
			}
			expect(await question()).toMatchObject(ask);
		}
	for (const peer of [gateway, secondGateway])
		expect(await forgeryStops(peer)).toBe(true);
	expect(audit()).toEqual([]);
	// The advice can be hidden, which trusts nothing.
	expect(
		await question({ answer: "no", address: gateway }, { peer: gateway }),
	).toMatchObject({ state: "advice", declined: true });
});

it("explains a proxy on another of Ancharr's networks, and offers it once that is the main one", async () => {
	const { question } = await load();
	routes = twoNetworks;
	const peer = "172.23.0.5";
	dns.names[peer] = "npm.app.second_default";
	dns.names["172.23.0.3"] = "ancharr.second_default";
	expect(await question(undefined, { peer })).toMatchObject({
		state: "advice",
		otherNetwork: true,
	});
	expect(await question(undefined, { peer: gateway })).toMatchObject({
		otherNetwork: false,
	});
	routes =
		head +
		route("eth1", "00000000", "010017AC", "00000000") +
		npmNetwork +
		secondNetwork;
	expect(await question(undefined, { peer })).toMatchObject({
		state: "ask",
		container: "npm.app.second_default",
	});
});

it("offers nothing and trusts nothing when the routes do not show one ordinary main network", async () => {
	const { question, forgeryStops } = await load();
	await question(yes);
	const link = (mask: string) => route("eth0", "000016AC", "00000000", mask);
	for (const table of [
		undefined,
		"",
		head,
		head + npmNetwork,
		twoNetworks + route("eth1", "00000000", "010017AC", "00000000"),
		oneNetwork + route("tun0", "00000000", "00000000", "00000080"),
		head + route("eth0", "00000000", "010016AC", "00000080") + npmNetwork,
		head + byDefault + link("000000FE"),
		head + byDefault,
		head + byDefault + link("FFFFFFFF"),
		head + byDefault + link("00FF00FF"),
		head + byDefault + link("nonsense"),
		oneNetwork + route("eth0", "000018AC", "00000000", "0000FFFF"),
		head + route("eth0", "00000000", "010017AC", "00000000") + npmNetwork,
	]) {
		routes = table;
		expect(await question()).toMatchObject({ state: "advice" });
		const shared = globalThis as Record<symbol, unknown>;
		(
			shared[Symbol.for("ancharr.rate-limit")] as Map<string, Map<string, 0>>
		)?.forEach((windows) => {
			windows.clear();
		});
		expect(await forgeryStops(proxy)).toBe(true);
	}
	routes = oneNetwork;
	expect(await question()).toMatchObject({ state: "trusted" });
});

it("does not offer a machine that only the home network's DNS names", async () => {
	const { question } = await load();
	dns.names["172.22.0.20"] = "nas.lan";
	expect(await question(undefined, { peer: "172.22.0.20" })).toMatchObject({
		state: "advice",
	});
});

it("looks a name up once for a forwarded request from the trusted address, and never for another", async () => {
	const { question, fail } = await load();
	await question(yes);
	dns.lookups = 0;
	await fail(proxy, "192.168.1.50");
	expect(dns.lookups).toBe(1);
	await fail(gateway, "192.168.1.50");
	await fail("172.22.0.9", "192.168.1.50");
	expect(dns.lookups).toBe(1);
});

it("asks only when the proxy itself wrote the address and the host is Ancharr's", async () => {
	const { question } = await load();
	for (const extra of [
		// No proxy, or one that hands on whatever a visitor claims.
		{ "X-Forwarded-For": "192.0.2.1" },
		{ "X-Forwarded-For": "junk" },
		{ Host: "other.example.org" },
	] as Record<string, string>[]) {
		expect(await question(undefined, { extra })).toMatchObject({
			state: "none",
		});
		expect(await question(yes, { extra })).toMatchObject({ status: 409 });
	}
	// The answer is for what the question named, not for whoever is there now.
	for (const other of [
		{ ...yes, address: "172.22.0.4" },
		{ ...yes, container: "jellyfin.npm_default" },
	])
		expect(await question(other)).toMatchObject({ status: 409 });
	expect(await question({ ...yes, extra: 1 })).toMatchObject({ status: 400 });
	expect(await question()).toMatchObject(ask);
});

it("ends the trust for good when Docker gives the address to another container", async () => {
	const { question, fail, forgeryStops, audit } = await load();
	await question(yes);
	expect(await fail(proxy, "192.168.1.50")).toBe(401);
	dns.names[proxy] = "jellyfin.npm_default";
	expect(await forgeryStops(proxy)).toBe(true);
	expect(audit()).toMatchObject([
		{ action: "auth.proxy.trusted" },
		{ action: "auth.proxy.ended", target: proxy, userId: null },
	]);
	// Even when the proxy comes back to it, an administrator is asked again.
	dns.names[proxy] = ask.container;
	expect(await question()).toMatchObject(ask);
});

it("asks again when the proxy has a new address, and trusts the old one no longer", async () => {
	const { question, forgeryStops, audit } = await load();
	await question(yes);
	const moved = "172.22.0.5";
	dns.names = {
		"172.22.0.3": "ancharr.npm_default",
		[moved]: ask.container,
	};
	expect(await question(undefined, { peer: moved })).toMatchObject({
		...ask,
		address: moved,
	});
	expect(audit().at(-1)).toMatchObject({ action: "auth.proxy.ended" });
	expect(await forgeryStops(moved)).toBe(true);
	dns.names[proxy] = ask.container;
	expect(await forgeryStops(proxy)).toBe(true);
});

it("trusts no request while Docker cannot name the address, and keeps the answer", async () => {
	const { question, fail, forgeryStops } = await load();
	await question(yes);
	const { names } = dns;
	dns.names = {};
	expect(await forgeryStops(proxy)).toBe(true);
	dns.names = names;
	expect(await fail(proxy, "192.168.1.50")).toBe(401);
});

it("trusts one proxy at a time", async () => {
	const { question, forgeryStops } = await load();
	await question(yes);
	const second = { address: "172.22.0.6", container: "caddy.npm_default" };
	dns.names[second.address] = second.container;
	expect(
		await question({ answer: "yes", ...second }, { peer: second.address }),
	).toMatchObject({ state: "trusted", ...second });
	expect(await forgeryStops(proxy)).toBe(true);
});

it("lets ANCHARR_TRUSTED_PROXIES win: nobody is asked and an earlier yes does not count", async () => {
	const before = await load();
	await before.question(yes);
	vi.stubEnv("ANCHARR_TRUSTED_PROXIES", "172.22.0.9");
	const { question, fail, forgeryStops } = await load();
	expect(await question()).toMatchObject({ state: "none" });
	expect(await question(yes)).toMatchObject({ status: 409 });
	expect(await forgeryStops(proxy)).toBe(true);
	for (let i = 1; i <= 12; i++)
		expect(await fail("172.22.0.9", `192.168.1.${i}`)).toBe(401);
});

it("takes an answer only from a signed-in administrator on Ancharr's own page", async () => {
	const { question, forgeryStops, audit } = await load();
	const refused: [number, Parameters<typeof question>[1]][] = [
		[401, { session: "" }],
		[403, { session: "member" }],
		[403, { session: "banned" }],
		[403, { origin: null }],
		[403, { origin: "https://evil.example.test" }],
		[401, { extra: { "x-api-key": testMcpKeys.propose } }],
		[401, { extra: { Authorization: `Bearer ${testMcpKeys.propose}` } }],
	];
	for (const [status, as] of refused)
		for (const body of [yes, no])
			expect(await question(body, as)).toMatchObject({ status });
	for (const session of ["", "member", "banned"])
		expect((await question(undefined, { session })).status).toBeGreaterThan(
			400,
		);
	expect(audit()).toEqual([]);
	expect(await question()).toMatchObject(ask);
	expect(await forgeryStops(proxy)).toBe(true);
});

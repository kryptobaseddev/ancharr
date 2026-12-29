import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
	applyRouteProviders,
	inspectRouteProviders,
	type RouteSpec,
} from "./route-providers.server";

const DNS_TOKEN = "synthetic-dns-token";
const NPM_PASSWORD = "synthetic-npm-password";
const NPM_JWT = "synthetic-npm-jwt";
const DNS = "10.0.0.53:5380";
const NPM = "10.0.0.81:81";
const RECORDS =
	"/api/zones/records/get?domain=app.home.lan&zone=home.lan&listZone=false";

const spec = (over: Partial<RouteSpec> = {}): RouteSpec => ({
	zone: "home.lan",
	fqdn: "app.home.lan",
	recordIp: "10.0.0.81",
	upstream: { ip: "10.0.0.20", port: 8080, scheme: "http" },
	dns: { driver: "technitium", baseUrl: `http://${DNS}`, token: DNS_TOKEN },
	proxy: {
		config: {
			driver: "npm",
			baseUrl: `http://${NPM}`,
			identity: "admin@example.test",
			token: NPM_PASSWORD,
		},
		accessListId: 3,
		certificateId: 7,
	},
	...over,
});

const aRecord = {
	name: "app.home.lan",
	type: "A",
	ttl: 300,
	disabled: false,
	rData: { ipAddress: "10.0.0.81" },
};
const goodHost = {
	id: 42,
	domain_names: ["app.home.lan"],
	forward_scheme: "http",
	forward_host: "10.0.0.20",
	forward_port: 8080,
	certificate_id: 7,
	access_list_id: 3,
	ssl_forced: true,
	enabled: true,
	locations: [],
	advanced_config: "",
	meta: { nginx_online: true },
};

type Call = {
	method: string;
	url: string;
	headers: Record<string, string>;
	body?: string;
};
type Reply = unknown | Response | Error;

/** Synthetic Technitium + NPM: mutable state, every call recorded, no network. */
function lab() {
	const state = {
		zone: {
			name: "home.lan",
			type: "Primary",
			internal: false,
			disabled: false,
		} as Record<string, unknown>,
		records: [] as unknown[],
		proxyHosts: [] as unknown[],
		redirectionHosts: [] as unknown[],
		deadHosts: [] as unknown[],
		cert: {
			id: 7,
			domain_names: ["*.home.lan"],
			expires_on: "2099-01-01T00:00:00.000Z",
			provider: "other",
		} as unknown,
		acl: {
			id: 3,
			satisfy_any: false,
			pass_auth: false,
			items: [],
			clients: [
				{ directive: "allow", address: "10.0.0.0/24" },
				{ directive: "allow", address: "192.168.1.0/24" },
				{ directive: "deny", address: "all" },
			],
		} as unknown,
		onLogin: (): Reply => ({
			token: NPM_JWT,
			expires: "2099-01-01T00:00:00.000Z",
		}),
		onAdd: (): Reply => {
			state.records.push(aRecord);
			return { status: "ok", response: {} };
		},
		onCreate: (): Reply => {
			state.proxyHosts.push(goodHost);
			return goodHost;
		},
	};
	const calls: Call[] = [];
	const routes = (): Record<string, () => Reply> => ({
		[`GET ${DNS}${RECORDS}`]: () => ({
			status: "ok",
			response: { zone: state.zone, records: state.records },
		}),
		[`POST ${DNS}/api/zones/records/add`]: () => state.onAdd(),
		[`POST ${NPM}/api/tokens`]: () => state.onLogin(),
		[`GET ${NPM}/api/nginx/proxy-hosts`]: () => state.proxyHosts,
		[`GET ${NPM}/api/nginx/redirection-hosts`]: () => state.redirectionHosts,
		[`GET ${NPM}/api/nginx/dead-hosts`]: () => state.deadHosts,
		[`GET ${NPM}/api/nginx/certificates/7`]: () => state.cert,
		[`GET ${NPM}/api/nginx/access-lists/3?expand=clients,items`]: () =>
			state.acl,
		[`POST ${NPM}/api/nginx/proxy-hosts`]: () => state.onCreate(),
	});
	const fetchImpl = (async (
		input: RequestInfo | URL,
		init: RequestInit = {},
	) => {
		const url = new URL(String(input));
		const method = init.method ?? "GET";
		calls.push({
			method,
			url: url.href,
			headers: Object.fromEntries(new Headers(init.headers).entries()),
			body: init.body === undefined ? undefined : String(init.body),
		});
		if (init.redirect !== "error") throw new Error("redirects must be refused");
		const handler =
			routes()[`${method} ${url.host}${url.pathname}${url.search}`];
		if (!handler) throw new Error(`unexpected ${method} ${url.href}`);
		const reply = handler();
		if (reply instanceof Error) throw reply;
		if (reply instanceof Response) return reply;
		return new Response(JSON.stringify(reply), { status: 200 });
	}) as typeof fetch;
	const writes = () =>
		calls.filter(
			(call) => call.method === "POST" && !call.url.endsWith("/api/tokens"),
		);
	return { state, calls, fetchImpl, writes };
}

const steps = () => {
	const log: string[] = [];
	return {
		log,
		step: (name: string, status: string, id?: string) =>
			log.push(id ? `${name}:${status}:${id}` : `${name}:${status}`),
	};
};

it("inspects read-only with bearer headers and no secrets in URLs or results", async () => {
	const { calls, fetchImpl, writes } = lab();
	const result = await inspectRouteProviders(spec(), fetchImpl);
	expect(result).toMatchObject({ dns: "create", proxy: "create" });
	expect(result.fingerprint).toMatch(/^[0-9a-f]{64}$/);
	expect(writes()).toEqual([]);
	for (const call of calls) {
		expect(call.url).not.toMatch(/token=|synthetic/);
		if (call.url.endsWith("/api/tokens")) continue;
		expect(call.headers.authorization).toBe(
			call.url.includes(DNS) ? `Bearer ${DNS_TOKEN}` : `Bearer ${NPM_JWT}`,
		);
	}
	expect(calls.filter((call) => call.url.endsWith("/api/tokens"))).toHaveLength(
		1,
	);
	expect(JSON.stringify(result)).not.toMatch(/synthetic/);
});

it("reports matching state and applies nothing when both resources already exist", async () => {
	const { state, fetchImpl, writes } = lab();
	state.records = [aRecord];
	state.proxyHosts = [goodHost];
	const before = await inspectRouteProviders(spec(), fetchImpl);
	expect(before).toMatchObject({ dns: "matching", proxy: "matching" });
	const { log, step } = steps();
	expect(
		await applyRouteProviders(spec(), before, step, fetchImpl),
	).toMatchObject({ status: "succeeded" });
	expect(log).toEqual([
		"recheck:running",
		"recheck:succeeded",
		"dns:skipped:technitium:home.lan/app.home.lan/A/10.0.0.81",
		"proxy:skipped:npm-proxy-host:42",
		"verify:succeeded",
	]);
	expect(writes()).toEqual([]);
});

it("treats any other record at the exact name as a conflict and never overwrites", async () => {
	for (const existing of [
		{ name: "app.home.lan", type: "CNAME", rData: { cname: "other.home.lan" } },
		{ name: "app.home.lan", type: "A", rData: { ipAddress: "10.0.0.99" } },
		{ ...aRecord, disabled: true },
	]) {
		const { state, fetchImpl, writes } = lab();
		state.records = [
			existing,
			{ name: "app.home.lan", type: "RRSIG", rData: {} },
		];
		const before = await inspectRouteProviders(spec(), fetchImpl);
		expect(before.dns).toBe("conflict");
		const outcome = await applyRouteProviders(
			spec(),
			before,
			() => {},
			fetchImpl,
		);
		expect(outcome.status).toBe("failed");
		expect(outcome.guidance).toContain("Nothing was changed");
		expect(writes()).toEqual([]);
	}
});

it("checks exact names only and ignores wildcard records elsewhere in the zone", async () => {
	const { state, fetchImpl } = lab();
	state.records = [
		{ name: "*.home.lan", type: "A", rData: { ipAddress: "10.0.0.9" } },
	];
	expect((await inspectRouteProviders(spec(), fetchImpl)).dns).toBe("create");
});

it("rejects zones that are missing, not primary or disabled", async () => {
	for (const zone of [
		{ name: "other.lan", type: "Primary" },
		{ name: "home.lan", type: "Secondary" },
		{ name: "home.lan", type: "Primary", disabled: true },
	]) {
		const { state, fetchImpl } = lab();
		state.zone = zone;
		expect((await inspectRouteProviders(spec(), fetchImpl)).dns).toBe(
			"conflict",
		);
	}
});

it("treats any NPM host whose server name covers the FQDN as a conflict", async () => {
	for (const key of ["proxyHosts", "redirectionHosts", "deadHosts"] as const) {
		for (const name of [
			"*.home.lan",
			".home.lan",
			"app.home.*",
			"~^app",
			"app.home.lan.",
		]) {
			const { state, fetchImpl } = lab();
			state[key] = [{ ...goodHost, id: 9, domain_names: [name] }];
			const result = await inspectRouteProviders(spec(), fetchImpl);
			expect(result.proxy, `${key} ${name}`).toBe("conflict");
		}
	}
	for (const change of [
		{ redirectionHosts: [{ id: 5, domain_names: ["APP.home.lan"] }] },
		{ proxyHosts: [{ ...goodHost, advanced_config: "return 200;" }] },
		{ proxyHosts: [{ ...goodHost, forward_port: 9090 }] },
		{ proxyHosts: [goodHost, { ...goodHost, id: 43 }] },
	]) {
		const { state, fetchImpl } = lab();
		Object.assign(state, change);
		expect((await inspectRouteProviders(spec(), fetchImpl)).proxy).toBe(
			"conflict",
		);
	}
});

it("requires an existing active certificate that covers the FQDN", async () => {
	const bad = [
		{
			id: 7,
			domain_names: ["*.other.lan"],
			expires_on: "2099-01-01T00:00:00.000Z",
		},
		{ id: 7, domain_names: ["*.lan"], expires_on: "2099-01-01T00:00:00.000Z" },
		{
			id: 7,
			domain_names: ["app.home.lan"],
			expires_on: "2000-01-01T00:00:00.000Z",
		},
		new Response("{}", { status: 404 }),
	];
	for (const cert of bad) {
		const { state, fetchImpl } = lab();
		state.cert = cert;
		const result = await inspectRouteProviders(spec(), fetchImpl);
		expect(result.proxy).toBe("conflict");
		expect(result.reason).toContain("Certificate #7");
	}
});

it("accepts NPM client rules with the implicit final deny all", async () => {
	const { state, fetchImpl } = lab();
	state.acl = {
		id: 3,
		satisfy_any: true,
		items: [],
		clients: [{ directive: "allow", address: "10.0.0.0/24" }],
	};
	expect((await inspectRouteProviders(spec(), fetchImpl)).proxy).toBe("create");
});

it("requires a nonempty, strictly LAN-only access list", async () => {
	const deny = { directive: "deny", address: "all" };
	const bad = [
		{
			satisfy_any: false,
			items: [],
			clients: [{ directive: "allow", address: "0.0.0.0/0" }, deny],
		},
		{
			satisfy_any: false,
			items: [],
			clients: [{ directive: "allow", address: "100.64.0.0/10" }, deny],
		},
		{
			satisfy_any: false,
			items: [],
			clients: [{ directive: "allow", address: "10.0.0.0/7" }, deny],
		},
		{
			satisfy_any: false,
			items: [],
			clients: [{ directive: "allow", address: "all" }, deny],
		},
		{
			satisfy_any: false,
			items: [],
			clients: [{ directive: "allow", address: "010.0.0.0/8" }],
		},
		{
			satisfy_any: false,
			items: [],
			clients: [{ directive: "allow", address: "203.0.113.1" }],
		},
		{
			satisfy_any: false,
			items: [],
			clients: [{ directive: "deny", address: "all" }],
		},
		{
			satisfy_any: true,
			items: [{ username: "u" }],
			clients: [{ directive: "allow", address: "10.0.0.0/24" }, deny],
		},
		{ satisfy_any: false, items: [], clients: [] },
	];
	for (const acl of bad) {
		const { state, fetchImpl } = lab();
		state.acl = { id: 3, pass_auth: false, ...acl };
		const result = await inspectRouteProviders(spec(), fetchImpl);
		expect(result.proxy, JSON.stringify(acl)).toBe("conflict");
	}
});

it("rejects public, Tailscale or wildcard targets and auto-issued certificates before any request", async () => {
	const proxy = spec().proxy as NonNullable<RouteSpec["proxy"]>;
	const invalid = [
		spec({ recordIp: "203.0.113.5" }),
		spec({ upstream: { ip: "100.100.1.1", port: 80, scheme: "http" } }),
		spec({ upstream: { ip: "10.0.0.20", port: 0, scheme: "http" } }),
		spec({ fqdn: "*.home.lan" }),
		spec({ fqdn: "app.other.lan" }),
		spec({ proxy: { ...proxy, certificateId: 0 } }),
		spec({
			dns: {
				driver: "technitium",
				baseUrl: "https://dns.example.com",
				token: DNS_TOKEN,
			},
		}),
	];
	for (const route of invalid) {
		const { calls, fetchImpl } = lab();
		await expect(inspectRouteProviders(route, fetchImpl)).rejects.toThrow();
		expect(calls).toEqual([]);
	}
});

it("creates exactly the approved A record and proxy host, verified by readback", async () => {
	const { fetchImpl, writes } = lab();
	const before = await inspectRouteProviders(spec(), fetchImpl);
	const { log, step } = steps();
	const outcome = await applyRouteProviders(spec(), before, step, fetchImpl);
	expect(outcome.status).toBe("succeeded");
	expect(outcome.guidance).toContain(
		"delete only the A record app.home.lan -> 10.0.0.81",
	);
	expect(outcome.guidance).toContain("proxy host #42");
	expect(log).toEqual([
		"recheck:running",
		"recheck:succeeded",
		"dns:running",
		"dns:succeeded:technitium:home.lan/app.home.lan/A/10.0.0.81",
		"proxy:running",
		"proxy:succeeded:npm-proxy-host:42",
		"verify:succeeded",
	]);
	const [dnsWrite, proxyWrite, ...rest] = writes();
	expect(rest).toEqual([]);
	expect(dnsWrite.url).toBe(`http://${DNS}/api/zones/records/add`);
	expect(dnsWrite.headers.authorization).toBe(`Bearer ${DNS_TOKEN}`);
	expect(Object.fromEntries(new URLSearchParams(dnsWrite.body))).toEqual({
		domain: "app.home.lan",
		zone: "home.lan",
		type: "A",
		ipAddress: "10.0.0.81",
		overwrite: "false",
		ptr: "false",
		createPtrZone: "false",
	});
	expect(JSON.parse(proxyWrite.body ?? "")).toMatchObject({
		domain_names: ["app.home.lan"],
		forward_host: "10.0.0.20",
		forward_port: 8080,
		certificate_id: 7,
		access_list_id: 3,
		advanced_config: "",
		locations: [],
	});
	expect(proxyWrite.headers.authorization).toBe(`Bearer ${NPM_JWT}`);
	expect(JSON.stringify(outcome)).not.toMatch(/synthetic/);
});

it("refuses to write when state changed since approval", async () => {
	const { state, fetchImpl, writes } = lab();
	const before = await inspectRouteProviders(spec(), fetchImpl);
	state.acl = {
		...(state.acl as object),
		clients: [
			{ directive: "allow", address: "10.0.0.0/16" },
			{ directive: "deny", address: "all" },
		],
	};
	const outcome = await applyRouteProviders(
		spec(),
		before,
		() => {},
		fetchImpl,
	);
	expect(outcome.status).toBe("failed");
	expect(outcome.guidance).toContain("changed since this plan was approved");
	expect(writes()).toEqual([]);
});

it("reports an uncertain DNS write as unverified without retrying or touching the proxy", async () => {
	const { state, fetchImpl, writes } = lab();
	state.onAdd = () => new DOMException("synthetic timeout", "TimeoutError");
	const before = await inspectRouteProviders(spec(), fetchImpl);
	const { log, step } = steps();
	const outcome = await applyRouteProviders(spec(), before, step, fetchImpl);
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain("was not retried");
	expect(outcome.guidance).toContain("No proxy change was attempted");
	expect(log.at(-1)).toBe(
		"dns:unverified:technitium:home.lan/app.home.lan/A/10.0.0.81",
	);
	expect(writes().map((call) => call.url)).toEqual([
		`http://${DNS}/api/zones/records/add`,
	]);
});

it("stops when NPM asks for a 2FA code instead of issuing a token", async () => {
	const { state, calls, fetchImpl, writes } = lab();
	state.onLogin = () => ({ requires_2fa: true, challenge_token: "synthetic" });
	await expect(inspectRouteProviders(spec(), fetchImpl)).rejects.toThrow(
		"2FA accounts are not supported",
	);
	expect(
		calls.filter((call) => call.url.includes(NPM)).map((call) => call.url),
	).toEqual([`http://${NPM}/api/tokens`]);
	expect(writes()).toEqual([]);
});

it("never follows a redirect at login or on a create, and reports the create as unverified", async () => {
	const redirect = () =>
		new Response(null, {
			status: 307,
			headers: { location: "http://10.0.0.99/" },
		});
	const login = lab();
	login.state.onLogin = redirect;
	await expect(inspectRouteProviders(spec(), login.fetchImpl)).rejects.toThrow(
		"Provider redirect rejected",
	);

	const { state, calls, fetchImpl, writes } = lab();
	const before = await inspectRouteProviders(spec(), fetchImpl);
	state.onAdd = redirect;
	const outcome = await applyRouteProviders(
		spec(),
		before,
		() => {},
		fetchImpl,
	);
	expect(outcome.status).toBe("unverified");
	expect(writes().map((call) => call.url)).toEqual([
		`http://${DNS}/api/zones/records/add`,
	]);
	for (const call of [...login.calls, ...calls])
		expect(call.url).not.toContain("10.0.0.99");
});

it("fails cleanly when Technitium definitely refuses the record", async () => {
	const { state, fetchImpl, writes } = lab();
	state.onAdd = () => ({ status: "error", errorMessage: DNS_TOKEN });
	const before = await inspectRouteProviders(spec(), fetchImpl);
	const outcome = await applyRouteProviders(
		spec(),
		before,
		() => {},
		fetchImpl,
	);
	expect(outcome.status).toBe("failed");
	expect(outcome.guidance).not.toContain(DNS_TOKEN);
	expect(writes()).toHaveLength(1);
});

it("reports a refused proxy create with exact DNS undo guidance and no cleanup", async () => {
	const { state, fetchImpl, writes } = lab();
	state.onCreate = () =>
		new Response(JSON.stringify({ error: NPM_PASSWORD }), { status: 400 });
	const before = await inspectRouteProviders(spec(), fetchImpl);
	const { log, step } = steps();
	const outcome = await applyRouteProviders(spec(), before, step, fetchImpl);
	expect(outcome.status).toBe("failed");
	expect(outcome.guidance).toContain(
		"The DNS record was created and left in place",
	);
	expect(outcome.guidance).toContain(
		"delete only the A record app.home.lan -> 10.0.0.81 in Technitium zone home.lan",
	);
	expect(outcome.guidance).not.toContain(NPM_PASSWORD);
	expect(log.at(-1)).toBe("proxy:failed");
	expect(writes()).toHaveLength(2);
	expect(state.records).toEqual([aRecord]);
});

it("reports an uncertain proxy create as unverified without retrying", async () => {
	const { state, fetchImpl, writes } = lab();
	state.onCreate = () => new Response("{}", { status: 502 });
	const before = await inspectRouteProviders(spec(), fetchImpl);
	const outcome = await applyRouteProviders(
		spec(),
		before,
		() => {},
		fetchImpl,
	);
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain("Hosts > Proxy Hosts");
	expect(
		writes().filter((call) => call.url.endsWith("/api/nginx/proxy-hosts")),
	).toHaveLength(1);
});

it("fails closed on malformed Technitium or NPM answers", async () => {
	const breakers: ((state: ReturnType<typeof lab>["state"]) => void)[] = [
		(state) => {
			state.records = "none" as unknown as unknown[];
		},
		(state) => {
			state.records = [{ name: "app.home.lan", type: "A", rData: {} }];
		},
		(state) => {
			state.records = [{ type: "A", rData: { ipAddress: "10.0.0.81" } }];
		},
		(state) => {
			state.proxyHosts = {} as unknown as unknown[];
		},
		(state) => {
			state.deadHosts = [{ id: 1 }];
		},
		(state) => {
			state.redirectionHosts = [{ id: "x", domain_names: ["other.home.lan"] }];
		},
	];
	for (const breakState of breakers) {
		const { state, fetchImpl, writes } = lab();
		breakState(state);
		await expect(inspectRouteProviders(spec(), fetchImpl)).rejects.toThrow(
			/malformed/,
		);
		expect(writes()).toEqual([]);
	}
});

it("never infers a safe access list from missing or malformed fields", async () => {
	const deny = { directive: "deny", address: "all" };
	const allow = { directive: "allow", address: "10.0.0.0/24" };
	const bad = [
		{ satisfy_any: true, clients: [allow, deny] },
		{ satisfy_any: false, clients: [allow, deny] },
		{ satisfy_any: false, items: [] },
		{ items: [], clients: [allow, deny] },
		{ satisfy_any: false, items: [], clients: [allow, { directive: "deny" }] },
		{
			satisfy_any: false,
			items: [],
			clients: [allow, deny, { directive: 1, address: "all" }],
		},
	];
	for (const acl of bad) {
		const { state, fetchImpl } = lab();
		state.acl = { id: 3, pass_auth: false, ...acl };
		expect(
			(await inspectRouteProviders(spec(), fetchImpl)).proxy,
			JSON.stringify(acl),
		).toBe("conflict");
	}
});

it("does not treat an existing host with unknown nginx state as matching", async () => {
	for (const meta of [{}, { nginx_online: false }, undefined]) {
		const { state, fetchImpl } = lab();
		state.records = [aRecord];
		state.proxyHosts = [{ ...goodHost, meta }];
		expect((await inspectRouteProviders(spec(), fetchImpl)).proxy).toBe(
			"conflict",
		);
	}
});

it("does not claim ownership when a failed DNS write is followed by a matching record", async () => {
	for (const reply of [
		new DOMException("synthetic timeout", "TimeoutError"),
		{ status: "error" },
	]) {
		const { state, fetchImpl, writes } = lab();
		state.onAdd = () => {
			state.records.push(aRecord);
			return reply;
		};
		const before = await inspectRouteProviders(spec(), fetchImpl);
		const { log, step } = steps();
		const outcome = await applyRouteProviders(spec(), before, step, fetchImpl);
		expect(outcome.status).toBe("unverified");
		expect(outcome.guidance).toContain(
			"does not prove this attempt created it",
		);
		expect(outcome.guidance).not.toContain("delete only the A record");
		expect(log.at(-1)).toBe(
			"dns:unverified:technitium:home.lan/app.home.lan/A/10.0.0.81",
		);
		expect(writes()).toHaveLength(1);
	}
});

// A 408 comes from whoever gave up waiting, which may be something in front of the provider
// after it passed the request on. It is no refusal, whether or not the change is visible yet.
it.each([
	false,
	true,
])("reports a DNS write answered with a request timeout as unknown, never as refused (landed=%s)", async (landed) => {
	const { state, fetchImpl, writes } = lab();
	state.onAdd = () => {
		if (landed) state.records.push(aRecord);
		return new Response("{}", { status: 408 });
	};
	const before = await inspectRouteProviders(spec(), fetchImpl);
	const { log, step } = steps();
	const outcome = await applyRouteProviders(spec(), before, step, fetchImpl);
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain(
		"could not be confirmed and was not retried",
	);
	expect(outcome.guidance).toContain("No proxy change was attempted");
	expect(outcome.guidance).not.toMatch(/rejected|Nothing was changed/);
	expect(log.at(-1)).toBe(
		"dns:unverified:technitium:home.lan/app.home.lan/A/10.0.0.81",
	);
	// One attempt, and no proxy host on top of a record nobody can vouch for.
	expect(writes().map((call) => call.url)).toEqual([
		`http://${DNS}/api/zones/records/add`,
	]);
});

it.each([
	false,
	true,
])("reports a proxy create answered with a request timeout as unknown, never as refused (landed=%s)", async (landed) => {
	const { state, fetchImpl, writes } = lab();
	state.onCreate = () => {
		if (landed) state.proxyHosts.push(goodHost);
		return new Response("{}", { status: 408 });
	};
	const before = await inspectRouteProviders(spec(), fetchImpl);
	const { log, step } = steps();
	const outcome = await applyRouteProviders(spec(), before, step, fetchImpl);
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain(
		"could not be confirmed and was not retried",
	);
	expect(outcome.guidance).toContain(
		"The DNS record was created and left in place",
	);
	expect(outcome.guidance).not.toMatch(/rejected|no proxy host was created/);
	expect(log.at(-1)).toBe("proxy:unverified");
	expect(
		writes().filter((call) => call.url.endsWith("/api/nginx/proxy-hosts")),
	).toHaveLength(1);
});

// Every other 4xx is still the provider's own "no".
it.each([
	400, 403, 409, 422, 429,
])("still reports a write answered with %i as refused when nothing is there", async (status) => {
	const dns = lab();
	dns.state.onAdd = () => new Response("{}", { status });
	const first = await applyRouteProviders(
		spec(),
		await inspectRouteProviders(spec(), dns.fetchImpl),
		() => {},
		dns.fetchImpl,
	);
	expect(first.status).toBe("failed");
	expect(first.guidance).toContain("Technitium rejected the A record");

	const npm = lab();
	npm.state.onCreate = () => new Response("{}", { status });
	const second = await applyRouteProviders(
		spec(),
		await inspectRouteProviders(spec(), npm.fetchImpl),
		() => {},
		npm.fetchImpl,
	);
	expect(second.status).toBe("failed");
	expect(second.guidance).toContain("rejected the proxy host");
});

it("does not claim ownership of a proxy host without a matching created id", async () => {
	for (const reply of [
		{},
		{ ...goodHost, id: 77 },
		new Response("{}", { status: 504 }),
		new Response("{}", { status: 400 }),
	]) {
		const { state, fetchImpl, writes } = lab();
		state.onCreate = () => {
			state.proxyHosts.push(goodHost);
			return reply;
		};
		const before = await inspectRouteProviders(spec(), fetchImpl);
		const outcome = await applyRouteProviders(
			spec(),
			before,
			() => {},
			fetchImpl,
		);
		expect(outcome.status, JSON.stringify(reply)).toBe("unverified");
		expect(outcome.guidance).toContain(
			"does not prove this attempt created it",
		);
		expect(outcome.guidance).not.toContain("proxy host #42");
		expect(outcome.guidance).toContain(
			"The DNS record was created and left in place",
		);
		expect(
			writes().filter((call) => call.url.endsWith("/api/nginx/proxy-hosts")),
		).toHaveLength(1);
	}
});

it("reports unverified when the final re-check no longer shows both resources", async () => {
	const { state, fetchImpl, writes } = lab();
	state.onCreate = () => {
		state.proxyHosts.push(goodHost);
		state.records = [];
		return goodHost;
	};
	const before = await inspectRouteProviders(spec(), fetchImpl);
	const { log, step } = steps();
	const outcome = await applyRouteProviders(spec(), before, step, fetchImpl);
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain("final re-check");
	expect(log.slice(-2)).toEqual([
		"proxy:succeeded:npm-proxy-host:42",
		"verify:unverified",
	]);
	expect(writes()).toHaveLength(2);
});

it("keeps the fingerprint stable across identical state and emits contract-safe step ids", async () => {
	const { state, fetchImpl } = lab();
	state.proxyHosts = [
		{ ...goodHost, id: 50, domain_names: ["b.home.lan"] },
		{ ...goodHost, id: 51, domain_names: ["*.home.lan"] },
	];
	const first = await inspectRouteProviders(spec(), fetchImpl);
	state.proxyHosts.reverse();
	expect((await inspectRouteProviders(spec(), fetchImpl)).fingerprint).toBe(
		first.fingerprint,
	);
	expect(
		(await inspectRouteProviders(spec({ proxy: undefined }), fetchImpl)).proxy,
	).toBe("off");

	const fresh = lab();
	const before = await inspectRouteProviders(spec(), fresh.fetchImpl);
	const seen: [string, string, string | undefined][] = [];
	await applyRouteProviders(
		spec(),
		before,
		(name, status, id) => seen.push([name, status, id]),
		fresh.fetchImpl,
	);
	for (const [name, status, id] of seen) {
		expect(name).toMatch(/^[\w.:-]{1,64}$/);
		expect(status).toMatch(/^[\w.:-]{1,64}$/);
		if (id !== undefined) expect(id).toMatch(/^[\w.:/-]{1,256}$/);
	}
});

// --------------------------------------------------------------------- Caddy

const CADDY = "10.0.0.81:2443";
const CADDY_KEY = "synthetic-caddy-admin-key-0123456789";
const APPS = "/config/apps";
/** The owner's saved, read-only Caddy connection: the plain admin API, no key. */
const SAVED = "10.0.0.81:2019";
const SAVED_ORIGIN = `http://${SAVED}`;
const CADDY_CONFIG = {
	driver: "caddy",
	baseUrl: `https://${CADDY}`,
	token: CADDY_KEY,
} as const;
const caddySpec = (over: Partial<RouteSpec> = {}): RouteSpec =>
	spec({
		proxy: undefined,
		caddy: { config: CADDY_CONFIG, saved: SAVED_ORIGIN },
		...over,
	});
const proxyTo = (dial: string) => ({
	handler: "reverse_proxy",
	upstreams: [{ dial }],
});
const ROUTE_ID = /^ancharr-route-[0-9a-f]{32}$/;
const ownRoute = (dial = "10.0.0.20:8080") => ({
	"@id": `ancharr-route-${"0".repeat(32)}`,
	match: [{ host: ["app.home.lan"] }],
	handle: [
		{
			handler: "subroute",
			routes: [
				{
					match: [
						{
							remote_ip: {
								ranges: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
							},
						},
					],
					handle: [proxyTo(dial)],
					terminal: true,
				},
				{
					handle: [{ handler: "static_response", status_code: 403 }],
					terminal: true,
				},
			],
		},
	],
	terminal: true,
});
/** The route as an attempt writes it: under an id of its own. */
const writtenRoute = () => ({
	...ownRoute(),
	"@id": expect.stringMatching(ROUTE_ID),
});
/** The routes in a list that send the name to its upstream. */
const ours = (list: unknown[]) =>
	list.filter((route) => JSON.stringify(route).includes("10.0.0.20:8080"));
const siteRoute = (host: string) => ({
	match: [{ host: [host] }],
	handle: [
		{ handler: "subroute", routes: [{ handle: [proxyTo("10.0.0.30:80")] }] },
	],
	terminal: true,
});
const internal = { module: "internal" };
const acme = { module: "acme" };
const policies = (...list: unknown[]) => ({ automation: { policies: list } });
const challenge = (status = 401, scheme: string | null = "Bearer") =>
	new Response(null, {
		status,
		headers: scheme ? { "www-authenticate": scheme } : {},
	});
type CaddyServer = Record<string, unknown>;

/**
 * Synthetic Caddy admin API behind a front that checks a key, beside the synthetic Technitium.
 * No network.
 */
function caddyLab() {
	const dns = lab();
	const routes: unknown[] = [siteRoute("wiki.home.lan")];
	const srv0: CaddyServer = { listen: [":443"], routes };
	const servers: Record<string, unknown> = { srv0 };
	const http: Record<string, unknown> = { servers };
	const apps: Record<string, unknown> = {
		http,
		tls: policies({ subjects: ["*.home.lan"], issuers: [internal] }),
	};
	const front = {
		/** The answer to a request without the right key; null lets it through. */
		refuse: (_method: string, _authorization: string | null): Response | null =>
			challenge(),
		/** What the front makes of Caddy's Etag; null drops it. */
		etag: (strong: string): string | null => strong,
		/** Whether the front passes If-Match on to Caddy. */
		ifMatch: true,
		/** Simulate a server that traverses the child path before checking the parent precondition. */
		traversalFirst: false,
		/** What a read returns. */
		serve: (): unknown => apps,
		/** What the saved connection shows of the servers: by default the very same ones. */
		mirror: (): unknown => servers,
		/** Runs when a route change arrives, before Caddy looks at it. */
		beforeAppend: () => {},
		/** Caddy's answer to a route change whose precondition held; null adds the route. */
		onAppend: (_route: unknown): Response | null => null,
	};
	const calls: Call[] = [];
	const savedCalls: Call[] = [];
	const etagNow = () =>
		`"${APPS} ${createHash("sha256").update(JSON.stringify(apps)).digest("hex").slice(0, 16)}"`;
	const fetchImpl = (async (
		input: RequestInfo | URL,
		init: RequestInit = {},
	) => {
		const url = new URL(String(input));
		if (url.host === SAVED) {
			savedCalls.push({
				method: init.method ?? "GET",
				url: url.href,
				headers: Object.fromEntries(new Headers(init.headers).entries()),
				body: init.body === undefined ? undefined : String(init.body),
			});
			if (init.redirect !== "error")
				throw new Error("redirects must be refused");
			const shown = front.mirror();
			return shown instanceof Response
				? shown
				: new Response(JSON.stringify(shown));
		}
		if (url.host !== CADDY) return dns.fetchImpl(input, init);
		const method = init.method ?? "GET";
		const headers = new Headers(init.headers);
		calls.push({
			method,
			url: url.href,
			headers: Object.fromEntries(headers.entries()),
			body: init.body === undefined ? undefined : String(init.body),
		});
		if (url.protocol !== "https:" || init.redirect !== "error")
			throw new Error("must use HTTPS and refuse redirects");
		const authorization = headers.get("authorization");
		if (authorization !== `Bearer ${CADDY_KEY}`) {
			const refused = front.refuse(method, authorization);
			if (refused) return refused;
		}
		if (method === "GET" && url.pathname === APPS) {
			const etag = front.etag(etagNow());
			return new Response(JSON.stringify(front.serve()), {
				headers: etag ? { etag } : {},
			});
		}
		const server = /^\/config\/apps\/http\/servers\/([^/]+)\/routes$/.exec(
			url.pathname,
		)?.[1];
		if (method === "POST" && server) {
			if (!server.startsWith("ancharr-probe-")) front.beforeAppend();
			if (front.traversalFirst && !servers[server])
				return new Response('{"error":"invalid traversal path"}', {
					status: 400,
				});
			const bound = front.ifMatch ? headers.get("if-match") : null;
			if (bound !== null && bound !== etagNow())
				return new Response(null, { status: 412 });
			const list = (servers[server] as CaddyServer | undefined)?.routes;
			if (!Array.isArray(list))
				return new Response('{"error":"invalid traversal path"}', {
					status: 400,
				});
			const route: unknown = JSON.parse(String(init.body));
			const answer = front.onAppend(route);
			if (answer) return answer;
			list.push(route);
			return new Response(null, { status: 200 });
		}
		throw new Error(`unexpected ${method} ${url.href}`);
	}) as typeof fetch;
	/** The changes sent to a real server; the probes name one that does not exist. */
	const writes = () =>
		calls.filter(
			(call) => call.method === "POST" && !call.url.includes("ancharr-probe-"),
		);
	/** Every request that carried the real key. */
	const keyed = () =>
		calls.filter(
			(call) => call.headers.authorization === `Bearer ${CADDY_KEY}`,
		);
	return {
		apps,
		http,
		servers,
		srv0,
		routes,
		front,
		calls,
		savedCalls,
		fetchImpl,
		writes,
		keyed,
		dns,
	};
}
type CaddyLab = ReturnType<typeof caddyLab>;
const idOfWritten = (routes: unknown[]) =>
	String((ours(routes)[0] as { "@id"?: unknown })["@id"]);

it("adds one Caddy route that turns other clients away, bound to what was read, and verifies it by read-back", async () => {
	const { routes, calls, savedCalls, fetchImpl, writes, dns } = caddyLab();
	const before = await inspectRouteProviders(caddySpec(), fetchImpl);
	expect(before).toMatchObject({ dns: "create", proxy: "create" });
	expect(writes()).toEqual([]);
	expect(dns.writes()).toEqual([]);
	// The read and a change were each refused without a key and with a wrong one before the
	// key went out, and then only on a change that names no server and cannot hold.
	expect(
		calls
			.slice(0, 6)
			.map((call) => [
				call.method,
				call.headers.authorization === `Bearer ${CADDY_KEY}`,
				call.url.includes("ancharr-probe-"),
			]),
	).toEqual([
		["GET", false, false],
		["GET", false, false],
		["POST", false, true],
		["POST", false, true],
		["POST", true, true],
		["GET", true, false],
	]);
	const { log, step } = steps();
	const outcome = await applyRouteProviders(
		caddySpec(),
		before,
		step,
		fetchImpl,
	);
	expect(outcome.status).toBe("succeeded");
	// The route comes first: no name is made before it was read back through both connections.
	expect(log).toEqual([
		"recheck:running",
		"recheck:succeeded",
		"proxy:running",
		"proxy:succeeded:caddy-route:srv0/app.home.lan",
		"dns:running",
		"dns:succeeded:technitium:home.lan/app.home.lan/A/10.0.0.81",
		"verify:succeeded",
	]);
	expect(writes()).toHaveLength(1);
	expect(writes()[0].url).toBe(
		`https://${CADDY}${APPS}/http/servers/srv0/routes`,
	);
	// For the name alone: private clients reach the upstream, everyone else gets 403 and no later route.
	expect(JSON.parse(writes()[0].body ?? "")).toEqual(writtenRoute());
	expect(outcome.guidance).toContain(
		`delete only the Caddy route with @id ${idOfWritten(routes)}`,
	);
	expect(writes()[0].headers).toMatchObject({
		authorization: `Bearer ${CADDY_KEY}`,
		"content-type": "application/json",
		"if-match": expect.stringMatching(/^"\/config\/apps [0-9a-f]{16}"$/),
	});
	expect(routes).toEqual([siteRoute("wiki.home.lan"), writtenRoute()]);
	for (const call of calls) expect(call.url).not.toContain(CADDY_KEY);
	// The saved connection was asked too, and only ever read, without the key.
	expect(savedCalls.length).toBeGreaterThan(0);
	for (const call of savedCalls) {
		expect(call.method).toBe("GET");
		expect(call.headers.authorization).toBeUndefined();
	}
	expect(JSON.stringify([before, outcome, log])).not.toMatch(/synthetic/);
	// The same route again is already there: nothing more is written.
	const again = await inspectRouteProviders(caddySpec(), fetchImpl);
	expect(again).toMatchObject({ dns: "matching", proxy: "matching" });
	const second = steps();
	expect(
		(await applyRouteProviders(caddySpec(), again, second.step, fetchImpl))
			.status,
	).toBe("succeeded");
	expect(second.log).toContain("proxy:skipped:caddy-route:srv0/app.home.lan");
	expect(writes()).toHaveLength(1);
	expect(dns.writes()).toHaveLength(1);
});

it("follows Caddy's first certificate policy that matches the name", async () => {
	for (const tls of [
		policies(
			{ subjects: ["*.home.lan"], issuers: [internal] },
			{ issuers: [acme] },
		),
		policies(
			{ subjects: ["other.example"], issuers: [acme] },
			{ subjects: ["app.home.lan"], issuers: [internal] },
		),
		policies({ issuers: [internal] }),
	]) {
		const { apps, fetchImpl } = caddyLab();
		apps.tls = tls;
		expect((await inspectRouteProviders(caddySpec(), fetchImpl)).proxy).toBe(
			"create",
		);
	}
});

it("ignores a host-gated subroute for another name on a non-443 server", async () => {
	const made = caddyLab();
	made.servers.other = {
		listen: [":80"],
		routes: [siteRoute("wiki.home.lan")],
	};
	expect((await inspectRouteProviders(caddySpec(), made.fetchImpl)).proxy).toBe(
		"create",
	);
});

const refusedStates: {
	name: string;
	change?: (lab: CaddyLab) => void;
	over?: Partial<RouteSpec>;
}[] = [
	{
		name: "a wildcard site that already answers the name",
		change: ({ routes }) => void routes.push(siteRoute("*.home.lan")),
	},
	{
		name: "the same name sent to another upstream",
		change: ({ routes }) => void routes.push(ownRoute("10.0.0.99:8080")),
	},
	{
		name: "the name on a server on another port",
		change: ({ servers }) => {
			servers.other = {
				listen: [":8443"],
				routes: [siteRoute("app.home.lan")],
			};
		},
	},
	{
		name: "a hostless catch-all on another port",
		change: ({ servers }) => {
			servers.other = {
				listen: [":8443"],
				routes: [{ handle: [{ handler: "static_response" }] }],
			};
		},
	},
	{
		name: "a path-only route on another port",
		change: ({ servers }) => {
			servers.other = {
				listen: [":80"],
				routes: [{ match: [{ path: ["/"] }] }],
			};
		},
	},
	{
		name: "the name in a named route of another server",
		change: ({ servers }) => {
			servers.other = {
				listen: [":8443"],
				named_routes: { shared: siteRoute("app.home.lan") },
			};
		},
	},
	{
		name: "the name in an error route of another server",
		change: ({ servers }) => {
			servers.other = {
				listen: [":8443"],
				errors: { routes: [siteRoute("app.home.lan")] },
			};
		},
	},
	{
		name: "a placeholder host on another server",
		change: ({ servers }) => {
			servers.other = { listen: [":8443"], routes: [siteRoute("{env.SITE}")] };
		},
	},
	{
		name: "a header matcher on another server",
		change: ({ servers }) => {
			servers.other = {
				listen: [":8443"],
				routes: [{ match: [{ header: { Host: ["app.home.lan"] } }] }],
			};
		},
	},
	{
		name: "a negated matcher on another server",
		change: ({ servers }) => {
			servers.other = {
				listen: [":8443"],
				routes: [{ match: [{ not: [{ host: ["wiki.home.lan"] }] }] }],
			};
		},
	},
	{
		name: "an expression matcher nested on another server",
		change: ({ servers }) => {
			servers.other = {
				listen: [":8443"],
				routes: [
					{
						handle: [
							{
								handler: "subroute",
								routes: [
									{
										match: [
											{ expression: "{http.request.host} == 'app.home.lan'" },
										],
									},
								],
							},
						],
					},
				],
			};
		},
	},
	{
		name: "a route that invokes a named route",
		change: ({ routes }) =>
			void routes.push({
				match: [{ host: ["x.home.lan"] }],
				handle: [{ handler: "invoke", name: "shared" }],
			}),
	},
	{
		name: "a route that answers every name",
		change: ({ routes }) =>
			void routes.unshift({ handle: [{ handler: "static_response" }] }),
	},
	{
		name: "a route with one way in that names no host",
		change: ({ routes }) =>
			void routes.push({
				match: [{ host: ["x.home.lan"] }, { path: ["/health"] }],
			}),
	},
	{
		name: "two servers on port 443",
		change: ({ servers }) => {
			servers.srv1 = { listen: ["10.0.0.81:443"], routes: [] };
		},
	},
	{
		name: "a second server whose port range includes 443",
		change: ({ servers }) => {
			servers.srv1 = { listen: [":440-445"], routes: [] };
		},
	},
	{
		name: "a second server on UDP port 443",
		change: ({ servers }) => {
			servers.srv1 = { listen: ["udp/:443"], routes: [] };
		},
	},
	{
		name: "a listener on the loopback address only",
		change: ({ srv0 }) => {
			srv0.listen = ["127.0.0.1:443"];
		},
	},
	{
		name: "a listener on another address",
		change: ({ srv0 }) => {
			srv0.listen = ["10.0.0.99:443"];
		},
	},
	{
		name: "a second port on the same server",
		change: ({ srv0 }) => {
			srv0.listen = [":443", ":8443"];
		},
	},
	{
		name: "a listener that is no host and port",
		change: ({ srv0 }) => {
			srv0.listen = [":443", "unix//run/caddy.sock"];
		},
	},
	{
		name: "another HTTPS port",
		change: ({ http }) => {
			http.https_port = 8443;
		},
	},
	{
		name: "HTTP sharing the HTTPS port",
		change: ({ http }) => {
			http.http_port = 443;
		},
	},
	{
		name: "no route list to add to",
		change: ({ srv0 }) => {
			delete srv0.routes;
		},
	},
	{
		name: "trusted proxies",
		change: ({ srv0 }) => {
			srv0.trusted_proxies = { source: "static", ranges: ["10.0.0.1"] };
		},
	},
	{
		name: "TLS connection policies",
		change: ({ srv0 }) => {
			srv0.tls_connection_policies = [{}];
		},
	},
	{
		name: "a listener wrapper",
		change: ({ srv0 }) => {
			srv0.listener_wrappers = [{ wrapper: "proxy_protocol" }];
		},
	},
	{
		name: "a packet connection wrapper",
		change: ({ srv0 }) => {
			srv0.packet_conn_wrappers = [{ wrapper: "proxy_protocol" }];
		},
	},
	{
		name: "automatic HTTPS switched off",
		change: ({ srv0 }) => {
			srv0.automatic_https = { disable: true };
		},
	},
	{
		name: "certificates switched off",
		change: ({ srv0 }) => {
			srv0.automatic_https = { disable_certificates: true };
		},
	},
	{
		name: "named routes on the server",
		change: ({ srv0 }) => {
			srv0.named_routes = {};
		},
	},
	{
		name: "error routes on the server",
		change: ({ srv0 }) => {
			srv0.errors = { routes: [] };
		},
	},
	{
		name: "a server name that is a path",
		change: ({ servers }) => {
			servers["../admin"] = { listen: [":8080"], routes: [] };
		},
	},
	{
		name: "a server name with a query",
		change: ({ servers }) => {
			servers["srv?x=1"] = { listen: [":8080"], routes: [] };
		},
	},
	{
		name: "a server name of more than 64 characters",
		change: ({ servers }) => {
			servers["s".repeat(65)] = { listen: [":8080"], routes: [] };
		},
	},
	{
		name: "a public certificate authority for the name",
		change: ({ apps }) => {
			apps.tls = policies({ subjects: ["*.home.lan"], issuers: [acme] });
		},
	},
	{
		name: "a public catch-all policy ahead of the local one",
		change: ({ apps }) => {
			apps.tls = policies(
				{ issuers: [acme] },
				{ subjects: ["*.home.lan"], issuers: [internal] },
			);
		},
	},
	{
		name: "a policy that names no issuer",
		change: ({ apps }) => {
			apps.tls = policies({ subjects: ["*.home.lan"] });
		},
	},
	{
		name: "a local and a public issuer together",
		change: ({ apps }) => {
			apps.tls = policies({
				subjects: ["*.home.lan"],
				issuers: [internal, acme],
			});
		},
	},
	{
		name: "no certificate policy for the name",
		change: ({ apps }) => {
			apps.tls = policies({ subjects: ["*.other.lan"], issuers: [internal] });
		},
	},
	{
		name: "no TLS app",
		change: ({ apps }) => {
			delete apps.tls;
		},
	},
	{
		name: "policy subjects in a field Ancharr cannot read",
		change: ({ apps }) => {
			apps.tls = policies({
				subjects_raw: ["other.example"],
				issuers: [internal],
			});
		},
	},
	{
		name: "a placeholder subject ahead of the local policy",
		change: ({ apps }) => {
			apps.tls = policies(
				{ subjects: ["{env.SITE}"], issuers: [acme] },
				{ subjects: ["*.home.lan"], issuers: [internal] },
			);
		},
	},
	{
		name: "a wildcard subject that may or may not apply",
		change: ({ apps }) => {
			apps.tls = policies(
				{ subjects: ["*.lan"], issuers: [acme] },
				{ subjects: ["*.home.lan"], issuers: [internal] },
			);
		},
	},
	{
		name: "a certificate manager",
		change: ({ apps }) => {
			apps.tls = policies({
				subjects: ["*.home.lan"],
				issuers: [internal],
				get_certificate: [{ via: "http", urls: ["https://certs.example"] }],
			});
		},
	},
	{
		name: "its own route where a public authority now issues",
		change: ({ routes, apps }) => {
			routes.push(ownRoute());
			apps.tls = policies({ subjects: ["*.home.lan"], issuers: [acme] });
		},
	},
	{
		name: "its own route beside a route that answers every name",
		change: ({ routes }) =>
			void routes.push(ownRoute(), {
				handle: [{ handler: "static_response" }],
			}),
	},
	{
		name: "its own route on a server that trusts proxies",
		change: ({ routes, srv0 }) => {
			routes.push(ownRoute());
			srv0.trusted_proxies = { source: "static", ranges: ["10.0.0.1"] };
		},
	},
	{
		name: "a missing Etag",
		change: ({ front }) => {
			front.etag = () => null;
		},
	},
	{
		name: "a weak Etag",
		change: ({ front }) => {
			front.etag = (strong) => `W/${strong}`;
		},
	},
	{
		name: "an Etag of another path",
		change: ({ front }) => {
			front.etag = () => '"/config/apps/http/servers 0123456789abcdef"';
		},
	},
	{
		name: "an HTTPS upstream",
		over: { upstream: { ip: "10.0.0.20", port: 8443, scheme: "https" } },
	},
];
it.each(refusedStates)("refuses Caddy with $name and writes nothing", async ({
	change,
	over,
}) => {
	const made = caddyLab();
	change?.(made);
	const route = caddySpec(over);
	const before = await inspectRouteProviders(route, made.fetchImpl);
	expect(before.proxy).toBe("conflict");
	expect(before.reason).toBeTruthy();
	// A name Ancharr could not address is not repeated to the owner either.
	expect(before.reason).not.toMatch(/\.\.\/|\?x=|s{65}/);
	const outcome = await applyRouteProviders(
		route,
		before,
		() => {},
		made.fetchImpl,
	);
	expect(outcome).toMatchObject({
		status: "failed",
		guidance: expect.stringContaining(
			"Nothing was changed on Technitium or Caddy",
		),
	});
	expect(made.writes()).toEqual([]);
	expect(made.dns.writes()).toEqual([]);
});

/** Nested deeper than a route list Ancharr reads. */
const deepRoute = () => {
	let handler: unknown = proxyTo("10.0.0.30:80");
	for (let i = 0; i < 10; i++)
		handler = { handler: "subroute", routes: [{ handle: [handler] }] };
	return { match: [{ host: ["x.home.lan"] }], handle: [handler] };
};
const malformedStates: { name: string; change: (lab: CaddyLab) => void }[] = [
	{
		name: "apps that are a list",
		change: ({ front }) => {
			front.serve = () => [];
		},
	},
	{
		name: "apps that are nothing",
		change: ({ front }) => {
			front.serve = () => null;
		},
	},
	{
		name: "apps that are text",
		change: ({ front }) => {
			front.serve = () => "apps";
		},
	},
	{
		name: "no HTTP app",
		change: ({ apps }) => {
			delete apps.http;
		},
	},
	{
		name: "servers that are a list",
		change: ({ http }) => {
			http.servers = [];
		},
	},
	{
		name: "servers that are nothing",
		change: ({ http }) => {
			http.servers = null;
		},
	},
	{
		name: "a server that is text",
		change: ({ servers }) => {
			servers.srv0 = "srv0";
		},
	},
	{
		name: "a listen list that is one address",
		change: ({ srv0 }) => {
			srv0.listen = ":443";
		},
	},
	{
		name: "no listen list",
		change: ({ srv0 }) => {
			delete srv0.listen;
		},
	},
	{
		name: "a port number as a listener",
		change: ({ srv0 }) => {
			srv0.listen = [443];
		},
	},
	{
		name: "nothing as a listener",
		change: ({ srv0 }) => {
			srv0.listen = [null];
		},
	},
	{
		name: "routes that are text",
		change: ({ srv0 }) => {
			srv0.routes = "routes";
		},
	},
	{
		name: "a route that is text",
		change: ({ routes }) => void routes.push("route"),
	},
	{
		name: "matchers that are one object",
		change: ({ routes }) =>
			void routes.push({ match: { host: ["app.home.lan"] } }),
	},
	{
		name: "a matcher that is text",
		change: ({ routes }) => void routes.push({ match: ["app.home.lan"] }),
	},
	{
		name: "a host that is one name",
		change: ({ routes }) =>
			void routes.push({ match: [{ host: "app.home.lan" }] }),
	},
	{
		name: "a host that is a number",
		change: ({ routes }) => void routes.push({ match: [{ host: [1] }] }),
	},
	{
		name: "handlers that are one object",
		change: ({ routes }) =>
			void routes.push({
				match: [{ host: ["x.home.lan"] }],
				handle: { handler: "subroute" },
			}),
	},
	{
		name: "a handler that is text",
		change: ({ routes }) =>
			void routes.push({
				match: [{ host: ["x.home.lan"] }],
				handle: ["subroute"],
			}),
	},
	{
		name: "a handler without a name",
		change: ({ routes }) =>
			void routes.push({
				match: [{ host: ["x.home.lan"] }],
				handle: [{ routes: [] }],
			}),
	},
	{
		name: "nested routes that are text",
		change: ({ routes }) =>
			void routes.push({
				match: [{ host: ["x.home.lan"] }],
				handle: [{ handler: "subroute", routes: "routes" }],
			}),
	},
	{
		name: "routes nested too deep to read",
		change: ({ routes }) => void routes.push(deepRoute()),
	},
	{
		name: "matchers that are one object on another server",
		change: ({ servers }) => {
			servers.other = {
				listen: [":8443"],
				routes: [{ match: { host: "app.home.lan" } }],
			};
		},
	},
	{
		name: "routes that are text on another server",
		change: ({ servers }) => {
			servers.other = { listen: [":8443"], routes: "routes" };
		},
	},
	{
		name: "named routes that are a list",
		change: ({ servers }) => {
			servers.other = { listen: [":8443"], named_routes: [] };
		},
	},
	{
		name: "a TLS app that is text",
		change: ({ apps }) => {
			apps.tls = "tls";
		},
	},
	{
		name: "certificate automation that is a list",
		change: ({ apps }) => {
			apps.tls = { automation: [] };
		},
	},
	{
		name: "certificate policies that are one object",
		change: ({ apps }) => {
			apps.tls = { automation: { policies: {} } };
		},
	},
	{
		name: "a certificate policy that is text",
		change: ({ apps }) => {
			apps.tls = policies("internal");
		},
	},
	{
		name: "policy subjects that are one name",
		change: ({ apps }) => {
			apps.tls = policies({ subjects: "*.home.lan", issuers: [internal] });
		},
	},
	{
		name: "a policy subject that is a number",
		change: ({ apps }) => {
			apps.tls = policies({ subjects: [1], issuers: [internal] });
		},
	},
	{
		name: "issuers that are one object",
		change: ({ apps }) => {
			apps.tls = policies({ subjects: ["*.home.lan"], issuers: internal });
		},
	},
	{
		name: "an issuer that is text",
		change: ({ apps }) => {
			apps.tls = policies({ subjects: ["*.home.lan"], issuers: ["internal"] });
		},
	},
	{
		name: "an issuer without a module",
		change: ({ apps }) => {
			apps.tls = policies({ subjects: ["*.home.lan"], issuers: [{}] });
		},
	},
	{
		name: "certificate managers that are one object",
		change: ({ apps }) => {
			apps.tls = policies({
				subjects: ["*.home.lan"],
				issuers: [internal],
				get_certificate: {},
			});
		},
	},
];
it.each(malformedStates)("never reads $name from Caddy as empty", async ({
	change,
}) => {
	const made = caddyLab();
	change(made);
	await expect(
		inspectRouteProviders(caddySpec(), made.fetchImpl),
	).rejects.toThrow(/malformed/);
	const outcome = await applyRouteProviders(
		caddySpec(),
		{ dns: "create", proxy: "create", fingerprint: "approved-before" },
		() => {},
		made.fetchImpl,
	);
	expect(outcome).toMatchObject({
		status: "failed",
		guidance: expect.stringContaining("Could not re-read provider state"),
	});
	expect(made.writes()).toEqual([]);
	expect(made.dns.writes()).toEqual([]);
});

const unprovenFronts: {
	name: string;
	refuse: (method: string, authorization: string | null) => Response | null;
}[] = [
	{
		name: "lets a read through without a key",
		refuse: (method, key) =>
			method === "GET" && key === null ? null : challenge(),
	},
	{
		name: "lets a read through with a wrong key",
		refuse: (method, key) =>
			method === "GET" && key !== null ? null : challenge(),
	},
	{
		name: "checks the key on reads only",
		refuse: (method) => (method === "POST" ? null : challenge()),
	},
	{
		name: "lets a change through with a wrong key",
		refuse: (method, key) =>
			method === "POST" && key !== null ? null : challenge(),
	},
	{
		name: "refuses everyone with 403, as Caddy does for a foreign Host",
		refuse: () => challenge(403, null),
	},
	{
		name: "answers 401 without a challenge",
		refuse: () => challenge(401, null),
	},
	{
		name: "asks for a password instead of a key",
		refuse: () => challenge(401, 'Basic realm="admin"'),
	},
	{
		name: "redirects",
		refuse: () =>
			new Response(null, {
				status: 307,
				headers: { location: "https://10.0.0.81:9443/" },
			}),
	},
];
it.each(
	unprovenFronts,
)("never sends the Caddy key to an endpoint that $name", async ({ refuse }) => {
	const made = caddyLab();
	made.front.refuse = refuse;
	await expect(
		inspectRouteProviders(caddySpec(), made.fetchImpl),
	).rejects.toThrow(/must answer a missing or wrong key with HTTP 401/);
	const outcome = await applyRouteProviders(
		caddySpec(),
		{ dns: "create", proxy: "create", fingerprint: "approved-before" },
		() => {},
		made.fetchImpl,
	);
	expect(outcome.status).toBe("failed");
	expect(made.keyed()).toEqual([]);
	expect(made.writes()).toEqual([]);
	expect(made.dns.writes()).toEqual([]);
	expect(made.routes).toEqual([siteRoute("wiki.home.lan")]);
});

it("refuses a Caddy endpoint that is plain HTTP or drops If-Match, and changes nothing", async () => {
	const plain = caddyLab();
	await expect(
		inspectRouteProviders(
			caddySpec({
				caddy: {
					config: { ...CADDY_CONFIG, baseUrl: `http://${CADDY}` },
					saved: SAVED_ORIGIN,
				},
			}),
			plain.fetchImpl,
		),
	).rejects.toThrow(/HTTPS/);
	// The saved connection may not be the endpoint itself.
	await expect(
		inspectRouteProviders(
			caddySpec({
				caddy: { config: CADDY_CONFIG, saved: CADDY_CONFIG.baseUrl },
			}),
			plain.fetchImpl,
		),
	).rejects.toThrow(/origin of its own/);
	expect(plain.calls).toEqual([]);
	expect(plain.savedCalls).toEqual([]);
	expect(plain.dns.calls).toEqual([]);

	// Without If-Match a change would be applied whatever Caddy's state is by then.
	const loose = caddyLab();
	loose.front.ifMatch = false;
	await expect(
		inspectRouteProviders(caddySpec(), loose.fetchImpl),
	).rejects.toThrow(/must pass If-Match on/);
	expect(loose.keyed()).toHaveLength(1);
	expect(loose.keyed()[0].url).toContain("ancharr-probe-");
	expect(loose.writes()).toEqual([]);
	expect(loose.routes).toEqual([siteRoute("wiki.home.lan")]);

	const reordered = caddyLab();
	reordered.front.traversalFirst = true;
	await expect(
		inspectRouteProviders(caddySpec(), reordered.fetchImpl),
	).rejects.toThrow(/must pass If-Match on/);
	expect(reordered.keyed()).toHaveLength(1);
	expect(reordered.keyed()[0].url).toContain("ancharr-probe-");
	expect(reordered.writes()).toEqual([]);
	expect(reordered.dns.writes()).toEqual([]);
});

/** Inspect, let the test arrange what happens next, then apply once. */
async function attempt(
	arrange: (lab: CaddyLab) => void,
	route: RouteSpec = caddySpec(),
) {
	const made = caddyLab();
	const before = await inspectRouteProviders(route, made.fetchImpl);
	arrange(made);
	const { log, step } = steps();
	const outcome = await applyRouteProviders(
		route,
		before,
		step,
		made.fetchImpl,
	);
	return { ...made, outcome, log };
}
const untouched = "Nothing was changed on Technitium or Caddy";
const idOf = (route: unknown) => String((route as { "@id"?: unknown })["@id"]);

it("validates the saved Caddy origin and binds it to the approved intent", async () => {
	const invalid = caddyLab();
	await expect(
		inspectRouteProviders(
			caddySpec({
				caddy: {
					config: CADDY_CONFIG,
					saved: "http://203.0.113.10:2019",
				},
			}),
			invalid.fetchImpl,
		),
	).rejects.toThrow(/private RFC 1918/);
	expect(invalid.calls).toEqual([]);
	expect(invalid.savedCalls).toEqual([]);
	expect(invalid.dns.calls).toEqual([]);

	const made = caddyLab();
	const before = await inspectRouteProviders(caddySpec(), made.fetchImpl);
	const outcome = await applyRouteProviders(
		caddySpec({
			caddy: { config: CADDY_CONFIG, saved: `https://${SAVED}` },
		}),
		before,
		() => {},
		made.fetchImpl,
	);
	expect(outcome).toMatchObject({
		status: "failed",
		guidance: expect.stringContaining("Provider state changed"),
	});
	expect(made.writes()).toEqual([]);
	expect(made.dns.writes()).toEqual([]);
});

it.each<[string, (lab: CaddyLab) => void]>([
	[
		"another change",
		({ routes }) => void routes.push(siteRoute("late.home.lan")),
	],
	[
		"a change that takes the name",
		({ routes }) => void routes.push(siteRoute("app.home.lan")),
	],
	[
		"a certificate policy that turns public",
		({ apps }) => {
			apps.tls = policies({ subjects: ["*.home.lan"], issuers: [acme] });
		},
	],
])("writes nothing after %s between its last read of Caddy and the write", async (_name, change) => {
	const { outcome, log, writes, routes, dns } = await attempt((made) => {
		made.front.beforeAppend = () => change(made);
	});
	// Caddy itself refused: its apps were no longer what the change was bound to.
	expect(outcome.status).toBe("failed");
	expect(outcome.guidance).toContain("Caddy refused the route");
	expect(outcome.guidance).toContain(untouched);
	expect(log.at(-1)).toBe("proxy:failed");
	expect(writes()).toHaveLength(1);
	expect(ours(routes)).toEqual([]);
	expect(dns.writes()).toEqual([]);
});

it.each<[string, () => Response]>([
	["a gateway timeout", () => new Response(null, { status: 504 })],
	["a bad gateway", () => new Response(null, { status: 502 })],
	["a server error", () => new Response(null, { status: 500 })],
	["a request timeout", () => new Response(null, { status: 408 })],
	[
		"a broken connection",
		() => {
			throw new TypeError("socket hang up");
		},
	],
])("reports a Caddy write that ended in %s as unknown, never repeats it and creates no DNS record", async (_name, answer) => {
	const { outcome, log, writes, routes, dns } = await attempt((made) => {
		made.front.onAppend = answer;
	});
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain(
		"could not be confirmed and was not retried",
	);
	expect(outcome.guidance).toContain("No DNS change was attempted");
	expect(log.at(-1)).toBe("proxy:unverified");
	expect(writes()).toHaveLength(1);
	expect(ours(routes)).toEqual([]);
	expect(dns.writes()).toEqual([]);
});

it.each([
	500, 412, 400,
])("does not report a route that is there after Caddy answered %i, and names its id", async (status) => {
	const { outcome, log, writes, routes, dns } = await attempt((made) => {
		made.front.onAppend = (route) => {
			made.routes.push(route);
			return new Response(null, { status });
		};
	});
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain("which only this attempt used");
	expect(outcome.guidance).toContain(idOf(ours(routes)[0]));
	expect(log.at(-1)).toBe("proxy:unverified");
	expect(writes()).toHaveLength(1);
	expect(dns.writes()).toEqual([]);
});

it.each([
	"conflict",
	"unsupported",
] as const)("keeps a landed route unknown when Caddy readback is %s", async (state) => {
	const { outcome, log, writes, routes, dns } = await attempt((made) => {
		made.front.onAppend = (route) => {
			made.routes.push(route);
			if (state === "conflict")
				made.apps.tls = policies({
					subjects: ["*.home.lan"],
					issuers: [acme],
				});
			else made.front.etag = () => null;
			return new Response(null, { status: 400 });
		};
	});
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain(idOf(ours(routes)[0]));
	expect(outcome.guidance).not.toContain(untouched);
	expect(log.at(-1)).toBe("proxy:unverified");
	expect(writes()).toHaveLength(1);
	expect(dns.writes()).toEqual([]);
});

it("does not report success when what was read back no longer holds", async () => {
	// Accepted, but by the read-back a public authority issues for the name.
	const turned = await attempt((made) => {
		made.front.onAppend = (route) => {
			made.routes.push(route);
			made.apps.tls = policies({ subjects: ["*.home.lan"], issuers: [acme] });
			return new Response(null, { status: 200 });
		};
	});
	expect(turned.outcome.status).toBe("unverified");
	expect(turned.log.at(-1)).toBe("proxy:unverified");
	expect(turned.dns.writes()).toEqual([]);

	// Both written and read back, but the route is gone at the final check of both together.
	const gone = await attempt((made) => {
		made.dns.state.onAdd = () => {
			made.dns.state.records.push(aRecord);
			made.routes.splice(1);
			return { status: "ok", response: {} };
		};
	});
	expect(gone.outcome.status).toBe("unverified");
	expect(gone.outcome.guidance).toContain(
		"did not confirm the DNS record and the Caddy route together",
	);
	expect(gone.log.slice(-2)).toEqual([
		"dns:succeeded:technitium:home.lan/app.home.lan/A/10.0.0.81",
		"verify:unverified",
	]);
	expect(gone.writes()).toHaveLength(1);
});

it("names the Caddy route it leaves in place when the DNS record is then refused", async () => {
	const { outcome, log, routes, dns } = await attempt((made) => {
		made.dns.state.onAdd = () => ({ status: "error" });
	});
	expect(outcome.status).toBe("failed");
	expect(outcome.guidance).toContain("Technitium rejected the A record");
	expect(outcome.guidance).toContain(
		"The Caddy route was created and left in place",
	);
	expect(outcome.guidance).toContain(idOf(ours(routes)[0]));
	expect(log.slice(-3)).toEqual([
		"proxy:succeeded:caddy-route:srv0/app.home.lan",
		"dns:running",
		"dns:failed",
	]);
	expect(dns.state.records).toEqual([]);
});

it("asks right before the Caddy write whether the endpoint may still be contacted", async () => {
	let stopped: string | null = null;
	const { outcome, log, writes, routes, dns } = await attempt(
		() => {
			stopped = "192.168.1.8 is on the list of addresses never to contact";
		},
		caddySpec({
			caddy: {
				config: CADDY_CONFIG,
				saved: SAVED_ORIGIN,
				refused: () => stopped,
			},
		}),
	);
	expect(outcome.status).toBe("failed");
	expect(outcome.guidance).toContain("never to contact");
	expect(outcome.guidance).toContain(untouched);
	expect(log.at(-1)).toBe("proxy:failed");
	expect(writes()).toEqual([]);
	expect(routes).toEqual([siteRoute("wiki.home.lan")]);
	expect(dns.writes()).toEqual([]);
});

// ------------------------- The saved connection: a cross-check that can only refuse, no proof

it("writes nothing when the saved connection shows other servers than the endpoint, and never sends it the key", async () => {
	const made = caddyLab();
	made.front.mirror = () => ({ srv0: { listen: [":443"], routes: [] } });
	const before = await inspectRouteProviders(caddySpec(), made.fetchImpl);
	expect(before).toMatchObject({
		proxy: "conflict",
		reason: expect.stringContaining(
			"does not show the same servers as the saved Caddy connection",
		),
	});
	const outcome = await applyRouteProviders(
		caddySpec(),
		before,
		() => {},
		made.fetchImpl,
	);
	expect(outcome).toMatchObject({
		status: "failed",
		guidance: expect.stringContaining(untouched),
	});
	expect(made.writes()).toEqual([]);
	expect(made.dns.writes()).toEqual([]);
	expect(made.savedCalls.length).toBeGreaterThan(0);
	for (const call of made.savedCalls) {
		expect(call.method).toBe("GET");
		expect(call.headers.authorization).toBeUndefined();
		expect(call.url).toBe(`${SAVED_ORIGIN}${APPS}/http/servers`);
	}
});

it.each<[string, () => unknown]>([
	["a list", () => []],
	["nothing", () => null],
	["an error", () => new Response(null, { status: 500 })],
	[
		"a redirect",
		() =>
			new Response(null, {
				status: 307,
				headers: { location: "http://10.0.0.81:9019/" },
			}),
	],
	[
		"no answer",
		() => {
			throw new TypeError("connect ECONNREFUSED");
		},
	],
])("writes nothing when the saved Caddy connection answers with %s", async (_name, mirror) => {
	const made = caddyLab();
	made.front.mirror = mirror;
	await expect(
		inspectRouteProviders(caddySpec(), made.fetchImpl),
	).rejects.toThrow();
	const outcome = await applyRouteProviders(
		caddySpec(),
		{ dns: "create", proxy: "create", fingerprint: "approved-before" },
		() => {},
		made.fetchImpl,
	);
	expect(outcome).toMatchObject({
		status: "failed",
		guidance: expect.stringContaining("Could not re-read provider state"),
	});
	expect(made.writes()).toEqual([]);
	expect(made.dns.writes()).toEqual([]);
});

/** What a copy of the servers holds after the real Caddy took the route. */
type Copied = (route: Record<string, unknown>) => unknown[];
it.each<[string, Copied]>([
	// Reading cannot tell this one from the Caddy the endpoint reaches, before or after a write.
	// That is why the endpoint is written to on the owner's declaration and not on a comparison.
	["a second Caddy with the same configuration", () => []],
	[
		"a copy that takes the route under another id",
		(route) => [{ ...route, "@id": `ancharr-route-${"f".repeat(32)}` }],
	],
	[
		"a copy that takes the route without its id",
		({ "@id": _id, ...route }) => [route],
	],
])("creates no DNS record and reports no success when the saved connection is %s", async (_name, copied) => {
	const { outcome, log, writes, routes, dns } = await attempt((made) => {
		const copy = JSON.parse(JSON.stringify(made.servers)) as {
			srv0: { routes: unknown[] };
		};
		made.front.mirror = () => copy;
		made.front.onAppend = (route) => {
			made.routes.push(route);
			copy.srv0.routes.push(...copied(route as Record<string, unknown>));
			return new Response(null, { status: 200 });
		};
	});
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain(
		"the saved Caddy connection it was declared for does not show the same servers",
	);
	expect(outcome.guidance).toContain("created no DNS record");
	expect(outcome.guidance).not.toMatch(/one Caddy|same instance|proven/i);
	// The owner is told exactly which route sits on the Caddy the endpoint reaches.
	expect(ours(routes)).toHaveLength(1);
	expect(outcome.guidance).toContain(idOf(ours(routes)[0]));
	expect(log.at(-1)).toBe("proxy:unverified:caddy-route:srv0/app.home.lan");
	expect(writes()).toHaveLength(1);
	expect(dns.writes()).toEqual([]);
});

it("does not report success when the saved connection stops answering after the write", async () => {
	const { outcome, log, dns } = await attempt((made) => {
		made.front.onAppend = (route) => {
			made.routes.push(route);
			made.front.mirror = () => {
				throw new TypeError("connect ECONNREFUSED");
			};
			return new Response(null, { status: 200 });
		};
	});
	expect(outcome.status).toBe("unverified");
	expect(outcome.guidance).toContain("No DNS change was attempted");
	expect(log.at(-1)).toBe("proxy:unverified");
	expect(dns.writes()).toEqual([]);
});

it("takes a route for its own only when it carries an id of Ancharr's making", async () => {
	const { "@id": _id, ...bare } = ownRoute();
	for (const [route, state] of [
		[ownRoute(), "matching"],
		[bare, "conflict"],
		[{ ...bare, "@id": "someone-elses-route" }, "conflict"],
	] as const) {
		const made = caddyLab();
		made.routes.push(route);
		expect(
			(await inspectRouteProviders(caddySpec(), made.fetchImpl)).proxy,
		).toBe(state);
	}
});

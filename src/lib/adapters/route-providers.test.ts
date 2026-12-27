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

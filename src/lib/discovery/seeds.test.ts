import { expect, it } from "vitest";
import type { ReadingItem } from "#/lib/adapters/providers";
import { runDiscovery } from "./engine";
import { containerExclusions } from "./host.server";
import { inScope, parseRange, rangeHosts, validateScope } from "./scope";
import {
	arrServerLeads,
	gatherSeeds,
	type LeadConnection,
	leadsFromConnections,
	leadsFromReading,
	suggestRanges,
} from "./seeds";
import { page, simulatedLab } from "./simulated-lab";
import { htmlTitle, untrusted } from "./text";

it("seeds from what the hub knows, never from its own interfaces, and suggests /24s", () => {
	const seeds = gatherSeeds({
		authUrl: "https://hub.home.arpa:8443",
		browserAddress: "192.168.1.40",
		networkProfile: { zone: "home.arpa", ingress: "192.168.1.2" },
		resolvers: ["192.168.1.53", "1.1.1.1"],
		connections: ["http://192.168.1.15:7878", "not a url"],
		hints: ["10.0.5.9", "nas.home.arpa", "bad host!"],
	});
	expect(seeds).toEqual([
		{ host: "hub.home.arpa", port: 8443, source: "auth-url" },
		{ host: "192.168.1.40", source: "browser" },
		{ host: "192.168.1.2", source: "network-profile" },
		{ host: "192.168.1.53", port: 53, source: "resolver" },
		{ host: "192.168.1.15", port: 7878, source: "connection" },
		{ host: "10.0.5.9", source: "owner-hint" },
		{ host: "nas.home.arpa", source: "owner-hint" },
	]);
	expect(gatherSeeds({ browserAddress: "203.0.113.5" })).toEqual([]);
	expect(suggestRanges(seeds)).toEqual(["192.168.1.0/24", "10.0.5.0/24"]);
});

const reading = (items: ReadingItem[]) => ({
	ok: true,
	checkedAt: "2026-12-24T08:00:00Z",
	detail: "",
	items,
});
const route = (
	name: string,
	detail: string,
	rest: Partial<ReadingItem> = {},
): ReadingItem => ({
	id: `proxy:${name}`,
	name,
	kind: "route",
	status: "online",
	detail,
	...rest,
});
const container = (
	name: string,
	labels: Record<string, string>,
): ReadingItem => ({
	id: `container:${name}`,
	name,
	kind: "container",
	status: "running",
	labels,
});
const text = (value: string) => untrusted(value, 200);

it("turns proxy routes, DNS records, containers and devices into leads", () => {
	expect(
		leadsFromReading("npm", [
			route(
				"jellyfin.home.arpa, *.media.home.arpa",
				"http://192.168.1.32:8096",
				{ labels: { tls: "on" } },
			),
			route("off.home.arpa", "http://192.168.1.33:80", { status: "disabled" }),
			route("bad host!", "javascript:alert(1)"),
		]),
	).toEqual([
		{
			host: "192.168.1.32",
			port: 8096,
			source: "connection",
			reason: "npm upstream",
			name: text("jellyfin.home.arpa"),
			scheme: "http",
			tls: true,
		},
		{
			host: "*.media.home.arpa",
			source: "connection",
			reason: "npm wildcard route",
			upstream: "192.168.1.32",
		},
		{
			host: "jellyfin.home.arpa",
			port: 443,
			source: "connection",
			reason: "npm route name",
			tls: true,
			upstream: "192.168.1.32",
		},
		{
			host: "192.168.1.33",
			port: 80,
			source: "connection",
			reason: "npm upstream",
			name: text("off.home.arpa"),
			scheme: "http",
			tls: false,
		},
	]);
	const dns = leadsFromReading("technitium", [
		{ id: "zone:home.arpa", name: "home.arpa", kind: "dns", status: "active" },
		{
			id: "record:NS:lab.home.arpa:ns1.home.arpa",
			name: "lab.home.arpa",
			kind: "dns",
			status: "active",
			detail: "NS ns1.home.arpa",
			labels: { type: "NS" },
		},
		{
			id: "record:A:nas.home.arpa:192.168.1.26",
			name: "nas.home.arpa",
			kind: "dns",
			status: "active",
			detail: "192.168.1.26",
		},
	]);
	expect(dns.map((l) => [l.host, l.port, l.name?.text])).toEqual([
		["192.168.1.26", undefined, "nas.home.arpa"],
		["nas.home.arpa", 443, undefined],
		["nas.home.arpa", 80, undefined],
	]);
	expect(
		leadsFromReading(
			"docker",
			[container("radarr", { ports: "7878:7878,8081:80" })],
			"192.168.1.14",
		).map((l) => [l.host, l.port, l.name?.text]),
	).toEqual([
		["192.168.1.14", 7878, "radarr"],
		["192.168.1.14", 8081, "radarr"],
	]);
	expect(
		leadsFromReading("tailscale", [
			{
				id: "node:1",
				name: "nas",
				kind: "device",
				status: "online",
				detail: "100.64.0.2 · linux",
			},
		]).map((l) => [l.host, l.port, l.name?.text]),
	).toEqual([["100.64.0.2", undefined, "nas"]]);
});

const homelab: LeadConnection[] = [
	{
		id: "npm-1",
		driver: "npm",
		baseUrl: "http://10.20.0.5:81",
		reading: reading([
			route("radarr.home.lan", "http://radarr:7878"),
			route("bazarr.home.lan", "http://172.18.0.13:6767"),
			route("ha.home.lan", "http://10.20.0.40:8123"),
			route("meta.home.lan", "http://169.254.169.254:80"),
		]),
	},
	{
		id: "docker-1",
		driver: "docker",
		baseUrl: "http://10.20.0.5:2380",
		reading: reading([
			container("radarr", { ports: "17878:7878", addresses: "172.18.0.12" }),
			container("bazarr", { addresses: "172.18.0.13" }),
		]),
	},
	{
		id: "ts-1",
		driver: "tailscale",
		baseUrl: "https://api.tailscale.com",
		reading: reading([
			{
				id: "node:n1",
				name: "subnet-router",
				kind: "device",
				status: "online",
				labels: {
					routes: "10.30.0.0/24,0.0.0.0/0",
					unapproved: "10.31.0.0/24",
				},
			},
		]),
	},
	{
		id: "failed",
		driver: "npm",
		baseUrl: "http://10.20.0.9:81",
		reading: {
			...reading([route("x.home.lan", "http://10.20.0.8:1")]),
			ok: false,
		},
	},
];

it("names the connection behind each lead and maps containers to the Docker host", () => {
	const { leads, ranges } = leadsFromConnections(homelab);
	expect(
		leads
			.filter((l) => l.scheme)
			.map((l) => [l.connectionId, l.host, l.port, l.reason]),
	).toEqual([
		["npm-1", "10.20.0.5", 17878, "npm upstream container"],
		["npm-1", "172.18.0.13", 6767, "npm upstream"],
		["npm-1", "10.20.0.40", 8123, "npm upstream"],
		["npm-1", "169.254.169.254", 80, "npm upstream"],
	]);
	expect(leads.some((l) => l.connectionId === "failed")).toBe(false);
	expect(
		leads.filter((l) => l.upstream).map((l) => [l.host, l.upstream]),
	).toEqual([
		["radarr.home.lan", "10.20.0.5"],
		["bazarr.home.lan", "172.18.0.13"],
		["ha.home.lan", "10.20.0.40"],
		["meta.home.lan", "169.254.169.254"],
	]);
	expect(ranges).toEqual([
		{ cidr: "10.30.0.0/24", connectionId: "ts-1", enabled: true },
		{ cidr: "10.31.0.0/24", connectionId: "ts-1", enabled: false },
	]);
});

it("gives a DNS name the upstream its proxy route names, whichever is read first", () => {
	const dns: LeadConnection = {
		id: "dns-1",
		driver: "technitium",
		baseUrl: "http://10.20.0.2:5380",
		reading: reading([
			{
				id: "record:A:meta.home.lan:10.20.0.5",
				name: "meta.home.lan",
				kind: "dns",
				status: "active",
				detail: "10.20.0.5",
			},
		]),
	};
	const { leads } = leadsFromConnections([dns, ...homelab]);
	const named = leads.filter((l) => l.host === "meta.home.lan");
	expect(named.map((l) => l.connectionId)).toEqual(["dns-1", "dns-1", "npm-1"]);
	for (const lead of named) expect(lead.upstream).toBe("169.254.169.254");
});

it("resolves a container only on its proxy's own Docker host", () => {
	const docker = (id: string, ip: string, ports: string): LeadConnection => ({
		id,
		driver: "docker",
		baseUrl: `http://${ip}:2380`,
		reading: reading([container("my_app", { ports, addresses: "172.17.0.2" })]),
	});
	const proxy = (upstream: string): LeadConnection => ({
		id: "npm-1",
		driver: "npm",
		baseUrl: "https://proxy.home.lan",
		address: "10.20.0.5",
		reading: reading([route("app.home.lan", upstream)]),
	});
	const upstreams = (...connections: LeadConnection[]) =>
		leadsFromConnections(connections)
			.leads.filter((l) => l.scheme)
			.map((l) => `${l.host}:${l.port}`);
	const other = docker("docker-2", "10.20.0.7", "9000:80");
	const own = docker("docker-1", "10.20.0.5", "8000:80");
	for (const upstream of ["http://172.17.0.2:80", "http://my_app:80"]) {
		expect(upstreams(proxy(upstream), other, own)).toEqual(["10.20.0.5:8000"]);
		expect(upstreams(proxy(upstream), other)).not.toContain("10.20.0.7:9000");
		// The name follows the container to its published port, on this host only.
		const named = (...connections: LeadConnection[]) =>
			leadsFromConnections(connections).leads.find(
				(l) => l.host === "app.home.lan",
			)?.upstream;
		expect(named(proxy(upstream), other, own)).toBe("10.20.0.5");
		expect(named(proxy(upstream), other)).not.toBe("10.20.0.7");
		const unpublished = docker("docker-1", "10.20.0.5", "8000:9999");
		// Unpublished, the owner is asked about the container's own network.
		expect(named(proxy(upstream), unpublished)).toBe("172.17.0.2");
		expect(upstreams(proxy(upstream), unpublished)).toContain("172.17.0.2:80");
	}
});

it("blocks a name when any proxy sends it outside the scope, by address or by name", async () => {
	const proxy = (id: string, ip: string, items: ReadingItem[]) => ({
		id,
		driver: "npm" as const,
		baseUrl: `http://${ip}:81`,
		reading: reading(items),
	});
	const { leads } = leadsFromConnections([
		proxy("npm-1", "10.20.0.5", [
			route("both.home.lan", "http://10.20.0.40:80"),
			route("named.home.lan", "http://files.home.lan:80"),
			route("mixed.home.lan", "http://mixed-target.home.lan:80"),
			route("fine.home.lan", "http://inside.home.lan:80"),
			route("unknown.home.lan", "http://gone.home.lan:80"),
		]),
		proxy("npm-2", "10.20.0.6", [
			route("both.home.lan", "http://10.30.0.9:80"),
		]),
	]);
	const asked: string[] = [];
	const lab = simulatedLab(
		{
			"10.20.0.5": {
				ports: {
					80: (probe) => {
						asked.push(`${probe.hostHeader ?? ""}${probe.path}`);
						return page("Radarr");
					},
				},
			},
		},
		{
			"both.home.lan": ["10.20.0.5"],
			"named.home.lan": ["10.20.0.5"],
			"mixed.home.lan": ["10.20.0.5"],
			"fine.home.lan": ["10.20.0.5"],
			"unknown.home.lan": ["10.20.0.5"],
			"files.home.lan": ["192.168.50.20"],
			"mixed-target.home.lan": ["10.20.0.40", "203.0.113.9"],
			"inside.home.lan": ["10.20.0.40"],
		},
	);
	const result = await runDiscovery({
		scope: {
			ranges: ["10.20.0.5/32", "10.20.0.40/32"].map((cidr) => ({
				cidr,
				kind: "lan" as const,
				confirmedAt: "2026-12-24T08:00:00Z",
			})),
			excluded: [],
		},
		seeds: leads,
		signal: new AbortController().signal,
		transport: lab,
		budget: { concurrency: 8, perHostDelayMs: 0, timeoutMs: 50 },
	});
	const mode = (name: string) =>
		result.leads.find((l) => l.host.text === name)?.probe;
	expect(mode("both.home.lan")).toBe("blocked");
	expect(mode("named.home.lan")).toBe("blocked");
	expect(mode("mixed.home.lan")).toBe("blocked");
	expect(mode("fine.home.lan")).toBe("full");
	expect(mode("unknown.home.lan")).toBe("blocked");
	for (const name of ["both", "named", "mixed", "unknown"])
		expect(asked.some((a) => a.startsWith(`${name}.home.lan`))).toBe(false);
});

it("applies a wildcard route's upstream to names the scan finds under it, and never looks the wildcard up", async () => {
	const { leads } = leadsFromConnections([
		{
			id: "npm-1",
			driver: "npm",
			baseUrl: "http://10.20.0.5:81",
			reading: reading([route("*.media.home.lan", "http://10.30.0.9:80")]),
		},
	]);
	const asked: (string | undefined)[] = [];
	const lab = simulatedLab(
		{
			"10.20.0.5": {
				ports: {
					80: (probe) => {
						asked.push(probe.hostHeader);
						return page("", "", 302, {
							location: "http://tv.media.home.lan/",
						});
					},
				},
			},
		},
		{ "tv.media.home.lan": ["10.20.0.5"], "media.home.lan": ["10.20.0.5"] },
	);
	const result = await runDiscovery({
		scope: {
			ranges: [
				{
					cidr: "10.20.0.5/32",
					kind: "lan",
					confirmedAt: "2026-12-24T08:00:00Z",
				},
			],
			excluded: [],
		},
		seeds: leads,
		signal: new AbortController().signal,
		transport: lab,
		budget: { concurrency: 4, perHostDelayMs: 0, timeoutMs: 50 },
	});
	expect(
		result.leads.find((l) => l.host.text === "tv.media.home.lan")?.probe,
	).toBe("blocked");
	expect(asked.filter(Boolean)).toEqual([]);
	expect(lab.resolved).toEqual(["tv.media.home.lan"]);
});

it("keeps the address and drops the key of the servers Overseerr names", () => {
	const leads = arrServerLeads(
		"radarr",
		[
			{
				name: "Radarr",
				hostname: "10.20.0.30",
				port: 7878,
				useSsl: false,
				apiKey: "synthetic-key-value",
			},
			{ hostname: "bad host", port: 1 },
			{ hostname: "10.20.0.31", port: 0 },
			null,
		],
		"overseerr-1",
	);
	expect(leads).toEqual([
		{
			host: "10.20.0.30",
			port: 7878,
			source: "connection",
			reason: "overseerr radarr server",
			scheme: "http",
			name: text("Radarr"),
			connectionId: "overseerr-1",
		},
	]);
	expect(arrServerLeads("sonarr", { apiKey: "x" }, "o")).toEqual([]);
});

it("follows leads until none are new and never contacts one outside the scope", async () => {
	const app = (title: string) => ({ ports: { 80: () => page(title) } });
	const lab = simulatedLab(
		{
			"10.20.0.5": {
				ports: { 80: () => page("proxy"), 17878: () => page("r") },
			},
			"10.20.0.40": { ports: { 8123: () => page("ha") } },
			"169.254.169.254": app("metadata"),
			"10.30.0.9": app("outside"),
		},
		{
			"radarr.home.lan": ["10.20.0.5"],
			"bazarr.home.lan": ["10.20.0.5"],
			"ha.home.lan": ["10.20.0.5"],
			"meta.home.lan": ["10.20.0.5"],
			"outside.home.lan": ["10.30.0.9"],
		},
	);
	const { leads } = leadsFromConnections(homelab);
	const result = await runDiscovery({
		scope: {
			ranges: ["10.20.0.5/32", "10.20.0.40/32"].map((cidr) => ({
				cidr,
				kind: "lan" as const,
				confirmedAt: "2026-12-24T08:00:00Z",
			})),
			excluded: [],
		},
		seeds: [
			...leads,
			{ host: "outside.home.lan", port: 80, source: "connection" },
		],
		signal: new AbortController().signal,
		transport: lab,
		budget: { concurrency: 8, perHostDelayMs: 0, timeoutMs: 50 },
	});
	expect(result.run.status).toBe("completed");
	const found = result.candidates.map(
		(c) => `${c.ip}:${c.port}:${c.hostHeader ?? ""}`,
	);
	expect(found).toEqual(
		expect.arrayContaining([
			"10.20.0.5:17878:",
			"10.20.0.40:8123:",
			"10.20.0.5:80:radarr.home.lan",
		]),
	);
	// Their routes leave the scope, so the proxy is never asked for them.
	expect(found).not.toContain("10.20.0.5:80:meta.home.lan");
	expect(found).not.toContain("10.20.0.5:80:bazarr.home.lan");
	expect([...lab.contacted].sort()).toEqual(["10.20.0.40", "10.20.0.5"]);
	expect(
		result.leads.filter((l) => !l.inScope).map((l) => l.host.text),
	).toEqual(expect.arrayContaining(["169.254.169.254", "outside.home.lan"]));
});

it("parses only canonical RFC 1918 ranges and checks membership", () => {
	expect(parseRange("192.168.1.0/24")).toMatchObject({ prefix: 24 });
	for (const bad of [
		"192.168.1.1/24",
		"8.8.8.0/24",
		"172.32.0.0/16",
		"10.0.0.0/7",
		"192.168.01.0/24",
	])
		expect(parseRange(bad)).toBeNull();
	expect(parseRange("100.64.0.0/10", "tailscale")).toMatchObject({
		prefix: 10,
	});
	expect(parseRange("100.64.0.0/10")).toBeNull();
	const scope = validateScope({
		ranges: [
			{
				cidr: "192.168.1.0/24",
				kind: "lan",
				confirmedAt: "2026-12-24T08:00:00Z",
			},
		],
		excluded: ["192.168.1.128/25"],
	});
	expect(inScope("192.168.1.127", scope)).toBe(true);
	expect(inScope("192.168.1.200", scope)).toBe(false);
	expect(inScope("192.168.2.1", scope)).toBe(false);
	expect(inScope("192.168.1.010", scope)).toBe(false);
	expect([...rangeHosts(scope.ranges[0])]).toHaveLength(254);
});

it("keeps network text as capped, control-free, labelled data", () => {
	expect(untrusted("a\u0000b\r\nc\u202ed\u2066e", 100)).toEqual({
		untrusted: true,
		text: "a b c d e",
		truncated: false,
	});
	expect(untrusted("x".repeat(10), 4)).toEqual({
		untrusted: true,
		text: "xxxx",
		truncated: true,
	});
	expect(htmlTitle("<title>Tom &amp; Jerry &#x263A;</title>")).toBe(
		"Tom & Jerry \u263a",
	);
	expect(htmlTitle("<p>none</p>")).toBeUndefined();
});

it("excludes the container's own networks only inside a container", () => {
	const interfaces = {
		eth0: [
			{
				address: "172.18.0.5",
				netmask: "255.255.0.0",
				family: "IPv4" as const,
				mac: "02:42:ac:12:00:05",
				internal: false,
				cidr: "172.18.0.5/16",
			},
		],
		lo: [
			{
				address: "127.0.0.1",
				netmask: "255.0.0.0",
				family: "IPv4" as const,
				mac: "00:00:00:00:00:00",
				internal: true,
				cidr: "127.0.0.1/8",
			},
		],
	};
	expect(containerExclusions(interfaces, true)).toEqual(["172.18.0.0/16"]);
	expect(containerExclusions(interfaces, false)).toEqual([]);
});
it("adds a Caddy name on each port Caddy listens on, and on 443 when it does not say", () => {
	const ports = (listen: string, tls: "on" | "off") =>
		leadsFromReading("caddy", [
			route("app.home.arpa", listen, {
				labels: { tls, upstream: "http://192.168.1.32:8096" },
			}),
		])
			.filter((l) => l.host === "app.home.arpa")
			.map((l) => [l.port, l.tls, l.upstream]);
	expect(ports(":443, :80", "on")).toEqual([
		[443, true, "192.168.1.32"],
		[80, false, "192.168.1.32"],
	]);
	expect(ports("192.168.1.6:8443", "off")).toEqual([
		[8443, false, "192.168.1.32"],
	]);
	expect(ports(":80", "off")).toEqual([[80, false, "192.168.1.32"]]);
	expect(ports("", "off")).toEqual([[443, false, "192.168.1.32"]]);
});

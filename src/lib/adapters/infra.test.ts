import { afterEach, expect, it, vi } from "vitest";
import { publishedPorts, readInfra } from "./infra.server";
import {
	allowedMethodsForDriver,
	createProviderRequest,
	type ProviderConfig,
	ProviderError,
} from "./provider-fetch.server";
import { whereItLeads } from "./upstreams.server";

const secret = "synthetic-secret-value";
const beszelNetworkQuery = new URLSearchParams({
	perPage: "200",
	sort: "-created",
	fields: "system,stats.b,stats.ns,stats.nr,created,type",
	filter: 'type="1m"',
});
const beszelHistoryLabels = (
	at: string,
	entries: [minute: number, upload: number, download: number][],
) => {
	const upload = Array<number>(60).fill(255);
	const download = Array<number>(60).fill(255);
	const encode = (value: number) =>
		value === 0
			? 0
			: Math.min(254, Math.max(1, Math.round(Math.log2(value + 1) * 7)));
	for (const [minute, up, down] of entries) {
		upload[minute] = encode(up);
		download[minute] = encode(down);
	}
	const hex = (values: number[]) =>
		values.map((value) => value.toString(16).padStart(2, "0")).join("");
	return {
		networkUploadHistory: hex(upload),
		networkDownloadHistory: hex(download),
		networkHistoryAt: at,
	};
};
type Call = {
	method: string;
	path: string;
	headers: Record<string, string>;
	body?: unknown;
};

/** Synthetic provider: answers by "METHOD /path" and records each call; no network. */
function fake(routes: Record<string, unknown>) {
	const calls: Call[] = [];
	const request = async (path: string, options: RequestInit = {}) => {
		const method = options.method ?? "GET";
		calls.push({
			method,
			path,
			headers: Object.fromEntries(new Headers(options.headers).entries()),
			body: options.body ? JSON.parse(String(options.body)) : undefined,
		});
		const key = `${method} ${path}`;
		if (!(key in routes)) throw new Error(`unexpected ${key}`);
		const value = routes[key];
		if (value instanceof Error) throw value;
		return value;
	};
	return { calls, request };
}
const read = (
	config: Partial<ProviderConfig> & Pick<ProviderConfig, "driver">,
	routes: Record<string, unknown>,
	onDevices?: Parameters<typeof readInfra>[2],
) => {
	const provider = fake(routes);
	return {
		calls: provider.calls,
		result: readInfra(
			{ baseUrl: "http://192.0.2.1", ...config },
			provider.request,
			onDevices,
		),
	};
};

afterEach(() => vi.useRealTimers());

it("reads Technitium zones with a bearer token and skips internal zones", async () => {
	const { calls, result } = read(
		{ driver: "technitium", token: secret },
		{
			"GET /api/zones/list": {
				status: "ok",
				response: {
					zones: [
						{
							name: "home.example",
							type: "Primary",
							dnssecStatus: "Unsigned",
							disabled: false,
						},
						{ name: "0.in-addr.arpa", type: "Primary", internal: true },
						{ name: "old.example", type: "Secondary", disabled: true },
						{ name: "sync.example", type: "Secondary", syncFailed: true },
						{ name: "denied.example", type: "Primary" },
					],
				},
			},
			"GET /api/zones/records/get?domain=home.example&zone=home.example&listZone=true":
				{
					status: "ok",
					response: {
						records: [
							{ name: "home.example", type: "SOA", rData: {} },
							{
								name: "home.example",
								type: "NS",
								rData: { nameServer: "ns1.home.example" },
							},
							{
								name: "lab.home.example",
								type: "NS",
								rData: { nameServer: "ns1.lab.example" },
							},
							{
								name: "six.home.example",
								type: "AAAA",
								rData: { ipAddress: "fd00::6" },
							},
							{
								name: "media.home.example",
								type: "CNAME",
								rData: { cname: "nas.home.example" },
							},
							{
								name: "nas.home.example",
								type: "A",
								rData: { ipAddress: "192.168.1.10" },
							},
							{
								name: "gone.home.example",
								type: "A",
								disabled: true,
								rData: { ipAddress: "192.168.1.11" },
							},
						],
					},
				},
			"GET /api/zones/records/get?domain=denied.example&zone=denied.example&listZone=true":
				{ status: "error", errorMessage: "Access was denied." },
		},
	);
	expect(await result).toEqual([
		{
			id: "zone:home.example",
			name: "home.example",
			kind: "dns",
			status: "active",
			detail: "Primary · Unsigned",
			labels: { records: "read" },
		},
		{
			id: "zone:old.example",
			name: "old.example",
			kind: "dns",
			status: "disabled",
			detail: "Secondary",
			labels: { records: "unavailable" },
		},
		{
			id: "zone:sync.example",
			name: "sync.example",
			kind: "dns",
			status: "sync failed",
			detail: "Secondary",
			labels: { records: "unavailable" },
		},
		{
			id: "zone:denied.example",
			name: "denied.example",
			kind: "dns",
			status: "active",
			detail: "Primary",
			labels: { records: "unavailable" },
		},
		{
			id: "record:A:nas.home.example:192.168.1.10",
			name: "nas.home.example",
			kind: "dns",
			status: "active",
			detail: "192.168.1.10",
			labels: { type: "A" },
		},
		{
			id: "record:NS:lab.home.example:ns1.lab.example",
			name: "lab.home.example",
			kind: "dns",
			status: "active",
			detail: "NS ns1.lab.example",
			labels: { type: "NS" },
		},
		{
			id: "record:AAAA:six.home.example:fd00::6",
			name: "six.home.example",
			kind: "dns",
			status: "active",
			detail: "AAAA fd00::6",
			labels: { type: "AAAA" },
		},
		{
			id: "record:CNAME:media.home.example:nas.home.example",
			name: "media.home.example",
			kind: "dns",
			status: "active",
			detail: "CNAME nas.home.example",
			labels: { type: "CNAME" },
		},
	]);
	expect(calls).toHaveLength(3);
	for (const call of calls)
		expect(call).toMatchObject({
			method: "GET",
			headers: { authorization: `Bearer ${secret}` },
		});
	expect(JSON.stringify(calls.map((c) => c.path))).not.toContain(secret);
});

it("rejects a Technitium error without echoing the token", async () => {
	const { result } = read(
		{ driver: "technitium", token: secret },
		{
			"GET /api/zones/list": { status: "invalid-token", errorMessage: secret },
		},
	);
	await expect(result).rejects.toThrow("Technitium refused the request");
	await result.catch((error: Error) =>
		expect(error.message).not.toContain(secret),
	);
});

it("reads Pi-hole local DNS with a session and always logs out", async () => {
	const { calls, result } = read(
		{ driver: "pihole", token: secret },
		{
			"POST /api/auth": {
				session: { valid: true, sid: "sid-1", validity: 300 },
			},
			"GET /api/config/dns/hosts": {
				config: { dns: { hosts: ["192.0.2.10 nas.home.example nas"] } },
			},
			"GET /api/config/dns/cnameRecords": {
				config: {
					dns: { cnameRecords: ["media.home.example,nas.home.example"] },
				},
			},
			"DELETE /api/auth": null,
		},
	);
	expect(await result).toEqual([
		{
			id: "host:nas.home.example",
			name: "nas.home.example",
			kind: "dns",
			status: "local",
			detail: "192.0.2.10",
		},
		{
			id: "host:nas",
			name: "nas",
			kind: "dns",
			status: "local",
			detail: "192.0.2.10",
		},
		{
			id: "cname:media.home.example",
			name: "media.home.example",
			kind: "dns",
			status: "local",
			detail: "CNAME nas.home.example",
		},
	]);
	expect(calls[0]).toMatchObject({
		method: "POST",
		path: "/api/auth",
		body: { password: secret },
	});
	expect(
		calls.slice(1, 3).every((c) => c.headers["x-ftl-sid"] === "sid-1"),
	).toBe(true);
	expect(calls.at(-1)).toMatchObject({
		method: "DELETE",
		path: "/api/auth",
		headers: { "x-ftl-sid": "sid-1" },
	});

	const failing = read(
		{ driver: "pihole", token: secret },
		{
			"POST /api/auth": { session: { valid: true, sid: "sid-2" } },
			"GET /api/config/dns/hosts": new Error("Provider unavailable"),
			"GET /api/config/dns/cnameRecords": {
				config: { dns: { cnameRecords: [] } },
			},
			"DELETE /api/auth": null,
		},
	);
	await expect(failing.result).rejects.toThrow("Provider unavailable");
	expect(failing.calls.at(-1)).toMatchObject({
		method: "DELETE",
		path: "/api/auth",
	});
});

it("refuses a Pi-hole login that returns no valid session", async () => {
	const { calls, result } = read(
		{ driver: "pihole", token: secret },
		{
			"POST /api/auth": { session: { valid: false, totp: true } },
		},
	);
	await expect(result).rejects.toThrow(/Pi-hole rejected the password/);
	expect(calls).toHaveLength(1);
});

it("reads NGINX Proxy Manager hosts with a short-lived token", async () => {
	const { calls, result } = read(
		{ driver: "npm", identity: "admin@example.test", token: secret },
		{
			"POST /api/tokens": { token: "jwt-1", expires: "2030-01-01T00:00:00Z" },
			"GET /api/nginx/proxy-hosts": [
				{
					id: 1,
					domain_names: ["media.home.example"],
					forward_scheme: "http",
					forward_host: "192.0.2.10",
					forward_port: 8096,
					enabled: true,
					certificate_id: 3,
					access_list_id: 2,
					meta: { nginx_online: true },
					locations: [],
					advanced_config: "client_max_body_size 0;",
				},
				{
					id: 2,
					domain_names: ["old.home.example"],
					forward_scheme: "https",
					forward_host: "192.0.2.11",
					forward_port: 443,
					enabled: false,
					certificate_id: 0,
					meta: {},
					advanced_config: "location /x { proxy_pass http://192.0.2.13; }",
				},
				{
					id: 3,
					domain_names: ["bad.home.example"],
					forward_host: "192.0.2.12",
					forward_port: 80,
					enabled: true,
					certificate_id: 0,
					meta: { nginx_online: false },
					locations: [{ path: "/api", forward_host: "192.0.2.14" }],
				},
			],
			"GET /api/nginx/access-lists": [{ id: 2, name: "LAN only", items: [] }],
		},
	);
	expect((await result)[0].labels).toEqual({
		tls: "on",
		certificateId: "3",
		accessListId: "2",
		accessList: "LAN only",
	});
	// Both lead to a second device that the reading does not list.
	for (const more of (await result).slice(1))
		expect(more.labels).toMatchObject({ unread: "upstreams" });
	expect(
		(await result).map((i) => [i.name, i.status, i.detail, i.labels?.tls]),
	).toEqual([
		["media.home.example", "online", "http://192.0.2.10:8096", "on"],
		["old.home.example", "disabled", "https://192.0.2.11:443", "off"],
		["bad.home.example", "error", "http://192.0.2.12:80", "off"],
	]);
	expect(calls[0]).toMatchObject({
		method: "POST",
		path: "/api/tokens",
		body: { identity: "admin@example.test", secret },
	});
	expect(calls[1]).toMatchObject({
		method: "GET",
		headers: { authorization: "Bearer jwt-1" },
	});
});

it("stops when NGINX Proxy Manager asks for a 2FA code instead of issuing a token", async () => {
	const { calls, result } = read(
		{ driver: "npm", identity: "admin@example.test", token: secret },
		{
			"POST /api/tokens": { requires_2fa: true, challenge_token: "synthetic" },
		},
	);
	await expect(result).rejects.toThrow("2FA accounts are not supported");
	expect(calls).toHaveLength(1);
});

it.each([
	["technitium", "/api/zones/list"],
	["npm", "/api/tokens"],
] as const)("stops at a redirect from %s without a secret in the URL", async (driver, path) => {
	const baseUrl = "http://192.0.2.1";
	const urls: string[] = [];
	const result = readInfra(
		{ driver, baseUrl, identity: "admin@example.test", token: secret },
		createProviderRequest(baseUrl, {
			allowedMethods: ["GET", "POST"],
			fetchImpl: async (input) => {
				urls.push(String(input));
				return new Response(null, {
					status: 307,
					headers: { location: "http://192.0.2.99/" },
				});
			},
		}),
	);
	await expect(result).rejects.toThrow("Provider redirect rejected");
	expect(urls).toEqual([`${baseUrl}${path}`]);
});

it("lists Caddy routes from the read-only config export", async () => {
	const { calls, result } = read(
		{ driver: "caddy" },
		{
			"GET /config/apps/http/servers": {
				srv0: {
					listen: [":443"],
					routes: [
						{
							match: [{ host: ["media.home.example"] }],
							handle: [{ handler: "reverse_proxy" }],
						},
						{ handle: [{ handler: "file_server" }] },
						{
							match: [{ host: ["app.home.example"] }],
							handle: [
								{
									handler: "subroute",
									routes: [
										{
											handle: [
												{
													handler: "reverse_proxy",
													transport: { protocol: "http", tls: {} },
													upstreams: [
														{ dial: "{http.vars.up}" },
														{ dial: "192.168.1.12:8443" },
													],
												},
											],
										},
									],
								},
							],
						},
					],
				},
			},
		},
	);
	expect(await result).toEqual([
		{
			id: "route:srv0:0",
			name: "media.home.example",
			kind: "route",
			status: "configured",
			detail: ":443",
			labels: { server: "srv0", tls: "on" },
		},
		{
			id: "route:srv0:1",
			name: "srv0 route 2",
			kind: "route",
			status: "configured",
			detail: ":443",
			labels: { server: "srv0" },
		},
		{
			id: "route:srv0:2",
			name: "app.home.example",
			kind: "route",
			status: "configured",
			detail: ":443",
			labels: {
				server: "srv0",
				tls: "on",
				upstream: "https://192.168.1.12:8443",
				// The first of its two upstreams is known only while it runs.
				unread: "upstreams",
			},
		},
	]);
	expect(calls).toEqual([
		{ method: "GET", path: "/config/apps/http/servers", headers: {} },
	]);
});

it("reads Tailscale nodes without any device write", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2030-01-01T12:00:00Z"));
	const node = { authorized: true, keyExpiryDisabled: true, os: "linux" };
	const { calls, result } = read(
		{
			driver: "tailscale",
			baseUrl: "https://api.tailscale.com",
			token: secret,
		},
		{
			"GET /api/v2/tailnet/-/devices?fields=all": {
				devices: [
					{
						...node,
						nodeId: "n1",
						hostname: "nas",
						advertisedRoutes: ["192.168.1.0/24", "192.168.9.0/24"],
						enabledRoutes: ["192.168.1.0/24"],
						tags: ["tag:nas"],
						addresses: ["100.64.0.1"],
						lastSeen: "2030-01-01T11:59:00Z",
					},
					{
						...node,
						nodeId: "n2",
						hostname: "laptop",
						addresses: ["100.64.0.2"],
						lastSeen: "2029-12-30T00:00:00Z",
					},
					{
						...node,
						nodeId: "n3",
						hostname: "new",
						authorized: false,
						lastSeen: "2030-01-01T11:59:00Z",
					},
					{
						...node,
						nodeId: "n4",
						hostname: "stale",
						keyExpiryDisabled: false,
						expires: "2029-06-01T00:00:00Z",
						lastSeen: "2030-01-01T11:59:00Z",
					},
					{
						...node,
						nodeId: "n5",
						hostname: "idle",
						connectedToControl: false,
						lastSeen: "2030-01-01T11:59:00Z",
					},
				],
			},
		},
	);
	expect((await result)[0].labels).toEqual({
		routes: "192.168.1.0/24",
		unapproved: "192.168.9.0/24",
		tags: "tag:nas",
	});
	expect((await result)[3].labels).toEqual({ expires: "2029-06-01T00:00:00Z" });
	expect((await result).map((i) => [i.name, i.status, i.detail])).toEqual([
		["nas", "online", "100.64.0.1 · linux"],
		["laptop", "offline", "100.64.0.2 · linux"],
		["new", "awaiting approval", "linux"],
		["stale", "key expired", "linux"],
		["idle", "offline", "linux"],
	]);
	expect(calls).toEqual([
		{
			method: "GET",
			path: "/api/v2/tailnet/-/devices?fields=all",
			headers: { authorization: `Bearer ${secret}` },
		},
	]);
});

it("refuses malformed Tailscale inventories and signals a capped inventory", async () => {
	await expect(
		read(
			{ driver: "tailscale", token: secret },
			{ "GET /api/v2/tailnet/-/devices?fields=all": {} },
		).result,
	).rejects.toMatchObject({ status: 502 });
	await expect(
		read(
			{ driver: "tailscale", token: secret },
			{ "GET /api/v2/tailnet/-/devices?fields=all": { devices: [{}] } },
		).result,
	).rejects.toMatchObject({ status: 502 });

	const devices = Array.from({ length: 201 }, (_, i) => ({
		nodeId: `n${i}`,
		hostname: `node-${i}`,
		authorized: true,
	}));
	const items = await read(
		{ driver: "tailscale", token: secret },
		{ "GET /api/v2/tailnet/-/devices?fields=all": { devices } },
	).result;
	expect(items).toHaveLength(200);
	expect(items[0]).toMatchObject({
		id: "tailscale:truncated",
		status: "Partial",
		labels: { truncated: "true" },
	});
});

it("reads Docker container health through the connector with GET only", async () => {
	let samples = 0;
	const { calls, result } = read(
		{ driver: "docker", baseUrl: "http://192.0.2.5:2377" },
		{
			"GET /containers/json?all=1": [
				{
					Id: "abcdef0123456789",
					Names: ["/jellyfin"],
					Image: "jellyfin/jellyfin",
					State: "running",
					Status: "Up 2 days (healthy)",
					Health: { Status: "healthy" },
					Ports: [
						{ IP: "0.0.0.0", PrivatePort: 8096, PublicPort: 8096, Type: "tcp" },
						{ IP: "::", PrivatePort: 8096, PublicPort: 8096, Type: "tcp" },
						{ IP: "0.0.0.0", PrivatePort: 1900, PublicPort: 1900, Type: "udp" },
						{ PrivatePort: 8920, Type: "tcp" },
						{
							IP: "127.0.0.1",
							PrivatePort: 7359,
							PublicPort: 7359,
							Type: "tcp",
						},
					],
					NetworkSettings: {
						Networks: {
							media: { IPAddress: "172.18.0.9" },
							none: { IPAddress: "" },
						},
					},
					Labels: {
						"com.docker.compose.project": "media",
						"com.example.secret": "do-not-read",
					},
					Command: "/run --token x",
					Mounts: [{ Source: "/srv/private" }],
				},
				{
					Id: "0123456789abcdef",
					Names: ["/backup"],
					Image: "restic",
					State: "exited",
					Status: "Exited (0) 3 hours ago",
				},
			],
			"GET /version": { ApiVersion: "1.57" },
			// Read twice: a one-shot answer has no previous sample of its own.
			get "GET /containers/abcdef0123456789/stats?stream=false&one-shot=true"() {
				samples += 1;
				return {
					cpu_stats: {
						cpu_usage: { total_usage: samples === 1 ? 100 : 300 },
						system_cpu_usage: samples === 1 ? 500 : 1_000,
						online_cpus: 2,
					},
					precpu_stats: { cpu_usage: { total_usage: 0 } },
					memory_stats: {
						usage: 1_000,
						limit: 2_000,
						stats: { total_inactive_file: 200 },
					},
				};
			},
		},
	);
	expect(await result).toEqual([
		{
			id: "container:abcdef012345",
			name: "jellyfin",
			kind: "container",
			status: "healthy",
			detail: "Up 2 days (healthy)",
			labels: {
				image: "jellyfin/jellyfin",
				state: "running",
				health: "healthy",
				ports: "8096:8096",
				addresses: "172.18.0.9",
				stack: "media",
				cpu: "80.0",
				memory: "40.0",
				memoryBytes: "800",
			},
		},
		{
			id: "container:0123456789ab",
			name: "backup",
			kind: "container",
			status: "exited",
			detail: "Exited (0) 3 hours ago",
			labels: { image: "restic", state: "exited" },
		},
	]);
	expect(calls).toEqual([
		{ method: "GET", path: "/containers/json?all=1", headers: {} },
		{ method: "GET", path: "/version", headers: {} },
		{
			method: "GET",
			path: "/containers/abcdef0123456789/stats?stream=false&one-shot=true",
			headers: {},
		},
		{
			method: "GET",
			path: "/containers/abcdef0123456789/stats?stream=false&one-shot=true",
			headers: {},
		},
	]);
});

it("refuses malformed Docker inventories and signals a capped inventory", async () => {
	await expect(
		read(
			{ driver: "docker", baseUrl: "http://192.0.2.5:2377" },
			{ "GET /containers/json?all=1": { containers: [] } },
		).result,
	).rejects.toMatchObject({ status: 502 });
	await expect(
		read(
			{ driver: "docker", baseUrl: "http://192.0.2.5:2377" },
			{ "GET /containers/json?all=1": [{ Names: ["/missing-id"] }] },
		).result,
	).rejects.toMatchObject({ status: 502 });

	const containers = Array.from({ length: 201 }, (_, i) => ({
		Id: i.toString(16).padStart(12, "0"),
		Names: [`/container-${i}`],
		State: "exited",
		Status: "Exited",
	}));
	const items = await read(
		{ driver: "docker", baseUrl: "http://192.0.2.5:2377" },
		{ "GET /containers/json?all=1": containers },
	).result;
	expect(items).toHaveLength(200);
	expect(items[0]).toMatchObject({
		id: "docker:truncated",
		status: "Partial",
		labels: { truncated: "true" },
	});
});

it("keeps only genuine published TCP bindings and bounded Docker facts", async () => {
	const tcp = (
		IP: unknown,
		PublicPort: unknown = 80,
		PrivatePort: unknown = 8080,
	) => ({
		IP,
		PublicPort,
		PrivatePort,
		Type: "tcp",
	});
	expect(
		publishedPorts([
			tcp("192.0.2.5", 80, 8080),
			tcp("fe80::1", 443, 8443),
			tcp(undefined, 81),
			tcp("not-an-ip", 82),
			tcp("0:0:0:0:0:0:0:1", 83),
			tcp("::ffff:127.0.0.1", 84),
			tcp("999.1.1.1", 85),
			tcp("0.0.0.0", 70000),
			tcp("0.0.0.0", "86"),
			tcp("0.0.0.0", 87, 0),
		]),
	).toBe("80:8080,443:8443");
	const [item] = await read(
		{ driver: "docker" },
		{
			"GET /containers/json?all=1": [
				{
					Id: "fedcba9876543210",
					Names: ["/sonarr"],
					Image: "bad image; rm -rf",
					State: "sleeping",
					Status: "Up 5 minutes (health: starting)",
				},
			],
		},
	).result;
	expect(item).toMatchObject({
		status: "starting",
		labels: { health: "starting" },
	});
	expect(item.labels).not.toHaveProperty("image");
	expect(item.labels).not.toHaveProperty("state");
});

it("caps readings and refuses missing credentials and other drivers before any request", async () => {
	const many = Array.from({ length: 250 }, (_, i) => ({
		Id: i.toString(16).padStart(12, "0"),
		Names: [`/c${i}`],
		State: "running",
		Status: "Up",
	}));
	const capped = await read(
		{ driver: "docker" },
		{ "GET /containers/json?all=1": many },
	).result;
	expect(capped).toHaveLength(200);
	expect(capped[0]).toMatchObject({ labels: { truncated: "true" } });
	const missing = read({ driver: "tailscale" }, {});
	await expect(missing.result).rejects.toThrow("API token is not configured");
	expect(missing.calls).toHaveLength(0);
	await expect(
		read({ driver: "radarr", token: secret }, {}).result,
	).rejects.toThrow("Unsupported infrastructure driver");
});
it("keeps two long DNS records with the same start apart", async () => {
	const name = `${"a".repeat(60)}.${"b".repeat(60)}.home.example`;
	const { result } = read(
		{ driver: "technitium", token: secret },
		{
			"GET /api/zones/list": {
				status: "ok",
				response: { zones: [{ name: "home.example", type: "Primary" }] },
			},
			"GET /api/zones/records/get?domain=home.example&zone=home.example&listZone=true":
				{
					status: "ok",
					response: {
						records: ["x", "y"].map((end) => ({
							name,
							type: "CNAME",
							rData: { cname: `${"c".repeat(40)}-${end}.home.example` },
						})),
					},
				},
		},
	);
	const ids = (await result).slice(1).map((item) => item.id);
	expect(ids).toHaveLength(2);
	expect(new Set(ids).size).toBe(2);
	for (const id of ids) expect(id.length).toBeLessThanOrEqual(160);
});

const leases = {
	status: "ok",
	response: {
		leases: [
			{
				hardwareAddress: "A4-AE-11-00-00-01",
				address: "192.0.2.21",
				hostName: "tv.home.example",
				leaseObtained: "2026-06-01T08:00:00.1234567Z",
				leaseExpires: "2999-01-01T00:00:00Z",
			},
			// The older lease of the same device: it is not there any more.
			{
				hardwareAddress: "A4-AE-11-00-00-01",
				address: "192.0.2.20",
				leaseObtained: "2026-05-01T08:00:00Z",
			},
			// It ended, so the address can be another's.
			{
				hardwareAddress: "A4-AE-11-00-00-05",
				address: "192.0.2.24",
				leaseObtained: "2026-05-01T08:00:00Z",
				leaseExpires: "2026-05-02T08:00:00Z",
			},
			// Two leases from one moment: nobody knows which one counts.
			...["192.0.2.30", "192.0.2.31"].map((address) => ({
				hardwareAddress: "A4-AE-11-00-00-03",
				address,
				leaseObtained: "2026-06-01T08:00:00Z",
			})),
			// Local time in the server's own format, as older versions write it.
			{
				hardwareAddress: "A4-AE-11-00-00-04",
				address: "192.0.2.23",
				leaseObtained: "08/09/2026 17:52:51",
				leaseExpires: "08/10/2026 17:52:51",
			},
			{ hardwareAddress: "00-00-00-00-00-00", address: "192.0.2.22" },
			{ hardwareAddress: "A4-AE-11-00-00-02", address: "not an address" },
		],
	},
};
const noZones = { status: "ok", response: { zones: [] } };

it("reads the devices with a DHCP lease, and a Technitium without DHCP stays readable", async () => {
	const devices = vi.fn();
	const technitium = (answer: unknown) =>
		read(
			{ driver: "technitium", token: secret },
			{ "GET /api/zones/list": noZones, "GET /api/dhcp/leases/list": answer },
			devices,
		).result;
	expect(await technitium(leases)).toEqual([]);
	expect(devices.mock.calls).toEqual([
		[
			[
				{
					mac: "a4:ae:11:00:00:01",
					addresses: [
						{
							ip: "192.0.2.21",
							name: "tv.home.example",
							at: "2026-06-01T08:00:00.123Z",
							leased: true,
						},
					],
				},
				{
					mac: "a4:ae:11:00:00:04",
					addresses: [{ ip: "192.0.2.23", leased: true }],
				},
				{ addresses: [{ ip: "192.0.2.22", leased: true }] },
			],
		],
	]);
	devices.mockClear();
	expect(await technitium({ status: "error" })).toEqual([]);
	expect(await technitium(new Error("403"))).toEqual([]);
	expect(devices).not.toHaveBeenCalled();
});

it("reads the devices Pi-hole knows, last seen first, and keeps DNS records when it refuses", async () => {
	const devices = vi.fn();
	const pihole = (answer: unknown) =>
		read(
			{ driver: "pihole", token: secret },
			{
				"POST /api/auth": { session: { valid: true, sid: "sid-3" } },
				"GET /api/config/dns/hosts": {
					config: { dns: { hosts: ["192.0.2.10 nas"] } },
				},
				"GET /api/config/dns/cnameRecords": {
					config: { dns: { cnameRecords: [] } },
				},
				"GET /api/network/devices?max_devices=256&max_addresses=8": answer,
				"DELETE /api/auth": null,
			},
			devices,
		);
	const known = pihole({
		devices: [
			{
				hwaddr: "ip-192.0.2.31",
				macVendor: null,
				lastQuery: 0,
				ips: [{ ip: "192.0.2.31", name: null, lastSeen: 1_700_000_000 }],
			},
			{
				hwaddr: "00:11:22:33:44:55",
				macVendor: "Example Audio",
				lastQuery: 1_800_000_000,
				ips: [
					// An address it had before: never taken for the one it has.
					{ ip: "192.0.2.29", name: null, lastSeen: 1_600_000_000 },
					{ ip: "192.0.2.30", name: null, lastSeen: 1_700_000_000 },
					{ ip: "2001:db8::30", name: "speaker", lastSeen: 1_800_000_000 },
					{ ip: "192.0.2.28", name: "unknown-age", lastSeen: 0 },
				],
			},
			{
				hwaddr: "00:00:00:00:00:00",
				ips: [{ ip: "127.0.0.1", name: "pi.hole" }],
			},
		],
	});
	expect(await known.result).toMatchObject([{ id: "host:nas" }]);
	expect(devices.mock.calls).toEqual([
		[
			[
				{
					mac: "00:11:22:33:44:55",
					// Each address with its own time and name.
					addresses: [
						{
							ip: "2001:db8::30",
							name: "speaker",
							at: "2027-01-15T08:00:00.000Z",
						},
						{ ip: "192.0.2.30", at: "2023-11-14T22:13:20.000Z" },
						{ ip: "192.0.2.29", at: "2020-09-13T12:26:40.000Z" },
					],
					maker: "Example Audio",
				},
				{
					addresses: [{ ip: "192.0.2.31", at: "2023-11-14T22:13:20.000Z" }],
				},
			],
		],
	]);
	expect(known.calls.at(-1)?.method).toBe("DELETE");
	devices.mockClear();
	const refused = pihole(new Error("403"));
	expect(await refused.result).toMatchObject([{ id: "host:nas" }]);
	expect(devices).not.toHaveBeenCalled();
	expect(refused.calls.at(-1)?.method).toBe("DELETE");
});

it("checks AdGuard Home status first and stops after one rejected credential", async () => {
	const refused = read(
		{ driver: "adguard", identity: "admin", token: secret },
		{
			"GET /control/status": new ProviderError(
				502,
				"Provider returned HTTP 401",
			),
		},
	);
	await expect(refused.result).rejects.toThrow(
		/After five wrong tries it blocks sign-in/,
	);
	expect(refused.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
		"GET /control/status",
	]);
});

it("reads AdGuard Home status, rewrites and DHCP leases with Basic Auth and GET only", async () => {
	const devices = vi.fn();
	const { calls, result } = read(
		{ driver: "adguard", identity: "admin", token: secret },
		{
			"GET /control/status": {
				version: "v0.107.68",
				running: true,
				protection_enabled: true,
			},
			"GET /control/filtering/status": { enabled: true },
			"GET /control/rewrite/settings": { enabled: true },
			"GET /control/rewrite/list": [
				{ domain: "public.example", answer: "198.51.100.10", enabled: true },
				{ domain: "nas.home.example", answer: "192.168.1.10", enabled: true },
				{
					domain: "media.home.example",
					answer: "nas.home.example",
					enabled: true,
				},
				{ domain: "six.home.example", answer: "fd00::10", enabled: true },
				{ domain: "off.home.example", answer: "192.168.1.99", enabled: false },
				{ domain: "blocked.example", answer: "A", enabled: true },
				{ domain: "blocked-v6.example", answer: "AAAA", enabled: true },
				{ domain: "a", answer: "A", enabled: true },
				{ domain: "aaaa", answer: "AAAA", enabled: true },
				{
					domain: "pass.home.example",
					answer: "PASS.HOME.EXAMPLE",
					enabled: true,
				},
			],
			"GET /control/dhcp/status": {
				enabled: true,
				static_leases: [
					{
						mac: "AA:BB:CC:DD:EE:01",
						ip: "192.168.1.10",
						hostname: "nas.home.example",
					},
				],
				leases: [
					{
						mac: "AA:BB:CC:DD:EE:02",
						ip: "192.168.1.25",
						hostname: "tv",
						expires: "2999-01-01T00:00:00Z",
					},
					{
						mac: "AA:BB:CC:DD:EE:03",
						ip: "192.168.1.26",
						hostname: "expired",
						expires: "2020-01-01T00:00:00Z",
					},
				],
			},
		},
		devices,
	);
	expect(await result).toEqual([
		{
			id: "adguard:status",
			name: "DNS protection",
			kind: "service",
			status: "Active",
			detail: "v0.107.68 · 4 rewrites",
		},
		{
			id: "rewrite:blocked.example:A",
			name: "blocked.example",
			kind: "dns",
			status: "exception",
			detail: "Preserve upstream A records",
			labels: { type: "A", exception: "true" },
		},
		{
			id: "rewrite:blocked-v6.example:AAAA",
			name: "blocked-v6.example",
			kind: "dns",
			status: "exception",
			detail: "Preserve upstream AAAA records",
			labels: { type: "AAAA", exception: "true" },
		},
		{
			id: "rewrite:a:A",
			name: "a",
			kind: "dns",
			status: "exception",
			detail: "Preserve upstream A records",
			labels: { type: "A", exception: "true" },
		},
		{
			id: "rewrite:aaaa:AAAA",
			name: "aaaa",
			kind: "dns",
			status: "exception",
			detail: "Preserve upstream AAAA records",
			labels: { type: "AAAA", exception: "true" },
		},
		{
			id: "rewrite:pass.home.example:CNAME-exception",
			name: "pass.home.example",
			kind: "dns",
			status: "exception",
			detail: "Pass CNAME requests through to upstream",
			labels: { type: "CNAME", exception: "true" },
		},
		{
			id: "rewrite:nas.home.example:192.168.1.10",
			name: "nas.home.example",
			kind: "dns",
			status: "local",
			detail: "192.168.1.10",
			labels: { type: "A" },
		},
		{
			id: "rewrite:public.example:198.51.100.10",
			name: "public.example",
			kind: "dns",
			status: "local",
			detail: "198.51.100.10",
			labels: { type: "A" },
		},
		{
			id: "rewrite:media.home.example:nas.home.example",
			name: "media.home.example",
			kind: "dns",
			status: "local",
			detail: "CNAME nas.home.example",
			labels: { type: "CNAME" },
		},
		{
			id: "rewrite:six.home.example:fd00::10",
			name: "six.home.example",
			kind: "dns",
			status: "local",
			detail: "AAAA fd00::10",
			labels: { type: "AAAA" },
		},
	]);
	const expectedBasic = `Basic ${Buffer.from(`admin:${secret}`).toString("base64")}`;
	expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
		"GET /control/status",
		"GET /control/filtering/status",
		"GET /control/rewrite/list",
		"GET /control/rewrite/settings",
		"GET /control/dhcp/status",
	]);
	for (const call of calls)
		expect(call.headers.authorization).toBe(expectedBasic);
	expect(devices.mock.calls).toEqual([
		[
			[
				{
					mac: "aa:bb:cc:dd:ee:01",
					addresses: [
						{ ip: "192.168.1.10", name: "nas.home.example", leased: true },
					],
				},
				{
					mac: "aa:bb:cc:dd:ee:02",
					addresses: [{ ip: "192.168.1.25", name: "tv", leased: true }],
				},
			],
		],
	]);

	// Global rewrite switch disabled emits no active rewrites and records rewrites off.
	const globalOff = await read(
		{ driver: "adguard", identity: "admin", token: secret },
		{
			"GET /control/status": {
				version: "v0.107.68",
				running: true,
				protection_enabled: true,
			},
			"GET /control/filtering/status": { enabled: true },
			"GET /control/rewrite/settings": { enabled: false },
			"GET /control/rewrite/list": [
				{ domain: "nas.home.example", answer: "192.168.1.10", enabled: true },
			],
			"GET /control/dhcp/status": { enabled: false },
		},
	).result;
	expect(globalOff).toEqual([
		{
			id: "adguard:status",
			name: "DNS protection",
			kind: "service",
			status: "Active",
			detail: "v0.107.68 · rewrites off",
			labels: { rewrites: "disabled" },
		},
	]);

	// Older AdGuard Home releases without /control/rewrite/settings (404) still read active rewrites.
	const olderAgh = await read(
		{ driver: "adguard", identity: "admin", token: secret },
		{
			"GET /control/status": {
				version: "v0.107.52",
				running: true,
				protection_enabled: true,
			},
			"GET /control/filtering/status": { enabled: true },
			"GET /control/rewrite/settings": new ProviderError(
				502,
				"Provider returned HTTP 404",
			),
			"GET /control/rewrite/list": [
				{ domain: "nas.home.example", answer: "192.168.1.10" },
			],
			"GET /control/dhcp/status": { enabled: false },
		},
	).result;
	expect(olderAgh).toMatchObject([
		{ id: "adguard:status", detail: "v0.107.52 · 1 rewrite" },
		{ id: "rewrite:nas.home.example:192.168.1.10", detail: "192.168.1.10" },
	]);
});

it("exposes AdGuard rewrites while protection is paused but not while filtering is disabled", async () => {
	const readState = (protectionEnabled: boolean, filteringEnabled: boolean) =>
		read(
			{ driver: "adguard", identity: "admin", token: secret },
			{
				"GET /control/status": {
					version: "v1.0.3",
					running: true,
					protection_enabled: protectionEnabled,
				},
				"GET /control/filtering/status": { enabled: filteringEnabled },
				"GET /control/rewrite/settings": { enabled: true },
				"GET /control/rewrite/list": [
					{
						domain: "nas.home.example",
						answer: "192.168.1.10",
						enabled: true,
					},
				],
				"GET /control/dhcp/status": { enabled: false },
			},
		).result;

	expect(await readState(false, true)).toMatchObject([
		{
			id: "adguard:status",
			status: "Paused",
			detail: "v1.0.3 · 1 rewrite",
		},
		{ id: "rewrite:nas.home.example:192.168.1.10", detail: "192.168.1.10" },
	]);
	expect(await readState(true, false)).toEqual([
		{
			id: "adguard:status",
			name: "DNS protection",
			kind: "service",
			status: "Active",
			detail: "v1.0.3 · filtering off",
			labels: { rewrites: "disabled" },
		},
	]);
});

it("reads Traefik HTTP routers and service upstreams keyless or with Basic Auth", async () => {
	const routes = {
		"GET /api/http/routers?per_page=201": [
			{
				name: "api@internal",
				provider: "internal",
				status: "enabled",
				rule: "PathPrefix(`/api`)",
				service: "api@internal",
			},
			{
				name: "media@docker",
				provider: "docker",
				status: "enabled",
				entryPoints: ["websecure"],
				service: "media-svc",
				rule: "Host(`media.home.example`) && PathPrefix(`/`)",
				tls: { certResolver: "le" },
			},
			{
				name: "multi@file",
				provider: "file",
				status: "warning",
				entryPoints: ["web"],
				service: "pool@file",
				rule: "Host(`a.home.example`, `b.home.example`) || HostRegexp(`.+`)",
				error: ["middleware missing"],
			},
			{
				name: "negated@file",
				provider: "file",
				status: "enabled",
				entryPoints: ["websecure"],
				service: "media-svc@docker",
				rule: "Host(`ok.home.example`) && !Host(`excluded.home.example`) && !(Host(`grouped.home.example`))",
				tls: {},
			},
			{
				name: "old@file",
				provider: "file",
				status: "disabled",
				entryPoints: ["web"],
				service: "old-svc@file",
				rule: "Host(`old.home.example`)",
			},
		],
		"GET /api/http/services?per_page=201": [
			{
				name: "media-svc@docker",
				loadBalancer: { servers: [{ url: "http://192.168.1.20:8096" }] },
			},
			{
				name: "pool@file",
				loadBalancer: {
					servers: [
						{ url: "https://192.168.1.21:8443" },
						{ url: "https://192.168.1.22:8443" },
					],
				},
			},
		],
	};
	const keyless = read({ driver: "traefik" }, routes);
	const items = await keyless.result;
	expect(items).toEqual([
		{
			id: "route:media@docker",
			name: "media.home.example",
			kind: "route",
			status: "online",
			detail: "http://192.168.1.20:8096",
			labels: {
				tls: "on",
				upstream: "http://192.168.1.20:8096",
				provider: "docker",
				entryPoints: "websecure",
				unread: "names",
			},
		},
		{
			id: "route:multi@file",
			name: "a.home.example, b.home.example",
			kind: "route",
			status: "error",
			detail: "https://192.168.1.21:8443",
			labels: {
				tls: "off",
				upstream: "https://192.168.1.21:8443",
				provider: "file",
				entryPoints: "web",
				unread: "names",
			},
		},
		{
			id: "route:negated@file",
			name: "ok.home.example",
			kind: "route",
			status: "online",
			detail: "http://192.168.1.20:8096",
			labels: {
				tls: "on",
				upstream: "http://192.168.1.20:8096",
				provider: "file",
				entryPoints: "websecure",
				unread: "names",
			},
		},
		{
			id: "route:old@file",
			name: "old.home.example",
			kind: "route",
			status: "disabled",
			detail: "web",
			labels: {
				tls: "off",
				provider: "file",
				entryPoints: "web",
			},
		},
	]);
	// Negated hosts are never claimed as positive names, and unread:"names" prevents claiming complete reachability.
	expect(JSON.stringify(items)).not.toContain("excluded.home.example");
	expect(JSON.stringify(items)).not.toContain("grouped.home.example");
	expect(
		whereItLeads("https://media.home.example", { address: "192.168.1.10" }, [
			{
				id: "traefik-1",
				driver: "traefik",
				baseUrl: "http://192.168.1.10:8080",
				reading: {
					ok: true,
					checkedAt: "2030-01-01T00:00:00Z",
					detail: "",
					items,
				},
			},
		]),
	).toEqual({ ips: ["192.168.1.20"], devices: null, partly: true });
	for (const call of keyless.calls)
		expect(call.headers.authorization).toBeUndefined();

	const withAuth = read(
		{ driver: "traefik", identity: "ops", token: secret },
		routes,
	);
	expect(await withAuth.result).toHaveLength(4);
	const expectedBasic = `Basic ${Buffer.from(`ops:${secret}`).toString("base64")}`;
	for (const call of withAuth.calls)
		expect(call.headers.authorization).toBe(expectedBasic);

	// Traefik X-Next-Page header and >200 over-limit responses both flag truncation and never claim complete reachability.
	const pagedItems = await readInfra(
		{ baseUrl: "http://192.168.1.10:8080", driver: "traefik" },
		createProviderRequest("http://192.168.1.10:8080", {
			allowedMethods: allowedMethodsForDriver("traefik"),
			fetchImpl: async (input) => {
				const url = String(input);
				if (url.includes("/api/http/routers")) {
					return Response.json(
						[
							{
								name: "media@docker",
								provider: "docker",
								status: "enabled",
								entryPoints: ["websecure"],
								service: "media-svc@docker",
								rule: "Host(`media.home.example`)",
								tls: {},
							},
						],
						{ headers: { "X-Next-Page": "2" } },
					);
				}
				return Response.json(
					[
						{
							name: "media-svc@docker",
							loadBalancer: {
								servers: [{ url: "http://192.168.1.20:8096" }],
							},
						},
					],
					{ headers: { "X-Next-Page": "1" } },
				);
			},
		}),
	);
	expect(pagedItems).toMatchObject([
		{ id: "route:media@docker", labels: { truncated: "true" } },
	]);
	expect(
		whereItLeads("https://media.home.example", { address: "192.168.1.10" }, [
			{
				id: "traefik-paged",
				driver: "traefik",
				baseUrl: "http://192.168.1.10:8080",
				reading: {
					ok: true,
					checkedAt: "2030-01-01T00:00:00Z",
					detail: "",
					items: pagedItems,
				},
			},
		]),
	).toEqual({ ips: ["192.168.1.20"], devices: null, partly: true });

	// Over-limit (>200) without X-Next-Page and all-internal page 1 both report truncation.
	const overLimit = await read(
		{ driver: "traefik" },
		{
			"GET /api/http/routers?per_page=201": Array.from(
				{ length: 201 },
				(_, i) => ({
					name: `internal-${i}@internal`,
					provider: "internal",
					status: "enabled",
					rule: "PathPrefix(`/api`)",
					service: "api@internal",
				}),
			),
			"GET /api/http/services?per_page=201": [],
		},
	).result;
	expect(overLimit).toEqual([
		{
			id: "traefik:truncated",
			name: "Traefik routes",
			kind: "service",
			status: "Partial",
			detail:
				"More than 200 Traefik routers or services reported; list is incomplete",
			labels: { truncated: "true" },
		},
	]);
});

it("reads Beszel monitored systems with a read-only user token", async () => {
	const { calls, result } = read(
		{ driver: "beszel", identity: "readonly@home.example", token: secret },
		{
			"POST /api/collections/users/auth-with-password": {
				token: "pb-jwt-token",
				record: { id: "u1", role: "readonly" },
			},
			"GET /api/collections/systems/records?perPage=200&fields=id,name,host,port,status,info":
				{
					page: 1,
					perPage: 200,
					totalItems: 3,
					totalPages: 1,
					items: [
						{
							id: "sys1",
							name: "nas",
							host: "192.168.1.10",
							port: "45876",
							status: "up",
							// In Beszel system.Info, `t` is CPU thread count (`Threads`) and `dt` is DashboardTemp.
							info: {
								c: 8,
								t: 16,
								cpu: 14.4,
								mp: 42.2,
								dp: 61.1,
								dt: 41.4,
								v: "0.21.2",
							},
						},
						{
							id: "sys2",
							name: "compute",
							host: "192.168.1.12",
							status: "up",
							// `t: 32` is 32 threads, NOT 32°C; `dt: 0` means no temperature sensor reported.
							info: {
								c: 16,
								t: 32,
								cpu: 5.2,
								mp: 20.1,
								dp: 18.0,
								dt: 0,
								v: "0.10.2",
							},
						},
						{
							id: "sys3",
							name: "backup",
							host: "192.168.1.11",
							status: "down",
							info: {},
						},
					],
				},
			[`GET /api/collections/system_stats/records?${beszelNetworkQuery}`]: {
				items: [
					{
						system: "sys1",
						type: "1m",
						created: "2026-01-10 11:59:00.000Z",
						stats: { b: [1_000_000, 2_000_000] },
					},
					{
						system: "sys1",
						type: "1m",
						created: "2026-01-10 11:58:00.000Z",
						stats: { b: [1_000, 2_000] },
					},
					{
						system: "sys1",
						type: "10m",
						created: "2026-01-10 12:00:00.000Z",
						stats: { b: [9_000_000, 9_000_000] },
					},
					{
						system: "sys2",
						type: "1m",
						created: "2026-01-10 11:59:30.000Z",
						stats: { ns: 0.5, nr: 2 },
					},
					{
						system: "sys3",
						type: "1m",
						created: "2026-01-10 11:59:00.000Z",
						stats: {},
					},
					{
						system: "sys3",
						type: "1m",
						created: "2026-01-10 11:58:00.000Z",
						stats: { b: [5_000_000, 5_000_000] },
					},
				],
			},
		},
	);
	expect(await result).toEqual([
		{
			id: "system:sys1",
			name: "nas",
			kind: "device",
			status: "online",
			detail: "192.168.1.10 · CPU 14% · Mem 42% · Disk 61% · 41°C",
			labels: {
				host: "192.168.1.10",
				cpu: "14%",
				memory: "42%",
				disk: "61%",
				temperature: "41°C",
				agent: "0.21.2",
				networkUploadBytesPerSecond: "1000000",
				networkDownloadBytesPerSecond: "2000000",
				networkAt: "2026-01-10T11:59:00.000Z",
				...beszelHistoryLabels("2026-01-10T11:59:00.000Z", [
					[59, 1_000_000, 2_000_000],
					[58, 1_000, 2_000],
				]),
			},
		},
		{
			id: "system:sys2",
			name: "compute",
			kind: "device",
			status: "online",
			detail: "192.168.1.12 · CPU 5% · Mem 20% · Disk 18%",
			labels: {
				host: "192.168.1.12",
				cpu: "5%",
				memory: "20%",
				disk: "18%",
				agent: "0.10.2",
				networkUploadBytesPerSecond: "524288",
				networkDownloadBytesPerSecond: "2097152",
				networkAt: "2026-01-10T11:59:30.000Z",
				...beszelHistoryLabels("2026-01-10T11:59:00.000Z", [
					[59, 524_288, 2_097_152],
				]),
			},
		},
		{
			id: "system:sys3",
			name: "backup",
			kind: "device",
			status: "offline",
			detail: "192.168.1.11",
			labels: {
				host: "192.168.1.11",
				...beszelHistoryLabels("2026-01-10T11:59:00.000Z", [
					[58, 5_000_000, 5_000_000],
					[59, 5_000_000, 5_000_000],
				]),
			},
		},
	]);
	expect(calls[0]).toMatchObject({
		method: "POST",
		path: "/api/collections/users/auth-with-password",
		body: { identity: "readonly@home.example", password: secret },
	});
	expect(calls[1]).toMatchObject({
		method: "GET",
		path: "/api/collections/systems/records?perPage=200&fields=id,name,host,port,status,info",
		headers: { authorization: "Bearer pb-jwt-token" },
	});
	expect(calls).toHaveLength(3);
	expect(calls[2]).toMatchObject({
		method: "GET",
		path: `/api/collections/system_stats/records?${beszelNetworkQuery}`,
		headers: { authorization: "Bearer pb-jwt-token" },
	});
	expect(JSON.stringify(await result)).not.toContain(secret);
	expect(JSON.stringify(await result)).not.toContain("pb-jwt-token");
});

it("stores a full Beszel hour in bounded labels with one request below the answer limit", async () => {
	const records = Array.from({ length: 60 }, (_, index) => ({
		system: "sys1",
		type: "1m",
		created: new Date(
			Date.parse("2026-01-10T12:00:00Z") - index * 60_000,
		).toISOString(),
		stats: { b: [index + 1, (index + 1) * 2] },
	}));
	const routes = {
		"POST /api/collections/users/auth-with-password": {
			token: "pb-jwt-token",
		},
		"GET /api/collections/systems/records?perPage=200&fields=id,name,host,port,status,info":
			{
				items: [{ id: "sys1", name: "nas", host: "192.0.2.10", status: "up" }],
			},
		[`GET /api/collections/system_stats/records?${beszelNetworkQuery}`]: {
			items: records,
		},
	};
	const { calls, result } = read(
		{ driver: "beszel", identity: "readonly@home.example", token: secret },
		routes,
	);
	const [system] = await result;
	expect(system.labels).toMatchObject({
		networkHistoryAt: "2026-01-10T12:00:00.000Z",
		networkUploadBytesPerSecond: "1",
		networkDownloadBytesPerSecond: "2",
	});
	expect(system.labels?.networkUploadHistory).toHaveLength(120);
	expect(system.labels?.networkDownloadHistory).toHaveLength(120);
	expect(system.labels?.networkUploadHistory).not.toContain("ff");
	expect(system.labels?.networkDownloadHistory).not.toContain("ff");
	for (const value of Object.values(system.labels ?? {}))
		expect(value.length).toBeLessThanOrEqual(120);
	const statsCalls = calls.filter((call) => call.path.includes("system_stats"));
	expect(statsCalls).toHaveLength(1);
	const query = new URLSearchParams(statsCalls[0].path.split("?")[1]);
	expect(Number(query.get("perPage"))).toBeLessThanOrEqual(500);

	const missing = read(
		{ driver: "beszel", identity: "readonly@home.example", token: secret },
		{
			...routes,
			[`GET /api/collections/system_stats/records?${beszelNetworkQuery}`]: {
				items: [],
			},
		},
	);
	const [withoutRecords] = await missing.result;
	expect(withoutRecords.labels).toEqual({ host: "192.0.2.10" });
});

it("covers the hour of many computers, holds a record until the next and keeps real gaps", async () => {
	const end = Date.parse("2026-01-10T12:00:30Z");
	const systems = ["a", "b", "c", "d", "e", "off"];
	const every = (system: string, seconds: number, skip: number[] = []) =>
		Array.from({ length: 61 }, (_, index) => ({
			system,
			type: "1m",
			created: new Date(end - index * seconds * 1000).toISOString(),
			stats: { b: [1000, 1000] },
		})).filter((_, index) => !skip.includes(index));
	const query = new URLSearchParams(beszelNetworkQuery);
	query.set("perPage", "366");
	const { result } = read(
		{ driver: "beszel", identity: "readonly@home.example", token: secret },
		{
			"POST /api/collections/users/auth-with-password": {
				token: "pb-jwt-token",
			},
			"GET /api/collections/systems/records?perPage=200&fields=id,name,host,port,status,info":
				{ items: systems.map((id) => ({ id, name: id, status: "up" })) },
			[`GET /api/collections/system_stats/records?${query}`]: {
				items: [
					// Drifts over the minute's edge.
					...every("a", 61),
					// Silent for three records.
					...every("b", 60, [10, 11, 12]),
					...["c", "d"].flatMap((id) => every(id, 60)),
					// Has not reported in the newest minute yet.
					...every("e", 60, [0]),
					// Off for longer than the hour.
					...every("off", 60).map((entry) => ({
						...entry,
						created: new Date(
							Date.parse(entry.created) - 70 * 60_000,
						).toISOString(),
					})),
				].sort((one, two) => two.created.localeCompare(one.created)),
			},
		},
	);
	const answer = await result;
	expect(answer.at(-1)?.labels?.networkUploadHistory).toBeUndefined();
	const gaps = answer
		.slice(0, 5)
		.map(({ labels }) =>
			(labels?.networkUploadHistory?.match(/../g) ?? []).flatMap(
				(code, index) => (code === "ff" ? [index] : []),
			),
		);
	expect(gaps).toEqual([[], [47, 48, 49], [], [], []]);
});

it("accepts an empty Beszel inventory when PocketBase reports zero pages", async () => {
	const { calls, result } = read(
		{ driver: "beszel", identity: "readonly@home.example", token: secret },
		{
			"POST /api/collections/users/auth-with-password": {
				token: "pb-jwt-token",
			},
			"GET /api/collections/systems/records?perPage=200&fields=id,name,host,port,status,info":
				{
					page: 1,
					perPage: 200,
					totalItems: 0,
					totalPages: 0,
					items: [],
				},
		},
	);
	expect(await result).toEqual([]);
	expect(calls).toHaveLength(2);
});

it("marks capped Beszel systems as incomplete when PocketBase reports more pages", async () => {
	const systems = Array.from({ length: 200 }, (_, index) => ({
		id: `sys${index + 1}`,
		name: `system-${index + 1}`,
		host: `192.0.2.${(index % 254) + 1}`,
		status: "up",
		info: {},
	}));
	const { result } = read(
		{ driver: "beszel", identity: "readonly@home.example", token: secret },
		{
			"POST /api/collections/users/auth-with-password": {
				token: "pb-jwt-token",
			},
			"GET /api/collections/systems/records?perPage=200&fields=id,name,host,port,status,info":
				{
					page: 1,
					perPage: 200,
					totalItems: 201,
					totalPages: 2,
					items: systems,
				},
		},
	);
	const reading = await result;
	expect(reading).toHaveLength(200);
	expect(reading[0]).toMatchObject({
		id: "beszel:status",
		kind: "service",
		status: "Partial",
		labels: { truncated: "true" },
	});
	expect(reading.at(-1)?.id).toBe("system:sys199");
});

it("refuses auth failures, redirects, oversized answers and malformed payloads for AdGuard Home, Traefik and Beszel", async () => {
	const answer = (
		config: Pick<ProviderConfig, "driver" | "identity" | "token">,
		response: (url: string) => Response,
	) =>
		readInfra(
			{ baseUrl: "http://192.168.1.20:8080", ...config },
			createProviderRequest("http://192.168.1.20:8080", {
				allowedMethods: allowedMethodsForDriver(config.driver),
				fetchImpl: async (input) => response(String(input)),
			}),
		).then(
			() => "read",
			(error: Error) => error.message,
		);

	const configs = [
		{ driver: "adguard" as const, identity: "admin", token: secret },
		{ driver: "traefik" as const, identity: "ops", token: secret },
		{
			driver: "beszel" as const,
			identity: "readonly@home.example",
			token: secret,
		},
	];

	for (const status of [401, 403]) {
		expect(
			await answer(configs[0], () => new Response(secret, { status })),
		).toMatch(/AdGuard Home refused the username or password/);
		expect(
			await answer(configs[1], () => new Response(secret, { status })),
		).toMatch(/Traefik refused the request.*Basic Auth/);
		expect(
			await answer(configs[2], () => new Response(secret, { status })),
		).toMatch(/Beszel refused the sign-in.*read-only/);
	}
	expect(
		await answer(configs[2], () => new Response(secret, { status: 400 })),
	).toMatch(/Beszel refused the sign-in.*read-only/);
	expect(
		await answer(configs[2], (url) =>
			url.includes("auth-with-password")
				? Response.json({ token: "pb-jwt" })
				: new Response("", { status: 403 }),
		),
	).toMatch(/Beszel refused access to systems/);

	for (const config of configs) {
		const redirected = await answer(
			config,
			() =>
				new Response(null, {
					status: 302,
					headers: { Location: "http://169.254.169.254/latest/meta-data" },
				}),
		);
		expect(redirected).toBe("Provider redirect rejected");

		const oversized = await answer(
			config,
			() => new Response("x".repeat(1024 * 1024 + 64), { status: 200 }),
		);
		expect(oversized).toBe("Provider response too large");

		const wrongPath = await answer(
			config,
			() => new Response("", { status: 404 }),
		);
		expect(wrongPath).toMatch(/address/);
		expect(wrongPath).not.toContain(secret);
	}

	// Oversized response on Beszel's systems GET after successful auth.
	expect(
		await answer(configs[2], (url) =>
			url.includes("auth-with-password")
				? Response.json({ token: "pb-jwt" })
				: new Response("x".repeat(1024 * 1024 + 64), { status: 200 }),
		),
	).toBe("Provider response too large");

	// Missing / partial credentials fail before any network request.
	const missingAdguard = read({ driver: "adguard", identity: "admin" }, {});
	await expect(missingAdguard.result).rejects.toThrow(
		"Password is not configured",
	);
	expect(missingAdguard.calls).toHaveLength(0);

	const partialTraefik = read({ driver: "traefik", identity: "ops" }, {});
	await expect(partialTraefik.result).rejects.toThrow(
		"Password is not configured",
	);
	expect(partialTraefik.calls).toHaveLength(0);

	const missingBeszel = read({ driver: "beszel", token: secret }, {});
	await expect(missingBeszel.result).rejects.toThrow("Email is not configured");
	expect(missingBeszel.calls).toHaveLength(0);

	// Malformed JSON payloads are rejected explicitly.
	await expect(
		read(
			{ driver: "adguard", identity: "admin", token: secret },
			{ "GET /control/status": { unexpected: true } },
		).result,
	).rejects.toThrow("Invalid AdGuard Home response");
	await expect(
		read(
			{ driver: "traefik" },
			{
				"GET /api/http/routers?per_page=201": { notAnArray: true },
				"GET /api/http/services?per_page=201": [],
			},
		).result,
	).rejects.toThrow("Invalid Traefik response");
	await expect(
		read(
			{ driver: "beszel", identity: "readonly@home.example", token: secret },
			{
				"POST /api/collections/users/auth-with-password": { token: "jwt" },
				"GET /api/collections/systems/records?perPage=200&fields=id,name,host,port,status,info":
					{ items: "bad" },
			},
		).result,
	).rejects.toThrow("Invalid Beszel response");
});

it("marks every Traefik rule except Host-only disjunctions as incomplete", async () => {
	const router = (name: string, rule: string) => ({
		name: `${name}@docker`,
		provider: "docker",
		status: "enabled",
		rule,
		service: "unused",
	});
	const items = await read(
		{ driver: "traefik" },
		{
			"GET /api/http/routers?per_page=201": [
				router(
					"complete",
					'Host(`a.home.example`) || Host(`b.home.example`, "c.home.example")',
				),
				router("path", "Host(`a.home.example`) && PathPrefix(`/`)"),
				router("grouped", "(Host(`a.home.example`) || Host(`b.home.example`))"),
			],
			"GET /api/http/services?per_page=201": [],
		},
	).result;
	expect(items.map((item) => item.labels?.unread)).toEqual([
		undefined,
		"names",
		"names",
	]);
	expect(items[0]?.name).toBe("a.home.example, b.home.example, c.home.example");
});

const arpPath = "GET /api/diagnostics/interface/get_arp";
const arpEntry = {
	mac: "02:00:5e:00:00:01",
	ip: "192.168.1.20",
	intf: "igc1",
	expired: false,
	expires: 900,
	permanent: false,
	type: "ethernet",
	manufacturer: "Example Maker",
	hostname: "",
	intf_description: "LAN",
};

it("reads the devices OPNsense hears, with one key that may only read them", async () => {
	const devices = vi.fn();
	const config = {
		driver: "opnsense" as const,
		identity: "key",
		token: secret,
	};
	const { calls, result } = read(
		config,
		{
			[arpPath]: [arpEntry],
			[`${arpPath}?resolve=yes`]: [
				{ ...arpEntry, hostname: "tv.home.arpa" },
				{ ...arpEntry, ip: "192.168.1.21", expired: true },
				{ ...arpEntry, ip: "192.168.1.1", permanent: true },
				{ ...arpEntry, ip: "203.0.113.1", intf_description: "WAN" },
			],
		},
		devices,
	);
	expect(await result).toEqual([
		{
			id: "opnsense:status",
			name: "OPNsense",
			kind: "service",
			status: "Ready",
		},
	]);
	expect(devices.mock.calls).toEqual([
		[
			[
				{
					mac: "02:00:5e:00:00:01",
					addresses: [
						{
							ip: "192.168.1.20",
							name: "tv.home.arpa",
							at: expect.any(String),
						},
					],
					maker: "Example Maker",
				},
			],
		],
	]);
	expect(new Set(calls.map(({ method }) => method))).toEqual(new Set(["GET"]));
	expect(calls[0].headers.authorization).toBe(
		`Basic ${Buffer.from(`key:${secret}`).toString("base64")}`,
	);
	expect(allowedMethodsForDriver("opnsense")).toEqual(["GET"]);

	// Names are extra: when looking them up fails, the devices are still known.
	devices.mockClear();
	await read(
		config,
		{
			[arpPath]: [arpEntry],
			[`${arpPath}?resolve=yes`]: new ProviderError(504, "Provider timed out"),
		},
		devices,
	).result;
	expect(devices.mock.calls[0][0]).toMatchObject([
		{ addresses: [{ ip: "192.168.1.20" }] },
	]);

	for (const [status, says] of [
		[401, /refused the API key or secret/],
		[403, /Diagnostics: ARP Table/],
	] as const) {
		const refused = read(config, {
			[arpPath]: new ProviderError(502, `Provider returned HTTP ${status}`),
		});
		await expect(refused.result).rejects.toThrow(says);
		expect(refused.calls).toHaveLength(1);
	}
	await expect(read(config, { [arpPath]: {} }).result).rejects.toThrow(
		"Invalid OPNsense response",
	);
});

const unifiPath = (path: string, base = "/proxy/network/integration") =>
	`GET ${base}/v1/sites${path}limit=200`;

it("reads the devices UniFi lists, page by page, and nobody who is there through a VPN", async () => {
	const devices = vi.fn();
	const client = (n: number, more = {}) => ({
		type: "WIRELESS",
		id: `client-${n}`,
		name: `Device ${n}`,
		macAddress: `02:00:5E:00:01:${n.toString(16).padStart(2, "0")}`,
		ipAddress: `192.168.${1 + (n >> 7)}.${(n & 127) + 1}`,
		...more,
	});
	const first = Array.from({ length: 200 }, (_, n) => client(n + 1));
	const { calls, result } = read(
		{ driver: "unifi", token: secret },
		{
			[unifiPath("?offset=0&")]: {
				totalCount: 2,
				data: [
					{ id: "site-1", name: "Home" },
					{ id: "../users", name: "Not an id" },
				],
			},
			[unifiPath("/site-1/devices?offset=0&")]: {
				totalCount: 2,
				data: [
					{
						name: "Hall access point",
						macAddress: "02:00:5e:00:02:01",
						ipAddress: "192.168.1.3",
						state: "ONLINE",
					},
					{
						name: "Gateway",
						macAddress: "02:00:5e:00:02:03",
						ipAddress: "203.0.113.7",
						state: "ONLINE",
					},
					{
						// Behind another router its internet address is private as well.
						name: "Second gateway",
						macAddress: "02:00:5e:00:02:04",
						ipAddress: "10.0.0.2",
						state: "ONLINE",
					},
					{
						name: "Old switch",
						macAddress: "02:00:5e:00:02:02",
						ipAddress: "192.168.1.4",
						state: "OFFLINE",
					},
				],
			},
			[unifiPath("/site-1/clients?offset=0&")]: {
				totalCount: 203,
				data: first,
			},
			[unifiPath("/site-1/clients?offset=200&")]: {
				totalCount: 203,
				data: [
					client(201),
					client(202, { type: "VPN" }),
					client(203, { macAddress: undefined }),
				],
			},
		},
		devices,
	);
	expect(await result).toEqual([
		{ id: "unifi:site:site-1", name: "Home", kind: "service", status: "Ready" },
	]);
	const [seen] = devices.mock.calls[0];
	expect(seen).toHaveLength(203);
	expect(seen[0]).toEqual({
		mac: "02:00:5e:00:02:01",
		addresses: [
			{ ip: "192.168.1.3", name: "Hall-access-point", at: expect.any(String) },
		],
		maker: "Ubiquiti",
	});
	expect(seen[1]).toEqual({
		mac: "02:00:5e:00:01:01",
		addresses: [
			{ ip: "192.168.1.2", name: "Device-1", at: expect.any(String) },
		],
	});
	expect(seen.at(-1)).not.toHaveProperty("mac");
	expect(JSON.stringify(seen)).not.toMatch(/switch|gateway|192\.168\.2\.75/i);
	for (const call of calls) {
		expect(call.method).toBe("GET");
		expect(call.headers["x-api-key"]).toBe(secret);
	}
	expect(allowedMethodsForDriver("unifi")).toEqual(["GET"]);
});

it("asks a UniFi controller without UniFi OS at its own address, and says why a key does not work", async () => {
	const config = { driver: "unifi" as const, token: secret };
	const missing = new ProviderError(502, "Provider returned HTTP 404");
	const plain = read(config, {
		[unifiPath("?offset=0&")]: missing,
		[unifiPath("?offset=0&", "/integration")]: {
			totalCount: 1,
			data: [{ id: "site-1", name: "" }],
		},
	});
	expect(await plain.result).toMatchObject([{ name: "UniFi site" }]);
	const neither = read(config, {
		[unifiPath("?offset=0&")]: missing,
		[unifiPath("?offset=0&", "/integration")]: missing,
	});
	await expect(neither.result).rejects.toThrow(/update UniFi Network/);
	const refused = read(config, {
		[unifiPath("?offset=0&")]: new ProviderError(
			502,
			"Provider returned HTTP 401",
		),
	});
	await expect(refused.result).rejects.toThrow("UniFi refused the API key");
	expect(refused.calls).toHaveLength(1);
});

it("fails the UniFi check when its device list is refused, instead of calling it ready", async () => {
	const devices = vi.fn();
	const { result } = read(
		{ driver: "unifi", token: secret },
		{
			[unifiPath("?offset=0&")]: {
				totalCount: 1,
				data: [{ id: "site-1", name: "Home" }],
			},
			[unifiPath("/site-1/devices?offset=0&")]: new ProviderError(
				502,
				"Provider returned HTTP 403",
			),
		},
		devices,
	);
	await expect(result).rejects.toThrow("UniFi refused the API key");
	expect(devices).not.toHaveBeenCalled();
});

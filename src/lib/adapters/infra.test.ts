import { afterEach, expect, it, vi } from "vitest";
import { publishedPorts, readInfra } from "./infra.server";
import type { ProviderConfig } from "./provider-fetch.server";

const secret = "synthetic-secret-value";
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
) => {
	const provider = fake(routes);
	return {
		calls: provider.calls,
		result: readInfra(
			{ baseUrl: "http://192.0.2.1", ...config },
			provider.request,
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
				},
				{
					id: 3,
					domain_names: ["bad.home.example"],
					forward_host: "192.0.2.12",
					forward_port: 80,
					enabled: true,
					certificate_id: 0,
					meta: { nginx_online: false },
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

it("reads Docker container health through the connector with GET only", async () => {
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
					Labels: { "com.example.secret": "do-not-read" },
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
	]);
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
		Id: `id${i}`,
		Names: [`/c${i}`],
		State: "running",
	}));
	expect(
		await read({ driver: "docker" }, { "GET /containers/json?all=1": many })
			.result,
	).toHaveLength(200);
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

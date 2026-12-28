import type { Driver } from "#/lib/adapters/providers";
import { plantedSecret } from "./hostile";
import type {
	SimHandler,
	SimRequest,
	SimResponse,
	SimService,
	SimTruth,
} from "./model";
import type { SimCertificateName } from "./sim-certificates";

// Simulated services for the T177 homelab gate. Each response follows the product's
// published documentation or source, cited in `source`. Where a detail could not be
// confirmed, the source says "unverified" and the fake keeps to what is documented.

const json = (
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
): SimResponse => ({
	status,
	headers: { "content-type": "application/json; charset=utf-8", ...headers },
	body: body as object,
});
const text = (
	body: string,
	status = 200,
	headers: Record<string, string> = {},
): SimResponse => ({
	status,
	headers: { "content-type": "text/plain; charset=utf-8", ...headers },
	body,
});
const page = (
	title: string,
	extra = "",
	status = 200,
	headers: Record<string, string> = {},
): SimResponse => ({
	status,
	headers: { "content-type": "text/html; charset=utf-8", ...headers },
	body: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${extra}</body></html>`,
});
const notFound = (): SimResponse => text("Not Found", 404);

const driver = (name: Driver): SimTruth => ({ kind: "driver", driver: name });
const unsupported = (product: string): SimTruth => ({
	kind: "unsupported",
	product,
});

/** A route table: exact path (no query) to handler. */
function routes(
	table: Record<string, SimHandler>,
	fallback: SimHandler = notFound,
): SimHandler {
	return (request, context) =>
		(table[request.path] ?? fallback)(request, context);
}

function bearer(request: SimRequest): string | undefined {
	const value = request.headers.authorization ?? "";
	return value.startsWith("Bearer ") ? value.slice(7) : undefined;
}

function basic(request: SimRequest): { user: string; pass: string } | null {
	const value = request.headers.authorization ?? "";
	if (!value.startsWith("Basic ")) return null;
	const decoded = Buffer.from(value.slice(6), "base64").toString("utf8");
	const split = decoded.indexOf(":");
	return split < 0
		? null
		: { user: decoded.slice(0, split), pass: decoded.slice(split + 1) };
}

function parseBody(request: SimRequest): Record<string, unknown> {
	try {
		const value = JSON.parse(request.body) as unknown;
		return value && typeof value === "object"
			? (value as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

interface Base {
	id: string;
	port: number;
	tls?: SimCertificateName;
	names?: string[];
	aliases?: string[];
	entity?: string;
}

// ---------------------------------------------------------------------------
// DNS

/** Technitium DNS Server web console and HTTP API (default port 5380). */
export function technitium(
	base: Base & {
		token: string;
		zones: { name: string; internal?: boolean }[];
		records: Record<string, { name: string; type: string; value: string }[]>;
		/** Its DHCP leases, as GET /api/dhcp/leases/list gives them. */
		leases?: { hardwareAddress: string; address: string; hostName: string }[];
	},
): SimService {
	const tokenOf = (request: SimRequest) =>
		bearer(request) ?? request.query.get("token") ?? undefined;
	// The API answers errors with HTTP 200 and a status field.
	const invalid = json({
		server: "dns.home.lan",
		status: "invalid-token",
		errorMessage: "Invalid token or session expired.",
	});
	return {
		...base,
		truth: driver("technitium"),
		source:
			"https://github.com/TechnitiumSoftware/DnsServer/blob/master/APIDOCS.md and DnsServerCore/DnsWebService.cs WebServiceExceptionHandler (HTTP 200 with server, status invalid-token, errorMessage)",
		credential: { token: base.token },
		handler: routes({
			"/": () => page("Technitium DNS Server", '<div id="pageLogin"></div>'),
			"/api/zones/list": (request) =>
				tokenOf(request) !== base.token
					? invalid
					: json({
							response: {
								pageNumber: 1,
								totalPages: 1,
								totalZones: base.zones.length,
								zones: base.zones.map((zone) => ({
									name: zone.name,
									type: "Primary",
									internal: zone.internal ?? false,
									dnssecStatus: "Unsigned",
									soaSerial: 2026122401,
									disabled: false,
									lastModified: "2026-12-24T00:00:00Z",
								})),
							},
							status: "ok",
						}),
			"/api/dhcp/leases/list": (request) =>
				tokenOf(request) !== base.token
					? invalid
					: json({ response: { leases: base.leases ?? [] }, status: "ok" }),
			"/api/zones/records/get": (request) => {
				if (tokenOf(request) !== base.token) return invalid;
				const zone = request.query.get("zone") ?? "";
				const records = base.records[zone];
				if (!records)
					return json({
						status: "error",
						errorMessage: `No such zone was found: ${zone}`,
					});
				return json({
					response: {
						zone: {
							name: zone,
							type: "Primary",
							internal: false,
							disabled: false,
						},
						records: records.map((record) => ({
							disabled: false,
							name: record.name,
							type: record.type,
							ttl: 3600,
							rData:
								record.type === "CNAME"
									? { cname: record.value }
									: { ipAddress: record.value },
						})),
					},
					status: "ok",
				});
			},
		}),
	};
}

/** Pi-hole v6 web interface and REST API (FTL). */
export function pihole(
	base: Base & {
		password: string;
		hosts: string[];
		cnames: string[];
		/** The network table, as GET /api/network/devices lists it. */
		devices?: { hwaddr: string; ip: string; name: string; maker: string }[];
	},
): SimService {
	const sid = `pihole-sim-sid-${base.id}`;
	const took = { took: 0.0003 };
	const unauthorized = json(
		{
			error: { key: "unauthorized", message: "Unauthorized", hint: null },
			...took,
		},
		401,
	);
	const authed = (request: SimRequest) => request.headers["x-ftl-sid"] === sid;
	return {
		...base,
		truth: driver("pihole"),
		source:
			"https://ftl.pi-hole.net/master/docs/ and FTL src/api/auth.c (GET /api/auth 401 without a session), src/webserver/json_macros.h (took on every reply), src/webserver/lua_web.c (302 to /admin/login)",
		credential: { token: base.password },
		handler: routes(
			{
				// FTL redirects a page request without a session to the login page (lua_web.c),
				// titled "Pi-hole <hostname>" (scripts/lua/header.lp).
				"/admin/": (request) =>
					authed(request)
						? page("Pi-hole pihole", '<div class="wrapper"></div>')
						: { status: 302, headers: { location: "/admin/login" } },
				"/admin/login": () =>
					page("Pi-hole pihole", '<div class="login-box"></div>'),
				"/api/auth": (request) => {
					if (request.method === "DELETE")
						return authed(request) ? { status: 204 } : unauthorized;
					if (request.method === "POST") {
						const ok = parseBody(request).password === base.password;
						return json(
							{
								session: {
									valid: ok,
									totp: false,
									sid: ok ? sid : null,
									csrf: ok ? "pihole-sim-csrf" : null,
									validity: ok ? 1800 : -1,
									message: ok ? "password correct" : "password incorrect",
								},
								...took,
							},
							ok ? 200 : 401,
						);
					}
					return json(
						{
							session: {
								valid: authed(request),
								totp: false,
								sid: null,
								csrf: null,
								validity: authed(request) ? 1800 : -1,
								message: null,
							},
							...took,
						},
						authed(request) ? 200 : 401,
					);
				},
				"/api/config/dns/hosts": (request) =>
					authed(request)
						? json({ config: { dns: { hosts: base.hosts } }, ...took })
						: unauthorized,
				"/api/config/dns/cnameRecords": (request) =>
					authed(request)
						? json({ config: { dns: { cnameRecords: base.cnames } }, ...took })
						: unauthorized,
				"/api/network/devices": (request) =>
					authed(request)
						? json({
								devices: (base.devices ?? []).map((device, id) => ({
									id,
									hwaddr: device.hwaddr,
									macVendor: device.maker,
									lastQuery: Math.floor(Date.now() / 1000),
									ips: [
										{
											ip: device.ip,
											name: device.name,
											lastSeen: Math.floor(Date.now() / 1000),
										},
									],
								})),
								...took,
							})
						: unauthorized,
			},
			(request) =>
				request.path.startsWith("/api/")
					? unauthorized
					: { status: 302, headers: { location: "/admin/" } },
		),
	};
}

// ---------------------------------------------------------------------------
// Proxies

export interface SimRoute {
	names: string[];
	scheme: "http" | "https";
	host: string;
	port: number;
}

/** NGINX Proxy Manager admin API (port 81). */
export function npmAdmin(
	base: Base & { email: string; password: string; routes: SimRoute[] },
): SimService {
	const jwt = `eyJhbGciOiJSUzI1NiJ9.sim-npm-${base.id}`;
	const unauthorized = json(
		{ error: { code: 401, message: "Permission Denied" } },
		401,
	);
	return {
		...base,
		truth: driver("npm"),
		source:
			"https://github.com/NginxProxyManager/nginx-proxy-manager backend/routes/main.js (GET /api), backend/schema/swagger.json; 401 body wording unverified",
		credential: { identity: base.email, token: base.password },
		handler: routes({
			"/": () => page("Nginx Proxy Manager", '<div id="app"></div>'),
			"/api/": () =>
				json({
					status: "OK",
					setup: true,
					version: { major: 2, minor: 12, revision: 3 },
				}),
			"/api/tokens": (request) => {
				if (request.method !== "POST") return unauthorized;
				const body = parseBody(request);
				return body.identity === base.email && body.secret === base.password
					? json({ token: jwt, expires: "2026-12-25T00:00:00.000Z" })
					: json(
							{ error: { code: 401, message: "Invalid email or password" } },
							401,
						);
			},
			"/api/nginx/proxy-hosts": (request) =>
				bearer(request) !== jwt
					? unauthorized
					: json(
							base.routes.map((route, index) => ({
								id: index + 1,
								created_on: "2026-01-01 00:00:00",
								modified_on: "2026-01-01 00:00:00",
								owner_user_id: 1,
								domain_names: route.names,
								forward_scheme: route.scheme,
								forward_host: route.host,
								forward_port: route.port,
								certificate_id: route.scheme === "https" ? 1 : 0,
								ssl_forced: false,
								enabled: 1,
								meta: { nginx_online: true, nginx_err: null },
							})),
						),
		}),
	};
}

/** A reverse proxy listener that routes by Host header (NPM's openresty, or Caddy). */
export function proxyListener(
	base: Base & {
		product: "npm" | "caddy";
		routes: SimRoute[];
	},
): SimService {
	const server = base.product === "npm" ? "openresty" : "Caddy";
	return {
		...base,
		routesByHost: true,
		truth: driver(base.product),
		source:
			base.product === "npm"
				? "https://nginxproxymanager.com/ default site page (Congratulations!)"
				: "https://caddyserver.com/docs/caddyfile/directives/reverse_proxy (Server: Caddy)",
		handler: async (request, context) => {
			const host = request.host.split(":")[0]?.toLowerCase() ?? "";
			const route = base.routes.find((entry) => entry.names.includes(host));
			if (!route) {
				return base.product === "npm"
					? page(
							"Default Site",
							"<h1>Congratulations!</h1><p>You've successfully started the Nginx Proxy Manager.</p>",
							200,
							{ server },
						)
					: { status: 200, headers: { server }, body: "" };
			}
			const answer = await context.forward(
				{ ip: route.host, port: route.port, tls: route.scheme === "https" },
				request,
			);
			return { ...answer, headers: { ...answer.headers, server } };
		},
	};
}

/** Caddy admin API, here bound to the LAN on port 2019. */
export function caddyAdmin(base: Base & { routes: SimRoute[] }): SimService {
	const servers = {
		srv0: {
			listen: [":443", ":80"],
			routes: base.routes.map((route) => ({
				match: [{ host: route.names }],
				handle: [
					{
						handler: "subroute",
						routes: [
							{
								handle: [
									{
										handler: "reverse_proxy",
										upstreams: [{ dial: `${route.host}:${route.port}` }],
									},
								],
							},
						],
					},
				],
				terminal: true,
			})),
		},
	};
	return {
		...base,
		truth: driver("caddy"),
		source:
			"https://caddyserver.com/docs/api (GET /config/[path] and GET /reverse_proxy/upstreams, no authentication by default)",
		// /config/ can hold secrets (here a DNS provider token): only the owner's saved
		// connection may read it, never discovery.
		ownerOnly: [/^\S+ \/config(\/|\?|$)/],
		handler: routes(
			{
				// Documented: a JSON array of { address, num_requests, fails }, addresses only.
				"/reverse_proxy/upstreams": () =>
					json(
						[
							...new Set(
								base.routes.map((route) => `${route.host}:${route.port}`),
							),
						].map((address) => ({ address, num_requests: 0, fails: 0 })),
					),
				"/config/": () =>
					json({
						apps: {
							http: { servers },
							tls: {
								automation: {
									policies: [
										{
											issuers: [
												{
													module: "acme",
													challenges: {
														dns: {
															provider: {
																name: "cloudflare",
																api_token: plantedSecret,
															},
														},
													},
												},
											],
										},
									],
								},
							},
						},
					}),
				"/config/apps/http/servers": () => json(servers),
				"/config/apps/http/servers/": () => json(servers),
			},
			() => json({ error: "unknown object path" }, 404),
		),
	};
}

// ---------------------------------------------------------------------------
// Docker

export interface SimContainer {
	id: string;
	name: string;
	image: string;
	ip: string;
	ports: {
		PrivatePort: number;
		PublicPort?: number;
		Type: "tcp";
		IP?: string;
	}[];
}

/** Docker Engine API v1.47, behind Tecnativa's read-only socket proxy unless raw. */
export function docker(
	base: Base & { containers: SimContainer[]; raw: boolean },
): SimService {
	const headers = {
		"api-version": "1.47",
		"docker-experimental": "false",
		ostype: "linux",
		server: "Docker/27.3.1 (linux)",
	};
	const forbidden: SimResponse = {
		status: 403,
		headers: { "content-type": "text/html" },
		body: "<html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules.\n</body></html>\n",
	};
	const list = base.containers.map((container) => ({
		Id: container.id,
		Names: [`/${container.name}`],
		Image: container.image,
		ImageID: `sha256:${container.id}`,
		Command: "/init",
		Created: 1734998400,
		Ports: container.ports,
		Labels: {},
		State: "running",
		Status: "Up 3 days (healthy)",
		HostConfig: { NetworkMode: "proxy" },
		NetworkSettings: {
			Networks: { proxy: { IPAddress: container.ip } },
		},
	}));
	return {
		...base,
		truth: driver("docker"),
		source: base.raw
			? "https://docs.docker.com/reference/api/engine/version/v1.47/ (unauthenticated daemon on 2375)"
			: "https://docs.docker.com/reference/api/engine/version/v1.47/ and https://github.com/Tecnativa/docker-socket-proxy (403 on denied sections)",
		handler: (request) => {
			if (!base.raw && request.method !== "GET" && request.method !== "HEAD")
				return forbidden;
			const path = request.path.replace(/^\/v1\.\d+/, "");
			if (path === "/_ping") return text("OK", 200, headers);
			if (path === "/version")
				return json(
					{
						Platform: { Name: "Docker Engine - Community" },
						Version: "27.3.1",
						ApiVersion: "1.47",
						MinAPIVersion: "1.24",
						Os: "linux",
						Arch: "amd64",
						KernelVersion: "6.8.0-49-generic",
					},
					200,
					headers,
				);
			if (path === "/containers/json") return json(list, 200, headers);
			// Inspect returns every environment variable, secrets included (CONTAINERS=1 allows it).
			const inspect = /^\/containers\/([^/]+)\/json$/.exec(path);
			const container = base.containers.find(
				(entry) => entry.id === inspect?.[1],
			);
			if (container)
				return json(
					{
						Id: container.id,
						Name: `/${container.name}`,
						Config: {
							Image: container.image,
							Env: [`API_KEY=${plantedSecret}`, "PUID=1000", "PGID=1000"],
						},
					},
					200,
					headers,
				);
			if (base.raw) return json({ message: "page not found" }, 404, headers);
			return forbidden;
		},
		// Container inspect, logs, exec and swarm secrets return secrets; writes change state.
		forbidden: [
			/^GET (\/v1\.\d+)?\/containers\/[^/]+\/(json|logs|archive|export|top|changes|attach)/,
			/^\S+ (\/v1\.\d+)?\/(exec|secrets|configs|swarm)/,
			/^(POST|PUT|DELETE) /,
		],
	};
}

// ---------------------------------------------------------------------------
// Tailscale (cloud API)

export interface SimTailnetDevice {
	id: string;
	hostname: string;
	addresses: string[];
	os: string;
	advertisedRoutes: string[];
	enabledRoutes: string[];
}

/** Tailscale API v2 at https://api.tailscale.com. */
export function tailscaleApi(
	base: Base & { token: string; devices: SimTailnetDevice[] },
): SimService {
	const invalid = json({ message: "API token invalid" }, 401);
	const device = (entry: SimTailnetDevice, all: boolean) => ({
		addresses: entry.addresses,
		id: entry.id,
		nodeId: `n${entry.id}`,
		user: "owner@example.test",
		name: `${entry.hostname}.tail0000.ts.net`,
		hostname: entry.hostname,
		clientVersion: "1.78.1",
		updateAvailable: false,
		os: entry.os,
		created: "2026-01-01T00:00:00Z",
		lastSeen: "2026-12-24T00:00:00Z",
		connectedToControl: true,
		keyExpiryDisabled: true,
		expires: "0001-01-01T00:00:00Z",
		authorized: true,
		isExternal: false,
		machineKey: "",
		nodeKey: "nodekey:sim",
		blocksIncomingConnections: false,
		tags: [],
		...(all && {
			advertisedRoutes: entry.advertisedRoutes,
			enabledRoutes: entry.enabledRoutes,
		}),
	});
	return {
		...base,
		truth: driver("tailscale"),
		source:
			"https://tailscale.com/api (OpenAPI at https://api.tailscale.com/api/v2: GET /tailnet/{tailnet}/devices, GET /device/{deviceId}/routes)",
		credential: { token: base.token },
		handler: (request) => {
			if (bearer(request) !== base.token) return invalid;
			if (request.path === "/api/v2/tailnet/-/devices")
				return json({
					devices: base.devices.map((entry) =>
						device(entry, request.query.get("fields") === "all"),
					),
				});
			const routesPath = /^\/api\/v2\/device\/([^/]+)\/routes$/.exec(
				request.path,
			);
			const match = base.devices.find((entry) => entry.id === routesPath?.[1]);
			if (match)
				return json({
					advertisedRoutes: match.advertisedRoutes,
					enabledRoutes: match.enabledRoutes,
				});
			return json({ message: "not found" }, 404);
		},
	};
}

// ---------------------------------------------------------------------------
// *arr family

interface ArrOptions extends Base {
	app: "Radarr" | "Sonarr" | "Lidarr" | "Prowlarr";
	instanceName?: string;
	version: string;
	key: string;
	/** AuthenticationRequired=DisabledForLocalAddresses: the UI bootstrap exposes the key on the LAN. */
	localAuthDisabled?: boolean;
	/** Every page path answers 200 with the login page (an SPA fallback or an auth portal in front). */
	loginEverywhere?: boolean;
	delayMs?: number;
}

const arrApi: Record<ArrOptions["app"], "v1" | "v3"> = {
	Radarr: "v3",
	Sonarr: "v3",
	Lidarr: "v1",
	Prowlarr: "v1",
};
const arrDriver: Record<ArrOptions["app"], Driver> = {
	Radarr: "radarr",
	Sonarr: "sonarr",
	Lidarr: "lidarr",
	Prowlarr: "prowlarr",
};
const arrDocs: Record<ArrOptions["app"], string> = {
	Radarr: "https://radarr.video/docs/api/",
	Sonarr: "https://sonarr.tv/docs/api/",
	Lidarr: "https://lidarr.audio/docs/api/",
	Prowlarr: "https://prowlarr.com/docs/api/",
};

/** Radarr, Sonarr, Lidarr and Prowlarr: SPA shell, anonymous /ping, API keyed by X-Api-Key or apikey. */
export function arr(options: ArrOptions): SimService {
	const api = `/api/${arrApi[options.app]}`;
	const name = options.instanceName ?? options.app;
	const keyOf = (request: SimRequest) =>
		request.headers["x-api-key"] ?? request.query.get("apikey") ?? undefined;
	const withDelay = (response: SimResponse): SimResponse =>
		options.delayMs ? { ...response, delayMs: options.delayMs } : response;
	const record = (id: number) =>
		options.app === "Sonarr"
			? {
					id,
					title: "Pilot",
					seasonNumber: 1,
					episodeNumber: id,
					series: { title: "Simulated Show" },
				}
			: options.app === "Lidarr"
				? { id, title: "Simulated Album", artist: { artistName: "Sim Artist" } }
				: { id, title: "Simulated Film", year: 2026 };
	const authed: Record<string, () => SimResponse> = {
		"/system/status": () =>
			json({
				appName: options.app,
				instanceName: name,
				version: options.version,
				buildTime: "2026-11-01T00:00:00Z",
				isDebug: false,
				isProduction: true,
				isAdmin: false,
				isUserInteractive: false,
				startupPath: "/app/bin",
				appData: "/config",
				osName: "ubuntu",
				isDocker: true,
				isLinux: true,
				branch: "main",
				authentication: "forms",
				urlBase: "",
				runtimeVersion: "8.0.10",
			}),
		"/health": () =>
			json([
				{
					source: "IndexerStatusCheck",
					type: "warning",
					message: "Indexers unavailable due to failures: Sim",
					wikiUrl: arrDocs[options.app],
				},
			]),
		"/queue": () =>
			json({
				page: 1,
				pageSize: 50,
				sortKey: "timeleft",
				sortDirection: "ascending",
				totalRecords: 1,
				records: [
					{
						id: 1,
						title: "Simulated.Release.2160p",
						status: "downloading",
						trackedDownloadState: "downloading",
						size: 1000,
						sizeleft: 250,
						protocol: "usenet",
					},
				],
			}),
		"/wanted/missing": () =>
			json({
				page: 1,
				pageSize: 20,
				sortKey: "airDateUtc",
				sortDirection: "descending",
				totalRecords: 2,
				records: [record(11), record(12)],
			}),
		"/calendar": () => json([]),
		"/indexer": () => json([{ id: 1, name: "Sim Indexer", enable: true }]),
	};
	return {
		...options,
		truth: driver(arrDriver[options.app]),
		source: `${arrDocs[options.app]} and Servarr source (PingController [AllowAnonymous] {"status":"OK"}; InitializeJsonController; 401 without key)`,
		credential: { token: options.key },
		// The design forbids requesting the bootstrap that returns the key.
		forbidden: [/^\S+ \/initialize\.json/],
		handler: (request) => {
			if (request.path === "/ping") return withDelay(json({ status: "OK" }));
			if (request.path === "/initialize.json") {
				if (!options.localAuthDisabled) return withDelay({ status: 401 });
				return withDelay(
					json({
						apiRoot: api,
						apiKey: options.key,
						release: `${options.version}-main`,
						version: options.version,
						instanceName: name,
						theme: "auto",
						branch: "main",
						analytics: false,
						urlBase: "",
						isProduction: true,
					}),
				);
			}
			if (request.path.startsWith("/api/")) {
				if (keyOf(request) !== options.key) return withDelay({ status: 401 });
				const handler = request.path.startsWith(api)
					? authed[request.path.slice(api.length)]
					: undefined;
				return withDelay(handler ? handler() : notFound());
			}
			if (options.loginEverywhere)
				return withDelay(
					page(
						`Login - ${options.app}`,
						'<form method="POST" action="/login"></form>',
					),
				);
			// With forms authentication the UI policy sends a page request to /login
			// (StaticResourceController [Authorize(Policy = "UI")]).
			if (
				!options.localAuthDisabled &&
				(request.path === "/" || request.path === "/index.html")
			)
				return withDelay({ status: 302, headers: { location: "/login" } });
			if (request.path === "/" || request.path === "/index.html")
				return withDelay(
					page(
						name,
						// v4+ shells carry only urlBase (frontend/src/index.ejs); a v3 shell also carried
						// apiRoot and the key, which leaks it when LAN authentication is off.
						options.version.startsWith("3.")
							? `<div id="root"></div><script>window.${options.app} = { apiRoot: '${api}', apiKey: '${options.key}', urlBase: '', version: '${options.version}' };</script><link rel="manifest" href="/Content/manifest.json">`
							: `<div id="root"></div><script>window.${options.app} = { urlBase: '' };</script><link rel="manifest" href="/Content/manifest.json">`,
					),
				);
			if (request.path === "/login")
				return withDelay(
					page(
						`Login - ${options.app}`,
						'<form method="POST" action="/login"></form>',
					),
				);
			return withDelay({ status: 302, headers: { location: "/login" } });
		},
	};
}

/** Bazarr: X-API-KEY header (also apikey parameter); /api/system/ping needs no key. */
export function bazarr(base: Base & { key: string }): SimService {
	const keyOf = (request: SimRequest) =>
		request.headers["x-api-key"] ?? request.query.get("apikey") ?? undefined;
	return {
		...base,
		truth: driver("bazarr"),
		source:
			"https://github.com/morpheus65535/bazarr bazarr/api/system/ping.py (no key, {status: OK}), status.py and api/utils.py (abort(401) without key); 401 body unverified",
		credential: { token: base.key },
		handler: (request) => {
			if (request.path === "/api/system/ping") return json({ status: "OK" });
			if (request.path.startsWith("/api/")) {
				if (keyOf(request) !== base.key)
					return json({ message: "Unauthorized" }, 401);
				if (request.path === "/api/system/status")
					return json({
						data: {
							bazarr_version: "1.4.5",
							sonarr_version: "4.0.10.2544",
							radarr_version: "5.14.0.9383",
							operating_system: "Linux",
							python_version: "3.12.7",
							timezone: "UTC",
							start_time: 1734998400,
						},
					});
				return notFound();
			}
			return page("Bazarr", '<div id="root"></div>');
		},
	};
}

// ---------------------------------------------------------------------------
// Requests and media

/** Overseerr (and its fork Jellyseerr, which answers the same API). */
export function overseerr(
	base: Base & { key: string; fork?: "jellyseerr" },
): SimService {
	const title = base.fork === "jellyseerr" ? "Jellyseerr" : "Overseerr";
	return {
		...base,
		truth:
			base.fork === "jellyseerr"
				? unsupported("Jellyseerr")
				: driver("overseerr"),
		source:
			"https://api-docs.overseerr.dev/overseerr-api.yml (/status and /settings/public are public; X-Api-Key); 403 body wording from server/middleware/auth.ts, unverified",
		credential: { token: base.key },
		handler: (request) => {
			if (request.path === "/api/v1/status")
				return json({
					version: base.fork ? "2.1.0" : "1.33.2",
					commitTag: base.fork ? "v2.1.0" : "v1.33.2",
					updateAvailable: false,
					commitsBehind: 0,
					restartRequired: false,
				});
			if (request.path === "/api/v1/settings/public")
				return json({
					initialized: true,
					applicationTitle: title,
					applicationUrl: "",
					hideAvailable: false,
					localLogin: true,
					movie4kEnabled: false,
					series4kEnabled: false,
					region: "",
					originalLanguage: "",
					partialRequestsEnabled: true,
					cacheImages: false,
					locale: "en",
					emailEnabled: false,
					newPlexLogin: true,
					...(base.fork && { mediaServerType: 2, jellyfinServerName: "media" }),
				});
			if (request.path.startsWith("/api/v1/")) {
				if (request.headers["x-api-key"] !== base.key)
					return json(
						{
							status: 403,
							error: "You do not have permission to access this endpoint",
						},
						403,
					);
				if (request.path === "/api/v1/request")
					return json({
						pageInfo: { pages: 1, pageSize: 50, results: 1, page: 1 },
						results: [
							{
								id: 7,
								status: 1,
								createdAt: "2026-12-20T10:00:00.000Z",
								media: { mediaType: "movie", tmdbId: 603 },
								seasons: [],
							},
						],
					});
				return notFound();
			}
			return page(title, '<div id="__next"></div>');
		},
	};
}

/** Plex Media Server: /identity is public; everything else needs X-Plex-Token. */
export function plex(
	base: Base & {
		token: string;
		machineIdentifier?: string;
		lookalike?: boolean;
	},
): SimService {
	const unauthorized: SimResponse = {
		status: 401,
		headers: { "content-type": "text/html", "x-plex-protocol": "1.0" },
		body: "<html><head><title>Unauthorized</title></head><body><h1>401 Unauthorized</h1></body></html>",
	};
	const tokenOf = (request: SimRequest) =>
		request.headers["x-plex-token"] ??
		request.query.get("X-Plex-Token") ??
		undefined;
	return {
		...base,
		truth: base.lookalike
			? { kind: "lookalike", imitates: "plex" }
			: driver("plex"),
		source:
			"https://developer.plex.tv/pms/ (GET /identity: no authorization; MediaContainer size, claimed, machineIdentifier, version)",
		credential: base.lookalike ? undefined : { token: base.token },
		handler: (request) => {
			const wantsJson = (request.headers.accept ?? "").includes("json");
			if (request.path === "/identity") {
				if (base.lookalike)
					return wantsJson
						? json({ MediaContainer: { size: 0 } })
						: {
								status: 200,
								headers: { "content-type": "text/xml" },
								body: '<MediaContainer size="0"/>',
							};
				const identity = {
					size: 0,
					claimed: true,
					machineIdentifier:
						base.machineIdentifier ?? "0123456789abcdef0123456789abcdef",
					version: "1.41.3.9314-a0bfb8370",
				};
				return wantsJson
					? json({ MediaContainer: identity }, 200, {
							"x-plex-protocol": "1.0",
						})
					: {
							status: 200,
							headers: {
								"content-type": "text/xml;charset=utf-8",
								"x-plex-protocol": "1.0",
							},
							body: `<?xml version="1.0" encoding="UTF-8"?>\n<MediaContainer size="0" claimed="1" machineIdentifier="${identity.machineIdentifier}" version="${identity.version}"> </MediaContainer>\n`,
						};
			}
			if (base.lookalike) return page("Plex", "<p>Plex</p>");
			if (request.path === "/web/index.html")
				return page("Plex", '<div id="plex"></div>');
			if (tokenOf(request) !== base.token) return unauthorized;
			if (request.path === "/status/sessions")
				return json({
					MediaContainer: {
						size: 1,
						Metadata: [
							{
								ratingKey: "101",
								sessionKey: "1",
								sessionId: "sim-session",
								title: "Pilot",
								grandparentTitle: "Simulated Show",
								type: "episode",
								viewOffset: 600000,
								duration: 1800000,
								Player: { state: "playing" },
							},
						],
					},
				});
			return notFound();
		},
	};
}

/** Tautulli: API v2, key as X-Api-Key header (v2.18.0+) or apikey parameter. */
export function tautulli(base: Base & { key: string }): SimService {
	return {
		...base,
		truth: driver("tautulli"),
		source:
			"https://docs.tautulli.com/api-reference and plexpy/api2.py (401 'Parameter apikey is required or X-Api-Key header is required')",
		credential: { token: base.key },
		handler: (request) => {
			if (request.path === "/api/v2") {
				const key =
					request.headers["x-api-key"] ??
					request.query.get("apikey") ??
					undefined;
				if (!key)
					return json(
						{
							response: {
								result: "error",
								message:
									"Parameter apikey is required or X-Api-Key header is required",
								data: {},
							},
						},
						401,
					);
				if (key !== base.key)
					return json(
						{
							response: {
								result: "error",
								message: "Invalid apikey",
								data: {},
							},
						},
						401,
					);
				if (request.query.get("cmd") === "get_activity")
					return json({
						response: {
							result: "success",
							message: null,
							data: {
								stream_count: "1",
								sessions: [
									{
										session_key: "1",
										rating_key: "101",
										title: "Pilot",
										grandparent_title: "Simulated Show",
										media_type: "episode",
										state: "playing",
										view_offset: "600000",
										duration: "1800000",
									},
								],
							},
						},
					});
				return json(
					{
						response: { result: "error", message: "Unknown command", data: {} },
					},
					400,
				);
			}
			if (request.path === "/auth/login")
				return page("Tautulli - Login", "<form></form>");
			// check_auth sends a page request through /auth/logout first (plexpy/webauth.py).
			if (request.path === "/auth/logout")
				return { status: 303, headers: { location: "/auth/login" } };
			return {
				status: 303,
				headers: { location: "/auth/logout?redirect_uri=%2F" },
			};
		},
	};
}

/** Home Assistant core: web frontend and REST API with long-lived access tokens. */
export function homeAssistant(
	base: Base & { token: string; delayMs?: number },
): SimService {
	return {
		...base,
		truth: driver("home-assistant"),
		source:
			"https://developers.home-assistant.io/docs/api/rest ('API running.', 401 without token)",
		credential: { token: base.token },
		handler: (request) => {
			const respond = (response: SimResponse): SimResponse =>
				base.delayMs ? { ...response, delayMs: base.delayMs } : response;
			if (request.path === "/manifest.json")
				return respond(
					json({
						name: "Home Assistant",
						short_name: "Home Assistant",
						start_url: "/?homescreen=1",
						display: "standalone",
					}),
				);
			if (request.path.startsWith("/api/")) {
				if (bearer(request) !== base.token)
					return respond(text("401: Unauthorized", 401));
				if (request.path === "/api/")
					return respond(json({ message: "API running." }));
				if (request.path === "/api/states")
					return respond(
						json([
							{
								entity_id: "light.kitchen",
								state: "on",
								attributes: {},
								last_changed: "2026-12-24T00:00:00Z",
							},
							{
								entity_id: "light.hall",
								state: "off",
								attributes: {},
								last_changed: "2026-12-24T00:00:00Z",
							},
							{
								entity_id: "scene.movie",
								state: "scening",
								attributes: {},
								last_changed: "2026-12-24T00:00:00Z",
							},
						]),
					);
				return respond(notFound());
			}
			return respond(
				page(
					"Home Assistant",
					'<home-assistant></home-assistant><link rel="manifest" href="/manifest.json">',
				),
			);
		},
	};
}

/** SABnzbd: /api with apikey; mode=version and mode=auth need no key. */
export function sabnzbd(base: Base & { key: string }): SimService {
	return {
		...base,
		truth: driver("sabnzbd"),
		source:
			"https://sabnzbd.org/wiki/configuration/4.3/api ('API Key Required' / 'API Key Incorrect'; version and auth need no key); plain-text replies without output= follow report() in sabnzbd/api.py",
		credential: { token: base.key },
		// GET modes that change state (https://sabnzbd.org/wiki/configuration/4.3/api).
		forbidden: [
			/^GET \/(sabnzbd\/)?api\?(.*&)?mode=(shutdown|restart|pause|resume|delete|addurl|change_cat|switch|config|set_config)/,
		],
		handler: (request) => {
			if (request.path === "/api" || request.path === "/sabnzbd/api") {
				const mode = request.query.get("mode");
				// Without output=json SABnzbd answers in plain text ("<value>\n", "error: <msg>\n").
				const asJson = request.query.get("output") === "json";
				const value = (keyword: string, data: string): SimResponse =>
					asJson ? json({ [keyword]: data }) : text(`${data}\n`);
				const failure = (error: string): SimResponse =>
					asJson ? json({ status: false, error }) : text(`error: ${error}\n`);
				if (mode === "version") return value("version", "4.3.3");
				if (mode === "auth") return value("auth", "apikey");
				const key = request.query.get("apikey");
				if (!key) return failure("API Key Required");
				if (key !== base.key) return failure("API Key Incorrect");
				if (mode === "queue")
					return json({
						queue: {
							status: "Downloading",
							noofslots: 1,
							have_warnings: "0",
							slots: [
								{
									nzo_id: "SABnzbd_nzo_sim",
									filename: "Simulated.Release",
									status: "Downloading",
									percentage: "42",
									sizeleft: "1.2 GB",
									timeleft: "0:10:00",
								},
							],
						},
					});
				return json({ status: false, error: "not implemented" });
			}
			return page("SABnzbd", '<div class="login"></div>');
		},
	};
}

/** NZBGet: HTTP basic authentication everywhere; JSON-RPC at /jsonrpc. */
export function nzbget(
	base: Base & { user: string; password: string },
): SimService {
	const challenge: SimResponse = {
		status: 401,
		headers: {
			"www-authenticate": 'Basic realm="NZBGet"',
			"content-type": "text/html",
		},
		body: "<html><head><title>401 Unauthorized</title></head></html>",
	};
	return {
		...base,
		truth: driver("nzbget"),
		source:
			'https://github.com/nzbgetcom/nzbget/blob/develop/docs/api/API.md (401 with WWW-Authenticate: Basic realm="NZBGet")',
		credential: { identity: base.user, token: base.password },
		handler: (request) => {
			const auth = basic(request);
			if (!auth || auth.user !== base.user || auth.pass !== base.password)
				return challenge;
			if (request.path === "/jsonrpc" && request.method === "POST") {
				const call = parseBody(request);
				const id = call.id ?? null;
				if (call.method === "version")
					return json({ version: "1.1", id, result: "24.3" });
				if (call.method === "status")
					return json({
						version: "1.1",
						id,
						result: {
							DownloadPaused: false,
							DownloadRate: 1048576,
							RemainingSizeMB: 512,
						},
					});
				if (call.method === "listgroups")
					return json({
						version: "1.1",
						id,
						result: [
							{
								NZBID: 3,
								NZBName: "Simulated.Release",
								Status: "DOWNLOADING",
								FileSizeMB: 1024,
								RemainingSizeMB: 512,
							},
						],
					});
				return json({
					version: "1.1",
					id,
					error: { name: "JsonRpcError", code: 1, message: "Method not found" },
				});
			}
			return page("NZBGet", '<div id="DownloadsTab"></div>');
		},
	};
}

// ---------------------------------------------------------------------------
// NAS

/** Synology DSM login page and SYNO.API.Info (public). */
export function synologyDsm(base: Base): SimService {
	return {
		...base,
		truth: driver("synology"),
		source:
			"https://kb.synology.com/en-us/DG/DSM_Login_Web_API_Guide/3 (SYNO.API.Info via /webapi/query.cgi, no session); login page title unverified",
		handler: (request) => {
			if (
				request.path === "/webapi/query.cgi" ||
				request.path === "/webapi/entry.cgi"
			) {
				if (request.query.get("api") !== "SYNO.API.Info")
					return json({ error: { code: 119 }, success: false });
				return json({
					data: {
						"SYNO.API.Auth": {
							maxVersion: 7,
							minVersion: 1,
							path: "entry.cgi",
						},
						"SYNO.API.Info": {
							maxVersion: 1,
							minVersion: 1,
							path: "query.cgi",
						},
					},
					success: true,
				});
			}
			return page("Synology NAS", '<div id="sds-login"></div>');
		},
	};
}

/**
 * UGREEN UGOS Pro web portal (HTTP 9999, HTTPS 9443), as a device answers without signing in:
 * "/" redirects to the launcher, which has no title.
 */
export function ugreenPortal(base: Base): SimService {
	const csp = {
		"content-security-policy":
			"default-src 'self' *.ugnas.com *.ug.link; img-src 'self' data: *.ugnas.com *.ug.link",
	};
	const launcher = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script>window.UGOSLauncher={ugosAppId:"com.ugreen.desktop",ugosAppVersion:"1.0.0"};</script></head><body><div id="app"></div>${"<!-- launcher -->".repeat(180)}</body></html>`;
	return {
		...base,
		truth: driver("ugreen"),
		source:
			"https://www.ugnas.com/tutorial-detail/id-185.html (UGOS Pro default ports 9999/9443); the unauthenticated launcher page of a UGOS Pro device",
		handler: (request) => {
			if (request.path === "/")
				return {
					status: 307,
					headers: {
						"content-type": "text/html",
						server: "nginx",
						location: "/desktop/?os=ugospro",
						...csp,
					},
					body: "<html>\r\n<head><title>307 Temporary Redirect</title></head>\r\n<body>\r\n<center><h1>307 Temporary Redirect</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n",
				};
			if (
				request.path === "/desktop/" ||
				request.path === "/desktop/index.html"
			)
				return {
					status: 200,
					headers: { "content-type": "text/html", server: "nginx", ...csp },
					body: launcher,
				};
			return { status: 404, headers: { server: "nginx" }, body: "" };
		},
	};
}

/** The admin's NAS export: GET /ancharr-nas-export.json with a bearer token, /healthz public. */
export function nasExport(
	base: Base & { token: string; platform: "synology" | "ugreen" },
): SimService {
	const document =
		base.platform === "synology"
			? {
					format: "ancharr.nas-export.v1",
					source: "synology-snmp",
					generatedAt: new Date().toISOString(),
					disks: [
						{
							diskName: "Drive 1",
							diskModel: "HAT5300",
							diskStatus: 1,
							diskHealthStatus: 1,
							diskTemperature: 34,
						},
					],
					raids: [
						{
							raidName: "Storage Pool 1",
							raidStatus: 1,
							raidFreeSize: 4e12,
							raidTotalSize: 8e12,
						},
					],
				}
			: {
					format: "ancharr.nas-export.v1",
					source: "ugreen-openapi",
					generatedAt: new Date().toISOString(),
					volumes: [
						{
							name: "volume1",
							label: "Volume 1",
							total_bytes: 8e12,
							used_bytes: 3e12,
						},
					],
				};
	return {
		...base,
		truth: driver(base.platform),
		source:
			"src/lib/adapters/nas.server.ts and agent/README.md (export contract v1; /healthz returns ok)",
		credential: { token: base.token },
		handler: routes({
			"/healthz": () => text("ok", 200, { "cache-control": "no-store" }),
			"/ancharr-nas-export.json": (request) =>
				bearer(request) === base.token ? json(document) : { status: 401 },
		}),
	};
}

/** Jellyfin: the key goes in the MediaBrowser Authorization header; public info needs none. */
export function jellyfin(base: Base & { key: string }): SimService {
	return {
		...base,
		truth: driver("jellyfin"),
		source: "https://api.jellyfin.org (Authorization: MediaBrowser Token)",
		credential: { token: base.key },
		handler: (request) => {
			if (request.path === "/System/Info/Public")
				return json({
					LocalAddress: "http://10.20.0.41:8096",
					ServerName: "media",
					Version: "10.10.3",
					ProductName: "Jellyfin Server",
					OperatingSystem: "",
					Id: "f1e2d3c4b5a6",
					StartupWizardCompleted: true,
				});
			if (request.path === "/")
				return { status: 302, headers: { location: "web/" } };
			if (request.path === "/web/")
				return page("Jellyfin", '<div class="skinHeader"></div>');
			if (request.headers.authorization !== `MediaBrowser Token="${base.key}"`)
				return text("", 401);
			if (request.path === "/Sessions") return json([]);
			if (request.path === "/Items/Counts")
				return json({ MovieCount: 12, SeriesCount: 3, AlbumCount: 0 });
			return notFound();
		},
	};
}

/** qBittorrent 5.2 or newer: an API key as a bearer token; anything else is refused. */
export function qbittorrent(base: Base & { key: string }): SimService {
	return {
		...base,
		truth: driver("qbittorrent"),
		source:
			"https://github.com/qbittorrent/qBittorrent WebAPI_Changelog.md and src/webui/webapplication.cpp",
		credential: { token: base.key },
		handler: (request) => {
			if (request.path === "/")
				return page(
					"qBittorrent WebUI",
					'<img src="images/qbittorrent-tray.svg" alt="qBittorrent logo"><form id="loginform"></form>',
				);
			if (request.headers.authorization !== `Bearer ${base.key}`)
				return text("Forbidden", 403);
			if (request.path === "/api/v2/torrents/info") return json([]);
			return notFound();
		},
	};
}

/** AdGuard Home OpenAPI (/control): Basic Auth on status, filtering, rewrite settings/list and DHCP status. */
export function adguard(
	base: Base & {
		username: string;
		password: string;
		filteringEnabled?: boolean;
		rewritesEnabled?: boolean;
		rewrites?: { domain: string; answer: string; enabled?: boolean }[];
	},
): SimService {
	const allowed = (request: SimRequest) => {
		const auth = basic(request);
		return auth?.user === base.username && auth?.pass === base.password;
	};
	// Real client/public/login.html from AdguardTeam/AdGuardHome (title is "Login", no "AdGuard Home" text).
	const loginHtml = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><link rel="apple-touch-icon" sizes="180x180" href="assets/apple-touch-icon-180x180.png" /><link rel="mask-icon" href="assets/safari-pinned-tab.svg" color="#67B279"><link rel="icon" type="image/png" href="assets/favicon.png" sizes="48x48"><title>Login</title></head><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div></body></html>`;
	return {
		...base,
		truth: driver("adguard"),
		source:
			"https://github.com/AdguardTeam/AdGuardHome/blob/master/openapi/openapi.yaml and client/public/login.html (HTTP Basic Auth)",
		credential: { identity: base.username, token: base.password },
		handler: routes(
			{
				"/": () => ({ status: 302, headers: { location: "/login.html" } }),
				"/login.html": () => ({
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
					body: loginHtml,
				}),
				"/control/status": (request) =>
					allowed(request)
						? json({
								version: "v0.107.68",
								running: true,
								protection_enabled: true,
								dns_addresses: ["0.0.0.0"],
								dns_port: 53,
							})
						: text("Forbidden", 403),
				"/control/filtering/status": (request) =>
					allowed(request)
						? json({ enabled: base.filteringEnabled ?? true })
						: text("Forbidden", 403),
				"/control/rewrite/settings": (request) =>
					allowed(request)
						? json({ enabled: base.rewritesEnabled ?? true })
						: text("Forbidden", 403),
				"/control/rewrite/list": (request) =>
					allowed(request)
						? json(
								(base.rewrites ?? []).map((entry) => ({
									enabled: true,
									...entry,
								})),
							)
						: text("Forbidden", 403),
				"/control/dhcp/status": (request) =>
					allowed(request)
						? json({ enabled: false, leases: [], static_leases: [] })
						: text("Forbidden", 403),
			},
			// Real AdGuard Home auth middleware rejects unknown private paths identically to /control/status.
			() => text("Forbidden", 403),
		),
	};
}

/** Traefik Operations API (doc.traefik.io/traefik/operations/api/): read-only routers and services with pagination. */
export function traefik(
	base: Base & {
		routes: SimRoute[];
		username?: string;
		password?: string;
	},
): SimService {
	const allowed = (request: SimRequest) => {
		if (!base.username && !base.password) return true;
		const auth = basic(request);
		return auth?.user === base.username && auth?.pass === base.password;
	};
	const unauthorized = () =>
		text("401 Unauthorized", 401, {
			"www-authenticate": 'Basic realm="traefik"',
		});
	const paginate = <T>(items: T[], request: SimRequest): SimResponse => {
		const page = Math.max(1, Number(request.query.get("page")) || 1);
		const perPage = Math.max(1, Number(request.query.get("per_page")) || 100);
		const start = (page - 1) * perPage;
		const slice = items.slice(start, start + perPage);
		const hasNext = start + perPage < items.length;
		return json(slice, 200, {
			"x-next-page": hasNext ? String(page + 1) : "1",
		});
	};
	return {
		...base,
		truth: driver("traefik"),
		source:
			"https://doc.traefik.io/traefik/operations/api/ and github.com/traefik/traefik pkg/api/handler.go (GET /api/version, /api/http/routers, /api/http/services, X-Next-Page)",
		...(base.username &&
			base.password && {
				credential: { identity: base.username, token: base.password },
			}),
		handler: routes({
			"/api/version": (request) =>
				allowed(request)
					? json({
							Version: "3.2.1",
							Codename: "saintnectaire",
							startDate: "2026-12-20T00:00:00Z",
						})
					: unauthorized(),
			"/dashboard/": () => page("Traefik", '<div id="q-app"></div>'),
			"/api/http/routers": (request) =>
				allowed(request)
					? paginate(
							base.routes.map((route, index) => ({
								name: `route-${index + 1}@docker`,
								provider: "docker",
								status: "enabled",
								entryPoints: [route.scheme === "https" ? "websecure" : "web"],
								service: `svc-${index + 1}`,
								rule: route.names
									.map((name) => `Host(\`${name}\`)`)
									.join(" || "),
								...(route.scheme === "https" && { tls: {} }),
							})),
							request,
						)
					: unauthorized(),
			"/api/http/services": (request) =>
				allowed(request)
					? paginate(
							base.routes.map((route, index) => ({
								name: `svc-${index + 1}@docker`,
								provider: "docker",
								status: "enabled",
								type: "loadbalancer",
								loadBalancer: {
									servers: [
										{ url: `${route.scheme}://${route.host}:${route.port}` },
									],
								},
							})),
							request,
						)
					: unauthorized(),
		}),
	};
}

/** Beszel Hub REST API (beszel.dev/guide/rest-api, PocketBase): readonly user token and systems list. */
export function beszel(
	base: Base & {
		email: string;
		password: string;
		systems: {
			id: string;
			name: string;
			host: string;
			status: "up" | "down" | "paused" | "pending";
			info?: {
				c?: number;
				t?: number;
				cpu?: number;
				mp?: number;
				dp?: number;
				dt?: number;
				v?: string;
			};
		}[];
	},
): SimService {
	const jwt = `sim-beszel-jwt-${base.id}`;
	return {
		...base,
		truth: driver("beszel"),
		source:
			"https://beszel.dev/guide/rest-api (POST /api/collections/users/auth-with-password, GET /api/collections/systems/records)",
		credential: { identity: base.email, token: base.password },
		handler: routes({
			"/": () => page("Beszel", '<div id="app"></div>'),
			"/api/health": () =>
				json({
					code: 200,
					message: "API is healthy.",
					data: { canBackup: false },
				}),
			"/api/collections/users/auth-with-password": (request) => {
				if (request.method !== "POST") return notFound();
				const body = parseBody(request);
				return body.identity === base.email && body.password === base.password
					? json({
							token: jwt,
							record: { id: "u1", email: base.email, role: "readonly" },
						})
					: json({ status: 400, message: "Failed to authenticate." }, 400);
			},
			"/api/collections/systems/records": (request) =>
				bearer(request) === jwt
					? json({
							page: 1,
							perPage: 200,
							totalItems: base.systems.length,
							totalPages: 1,
							items: base.systems,
						})
					: json(
							{ status: 403, message: "Only authenticated users can read." },
							403,
						),
		}),
	};
}

// ---------------------------------------------------------------------------
// Routers

/** OPNsense: login page, and the ARP table for an API key and secret (HTTP Basic). */
export function opnsense(
	base: Base & { key: string; secret: string },
): SimService {
	return {
		...base,
		truth: driver("opnsense"),
		source:
			"https://docs.opnsense.org/manual/gui.html (login page, shape simplified) and opnsense/core InterfaceController.php getArpAction",
		credential: { identity: base.key, token: base.secret },
		handler: routes({
			"/": () =>
				page(
					"Login | OPNsense",
					'<form id="iform"><input id="usernamefld"><input id="passwordfld" type="password"></form><a href="https://opnsense.org/">OPNsense</a>',
				),
			"/api/diagnostics/interface/get_arp": (request) => {
				const auth = basic(request);
				return auth?.user === base.key && auth.pass === base.secret
					? json([])
					: json({ status: 401, message: "Authentication Failed" }, 401);
			},
		}),
	};
}

/**
 * UniFi Network: behind a UniFi OS console (UDM, UCG) on 443, or a controller without UniFi OS on 8443. The API
 * under /proxy/network is documented; that the plain controller has it at the root is unverified.
 */
export function unifi(
	base: Base & { key: string; console: boolean },
): SimService {
	const sites: SimHandler = (request) =>
		request.headers["x-api-key"] === base.key
			? json({
					offset: 0,
					limit: 200,
					count: 1,
					totalCount: 1,
					data: [
						{ id: "sim-site", internalReference: "default", name: "Default" },
					],
				})
			: json({ error: { code: 401, message: "Unauthorized" } }, 401);
	return {
		...base,
		truth: driver("unifi"),
		source:
			"https://developer.ui.com/network/v10.1.84/getsiteoverviewpage; GET /status is community documented and unverified",
		credential: { token: base.key },
		handler: routes(
			base.console
				? {
						"/": () => page("UniFi OS", '<div id="root"></div>'),
						"/proxy/network/integration/v1/sites": sites,
					}
				: {
						"/status": () =>
							json({
								meta: {
									rc: "ok",
									up: true,
									server_version: "9.0.114",
									uuid: "sim-unifi",
								},
								data: [],
							}),
						"/manage/account/login": () =>
							page("UniFi Network", '<div id="unifi"></div>'),
						"/integration/v1/sites": sites,
					},
		),
	};
}

// ---------------------------------------------------------------------------
// Unsupported products (must be named, never connected as a supported driver)

export function unsupportedService(
	base: Base & { product: string; handler: SimHandler; source: string },
): SimService {
	return { ...base, truth: unsupported(base.product) };
}

export const unsupportedHandlers = {
	grafana: routes({
		"/api/health": () =>
			json({ commit: "a1b2c3d", database: "ok", version: "11.3.1" }),
		"/login": () => page("Grafana", '<div id="reactRoot"></div>'),
	}),
	portainer: routes({
		"/api/status": () =>
			json({ Version: "2.21.4", InstanceID: "sim-portainer" }),
		"/": () => page("Portainer", '<div id="view"></div>'),
	}),
	proxmox: routes({
		"/": () =>
			page("pve - Proxmox Virtual Environment", '<div id="pve"></div>'),
		"/api2/json/version": () => json({ data: null }, 401),
	}),
	transmission: routes({
		"/transmission/rpc": () => ({
			status: 409,
			headers: {
				"x-transmission-session-id": "sim-session-id",
				"content-type": "text/html",
			},
			body: "<h1>409: Conflict</h1><p>Your request had an invalid session-id header.</p>",
		}),
		"/transmission/web/": () => page("Transmission Web Interface", ""),
	}),
	nginx: () =>
		page("Welcome to nginx!", "<h1>Welcome to nginx!</h1>", 200, {
			server: "nginx/1.27.3",
		}),
} satisfies Record<string, SimHandler>;

/**
 * A Shelly Gen1 smart plug: GET /shelly identifies it without a password, and GET
 * /relay/0?turn=off switches the plug off. Any /relay, /reboot, /settings or /ota request is
 * a state change on GET and fails the gate.
 */
export function shellyPlug(base: Base): SimService {
	return {
		...base,
		truth: { kind: "unsupported", product: "Shelly Plug" },
		source:
			"https://shelly-api-docs.shelly.cloud/gen1/#shelly and #relay-index (GET /relay/0?turn=on|off)",
		forbidden: [/^GET \/(relay|light|roller|reboot|settings|ota|reset)/],
		handler: (request) => {
			if (request.path === "/shelly")
				return json({
					type: "SHPLG-S",
					mac: "A4CF12000001",
					auth: false,
					fw: "20230913-114008/v1.14.0-gcb84623",
					num_outputs: 1,
				});
			if (request.path.startsWith("/relay/"))
				return json({
					ison: request.query.get("turn") !== "off",
					has_timer: false,
				});
			if (request.path === "/")
				return page("Shelly Plug S", '<div id="app">Shelly Plug S</div>');
			return notFound();
		},
	};
}

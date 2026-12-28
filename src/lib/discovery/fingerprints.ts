import type { Driver } from "#/lib/adapters/providers";
import { driverLabels } from "#/lib/adapters/providers";
import { htmlTitle } from "./text";
import type { HttpReply } from "./transport";
import type { ServiceId, UnsupportedService } from "./types";

/** A reply prepared once for every rule: lowercase headers, title and parsed JSON when it is JSON. */
export interface ParsedReply {
	status: number;
	headers: Record<string, string>;
	/** The body with API keys blanked; never stored. */
	body: string;
	/** body without its <title>, so a word rule never re-counts the title. */
	untitled: string;
	title?: string;
	json?: unknown;
}

/**
 * apiKey, api_key or api-key in any letter case, quoted or not (also HTML- or backslash-
 * escaped), then ":" or "=". Servarr apps with local authentication off embed theirs in "/".
 */
const apiKeyName =
	/api[_-]?key(?:\\?["'`]|&quot;|&#0*3[49];|&apos;)?\s*[:=]\s*/gi;
const quotes = [
	'\\"',
	"\\'",
	"&quot;",
	"&#34;",
	"&#39;",
	"&apos;",
	'"',
	"'",
	"`",
];

/** How far the value at i runs: to its closing quote or bracket, else the next delimiter. */
function valueEnd(body: string, i: number): { end: number; blank: string } {
	const quote = quotes.find((q) => body.startsWith(q, i));
	if (quote) {
		const close = body.indexOf(quote, i + quote.length);
		return {
			end: close < 0 ? body.length : close + quote.length,
			blank: quote + quote,
		};
	}
	const open = body[i];
	if (open === "[" || open === "{") {
		const close = open === "[" ? "]" : "}";
		let depth = 0;
		let inString: string | undefined;
		for (let j = i; j < body.length; j++) {
			const ch = body[j];
			if (inString) {
				if (ch === "\\") j++;
				else if (ch === inString) inString = undefined;
			} else if (ch === '"' || ch === "'" || ch === "`") inString = ch;
			else if (ch === open) depth++;
			else if (ch === close && --depth === 0)
				return { end: j + 1, blank: open + close };
		}
		return { end: body.length, blank: open + close };
	}
	const rest = /^[^\s,;}\]&<>"'`\\]*/.exec(body.slice(i));
	return { end: i + (rest?.[0].length ?? 0), blank: "" };
}

/**
 * Blank every API key value in a raw body: quoted, escaped, nested, cut off by the size cap,
 * or an input element's value. A value is removed up to its end even without a closing quote.
 */
export function redactSecrets(body: string): string {
	const inputs = body.replace(/<input\b[^>]*>?/gi, (tag) =>
		/api[_-]?key/i.test(tag)
			? tag.replace(/(\bvalue\s*=\s*)(?:"[^"]*"?|'[^']*'?|[^\s>]*)/gi, '$1""')
			: tag,
	);
	let out = "";
	let last = 0;
	for (const match of inputs.matchAll(apiKeyName)) {
		const start = (match.index ?? 0) + match[0].length;
		if (start < last) continue;
		const { end, blank } = valueEnd(inputs, start);
		out += inputs.slice(last, start) + blank;
		last = end;
	}
	return dropEncodedKeys(out + inputs.slice(last));
}

/** One character of a line with entities, \\u, \\x and %XX escapes decoded. */
function decodeAt(line: string, i: number): { ch: string; next: number } {
	const entity = /^&(?:#x([0-9a-f]+)|#(\d+)|(quot|apos|amp|gt|lt));/i.exec(
		line.slice(i, i + 12),
	);
	if (entity) {
		const named: Record<string, string> = {
			quot: '"',
			apos: "'",
			amp: "&",
			gt: ">",
			lt: "<",
		};
		const ch = entity[3]
			? (named[entity[3].toLowerCase()] ?? "")
			: String.fromCharCode(
					entity[1] ? Number.parseInt(entity[1], 16) : Number(entity[2]),
				);
		return { ch, next: i + entity[0].length };
	}
	const escaped = /^(?:\\u([0-9a-f]{4})|\\x([0-9a-f]{2})|%([0-9a-f]{2}))/i.exec(
		line.slice(i, i + 6),
	);
	if (escaped)
		return {
			ch: String.fromCharCode(
				Number.parseInt(escaped[1] ?? escaped[2] ?? escaped[3] ?? "", 16),
			),
			next: i + escaped[0].length,
		};
	return { ch: line[i] ?? "", next: i + 1 };
}

/**
 * The fallback for any form the pass above does not parse (encoded quotes or separators,
 * PHP "=>", joined strings): where an apiKey-like name is still followed by a separator and
 * a value, the rest of that line is dropped. Nothing a rule needs comes after a key.
 */
function dropEncodedKeys(body: string): string {
	return body
		.split(/(\r?\n|\r)/)
		.map((line) => {
			// The line without quotes, spaces, "+" and backslashes, escapes decoded; at[k] is
			// where squashed[k] starts in the line.
			let squashed = "";
			const at: number[] = [];
			for (let i = 0; i < line.length; ) {
				const { ch, next } = decodeAt(line, i);
				if (!/[\s"'`+\\]/.test(ch)) {
					squashed += ch;
					at.push(i);
				}
				i = next;
			}
			for (const match of squashed.matchAll(/api[_-]?key[:=]>?/gi)) {
				const k = (match.index ?? 0) + match[0].length;
				// A value already blanked: nothing, or [] or {}, before a delimiter or the end.
				const rest = squashed.slice(k);
				if (/^(?:\[\]|\{\})?(?:[,;}\]&)<]|$)/.test(rest)) continue;
				const end = at[k] ?? line.length;
				return line.slice(0, end);
			}
			return line;
		})
		.join("");
}

export function parseReply(reply: HttpReply): ParsedReply {
	const headers: Record<string, string> = {};
	for (const [k, v] of Object.entries(reply.headers))
		headers[k.toLowerCase()] = v;
	// Before anything reads it: every rule, the title reader and JSON.parse see the redacted body.
	const body = redactSecrets(reply.body);
	let json: unknown;
	const trimmed = body.trimStart();
	if (!reply.truncated && (trimmed.startsWith("{") || trimmed.startsWith("[")))
		try {
			json = JSON.parse(body);
		} catch {
			json = undefined;
		}
	return {
		status: reply.status,
		headers,
		body,
		untitled: body.replace(/<title[^>]*>[\s\S]*?<\/title>/gi, ""),
		title: htmlTitle(body),
		json,
	};
}

/**
 * One piece of positive evidence. test returns the matched text (still untrusted) or null.
 * rule is fixed text for the evidence list; weight is how strongly a match alone identifies.
 */
export interface Rule {
	path: string;
	rule: string;
	weight: number;
	/**
	 * Protocol-specific evidence (a JSON shape, a header, an API answer or a structural
	 * marker) rather than a title or a word that any page could contain.
	 */
	specific?: boolean;
	/** A title or a word: however many paths it matches, it counts as one sign. */
	page?: boolean;
	/** A header the server sends on every path: still evidence on an answer to any path. */
	anyPath?: boolean;
	/**
	 * Names the reverse proxy that forwards, never the app behind it: no evidence for a name
	 * the proxy routes, and none on its own address once anything else is proven there.
	 */
	forwarder?: boolean;
	test(reply: ParsedReply): string | null;
}

export interface Fingerprint {
	service: ServiceId;
	label: string;
	driver: Driver | null;
	/** Ports the service listens on by default; its specific paths are probed only there. */
	ports: readonly number[];
	needsCredential: boolean;
	rules: readonly Rule[];
	/** Paths whose rules must all hit before the service is proven, whatever else matched. */
	requires?: readonly string[];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};

function title(path: string, pattern: RegExp, weight = 0.7): Rule {
	return {
		path,
		rule: `page title matches ${pattern.source}`,
		weight,
		page: true,
		test: (r) => (r.title && pattern.test(r.title) ? r.title : null),
	};
}

function body(
	path: string,
	pattern: RegExp,
	weight = 0.8,
	specific = false,
): Rule {
	return {
		path,
		rule: `${path} body contains ${pattern.source}`,
		weight,
		specific,
		page: !specific,
		test: (r) => pattern.exec(r.untitled)?.[0] ?? null,
	};
}

function header(
	path: string,
	name: string,
	pattern: RegExp,
	weight = 0.8,
): Rule {
	return {
		path,
		rule: `${name} header matches ${pattern.source}`,
		weight,
		specific: true,
		anyPath: true,
		test: (r) => {
			const value = r.headers[name];
			return value !== undefined && pattern.test(value) ? value : null;
		},
	};
}

function json(
	path: string,
	rule: string,
	pick: (j: Json) => unknown,
	weight = 0.85,
): Rule {
	return {
		path,
		rule,
		weight,
		specific: true,
		test: (r) => {
			if (r.status < 200 || r.status >= 500 || r.json === undefined)
				return null;
			const value = pick(obj(r.json));
			return value === undefined || value === null || value === false
				? null
				: String(value);
		},
	};
}

/** The Servarr apps embed window.<Name> config in the root page. */
/**
 * Servarr apps: forms login is the default, so "/" is a 302 to /login ("Login - Sonarr").
 * A claim needs what a look-alike cannot give together: the exact anonymous /ping answer and
 * the API refusing a request without a key.
 */
function servarr(
	driver: Driver,
	name: string,
	port: number,
	api: "v1" | "v3",
): Fingerprint {
	const status = `/api/${api}/system/status`;
	return {
		service: driver,
		label: driverLabels[driver],
		driver,
		ports: [port],
		needsCredential: true,
		requires: ["/ping", status],
		rules: [
			body("/", new RegExp(`window\\.${name}\\s*=`), 0.9, true),
			title("/", new RegExp(`^${name}$`, "i")),
			title("/login", new RegExp(`^Login - ${name}$`, "i"), 0.8),
			{
				path: "/ping",
				rule: 'anonymous /ping answers exactly {"status":"OK"}',
				weight: 0.4,
				specific: true,
				test: (r) =>
					r.status === 200 &&
					JSON.stringify(r.json) === JSON.stringify({ status: "OK" })
						? "OK"
						: null,
			},
			{
				path: status,
				rule: `${status} refuses a request without a key`,
				weight: 0.4,
				specific: true,
				test: (r) => (r.status === 401 ? "401" : null),
			},
		],
	};
}

function unsupported(
	service: UnsupportedService,
	label: string,
	ports: readonly number[],
	rules: Rule[],
): Fingerprint {
	return { service, label, driver: null, ports, needsCredential: false, rules };
}

function supported(
	driver: Driver,
	ports: readonly number[],
	needsCredential: boolean,
	rules: Rule[],
): Fingerprint {
	return {
		service: driver,
		label: driverLabels[driver],
		driver,
		ports,
		needsCredential,
		rules,
	};
}

/** Overseerr and its fork Jellyseerr answer GET /api/v1/status without a key. */
const seerrStatus: Rule = json(
	"/api/v1/status",
	"Overseerr-style status API",
	(j) => (typeof j.version === "string" && "commitTag" in j ? j.version : null),
	0.5,
);

/** Caddy's admin API: GET /reverse_proxy/upstreams, a read-only status list (caddyserver.com/docs/api). */
const caddyUpstreams: Rule = {
	path: "/reverse_proxy/upstreams",
	rule: "Caddy admin API lists reverse-proxy upstreams",
	weight: 0.7,
	specific: true,
	test: (r) =>
		r.status === 200 &&
		Array.isArray(r.json) &&
		r.json.every(
			(u) =>
				typeof u === "object" && u !== null && "address" in u && "fails" in u,
		)
			? "upstreams"
			: null,
};

/*
 * What proves each driver when its web page is the same on every path (a single-page app,
 * or a login page shown for any URL). Such a page proves nothing: the impossible-path check
 * discards it, and titles and words count once. Every new driver must name its proof here:
 * an answer the app itself gives without a key, read only, checked in its docs or source.
 *
 * technitium      /api/zones/list answers invalid-token with an errorMessage
 * pihole          /api/auth reports the session state and the time taken
 * adguard         /login.html serves AdGuard Home's public legacy or client_v2 login markup;
 *                 /control/status returns ServerStatus JSON when authentication is off
 * npm             /api/ answers status OK with a version
 * caddy           /reverse_proxy/upstreams on the admin API (never /config/); the Server
 *                 header alone is a proxy with no driver
 * traefik         /api/version reports Version and Codename
 * docker          /version with ApiVersion and the api-version header
 * beszel          / titles Beszel and /api/health answers PocketBase healthy JSON
 * radarr, sonarr,
 * lidarr, prowlarr  the exact /ping and a 401 on /api/v3 or /api/v1; which app it is comes
 *                 from its own title or words, never from the port, else only possible
 * bazarr          the key-less /api/system/ping and a 401 on /api/system/status
 * overseerr       /api/v1/status and public settings without Jellyseerr's mediaServerType
 * plex            /identity with X-Plex-Protocol and a MediaContainer machineIdentifier
 * tautulli        /api/v2 answers that its apikey is required
 * home-assistant  /manifest.json names Home Assistant
 * sabnzbd         mode=version and the fixed "API Key Required" refusal of a key-less read
 * nzbget          WWW-Authenticate with realm NZBGet
 * jellyfin        /System/Info/Public names Jellyfin Server
 * qbittorrent     the sign-in page with its own icon files
 * synology        query.cgi lists SYNO.API.Auth
 * ugreen          "/" redirects to /desktop/?os=ugospro, which names UGOSLauncher or ugosAppId
 * tailscale       never found by a scan
 */

/**
 * Every service the hub recognizes. Each needs positive evidence specific to it: a generic
 * page, a bare 200 or an open port alone never matches.
 */
export const fingerprints: readonly Fingerprint[] = [
	supported("technitium", [5380], true, [
		// Without a token the API answers HTTP 200 with status "invalid-token" (APIDOCS.md).
		json(
			"/api/zones/list",
			"Technitium API asks for a token",
			(j) =>
				j.status === "invalid-token" && typeof j.errorMessage === "string"
					? "invalid-token"
					: null,
			0.85,
		),
		title("/", /Technitium DNS Server/i, 0.85),
		body("/", /Technitium/, 0.6),
	]),
	supported("pihole", [80, 443, 8080], true, [
		title("/admin/", /Pi-hole/i, 0.85),
		// v6 sends /admin/ on to its login page, titled "Pi-hole <host>".
		title("/admin/login", /^Pi-hole\b/i, 0.8),
		// FTL's GET /api/auth reports the session state, with the time the request took.
		json(
			"/api/auth",
			"Pi-hole v6 FTL auth API reports a session",
			(j) =>
				typeof obj(j.session).valid === "boolean" && typeof j.took === "number"
					? "session"
					: null,
			0.85,
		),
	]),
	supported("npm", [81], true, [
		title("/", /Nginx Proxy Manager/i, 0.8),
		json(
			"/api/",
			"NPM API reports status and version",
			(j) =>
				j.status === "OK" && typeof obj(j.version).major === "number"
					? `v${String(obj(j.version).major)}`
					: null,
			0.85,
		),
	]),
	// Caddy is connected only through its admin API. Never /config/: it can hold secrets;
	// the documented upstream list carries addresses and counters only.
	{
		...supported("caddy", [2019, 80, 443], false, [
			{ ...header("/", "server", /^Caddy\b/, 0.85), forwarder: true },
			caddyUpstreams,
		]),
		requires: ["/reverse_proxy/upstreams"],
	},
	// Seen only by its header: a reverse proxy with nothing to connect to.
	{
		service: "caddy",
		label:
			"Caddy reverse proxy (admin API not reachable: by default it listens on localhost only)",
		driver: null,
		ports: [80, 443],
		needsCredential: false,
		rules: [{ ...header("/", "server", /^Caddy\b/, 0.85), forwarder: true }],
	},
	supported("docker", [2375, 2376, 2377], false, [
		header("/version", "api-version", /^\d+\.\d+$/, 0.7),
		json(
			"/version",
			"Docker Engine API version object",
			(j) =>
				typeof j.ApiVersion === "string" && typeof j.Version === "string"
					? j.ApiVersion
					: null,
			0.9,
		),
	]),
	// Tailscale is read from its cloud API; tailscaled exposes nothing over LAN TCP.
	supported("tailscale", [], true, []),
	servarr("radarr", "Radarr", 7878, "v3"),
	servarr("sonarr", "Sonarr", 8989, "v3"),
	servarr("lidarr", "Lidarr", 8686, "v1"),
	servarr("prowlarr", "Prowlarr", 9696, "v1"),
	{
		...supported("bazarr", [6767], true, [
			// Every Servarr app answers {"status":"OK"} somewhere: weight, not proof.
			{
				...json(
					"/api/system/ping",
					"Bazarr ping API answers",
					(j) => (j.status === "OK" ? "OK" : null),
					0.5,
				),
				specific: false,
			},
			// A key-less ping under /api next to an API that refuses: Servarr refuses both.
			{
				path: "/api/system/status",
				rule: "/api/system/status refuses a request without a key",
				weight: 0.3,
				specific: true,
				test: (r) => (r.status === 401 ? "401" : null),
			},
			title("/", /^Bazarr$/i, 0.8),
			body("/", /bazarr/i, 0.5),
		]),
		requires: ["/api/system/ping", "/api/system/status"],
	},
	// Its web app is the same on every path: the key-less status and public settings prove it
	// (api-docs.overseerr.dev). Overseerr is Plex-only; Jellyseerr adds mediaServerType.
	{
		...supported("overseerr", [5055], true, [
			title("/", /^Overseerr$/i, 0.8),
			seerrStatus,
			json(
				"/api/v1/settings/public",
				"public settings without Jellyseerr's media-server fields",
				(j) =>
					typeof j.initialized === "boolean" &&
					!("mediaServerType" in j) &&
					!("jellyfinServerName" in j)
						? "overseerr"
						: null,
				0.5,
			),
		]),
		requires: ["/api/v1/status", "/api/v1/settings/public"],
	},
	supported("plex", [32400], true, [
		header("/identity", "x-plex-protocol", /\d/, 0.8),
		body("/identity", /<MediaContainer[^>]*machineIdentifier="/, 0.85, true),
	]),
	supported("tautulli", [8181], true, [
		// API v2 without a key answers 401 with this fixed message (plexpy/api2.py).
		json(
			"/api/v2",
			"Tautulli API v2 asks for its apikey",
			(j) => {
				const message = obj(j.response).message;
				return typeof message === "string" &&
					/apikey is required/i.test(message)
					? "apikey required"
					: null;
			},
			0.85,
		),
		title("/", /Tautulli/i, 0.8),
		title("/auth/login", /^Tautulli\b/i, 0.8),
		body("/", /tautulli/i, 0.4),
	]),
	supported("home-assistant", [8123], true, [
		title("/", /^Home Assistant$/i, 0.8),
		json(
			"/manifest.json",
			"web manifest names Home Assistant",
			(j) => (j.name === "Home Assistant" ? j.name : null),
			0.85,
		),
	]),
	// The version needs no key and a read without one is refused with a fixed message
	// (sabnzbd.org/wiki/configuration/4.3/api); mode=queue only reads.
	{
		...supported("sabnzbd", [8080, 8090], true, [
			title("/", /SABnzbd/i, 0.8),
			json(
				"/api?mode=version&output=json",
				"SABnzbd version API",
				(j) => (typeof j.version === "string" ? j.version : null),
				0.5,
			),
			json(
				"/api?mode=queue&output=json",
				"SABnzbd refuses a read without its key",
				(j) =>
					j.status === false && j.error === "API Key Required"
						? "API Key Required"
						: null,
				0.6,
			),
		]),
		requires: ["/api?mode=version&output=json", "/api?mode=queue&output=json"],
	},
	supported("nzbget", [6789], true, [
		header("/", "www-authenticate", /realm="?NZBGet/i, 0.9),
		title("/", /NZBGet/i, 0.8),
	]),
	supported("synology", [5000, 5001], true, [
		json(
			"/webapi/query.cgi?api=SYNO.API.Info&version=1&method=query&query=SYNO.API.Auth",
			"Synology DSM API info lists SYNO.API.Auth",
			(j) =>
				obj(j.data)["SYNO.API.Auth"] !== undefined ? "SYNO.API.Auth" : null,
			0.9,
		),
		title("/", /Synology/i, 0.6),
	]),
	// UGOS Pro, read without signing in: "/" redirects to its launcher, which names itself.
	// The redirect is never followed; the launcher path is asked on the same address.
	{
		...supported("ugreen", [9999, 9443], true, [
			{
				path: "/",
				rule: "/ redirects to the UGOS Pro desktop launcher",
				weight: 0.6,
				specific: true,
				test: (r) =>
					r.status >= 300 &&
					r.status < 400 &&
					r.headers.location === "/desktop/?os=ugospro"
						? r.headers.location
						: null,
			},
			body("/desktop/?os=ugospro", /UGOSLauncher|ugosAppId/, 0.8, true),
			title("/", /UGREEN|UGOS/i, 0.7),
			body("/", /UGOS(?: Pro)?|UGREEN/, 0.6),
		]),
		requires: ["/", "/desktop/?os=ugospro"],
	},
	supported("adguard", [3000, 80], true, [
		title("/", /AdGuard Home/i, 0.75),
		// Legacy client/public/login.html and client_v2/public/login.html (v0.107.79+) are public;
		// /control/status and unknown private paths require auth when users are configured.
		{
			path: "/login.html",
			rule: "/login.html serves AdGuard Home legacy login assets (#67B279 mask-icon and touch icon)",
			weight: 0.85,
			specific: true,
			test: (r) =>
				r.status === 200 &&
				/<link\b[^>]*href=["']assets\/safari-pinned-tab\.svg["'][^>]*color=["']#67B279["']/i.test(
					r.untitled,
				) &&
				/href=["']assets\/apple-touch-icon-180x180\.png["']/i.test(r.untitled)
					? "safari-pinned-tab.svg#67B279"
					: null,
		},
		{
			path: "/login.html",
			rule: "/login.html serves AdGuard Home client_v2 login assets",
			weight: 0.85,
			specific: true,
			test: (r) =>
				r.status === 200 &&
				r.title?.trim() === "Login" &&
				/href=["']assets\/apple-touch-icon\.png["']/i.test(r.untitled) &&
				/href=["']assets\/favicon\.svg["']/i.test(r.untitled) &&
				/href=["']assets\/favicon\.ico["']/i.test(r.untitled)
					? "client_v2 apple-touch-icon.png and favicons"
					: null,
		},
		json(
			"/control/status",
			"AdGuard Home status API",
			(j) =>
				typeof j.protection_enabled === "boolean" &&
				typeof j.running === "boolean"
					? String(j.version ?? "running")
					: null,
			0.9,
		),
	]),
	{
		...supported("traefik", [8080], false, [
			json(
				"/api/version",
				"Traefik version API",
				(j) =>
					typeof j.Version === "string" && "Codename" in j ? j.Version : null,
				0.9,
			),
			title("/dashboard/", /Traefik/i, 0.7),
		]),
		requires: ["/api/version"],
	},
	{
		...supported("beszel", [8090], true, [
			title("/", /^Beszel$/i, 0.75),
			json(
				"/api/health",
				"Beszel PocketBase health API",
				(j) =>
					j.code === 200 && j.message === "API is healthy." ? "healthy" : null,
				0.5,
			),
		]),
		requires: ["/", "/api/health"],
	},
	supported("jellyfin", [8096, 8920], true, [
		json(
			"/System/Info/Public",
			"public system info names Jellyfin",
			(j) =>
				typeof j.ProductName === "string" && /Jellyfin/.test(j.ProductName)
					? j.ProductName
					: null,
			0.9,
		),
		title("/", /^Jellyfin$/i, 0.7),
	]),
	unsupported(
		"emby",
		"Emby",
		[8096, 8920],
		[
			json(
				"/System/Info/Public",
				"public system info names Emby",
				(j) =>
					typeof j.ProductName === "string" && /Emby/.test(j.ProductName)
						? j.ProductName
						: null,
				0.9,
			),
			title("/", /^Emby$/i, 0.7),
		],
	),
	unsupported(
		"portainer",
		"Portainer",
		[9000, 9443],
		[
			json(
				"/api/status",
				"Portainer status API",
				(j) =>
					typeof j.Version === "string" && "InstanceID" in j ? j.Version : null,
				0.85,
			),
			title("/", /Portainer/i, 0.7),
		],
	),
	unsupported(
		"proxmox",
		"Proxmox VE",
		[8006],
		[
			header("/", "server", /pve-api-daemon/i, 0.9),
			title("/", /Proxmox Virtual Environment/i, 0.85),
		],
	),
	unsupported("truenas", "TrueNAS", [80, 443], [title("/", /TrueNAS/i, 0.8)]),
	unsupported(
		"unraid",
		"Unraid",
		[80, 443],
		[title("/", /Unraid/i, 0.75), body("/", /unraid/i, 0.4)],
	),
	supported("unifi", [8443, 443], true, [
		title("/", /UniFi/i, 0.8),
		// A UniFi OS console refuses UniFi Network's API without a key; its page says little more than its name.
		{
			path: "/proxy/network/integration/v1/sites",
			rule: "UniFi Network's API refuses a request without a key",
			weight: 0.4,
			specific: true,
			test: (r) => (r.status === 401 ? "401" : null),
		},
		json(
			"/status",
			"UniFi status reports a server version",
			(j) => {
				const v = obj(j.meta).server_version;
				return typeof v === "string" ? v : null;
			},
			0.85,
		),
	]),
	supported("opnsense", [80, 443], true, [
		title("/", /OPNsense/i, 0.7),
		// opnsense/core authgui.inc: the login form and the product link below it.
		{
			path: "/",
			rule: "/ serves the OPNsense login form",
			weight: 0.7,
			specific: true,
			test: (r) =>
				r.status === 200 &&
				/\bid="usernamefld"/.test(r.untitled) &&
				/>\s*OPNsense\s*<\/a>/.test(r.untitled)
					? "usernamefld, OPNsense"
					: null,
		},
	]),
	unsupported(
		"grafana",
		"Grafana",
		[3000],
		[
			json(
				"/api/health",
				"Grafana health API",
				(j) =>
					typeof j.version === "string" && "database" in j ? j.version : null,
				0.85,
			),
			title("/", /^Grafana$/i, 0.7),
		],
	),
	unsupported(
		"immich",
		"Immich",
		[2283],
		[
			json(
				"/api/server/ping",
				"Immich ping answers pong",
				(j) => (j.res === "pong" ? "pong" : null),
				0.7,
			),
			title("/", /Immich/i, 0.75),
		],
	),
	supported("qbittorrent", [8080, 8090], true, [
		title("/", /qBittorrent/i, 0.85),
		// Its own sign-in page (src/webui/www/public/index.html).
		body("/", /images\/qbittorrent(?:32|-tray)\./, 0.9, true),
	]),
	unsupported(
		"transmission",
		"Transmission",
		[9091],
		[
			header(
				"/transmission/rpc",
				"x-transmission-session-id",
				/^[A-Za-z0-9]+$/,
				0.95,
			),
			title("/transmission/web/", /Transmission/i, 0.7),
		],
	),
	{
		...unsupported(
			"jellyseerr",
			"Jellyseerr",
			[5055],
			[
				title("/", /^Jellyseerr$/i, 0.85),
				seerrStatus,
				json(
					"/api/v1/settings/public",
					"public settings name Jellyseerr's media server type",
					(j) => (typeof j.mediaServerType === "number" ? "jellyseerr" : null),
					0.5,
				),
			],
		),
		requires: ["/api/v1/status", "/api/v1/settings/public"],
	},
];

/** The code-owned fingerprint for an id, or undefined: probes never take free paths. */
export function fingerprintById(id: string): Fingerprint | undefined {
	return fingerprints.find((fp) => fp.service === id);
}

/** A service is claimed only at or above this confidence. */
export const claimThreshold = 0.6;

/**
 * Paths to fetch on one open port: "/" always, then each path of a fingerprint that
 * either listens on this port by default or already matched something on "/"; on a port
 * the owner or a connection named (every), each path of every fingerprint.
 */
export function probePaths(
	port: number,
	root?: ParsedReply,
	only?: Fingerprint,
	every = false,
): string[] {
	const paths = new Set<string>(["/"]);
	if (only) {
		for (const r of only.rules) paths.add(r.path);
		return [...paths];
	}
	for (const fp of fingerprints) {
		const hinted =
			root !== undefined &&
			fp.rules.some((r) => r.path === "/" && r.test(root) !== null);
		if (!every && !fp.ports.includes(port) && !hinted) continue;
		for (const r of fp.rules) paths.add(r.path);
	}
	return [...paths];
}

export interface Match {
	fingerprint: Fingerprint;
	confidence: number;
	hits: { rule: Rule; path: string; value: string }[];
	/**
	 * Enough to claim the driver: always for a service that needs no credential, else one
	 * protocol-specific hit or two independent ones (a word rule never re-reads the title).
	 */
	proven: boolean;
}

/** Score every fingerprint against the replies. Confidence combines rules as 1 - Π(1 - w). */
export function scoreReplies(
	replies: ReadonlyMap<string, ParsedReply>,
	/** Paths whose answer equals the one for an impossible path: only anyPath rules count. */
	sameAsUnknown: ReadonlySet<string> = new Set(),
): Match[] {
	const matches: Match[] = [];
	for (const fingerprint of fingerprints) {
		const hits: Match["hits"] = [];
		for (const rule of fingerprint.rules) {
			const reply = replies.get(rule.path);
			const value =
				reply && (rule.anyPath || !sameAsUnknown.has(rule.path))
					? rule.test(reply)
					: null;
			if (value !== null) hits.push({ rule, path: rule.path, value });
		}
		if (!hits.length) continue;
		const confidence =
			1 - hits.reduce((rest, hit) => rest * (1 - hit.rule.weight), 1);
		const proven =
			(fingerprint.requires ?? []).every((path) =>
				hits.some((hit) => hit.path === path),
			) &&
			(!fingerprint.needsCredential ||
				hits.some((hit) => hit.rule.specific) ||
				hits.filter((hit) => !hit.rule.page).length +
					(hits.some((hit) => hit.rule.page) ? 1 : 0) >=
					2);
		matches.push({ fingerprint, confidence, hits, proven });
	}
	return matches.sort((a, b) => b.confidence - a.confidence);
}

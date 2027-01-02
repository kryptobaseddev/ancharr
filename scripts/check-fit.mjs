#!/usr/bin/env node
// Text that does not fit: on every page and in every size a widget can have, in the real build with
// long names. Sample data and mocks only; nothing leaves this computer.
// FIT_CHECK_ONLY=chromium-820 runs the parts whose name contains that text; FIT_CHECK_PART=1/2 every second part.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const playwright = createRequire(import.meta.url)(process.env.ANCHARR_PLAYWRIGHT ?? "playwright-core");
const port = await new Promise((resolve, reject) => {
	const server = net.createServer().once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address();
		server.close(() => resolve(port));
	});
});
const base = "http://localhost:" + port;
const shots = path.join(root, ".output", "fit-shots");
mkdirSync(shots, { recursive: true });
const temporary = mkdtempSync(path.join(root, ".output", "fit-browser-"));
const server = spawn(process.execPath, [path.join(root, ".output/server/index.mjs")], {
	cwd: temporary,
	stdio: "ignore",
	env: {
		PATH: process.env.PATH,
		HOME: temporary,
		NODE_ENV: "production",
		DATABASE_URL: path.join(temporary, "ancharr.db"),
		ANCHARR_KB_DIR: path.join(temporary, "kb"),
		BETTER_AUTH_URL: base,
		BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
		PORT: String(port),
		NITRO_HOST: "127.0.0.1",
		ANCHARR_HIBP_MODE: "disabled",
		ANCHARR_FIRST_RUN: "true",
	},
});

const now = new Date().toISOString();
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const long = "Living room media and backup server on the second shelf";
const provider = (id, driver, name, items, reading = {}) => ({
	id,
	driver,
	name,
	baseUrl: "https://" + id + ".long-internal-name.home.example:8443",
	updatedAt: now,
	schedule: { intervalMinutes: 15, nextAt: ago(-10), failures: 0 },
	lastOkAt: now,
	reading: { ok: true, checkedAt: ago(4), detail: items.length + " items reported.", trigger: "scheduled", items, ...reading },
});
const item = (id, kind, name, status, rest = {}) => ({ id, kind, name, status, ...rest });
const history = (scale) => Array.from({ length: 61 }, (_, index) => Math.round(120 + scale * Math.sin(index / 5)).toString(16).padStart(2, "0")).join("");
const rates = {
	networkAt: ago(1),
	networkUploadBytesPerSecond: "1843200",
	networkDownloadBytesPerSecond: "98304000",
	networkHistoryAt: ago(1),
	networkUploadHistory: history(20),
	networkDownloadHistory: history(90),
};
const apps = ["Plex", "Jellyfin", "Sonarr", "Radarr", "Technitium", "Caddy", "SABnzbd", "qBittorrent", "Home Assistant Supervised", "Paperless-ngx document archive", "Vaultwarden", "Nginx Proxy Manager"];
/** A home with everything in it; without its NAS the storage card shows the devices instead. */
const home = (nas) => {
	const hosts = [
		...(nas
			? [
					{
						id: "nas",
						name: "Media NAS",
						role: "Storage and Docker",
						os: "UGREEN DXP8800 Plus",
						ip: "192.168.100.142",
						status: "degraded",
						url: "https://nas.home.example",
						volumes: [
							{ name: "Media and backups", capacity: "32 TB", raid: "RAID 6", state: "healthy" },
							{ name: "Fast volume", capacity: "4 TB", raid: "RAID 1", state: "Degraded" },
						],
						drives: Array.from({ length: 8 }, (_, index) => ({ bay: String(index + 1).padStart(2, "0"), model: "WD Red Plus WD120EFBX", serial: "SAMPLE-0" + index, size: "12 TB", pool: "Media", status: index === 2 ? "Failed" : "healthy" })),
					},
				]
			: []),
		{ id: "server", name: long, role: "Application server", os: "Debian 13", ip: "192.168.100.120", status: "online" },
		{ id: "gateway", name: "Gateway", role: "Private proxy", ip: "192.168.100.110", status: "online" },
		{ id: "ap", name: "Access point upstairs hallway", role: "Access point", ip: "192.168.100.103", status: "offline" },
		{ id: "printer", name: "Printer", role: "Printer", ip: "192.168.100.231" },
		{ id: "v6", name: "workstation-long-hostname.lan.home.example", role: "Workstation", ip: "fd12:3456:789a:1:1234:5678:9abc:def0", status: "online" },
	];
	const services = apps.map((name, index) => {
		const id = name.toLowerCase().replace(/[^a-z]+/g, "-");
		return { id, name, category: ["Media", "Media", "Automation", "Automation", "DNS", "Proxy", "Downloads", "Downloads"][index] ?? "Tools", host: index % 2 ? "server" : hosts[0].id, ip: "192.168.100.120", port: 8000 + index, domain: id + ".home.example", container: id, url: "https://" + id + ".home.example", desc: "Runs in Docker." };
	});
	const streams = [
		item("plex:stream:1", "stream", "The Lord of the Rings: The Fellowship of the Ring (Extended Edition)", "Playing", { detail: "Movie · 3840×2160 · Living room television", progress: 61 }),
		item("plex:stream:2", "stream", "Arrival", "Paused", { detail: "Movie", progress: 12 }),
	];
	const transfers = (prefix, count) => [
		item(prefix + ":queue", "service", "Download queue", "Downloading", { detail: count + " jobs · 0 warnings" }),
		...["The.Example.Documentary.Series.S02E07.2160p.WEB-DL.DDP5.1.HDR.HEVC", "Concert.2026.FLAC", "Example Show"].slice(0, count).map((name, index) =>
			item(prefix + ":transfer:" + index, "transfer", name, ["Downloading", "Paused", "Stalled"][index], { detail: "41.4 GB · 01:09:12", progress: [72, 35, 4][index], labels: { size: "41.4 GB", timeLeft: "1:09:12" } })),
	];
	const certificates = { certificate: { expiresAt: ago(-60 * 24 * 40), renewed: true } };
	const providers = [
		provider("plex", "plex", "Plex in the living room", [...streams, item("plex:library:1", "library", "Movies and documentaries", "12,482 items")]),
		provider("tautulli", "tautulli", "Tautulli", [item("t:a:1", "activity", "Andor — Season 2, Episode 7: Messenger", "Watched", { detail: "Someone with a long display name · Apple TV", labels: { at: ago(130) } })]),
		provider("sab", "sabnzbd", "Main SABnzbd", transfers("sabnzbd", 3)),
		provider("qbit", "qbittorrent", "qBittorrent over VPN", transfers("qbittorrent", 2)),
		provider("sonarr", "sonarr", "Sonarr", [
			item("sonarr:missing", "missing", "Missing episodes", "14 missing"),
			item("sonarr:up:1", "upcoming", "A Very Long Series Title With Many Words — S04E11", "Upcoming", { detail: "Tomorrow", labels: { at: ago(-1500) } }),
		]),
		provider("seerr", "overseerr", "Seerr", [item("overseerr:request:9", "request", "The Example Film With A Long Name", "Pending", { detail: "Movie · 2026", labels: { mediaType: "movie", tmdbId: "9" } })]),
		provider("dns", "technitium", "Technitium DNS", apps.map((name, index) => item("dns:" + index, "dns", name.toLowerCase().replace(/[^a-z]+/g, "-") + ".long-internal-name.home.example", "local", { detail: "192.168.100.110", labels: { type: "A" } })), certificates),
		provider("npm", "npm", "Nginx Proxy Manager", apps.map((name, index) => item("route:" + index, "route", name.toLowerCase().replace(/[^a-z]+/g, "-") + ".long-internal-name.home.example", index === 4 ? "disabled" : "enabled", { detail: "http://192.168.100.120:" + (8000 + index), labels: { upstream: "http://192.168.100.120:" + (8000 + index), tls: "true", accessListId: "1", accessList: "Only the home network" } }))),
		provider("docker", "docker", "Docker on the application server", apps.map((name, index) => {
			const id = name.toLowerCase().replace(/[^a-z]+/g, "-");
			const state = index === 3 ? "exited" : "running";
			return item(String(index).padStart(2, "0").repeat(32), "container", id, state, { detail: "ghcr.io/example-organization/" + id + ":latest", labels: { state, health: index === 5 ? "unhealthy" : "healthy", image: "ghcr.io/example-organization/" + id + ":2026.12.1", stack: "media-and-tools", ports: "192.168.100.120:" + (8000 + index) + "->8080/tcp", cpu: "12.5", memory: "31.2", memoryBytes: "734003200" } });
		}), { vitals: { cpu: 23, memory: 61, temperature: 54 } }),
		provider("tail", "tailscale", "Tailscale", hosts.map(({ id, name }) => item("device:" + id, "device", name, "online", { detail: "100.101.102.103 · linux", labels: { type: "node" } }))),
		provider("beszel", "beszel", "Beszel", [item("system:1", "device", "Application server", "up", { detail: "CPU 23% · Memory 61% · Disk 48%", labels: rates })]),
		...(nas
			? [
					provider("syno", "synology", "UGREEN in the basement", [
						item("pool:1", "drive", "Media and backups", "Degraded", { detail: "RAID 6 · 18.4 TB of 32 TB", progress: 58, labels: { type: "pool", usedBytes: "18400000000000", totalBytes: "32000000000000" } }),
						...Array.from({ length: 8 }, (_, index) => item("disk:" + index, "drive", "Drive " + (index + 1), index === 2 ? "Failed" : "Normal", { detail: "WD120EFBX · 38 °C", labels: { type: "drive", temperatureC: String(35 + index) } })),
					], { vitals: { cpu: 12, memory: 44, temperature: 41 }, backups: [{ name: "Nightly backup to the second house", lastSuccessAt: ago(400), lastAttemptAt: ago(400) }] }),
				]
			: []),
		{
			...provider("home", "home-assistant", "Home Assistant", [
				item("home-assistant:count:light", "device", "Lights", "12 reported"),
				...["Living room ceiling lamp above the dining table", "Desk", "Hallway"].map((name, index) => item("home-assistant:entity:light.l" + index, "device", name, index % 2 ? "off" : "on", { detail: "light", labels: { room: "Living room and kitchen" } })),
				item("home-assistant:entity:sensor.t", "device", "Temperature in the server closet", "23.4 °C", { detail: "sensor", labels: { room: "Server closet" } }),
				item("home-assistant:scene:1", "scene", "Movie night with dimmed lights", "available"),
				item("home-assistant:room:1", "room", "Living room and kitchen", "3 devices", { labels: { area: "living" } }),
				item("home-assistant:entity:vacuum.robot", "service", "Vacuum cleaner on the first floor", "Vacuum", { detail: "Returning", labels: { domain: "vacuum", area: "living" } }),
				// These have a card of their own.
				...[
					["light.table", "Ceiling lamp above the dining table", "Light", "80%", { color: "#88c9ff" }],
					["light.hall", "Hall", "Light", "On", { without: "dimmer, color" }],
					["climate.living", "Thermostat in the living room", "Climate", "21.5°", { mode: "Heat", measured: "21.5°", wanted: "20°", range: "7° to 35°", without: "fan" }],
					["climate.pump", "Heat pump", "Climate", "22.5°", { mode: "Heat cool", measured: "22.5°", wanted: "20.5° to 24.5°", range: "7° to 35°" }],
					["lock.front", "Front door", "Lock", "Locked"],
					["lock.back", "Back door to the garden", "Lock", "Not reachable"],
					["fan.bedroom", "Fan", "Fan", "On", { speed: "67%", direction: "Reverse" }],
					["cover.blind", "Blind", "Cover", "Closed"],
					["switch.pump", "Garden pump", "Switch", "On"],
					["light.attic", "Attic", "Light"],
				].map(([id, name, status, detail, facts]) => item("home-assistant:entity:" + id, "service", name, status, { detail, labels: { domain: id.split(".")[0], area: "living", ...facts } })),
			]),
			homeStates: true,
			homeRooms: true,
		},
		{ ...provider("unifi", "unifi", "UniFi", []), reading: { ok: false, checkedAt: ago(30), detail: "The connection was refused by 192.168.100.101 on port 8443.", items: [] } },
	];
	const evidence = [{ name: "Example source", checkedAt: ago(5), freshness: "Working" }];
	const finding = (id, severity, title, detail) => ({ fingerprint: id, routine: "connection-health", severity, title, detail, subject: { type: "provider", id: "unifi", name: "UniFi" }, source: "UniFi check at " + ago(30), ask: "Why?", status: "open", acknowledged: false, firstSeen: ago(300), lastSeen: ago(5), resolvedAt: null });
	const findings = [
		finding("a", "critical", "Drive 3 of Media NAS in the basement reports a failure", "The drive in bay 03 reports Failed since the last three checks."),
		finding("b", "warning", "UniFi does not answer", "The connection was refused by 192.168.100.101 on port 8443."),
		finding("c", "info", "13 containers are not linked to a recorded service", "Link them on the Containers page."),
	];
	const open = findings.map(({ fingerprint, severity, title, detail, firstSeen, lastSeen }, index) => ({ id: fingerprint, source: "finding", area: ["storage", "network", "apps"][index], severity, title, detail, foundBy: "Connection health", condition: "open", response: index ? "none" : "acknowledged", firstSeen, lastSeen, resolvedAt: null, evidence, unknowns: ["Whether a spare drive is at hand"], suggestion: "Look at the device first.", page: ["devices", "network", "containers"][index], ask: "Why?" }));
	const review = {
		status: "critical",
		headline: "1 critical · 1 warning · 1 note",
		checkedAt: ago(5),
		open: 3,
		waiting: 2,
		areas: Object.entries({ network: "Network", storage: "Storage", apps: "Apps and containers", backups: "Backups", security: "Security", smart: "Smart home" }).map(([id, label], index) => ({ id, label, status: ["attention", "critical", "note", "partial", "unknown", "good"][index], open: index < 3 ? 1 : 0, checked: 3, total: 4, detail: "3 of 4 sources checked. No current result: Certificates and backups." })),
		items: [...open.slice(1), open[0]],
		omitted: 0,
		resolved: [{ ...open[1], id: "z", condition: "resolved", resolvedAt: ago(600) }],
		notChecked: [{ id: "n", name: "Backups of " + long, area: "backups", state: "not-run", why: "It has not run yet.", checkedAt: ago(9000) }],
		checkups: [{ id: "c1", startedAt: ago(700), status: "critical", headline: "1 critical · 1 warning · 3 of 14 sources not fully covered" }],
	};
	const routine = (id, title, rest = {}) => ({ id, title, description: "Looks at every saved reading and reports what changed since the last time.", category: "health", enabled: true, intervalMinutes: 360, defaultIntervalMinutes: 360, lastRunAt: ago(20), nextAt: ago(-340), open: 1, failed: false, ...rest });
	return {
		"GET /api/kb?format=workspace": {
			version: 1,
			inventory: {
				owner: "Test Person",
				domain: "long-internal-name.home.example",
				network: { subnet: "192.168.100.0/24", gateway: { ip: "192.168.100.1", dhcpPool: "192.168.100.100–192.168.100.250" }, dns: { primary: "192.168.100.111", provider: "Technitium", wildcardTarget: "192.168.100.110" } },
				hosts,
				services,
				links: [{ from: "gateway", to: "server", label: "HTTPS proxy" }, { from: "ap", to: "gateway", label: "Uplink over the wall port in the hallway" }],
			},
			facts: ["Private media route through the gateway", "Check drive health before the monthly scrub of the media pool", "Runbook"].map((title, index) => ({ slug: "fact-" + index, category: index ? "runbook" : "network", title, summary: "Local DNS sends clients to the gateway at 192.168.100.110.", content: "Caddy forwards HTTPS requests to the right service.", source: "Owner" })),
		},
		"GET /api/kb?format=devices": { devices: [] },
		"GET /api/providers": { providers, canSave: true },
		"GET /api/routines": {
			briefing: { status: "critical", headline: review.headline, counts: { critical: 1, warning: 1, info: 1 }, findings, lastRunAt: ago(5), approvals: 1, routines: { enabled: 3, total: 4 } },
			review,
			routines: [
				routine("connection-health", "Connection health"),
				routine("storage-capacity", "Storage space and drive health", { open: 0 }),
				routine("inventory-drift", "Differences between Docker and the inventory", { enabled: false, open: 0, lastRunAt: null }),
				routine("custom", "Custom checks", { category: "custom", intervalMinutes: 15 }),
			],
			checks: [{ id: "k1", title: "A container that should always run has stopped", severity: "warning", enabled: true, match: { driver: "docker", kind: "container", name: "paperless" }, when: { field: "status", op: "not-equals", value: "running" }, open: 1, prerequisite: { label: "Docker connector", available: true, detail: "Uses saved Docker readings.", drivers: ["docker"] } }],
			runs: [1, 2, 3].map((id) => ({ id, routine: "connection-health", trigger: "scheduled", startedAt: ago(id * 60), durationMs: 14, found: 1, opened: 1, resolved: 0, ok: id !== 2 })),
			canManage: true,
			devices: hosts.map(({ id, name }) => ({ hostId: id, name, mode: "auto", watched: true })),
			removed: [{ hostId: "old", name: "Old laptop from the attic with a long name", ip: "192.168.100.199", byAddress: false }],
		},
	};
};
const user = { id: "u", name: "Test Person", email: "a.person.with.a.long.address@mail.example.test", emailVerified: true, role: "admin", createdAt: now, updatedAt: now };
const session = { id: "s", token: "sample", userId: "u", expiresAt: "2040-01-01T00:00:00.000Z", createdAt: now, updatedAt: now, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", ipAddress: "192.168.100.23" };
const common = {
	"GET /api/auth/get-session": { session, user, access: { canManageUsers: true } },
	"GET /api/auth/list-sessions": [session, { ...session, id: "s2", token: "other" }],
	"GET /api/auth/admin/list-users": { users: [user, { ...user, id: "u2", name: "A family member with quite a long name", role: "user" }], total: 2 },
	"GET /api/setup": { needsSetup: false },
	"GET /api/setup?wizard": { enabled: false, goals: [], outcome: "completed", updatedAt: now },
	"GET /api/agent-keys": { keys: [{ id: "k", name: "Desk agent on the long workstation", maskedKey: "ak_…1234", prefix: "ak_", scope: "read", enabled: true, createdAt: now, expiresAt: null, lastRequest: now }] },
	"GET /api/actions": { actions: [], jobs: [] },
};

const rows = [];
let failures = 0;
const found = new Map();
const record = (name, ok, detail = "") => {
	if (!ok) failures++;
	rows.push((ok ? "PASS " : "FAIL ") + name + (detail ? " · " + detail : ""));
	if (!ok || process.env.FIT_CHECK_VERBOSE) console.log(rows.at(-1));
};

/** Runs in the page: every text on it that a person cannot read as it stands. */
function misfits([scope, expected]) {
	const faults = [];
	const brush = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
	const mixed = new Map();
	/** The colours laid over each other, as one: red, green, blue and how much shows through. */
	const colour = (...layers) => {
		const key = layers.join();
		if (!mixed.has(key)) {
			brush.clearRect(0, 0, 1, 1);
			for (const layer of layers) {
				brush.fillStyle = layer;
				brush.fillRect(0, 0, 1, 1);
			}
			mixed.set(key, brush.getImageData(0, 0, 1, 1).data);
		}
		return mixed.get(key);
	};
	const light = (data) => {
		const [red, green, blue] = [...data].map((value) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
		return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
	};
	const seen = new Map();
	const style = (node) => {
		if (!seen.has(node)) seen.set(node, getComputedStyle(node));
		return seen.get(node);
	};
	const parents = (node) => {
		const list = [];
		for (let at = node; at && at !== document.documentElement; at = at.parentElement) list.push(at);
		return list;
	};
	const name = (node) => node.tagName.toLowerCase() + (typeof node.className === "string" && node.className ? "." + node.className.trim().split(/\s+/).slice(0, 4).join(".") : "");
	const report = (kind, node, text, more = "") => {
		const area = node.closest("[data-widget-id]")?.dataset.widgetId;
		faults.push({ kind, at: (area ? "[" + area + "] " : "") + parents(node).slice(0, 3).map(name).reverse().join(" > "), text: text.slice(0, 60), more });
	};
	const texts = [];
	const walker = document.createTreeWalker(document.querySelector(scope) ?? document.body, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const text = node.data.replace(/\s+/g, " ").trim();
		const own = node.parentElement;
		if (!text || !own || own.closest("svg, script, style, noscript, option")) continue;
		if (!own.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
		const above = parents(own);
		// Kept for screen readers only.
		if (above.some((part) => style(part).clipPath === "inset(50%)" || style(part).clip === "rect(0px, 0px, 0px, 0px)")) continue;
		const range = document.createRange();
		range.selectNodeContents(node);
		const lines = [...range.getClientRects()].filter(({ width, height }) => width || height);
		if (!lines.length) {
			report("no width", own, text);
			continue;
		}
		if (lines[0].height < 9 || parseFloat(style(own).fontSize) < 10) report("too small", own, text, style(own).fontSize);
		const solid = above.findIndex((part) => colour(style(part).backgroundColor)[3] === 255);
		const ground = above.slice(0, solid + 1);
		if (ground.length && ground.every((part) => style(part).backgroundImage === "none")) {
			const behind = ground.map((part) => style(part).backgroundColor).reverse();
			const [one, two] = [light(colour(...behind, style(own).color)), light(colour(...behind))].sort((a, b) => b - a);
			if ((one + 0.05) / (two + 0.05) < 1.5) report("no contrast", own, text);
		}
		// What the boxes around it leave visible; a box that scrolls sideways hides nothing for good.
		let left = -Infinity;
		let right = Infinity;
		let top = -Infinity;
		let bottom = Infinity;
		let cutBy;
		let flat;
		for (const part of above) {
			const { overflowX, overflowY } = style(part);
			const rect = part.getBoundingClientRect();
			if (/auto|scroll/.test(overflowX)) break;
			if (overflowX !== "visible") {
				if (!cutBy && (part.scrollWidth > part.clientWidth + 1 || lines.some((line) => line.right > rect.right + 1 || line.left < rect.left - 1))) cutBy = part;
				left = Math.max(left, rect.left);
				right = Math.min(right, rect.right);
			}
			// A widget may end above its last lines: it has Show all. Whole lines beyond a clamp are counted below.
			if (/hidden|clip/.test(overflowY) && !part.matches(".widget-grid-content") && style(part).webkitLineClamp === "none" && lines[0].bottom - rect.top > 0 && Math.min(lines[0].bottom, rect.bottom) - Math.max(lines[0].top, rect.top) < 0.6 * lines[0].height) flat = part;
			if (overflowY !== "visible") {
				top = Math.max(top, rect.top);
				bottom = Math.min(bottom, rect.bottom);
			}
			if (style(part).position === "fixed") break;
		}
		if (flat) report("cut in height", own, text, "by " + name(flat));
		const visible = lines.map((line) => ({ left: Math.max(left, line.left), right: Math.min(right, line.right), top: Math.max(top, line.top), bottom: Math.min(bottom, line.bottom) })).filter((line) => line.right - line.left > 1);
		if (!visible.length) {
			report("no width", own, text);
			continue;
		}
		const rowsOfText = new Set(lines.map((line) => Math.round(line.top / 4))).size;
		if (rowsOfText >= 3 && text.length / rowsOfText < 6) report("squeezed", own, text, rowsOfText + " lines");
		const full = lines.reduce((sum, line) => sum + line.width, 0);
		const clamp = above.slice(0, 2).find((part) => style(part).webkitLineClamp !== "none" && part.scrollHeight > part.clientHeight + 2);
		if (cutBy || clamp) {
			const lost = full - visible.reduce((sum, line) => sum + line.right - line.left, 0);
			const told = above.slice(0, 5).some((part) => (part.title && part.title.includes(text)) || (part.getAttribute("aria-label") ?? "").includes(text) && part.title);
			const letters = (visible[0].right - visible[0].left) / (full / text.length);
			if ((lost > 1 || clamp) && !told) report("cut", own, text, Math.floor(letters) + " of " + text.length + " letters");
		}
		// The nearest drawn box: a card, a pill, a button.
		const box = above.find((part) => {
			const { borderTopWidth, borderTopColor, borderBottomWidth, backgroundColor, borderRadius } = style(part);
			const drawn = (parseFloat(borderTopWidth) > 0 && parseFloat(borderBottomWidth) > 0 && !/, 0\)$/.test(borderTopColor)) || !/, 0\)$|transparent/.test(backgroundColor);
			return drawn && parseFloat(borderRadius) > 0;
		});
		if (box) {
			const rect = box.getBoundingClientRect();
			if (visible.some((line) => line.right > rect.right + 1 || line.left < rect.left - 1 || (line.bottom - 3 > rect.bottom && bottom === Infinity))) report("leaves its box", own, text, name(box));
		}
		const layer = above.find((part) => ["fixed", "sticky"].includes(style(part).position));
		// What stands on the first screen and under nothing that floats is not covered by another layer.
		const [line] = visible;
		const [x, y] = [(line.left + line.right) / 2, (line.top + line.bottom) / 2];
		const hit = !layer && line.bottom - line.top > 8 && y > 0 && y < innerHeight ? document.elementFromPoint(x, y) : null;
		if (hit && !own.contains(hit) && !hit.contains(own) && !hit.closest(".widget-show-all, .ask-launcher, .ask-composer, .hub-tabs, .ask-drawer, .pwa-panel, .hub-rail") && colour(style(hit).backgroundColor)[3] > 200) report("covered", own, text, "by " + name(hit));
		for (const line of visible) if (line.bottom - line.top > 2) texts.push({ ...line, own, text, layer });
	}
	texts.sort((a, b) => a.top - b.top);
	for (const [index, a] of texts.entries())
		for (let next = index + 1; next < texts.length && texts[next].top < a.bottom; next++) {
			const b = texts[next];
			if (a.layer !== b.layer || a.own === b.own) continue;
			const wide = Math.min(a.right, b.right) - Math.max(a.left, b.left);
			const high = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
			if (wide > 3 && high > 0.4 * Math.min(a.bottom - a.top, b.bottom - b.top)) report("overlaps", a.own, a.text, "with " + b.text.slice(0, 40));
		}
	// A value stands under its heading or is named in its row.
	for (const row of document.querySelectorAll(".table-line:not(.queue-head), .media-activity-line:not(.queue-head)")) {
		const head = row.parentElement.querySelector(":scope > .queue-head");
		const loose = [...row.children].find((part) => part.tagName === "SPAN" && part.checkVisibility() && part.textContent.trim());
		if (loose && !head?.checkVisibility()) report("no heading", loose, loose.textContent.trim());
	}
	for (const meter of document.querySelectorAll(".queue-line .hub-meter")) {
		const { width } = meter.getBoundingClientRect();
		const row = meter.closest(".queue-line").getBoundingClientRect().width;
		if (meter.checkVisibility() && row > 400 && width < 80) report("tiny bar", meter, Math.round(width) + " px of " + Math.round(row));
	}
	const shown = texts.map(({ text }) => text).join("\n").toLowerCase();
	for (const words of expected) if (!shown.includes(words.toLowerCase())) faults.push({ kind: "missing", at: "", text: words, more: "" });
	const sideways = document.documentElement.scrollWidth - innerWidth;
	if (sideways > 0) faults.push({ kind: "page scrolls sideways", at: "", text: String(sideways), more: "" });
	return faults;
}

/** Every page with the title that says it is on screen. */
const titles = { overview: "Overview", review: "Ancharr Review", devices: "Devices", "devices/server": long, "devices/nas": "Media NAS", network: "Network", containers: "Containers", services: "Apps", smart: "Smart home", media: "Media", downloads: "Downloads", requests: "Requests", routines: "Routines", knowledge: "Knowledge", connections: "Connections", ai: "Hub AI", settings: "Account", admin: "Admin settings", more: "More" };
const pages = Object.keys(titles).filter((id) => id !== "devices/nas");
/** What an administrator must find in full on a page: names, addresses and what a value means. */
const expected = {
	overview: ["Media NAS", "192.168.100.142", long, "Plex", "Technitium", "Arrival", "Concert.2026.FLAC", "98.3 MB", "192.168.100.100–192.168.100.250"],
	devices: ["Media NAS", long, "Access point upstairs hallway", "192.168.100.120"],
	network: ["home-assistant-supervised.long-internal-name.home.example", "192.168.100.120:8000", "Certificate", "Only the home network", "Gateway"],
	containers: ["home-assistant-supervised", "nginx-proxy-manager", "exited"],
	services: ["Home Assistant Supervised", "Nginx Proxy Manager", "Main SABnzbd", "Download client"],
	media: ["The Lord of the Rings: The Fellowship of the Ring (Extended Edition)", "Movies and documentaries"],
	downloads: ["The.Example.Documentary.Series.S02E07.2160p.WEB-DL.DDP5.1.HDR.HEVC", "Concert.2026.FLAC", "Stalled"],
	smart: ["Movie night with dimmed lights", "Temperature in the server closet"],
};
const screens = { overview: "Overview widgets", smart: "Smart Home widgets" };

async function run(browser, engine, width, role) {
	const tag = engine + "-" + width + "-" + role;
	const context = await browser.newContext({ viewport: { width, height: width < 768 ? 874 : 1024 }, serviceWorkers: "block", reducedMotion: "reduce" });
	const problems = [];
	const answers = role === "sample" ? undefined : { ...common, ...home(role === "admin") };
	await context.route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			problems.push("outside request " + url.href);
			return route.abort();
		}
		if (!answers || !url.pathname.startsWith("/api/")) return route.continue();
		const method = route.request().method();
		const answer = answers[method + " " + url.pathname + url.search] ?? answers[method + " " + url.pathname];
		return route.fulfill(answer ? { json: answer } : { status: 404, json: { error: "Not in this sample" } });
	});
	const page = await context.newPage();
	page.setDefaultTimeout(8000);
	page.on("pageerror", (error) => problems.push(String(error)));
	/** Rows grow to their cards after they are drawn: measure once nothing has moved for a moment. */
	const settled = () => page.evaluate(async () => {
		const places = () => [...document.querySelectorAll("main, [data-widget-id]")].map((node) => { const { top, height } = node.getBoundingClientRect(); return Math.round(top + scrollY) + ":" + Math.round(height); }).join(" ");
		let last = places();
		for (let calm = 0, round = 0; calm < 3 && round < 60; round++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			const now = places();
			calm = now === last ? calm + 1 : 0;
			last = now;
		}
	});
	const look = async (where, scope = "body", words = []) => {
		await settled();
		const faults = await page.evaluate(misfits, [scope, words]);
		const screen = where.split(" ")[0];
		const lines = [...new Set(faults.map(({ kind, at, text, more }) => [kind, at, text, more].join(" · ")))];
		for (const { kind, at, text, more } of faults) {
			const key = [kind, screen, at].join(" · ");
			const entry = found.get(key) ?? { text, more, places: new Set() };
			entry.places.add(tag + " " + where);
			found.set(key, entry);
		}
		record(tag + " " + where, lines.length === 0, lines.slice(0, 4).join(" || ") + (lines.length > 4 ? " || " + (lines.length - 4) + " more" : ""));
	};
	const goTo = async (hash) => {
		await page.evaluate((next) => { location.hash = next; }, hash);
		await page.locator("h1").getByText(titles[hash], { exact: true }).waitFor();
		await page.waitForLoadState("networkidle");
		await page.waitForTimeout(250);
		await page.waitForFunction(() => ![...document.querySelectorAll("[aria-busy=true]")].some((node) => node.checkVisibility() && /^Loading/.test(node.textContent)));
		await page.waitForTimeout(60);
	};
	try {
		await page.goto(base + "/#overview");
		if (role === "sample") await page.getByRole("button", { name: "Explore sample dashboard" }).click();
		await page.locator("[data-widget-id]").first().waitFor();
		for (const id of role === "admin-no-nas" ? ["overview", "devices"] : pages) {
			await goTo(id === "devices/server" && role === "sample" ? "devices/nas" : id);
			await look(id, "body", role === "admin" ? expected[id] : undefined);
			if (engine === "chromium" && (id === "overview" || (role === "admin" && [402, 820, 1024, 1280].includes(width)))) await page.screenshot({ path: path.join(shots, tag + "-" + id.replace("/", "-") + ".png"), fullPage: true });
			await page.locator("main details:not([open])").evaluateAll((nodes) => { for (const node of nodes) node.open = true; });
			await look(id + " opened");
		}
		if (role === "admin" && width === 1024) {
			// The check itself: text broken on purpose must not pass.
			await goTo("overview");
			await page.locator(".device-line").first().waitFor();
			for (const [kind, css] of [
				["too small", ".hub-caption { font-size: 3px !important; line-height: 3px !important; }"],
				["no contrast", ".hub-heading { color: rgb(21 25 30) !important; }"],
				["covered", "#fit-layer { position: fixed; inset: 0; z-index: 99; background: black; }"],
				["missing", ".device-line strong { display: none !important; }"],
				["squeezed", ".device-line strong { width: 12px !important; }"],
				["cut", ".device-line strong { display: block; max-width: 90px; overflow: hidden; white-space: nowrap; }"],
			]) {
				const seen = await page.evaluate((css) => {
					document.head.insertAdjacentHTML("beforeend", '<style id="fit-break">' + css + "</style>");
					document.body.insertAdjacentHTML("beforeend", '<div id="fit-layer"></div>');
				}, css).then(() => page.waitForTimeout(300)).then(() => page.evaluate(misfits, ["body", expected.overview]));
				await page.evaluate(() => document.querySelectorAll("#fit-break, #fit-layer").forEach((node) => node.remove()));
				await page.waitForTimeout(300);
				record(tag + " finds text broken on purpose: " + kind, seen.some((fault) => fault.kind === kind) && !(await page.evaluate(misfits, ["body", expected.overview])).length);
			}
		}
		const storageKey = "ancharr:widget-layout:v1:" + (role === "sample" ? "sample" : "personal:u");
		const everySize = async (stage) => {
			for (const [id, label] of Object.entries(screens)) {
				if (id === "smart" && role === "admin-no-nas") continue;
				await goTo(id);
				const ids = await page.locator('section[aria-label="' + label + '"] [data-widget-id]').evaluateAll((nodes) => nodes.map(({ dataset }) => dataset.widgetId));
				assert.ok(ids.length > 1, label + " are missing");
				// A phone has one column, a tablet two, a desktop four.
				for (const size of width < 768 ? [2] : width < 1024 ? [1, 4] : [1, 2, 3, 4])
					for (const height of stage ? [2] : [1, 2, 3]) {
						await page.evaluate(([key, id, ids, size, height]) => {
							const empty = { order: [], sizes: {}, hidden: [] };
							const every = (value) => Object.fromEntries(ids.map((name) => [name, value]));
							const screen = { ...empty, sizes: every(size), heights: every(height) };
							localStorage.setItem(key, JSON.stringify({ version: 1, screens: { overview: empty, smart: empty, [id]: screen }, pinned: [] }));
							dispatchEvent(new StorageEvent("storage", { key }));
						}, [storageKey, id, ids, size, height]);
						await look(id + " widgets " + size + "x" + height + stage, 'section[aria-label="' + label + '"]');
					}
				await page.evaluate((key) => {
					const empty = { order: [], sizes: {}, hidden: [] };
					localStorage.setItem(key, JSON.stringify({ version: 1, screens: { overview: empty, smart: empty }, pinned: [] }));
					dispatchEvent(new StorageEvent("storage", { key }));
				}, storageKey);
			}
		};
		await everySize("");
		if (width >= 1280 && role !== "admin-no-nas") {
			await goTo("overview");
			await page.locator(".ask-launcher-open").click();
			await page.locator(".ask-drawer").waitFor();
			for (const id of pages.filter((id) => id !== "ai")) {
				await goTo(id === "devices/server" && role === "sample" ? "devices/nas" : id);
				await look(id + " beside Ask", "body", role === "admin" ? expected[id] : undefined);
			}
			await everySize(" beside Ask");
		}
		record(tag + " no page errors or outside requests", problems.length === 0, problems.slice(0, 3).join(" | "));
	} catch (error) {
		await page.screenshot({ path: path.join(shots, tag + "-error.png") }).catch(() => {});
		record(tag + " flow", false, String(error).split("\n").slice(0, 4).join(" | "));
	} finally {
		await context.close();
	}
}

const widths = [320, 402, 768, 820, 1024, 1100, 1280, 1366, 1440, 1500, 1920];
try {
	for (let attempt = 0; !(await fetch(base + "/api/health").catch(() => undefined))?.ok; attempt++) {
		assert.ok(attempt < 100, "production server did not become ready");
		await sleep(100);
	}
	const only = process.env.FIT_CHECK_ONLY?.split(",");
	const [part, parts] = (process.env.FIT_CHECK_PART ?? "1/1").split("/").map(Number);
	for (const engine of ["chromium", "webkit"]) {
		const queue = widths
			.flatMap((width) => ["sample", "admin", "admin-no-nas"].map((role) => [width, role]))
			.filter(([width, role], index) => index % parts === part - 1 && (!only || only.some((words) => (engine + "-" + width + "-" + role + "-").includes(words))));
		if (!queue.length) continue;
		const browser = await playwright[engine].launch({ headless: true });
		try {
			// Three at a time; each has its own window and data.
			await Promise.all([1, 2, 3].map(async () => {
				for (let next = queue.shift(); next; next = queue.shift()) await run(browser, engine, ...next);
			}));
		} finally {
			await browser.close();
		}
	}
} finally {
	server.kill("SIGTERM");
	rmSync(temporary, { recursive: true, force: true });
	writeFileSync(path.join(root, ".output", "fit-report.json"), JSON.stringify({ failures, faults: [...found].map(([key, { text, more, places }]) => ({ key, text, more, places: [...places] })), rows }, null, 2));
}
assert.ok(rows.length > 0, "FIT_CHECK_ONLY matches no check");
if (failures > 0) throw new Error(failures + " of " + rows.length + " fit checks failed: " + found.size + " kinds of fault in .output/fit-report.json");
console.log("Verified that text fits: " + rows.length + " checks in Chromium and WebKit at " + widths.join(", ") + " px");

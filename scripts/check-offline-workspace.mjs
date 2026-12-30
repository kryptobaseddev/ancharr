#!/usr/bin/env node
/**
 * Focused browser E2E check for T240 offline read-only PWA workspace.
 *
 * Uses a disposable production build (`.output/server/index.mjs`) with an isolated
 * temporary SQLite DB, isolated KB directory, and 100% synthetic identities/data.
 * Never reads `.env.local`, `kb/local/`, or `data/*.db`, and never contacts any
 * external host, device, or provider.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_ENTRY = path.join(REPO_ROOT, ".output/server/index.mjs");
const SNAPSHOT_KEY = "ancharr.privateOfflineSnapshot.v1";
const require = createRequire(import.meta.url);

const CHROME_CANDIDATES = [
	process.env.ANCHARR_CHROME_PATH,
	path.join(
		os.homedir(),
		"Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell",
	),
	path.join(
		os.homedir(),
		"Library/Caches/ms-playwright/chromium_headless_shell-1194/chrome-headless-shell-mac-arm64/chrome-headless-shell",
	),
	path.join(
		os.homedir(),
		"Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
	),
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);

function findChrome() {
	for (const candidate of CHROME_CANDIDATES) {
		if (candidate && existsSync(candidate)) return candidate;
	}
	throw new Error("No local Chromium/Chrome binary found for browser check.");
}

async function freePort() {
	return await new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

async function waitForHealth(baseUrl, timeoutMs = 20_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`${baseUrl}/api/health`, { cache: "no-store" });
			if (res.ok) return;
		} catch {
			// Server still booting.
		}
		await sleep(150);
	}
	throw new Error(`Server at ${baseUrl} did not become healthy in time.`);
}

class CdpClient {
	constructor(ws) {
		this.ws = ws;
		this.nextId = 1;
		this.pending = new Map();
		this.handlers = new Map();
		ws.addEventListener("message", (event) => {
			const msg = JSON.parse(String(event.data));
			if (msg.id) {
				const entry = this.pending.get(msg.id);
				if (!entry) return;
				this.pending.delete(msg.id);
				if (msg.error) {
					entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
				} else {
					entry.resolve(msg.result);
				}
				return;
			}
			if (msg.method) {
				const list = this.handlers.get(msg.method);
				if (list) for (const fn of list) fn(msg.params, msg.sessionId);
			}
		});
	}

	on(method, fn) {
		const list = this.handlers.get(method) ?? [];
		list.push(fn);
		this.handlers.set(method, list);
	}

	send(method, params = {}, sessionId, timeoutMs = 10_000) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			this.ws.send(
				JSON.stringify(
					sessionId ? { id, method, params, sessionId } : { id, method, params },
				),
			);
		});
	}

	async eval(
		expression,
		sessionId,
		{ awaitPromise = false, timeoutMs = 10_000 } = {},
	) {
		const res = await this.send(
			"Runtime.evaluate",
			{
				expression,
				awaitPromise,
				returnByValue: true,
			},
			sessionId,
			timeoutMs,
		);
		if (res.exceptionDetails) {
			throw new Error(
				`Browser eval failed: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`,
			);
		}
		return res.result?.value;
	}

	async waitFor(expression, label, sessionId, timeoutMs = 15_000, opts = {}) {
		const deadline = Date.now() + timeoutMs;
		let last;
		while (Date.now() < deadline) {
			try {
				last = await this.eval(expression, sessionId, {
					...opts,
					timeoutMs: Math.min(2_500, Math.max(500, deadline - Date.now())),
				});
				if (last) return last;
			} catch {
				// Page may be navigating.
			}
			await sleep(150);
		}
		const href = await this.eval("window.location.href", sessionId).catch(
			() => "unknown",
		);
		const snippet = await this.eval(
			"document.body ? document.body.innerText.slice(0, 300) : ''",
			sessionId,
		).catch(() => "");
		throw new Error(
			`Timed out waiting for: ${label} (last=${JSON.stringify(last)}, href=${href}, body=${JSON.stringify(snippet)})`,
		);
	}

	close() {
		this.ws.close();
	}
}

async function launchChrome(userDataDir) {
	const chromePath = findChrome();
	const isHeadlessShell = path.basename(chromePath) === "chrome-headless-shell";
	const debugPort = await freePort();
	const proc = spawn(
		chromePath,
		[
			...(isHeadlessShell ? [] : ["--headless=new"]),
			`--remote-debugging-port=${debugPort}`,
			`--user-data-dir=${userDataDir}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-networking",
			"--disable-sync",
			"--disable-extensions",
			"--host-resolver-rules=MAP localhost 127.0.0.1",
			"--window-size=1280,900",
			"about:blank",
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	let stderr = "";
	proc.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});

	const deadline = Date.now() + 15_000;
	let wsUrl;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
			if (res.ok) {
				const targets = await res.json();
				const pageTarget = targets.find(
					(t) => t.type === "page" && t.webSocketDebuggerUrl,
				);
				if (pageTarget) {
					wsUrl = pageTarget.webSocketDebuggerUrl;
					break;
				}
			}
		} catch {
			// Booting.
		}
		await sleep(150);
	}
	if (!wsUrl) {
		proc.kill("SIGKILL");
		throw new Error(
			`Chrome DevTools page target did not start. stderr=${stderr.slice(-1000)}`,
		);
	}
	const ws = new WebSocket(wsUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", reject, { once: true });
	});
	return { proc, cdp: new CdpClient(ws), debugPort, getStderr: () => stderr };
}

const syntheticArchive = {
	version: 1,
	inventory: {
		owner: "Synthetic Owner A",
		domain: "alpha.lab.example",
		network: {
			subnet: "192.0.2.0/24",
			gateway: { ip: "192.0.2.1", device: "Lab Gateway" },
			dns: { primary: "192.0.2.11", provider: "Technitium" },
		},
		hosts: [
			{
				id: "nas-alpha",
				name: "Alpha Synthetic NAS",
				role: "Storage and Docker",
				ip: "192.0.2.42",
				os: "Synthetic OS",
				status: "online",
				url: "https://nas.alpha.lab.example",
				volumes: [{ name: "PoolAlpha", capacity: "16 TB", state: "healthy" }],
				drives: [
					{
						bay: "01",
						model: "Synthetic HDD",
						size: "8 TB",
						pool: "PoolAlpha",
						status: "healthy",
					},
				],
			},
		],
		services: [
			{
				id: "plex-alpha",
				name: "Plex Alpha",
				category: "Media",
				host: "nas-alpha",
				ip: "192.0.2.42",
				port: 32400,
				domain: "plex.alpha.lab.example",
				url: "https://plex.alpha.lab.example",
			},
		],
		links: [{ from: "nas-alpha", to: "nas-alpha", label: "Local link" }],
	},
	facts: [
		{
			slug: "alpha-offline-note",
			category: "runbook",
			title: "Alpha Synthetic Runbook",
			summary: "Synthetic KB summary visible offline.",
			content: "Synthetic detailed runbook content for offline verification.",
			tags: ["synthetic", "offline"],
			confidence: "verified",
		},
	],
};

async function main() {
	assert.ok(
		existsSync(SERVER_ENTRY),
		`Missing built server at ${SERVER_ENTRY}. Run vite build first.`,
	);

	const tempRoot = mkdtempSync(path.join(os.tmpdir(), "ancharr-t240-e2e-"));
	const kbDir = path.join(tempRoot, "kb");
	const dbFile = path.join(tempRoot, "ancharr.db");
	const chromeDir = path.join(tempRoot, "chrome-profile");
	const port = await freePort();
	const baseUrl = `http://localhost:${port}`;

	const serverProc = spawn(process.execPath, [SERVER_ENTRY], {
		cwd: REPO_ROOT,
		env: {
			PATH: process.env.PATH,
			HOME: tempRoot,
			NODE_ENV: "production",
			NITRO_HOST: "127.0.0.1",
			PORT: String(port),
			BETTER_AUTH_URL: baseUrl,
			BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
			ANCHARR_MASTER_KEY: randomBytes(32).toString("base64"),
			DATABASE_URL: dbFile,
			ANCHARR_KB_DIR: kbDir,
			ANCHARR_LOCAL_SETUP: "true",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});

	let serverLog = "";
	serverProc.stdout.on("data", (d) => {
		serverLog += d.toString();
	});
	serverProc.stderr.on("data", (d) => {
		serverLog += d.toString();
	});

	let chrome;
	const swClients = new Map();
	let browserCdp;
	const attachedSwSessions = new Map();
	let currentStage = "boot";
	try {
		currentStage = "wait-for-health";
		await waitForHealth(baseUrl);

		// 1. Create synthetic owner via setup endpoint (using disposable temp .setup-code).
		const setupCodePath = path.join(tempRoot, ".setup-code");
		const setupCode = existsSync(setupCodePath)
			? readFileSync(setupCodePath, "utf8").trim()
			: undefined;
		const ownerEmail = "owner-a@synthetic.example";
		const ownerPassword = "Synthetic-Password-1234!";
		const setupRes = await fetch(`${baseUrl}/api/setup`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: baseUrl,
			},
			body: JSON.stringify({
				name: "Synthetic Owner A",
				email: ownerEmail,
				password: ownerPassword,
				...(setupCode ? { setupCode } : {}),
			}),
		});
		assert.equal(
			setupRes.status,
			201,
			`Owner setup failed: ${setupRes.status} ${await setupRes.text()}`,
		);

		// Sign in as Owner A via API to import synthetic KB & create a synthetic Member user.
		const signInRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: baseUrl },
			body: JSON.stringify({ email: ownerEmail, password: ownerPassword }),
		});
		assert.equal(signInRes.status, 200, "Owner API sign-in failed");
		const ownerCookie = signInRes.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.join("; ");

		const importRes = await fetch(`${baseUrl}/api/kb`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: ownerCookie,
				"X-Ancharr-Expected-Organization": "home",
				Origin: baseUrl,
			},
			body: JSON.stringify({ action: "import", data: syntheticArchive }),
		});
		assert.equal(
			importRes.status,
			200,
			`Synthetic KB import failed: ${importRes.status} ${await importRes.text()}`,
		);

		const wizardRes = await fetch(`${baseUrl}/api/setup?wizard`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: ownerCookie,
				"X-Ancharr-Expected-Organization": "home",
				Origin: baseUrl,
			},
			body: JSON.stringify({ enabled: false, outcome: "completed" }),
		});
		assert.equal(
			wizardRes.status,
			200,
			`Wizard completion failed: ${wizardRes.status} ${await wizardRes.text()}`,
		);

		const memberEmail = "member-b@synthetic.example";
		const memberPassword = "Member-Password-1234!";
		const createMemberRes = await fetch(`${baseUrl}/api/auth/admin/create-user`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Cookie: ownerCookie,
				"X-Ancharr-Expected-Organization": "home",
				Origin: baseUrl,
			},
			body: JSON.stringify({
				name: "Synthetic Member B",
				email: memberEmail,
				password: memberPassword,
				role: "user",
			}),
		});
		assert.equal(
			createMemberRes.status,
			200,
			`Create synthetic member failed: ${createMemberRes.status} ${await createMemberRes.text()}`,
		);

		// 2. Launch headless Chromium via direct page CDP WebSocket.
		const rootCheck = await fetch(`${baseUrl}/`, { cache: "no-store" });
		assert.equal(rootCheck.status, 200, "Root HTML check failed");
		chrome = await launchChrome(chromeDir);
		const { cdp, debugPort } = chrome;
		const sessionId = undefined;
		await cdp.send("Page.enable", {}, sessionId);
		await cdp.send("Runtime.enable", {}, sessionId);
		await cdp.send("Network.enable", {}, sessionId);

		let offlineTracking = false;
		const offlineMutationRequests = [];
		const trackRequest = (params) => {
			if (!offlineTracking) return;
			const method = String(params.request?.method ?? "GET").toUpperCase();
			if (method !== "GET" && method !== "HEAD") {
				offlineMutationRequests.push({
					method,
					url: params.request?.url,
				});
			}
		};
		cdp.on("Network.requestWillBeSent", trackRequest);

		async function syncServiceWorkerTargets() {
			const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
			const active = [];
			if (res.ok) {
				const targets = await res.json();
				for (const target of targets) {
					if (
						target.type !== "service_worker" ||
						!target.webSocketDebuggerUrl
					) {
						continue;
					}
					let client = swClients.get(target.webSocketDebuggerUrl);
					if (!client) {
						const ws = new WebSocket(target.webSocketDebuggerUrl);
						await new Promise((resolve, reject) => {
							ws.addEventListener("open", resolve, { once: true });
							ws.addEventListener("error", reject, { once: true });
						});
						client = new CdpClient(ws);
						client.on("Network.requestWillBeSent", trackRequest);
						await client.send("Network.enable", {});
						swClients.set(target.webSocketDebuggerUrl, client);
					}
					active.push({ client, swSessionId: undefined });
				}
			}
			if (active.length === 0) {
				if (!browserCdp) {
					const verRes = await fetch(
						`http://127.0.0.1:${debugPort}/json/version`,
					);
					if (verRes.ok) {
						const ver = await verRes.json();
						if (ver.webSocketDebuggerUrl) {
							const ws = new WebSocket(ver.webSocketDebuggerUrl);
							await new Promise((resolve, reject) => {
								ws.addEventListener("open", resolve, { once: true });
								ws.addEventListener("error", reject, { once: true });
							});
							browserCdp = new CdpClient(ws);
							browserCdp.on("Network.requestWillBeSent", trackRequest);
						}
					}
				}
				if (browserCdp) {
					const { targetInfos } = await browserCdp.send("Target.getTargets", {});
					for (const info of targetInfos ?? []) {
						if (info.type !== "service_worker") continue;
						let swSessionId = attachedSwSessions.get(info.targetId);
						if (!swSessionId) {
							const attached = await browserCdp.send("Target.attachToTarget", {
								targetId: info.targetId,
								flatten: true,
							});
							swSessionId = attached.sessionId;
							await browserCdp.send("Network.enable", {}, swSessionId);
							attachedSwSessions.set(info.targetId, swSessionId);
						}
						active.push({ client: browserCdp, swSessionId });
					}
				}
			}
			return active;
		}
		async function setBrowserOffline(offline) {
			const params = offline
				? {
						offline: true,
						latency: 0,
						downloadThroughput: 0,
						uploadThroughput: 0,
					}
				: {
						offline: false,
						latency: 0,
						downloadThroughput: -1,
						uploadThroughput: -1,
					};
			await cdp.send("Network.emulateNetworkConditions", params, sessionId);
			const workers = await syncServiceWorkerTargets();
			for (const { client, swSessionId } of workers) {
				await client
					.send("Network.emulateNetworkConditions", params, swSessionId)
					.catch(() => undefined);
			}
		}

		// Sign in Owner A inside the real browser session (same-origin cookie).
		await cdp.send("Page.navigate", { url: `${baseUrl}/` }, sessionId);
		await cdp.waitFor(
			`window.location.origin === ${JSON.stringify(baseUrl)} && document.readyState === 'complete'`,
			"initial load on loopback origin",
			sessionId,
		);
		const browserSignIn = await cdp.eval(
			`(async () => {
				const res = await fetch('/api/auth/sign-in/email', {
					method: 'POST',
					credentials: 'same-origin',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ email: ${JSON.stringify(ownerEmail)}, password: ${JSON.stringify(ownerPassword)} })
				});
				return res.status;
			})()`,
			sessionId,
			{ awaitPromise: true },
		);
		assert.equal(browserSignIn, 200, "Browser sign-in for Owner A failed");

		// Reload so the authenticated workspace loads & Service Worker activates.
		await cdp.eval("window.location.hash = 'overview'", sessionId);
		await cdp.send("Page.reload", {}, sessionId);
		await cdp.waitFor(
			`document.body.innerText.includes('Alpha Synthetic NAS')`,
			"owner workspace render",
			sessionId,
		);
		// Wait for service worker to activate and control this page (reload once if needed).
		await cdp.waitFor(
			`(async () => {
				const reg = await navigator.serviceWorker.getRegistration('/');
				return Boolean(reg && reg.active);
			})()`,
			"service worker registration",
			sessionId,
			15_000,
			{ awaitPromise: true },
		);
		const controlled = await cdp.eval(
			"Boolean(navigator.serviceWorker.controller)",
			sessionId,
		);
		if (!controlled) {
			await cdp.send("Page.reload", {}, sessionId);
			await cdp.waitFor(
				"Boolean(navigator.serviceWorker.controller) && document.body.innerText.includes('Alpha Synthetic NAS')",
				"service worker controlling owner workspace",
				sessionId,
			);
		}

		// Verify private owner snapshot was persisted with a valid timestamp.
		const savedSnapshot = await cdp.waitFor(
			`(() => {
				const raw = localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)});
				return raw ? JSON.parse(raw) : null;
			})()`,
			"private offline snapshot saved",
			sessionId,
		);
		assert.equal(savedSnapshot.version, 1);
		assert.equal(savedSnapshot.role, "owner");
		assert.ok(
			typeof savedSnapshot.sessionId === "string" &&
				savedSnapshot.sessionId.length > 0,
		);
		assert.equal(savedSnapshot.ownerName, "Synthetic Owner A");
		assert.ok(!Number.isNaN(Date.parse(savedSnapshot.capturedAt)));
		assert.ok(Date.parse(savedSnapshot.sessionExpiresAt) > Date.now());
		assert.ok(
			Date.parse(savedSnapshot.expiresAt) > Date.now() &&
				Date.parse(savedSnapshot.expiresAt) <=
					Date.parse(savedSnapshot.sessionExpiresAt),
		);
		assert.equal(savedSnapshot.inventory.hosts[0].name, "Alpha Synthetic NAS");
		assert.equal(savedSnapshot.facts[0].title, "Alpha Synthetic Runbook");
		assert.equal(
			savedSnapshot.facts[0].content,
			savedSnapshot.facts[0].summary,
			"Offline storage must keep the KB summary only",
		);

		// 2b. Expire the authenticated session while this open page is offline and untouched.
		currentStage = "open-app-session-expiry-no-touch";
		const browserSession = await cdp.eval(
			"(async () => (await fetch('/api/auth/get-session', { credentials: 'same-origin' })).json())()",
			sessionId,
			{ awaitPromise: true },
		);
		assert.ok(browserSession?.session?.id, "Browser session id is unavailable");
		// The hub renews a session that is close to its end when a page loads, so a short end in the
		// database would not last. Tell only the page that this one session ends soon.
		await cdp.send(
			"Page.addScriptToEvaluateOnNewDocument",
			{
				source: `(() => {
					const endsAt = ${JSON.stringify(new Date(Date.now() + 15_000).toISOString())};
					const ask = window.fetch;
					window.fetch = async (...args) => {
						const response = await ask(...args);
						const url = String(args[0]?.url ?? args[0]);
						if (!url.includes('/api/auth/get-session')) return response;
						const body = await response.clone().json().catch(() => null);
						if (body?.session?.id !== ${JSON.stringify(browserSession.session.id)}) return response;
						body.session.expiresAt = endsAt;
						return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
					};
				})()`,
			},
			sessionId,
		);
		// The page before the reload shows the same text, so wait for the new one.
		await cdp.eval("window.beforeReload = true", sessionId);
		await cdp.send("Page.reload", {}, sessionId);
		await cdp.waitFor(
			"!window.beforeReload && document.body.innerText.includes('Alpha Synthetic NAS')",
			"short-lived synthetic session workspace",
			sessionId,
			10_000,
		);
		await setBrowserOffline(true);
		await cdp.waitFor(
			`document.body.innerText.includes('Your session expired. Sign in again') && !document.body.innerText.includes('Alpha Synthetic NAS') && localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)}) === null`,
			"untouched open app removes private data on session expiry",
			sessionId,
			20_000,
		);
		// The session is over on the hub too before the page can ask again.
		const Database = require("better-sqlite3");
		const sessionDb = new Database(dbFile);
		const ended = sessionDb
			.prepare('DELETE FROM "session" WHERE "id" = ?')
			.run(browserSession.session.id);
		sessionDb.close();
		assert.equal(ended.changes, 1, "Synthetic session was not ended");
		await setBrowserOffline(false);
		// Sign in on the page itself, after one wrong password and without a reload.
		await cdp.waitFor(
			"Boolean(document.querySelector('#sign-in-password'))",
			"sign-in form after expiry",
			sessionId,
		);
		const signInOnPage = (password) =>
			cdp.eval(
				`(() => {
					const put = (id, value) => {
						const input = document.querySelector(id);
						Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
						input.dispatchEvent(new Event('input', { bubbles: true }));
					};
					put('#sign-in-email', ${JSON.stringify(ownerEmail)});
					put('#sign-in-password', ${JSON.stringify(password)});
					document.querySelector('#sign-in-password').form.requestSubmit();
				})()`,
				sessionId,
			);
		await signInOnPage("not-the-password");
		await cdp.waitFor(
			"Boolean(document.querySelector('.auth-error'))",
			"refusal of a wrong password",
			sessionId,
		);
		await signInOnPage(ownerPassword);
		await cdp.waitFor(
			`document.body.innerText.includes('Alpha Synthetic NAS') && localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)}) !== null`,
			"owner workspace after signing in again without a reload",
			sessionId,
		);

		// Pre-visit Knowledge online so lazy chunk is loaded before going offline in-tab.
		await cdp.eval("window.location.hash = 'knowledge'", sessionId);
		await cdp.waitFor(
			"document.body.innerText.includes('Alpha Synthetic Runbook') && [...document.querySelectorAll('button')].some(b => b.textContent?.includes('Add note'))",
			"knowledge page online with Add note control",
			sessionId,
		);

		// 3. Go OFFLINE in-tab and verify stale banner + disabled writes + zero mutation requests!
		currentStage = "in-tab-offline";
		offlineTracking = true;
		await setBrowserOffline(true);

		await cdp.waitFor(
			"Boolean(document.querySelector('[data-offline-banner=\"true\"]'))",
			"in-tab PwaManager offline banner",
			sessionId,
		);
		const inTabOfflineCheck = await cdp.eval(
			`(() => {
				const banner = document.querySelector('[data-offline-banner="true"]');
				const notice = document.querySelector('[data-offline-readonly="true"]');
				const addNoteBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Add note'));
				const askBtn = document.querySelector('.ask-launcher-open');
				return {
					bannerText: banner?.textContent ?? '',
					hasTimestamp: Boolean(banner?.querySelector('time[datetime]')),
					noticeText: notice?.textContent ?? '',
					addNoteDisabled: Boolean(addNoteBtn?.disabled),
					askBtnDisabled: Boolean(askBtn?.disabled),
					kbStillVisible: document.body.innerText.includes('Alpha Synthetic Runbook'),
				};
			})()`,
			sessionId,
		);
		assert.ok(inTabOfflineCheck.bannerText.includes("Offline · Read-only"));
		assert.ok(inTabOfflineCheck.hasTimestamp, "Missing timestamp in offline banner");
		assert.ok(inTabOfflineCheck.noticeText.includes("Offline · Read-only"));
		assert.ok(inTabOfflineCheck.addNoteDisabled, "Add note button was not disabled offline");
		assert.ok(inTabOfflineCheck.askBtnDisabled, "Ask Ancharr was not disabled offline");
		assert.ok(inTabOfflineCheck.kbStillVisible, "KB summary disappeared offline");

		// The page's actions and drafts still open, and say why a typed question cannot go anywhere.
		await cdp.eval("document.querySelector('.ask-bar-trigger').click()", sessionId);
		await cdp.waitFor("Boolean(document.querySelector('[role=dialog] textarea'))", "Ask dialog offline", sessionId);
		await cdp.eval(
			`(() => {
				const input = document.querySelector('[role=dialog] textarea');
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'Is my NAS healthy?');
				input.dispatchEvent(new Event('input', { bubbles: true }));
			})()`,
			sessionId,
		);
		const askOffline = await cdp.eval(
			`(() => {
				const dialog = document.querySelector('[role=dialog]');
				const submit = [...dialog.querySelectorAll('button')].find(b => b.textContent.includes('Review in Hub AI'));
				return { typed: dialog.querySelector('textarea').value, disabled: submit?.disabled, says: dialog.innerText.includes('Offline · Read-only') };
			})()`,
			sessionId,
		);
		assert.deepEqual(askOffline, { typed: 'Is my NAS healthy?', disabled: true, says: true });
		await cdp.eval("document.querySelector('[role=dialog] button[aria-label=Close]').click()", sessionId);

		// 4. Cold OFFLINE navigation / reload -> Service Worker serves offline read-only owner workspace!
		currentStage = "cold-offline-reload";
		await cdp.send("Page.reload", {}, sessionId);
		await cdp.waitFor(
			"Boolean(document.querySelector('[data-offline-snapshot=\"true\"]'))",
			"cold offline read-only workspace",
			sessionId,
		);
		const coldOfflineCheck = await cdp.eval(
			`(() => {
				const text = document.body.innerText;
				const timeEl = document.querySelector('time[datetime]');
				const disabledWrites = [...document.querySelectorAll('[aria-label="Disabled offline actions"] button')];
				return {
					hasTitle: text.includes('Last-known owner workspace'),
					hasBadge: text.includes('Offline · Read-only'),
					hasStaleNote: text.includes('out of date'),
					hasTimestamp: Boolean(timeEl && !Number.isNaN(Date.parse(timeEl.getAttribute('datetime') || ''))),
					hasKb: text.includes('Alpha Synthetic Runbook'),
					disabledWriteCount: disabledWrites.length,
					allWritesDisabled: disabledWrites.length > 0 && disabledWrites.every(b => b.disabled),
				};
			})()`,
			sessionId,
		);
		assert.ok(coldOfflineCheck.hasTitle);
		assert.ok(coldOfflineCheck.hasBadge);
		assert.ok(coldOfflineCheck.hasStaleNote);
		assert.ok(coldOfflineCheck.hasTimestamp);
		assert.ok(coldOfflineCheck.hasKb);
		assert.ok(coldOfflineCheck.allWritesDisabled, "Offline shell write controls must all be disabled");

		// Test offline tab navigation inside the offline workspace (Overview -> Devices -> Device Detail -> Knowledge).
		await cdp.eval(
			`(() => {
				const btn = [...document.querySelectorAll('nav button')].find(b => b.textContent?.startsWith('Overview'));
				btn?.click();
			})()`,
			sessionId,
		);
		await cdp.waitFor(
			"document.body.innerText.includes('Alpha Synthetic NAS') && document.body.innerText.includes('Alpha Synthetic Runbook')",
			"offline overview shows last-known inventory and knowledge summaries",
			sessionId,
		);
		await cdp.eval(
			`(() => {
				const btn = [...document.querySelectorAll('nav button')].find(b => b.textContent?.startsWith('Devices'));
				btn?.click();
			})()`,
			sessionId,
		);
		await cdp.waitFor(
			"document.body.innerText.includes('Alpha Synthetic NAS') && document.body.innerText.includes('192.0.2.42')",
			"offline devices view",
			sessionId,
		);
		await cdp.eval(
			`(() => {
				const btn = [...document.querySelectorAll('button.row-btn')].find(b => b.textContent?.includes('Alpha Synthetic NAS'));
				btn?.click();
			})()`,
			sessionId,
		);
		await cdp.waitFor(
			"document.body.innerText.includes('PoolAlpha') && document.body.innerText.includes('Bay 01')",
			"offline device detail view",
			sessionId,
		);
		await cdp.eval(
			`(() => {
				const btn = [...document.querySelectorAll('nav button')].find(b => b.textContent?.startsWith('Knowledge'));
				btn?.click();
			})()`,
			sessionId,
		);
		await cdp.waitFor(
			"document.body.innerText.includes('Synthetic KB summary visible offline.')",
			"offline knowledge view",
			sessionId,
		);
		assert.deepEqual(
			offlineMutationRequests,
			[],
			`Unexpected mutation requests sent while offline: ${JSON.stringify(offlineMutationRequests)}`,
		);

		// 4b. Offline session expiry on the static offline fallback page (live timer + cold reload):
		// Set the snapshot's Better Auth sessionExpiresAt/expiresAt to expire in 400ms while still offline,
		// reload into offline fallback, confirm it renders briefly then auto-purges on expiry.
		currentStage = "offline-session-expiry";
		await cdp.eval(
			`(() => {
				const raw = localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)});
				const snap = JSON.parse(raw);
				const soon = new Date(Date.now() + 500).toISOString();
				snap.sessionExpiresAt = soon;
				snap.expiresAt = soon;
				localStorage.setItem(${JSON.stringify(SNAPSHOT_KEY)}, JSON.stringify(snap));
			})()`,
			sessionId,
		);
		await cdp.send("Page.reload", {}, sessionId);
		await cdp.waitFor(
			`localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)}) === null && Boolean(document.querySelector('[data-offline-fallback-reason="session-expired"]'))`,
			"offline fallback purges snapshot when Better Auth session expires offline",
			sessionId,
		);
		const expiredOfflineText = await cdp.eval("document.body.innerText", sessionId);
		assert.ok(!expiredOfflineText.includes("Alpha Synthetic NAS"));
		assert.ok(!expiredOfflineText.includes("Alpha Synthetic Runbook"));

		// Also verify an already-expired snapshot in localStorage is refused and purged on cold offline reload.
		await cdp.eval(
			`(() => {
				const snap = ${JSON.stringify(savedSnapshot)};
				const past = new Date(Date.now() - 60_000).toISOString();
				snap.sessionExpiresAt = past;
				snap.expiresAt = past;
				localStorage.setItem(${JSON.stringify(SNAPSHOT_KEY)}, JSON.stringify(snap));
			})()`,
			sessionId,
		);
		await cdp.send("Page.reload", {}, sessionId);
		await cdp.waitFor(
			`localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)}) === null && Boolean(document.querySelector('[data-offline-fallback-reason="session-expired"]'))`,
			"cold offline reload rejects already-expired session snapshot",
			sessionId,
		);
		const coldExpiredText = await cdp.eval("document.body.innerText", sessionId);
		assert.ok(!coldExpiredText.includes("Alpha Synthetic NAS"));
		assert.ok(!coldExpiredText.includes("Alpha Synthetic Runbook"));

		// 5. Recovery on reconnect: go back online and verify live workspace reloads & re-enables controls!
		currentStage = "reconnect-recovery";
		offlineTracking = false;
		await setBrowserOffline(false);
		await cdp.waitFor(
			"!document.querySelector('[data-offline-snapshot=\"true\"]') && document.body.innerText.includes('Alpha Synthetic Runbook')",
			"automatic recovery on reconnect",
			sessionId,
		);
		const recoveredEnabled = await cdp.waitFor(
			`(() => {
				const addNoteBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Add note'));
				return Boolean(addNoteBtn && !addNoteBtn.disabled);
			})()`,
			"write controls re-enabled after reconnect",
			sessionId,
		);
		assert.ok(recoveredEnabled);

		// 6. Sample switch clears private snapshot & prevents leakage offline!
		currentStage = "sample-switch";
		await cdp.eval("window.location.hash = 'settings'", sessionId);
		await cdp.waitFor(
			"[...document.querySelectorAll('button')].some(b => b.textContent?.includes('Explore sample dashboard'))",
			"account settings rendered",
			sessionId,
		);
		await cdp.eval(
			`(() => {
				const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Explore sample dashboard'));
				btn?.click();
			})()`,
			sessionId,
		);
		await cdp.waitFor(
			`localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)}) === null`,
			"sample switch cleared private snapshot",
			sessionId,
		);

		// Go offline during sample -> reload must NOT leak Owner A OR sample data!
		await setBrowserOffline(true);
		await cdp.send("Page.reload", {}, sessionId);
		await cdp.waitFor(
			"document.body.innerText.includes('No private workspace snapshot is saved on this device')",
			"clean fallback after sample switch",
			sessionId,
		);
		const sampleLeakText = await cdp.eval("document.body.innerText", sessionId);
		assert.ok(!sampleLeakText.includes("Alpha Synthetic NAS"));
		assert.ok(!sampleLeakText.includes("Alpha Synthetic Runbook"));

		// Reconnect, return to private hub (snapshot repopulates), then sign out -> clears snapshot!
		await setBrowserOffline(false);
		await cdp.waitFor(
			"document.body.innerText.includes('Alpha Synthetic NAS')",
			"reconnected owner workspace",
			sessionId,
		);
		await cdp.waitFor(
			`localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)}) !== null`,
			"owner snapshot repopulated after returning from sample",
			sessionId,
		);

		// 7. Sign-out & Member cross-account isolation!
		currentStage = "7a-open-settings";
		await cdp.eval("window.location.hash = 'settings'", sessionId);
		await cdp.waitFor(
			"[...document.querySelectorAll('section.auth-settings-section')].some(s => s.textContent?.includes('Explore sample dashboard') && [...s.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Sign out'))",
			"sign out button visible",
			sessionId,
		);
		currentStage = "7b-click-sign-out";
		await cdp.eval(
			`(() => {
				const section = [...document.querySelectorAll('section.auth-settings-section')].find(s => s.textContent?.includes('Explore sample dashboard'));
				const btn = section && [...section.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Sign out');
				btn?.click();
			})()`,
			sessionId,
		);
		await cdp.waitFor(
			`localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)}) === null && Boolean(document.getElementById('auth-intro'))`,
			"sign-out cleared private snapshot and returned to AuthScreen",
			sessionId,
		);

		// Sign in as Synthetic Member B -> must NEVER persist a private owner snapshot or see Owner A offline!
		currentStage = "7c-member-sign-in";
		const memberSignIn = await cdp.eval(
			`(async () => {
				const res = await fetch('/api/auth/sign-in/email', {
					method: 'POST',
					credentials: 'same-origin',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ email: ${JSON.stringify(memberEmail)}, password: ${JSON.stringify(memberPassword)} })
				});
				return res.status;
			})()`,
			sessionId,
			{ awaitPromise: true },
		);
		assert.equal(memberSignIn, 200, "Member browser sign-in failed");
		currentStage = "7d-member-overview";
		await cdp.eval("window.location.hash = 'overview'", sessionId);
		await cdp.send("Page.reload", {}, sessionId);
		await cdp.waitFor(
			`(async () => {
				const res = await fetch('/api/auth/get-session', { credentials: 'same-origin' });
				if (!res.ok) return false;
				const data = await res.json();
				return data?.user?.email === ${JSON.stringify(memberEmail)} && document.readyState === 'complete';
			})()`,
			"member session active in browser",
			sessionId,
			15_000,
			{ awaitPromise: true },
		);
		// Members may browse the hub's inventory and notes while signed in, but never keep a copy.
		await cdp.waitFor(
			"document.body.innerText.includes('Alpha Synthetic NAS')",
			"member workspace opens at the first try",
			sessionId,
		);
		await sleep(300);
		currentStage = "7e-member-snapshot-check";
		const memberSnapshot = await cdp.eval(
			`localStorage.getItem(${JSON.stringify(SNAPSHOT_KEY)})`,
			sessionId,
		);
		assert.equal(memberSnapshot, null, "Member session must not persist a private owner offline snapshot");

		// Go offline as Member -> reload must show clean fallback with zero Owner A / Member leakage!
		currentStage = "7f-member-offline-reload";
		await setBrowserOffline(true);
		await cdp.send("Page.reload", {}, sessionId);
		await cdp.waitFor(
			"document.body.innerText.includes('No private workspace snapshot is saved on this device')",
			"clean offline fallback for member session",
			sessionId,
		);
		const memberOfflineText = await cdp.eval("document.body.innerText", sessionId);
		assert.ok(!memberOfflineText.includes("Alpha Synthetic NAS"));
		assert.ok(!memberOfflineText.includes("Alpha Synthetic Runbook"));

		console.log(
			JSON.stringify(
				{
					ok: true,
					checks: [
						"owner-snapshot-persisted-with-timestamp-and-session-expiry",
						"in-tab-offline-readonly-and-disabled-writes",
						"cold-offline-navigation-and-device-kb-views",
						"zero-offline-mutation-requests",
						"offline-session-expiry-live-and-cold-purge-no-leakage",
						"reconnect-recovery-and-controls-reenabled",
						"sample-switch-clears-snapshot-no-leakage",
						"sign-out-and-member-cross-account-isolation",
					],
				},
				null,
				2,
			),
		);
	} catch (error) {
		console.error(`T240 browser check failed at stage "${currentStage}":`, error);
		if (serverLog.trim()) {
			console.error("Server output:\n", serverLog.slice(-2000));
		}
		process.exitCode = 1;
	} finally {
		for (const client of swClients.values()) {
			try {
				client.close();
			} catch {}
		}
		if (browserCdp) {
			try {
				browserCdp.close();
			} catch {}
		}
		if (chrome) {
			try {
				chrome.cdp.close();
			} catch {}
			chrome.proc.kill("SIGKILL");
		}
		serverProc.kill("SIGTERM");
		await sleep(200);
		if (!serverProc.killed) serverProc.kill("SIGKILL");
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

void main();

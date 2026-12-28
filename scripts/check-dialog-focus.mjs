#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const serverEntry = path.join(root, ".output/server/index.mjs");
const chromeCandidates = [
	process.env.ANCHARR_CHROME_PATH,
	path.join(
		os.homedir(),
		"Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell",
	),
	path.join(
		os.homedir(),
		"Library/Caches/ms-playwright/chromium_headless_shell-1194/chrome-headless-shell-mac-arm64/chrome-headless-shell",
	),
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);
const chromePath = chromeCandidates.find(existsSync);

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

async function waitFor(check, label, timeoutMs = 20_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const value = await check();
			if (value) return value;
		} catch {
			// The local process is still starting or the page is navigating.
		}
		await sleep(100);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

class Cdp {
	constructor(ws) {
		this.ws = ws;
		this.nextId = 1;
		this.pending = new Map();
		this.listeners = new Map();
		ws.addEventListener("message", ({ data }) => {
			const msg = JSON.parse(String(data));
			if (!msg.id) {
				this.listeners.get(msg.method)?.(msg.params);
				return;
			}
			const pending = this.pending.get(msg.id);
			if (!pending) return;
			this.pending.delete(msg.id);
			msg.error
				? pending.reject(new Error(msg.error.message))
				: pending.resolve(msg.result);
		});
	}

	on(method, listener) {
		this.listeners.set(method, listener);
	}

	send(method, params = {}) {
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP timed out: ${method}`));
			}, 10_000);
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
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	async eval(expression, awaitPromise = false) {
		const result = await this.send("Runtime.evaluate", {
			expression,
			awaitPromise,
			returnByValue: true,
		});
		if (result.exceptionDetails)
			throw new Error(result.exceptionDetails.text ?? "Browser evaluation failed");
		return result.result?.value;
	}
}

async function launchChrome(profile) {
	assert.ok(chromePath, "No local Chromium or Chrome found");
	const port = await freePort();
	const proc = spawn(
		chromePath,
		[
			"--headless=new",
			`--remote-debugging-port=${port}`,
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-networking",
			"--disable-sync",
			"--disable-extensions",
			"--host-resolver-rules=MAP localhost 127.0.0.1",
			"--window-size=1440,960",
			"about:blank",
		],
		{ stdio: "ignore" },
	);
	const target = await waitFor(async () => {
		const response = await fetch(`http://127.0.0.1:${port}/json/list`);
		if (!response.ok) return;
		return (await response.json()).find((item) => item.type === "page");
	}, "Chromium DevTools");
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", reject, { once: true });
	});
	return { proc, cdp: new Cdp(ws) };
}

async function press(cdp, key) {
	const windowsVirtualKeyCode = key === "Enter" ? 13 : 27;
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyDown",
		key,
		code: key,
		windowsVirtualKeyCode,
		nativeVirtualKeyCode: windowsVirtualKeyCode,
	});
	if (key === "Enter")
		await cdp.send("Input.dispatchKeyEvent", {
			type: "char",
			key,
			code: key,
			text: "\r",
			unmodifiedText: "\r",
			windowsVirtualKeyCode,
			nativeVirtualKeyCode: windowsVirtualKeyCode,
		});
	await cdp.send("Input.dispatchKeyEvent", {
		type: "keyUp",
		key,
		code: key,
		windowsVirtualKeyCode,
		nativeVirtualKeyCode: windowsVirtualKeyCode,
	});
	await sleep(150);
}

async function hotkey(cdp, key, code, windowsVirtualKeyCode) {
	for (const type of ["keyDown", "keyUp"])
		await cdp.send("Input.dispatchKeyEvent", {
			type,
			key,
			code,
			modifiers: 1,
			windowsVirtualKeyCode,
			nativeVirtualKeyCode: windowsVirtualKeyCode,
		});
	await sleep(150);
}

async function focusOpener(cdp, selector) {
	const found = await cdp.eval(`(() => {
		const element = document.querySelector(${JSON.stringify(selector)});
		if (!element || !element.isConnected) return false;
		window.__t246Opener = element;
		element.focus();
		return document.activeElement === element;
	})()`);
	assert.equal(found, true, `Could not focus trigger ${selector}`);
	await press(cdp, "Enter");
	await waitFor(async () =>
		cdp.eval("Boolean(document.querySelector('[role=dialog]'))"),
		`dialog for ${selector}`,
	);
}

async function assertReturned(cdp, label) {
	await waitFor(
		async () =>
			cdp.eval("document.activeElement === window.__t246Opener"),
		`focus return to ${label}`,
	);
}

async function closeByEscape(cdp, selector, label) {
	await focusOpener(cdp, selector);
	await press(cdp, "Escape");
	await assertReturned(cdp, label);
}

async function assertLandmarkFocus(cdp, label) {
	await waitFor(
		async () =>
			cdp.eval("document.activeElement === document.querySelector('main.hub-main')"),
		label,
	);
}

async function closeByButton(cdp, selector, label) {
	await focusOpener(cdp, selector);
	await cdp.eval("document.querySelector('[role=dialog] button[aria-label=Close]').click()");
	await assertReturned(cdp, label);
}

async function closeByAction(cdp, selector, label, action) {
	await focusOpener(cdp, selector);
	await action();
	await assertReturned(cdp, label);
}

async function assertLandmarkFallback(cdp) {
	await focusOpener(cdp, 'button[aria-label="Notifications"]');
	await cdp.eval("window.__t246Opener.remove()");
	await press(cdp, "Escape");
	await waitFor(
		async () =>
			cdp.eval("document.activeElement === document.querySelector('main.hub-main')"),
		"focus to return to workspace landmark after trigger removal",
	);
}

async function showOverview(cdp) {
	await cdp.eval("window.location.hash = 'overview'");
	await sleep(150);
	if (await cdp.eval("location.hash === '#welcome' || Boolean(document.querySelector('.setup-guide'))")) {
		await waitFor(async () => cdp.eval("[...document.querySelectorAll('button')].some((button) => button.textContent.trim() === 'Skip for now')"), "synthetic setup skip control");
		await cdp.eval(`(() => {
			const skip = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Skip for now');
			skip.click();
		})()`);
	}
	await waitFor(async () => cdp.eval("location.hash === '#overview' && Boolean(document.querySelector('main.hub-main')) && !document.querySelector('.setup-guide')"), "synthetic overview");
}

async function checkHotkeySearch(cdp, suffix) {
	await focusOpener(cdp, 'button.hub-search[aria-label="Search dashboard"]');
	await cdp.eval(`(() => {
		const input = document.querySelector('[role=dialog] input[type=search]');
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'synthetic query');
		input.dispatchEvent(new Event('input', { bubbles: true }));
		document.querySelector('[role=dialog] button[aria-label=Close]').focus();
	})()`);
	for (const [key, code, virtualKey] of [["k", "KeyK", 75], ["/", "Slash", 191]]) {
		await hotkey(cdp, key, code, virtualKey);
		await sleep(150);
		assert.equal(
			await cdp.eval("document.querySelector('[role=dialog] input[type=search]').value"),
			"synthetic query",
			`Repeated ${code} cleared Search ${suffix}`,
		);
	}
	await press(cdp, "Escape");
	await assertReturned(cdp, `Search button opener ${suffix}`);
	await cdp.eval("document.querySelector('main.hub-main').focus()");
	await sleep(150);
	await hotkey(cdp, "k", "KeyK", 75);
	await sleep(250);
	await waitFor(async () => cdp.eval("Boolean(document.querySelector('[role=dialog] input[type=search]'))"), `fresh hotkey Search ${suffix}`);
	assert.equal(
		await cdp.eval("document.querySelector('[role=dialog] input[type=search]').value"),
		"",
		`Fresh hotkey Search kept an old query ${suffix}`,
	);
	await press(cdp, "Escape");
	await assertLandmarkFocus(cdp, `hotkey Search focus ${suffix}`);
	// From a button on the page, a hotkey goes back to that button.
	await cdp.eval("document.querySelector('button.hub-search').focus()");
	await hotkey(cdp, "k", "KeyK", 75);
	await waitFor(async () => cdp.eval("Boolean(document.querySelector('[role=dialog] input[type=search]'))"), `Search from a page button ${suffix}`);
	await press(cdp, "Escape");
	await sleep(150);
	assert.equal(
		await cdp.eval("document.activeElement?.matches('button.hub-search')"),
		true,
		`Hotkey Search did not return to the page button ${suffix}`,
	);
}

async function checkHotkeyFocus(cdp) {
	await cdp.send("Emulation.setDeviceMetricsOverride", {
		width: 1440,
		height: 960,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await cdp.eval(`(() => {
		const trigger = [...document.querySelectorAll('button')].find((button) => button.getAttribute('aria-label')?.endsWith('Account and admin menu') && button.getClientRects().length);
		trigger.focus();
	})()`);
	await press(cdp, "Enter");
	await waitFor(async () => cdp.eval("Boolean(document.querySelector('[role=menuitem]'))"), "account portal");
	await cdp.eval("document.querySelector('[role=menuitem]').focus()");
	await hotkey(cdp, "k", "KeyK", 75);
	await waitFor(async () => cdp.eval("Boolean(document.querySelector('[role=dialog]'))"), "Search from account portal");
	await press(cdp, "Escape");
	await assertLandmarkFocus(cdp, "hotkey Search opened over account portal");

	await cdp.eval("document.querySelector('.hub-rail nav button').focus()");
	await hotkey(cdp, "k", "KeyK", 75);
	await waitFor(async () => cdp.eval("Boolean(document.querySelector('[role=dialog]'))"), "Search from navigation");
	await cdp.send("Emulation.setDeviceMetricsOverride", {
		width: 402,
		height: 874,
		deviceScaleFactor: 1,
		mobile: true,
	});
	await sleep(150);
	await press(cdp, "Escape");
	await assertLandmarkFocus(cdp, "hotkey Search opened over stale navigation");

	await cdp.eval(`(() => {
		const trigger = [...document.querySelectorAll('button')].find((button) => button.getAttribute('aria-label')?.endsWith('Account and admin menu') && button.getClientRects().length);
		trigger.focus();
	})()`);
	await press(cdp, "Enter");
	await waitFor(async () => cdp.eval("Boolean(document.querySelector('[role=menuitem]'))"), "mobile account portal");
	await cdp.eval("document.querySelector('[role=menuitem]').focus()");
	await hotkey(cdp, "k", "KeyK", 75);
	await waitFor(async () => cdp.eval("Boolean(document.querySelector('[role=dialog]'))"), "Search from mobile account portal");
	await press(cdp, "Escape");
	await assertLandmarkFocus(cdp, "hotkey Search opened over mobile account portal");
}

async function main() {
	assert.ok(existsSync(serverEntry), `Missing ${serverEntry}; run the production build first`);
	const temp = mkdtempSync(path.join(os.tmpdir(), "ancharr-t246-focus-"));
	const port = await freePort();
	const baseUrl = `http://localhost:${port}`;
	const setupCode = randomBytes(18).toString("hex");
	writeFileSync(path.join(temp, ".setup-code"), setupCode, { mode: 0o600 });
	const server = spawn(process.execPath, [serverEntry], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			HOME: temp,
			NODE_ENV: "production",
			NITRO_HOST: "127.0.0.1",
			PORT: String(port),
			BETTER_AUTH_URL: baseUrl,
			BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
			ANCHARR_MASTER_KEY: randomBytes(32).toString("base64"),
			DATABASE_URL: path.join(temp, "ancharr.db"),
			ANCHARR_KB_DIR: path.join(temp, "kb"),
			ANCHARR_LOCAL_SETUP: "true",
		},
		stdio: "ignore",
	});
	let chrome;
	try {
		await waitFor(async () => {
			const response = await fetch(`${baseUrl}/api/health`);
			return response.ok;
		}, "isolated local app health");
		const setup = await fetch(`${baseUrl}/api/setup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: baseUrl },
			body: JSON.stringify({
				name: "Synthetic T246 Owner",
				email: "t246@synthetic.example",
				password: "Synthetic-T246-Password-1234!",
				setupCode,
			}),
		});
		assert.equal(
			setup.status,
			201,
			`Synthetic account setup failed (${setup.status}): ${await setup.text()}`,
		);
		chrome = await launchChrome(path.join(temp, "chrome"));
		const { cdp } = chrome;
		const externalRequests = [];
		cdp.on("Fetch.requestPaused", ({ requestId, request }) => {
			const local = new URL(request.url).origin === baseUrl;
			if (!local) externalRequests.push(request.url);
			void cdp.send(local ? "Fetch.continueRequest" : "Fetch.failRequest", {
				requestId,
				...(local ? {} : { errorReason: "BlockedByClient" }),
			});
		});
		await cdp.send("Fetch.enable", {
			patterns: [{ urlPattern: "http://*/*" }, { urlPattern: "https://*/*" }],
		});
		await cdp.send("Page.enable");
		await cdp.send("Runtime.enable");
		await cdp.send("Emulation.setDeviceMetricsOverride", {
			width: 1440,
			height: 960,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await cdp.send("Page.navigate", { url: baseUrl });
		await waitFor(async () => cdp.eval("document.readyState === 'complete'"), "initial page load");
		const signedIn = await cdp.eval(`(async () => {
			const response = await fetch('/api/auth/sign-in/email', {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ email: 't246@synthetic.example', password: 'Synthetic-T246-Password-1234!' })
			});
			return response.status;
		})()`, true);
		assert.equal(signedIn, 200, "Browser synthetic sign-in failed");
		await cdp.eval("window.location.hash = 'overview'");
		await cdp.send("Page.reload");
		await waitFor(async () => cdp.eval("document.querySelector('main.hub-main') !== null"), "signed-in workspace");
		await showOverview(cdp);

		for (const viewport of [
			{ width: 402, height: 874, mobile: true },
			{ width: 1440, height: 960, mobile: false },
		]) {
			await cdp.send("Emulation.setDeviceMetricsOverride", {
				...viewport,
				deviceScaleFactor: 1,
			});
			await showOverview(cdp);
			const suffix = `${viewport.width}x${viewport.height}`;
			await closeByEscape(cdp, 'button[aria-label="Notifications"]', `Notifications Escape ${suffix}`);
			await closeByButton(cdp, 'button[aria-label="Notifications"]', `Notifications Close ${suffix}`);
			await closeByAction(
				cdp,
				'button[aria-label="Notifications"]',
				`Notifications finish ${suffix}`,
				() => cdp.eval(`(() => {
					const button = [...document.querySelectorAll('[role=dialog] button')].find((item) => item.textContent.includes('Keep in-app alerts only'));
					if (!button) throw new Error('Missing Keep in-app alerts only action');
					button.click();
				})()`),
			);

			await closeByEscape(cdp, 'button.hub-search[aria-label="Search dashboard"]', `Search Escape ${suffix}`);
			await closeByButton(cdp, 'button.hub-search[aria-label="Search dashboard"]', `Search Close ${suffix}`);
			await checkHotkeySearch(cdp, suffix);
			// A chosen result opens its page, so the keyboard goes on there.
			await focusOpener(cdp, 'button.hub-search[aria-label="Search dashboard"]');
			await cdp.eval(`(() => {
				const result = [...document.querySelectorAll('[role=dialog] button')].find((item) => item.textContent.trim().startsWith('Network'));
				if (!result) throw new Error('Missing Network search result');
				result.click();
			})()`);
			await assertLandmarkFocus(cdp, `Search finish ${suffix}`);
			await cdp.eval("window.location.hash = 'overview'");
			await waitFor(async () => cdp.eval("location.hash.includes('overview')"), "overview route");

			await closeByEscape(cdp, 'button.hub-add', `Add device Escape ${suffix}`);
			await closeByButton(cdp, 'button.hub-add', `Add device Close ${suffix}`);
			await focusOpener(cdp, 'button.hub-add');
			await cdp.eval(`(() => {
						const name = document.querySelector('#device-name');
						const ip = document.querySelector('#device-ip');
						if (!name || !ip) throw new Error('Add device form did not load');
						for (const [element, value] of [[name, ${JSON.stringify(`T246 Synthetic Device ${suffix}`)}], [ip, ${JSON.stringify(viewport.width === 402 ? "10.246.0.1" : "10.246.0.2")} ]]) {
							const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
							setter.call(element, value);
							element.dispatchEvent(new Event('input', { bubbles: true }));
							element.dispatchEvent(new Event('change', { bubbles: true }));
						}
						const form = name.closest('form');
						form.requestSubmit();
					})()`);
			await waitFor(
				async () =>
					cdp.eval(
						"[...document.querySelectorAll('[role=dialog] button')].some((item) => item.textContent.includes('Approve and save device'))",
					),
				"synthetic device plan review",
			);
			await cdp.eval(`(() => {
				const button = [...document.querySelectorAll('[role=dialog] button')].find((item) => item.textContent.includes('Approve and save device'));
				button.click();
			})()`);
			await waitFor(
				async () =>
					cdp.eval(
						"[...document.querySelectorAll('[role=dialog] button')].some((item) => item.textContent.trim() === 'View device')",
					),
				"synthetic device save receipt",
			);
			await cdp.eval(`(() => {
				const button = [...document.querySelectorAll('[role=dialog] button')].find((item) => item.textContent.trim() === 'View device');
				button.click();
			})()`);
			await waitFor(async () => cdp.eval("!document.querySelector('[role=dialog]')"), "Add device finishing action closes dialog");
			await assertLandmarkFocus(cdp, `Add device finishing action fallback ${suffix}`);
		}
		await checkHotkeyFocus(cdp);
		await cdp.send("Emulation.setDeviceMetricsOverride", {
			width: 1440,
			height: 960,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await showOverview(cdp);
		await waitFor(async () => cdp.eval("document.querySelector('button[aria-label=Notifications]') !== null"), "notification trigger before disconnected fallback");
		await assertLandmarkFallback(cdp);
		assert.deepEqual(externalRequests, [], "External browser requests were attempted");

		console.log("T246 Chromium focus and hotkey checks passed at 402x874 and 1440x960; external requests blocked.");
	} finally {
		chrome?.cdp.ws.close();
		if (chrome?.proc.exitCode === null) chrome.proc.kill("SIGTERM");
		if (server.exitCode === null) server.kill("SIGTERM");
		await new Promise((resolve) => {
			if (server.exitCode !== null) return resolve();
			server.once("exit", resolve);
			setTimeout(resolve, 2_000).unref();
		});
		rmSync(temp, { recursive: true, force: true });
	}
}

await main();

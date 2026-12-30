#!/usr/bin/env node
// Drives "Sign in with Ancharr" in a real Chromium against the production build and a synthetic
// client on another site: signed out, password, second factor, consent, callback, logout.
// Set OAUTH_FLOW_SHOTS to a folder to keep screenshots.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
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
		ws.addEventListener("message", ({ data }) => {
			const msg = JSON.parse(String(data));
			if (!msg.id) return;
			const pending = this.pending.get(msg.id);
			if (!pending) return;
			this.pending.delete(msg.id);
			msg.error
				? pending.reject(new Error(msg.error.message))
				: pending.resolve(msg.result);
		});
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

const owner = {
	name: "Synthetic OAuth Owner",
	email: "oauth@synthetic.example",
	password: "Synthetic-OAuth-Password-1234!",
};

function authenticatorCode(uri) {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	const bits = [...new URL(uri).searchParams.get("secret").replace(/=+$/, "")]
		.map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0"))
		.join("");
	const key = Buffer.from(
		bits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)),
	);
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
	const digest = createHmac("sha1", key).update(counter).digest();
	const offset = digest[19] & 15;
	return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** A native client on 127.0.0.1, which is another site than localhost. It finds Ancharr by discovery. */
async function startClient(baseUrl) {
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const redirectUri = `${origin}/callback`;
	const client = { origin, redirectUri, id: "", last: undefined, tokens: undefined };
	let flow;
	client.metadata = async () => {
		const response = await fetch(`${baseUrl}/api/auth/.well-known/openid-configuration`);
		assert.equal(response.status, 200);
		return await response.json();
	};
	const server = http.createServer(async (request, response) => {
		const url = new URL(request.url, origin);
		const page = (body) => {
			response.setHeader("Content-Type", "text/html");
			response.end(`<!doctype html><title>client</title>${body}`);
		};
		try {
			const metadata = await client.metadata();
			if (url.pathname === "/start") {
				const verifier = randomBytes(48).toString("base64url");
				flow = { verifier, state: randomBytes(8).toString("hex") };
				const query = new URLSearchParams({
					response_type: "code",
					client_id: client.id,
					redirect_uri: redirectUri,
					scope: "openid profile email offline_access",
					// Number-like values must survive the hub's router untouched.
					state: flow.state,
					nonce: "1e5",
					code_challenge: createHash("sha256").update(verifier).digest("base64url"),
					code_challenge_method: "S256",
				});
				for (const [key, value] of url.searchParams) query.set(key, value);
				response.writeHead(302, { Location: `${metadata.authorization_endpoint}?${query}` });
				return response.end();
			}
			if (url.pathname === "/callback") {
				client.last = Object.fromEntries(url.searchParams);
				assert.equal(client.last.iss, metadata.issuer);
				assert.equal(client.last.state, flow.state);
				if (!client.last.code) return page("<h1>denied</h1>");
				const exchanged = await fetch(metadata.token_endpoint, {
					method: "POST",
					body: new URLSearchParams({
						grant_type: "authorization_code",
						client_id: client.id,
						code: client.last.code,
						code_verifier: flow.verifier,
						redirect_uri: redirectUri,
					}),
				});
				client.tokens = await exchanged.json();
				assert.equal(exchanged.status, 200, JSON.stringify(client.tokens));
				const claims = JSON.parse(Buffer.from(client.tokens.id_token.split(".")[1], "base64url"));
				assert.equal(claims.nonce, "1e5");
				assert.equal(claims.iss, metadata.issuer);
				const user = await client.userInfo();
				assert.equal(user.status, 200);
				return page(`<h1>connected ${(await user.json()).email}</h1>`);
			}
			if (url.pathname === "/post-logout")
				return page(`<form method="post" action="${metadata.end_session_endpoint}"><input type="hidden" name="client_id" value="${client.id}"><button>Log out</button></form>`);
			if (url.pathname === "/logged-out") return page("<h1>logged out</h1>");
			response.statusCode = 404;
			response.end();
		} catch (error) {
			client.error = error;
			response.statusCode = 500;
			response.end(String(error));
		}
	});
	client.userInfo = async () =>
		fetch((await client.metadata()).userinfo_endpoint, {
			headers: { Authorization: `Bearer ${client.tokens.access_token}` },
		});
	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	client.close = () => {
		server.closeAllConnections();
		server.close();
	};
	return client;
}

async function main() {
	assert.ok(existsSync(serverEntry), `Missing ${serverEntry}; run the production build first`);
	const temp = mkdtempSync(path.join(os.tmpdir(), "ancharr-oauth-flow-"));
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
			ANCHARR_OAUTH_PROVIDER_AUTH: "true",
		},
		stdio: ["ignore", "ignore", "inherit"],
	});
	let chrome;
	let client;
	try {
		await waitFor(async () => (await fetch(`${baseUrl}/api/health`)).ok, "isolated local app health");

		// Issuer-relative metadata through the built server's own routing.
		for (const url of [
			`${baseUrl}/.well-known/oauth-authorization-server/api/auth`,
			`${baseUrl}/api/auth/.well-known/openid-configuration`,
			`${baseUrl}/api/auth/.well-known/oauth-authorization-server`,
		]) {
			const response = await fetch(url);
			assert.equal(response.status, 200, url);
			const metadata = await response.json();
			assert.equal(metadata.issuer, `${baseUrl}/api/auth`);
			assert.equal(metadata.backchannel_logout_supported, false);
			assert.equal(metadata.backchannel_logout_session_supported, false);
			assert.deepEqual(metadata.scopes_supported, ["openid", "profile", "email", "offline_access", "ancharr:read", "ancharr:mcp:read", "ancharr:mcp:propose"]);
			const head = await fetch(url, { method: "HEAD" });
			assert.equal(head.status, 200, `HEAD ${url}`);
		}

		let cookie = "";
		const post = async (route, body) => {
			const response = await fetch(`${baseUrl}${route}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: baseUrl, Cookie: cookie },
				body: JSON.stringify(body),
			});
			const set = response.headers.getSetCookie().map((value) => value.split(";")[0]);
			if (set.some((value) => value.includes("session_token="))) cookie = set.join("; ");
			const text = await response.text();
			assert.ok(response.ok, `${route}: ${response.status} ${text}`);
			return JSON.parse(text);
		};
		await post("/api/setup", { ...owner, setupCode });
		const { email, password } = owner;
		await post("/api/auth/sign-in/email", { email, password });
		const { totpURI } = await post("/api/auth/two-factor/enable", { password, method: "totp" });
		await post("/api/auth/two-factor/verify-totp", { code: authenticatorCode(totpURI) });

		client = await startClient(baseUrl);
		const created = await post("/api/admin/oauth-clients", {
			client_name: "Synthetic Media App",
			redirect_uris: [client.redirectUri],
			post_logout_redirect_uris: [`${client.origin}/logged-out`],
			token_endpoint_auth_method: "none",
			application_type: "native",
		});
		client.id = created.client_id;

		chrome = await launchChrome(path.join(temp, "chrome"));
		const { cdp } = chrome;
		await cdp.send("Page.enable");
		await cdp.send("Runtime.enable");

		const at = (check, label) => waitFor(() => cdp.eval(`Boolean(${check})`), label);
		const heading = (text) =>
			at(`document.querySelector('h1')?.textContent.includes(${JSON.stringify(text)})`, `"${text}"`);
		const go = (url) => cdp.send("Page.navigate", { url });
		const type = async (selector, text) => {
			await at(`document.querySelector(${JSON.stringify(selector)})`, selector);
			await cdp.eval(`document.querySelector(${JSON.stringify(selector)}).focus()`);
			await cdp.send("Input.insertText", { text });
		};
		/** A real pointer press, so form-action and user activation behave as for a person. */
		const click = async (label) => {
			const button = `[...document.querySelectorAll('button')].find((item) => item.textContent.trim() === ${JSON.stringify(label)} && !item.disabled)`;
			await at(button, `button ${label}`);
			const { x, y, width, height } = await cdp.eval(`(() => { const b = ${button}; b.scrollIntoView({ block: 'center' }); return b.getBoundingClientRect().toJSON(); })()`);
			assert.ok(height >= 44, `${label} is ${height}px high`);
			for (const kind of ["mousePressed", "mouseReleased"])
				await cdp.send("Input.dispatchMouseEvent", {
					type: kind,
					x: x + width / 2,
					y: y + height / 2,
					button: "left",
					clickCount: 1,
				});
		};
		const look = async (name) => {
			assert.equal(
				await cdp.eval("document.documentElement.scrollWidth > innerWidth"),
				false,
				`${name} scrolls sideways`,
			);
			if (!process.env.OAUTH_FLOW_SHOTS) return;
			const { data } = await cdp.send("Page.captureScreenshot");
			writeFileSync(path.join(process.env.OAUTH_FLOW_SHOTS, `${name}.png`), Buffer.from(data, "base64"));
		};
		const signIn = async (suffix) => {
			await heading("Sign in to continue");
			assert.equal(await cdp.eval("location.pathname"), "/");
			await look(`login-${suffix}`);
			await type("#sign-in-email", email);
			await type("#sign-in-password", password);
			await click("Sign in");
			await heading("Verify it’s you");
			await look(`second-factor-${suffix}`);
			await type("#second-factor", authenticatorCode(totpURI));
			await click("Verify and sign in");
		};

		for (const viewport of [
			{ width: 402, height: 874, mobile: true },
			{ width: 1440, height: 960, mobile: false },
		]) {
			const suffix = `${viewport.width}x${viewport.height}`;
			await cdp.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1 });
			await cdp.send("Network.clearBrowserCookies");

			// Signed out: sign-in, second factor and consent lead back to the client with a code.
			await go(`${client.origin}/start?prompt=consent`);
			await signIn(suffix);
			await heading("Synthetic Media App");
			assert.equal(await cdp.eval("location.pathname"), "/oauth/consent");
			assert.ok(await cdp.eval(`document.body.textContent.includes(${JSON.stringify(new URL(client.origin).host)})`));
			await look(`consent-${suffix}`);
			await click("Allow");
			await heading(`connected ${email}`);
			assert.equal(await cdp.eval("location.origin"), client.origin);

			// Consent is remembered; a signed-in person goes straight through.
			await go(`${client.origin}/start`);
			await heading(`connected ${email}`);

			// The client may insist on a new sign-in although a session exists.
			for (const again of ["prompt=login", "max_age=0"]) {
				client.last = undefined;
				await go(`${client.origin}/start?${again}`);
				await signIn(suffix);
				await waitFor(() => client.last?.code, `callback after ${again}`);
				await heading(`connected ${email}`);
			}

			// Refusing also reaches the client.
			await go(`${client.origin}/start?prompt=consent`);
			await click("Deny");
			await heading("denied");
			assert.equal(client.last.error, "access_denied");

			// Logout started by the client, back to its registered page.
			await go(
				`${(await client.metadata()).end_session_endpoint}?${new URLSearchParams({
					id_token_hint: client.tokens.id_token,
					post_logout_redirect_uri: `${client.origin}/logged-out`,
				})}`,
			);
			await heading("logged out");
			await go(baseUrl);
			await heading("Welcome home");

			// Leaving a request opens Ancharr itself and drops the request.
			await go(`${client.origin}/start`);
			await heading("Sign in to continue");
			await click("Cancel and open Ancharr");
			await heading("Welcome home");
			assert.equal(await cdp.eval("location.search"), "");

			// Logout posted from the client's own page asks first, then ends the session.
			await go(`${client.origin}/start`);
			await signIn(suffix);
			await heading(`connected ${email}`);
			await go(`${client.origin}/post-logout`);
			await at("document.querySelector('form')", "client logout form");
			await cdp.eval("document.querySelector('form').requestSubmit()");
			await at("location.pathname === '/api/auth/oauth2/end-session' && document.querySelector('form')", "logout confirmation");
			await cdp.eval("document.querySelector('form').requestSubmit(document.querySelector('button'))");
			await at("location.pathname === '/api/auth/oauth2/end-session/confirm'", "confirmed logout");
			await go(baseUrl);
			await heading("Welcome home");
			assert.equal((await client.userInfo()).status, 401);
			assert.equal(client.error, undefined);
		}
		console.log("OAuth sign-in, consent, callback and logout passed in Chromium at 402x874 and 1440x960.");
	} catch (error) {
		if (chrome && process.env.OAUTH_FLOW_SHOTS) {
			const { data } = await chrome.cdp.send("Page.captureScreenshot");
			writeFileSync(path.join(process.env.OAUTH_FLOW_SHOTS, "failure.png"), Buffer.from(data, "base64"));
		}
		if (client?.error) console.error("Synthetic client:", client.error);
		if (chrome) console.error("Browser at:", await chrome.cdp.eval("location.href + '\\n' + document.body.innerText.slice(0, 600)").catch(() => "unknown"));
		throw error;
	} finally {
		client?.close();
		chrome?.cdp.ws.close();
		if (chrome?.proc.exitCode === null) chrome.proc.kill("SIGTERM");
		if (server.exitCode === null) server.kill("SIGTERM");
		await new Promise((resolve) => {
			if (server.exitCode !== null) return resolve();
			server.once("exit", resolve);
			setTimeout(resolve, 2_000).unref();
		});
		rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

await main();

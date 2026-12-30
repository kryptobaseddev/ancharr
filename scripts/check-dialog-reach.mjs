#!/usr/bin/env node
/**
 * Long dialogs on a phone, 402x874 (T334). It starts the built server with throwaway data and
 * answers the findings and the Tailscale connection itself, so no provider is contacted and no push
 * subscription is made. By touch, mouse wheel and keyboard it checks that the title and Close stay
 * in place while the body scrolls, and that push setup comes before the long lists.
 *
 *   pnpm run build
 *   ANCHARR_PLAYWRIGHT=/path/to/node_modules/playwright-core node scripts/check-dialog-reach.mjs
 *
 * ANCHARR_CHROME_PATH picks another Chromium, and ANCHARR_SHOTS a folder for pictures.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const { chromium } = createRequire(import.meta.url)(
	process.env.ANCHARR_PLAYWRIGHT ?? "playwright-core",
);
const port = await new Promise((resolve, reject) => {
	const probe = net.createServer().once("error", reject);
	probe.listen(0, "127.0.0.1", () => {
		const { port } = probe.address();
		probe.close(() => resolve(port));
	});
});
const base = "http://localhost:" + port;
const temporary = mkdtempSync(path.join(os.tmpdir(), "ancharr-dialogs-"));
const server = spawn(
	process.execPath,
	[path.join(root, ".output/server/index.mjs")],
	{
		cwd: temporary,
		stdio: "ignore",
		env: {
			PATH: process.env.PATH,
			HOME: temporary,
			NODE_ENV: "production",
			DATABASE_URL: path.join(temporary, "ancharr.db"),
			ANCHARR_KB_DIR: path.join(temporary, "kb"),
			ANCHARR_MASTER_KEY: randomBytes(32).toString("hex"),
			ANCHARR_TAILSCALE_TAGGING: "true",
			ANCHARR_TAILSCALE_TAG_TOKEN: randomBytes(32).toString("hex"),
			BETTER_AUTH_URL: base,
			BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
			PORT: String(port),
			NITRO_HOST: "127.0.0.1",
			ANCHARR_HIBP_MODE: "disabled",
		},
	},
);
const VIEWPORT = { width: 402, height: 874 };
const NAS = "Synthetic NAS";
const at = "2030-01-01T00:00:00.000Z";
const account = {
	name: "Test Owner",
	email: "owner@example.test",
	password: randomBytes(18).toString("base64url") + "aA1!",
};
const findings = Array.from({ length: 8 }, (_, index) => ({
	fingerprint: "synthetic-" + index,
	routine: "connection-health",
	severity: "warning",
	title: "Synthetic finding " + (index + 1),
	detail: "A synthetic connection did not answer.",
	firstSeen: at,
	subject: { type: "provider", id: "synthetic", name: "Synthetic" },
	source: "Synthetic saved reading",
	ask: "Synthetic question",
}));
const tailscale = {
	id: "tailscale-synthetic",
	driver: "tailscale",
	name: "Synthetic Tailscale",
	baseUrl: "https://api.tailscale.com",
	updatedAt: at,
	reading: {
		ok: true,
		checkedAt: at,
		detail: "Synthetic saved reading",
		items: [
			{
				id: "node:node123",
				name: "synthetic-nas",
				kind: "device",
				status: "online",
			},
		],
	},
};

/** Creates the synthetic owner, or signs in again. True when the owner is new. */
async function signIn(page) {
	await page.goto(base + "/");
	const code = path.join(temporary, ".setup-code");
	const setupCode = existsSync(code) && readFileSync(code, "utf8").trim();
	const post = (url, data) =>
		page.evaluate(
			async ([url, data]) => {
				const response = await fetch(url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(data),
				});
				return response.status;
			},
			[url, data],
		);
	if (setupCode)
		assert.equal(await post("/api/setup", { ...account, setupCode }), 201);
	assert.equal(await post("/api/auth/sign-in/email", account), 200);
	return !!setupCode;
}

/** Leaves the first-run screen, which a new owner sees once, and records one NAS through the form. */
async function recordNas(page) {
	await page.goto(base + "/#welcome");
	await page.reload();
	await page.getByRole("button", { name: "Skip for now" }).click();
	// Each page of Systems has its own add button; Overview has none.
	await page.locator(".hub-page-header").waitFor();
	await page.goto(base + "/#devices");
	await page.locator("button.hub-add:visible").first().click();
	await page.getByRole("radio", { name: /Synology DSM/ }).check();
	await page.locator("#device-name").fill(NAS);
	await page.locator("#device-ip").fill("192.0.2.42");
	await page.locator("#device-ip").press("Enter");
	await page.getByRole("button", { name: /Approve and save/ }).click();
	await page.getByRole("button", { name: "View device" }).waitFor();
}

/** Where the title and Close are, and whether a press at their middle reaches them. */
const frame = (page) =>
	page.evaluate(() => {
		const dialog = document.querySelector("[role=dialog]");
		const place = (element) => {
			const { x, y, width, height } = element.getBoundingClientRect();
			const hit = document.elementFromPoint(x + width / 2, y + height / 2);
			return { x, y, width, height, seen: element.contains(hit) };
		};
		const body = dialog.querySelector(".hub-dialog-scroll");
		return {
			title: place(dialog.querySelector("h2")),
			close: place(dialog.querySelector("button[aria-label=Close]")),
			top: body.scrollTop,
			left: body.scrollHeight - body.clientHeight - body.scrollTop,
			wide: body.scrollWidth - body.clientWidth,
		};
	});

const inputs = {
	touch: {
		press: (_page, target) => target.tap(),
		async scroll(page) {
			const cdp = await page.context().newCDPSession(page);
			await cdp.send("Input.synthesizeScrollGesture", {
				x: VIEWPORT.width / 2,
				y: VIEWPORT.height / 2,
				yDistance: -6000,
				speed: 12000,
				gestureSourceType: "touch",
			});
			await cdp.detach();
		},
		close: (page) => page.getByRole("button", { name: "Close" }).tap(),
	},
	pointer: {
		press: (_page, target) => target.click(),
		async scroll(page) {
			await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2);
			await page.mouse.wheel(0, 6000);
		},
		close: (page) => page.getByRole("button", { name: "Close" }).click(),
	},
	keyboard: {
		async press(page, target) {
			await tabTo(page, target);
			await page.keyboard.press("Enter");
		},
		// Close is last, so the control before it is the end of the body.
		async scroll(page) {
			await tabTo(page, page.getByRole("button", { name: "Close" }));
			await page.keyboard.press("Shift+Tab");
		},
		async close(page) {
			await tabTo(page, page.getByRole("button", { name: "Close" }));
			await page.keyboard.press("Enter");
		},
	},
};

async function tabTo(page, target) {
	for (let presses = 0; presses < 80; presses++) {
		if (await target.evaluate((e) => e === document.activeElement)) {
			const { x, y, width, height } = await target.boundingBox();
			const seen = await target.evaluate(
				(e, [x, y]) => e.contains(document.elementFromPoint(x, y)),
				[x + width / 2, y + height / 2],
			);
			assert.ok(seen, "the keyboard reaches a control out of view: " + target);
			return;
		}
		await page.keyboard.press("Tab");
	}
	assert.fail("the keyboard does not reach " + target);
}

/** Scrolls the open dialog to its end: the title and Close may not move, and Close still closes. */
async function staysInPlace(page, input, title) {
	const dialog = page.getByRole("dialog", { name: title });
	const start = await frame(page);
	assert.ok(start.left > 40, title + ": nothing to scroll, so nothing checked");
	await input.scroll(page);
	let end = await frame(page);
	for (let tries = 0; tries < 40 && end.top < 40; tries++) {
		await sleep(50);
		end = await frame(page);
	}
	await sleep(300);
	end = await frame(page);
	assert.ok(end.top >= 40, title + ": the body did not scroll");
	assert.ok(end.wide <= 0, title + ": wider than the dialog");
	assert.ok(start.title.seen && start.close.seen, title + ": covered at first");
	assert.deepEqual(end.title, start.title, title + ": the title moved");
	assert.deepEqual(end.close, start.close, title + ": Close moved");
	if (process.env.ANCHARR_SHOTS)
		await page.screenshot({
			path: path.join(
				process.env.ANCHARR_SHOTS,
				title.replace(/\W+/g, "-") + "-" + input.name + ".png",
			),
		});
	await input.close(page);
	await dialog.waitFor({ state: "detached" });
	// Closing also goes back in the history, which would undo a navigation started now.
	await sleep(500);
}

async function check(browser, name) {
	const input = { ...inputs[name], name };
	const touch = name === "touch";
	const context = await browser.newContext({
		viewport: VIEWPORT,
		hasTouch: touch,
		isMobile: touch,
		serviceWorkers: "block",
		reducedMotion: "reduce",
	});
	// Enable asks for permission first. The answer is no, so nothing is ever subscribed.
	await context.addInitScript(() => {
		window.permissionAsked = 0;
		Object.defineProperty(Notification, "permission", { get: () => "default" });
		Notification.requestPermission = async () => {
			window.permissionAsked++;
			return "default";
		};
		navigator.serviceWorker.getRegistration = async () => undefined;
	});
	const refused = [];
	const errors = [];
	await context.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (["data:", "blob:"].includes(url.protocol)) return route.continue();
		const write = request.method() !== "GET";
		if (
			url.origin !== base ||
			(write && ["/api/providers", "/api/push"].includes(url.pathname))
		) {
			refused.push(request.method() + " " + url.href);
			return route.abort();
		}
		if (write || url.search) return route.continue();
		if (url.pathname === "/api/providers") {
			const response = await route.fetch();
			const json = await response.json();
			return route.fulfill({
				response,
				json: response.ok() ? { ...json, providers: [tailscale] } : json,
			});
		}
		if (url.pathname === "/api/routines") {
			const response = await route.fetch();
			const json = await response.json();
			if (response.ok())
				json.briefing = { ...json.briefing, status: "attention", findings };
			return route.fulfill({ response, json });
		}
		return route.continue();
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => errors.push(String(error)));
	if (await signIn(page)) await recordNas(page);
	await page.goto(base + "/#more");
	await page.reload();
	const passed = (step) => console.log("PASS " + name + " 402x874 · " + step);

	const bell = page.locator("main").getByRole("button", { name: /^Notifications/ });
	await bell.waitFor();
	await input.press(page, bell);
	const enable = page.getByRole("button", { name: "Enable notifications" });
	await enable.and(page.locator(":enabled")).waitFor();
	const order = await page.evaluate(() => {
		const body = document.querySelector(".hub-dialog-scroll");
		const top = (selector) =>
			body.querySelector(selector).getBoundingClientRect().top;
		return {
			device: top("#notification-device"),
			push: top(".auth-settings-section"),
			findings: top("#notification-activity"),
			rules: top("#notification-rules"),
			listed: body.querySelectorAll(".notification-warnings li").length,
			ruled: body.querySelectorAll(".notification-rules li").length,
			visibleTo: body.getBoundingClientRect().bottom,
			scrolled: body.scrollTop,
		};
	});
	assert.equal(order.scrolled, 0, "Notifications does not open at its top");
	assert.ok(order.device < order.push && order.push < order.findings);
	assert.ok(order.findings < order.rules);
	assert.equal(order.listed, findings.length, "findings are missing");
	assert.ok(order.ruled >= 11, "alert rules are missing");
	const { y, height } = await enable.boundingBox();
	assert.ok(y + height <= order.visibleTo, "push setup needs scrolling first");
	await input.press(page, enable);
	await page.getByText("Notification permission was not granted.").waitFor();
	assert.equal(await page.evaluate(() => window.permissionAsked), 1);
	passed("push setup works without scrolling, before the lists");
	await staysInPlace(page, input, "Notifications");
	passed("Notifications keeps its title and Close");

	await page.goto(base + "/#devices");
	await page.reload();
	await page.locator("button.hub-add:visible").first().waitFor();
	await input.press(page, page.locator("button.hub-add:visible").first());
	await page.locator("#device-name").waitFor();
	await staysInPlace(page, input, "Add device");
	passed("Add device keeps its title and Close");

	await page.goto(base + "/#devices/synthetic-nas");
	await page.reload();
	await input.press(page, page.locator("[data-tag-nas-open]:visible").first());
	const consent = page.locator("#tag-nas-consent");
	await consent.waitFor();
	if (name === "keyboard") {
		await tabTo(page, consent);
		await page.keyboard.press("Space");
	} else await input.press(page, consent);
	await page.locator("#tag-nas-connection").selectOption(tailscale.id);
	await staysInPlace(page, input, "Tailscale tag:nas");
	passed("Tailscale tag:nas keeps its title and Close");

	assert.deepEqual(refused, [], "a request left the test server or its limits");
	assert.deepEqual(errors, [], "the page failed");
	await context.close();
}

let failed = false;
try {
	for (
		let tries = 0;
		!(await fetch(base + "/api/health").catch(() => null))?.ok;
		tries++
	) {
		assert.ok(tries < 100, "the server did not start");
		await sleep(200);
	}
	const browser = await chromium.launch({
		executablePath: process.env.ANCHARR_CHROME_PATH,
	});
	try {
		for (const name of Object.keys(inputs)) await check(browser, name);
	} finally {
		await browser.close();
	}
} catch (error) {
	failed = true;
	console.log("FAIL " + error.message);
} finally {
	server.kill();
	if (server.exitCode === null)
		await new Promise((done) => server.once("exit", done));
	rmSync(temporary, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const playwrightPath =
	process.env.ANCHARR_PLAYWRIGHT ??
	createRequire("/opt/homebrew/lib/node_modules/@playwright/mcp/package.json").resolve(
		"playwright-core",
	);
const playwright = createRequire(import.meta.url)(playwrightPath);
const port = await new Promise((resolve, reject) => {
	const server = net.createServer().once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address();
		server.close(() => resolve(port));
	});
});
const base = `http://127.0.0.1:${port}`;
const temporary = mkdtempSync(path.join(root, ".output", "t347-review-"));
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
const rows = [];
let failures = 0;
let browser;
const record = (name, ok, detail = "") => {
	if (!ok) failures++;
	const row = `${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail.replace(/\s+/g, " ")}` : ""}`;
	rows.push(row);
	console.log(row);
};
const shots = path.join(root, ".output", "review-shots");
mkdirSync(shots, { recursive: true });
const checkedAt = new Date(Date.now() - 3 * 60_000).toISOString();

const item = (index, over = {}) => ({
	id: `f${index}`,
	source: "finding",
	area: "network",
	severity: "warning",
	title: `Example source ${index} does not answer`,
	detail: "It did not answer the last three checks.",
	foundBy: "Connection health",
	condition: "open",
	response: "none",
	firstSeen: checkedAt,
	lastSeen: checkedAt,
	resolvedAt: null,
	evidence: [{ name: "Example source", checkedAt, freshness: "Working" }],
	unknowns: [],
	suggestion: "Look at the device first.",
	page: "network",
	ask: "Why?",
	...over,
});
const areaNames = {
	network: "Network",
	storage: "Storage",
	apps: "Apps and containers",
	backups: "Backups",
	security: "Security",
	smart: "Smart home",
};
const review = (items, over = {}) => ({
	status: items.length ? "attention" : "clear",
	headline: items.length ? "Something needs attention" : "All clear",
	checkedAt,
	open: items.length,
	waiting: items.filter(({ response }) => response === "none").length,
	areas: Object.entries(areaNames).map(([id, label]) => ({
		id,
		label,
		status: items.length ? "attention" : "good",
		open: items.length,
		checked: 1,
		total: 1,
		detail: "1 of 1 source checked.",
	})),
	items,
	omitted: 0,
	resolved: [],
	notChecked: [],
	checkups: [{ id: "c1", startedAt: checkedAt, status: "clear", headline: "All clear" }],
	...over,
});
const long = "Averylongnamewithoutanyspace".repeat(5) + " and more words ".repeat(3);
const cases = {
	clear: review([]),
	unchecked: review([], {
		status: "unchecked",
		headline: "No problems found, but 2 checks have no current result",
		notChecked: [
			{ id: "a", name: "Storage space", area: null, state: "not-run", why: "It ended with an error.", checkedAt: null },
			{ id: "b", name: "Unknown devices", area: "network", state: "not-run", why: "It has not run yet.", checkedAt: null },
		],
	}),
	// Marked "Got it", and then something small and new arrived.
	seen: review([
		item(1, { severity: "info", title: "New small note" }),
		item(2, { severity: "critical", title: "Media pool is failing", response: "acknowledged" }),
	]),
	many: review(
		[
			item(0, { severity: "critical", title: long.slice(0, 160), detail: long.slice(0, 320) }),
			...Array.from({ length: 24 }, (_, index) => item(index + 1, { severity: index % 2 ? "info" : "warning" })),
		],
		{ omitted: 7, open: 32, waiting: 32, resolved: [item(99, { condition: "resolved", resolvedAt: checkedAt })] },
	),
};
const answers = (shown) => ({
	"GET /api/auth/get-session": {
		session: { id: "s", token: "sample", userId: "u", expiresAt: "2040-01-01T00:00:00.000Z", createdAt: checkedAt, updatedAt: checkedAt },
		user: { id: "u", name: "Test Person", email: "person@example.test", emailVerified: true, role: "admin", createdAt: checkedAt, updatedAt: checkedAt },
		access: { canManageUsers: true },
	},
	"GET /api/setup": { needsSetup: false },
	"GET /api/kb?format=workspace": {
		version: 1,
		inventory: { hosts: [{ id: "h", name: "Example server", role: "Server", ip: "192.0.2.20" }] },
		facts: [],
	},
	"GET /api/providers": { providers: [], canSave: true },
	"GET /api/routines": {
		briefing: { status: shown.status, headline: shown.headline, counts: { critical: 0, warning: 0, info: 0 }, findings: [], lastRunAt: checkedAt, approvals: 0, routines: { enabled: 9, total: 9 } },
		review: shown,
		routines: [],
		checks: [],
		runs: [],
		canManage: true,
	},
	"POST /api/routines": { ok: true },
});

/** Controls below 44 px, text that is cut off, parts that lie on each other, and running motion. */
const faults = (page, scope) =>
	page.locator(scope).evaluate((node) => {
		const out = [];
		const seen = (element) => {
			const { width, height } = element.getBoundingClientRect();
			return width > 1 && height > 1 && element.checkVisibility();
		};
		const name = (element) => `${element.tagName} ${(element.ariaLabel ?? element.textContent).trim().slice(0, 40)}`;
		const controls = [...node.querySelectorAll("a, button, summary")].filter(seen);
		for (const control of controls) {
			const { width, height, left, right } = control.getBoundingClientRect();
			if (width < 44 || height < 44) out.push(`small: ${name(control)} ${Math.round(width)}x${Math.round(height)}`);
			if (left < 0 || right > innerWidth + 0.5) out.push(`outside: ${name(control)}`);
			if (!(control.ariaLabel ?? control.textContent).trim()) out.push("a control without a name");
		}
		const blocks = [...controls, ...node.querySelectorAll("h2, h3, p, dd, .routine-badge")].filter(seen);
		for (const [index, a] of blocks.entries()) {
			if (a.scrollWidth > a.clientWidth + 1 && getComputedStyle(a).display !== "inline")
				out.push(`cut: ${name(a)}`);
			for (const b of blocks.slice(index + 1)) {
				if (a.contains(b) || b.contains(a)) continue;
				const [p, q] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
				if (Math.min(p.right, q.right) - Math.max(p.left, q.left) > 1 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 1)
					out.push(`overlap: ${name(a)} / ${name(b)}`);
			}
		}
		if (node.querySelector("table")) out.push("a table");
		if (node.getAnimations({ subtree: true }).some(({ effect }) => effect.getTiming().iterations === Infinity))
			out.push("endless motion");
		if (document.documentElement.scrollWidth > innerWidth) out.push("the page scrolls sideways");
		return out;
	});

async function open(browser, width, shown) {
	const context = await browser.newContext({
		viewport: { width, height: width < 768 ? 874 : 1024 },
		hasTouch: width < 1024,
		serviceWorkers: "block",
	});
	const errors = [];
	const asked = [];
	const known = shown && answers(shown);
	await context.route("**/*", (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			errors.push(`outside request ${url.href}`);
			return route.abort();
		}
		if (!url.pathname.startsWith("/api/")) return route.continue();
		asked.push({ call: `${request.method()} ${url.pathname}`, body: request.postData() });
		if (!known) return route.continue();
		const answer = known[`${request.method()} ${url.pathname}${url.search}`];
		return route.fulfill(answer ? { json: answer } : { status: 404, json: { error: "Not in this sample" } });
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => errors.push(String(error)));
	return { context, page, errors, asked };
}
const goTo = (page, hash) => page.evaluate((next) => { window.location.hash = next; }, hash);

async function runCase(browser, engine, width, id) {
	const tag = `${engine}-${width}-${id}`;
	const { context, page, errors, asked } = await open(browser, width, cases[id]);
	const check = async (scope, stage) => {
		const found = await faults(page, scope);
		record(`${tag} ${stage}: 44 px, nothing cut, nothing overlaps, no pulse`, found.length === 0, found.slice(0, 6).join(" | "));
	};
	const shot = (name) => page.screenshot({ path: path.join(shots, `${tag}-${name}.png`), fullPage: name === "review" });
	try {
		if (id === "sample") {
			await page.goto(`${base}/`);
			const explore = page.getByRole("button", { name: "Explore sample dashboard" });
			await explore.waitFor();
			await page.waitForLoadState("networkidle");
			asked.length = 0;
			await explore.click();
		} else await page.goto(`${base}/#overview`);
		const strip = page.locator(".review-strip");
		await strip.locator(".review-strip-row").first().waitFor();
		const text = await strip.innerText();
		await check(".review-strip", "strip");
		await shot("strip");
		if (id === "clear") record(`${tag} says when all was clear`, /All clear, checked \d min ago/.test(text), text);
		if (id === "unchecked") record(`${tag} never says all clear`, !/all clear/i.test(text) && /2 checks/.test(text), text);
		if (id === "sample") record(`${tag} strip is marked as an example`, /Example data/.test(text), text);
		const toggle = strip.locator("[aria-expanded]");
		if (id === "many" || id === "sample") {
			const height = (await strip.boundingBox()).height;
			record(`${tag} closed strip stays slim`, height <= (width < 768 ? 150 : 70), String(height));
			await toggle.focus();
			await page.keyboard.press("Enter");
			record(`${tag} opens in place by keyboard`, (await toggle.getAttribute("aria-expanded")) === "true" && (await strip.locator("li").count()) > 0);
			await check(".review-strip", "open strip");
			await shot("open");
			if (id === "many") {
				await strip.getByRole("button", { name: /^Got it: / }).first().click();
				await page.waitForTimeout(100);
				const sent = asked.find(({ call }) => call === "POST /api/routines");
				record(`${tag} Got it names the finding`, JSON.parse(sent?.body ?? "{}").fingerprints?.[0] === "f0", sent?.body);
			}
			await toggle.click();
			record(`${tag} closes and stays`, (await strip.locator("li").count()) === 0 && (await strip.isVisible()));
		}
		if (id === "seen") record(`${tag} a critical problem that was seen stays named`, /Still open: Media pool is failing/.test(text) && (await strip.getAttribute("class")).includes("review-tone-critical"), text);
		await goTo(page, "review");
		const review = page.locator(".review-page");
		await review.waitFor();
		record(`${tag} review names the six areas`, (await review.locator(".review-area").count()) === 6);
		await check(".review-page", "review");
		await shot("review");
		if (id === "many") {
			await review.getByRole("button", { name: "Show 15 more" }).click();
			record(`${tag} review shows every listed item`, (await review.locator(".review-list").first().locator("> li").count()) === 25);
		}
		if (id === "sample") {
			await review.getByRole("button", { name: /^Open the checkup of/ }).click();
			await review.getByText("What was covered").waitFor();
			await check(".review-page", "example checkup");
			const used = asked.filter(({ call }) => /routines|setup|\/kb/.test(call)).map(({ call }) => call);
			record(`${tag} example asks no server`, used.length === 0, used.join(", "));
		}
		record(`${tag} no page errors or outside requests`, errors.length === 0, errors.join(" | "));
	} catch (error) {
		await shot("error").catch(() => {});
		record(`${tag} flow`, false, String(error).split("\n").slice(0, 5).join(" | "));
	} finally {
		await context.close();
	}
}

try {
	for (let attempt = 0; ; attempt++) {
		if ((await fetch(`${base}/api/health`).catch(() => undefined))?.ok) break;
		if (attempt === 79) throw new Error("production server did not become ready");
		await sleep(100);
	}
	record("the review needs a sign-in on the real server", (await fetch(`${base}/api/routines`)).status === 401);
	const only = process.env.REVIEW_CHECK_ONLY;
	for (const engine of ["chromium", "webkit"]) {
		browser = await playwright[engine].launch({ headless: true });
		for (const width of [320, 402, 820, 1440, 1920])
			for (const id of ["sample", ...Object.keys(cases)])
				if (!only || `${engine}-${width}-${id}`.includes(only)) await runCase(browser, engine, width, id);
		await browser.close();
		browser = undefined;
	}
} finally {
	if (browser) await browser.close();
	server.kill("SIGTERM");
	rmSync(temporary, { recursive: true, force: true });
}
if (failures > 0) throw new Error(`${failures} of ${rows.length} review browser checks failed`);
console.log(`Verified the review: ${rows.length} checks in Chromium and WebKit at 320, 402, 820, 1440 and 1920 px`);

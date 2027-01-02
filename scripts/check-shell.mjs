#!/usr/bin/env node
// The page frame in the real build: navigation, page headers, safe areas, the Ask button, old
// addresses and the sample without a sign-in. Sample data and mocks only; nothing leaves this computer.
// SHELL_CHECK_ONLY=webkit-402 runs the parts whose name contains that text.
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
const playwright = createRequire(import.meta.url)(
	process.env.ANCHARR_PLAYWRIGHT ??
		createRequire("/opt/homebrew/lib/node_modules/@playwright/mcp/package.json").resolve(
			"playwright-core",
		),
);
const port = await new Promise((resolve, reject) => {
	const server = net.createServer().once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address();
		server.close(() => resolve(port));
	});
});
const base = "http://localhost:" + port;
const shots = path.join(root, ".output", "shell-shots");
mkdirSync(shots, { recursive: true });
const temporary = mkdtempSync(path.join(root, ".output", "shell-browser-"));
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
const record = (name, ok, detail = "") => {
	if (!ok) failures++;
	const row = (ok ? "PASS " : "FAIL ") + name + (detail ? " · " + detail : "");
	rows.push(row);
	if (!ok || process.env.SHELL_CHECK_VERBOSE) console.log(row);
};
/** Passes when nothing is listed, and names what is. */
const none = (name, problems) => record(name, problems.length === 0, problems.slice(0, 6).join(" | "));

const now = new Date().toISOString();
const person = {
	session: { id: "s", token: "sample", userId: "u", expiresAt: "2040-01-01T00:00:00.000Z", createdAt: now, updatedAt: now },
	user: { id: "u", name: "Test Person", email: "person@example.test", emailVerified: true, role: "admin", createdAt: now, updatedAt: now },
	access: { canManageUsers: true },
};
/** What a signed-in administrator reads. Nothing else answers. */
const answers = {
	"GET /api/auth/get-session": person,
	"GET /api/setup": { needsSetup: false, enabled: false, goals: [], outcome: "completed", updatedAt: now },
	"GET /api/kb?format=workspace": {
		version: 1,
		inventory: {
			domain: "home.example",
			hosts: Array.from({ length: 8 }, (_, index) => ({
				id: "server-" + (index + 1),
				name: "Example server " + (index + 1),
				role: "Server",
				ip: "192.0.2." + (20 + index),
				...(index === 2 && { aliasIps: ["198.51.100.42"] }),
			})),
			services: [{ id: "wiki", name: "Example wiki", category: "Tools", host: "server-1", ip: "192.0.2.20", port: 8080, url: "http://192.0.2.20:8080" }],
		},
		facts: [],
	},
	"GET /api/providers": {
		providers: [
			{ id: "dns", driver: "technitium", name: "Example DNS", baseUrl: "https://192.0.2.10", updatedAt: now, reading: { ok: true, checkedAt: now, detail: "", items: [] } },
		],
		canSave: true,
	},
	"GET /api/routines": {
		briefing: { status: "attention", headline: "One change waits", findings: [], storage: [], lastRunAt: now, approvals: 1, routines: { enabled: 1, total: 1 } },
		review: {
			status: "attention",
			headline: "One change waits",
			checkedAt: now,
			open: 1,
			waiting: 1,
			areas: [{ id: "network", label: "Network", status: "good", open: 0, checked: 1, total: 1, detail: "1 of 1 source checked." }],
			items: [{ id: "approval:1", source: "approval", area: null, severity: "warning", title: "Approve or decline: turn on a scene", detail: "", foundBy: "Example", condition: "open", response: "none", evidence: [], unknowns: [], suggestion: "", page: "ai" }],
			omitted: 0,
			resolved: [],
			notChecked: [],
			checkups: [],
		},
		routines: [],
		checks: [],
		runs: [],
		canManage: true,
	},
	"GET /api/actions": { actions: [], jobs: [] },
};

const SYSTEMS = ["Devices", "Network", "Containers", "Apps"];
const MEDIA = ["Media", "Downloads", "Requests"];
/** Every page: its name, how a phone gets there, and what its header offers per role. */
const PAGES = {
	overview: { title: "Overview", tab: "Home", sample: ["Edit layout"], admin: ["Edit layout"] },
	devices: { title: "Devices", tab: "Systems", views: SYSTEMS, sample: ["Add device"], admin: ["Add device"] },
	network: { title: "Network", tab: "Systems", views: SYSTEMS, sample: ["Add network appliance"], admin: ["Add private address", "Add network appliance"] },
	containers: { title: "Containers", tab: "Systems", views: SYSTEMS, sample: ["Link container"], admin: ["Link container"] },
	services: { title: "Apps", tab: "Systems", views: SYSTEMS, sample: ["Add app"], admin: ["Add app"] },
	media: { title: "Media", tab: "Media", views: MEDIA, sample: [], admin: [] },
	downloads: { title: "Downloads", tab: "Media", views: MEDIA, sample: [], admin: [] },
	requests: { title: "Requests", tab: "Media", views: MEDIA, sample: [], admin: [] },
	routines: { title: "Routines", tab: "Routines", sample: [], admin: ["Run all now", "New custom check"] },
	smart: { title: "Smart home", tab: "More", row: "Smart home", sample: ["Edit layout"], admin: ["Manage connections", "Edit layout"] },
	knowledge: { title: "Knowledge", tab: "More", row: "Knowledge", sample: [], admin: ["Add note"] },
	review: { title: "Ancharr Review", nav: "Review", tab: "More", row: "Review", sample: [], admin: ["Check now"] },
	ai: { title: "Hub AI", tab: "More", row: "Hub AI and MCP", noAsk: true, sample: [], admin: ["Refresh activity"] },
	connections: { title: "Connections", tab: "More", row: "Connections", admin: ["Add connection", "Reload list"] },
	settings: { title: "Account", tab: "More", row: "Account", account: true, admin: [] },
	admin: { title: "Admin settings", tab: "More", row: "Admin settings", account: true, admin: [] },
};
/** What each add button opens. */
const DIALOGS = {
	devices: ["Add device", "Add device"],
	containers: ["Link container", "Link container"],
	services: ["Add app", "Add app"],
	network: ["Add network appliance", "Add network appliance"],
};

/** A page that reaches only this build; as an administrator every answer is a mock. */
async function open(browser, { width, height, admin = false }) {
	const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block", reducedMotion: "reduce" });
	const problems = [];
	await context.route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			problems.push("outside request " + url.href);
			return route.abort();
		}
		if (!admin || !url.pathname.startsWith("/api/")) return route.continue();
		const answer = answers[route.request().method() + " " + url.pathname + url.search];
		return route.fulfill(answer ? { json: answer } : { status: 404, json: { error: "Not in this sample" } });
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => problems.push(String(error)));
	page.setDefaultTimeout(8000);
	return { context, page, problems };
}
const enterSample = async (page) => {
	await page.goto(base + "/");
	await page.getByRole("button", { name: "Explore sample dashboard" }).click();
	await page.locator(".hub-page-header").waitFor();
};
const goTo = async (page, hash, title) => {
	await page.evaluate((next) => { location.hash = next; }, hash);
	await page.locator("h1", { hasText: new RegExp("^" + title + "$") }).waitFor();
	await page.waitForTimeout(60);
};

/** Runs in the page: the measured facts about the frame. */
function measure() {
	// A label kept for screen readers only takes one clipped pixel.
	const shown = (node) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && node.getBoundingClientRect().width > 1;
	const box = (node) => {
		const { left, top, right, bottom, width, height } = node.getBoundingClientRect();
		return { left, top, right, bottom, width, height };
	};
	const name = (node) => node.getAttribute("aria-label") || node.innerText?.trim() || node.textContent.trim();
	const all = (selector) => [...document.querySelectorAll(selector)].filter(shown);
	const describe = (node) => ({
		name: name(node),
		box: box(node),
		icon: [...node.querySelectorAll("svg, img")].some(shown),
		hiddenIcon: [...node.querySelectorAll("svg, img")].every((icon) => icon.closest("[aria-hidden=true]") || icon.getAttribute("aria-hidden") === "true"),
		label: [...node.querySelectorAll("span:not([aria-hidden=true])")].some((span) => shown(span) && span.innerText.trim()),
		text: node.innerText.trim(),
		cut: [node, ...node.querySelectorAll("span, strong")].some((part) => shown(part) && part.scrollWidth > part.clientWidth + 1 && part.clientWidth > 0),
		current: node.getAttribute("aria-current") === "page",
	});
	const header = all("header.hub-page-header")[0];
	return {
		titles: all("h1").map((node) => ({ text: node.innerText.trim(), box: box(node) })),
		headerBox: header && box(header),
		actions: header ? [...header.querySelectorAll(".page-actions button")].filter(shown).map(describe) : [],
		back: all(".page-back").map(describe),
		subnav: all(".hub-subnav button").map(describe),
		tabs: all(".hub-tabs button").map(describe),
		rail: all(".hub-rail button").map(describe),
		fab: all(".ask-launcher-open").map(describe),
		beside: all(".ask-bar-trigger").map(describe),
		old: all(".hub-toolbar, [aria-label*=readcrumb], form.ask-bar").length,
		overflow: document.documentElement.scrollWidth - innerWidth,
		passwords: all("input[type=password]").length,
	};
}
const cross = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

/** The frame rules that hold on every page and width. */
async function checkPage(page, tag, id, width, role) {
	const expected = PAGES[id];
	const seen = await page.evaluate(measure);
	const wrong = [];
	const phone = width < 768;
	if (seen.titles.length !== 1 || seen.titles[0].text !== expected.title) wrong.push("titles " + JSON.stringify(seen.titles.map(({ text }) => text)));
	if (seen.old) wrong.push("an old toolbar, trail or Ask bar");
	if (seen.overflow > 0) wrong.push("wider than the screen by " + seen.overflow);
	const names = seen.actions.map(({ name }) => name);
	if (JSON.stringify(names) !== JSON.stringify(expected[role])) wrong.push("actions " + JSON.stringify(names));
	const title = seen.titles[0]?.box;
	for (const action of seen.actions) {
		if (action.box.width < 44 || action.box.height < 44) wrong.push(action.name + " is " + action.box.width + "x" + action.box.height);
		if (!action.icon || !action.hiddenIcon) wrong.push(action.name + " has no silent icon");
		if (action.label !== width >= 1024) wrong.push(action.name + (action.label ? " shows" : " lacks") + " its text");
		if (title && (action.box.left < title.right - 1 || action.box.top > title.bottom || action.box.bottom < title.top)) wrong.push(action.name + " is not right of the title on its line");
		if (action.box.right > width) wrong.push(action.name + " is cut");
	}
	// The last one ends where the header ends.
	const last = seen.actions.at(-1);
	if (last && Math.abs(last.box.right - seen.headerBox.right) > 1) wrong.push("actions are not at the right edge");
	if (JSON.stringify(seen.subnav.map(({ name }) => name)) !== JSON.stringify(expected.views ?? [])) wrong.push("views " + JSON.stringify(seen.subnav.map(({ name }) => name)));
	const active = (list) => list.filter(({ current }) => current).map(({ name }) => name).join();
	if (expected.views && active(seen.subnav) !== expected.title) wrong.push("current view " + active(seen.subnav));
	const nav = phone ? seen.tabs : seen.rail;
	if (phone ? seen.rail.length : seen.tabs.length) wrong.push("both a rail and tabs");
	if (phone && active(seen.tabs) !== expected.tab) wrong.push("current tab " + active(seen.tabs));
	if (!phone && !expected.account && active(seen.rail) !== (expected.views === SYSTEMS ? "Systems" : expected.views === MEDIA ? "Media" : (expected.nav ?? expected.title))) wrong.push("current rail item " + active(seen.rail));
	for (const item of [...nav, ...seen.subnav, ...seen.back, ...seen.beside]) {
		if (item.box.width < 44 || item.box.height < 44) wrong.push(item.name + " is " + Math.round(item.box.width) + "x" + Math.round(item.box.height));
		if (!item.name) wrong.push("a control without a name");
		if (item.cut) wrong.push(item.name + " is cut");
	}
	for (const item of [...(phone ? seen.tabs : []), ...seen.subnav]) if (!item.icon || !item.text) wrong.push(item.name + " lacks its icon or label");
	if (seen.subnav.length !== new Set(seen.subnav.map(({ name }) => name)).size) wrong.push("a view twice");
	const back = expected.tab === "More" && phone ? ["Back to More"] : [];
	if (JSON.stringify(seen.back.map(({ name }) => name)) !== JSON.stringify(back)) wrong.push("back " + JSON.stringify(seen.back.map(({ name }) => name)));
	const parts = [...seen.actions, ...seen.subnav, ...seen.back, ...seen.fab, ...seen.beside, ...seen.tabs, ...seen.titles.map(({ box }) => ({ name: "title", box }))];
	parts.forEach((a, index) => parts.slice(index + 1).forEach((b) => cross(a.box, b.box) && wrong.push(a.name + " overlaps " + b.name)));
	const fab = seen.fab[0];
	// Hub AI is the conversation itself.
	if (seen.fab.length !== (expected.noAsk ? 0 : 1) || seen.beside.length !== seen.fab.length) wrong.push(seen.fab.length + " Ask buttons, " + seen.beside.length + " for the actions");
	else if (fab) {
		if (!fab.name.startsWith("Ask Ancharr") || !fab.icon) wrong.push("Ask is " + fab.name);
		if (fab.box.width < 44 || fab.box.height < 44 || fab.box.right > width) wrong.push("Ask " + JSON.stringify(fab.box));
	}
	none(tag + " " + id + " frame", wrong);
}

/** Every control can be brought to a place where neither the tabs nor the Ask button cover it. */
async function checkClear(page, tag, id) {
	const covered = await page.evaluate(async () => {
		const start = scrollY;
		const covers = [...document.querySelectorAll(".hub-tabs, .ask-launcher")].filter((node) => node.checkVisibility()).map((node) => node.getBoundingClientRect());
		const top = Math.min(...covers.map((rect) => rect.top));
		const bad = [];
		for (const node of document.querySelectorAll(".hub-main :is(button, a, input, select, textarea, summary)")) {
			if (!node.checkVisibility({ visibilityProperty: true }) || node.closest(".ask-launcher")) continue;
			let rect = node.getBoundingClientRect();
			if (!rect.width || !rect.height) continue;
			scrollBy({ top: rect.bottom - top + 12, behavior: "instant" });
			rect = node.getBoundingClientRect();
			if (covers.some((over) => rect.bottom > over.top + 1 && rect.top < over.bottom && rect.right > over.left && rect.left < over.right))
				bad.push((node.getAttribute("aria-label") || node.textContent).trim().slice(0, 40));
		}
		scrollTo({ top: start, behavior: "instant" });
		return bad;
	});
	none(tag + " " + id + " nothing stays under the Ask button or the tabs", covered);
}
/** Tab through a whole page: what has focus is in view and never behind them. */
async function checkFocus(page, tag, id) {
	const bad = [];
	await page.locator("main").evaluate((node) => node.focus());
	for (let step = 0; step < 120; step++) {
		await page.keyboard.press("Tab");
		await page.waitForTimeout(35);
		const state = await page.evaluate(() => {
			const node = document.activeElement;
			if (!node?.closest(".hub-main")) return null;
			if (node.closest(".ask-launcher")) return "";
			const rect = node.getBoundingClientRect();
			const behind = [...document.querySelectorAll(".hub-tabs, .ask-launcher")].some((cover) => {
				const over = cover.getBoundingClientRect();
				return over.height && rect.bottom > over.top + 1 && rect.top < over.bottom && rect.right > over.left && rect.left < over.right;
			});
			const tall = rect.height > innerHeight / 2;
			return !tall && (behind || rect.top < -1 || rect.bottom > innerHeight + 1) ? (node.getAttribute("aria-label") || node.textContent).trim().slice(0, 40) + " " + Math.round(rect.top) : "";
		});
		if (state === null) break;
		if (state) bad.push(state);
	}
	none(tag + " " + id + " focus stays in view", bad);
}

async function closeDialog(page) {
	await page.keyboard.press("Escape");
	await page.locator('[role="dialog"]').waitFor({ state: "detached" });
	// It steps back over its own entry in the history.
	await page.waitForTimeout(150);
}
async function closeAsk(page) {
	await page.getByRole("button", { name: "Close Ask and end this conversation" }).click();
	await page.locator(".ask-drawer").waitFor({ state: "detached" });
}
/** Goes to a page the way a person does, by its buttons. */
async function walkTo(page, id, phone) {
	const { tab, row, title, nav = title, views, account } = PAGES[id];
	if (phone) {
		await page.locator(".hub-tabs").getByRole("button", { name: tab, exact: true }).click();
		if (row) {
			await page.locator("h1", { hasText: /^More$/ }).waitFor();
			await page.locator(".hub-more-groups button").filter({ hasText: row }).first().click();
		}
	} else if (account) {
		await page.locator(".hub-rail-footer button").click();
		await page.getByRole("menuitem", { name: title }).click();
	} else {
		const group = views === SYSTEMS ? "Systems" : views === MEDIA ? "Media" : nav;
		await page.locator(".hub-rail nav").getByRole("button", { name: group, exact: true }).click();
	}
	if (views) await page.locator(".hub-subnav").getByRole("button", { name: title, exact: true }).click();
	await page.locator("h1", { hasText: new RegExp("^" + title + "$") }).waitFor();
}

async function runPages(browser, engine, width, role) {
	const tag = engine + "-" + width + "-" + role;
	const phone = width < 768;
	const { context, page, problems } = await open(browser, { width, height: phone ? 874 : 1024, admin: role === "admin" });
	try {
		if (role === "sample") await enterSample(page);
		else {
			await page.goto(base + "/#overview");
			await page.locator(".hub-page-header").waitFor();
		}
		const walls = [];
		for (const [id, expected] of Object.entries(PAGES)) {
			if (!expected[role]) continue;
			await walkTo(page, id, phone);
			await page.waitForLoadState("networkidle");
			await page.waitForTimeout(100);
			if ((await page.evaluate(measure)).passwords && !expected.account) walls.push(id);
			await checkPage(page, tag, id, width, role);
			await checkClear(page, tag, id);
			await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
			await page.screenshot({ path: path.join(shots, tag + "-" + id + ".png") });
		}
		if (role === "sample") none(tag + " every page opens from the sign-in screen without a sign-in wall", walls);
		for (const id of ["overview", "devices", "review"]) {
			await goTo(page, id, PAGES[id].title);
			await checkFocus(page, tag, id);
		}

		if (role === "sample") {
			// Filters, queue controls and card links are 44 px both ways.
			const small = [];
			for (const id of ["devices", "downloads", "routines", "overview"]) {
				await goTo(page, id, PAGES[id].title);
				small.push(...(await page.locator(".hub-main :is([data-inventory-type], .routine-filter-chip, .hub-queue button, header .hub-link)").evaluateAll((nodes) => nodes.filter((node) => node.checkVisibility()).map((node) => [node, node.getBoundingClientRect()]).filter(([, { width, height }]) => width < 43.5 || height < 43.5).map(([node, { width, height }]) => (node.getAttribute("aria-label") || node.textContent).trim() + " " + Math.round(width) + "x" + Math.round(height)))));
			}
			none(tag + " filters and small actions are 44 px", small);
			await goTo(page, "network", "Network");
			await page.locator("summary", { hasText: "Show exact service counts" }).click();
			const counts = page.locator("details", { hasText: "Show exact service counts" });
			record(tag + " service counts are rows, not a table", (await counts.locator("table").count()) === 0 && (await counts.locator("dd").count()) > 0);
			await goTo(page, "overview", "Overview");
			await page.keyboard.press("Alt+KeyK");
			await page.getByRole("dialog").getByLabel("Search dashboard").fill("services");
			record(tag + " search finds Apps by its old name", (await page.getByRole("dialog").getByRole("button", { name: /^Apps/ }).count()) > 0);
			await closeDialog(page);
			await goTo(page, "devices", "Devices");
			await page.evaluate(() => { location.hash = "devices/nas"; });
			await page.locator("h1", { hasText: "Media NAS" }).waitFor();
			await page.keyboard.press("Alt+Shift+KeyA");
			record(tag + " the add shortcut works on a device's page", await page.getByRole("dialog").waitFor({ timeout: 2000 }).then(() => true, () => false));
			if (await page.getByRole("dialog").count()) await closeDialog(page);
		}

		// The add buttons open what they name, and close again.
		for (const [id, [button, heading]] of Object.entries(DIALOGS)) {
			await goTo(page, id, PAGES[id].title);
			await page.locator(".page-actions").getByRole("button", { name: button, exact: true }).click();
			const dialog = page.getByRole("dialog");
			await dialog.waitFor();
			record(tag + " " + button + " opens its form", ((await dialog.innerText()).includes(heading)));
			await closeDialog(page);
		}
		if (role === "admin") {
			await goTo(page, "network", "Network");
			await page.getByRole("button", { name: "Add private address" }).click();
			await page.getByRole("dialog").waitFor();
			record(tag + " Add private address opens the route setup", /Private route setup/.test(await page.getByRole("dialog").innerText()));
			await closeDialog(page);
			await page.keyboard.press("Alt+KeyK");
			await page.getByRole("dialog").getByLabel("Search dashboard").fill("198.51.100.42");
			record(tag + " search finds a device by its other address", (await page.getByRole("dialog").getByRole("button", { name: /^Example server 3/ }).count()) === 1);
			await closeDialog(page);
		}

		// Search and notifications: in the rail, and on phones under More.
		for (const [name, heading] of [["Search dashboard", "Search dashboard"], ["Notifications", "Notifications"]]) {
			if (phone) await goTo(page, "more", "More");
			await page.locator(phone ? ".hub-more-groups" : ".hub-rail").getByRole("button", { name }).first().click();
			await page.getByRole("dialog").waitFor();
			record(tag + " " + name + " opens", (await page.getByRole("dialog").innerText()).includes(heading));
			await closeDialog(page);
		}

		// Editing: the pencil becomes a check mark, and no handle stays under Ask.
		await goTo(page, "overview", "Overview");
		await page.locator("[data-widget-id]").first().waitFor();
		const drawn = () => page.locator(".page-actions svg").evaluateAll((nodes) => nodes.map((node) => (/lucide-(pencil|check)\b/.exec(node.getAttribute("class")) ?? [])[1]).join());
		const pencil = await drawn();
		await page.getByRole("button", { name: "Edit layout", exact: true }).click();
		await page.getByRole("button", { name: "Done editing" }).waitFor();
		const check = await drawn();
		record(tag + " Edit is a pencil and Done a check mark", pencil === "pencil" && check === "check", pencil + " " + check);
		await checkClear(page, tag, "overview while editing");
		await page.getByRole("button", { name: "Done editing" }).click();
		record(tag + " Ask stays after editing", await page.locator(".ask-launcher-open").isVisible());

		// Ask opens the workspace for this page; closing and collapsing it by mouse or key lead back.
		const ask = page.locator(".ask-launcher-open");
		const askFocused = () => ask.evaluate((node) => node === document.activeElement);
		await ask.click();
		await page.locator(".ask-drawer").waitFor();
		record(tag + " Ask opens for the page on screen", (await page.locator(".ask-drawer h2").first().innerText()) === "Ask about Overview");
		await page.waitForTimeout(200);
		await page.screenshot({ path: path.join(shots, tag + "-ask.png") });
		await closeAsk(page);
		record(tag + " focus returns to Ask", await askFocused());
		await ask.click();
		await page.locator(".ask-drawer").waitFor();
		await page.keyboard.press("Escape");
		await page.locator(".ask-drawer").waitFor({ state: "hidden" });
		record(tag + " focus returns to Ask after Escape", await askFocused());
		await ask.click();
		await closeAsk(page);
		// The page's actions beside it are the dialog they were.
		await page.locator(".ask-bar-trigger").click();
		await page.getByRole("dialog").waitFor();
		record(tag + " the actions beside Ask open for the page on screen", /Overview/.test(await page.getByRole("dialog").innerText()));
		await closeDialog(page);
		record(tag + " focus returns to the actions", await page.locator(".ask-bar-trigger").evaluate((node) => node === document.activeElement));
		if (role === "sample") {
			const wall = page.locator(".hub-context").getByRole("button", { name: "Sign in to your private hub" });
			record(tag + " the sample says what it is and leads to the sign-in", (await page.locator(".hub-context").innerText()).startsWith("Sample data") && (await wall.isVisible()));
		} else {
			record(tag + " Ask says how much waits", (await ask.getAttribute("aria-label")) === "Ask Ancharr, 1 thing needs you" && (await page.locator(".ask-launcher-count").innerText()) === "1");
		}
		// The offer to install the app stands above the Ask button and the tabs.
		await page.evaluate(() => dispatchEvent(Object.assign(new Event("beforeinstallprompt", { cancelable: true }), { prompt: async () => {}, userChoice: Promise.resolve({ outcome: "dismissed" }) })));
		await page.locator(".pwa-panel").waitFor();
		const [offer, ...under] = await page.evaluate(() => [".pwa-panel", ".ask-launcher", ".hub-tabs"].map((selector) => document.querySelector(selector).getBoundingClientRect().toJSON()));
		record(tag + " the install offer covers neither Ask nor the tabs", !under.some((rect) => rect.width && cross(offer, rect)), JSON.stringify([offer.bottom, under[0].top]));
		if (!phone) await checkRail(page, tag, width);
		none(tag + " no page errors or outside requests", problems);
	} catch (error) {
		await page.screenshot({ path: path.join(shots, tag + "-error.png") }).catch(() => {});
		record(tag + " flow", false, String(error).split("\n").slice(0, 5).join(" | "));
	} finally {
		await context.close();
	}
}

/** The icon rail says its names on focus and hover; the wide one shows them. */
async function checkRail(page, tag, width) {
	const labels = page.locator(".hub-rail nav .hub-nav-label");
	const wide = width >= 1024;
	record(tag + (wide ? " the rail shows its names" : " the rail shows icons only"), ((await labels.first().boundingBox())?.width > 1) === wide);
	if (wide) return;
	for (const how of ["focus", "hover"]) {
		const missing = [];
		await page.evaluate(() => document.activeElement.blur());
		for (const button of await page.locator(".hub-rail nav button").all()) {
			const name = await button.getAttribute("aria-label");
			if (how === "focus") {
				await page.keyboard.press("Tab");
				await button.focus();
			} else {
				// A person moves; a jump from one name to the next would count as reaching for the name.
				await page.mouse.move(500, 20, { steps: 8 });
				await page.locator(".hub-tooltip").waitFor({ state: "detached" });
				await button.hover();
			}
			await page.locator(".hub-tooltip", { hasText: name }).first().waitFor({ timeout: 1500 }).catch(() => missing.push(name));
		}
		none(tag + " rail names on " + how, missing);
	}
}

/** Bookmarks from before still open the same page. */
async function runAddresses(browser, engine) {
	const tag = engine + "-addresses";
	const { context, page, problems } = await open(browser, { width: 402, height: 874, admin: true });
	try {
		const wrong = [];
		const old = {
			"/": "Overview",
			"/#welcome-back": "Overview",
			"/#infrastructure": "Devices",
			"/#systems": "Devices",
			"/#apps": "Apps",
			"/#more": "More",
			// Dated checkups moved to the Review page.
			"/#routines/example-checkup": "Ancharr Review",
			"/#connections/dns": "Connections",
			"/#devices/server-2": "Example server 2",
			"/#devices/server-2?from=network": "Example server 2",
			"/devices/server-2?from=overview": "Example server 2",
			"/#network-setup": undefined,
			"/#welcome": undefined,
		};
		for (const [id, { title }] of Object.entries(PAGES)) old["/#" + id] = title;
		for (const [address, title] of Object.entries(old)) {
			await page.goto("about:blank");
			await page.goto(base + address);
			if (title === undefined) {
				// The setup screens bring their own heading.
				await page.locator(".hub-main :is(h1, h2)").first().waitFor();
				if (await page.locator(".hub-page-header h1", { hasText: /^(Overview|Connections)$/ }).count()) wrong.push(address + " lost its setup screen");
				continue;
			}
			await page.locator("h1").first().waitFor();
			await page.locator("h1", { hasText: new RegExp("^" + title + "$") }).waitFor({ timeout: 4000 }).catch(async () => wrong.push(address + " opens " + (await page.locator("h1").allInnerTexts()).join()));
		}
		none(tag + " old addresses open the right page (" + Object.keys(old).length + ")", wrong);
		await page.goto(base + "/#devices/server-2?from=network");
		const small = await page.locator(".hub-page-title button").evaluateAll((nodes) => nodes.filter((node) => node.checkVisibility()).map((node) => ({ name: node.getAttribute("aria-label") || node.textContent, box: node.getBoundingClientRect() })).filter(({ box }) => box.width < 44 || box.height < 44).map(({ name, box }) => name + " " + box.width + "x" + box.height));
		none(tag + " a device's header buttons are 44 px or larger", small);
		await page.getByRole("button", { name: "Back to network" }).click();
		await page.locator("h1", { hasText: /^Network$/ }).waitFor();
		record(tag + " a device leads back to where it was opened", true);
		none(tag + " no page errors or outside requests", problems);
	} catch (error) {
		record(tag + " flow", false, String(error).split("\n").slice(0, 5).join(" | "));
	} finally {
		await context.close();
	}
}

/** A phone with a clock and a home bar, upright and on its side. */
async function runSafeAreas(browser, engine) {
	for (const [name, width, height, insets] of [
		["portrait", 402, 874, { top: 62, right: 0, bottom: 34, left: 0 }],
		["landscape", 874, 402, { top: 0, right: 62, bottom: 21, left: 62 }],
		["small-portrait", 320, 568, { top: 20, right: 0, bottom: 20, left: 0 }],
	]) {
		const tag = engine + "-safe-" + name;
		const { context, page } = await open(browser, { width, height });
		try {
			if (engine === "chromium") {
				const cdp = await context.newCDPSession(page);
				await cdp.send("Emulation.setSafeAreaInsetsOverride", {
					insets: Object.fromEntries(Object.entries(insets).flatMap(([side, value]) => [[side, value], [side + "Max", value]])),
				});
			}
			const inset = async () => {
				// WebKit has no way to fake a phone's edges, so the one place that reads them is set instead.
				if (engine === "webkit")
					await page.addStyleTag({ content: ":root{" + Object.entries(insets).map(([side, value]) => "--safe-" + side + ":" + value + "px !important;").join("") + "}" });
			};
			const outside = async (selector) =>
				page.evaluate(([selector, insets]) => {
					const bad = [];
					for (const node of document.querySelectorAll(selector)) {
						if (!node.checkVisibility({ visibilityProperty: true })) continue;
						const rect = node.getBoundingClientRect();
						if (!rect.width) continue;
						const out = [
							rect.top < insets.top - 0.5 && "top " + rect.top,
							rect.left < insets.left - 0.5 && "left " + rect.left,
							rect.right > innerWidth - insets.right + 0.5 && "right " + rect.right,
							rect.bottom > innerHeight - insets.bottom + 0.5 && "bottom " + rect.bottom,
						].filter(Boolean);
						if (out.length) bad.push((node.getAttribute("aria-label") || node.textContent).trim().slice(0, 30) + ": " + out.join(", "));
					}
					return bad;
				}, [selector, insets]);
			await page.goto(base + "/");
			await page.getByRole("button", { name: "Explore sample dashboard" }).waitFor();
			await inset();
			const read = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--safe-bottom"));
			await page.evaluate(() => scrollTo(0, 0));
			const sides = await page.evaluate((insets) => [...document.querySelectorAll("button, input, h1")].filter((node) => node.checkVisibility()).map((node) => node.getBoundingClientRect()).filter((rect) => rect.width && (rect.left < insets.left || rect.right > innerWidth - insets.right || rect.top < insets.top)).length, insets);
			record(tag + " sign-in screen", sides === 0, sides + " outside, bottom inset " + read);
			await page.getByRole("button", { name: "Explore sample dashboard" }).click();
			await page.locator(".hub-page-header").waitFor();
			await inset();
			for (const id of ["overview", "network", "media"]) {
				await goTo(page, id, PAGES[id].title);
				await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
				none(tag + " " + id + " header", await outside(".hub-context, .hub-page-title > *, .page-actions button"));
				none(tag + " " + id + " tabs and Ask", await outside(".hub-tabs button, .ask-launcher button"));
				const { overflow } = await page.evaluate(measure);
				record(tag + " " + id + " fits", overflow <= 0, String(overflow));
				await checkClear(page, tag, id);
				await page.screenshot({ path: path.join(shots, tag + "-" + id + ".png") });
			}
			if (width >= 768) {
				const lost = await page.evaluate((insets) => {
					const bad = [];
					for (const node of document.querySelectorAll(".hub-rail button")) {
						if (!node.checkVisibility()) continue;
						node.scrollIntoView({ block: "nearest" });
						const rect = node.getBoundingClientRect();
						if (rect.left < insets.left - 0.5 || rect.top < insets.top - 0.5 || rect.bottom > innerHeight - insets.bottom + 0.5) bad.push(node.getAttribute("aria-label") + " " + JSON.stringify([rect.left, rect.top, rect.bottom]));
					}
					return bad;
				}, insets);
				none(tag + " rail", lost);
			}
			// Dialogs, sheets and the Ask panel, with their first and last control.
			for (const [what, start] of [
				["Ask", async () => page.locator(".ask-launcher-open").click()],
				["Add device", async () => { await goTo(page, "devices", "Devices"); await page.locator(".page-actions").getByRole("button", { name: "Add device" }).click(); }],
				["Notifications", async () => {
					if (width < 768) await goTo(page, "more", "More");
					await page.locator(width < 768 ? ".hub-more-groups" : ".hub-rail").getByRole("button", { name: "Notifications" }).first().click();
				}],
			]) {
				await start();
				// The Ask workspace fills the screen; what it holds keeps clear of the edges.
				const panel = what === "Ask" ? ".ask-drawer" : "[role=dialog]";
				await page.locator(panel).waitFor();
				await page.waitForTimeout(250);
				none(tag + " " + what + " dialog", await outside(what === "Ask" ? ".ask-drawer > *" : panel));
				const cut = await page.evaluate((panel) => {
					const dialog = document.querySelector(panel);
					const frame = dialog.getBoundingClientRect();
					const bad = [];
					for (const node of dialog.querySelectorAll("button, input, select, textarea, a")) {
						if (!node.checkVisibility({ visibilityProperty: true })) continue;
						node.scrollIntoView({ block: "nearest" });
						const rect = node.getBoundingClientRect();
						if (rect.width && (rect.top < frame.top - 1 || rect.bottom > frame.bottom + 1 || rect.right > frame.right + 1)) bad.push((node.getAttribute("aria-label") || node.textContent).trim().slice(0, 30));
					}
					return bad;
				}, panel);
				none(tag + " " + what + " reaches every control", cut);
				await page.screenshot({ path: path.join(shots, tag + "-dialog-" + what.replace(" ", "-") + ".png") });
				await (what === "Ask" ? closeAsk : closeDialog)(page);
			}
			await goTo(page, "ai", "Hub AI");
			await page.waitForTimeout(400);
			await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
			none(tag + " Hub AI header", await outside(".hub-page-title > *"));
			await checkClear(page, tag, "ai");
			await page.screenshot({ path: path.join(shots, tag + "-ai.png") });
		} catch (error) {
			await page.screenshot({ path: path.join(shots, tag + "-error.png") }).catch(() => {});
			record(tag + " flow", false, String(error).split("\n").slice(0, 5).join(" | "));
		} finally {
			await context.close();
		}
	}
}

let browser;
try {
	for (let attempt = 0; ; attempt++) {
		if (await fetch(base + "/api/health").then(({ ok }) => ok, () => false)) break;
		assert.ok(attempt < 80, "production server did not become ready");
		await sleep(100);
	}
	const only = process.env.SHELL_CHECK_ONLY;
	const wanted = (tag) => !only || tag.includes(only);
	for (const engine of ["chromium", "webkit"]) {
		browser = await playwright[engine].launch({ headless: true });
		for (const width of [320, 402, 820, 1440, 1920])
			for (const role of ["sample", "admin"])
				if (wanted(engine + "-" + width + "-" + role)) await runPages(browser, engine, width, role);
		if (wanted(engine + "-addresses")) await runAddresses(browser, engine);
		if (wanted(engine + "-safe")) await runSafeAreas(browser, engine);
		await browser.close();
		browser = undefined;
	}
} finally {
	await browser?.close();
	server.kill("SIGTERM");
	writeFileSync(path.join(root, ".output", "shell-report.json"), JSON.stringify({ failures, rows }, null, 2));
	rmSync(temporary, { recursive: true, force: true });
}
assert.ok(rows.length > 0, "SHELL_CHECK_ONLY matches no check");
if (failures > 0) throw new Error(failures + " of " + rows.length + " page frame checks failed");
console.log("Verified the page frame: " + rows.length + " checks in Chromium and WebKit at 320, 402, 820, 1440 and 1920 px");

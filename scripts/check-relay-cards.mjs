#!/usr/bin/env node
// Relay cards on the Smart home page of the production build: a signed-in mock, which only shows
// state, and the interactive sample. Mocks and sample data only; nothing leaves this computer.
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
const base = `http://localhost:${port}`;
const temporary = mkdtempSync(path.join(root, ".output", "t347-relay-"));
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
const shots = path.join(root, ".output", "relay-shots");
mkdirSync(shots, { recursive: true });
let failures = 0;
let count = 0;
let browser;
const record = (name, ok, detail = "") => {
	count++;
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${String(detail).replace(/\s+/g, " ")}` : ""}`);
};

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const entity = (id, name, status, detail, area, facts) => ({
	id: `home-assistant:entity:${id}`,
	name,
	kind: id.startsWith("scene.") ? "scene" : "service",
	status,
	...(detail && { detail }),
	labels: { domain: id.split(".")[0], ...(area && { area }), ...facts },
});
const longName = "Example lamp with a very long name that does not fit on one line";
const items = [
	{ id: "home-assistant:room:living", name: "Living room", kind: "room", status: "4 entities", detail: "2 active", labels: { area: "living" } },
	entity("light.sofa", "Example sofa lamp", "Light", "80%", "living", { color: "#88c9ff" }),
	entity("light.long", longName, "Light", "Off", "living"),
	entity("cover.blind", "Example blind", "Cover", "Closed", "living"),
	entity("climate.living", "Example thermostat", "Climate", "21.5°", "living", { mode: "Heat", measured: "21.5°", wanted: "20°", range: "7° to 35°", without: "fan" }),
	entity("climate.old", "Example older reading", "Climate", "19°", "living"),
	entity("climate.both", "Example heat pump", "Climate", "22.5°", "living", { mode: "Heat cool", measured: "22.5°", wanted: "20.5° to 24.5°", range: "7° to 35°", without: "fan" }),
	entity("climate.wide", "Example sauna", "Climate", "102°", "living", { mode: "Heat cool", measured: "102°", wanted: "100.5° to 104.5°", range: "40° to 110°", without: "fan" }),
	entity("lock.front", "Example front door", "Lock", "Locked"),
	entity("lock.back", "Example back door", "Lock", "Open"),
	entity("fan.bedroom", "Example fan", "Fan", "On", undefined, { speed: "67%", direction: "Forward" }),
	entity("light.plain", "Example plain lamp", "Light", "On", undefined, { without: "dimmer, color" }),
	entity("switch.pump", "Example pump", "Switch", "Not reachable"),
	entity("light.attic", "Example attic lamp", "Light"),
	entity("media_player.tv", "Example TV", "Media player", "Playing"),
	entity("scene.evening", "Example evening", "Scene"),
];
/** The card of each device, and what it must say. */
const cards = {
	"light.sofa": "80%",
	"light.long": "Off",
	"cover.blind": "Closed",
	"climate.living": "20°",
	"climate.old": "19°",
	"climate.both": "20.5° to 24.5°",
	"climate.wide": "100.5° to 104.5°",
	"lock.back": "Open",
	"lock.front": "Locked",
	"fan.bedroom": "67%",
	"light.plain": "On",
	"switch.pump": "Not reachable",
	"light.attic": "Unknown",
};
const widgetOf = (id) => `smart-device:home:${id}`;
const answers = (reading) => {
	const at = minutesAgo(3);
	return {
		"GET /api/auth/get-session": {
			session: { id: "s", token: "sample", userId: "u", expiresAt: "2040-01-01T00:00:00.000Z", createdAt: at, updatedAt: at },
			user: { id: "u", name: "Test Person", email: "person@example.test", emailVerified: true, role: "admin", createdAt: at, updatedAt: at },
			access: { canManageUsers: true },
		},
		"GET /api/setup": { needsSetup: false },
		"GET /api/kb?format=workspace": {
			version: 1,
			inventory: { hosts: [{ id: "h", name: "Example server", role: "Server", ip: "192.0.2.20" }] },
			facts: [],
		},
		"GET /api/providers": {
			providers: [
				...[reading].flat().map((one, index) => ({
					id: ["home", "cabin"][index],
					driver: "home-assistant",
					name: ["Example home", "Example cabin"][index],
					baseUrl: `https://192.0.2.${10 + index}`,
					updatedAt: at,
					homeStates: true,
					homeRooms: true,
					reading: one,
				})),
			],
			canSave: true,
		},
	};
};
const good = { ok: true, checkedAt: minutesAgo(3), detail: "", items };

async function open(browser, width, known) {
	const context = await browser.newContext({
		viewport: { width, height: width < 768 ? 874 : 1024 },
		hasTouch: width < 1024,
		isMobile: width < 1024,
		serviceWorkers: "block",
	});
	const seen = { errors: [], asked: [], relay: 0, reading: known, blockRelay: false };
	await context.addInitScript(() => {
		window.blocked = [];
		document.addEventListener("securitypolicyviolation", (event) =>
			window.blocked.push(`${event.effectiveDirective} ${event.blockedURI} ${event.target?.className ?? ""}`),
		);
	});
	await context.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			seen.errors.push(`outside request ${url.href}`);
			return route.abort();
		}
		if (/relay-cards.*\.js$/.test(url.pathname)) {
			seen.relay++;
			if (seen.blockRelay) return route.abort();
		}
		if (request.resourceType() === "document") {
			// Stricter than the product today: no inline style element either.
			const response = await route.fetch();
			const headers = response.headers();
			headers["content-security-policy"] += "; style-src-elem 'self'";
			return route.fulfill({ response, headers });
		}
		if (!url.pathname.startsWith("/api/")) return route.continue();
		seen.asked.push(`${request.method()} ${url.pathname}`);
		if (!seen.reading) return route.continue();
		const answer = answers(seen.reading)[`${request.method()} ${url.pathname}${url.search}`];
		return route.fulfill(answer ? { json: answer } : { status: 404, json: { error: "Not in this sample" } });
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => {
		// WebKit reports a request that a reload cuts off as an error of the page.
		if (!(seen.leaving && /due to access control checks/.test(String(error)))) seen.errors.push(String(error));
	});
	const reload = async () => {
		seen.leaving = true;
		await page.waitForLoadState("networkidle");
		await page.reload();
		await page.waitForLoadState("networkidle");
		seen.leaving = false;
	};
	return { context, page, seen, reload };
}
const goTo = (page, hash) => page.evaluate((next) => { window.location.hash = next; }, hash);
const smart = 'section[aria-label="Smart Home widgets"]';
const pinned = 'section[aria-label="Pinned Smart Home widgets"]';

/** Faults of every Relay card on the page: reach of its controls, text, page width. Relay widens its
 * own controls to 44 px for touch only, so a mouse gets the drawn size. */
const faults = (page, scope) =>
	page.locator(scope).evaluate((node) => {
		const out = [];
		for (const control of node.querySelectorAll(".relay :is(button, input, select, a, [role=slider])")) {
			// Relay leaves out some colour dots where they would lie on each other.
			if (!control.checkVisibility()) continue;
			control.scrollIntoView({ block: "center" });
			const box = control.getBoundingClientRect();
			const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
			const mouse = !matchMedia("(pointer: coarse)").matches && !control.matches(".more");
			const half = mouse ? Math.min(10, box.width / 2 - 1, box.height / 2 - 1) : 21;
			// A touch reaches the control over its whole area, also where its picture is smaller.
			const reached = (dx, dy) => {
				const hit = document.elementFromPoint(x + dx, y + dy);
				return hit && (control.contains(hit) || hit.closest("label")?.contains(control));
			};
			const name = control.ariaLabel ?? control.textContent;
			if (![[0, 0], [-half, 0], [half, 0], [0, -half], [0, half]].every(([dx, dy]) => reached(dx, dy)))
				out.push(`reach: ${name} ${Math.round(box.width)}x${Math.round(box.height)}`);
			if (!name?.trim()) out.push("a control without a name");
		}
		for (const card of node.querySelectorAll(".relay .card")) {
			const body = card.querySelector(".body");
			const box = card.closest(".widget-grid-box");
			if (box && Math.abs(box.getBoundingClientRect().height - card.getBoundingClientRect().height) > 1) out.push(`gap below: ${card.ariaLabel}`);
			if (body.scrollHeight > body.clientHeight + 2) out.push(`cut: ${card.ariaLabel} ${body.scrollHeight}>${body.clientHeight}`);
			for (const text of card.querySelectorAll(".body strong, .body small, .foot .reading"))
				// Beside a very wide value the mode of a small card may be shortened.
				if (!(card.matches(".Small") && text.matches(".relay-word small")) && getComputedStyle(text).overflowY !== "visible" && (text.scrollHeight > text.clientHeight + 2 || (!text.matches(".reading") && text.scrollWidth > text.clientWidth + 1))) out.push(`cut: ${card.ariaLabel} "${text.textContent}" ${text.scrollHeight}>${text.clientHeight}`);
			for (const part of card.querySelectorAll("header button"))
				if (part.getBoundingClientRect().right > card.getBoundingClientRect().right - 8) out.push(`too far right: ${card.ariaLabel}`);
			if (card.getBoundingClientRect().right > innerWidth + 0.5) out.push(`outside: ${card.ariaLabel}`);
		}
		if (document.documentElement.scrollWidth > innerWidth) out.push("the page scrolls sideways");
		return out;
	});
const inline = (page) =>
	page.evaluate(() => ({
		blocked: window.blocked,
		styles: document.querySelectorAll("style").length,
		scripts: [...document.querySelectorAll("script")].filter((script) => !script.src).length,
	}));
const layoutKey = "ancharr:widget-layout:v1:personal:u";
const wait = (page) => page.waitForTimeout(250);

async function runSigned(browser, engine, width) {
	const tag = `${engine}-${width}-signed-in`;
	const { context, page, seen, reload } = await open(browser, width, good);
	let bare;
	const shot = (name) => page.screenshot({ path: path.join(shots, `${tag}-${name}.png`), fullPage: true });
	const card = (scope, id) => page.locator(`${scope} [data-widget-id="${widgetOf(id)}"] .relay .card`);
	const widget = (scope, id) => page.locator(`${scope} [data-widget-id="${widgetOf(id)}"]`);
	try {
		await page.goto(`${base}/#overview`);
		await page.locator(".review-strip, [data-widget-id]").first().waitFor();
		await page.waitForLoadState("networkidle");
		record(`${tag} Overview without a pinned device does not load Relay`, seen.relay === 0, String(seen.relay));
		const before = await inline(page);
		await goTo(page, "smart");
		await card(smart, "light.sofa").waitFor();
		await wait(page);
		const after = await inline(page);
		record(
			`${tag} Relay adds no inline style or script and nothing is blocked`,
			after.styles === before.styles && after.scripts === before.scripts && after.blocked.length === before.blocked.length,
			JSON.stringify({ before, after }),
		);
		const said = {};
		for (const id of Object.keys(cards)) said[id] = await card(smart, id).innerText();
		record(
			`${tag} each device says what was read, or that it is unknown`,
			Object.entries(cards).every(([id, state]) => said[id].includes(state)),
			JSON.stringify(said),
		);
		record(`${tag} each card says how old its reading is`, Object.values(said).every((text) => /Checked \d+ min ago/.test(text)));
		const controls = await page.locator(`${smart} .relay :is(button, input, select, a, [role=slider], [role=switch])`).evaluateAll((nodes) => nodes.map((node) => node.textContent));
		record(`${tag} no card offers a control but Details`, controls.length === Object.keys(cards).length && controls.every((text) => text === "Details"), controls.join(", "));
		const rows = page.locator(`${smart} [data-widget-id="smart-provider:home"]`);
		record(
			`${tag} what has no card keeps its row`,
			(await rows.getByRole("button", { name: "Inspect Example TV reading" }).count()) === 1 &&
				(await rows.getByRole("button", { name: "Inspect Example evening reading" }).count()) === 1 &&
				(await rows.getByRole("button", { name: "Inspect Example sofa lamp reading" }).count()) === 0,
		);
		const groups = await rows.locator(".smart-reading-groups > section").evaluateAll((nodes) => nodes.map((node) => [node.ariaLabel, node.querySelectorAll("button").length]));
		record(
			`${tag} no empty group, and devices are called devices`,
			groups.length === 2 && groups.every(([, buttons]) => buttons > 0) && !/entit(y|ies)/i.test(await page.locator(".smart-home").innerText()),
			JSON.stringify(groups),
		);
		for (const [name, height] of [["as opened", 0], ["compact", 1], ["regular", 2], ["expanded", 3]]) {
			if (height) {
				await page.getByRole("button", { name: "Edit layout", exact: true }).click();
				for (const id of Object.keys(cards)) await widget(smart, id).locator(`[data-height-option="${height}"]`).click();
				await page.getByRole("button", { name: "Done editing" }).click();
			}
			const size = await card(smart, "light.sofa").getAttribute("class");
			const plain = await card(smart, "light.plain").innerText();
			const heat = await card(smart, "climate.living").innerText();
			record(
				`${tag} ${name}: a plain lamp claims nothing it lacks, and both temperatures show without a unit`,
				!/Unknown/.test(plain) && /20°/.test(heat) && /21\.5°/.test(heat) && !/°[CF]|Unknown/.test(heat),
				`${plain} | ${heat}`,
			);
			const both = await card(smart, "climate.both").innerText();
			record(
				`${tag} ${name}: a thermostat with two wanted temperatures shows both, its mode and what is measured`,
				/^[^°]*20\.5° to 24\.5°/.test(both) && /Heat cool/.test(both) && /Measured 22\.5°/.test(both),
				both,
			);
			const lock = await card(smart, "lock.front").innerText();
			const sofa = await card(smart, "light.sofa").innerText();
			record(
				`${tag} ${name}: no battery is claimed for a lock, and a large lamp card has the colour`,
				!/Battery|Unknown/.test(lock) && (height !== 3 || /#88C9FF/.test(sofa)),
				`${lock} | ${sofa}`,
			);
			const found = await faults(page, smart);
			record(
				`${tag} ${name}: 44 px, nothing cut, no sideways scroll`,
				found.length === 0 && size.includes(["Small", "Small", "Compact", "Large"][height]),
				[size, ...found].join(" | "),
			);
			await shot(`smart-${name.replace(" ", "-")}`);
		}
		await card(smart, "light.sofa").getByRole("button").click();
		const dialog = page.getByRole("dialog");
		await dialog.waitFor();
		record(`${tag} Details opens every field`, /Example home/.test(await dialog.innerText()) && /80%/.test(await dialog.innerText()));
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "hidden" });

		await page.getByRole("button", { name: "Edit layout", exact: true }).click();
		await widget(smart, "lock.front").getByRole("button", { name: /^Pin / }).click();
		await widget(smart, "fan.bedroom").locator("summary").click();
		await widget(smart, "fan.bedroom").getByRole("button", { name: /^Hide / }).click();
		await page.locator(`${smart} [data-drag-handle="${widgetOf("lock.front")}"]`).press("ArrowLeft");
		const order = await page.locator(`${smart} [data-widget-id]`).evaluateAll((nodes) => nodes.map((node) => node.dataset.widgetId));
		record(
			`${tag} a card can move and hide`,
			order.indexOf(widgetOf("lock.front")) < order.indexOf(widgetOf("light.attic")) && !order.includes(widgetOf("fan.bedroom")),
			order.join(", "),
		);
		await page.getByRole("button", { name: "Done editing" }).click();
		await goTo(page, "overview");
		await card(pinned, "lock.front").waitFor();
		record(
			`${tag} a pinned card is on Overview and starts small, whatever its size on its own page`,
			(await card(pinned, "lock.front").innerText()).includes("Locked") &&
				(await card(pinned, "lock.front").getAttribute("class")).includes("Small") &&
				(await card(pinned, "lock.front").boundingBox()).height < 150,
			`${(await card(pinned, "lock.front").boundingBox()).height} px`,
		);
		const pinFaults = await faults(page, pinned);
		record(`${tag} pinned: 44 px, nothing cut, no sideways scroll`, pinFaults.length === 0, pinFaults.join(" | "));
		await page.locator(pinned).scrollIntoViewIfNeeded();
		await shot("overview-pinned");
		await page.getByRole("button", { name: "Edit layout", exact: true }).click();
		await widget(pinned, "lock.front").locator('[data-height-option="2"]').click();
		await page.getByRole("button", { name: "Done editing" }).click();
		const taller = await card(pinned, "lock.front").getAttribute("class");
		await goTo(page, "smart");
		record(
			`${tag} a taller pinned card is a choice of its own`,
			taller.includes("Compact") && (await card(smart, "lock.front").getAttribute("class")).includes("Large"),
			taller,
		);
		await goTo(page, "overview");

		seen.reading = { ok: false, checkedAt: minutesAgo(1), detail: "Example failure", items: [] };
		await reload();
		await card(pinned, "lock.front").waitFor();
		const failed = await card(pinned, "lock.front").innerText();
		record(`${tag} after a failed check the pinned card is unknown, not gone`, /Unknown/.test(failed) && /Last check failed/.test(failed) && !/Locked/.test(failed), failed);

		// A new context, as WebKit keeps code it has loaded before.
		bare = await open(browser, width, { ...good, checkedAt: minutesAgo(3 * 1440) });
		bare.seen.blockRelay = true;
		await bare.page.goto(`${base}/#smart`);
		const row = bare.page.getByRole("button", { name: "Inspect Example sofa lamp reading" });
		await row.waitFor();
		await wait(bare.page);
		record(
			`${tag} without Relay's code each device keeps a row, with the age of an old reading`,
			bare.seen.relay > 0 && (await bare.page.locator(".relay").count()) === 0 && /80% · Out of date · 3 days ago/.test(await row.innerText()),
			await row.innerText(),
		);
		const sent = seen.asked.filter((call) => !call.startsWith("GET ") && !/\/api\/(actions|auth)/.test(call));
		record(`${tag} no page errors, outside requests or commands`, seen.errors.length + sent.length === 0, [...seen.errors, ...sent].join(" | "));
	} catch (error) {
		await shot("error").catch(() => {});
		record(`${tag} flow`, false, String(error).split("\n").slice(0, 5).join(" | "));
	} finally {
		await bare?.context.close();
		await context.close();
	}
}

/** Two homes with devices of the same name in rooms of the same name. */
async function runHomes(browser, engine, width) {
	const tag = `${engine}-${width}-homes`;
	const { context, page, seen } = await open(browser, width, [good, good]);
	try {
		await page.goto(`${base}/#smart`);
		await page.locator(`${smart} .relay .card`).first().waitFor();
		await wait(page);
		// Two homes have more devices than the page shows at first.
		await page.getByRole("button", { name: "Show all", exact: true }).click();
		await wait(page);
		for (const height of [0, 1, 2, 3]) {
			if (height) {
				await page.getByRole("button", { name: "Edit layout", exact: true }).click();
				for (const option of await page.locator(`${smart} [data-widget-id^="smart-device:"] [data-height-option="${height}"]`).all()) await option.click();
				await page.getByRole("button", { name: "Done editing" }).click();
			}
			const found = await faults(page, smart);
			record(`${tag} height ${height}: 44 px, nothing cut, no sideways scroll`, found.length === 0, found.join(" | "));
			const homes = await page.locator(`${smart} [data-widget-id^="smart-device:"] .foot .reading`).allInnerTexts();
			const half = homes.length / 2;
			record(
				`${tag} height ${height}: the home is in sight on every card`,
				half === Object.keys(cards).length && homes.every((text, index) => text.includes(index < half ? "Example home" : "Example cabin")),
				homes.slice(0, 3).join(" | "),
			);
		}
		const labels = await page.locator(`${smart} :is(.relay .card, .relay button)`).evaluateAll((nodes) => nodes.map((node) => node.ariaLabel));
		record(`${tag} every card and button says which home it is`, new Set(labels).size === labels.length && labels.every((label) => /Example (home|cabin)/.test(label)), labels.slice(0, 4).join(", "));
		await page.screenshot({ path: path.join(shots, `${tag}-expanded.png`), fullPage: true });
		record(`${tag} no page errors or outside requests`, seen.errors.length === 0, seen.errors.join(" | "));
	} catch (error) {
		record(`${tag} flow`, false, String(error).split("\n").slice(0, 5).join(" | "));
	} finally {
		await context.close();
	}
}

/** Someone hid the connection before its devices had cards; and a home with 200 devices. */
async function runLarge(browser, engine, width) {
	const tag = `${engine}-${width}-large`;
	const many = {
		...good,
		items: [
			...["Kitchen", "Hall", "Office", "Garden"].map((name, index) => ({ id: `home-assistant:room:r${index}`, name, kind: "room", status: "50 devices", detail: "25 active", labels: { area: `r${index}` } })),
			...Array.from({ length: 200 }, (_, index) => entity(`${index % 5 ? "light" : "lock"}.d${index}`, `Example device ${index}`, index % 5 ? "Light" : "Lock", index % 5 ? (index % 2 ? "Off" : "60%") : "Locked", `r${index % 4}`)),
			entity("scene.evening", "Example evening", "Scene"),
		],
	};
	const { context, page, seen, reload } = await open(browser, width, many);
	const shot = (name, fullPage = true) => page.screenshot({ path: path.join(shots, `${tag}-${name}.png`), fullPage });
	const drawn = () => page.locator(`${smart} .relay .card`).count();
	const height = () => page.evaluate(() => document.documentElement.scrollHeight);
	/** Time until the page has drawn the result and answers again. */
	const timed = async (action) => {
		const start = Date.now();
		await action();
		await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))));
		return Date.now() - start;
	};
	try {
		await page.goto(`${base}/#smart`);
		await page.locator(`${smart} .relay .card`).first().waitFor();
		await wait(page);
		const first = { drawn: await drawn(), height: await height() };
		record(`${tag} 200 devices start with the first 24`, first.drawn === 24 && first.height < (width < 768 ? 6000 : 4000), JSON.stringify(first));
		await shot("first");
		const filter = page.getByRole("searchbox", { name: "Filter Home Assistant readings" });
		const typed = await timed(() => filter.fill("device 199"));
		record(`${tag} the filter finds a device that is not shown yet`, (await drawn()) === 1 && typed < 1000, `${typed} ms`);
		await page.getByRole("button", { name: "Clear filter" }).click();
		const editFirst = await timed(async () => {
			await page.getByRole("button", { name: "Edit layout", exact: true }).click();
			await page.locator(`${smart} .relay .card`).nth(199).waitFor();
		});
		const last = page.locator(`${smart} [data-widget-id^="smart-device:"]`).nth(23);
		const lastId = await last.getAttribute("data-widget-id");
		const moved = await timed(() => page.locator(`${smart} [data-drag-handle="${lastId}"]`).press("ArrowRight"));
		const place = await page.locator(`${smart} [data-widget-id^="smart-device:"]`).evaluateAll((nodes, id) => nodes.findIndex((node) => node.dataset.widgetId === id), lastId);
		record(`${tag} the 24th card moves on while all are shown for editing, fast`, place === 24 && editFirst < 3000 && moved < 1000, JSON.stringify({ place, editFirst, moved }));
		await page.getByRole("button", { name: "Done editing" }).click();
		const all = await timed(async () => {
			await page.getByRole("button", { name: "Show all", exact: true }).click();
			await page.locator(`${smart} .relay .card`).nth(199).waitFor();
		});
		const typedAll = await timed(() => filter.pressSequentially("lock"));
		await filter.fill("");
		const edit = await timed(() => page.getByRole("button", { name: "Edit layout", exact: true }).click());
		await page.getByRole("button", { name: "Done editing" }).click();
		record(
			`${tag} all 200 on request, and the page still answers`,
			(await drawn()) === 200 && all < 3000 && typedAll < 3000 && edit < 3000,
			JSON.stringify({ all, typedAll, edit, height: await height() }),
		);
		const sideways = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
		record(`${tag} no sideways scroll`, sideways <= 0, String(sideways));

		seen.reading = good;
		await page.evaluate(
			([key, value]) => localStorage.setItem(key, value),
			[layoutKey, JSON.stringify({ version: 1, screens: { overview: { order: [], sizes: {}, hidden: [] }, smart: { order: [], sizes: {}, hidden: ["smart-provider:home"] } }, pinned: [] })],
		);
		await reload();
		await page.locator(`${smart} [data-widget-id="smart-filter"]`).waitFor();
		await wait(page);
		record(`${tag} a connection hidden earlier keeps its devices hidden`, (await drawn()) === 0);
		await page.getByRole("button", { name: "Edit layout", exact: true }).click();
		await page.getByRole("button", { name: "Restore Example front door" }).click();
		await page.getByRole("button", { name: "Done editing" }).click();
		await page.locator(`${smart} .relay .card`).waitFor();
		await reload();
		await page.locator(`${smart} .relay .card`).first().waitFor();
		record(`${tag} one of them comes back in Edit layout, and stays`, (await drawn()) === 1 && (await page.locator(`${smart} .relay .card`).innerText()).includes("Example front door"));
		await shot("hidden-connection");
		record(`${tag} no page errors or outside requests`, seen.errors.length === 0, seen.errors.join(" | "));
	} catch (error) {
		await shot("error").catch(() => {});
		record(`${tag} flow`, false, String(error).split("\n").slice(0, 5).join(" | "));
	} finally {
		await context.close();
	}
}

async function runSample(browser, engine, width) {
	const tag = `${engine}-${width}-sample`;
	const { context, page, seen } = await open(browser, width);
	const shot = (name) => page.screenshot({ path: path.join(shots, `${tag}-${name}.png`), fullPage: true });
	const card = (id) => page.locator(`${smart} [data-widget-id="demo-${id}"] .relay .card`);
	const values = () => page.locator(`${smart} [data-widget-id="demo-controls"] dd`).allInnerTexts();
	try {
		await page.goto(`${base}/`);
		const explore = page.getByRole("button", { name: "Explore sample dashboard" });
		await explore.waitFor();
		await page.waitForLoadState("networkidle");
		await explore.click();
		await goTo(page, "smart");
		await card("lamps").waitFor();
		await wait(page);
		seen.asked.length = 0;
		record(
			`${tag} every card says it is a sample`,
			(await page.locator(`${smart} .relay .card`).allInnerTexts()).every((text) => text.includes("Sample ")) &&
				(await page.getByText("Demo state is local to this tab").isVisible()),
		);
		await shot("evening");
		const found = await faults(page, smart);
		record(`${tag} 44 px, nothing cut, no sideways scroll`, found.length === 0, found.join(" | "));

		await card("lamps").getByRole("switch").click();
		await wait(page);
		record(`${tag} the lamp switch works`, (await values())[0] === "Off", (await values()).join(", "));
		await card("lamps").getByRole("slider").focus();
		await page.keyboard.press("ArrowRight");
		await wait(page);
		record(`${tag} the dimmer works by keyboard and turns the lamp on`, (await values())[0] === "81%", (await values()).join(", "));
		await card("shades").getByRole("slider").focus();
		for (let step = 0; step < 5; step++) await page.keyboard.press("ArrowLeft");
		await wait(page);
		await card("thermostat").getByRole("button", { name: /^Increase/ }).click();
		await wait(page);
		record(`${tag} blind and thermostat work`, (await values()).join() === "81%,95% open,72°F", (await values()).join(", "));
		await page.getByRole("button", { name: "Start movie night" }).click();
		await wait(page);
		record(
			`${tag} movie night moves the cards`,
			(await values()).join() === "15%,Closed,72°F" &&
				(await card("lamps").getByRole("slider").inputValue()) === "15" &&
				(await card("shades").getByRole("slider").inputValue()) === "0",
			(await values()).join(", "),
		);
		await shot("movie-night");
		await page.getByRole("button", { name: "Edit layout", exact: true }).click();
		for (const id of ["lamps", "shades", "thermostat"])
			await page.locator(`${smart} [data-widget-id="demo-${id}"] [data-height-option="3"]`).click();
		await page.getByRole("button", { name: "Done editing" }).click();
		const large = await faults(page, smart);
		record(`${tag} expanded: 44 px, nothing cut, no sideways scroll`, large.length === 0, large.join(" | "));
		await shot("expanded");
		record(`${tag} the cards ask no server`, seen.asked.length === 0, seen.asked.join(", "));
		record(`${tag} no page errors or outside requests`, seen.errors.length === 0, seen.errors.join(" | "));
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
	const only = process.env.RELAY_CHECK_ONLY;
	for (const engine of ["chromium", "webkit"]) {
		browser = await playwright[engine].launch({ headless: true });
		for (const width of [320, 402, 820, 1440])
			for (const [id, run] of [["signed-in", runSigned], ["large", runLarge], ["homes", runHomes], ["sample", runSample]])
				if (!only || `${engine}-${width}-${id}`.includes(only)) await run(browser, engine, width);
		await browser.close();
		browser = undefined;
	}
} finally {
	if (browser) await browser.close();
	server.kill("SIGTERM");
	rmSync(temporary, { recursive: true, force: true });
}
if (failures > 0) throw new Error(`${failures} of ${count} Relay card checks failed`);
console.log(`Verified Relay cards: ${count} checks, Chromium and WebKit at 320, 402, 820 and 1440 px`);

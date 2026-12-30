#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const temporary = mkdtempSync(path.join(root, ".output", "t353-browser-"));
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
	const row = `${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`;
	rows.push(row);
	console.log(row);
};
const layout = (page) =>
	page.evaluate(() => JSON.parse(localStorage.getItem("ancharr:widget-layout:v1:sample") ?? "null"));
const order = (page) =>
	page
		.locator('section[aria-label="Smart Home widgets"] [data-widget-id]')
		.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-widget-id")));
// The Relay cards of the sample come after the widgets this check moves.
const relayCards = ["demo-lamps", "demo-shades", "demo-thermostat"];
const heightNames = [undefined, "compact", "regular", "expanded"];
// The height a widget takes up in the page, without its edit bar.
const layoutHeight = (widget) =>
	widget.locator(".widget-grid-box").evaluate((node) => node.getBoundingClientRect().height);
const near = (a, b) => Math.abs(a - b) <= 1;
const noOverflow = async (page, tag, stage) => {
	const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
	record(`${tag} no horizontal overflow ${stage}`, overflow <= 0, String(overflow));
};
/** Check that a scrolled or focused control is unobstructed across its width and clears floating chrome. */
const clearOfFloatingChrome = (locator, { requireFocus = false, scroll = false } = {}) =>
	locator.evaluate(
		(node, opts) => {
			if (opts.scroll) node.scrollIntoView({ block: "nearest" });
			const rect = node.getBoundingClientRect();
			const overlaps = (a, b) =>
				a.width > 0 &&
				a.height > 0 &&
				b.width > 0 &&
				b.height > 0 &&
				a.left < b.right &&
				a.right > b.left &&
				a.top < b.bottom &&
				a.bottom > b.top;
			const issues = [];
			if (opts.requireFocus && node !== document.activeElement)
				issues.push(
					`active=${document.activeElement?.tagName}:${document.activeElement?.getAttribute("aria-label") ?? ""}`,
				);
			if (rect.top < 0 || rect.bottom > window.innerHeight)
				issues.push(`viewport=${Math.round(rect.top)}..${Math.round(rect.bottom)}/${window.innerHeight}`);
			const box = node.closest(".widget-grid-box");
			const body = node.closest(".widget-grid-content")?.getBoundingClientRect();
			if (box?.getAttribute("data-cut") === "true") issues.push("widget-still-cut");
			if (body && rect.bottom > body.bottom + 1)
				issues.push(`clipped=${Math.round(rect.bottom)}>${Math.round(body.bottom)}`);
			const launcher = document.querySelector(".ask-launcher");
			const launcherRect = launcher && !launcher.hidden ? launcher.getBoundingClientRect() : null;
			if (!launcherRect || launcherRect.width < 44 || launcherRect.height < 44)
				issues.push("ask-launcher-missing");
			else if (overlaps(rect, launcherRect))
				issues.push(`overlaps-ask=${Math.round(rect.bottom)}>${Math.round(launcherRect.top)}`);
			const tabs = document.querySelector(".hub-tabs");
			const tabsRect = tabs && getComputedStyle(tabs).display !== "none" ? tabs.getBoundingClientRect() : null;
			if (tabsRect && overlaps(rect, tabsRect))
				issues.push(`overlaps-tabs=${Math.round(rect.bottom)}>${Math.round(tabsRect.top)}`);
			const y = rect.top + rect.height / 2;
			const pad = Math.min(8, rect.width / 4);
			for (const [label, x] of [
				["left", rect.left + pad],
				["center", rect.left + rect.width / 2],
				["right", rect.right - pad],
			]) {
				const hit = document.elementFromPoint(x, y);
				if (!hit || !node.contains(hit))
					issues.push(`hit-${label}=${hit?.className || hit?.tagName || "none"}`);
			}
			return { ok: issues.length === 0, detail: issues.join(", ") };
		},
		{ requireFocus, scroll },
	);

async function run(browser, engine, width, input) {
	const tag = `${engine}-${input}-${width}`;
	const context = await browser.newContext({
		viewport: { width, height: width < 768 ? 874 : 1024 },
		hasTouch: input === "touch",
		serviceWorkers: "block",
	});
	const external = [];
	const errors = [];
	await context.route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			external.push(url.href);
			return route.abort();
		}
		return route.continue();
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => errors.push(String(error)));
	const activate = (locator) => (input === "touch" ? locator.tap() : locator.click());
	// Only Chromium can send a touch drag; WebKit taps, and drags with the mouse.
	const cdp =
		input === "touch" && engine === "chromium" ? await context.newCDPSession(page) : null;
	const down = async (x, y) => {
		if (!cdp) return page.mouse.move(x, y).then(() => page.mouse.down());
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: [{ x, y, id: 1 }],
		});
	};
	const move = async (from, to) => {
		if (!cdp) return page.mouse.move(to.x, to.y, { steps: 8 });
		for (let step = 1; step <= 8; step++) {
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [
					{
						x: from.x + ((to.x - from.x) * step) / 8,
						y: from.y + ((to.y - from.y) * step) / 8,
						id: 1,
					},
				],
			});
		}
	};
	const up = async (x, y) => {
		if (!cdp) return page.mouse.up();
		await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	};
	const edit = async (label) => {
		await page.locator(`section[aria-label="${label}"]`).waitFor();
		await activate(page.getByRole("button", { name: "Edit layout", exact: true }));
	};
	try {
		await page.goto(`${base}/`);
		await activate(page.getByRole("button", { name: "Explore sample dashboard" }));
		await page.evaluate(() => { window.location.hash = "smart"; });
		await page.locator('[data-widget-id="demo-scene"]').waitFor();
		await edit("Smart Home widgets");
		record(
			`${tag} resize visibility`,
			(await page.locator('[data-resize-handle="demo-scene"]').isVisible()) === true,
		);
		await noOverflow(page, tag, "edit mode");

		const source = page.locator('[data-drag-handle="demo-controls"]');
		const target = page.locator('[data-widget-id="demo-scene"]');
		await target.scrollIntoViewIfNeeded();
		await source.scrollIntoViewIfNeeded();
		const handle = await source.boundingBox();
		const card = await target.boundingBox();
		assert.ok(handle && card, "drop handles must be visible");
		const from = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
		const to = { x: card.x + card.width * 0.25, y: card.y + card.height * 0.25 };
		await down(from.x, from.y);
		await move(from, to);
		await page.waitForTimeout(100);
		record(
			`${tag} drag keeps DOM stable and marks target`,
			JSON.stringify(await order(page)) ===
				JSON.stringify(["demo-scene", "demo-controls", "demo-media", ...relayCards]) &&
				(await target.getAttribute("data-drop-position")) === "before",
		);
		await up(to.x, to.y);
		await page.waitForTimeout(100);
		record(
			`${tag} pointer-up drops at target`,
			JSON.stringify(await order(page)) ===
				JSON.stringify(["demo-controls", "demo-scene", "demo-media", ...relayCards]),
			JSON.stringify(await order(page)),
		);

		async function resizeWidget(id, axis, destination, expected, direction) {
			const item = page.locator(`[data-widget-id="${id}"]`);
			const handle = page.locator(`[data-resize-handle="${id}"]`);
			await handle.scrollIntoViewIfNeeded();
			const handleBox = await handle.boundingBox();
			const before = await item.boundingBox();
			const sizeBefore = await item.getAttribute("data-widget-size");
			assert.ok(handleBox && before, "resize geometry must exist");
			const from = { x: handleBox.x + handleBox.width / 2, y: handleBox.y + handleBox.height / 2 };
			const to = axis === "width" ? { x: destination, y: from.y } : { x: from.x, y: destination };
			await down(from.x, from.y);
			await move(from, to);
			await page.waitForTimeout(100);
			const preview = await item.boundingBox();
			const unchanged = axis === "width"
				? (await item.getAttribute("data-widget-size")) === sizeBefore
				: (await item.getAttribute("data-widget-height")) === "2";
			const guide = axis === "height"
				? (await item.locator(".widget-size-guide").boundingBox())?.height
				: undefined;
			const follows = axis === "width"
				? direction === "grow"
					? preview.width > before.width + 20
					: preview.width < before.width - 20
				: preview.height > before.height + 20;
			const noOverlap = await page.locator('section[aria-label="Smart Home widgets"] [data-widget-id]').evaluateAll((nodes) => {
				const rects = nodes.map((node) => node.getBoundingClientRect());
				return rects.every((a, index) => rects.every((b, other) =>
					index === other || a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
				));
			});
			record(
				`${tag} ${id} ${direction} preview follows edge without overlap`,
				unchanged && follows && noOverlap,
				`${before.width}x${before.height} -> ${preview.width}x${preview.height}; ${await item.getAttribute("style")}; target ${to.y}`,
			);
			await up(to.x, to.y);
			await page.waitForTimeout(100);
			record(
				`${tag} ${id} ${direction} persists on pointer-up`,
				(await item.getAttribute(axis === "width" ? "data-widget-size" : "data-widget-height")) === expected,
				JSON.stringify((await layout(page))?.screens?.smart),
			);
			if (axis === "height")
				record(
					`${tag} ${id} released height is the one shown`,
					near(await layoutHeight(item), guide),
					`${guide} -> ${await layoutHeight(item)}`,
				);
			await activate(handle);
			record(
				`${tag} ${id} no-movement click is a no-op`,
				(await item.getAttribute(axis === "width" ? "data-widget-size" : "data-widget-height")) === expected,
			);
		}
		if (width >= 768) {
			const scene = await page.locator('[data-widget-id="demo-scene"]').boundingBox();
			assert.ok(scene, "scene geometry must exist");
			await resizeWidget("demo-scene", "width", scene.x + scene.width * 0.25, "1", "shrink");
			const grid = await page.locator("section[aria-label=\"Smart Home widgets\"] .widget-grid").boundingBox();
			assert.ok(grid, "grid geometry must exist");
			await resizeWidget("demo-controls", "width", grid.x + grid.width * 0.5, width < 1024 ? "1" : "2", "shrink");
			await resizeWidget("demo-controls", "width", grid.x + grid.width - 8, "4", "grow");
		} else {
			const smart = 'section[aria-label="Smart Home widgets"]';
			const item = (id) => page.locator(`${smart} [data-widget-id="${id}"]`);
			const option = (id, height) => item(id).locator(`[data-height-option="${height}"]`);
			const contentHeight = (id) => layoutHeight(item(id));
			const untouched = async () => {
				const { order, sizes, hidden } = (await layout(page))?.screens?.smart ?? {};
				return JSON.stringify({ order, sizes, hidden, pinned: (await layout(page))?.pinned });
			};
			const beforeHeights = await untouched();
			for (const id of await order(page)) {
				const seen = [];
				for (const height of [1, 3, 2]) {
					await activate(option(id, height));
					seen[height] = {
						pressed: await option(id, height).getAttribute("aria-pressed"),
						attribute: await item(id).getAttribute("data-widget-height"),
						pixels: await contentHeight(id),
						sideways: await item(id)
							.locator(".widget-grid-content")
							.evaluate((node) => node.scrollWidth - node.clientWidth),
					};
				}
				record(
					`${tag} ${id} compact, regular and expanded heights are observable`,
					[1, 2, 3].every((height) => seen[height].pressed === "true" && seen[height].attribute === String(height)) &&
						near(seen[1].pixels, 120) && near(seen[2].pixels, 220) && seen[3].pixels >= 360 && seen[1].sideways <= 0,
					JSON.stringify(seen.slice(1)),
				);
				await option(id, 1).focus();
				await page.keyboard.press("Enter");
				const compact = await item(id).getAttribute("data-widget-height");
				await option(id, 2).focus();
				await page.keyboard.press("Space");
				record(
					`${tag} ${id} keyboard picks a phone height`,
					compact === "1" && (await item(id).getAttribute("data-widget-height")) === "2",
				);
			}
			await noOverflow(page, tag, "after phone height changes");
			await activate(option("demo-controls", 1));
			const action = item("demo-controls").getByRole("button", { name: "Start movie night" });
			const showAll = item("demo-controls").getByRole("button", { name: "Show all of" });
			await activate(showAll);
			await activate(action);
			await activate(item("demo-controls").getByRole("button", { name: "Show less of" }));
			record(
				`${tag} action inside a compact tile still works`,
				(await item("demo-controls").getByRole("button", { name: "Restore previous scene" }).count()) === 1 &&
					near(await contentHeight("demo-controls"), 120),
			);
			record(
				`${tag} phone heights leave order, widths, hidden and pins alone`,
				(await untouched()) === beforeHeights,
				JSON.stringify((await layout(page))?.screens?.smart),
			);
			const scene = await page.locator('[data-widget-id="demo-scene"]').boundingBox();
			assert.ok(scene, "scene geometry must exist");
			const handle = await page.locator('[data-resize-handle="demo-scene"]').boundingBox();
			await resizeWidget("demo-scene", "height", handle.y + handle.height / 2 + 120, "3", "expand");
			const resize = page.locator('[data-resize-handle="demo-scene"]');
			await resize.focus();
			await resize.press("ArrowUp");
			const compact = await page.locator('[data-widget-id="demo-scene"]').getAttribute("data-widget-height");
			await resize.press("ArrowDown");
			const expanded = await page.locator('[data-widget-id="demo-scene"]').getAttribute("data-widget-height");
			record(`${tag} keyboard phone resize`, compact === "2" && expanded === "3");
		}

		await page.reload();
		await activate(page.getByRole("button", { name: "Explore sample dashboard" }));
		await page.locator('[data-widget-id="demo-scene"]').waitFor();
		const reloadedScene = page.locator('[data-widget-id="demo-scene"]');
		const reloadedControls = page.locator('[data-widget-id="demo-controls"]');
		const restoredSize = width >= 768
			? (await reloadedScene.getAttribute("data-widget-size")) === "1" &&
				(await reloadedControls.getAttribute("data-widget-size")) === "4"
			: (await reloadedScene.getAttribute("data-widget-height")) === "3" &&
				(await reloadedControls.getAttribute("data-widget-height")) === "1" &&
				near(await layoutHeight(reloadedControls), 120) &&
				(await layoutHeight(reloadedScene)) >= 360;
		record(
			`${tag} reload restores placement and size`,
			JSON.stringify(await order(page)) ===
				JSON.stringify(["demo-controls", "demo-scene", "demo-media", ...relayCards]) && restoredSize,
		);
		await edit("Smart Home widgets");
		const moveScene = page.locator('[data-drag-handle="demo-scene"]');
		await moveScene.focus();
		await moveScene.press("ArrowRight");
		record(
			`${tag} keyboard move remains available`,
			JSON.stringify(await order(page)) ===
				JSON.stringify(["demo-controls", "demo-media", "demo-scene", ...relayCards]),
		);

		const scene = page.locator('section[aria-label="Smart Home widgets"] [data-widget-id="demo-scene"]');
		await activate(scene.locator('button[aria-label^="Pin "]'));
		await page.evaluate(() => { window.location.hash = "overview"; });
		await page.locator('section[aria-label="Pinned Smart Home widgets"] [data-widget-id="demo-scene"]').waitFor();
		record(`${tag} pin appears on Overview`, true);
		await edit("Overview widgets");
		record(
			`${tag} what needs you is no widget, so it cannot be hidden`,
			(await page.locator(".review-strip").count()) === 1 &&
				(await page.locator("[data-widget-id] .review-strip").count()) === 0,
		);

		await page.evaluate(() => { window.location.hash = "smart"; });
		await edit("Smart Home widgets");
		const media = page.locator('[data-widget-id="demo-media"]');
		await activate(media.locator("summary"));
		await activate(media.getByRole("button", { name: "Hide Living room playback" }));
		record(
			`${tag} hide and restore`,
			(await page.locator('section[aria-label="Smart Home widgets"] [data-widget-id="demo-media"]').count()) === 0,
		);
		const restore = page.getByRole("button", { name: "Restore Living room playback" });
		const restoreClear = await clearOfFloatingChrome(restore, { scroll: true });
		record(`${tag} restore control clears Ask launcher`, restoreClear.ok, restoreClear.detail);
		await activate(restore);
		const beforeReset = await layout(page);
		const smartGrid = page.locator('section[aria-label="Smart Home widgets"]');
		await activate(smartGrid.getByRole("button", { name: "Reset page", exact: true }));
		const afterReset = await layout(page);
		if (width < 768)
			record(
				`${tag} reset returns every widget to its own height`,
				afterReset.screens.smart.heights === undefined &&
					(await page.locator('section[aria-label="Smart Home widgets"] [data-widget-height]').count()) === 0,
			);
		record(
			`${tag} reset is page-scoped and keeps pins`,
			JSON.stringify(afterReset.screens.overview) === JSON.stringify(beforeReset.screens.overview) &&
				JSON.stringify(afterReset.pinned) === JSON.stringify(["demo-scene"]) &&
				JSON.stringify(await order(page)) ===
					JSON.stringify(["demo-scene", "demo-controls", "demo-media", ...relayCards]),
		);
		await activate(smartGrid.getByRole("button", { name: "Undo reset", exact: true }));
		const afterUndo = await layout(page);
		const undoSize = width >= 768
			? (afterUndo.screens.smart.sizes["demo-scene"] ?? 2) === 1 &&
				(afterUndo.screens.smart.sizes["demo-controls"] ?? 2) === 4
			: (afterUndo.screens.smart.heights?.["demo-scene"] ?? 2) === 3 &&
				(afterUndo.screens.smart.heights?.["demo-controls"] ?? 2) === 1 &&
				(await page.locator('section[aria-label="Smart Home widgets"] [data-widget-id="demo-controls"]').getAttribute("data-widget-height")) === "1";
		record(
			`${tag} undo restores custom layout`,
			JSON.stringify(afterUndo.screens.smart.order) ===
				JSON.stringify(["demo-controls", "demo-media", "demo-scene", ...relayCards]) &&
				undoSize && JSON.stringify(afterUndo.pinned) === JSON.stringify(["demo-scene"]),
			JSON.stringify(afterUndo),
		);
		await noOverflow(page, tag, "final layout");
		await page.screenshot({ path: path.join(root, ".output", `t353-${tag}.png`), fullPage: true });
		record(`${tag} no page errors or outside requests`, errors.length === 0 && external.length === 0, [...errors, ...external].join(" | "));
	} catch (error) {
		record(`${tag} flow`, false, String(error).split("\n").slice(0, 4).join(" | "));
	} finally {
		await context.close();
	}
}

const checkedAt = new Date().toISOString();
const homeProvider = (id, name, lights) => ({
	id,
	driver: "home-assistant",
	name,
	baseUrl: "https://192.0.2.10",
	updatedAt: checkedAt,
	homeStates: true,
	reading: {
		ok: true,
		checkedAt,
		detail: "",
		items: Array.from({ length: lights }, (_, index) => ({
			id: `home-assistant:entity:light.${id}_${index + 1}`,
			name: `Example lamp ${index + 1}`,
			kind: "device",
			status: index % 2 ? "off" : "on",
			detail: "light",
		})),
	},
});
/** Everything a signed-in administrator reads, as sample data. Nothing else answers. */
const answers = {
	"GET /api/auth/get-session": {
		session: {
			id: "s",
			token: "sample",
			userId: "u",
			expiresAt: "2040-01-01T00:00:00.000Z",
			createdAt: checkedAt,
			updatedAt: checkedAt,
		},
		user: {
			id: "u",
			name: "Test Person",
			email: "person@example.test",
			emailVerified: true,
			role: "admin",
			createdAt: checkedAt,
			updatedAt: checkedAt,
		},
		access: { canManageUsers: true },
	},
	"GET /api/setup": { needsSetup: false },
	"GET /api/kb?format=workspace": {
		version: 1,
		inventory: {
			hosts: [
				...Array.from({ length: 6 }, (_, index) => ({
					id: `server-${index + 1}`,
					name: `Example server ${index + 1}`,
					role: "Server",
					ip: `192.0.2.${20 + index}`,
				})),
				{
					id: "nas",
					name: "Example NAS",
					role: "NAS",
					ip: "192.0.2.11",
					status: "degraded",
					volumes: [{ name: "Volume 1", capacity: "8 TB", state: "Degraded" }],
					drives: [1, 2, 3, 4].map((bay) => ({
						bay: String(bay),
						status: bay === 3 ? "Failed" : "healthy",
					})),
				},
			],
		},
		facts: [],
	},
	"GET /api/providers": {
		providers: [
			homeProvider("home", "Example home", 10),
			homeProvider("cabin", "Example cabin", 1),
			{
				id: "films",
				driver: "plex",
				name: "Example films",
				baseUrl: "https://192.0.2.12",
				updatedAt: checkedAt,
				reading: {
					ok: true,
					checkedAt,
					detail: "",
					items: [{ id: "film", name: "Example Film", kind: "stream", status: "Playing", progress: 61 }],
				},
			},
		],
		canSave: true,
	},
	"GET /api/routines": {
		briefing: {
			status: "critical",
			headline: "Storage needs attention",
			findings: [],
			storage: ["Volume 1: degraded", "Bay 3: failed"],
			lastRunAt: checkedAt,
			approvals: 1,
			routines: { enabled: 1, total: 1 },
		},
		review: {
			status: "critical",
			headline: "Storage needs attention",
			checkedAt,
			open: 3,
			waiting: 3,
			areas: [],
			items: ["Volume 1: degraded", "Bay 3: failed", "Approve or decline: turn on scene"].map((title, index) => ({
				id: title,
				source: index < 2 ? "storage" : "approval",
				area: null,
				severity: index < 2 ? "critical" : "warning",
				title,
				detail: "",
				foundBy: "Example",
				condition: "open",
				response: "none",
				evidence: [],
				unknowns: [],
				suggestion: "",
				page: index < 2 ? "devices" : "ai",
			})),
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
	"POST /api/actions": {
		result: {
			connections: [
				{ providerId: "home", providerName: "Example home", controlsEnabled: true, checkedAt },
			],
			scenes: [1, 2, 3, 4].map((scene) => ({
				providerId: "home",
				sceneId: `scene.${scene}`,
				name: `Example scene ${scene}`,
				changes: "light.example",
				kinds: "light",
				known: true,
				reachable: true,
			})),
		},
	},
	"GET /api/actions": {
		jobs: [
			{
				id: "job",
				action: "home_turn_on_scene",
				actor: "hub-ai",
				status: "pending",
				planHash: "0".repeat(64),
				expiresAt: "2040-01-01T00:00:00.000Z",
				canReject: true,
				input: { providerId: "home", sceneId: "scene.1" },
				result: null,
				steps: [],
			},
		],
	},
};

/** A tall card, a pending approval and a storage warning on the signed-in pages. */
async function runTall(browser, engine, width) {
	const tag = `${engine}-tall-${width}`;
	const phone = width < 768;
	const context = await browser.newContext({
		viewport: { width, height: phone ? 874 : 1024 },
		serviceWorkers: "block",
	});
	const errors = [];
	const outside = [];
	await context.route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			outside.push(url.href);
			return route.abort();
		}
		if (!url.pathname.startsWith("/api/")) return route.continue();
		const answer = answers[`${route.request().method()} ${url.pathname}${url.search}`];
		return route.fulfill(
			answer ? { json: answer } : { status: 404, json: { error: "Not in this sample" } },
		);
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => errors.push(String(error)));
	const key = "ancharr:widget-layout:v1:personal:u";
	const grid = (label) => page.locator(`section[aria-label="${label}"]`);
	const item = (label, id) => grid(label).locator(`[data-widget-id="${id}"]`);
	const smart = "Smart Home widgets";
	const overview = "Overview widgets";
	const goTo = async (hash, label, id) => {
		await page.evaluate((next) => { window.location.hash = next; }, hash);
		await item(label, id).waitFor();
	};
	const pick = (widget, height) => widget.locator(`[data-height-option="${height}"]`).click();
	/** What of the matching elements is cut off by its widget, or covered at its middle. */
	const unseen = (widget, selector) =>
		widget.locator(selector).evaluateAll((nodes) =>
			nodes.flatMap((node) => {
				node.scrollIntoView({ block: "center" });
				const rect = node.getBoundingClientRect();
				const body = (node.closest(".widget-grid-content") ?? document.body).getBoundingClientRect();
				const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
				return rect.bottom <= body.bottom + 1 && (node.contains(hit) || hit?.contains(node))
					? []
					: [node.textContent];
			}),
		);
	/** Cards with a set height or blank space inside, below or beside them. */
	const unlikeBefore = (label) =>
		grid(label).locator("[data-widget-id]").evaluateAll((nodes) => {
			const boxes = nodes.map((node) => {
				const box = node.querySelector(".widget-grid-box");
				const rect = box?.getBoundingClientRect();
				const card = node.querySelector(".widget-grid-inner > *")?.getBoundingClientRect();
				const inner = node.querySelector(".widget-grid-inner");
				if (inner) inner.style.alignSelf = "start";
				const own = inner?.getBoundingClientRect().height;
				if (inner) inner.style.alignSelf = "";
				return { id: node.dataset.widgetId, right: rect?.right, set: !box || box.style.height || box.style.minHeight, top: rect?.top, height: rect?.height, card: card?.height, own };
			});
			const edge = nodes[0].parentElement.getBoundingClientRect().right;
			return boxes
				.filter((box) => {
					if (box.height === 0) return false;
					const beside = boxes.filter(({ top }) => top === box.top);
					const row = Math.max(...beside.map(({ own }) => own));
					if (Math.max(...beside.map(({ right }) => right)) < edge - 1) return true;
					return box.set || !(Math.abs(box.height - row) <= 1) || !(Math.abs(box.card - box.height) <= 1);
				})
				.map((box) => JSON.stringify(box));
		});
	try {
		await page.goto(`${base}/#overview`);
		await item(overview, "storage").waitFor();
		await page.locator(".review-strip-row").waitFor();
		let odd = await unlikeBefore(overview);
		record(`${tag} unedited Overview has no blank space or set height`, odd.length === 0, odd.join(" "));
		await goTo("smart", smart, "smart-provider:home");
		await item(smart, "smart-scenes").getByRole("button", { name: "Review" }).waitFor();
		await item(smart, "smart-now-playing").waitFor();
		odd = await unlikeBefore(smart);
		record(`${tag} unedited Smart Home has no blank space or set height`, odd.length === 0, odd.join(" "));
		record(`${tag} nothing is saved before an edit`, (await page.evaluate((name) => localStorage.getItem(name), key)) === null);

		const tall = item(smart, "smart-provider:home");
		const short = item(smart, "smart-provider:cabin");
		const box = tall.locator(".widget-grid-box");
		const natural = await box.evaluate((node) => node.getBoundingClientRect().height);
		await page.getByRole("button", { name: "Edit layout", exact: true }).click();
		const small = await page.locator(".widget-edit-bar :is(button, summary)").evaluateAll((nodes) =>
			nodes.flatMap((node) => {
				const { width, height } = node.getBoundingClientRect();
				return width === 0 || (width >= 44 && height >= 44) ? [] : [`${node.ariaLabel} ${width}x${height}`];
			}),
		);
		record(`${tag} edit controls are at least 44 px`, small.length === 0, small.join(", "));
		record(
			`${tag} the filter has no height to pick`,
			(await item(smart, "smart-filter").locator("[data-height-option]").count()) === 0,
		);

		if (phone) {
			const handle = tall.locator("[data-resize-handle]");
			await handle.evaluate((node) => node.scrollIntoView({ block: "center" }));
			const grip = await handle.boundingBox();
			const x = grip.x + grip.width / 2;
			const y = grip.y + grip.height / 2;
			await page.mouse.move(x, y);
			await page.mouse.down();
			const pressed = await layoutHeight(tall);
			record(`${tag} pressing Resize keeps the height`, near(pressed, natural), `${natural} -> ${pressed}`);
			await page.mouse.move(x, y + 100, { steps: 5 });
			const down = await layoutHeight(tall);
			record(`${tag} the full height is the end of the drag`, near(down, natural), String(down));
			// Up by a distance that the screen has room for, so the pointer can really go there.
			const room = Math.min(500, y - 5);
			await page.mouse.move(x, y - room, { steps: 5 });
			const up = await layoutHeight(tall);
			record(`${tag} the edge follows the pointer`, near(up, natural - room), `${up} for ${natural - room}`);
			const guide = (await tall.locator(".widget-size-guide").boundingBox())?.height;
			await page.mouse.up();
			await page.waitForTimeout(100);
			const released = await layoutHeight(tall);
			record(`${tag} the released height is the one shown`, near(released, guide), `${guide} -> ${released}`);
		}

		for (const [name, widget] of [["tall", tall], ["short", short]]) {
			const seen = {};
			for (const height of [1, 2, 3]) {
				await pick(widget, height);
				seen[height] = await layoutHeight(widget);
				if (name === "tall") {
					await page.getByRole("button", { name: "Done editing" }).click();
					await tall.scrollIntoViewIfNeeded();
					await tall.screenshot({ path: path.join(root, ".output", `t353-${tag}-${heightNames[height]}.png`) });
					await page.getByRole("button", { name: "Edit layout", exact: true }).click();
				}
			}
			record(
				`${tag} ${name} card differs at every size`,
				near(seen[1], 120) && near(seen[2], 220) && seen[3] >= 360 && (name === "short" || near(seen[3], natural)),
				JSON.stringify(seen),
			);
		}
		await page.getByRole("button", { name: "Done editing" }).click();
		const setTall = async (height) => {
			await page.getByRole("button", { name: "Edit layout", exact: true }).click();
			await pick(tall, height);
			await page.getByRole("button", { name: "Done editing" }).click();
		};
		const last = tall.getByRole("button", { name: "Inspect Example lamp 10 reading" });
		const visible = (locator) => clearOfFloatingChrome(locator, { requireFocus: true });
		for (const height of [1, 2]) {
			await setTall(height);
			await tall.getByRole("button", { name: "Show all of" }).click();
			const opened = await layoutHeight(tall);
			await last.click();
			const dialog = page.getByRole("dialog");
			await dialog.waitFor();
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "detached" });
			await tall.getByRole("button", { name: "Show less of" }).click();
			record(
				`${tag} ${heightNames[height]} opens with Show all and closes again`,
				opened >= natural && near(await layoutHeight(tall), height === 1 ? 120 : 220),
				String(opened),
			);
			// Shift+Tab from the control after the card enters it at its last, hidden control.
			await tall.getByRole("button", { name: "Show all of" }).focus();
			await page.keyboard.press(engine === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
			await page.waitForTimeout(100);
			const focused = await visible(last);
			record(`${tag} ${heightNames[height]} shows a hidden control that gets focus`, focused.ok, focused.detail);
		}
		await setTall(3);

		const scenes = item(smart, "smart-scenes");
		await page.getByRole("button", { name: "Edit layout", exact: true }).click();
		for (const height of [1, 2, 3]) {
			await pick(scenes, height);
			const hidden = await unseen(scenes, "[data-urgent]");
			record(
				`${tag} pending scene approval is in view at ${heightNames[height]}`,
				hidden.length === 0 && (await scenes.locator("[data-urgent]").count()) === 1,
				hidden.join(" | "),
			);
		}

		// Hold a card at the bottom edge, then at the top edge.
		await page.evaluate(() => window.scrollTo(0, 0));
		const move = scenes.locator("[data-drag-handle]");
		const grip = await move.boundingBox();
		const viewport = page.viewportSize();
		await page.mouse.move(grip.x + 22, grip.y + 22);
		await page.mouse.down();
		await page.mouse.move(grip.x + 22, viewport.height - 10, { steps: 5 });
		await page.waitForTimeout(600);
		const low = await page.evaluate(() => scrollY);
		await page.mouse.move(grip.x + 22, 10, { steps: 5 });
		await page.waitForTimeout(1500);
		const high = await page.evaluate(() => scrollY);
		await page.mouse.up();
		await page.waitForTimeout(100);
		const rest = await page.evaluate(() => scrollY);
		await page.waitForTimeout(200);
		record(
			`${tag} the page scrolls while a card is held at an edge`,
			low > 100 && high < low - 100 && rest === (await page.evaluate(() => scrollY)),
			`${low}, ${high}`,
		);

		// A layout saved while the briefing was a widget still opens.
		await page.evaluate((name) => {
			const saved = JSON.parse(localStorage.getItem(name));
			saved.screens.overview.heights = { briefing: 1 };
			localStorage.setItem(name, JSON.stringify(saved));
		}, key);
		await page.reload();
		await goTo("overview", overview, "storage");
		await page.locator(".review-strip-row").waitFor();
		await page.getByRole("button", { name: "Edit layout", exact: true }).click();
		await page.locator(".review-strip [aria-expanded]").click();
		const stack = await page.locator(".review-strip li").allInnerTexts();
		record(
			`${tag} the strip shows the approval and the storage warnings`,
			["Volume 1", "Bay 3", "Approve"].every((text) => stack.some((row) => row.includes(text))) &&
				(await item(overview, "briefing").count()) === 0,
			stack.join(" | "),
		);
		for (const [id, warnings] of [["storage", 3], ["devices", 1]])
			for (const height of [1, 2, 3]) {
				const widget = item(overview, id);
				await pick(widget, height);
				const cut = await unseen(widget, "[data-urgent]");
				record(
					`${tag} ${id} warnings are in view at ${heightNames[height]}`,
					cut.length === 0 && (await widget.locator("[data-urgent]").count()) === warnings,
					cut.join(" | "),
				);
			}
		await noOverflow(page, tag, "with every size");
		for (const id of ["storage", "devices"]) await pick(item(overview, id), 1);
		await page.getByRole("button", { name: "Done editing" }).click();
		await page.screenshot({ path: path.join(root, ".output", `t353-${tag}-overview-compact.png`), fullPage: true });
		record(`${tag} no page errors or outside requests`, errors.length + outside.length === 0, [...errors, ...outside].join(" | "));
	} catch (error) {
		await page.screenshot({ path: path.join(root, ".output", `t353-${tag}-error.png`) }).catch(() => {});
		record(`${tag} flow`, false, String(error).split("\n").slice(0, 6).join(" | "));
	} finally {
		await context.close();
	}
}

/** Two tabs of one browser change the same page; neither may lose the other's choice. */
async function runTabs(browser, engine) {
	const tag = `${engine}-two-tabs`;
	const context = await browser.newContext({ viewport: { width: 1440, height: 1024 }, serviceWorkers: "block" });
	await context.route("**/*", (route) => {
		const url = new URL(route.request().url());
		return url.origin === base || ["data:", "blob:"].includes(url.protocol) ? route.continue() : route.abort();
	});
	try {
		const tabs = [];
		for (let index = 0; index < 2; index++) {
			const page = await context.newPage();
			await page.goto(`${base}/`);
			await page.getByRole("button", { name: "Explore sample dashboard" }).click();
			await page.locator("[data-widget-id]").first().waitFor();
			await page.getByRole("button", { name: "Edit layout", exact: true }).click();
			tabs.push(page);
		}
		for (const [index, title] of ["Storage", "Downloads"].entries()) {
			const page = tabs[index];
			await page.bringToFront();
			await page.locator(`summary[aria-label="More actions for ${title}"]`).click();
			await page.getByRole("button", { name: `Hide ${title}`, exact: true }).click();
			await page.waitForTimeout(200);
		}
		const hidden = await tabs[0].evaluate(() =>
			Object.keys(localStorage).filter((name) => name.startsWith("ancharr:widget-layout")).map((name) => JSON.parse(localStorage.getItem(name)).screens.overview.hidden));
		record(`${tag} both hidden widgets are saved`, hidden.length === 1 && hidden[0].length === 2, JSON.stringify(hidden));
		record(`${tag} the first tab follows the second`, (await tabs[0].getByRole("button", { name: "Restore Downloads" }).count()) === 1);
	} catch (error) {
		record(`${tag} flow`, false, String(error).split("\n").slice(0, 4).join(" | "));
	} finally {
		await context.close();
	}
}

try {
	for (let attempt = 0; attempt < 80; attempt++) {
		try {
			const response = await fetch(`${base}/api/health`);
			if (response.ok) break;
		} catch {}
		if (attempt === 79) throw new Error("production server did not become ready");
		await sleep(100);
	}
	const only = process.env.WIDGET_CHECK_ONLY;
	for (const engine of ["chromium", "webkit"]) {
		browser = await playwright[engine].launch({ headless: true });
		if (!only || `${engine}-two-tabs`.includes(only)) await runTabs(browser, engine);
		for (const width of [320, 402, 820, 1440])
			for (const flow of ["mouse", "touch", "tall"]) {
				if (only && !`${engine}-${flow}-${width}`.includes(only)) continue;
				if (flow === "tall") await runTall(browser, engine, width);
				else await run(browser, engine, width, flow);
			}
		await browser.close();
		browser = undefined;
	}
} finally {
	if (browser) await browser.close();
	server.kill("SIGTERM");
	writeFileSync(
		path.join(root, ".output", "t353-browser-report.json"),
		JSON.stringify({ failures, rows }, null, 2),
	);
	rmSync(temporary, { recursive: true, force: true });
}
if (failures > 0) throw new Error(`${failures} widget browser checks failed`);
console.log(`Verified widget browser interactions: ${rows.length} checks, Chromium and WebKit at 320, 402, 820 and 1440 px`);
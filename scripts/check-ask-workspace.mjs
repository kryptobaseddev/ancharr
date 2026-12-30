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
// Setup of the first owner is only accepted from this machine by this name.
const base = `http://localhost:${port}`;
const temporary = mkdtempSync(path.join(root, ".output", "t352-browser-"));
// A synthetic owner for the signed-in flow; it exists only in this run's throwaway database.
const setupCode = randomBytes(18).toString("hex");
const owner = {
	name: "Synthetic T352 Owner",
	email: "t352@synthetic.example",
	password: `Synthetic-${randomBytes(12).toString("base64url")}-1a!`,
};
writeFileSync(path.join(temporary, ".setup-code"), setupCode, { mode: 0o600 });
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
		ANCHARR_LOCAL_SETUP: "true",
		ANCHARR_MASTER_KEY: randomBytes(32).toString("base64"),
	},
});
const rows = [];
let failures = 0;
let browser;
const record = (name, ok, detail = "") => {
	if (!ok) failures++;
	const row = `${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`;
	rows.push(row);
	if (!ok || process.env.T352_VERBOSE) console.log(row);
};
/** The button's name says the number on it, and nothing more while no conversation is open. */
const named = (page) =>
	page.locator(".ask-launcher-open").evaluate((node) => {
		const count = Number(node.querySelector(".ask-launcher-count")?.textContent ?? 0);
		const waits = count ? `, ${count} ${count === 1 ? "thing needs" : "things need"} you` : "";
		return node.getAttribute("aria-label") === `Ask Ancharr${waits}`;
	});
const STATUS = "Is anything wrong right now?";
const ROUTE = "Give Jellyfin a private address";

/** The no-login sample hub: Ask Ancharr from the button to an approved example plan and back. */
async function run(browser, engine, width) {
	const tag = `${engine}-${width}`;
	const height = width < 768 ? 800 : 900;
	const context = await browser.newContext({
		viewport: { width, height },
		serviceWorkers: "block",
	});
	const external = [];
	const writes = [];
	const errors = [];
	await context.route("**/*", (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			external.push(url.href);
			return route.abort();
		}
		// The sample must never reach a model, an action or any write.
		if (request.method() !== "GET" || /^\/api\/(ai|actions)/.test(url.pathname))
			writes.push(`${request.method()} ${url.pathname}`);
		return route.continue();
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => errors.push(String(error)));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	const ok = (name, pass, detail) => record(`${tag} ${name}`, pass, detail);
	const active = () =>
		page.evaluate(() => {
			const a = document.activeElement;
			return a ? `${a.tagName}:${a.getAttribute("aria-label") ?? a.className ?? ""}` : "none";
		});
	const sideways = () =>
		page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
	const launcher = page.locator(".ask-launcher-open");
	const drawer = page.locator(".ask-drawer");
	const enter = async (locator) => {
		await locator.focus();
		await page.keyboard.press("Enter");
	};
	try {
		await page.goto(`${base}/`);
		await page.getByRole("button", { name: "Explore sample dashboard" }).click();
		await launcher.waitFor();
		const before = writes.length;

		// The button, in place of the wide bar.
		ok("no wide Ask bar is left on the page", (await page.locator("form.ask-bar").count()) === 0);
		const box = await launcher.boundingBox();
		ok("Ask button is at the bottom right, 44 px or taller",
			box.height >= 44 && width - (box.x + box.width) <= 32 && box.y + box.height <= height,
			JSON.stringify(box));
		if (width < 768) {
			const tabs = await page.locator(".hub-tabs").boundingBox();
			ok("Ask button clears the phone tab bar", box.y + box.height <= tabs.y, `${box.y + box.height} vs ${tabs.y}`);
		}
		ok("Ask button is named", (await named(page)));
		ok("no sideways scroll before opening", (await sideways()) <= 0, String(await sideways()));

		// Page actions stay reachable beside it.
		const actions = page.locator(".ask-bar-trigger");
		await enter(actions);
		const dialog = page.getByRole("dialog");
		await dialog.waitFor();
		ok("page actions and drafts open from beside the button",
			(await dialog.getByText("Draft for Hub AI").count()) === 1);
		await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]'));
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "detached" });
		// The dialog hands focus back a moment after it leaves the page.
		await page
			.waitForFunction(() => document.activeElement !== document.body, null, { timeout: 2000 })
			.catch(() => {});
		ok("closing them returns focus to their button", (await active()).includes("Context actions and drafts"), await active());

		// Open by keyboard.
		await enter(launcher);
		await drawer.waitFor();
		ok("opens with focus on its heading", (await active()).startsWith("H2"), await active());
		ok("the button is hidden while the workspace is open", !(await launcher.isVisible()));
		ok("the heading names the page", (await drawer.locator("h2").innerText()) === "Ask about Overview");
		const place = await drawer.boundingBox();
		ok("workspace placement",
			width < 768
				? place.x === 0 && place.width === width && place.height === height
				: place.width === 440 && Math.round(place.x + place.width) === width && place.height === height,
			JSON.stringify(place));
		if (width >= 1280) {
			const body = await page.locator(".hub-body").boundingBox();
			ok("the page stays in reach beside the workspace", body.x + body.width <= place.x, `${body.x + body.width} vs ${place.x}`);
		}

		if (width < 1280) {
			// Over the page it is a dialog, and Tab stays inside it.
			ok("over the page the workspace is a modal dialog",
				(await drawer.getAttribute("role")) === "dialog" && (await drawer.getAttribute("aria-modal")) === "true");
			await page.keyboard.press("Shift+Tab");
			const back = await page.evaluate(() => Boolean(document.activeElement?.closest(".ask-drawer")) && document.activeElement?.tagName);
			await page.keyboard.press("Tab");
			const forward = await page.evaluate(() => Boolean(document.activeElement?.closest(".ask-drawer")) && document.activeElement?.textContent);
			ok("Tab stays inside it and comes round", back === "BUTTON" && forward === "Collapse", `${back} ${forward}`);
			// Between two rounds the focus may rest on the browser itself, where the page has none (BODY).
			const behind = [];
			for (let step = 0; step < 24; step++) {
				await page.keyboard.press("Tab");
				const outside = await page.evaluate(() => {
					const node = document.activeElement;
					return node && node !== document.body && !node.closest(".ask-drawer") ? (node.getAttribute("aria-label") ?? node.tagName) : "";
				});
				if (outside) behind.push(outside);
			}
			ok("Tab never reaches a control behind it", behind.length === 0, behind.join(" | "));
			if (width >= 768) {
				await page.mouse.click(20, 400);
				ok("a click on the covered page collapses it", !(await drawer.isVisible()) && (await active()).includes("back to the open conversation"), await active());
				await enter(launcher);
			}
		} else ok("beside the page the workspace is not modal", (await drawer.getAttribute("aria-modal")) === null);

		// Sources with their age, streamed.
		await drawer.getByRole("button", { name: STATUS }).waitFor();
		await enter(drawer.getByRole("button", { name: STATUS }));
		ok("the answer streams", (await drawer.locator('article[aria-busy="true"]').count()) === 1);
		await drawer.getByText("Media pool").waitFor();
		ok("three source cards say how old they are", (await drawer.getByText("5m old").count()) === 3);
		ok("the question carries the page", (await drawer.getByText("About Overview", { exact: true }).count()) === 1);

		// Context: inspect, clear, attach.
		const summary = drawer.locator("summary", { hasText: "Looking at: Overview" });
		await enter(summary);
		ok("the attached context can be opened and read",
			(await drawer.getByText("Nothing selected").isVisible()) && (await drawer.getByText("Nothing leaves this tab.").isVisible()));
		await enter(drawer.getByRole("button", { name: "Clear page context" }));
		ok("cleared context says so and keeps focus on the same control",
			(await drawer.getByText("No page attached").isVisible()) && (await active()).includes("Attach this page"),
			await active());
		ok("the heading stops naming the page", (await drawer.locator("h2").innerText()) === "Ask Hub AI");
		await page.keyboard.press("Enter");
		ok("the page can be attached again", (await drawer.locator("summary", { hasText: "Looking at: Overview" }).count()) === 1);

		// Structured form, validation, plan, approval.
		await enter(drawer.getByRole("button", { name: ROUTE }));
		const name = drawer.getByLabel("Name before .home.example");
		await name.waitFor();
		await name.fill("jellyfin");
		await name.press("Enter");
		await drawer.getByRole("alert").waitFor();
		ok("a refused answer is announced at its field",
			(await name.getAttribute("aria-invalid")) === "true" && (await active()).startsWith("INPUT"), await active());
		await name.fill("films");
		await drawer.getByRole("radio", { name: /Gateway/ }).check();
		await name.press("Enter");
		await drawer.getByText("2 changes wait for you").waitFor();
		ok("focus moves to the plan when the form is replaced", (await active()).startsWith("ARTICLE"), await active());
		ok("the plan lists the exact changes",
			(await drawer.getByText("Add films.home.example").isVisible()) && (await drawer.getByText("Send it to Gateway, port 8096").isVisible()));
		if (width === 402 || width === 1440)
			await page.screenshot({ path: path.join(root, ".output", `t352-${tag}-plan.png`) });
		await enter(drawer.getByRole("button", { name: "Approve films.home.example in the example" }));
		await drawer.getByText("Approved in the example").waitFor();
		ok("approval leaves no Approve control and hands focus to the answer",
			(await drawer.getByRole("button", { name: /^Approve/ }).count()) === 0 && (await active()).startsWith("ARTICLE"), await active());

		// Size and reflow inside the workspace.
		const small = await drawer.evaluate((el) =>
			[...el.querySelectorAll("button, summary, label:has(input), a, input:not([type=radio])")]
				.filter((node) => node.checkVisibility())
				.map((node) => [node.tagName, node.textContent.slice(0, 24), Math.round(node.getBoundingClientRect().height)])
				.filter(([, , h]) => h < 44));
		ok("every control in the workspace is 44 px or taller", small.length === 0, JSON.stringify(small));
		const wide = await drawer.evaluate((el) => {
			const edge = el.getBoundingClientRect();
			return [...el.querySelectorAll("*")]
				.filter((node) => node.checkVisibility() && !node.classList.contains("sr-only"))
				.filter((node) => node.getBoundingClientRect().right > edge.right + 0.5 || node.getBoundingClientRect().left < edge.left - 0.5)
				.map((node) => `${node.tagName}.${String(node.className).slice(0, 40)}`);
		});
		ok("nothing leaves the workspace sideways", wide.length === 0, JSON.stringify(wide.slice(0, 5)));
		ok("no sideways scroll while open", (await sideways()) <= 0, String(await sideways()));

		// It follows the owner to another page and keeps the conversation.
		await page.evaluate(() => { window.location.hash = "network"; });
		await page.waitForFunction(() => document.querySelector(".ask-drawer h2")?.textContent === "Ask about Network");
		ok("another page keeps the conversation and renames the context",
			(await drawer.getByText("Approved in the example").count()) === 1 && (await drawer.locator("summary", { hasText: "Looking at: Network" }).count()) === 1);
		if (width < 1280) {
			await sleep(300);
			ok("another page is not left covered", !(await drawer.isVisible()) && (await active()).startsWith("MAIN"), await active());
			if (!(await drawer.isVisible())) await enter(launcher);
		}

		// Collapse and restore.
		const question = drawer.getByLabel("Your question");
		await question.fill("half a draft");
		await page.keyboard.press("Escape");
		ok("Escape collapses and returns focus to the Ask button",
			!(await drawer.isVisible()) && (await active()).includes("back to the open conversation"), await active());
		await page.keyboard.press("Enter");
		ok("restoring keeps the conversation and the draft",
			(await drawer.isVisible()) && (await question.inputValue()) === "half a draft" && (await drawer.getByText("Approved in the example").count()) === 1);
		ok("restoring moves focus to the heading", (await active()).startsWith("H2"), await active());
		if (width < 1280) {
			// A link and browser Back both uncover the page first, and leave no entry of their own.
			const depth = () => page.evaluate(() => history.state?.hubSurface?.depth ?? 0);
			const hash = () => page.evaluate(() => location.hash);
			await sleep(300);
			const entries = await page.evaluate(() => history.length);
			await drawer.getByRole("link", { name: "Open Devices" }).first().click();
			await page.locator("h1", { hasText: /^Devices$/ }).waitFor();
			await sleep(300);
			ok("a link opens its page in view and takes the panel's place in the history",
				!(await drawer.isVisible()) && (await hash()) === "#devices" && (await page.evaluate(() => history.length)) === entries && (await depth()) === 0,
				`${await hash()} ${await page.evaluate(() => history.length)} vs ${entries}`);
			ok("the keyboard goes on in that page", (await active()).startsWith("MAIN"), await active());
			await page.evaluate(() => history.back());
			await page.locator("h1", { hasText: /^Network$/ }).waitFor();
			await sleep(300);
			ok("one Back leads to the page before", (await hash()) === "#network" && !(await drawer.isVisible()) && (await depth()) === 0, await hash());
			await enter(launcher);
			await sleep(300);
			ok("the open panel has one entry", (await depth()) === 1, String(await depth()));
			await page.evaluate(() => history.back());
			await sleep(400);
			ok("Back collapses the panel and stays on the page",
				!(await drawer.isVisible()) && (await hash()) === "#network" && (await depth()) === 0 && (await active()).includes("back to the open conversation"), `${await hash()} ${await active()}`);
			await enter(launcher);
			ok("the conversation and the draft survive both",
				(await question.inputValue()) === "half a draft" && (await drawer.getByText("Approved in the example").count()) === 1);
		}
		await drawer.getByRole("button", { name: "Collapse" }).click();
		ok("Collapse returns focus to the Ask button",
			!(await drawer.isVisible()) && (await active()).includes("back to the open conversation"), await active());
		await page.keyboard.press("Enter");
		await drawer.getByRole("button", { name: "Close Ask and end this conversation" }).click();
		await drawer.waitFor({ state: "detached" });
		ok("Close ends the conversation and returns focus to the Ask button",
			(await named(page)) && (await active()).includes("Ask Ancharr"), await active());
		await page.keyboard.press("Enter");
		await drawer.getByRole("button", { name: STATUS }).waitFor();
		ok("a new conversation starts empty", (await drawer.getByText("films.home.example").count()) === 0);
		await drawer.getByRole("button", { name: "Close Ask and end this conversation" }).click();
		if (width < 1280) {
			// The address itself is changed while Ask lies over the page: each Back leads one page back.
			const at = (id, title) => page.locator("h1", { hasText: new RegExp(`^${title}$`) }).waitFor({ timeout: 5000 }).then(() => sleep(400)).then(() => page.evaluate(() => [location.pathname + location.hash, history.state?.hubSurface?.depth ?? 0].join(" "))).then((seen) => [seen === `/#${id} 0`, seen], () => [false, page.url()]);
			const change = async (id, title) => {
				await page.evaluate((next) => { location.hash = next; }, id);
				return at(id, title);
			};
			await sleep(300);
			await change("routines", "Routines");
			await change("devices", "Devices");
			await enter(launcher);
			await drawer.waitFor();
			await sleep(300);
			const there = await change("media", "Media");
			ok("a changed address uncovers its page", there[0] && !(await drawer.isVisible()), there[1]);
			for (const [id, title] of [["devices", "Devices"], ["routines", "Routines"]]) {
				await page.evaluate(() => history.back());
				const seen = await at(id, title);
				ok(`Back from a changed address leads to ${title}, with Ask out of the way`, seen[0] && !(await drawer.isVisible()), seen[1]);
			}
			await enter(launcher);
			await drawer.getByRole("button", { name: "Close Ask and end this conversation" }).click();
			await sleep(300);
		}

		if (width >= 1280) {
			await enter(launcher);
			await drawer.waitFor();
			await page.locator(".hub-subnav button").first().focus();
			await page.setViewportSize({ width: 1000, height });
			await sleep(200);
			ok("a window that gets too narrow moves focus into the panel", await page.evaluate(() => Boolean(document.activeElement?.closest(".ask-drawer"))), await active());
			await page.setViewportSize({ width, height });
			await drawer.getByRole("button", { name: "Close Ask and end this conversation" }).click();
		}

		// Reduced motion.
		await page.emulateMedia({ reducedMotion: "reduce" });
		await enter(launcher);
		await enter(drawer.getByRole("button", { name: STATUS }));
		await drawer.getByText("Media pool").waitFor();
		ok("reduced motion shows the answer without streaming", (await drawer.locator('article[aria-busy="true"]').count()) === 0);
		await drawer.getByRole("button", { name: "Close Ask and end this conversation" }).click();

		// The Hub AI page of the sample shows the same example, not only a sign-in prompt.
		// It does so too when an empty conversation was opened and collapsed before.
		await enter(launcher);
		await drawer.getByRole("button", { name: STATUS }).waitFor();
		await page.keyboard.press("Escape");
		// Over the page it steps back over its own entry in the history first.
		await sleep(300);
		await page.evaluate(() => { window.location.hash = "ai"; });
		await page.getByRole("heading", { level: 1, name: "Hub AI" }).waitFor();
		await sleep(300);
		ok("an empty conversation carried to the page shows the whole example", await page.getByText("2 changes wait for you").isVisible());
		await page.getByRole("button", { name: "Close Ask and end this conversation" }).click();
		await page.getByRole("button", { name: STATUS }).waitFor();
		const example = page.locator("main, body").first();
		ok("the page opens with a whole example: sources, answers and a plan that waits",
			(await example.getByText("Media pool").isVisible()) && (await example.getByText("Your answers").isVisible()) && (await example.getByText("2 changes wait for you").isVisible()));
		ok("the example opens at its start", (await page.evaluate(() => scrollY)) === 0, String(await page.evaluate(() => scrollY)));
		ok("no sideways scroll on the example page", (await sideways()) <= 0, String(await sideways()));
		ok("the sample Hub AI page shows the example and the way to sign in",
			(await page.getByRole("button", { name: "Sign in to your hub" }).count()) === 1 && (await page.locator(".ask-drawer").count()) === 0);
		if (width === 402 || width === 1440)
			await page.screenshot({ path: path.join(root, ".output", `t352-${tag}-page.png`) });

		ok("the sample sent no write and reached no model or action", writes.length === before, writes.slice(before).join(" | "));
		ok("no page errors or outside requests", errors.length === 0 && external.length === 0, [...errors, ...external].join(" | ").slice(0, 600));
	} catch (error) {
		ok("flow", false, String(error).split("\n").slice(0, 4).join(" | "));
		await page.screenshot({ path: path.join(root, ".output", `t352-${tag}-failed.png`) }).catch(() => {});
	} finally {
		await context.close();
	}
}

/** A signed-in administrator with no AI provider: the workspace around the real Hub AI. */
async function runAdmin(browser, width) {
	const tag = `admin-${width}`;
	const height = width < 768 ? 800 : 900;
	const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" });
	const external = [];
	const chats = [];
	const errors = [];
	await context.route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			external.push(url.href);
			return route.abort();
		}
		if (url.pathname === "/api/ai/chat") chats.push(url.pathname);
		return route.continue();
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => errors.push(String(error)));
	const ok = (name, pass, detail) => record(`${tag} ${name}`, pass, detail);
	const active = () =>
		page.evaluate(() => {
			const a = document.activeElement;
			return a ? `${a.tagName}:${a.getAttribute("aria-label") ?? a.className ?? ""}` : "none";
		});
	const launcher = page.locator(".ask-launcher-open");
	const drawer = page.locator(".ask-drawer");
	const enter = async (locator) => {
		await locator.focus();
		await page.keyboard.press("Enter");
	};
	try {
		await page.goto(`${base}/`);
		const signedIn = await page.evaluate(async ({ email, password }) => {
			const response = await fetch("/api/auth/sign-in/email", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email, password }),
			});
			return response.status;
		}, owner);
		assert.equal(signedIn, 200, "synthetic sign-in failed");
		await page.goto(`${base}/#overview`);
		await page.reload();
		// A new hub opens on network setup, which has no Ask button; skip it to reach the pages that do.
		const skip = page.getByRole("button", { name: "Skip for now" });
		await page.locator("main.hub-main").waitFor();
		await sleep(1500);
		if (await skip.isVisible()) {
			ok("network setup shows no Ask button", (await launcher.count()) === 0);
			await skip.click();
		}
		await launcher.waitFor();
		ok("no wide Ask bar is left on the page", (await page.locator("form.ask-bar").count()) === 0);
		ok("Ask button is named", (await named(page)));

		await enter(launcher);
		await drawer.waitFor();
		ok("opens with focus on its heading", (await active()).startsWith("H2"), await active());
		ok("the heading names the page", (await drawer.locator("h2").innerText()) === "Ask about Overview");
		const place = await drawer.boundingBox();
		ok("workspace placement",
			width < 768
				? place.x === 0 && place.width === width && place.height === height
				: place.width === 440 && Math.round(place.x + place.width) === width,
			JSON.stringify(place));
		// The real Hub AI loads inside it, with the page context it would send.
		const summary = drawer.locator("summary", { hasText: "Looking at: Overview" });
		await summary.waitFor();
		await enter(summary);
		ok("the attached context can be opened and read",
			(await drawer.getByText("Nothing selected").isVisible()) &&
				(await drawer.getByText("It reads them on the hub; nothing else on this screen is sent.").isVisible()));
		await enter(drawer.getByRole("button", { name: "Clear page context" }));
		ok("cleared context says so and keeps focus on the same control",
			(await drawer.getByText("No page attached").isVisible()) && (await active()).includes("Attach this page"), await active());
		ok("the heading stops naming the page", (await drawer.locator("h2").innerText()) === "Ask Hub AI");
		await page.keyboard.press("Enter");
		await summary.waitFor();
		ok("the page can be attached again", (await drawer.locator("h2").innerText()) === "Ask about Overview");
		if (width === 402 || width === 1440)
			await page.screenshot({ path: path.join(root, ".output", `t352-${tag}.png`) });

		const shell = await drawer.evaluate((el) =>
			[...el.querySelectorAll(":scope > header button, .assistant-context-bar button, .assistant-context-bar summary")]
				.filter((node) => node.checkVisibility())
				.map((node) => [node.textContent.slice(0, 24), Math.round(node.getBoundingClientRect().height)])
				.filter(([, h]) => h < 44));
		ok("the workspace's own controls are 44 px or taller", shell.length === 0, JSON.stringify(shell));
		const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
		ok("no sideways scroll while open", over <= 0, String(over));

		// Another page, the Hub AI page and back: one conversation throughout.
		await page.evaluate(() => { window.location.hash = "network"; });
		await page.waitForFunction(() => document.querySelector(".ask-drawer h2")?.textContent === "Ask about Network");
		ok("another page renames the context it would send", (await drawer.locator("summary", { hasText: "Looking at: Network" }).count()) === 1);
		await sleep(300);
		if (!(await drawer.isVisible())) await enter(launcher);
		await page.keyboard.press("Escape");
		ok("Escape collapses and returns focus to the Ask button",
			!(await drawer.isVisible()) && (await active()).includes("back to the open conversation"), await active());
		// Without the network the conversation stays in reach.
		await context.setOffline(true);
		await page.locator('[data-offline-banner="true"]').waitFor();
		ok("offline, the Ask button still leads back to the open conversation", await launcher.isEnabled());
		await context.setOffline(false);
		await page.locator('[data-offline-banner="true"]').waitFor({ state: "detached" });
		await enter(launcher);
		ok("restoring moves focus to the heading", (await drawer.isVisible()) && (await active()).startsWith("H2"), await active());
		await drawer.getByRole("button", { name: "Close Ask and end this conversation" }).click();
		await drawer.waitFor({ state: "detached" });
		ok("Close returns focus to the Ask button", (await active()).includes("Ask Ancharr"), await active());
		await enter(launcher);
		await drawer.waitFor();
		await context.setOffline(true);
		await page.locator('[data-offline-banner="true"]').waitFor();
		await drawer.getByRole("button", { name: "Close Ask and end this conversation" }).click();
		await drawer.waitFor({ state: "detached" });
		ok("closing it offline leaves focus on the page", (await active()).startsWith("MAIN"), await active());
		await context.setOffline(false);

		ok("no question was sent to a model", chats.length === 0, chats.join(" "));
		ok("no page errors or outside requests", errors.length === 0 && external.length === 0, [...errors, ...external].join(" | ").slice(0, 600));
	} catch (error) {
		ok("flow", false, String(error).split("\n").slice(0, 4).join(" | "));
		await page.screenshot({ path: path.join(root, ".output", `t352-${tag}-failed.png`) }).catch(() => {});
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
	for (const engine of (process.env.T352_ENGINES ?? "chromium,webkit").split(",")) {
		browser = await playwright[engine].launch({ headless: true });
		for (const width of (process.env.T352_WIDTHS ?? "320,402,768,1440").split(","))
			await run(browser, engine, Number(width));
		await browser.close();
		browser = undefined;
	}
	if (!process.env.T352_SKIP_ADMIN) {
		const setup = await fetch(`${base}/api/setup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: base },
			body: JSON.stringify({ ...owner, setupCode }),
		});
		assert.equal(setup.status, 201, `synthetic account setup failed (${setup.status})`);
		browser = await playwright.chromium.launch({ headless: true });
		for (const width of [402, 1440]) await runAdmin(browser, width);
		await browser.close();
		browser = undefined;
	}
} finally {
	if (browser) await browser.close();
	server.kill("SIGTERM");
	writeFileSync(
		path.join(root, ".output", "t352-browser-report.json"),
		JSON.stringify({ failures, rows }, null, 2),
	);
	rmSync(temporary, { recursive: true, force: true });
}
if (failures > 0) throw new Error(`${failures} of ${rows.length} Ask workspace browser checks failed`);
console.log(`Verified the Ask workspace, sample and signed in: ${rows.length} checks`);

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
const owner = {
	name: "Synthetic T352 Owner",
	email: "t352@synthetic.example",
	password: `Synthetic-${randomBytes(12).toString("base64url")}-1a!`,
};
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

/** The sample's Hub AI page with a long conversation: the question box stays in reach, and wide screens are used. */
async function runPage(browser, engine, width) {
	const tag = `page-${engine}-${width}`;
	const phone = width < 768;
	const height = phone ? (width === 320 ? 568 : 874) : 900;
	const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" });
	const writes = [];
	const errors = [];
	await context.route("**/*", (route) => {
		const request = route.request();
		const url = new URL(request.url());
		const outside = url.origin !== base && !["data:", "blob:"].includes(url.protocol);
		if (outside || request.method() !== "GET" || /^\/api\/(ai|actions)/.test(url.pathname))
			writes.push(`${request.method()} ${url.href}`);
		return outside ? route.abort() : route.continue();
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => errors.push(String(error)));
	const ok = (name, pass, detail) => record(`${tag} ${name}`, pass, detail);
	const settle = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	const question = page.getByLabel("Your question");
	/** Empty when the box and its button are on screen, above the tab bar, and take a tap. */
	const covered = () =>
		page.evaluate(() => {
			const field = document.querySelector('[aria-label="Your question"]');
			const tabs = document.querySelector(".hub-tabs").getBoundingClientRect();
			const floor = tabs.height ? tabs.top : innerHeight;
			return [field, field.form.querySelector("button")]
				.filter((node) => {
					const box = node.getBoundingClientRect();
					const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
					return box.top < 0 || box.bottom > floor || !node.contains(hit);
				})
				.map((node) => `${node.tagName} at ${Math.round(node.getBoundingClientRect().top)}, floor ${Math.round(floor)}`)
				.join(" | ");
		});
	const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
	try {
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.goto(`${base}/`);
		await page.getByRole("button", { name: "Explore sample dashboard" }).click();
		await page.locator(".ask-launcher-open").waitFor();
		const before = writes.length;
		await page.evaluate(() => { window.location.hash = "ai"; });
		// The page opens with a whole example conversation; one more answer makes it long.
		const turns = page.locator('[role="log"] [data-turn]');
		await turns.first().waitFor();
		const opening = await turns.count();
		await page.getByRole("button", { name: STATUS }).click();
		await turns.nth(opening + 1).waitFor();
		await settle();
		ok("the question box is in reach when the page opens", !(await covered()), await covered());

		// Ask by keyboard alone; the box keeps focus for the next question.
		await question.focus();
		for (const text of ["What is my IP?", STATUS, "And the backups?"]) {
			await page.keyboard.type(text);
			await page.keyboard.press("Enter");
			await settle();
		}
		ok("Enter asks, empties the box and keeps focus in it",
			(await turns.count()) === opening + 8 && (await question.inputValue()) === "" && (await question.evaluate((node) => node === document.activeElement)),
			`${await turns.count()} turns`);
		const [answer, box] = [await turns.last().boundingBox(), await question.boundingBox()];
		ok("the newest answer is shown above the box", answer.y >= 0 && answer.y + answer.height <= box.y, `${answer.y + answer.height} vs ${box.y}`);
		for (const part of [0, 0.5, 1]) {
			await page.evaluate((at) => scrollTo(0, (document.documentElement.scrollHeight - innerHeight) * at), part);
			await settle();
			ok(`the question box is in reach at ${part * 100}% of a long conversation`, !(await covered()), await covered());
		}
		ok("no sideways scroll", (await sideways()) <= 0, String(await sideways()));

		// Tab to the button and send with it, then walk back through the conversation.
		await question.focus();
		await page.keyboard.type("One more");
		const tab = engine === "webkit" ? "Alt+Tab" : "Tab";
		await page.keyboard.press(tab);
		ok("Tab goes from the box to Ask", (await page.evaluate(() => document.activeElement.textContent)) === "Ask");
		await page.keyboard.press("Enter");
		await settle();
		ok("Ask sends by keyboard", (await turns.count()) === opening + 10, String(await turns.count()));
		const hidden = [];
		let stops = 0;
		for (; stops < 40; stops++) {
			await page.keyboard.press(`Shift+${tab}`);
			await settle();
			const seen = await page.evaluate(() => {
				const node = document.activeElement;
				if (!node.closest(".hub-body")) return "left";
				const box = node.getBoundingClientRect();
				const at = (y) => (node.closest("label") ?? node).contains(document.elementFromPoint(box.x + box.width / 2, y));
				return at(box.top + 2) && at(box.bottom - 2) ? "" : `${node.tagName} ${node.textContent.slice(0, 24)}`;
			});
			if (seen === "left") break;
			if (seen) hidden.push(seen);
		}
		ok("no control that Tab reaches is covered", stops > 8 && stops < 40 && hidden.length === 0, `${stops} stops ${hidden.join(" | ")}`);

		// A click into a text field that is cut off at the top must not move the page under the pointer.
		await page.evaluate(() => {
			const label = document.createElement("label");
			label.id = "t359-cut";
			label.style.display = "block";
			label.innerHTML = '<p style="height:60px">Cut off</p><textarea style="height:80px;width:100%"></textarea>';
			document.querySelector('[role="log"]').parentElement.before(label);
			const end = document.createElement("div");
			end.id = "t359-room";
			end.style.height = "2000px";
			label.after(end);
			scrollBy({ top: label.getBoundingClientRect().top + 30, behavior: "instant" });
		});
		await settle();
		const spot = await page.locator("#t359-cut textarea").boundingBox();
		const still = await page.evaluate(() => scrollY);
		await page.mouse.click(spot.x + 20, spot.y + 40);
		await settle();
		ok("a click into a cut-off text field does not move the page",
			(await page.evaluate(() => document.activeElement.tagName)) === "TEXTAREA" && (await page.evaluate(() => scrollY)) === still,
			`${still} to ${await page.evaluate(() => scrollY)}`);
		await page.evaluate(() => { document.querySelector("#t359-cut").remove(); document.querySelector("#t359-room").remove(); });

		if (phone) {
			// A phone's keyboard shrinks only the visible part of the page. No engine here can open one.
			const keyboard = (open) =>
				page.evaluate((taken) => {
					if (taken) Object.defineProperty(visualViewport, "height", { configurable: true, value: innerHeight - taken });
					else delete visualViewport.height;
					visualViewport.dispatchEvent(new Event("resize"));
				}, open ? 260 : 0);
			await page.evaluate(() => scrollTo(0, 200));
			await keyboard(true);
			await settle();
			const above = await question.boundingBox();
			ok("the phone's keyboard does not cover the box", above.y >= 0 && above.y + above.height <= height - 260, JSON.stringify(above));
			await question.focus();
			await page.keyboard.type("With the keyboard open");
			await page.keyboard.press("Enter");
			await settle();
			const [last, field] = [await turns.last().boundingBox(), await question.boundingBox()];
			ok("an answer that comes with the keyboard open is shown above the box", last.y >= 0 && last.y + last.height <= field.y, `${JSON.stringify(last)} vs ${field.y}`);
			await keyboard(false);
			await settle();
			ok("the box returns above the tab bar", !(await covered()), await covered());
			if (engine === "chromium") {
				const cdp = await context.newCDPSession(page);
				await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, bottom: 34 } });
				await settle();
				ok("the box clears the tab bar and the home indicator", !(await covered()), await covered());
			}
		} else {
			const place = await page.evaluate(() => {
				const main = document.querySelector(".hub-main");
				const style = getComputedStyle(main);
				const edge = main.getBoundingClientRect();
				const box = (node) => node.getBoundingClientRect().toJSON();
				return {
					left: edge.left + Number.parseFloat(style.paddingLeft),
					right: edge.right - Number.parseFloat(style.paddingRight),
					form: box(document.querySelector('[aria-label="Your question"]').form),
					log: box(document.querySelector('[role="log"]')),
					help: box(document.querySelector('[aria-label="Example questions"]')),
					line: Math.max(...[...document.querySelectorAll('[role="log"] article > p[aria-hidden]')].map((node) => node.getBoundingClientRect().width)),
				};
			});
			ok("the workspace fills the page", Math.abs(place.form.left - place.left) <= 1 && Math.abs(place.right - place.form.right) <= 1, JSON.stringify(place));
			ok("lines of text stay readable", place.line <= 680, String(place.line));
			if (width >= 1280)
				ok("the example questions stand beside the conversation, up to the page's edge",
					place.help.left > place.log.right && Math.abs(place.right - place.help.right) <= 1 && place.log.width >= 600, JSON.stringify(place));
		}
		if (engine === "chromium") {
			await page.evaluate(() => scrollTo(0, 0));
			await settle();
			await page.screenshot({ path: path.join(root, ".output", `t359-${width}.png`) });
		}
		ok("the sample sent no write, reached no model and had no page error", writes.length === before && errors.length === 0, [...writes.slice(before), ...errors].join(" | "));
	} catch (error) {
		ok("flow", false, String(error).split("\n").slice(0, 4).join(" | "));
		await page.screenshot({ path: path.join(root, ".output", `t359-${tag}-failed.png`) }).catch(() => {});
	} finally {
		await context.close();
	}
}

/** The sample page's composer stays on screen; it must not cover the form or the approval it asks for. */
async function runCards(browser, engine, width, height) {
	const tag = `cards-${engine}-${width}x${height}`;
	const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" });
	const writes = [];
	await context.route("**/*", (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) return route.abort();
		if (request.method() !== "GET" || /^\/api\/(ai|actions)/.test(url.pathname))
			writes.push(`${request.method()} ${url.pathname}`);
		return route.continue();
	});
	const page = await context.newPage();
	const ok = (name, pass, detail) => record(`${tag} ${name}`, pass, detail);
	const settle = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	const log = page.getByRole("log");
	/** Empty when both ends of each control are on screen and take a tap. */
	const covered = async (...controls) => {
		await settle();
		const hidden = [];
		for (const control of controls)
			hidden.push(await control.evaluate((node) => {
				const shown = node.closest("label") ?? node;
				const box = shown.getBoundingClientRect();
				const at = (y) => shown.contains(document.elementFromPoint(box.x + box.width / 2, y));
				const composer = document.querySelector(".ask-composer").getBoundingClientRect();
				return at(box.top + 2) && at(box.bottom - 2) ? "" : `${shown.textContent || node.tagName} ${Math.round(box.top)}-${Math.round(box.bottom)}, box at ${Math.round(composer.top)}`;
			}));
		return hidden.filter(Boolean).join(" | ");
	};
	const shot = (name) => page.screenshot({ path: path.join(root, ".output", `t352-${tag}-${name}.png`) });
	try {
		await page.goto(`${base}/`);
		await page.getByRole("button", { name: "Explore sample dashboard" }).click();
		await page.locator(".ask-launcher-open").waitFor();
		const before = writes.length;
		await page.evaluate(() => { window.location.hash = "ai"; });
		// The page opens with an example that is already planned; this is a second one.
		// A longer conversation first, so the cards arrive where the page already scrolls.
		await page.getByRole("button", { name: STATUS }).click();
		await log.getByText("Media pool").waitFor();
		await page.getByRole("button", { name: ROUTE }).click();
		const next = log.getByRole("button", { name: "Continue" });
		await next.waitFor();
		let hidden = await covered(next);
		await shot("form");
		ok("the form arrives with Continue clear of the composer", !hidden, hidden);
		const name = log.getByLabel("Name before .home.example");
		// Tab brings every control of the form out from behind the composer.
		await name.focus();
		const reached = [await covered(name)];
		const radios = log.getByRole("radio");
		const tab = engine === "webkit" ? "Alt+Tab" : "Tab";
		await page.keyboard.press(tab);
		for (let at = 0; at < await radios.count(); at++) {
			if (at) await page.keyboard.press("ArrowDown");
			reached.push(await covered(page.locator(":focus")));
		}
		await page.keyboard.press(tab);
		ok("Tab goes on to Continue", await next.evaluate((node) => node === document.activeElement));
		reached.push(await covered(next));
		ok("every form control is clear of the composer when the keyboard reaches it", !reached.some(Boolean), reached.filter(Boolean).join(" | "));
		await name.fill("jellyfin");
		await name.press("Enter");
		await log.getByRole("alert").waitFor();
		hidden = await covered(log.getByRole("alert"), next);
		ok("a refused answer leaves its message and Continue clear of the composer", !hidden, hidden);
		await name.fill("movies");
		await log.getByRole("radio", { name: /Gateway/ }).check();
		await next.click();
		const approve = log.getByRole("button", { name: "Approve movies.home.example in the example" });
		await approve.waitFor();
		hidden = await covered(approve, log.getByRole("button", { name: "Decline movies.home.example" }));
		await shot("plan");
		ok("the plan arrives with Approve and Decline clear of the composer", !hidden, hidden);
		await approve.click();
		await log.getByText("Approved in the example").waitFor();
		ok("the example approval sent no write", writes.length === before, writes.slice(before).join(" "));
	} catch (error) {
		ok("flow", false, String(error).split("\n").slice(0, 4).join(" | "));
		await shot("failed").catch(() => {});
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
		ok(width < 1280 ? "over the page the workspace is a modal dialog" : "beside the page the workspace is not modal",
			(await drawer.getAttribute("aria-modal")) === (width < 1280 ? "true" : null) &&
				(await drawer.getAttribute("role")) === (width < 1280 ? "dialog" : null));
		// The real Hub AI loads inside it, with the page context it would send.
		const summary = drawer.locator("summary", { hasText: "Looking at: Overview" });
		await summary.waitFor();
		// Its rows arrive with what they read; the Tab order is counted once they are there.
		await page.waitForLoadState("networkidle");
		if (width >= 768 && width < 1280) {
			const behind = page.locator(".hub-body").getByRole("button", { name: "Add device", exact: true }).first();
			await behind.waitFor();
			const focusable = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
			const countStops = () => drawer.locator(focusable).evaluateAll((nodes) =>
				nodes.filter((node) => node.checkVisibility()).length);
			// A row can still arrive after the network is quiet; count once the number stands still.
			let stopCount = await countStops();
			for (let same = 0, tries = 0; same < 5 && tries < 50; tries++) {
				await sleep(100);
				const next = await countStops();
				same = next === stopCount ? same + 1 : 0;
				stopCount = next;
			}
			const visited = [];
			for (let stop = 0; stop < stopCount; stop++) {
				await page.keyboard.press("Tab");
				visited.push(await page.evaluate((selector) => {
					const panel = document.querySelector(".ask-drawer");
					const active = document.activeElement;
					const behind = [...document.querySelectorAll(".hub-body button")]
						.find((node) => node.textContent.trim() === "Add device");
					return {
						inside: panel.contains(active),
						behind: active === behind,
						index: [...panel.querySelectorAll(selector)]
							.filter((node) => node.checkVisibility()).indexOf(active),
					};
				}, focusable));
			}
			ok("Tab visits every drawer control without reaching the page behind",
				stopCount > 0 && visited.every((stop) => stop.inside && !stop.behind && stop.index >= 0) &&
					new Set(visited.map((stop) => stop.index)).size === stopCount,
				`${stopCount} controls: ${visited.map((stop) => stop.index).join(", ")}`);
			await page.keyboard.press("Tab");
			const forward = await page.evaluate(() => document.activeElement?.textContent === "Collapse");
			await page.keyboard.press("Shift+Tab");
			const back = await drawer.locator(focusable).evaluateAll((nodes) => {
				const visible = nodes.filter((node) => node.checkVisibility());
				return document.activeElement === visible.at(-1);
			});
			ok("Tab and Shift+Tab wrap without leaving the drawer", forward && back, await active());
		}
		if (width >= 768) {
			const modal = width < 1280;
			const behind = page.locator(".hub-body").getByRole("button", { name: "Add device", exact: true }).first();
			await behind.waitFor();
			// A control that is hidden, removed or disabled while in use must not drop focus on the page.
			const settle = () => page.evaluate(() =>
				new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
			const held = () => page.evaluate(() => {
				const at = document.activeElement;
				return document.querySelector(".ask-drawer").contains(at) && at.checkVisibility() && !at.matches(":disabled");
			});
			const providers = drawer.getByRole("heading", { name: "AI providers", exact: true });
			await enter(drawer.getByRole("button", { name: /^Provider settings/ }));
			await providers.waitFor();
			await settle();
			ok("opening Provider settings by keyboard keeps focus in the drawer", await held(), await active());
			if (modal) {
				const settingsStops = [];
				for (const key of ["Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
					await page.keyboard.press(key);
					settingsStops.push(await held());
				}
				ok("Tab and Shift+Tab stay in the drawer in Provider settings", settingsStops.every(Boolean), settingsStops.join(", "));
				await behind.evaluate((node) => node.focus());
				await settle();
				ok("a control on the page behind cannot keep focus", await held(), await active());
			}
			await page.keyboard.press("Escape");
			ok("Escape still collapses from Provider settings and returns focus to the Ask button",
				!(await drawer.isVisible()) && (await active()).includes("back to the open conversation"), await active());
			await page.keyboard.press("Enter");
			ok("restoring returns to Provider settings with focus on the heading",
				(await providers.isVisible()) && (await active()).startsWith("H2"), await active());
			await enter(drawer.getByRole("button", { name: "Back to Hub AI" }));
			await summary.waitFor();
			await settle();
			ok("leaving Provider settings by keyboard keeps focus in the drawer", await held(), await active());
			const refresh = drawer.getByRole("button", { name: "Refresh activity" });
			await refresh.focus();
			await context.setOffline(true);
			await drawer.locator("button:disabled", { hasText: "Refresh activity" }).waitFor();
			await settle();
			ok("a control disabled while focused keeps focus in the drawer", await held(), await active());
			await context.setOffline(false);
			await drawer.locator("button:enabled", { hasText: "Refresh activity" }).waitFor();

			// The pointer: off the page while the drawer covers it, free to use the page beside it.
			await page.evaluate(() => {
				window.pageClicks = [];
				document.addEventListener("click", ({ target }) => {
					if (!target.closest(".ask-drawer, .ask-cover")) window.pageClicks.push(target.outerHTML.slice(0, 80));
				}, true);
			});
			const railNetwork = page.locator(".hub-rail nav button").nth(1);
			// The first page control the drawer leaves in sight.
			const beside = page.locator(".hub-body button").nth(await page.locator(".hub-body button").evaluateAll((nodes, edge) =>
				nodes.findIndex((node) => node.checkVisibility() && node.getBoundingClientRect().left + 12 < edge), width - 440));
			for (const [name, control] of [["page", beside], ["navigation", railNetwork]]) {
				await control.scrollIntoViewIfNeeded();
				const box = await control.boundingBox();
				const x = box.x + Math.min(box.width / 2, 12);
				const y = box.y + box.height / 2;
				assert.ok(x < width - 440, "the pointer check needs a point beside the drawer");
				const reached = await control.evaluate((node, at) => node.contains(document.elementFromPoint(...at)), [x, y]);
				if (!modal) {
					ok(`a ${name} control beside the drawer stays in reach of the pointer`, reached);
					continue;
				}
				const hash = await page.evaluate(() => location.hash);
				await page.evaluate(() => { window.pageClicks = []; });
				await page.mouse.click(x, y);
				await settle();
				const clicks = await page.evaluate(() => window.pageClicks);
				ok(`a click over a ${name} control behind the drawer only collapses the drawer`,
					!reached && clicks.length === 0 && !(await drawer.isVisible()) &&
						(await page.evaluate(() => location.hash)) === hash && (await active()).includes("back to the open conversation"),
					`${x},${y} ${reached} ${clicks.join(" ")} ${await active()}`);
				await page.keyboard.press("Enter");
				await summary.waitFor();
			}
			if (!modal) {
				// Focus the owner puts on the page stays there, whatever changes in the drawer.
				await refresh.focus();
				await behind.focus();
				await context.setOffline(true);
				await drawer.locator("button:disabled", { hasText: "Refresh activity" }).waitFor();
				await settle();
				ok("focus moved to the page beside the drawer is left there", !(await held()) && (await active()) !== "BODY:", await active());
				await context.setOffline(false);
				await drawer.locator("button:enabled", { hasText: "Refresh activity" }).waitFor();
				await refresh.focus();
				await page.locator(".hub-page-title h1").click();
				await settle();
				await context.setOffline(true);
				await drawer.locator("button:disabled", { hasText: "Refresh activity" }).waitFor();
				await settle();
				ok("a click on the page's own text is not pulled back into the drawer", !(await held()), await active());
				await context.setOffline(false);
				await drawer.locator("button:enabled", { hasText: "Refresh activity" }).waitFor();
			}
		}
		await enter(summary);
		ok("the attached context can be opened and read",
			(await drawer.getByText("Nothing selected").isVisible()) &&
				(await drawer.getByText("Related hub knowledge and the memory administrators share may go with it.", { exact: false }).isVisible()));
		await enter(drawer.getByRole("button", { name: "Clear page context" }));
		ok("cleared context says so and keeps focus on the same control",
			(await drawer.getByText("No page attached").isVisible()) && (await active()).includes("Attach this page"), await active());
		ok("cleared context says shared knowledge and memory may still be sent",
			await drawer.getByText("Related hub knowledge and the memory administrators share may still go with a question.").isVisible());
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
		if (!process.env.T359_ONLY)
			for (const width of (process.env.T352_WIDTHS ?? "320,402,768,1440").split(","))
				await run(browser, engine, Number(width));
		for (const width of [320, 402, 768, 1280, 1440]) await runPage(browser, engine, width);
		for (const [width, height] of [[320, 568], [402, 800], [768, 1024], [1024, 768], [1440, 960]])
			await runCards(browser, engine, width, height);
		await browser.close();
		browser = undefined;
	}
	if (!process.env.T352_SKIP_ADMIN && !process.env.T359_ONLY) {
		const setup = await fetch(`${base}/api/setup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: base },
			body: JSON.stringify(owner),
		});
		assert.equal(setup.status, 201, `synthetic account setup failed (${setup.status})`);
		browser = await playwright.chromium.launch({ headless: true });
		for (const width of (process.env.T352_ADMIN_WIDTHS ?? "402,768,1024,1279,1280,1440").split(","))
			await runAdmin(browser, Number(width));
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

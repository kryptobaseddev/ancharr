#!/usr/bin/env node
/**
 * Browser Back and Forward inside setup, search and notifications (T291), in Chromium and WebKit at
 * phone and desktop size. It starts the built server with throwaway data, answers every write itself
 * and fails when a request leaves that server.
 *
 *   pnpm run build
 *   ANCHARR_PLAYWRIGHT=/path/to/node_modules/playwright-core node scripts/check-browser-back.mjs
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
const playwright = createRequire(import.meta.url)(
	process.env.ANCHARR_PLAYWRIGHT ?? "playwright-core",
);
const port = await new Promise((resolve, reject) => {
	const server = net.createServer().once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address();
		server.close(() => resolve(port));
	});
});
const base = "http://localhost:" + port;
const temporary = mkdtempSync(path.join(os.tmpdir(), "ancharr-back-"));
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
			BETTER_AUTH_URL: base,
			BETTER_AUTH_SECRET: randomBytes(32).toString("base64url"),
			PORT: String(port),
			NITRO_HOST: "127.0.0.1",
			ANCHARR_HIBP_MODE: "disabled",
			ANCHARR_FIRST_RUN: "true",
		},
	},
);
let fail = 0;
const rows = [];
async function open(browser, viewport, storageState) {
	const ctx = await browser.newContext({
		viewport,
		storageState,
		serviceWorkers: "block",
		hasTouch: viewport.width < 500,
	});
	const log = { external: [], api: [], errors: [] };
	await ctx.route("**/*", (r) => {
		const u = new URL(r.request().url());
		if (u.origin !== base && !["data:", "blob:"].includes(u.protocol)) {
			log.external.push(u.href);
			return r.abort();
		}
		if (u.pathname.startsWith("/api/"))
			log.api.push(
				r.request().method() +
					" " +
					u.pathname +
					" " +
					(r.request().postData() ?? "").slice(0, 60),
			);
		return r.continue();
	});
	const page = await ctx.newPage();
	page.on("pageerror", (e) => log.errors.push(String(e)));
	page.on("console", (m) => {
		if (m.type() === "error") log.errors.push(m.text());
	});
	await page.goto(base + "/");
	return { ctx, page, log };
}
/** The signed-in state of an owner whose password is never kept. */
async function enroll(b) {
	const { ctx, page } = await open(b, { width: 402, height: 874 });
	const code = path.join(temporary, ".setup-code");
	const account = {
		...(existsSync(code) && {
			setupCode: readFileSync(code, "utf8").trim(),
		}),
		name: "Test Owner",
		email: "owner@example.test",
		password: randomBytes(18).toString("base64url") + "aA1!",
	};
	const status = await page.evaluate(async (account) => {
		const post = (url, body) =>
			fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		const made = await post("/api/setup", account);
		return [
			made.status,
			(await post("/api/auth/sign-in/email", account)).status,
		];
	}, account);
	assert.deepEqual(status, [201, 200], "could not create the test owner");
	const owner = await ctx.storageState();
	await ctx.close();
	return owner;
}

async function check(b, name, owner) {
	const kb = {
		domain: "lab.example",
		hosts: [
			{ id: "nas", name: "Test NAS", ip: "192.0.2.42", role: "NAS" },
			{ id: "mini", name: "Mini PC", ip: "192.0.2.43", role: "Server" },
		],
		services: [],
	};
	const dns = {
		id: "dns-saved",
		driver: "technitium",
		name: "Private DNS",
		baseUrl: "https://192.0.2.11",
		updatedAt: new Date().toISOString(),
	};
	const jobId = "018f2f50-7cc6-7f20-8f84-2c6c8e5a7b0a",
		hash = "a".repeat(64);
	for (const viewport of [
		{ width: 402, height: 874 },
		{ width: 1440, height: 960 },
	])
		for (const mode of ["sample", "auth"]) {
			const tag =
				name + " " + viewport.width + "x" + viewport.height + " " + mode;
			const { ctx, page, log } = await open(
				b,
				viewport,
				mode === "auth" ? owner : undefined,
			);
			const dialog = page.getByRole("dialog");
			const h = (n) => dialog.getByRole("heading", { name: n });
			const back = async () => {
					await page.evaluate(() => history.back());
					await page.waitForTimeout(350);
				},
				fwd = async () => {
					await page.evaluate(() => history.forward());
					await page.waitForTimeout(350);
				};
			const depth = () =>
				page.evaluate(() => history.state?.hubSurface?.depth ?? 0);
			const closed = async () => {
				await dialog.waitFor({ state: "hidden", timeout: 3000 });
				await page.waitForTimeout(150);
			};
			const focused = () =>
				page.evaluate(() => {
					const e = document.activeElement;
					return e?.getAttribute("aria-label") || e?.textContent?.trim();
				});
			const check = async (name, f) => {
				try {
					await f();
					assert.ok(page.url().startsWith(base));
					rows.push("PASS " + tag + " · " + name);
				} catch (e) {
					fail++;
					rows.push(
						"FAIL " +
							tag +
							" · " +
							name +
							" :: " +
							String(e.message).split("\n").slice(0, 6).join(" | ") +
							" url=" +
							page.url() +
							" depth=" +
							(await depth().catch(() => "?")),
					);
				}
			};
			if (mode === "auth") {
				await ctx.route("**/api/kb*", async (r) => {
					if (r.request().method() !== "GET") return r.abort();
					const x = await r.fetch();
					const j = await x.json();
					const t = j.archive ?? j;
					t.inventory = { ...t.inventory, ...kb };
					return r.fulfill({ response: x, json: j });
				});
				await ctx.route("**/api/providers*", (r) =>
					r.request().method() === "GET"
						? r.fulfill({ json: { ok: true, providers: [dns] } })
						: r.abort(),
				);
				await ctx.route("**/api/actions*", (r) => {
					const d = r.request().postDataJSON() ?? {};
					log.api.push("SYNTH " + JSON.stringify(d).slice(0, 80));
					if (d.routePreview)
						return r.fulfill({
							json: {
								ok: true,
								preview: {
									input: d.routePreview,
									fqdn: "nas.lab.example",
									recordIp: "192.0.2.42",
									upstream: "https://192.0.2.42:5001",
									zone: "lab.example",
									dns: "create",
									proxy: "off",
									canApply: true,
									revision: "b".repeat(64),
								},
							},
						});
					return r.fulfill({
						json: {
							ok: true,
							job: {
								id: jobId,
								planHash: hash,
								status: "pending",
								result: null,
								steps: [],
							},
						},
					});
				});
			}
			/** A new step shows the title of its window, also when the step before was scrolled down. */
			const titleShown = async () => {
				const [frame, title] = [
					await dialog.boundingBox(),
					await dialog.getByRole("heading").first().boundingBox(),
				];
				assert.ok(title.y >= frame.y, "the dialog title is out of view");
			};
			const start = async (hash) => {
				await page.goto("about:blank");
				await page.goto(base + "/" + hash);
				if (mode === "sample")
					await page
						.getByRole("button", { name: "Explore sample dashboard" })
						.click();
				await page.waitForTimeout(900);
			};
			const device = page
				.getByRole("main")
				.getByRole("button", { name: "Add device", exact: true })
				.first();
			await check("Add device: steps back and forward", async () => {
				await start("#devices");
				await device.click();
				await h("Device details").waitFor();
				await page.waitForTimeout(150);
				assert.equal(await depth(), 1);
				await dialog
					.getByLabel("Device name")
					.or(dialog.getByLabel("Name", { exact: true }))
					.first()
					.fill("Proof Box");
				const ip = dialog.locator("input[name=ip],#device-ip").first();
				await ip.fill("192.0.2.77");
				await dialog.locator("button[type=submit]").click();
				await h("Choose a hostname").waitFor();
				await page.waitForTimeout(150);
				assert.equal(await depth(), 2);
				await titleShown();
				const label = dialog.locator("input:visible").first();
				await label.fill("proofbox");
				await dialog.locator("button[type=submit]").click();
				await h("Review setup").waitFor();
				await page.waitForTimeout(150);
				assert.equal(await depth(), 3);
				await back();
				await h("Choose a hostname").waitFor({ timeout: 2000 });
				assert.equal(await label.inputValue(), "proofbox");
				assert.equal(await depth(), 2);
				const n = log.api.length;
				await fwd();
				await h("Choose a hostname").waitFor({ timeout: 2000 });
				assert.equal(await depth(), 2);
				assert.equal(log.api.length, n, "forward sent a request");
				await back();
				await h("Device details").waitFor({ timeout: 2000 });
				assert.equal(await ip.inputValue(), "192.0.2.77");
				await back();
				await closed();
				assert.equal(await depth(), 0);
				assert.equal(await focused(), "Add device");
				await fwd();
				await h("Device details").waitFor({ timeout: 2000 });
				assert.notEqual(await ip.inputValue(), "192.0.2.77");
				assert.equal(await depth(), 1);
				await back();
				await closed();
				assert.equal(await focused(), "Add device");
			});
			await check("Add device: Close at step 2 unwinds", async () => {
				await start("#devices");
				await device.click();
				await h("Device details").waitFor();
				if (mode === "auth") {
					await dialog
						.getByLabel("Device name")
						.or(dialog.getByLabel("Name", { exact: true }))
						.first()
						.fill("Proof Box");
					await dialog
						.locator("input[name=ip],#device-ip")
						.first()
						.fill("192.0.2.77");
				}
				await dialog.locator("button[type=submit]").click();
				await h("Choose a hostname").waitFor();
				await page.waitForTimeout(150);
				await dialog.getByRole("button", { name: "Back", exact: true }).click();
				await h("Device details").waitFor();
				await page.waitForTimeout(300);
				assert.equal(await depth(), 1);
				await dialog.locator("button[type=submit]").click();
				await h("Choose a hostname").waitFor();
				await page.waitForTimeout(150);
				assert.equal(await depth(), 2);
				await dialog
					.getByRole("button", { name: "Close", exact: true })
					.click();
				await closed();
				await page.waitForTimeout(200);
				assert.equal(await depth(), 0);
				assert.equal(await focused(), "Add device");
			});
			// On a phone search and notifications are rows under More; else they are in the rail.
			const phone = viewport.width < 768;
			const tools = phone ? "#more" : "#devices";
			for (const [name, title] of [
				["Search dashboard", "Search dashboard"],
				["Notifications", "Notifications"],
			])
				await check(name + ": back, forward", async () => {
					await start(tools);
					const o = page.getByRole("button", { name }).first();
					await o.click();
					await h(title).first().waitFor();
					await page.waitForTimeout(150);
					assert.equal(await depth(), 1);
					await back();
					await closed();
					assert.equal(
						await focused(),
						await o.evaluate(
							(e) => e.getAttribute("aria-label") || e.textContent.trim(),
						),
					);
					await fwd();
					await h(title).first().waitFor({ timeout: 2000 });
					await back();
					await closed();
					assert.equal(await depth(), 0);
				});
			await check(
				"Search to another page, Back returns without the dialog",
				async () => {
					await start(tools);
					await page
						.getByRole("button", { name: "Search dashboard" })
						.first()
						.click();
					await dialog
						.getByRole("button", { name: /^Media/ })
						.first()
						.click();
					await closed();
					await page.waitForTimeout(400);
					assert.match(page.url(), /#media/);
					await back();
					await page.waitForTimeout(300);
					assert.ok(page.url().endsWith(tools));
					assert.equal(await dialog.count(), 0);
					assert.equal(await depth(), 0);
					await fwd();
				},
			);
			await check("Add app: steps back and forward", async () => {
				await start("#services");
				await page
					.getByRole("main")
					.getByRole("button", { name: "Add app", exact: true })
					.first()
					.click();
				await h("Where does it run?").waitFor();
				await page.waitForTimeout(150);
				assert.equal(await depth(), 1);
				if (mode === "auth") await dialog.getByText("Test NAS").first().click();
				await dialog.locator("button[type=submit]").click();
				await h("Service details").waitFor();
				await page.waitForTimeout(150);
				assert.equal(await depth(), 2);
				const nm = dialog.locator("input:visible").first();
				await nm.fill("Proof App");
				await back();
				await h("Where does it run?").waitFor({ timeout: 2000 });
				await dialog.locator("button[type=submit]").click();
				await h("Service details").waitFor();
				assert.equal(await nm.inputValue(), "Proof App");
				await page.waitForTimeout(150);
				await back();
				await back();
				await closed();
				assert.equal(await depth(), 0);
				assert.equal(await focused(), "Add app");
			});
			if (mode === "auth")
				await check("Route setup: preview, plan, back, forward", async () => {
					await start("#network");
					const o = page
						.getByRole("button", { name: "Add private address", exact: true })
						.first();
					await o.click();
					await h("Configure private route").waitFor();
					await page.waitForTimeout(150);
					assert.equal(await depth(), 1);
					const sel = dialog.locator("select");
					await sel.nth(0).selectOption("host:nas");
					const lab = dialog
						.locator("input[type=text]:visible,input:not([type]):visible")
						.first();
					await lab.fill("nas");
					for (let i = 1; i < (await sel.count()); i++)
						if ((await sel.nth(i).innerHTML()).includes("dns-saved"))
							await sel.nth(i).selectOption("dns-saved");
					await dialog.locator("button[type=submit]").click();
					await h("Review server preview").waitFor();
					await page.waitForTimeout(150);
					assert.equal(await depth(), 2);
					await back();
					await h("Configure private route").waitFor({ timeout: 2000 });
					assert.equal(await lab.inputValue(), "nas");
					assert.equal(await depth(), 1);
					await dialog.locator("button[type=submit]").click();
					await h("Review server preview").waitFor();
					await dialog
						.getByRole("button", { name: "Build change plan" })
						.click();
					await h("Review exact plan").waitFor();
					await page.waitForTimeout(150);
					assert.equal(await depth(), 3);
					await back();
					await h("Configure private route").waitFor({ timeout: 2000 });
					await page.waitForTimeout(250);
					assert.equal(await depth(), 1);
					await back();
					await closed();
					assert.equal(await focused(), "Add private address");
					await fwd();
					await h("Configure private route").waitFor({ timeout: 2000 });
					await back();
					await closed();
				});
			if (mode === "sample")
				await check("Sample setup page wizard", async () => {
					await start("#welcome");
					const o = page
						.getByRole("main")
						.getByRole("button", { name: "Add device", exact: true });
					await o.click();
					const m = page.getByRole("main");
					await m.getByRole("heading", { name: "Device details" }).waitFor();
					await page.waitForTimeout(150);
					assert.equal(await depth(), 1);
					await m.locator("button[type=submit]").click();
					await m.getByRole("heading", { name: "Choose a hostname" }).waitFor();
					await page.waitForTimeout(150);
					assert.equal(await depth(), 2);
					await back();
					await m
						.getByRole("heading", { name: "Device details" })
						.waitFor({ timeout: 2000 });
					await back();
					await o.waitFor({ timeout: 2000 });
					assert.equal(await focused(), "Add device");
					assert.equal(await depth(), 0);
				});
			await check("Close and jump with earlier pages behind", async () => {
				await start("#overview");
				for (const page_ of ["media", "network", "services", "devices"])
					await page
						.evaluate((hash) => {
							location.hash = hash;
						}, page_)
						.then(() => page.waitForTimeout(250));
				const toReview = async () => {
					await device.click();
					await h("Device details").waitFor();
					await dialog
						.getByLabel("Device name")
						.or(dialog.getByLabel("Name", { exact: true }))
						.first()
						.fill("Proof Box");
					await dialog
						.locator("input[name=ip],#device-ip")
						.first()
						.fill("192.0.2.77");
					await dialog.locator("button[type=submit]").click();
					await h("Choose a hostname").waitFor();
					await dialog.locator("button[type=submit]").click();
					await h("Review setup").waitFor();
					await page.waitForTimeout(150);
					assert.equal(await depth(), 3);
				};
				await toReview();
				await dialog
					.getByRole("button", { name: "Close", exact: true })
					.click();
				await closed();
				await page.waitForTimeout(400);
				assert.match(page.url(), /#devices/, "closing left the page");
				assert.equal(await depth(), 0);
				// Another surface opened before the browser stepped back stays open.
				await toReview();
				await page.evaluate(() => {
					document
						.querySelector(
							"[role=dialog] button[aria-label=Close],[role=dialog] button.hub-dialog-close",
						)
						?.click();
					setTimeout(
						() =>
							document
								.querySelector('button[aria-label^="Notifications"]')
								?.click(),
						1,
					);
				});
				await h("Notifications").first().waitFor({ timeout: 3000 });
				await page.waitForTimeout(400);
				assert.equal(await dialog.count(), 1, "the new dialog was closed");
				assert.equal(await depth(), 1);
				assert.match(page.url(), /#devices/);
				await back();
				await closed();
				// Two entries at once, as from the list on the Back button.
				await toReview();
				await page.evaluate(() => history.go(-2));
				await h("Device details").waitFor({ timeout: 2000 });
				await page.waitForTimeout(300);
				assert.equal(await depth(), 1);
				await back();
				await closed();
				await back();
				assert.match(page.url(), /#services/);
			});
			await check("Reload with an open dialog", async () => {
				await start("#devices");
				await device.click();
				await h("Device details").waitFor();
				await page.waitForTimeout(150);
				await page.reload();
				if (mode === "sample")
					await page
						.getByRole("button", { name: "Explore sample dashboard" })
						.click();
				await page.waitForTimeout(1200);
				assert.equal(await dialog.count(), 0);
				assert.equal(await depth(), 0);
				assert.match(page.url(), /#devices/);
			});
			await check("Scrolled page keeps its place", async () => {
				// A new owner's Overview is the welcome screen, which has no search on a phone.
				await start(phone && mode === "auth" ? "#routines" : "#overview");
				await page.evaluate(() => scrollTo(0, 300));
				await page.waitForTimeout(300);
				const y = await page.evaluate(() => scrollY);
				if (phone) assert.ok(y > 0, "the page does not scroll");
				if (phone) await page.keyboard.press("Alt+KeyK");
				else
					await page
						.getByRole("button", { name: "Search dashboard" })
						.first()
						.evaluate((e) => e.click());
				await h("Search dashboard").waitFor();
				await page.waitForTimeout(250);
				const o = await page.evaluate(() => scrollY);
				await back();
				await closed();
				const z = await page.evaluate(() => scrollY);
				assert.deepEqual([o, z], [y, y]);
			});
			assert.deepEqual(
				log.external,
				[],
				tag + ": a request left the test server",
			);
			assert.deepEqual(log.errors, [], tag);
			await ctx.close();
		}
	await b.close();
}

try {
	for (
		let tries = 0;
		!(await fetch(base + "/api/health").catch(() => null))?.ok;
		tries++
	) {
		assert.ok(tries < 100, "the server did not start");
		await sleep(200);
	}
	let owner;
	for (const name of ["chromium", "webkit"]) {
		const b = await playwright[name].launch();
		owner ??= await enroll(b);
		await check(b, name, owner);
	}
} finally {
	server.kill();
	if (server.exitCode === null)
		await new Promise((done) => server.once("exit", done));
	rmSync(temporary, { recursive: true, force: true });
}
console.log(rows.join("\n"));
process.exit(fail ? 1 : 0);

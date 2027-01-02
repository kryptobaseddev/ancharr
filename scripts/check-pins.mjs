#!/usr/bin/env node
// The keypad before a protected scene, and the PIN settings on the Account page, on the production
// build. Every answer of the hub is made up here; what the hub itself refuses is tested in
// src/lib/pins/http.test.ts. Nothing leaves this computer.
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
const temporary = mkdtempSync(path.join(root, ".output", "t369-pins-"));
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
const shots = path.join(root, ".output", "pin-shots");
mkdirSync(shots, { recursive: true });
let failures = 0;
let count = 0;
let browser;
const record = (name, ok, detail = "") => {
	count++;
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` · ${String(detail).replace(/\s+/g, " ")}` : ""}`);
};

const PIN = "482915";
const entityId = "scene:scene.evening";
const at = new Date(Date.now() - 180_000).toISOString();
const job = {
	id: "00000000-0000-4000-8000-000000000001",
	action: "home_turn_on_scene",
	actor: "ui",
	status: "pending",
	planHash: "a".repeat(64),
	expiresAt: new Date(Date.now() + 600_000).toISOString(),
	canReject: false,
	input: { providerId: "home", sceneId: "scene.evening" },
	result: null,
	steps: [],
};

/** A made-up hub that remembers PINs, the rule of one scene and what was approved. */
function hub() {
	const state = { secure: false, owner: "none", tries: 3, approved: [], sent: [], locked: 0 };
	const scene = () => ({
		providerId: "home",
		sceneId: "scene.evening",
		name: "Example evening",
		changes: "light.lamp",
		kinds: "",
		known: true,
		reachable: true,
		pin: state.secure,
	});
	const session = {
		session: { id: "s", token: "sample", userId: "u", expiresAt: "2040-01-01T00:00:00.000Z", createdAt: at, updatedAt: at },
		user: { id: "u", name: "Test Person", email: "person@example.test", emailVerified: true, role: "admin", createdAt: at, updatedAt: at },
		access: { canManageUsers: true },
	};
	const answer = (method, url, body) => {
		const key = `${method} ${url.pathname}`;
		if (key === "GET /api/auth/get-session") return [200, session];
		if (key === "GET /api/setup") return [200, { needsSetup: false }];
		if (key === "GET /api/kb")
			return [200, { version: 1, inventory: { hosts: [] }, facts: [] }];
		if (key === "GET /api/providers")
			return [200, {
				providers: [{
					id: "home", driver: "home-assistant", name: "Example home", baseUrl: "https://192.0.2.10",
					updatedAt: at, homeStates: true, homeRooms: true,
					reading: { ok: true, checkedAt: at, detail: "", items: [
						{ id: "home-assistant:entity:scene.evening", name: "Example evening", kind: "scene", status: "Scene", labels: { domain: "scene" } },
					] },
				}],
				canSave: true,
			}];
		if (key === "GET /api/actions") return [200, { actions: [], jobs: [], tailscaleTagging: { available: false } }];
		if (key === "POST /api/actions") {
			if (body.action === "home_list_scenes")
				return [200, { result: {
					connections: [{ providerId: "home", providerName: "Example home", controlsEnabled: true, checkedAt: at }],
					scenes: [scene()],
				} }];
			if (body.action === "home_turn_on_scene") return [200, { job }];
			if (body.approve) {
				state.approved.push(body);
				return [200, { job: { ...job, status: "succeeded", result: { name: "Example evening", applied: "accepted", observed: "turned on", turnedOnAt: at }, steps: [{ name: "apply", status: "accepted" }] } }];
			}
		}
		if (key === "GET /api/pins")
			return [200, url.searchParams.has("entity")
				? { people: state.owner === "on" ? [{ id: "u", name: "Test Person", length: 6, lockedUntil: state.locked }] : [] }
				: { available: true, owner: true, fresh: true, own: state.owner, people: [
					{ id: "u", name: "Test Person", state: state.owner, lockedUntil: 0 },
					{ id: "v", name: "Example person with a rather long name", state: "guessed", lockedUntil: 0 },
				] }];
		if (key === "POST /api/pins") {
			state.sent.push(body);
			if (body.set) state.owner = "on";
			if (body.protect) state.secure = body.protect.secure;
			if (body.check) {
				if (body.check.pin === PIN) return [200, { grant: "g".repeat(43) }];
				state.tries--;
				return [403, { remaining: state.tries, lockedUntil: 0 }];
			}
			return [200, { ok: true }];
		}
		return [404, { error: "Not in this sample" }];
	};
	return { state, answer };
}

async function run(browser, engine, width, scheme) {
	const tag = `${engine}-${width}-${scheme}`;
	const ok = (name, pass, detail) => record(`${tag} ${name}`, pass, detail);
	const context = await browser.newContext({
		viewport: { width, height: width < 768 ? 740 : 900 },
		hasTouch: width < 1024,
		colorScheme: scheme,
		serviceWorkers: "block",
	});
	const { state, answer } = hub();
	const errors = [];
	await context.route("**/*", (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			errors.push(`outside request ${url.href}`);
			return route.abort();
		}
		if (!url.pathname.startsWith("/api/")) return route.continue();
		const [status, json] = answer(request.method(), url, request.postData() ? request.postDataJSON() : undefined);
		return route.fulfill({ status, json });
	});
	const page = await context.newPage();
	page.setDefaultTimeout(10_000);
	page.on("pageerror", (error) => errors.push(String(error)));
	const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
	const shot = (name) => page.screenshot({ path: path.join(shots, `${tag}-${name}.png`) });
	try {
		await page.goto(`${base}/#settings`);
		const settings = page.getByRole("region", { name: "Home PINs" });
		await settings.waitFor();
		const rule = settings.getByRole("switch", { name: "Example evening" });
		ok("no scene can ask for a PIN while nobody has one", await rule.isDisabled());
		ok("says when a PIN was switched off by wrong tries",
			await settings.getByText("PIN switched off after too many wrong tries").isVisible());

		// Setting a PIN, with each mistake said.
		await settings.getByRole("button", { name: "Set PIN for Test Person" }).click();
		const form = settings.getByRole("form", { name: "New PIN for Test Person" });
		const first = form.getByLabel("New PIN", { exact: true });
		const second = form.getByLabel("New PIN again");
		ok("the form opens with focus in it", await first.evaluate((node) => node === document.activeElement));
		await first.fill("12345");
		await second.fill("12345");
		await form.getByRole("button", { name: "Save PIN" }).click();
		ok("the wrong field is marked and has the focus",
			(await first.getAttribute("aria-invalid")) === "true" && (await first.evaluate((node) => node === document.activeElement)));
		ok("five digits are refused here", (await form.getByRole("alert").innerText()).includes("4, 6 or 8 digits") && state.sent.length === 0);
		await first.fill(PIN);
		await second.fill("482916");
		await form.getByRole("button", { name: "Save PIN" }).click();
		ok("two different entries are refused here", (await form.getByRole("alert").innerText()).includes("differ") && state.sent.length === 0);
		await shot("form");
		await second.fill(PIN);
		await form.getByRole("button", { name: "Save PIN" }).click();
		await settings.getByText("The PIN of Test Person was saved.").waitFor();
		ok("the PIN goes to the hub once", JSON.stringify(state.sent) === JSON.stringify([{ set: { userId: "u", pin: PIN } }]), JSON.stringify(state.sent));
		ok("the focus stays in the section after saving",
			await settings.evaluate((node) => node.contains(document.activeElement)));
		ok("the page keeps no PIN", !(await page.content()).includes(PIN));
		await rule.click();
		await settings.getByText("Example evening now asks for a PIN.").waitFor();
		ok("the rule names the scene", state.sent.at(-1)?.protect?.entityId === entityId && state.sent.at(-1).protect.secure === true);
		ok("settings fit the page", (await sideways()) <= 0, await sideways());
		await settings.scrollIntoViewIfNeeded();
		await shot("settings");

		// The scene: keypad, closing it, a wrong PIN, the right one.
		await page.evaluate(() => { window.location.hash = "smart"; });
		const turnOn = page.getByRole("button", { name: "Turn on Example evening" });
		await turnOn.waitFor();
		ok("the list says that it asks for a PIN", await page.getByText("Asks for a PIN", { exact: false }).first().isVisible());
		await turnOn.click();
		const confirm = page.getByRole("button", { name: "Turn on scene" });
		await confirm.click();
		const pad = page.getByRole("dialog", { name: "Turn on Example evening" });
		await pad.waitFor();
		const box = await pad.boundingBox();
		const view = page.viewportSize();
		ok("the keypad fits the screen",
			box.x >= 0 && box.y >= 0 && box.x + box.width <= view.width && box.y + box.height <= view.height, JSON.stringify(box));
		const small = await pad.locator(".pin-grid button").evaluateAll((nodes) =>
			nodes.map((node) => node.getBoundingClientRect()).filter((b) => b.width < 44 || b.height < 44).length);
		ok("its keys are 44 px or larger", small === 0, small);
		await sleep(500);
		await shot("keypad");
		await page.keyboard.press("Escape");
		await pad.waitFor({ state: "detached" });
		ok("closing the keypad sends nothing and keeps the plan", state.approved.length === 0 && (await confirm.isVisible()));
		ok("the focus is back on the page",
			await confirm.evaluate((node) => node === document.activeElement),
			await page.evaluate(() => document.activeElement?.tagName));

		await confirm.click();
		await pad.waitFor();
		await page.keyboard.type("111111");
		await page.keyboard.press("Enter");
		await pad.getByText("2 tries left", { exact: false }).waitFor();
		ok("a wrong PIN sends no approval", state.approved.length === 0);
		for (const digit of PIN) await pad.getByRole("button", { name: digit, exact: true }).click();
		await pad.getByRole("button", { name: "Check PIN" }).click();
		await page.getByRole("heading", { name: "Scene turned on" }).waitFor();
		const [approval] = state.approved;
		const check = state.sent.at(-1).check;
		ok("one approval goes out with the answer of that check",
			state.approved.length === 1 && approval.pin.grant === "g".repeat(43) && approval.pin.requestId === check.requestId &&
			check.job === job.id && check.planHash === job.planHash && check.entityId === entityId);
		ok("the approval holds no PIN", !JSON.stringify(approval).includes(PIN));
		ok("the page fits afterwards", (await sideways()) <= 0);
		ok("no page errors and no outside requests", errors.length === 0, errors.join(" | "));
	} catch (error) {
		ok("runs to the end", false, error);
		await shot("failed").catch(() => undefined);
	} finally {
		await context.close();
	}
}

try {
	for (let attempt = 0; ; attempt++) {
		if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
		if (attempt > 100) throw new Error("The server did not start");
		await sleep(200);
	}
	for (const engine of ["chromium", "webkit"]) {
		browser = await playwright[engine].launch();
		for (const [width, scheme] of [[320, "dark"], [390, "light"], [1440, "dark"]])
			await run(browser, engine, width, scheme);
		await browser.close();
	}
} finally {
	await browser?.close().catch(() => undefined);
	server.kill();
	rmSync(temporary, { recursive: true, force: true });
}
console.log(`${count - failures} of ${count} passed`);
process.exit(failures ? 1 : 0);

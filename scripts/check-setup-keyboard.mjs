#!/usr/bin/env node
/**
 * Live setup with the keyboard only, 320 px wide (T175). It starts the built server with throwaway
 * data and answers every setup request itself, so nothing is scanned. It checks where focus is after
 * each step and that nothing is wider than the screen. It does not replace a screen reader.
 *
 *   pnpm run build
 *   ANCHARR_PLAYWRIGHT=/path/to/node_modules/playwright-core node scripts/check-setup-keyboard.mjs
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
const temporary = mkdtempSync(path.join(os.tmpdir(), "ancharr-setup-keys-"));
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
const WIDTH = 320;
const RANGE = "192.0.2.0/24";
const REFUSED_KEY = "Radarr refused this key.";

/** Signs in a synthetic owner whose password is never kept. */
async function enroll(page) {
	const code = path.join(temporary, ".setup-code");
	const account = {
		...(existsSync(code) && { setupCode: readFileSync(code, "utf8").trim() }),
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
}

/** The hub's side of setup, as far as this path needs it. */
function fakeSetup() {
	const at = "2030-01-01T00:00:00.000Z";
	const change = (id, name) => ({
		id,
		kind: "host",
		target: "host-" + id,
		jobId: null,
		after: { name },
		status: "applied",
	});
	const candidate = (id, ip, port, rest) => ({
		id,
		kind: "candidate",
		ip,
		port,
		driver: null,
		label: null,
		confidence: 0.1,
		status: "open",
		detail: {},
		...rest,
	});
	let view = null;
	let starts = 0;
	const begin = (command) => ({
		run: {
			id: "11111111-1111-4111-8111-111111111111",
			status: "running",
			phase: "sweep",
			pauseReason: null,
			pace: command.pace,
			scope: { ranges: command.ranges },
			budget: { maxSteps: 400, maxTokens: 400000, maxDurationMs: 3600000 },
			usage: { steps: 1, tokens: 0, activeMs: 1000 },
			model: false,
			createdAt: at,
			updatedAt: at,
			finishedAt: null,
			error: null,
		},
		work: [
			candidate("w1", "192.0.2.20", 7878, {
				driver: "radarr",
				label: "Radarr",
				confidence: 0.95,
				status: "waiting",
				detail: { service: "radarr", baseUrl: "http://192.0.2.20:7878" },
			}),
			candidate("w2", "192.0.2.30", 80),
		],
		questions: [
			{
				id: "22222222-2222-4222-8222-222222222222",
				batch: 1,
				kind: "credential",
				prompt: "Radarr needs a key.",
				choices: [{ id: "skip", label: "Skip this service" }],
				allowText: false,
				workId: "w1",
				status: "open",
				answer: null,
				reported: null,
				credential: {
					driver: "radarr",
					origin: "http://192.0.2.20:7878",
					tlsKeySha256: null,
					previousOrigin: null,
				},
			},
		],
		changes: [change("c1", "Test NAS"), change("c2", "Test printer")],
		events: [],
		plans: [],
		planHash: null,
		progress: { hostsDone: 20, hostsTotal: 254 },
	});
	const refuse = (error, problem) => [
		400,
		{ error, ...(problem && { problem }) },
	];
	const run = (status, pauseReason = null) => {
		view = { ...view, run: { ...view.run, status, pauseReason } };
		return [200, { view }];
	};
	return {
		read: () => ({ view, suggestedRange: RANGE, excludedRanges: [], runs: [] }),
		post(command) {
			switch (command.op) {
				case "start":
					starts++;
					if (starts === 1) return refuse("Setup is busy. Try again.");
					if (!command.confirmWide) return refuse("Confirm the scan", "wide");
					view = begin(command);
					return [201, { view }];
				case "pause":
					return run("paused", "owner");
				case "resume":
					return run("running");
				case "credential":
					return refuse(REFUSED_KEY);
				case "cancel":
					// As if an undo of the first change had stopped halfway before.
					view.events = [
						{
							seq: 1,
							at,
							type: "undo",
							phase: "report",
							text: "The undo of one change stopped halfway.",
							data: { undoInterrupted: true, changeId: "c1" },
						},
					];
					return run("cancelled");
				case "undo": {
					const open = view.changes.filter(
						({ id, status }) =>
							status === "applied" &&
							(!command.changeId || id === command.changeId),
					);
					view.changes = view.changes.map((item) =>
						open.includes(item) ? { ...item, status: "undone" } : item,
					);
					run(command.changeId ? view.run.status : "undone");
					return [
						200,
						{ view, report: { undone: open.length, conflicts: 0, manual: 0 } },
					];
				}
				default:
					throw new Error("Unexpected command " + command.op);
			}
		},
	};
}

async function check(browser, name) {
	const ctx = await browser.newContext({
		viewport: { width: WIDTH, height: 640 },
		serviceWorkers: "block",
		reducedMotion: "reduce",
	});
	const setup = fakeSetup();
	const external = [];
	const errors = [];
	await ctx.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== base && !["data:", "blob:"].includes(url.protocol)) {
			external.push(url.href);
			return route.abort();
		}
		if (url.pathname !== "/api/ai/settings" || !url.searchParams.has("agent"))
			return route.continue();
		if (request.method() === "GET")
			return route.fulfill({ json: setup.read() });
		// Slow enough for the screen to be busy, which is when focus used to be dropped.
		await sleep(150);
		const [status, json] = setup.post(request.postDataJSON());
		return route.fulfill({ status, json });
	});
	const page = await ctx.newPage();
	page.on("pageerror", (error) => errors.push(String(error)));
	await page.goto(base + "/");
	await enroll(page);
	await page.goto(base + "/#welcome");
	await page.reload();

	// Safari reaches buttons with Option+Tab unless its settings say otherwise.
	const tab = name === "webkit" ? "Alt+Tab" : "Tab";
	const focused = () =>
		page.evaluate(() => {
			const e = document.activeElement;
			if (!e || e === document.body) return "nothing";
			const text =
				e.getAttribute("aria-label") ??
				e.labels?.[0]?.textContent ??
				e.textContent;
			return text.trim();
		});
	const hasFocus = async (want, step) => {
		let now;
		for (let tries = 0; tries < 40; tries++) {
			now = await focused();
			if (now === want) break;
			await sleep(50);
		}
		assert.equal(now, want, step + ": focus");
		// Nothing may take it away again.
		await sleep(300);
		assert.equal(await focused(), want, step + ": focus did not stay");
	};
	const fits = async (step) => {
		const wide = await page.evaluate((width) => {
			const out = [];
			if (document.documentElement.scrollWidth > width)
				out.push("page " + document.documentElement.scrollWidth);
			for (const e of document.querySelectorAll(".setup-guide *")) {
				const box = e.getBoundingClientRect();
				if (box.width > 1 && (box.right > width + 0.5 || box.left < -0.5))
					out.push(e.tagName + " " + e.textContent.trim().slice(0, 40));
			}
			return out.slice(0, 5);
		}, WIDTH);
		assert.deepEqual(wide, [], step + ": wider than the screen");
	};
	const tabTo = async (want, key = tab) => {
		for (let presses = 0; presses < 120; presses++) {
			await page.keyboard.press(key);
			if ((await focused()) === want) return;
		}
		assert.fail("the keyboard does not reach " + want);
	};
	const done = async (step, want) => {
		await hasFocus(want, step);
		await fits(step);
		console.log("PASS " + name + " " + WIDTH + " px · " + step);
	};

	await page.getByRole("button", { name: "Start setup" }).waitFor();
	await tabTo("Start setup");
	await page.keyboard.press("Enter");
	await page.getByText("Setup is busy. Try again.").waitFor();
	await done("a refused start keeps its button", "Start setup");

	const confirmation =
		"This scan is larger than usual. By confirming you agree to scan every range listed here:";
	await page.keyboard.press("Enter");
	await hasFocus(confirmation, "a wide scan asks first");
	await tabTo("Go back");
	await page.keyboard.press("Enter");
	await done("leaving the confirmation returns to Start", "Start setup");
	await page.keyboard.press("Enter");
	await hasFocus(confirmation, "a wide scan asks again");
	await tabTo("Confirm these ranges and start");
	await page.keyboard.press("Enter");
	await done("a started run has the headline", "Scanning your network");

	assert.equal(
		await page.evaluate(() => {
			const walker = document.createTreeWalker(
				document.querySelector(".setup-map"),
				NodeFilter.SHOW_TEXT,
			);
			while (walker.nextNode()) {
				const start = walker.currentNode.data.indexOf("Unidentified");
				if (start < 0) continue;
				const word = document.createRange();
				word.setStart(walker.currentNode, start);
				word.setEnd(walker.currentNode, start + "Unidentified".length);
				if (word.getClientRects().length !== 1) return "broken";
				return "whole";
			}
			return "missing";
		}),
		"whole",
		"the word Unidentified on the map",
	);

	await tabTo("Pause");
	await page.keyboard.press("Enter");
	await done("a paused run has the headline", "Paused");
	await tabTo("Resume");
	await page.keyboard.press("Enter");
	await done("a resumed run has the headline", "Scanning your network");

	await page.reload();
	await page.getByRole("heading", { name: "Connect Radarr" }).waitFor();
	await fits("a reload keeps the key card");
	await tabTo("API key or token");
	await page.keyboard.type("synthetic-not-a-key");
	await page.keyboard.press("Enter");
	await page.getByRole("alert").filter({ hasText: REFUSED_KEY }).waitFor();
	const field = await page.evaluate(() => {
		const e = document.activeElement;
		return {
			value: e.value,
			invalid: e.getAttribute("aria-invalid"),
			says: e
				.getAttribute("aria-describedby")
				.split(" ")
				.map((id) => document.getElementById(id)?.textContent ?? "missing")
				.join(" "),
		};
	});
	assert.equal(field.value, "", "the key stays on the page");
	assert.equal(field.invalid, "true");
	assert.ok(field.says.startsWith(REFUSED_KEY), "the field names its error");
	assert.ok(!field.says.includes("missing"));
	await done(
		"a refused key keeps its field and names the error",
		"API key or token",
	);

	await tabTo("Stop", name === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
	await page.keyboard.press("Enter");
	await hasFocus("Go back", "stopping asks first");
	await page.keyboard.press("Enter");
	await done("keeping the run returns to Stop", "Stop");
	await page.keyboard.press("Enter");
	await hasFocus("Go back", "stopping asks again");
	await page.keyboard.press(name === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
	await hasFocus("Stop setup", "the confirm button");
	await page.keyboard.press("Enter");
	await done("a stopped run has the headline", "Setup stopped");

	await tabTo("Finish undoing “Test NAS”");
	await page.keyboard.press("Enter");
	await page.getByText("1 change undone.").waitFor();
	await done("a finished undo has the headline", "Setup stopped");

	await tabTo("Undo everything");
	await page.keyboard.press("Enter");
	await hasFocus("Go back", "undoing asks first");
	await page.keyboard.press(name === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
	await hasFocus("Undo everything", "the confirm button");
	await page.keyboard.press("Enter");
	await page.getByRole("heading", { name: "Setup was undone" }).waitFor();
	await done("an undone run has the report", "Report");

	await tabTo(
		"Run setup again",
		name === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab",
	);
	await page.keyboard.press("Enter");
	await done("running setup again has the Start screen", "Set up your network");

	assert.deepEqual(external, [], "a request left the test server");
	assert.deepEqual(errors, [], "the page failed");
	await ctx.close();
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
	const name = process.argv[2] ?? "chromium";
	const browser = await playwright[name].launch();
	try {
		await check(browser, name);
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
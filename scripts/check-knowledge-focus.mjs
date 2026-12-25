import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

/**
 * Exercise the rendered Knowledge controls in a fresh, signed-in Playwright
 * owner page. Supply a disposable loopback hub with setup complete, service
 * workers blocked and external requests denied. All note writes stay in memory.
 */
export async function checkKnowledgeFocus(page, baseUrl) {
	const origin = new URL(baseUrl);
	assert.ok(
		origin.protocol === "http:" &&
			origin.port &&
			origin.origin === baseUrl &&
			["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname),
		"Expected a disposable loopback hub on an explicit port",
	);
	assert.equal(page.url(), "about:blank");
	const notes = ["Alpha", "Beta", "Gamma"].map((label) => ({
		slug: "keyboard-" + label.toLowerCase(),
		title: "Keyboard fixture " + label,
		category: "runbook",
		summary: "Example for " + label,
		content: "Synthetic note " + label,
		tags: ["assistant-unconfirmed"],
	}));
	const [alpha, beta, gamma] = notes;
	const confirmed = [{ ...alpha, tags: [] }, beta, gamma];
	const remove = (note) => ({ action: "remove", ref: "fact:" + note.slug });
	const steps = [
		{ body: { action: "confirm", slug: alpha.slug }, facts: confirmed },
		{ body: remove(beta), status: 409 },
		{ body: remove(beta), facts: [confirmed[0], gamma], run: "undo-beta" },
		{ body: { action: "undo-remove", run: "undo-beta" }, facts: confirmed },
		{ body: remove(gamma), facts: [confirmed[0], beta], run: "undo-gamma" },
	];
	let facts = notes;
	let writes = 0;
	let blocked = 0;
	async function fixture(route) {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin === baseUrl) {
			if (request.method() === "GET") {
				if (
					url.pathname === "/api/kb" &&
					["?format=workspace", "?format=export"].includes(url.search)
				) {
					return route.fulfill({ json: { version: 1, inventory: {}, facts } });
				}
				return route.fallback();
			}
			const step = steps[writes];
			if (
				step &&
				request.method() === "POST" &&
				request.url() === baseUrl + "/api/kb" &&
				isDeepStrictEqual(request.postDataJSON(), step.body)
			) {
				writes++;
				if (step.status)
					return route.fulfill({
						status: step.status,
						json: { error: "Conflict" },
					});
				facts = step.facts;
				return route.fulfill({ json: { ok: true, run: step.run } });
			}
		}
		blocked++;
		return route.abort();
	}

	const summary = (note) =>
		page.locator("details > summary").filter({ hasText: note.title });
	const button = (name) => page.getByRole("button", { name, exact: true });
	const undo = button("Undo delete");
	const dismiss = button("Dismiss the deleted-note message");
	const focused = (target) =>
		target.and(page.locator(":focus")).waitFor({ state: "visible" });
	async function act(action, note) {
		const row = summary(note);
		if (!(await row.evaluate((el) => el.parentElement.open)))
			await row.press("Enter");
		await button(action + " " + note.title).press("Enter");
	}
	await page.route("**/*", fixture);
	try {
		await page.goto(baseUrl + "/#knowledge");
		await act("Confirm", alpha);
		await button("Confirm " + alpha.title).waitFor({ state: "detached" });
		await focused(summary(alpha));
		await act("Delete", beta);
		await page
			.getByText("Could not change this note.", { exact: false })
			.waitFor();
		await focused(summary(beta));

		await act("Delete", beta);
		await summary(beta).waitFor({ state: "detached" });
		await focused(undo);
		await page.keyboard.press("Enter");
		await summary(beta).waitFor();
		await focused(summary(gamma));

		await act("Delete", gamma);
		await summary(gamma).waitFor({ state: "detached" });
		await focused(undo);
		await page.keyboard.press("Tab");
		await focused(dismiss);
		await page.keyboard.press("Enter");
		await undo.waitFor({ state: "detached" });
		await focused(summary(beta));
		assert.equal(writes, steps.length);
		assert.equal(blocked, 0, "Unexpected request blocked");
		return {
			confirm: true,
			failedDelete: true,
			undo: true,
			dismiss: true,
			interceptedWrites: writes,
		};
	} finally {
		await page.goto("about:blank");
		await page.unroute("**/*", fixture);
	}
}

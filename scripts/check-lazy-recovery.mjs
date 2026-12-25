import assert from "node:assert/strict";

/**
 * Check a failed Routines import against a disposable production build using
 * synthetic data. Use an HTTP loopback origin with an explicit port and no
 * trailing slash. The Playwright owner context must already be signed in,
 * with onboarding complete, service workers blocked and external requests
 * denied. The probe navigates away and reloads, so give it a fresh page.
 *
 * @example From an ES module in the repository root, with ownerCtx and baseUrl
 * supplied by the test fixture. The fixture owns the context and server.
 * ```js
 * import { checkLazyRecovery } from "./scripts/check-lazy-recovery.mjs";
 *
 * const page = await ownerCtx.newPage();
 * try {
 *   await checkLazyRecovery(page, baseUrl);
 * } finally {
 *   await page.close();
 * }
 * ```
 */
export async function checkLazyRecovery(page, baseUrl, checkpoint = () => {}) {
	const origin = new URL(baseUrl);
	assert.ok(
		origin.protocol === "http:" &&
			origin.port &&
			origin.origin === baseUrl &&
			["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname),
		"Expected a disposable loopback hub on an explicit port",
	);
	const chunk = (url) =>
		url.origin === baseUrl &&
		/^\/assets\/routine-settings-[\w-]+\.js$/.test(url.pathname);
	const blocked = new Set();
	const details = {
		intercepted: 0,
		failed: 0,
		documents: 0,
		fetchedAfterReload: 0,
	};
	function countDocument(request) {
		if (request.resourceType() === "document") details.documents++;
	}
	function countFailure(request) {
		if (blocked.has(request.url())) details.failed++;
	}
	async function stopChunk(route) {
		const url = route.request().url();
		blocked.add(url);
		details.intercepted++;
		details.chunk = new URL(url).pathname;
		await route.abort("failed");
	}
	page.on("request", countDocument);
	page.on("requestfailed", countFailure);
	try {
		const tabs = page.getByRole("navigation", {
			name: "Overview views",
			exact: true,
		});
		const button = (scope, name) =>
			scope.getByRole("button", { name, exact: true });
		const routines = button(tabs, "Routines");
		const overview = button(tabs, "Overview");
		const body = page.locator("main .hub-body");
		const reload = button(body, "Reload page");
		const alert = body.getByRole("alert");
		await page.route(chunk, stopChunk);
		try {
			await page.goto(baseUrl + "/#overview", { waitUntil: "networkidle" });
			await routines.waitFor();
			details.inactiveUntilOpened = details.intercepted === 0;
			assert.ok(
				details.inactiveUntilOpened,
				"Overview eagerly requested Routines",
			);
			await routines.click();
			await alert.waitFor();
			await reload.waitFor();
			assert.ok(
				details.intercepted && details.failed,
				"Routines import was not blocked",
			);
			details.safeAlert =
				/reload the page to try again/i.test(await alert.innerText()) &&
				!/routine-settings-|TypeError|failed to fetch|dynamically imported|https?:|\/assets\//i.test(
					await body.innerText(),
				);
			assert.ok(details.safeAlert, "Missing safe local recovery message");
			await checkpoint("lazy-alert");
			await overview.click();
			await body.locator("#setup-summary").waitFor();
			details.navigationRecovered =
				new URL(page.url()).hash === "#overview" &&
				!(await reload.count()) &&
				!(await alert.count());
			assert.ok(details.navigationRecovered, "Could not return to Overview");
			await checkpoint("overview-after-error");
		} finally {
			await page.unroute(chunk, stopChunk);
		}

		// React.lazy caches the rejection until the owner reloads the document.
		await routines.click();
		await reload.waitFor();
		details.noAutomaticReload =
			details.documents === 1 && new URL(page.url()).hash === "#routines";
		assert.ok(
			details.noAutomaticReload,
			"The app reloaded without owner action",
		);
		const [response] = await Promise.all([
			page.waitForResponse((r) => blocked.has(r.url())),
			page.waitForEvent("load"),
			reload.click(),
		]);
		assert.ok(
			response.ok(),
			"The previously blocked chunk failed after reload",
		);
		details.fetchedAfterReload++;
		await body
			.getByRole("heading", { name: "Built-in routines", exact: true })
			.waitFor();
		await page.waitForLoadState("networkidle");
		details.recovered =
			new URL(page.url()).hash === "#routines" &&
			!(await reload.count()) &&
			!(await alert.count()) &&
			details.documents === 2;
		assert.ok(details.recovered, "Explicit reload failed to restore Routines");
		await checkpoint("routines-after-explicit-reload");
		return details;
	} finally {
		page.off("request", countDocument);
		page.off("requestfailed", countFailure);
	}
}

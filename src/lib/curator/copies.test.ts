import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { simulatedLab } from "#/lib/discovery/simulated-lab";
import { seedAccounts, seedApprovedRanges, stubAuth } from "#/lib/test-auth";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** The server build loads the plugins' and the routes' copy of every module. */
async function copies() {
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-copies-"));
	mkdirSync(join(dir, "kb"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const load = async () => {
		vi.resetModules();
		const { sqlite } = await import("#/db");
		const { closePrimary } = await import("#/lib/kb/akb/runtime.server");
		onTestFinished(async () => {
			await closePrimary();
			if (sqlite.open) sqlite.close();
		});
		return {
			sqlite,
			engine: await import("#/lib/routines/engine.server"),
			runner: await import("./runner.server"),
			store: await import("./store.server"),
		};
	};
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return { plugins: await load(), routes: await load() };
}

it("never lets two routine passes overlap, whichever copy starts them", async () => {
	const { plugins, routes } = await copies();
	const order: string[] = [];
	const run = (name: string, { engine }: typeof plugins) => {
		order.push(`${name} asked`);
		return engine
			.runRoutines(["pending-approvals"], "manual")
			.then(() => order.push(`${name} done`));
	};
	const pass = Symbol.for("ancharr.routinePass");
	const current = () =>
		(globalThis as { [pass]?: Map<string, Promise<unknown>> })[pass]?.get(
			"home",
		);
	const first = run("scheduled", plugins);
	const scheduled = current();
	expect(scheduled).toBeDefined();
	const second = run("run now", routes);
	// The other copy waits for the pass in flight and has not put its own there.
	expect(current()).toBe(scheduled);
	await first;
	await second;
	expect(order).toEqual([
		"scheduled asked",
		"run now asked",
		"scheduled done",
		"run now done",
	]);
	expect(current()).toBeUndefined();
});

it("drops the old marks on addresses once, and never the owner's later answers", async () => {
	const { plugins, routes } = await copies();
	plugins.store.decline("new:192.168.1.9", new Date());
	vi.resetModules();
	const { sqlite } = await import("#/db");
	onTestFinished(() => void sqlite.close());
	const later = await import("./store.server");
	expect(later.isDeclined("new:192.168.1.9")).toBe(true);
	// A database from before has the mark on the address and no note that they were dropped.
	routes.sqlite.exec("DELETE FROM curator_state WHERE key = 'removed-devices'");
	vi.resetModules();
	const { sqlite: again } = await import("#/db");
	onTestFinished(() => void again.close());
	const first = await import("./store.server");
	expect(first.isDeclined("new:192.168.1.9")).toBe(false);
});

it("stops a pass of the other copy at shutdown and waits for it", async () => {
	const { plugins, routes } = await copies();
	seedAccounts(routes.sqlite);
	seedApprovedRanges(routes.sqlite, ["192.168.1.0/28"]);
	let looking: () => void = () => undefined;
	const looks = new Promise<void>((resolve) => {
		looking = resolve;
	});
	routes.runner.configureCurator({
		explain: null,
		push: async () => undefined,
		network: { interfaces: {}, inContainer: false },
		transport: {
			...simulatedLab({}),
			// Never answers, until the pass is stopped.
			connect: (_ip, _port, _ms, signal) =>
				new Promise((resolve) => {
					looking();
					signal.addEventListener("abort", () => resolve("timeout"));
				}),
		},
	});
	const work = routes.runner.startCurator("network-scan", "manual");
	expect(work).not.toBeNull();
	await looks;
	await plugins.runner.stopCurator();
	await work;
	expect(
		routes.sqlite.prepare("SELECT status FROM curator_runs").all(),
	).toEqual([{ status: "stopped" }]);
});

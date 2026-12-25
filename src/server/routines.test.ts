import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { stubAuth } from "#/lib/test-auth";

vi.mock("nitro", () => ({
	definePlugin: (start: (app: { hooks: { hook: () => void } }) => void) =>
		start({ hooks: { hook: () => undefined } }),
}));
const start = vi.hoisted(() => vi.fn<() => () => Promise<void>>());
vi.mock("#/lib/routines/scheduler.server", () => ({
	startRoutineScheduler: start,
}));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("says on Overview and in the summary that automatic checks do not run", async () => {
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-start-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const engine = await import("#/lib/routines/engine.server");
	const { markAlive } = await import("#/lib/routines/alive");
	const down = "Automatic checks are not running. Restart Ancharr.";
	expect(engine.readBriefing().headline).not.toBe(down);

	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	start.mockImplementation(() => {
		throw new Error("no timers");
	});
	vi.stubEnv("VITEST", undefined);
	vi.stubEnv("NODE_ENV", "production");
	await import("./routines");
	await vi.waitFor(() => expect(log).toHaveBeenCalled());
	const briefing = engine.readBriefing();
	expect(briefing).toMatchObject({ status: "unchecked", headline: down });
	expect(briefing.changes).toMatchObject({ status: "waiting", note: down });

	// Timers that ran and then stopped are no better.
	markAlive();
	expect(engine.readBriefing().headline).not.toBe(down);
	const later = Date.now() + 6 * 60_000;
	vi.spyOn(Date, "now").mockReturnValue(later);
	expect(engine.readBriefing().headline).toBe(down);
});

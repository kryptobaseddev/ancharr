import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

const hook = vi.hoisted(() =>
	vi.fn<(name: string, run: () => Promise<void>) => void>(),
);
vi.mock("nitro", () => ({
	definePlugin: (start: (app: { hooks: { hook: typeof hook } }) => void) =>
		start({ hooks: { hook } }),
}));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it("opens knowledge before the entry module continues, and drains a write before closing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-close-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const runtime = await import("#/lib/kb/akb/runtime.server");
	onTestFinished(() => runtime.closePrimary());
	const close = vi.spyOn(runtime, "closePrimary");
	vi.stubEnv("VITEST", undefined);
	vi.stubEnv("NODE_ENV", "production");
	await import("./knowledge");
	// No waiting: the import above only finishes once knowledge is open.
	expect(runtime.primaryCounts().hostsCount).toBe(0);
	expect(hook).toHaveBeenCalledWith("close", expect.any(Function));
	let release!: () => void;
	const pause = new Promise<void>((resolve) => {
		release = resolve;
	});
	const writer = runtime.withPrimary(async ({ kb }) => {
		await pause;
		return kb.head();
	});
	let closed = false;
	const shutdown = hook.mock.calls[0][1]().then(() => {
		closed = true;
	});
	try {
		await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
		expect(closed).toBe(false);
	} finally {
		release();
	}
	expect(await writer).toBeGreaterThan(0);
	await shutdown;
	expect(() => runtime.primarySnapshot()).toThrow("not open");
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

it("no longer shows the proxy notice an earlier version stored", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-notices-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.resetModules();
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { listNotices } = await import("./notices.server");
	listNotices(sqlite);
	const add = sqlite.prepare(
		"INSERT INTO ancharr_notices(kind,created_at,count,detail_json) VALUES(?,0,0,'[]')",
	);
	add.run("untrusted-proxy");
	add.run("fuse-folder");
	expect(listNotices(sqlite).map(({ kind }) => kind)).toEqual(["fuse-folder"]);
});

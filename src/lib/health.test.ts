import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.doUnmock("#/lib/kb/engine.server");
});

async function openHealth() {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-health-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3077");
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return (await import("./health.server")).healthResponse;
}

it("reports readiness after auth and the knowledge base load, without private details", async () => {
	const health = await openHealth();
	const response = await health();
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	const body = await response.json();
	expect(Object.keys(body).sort()).toEqual([
		"app",
		"status",
		"timestamp",
		"version",
	]);
	expect(body).toMatchObject({ status: "ok", app: "ancharr" });
});

it("returns 503 when a dependency is not ready", async () => {
	vi.doMock("#/lib/kb/engine.server", () => ({
		ensureKnowledgeBaseLoaded: () => Promise.reject(new Error("offline")),
	}));
	const health = await openHealth();
	const response = await health();
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ status: "unavailable" });
});

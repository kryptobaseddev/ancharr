import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

afterEach(() => {
	vi.restoreAllMocks();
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
		"knowledge",
		"status",
		"timestamp",
		"version",
	]);
	expect(body).toMatchObject({
		status: "ok",
		app: "ancharr",
		knowledge: "ready",
	});
});

it("keeps health ready across repeated head changes but reports a failed read", async () => {
	const health = await openHealth();
	const { ensureKnowledgeBaseLoaded } = await import("#/lib/kb/engine.server");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	await runAsSignedInUser({ user: { id: "owner" } }, ensureKnowledgeBaseLoaded);
	const { Akb } = await import("@cleocode/akb-core");
	let revision = 100;
	const head = vi
		.spyOn(Akb.prototype, "head")
		.mockImplementation(async () => ++revision);
	const moving = await health();
	expect(moving.status).toBe(200);
	expect(await moving.json()).toMatchObject({
		status: "ok",
		knowledge: "ready",
	});
	expect(head).toHaveBeenCalled();
	await expect(ensureKnowledgeBaseLoaded()).rejects.toMatchObject({
		status: 503,
	});

	head.mockRejectedValueOnce(new Error("private failure"));
	const broken = await health();
	expect(broken.status).toBe(200);
	const text = await broken.text();
	expect(JSON.parse(text)).toMatchObject({
		status: "ok",
		knowledge: "unavailable",
	});
	expect(text).not.toContain("private failure");
});

it("stays up without its knowledge and says only that, never why", async () => {
	const health = await openHealth();
	writeFileSync(
		join(process.env.ANCHARR_KB_DIR ?? "", "facts.json"),
		"{broken",
	);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	const response = await health();
	expect(response.status).toBe(200);
	const text = await response.text();
	expect(JSON.parse(text)).toMatchObject({
		status: "ok",
		knowledge: "unavailable",
	});
	expect(text).not.toContain("files");
});

it("returns 503 when a dependency is not ready", async () => {
	vi.doMock("#/lib/kb/engine.server", () => ({
		ensureKnowledgeBaseForHealth: () => Promise.reject(new Error("offline")),
	}));
	const health = await openHealth();
	const response = await health();
	// The rejected knowledge check returns early while auth still migrates the test database.
	await (await import("#/lib/better-auth.server")).authReady;
	expect(response.status).toBe(503);
	expect(await response.json()).toEqual({ status: "unavailable" });
});

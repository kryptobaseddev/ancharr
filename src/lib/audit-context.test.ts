import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	auditUserId,
	keepAuditContext,
	runAsSignedInUser,
} from "./audit-context.server";

afterEach(() => {
	vi.unstubAllEnvs();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

it("keeps each request's user apart and carries it into later callbacks", async () => {
	expect(auditUserId()).toBeNull();
	const later: (() => string | null)[] = [];
	const seen = await Promise.all(
		["u-a", "u-b", "u-c"].map((id) =>
			runAsSignedInUser({ user: { id } }, async () => {
				await tick();
				later.push(keepAuditContext(() => auditUserId()));
				await tick();
				return auditUserId();
			}),
		),
	);
	expect(seen).toEqual(["u-a", "u-b", "u-c"]);
	// Streamed tool calls run after the handler returned, outside its async context.
	expect(auditUserId()).toBeNull();
	expect(later.map((call) => call()).sort()).toEqual(["u-a", "u-b", "u-c"]);
});

it("adds the user_id column to an existing audit log without touching its rows", async () => {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-audit-"));
	const file = join(dir, "old.db");
	const old = new Database(file);
	old.exec(`CREATE TABLE audit_log (
		id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, action TEXT NOT NULL,
		target TEXT, args_json TEXT NOT NULL DEFAULT '{}', outcome TEXT NOT NULL,
		detail TEXT, created_at INTEGER DEFAULT (unixepoch()))`);
	old
		.prepare(
			"INSERT INTO audit_log (actor, action, outcome) VALUES ('ui', 'kb.import', 'ok')",
		)
		.run();
	old.close();
	vi.stubEnv("DATABASE_URL", file);
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	expect(
		sqlite
			.prepare("SELECT actor, action, outcome, user_id FROM audit_log")
			.all(),
	).toEqual([
		{ actor: "ui", action: "kb.import", outcome: "ok", user_id: null },
	]);
});

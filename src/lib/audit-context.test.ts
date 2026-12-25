import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	auditUserId,
	keepAuditContext,
	keepRequestOpen,
	mayActNow,
	runAsAssistant,
	runAsSignedInUser,
	runWithoutSignedInUser,
	signedInUserId,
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

it("keeps rights only while the answer streams, asks for them anew, and drops them when it fails", async () => {
	let admin = true;
	const open = (fail?: "now" | "later") => {
		let later = async () => false;
		let done = () => {};
		const run = () => {
			later = keepAuditContext(mayActNow);
			done = keepRequestOpen();
			if (fail === "now") throw new Error("Failed");
			return fail ? Promise.reject(new Error("Failed")) : Promise.resolve();
		};
		const start = () =>
			runAsSignedInUser({ user: { id: "u-a" } }, run, async () => admin);
		return { start, may: () => later(), done: () => done() };
	};
	const streamed = open();
	await streamed.start();
	expect(await streamed.may()).toBe(true);
	admin = false;
	expect(await streamed.may()).toBe(false);
	admin = true;
	streamed.done();
	expect(await streamed.may()).toBe(false);
	const [now, later] = [open("now"), open("later")];
	expect(now.start).toThrow("Failed");
	await expect(later.start()).rejects.toThrow("Failed");
	expect([await now.may(), await later.may()]).toEqual([false, false]);
	// Without a way to ask again there is no right to begin with.
	expect(
		await runAsSignedInUser({ user: { id: "u-a" } }, () => mayActNow()),
	).toBe(false);
});

it("names the user in a tool call's audit rows without signing anyone in", () => {
	const seen = () => [auditUserId(), signedInUserId()];
	runAsSignedInUser({ user: { id: "u-a" } }, () => {
		expect(seen()).toEqual(["u-a", "u-a"]);
		expect(runAsAssistant(seen)).toEqual(["u-a", null]);
		expect(runWithoutSignedInUser(seen)).toEqual([null, null]);
	});
	expect(runAsAssistant(seen)).toEqual([null, null]);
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

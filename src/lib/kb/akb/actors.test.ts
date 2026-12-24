import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Akb, betterSqlite3 } from "akb-core";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { parseKnowledgeArchive } from "../archive";

afterEach(() => {
	vi.unstubAllEnvs();
});

async function setup() {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-akb-actors-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	const actors = await import("./actors.server");
	const { ancharrSchema, migrateArchive } = await import("./migrate.server");
	const kb = await Akb.open(betterSqlite3(new Database(join(dir, "akb.db"))), {
		schema: ancharrSchema,
		migrate: true,
	});
	const inventory = JSON.parse(
		readFileSync(
			join(process.cwd(), "kb/templates/inventory.example.json"),
			"utf8",
		),
	);
	await migrateArchive(
		parseKnowledgeArchive({ version: 1, inventory, facts: [] }),
		{ kb },
	);
	return { kb, ...actors };
}

it("derives roles from the session or key only", async () => {
	const { sessionActor, agentKeyActor, hubAiActor } = await setup();
	expect(sessionActor({ user: { id: "u1", role: "admin" } })).toMatchObject({
		id: "user:u1",
		kind: "human",
		roles: ["owner"],
	});
	expect(sessionActor({ user: { id: "u2", role: "user" } }).roles).toEqual([
		"reader",
	]);
	expect(() =>
		sessionActor({ user: { id: "u3", role: "admin", banned: true } }),
	).toThrow();
	expect(
		agentKeyActor({ ok: true, keyId: "k1", name: null, scope: "read" }),
	).toMatchObject({ id: "agent-key:k1", kind: "agent", roles: ["reader"] });
	expect(hubAiActor()).toMatchObject({ id: "hub-ai", kind: "agent" });
});

it("holds an agent change to a host for the owner, and refuses members", async () => {
	const { kb, sessionActor, agentKeyActor, hubAiActor } = await setup();
	const owner = sessionActor({ user: { id: "owner", role: "admin" } });
	const host = await kb.get(owner, "host.nas-main");
	const change = (os: string) => ({
		reason: "Probe saw the NAS change its OS",
		evidence: [{ type: "system" as const, ref: "probe:nas-main" }],
		ops: [
			{
				op: "update" as const,
				key: "host.nas-main",
				base: host?.rev ?? 0,
				set: { data: { os } },
			},
		],
	});

	const key = agentKeyActor({
		ok: true,
		keyId: "k2",
		name: "bot",
		scope: "propose",
	});
	const proposed = await kb.submit(key, change("TrueNAS"));
	expect(proposed).toMatchObject({
		status: "pending",
		review_by: expect.arrayContaining(["owner"]),
	});
	expect(await kb.submit(hubAiActor(), change("Unraid"))).toMatchObject({
		status: "pending",
	});
	expect((await kb.get(owner, "host.nas-main"))?.data).toMatchObject({
		os: "Linux / Docker",
	});

	const member = sessionActor({ user: { id: "m1", role: "user" } });
	await expect(kb.submit(member, change("TrueNAS"))).rejects.toMatchObject({
		code: "DENIED",
	});
	await expect(kb.review(member, proposed.id, "approve")).rejects.toMatchObject(
		{ code: "DENIED" },
	);
	await expect(
		kb.review(hubAiActor(), proposed.id, "approve"),
	).rejects.toMatchObject({ code: "DENIED" });

	expect(await kb.review(owner, proposed.id, "approve")).toMatchObject({
		status: "published",
	});
	expect((await kb.get(owner, "host.nas-main"))?.data).toMatchObject({
		os: "TrueNAS",
	});
	await kb.close();
});

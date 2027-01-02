import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

afterEach(() => {
	vi.unstubAllEnvs();
});

/**
 * An upgraded database must equal a fresh one: every table, column (type, NOT NULL,
 * default, key), index and trigger that the current code creates in ancharr.db.
 *
 * Fixtures are the schema (sqlite_schema SQL) of databases that earlier versions created,
 * dumped by this file itself: copy it into a worktree of that revision and run
 *   SCHEMA_DUMP=$PWD/src/db/fixtures/schema-<version>.sql vitest run src/db/schema-upgrade.test.ts
 * A module that creates tables in ancharr.db belongs in tableModules, so the dump and the
 * comparison both load it; a missing module (an older or newer revision) is skipped.
 *
 * Left out, with the reason:
 * - ancharr_akb_activation: written once, by the AKB activation itself (no IF NOT EXISTS), as
 *   its marker; no boot path creates it, so a fresh database has none to compare.
 * - The AKB primary file and its ancharr_generation seal: another database file, sealed by
 *   akb-core's own schema digest.
 * - relay_pin_*: another database file, pins.db, which no earlier version had.
 */
const fixtures = [
	"schema-0.3.1.sql",
	"schema-0.4.0-4ca6da5.sql",
	// The first revision with the curator's tables.
	"schema-0.4.0-curator.sql",
];

/** Tables an earlier version created that the current code no longer uses. */
const legacyKb =
	"0.3.1's knowledge store; import-previous reads it once to move the records into the AKB";
const leftovers: Record<string, string> = {
	hosts: legacyKb,
	services: legacyKb,
	kb_drives: legacyKb,
	kb_facts: legacyKb,
	kb_links: legacyKb,
	kb_networks: legacyKb,
	kb_volumes: legacyKb,
};

const tableModules = [
	"#/lib/better-auth.server",
	"#/lib/oauth-grants.server",
	"#/lib/ai/setup-agent/store.server",
	"#/lib/kb/akb/chat-saves.server",
	"#/lib/curator/store.server",
	"#/lib/kb/akb/notices.server",
	"#/lib/kb/akb/position.server",
];

/** Files outside the comparison that create tables, each with the reason above. */
const notCompared = {
	"src/lib/kb/akb/activation.server.ts": "ancharr_akb_activation",
	"src/lib/kb/akb/generation.server.ts": "ancharr_generation (the AKB file)",
	"src/lib/pins/store.server.ts": "relay_pin_* (pins.db)",
	// Tests and their helper create tables only in their own throwaway databases.
	"src/lib/test-auth.ts": "test helper",
};

it("compares every module of src that creates a table", () => {
	const root = join(import.meta.dirname, "..", "..");
	const listed = new Set([
		"src/db/index.ts",
		...Object.keys(notCompared),
		...tableModules.map((m) => `src/${m.slice(2)}.ts`),
	]);
	const creating = readdirSync(join(root, "src"), { recursive: true })
		.map((f) => `src/${String(f).split("\\").join("/")}`)
		.filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
		.filter((f) => /CREATE TABLE/i.test(readFileSync(join(root, f), "utf8")));
	expect(creating.filter((f) => !listed.has(f))).toEqual([]);
});

/** Open ancharr.db at file and load every module that creates tables in it. */
async function openWithModules(file: string, dir: string, oauth = false) {
	vi.resetModules();
	vi.stubEnv("DATABASE_URL", file);
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	vi.stubEnv("BETTER_AUTH_URL", "http://127.0.0.1:3000");
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_OAUTH_PROVIDER_AUTH", String(oauth));
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
	});
	for (const path of tableModules) {
		let loaded: Record<string, unknown>;
		try {
			loaded = await import(/* @vite-ignore */ path);
		} catch (error) {
			if (/Cannot find|Failed to load|does not exist/i.test(String(error)))
				continue;
			throw error;
		}
		if (loaded.authReady instanceof Promise) await loaded.authReady;
		// Notices create their table on first use.
		if (typeof loaded.listNotices === "function") loaded.listNotices(sqlite);
		// So does the position; with nothing noted yet it never reads the knowledge file.
		if (typeof loaded.checkPosition === "function")
			await loaded.checkPosition(sqlite);
	}
	return sqlite;
}

type Shape = Record<string, unknown>;

/** Every table's columns, indexes and triggers, in a form that ignores column order. */
function shape(sqlite: Database.Database): Record<string, Shape> {
	const tables = sqlite
		.prepare(
			"SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
		)
		.all() as { name: string }[];
	const out: Record<string, Shape> = {};
	for (const { name } of tables) {
		const columns = (
			sqlite
				.prepare(
					'SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)',
				)
				.all(name) as {
				name: string;
			}[]
		).sort((a, b) => a.name.localeCompare(b.name));
		const indexes = (
			sqlite
				.prepare(
					'SELECT name, "unique", origin, partial FROM pragma_index_list(?)',
				)
				.all(name) as {
				name: string;
			}[]
		)
			.map((index) => ({
				...index,
				// Autoindex names follow column order, so they are named by their columns instead.
				name: index.name.startsWith("sqlite_autoindex_")
					? "autoindex"
					: index.name,
				columns: (
					sqlite
						.prepare("SELECT name FROM pragma_index_info(?)")
						.all(index.name) as {
						name: string | null;
					}[]
				).map((c) => c.name),
			}))
			.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
		const triggers = (
			sqlite
				.prepare(
					"SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ? ORDER BY name",
				)
				.all(name) as { name: string }[]
		).map((t) => t.name);
		out[name] = { columns, indexes, triggers };
	}
	return out;
}

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-upgrade-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function freshShape(oauth = false): Promise<Record<string, Shape>> {
	const dir = tempDir();
	return shape(await openWithModules(join(dir, "test.db"), dir, oauth));
}

const dump = process.env.SCHEMA_DUMP;

it.runIf(dump)("dumps the schema this revision creates", async () => {
	const dir = tempDir();
	const sqlite = await openWithModules(join(dir, "test.db"), dir);
	const rows = sqlite
		.prepare(
			"SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name",
		)
		.all() as { sql: string }[];
	writeFileSync(
		dump as string,
		`${rows.map((r) => `${r.sql};`).join("\n\n")}\n`,
	);
});

for (const fixture of fixtures)
	for (const oauth of [false, true])
		it.skipIf(dump)(
			`upgrades a database made by ${fixture} to exactly a fresh one with the OAuth provider ${oauth ? "on" : "off"}`,
			async () => {
				const fresh = await freshShape(oauth);
				expect("oauthClient" in fresh).toBe(oauth);
				const dir = tempDir();
				const file = join(dir, "test.db");
				const old = new Database(file);
				old.exec(
					readFileSync(join(import.meta.dirname, "fixtures", fixture), "utf8"),
				);
				old.close();
				const upgraded = shape(await openWithModules(file, dir, oauth));
				const extra = Object.keys(upgraded).filter((t) => !(t in fresh));
				expect(extra.filter((t) => !(t in leftovers))).toEqual([]);
				for (const table of Object.keys(fresh))
					expect({ table, ...upgraded[table] }).toEqual({
						table,
						...fresh[table],
					});
			},
		);

it.skipIf(dump)(
	"keeps OAuth rows through off, on and off again, and a ban still ends them",
	async () => {
		const dir = tempDir();
		const file = join(dir, "test.db");
		await openWithModules(file, dir);
		const on = await openWithModules(file, dir, true);
		on.exec(`
			INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, role) VALUES
				('u-owner', 'Owner', 'owner@example.test', 1, '2026-01-01', '2026-01-01', 'admin'),
				('u-member', 'Member', 'member@example.test', 1, '2026-01-01', '2026-01-01', 'user');
			INSERT INTO oauthClient (id, clientId, redirectUris) VALUES ('c1', 'client-1', '[]');
			INSERT INTO oauthRefreshToken (id, token, clientId, userId, scopes, expiresAt, createdAt) VALUES
				('r1', 'refresh-1', 'client-1', 'u-member', '[]', '2030-01-01', '2026-01-01'),
				('r2', 'refresh-2', 'client-1', 'u-owner', '[]', '2030-01-01', '2026-01-01');
			INSERT INTO oauthAccessToken (id, token, clientId, userId, refreshId, scopes, expiresAt, createdAt) VALUES
				('a1', 'access-1', 'client-1', 'u-member', 'r1', '[]', '2030-01-01', '2026-01-01');
		`);
		const withProvider = shape(on);

		const off = await openWithModules(file, dir);
		expect(shape(off)).toEqual(withProvider);
		off.prepare("UPDATE \"user\" SET banned = 1 WHERE id = 'u-member'").run();

		const again = await openWithModules(file, dir, true);
		const count = (table: string) =>
			again.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
		expect(count("oauthClient")).toEqual({ n: 1 });
		expect(count("oauthRefreshToken")).toEqual({ n: 1 });
		expect(count("oauthAccessToken")).toEqual({ n: 0 });
	},
);

it.skipIf(dump)(
	"preserves saved proxy_answers rows when upgrading to the current schema",
	async () => {
		const dir = tempDir();
		const file = join(dir, "test.db");
		const old = new Database(file);
		old.exec(
			readFileSync(
				join(import.meta.dirname, "fixtures", "schema-0.4.0-curator.sql"),
				"utf8",
			),
		);
		old.exec(`
			CREATE TABLE proxy_answers (
				address TEXT PRIMARY KEY,
				container TEXT NOT NULL,
				trusted INTEGER NOT NULL,
				answered_by TEXT NOT NULL,
				answered_at INTEGER NOT NULL
			);
			INSERT INTO proxy_answers (address, container, trusted, answered_by, answered_at)
			VALUES ('172.18.0.5', 'nginx-proxy-manager', 1, 'u-owner', 1735171200);
		`);
		old.close();

		const sqlite = await openWithModules(file, dir);
		const upgraded = shape(sqlite);
		expect(upgraded.proxy_answers).toBeDefined();
		const rows = sqlite
			.prepare(
				"SELECT address, container, trusted, answered_by, answered_at FROM proxy_answers",
			)
			.all();
		expect(rows).toEqual([
			{
				address: "172.18.0.5",
				container: "nginx-proxy-manager",
				trusted: 1,
				answered_by: "u-owner",
				answered_at: 1735171200,
			},
		]);
	},
);

it.skipIf(dump)(
	"starts a scan on a database integrate/0.4.0 created before the heartbeat",
	async () => {
		const dir = tempDir();
		const file = join(dir, "test.db");
		const old = new Database(file);
		old.exec(
			readFileSync(
				join(import.meta.dirname, "fixtures", "schema-0.4.0-4ca6da5.sql"),
				"utf8",
			),
		);
		old.close();
		vi.resetModules();
		const { stubAuth, testProof } = await import("#/lib/test-auth");
		stubAuth();
		vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
		vi.stubEnv("DATABASE_URL", file);
		vi.stubEnv("ANCHARR_KB_DIR", dir);
		const { sqlite } = await import("#/db");
		onTestFinished(() => {
			sqlite.close();
		});
		const { approveRanges } = await import(
			"#/lib/discovery/approved-scope.server"
		);
		approveRanges(
			[{ cidr: "192.168.1.0/30", kind: "lan" }],
			await testProof("ranges", "u-admin"),
		);
		const { startDiscovery } = await import("#/lib/discovery/store.server");
		const { simulatedLab } = await import("#/lib/discovery/simulated-lab");
		const result = await startDiscovery({
			scope: {
				ranges: [
					{
						cidr: "192.168.1.0/30",
						kind: "lan",
						confirmedAt: "2026-12-24T08:00:00Z",
					},
				],
				excluded: [],
			},
			seeds: [],
			signal: new AbortController().signal,
			transport: simulatedLab({}),
			budget: { concurrency: 2, perHostDelayMs: 0, timeoutMs: 10 },
			ports: [80],
		});
		expect(result.run.status).toBe("completed");
	},
);

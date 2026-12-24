import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { sessionHeaders, stubAuth } from "#/lib/test-auth";

afterEach(() => {
	vi.doUnmock("./mapping");
	vi.doUnmock("./migrate.server");
	vi.doUnmock("#/lib/better-auth.server");
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const archive = {
	version: 1,
	inventory: {
		domain: "example.org",
		hosts: [{ id: "nas", name: "Test NAS", role: "Storage", ip: "192.0.2.3" }],
	},
	facts: [],
};

/** A fresh module graph on a disposable DB and KB (RFC 5737 addresses only). */
async function boot(dir = mkdtempSync(join(tmpdir(), "ancharr-akb-mirror-"))) {
	vi.resetModules();
	stubAuth();
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	const kb = await import("../engine.server");
	const { sqlite } = await import("#/db");
	const audits = () =>
		sqlite
			.prepare(
				"SELECT outcome, detail FROM audit_log WHERE action = 'kb.akb_mirror' ORDER BY id",
			)
			.all();
	const host = async () => {
		vi.doUnmock("./migrate.server");
		const { akbStore } = await import("./migrate.server");
		const { kbSyncActor } = await import("./actors.server");
		return (await akbStore()).get(kbSyncActor(), "host.nas");
	};
	return { dir, kb, audits, host };
}

/** After a failure, a clean boot on the same files mirrors again, because akb's revision is stale. */
async function heals(dir: string) {
	vi.doUnmock("./migrate.server");
	const next = await boot(dir);
	await next.kb.ensureKnowledgeBaseLoaded();
	expect(await next.kb.akbMirrorSettled()).toBe("ok");
	expect(await next.host()).toMatchObject({ data: { hostname: "nas" } });
}

const failures = {
	"a failed migration": () => ({
		migrateArchive: async () => {
			throw new Error("injected");
		},
	}),
	"an akb store that will not open": () => ({
		akbStoreState: async () => {
			throw new Error("injected");
		},
	}),
};

for (const [name, mock] of Object.entries(failures))
	it(`reports the import, audits and later heals after ${name}`, async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.doMock("./migrate.server", async (original) => ({
			...(await original<object>()),
			...mock(),
		}));
		const { dir, kb, audits } = await boot();
		expect(await kb.importKnowledgeBase(archive)).toMatchObject({
			hostsCount: 1,
			akbMirror: "failed",
		});
		expect((await kb.exportKnowledgeBase()).inventory.hosts).toMatchObject([
			{ id: "nas" },
		]);
		expect(audits()).toContainEqual({ outcome: "failed", detail: "error" });
		expect(error).toHaveBeenCalledWith("akb mirror failed:", "error");
		await heals(dir);
	});

it("reports the import, and later heals, when the mirror module fails to load", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	vi.doMock("./migrate.server", () => {
		throw new Error("parseSchema failed at load");
	});
	const { dir, kb } = await boot();
	expect(await kb.importKnowledgeBase(archive)).toMatchObject({
		hostsCount: 1,
		akbMirror: "failed",
	});
	expect(error).toHaveBeenCalledWith("akb mirror failed: load");
	await heals(dir);
});

it("returns the import without waiting for a slow mirror", async () => {
	vi.doMock("./migrate.server", async (original) => ({
		...(await original<object>()),
		migrateArchive: () => new Promise(() => {}),
	}));
	const { kb } = await boot();
	const started = Date.now();
	expect(await kb.importKnowledgeBase(archive)).toMatchObject({
		hostsCount: 1,
		akbMirror: "queued",
	});
	expect(Date.now() - started).toBeLessThan(4000);
});

it("opens akb only after Better Auth is ready, and a failed authReady does not stop it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-akb-auth-"));
	vi.resetModules();
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	let fail = (_: Error) => {};
	vi.doMock("#/lib/better-auth.server", () => ({
		authReady: new Promise<void>((_, reject) => {
			fail = reject;
		}),
	}));
	const { akbStoreState } = await import("./migrate.server");
	const opening = akbStoreState();
	await new Promise((r) => setTimeout(r, 50));
	expect(existsSync(join(dir, "akb.db"))).toBe(false);
	fail(new Error("migration failed"));
	const store = await opening;
	expect(existsSync(join(dir, "akb.db"))).toBe(true);
	expect(await store.revision()).toBeNull();
	await store.kb.close();
});

it("leaves exactly one akb entry for a fact recorded through kb_record_fact", async () => {
	const { kb } = await boot();
	expect(await kb.importKnowledgeBase(archive)).toMatchObject({
		akbMirror: "ok",
	});
	const { handleKbRequest } = await import("../http.server");
	const fact = {
		slug: "baseline-runbook",
		category: "runbook",
		title: "Baseline runbook",
		summary: "Check the NAS first.",
		content: "Open the NAS dashboard before anything else.",
		hostId: "nas",
	};
	for (let i = 0; i < 2; i++) {
		const response = await handleKbRequest(
			new Request("https://hub.example.org/api/kb", {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify(fact),
			}),
		);
		expect(response.status).toBe(201);
		expect(await kb.akbMirrorSettled()).toBe("ok");
	}
	const { akbStore } = await import("./migrate.server");
	const { kbSyncActor } = await import("./actors.server");
	const store = await akbStore();
	const articles = await store.list(kbSyncActor(), { kind: "article" });
	expect(articles.map((a) => a.key)).toEqual(["fact.baseline-runbook"]);
	expect(await store.get(kbSyncActor(), "fact.baseline-runbook")).toMatchObject(
		{
			title: "Baseline runbook",
			data: { category: "runbook", host: "nas", source: "user" },
		},
	);
});

it("seeds a missing akb.db and rebuilds an unreadable one at boot, keeping one set-aside copy", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const dir = mkdtempSync(join(tmpdir(), "ancharr-akb-boot-"));
	writeFileSync(join(dir, "inventory.json"), JSON.stringify(archive.inventory));
	for (const broken of [false, true, true]) {
		if (broken) writeFileSync(join(dir, "akb.db"), "not a database");
		const { kb, host } = await boot(dir);
		expect(await kb.ensureKnowledgeBaseLoaded()).toMatchObject({
			hostsCount: 1,
		});
		expect(await kb.akbMirrorSettled()).toBe("ok");
		expect(await host()).toMatchObject({ data: { hostname: "nas" } });
		const { akbStore, akbPath } = await import("./migrate.server");
		expect(akbPath()).toBe(join(dir, "akb.db"));
		// Closing checkpoints the WAL, so the next pass sees only the main file.
		await (await akbStore()).close();
		await new Promise((r) => setTimeout(r, 2));
	}
	expect(
		readdirSync(dir).filter((f) => /^akb\.db\.broken-\d+$/.test(f)),
	).toHaveLength(1);
	expect(error).toHaveBeenCalledWith(
		"akb store unreadable, rebuilding from the archive:",
		"SQLITE_NOTADB",
	);
});

it("shows the owner, read-only, what the mirror left out, and closes the store", async () => {
	const { kb } = await boot();
	await kb.importKnowledgeBase({
		...archive,
		facts: [
			{
				slug: "upgrade",
				category: "planned",
				title: "Upgrade to v2",
				summary: "s",
				content: "c",
			},
		],
	});
	expect(await kb.akbMirrorSettled()).toBe("ok");
	const { handleKbRequest } = await import("../http.server");
	const get = (role: string) =>
		handleKbRequest(
			new Request("https://hub.example.org/api/kb?format=akb", {
				headers: sessionHeaders(role),
			}),
		);
	expect((await get("member")).status).toBe(403);
	const response = await get("admin");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		ok: true,
		akbMirror: {
			open: true,
			current: true,
			skippedCount: 1,
			skipped: [{ key: "fact.upgrade", reason: "versioned-name" }],
		},
	});
	const { closeAkbStore, akbStoreState } = await import("./migrate.server");
	const first = await akbStoreState();
	await closeAkbStore();
	await closeAkbStore();
	expect(await akbStoreState()).not.toBe(first);
});

it("rebuilds a store left by an older akb table layout", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const dir = mkdtempSync(join(tmpdir(), "ancharr-akb-stale-"));
	writeFileSync(join(dir, "inventory.json"), JSON.stringify(archive.inventory));
	const first = await boot(dir);
	await first.kb.ensureKnowledgeBaseLoaded();
	expect(await first.kb.akbMirrorSettled()).toBe("ok");
	await (await import("./migrate.server")).closeAkbStore();
	// The 0.2.0 test build had neither table.
	const stale = new Database(join(dir, "akb.db"));
	stale.exec("DROP TABLE akb_identity; DROP TABLE akb_successor");
	stale.close();
	const next = await boot(dir);
	await next.kb.ensureKnowledgeBaseLoaded();
	expect(await next.kb.akbMirrorSettled()).toBe("ok");
	expect(await next.host()).toMatchObject({ data: { hostname: "nas" } });
	expect(
		readdirSync(dir).filter((f) => /^akb\.db\.broken-\d+$/.test(f)),
	).toHaveLength(1);
	expect(error).toHaveBeenCalledWith(
		"akb store unreadable, rebuilding from the archive:",
		"SQLITE_ERROR",
	);
});

const broken = (dir: string) =>
	readdirSync(dir).filter((f) => /^akb\.db\.broken-\d+/.test(f));

/** A seeded store on disk, closed so another connection can take it. */
async function seeded() {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-akb-seeded-"));
	writeFileSync(join(dir, "inventory.json"), JSON.stringify(archive.inventory));
	const first = await boot(dir);
	await first.kb.ensureKnowledgeBaseLoaded();
	expect(await first.kb.akbMirrorSettled()).toBe("ok");
	const { akbStoreState, closeAkbStore } = await import("./migrate.server");
	const revision = await (await akbStoreState()).revision();
	await closeAkbStore();
	return { dir, revision };
}

it("leaves a locked akb.db in place, twice in a row, and mirrors once it is free", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const { dir } = await seeded();
	const count = () => {
		const d = new Database(join(dir, "akb.db"), { readonly: true });
		const { n } = d.prepare("SELECT count(*) AS n FROM akb_entry").get() as {
			n: number;
		};
		d.close();
		return n;
	};
	const before = count();
	const lock = new Database(join(dir, "akb.db"));
	lock.pragma("locking_mode = EXCLUSIVE");
	lock.exec("BEGIN EXCLUSIVE");
	for (let i = 0; i < 2; i++) {
		const next = await boot(dir);
		await next.kb.ensureKnowledgeBaseLoaded();
		expect(await next.kb.akbMirrorSettled()).toBe("failed");
	}
	lock.exec("ROLLBACK");
	lock.close();
	expect(error).toHaveBeenCalledWith(
		"akb store could not open, will retry:",
		expect.stringMatching(/BUSY|LOCKED/),
	);
	expect(error).not.toHaveBeenCalledWith(
		"akb store unreadable, rebuilding from the archive:",
		expect.anything(),
	);
	expect(broken(dir)).toEqual([]);
	expect(count()).toBe(before);
	await heals(dir);
}, 20_000);

it("mirrors again when the mapping version changes", async () => {
	const { dir, revision } = await seeded();
	vi.doMock("./mapping", async (original) => ({
		...(await original<object>()),
		MAPPING_VERSION: 999,
	}));
	const next = await boot(dir);
	await next.kb.ensureKnowledgeBaseLoaded();
	expect(await next.kb.akbMirrorSettled()).toBe("ok");
	const { akbStoreState } = await import("./migrate.server");
	const { mirrorRevision } = await import("./mirror.server");
	const store = await akbStoreState();
	const now = await store.revision();
	expect(now).not.toBe(revision);
	expect(now).toBe(
		mirrorRevision(await next.kb.exportKnowledgeBase(), store.kb.schema.digest),
	);
	vi.doUnmock("./mapping");
});

it("answers the owner's akb status without waiting for akb.db to open", async () => {
	await boot();
	const { handleKbRequest } = await import("../http.server");
	const response = await handleKbRequest(
		new Request("https://hub.example.org/api/kb?format=akb", {
			headers: sessionHeaders("admin"),
		}),
	);
	expect(await response.json()).toEqual({
		ok: true,
		akbMirror: { open: false },
	});
});

it("keeps the event loop free while a lock holds up a running mirror", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const { dir } = await seeded();
	const { kb } = await boot(dir);
	await kb.ensureKnowledgeBaseLoaded();
	expect(await kb.akbMirrorSettled()).toBe("ok");
	const lock = new Database(join(dir, "akb.db"));
	lock.exec("BEGIN IMMEDIATE");
	let blocked = 0;
	let last = performance.now();
	const tick = setInterval(() => {
		const now = performance.now();
		blocked += Math.max(0, now - last - 20);
		last = now;
	}, 5);
	try {
		await kb.importKnowledgeBase({
			...archive,
			inventory: { ...archive.inventory, domain: "changed.example.org" },
		});
		expect(await kb.akbMirrorSettled()).toBe("failed");
	} finally {
		clearInterval(tick);
		lock.exec("ROLLBACK");
		lock.close();
	}
	expect(blocked).toBeLessThan(50);
}, 20_000);

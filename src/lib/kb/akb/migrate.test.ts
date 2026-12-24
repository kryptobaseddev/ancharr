import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Akb, betterSqlite3 } from "akb-core";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { parseKnowledgeArchive } from "../archive";
import { kbSyncActor } from "./actors.server";

afterEach(() => {
	vi.doUnmock("./mapping");
	vi.unstubAllEnvs();
});

/** The repo's synthetic inventory template, plus one synthetic fact. */
function fixture() {
	const inventory = JSON.parse(
		readFileSync(
			join(process.cwd(), "kb/templates/inventory.example.json"),
			"utf8",
		),
	);
	return parseKnowledgeArchive({
		version: 1,
		inventory,
		facts: [
			{
				slug: "backup-window",
				category: "runbook",
				title: "Backup window",
				summary: "Backups run nightly.",
				content: "The NAS backs up at night.",
				tags: ["backup"],
				source: "user",
				confidence: "verified",
				hostId: "nas-main",
			},
		],
	});
}

async function open() {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-akb-migrate-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	const { ancharrSchema, migrateArchive } = await import("./migrate.server");
	const kb = await Akb.open(betterSqlite3(new Database(join(dir, "akb.db"))), {
		schema: ancharrSchema,
		migrate: true,
	});
	return { kb, migrateArchive };
}

it("plans without writing, migrates the fixture, then a second run is a no-op", async () => {
	const { kb, migrateArchive } = await open();
	const head = await kb.head();
	expect(await migrateArchive(fixture(), { kb, dryRun: true })).toMatchObject({
		applied: false,
		counts: { create: 4, update: 0, unchanged: 0, conflicts: 0, dropped: 0 },
	});
	expect(await kb.head()).toBe(head);

	expect(await migrateArchive(fixture(), { kb })).toMatchObject({
		applied: true,
		status: "published",
		counts: { create: 4 },
	});
	const reader = kbSyncActor();
	expect(await kb.get(reader, "host.nas-main")).toMatchObject({
		kind: "host",
		title: "Primary NAS",
		data: { hostname: "nas-main", ip: "192.168.1.10" },
	});
	expect(await kb.get(reader, "service.nas-main.ancharr")).toMatchObject({
		data: { service_id: "ancharr", host: "nas-main", port: 3000 },
	});
	expect(await kb.get(reader, "fact.backup-window")).toMatchObject({
		kind: "article",
		tags: ["backup"],
		data: { body: "The NAS backs up at night.", category: "runbook" },
	});

	const after = await kb.head();
	expect(await migrateArchive(fixture(), { kb })).toMatchObject({
		applied: false,
		counts: { create: 0, update: 0, unchanged: 4, dropped: 0 },
	});
	expect(await kb.head()).toBe(after);

	// A changed archive updates in place; an entry it no longer holds is retired.
	const changed = fixture();
	changed.inventory.hosts = changed.inventory.hosts?.map((h) => ({
		...h,
		os: "TrueNAS",
	}));
	changed.facts = [];
	expect(await migrateArchive(changed, { kb })).toMatchObject({
		applied: true,
		counts: { update: 1, unchanged: 2, dropped: 1 },
	});
	expect(await kb.get(reader, "host.nas-main")).toMatchObject({
		data: { os: "TrueNAS" },
	});
	expect(await kb.get(reader, "fact.backup-window")).toBeNull();
	await kb.close();
});

it("mirrors the rest when some entries carry a version or date", async () => {
	const { kb, migrateArchive } = await open();
	const archive = fixture();
	archive.inventory.hosts = [
		...(archive.inventory.hosts ?? []),
		{ id: "arr-v2", name: "Arr box", role: "Media", ip: "192.0.2.3" },
	];
	archive.facts = [
		...archive.facts,
		{
			slug: "upgrade",
			category: "planned",
			title: "Upgrade to v2",
			summary: "s",
			content: "c",
		},
		{
			slug: "backup",
			category: "runbook",
			title: "Backup 2026",
			summary: "s",
			content: "c",
		},
		{
			slug: "tagged",
			category: "runbook",
			title: "Tagged",
			summary: "s",
			content: "c",
			tags: ["2026"],
		},
	];
	const result = await migrateArchive(archive, { kb });
	expect(result).toMatchObject({
		applied: true,
		status: "published",
		counts: { create: 4 },
	});
	expect(result.skipped.map((s) => s.key)).toEqual([
		"fact.backup",
		"fact.tagged",
		"fact.upgrade",
		"host.arr-v2",
	]);
	expect(await kb.get(kbSyncActor(), "host.nas-main")).not.toBeNull();
	await kb.close();
});

const titles = [
	"Ubuntu 22.04 VM",
	"Proxmox 8.2 notes",
	"Docker 27 on Win11",
	"v2ray proxy",
	"Port 8080",
	"Plex 1.40",
	"Upgrade to v2",
	"Backup 2026",
	"NAS rev2",
	"Python 3.12",
	"Gateway 192.0.2.1",
	"Node 22.1.0 runtime",
];

/** Facts titled from a list, so the preflight can be held to akb's own name check. */
function titled(list: string[]) {
	const archive = fixture();
	archive.facts = list.map((title, i) => ({
		slug: `title-${String.fromCharCode(97 + i)}`,
		category: "runbook",
		title,
		summary: "s",
		content: "c",
	}));
	return archive;
}

it("predicts exactly which titles akb refuses", async () => {
	const { kb } = await open();
	const { nameProblems, archiveToEntries } = await import("./mapping");
	const archive = titled(titles);
	const predicted = nameProblems(archiveToEntries(archive)).map((p) => p.key);
	expect(predicted).toHaveLength(7);
	// Bypass the preflight so akb itself decides, then compare.
	vi.doMock("./mapping", async (original) => {
		const real = await original<typeof import("./mapping")>();
		return {
			...real,
			planMirror: (a: Parameters<typeof real.planMirror>[0]) => ({
				bundle: {
					...real.planMirror(a).bundle,
					entries: real.archiveToEntries(a),
				},
				skipped: [],
			}),
		};
	});
	vi.resetModules();
	const { migrateArchive: unchecked } = await import("./migrate.server");
	const result = await unchecked(archive, { kb });
	expect(result.status).toBe("published");
	expect(result.skipped.map((s) => s.key).sort()).toEqual(
		[...predicted].sort(),
	);
	for (const [i, title] of titles.entries()) {
		const key = `fact.title-${String.fromCharCode(97 + i)}`;
		const entry = await kb.get(kbSyncActor(), key);
		expect([title, entry === null]).toEqual([title, predicted.includes(key)]);
	}
	await kb.close();
});

it("accepts fact keys that keep the slug's hyphens, digits included", async () => {
	const { kb, migrateArchive } = await open();
	const archive = fixture();
	archive.facts = ["raid-5-0", "home-network", "ubuntu-22-04"].map((slug) => ({
		slug,
		category: "runbook" as const,
		title: "Notes",
		summary: "s",
		content: "c",
	}));
	const result = await migrateArchive(archive, { kb });
	expect(result).toMatchObject({ status: "published", skipped: [] });
	for (const key of ["fact.raid-5-0", "fact.home-network", "fact.ubuntu-22-04"])
		expect(await kb.get(kbSyncActor(), key)).not.toBeNull();
	await kb.close();
});

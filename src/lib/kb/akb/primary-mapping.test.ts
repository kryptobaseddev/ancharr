import { readFileSync } from "node:fs";
import {
	type Actor,
	Akb,
	betterSqlite3,
	exportBundle,
	importBundle,
} from "@cleocode/akb-core";
import Database from "better-sqlite3";
import { expect, it, onTestFinished } from "vitest";
import { parseKnowledgeArchive } from "../archive";
import {
	decodePrimary,
	primaryBundle,
	primarySchema,
} from "./primary-mapping.server";

const system: Actor = {
	id: "ancharr-kb-sync",
	kind: "system",
	audience: "internal",
	spaces: ["main"],
};
async function store() {
	const kb = await Akb.open<{ device: { device_id: string; name: string } }>(
		betterSqlite3(new Database(":memory:")),
		{
			schema: primarySchema,
			migrate: true,
		},
	);
	onTestFinished(() => kb.close());
	return kb;
}

function fixture() {
	const inventory = JSON.parse(
		readFileSync("kb/templates/inventory.example.json", "utf8"),
	);
	const host = {
		...inventory.hosts[0],
		id: "NAS_v2",
		name: "Storage 2026",
		statusNote: "",
		aliasIps: ["192.0.2.5"],
		mac: "00:00:00:11:22:33",
		ssh: "ssh fixture",
		hardware: { z: "Keep", a: [true, null] },
		probe: { type: "http", port: 8080, extra: { a: 3 } },
		volumes: [
			{
				name: "Data",
				raid: "mirror",
				filesystem: "btrfs",
				capacity: "1 TB",
				state: "ready",
				note: "",
			},
		],
		drives: [
			{
				bay: "left",
				dev: "sda",
				model: "Sample",
				size: "1 TB",
				serial: "test",
				pool: "A",
				status: "online",
			},
		],
	};
	const service = {
		...inventory.services[0],
		id: "svc.1",
		host: host.id,
		container: "box",
		probe: { port: 80 },
		desc: "",
	};
	return parseKnowledgeArchive({
		version: 1,
		inventory: {
			...inventory,
			hosts: [
				host,
				{ id: "nas-v2", name: "Storage v2", role: "backup", ip: "192.0.2.10" },
				{
					id: "NAS-V2",
					name: "Secondary NAS",
					role: "spare",
					ip: "192.0.2.11",
				},
			],
			services: [service, { ...service, id: "svc_1", port: 3001 }],
			links: [
				{ from: host.id, to: "nas-v2", label: "Uplink 1.2.3" },
				{ from: "nas-v2", to: host.id, type: "wire", label: "Return" },
			],
		},
		facts: [
			{
				slug: "upgrade-v2",
				title: "Upgrade to v2",
				category: "planned",
				summary: "Summary",
				content: "Check backup",
				tags: ["keep", "2026", "v2", "keep"],
				source: "agent",
				confidence: "inferred",
				hostId: host.id,
				serviceId: service.id,
			},
			{
				slug: "backup",
				title: "Backup",
				category: "runbook",
				summary: "Routine",
				content: "Run nightly",
				confidence: "planned",
			},
		],
	});
}

it("round-trips every field and array order through real AKB without coalescing identities", async () => {
	const kb = await store();
	const archive = fixture();
	const bundle = primaryBundle(archive);
	expect(bundle).toEqual(primaryBundle(archive));
	const { result } = await importBundle(kb, system, bundle);
	expect(result?.status).toBe("published");
	expect((await importBundle(kb, system, bundle)).result).toBeNull();
	const exported = await exportBundle(kb, system, bundle.package);
	const restored = decodePrimary(exported.entries.reverse());
	expect(JSON.stringify(restored)).toBe(JSON.stringify(archive));
	expect(await kb.verifyIntegrity()).toEqual([]);
	expect(await kb.search(system, "Secondary")).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ kind: "host", title: "Secondary NAS" }),
		]),
	);
});

it("keeps versioned, dated and oversized archive fields intact behind safe AKB headers", async () => {
	const kb = await store();
	const source = fixture();
	const tags = [
		"SMB3.1.1",
		"2026-12-24",
		"v2",
		"keep",
		"keep",
		"z".repeat(101),
		...Array.from(
			{ length: 110 },
			(_, i) => `tag${String.fromCharCode(0x4e00 + i)}`,
		),
	];
	const archive = parseKnowledgeArchive({
		...source,
		facts: [
			{ ...source.facts[0], title: "SMB3.1.1 share-final （old）", tags },
			{
				...source.facts[1],
				title: `${"x".repeat(499)}📦 archive 2026-12-24`,
			},
			{ ...source.facts[1], slug: "dated", title: "2026-12-24" },
		],
	});
	const bundle = primaryBundle(archive);
	const [share, long, dated] = bundle.entries.filter(
		(entry) => entry.kind === "article",
	);
	expect(share.title).toBe("SMB share final old");
	expect(share.tags).toHaveLength(100);
	expect(long.title).toBe("x".repeat(499));
	expect(dated.title).toBe("article");
	expect((await importBundle(kb, system, bundle)).result?.status).toBe(
		"published",
	);
	const exported = await exportBundle(kb, system, bundle.package);
	expect(JSON.stringify(decodePrimary(exported.entries))).toBe(
		JSON.stringify(archive),
	);
	expect((await importBundle(kb, system, bundle)).result).toBeNull();
	expect(await kb.search(system, "SMB")).toEqual(
		expect.arrayContaining([expect.objectContaining({ key: share.key })]),
	);
});

it("lists records published after the import without touching the shared index", () => {
	const archive = fixture();
	const { entries } = primaryBundle(archive);
	const [fact, second] = archive.facts;
	const added = primaryBundle({
		...archive,
		facts: [
			fact,
			second,
			{ ...second, slug: "zeta" },
			{ ...second, slug: "alpha" },
		],
	}).entries.filter((e) => !entries.some((old) => old.key === e.key));
	expect(added).toHaveLength(2);
	expect(
		decodePrimary([...added, ...entries]).facts.map((f) => f.slug),
	).toEqual(["upgrade-v2", "backup", "alpha", "zeta"]);
	const [host] = entries.filter((e) => e.kind === "host");
	host.data.provenance = { basis: "observed", run: "run-a" };
	expect(decodePrimary(entries)).toEqual(archive);
});

it("distinguishes absent collections, explicit empty arrays and an empty network", async () => {
	for (const inventory of [
		{},
		{ hosts: [], links: [], services: [], network: {} },
	]) {
		const kb = await store();
		const archive = parseKnowledgeArchive({ version: 1, inventory, facts: [] });
		const bundle = primaryBundle(archive);
		await importBundle(kb, system, bundle);
		const { entries } = await exportBundle(kb, system, bundle.package);
		expect(decodePrimary(entries)).toStrictEqual(archive);
	}
});

it("refuses incomplete, repeated and mismatched archive records", () => {
	const archive = fixture();
	const { entries } = primaryBundle(archive);
	expect(() => decodePrimary(entries.slice(1))).toThrow();
	expect(() => decodePrimary(entries.slice(0, -1))).toThrow();
	expect(() => decodePrimary([...entries, entries[0]])).toThrow();
	const host = entries.find((e) => e.kind === "host");
	if (!host) throw new Error("Expected fixture host");
	host.data.id = "changed";
	expect(() => decodePrimary(entries)).toThrow();
	const orphan = primaryBundle(archive).entries;
	const fact = orphan.find((e) => e.kind === "article");
	if (!fact) throw new Error("Expected fixture fact");
	fact.data.host = "absent";
	expect(() => decodePrimary(orphan)).toThrow();
	archive.facts.push(archive.facts[0]);
	expect(() => primaryBundle(archive)).toThrow();
});

it("supports typed additional kinds and requires owner review even for agent memory", async () => {
	const kb = await store();
	for (const kind of [
		"host",
		"service",
		"network",
		"link",
		"article",
		"device",
		"routine",
		"route",
		"provider_reading",
		"fact",
	]) {
		expect(kb.schema.kind(kind).identity.length).toBeGreaterThan(0);
		expect(() => kb.schema.check(kind, {})).toThrow();
	}
	const agent: Actor = {
		id: "bot",
		kind: "agent",
		audience: "internal",
		spaces: ["agent:bot", "main"],
	};
	const write = {
		reason: "Record a device",
		evidence: [{ type: "system" as const, ref: "device-probe" }],
		ops: [
			{
				op: "create" as const,
				key: "device.office",
				kind: "device" as const,
				title: "Office",
				data: { device_id: "office", name: "Office" },
			},
		],
	};
	expect(await kb.submit(agent, write)).toMatchObject({
		status: "pending",
		review_by: ["owner"],
	});
	expect(await kb.as(agent).remember("Verify the backup")).toMatchObject({
		status: "pending",
		review_by: ["owner"],
	});
	await expect(
		kb.submit({ ...agent, id: "reader", roles: ["reader"] }, write),
	).rejects.toMatchObject({ code: "DENIED" });
	expect(await kb.get(system, "device.office")).toBeNull();
});

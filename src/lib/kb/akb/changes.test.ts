import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Actor } from "@cleocode/akb-core";
import { assert, expect, it, onTestFinished } from "vitest";
import { parseKnowledgeArchive } from "../archive";
import { reviewPrimary, submitPrimary } from "./changes.server";
import {
	archiveDigest,
	openGeneration,
	prepareGeneration,
	readPrimary,
} from "./generation.server";
import { primaryBundle } from "./primary-mapping.server";

const owner: Actor = {
	id: "user:admin",
	kind: "human",
	roles: ["owner"],
	spaces: ["main"],
	audience: "internal",
};
const agent: Actor = {
	...owner,
	id: "agent-key:worker",
	kind: "agent",
	roles: [],
};
const reader: Actor = { ...owner, id: "user:member", roles: ["reader"] };

async function fixture() {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "ancharr-changes-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "primary.db");
	const source = parseKnowledgeArchive({
		version: 1,
		inventory: {
			owner: "Office",
			hosts: [
				{
					id: "NAS",
					name: "Storage",
					role: "server",
					ip: "192.0.2.5",
					hardware: { z: [1, null], a: 2 },
				},
				{ id: "nas", name: "Router", role: "gateway", ip: "192.0.2.6" },
			],
		},
		facts: [
			{
				slug: "backup",
				category: "runbook",
				title: "Backup",
				summary: "Nightly",
				content: "Check the disks.",
				tags: ["z", "a", "z"],
				hostId: "NAS",
			},
		],
	});
	const expected = archiveDigest(source);
	await prepareGeneration(file, source, expected);
	const kb = await openGeneration(file, expected);
	onTestFinished(() => kb.close());
	const archive = structuredClone(source);
	archive.facts[0].title = "Restore";
	delete archive.facts[0].tags;
	delete archive.facts[0].hostId;
	const article = primaryBundle(source).entries.find(
		(entry) => entry.kind === "article",
	)?.key;
	assert(article);
	return { kb, source, article, change: { jobId: "job-1", expected, archive } };
}

it("publishes exactly the changed entry and clears omitted fields and tags", async () => {
	const { kb, article, change } = await fixture();
	const result = await submitPrimary(kb, owner, change);
	expect(result.status).toBe("published");
	expect(result.citations).toHaveLength(1);
	const entry = await kb.get(owner, article);
	expect(entry).toMatchObject({ title: "Restore", tags: [], rev: 2 });
	expect(entry?.data).not.toHaveProperty("tags");
	expect(entry?.data).not.toHaveProperty("host");
	expect(JSON.stringify(await readPrimary(kb, reader))).toBe(
		JSON.stringify(change.archive),
	);
	expect(await kb.history(owner, "archive.index")).toHaveLength(1);
	await expect(submitPrimary(kb, owner, change)).rejects.toThrow();
	expect(await kb.head()).toBe(result.seq);
	expect(await kb.verifyIntegrity()).toEqual([]);
});

it("binds a single agent proposal to the job, author, complete archive and actual revisions", async () => {
	const { kb, source, article, change } = await fixture();
	const hosts = change.archive.inventory.hosts;
	assert(hosts);
	hosts[0].hardware = { a: 2, z: [1, null] };
	hosts.push({ id: "new", name: "Printer", role: "printer", ip: "192.0.2.7" });
	const first = await submitPrimary(kb, agent, change);
	expect(first).toMatchObject({
		status: "pending",
		reviews_needed: 1,
		review_by: ["owner"],
	});
	expect(await submitPrimary(kb, agent, change)).toMatchObject({
		id: first.id,
		status: "pending",
	});
	const other = structuredClone(change);
	other.archive.facts[0].title = "Other title";
	await expect(submitPrimary(kb, agent, other)).rejects.toThrow();
	expect(await readPrimary(kb, reader)).toEqual(source);
	const [pending] = await kb.pending(owner);
	// The changed host, the new one and the fact. The shared index stays out of it.
	expect(pending.ops.map((op) => op.op)).toEqual([
		"update",
		"create",
		"update",
	]);
	const review = {
		...change,
		changeId: first.id,
		authorId: agent.id,
		decision: "approve" as const,
	};
	for (const bad of [
		{ jobId: "job-2" },
		{ authorId: "wrong" },
		{ changeId: "wrong" },
		{ expected: "a".repeat(64) },
		{ archive: other.archive },
	]) {
		await expect(
			reviewPrimary(kb, owner, { ...review, ...bad }),
		).rejects.toThrow();
	}
	for (const bad of [
		{ jobId: "job-2" },
		{ authorId: "wrong" },
		{ changeId: "wrong" },
	])
		await expect(
			reviewPrimary(kb, owner, { ...review, ...bad, decision: "reject" }),
		).rejects.toThrow();
	for (const actor of [reader, agent, { ...owner, id: agent.id }])
		await expect(reviewPrimary(kb, actor, review)).rejects.toThrow();
	expect(await kb.pending(owner)).toHaveLength(1);
	const approved = await reviewPrimary(kb, owner, review);
	expect(approved.status).toBe("published");
	expect(JSON.stringify(await readPrimary(kb, reader))).toBe(
		JSON.stringify(change.archive),
	);
	expect(await kb.history(owner, article)).toContainEqual(
		expect.objectContaining({
			changeset: first.id,
			author: agent.id,
			approved_by: [owner.id],
			run: change.jobId,
		}),
	);
	await expect(reviewPrimary(kb, owner, review)).rejects.toThrow();
	expect(await kb.head()).toBe(approved.seq);
	expect(await kb.verifyIntegrity()).toEqual([]);
});

it("approves a pending review after unrelated writes and on exactly its own entries", async () => {
	const { kb, source, article, change } = await fixture();
	change.archive.facts.push({ ...source.facts[0], slug: "alerts" });
	const pending = await submitPrimary(kb, agent, change);
	const latest = structuredClone(source);
	latest.inventory.owner = "Family";
	latest.inventory.hosts?.push({
		id: "ap",
		name: "Access point",
		role: "wifi",
		ip: "192.0.2.9",
	});
	latest.facts.push({ ...source.facts[0], slug: "zones" });
	await submitPrimary(kb, owner, {
		...change,
		jobId: "owner-edit",
		archive: latest,
	});
	const current = await readPrimary(kb, owner);
	const merged = structuredClone(current);
	merged.facts[0] = change.archive.facts[0];
	merged.facts.push(change.archive.facts[1]);
	const review = {
		jobId: change.jobId,
		expected: archiveDigest(current),
		archive: merged,
		changeId: pending.id,
		authorId: agent.id,
		decision: "approve" as const,
	};
	const extra = structuredClone(merged);
	extra.inventory.owner = "Smuggled";
	await expect(
		reviewPrimary(kb, owner, { ...review, archive: extra }),
	).rejects.toThrow();
	expect((await reviewPrimary(kb, owner, review)).status).toBe("published");
	const saved = await readPrimary(kb, reader);
	expect(saved.inventory).toEqual(latest.inventory);
	expect(saved.facts.map((f) => f.slug)).toEqual(["backup", "alerts", "zones"]);
	expect(saved.facts[0].title).toBe("Restore");
	expect(await kb.history(owner, article)).toHaveLength(2);
	expect(await kb.history(owner, "archive.index")).toHaveLength(1);
	expect(await kb.verifyIntegrity()).toEqual([]);
});

it("refuses stale approval after the owner edits the same entry and lets the owner dismiss it", async () => {
	const { kb, source, change } = await fixture();
	const pending = await submitPrimary(kb, agent, change);
	const latest = structuredClone(source);
	latest.facts[0].summary = "Weekly";
	const result = await submitPrimary(kb, owner, {
		...change,
		jobId: "owner-edit",
		archive: latest,
	});
	const merged = structuredClone(change.archive);
	merged.facts[0].summary = "Weekly";
	const review = {
		...change,
		expected: archiveDigest(latest),
		archive: merged,
		changeId: pending.id,
		authorId: agent.id,
	};
	await expect(
		reviewPrimary(kb, owner, { ...review, decision: "approve" }),
	).rejects.toThrow();
	expect(
		await reviewPrimary(kb, owner, { ...review, decision: "reject" }),
	).toMatchObject({ status: "rejected" });
	expect(await kb.head()).toBe(result.seq);
	expect(await readPrimary(kb, reader)).toEqual(latest);
	expect(await kb.pending(owner)).toEqual([]);
});

it("does not approve an unrelated pending operation carrying a copy of the job evidence", async () => {
	const { kb, source, change } = await fixture();
	await submitPrimary(kb, agent, change);
	const [{ reason, evidence }] = await kb.pending(owner);
	const fake = await kb.submit(agent, {
		reason,
		evidence,
		ops: [
			{
				op: "update",
				key: "network.primary",
				base: 1,
				set: { data: { owner: "Another" } },
			},
		],
	});
	await expect(
		reviewPrimary(kb, owner, {
			...change,
			authorId: agent.id,
			changeId: fake.id,
			decision: "approve",
		}),
	).rejects.toThrow();
	expect(await readPrimary(kb, reader)).toEqual(source);
});

it("rejects readers, out-of-scope actors, empty changes, deletes and lossy data before publication", async () => {
	const { kb, source, change } = await fixture();
	const head = await kb.head();
	for (const actor of [
		reader,
		{ ...agent, roles: ["reader"] },
		{ ...owner, roles: [] },
		{ ...owner, spaces: ["other"] },
		{ ...owner, kind: "system" as const },
	])
		await expect(submitPrimary(kb, actor, change)).rejects.toThrow();
	for (const archive of [
		source,
		{ ...source, facts: [] },
		{ ...source, inventory: { ...source.inventory, owner: "private\ud800" } },
		{ ...source, facts: [...source.facts, ...source.facts] },
	])
		await expect(
			submitPrimary(kb, owner, { ...change, archive }),
		).rejects.toThrow();
	expect(await kb.head()).toBe(head);
	expect(await kb.pending(owner)).toEqual([]);
	expect(await readPrimary(kb, owner)).toEqual(source);
});

it("refuses a superseded base even when the archive returns to identical content", async () => {
	const { kb, source, change } = await fixture();
	const pending = await submitPrimary(kb, agent, change);
	const updated = structuredClone(source);
	updated.facts[0].title = "Revised";
	await submitPrimary(kb, owner, {
		...change,
		jobId: "edit",
		archive: updated,
	});
	await submitPrimary(kb, owner, {
		jobId: "restore",
		expected: archiveDigest(updated),
		archive: source,
	});
	// The content is identical again, but the fact's own revision has moved on.
	const review = { ...change, authorId: agent.id, changeId: pending.id };
	await expect(
		reviewPrimary(kb, owner, { ...review, decision: "approve" }),
	).rejects.toThrow();
	expect(
		await reviewPrimary(kb, owner, { ...review, decision: "reject" }),
	).toMatchObject({ status: "rejected" });
	expect(await readPrimary(kb, reader)).toEqual(source);
});

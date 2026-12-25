import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { Provider, Reading, ReadingItem } from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testOrigin,
	testProof,
} from "#/lib/test-auth";
import { buildFindingEvidence, type FindingRecord } from "./evidence";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

const title = "Example Film (2024)";
const hour = 60 * 60_000;

/** Isolated temp DB and KB with synthetic readings and keys; fetch rejects so nothing reaches the network. */
async function setup() {
	vi.resetModules();
	stubAuth();
	const fetch = vi.fn(() => Promise.reject(new Error("network disabled")));
	vi.stubGlobal("fetch", fetch);
	const dir = mkdtempSync(join(tmpdir(), "ancharr-evidence-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	const schema = await import("#/db/schema");
	const engine = await import("./engine.server");
	const tools = await import("#/lib/mcp/tools");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const save = (
		id: string,
		driver: string,
		baseUrl: string,
		reading: Reading,
	) =>
		db
			.insert(schema.providers)
			.values({
				id,
				kind: "media",
				driver,
				name: id,
				baseUrl,
				configJson: JSON.stringify({ reading }),
			})
			.run();
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const asOwner = <T>(work: () => T) =>
		runAsSignedInUser({ user: { id: "u-admin" } }, work);
	const approve = async (name: string, input: unknown) => {
		const { job } = await asOwner(() => tools.invokeAction(name, input, "ui"));
		if (!job) throw new Error("Expected a proposal");
		expect(
			(
				await asOwner(async () =>
					tools.approveProposal(
						job.id,
						job.planHash,
						await testProof("approve"),
					),
				)
			).status,
		).toBe("succeeded");
	};
	await approve("kb_add_device", {
		deviceName: "Media NAS",
		hostId: "media-nas",
		ip: "192.0.2.10",
		adminPort: 5001,
	});
	await approve("kb_add_service", {
		serviceName: "Downloads",
		serviceId: "downloads",
		hostId: "media-nas",
		port: 8080,
		category: "Downloads",
	});
	const now = Date.now();
	save("Downloads", "sabnzbd", "http://192.0.2.10:8080", {
		ok: true,
		checkedAt: new Date(now).toISOString(),
		detail: "1 transfer",
		items: [
			{
				id: "t1",
				name: title,
				kind: "transfer",
				status: "Stalled",
				progress: 42,
			},
		],
	});
	save("Requests", "overseerr", "http://192.0.2.11:5055", {
		ok: true,
		checkedAt: new Date(now - 30 * hour).toISOString(),
		detail: "1 request",
		items: [{ id: "r9", name: title, kind: "request", status: "Processing" }],
	});
	const rpc = (key: string, id: number, method: string, params: unknown) => {
		const headers = sessionHeaders(key);
		headers.set("Authorization", `Bearer ${key}`);
		return handleMcpRequest(
			new Request(`${testOrigin}/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
			}),
		);
	};
	const audit = () =>
		db
			.select()
			.from(schema.auditLog)
			.all()
			.filter((row) => row.actor === "mcp")
			.map((row) => ({ action: row.action, outcome: row.outcome }));
	const pending = () =>
		db
			.select()
			.from(schema.jobs)
			.all()
			.filter((row) => row.status === "pending");
	return { db, schema, engine, tools, rpc, audit, pending, fetch, asOwner };
}

it("gives Hub AI and MCP the same sourced evidence, then records a reviewed note only after owner approval", async () => {
	const { engine, tools, rpc, audit, pending, fetch, asOwner } = await setup();
	await engine.runRoutines(["stalled-downloads"], "manual");
	const [finding] = engine.listFindings();
	expect(finding).toMatchObject({ routine: "stalled-downloads" });
	const runs = engine.listRuns().length;

	// Read: equivalent for both agents, with sources, freshness, links and unknowns.
	const read = async (actor: "hub-ai" | "mcp") =>
		(
			await tools.invokeAction(
				"finding_evidence",
				{ fingerprint: finding.fingerprint },
				actor,
			)
		).result as Record<string, any>;
	const evidence = await read("hub-ai");
	expect(await read("mcp")).toEqual(evidence);
	expect(evidence).toMatchObject({
		sources: [{ name: "Downloads", driver: "sabnzbd", freshness: "Working" }],
		observed: { kind: "transfer", status: "Stalled", progress: 42 },
		links: [
			{ type: "service", id: "downloads", certainty: "exact" },
			{ type: "host", id: "media-nas", certainty: "exact" },
			{
				type: "request",
				id: "r9",
				certainty: "possible",
				reason: "Same title only (Processing, reading is out of date)",
			},
		],
		notes: [],
		proposal: { action: "kb_record_fact" },
	});
	expect(evidence.unknowns).toEqual([]);
	const input = evidence.proposal.input;
	expect(input).toMatchObject({
		category: "caveat",
		confidence: "inferred",
		serviceId: "downloads",
	});
	expect(input.content).toContain("nothing was changed on the download client");
	expect(engine.listRuns()).toHaveLength(runs);

	// A read-only key cannot propose; the denial is audited and nothing is queued.
	const denied = await rpc(testMcpKeys.read, 1, "tools/call", {
		name: "kb_record_fact",
		arguments: input,
	});
	expect(denied.status).toBe(403);
	expect(audit()).toContainEqual({
		action: "kb_record_fact",
		outcome: "denied",
	});
	expect(pending()).toEqual([]);

	// Proposal: queued for the owner, not saved.
	const proposed = await rpc(testMcpKeys.propose, 2, "tools/call", {
		name: "kb_record_fact",
		arguments: input,
	});
	expect(proposed.status).toBe(200);
	expect(engine.readBriefing().approvals).toBe(1);
	const [approval] = pending();
	expect(approval).toMatchObject({ action: "kb_record_fact", actor: "mcp" });
	expect((await read("mcp")).notes).toEqual([]);

	// Approval: the owner approves the exact plan; it is journaled and becomes visible.
	expect(
		(
			await asOwner(async () =>
				tools.approveProposal(
					approval.id,
					approval.planHash,
					await testProof("approve"),
				),
			)
		).status,
	).toBe("succeeded");
	const after = await read("hub-ai");
	expect(after.notes).toEqual([{ slug: approval.target, title: input.title }]);
	expect(after.proposal).toBeUndefined();
	expect(audit()).toContainEqual({ action: "kb_record_fact", outcome: "ok" });
	expect(fetch).not.toHaveBeenCalled();
});

it("names what is unknown instead of guessing", async () => {
	const { engine, tools, db, schema } = await setup();
	await engine.runRoutines(["stalled-downloads"], "manual");
	const [finding] = engine.listFindings();
	// The transfer finishes and the request source goes stale before the next check.
	db.update(schema.providers)
		.set({
			configJson: JSON.stringify({
				reading: {
					ok: true,
					checkedAt: new Date(Date.now() - 3 * 24 * hour).toISOString(),
					detail: "0 transfers",
					items: [],
				},
			}),
		})
		.run();
	const evidence = (
		await tools.invokeAction(
			"finding_evidence",
			{ fingerprint: finding.fingerprint },
			"mcp",
		)
	).result as Record<string, any>;
	expect(evidence.observed).toBeUndefined();
	expect(evidence.proposal).toBeUndefined();
	expect(evidence.unknowns).toEqual(
		expect.arrayContaining([
			expect.stringMatching(/^Downloads: /),
			expect.stringMatching(/^Not in the latest reading/),
		]),
	);
	await expect(
		tools.invokeAction("finding_evidence", { fingerprint: "nope" }, "mcp"),
	).rejects.toMatchObject({ status: 404 });
});

const providerOf = (
	name: string,
	baseUrl: string,
	items: ReadingItem[],
	checkedAt = new Date().toISOString(),
): Provider => ({
	id: name,
	driver: "sabnzbd",
	name,
	baseUrl,
	updatedAt: checkedAt,
	reading: { ok: true, checkedAt, detail: "ok", items },
});
const record = (over: Partial<FindingRecord> = {}): FindingRecord => ({
	fingerprint: "stalled-downloads:item:t1:stuck",
	routine: "stalled-downloads",
	severity: "warning",
	title: "x",
	detail: "",
	subject: { type: "item", id: "t1", name: "x" },
	source: "Downloads check at 2026-01-01T00:00:00.000Z",
	ask: "?",
	status: "open",
	firstSeen: "2026-01-01T00:00:00.000Z",
	lastSeen: "2026-01-01T00:00:00.000Z",
	...over,
});
const archiveOf = (
	services: NonNullable<KnowledgeArchive["inventory"]["services"]> = [],
): KnowledgeArchive => ({ version: 1, inventory: { services }, facts: [] });
const stalledItem: ReadingItem = {
	id: "t1",
	name: title,
	kind: "transfer",
	status: "Stalled",
	progress: 10,
};

it("keeps inventory and journal findings off the connection list and reads every Docker source", () => {
	const kb = buildFindingEvidence(
		record({
			routine: "inventory-gaps" as never,
			source: "Knowledge base hosts",
			subject: { type: "host", id: "h", name: "h" },
		}),
		[],
		archiveOf(),
	);
	expect(kb.sources).toEqual([]);
	expect(kb.unknowns).toEqual([]);
	const now = new Date().toISOString();
	const docker = buildFindingEvidence(
		record({
			source: `One check at ${now}; Two check at ${now}; Gone check at ${now}`,
			subject: { type: "service", id: "docker", name: "Docker" },
		}),
		[
			providerOf("One", "http://192.0.2.1:2375", []),
			providerOf("Two", "http://192.0.2.2:2375", []),
		],
		archiveOf(),
	);
	expect(docker.sources.map((source) => source.name)).toEqual(["One", "Two"]);
	expect(docker.unknowns).toEqual([
		"A connection that reported this is no longer saved.",
	]);
});

it("treats a different URL path on the same address as possible, never exact", () => {
	const evidence = buildFindingEvidence(
		record(),
		[providerOf("Downloads", "http://192.0.2.10:8080/sab", [stalledItem])],
		archiveOf([
			{
				id: "other",
				name: "Other app",
				category: "Apps",
				ip: "192.0.2.10",
				port: 8080,
				url: "http://192.0.2.10:8080/other",
			},
		]),
	);
	expect(evidence.links).toEqual([
		expect.objectContaining({
			id: "other",
			certainty: "possible",
			reason: "Same address (192.0.2.10:8080), different path",
		}),
	]);
	expect(evidence.proposal?.input).not.toHaveProperty("serviceId");
});

it("bounds links in the evidence and the proposed note, and skips empty titles", () => {
	const requests = Array.from({ length: 15 }, (_, index) =>
		providerOf(`Requests ${index}`, `http://192.0.2.${20 + index}:5055`, [
			{ id: `r${index}`, name: title, kind: "request", status: "Processing" },
		]),
	);
	const evidence = buildFindingEvidence(
		record(),
		[
			providerOf("Downloads", "http://192.0.2.10:8080", [stalledItem]),
			...requests,
		],
		archiveOf(),
	);
	expect(evidence.links).toHaveLength(10);
	const content = String(evidence.proposal?.input.content);
	expect(content.match(/^Linked /gm)).toHaveLength(10);
	expect(content).toContain("5 more possible links not listed.");

	const blank = { ...stalledItem, name: "!!!" };
	const empty = buildFindingEvidence(
		record(),
		[
			providerOf("Downloads", "http://192.0.2.10:8080", [blank]),
			providerOf("Requests", "http://192.0.2.11:5055", [
				{ id: "r", name: "???", kind: "request", status: "Processing" },
			]),
		],
		archiveOf(),
	);
	expect(empty.links).toEqual([]);
});

it("offers no stalled note once a finding is resolved or the transfer has completed", () => {
	const downloads = (item: ReadingItem) => [
		providerOf("Downloads", "http://192.0.2.10:8080", [item]),
	];
	expect(
		buildFindingEvidence(record(), downloads(stalledItem), archiveOf())
			.proposal,
	).toBeDefined();
	expect(
		buildFindingEvidence(
			record({ status: "resolved" }),
			downloads(stalledItem),
			archiveOf(),
		).proposal,
	).toBeUndefined();
	expect(
		buildFindingEvidence(
			record(),
			downloads({ ...stalledItem, status: "Completed", progress: 100 }),
			archiveOf(),
		).proposal,
	).toBeUndefined();
	expect(
		buildFindingEvidence(
			record(),
			downloads({ ...stalledItem, progress: 100 }),
			archiveOf(),
		).proposal,
	).toBeUndefined();
});

it("serves the same evidence to signed-in members on the routines read route, without the agent proposal", async () => {
	const { engine, tools } = await setup();
	const { handleRoutinesRequest } = await import("./http.server");
	await engine.runRoutines(["stalled-downloads"], "manual");
	const [finding] = engine.listFindings();
	const get = (query: string, session = "member") =>
		handleRoutinesRequest(
			new Request(`${testOrigin}/api/routines?evidence=${query}`, {
				headers: sessionHeaders(session, testOrigin),
			}),
		);
	const response = await get(encodeURIComponent(finding.fingerprint));
	expect(response.status).toBe(200);
	const { evidence } = (await response.json()) as {
		evidence: Record<string, unknown>;
	};
	const { proposal, ...shared } = (
		await tools.invokeAction(
			"finding_evidence",
			{ fingerprint: finding.fingerprint },
			"hub-ai",
		)
	).result as Record<string, unknown>;
	expect(proposal).toBeDefined();
	expect(evidence).toEqual(shared);
	expect((await get("missing")).status).toBe(404);
	expect((await get("")).status).toBe(400);
	expect((await get("x", "anonymous")).status).toBe(401);
});

it("finds an older open finding by its fingerprint even behind many newer rows", async () => {
	const { engine, tools, db, schema } = await setup();
	await engine.runRoutines(["stalled-downloads"], "manual");
	const [finding] = engine.listFindings();
	const later = new Date(Date.now() + 60_000);
	const [row] = db.select().from(schema.findings).all();
	db.insert(schema.findings)
		.values(
			Array.from({ length: 600 }, (_, index) => ({
				...row,
				fingerprint: `custom:item:x${index}:stuck`,
				status: "resolved" as const,
				lastSeen: later,
			})),
		)
		.run();
	const evidence = (
		await tools.invokeAction(
			"finding_evidence",
			{ fingerprint: finding.fingerprint },
			"mcp",
		)
	).result as { finding: { fingerprint: string } };
	expect(evidence.finding.fingerprint).toBe(finding.fingerprint);
});

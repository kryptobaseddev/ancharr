import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, expect, it, onTestFinished, vi } from "vitest";
import { testProof } from "#/lib/test-auth";
import { parseKnowledgeArchive } from "../archive";
import { createGeneration } from "./activation.server";

const source = parseKnowledgeArchive({ version: 1, inventory: {}, facts: [] });
const fact = {
	title: "Backup notes",
	category: "storage",
	summary: "Check backups",
	content: "Verify restores monthly.",
};
const device = { hostId: "nas", deviceName: "Test storage", ip: "192.0.2.10" };
type Job = { id: string; planHash: string };

afterEach(() => vi.unstubAllEnvs());

async function boot() {
	vi.resetModules();
	const { sqlite } = await import("#/db");
	const { auth, authReady } = await import("#/lib/better-auth.server");
	await authReady;
	const runtime = await import("./runtime.server");
	const tools = await import("#/lib/mcp/tools");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const { listJobs } = await import("#/lib/actions/journal.server");
	const { exportKnowledgeBase } = await import("../engine.server");
	async function stop() {
		await runtime.closePrimary();
		if (sqlite.open) sqlite.close();
	}
	onTestFinished(stop);
	const as = <T>(id: string, fn: () => T) =>
		runAsSignedInUser({ user: { id } }, fn);
	const stats = () =>
		runtime.withPrimary(async ({ kb }) => ({
			head: await kb.head(),
			pending: await kb.pending({
				id: "user:observer",
				kind: "human",
				roles: ["owner"],
				audience: "internal",
				spaces: ["main"],
			}),
		}));
	return {
		auth,
		sqlite,
		tools,
		as,
		stop,
		stats,
		listJobs,
		exportKnowledgeBase,
	};
}

async function fixture() {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "ancharr-review-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	const dbPath = path.join(dir, "ancharr.db");
	const kbDir = path.join(dir, "kb");
	vi.stubEnv("DATABASE_URL", dbPath);
	vi.stubEnv("ANCHARR_KB_DIR", kbDir);
	vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3077");
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	fs.mkdirSync(kbDir);
	vi.resetModules();
	const { sqlite } = await import("#/db");
	await createGeneration(dbPath, sqlite, source);
	sqlite.close();
	const app = await boot();
	const account = async (role: "user" | "admin") =>
		(
			await app.auth.api.createUser({
				body: { name: role, email: `${role}@example.test`, role },
			})
		).user.id;
	const owner = await account("admin");
	const reader = await account("user");
	const key = async (propose = true) =>
		(
			await app.auth.api.createApiKey({
				body: {
					name: "fixture",
					userId: owner,
					expiresIn: 86400,
					permissions: { mcp: propose ? ["read", "propose"] : ["read"] },
				},
			})
		).id;
	async function propose(
		name: string,
		input: unknown,
		actor: "ui" | "hub-ai" | "mcp",
		issuer?: string,
	) {
		const invoke = () => app.tools.invokeAction(name, input, actor, issuer);
		const { job } = await (actor === "mcp" ? invoke() : app.as(owner, invoke));
		assert(job);
		return job;
	}
	const approve = (job: Job) =>
		app.as(owner, async () =>
			app.tools.approveProposal(
				job.id,
				job.planHash,
				await testProof("approve"),
			),
		);
	return { ...app, owner, reader, key, propose, approve };
}

it("holds the scoped agent pending across restart, claims once, and replays only the verified receipt", async () => {
	const first = await fixture();
	const key = await first.key();
	const job = await first.propose("kb_record_fact", fact, "mcp", key);
	const action = first.tools.agentActions.find(
		(a) => a.name === "kb_record_fact",
	);
	assert(action);
	// Simulate a crash after the durable AKB submit and before its local audit link.
	first.sqlite.prepare("DELETE FROM audit_log WHERE target=?").run(job.id);
	const ref = await first.tools.invokeTool(action, fact, "mcp", key);
	expect(ref).toEqual({
		id: job.id,
		status: "pending",
		target: "backup-notes",
		expiresAt: job.expiresAt.toISOString(),
	});
	expect(first.listJobs()).toHaveLength(1);
	const before = await first.stats();
	expect(before.pending).toMatchObject([
		{ author: `agent-key:${key}`, reason: `Ancharr knowledge job ${job.id}` },
	]);
	expect(await first.exportKnowledgeBase()).toEqual(source);
	await first.stop();
	const second = await boot();
	const approve = (hash = job.planHash) =>
		second.as(first.owner, async () =>
			second.tools.approveProposal(job.id, hash, await testProof("approve")),
		);
	await expect(approve("0".repeat(64))).rejects.toMatchObject({ status: 409 });
	expect(await second.stats()).toEqual(before);
	const [a, b] = await Promise.all([approve(), approve()]);
	expect(a).toEqual(b);
	expect(a).toMatchObject({
		status: "succeeded",
		result: { slug: "backup-notes", title: fact.title },
	});
	expect(a.steps.filter((s) => s.name === "akb")).toMatchObject([
		{ resourceId: before.pending[0].id, status: "published" },
	]);
	expect((await second.exportKnowledgeBase()).facts).toMatchObject([
		{ ...fact, source: "agent" },
	]);
	const after = await second.stats();
	expect(after.pending).toEqual([]);
	expect(after.head).toBeGreaterThan(before.head);
	expect(a.steps.find((s) => s.name === "akb.sequence")?.resourceId).toBe(
		String(after.head),
	);
	await second.stop();
	const third = await boot();
	expect(
		await third.as(first.owner, async () =>
			third.tools.approveProposal(
				job.id,
				job.planHash,
				await testProof("approve"),
			),
		),
	).toEqual(a);
	expect(await third.stats()).toEqual(after);
});

it("keeps refused submissions non-runnable and retries only the original intent", async () => {
	const t = await fixture();
	const changes = await import("./changes.server");
	const submit = vi
		.spyOn(changes, "submitPrimary")
		.mockRejectedValueOnce(new Error("refused"));
	try {
		await expect(
			t.propose("kb_record_fact", fact, "hub-ai"),
		).rejects.toMatchObject({ status: 500 });
		const [job] = t.listJobs();
		expect(job.status).toBe("unverified");
		await expect(t.approve(job)).rejects.toMatchObject({ status: 409 });
		expect((await t.stats()).pending).toEqual([]);
		const retry = await t.propose("kb_record_fact", fact, "hub-ai");
		expect(retry).toMatchObject({
			id: job.id,
			planHash: job.planHash,
			status: "pending",
		});
		expect((await t.stats()).pending).toHaveLength(1);
		expect(await t.exportKnowledgeBase()).toEqual(source);
	} finally {
		submit.mockRestore();
	}
});

it("recovers a lost local receipt after restart without a second change", async () => {
	const first = await fixture();
	const key = await first.key();
	first.sqlite.exec(`CREATE TEMP TRIGGER interrupt_link BEFORE INSERT ON audit_log
		WHEN NEW.actor='mcp' AND NEW.outcome='ok' BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
	await expect(
		first.propose("kb_record_fact", fact, "mcp", key),
	).rejects.toMatchObject({ status: 500 });
	const [job] = first.listJobs();
	expect(job.status).toBe("unverified");
	const before = await first.stats();
	expect(before.pending).toHaveLength(1);
	await first.stop();
	const next = await boot();
	await expect(
		next.as(first.owner, async () =>
			next.tools.approveProposal(
				job.id,
				job.planHash,
				await testProof("approve"),
			),
		),
	).rejects.toMatchObject({ status: 409 });
	const retried = await next.tools.invokeAction(
		"kb_record_fact",
		fact,
		"mcp",
		key,
	);
	expect(retried.job).toMatchObject({
		id: job.id,
		planHash: job.planHash,
		status: "pending",
	});
	expect(next.listJobs()).toHaveLength(1);
	expect(await next.stats()).toEqual(before);
	expect(await next.exportKnowledgeBase()).toEqual(source);
});

async function ownerCookie(t: Awaited<ReturnType<typeof boot>>) {
	const user = {
		email: "signed@example.test",
		password: "synthetic-ancharr-owner-42",
	};
	await t.auth.api.createUser({
		body: { ...user, name: "Signed in", role: "admin" },
	});
	const response = await t.auth.api.signInEmail({
		body: user,
		asResponse: true,
	});
	return response.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
}

it("allows only explicit owner rejection after a failed final flip, even after restart and expiry", async () => {
	const first = await fixture();
	first.sqlite.exec(`CREATE TEMP TRIGGER interrupt_flip BEFORE UPDATE OF status ON jobs
		WHEN OLD.status='unverified' AND NEW.status='pending'
		BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
	await expect(
		first.propose("kb_record_fact", fact, "hub-ai"),
	).rejects.toMatchObject({ status: 500 });
	const [job] = first.listJobs();
	expect(job.status).toBe("unverified");
	const before = await first.stats();
	expect(before.pending).toHaveLength(1);
	await first.stop();

	const t = await boot();
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const cookie = await ownerCookie(t);
	const request = (body?: unknown) =>
		handleActionRequest(
			new Request("http://localhost:3077/api/actions", {
				method: body ? "POST" : "GET",
				headers: {
					"Content-Type": "application/json",
					Origin: "http://localhost:3077",
					Cookie: cookie,
					"X-Ancharr-Expected-Organization": "home",
				},
				body: JSON.stringify(body),
			}),
		);
	const decision = { reject: job.id, planHash: job.planHash };
	await expect(
		t.as(first.owner, () =>
			t.tools.invokeAction("kb_record_fact", fact, "hub-ai"),
		),
	).rejects.toMatchObject({ status: 409 });
	await expect(
		t.as(first.reader, async () =>
			t.tools.rejectPrimaryProposal(
				job.id,
				job.planHash,
				await testProof("approve"),
			),
		),
	).rejects.toMatchObject({ status: 403 });
	expect(
		(await request({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(
		(await request({ ...decision, planHash: "0".repeat(64) })).status,
	).toBe(409);
	expect(await t.stats()).toEqual(before);
	expect(t.listJobs()).toEqual([job]);

	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(job.expiresAt.getTime() + 1000);
		expect((await (await request()).json()).jobs).toMatchObject([
			{ id: job.id, status: "unverified", canReject: true },
		]);
		const response = await request(decision);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			job: { status: "failed", result: { rejected: true } },
		});
		expect((await request(decision)).status).toBe(409);
		expect(
			(await request({ approve: job.id, planHash: job.planHash })).status,
		).toBe(409);
	} finally {
		vi.useRealTimers();
	}
	await t.stop();
	const last = await boot();
	expect(await last.stats()).toEqual({ head: before.head, pending: [] });
	expect(await last.exportKnowledgeBase()).toEqual(source);
	const [receipt] = last.listJobs();
	expect(receipt.status).toBe("failed");
	expect(receipt.steps.filter((s) => s.name === "akb")).toMatchObject([
		{ status: "rejected", resourceId: before.pending[0].id },
	]);
	expect(
		last.sqlite
			.prepare(
				"SELECT user_id FROM audit_log WHERE action='actions.reject' AND target=? AND outcome='ok'",
			)
			.all(job.id),
	).toHaveLength(1);
});

it("quarantines an interrupted key submission if the actor, operations or durable proof differ", async () => {
	const t = await fixture();
	const key = await t.key();
	const other = await t.key();
	t.sqlite.exec(`CREATE TEMP TRIGGER interrupt_flip BEFORE UPDATE OF status ON jobs
		WHEN OLD.status='unverified' AND NEW.status='pending' BEGIN SELECT RAISE(IGNORE); END`);
	await expect(
		t.propose("kb_record_fact", fact, "mcp", key),
	).rejects.toMatchObject({ status: 409 });
	const [job] = t.listJobs();
	const before = await t.stats();
	expect(before.pending).toHaveLength(1);
	const reject = () =>
		t.as(t.owner, async () =>
			t.tools.rejectPrimaryProposal(
				job.id,
				job.planHash,
				await testProof("approve"),
			),
		);
	const issuer = t.sqlite.prepare("UPDATE jobs SET agent_key_id=? WHERE id=?");
	issuer.run(other, job.id);
	await expect(reject()).rejects.toMatchObject({ status: 409 });
	issuer.run(key, job.id);
	const { withPrimary } = await import("./runtime.server");
	const pending = await withPrimary(async ({ kb }) =>
		vi
			.spyOn(kb, "pending")
			.mockResolvedValueOnce([{ ...before.pending[0], ops: [] }]),
	);
	try {
		await expect(reject()).rejects.toMatchObject({ status: 409 });
	} finally {
		pending.mockRestore();
	}
	t.sqlite
		.prepare(
			"DELETE FROM job_steps WHERE job_id=? AND name='akb.submit' AND status='pending'",
		)
		.run(job.id);
	await expect(reject()).rejects.toMatchObject({ status: 409 });
	await expect(t.approve(job)).rejects.toMatchObject({ status: 409 });
	t.sqlite.exec("DROP TRIGGER interrupt_flip");
	await expect(
		t.propose("kb_record_fact", fact, "mcp", key),
	).rejects.toMatchObject({ status: 409 });
	expect(t.listJobs()).toMatchObject([{ id: job.id, status: "unverified" }]);
	expect(await t.stats()).toEqual(before);
	expect(await t.exportKnowledgeBase()).toEqual(source);
});

it("reviews signed-in Hub AI and explicit owner devices, network and services through the registry", async () => {
	const t = await fixture();
	const job = await t.propose("kb_add_device", device, "hub-ai");
	expect((await t.stats()).pending).toMatchObject([
		{ author: `hub-ai:${t.owner}` },
	]);
	expect((await t.approve(job)).result).toEqual({
		id: "nas",
		ip: device.ip,
		status: "unverified",
	});
	const network = await t.propose(
		"kb_set_network",
		{ zone: "home.arpa" },
		"ui",
	);
	expect(network.input).toEqual({ zone: "home.arpa" });
	expect((await t.stats()).pending).toEqual([]);
	expect((await t.approve(network)).result).toEqual({
		zone: "home.arpa",
		ingress: null,
	});
	const service = await t.propose(
		"kb_add_service",
		{
			serviceId: "media",
			serviceName: "Media",
			hostId: "nas",
			port: 8080,
			category: "Media",
		},
		"hub-ai",
	);
	expect((await t.approve(service)).result).toEqual({
		id: "media",
		host: "nas",
		url: "http://192.0.2.10:8080",
	});
	expect((await t.exportKnowledgeBase()).inventory).toMatchObject({
		domain: "home.arpa",
		hosts: [{ id: "nas" }],
		services: [{ id: "media", host: "nas" }],
	});
});

it("denies forged identity, readers, revoked issuers, and expired journal entries", async () => {
	const t = await fixture();
	const read = await t.key(false);
	for (const call of [
		t.tools.invokeAction("kb_record_fact", fact, "ui"),
		t.tools.invokeAction("kb_record_fact", fact, "hub-ai"),
		t.tools.invokeAction("kb_record_fact", fact, "mcp"),
		t.tools.invokeAction("kb_record_fact", fact, "mcp", read),
		t.as(t.reader, () => t.tools.invokeAction("kb_record_fact", fact, "ui")),
	])
		await expect(call).rejects.toMatchObject({ status: 403 });
	await expect(
		t.propose(
			"kb_record_fact",
			{ ...fact, actor: "ui", issuer: "owner" },
			"hub-ai",
		),
	).rejects.toMatchObject({ status: 400 });
	expect(t.listJobs()).toEqual([]);
	const key = await t.key();
	const job = await t.propose("kb_record_fact", fact, "mcp", key);
	await expect(
		t.tools.approveProposal(job.id, job.planHash, await testProof("approve")),
	).rejects.toMatchObject({ status: 403 });
	await expect(
		t.as(t.reader, async () =>
			t.tools.approveProposal(job.id, job.planHash, await testProof("approve")),
		),
	).rejects.toMatchObject({ status: 403 });
	expect(t.listJobs()[0].status).toBe("pending");
	t.sqlite.prepare("DELETE FROM apikey WHERE id=?").run(key);
	await expect(t.approve(job)).rejects.toMatchObject({ status: 409 });
	const timedKey = await t.key();
	const old = await t.propose("kb_record_fact", fact, "mcp", timedKey);
	t.sqlite
		.prepare("UPDATE apikey SET expiresAt=? WHERE id=?")
		.run(new Date(0).toISOString(), timedKey);
	await expect(t.approve(old)).rejects.toMatchObject({ status: 409 });
	const expired = await t.propose("kb_record_fact", fact, "hub-ai");
	t.sqlite.prepare("UPDATE jobs SET expires_at=0 WHERE id=?").run(expired.id);
	await expect(t.approve(expired)).rejects.toMatchObject({ status: 409 });
	expect(
		t
			.listJobs()
			.map((j) => j.status)
			.sort(),
	).toEqual(["expired", "stale", "stale"]);
	expect(await t.exportKnowledgeBase()).toEqual(source);
});

it("rejects exact pending changes, survives unrelated edits and blocks approval once its own record changed", async () => {
	const t = await fixture();
	const job = await t.propose("kb_record_fact", fact, "hub-ai");
	const reject = () =>
		t.as(t.owner, async () =>
			t.tools.rejectPrimaryProposal(
				job.id,
				job.planHash,
				await testProof("approve"),
			),
		);
	await expect(reject()).resolves.toMatchObject({
		status: "failed",
		result: { rejected: true },
	});
	await expect(t.approve(job)).rejects.toMatchObject({ status: 409 });
	await expect(reject()).rejects.toMatchObject({ status: 409 });
	expect((await t.stats()).pending).toEqual([]);
	// Told no, the assistant may not file the same proposal again for a day.
	await expect(t.propose("kb_record_fact", fact, "hub-ai")).rejects.toThrow(
		/^The owner declined this on /,
	);
	t.sqlite
		.prepare(
			"UPDATE job_steps SET created_at = created_at - ? WHERE job_id = ? AND status = 'rejected'",
		)
		.run(25 * 60 * 60_000, job.id);
	const waiting = await t.propose("kb_record_fact", fact, "hub-ai");
	const stale = await t.propose(
		"kb_record_fact",
		{ ...fact, title: "Other notes" },
		"hub-ai",
	);
	const edit = await t.propose("kb_add_device", device, "ui");
	expect((await t.approve(edit)).status).toBe("succeeded");
	expect((await t.approve(waiting)).status).toBe("succeeded");
	const own = await t.propose(
		"kb_record_fact",
		{ ...fact, title: "Other notes", content: "The owner wrote this." },
		"ui",
	);
	expect((await t.approve(own)).status).toBe("succeeded");
	await expect(t.approve(stale)).rejects.toMatchObject({ status: 409 });
	expect(t.listJobs().find((j) => j.id === stale.id)?.status).toBe("stale");
	expect(
		(await t.exportKnowledgeBase()).facts.map((f) => [f.slug, f.content]),
	).toEqual([
		["backup-notes", fact.content],
		["other-notes", "The owner wrote this."],
	]);
});

it("dismisses only a stale change sealed to the original journal on explicit owner rejection", async () => {
	const t = await fixture();
	const stale = await t.propose("kb_record_fact", fact, "hub-ai");
	const other = await t.propose("kb_add_device", device, "hub-ai");
	for (const [name, input] of [
		["kb_record_fact", { ...fact, content: "The owner wrote this." }],
		["kb_add_device", { ...device, deviceName: "Owner storage" }],
	] as const)
		await t.approve(await t.propose(name, input, "ui"));
	await expect(t.approve(stale)).rejects.toMatchObject({ status: 409 });
	const before = await t.stats();
	expect(before.pending).toHaveLength(2);
	const reject = (job: Job) =>
		t.as(t.owner, async () =>
			t.tools.rejectPrimaryProposal(
				job.id,
				job.planHash,
				await testProof("approve"),
			),
		);
	await expect(
		reject({ ...stale, planHash: "0".repeat(64) }),
	).rejects.toMatchObject({ status: 409 });
	await expect(
		t.as(t.reader, async () =>
			t.tools.rejectPrimaryProposal(
				stale.id,
				stale.planHash,
				await testProof("approve"),
			),
		),
	).rejects.toMatchObject({ status: 403 });
	expect(await t.stats()).toEqual(before);
	await expect(reject(stale)).resolves.toMatchObject({
		status: "failed",
		result: { rejected: true },
		steps: expect.arrayContaining([
			expect.objectContaining({ name: "akb", status: "rejected" }),
		]),
	});
	await expect(reject(stale)).rejects.toMatchObject({ status: 409 });
	t.sqlite
		.prepare("DELETE FROM job_steps WHERE job_id=? AND name='akb.submit'")
		.run(other.id);
	await expect(reject(other)).rejects.toMatchObject({ status: 409 });
	await expect(t.approve(other)).rejects.toMatchObject({ status: 409 });
	const after = await t.stats();
	expect(after.head).toBe(before.head);
	expect(after.pending).toMatchObject([
		{ reason: `Ancharr knowledge job ${other.id}` },
	]);
	expect((await t.exportKnowledgeBase()).facts).toMatchObject([
		{ content: "The owner wrote this.", source: "user" },
	]);
});

it("fails closed on swapped changes, lost receipts and an interrupted running job", async () => {
	const t = await fixture();
	const first = await t.propose("kb_record_fact", fact, "hub-ai");
	const second = await t.propose("kb_add_device", device, "hub-ai");
	const running = await t.propose(
		"kb_set_network",
		{ zone: "home.arpa" },
		"ui",
	);
	const before = await t.stats();
	t.sqlite
		.prepare(
			"UPDATE audit_log SET detail=(SELECT detail FROM audit_log WHERE target=?) WHERE target=?",
		)
		.run(second.id, first.id);
	t.sqlite.prepare("DELETE FROM audit_log WHERE target=?").run(second.id);
	t.sqlite
		.prepare("UPDATE jobs SET status='running' WHERE id=?")
		.run(running.id);
	expect((await t.approve(first)).status).toBe("unverified");
	for (const job of [first, second, running])
		await expect(t.approve(job)).rejects.toMatchObject({ status: 409 });
	expect(await t.stats()).toEqual(before);
	expect(await t.exportKnowledgeBase()).toEqual(source);
});

it("responds 201 only after the owner fact has a verified read-back receipt", async () => {
	const t = await fixture();
	const { handleKbRequest } = await import("../http.server");
	const cookie = await ownerCookie(t);
	const post = (title: string) =>
		handleKbRequest(
			new Request("http://localhost:3077/api/kb", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "http://localhost:3077",
					Cookie: cookie,
					"X-Ancharr-Expected-Organization": "home",
				},
				body: JSON.stringify({ ...fact, title }),
			}),
		);
	expect((await post("First note")).status).toBe(201);
	// Interrupt the local receipt after publication. No successful response or replay is safe.
	t.sqlite.exec(`CREATE TEMP TRIGGER interrupt_receipt BEFORE INSERT ON job_steps
		WHEN NEW.name='akb' BEGIN SELECT RAISE(ABORT,'fixture interruption'); END`);
	const failed = await post("Second note");
	expect(failed.status).toBe(500);
	expect(await failed.json()).toEqual({
		ok: false,
		error: "Knowledge write could not be verified",
	});
	const job = t.listJobs().find((j) => j.target === "second-note");
	assert(job);
	expect(job.status).toBe("unverified");
	await expect(t.approve(job)).rejects.toMatchObject({ status: 409 });
	expect((await t.exportKnowledgeBase()).facts).toHaveLength(2);
});

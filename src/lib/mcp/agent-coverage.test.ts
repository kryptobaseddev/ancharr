import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { drivers } from "#/lib/adapters/providers";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testProof,
} from "#/lib/test-auth";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

/** Isolated temp DB and KB with synthetic readings; fetch rejects so nothing leaves the process. */
async function setup() {
	vi.resetModules();
	stubAuth();
	const fetch = vi.fn(() => Promise.reject(new Error("network disabled")));
	vi.stubGlobal("fetch", fetch);
	const dir = mkdtempSync(join(tmpdir(), "ancharr-coverage-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	const schema = await import("#/db/schema");
	const tools = await import("./tools");
	const engine = await import("#/lib/routines/engine.server");
	const kb = await import("#/lib/kb/engine.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const rpc = async (method: string, params: unknown, token: string) => {
		const headers = sessionHeaders(token);
		headers.set("Authorization", `Bearer ${token}`);
		const response = await handleMcpRequest(
			new Request("https://hub.example.org/mcp", {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
			}),
		);
		return { status: response.status, body: await response.json() };
	};
	const call = async (
		name: string,
		args: unknown,
		token: string = testMcpKeys.propose,
	) => {
		const { status, body } = await rpc(
			"tools/call",
			{ name, arguments: args },
			token,
		);
		const text = body.result?.content?.[0]?.text;
		let value: unknown = text;
		try {
			value = text ? JSON.parse(text) : undefined;
		} catch {
			// Tool errors carry a plain message.
		}
		// biome-ignore lint/suspicious/noExplicitAny: test reads loose JSON-RPC payloads
		return { status, body, value: value as any };
	};
	const job = (id: string) => {
		const row = db
			.select()
			.from(schema.jobs)
			.all()
			.find((entry) => entry.id === id);
		if (!row) throw new Error("Expected a proposal");
		return row;
	};
	return { db, schema, tools, engine, kb, rpc, call, fetch, job };
}

it("gives Hub AI every MCP tool with the same description and schema, and MCP none of its own", async () => {
	const { tools, rpc } = await setup();
	const agent = tools.agentActions;
	const ai = tools.createAncharrAiTools();
	const hub = tools.assistantActions;
	expect(ai.map((tool) => tool.name)).toEqual(hub.map((action) => action.name));
	expect(hub.filter((action) => !action.hubOnly)).toEqual(agent);
	expect(agent.length).toBeLessThan(hub.length);
	for (const tool of ai) {
		const action = hub.find((entry) => entry.name === tool.name);
		expect(tool.description).toBe(action?.description);
		expect(tool.inputSchema).toBe(action?.input);
	}
	const propose = (await rpc("tools/list", {}, testMcpKeys.propose)).body.result
		.tools;
	const read = (await rpc("tools/list", {}, testMcpKeys.read)).body.result
		.tools;
	expect(propose.map((tool: { name: string }) => tool.name).sort()).toEqual(
		agent.map((action) => action.name).sort(),
	);
	expect(read.map((tool: { name: string }) => tool.name).sort()).toEqual(
		agent
			.filter((action) => action.risk === "read")
			.map((action) => action.name)
			.sort(),
	);
	for (const tool of propose) {
		const action = agent.find((entry) => entry.name === tool.name);
		expect(tool.description).toBe(action?.description);
		const expected = z.toJSONSchema(action?.input as z.ZodObject, {
			io: "input",
		}) as Record<string, unknown>;
		expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual(
			Object.keys((expected.properties as object) ?? {}).sort(),
		);
	}
	const names = agent.map((action) => action.name);
	for (const name of [
		"proposals_status",
		"kb_revision",
		"hub_domain_status",
		"routines_run_propose",
		"routine_configure_propose",
		"findings_acknowledge_propose",
	])
		expect(names).toContain(name);
	// Human-only work never becomes an agent tool.
	for (const name of [
		"routines_run",
		"provision_private_route",
		"tag_tailscale_nas",
	])
		expect(names).not.toContain(name);
	expect(
		names.some((name) => /approve|import|credential|key|user|setup/.test(name)),
	).toBe(false);
	const mcpInstructions = (
		await rpc(
			"initialize",
			{
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "t", version: "1" },
			},
			testMcpKeys.read,
		)
	).body.result.instructions;
	expect(mcpInstructions).toBe(tools.agentGuidance);
});

it("maps every connection driver to exactly one hub area and reports unknown areas honestly", async () => {
	const { tools, db, schema, call, fetch } = await setup();
	const owned = Object.values(tools.domainDrivers).flat();
	expect([...owned].sort()).toEqual([...drivers].sort());
	expect(new Set(owned).size).toBe(owned.length);

	const empty = (await call("hub_domain_status", {}, testMcpKeys.read)).value;
	expect(empty.map((area: { domain: string }) => area.domain)).toEqual(
		tools.hubDomains,
	);
	for (const area of empty)
		expect(area.unknown).toMatch(/No connection reports on this yet/);

	const checkedAt = new Date(Date.now() - 30 * 60_000).toISOString();
	for (const [index, driver] of drivers.entries())
		db.insert(schema.providers)
			.values({
				id: `p-${driver}`,
				kind: "media",
				driver,
				name: `Synthetic ${driver}`,
				baseUrl: `http://192.0.2.${index + 1}:80`,
				configJson: JSON.stringify(
					driver === "docker"
						? {}
						: {
								reading: {
									ok: true,
									checkedAt,
									detail: "ok",
									...(driver === "synology" && {
										backups: [
											{
												name: "Nightly",
												lastSuccessAt: null,
												lastAttemptAt: checkedAt,
											},
										],
									}),
									items: [
										{
											id: "a",
											name: "A",
											kind: "service",
											status: "running",
											...(driver === "synology" && {
												labels: { exported: "2025-01-01T00:00:00.000Z" },
											}),
										},
										{ id: "b", name: "B", kind: "service", status: "stopped" },
									],
								},
							},
				),
			})
			.run();
	const all = (await call("hub_domain_status", {}, testMcpKeys.read)).value;
	for (const area of all) {
		const expected: readonly string[] =
			tools.domainDrivers[area.domain as keyof typeof tools.domainDrivers];
		expect(
			area.connections.map((entry: { driver: string }) => entry.driver).sort(),
		).toEqual([...expected].sort());
	}
	const containers = all.find(
		(area: { domain: string }) => area.domain === "containers",
	);
	expect(containers.connections[0]).toMatchObject({
		checkedAt: null,
		ageMinutes: null,
		detail: "Never checked",
	});
	expect(containers.unknown).toMatch(/never checked/);
	const media = (
		await call("hub_domain_status", { domain: "media" }, testMcpKeys.read)
	).value;
	expect(media).toHaveLength(1);
	expect(media[0].unknown).toBeNull();
	expect(media[0].connections[0]).toMatchObject({
		items: 2,
		byStatus: { running: 1, stopped: 1 },
	});
	expect(media[0].connections[0].ageMinutes).toBeGreaterThanOrEqual(29);
	expect(media[0].connections[0].ageMinutes).toBeLessThan(60);
	// A NAS is as old as its export, not as the check that read it.
	const nas = all
		.flatMap((area: { connections: { driver: string }[] }) => area.connections)
		.find((entry: { driver: string }) => entry.driver === "synology");
	expect(nas.backups).toEqual([
		{ name: "Nightly", lastSuccessAt: "not known", lastAttemptAt: checkedAt },
	]);
	expect(media[0].connections[0]).not.toHaveProperty("backups");
	expect(nas.exportedAt).toBe("2025-01-01T00:00:00.000Z");
	expect(nas.ageMinutes).toBeGreaterThan(60 * 24 * 300);
	expect(JSON.stringify(all)).not.toMatch(/credential|password|token|apiKey/i);
	expect(fetch).not.toHaveBeenCalled();
});

it("routine and finding proposals need proposal scope, owner approval and fail stale", async () => {
	const { tools, engine, call, schema, db, job } = await setup();
	const denied = await call(
		"routine_configure_propose",
		{ id: "stale-checks", enabled: false },
		testMcpKeys.read,
	);
	expect(denied.status).toBe(403);
	expect(
		db
			.select()
			.from(schema.auditLog)
			.all()
			.some(
				(row) =>
					row.action === "routine_configure_propose" &&
					row.outcome === "denied",
			),
	).toBe(true);

	const proposed = await call("routine_configure_propose", {
		id: "stale-checks",
		intervalMinutes: 360,
	});
	expect(proposed.value).toMatchObject({
		status: "pending",
		target: "routine:stale-checks",
	});
	expect(
		engine.listRoutines().find((r) => r.id === "stale-checks")?.intervalMinutes,
	).not.toBe(360);
	const pending = job(proposed.value.id);
	await tools.approveProposal(
		pending.id,
		pending.planHash,
		await testProof("approve", "u-admin"),
	);
	expect(
		engine.listRoutines().find((r) => r.id === "stale-checks")?.intervalMinutes,
	).toBe(360);
	expect(
		(
			await call("routine_configure_propose", {
				id: "stale-checks",
				intervalMinutes: 360,
			})
		).body.result.isError,
	).toBe(true);

	// A proposal goes stale when the routine changes before approval.
	const late = await call("routine_configure_propose", {
		id: "storage-capacity",
		enabled: false,
	});
	engine.configureRoutine("storage-capacity", { intervalMinutes: 15 });
	const lateJob = job(late.value.id);
	await expect(
		tools.approveProposal(
			lateJob.id,
			lateJob.planHash,
			await testProof("approve", "u-admin"),
		),
	).rejects.toThrow();
	expect(job(late.value.id).status).toBe("stale");

	const none = await call("findings_acknowledge_propose", {
		fingerprints: ["missing"],
	});
	expect(none.body.result.isError).toBe(true);
});

it("answers proposal status only for ids the same surface holds, with no targets or inputs", async () => {
	const { tools, call, job } = await setup();
	const mcpId = (
		await call("routine_configure_propose", {
			id: "stale-checks",
			enabled: false,
		})
	).value.id;
	const otherMcpId = (
		await call("routine_configure_propose", {
			id: "storage-capacity",
			enabled: false,
		})
	).value.id;
	const hubAi = await tools.invokeAction(
		"routine_configure_propose",
		{ id: "inventory-drift", enabled: false },
		"hub-ai",
	);
	const ui = await tools.invokeAction(
		"routine_configure_propose",
		{ id: "inventory-hygiene", enabled: false },
		"ui",
	);
	const hubAiId = hubAi.job?.id as string;
	const uiId = ui.job?.id as string;

	// No listing: an id is required, and unknown or other surfaces' ids are left out.
	expect((await call("proposals_status", {})).body.result.isError).toBe(true);
	const mine = (
		await call("proposals_status", {
			ids: [mcpId, hubAiId, uiId, crypto.randomUUID()],
		})
	).value;
	expect(mine.map((row: { id: string }) => row.id)).toEqual([mcpId]);
	expect(Object.keys(mine[0]).sort()).toEqual([
		"action",
		"createdAt",
		"expiresAt",
		"id",
		"status",
		"steps",
	]);
	const pending = job(mcpId);
	const text = JSON.stringify(mine);
	for (const hidden of [
		pending.target,
		pending.planHash,
		pending.revision,
		pending.idempotencyKey,
		pending.inputJson,
	])
		expect(text).not.toContain(hidden);
	expect(text).not.toContain(otherMcpId);

	const fromHubAi = (
		await tools.invokeAction(
			"proposals_status",
			{ ids: [mcpId, hubAiId] },
			"hub-ai",
		)
	).result as { id: string }[];
	expect(fromHubAi.map((row) => row.id)).toEqual([hubAiId]);

	await tools.approveProposal(
		pending.id,
		pending.planHash,
		await testProof("approve", "u-admin"),
	);
	const after = (await call("proposals_status", { ids: [mcpId] })).value;
	expect(after[0].status).toBe("succeeded");
	expect(after[0].steps.map((s: { name: string }) => s.name)).toEqual([
		"preview",
		"approval",
		"apply",
		"verify",
	]);
});

it("answers for a per-user proposal only to the person it belongs to, pending or decided", async () => {
	const { tools, call, job, db, schema } = await setup();
	const { runAsAssistant, runAsSignedInUser } = await import(
		"#/lib/audit-context.server"
	);
	const now = new Date();
	db.insert(schema.pushSubscriptions)
		.values({
			endpoint: "https://web.push.apple.com/owner-only",
			userId: "u-admin",
			p256dh: "synthetic",
			auth: "synthetic",
			eventsJson: '["service-status"]',
			createdAt: now,
			updatedAt: now,
		})
		.run();
	const as = (user: string, action: string, input: unknown) =>
		runAsSignedInUser({ user: { id: user } }, () =>
			runAsAssistant(() => tools.invokeAction(action, input, "hub-ai")),
		);
	const propose = async (action: string, input: unknown) => {
		const { job: filed } = await as("u-admin", action, input);
		if (!filed) throw new Error("No proposal");
		return filed.id;
	};
	const guide = await propose("setup_guide_set", { goals: ["media"] });
	const events = await propose("notification_preferences_set", {
		events: ["action-status"],
	});
	const shared = await propose("routine_configure_propose", {
		id: "stale-checks",
		enabled: false,
	});
	const ids = [guide, events, shared];
	const statuses = async (user: string, asked = ids) =>
		(
			(await as(user, "proposals_status", { ids: asked })).result as {
				id: string;
				status: string;
			}[]
		).map(({ id, status }) => [id, status]);
	/** Nobody else learns more than they would about an ID that was never given out. */
	const othersSeeOnly = async (status: string) => {
		for (const user of ["u-second", "u-member"]) {
			expect(await statuses(user)).toEqual([[shared, status]]);
			for (const own of [guide, events])
				expect(await statuses(user, [own])).toEqual(
					await statuses(user, [crypto.randomUUID()]),
				);
		}
		// Nor does an MCP key, or the assistant working in nobody's name.
		expect((await call("proposals_status", { ids })).value).toEqual([]);
		const { result } = await tools.invokeAction(
			"proposals_status",
			{ ids },
			"hub-ai",
		);
		expect((result as { id: string }[]).map(({ id }) => id)).toEqual([shared]);
	};

	expect(await statuses("u-admin")).toEqual(ids.map((id) => [id, "pending"]));
	await othersSeeOnly("pending");

	for (const id of ids) {
		const proof = await testProof("approve", "u-admin");
		await runAsSignedInUser({ user: { id: "u-admin" } }, () =>
			tools.approveProposal(id, job(id).planHash, proof),
		);
	}
	expect(await statuses("u-admin")).toEqual(ids.map((id) => [id, "succeeded"]));
	await othersSeeOnly("succeeded");
});

it("keeps the approver's own waiting proposal out of the result of a routine run, which all administrators read", async () => {
	const { tools, job } = await setup();
	const { runAsAssistant, runAsSignedInUser } = await import(
		"#/lib/audit-context.server"
	);
	const as = (user: string, action: string, input: unknown) =>
		runAsSignedInUser({ user: { id: user } }, () =>
			runAsAssistant(() => tools.invokeAction(action, input, "hub-ai")),
		);
	await as("u-admin", "setup_guide_set", { goals: ["media"] });
	const { job: run } = await as("u-admin", "routines_run_propose", {
		routines: ["connection-health"],
	});
	if (!run) throw new Error("No proposal");
	const proof = await testProof("approve", "u-admin");
	const done = await runAsSignedInUser({ user: { id: "u-admin" } }, () =>
		tools.approveProposal(run.id, job(run.id).planHash, proof),
	);
	const status = async (user: string) =>
		((await as(user, "hub_briefing", {})).result as { status: string }).status;
	expect(await status("u-admin")).not.toBe(await status("u-second"));
	expect(done.result).toMatchObject({ status: await status("u-second") });
});

it("pages saved readings past the per-call limit up to the stored 200-item reading", async () => {
	const { db, schema, call } = await setup();
	db.insert(schema.providers)
		.values({
			id: "big",
			kind: "docker",
			driver: "docker",
			name: "Synthetic Docker",
			baseUrl: "http://192.0.2.50:2375",
			configJson: JSON.stringify({
				reading: {
					ok: true,
					checkedAt: new Date().toISOString(),
					detail: "ok",
					items: Array.from({ length: 200 }, (_, i) => ({
						id: `c${i}`,
						name: `container-${i}`,
						kind: "container",
						status: i % 3 ? "running" : "exited",
					})),
				},
			}),
		})
		.run();
	const seen: string[] = [];
	let offset: number | null = 0;
	let pages = 0;
	while (offset !== null && pages < 10) {
		const [page]: {
			items: { id: string }[];
			totalItems: number;
			nextOffset: number | null;
		}[] = (
			await call(
				"connections_readings",
				{ providerId: "big", kind: "container", limit: 75, offset },
				testMcpKeys.read,
			)
		).value;
		seen.push(...page.items.map((item: { id: string }) => item.id));
		expect(page.totalItems).toBe(200);
		offset = page.nextOffset;
		pages += 1;
	}
	expect(pages).toBe(3);
	expect(new Set(seen).size).toBe(200);
	expect(seen.at(-1)).toBe("c199");
});

it("reports the same knowledge revision the export carries", async () => {
	const { kb, call } = await setup();
	const { value } = await call("kb_revision", {}, testMcpKeys.read);
	expect(value.revision).toBe(
		kb.knowledgeRevision(await kb.exportKnowledgeBase()),
	);
});

it("runs routines only after the owner approves an agent's run proposal", async () => {
	const { tools, engine, call, job, fetch } = await setup();
	const before = engine.listRuns(50).length;
	const proposed = await call("routines_run_propose", {
		routines: ["stale-checks", "inventory-hygiene"],
	});
	expect(proposed.value).toMatchObject({
		status: "pending",
		target: "routines:inventory-hygiene,stale-checks",
	});
	expect(engine.listRuns(50)).toHaveLength(before);
	expect(
		(await call("routines_run_propose", {}, testMcpKeys.read)).status,
	).toBe(403);
	const pending = job(proposed.value.id);
	const settled = await tools.approveProposal(
		pending.id,
		pending.planHash,
		await testProof("approve", "u-admin"),
	);
	expect(settled.status).toBe("succeeded");
	expect(engine.listRuns(50).length).toBeGreaterThan(before);
	expect(
		(
			await tools.approveProposal(
				pending.id,
				pending.planHash,
				await testProof("approve", "u-admin"),
			)
		).status,
	).toBe("succeeded");
	const [status] = (await call("proposals_status", { ids: [pending.id] }))
		.value;
	expect(
		status.steps.map(
			(s: { name: string; status: string }) => `${s.name}:${s.status}`,
		),
	).toEqual([
		"preview:pending",
		"approval:approved",
		"apply:running",
		"apply:accepted",
		"verify:succeeded",
	]);
	engine.configureRoutine("stale-checks", { enabled: false });
	engine.configureRoutine("inventory-hygiene", { enabled: false });
	expect(
		(await call("routines_run_propose", { routines: ["stale-checks"] })).body
			.result.isError,
	).toBe(true);
	expect(fetch).not.toHaveBeenCalled();
});

it("tells agents and members how many proposals wait, never what another one asked for", async () => {
	const { tools, engine, call } = await setup();
	const { handleRoutinesRequest } = await import("#/lib/routines/http.server");
	const { runCheckup } = await import("#/lib/routines/checkup.server");
	const note = (title: string) => ({
		title,
		category: "caveat",
		summary: "One line",
		content: "Something the owner should know.",
	});
	const mine = (await call("kb_record_fact", note("Alpha plan"))).value;
	const theirs = (
		await call("kb_record_fact", note("Bravo plan"), testMcpKeys.proposeOther)
	).value;
	expect(theirs.target).toContain("bravo-plan");
	await engine.runRoutines(["pending-approvals"], "manual");
	await runCheckup();
	const told = engine
		.listFindings()
		.find(({ subject }) => subject.id === theirs.id);
	if (!told) throw new Error("Expected the finding that a proposal waits");
	const hidden = (value: unknown) => {
		const text = JSON.stringify(value);
		expect(text).toContain("{");
		for (const secret of ["bravo-plan", theirs.id, theirs.id.slice(0, 8)])
			expect(text).not.toContain(secret);
	};
	const waits = (review: { items: { id: string; title: string }[] }) =>
		review.items
			.filter(({ id }) => id.startsWith("approval:"))
			.map(({ id, title }) => [id, title])
			.sort();

	const review = (await call("hub_review", {})).value;
	hidden(review);
	// Its own proposal, with no more than proposals_status tells it.
	expect(waits(review)).toEqual([
		[`approval:${mine.id}`, "Approve or decline: kb record fact"],
		["approval:others", "1 other proposed change waits for an administrator"],
	]);
	expect(JSON.stringify(review)).not.toContain("alpha-plan");
	const reader = (await call("hub_review", {}, testMcpKeys.read)).value;
	hidden(reader);
	expect(waits(reader)).toEqual([
		["approval:others", "2 proposed changes wait for an administrator"],
	]);
	const briefing = (await call("hub_briefing", {}, testMcpKeys.read)).value;
	hidden(briefing);
	expect(briefing.approvals).toBe(2);
	hidden({ rows: (await call("findings_list", { status: "all" })).value });
	hidden((await call("checkup_read", {}, testMcpKeys.read)).value);
	expect(
		(await call("finding_evidence", { fingerprint: told.fingerprint })).body
			.result.isError,
	).toBe(true);

	const page = async (session: string, query = "") => {
		const response = await handleRoutinesRequest(
			new Request(`https://hub.example.org/api/routines${query}`, {
				headers: sessionHeaders(session),
			}),
		);
		return { status: response.status, body: await response.json() };
	};
	const evidence = `?evidence=${encodeURIComponent(told.fingerprint)}`;
	const member = (await page("member", "?findings=resolved")).body;
	hidden(member);
	expect(waits(member.review)).toEqual([
		["approval:others", "2 proposed changes wait for an administrator"],
	]);
	hidden((await page("member", "?checkup=")).body);
	const [{ id: checkup }] = member.review.checkups;
	hidden((await page("member", `?checkup=${checkup}`)).body);
	expect((await page("member", evidence)).status).toBe(404);

	// An administrator, and Hub AI in their chat, still see all of it.
	const admin = (await page("admin")).body;
	const hub = (await tools.invokeAction("hub_review", {}, "hub-ai")).result as {
		items: { id: string; title: string; detail: string }[];
	};
	for (const full of [admin.review, hub]) {
		expect(waits(full)).toHaveLength(2);
		expect(JSON.stringify(full)).toContain("bravo-plan");
	}
	expect(JSON.stringify(admin.briefing.findings)).toContain("bravo-plan");
	expect((await page("admin", evidence)).status).toBe(200);
	// Once decided, the closed finding names it no more than the open one did.
	engine.configureRoutine("pending-approvals", { enabled: false });
	engine.configureRoutine("pending-approvals", { enabled: true });
	hidden((await call("hub_review", {}, testMcpKeys.read)).value);
	hidden((await page("member", "?findings=resolved")).body);
});

it("binds MCP proposals and their status to the issuing key without exposing it", async () => {
	const { tools, call, job, db, schema } = await setup();
	const input = { id: "stale-checks", enabled: false };
	const first = (await call("routine_configure_propose", input)).value;
	const again = (await call("routine_configure_propose", input)).value;
	const other = (
		await call("routine_configure_propose", input, testMcpKeys.proposeOther)
	).value;
	expect(again.id).toBe(first.id);
	expect(other.id).not.toBe(first.id);
	expect(job(first.id).agentKeyId).toBe("key-propose");
	expect(job(other.id).agentKeyId).toBe("key-proposeOther");

	const ids = { ids: [first.id, other.id] };
	expect(
		(await call("proposals_status", ids)).value.map(
			(r: { id: string }) => r.id,
		),
	).toEqual([first.id]);
	expect(
		(await call("proposals_status", ids, testMcpKeys.proposeOther)).value.map(
			(r: { id: string }) => r.id,
		),
	).toEqual([other.id]);
	expect((await call("proposals_status", ids, testMcpKeys.read)).value).toEqual(
		[],
	);
	// A server-side caller without a key id sees nothing rather than every MCP proposal.
	expect(
		(await tools.invokeAction("proposals_status", ids, "mcp")).result,
	).toEqual([]);

	// The admin review path approves each one; the other goes stale because the state changed.
	const approved = await tools.approveProposal(
		first.id,
		job(first.id).planHash,
		await testProof("approve", "u-admin"),
	);
	expect(approved.status).toBe("succeeded");
	expect(JSON.stringify(approved)).not.toMatch(/key-propose|agentKeyId/);
	expect(
		(
			await tools.approveProposal(
				first.id,
				job(first.id).planHash,
				await testProof("approve", "u-admin"),
			)
		).status,
	).toBe("succeeded");
	await expect(
		tools.approveProposal(
			other.id,
			job(other.id).planHash,
			await testProof("approve", "u-admin"),
		),
	).rejects.toMatchObject({ status: 409 });
	expect(job(other.id).status).toBe("stale");
	const listed = JSON.stringify(
		db
			.select()
			.from(schema.jobs)
			.all()
			.map((row) => row.id),
	);
	expect(listed).toContain(first.id);
	const { listJobs } = await import("#/lib/actions/journal.server");
	expect(JSON.stringify(listJobs())).not.toMatch(/key-propose|agentKeyId/);
});

it("runs only the approved routines even when a run is already in flight", async () => {
	const { tools, engine, call, job } = await setup();
	engine.configureRoutine("pending-approvals", { enabled: false });
	const proposed = (await call("routines_run_propose", {})).value;
	expect(proposed.target).not.toContain("pending-approvals");
	const pending = job(proposed.id);
	const inflight = engine.runRoutines("all", "manual");
	const approval = tools.approveProposal(
		pending.id,
		pending.planHash,
		await testProof("approve", "u-admin"),
	);
	engine.configureRoutine("pending-approvals", { enabled: true });
	await inflight;
	const settled = await approval;
	const result = settled.result as { ran: string[] };
	expect(result.ran).not.toContain("pending-approvals");
	expect(result.ran.sort()).toEqual(
		proposed.target.slice("routines:".length).split(",").sort(),
	);
});

it("upgrades an older jobs table in place and still approves its pending rows", async () => {
	const first = await setup();
	const legacy = await first.tools.invokeAction(
		"routine_configure_propose",
		{ id: "stale-checks", enabled: false },
		"ui",
	);
	const legacyId = legacy.job?.id as string;
	const { sqlite } = await import("#/db");
	sqlite.exec("ALTER TABLE jobs DROP COLUMN agent_key_id");
	expect(
		sqlite
			.prepare(
				"SELECT 1 FROM pragma_table_info('jobs') WHERE name='agent_key_id'",
			)
			.get(),
	).toBeUndefined();
	const path = sqlite.name;
	sqlite.close();

	vi.resetModules();
	stubAuth();
	vi.stubEnv("DATABASE_URL", path);
	const db2 = await import("#/db");
	const tools2 = await import("./tools");
	const schema2 = await import("#/db/schema");
	onTestFinished(() => {
		db2.sqlite.close();
	});
	const row = db2.db
		.select()
		.from(schema2.jobs)
		.all()
		.find((entry) => entry.id === legacyId);
	expect(row).toMatchObject({ status: "pending", agentKeyId: null });
	const approved = await tools2.approveProposal(
		legacyId,
		row?.planHash as string,
		await testProof("approve", "u-admin"),
	);
	expect(approved.status).toBe("succeeded");
});

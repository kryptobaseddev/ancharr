import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sessionHeaders, stubAuth, testMcpKeys } from "#/lib/test-auth";

const fact = {
	slug: "mirror-first",
	title: "Mirror first",
	category: "caveat",
	summary: "Check the archive.",
	content: "Verify offline backup before a rebuild.",
};
const owner = "admin";
const mcp: string = testMcpKeys.propose;

afterEach(() => {
	vi.unstubAllEnvs();
});

function request(
	token: string,
	body?: unknown,
	extra: Record<string, string> = {},
) {
	const headers = sessionHeaders(token);
	for (const [name, value] of Object.entries(extra)) headers.set(name, value);
	return new Request("https://hub.example.org/", {
		method: body === undefined ? "GET" : "POST",
		headers,
		body: JSON.stringify(body),
	});
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-actions-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({
			domain: "example.org",
			hosts: [
				{ id: "nas", role: "Storage", name: "Test NAS", ip: "192.0.2.3" },
			],
			services: [
				{
					id: "sonarr",
					host: "nas",
					name: "Sonarr",
					category: "Automation",
					ip: "192.0.2.3",
					port: 8989,
					domain: "shows.example.org",
					url: "https://shows.example.org",
				},
			],
		}),
	);
	const { db, sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { jobs, kbFacts, auditLog } = await import("#/db/schema");
	const { handleActionRequest } = await import("./http.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const { createAncharrAiTools } = await import("#/lib/mcp/tools");
	return {
		sqlite,
		dir,
		actions: (body?: unknown, token = owner) =>
			handleActionRequest(request(token, body)),
		request,
		rpc: (method: string, params: unknown = {}, token = mcp) =>
			handleMcpRequest(
				request(
					token,
					{ jsonrpc: "2.0", id: 5, method, params },
					bearer(token),
				),
			),
		ai: createAncharrAiTools(),
		facts: () => db.select().from(kbFacts).all(),
		jobs: () => db.select().from(jobs).all(),
		audit: () => db.select().from(auditLog).all(),
	};
}

it("fails closed with absent or shared credentials and awaits matching JSON-RPC resource/tool responses", async () => {
	const { actions, rpc, ai, audit } = await setup();
	expect((await actions(undefined, mcp)).status).toBe(401);
	expect((await actions(undefined, "member")).status).toBe(403);
	expect((await actions(undefined, "banned")).status).toBe(403);
	expect((await rpc("tools/list", {}, owner)).status).toBe(401);
	const listing = await (await rpc("tools/list")).json();
	const ui = await (await actions()).json();
	for (const tool of ai) {
		expect(listing.result.tools).toContainEqual(
			expect.objectContaining({ name: tool.name }),
		);
		expect(ui.actions).toContainEqual(
			expect.objectContaining({ name: tool.name, uiOnly: false }),
		);
	}
	expect(ui.actions).toContainEqual(
		expect.objectContaining({ name: "provision_private_route", uiOnly: true }),
	);
	expect(
		listing.result.tools.map((tool: { name: string }) => tool.name),
	).not.toContain("provision_private_route");
	expect(
		await (await rpc("resources/read", { uri: "ancharr://kb/context" })).text(),
	).toContain("Test NAS");
	for (const name of [
		"dns_list_records",
		"proxy_list_routes",
		"arr_list_services",
	]) {
		const call = await (
			await rpc("tools/call", { name, arguments: {} })
		).json();
		expect(call.id).toBe(5);
		expect(call.result.content[0].text).toContain("sonarr");
		expect(audit()).toContainEqual(
			expect.objectContaining({ actor: "mcp", action: name, outcome: "ok" }),
		);
		expect(
			(
				await actions({
					action: name,
					input: { url: "https://other.example.org" },
				})
			).status,
		).toBe(400);
	}
	expect((await rpc("tools/list", {}, "ak_unknown-key")).status).toBe(401);
});

it("refuses machine credentials on every session API even beside an admin cookie", async () => {
	const { request } = await setup();
	const handlers = [
		(await import("./http.server")).handleActionRequest,
		(await import("#/lib/ai/settings.server")).handleAISettings,
		(await import("#/lib/ai/chat.server")).handleAIChat,
		(await import("#/lib/push.server")).handlePushRequest,
		(await import("#/lib/agent-keys.server")).handleAgentKeysRequest,
		(await import("#/lib/adapters/registry.server")).handleProvidersRequest,
		(await import("#/lib/kb/http.server")).handleKbRequest,
	];
	for (const handle of handlers)
		for (const extra of [bearer(mcp), { "x-api-key": mcp }])
			for (const body of [undefined, {}]) {
				const response = await handle(request(owner, body, extra));
				// Chat answers GET with 405 before reading any credential.
				expect([401, 405]).toContain(response.status);
				if (body !== undefined) expect(response.status).toBe(401);
			}
});

it("turns MCP and AI writes into distinct pending proposals, consumes human approval once and verifies the mirror", async () => {
	const { actions, rpc, ai, facts, jobs, audit, dir } = await setup();
	const name = "kb_record_fact";
	for (let i = 0; i < 2; i++) {
		const response = await (
			await rpc("tools/call", { name, arguments: fact })
		).text();
		expect(response).toContain("pending");
		expect(response).not.toContain("planHash");
	}
	const agent = ai.find((tool) => tool.name === name);
	expect(await agent?.execute?.(fact)).toMatchObject({
		status: "pending",
		target: fact.slug,
	});
	expect(facts()).toHaveLength(0);
	expect(jobs().map((job) => job.actor)).toEqual(["mcp", "hub-ai"]);
	const [job, other] = jobs();
	const approve = { approve: job.id, planHash: job.planHash };
	expect((await actions(approve, mcp)).status).toBe(401);
	expect((await actions(approve, "member")).status).toBe(403);
	expect((await actions({ ...approve, planHash: other.planHash })).status).toBe(
		409,
	);
	expect((await actions({ ...approve, input: fact })).status).toBe(400);
	expect(facts()).toHaveLength(0);
	for (let i = 0; i < 2; i++) {
		const response = await actions(approve);
		expect(await response.json()).toMatchObject({
			job: {
				status: "succeeded",
				steps: [
					{ name: "preview" },
					{ name: "approval" },
					{ name: "apply" },
					{ name: "verify", resourceId: `fact-${fact.slug}` },
				],
			},
		});
	}
	expect(facts()).toMatchObject([{ ...fact, source: "agent" }]);
	expect(readFileSync(join(dir, "compiled-context.md"), "utf8")).toContain(
		fact.summary,
	);
	expect(audit().filter((row) => row.action === "kb.record_fact")).toHaveLength(
		1,
	);
	expect(JSON.stringify(audit())).not.toContain(fact.content);
	expect(
		(await actions({ approve: other.id, planHash: other.planHash })).status,
	).toBe(409);
	expect(jobs()[1].status).toBe("stale");
});

it("rejects unsafe inputs, expired or altered plans and rolls back an unverified write", async () => {
	const { actions, jobs, sqlite, facts } = await setup();
	const action = "kb_record_fact";
	expect(
		(await actions({ action, input: { ...fact, content: "password=PRIVATE" } }))
			.status,
	).toBe(400);
	expect(jobs()).toHaveLength(0);
	for (const [i, change] of [
		"UPDATE jobs SET expires_at = 0 WHERE status='pending'",
		"UPDATE jobs SET actor = 'mcp' WHERE status='pending'",
		"CREATE TRIGGER corrupt AFTER INSERT ON kb_facts BEGIN UPDATE kb_facts SET summary='invalid'; END",
	].entries()) {
		expect((await actions({ action, input: fact })).status).toBe(200);
		const job = jobs()[i];
		sqlite.exec(change);
		const response = await actions({ approve: job.id, planHash: job.planHash });
		expect(response.status).toBe(i === 2 ? 500 : 409);
		expect(facts()).toHaveLength(0);
	}
	expect(jobs().map((row) => row.status)).toEqual([
		"expired",
		"stale",
		"failed",
	]);
});

it("adds a reviewed unverified host to inventory only and blocks conflicting addresses", async () => {
	const { actions, jobs, dir, sqlite } = await setup();
	const input = {
		deviceName: "Archive",
		hostId: "archive",
		ip: "192.0.2.4",
		adminPort: 9443,
		adminScheme: "https",
		role: "Storage",
	};
	const action = "kb_add_device";
	expect(
		(await actions({ action, input: { ...input, ip: "192.0.2.3" } })).status,
	).toBe(409);
	expect(
		(await actions({ action, input: { ...input, exposeViaTailscale: true } }))
			.status,
	).toBe(400);
	expect((await actions({ action, input })).status).toBe(200);
	expect(sqlite.prepare("SELECT id FROM hosts").all()).toHaveLength(1);
	const [job] = jobs();
	const response = await actions({ approve: job.id, planHash: job.planHash });
	expect(response.status).toBe(200);
	const inventory = JSON.parse(
		readFileSync(join(dir, "inventory.json"), "utf8"),
	);
	expect(inventory.hosts).toContainEqual(
		expect.objectContaining({
			id: "archive",
			status: "unverified",
			url: "https://192.0.2.4:9443",
		}),
	);
	expect(sqlite.prepare("SELECT id FROM services").all()).toHaveLength(1);
	expect((await actions({ action, input })).status).toBe(409);
});

it("keeps a read-scoped MCP key read-only", async () => {
	const { rpc, jobs } = await setup();
	const listing = await (await rpc("tools/list", {}, testMcpKeys.read)).json();
	expect(listing.result.tools).not.toContainEqual(
		expect.objectContaining({ name: "kb_record_fact" }),
	);
	const call = await rpc(
		"tools/call",
		{ name: "kb_record_fact", arguments: fact },
		testMcpKeys.read,
	);
	expect(await call.text()).not.toContain("pending");
	expect(jobs()).toHaveLength(0);
});

it("records a reviewed unverified service on a recorded host and blocks conflicts", async () => {
	const { actions, jobs, dir, sqlite } = await setup();
	const action = "kb_add_service";
	const input = {
		serviceName: "Tautulli",
		serviceId: "tautulli",
		hostId: "nas",
		port: 8181,
		scheme: "http",
		category: "Media",
		container: "tautulli",
	};
	const factsFile = join(dir, "facts.json");
	const facts = () =>
		existsSync(factsFile) ? readFileSync(factsFile, "utf8") : null;
	const factsBefore = facts();
	for (const bad of [
		{ ...input, serviceId: "sonarr" },
		{ ...input, port: 8989 },
		{ ...input, hostId: "missing" },
	])
		expect((await actions({ action, input: bad })).status).toBe(409);
	expect(
		(await actions({ action, input: { ...input, domain: "x.example.org" } }))
			.status,
	).toBe(400);
	expect((await actions({ action, input }, "member")).status).toBe(403);
	expect((await actions({ action, input })).status).toBe(200);
	expect(sqlite.prepare("SELECT id FROM services").all()).toHaveLength(1);
	const [job] = jobs();
	expect(
		(await actions({ approve: job.id, planHash: job.planHash })).status,
	).toBe(200);
	const inventory = JSON.parse(
		readFileSync(join(dir, "inventory.json"), "utf8"),
	);
	const added = inventory.services.find(
		(s: { id: string }) => s.id === "tautulli",
	);
	expect(added).not.toHaveProperty("domain");
	expect(added).toMatchObject({
		id: "tautulli",
		name: "Tautulli",
		category: "Media",
		host: "nas",
		ip: "192.0.2.3",
		port: 8181,
		url: "http://192.0.2.3:8181",
		container: "tautulli",
	});
	expect(inventory.hosts).toHaveLength(1);
	expect(facts()).toBe(factsBefore);
	expect((await actions({ action, input })).status).toBe(409);
});

it("attributes concurrent proposals and approvals to the signed-in admin from the session only", async () => {
	const { actions, rpc, jobs, audit } = await setup();
	const device = (n: number) => ({
		action: "kb_add_device",
		input: {
			deviceName: `Archive ${n}`,
			hostId: `archive-${n}`,
			ip: `192.0.2.${10 + n}`,
			adminPort: 9443,
			adminScheme: "https",
			role: "Storage",
		},
	});
	const spoofed = (token: string, body: unknown) => {
		const request = new Request("https://hub.example.org/", {
			method: "POST",
			headers: sessionHeaders(token),
			body: JSON.stringify(body),
		});
		request.headers.set("X-User-Id", "u-spoofed");
		request.headers.set("X-Forwarded-User", "u-spoofed");
		return request;
	};
	const { handleActionRequest } = await import("./http.server");
	const proposed = await Promise.all([
		handleActionRequest(spoofed(owner, device(1))),
		handleActionRequest(spoofed("second", device(2))),
	]);
	expect(proposed.map((r) => r.status)).toEqual([200, 200]);
	const byHost = (host: string) =>
		jobs().find((job) => job.target === host) as {
			id: string;
			planHash: string;
		};
	const [one, two] = [byHost("archive-1"), byHost("archive-2")];

	// Each admin approves the other's proposal, concurrently.
	const approved = await Promise.all([
		actions({ approve: one.id, planHash: one.planHash }, "second"),
		actions({ approve: two.id, planHash: two.planHash }, owner),
	]);
	expect(approved.map((r) => r.status)).toEqual([200, 200]);

	const rows = audit();
	const row = (action: string, target: string) =>
		rows.find((r) => r.action === action && r.target === target);
	expect(row("kb_add_device", one.id)).toMatchObject({
		actor: "ui",
		userId: "u-admin",
	});
	expect(row("kb_add_device", two.id)).toMatchObject({
		actor: "ui",
		userId: "u-second",
	});
	expect(row("actions.approve", one.id)).toMatchObject({
		actor: "ui",
		outcome: "ok",
		userId: "u-second",
	});
	expect(row("actions.approve", two.id)).toMatchObject({
		actor: "ui",
		outcome: "ok",
		userId: "u-admin",
	});
	const applied = rows.filter((r) => r.action === "kb.add_device");
	expect(applied.map((r) => r.userId).sort()).toEqual(["u-admin", "u-second"]);
	expect(rows.some((r) => r.userId === "u-spoofed")).toBe(false);
	expect(JSON.stringify(rows)).not.toMatch(/@example\.org|test_session|Bearer/);

	// A denied approval still names who tried; MCP proposals carry no signed-in user.
	const wrong =
		(one.planHash.startsWith("0") ? "1" : "0") + one.planHash.slice(1);
	expect((await actions({ approve: one.id, planHash: wrong })).status).toBe(
		409,
	);
	expect(
		audit().find(
			(r) => r.action === "actions.approve" && r.outcome === "denied",
		),
	).toMatchObject({ target: one.id, userId: "u-admin" });
	// A machine-scoped MCP proposal racing a signed-in one never borrows the user.
	await Promise.all([
		rpc("tools/call", { name: "kb_add_device", arguments: device(3).input }),
		handleActionRequest(spoofed(owner, device(4))),
	]);
	const after = audit();
	expect(
		after.find((r) => r.actor === "mcp" && r.action === "kb_add_device"),
	).toMatchObject({ userId: null });
	const four = byHost("archive-4");
	expect(
		after.find((r) => r.action === "kb_add_device" && r.target === four.id),
	).toMatchObject({ actor: "ui", userId: "u-admin" });
});

it("keeps action and MCP tool schemas free of private topology examples while parsing generic inputs", async () => {
	const { actions, rpc } = await setup();
	const { kbRecordFactInputSchema, onboardDevicePlanInputSchema } =
		await import("#/lib/mcp/tools");

	expect(kbRecordFactInputSchema.shape.hostId.description).toBe(
		"Optional related host ID (e.g. example-host, nas-01)",
	);
	expect(onboardDevicePlanInputSchema.shape.deviceName.description).toBe(
		"Human name of the new NAS, server, or appliance (e.g. Backup NAS)",
	);
	expect(onboardDevicePlanInputSchema.shape.ip.description).toBe(
		"Planned static LAN IPv4 address (e.g. 192.0.2.10)",
	);
	expect(onboardDevicePlanInputSchema.shape.subdomain.description).toBe(
		"Short subdomain under the homelab domain (e.g. example-host)",
	);

	const privateIpv4 =
		/\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/;
	const ui = await (await actions()).json();
	const listing = await (await rpc("tools/list")).json();
	for (const serialized of [
		JSON.stringify(ui.actions),
		JSON.stringify(listing.result.tools),
	]) {
		expect(serialized).not.toMatch(privateIpv4);
		expect(serialized).toContain("192.0.2.10");
		expect(serialized).toContain("example-host");
	}

	expect(
		kbRecordFactInputSchema.parse({
			...fact,
			hostId: "example-host",
			serviceId: "plex",
		}),
	).toMatchObject({ hostId: "example-host", serviceId: "plex" });

	const genericDevice = {
		deviceName: "Backup NAS",
		hostId: "example-host",
		ip: "192.0.2.10",
		subdomain: "example-host",
	};
	expect(onboardDevicePlanInputSchema.parse(genericDevice)).toMatchObject({
		...genericDevice,
		adminPort: 9443,
		adminScheme: "https",
	});

	const planned = await (
		await rpc("tools/call", {
			name: "onboard_device_plan",
			arguments: genericDevice,
		})
	).json();
	const body = JSON.parse(planned.result.content[0].text) as {
		dryRun: boolean;
		device: { fqdn: string; ip: string };
	};
	expect(body).toMatchObject({
		dryRun: true,
		device: { fqdn: "example-host.example.org", ip: "192.0.2.10" },
	});
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	editKnowledge,
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
} from "#/lib/test-auth";

const nas = {
	id: "nas",
	name: "Archive NAS",
	role: "Storage",
	ip: "192.0.2.10",
	hardware: { memory: { slots: [8, 16] } },
	volumes: [{ name: "Archive", raid: "RAID 5", state: "degraded" }],
	drives: [{ bay: "04", serial: "BAY04", status: "removed" }],
};
const service = {
	id: "media",
	name: "Media Library",
	category: "Media",
	host: nas.id,
	ip: nas.ip,
	port: 8080,
	url: "https://media.example.org",
	probe: { type: "http", expected: { statuses: [200, 204] } },
};
const inventory = {
	domain: "example.org",
	network: { subnet: "192.0.2.0/24", gateway: { ip: "192.0.2.1" } },
	hosts: [
		nas,
		{ id: "gateway", name: "Gateway", role: "Router", ip: "192.0.2.1" },
	],
	services: [service],
	links: [{ from: "gateway", to: nas.id, label: "LAN" }],
};
const fact = {
	slug: "mirror-first",
	category: "caveat",
	title: "Degraded array",
	summary: "Mirror before replacing disks.",
	content: "Verify the backup on another host.",
	hostId: nas.id,
	serviceId: service.id,
	tags: ["recovery"],
};
const backup = { version: 1, inventory, facts: [fact] };
const counts = { hostsCount: 2, servicesCount: 1, factsCount: 1 };
const ownerToken = "admin";
const mcpToken = testMcpKeys.propose;

afterEach(() => {
	vi.unstubAllEnvs();
});

async function openKb() {
	// Each call must open only its own disposable database.
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-kb-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	const { sqlite } = await import("#/db");
	seedAccounts(sqlite);
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const kb = await import("./engine.server");
	const { handleKbRequest } = await import("./http.server");
	function request(
		query = "",
		body?: unknown,
		token = ownerToken,
		origin?: string | null,
	) {
		const headers = sessionHeaders(token, origin);
		return handleKbRequest(
			new Request(`https://hub.example.org/api/kb${query}`, {
				method: body === undefined ? "GET" : "POST",
				headers,
				body: typeof body === "string" ? body : JSON.stringify(body),
			}),
		);
	}
	return {
		dir,
		sqlite,
		kb,
		handleKbRequest,
		request,
	};
}

it("starts from a file seed and searches its storage, services and caveats", async () => {
	const { dir, kb, request } = await openKb();
	writeFileSync(join(dir, "inventory.json"), JSON.stringify(inventory));
	writeFileSync(join(dir, "facts.json"), JSON.stringify([fact]));
	expect(await kb.ensureKnowledgeBaseLoaded()).toMatchObject(counts);
	const result = await request("?q=bay04&scope=storage");
	expect(await result.json()).toMatchObject({
		hosts: [nas],
		services: [],
		facts: [],
	});
	const storage = await request("?scope=storage");
	expect(await storage.json()).toMatchObject({
		hosts: [nas],
		services: [],
		facts: [],
	});
	expect(
		await kb.searchKnowledgeBase("MEDIA LIBRARY", "services"),
	).toMatchObject({
		hosts: [],
		services: [{ hostId: nas.id }],
		facts: [],
	});
	expect(await kb.searchKnowledgeBase("recovery", "facts")).toMatchObject({
		hosts: [],
		services: [],
		facts: [fact],
	});
	const markdown = await (await request("?format=markdown")).text();
	for (const text of [nas.name, "degraded", "BAY04", fact.summary]) {
		expect(markdown).toContain(text);
	}
});

it("round-trips authenticated backups into a fresh database without credentials or duplicates", async () => {
	const source = await openKb();
	source.sqlite.exec(`
		INSERT INTO providers (id, kind, driver, name, base_url, config_json)
		VALUES ('dns', 'dns', 'example', 'DNS', 'https://dns.example.org', '{"token":"PRIVATE-DNS"}');
		INSERT INTO ai_settings (api_key_enc) VALUES ('PRIVATE-AI');
	`);
	await editKnowledge(backup);
	const response = await source.request("?format=export");
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	const data: unknown = await response.json();
	// Records added after the first start are listed by ID.
	expect(data).toMatchObject({
		...backup,
		inventory: { ...inventory, hosts: [inventory.hosts[1], nas] },
	});
	expect(JSON.stringify(data)).not.toContain("PRIVATE-");

	const target = await openKb();
	for (let i = 0; i < 2; i++) {
		const restored = await target.request("", { action: "import", data });
		expect(restored.status).toBe(200);
		expect(await restored.json()).toMatchObject({ ok: true, ...counts });
	}
	expect(await target.kb.exportKnowledgeBase()).toEqual(data);
	expect(
		target.sqlite
			.prepare("SELECT * FROM audit_log WHERE action = 'kb.import'")
			.all(),
	).toHaveLength(2);
});

it("updates a fact once by slug and audits it without its body", async () => {
	const { kb, request, sqlite } = await openKb();
	await editKnowledge(backup);
	const edit = { ...fact, summary: "Mirror verified. Read only." };
	expect((await request("", edit)).status).toBe(201);
	expect((await kb.getFullKnowledgeSnapshot()).facts).toMatchObject([
		{ ...edit, source: "user" },
	]);
	const audit = sqlite.prepare("SELECT * FROM audit_log").all();
	expect(audit).toContainEqual(
		expect.objectContaining({
			actor: "ui",
			action: "kb_record_fact",
			outcome: "ok",
			user_id: "u-admin",
		}),
	);
	expect(JSON.stringify(audit)).not.toContain(fact.content);
});

it("lets members browse, keeps export, agent pack and writes admin-only and refuses cross-site writes", async () => {
	const { kb, request } = await openKb();
	const write = { action: "import", data: backup };
	for (const token of ["", "incorrect", mcpToken]) {
		expect((await request("", undefined, token)).status).toBe(401);
		expect((await request("", write, token)).status).toBe(401);
	}
	expect((await request("", undefined, "member")).status).toBe(200);
	expect((await request("?q=nas", undefined, "member")).status).toBe(200);
	const workspace = await request("?format=workspace", undefined, "member");
	expect(workspace.status).toBe(200);
	expect(workspace.headers.get("Content-Disposition")).toBeNull();
	expect(await workspace.json()).toMatchObject({ version: 1 });
	for (const query of ["?format=export", "?format=markdown"])
		expect((await request(query, undefined, "member")).status).toBe(403);
	for (const token of ["member", "banned"])
		expect((await request("", write, token)).status).toBe(403);
	for (const origin of [null, "https://evil.example.net"])
		expect((await request("", write, ownerToken, origin)).status).toBe(403);
	expect((await kb.exportKnowledgeBase()).inventory.hosts).toEqual([]);
	expect((await request("", write)).status).toBe(200);
});

it("hands MAC addresses that servers know to signed-in people beside the records, and to nothing else", async () => {
	const { kb, request, sqlite } = await openKb();
	await editKnowledge(backup);
	const mac = "a4:ae:11:00:00:01";
	const at = new Date().toISOString();
	const save = (config: object) =>
		sqlite
			.prepare(
				"INSERT OR REPLACE INTO providers (id, kind, driver, name, base_url, config_json) VALUES ('dns', 'dns', 'pihole', 'LAN DNS', 'http://10.7.64.12', ?)",
			)
			.run(JSON.stringify({ lastOkAt: at, ...config }));
	const devices = async () =>
		(await (await request("?format=devices", undefined, "member")).json())
			.devices;
	save({
		devices: [
			{ mac, addresses: [{ ip: nas.ip, at }], maker: "Example Storage" },
			{ mac: "a4:ae:11:00:00:02", addresses: [{ ip: "10.99.99.99", at }] },
		],
	});
	// Only devices that are recorded, each with who heard it and when.
	expect(await devices()).toEqual({
		[nas.id]: {
			mac,
			randomMac: false,
			addresses: [nas.ip],
			name: null,
			maker: "Example Storage",
			observations: [
				{
					mac,
					ip: nas.ip,
					maker: "Example Storage",
					source: "LAN DNS",
					at,
				},
			],
		},
	});
	for (const query of [
		"",
		"?format=workspace",
		"?format=export",
		"?format=markdown",
	])
		expect(await (await request(query)).text()).not.toContain(mac);
	expect(JSON.stringify(await kb.searchKnowledgeBase(""))).not.toContain(mac);
	// What the device said when it was asked last stands beside the rest, and nowhere else.
	sqlite.exec(`
		INSERT INTO discovery_runs (id, scope_json, budget_json, status, started_at) VALUES ('scan', '{}', '{}', 'completed', '${at}');
		INSERT INTO discovery_hosts (run_id, ip, state) VALUES ('scan', '${nas.ip}', 'answered');
		INSERT INTO discovery_observations (id, run_id, ip, port, source, kind, value, at) VALUES
			('o1', 'scan', '${nas.ip}', 5353, 'mdns', 'self-kind', 'NAS', '${at}'),
			('o2', 'scan', '${nas.ip}', 5353, 'mdns', 'self-product', 'Example DS1', '${at}');
	`);
	expect((await devices())[nas.id]).toMatchObject({
		mac,
		observations: [
			{ source: "LAN DNS" },
			{ by: "device", kind: "NAS", product: "Example DS1" },
		],
	});
	for (const query of ["", "?format=workspace", "?format=markdown"])
		expect(await (await request(query)).text()).not.toContain("Example DS1");
	sqlite.exec("DELETE FROM discovery_runs");
	// Seen two days ago, or read two days ago: nobody knows who is there now.
	const old = new Date(Date.now() - 48 * 60 * 60_000).toISOString();
	save({ devices: [{ mac, addresses: [{ ip: nas.ip, at: old }] }] });
	expect(await devices()).toEqual({});
	const leased = [{ mac, addresses: [{ ip: nas.ip, at: old, leased: true }] }];
	save({ lastOkAt: old, devices: leased });
	expect(await devices()).toEqual({});
	// A lease given long ago still holds while the server lists it.
	save({ devices: leased });
	expect((await devices())[nas.id].mac).toBe(mac);
});

it("maps every KB method, format and write to anonymous, member and admin", async () => {
	const { handleKbRequest, kb, request } = await openKb();
	const memberReads = [
		"",
		"?q=nas",
		"?scope=storage",
		"?format=json",
		"?format=workspace",
		"?format=devices",
	];
	for (const query of [
		...memberReads,
		"?format=export",
		"?format=markdown",
		"?format=bogus",
	]) {
		expect((await request(query, undefined, "")).status).toBe(401);
		expect((await request(query, undefined, "banned")).status).toBe(403);
		expect((await request(query, undefined, "member")).status).toBe(
			memberReads.includes(query) ? 200 : 403,
		);
		expect((await request(query)).status).toBe(
			query === "?format=bogus" ? 400 : 200,
		);
	}
	const writes = [
		{ action: "import", data: backup },
		fact,
		{ action: "retry" },
	];
	for (const body of writes) {
		expect((await request("", body, "")).status).toBe(401);
		for (const token of ["member", "banned"])
			expect((await request("", body, token)).status).toBe(403);
	}
	const { inventory: unchanged, facts } = await kb.exportKnowledgeBase();
	expect(unchanged.hosts).toEqual([]);
	expect(facts).toEqual([]);
	expect((await request("", writes[0])).status).toBe(200);
	expect((await request("", { ...fact, slug: "admin-fact" })).status).toBe(201);
	expect((await request("", writes[2])).status).toBe(200);

	const call = (
		method: string,
		token: string,
		headers: Record<string, string> = {},
	) => {
		const init = sessionHeaders(token);
		for (const [key, value] of Object.entries(headers)) init.set(key, value);
		return handleKbRequest(
			new Request("https://hub.example.org/api/kb", { method, headers: init }),
		);
	};
	for (const method of ["PUT", "PATCH", "DELETE", "HEAD"]) {
		expect((await call(method, "")).status).toBe(401);
		expect((await call(method, "member")).status).toBe(403);
		expect((await call(method, ownerToken)).status).toBe(405);
	}
	// Machine credentials are refused even beside a valid admin session.
	for (const method of ["GET", "POST"])
		for (const header of [
			{ Authorization: `Bearer ${mcpToken}` },
			{ "x-api-key": "ak_synthetic_key" },
		] as Record<string, string>[])
			expect((await call(method, ownerToken, header)).status).toBe(401);
});

it("rejects malformed, oversized and invalid imports before modifying any state", async () => {
	const { kb, request } = await openKb();
	await editKnowledge(backup);
	const before = await kb.exportKnowledgeBase();
	expect((await request("?scope=invalid&q=nas")).status).toBe(400);
	expect((await request("", "{")).status).toBe(400);
	expect((await request("", "x".repeat(4 * 1024 * 1024 + 1))).status).toBe(413);
	for (const change of [
		{ version: 2 },
		{ facts: [{ ...fact, hostId: "missing" }] },
		{ facts: [{ ...fact, content: "api_key=PRIVATE" }] },
		{ inventory: { ...inventory, hosts: [...inventory.hosts, nas] } },
		{ inventory: { ...inventory, services: [{ ...service, port: 65536 }] } },
		{
			inventory: { ...inventory, services: [{ ...service, url: "not a URL" }] },
		},
		{
			inventory: {
				...inventory,
				services: [{ ...service, probe: { options: { apiKey: "PRIVATE" } } }],
			},
		},
		{
			inventory: {
				...inventory,
				services: [{ ...service, url: "https://user:PRIVATE@example.org" }],
			},
		},
		{ inventory: { ...inventory, token: "PRIVATE" } },
	]) {
		const result = await request("", {
			action: "import",
			data: { ...backup, ...change },
		});
		expect(result.status).toBe(400);
		expect(await result.text()).not.toContain("PRIVATE");
	}
	expect(await kb.exportKnowledgeBase()).toEqual(before);
});

it("rejects a link type that collides with a recorded one after slugging", async () => {
	const { kb } = await openKb();
	const withLink = (type: string) => ({
		...backup,
		inventory: {
			...inventory,
			links: [{ from: "gateway", to: nas.id, label: "Core", type }],
		},
	});
	await editKnowledge(withLink("uplink/core"));
	const original = await kb.exportKnowledgeBase();
	expect(original.inventory.links).toContainEqual(
		expect.objectContaining({ type: "uplink/core" }),
	);
	await expect(editKnowledge(withLink("uplink core"))).rejects.toBeInstanceOf(
		kb.KnowledgeValidationError,
	);
	expect(await kb.exportKnowledgeBase()).toEqual(original);
});

it("stores no invented subnet or gateway for a fresh KB and keeps owner-supplied ones", async () => {
	const fresh = await openKb();
	writeFileSync(
		join(fresh.dir, "inventory.json"),
		JSON.stringify({ domain: "example.org", hosts: [] }),
	);
	await fresh.kb.ensureKnowledgeBaseLoaded();
	const empty = await fresh.kb.exportKnowledgeBase();
	expect(empty.inventory.network?.subnet).toBeUndefined();
	expect(empty.inventory.network?.gateway?.ip).toBeUndefined();
	expect(JSON.stringify(empty)).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);

	const owned = await openKb();
	writeFileSync(join(owned.dir, "inventory.json"), JSON.stringify(inventory));
	await owned.kb.ensureKnowledgeBaseLoaded();
	expect(
		(await owned.kb.exportKnowledgeBase()).inventory.network,
	).toMatchObject(inventory.network);
});

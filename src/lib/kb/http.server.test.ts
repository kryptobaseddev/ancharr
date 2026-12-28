import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { noteCategories, noteMinimum } from "#/components/knowledge-explorer";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testOrigin,
} from "#/lib/test-auth";
import { readWorkspaceArchive } from "./workspace-query";

const incoming = {
	version: 1 as const,
	inventory: {
		hosts: [{ id: "nas", name: "Storage", ip: "192.0.2.3", role: "Files" }],
	},
	facts: [],
};
const preview = (data: unknown) => JSON.stringify({ action: "preview", data });

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

async function fixture() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-preview-"));
	const kbDir = join(dir, "kb");
	mkdirSync(kbDir);
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", kbDir);
	// A preview must succeed without trying to hydrate this broken local inventory.
	const seed = join(kbDir, "inventory.json");
	writeFileSync(seed, "{broken");
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { handleKbRequest, kbRevisionHeader } = await import("./http.server");
	const total = sqlite.prepare("SELECT total_changes()").pluck();
	const before = total.get();
	const call = (body?: string, headers = sessionHeaders("admin"), query = "") =>
		handleKbRequest(
			new Request(`${testOrigin}/api/kb${query}`, {
				method: body === undefined ? "GET" : "POST",
				headers,
				body,
			}),
		);
	function unchanged() {
		expect(total.get()).toBe(before);
		expect(readdirSync(kbDir)).toEqual(["inventory.json"]);
		expect(readFileSync(seed, "utf8")).toBe("{broken");
	}
	return { call, unchanged, kbRevisionHeader, seed, sqlite };
}

it("returns only the validated v1 upload without loading, merging or saving anything", async () => {
	const { call, unchanged, kbRevisionHeader } = await fixture();
	const host = incoming.inventory.hosts[0];
	const response = await call(
		preview({
			...incoming,
			inventory: { hosts: [{ ...host, name: " Storage " }] },
		}),
	);
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(response.headers.has(kbRevisionHeader)).toBe(false);
	expect(await response.json()).toStrictEqual(incoming);
	unchanged();
});

it("requires the same trusted owner session as import even with a workspace query", async () => {
	const { call, unchanged } = await fixture();
	for (const [name, status] of [
		["", 401],
		["member", 403],
		["banned", 403],
	] as const) {
		expect(
			(await call(preview(incoming), sessionHeaders(name), "?format=workspace"))
				.status,
		).toBe(status);
	}
	for (const key of ["Authorization", "X-API-Key"]) {
		const headers = sessionHeaders("admin");
		headers.set(key, "synthetic");
		expect((await call(preview(incoming), headers)).status).toBe(401);
	}
	for (const origin of [null, "https://outside.example.test"]) {
		expect(
			(await call(preview(incoming), sessionHeaders("admin", origin))).status,
		).toBe(403);
	}
	unchanged();
});

it("rejects invalid, restricted and oversized previews with fixed errors and no writes", async () => {
	const { call, unchanged } = await fixture();
	const restricted = {
		...incoming,
		inventory: { owner: "token=private-value" },
	};
	for (const body of [
		"{private-value",
		preview({ ...incoming, version: 2 }),
		preview({ ...incoming, inventory: { hosts: [{ name: "private-value" }] } }),
		preview(restricted),
		JSON.stringify({
			action: "preview",
			data: incoming,
			expected: "private-value",
		}),
		JSON.stringify({ action: "import", data: restricted }),
	]) {
		const response = await call(body);
		expect(response.status).toBe(400);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.text()).not.toContain("private-value");
	}
	const huge = await call(
		preview({ ...incoming, inventory: { owner: "é".repeat(2 * 1024 * 1024) } }),
	);
	expect(huge.status).toBe(413);
	expect(await huge.json()).toEqual({ ok: false, error: "Request too large" });
	unchanged();
});

it("answers every read and write with the import's reason until an admin's retry succeeds", async () => {
	const { call, seed } = await fixture();
	const post = (body: unknown, user = "admin") =>
		call(JSON.stringify(body), sessionHeaders(user));
	for (const response of [
		await call(undefined, undefined, "?format=export"),
		await post({ action: "import", data: incoming }),
		await post({ action: "retry" }),
	]) {
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			ok: false,
			code: "kb_unavailable",
			error: expect.stringContaining(
				"in the knowledge folder could not be read",
			),
		});
	}
	writeFileSync(seed, JSON.stringify(incoming.inventory));
	// Only an admin's retry repeats the import.
	expect(
		(await call(undefined, sessionHeaders("member"), "?format=workspace"))
			.status,
	).toBe(503);
	expect((await post({ action: "retry" }, "member")).status).toBe(403);
	expect((await post({ action: "retry" })).status).toBe(200);
	const read = await call(
		undefined,
		sessionHeaders("member"),
		"?format=workspace",
	);
	expect(readWorkspaceArchive(await read.json()).inventory.hosts).toMatchObject(
		incoming.inventory.hosts,
	);
});

it("validates the returned workspace and keeps the owner's revision and download policy", async () => {
	const { call, kbRevisionHeader } = await fixture();
	const engine = await import("./engine.server");
	const exported = vi
		.spyOn(engine, "exportKnowledgeBase")
		.mockResolvedValue(incoming);
	// Marking reads the open knowledge base, which this fixture does not have.
	vi.spyOn(engine, "exportMarked").mockImplementation(
		async (records) => records ?? incoming,
	);
	const browse = await call(
		undefined,
		sessionHeaders("member"),
		"?format=workspace",
	);
	const download = await call(
		undefined,
		sessionHeaders("admin"),
		"?format=export",
	);
	for (const response of [browse, download]) {
		expect(response.status).toBe(200);
		const archive = readWorkspaceArchive(await response.json());
		expect(archive).toEqual(incoming);
		expect(response.headers.get(kbRevisionHeader)).toBe(
			engine.knowledgeRevision(archive),
		);
	}
	expect(browse.headers.has("Content-Disposition")).toBe(false);
	expect(download.headers.get("Content-Disposition")).toContain("attachment");
	expect(
		(await call(undefined, sessionHeaders("member"), "?format=export")).status,
	).toBe(403);
	exported.mockResolvedValueOnce({
		...incoming,
		inventory: { owner: "token=private-value" },
	});
	const bad = await call(
		undefined,
		sessionHeaders("member"),
		"?format=workspace",
	);
	expect(bad.status).toBe(400);
	expect(await bad.text()).not.toContain("private-value");
});

it("guards malformed workspace collections and keeps signed-in cache and expiry behavior", async () => {
	for (const response of [
		null,
		[],
		{ ...incoming, version: 2 },
		{ ...incoming, unrelated: true },
		{ ...incoming, inventory: null },
		{ ...incoming, facts: [{}] },
		{ ...incoming, inventory: { services: "invalid" } },
		{
			...incoming,
			inventory: {
				hosts: [{ ...incoming.inventory.hosts[0], volumes: [null] }],
			},
		},
	]) {
		expect(() => readWorkspaceArchive(response)).toThrow(
			"Invalid workspace response",
		);
	}
	// No runtime archive schema is needed on the signed-in client path.
	vi.resetModules();
	vi.doMock("./archive", () => {
		throw new Error("Unexpected schema import");
	});
	onTestFinished(() => {
		vi.doUnmock("./archive");
	});
	const { workspaceSnapshotQuery, WorkspaceUnauthorizedError } = await import(
		"./workspace-query"
	);
	const client = new QueryClient();
	onTestFinished(() => client.clear());
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json(incoming))
		.mockResolvedValueOnce(new Response(null, { status: 401 }))
		.mockResolvedValueOnce(Response.json({ version: 1 }))
		.mockResolvedValueOnce(
			Response.json(
				{ code: "kb_unavailable", error: "Free some space." },
				{ status: 503 },
			),
		);
	vi.stubGlobal("fetch", fetch);
	expect(await client.query(workspaceSnapshotQuery("member"))).toEqual({
		userId: "member",
		archive: incoming,
	});
	expect(fetch).toHaveBeenCalledWith(
		"/api/kb?format=workspace",
		expect.objectContaining({
			credentials: "same-origin",
			redirect: "error",
			cache: "no-store",
			signal: expect.any(AbortSignal),
		}),
	);
	await expect(
		client.query(workspaceSnapshotQuery("other")),
	).rejects.toBeInstanceOf(WorkspaceUnauthorizedError);
	await expect(client.query(workspaceSnapshotQuery("third"))).rejects.toThrow(
		"Invalid workspace response",
	);
	await expect(
		client.query(workspaceSnapshotQuery("fourth")),
	).rejects.toMatchObject({
		name: "KnowledgeUnavailableError",
		message: "Free some space.",
	});
});

it("names the unreadable file and its folder to an administrator, never to a member", async () => {
	const { call } = await fixture();
	for (const query of ["", "?format=workspace"]) {
		const member = await call(undefined, sessionHeaders("member"), query);
		expect(member.status).toBe(503);
		expect(await member.json()).toEqual({
			ok: false,
			code: "kb_unavailable",
			error:
				"The knowledge base could not be opened. An administrator has to look at it.",
		});
		const admin = await call(undefined, sessionHeaders("admin"), query);
		expect((await admin.json()).error).toMatch(/file inventory\.json .*\/kb/);
	}
});

it("lists, serves and dismisses kept records for an administrator only", async () => {
	const { call } = await fixture();
	const { sqlite } = await import("#/db");
	const { recordKnowledgeEvent } = await import("./akb/notices.server");
	recordKnowledgeEvent(sqlite, {
		action: "kb.older_release",
		detail: "Changed",
		notice: {
			kind: "older-release",
			count: 1,
			detail: ["host:nas"],
			file: incoming,
		},
	});
	const get = (query: string, name = "admin") =>
		call(undefined, sessionHeaders(name), query);
	for (const query of ["?format=notices", "?format=notice&id=1"])
		expect((await get(query, "member")).status).toBe(403);
	expect(await (await get("?format=notices")).json()).toMatchObject({
		notices: [
			{ id: 1, kind: "older-release", detail: ["host:nas"], file: true },
		],
	});
	// The file goes straight into the existing import preview.
	const file = await (await get("?format=notice&id=1")).json();
	expect((await call(preview(file))).status).toBe(200);
	expect((await get("?format=notice&id=2")).status).toBe(404);
	const dismiss = JSON.stringify({ action: "dismiss-notice", id: 1 });
	expect((await call(dismiss, sessionHeaders("member"))).status).toBe(403);
	expect((await call(dismiss)).status).toBe(200);
	expect((await call(dismiss)).status).toBe(404);
	expect(await (await get("?format=notices")).json()).toEqual({ notices: [] });
	expect((await get("?format=notice&id=1")).status).toBe(200);
});

it("creates, searches, and cursor-paginates assistant memory via AKB", async () => {
	const { call, seed, sqlite } = await fixture();
	seedAccounts(sqlite);
	writeFileSync(seed, JSON.stringify(incoming.inventory));
	expect((await call(JSON.stringify({ action: "retry" }))).status).toBe(200);

	// Create two preferences with expected: null (atomic create-only)
	expect(
		(
			await call(
				JSON.stringify({
					action: "set-preference",
					topic: "backup-window",
					value: "Run backups at 03:00",
					expected: null,
				}),
			)
		).status,
	).toBe(200);
	expect(
		(
			await call(
				JSON.stringify({
					action: "set-preference",
					topic: "scan-pace",
					value: "Use slow scanning on VLAN 10",
					expected: null,
				}),
			)
		).status,
	).toBe(200);
	// Repeating expected: null on an existing topic conflicts (409) instead of overwriting.
	expect(
		(
			await call(
				JSON.stringify({
					action: "set-preference",
					topic: "scan-pace",
					value: "Overwrite attempt",
					expected: null,
				}),
			)
		).status,
	).toBe(409);

	// AKB cursor pagination (?format=memory&limit=1&after=...)
	expect(
		(await call(undefined, sessionHeaders("member"), "?format=memory")).status,
	).toBe(403);
	const page1 = (await (
		await call(undefined, sessionHeaders("admin"), "?format=memory&limit=1")
	).json()) as { items: { kind: string; topic?: string }[] };
	expect(page1.items).toHaveLength(1);
	expect(page1.items[0]?.topic).toBe("backup-window");

	const page2 = (await (
		await call(
			undefined,
			sessionHeaders("admin"),
			"?format=memory&limit=1&after=preference.backup-window",
		)
	).json()) as { items: { kind: string; topic?: string }[] };
	expect(page2.items).toHaveLength(1);
	expect(page2.items[0]?.topic).toBe("scan-pace");

	// AKB search over memory (?format=memory&q=...)
	const searched = (await (
		await call(undefined, sessionHeaders("admin"), "?format=memory&q=backups")
	).json()) as { items: { kind: string; topic?: string }[] };
	expect(searched.items.map((item) => item.topic)).toContain("backup-window");
});

it("saves a note of every category the form offers, down to the shortest text it allows", async () => {
	const { call, seed, sqlite } = await fixture();
	seedAccounts(sqlite);
	writeFileSync(seed, JSON.stringify(incoming.inventory));
	expect((await call(JSON.stringify({ action: "retry" }))).status).toBe(200);
	for (const category of Object.keys(noteCategories)) {
		const response = await call(
			JSON.stringify({
				title: `A ${category} note`,
				category,
				summary: "s".repeat(noteMinimum.summary),
				content: "c".repeat(noteMinimum.content),
			}),
		);
		expect([category, response.status]).toEqual([category, 201]);
	}
});

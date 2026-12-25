import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { reviewKnowledgeImport } from "#/components/knowledge-import-review";
import { parseKnowledgeArchive } from "#/lib/kb/archive";
import { seedAccounts, sessionHeaders, stubAuth } from "#/lib/test-auth";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Isolated temp DB and KB with a synthetic inventory (RFC 5737 addresses only). */
async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-kb-guard-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({
			domain: "example.org",
			network: { subnet: "192.0.2.0/24", gateway: { ip: "192.0.2.1" } },
			hosts: [
				{ id: "nas", role: "Storage", name: "Test NAS", ip: "192.0.2.3" },
			],
			services: [
				{
					id: "media",
					host: "nas",
					name: "Media",
					category: "Media",
					ip: "192.0.2.3",
					port: 8096,
					url: "http://192.0.2.3:8096",
				},
			],
		}),
	);
	const { sqlite } = await import("#/db");
	seedAccounts(sqlite);
	const { handleKbRequest } = await import("./http.server");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const call = (query: string, body?: string) =>
		handleKbRequest(
			new Request(`https://hub.example.org/api/kb${query}`, {
				method: body === undefined ? "GET" : "POST",
				headers: sessionHeaders("admin"),
				body,
			}),
		);
	const exported = async () => {
		const response = await call("?format=export");
		expect(response.status).toBe(200);
		return {
			archive: parseKnowledgeArchive(await response.json()),
			revision: response.headers.get("X-Ancharr-KB-Revision"),
		};
	};
	return { call, exported };
}

const fact = (slug: string) => ({
	slug,
	category: "caveat",
	title: slug,
	summary: "Synthetic note.",
	content: "Synthetic note for the import guard.",
});

it("round-trips an export through the preview as no change and imports it unchanged", async () => {
	const { call, exported } = await setup();
	const before = await exported();
	expect(before.revision).toMatch(/^[0-9a-f]{64}$/);
	expect(reviewKnowledgeImport(before.archive, before.archive).hasChanges).toBe(
		false,
	);
	const workspace = await call("?format=workspace");
	expect(workspace.headers.get("X-Ancharr-KB-Revision")).toBe(before.revision);
	const imported = await call(
		"",
		JSON.stringify({
			action: "import",
			data: before.archive,
			expected: before.revision,
		}),
	);
	expect(imported.status).toBe(200);
	expect(await exported()).toEqual(before);
});

it("refuses an import whose preview went stale with 409 and writes nothing", async () => {
	const { call, exported } = await setup();
	const before = await exported();
	// Another admin records a note after the preview was built.
	expect((await call("", JSON.stringify(fact("added-elsewhere")))).status).toBe(
		201,
	);
	const changed = await exported();
	expect(changed.revision).not.toBe(before.revision);
	const incoming = { version: 1, inventory: {}, facts: [fact("from-file")] };
	const stale = await call(
		"",
		JSON.stringify({
			action: "import",
			data: incoming,
			expected: before.revision,
		}),
	);
	expect(stale.status).toBe(409);
	expect(await stale.json()).toMatchObject({ ok: false, code: "kb_changed" });
	expect(await exported()).toEqual(changed);
	// Supported clients that send no revision keep working, and a current revision imports.
	expect(
		(await call("", JSON.stringify({ action: "import", data: incoming })))
			.status,
	).toBe(200);
	expect((await exported()).archive.facts.map((row) => row.slug)).toContain(
		"from-file",
	);
	expect(
		(
			await call(
				"",
				JSON.stringify({ action: "import", data: incoming, expected: "nope" }),
			)
		).status,
	).toBe(400);
});

it("rejects request bodies over the 4 MiB limit before any write", async () => {
	const { call, exported } = await setup();
	const before = await exported();
	const body = JSON.stringify({
		action: "import",
		data: {
			version: 1,
			inventory: {},
			facts: [{ ...fact("huge"), content: "x".repeat(4 * 1024 * 1024) }],
		},
	});
	const response = await call("", body);
	expect(response.status).toBe(413);
	expect(await exported()).toEqual(before);
});

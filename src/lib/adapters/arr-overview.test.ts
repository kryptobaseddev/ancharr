import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
} from "#/lib/test-auth";
import { summarizeArrProviders } from "./arr-overview.server";
import type { Provider } from "./providers";

const TEST_MASTER_KEY = "0123456789abcdef".repeat(4);

afterEach(() => {
	vi.unstubAllEnvs();
});

const CHECKED_AT = "2026-06-01T12:00:00.000Z";

function makeProvider(
	id: string,
	driver: Provider["driver"],
	name: string,
	reading?: Provider["reading"],
): Provider {
	return {
		id,
		driver,
		name,
		baseUrl: "http://192.168.1.20:8989",
		updatedAt: CHECKED_AT,
		...(reading && { reading }),
	};
}

it("aggregates queues, missing media, health warnings, and chronologically sorted calendar across *arr providers while excluding failed items", () => {
	const radarr = makeProvider("radarr-1", "radarr", "Home Radarr", {
		ok: true,
		checkedAt: CHECKED_AT,
		detail: "5 items reported.",
		items: [
			{
				id: "radarr:queue:10",
				name: "Arrival (2016)",
				kind: "transfer",
				status: "Downloading",
				progress: 60,
			},
			{
				id: "radarr:missing:total",
				name: "Missing monitored items",
				kind: "missing",
				status: "4 missing",
				detail: "Showing the first 1",
			},
			{
				id: "radarr:missing:5",
				name: "Dune (2021)",
				kind: "missing",
				status: "Missing",
				detail: "Monitored and not downloaded",
			},
			{
				id: "radarr:calendar:2",
				name: "Future Film (2026)",
				kind: "upcoming",
				status: "Due 2026-06-10",
				labels: { date: "2026-06-10" },
			},
			{
				id: "radarr:health:1",
				name: "RootFolderCheck",
				kind: "service",
				status: "Warning",
				detail: "Low disk space",
			},
		],
	});

	const sonarr = makeProvider("sonarr-1", "sonarr", "Home Sonarr", {
		ok: true,
		checkedAt: CHECKED_AT,
		detail: "4 items reported.",
		items: [
			{
				id: "sonarr:queue:11",
				name: "Silo S02E05",
				kind: "transfer",
				status: "Queued",
			},
			{
				id: "sonarr:missing:total",
				name: "Missing monitored items",
				kind: "missing",
				status: "1 missing",
			},
			{
				id: "sonarr:missing:9",
				name: "Silo S02E04",
				kind: "missing",
				status: "Missing",
			},
			{
				id: "sonarr:calendar:3",
				name: "Silo S02E06",
				kind: "upcoming",
				status: "Due 2026-06-03",
				labels: { date: "2026-06-03" },
			},
		],
	});

	const prowlarr = makeProvider("prowlarr-1", "prowlarr", "Prowlarr", {
		ok: true,
		checkedAt: CHECKED_AT,
		detail: "1 item reported.",
		items: [
			{
				id: "prowlarr:health:0",
				name: "IndexerStatusCheck",
				kind: "service",
				status: "Error",
				detail: "Indexer offline",
			},
		],
	});

	const bazarr = makeProvider("bazarr-1", "bazarr", "Bazarr", {
		ok: true,
		checkedAt: CHECKED_AT,
		detail: "1 item reported.",
		items: [
			{
				id: "bazarr:status",
				name: "Subtitle service",
				kind: "service",
				status: "Ready",
				detail: "1.4.2",
			},
		],
	});

	const lidarrFailed = makeProvider("lidarr-1", "lidarr", "Lidarr", {
		ok: false,
		checkedAt: CHECKED_AT,
		detail: "Provider request timed out",
		items: [
			{
				id: "lidarr:queue:99",
				name: "Must not appear from failed reading",
				kind: "transfer",
				status: "Downloading",
			},
		],
	});

	const plex = makeProvider("plex-1", "plex", "Plex", {
		ok: true,
		checkedAt: CHECKED_AT,
		detail: "1 item reported.",
		items: [
			{
				id: "plex:stream:1",
				name: "Non-arr stream",
				kind: "stream",
				status: "Playing",
			},
		],
	});

	const overview = summarizeArrProviders([
		radarr,
		sonarr,
		prowlarr,
		bazarr,
		lidarrFailed,
		plex,
	]);

	expect(overview.connections).toHaveLength(5);
	expect(
		overview.connections.find((c) => c.providerId === "lidarr-1"),
	).toMatchObject({
		lastCheck: "failed",
		detail: "Provider request timed out",
	});
	expect(overview.queues.map((q) => q.name)).toEqual([
		"Arrival (2016)",
		"Silo S02E05",
	]);
	expect(overview.missing.totals).toEqual([
		expect.objectContaining({ driver: "radarr", count: 4 }),
		expect.objectContaining({ driver: "sonarr", count: 1 }),
	]);
	expect(overview.missing.items.map((m) => m.name)).toEqual([
		"Dune (2021)",
		"Silo S02E04",
	]);
	expect(overview.health.map((h) => `${h.driver}:${h.name}`)).toEqual([
		"radarr:RootFolderCheck",
		"prowlarr:IndexerStatusCheck",
		"bazarr:Subtitle service",
	]);
	// Calendar sorted chronologically (2026-06-03 before 2026-06-10).
	expect(overview.calendar.map((c) => `${c.date}:${c.name}`)).toEqual([
		"2026-06-03:Silo S02E06",
		"2026-06-10:Future Film (2026)",
	]);
	expect(JSON.stringify(overview)).not.toContain(
		"Must not appear from failed reading",
	);
	expect(JSON.stringify(overview)).not.toContain("Non-arr stream");

	// Driver filter narrows cleanly.
	const onlySonarr = summarizeArrProviders([radarr, sonarr], {
		driver: "sonarr",
	});
	expect(onlySonarr.connections).toHaveLength(1);
	expect(onlySonarr.queues.map((q) => q.name)).toEqual(["Silo S02E05"]);
});

it("exposes arr_overview through the unified Action Registry, Hub AI tools, and MCP with zero live calls", async () => {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-arr-overview-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("ANCHARR_MASTER_KEY", TEST_MASTER_KEY);
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({ domain: "example.org", hosts: [], services: [] }),
	);
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { providers } = await import("#/db/schema");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const { createAncharrAiTools } = await import("#/lib/mcp/tools");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");

	db.insert(providers)
		.values({
			id: "sonarr-main",
			kind: "arr",
			driver: "sonarr",
			name: "Main Sonarr",
			baseUrl: "http://192.168.1.25:8989",
			configJson: JSON.stringify({
				reading: {
					ok: true,
					checkedAt: CHECKED_AT,
					detail: "3 items reported.",
					items: [
						{
							id: "sonarr:queue:1",
							name: "Andor S02E01",
							kind: "transfer",
							status: "Downloading",
							progress: 45,
						},
						{
							id: "sonarr:missing:total",
							name: "Missing monitored items",
							kind: "missing",
							status: "2 missing",
						},
						{
							id: "sonarr:calendar:1",
							name: "Andor S02E02",
							kind: "upcoming",
							status: "Due 2026-06-08",
							labels: { date: "2026-06-08" },
						},
					],
				},
			}),
		})
		.run();

	// 1. Admin UI via POST /api/actions
	const uiResp = await handleActionRequest(
		new Request("https://hub.example.org/api/actions", {
			method: "POST",
			headers: sessionHeaders("admin"),
			body: JSON.stringify({ action: "arr_overview", input: {} }),
		}),
	);
	expect(uiResp.status).toBe(200);
	const uiBody = (await uiResp.json()) as {
		result: { queues: { name: string }[]; calendar: { name: string }[] };
	};
	expect(uiBody.result.queues[0]?.name).toBe("Andor S02E01");
	expect(uiBody.result.calendar[0]?.name).toBe("Andor S02E02");

	// Member cannot hit /api/actions directly.
	const memberResp = await handleActionRequest(
		new Request("https://hub.example.org/api/actions", {
			method: "POST",
			headers: sessionHeaders("member"),
			body: JSON.stringify({ action: "arr_overview", input: {} }),
		}),
	);
	expect(memberResp.status).toBe(403);

	// 2. Hub AI tool execution
	const aiTool = createAncharrAiTools().find(
		(tool) => tool.name === "arr_overview",
	);
	expect(aiTool?.execute).toBeDefined();
	const aiResult = (await aiTool?.execute?.({})) as {
		missing: { totals: { count: number }[] };
	};
	expect(aiResult.missing.totals[0]?.count).toBe(2);

	// 3. MCP read-scoped key
	const mcpResp = await handleMcpRequest(
		new Request("https://hub.example.org/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${testMcpKeys.read}`,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "arr_overview", arguments: {} },
			}),
		}),
	);
	expect(mcpResp.status).toBe(200);
	const mcpText = await mcpResp.text();
	expect(mcpText).toContain("Andor S02E01");
	expect(mcpText).toContain("2026-06-08");
});

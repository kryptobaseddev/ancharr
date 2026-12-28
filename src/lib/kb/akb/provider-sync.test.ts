import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq } from "drizzle-orm";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testOrigin,
	testProof,
} from "#/lib/test-auth";

const TEST_MASTER_KEY = "0123456789abcdef".repeat(4);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-kb-sync-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("ANCHARR_MASTER_KEY", TEST_MASTER_KEY);
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({
			domain: "example.org",
			hosts: [
				{
					id: "nas-01",
					name: "Main NAS",
					role: "Storage",
					ip: "192.168.1.40",
				},
			],
			services: [],
		}),
	);

	const { sqlite } = await import("#/db");
	seedAccounts(sqlite);
	const { closePrimary } = await import("./runtime.server");
	onTestFinished(async () => {
		await closePrimary();
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const { saveProvider, pollProvider, removeProvider } = await import(
		"#/lib/adapters/registry.server"
	);
	const { listSyncedProviderReadings } = await import("./provider-sync.server");
	const { compileAgentContextPack, exportKnowledgeBase } = await import(
		"#/lib/kb/engine.server"
	);
	const { handleKbRequest } = await import("#/lib/kb/http.server");
	const { createAncharrAiTools } = await import("#/lib/mcp/tools");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");

	return {
		saveProvider,
		pollProvider,
		removeProvider,
		listSyncedProviderReadings,
		compileAgentContextPack,
		exportKnowledgeBase,
		handleKbRequest,
		createAncharrAiTools,
		handleMcpRequest,
	};
}

it("synchronizes Plex/Tautulli streams, read-only NAS RAID health, and Home Assistant entities into AKB with freshness timestamps", async () => {
	const t = await setup();

	const { provider: plex } = t.saveProvider({
		action: "save",
		driver: "plex",
		name: "Living Room Plex",
		baseUrl: "http://192.168.1.20:32400",
		token: "synthetic-plex-secret",
	});
	const { provider: tautulli } = t.saveProvider({
		action: "save",
		driver: "tautulli",
		name: "Media Tautulli",
		baseUrl: "http://192.168.1.21:8181",
		token: "synthetic-tautulli-secret",
	});
	const { provider: synology } = t.saveProvider({
		action: "save",
		driver: "synology",
		name: "Archive Synology",
		baseUrl: "http://192.168.1.40:9100",
	});
	const { provider: ugreen } = t.saveProvider({
		action: "save",
		driver: "ugreen",
		name: "UGREEN Bay NAS",
		baseUrl: "http://192.168.1.41:9100",
	});
	const { provider: ha } = t.saveProvider({
		action: "save",
		driver: "home-assistant",
		name: "Home Assistant",
		baseUrl: "http://192.168.1.50:8123",
		token: "synthetic-ha-secret",
	});

	const freshExportAt = new Date().toISOString();
	const staleExportAt = "2025-01-01T00:00:00.000Z";

	const plexPoll = await t.pollProvider(plex.id, {
		fetchImpl: async () =>
			Response.json({
				MediaContainer: {
					Metadata: [
						{
							sessionId: "s-1",
							title: "Dune Part Two",
							type: "movie",
							duration: 1000,
							viewOffset: 600,
							Player: { state: "playing" },
						},
					],
				},
			}),
	});
	expect(plexPoll.reading.ok).toBe(true);

	const tautulliPoll = await t.pollProvider(tautulli.id, {
		fetchImpl: async () =>
			Response.json({
				response: {
					result: "success",
					data: {
						sessions: [
							{
								session_key: "44",
								title: "Severance",
								media_type: "episode",
								state: "paused",
								duration: 1000,
								view_offset: 300,
							},
						],
					},
				},
			}),
	});
	expect(tautulliPoll.reading.ok).toBe(true);

	const synologyPoll = await t.pollProvider(synology.id, {
		fetchImpl: async () =>
			Response.json({
				format: "ancharr.nas-export.v1",
				source: "synology-snmp",
				generatedAt: staleExportAt,
				disks: [
					{
						diskName: "Disk 1",
						diskModel: "IronWolf",
						diskStatus: 1,
						diskHealthStatus: 1,
						diskTemperature: 36,
					},
				],
				raids: [
					{
						raidName: "Volume 1",
						raidStatus: 11,
						raidTotalSize: 1000,
						raidFreeSize: 250,
					},
				],
			}),
	});
	expect(synologyPoll.reading.ok).toBe(true);

	const ugreenPoll = await t.pollProvider(ugreen.id, {
		fetchImpl: async () =>
			Response.json({
				format: "ancharr.nas-export.v1",
				source: "ugreen-openapi",
				generatedAt: freshExportAt,
				volumes: [
					{
						name: "volume1",
						label: "MediaPool",
						total_bytes: 2000,
						used_bytes: 1000,
					},
				],
			}),
	});
	expect(ugreenPoll.reading.ok).toBe(true);

	const haPoll = await t.pollProvider(ha.id, {
		fetchImpl: async () =>
			Response.json([
				{ entity_id: "light.living_room", state: "on" },
				{ entity_id: "light.kitchen", state: "off" },
				{ entity_id: "scene.movie_night", state: "active" },
			]),
	});
	expect(haPoll.reading.ok).toBe(true);

	// 1. All providers synced into AKB provider_reading with citations and freshness timestamps.
	const readings = await t.listSyncedProviderReadings();
	expect(readings.length).toBeGreaterThanOrEqual(6);
	expect(readings).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				providerId: plex.id,
				itemId: "plex:streams",
				checkedAt: plexPoll.reading.checkedAt,
				status: "Playing",
				summary: expect.stringContaining("1 stream"),
			}),
			expect.objectContaining({
				providerId: tautulli.id,
				itemId: "tautulli:streams",
				checkedAt: tautulliPoll.reading.checkedAt,
				status: "Playing",
				summary: expect.stringContaining("1 stream"),
			}),
			expect.objectContaining({
				providerId: synology.id,
				itemId: "synology:storage:Volume 1",
				// As old as the export, not as the check that read it.
				checkedAt: staleExportAt,
				status: "Degraded",
				summary: expect.stringContaining("Stale export"),
			}),
			expect.objectContaining({
				providerId: ugreen.id,
				itemId: "ugreen:volume:volume1",
				checkedAt: freshExportAt,
				status: "Ready volume",
				summary: expect.stringContaining("MediaPool"),
			}),
			expect.objectContaining({
				providerId: ha.id,
				itemId: "home-assistant:entity:light.living_room",
				checkedAt: haPoll.reading.checkedAt,
				status: "Light",
				summary: expect.stringContaining("Living room"),
			}),
		]),
	);

	// Secrets must never enter KB readings or context packs.
	const serialized = JSON.stringify(readings);
	expect(serialized).not.toContain("synthetic-plex-secret");
	expect(serialized).not.toContain("synthetic-tautulli-secret");
	expect(serialized).not.toContain("synthetic-ha-secret");
	expect(serialized).not.toMatch(/Dune|Severance/);

	// 2. Context pack includes synchronized telemetry with checked_at timestamps.
	const pack = await t.compileAgentContextPack(undefined, "Degraded Volume");
	expect(pack).toContain("Degraded");
	expect(pack).toContain(staleExportAt);
	expect(pack).not.toContain(synologyPoll.reading.checkedAt);

	// 3. Portable KB export remains clean (no provider_reading leakage).
	const exported = await t.exportKnowledgeBase();
	expect(JSON.stringify(exported)).not.toContain("provider_reading");
	expect(JSON.stringify(exported)).not.toContain("Dune Part Two");

	// 4. GET /api/kb?format=readings allows signed-in members and rejects anonymous / machine tokens.
	expect(
		(
			await t.handleKbRequest(
				new Request(`${testOrigin}/api/kb?format=readings`, {
					headers: sessionHeaders(""),
				}),
			)
		).status,
	).toBe(401);
	expect(
		(
			await t.handleKbRequest(
				new Request(`${testOrigin}/api/kb?format=readings`, {
					headers: { Authorization: `Bearer ${testMcpKeys.read}` },
				}),
			)
		).status,
	).toBe(401);
	const memberResp = await t.handleKbRequest(
		new Request(`${testOrigin}/api/kb?format=readings`, {
			headers: sessionHeaders("member"),
		}),
	);
	expect(memberResp.status).toBe(200);
	const memberBody = (await memberResp.json()) as {
		readings: { providerId: string; checkedAt: string }[];
	};
	expect(memberBody.readings.some((r) => r.providerId === synology.id)).toBe(
		true,
	);

	// 5. Hub AI and MCP expose kb_list_readings with citations and freshness timestamps.
	const aiTool = t
		.createAncharrAiTools()
		.find((tool) => tool.name === "kb_list_readings");
	expect(aiTool?.execute).toBeDefined();
	const aiReadings = (await aiTool?.execute?.({
		providerId: ha.id,
	})) as { itemId: string; checkedAt: string }[];
	expect(aiReadings.map((r) => r.itemId)).toContain(
		"home-assistant:entity:light.living_room",
	);
	expect(aiReadings[0]?.checkedAt).toBe(haPoll.reading.checkedAt);

	const mcpResp = await t.handleMcpRequest(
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
				params: {
					name: "kb_list_readings",
					arguments: { providerId: plex.id },
				},
			}),
		}),
	);
	expect(mcpResp.status).toBe(200);
	expect(await mcpResp.text()).toContain(plexPoll.reading.checkedAt);
});

const system = {
	id: "synthetic-reader",
	kind: "system" as const,
	audience: "internal" as const,
	spaces: ["main"],
};

async function historyOf(providerId: string, itemId: string) {
	const { withPrimary } = await import("./runtime.server");
	const { recordKey } = await import("./primary-mapping.server");
	const { key } = recordKey("provider_reading", [providerId, itemId]);
	return withPrimary(({ kb }) => kb.history(system, key));
}

const nasExport =
	(status: number, usedBytes: number, volumes = ["Volume 1"]) =>
	async () =>
		Response.json({
			format: "ancharr.nas-export.v1",
			source: "synology-snmp",
			generatedAt: new Date().toISOString(),
			raids: volumes.map((raidName) => ({
				raidName,
				raidStatus: status,
				raidTotalSize: 1000,
				raidFreeSize: 1000 - usedBytes,
			})),
		});

function saveNas(t: Awaited<ReturnType<typeof setup>>) {
	return t.saveProvider({
		action: "save",
		driver: "synology",
		name: "Archive Synology",
		baseUrl: "http://192.168.1.40:9100",
	}).provider;
}

it("writes nothing for a check that found the same, and still shows when it was checked", async () => {
	const t = await setup();
	const nas = saveNas(t);
	const item = "synology:storage:Volume 1";
	let checkedAt = "";
	for (let used = 100; used < 120; used++) {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: Date.UTC(2026, 0, 1) + used * 900_000,
		});
		const { reading } = await t.pollProvider(nas.id, {
			fetchImpl: nasExport(1, used),
		});
		vi.useRealTimers();
		checkedAt = reading.checkedAt;
	}
	expect(await historyOf(nas.id, item)).toHaveLength(1);
	expect(await t.listSyncedProviderReadings({ providerId: nas.id })).toEqual([
		expect.objectContaining({ itemId: item, checkedAt }),
	]);
	expect(
		await t.compileAgentContextPack(undefined, "Archive Synology Volume"),
	).toContain(checkedAt);

	// A status that changed is knowledge.
	await t.pollProvider(nas.id, { fetchImpl: nasExport(11, 120) });
	expect(await historyOf(nas.id, item)).toHaveLength(2);
});

it("keeps playback current with one permanent revision, however often it starts and stops", async () => {
	const t = await setup();
	const { provider: plex } = t.saveProvider({
		action: "save",
		driver: "plex",
		name: "Bedroom Plex",
		baseUrl: "http://192.168.1.22:32400",
		token: "synthetic-plex-key",
	});
	let checkedAt = "";
	for (const title of ["Andor", "Severance"]) {
		const playing = await t.pollProvider(plex.id, {
			fetchImpl: async () =>
				Response.json({
					MediaContainer: {
						Metadata: [
							{
								sessionId: `session-${title}`,
								title,
								type: "episode",
								Player: { state: "playing" },
							},
						],
					},
				}),
		});
		expect(await t.listSyncedProviderReadings({ providerId: plex.id })).toEqual(
			[
				expect.objectContaining({
					itemId: "plex:streams",
					status: "Playing",
					checkedAt: playing.reading.checkedAt,
				}),
			],
		);
		await t.pollProvider(plex.id, {
			fetchImpl: async () => Response.json({ MediaContainer: {} }),
		});
		const unchanged = await t.pollProvider(plex.id, {
			fetchImpl: async () => Response.json({ MediaContainer: {} }),
		});
		checkedAt = unchanged.reading.checkedAt;
	}
	expect(await t.listSyncedProviderReadings({ providerId: plex.id })).toEqual([
		expect.objectContaining({
			itemId: "plex:streams",
			status: "Nothing playing",
			checkedAt,
		}),
	]);
	const { datedReadings } = await import("./provider-sync.server");
	const { recordKey } = await import("./primary-mapping.server");
	const { key } = recordKey("provider_reading", [plex.id, "plex:streams"]);
	const projected = datedReadings()(
		`[${key}@1]\nBedroom Plex playback\n{"provider_id":"${plex.id}","checked_at":"2025-01-01T00:00:00.000Z","status":"Playback"}`,
	);
	expect(projected).toContain('"status":"Nothing playing"');
	expect(projected).toContain(`"checked_at":"${checkedAt}"`);
	const history = await historyOf(plex.id, "plex:streams");
	expect(history).toHaveLength(1);
	expect(JSON.stringify(history)).not.toMatch(/Andor|Severance|session-/);
	for (const title of ["Andor", "Severance"])
		expect(
			await historyOf(plex.id, `plex:stream:session-${title}`),
		).toHaveLength(0);

	await t.pollProvider(plex.id, {
		fetchImpl: async () => new Response("upstream error", { status: 503 }),
	});
	const afterFailure = await t.listSyncedProviderReadings({
		providerId: plex.id,
	});
	expect(afterFailure.find(({ itemId }) => itemId === "plex:streams")).toEqual(
		expect.objectContaining({ status: "Nothing playing", checkedAt }),
	);
	const failure = recordKey("provider_reading", [plex.id, "plex:status"]).key;
	expect(
		datedReadings()(
			`[${failure}@1]\nBedroom Plex status\n{"provider_id":"${plex.id}","checked_at":"2025-01-01T00:00:00.000Z","status":"Check failed"}`,
		),
	).toContain('"status":"Check failed"');
	expect(await historyOf(plex.id, "plex:streams")).toHaveLength(1);
});

it("keeps the last good entries when a check fails, and drops the failure when one works", async () => {
	const t = await setup();
	const nas = saveNas(t);
	const items = async () =>
		(await t.listSyncedProviderReadings({ providerId: nas.id }))
			.map(({ itemId, status }) => `${itemId} ${status}`)
			.sort();
	await t.pollProvider(nas.id, { fetchImpl: nasExport(11, 100) });
	const good = await items();
	await new Promise((resolve) => setTimeout(resolve, 5));
	const exportedAt = "2025-01-01T00:00:00.000Z";
	await t.pollProvider(nas.id, {
		fetchImpl: async () =>
			Response.json({
				...(await (await nasExport(11, 100)()).json()),
				generatedAt: exportedAt,
			}),
	});
	// A second failure must not push the last good values out.
	await t.pollProvider(nas.id, {
		fetchImpl: async () => new Response("upstream error", { status: 503 }),
	});
	const { reading } = await t.pollProvider(nas.id, {
		fetchImpl: async () => new Response("upstream error", { status: 503 }),
	});
	expect(reading.ok).toBe(false);
	expect(await items()).toEqual(
		[...good, "synology:status Check failed"].sort(),
	);
	// As old as the last export that was read, and still marked as stale.
	const kept = (
		await t.listSyncedProviderReadings({ providerId: nas.id })
	).find(({ status }) => status === "Degraded");
	expect(kept?.checkedAt).toBe(exportedAt);
	expect(kept?.summary).toContain("Stale export");
	expect(
		await t.compileAgentContextPack(undefined, "Degraded Volume"),
	).toContain(exportedAt);
	await t.pollProvider(nas.id, { fetchImpl: nasExport(11, 100) });
	expect(await items()).toEqual(good);
	expect(await historyOf(nas.id, "synology:storage:Volume 1")).toHaveLength(1);
});

it("retires everything of a removed connection, and a late check brings nothing back", async () => {
	const t = await setup();
	const nas = saveNas(t);
	const { provider, reading } = await t.pollProvider(nas.id, {
		fetchImpl: nasExport(1, 100),
	});
	expect(
		await t.listSyncedProviderReadings({ providerId: nas.id }),
	).toHaveLength(1);
	expect(t.removeProvider(nas.id)).toBe(true);
	await vi.waitFor(async () =>
		expect(await t.listSyncedProviderReadings({ providerId: nas.id })).toEqual(
			[],
		),
	);
	const { syncProviderReadingToKb } = await import("./provider-sync.server");
	await syncProviderReadingToKb(provider, reading);
	expect(await t.listSyncedProviderReadings({ providerId: nas.id })).toEqual(
		[],
	);
});

it("retires every reading on edit and refuses a late sync from the old target", async () => {
	const t = await setup();
	const nas = saveNas(t);
	const previous = await t.pollProvider(nas.id, {
		fetchImpl: nasExport(1, 100, ["Volume 1", "Volume 2"]),
	});
	expect(
		await t.listSyncedProviderReadings({ providerId: nas.id }),
	).toHaveLength(2);
	const { provider: edited } = t.saveProvider({
		action: "save",
		id: nas.id,
		driver: "ugreen",
		name: "Edited UGREEN NAS",
		baseUrl: "http://192.168.1.41:9100",
	});
	await vi.waitFor(async () =>
		expect(await t.listSyncedProviderReadings({ providerId: nas.id })).toEqual(
			[],
		),
	);

	const { syncProviderReadingToKb } = await import("./provider-sync.server");
	await syncProviderReadingToKb(previous.provider, previous.reading);
	expect(await t.listSyncedProviderReadings({ providerId: nas.id })).toEqual(
		[],
	);

	await t.pollProvider(edited.id, {
		fetchImpl: async () =>
			Response.json({
				format: "ancharr.nas-export.v1",
				source: "ugreen-openapi",
				generatedAt: new Date().toISOString(),
				volumes: [
					{
						name: "volume1",
						label: "MediaPool",
						total_bytes: 2000,
						used_bytes: 1000,
					},
				],
			}),
	});
	expect(await t.listSyncedProviderReadings({ providerId: nas.id })).toEqual([
		expect.objectContaining({
			itemId: "ugreen:volume:volume1",
			status: "Ready volume",
		}),
	]);
});

it("records a failed cleanup and clears its leftovers at the next check of another connection", async () => {
	const t = await setup();
	const gone = saveNas(t);
	const moved = saveNas(t);
	for (const { id } of [gone, moved])
		await t.pollProvider(id, { fetchImpl: nasExport(1, 100) });
	const sync = await import("./provider-sync.server");
	const cleanup = vi
		.spyOn(sync, "retireProviderReadingsFromKb")
		.mockRejectedValue(new Error("synthetic cleanup failure"));
	const { db } = await import("#/db");
	const { auditLog } = await import("#/db/schema");
	const failures = () =>
		db
			.select({ outcome: auditLog.outcome, target: auditLog.target })
			.from(auditLog)
			.where(eq(auditLog.action, "provider.readings.cleanup"))
			.orderBy(asc(auditLog.id))
			.all();
	const left = async () =>
		(await t.listSyncedProviderReadings()).map(({ providerId }) => providerId);

	expect(t.removeProvider(gone.id)).toBe(true);
	t.saveProvider({
		action: "save",
		id: moved.id,
		driver: "synology",
		name: "Moved NAS",
		baseUrl: "http://192.168.1.42:9100",
	});
	await vi.waitFor(() =>
		expect(failures()).toEqual([
			{ outcome: "error", target: gone.id },
			{ outcome: "error", target: moved.id },
		]),
	);
	expect((await left()).sort()).toEqual([gone.id, moved.id].sort());

	const other = saveNas(t);
	await t.pollProvider(other.id, { fetchImpl: nasExport(1, 100) });
	expect(await left()).toEqual([other.id]);

	// Its own first check clears them too, even when the new address does not answer.
	t.saveProvider({
		action: "save",
		id: other.id,
		driver: "synology",
		name: "Moved again",
		baseUrl: "http://192.168.1.43:9100",
	});
	await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(3));
	await t.pollProvider(other.id, {
		fetchImpl: async () => new Response("upstream error", { status: 503 }),
	});
	expect(await t.listSyncedProviderReadings()).toEqual([
		expect.objectContaining({ providerId: other.id, status: "Check failed" }),
	]);
});

it("keeps the readings of a connection by name whose certificate has an end date", async () => {
	const t = await setup();
	const nas = saveNas(t);
	const { db } = await import("#/db");
	const { providers } = await import("#/db/schema");
	const { approveRanges } = await import(
		"#/lib/discovery/approved-scope.server"
	);
	approveRanges(
		[{ cidr: "192.168.1.0/24", kind: "lan" }],
		await testProof("ranges", "u-admin"),
	);
	const now = new Date();
	db.update(providers)
		.set({
			baseUrl: "https://nas.home.example",
			configJson: JSON.stringify({
				pin: {
					address: "192.168.1.40",
					tlsKeySha256: "a".repeat(64),
					trusted: true,
					expiresAt: new Date(now.getTime() + 90 * 86_400_000).toISOString(),
					pinnedAt: now.toISOString(),
				},
			}),
		})
		.where(eq(providers.id, nas.id))
		.run();
	const { reading } = await t.pollProvider(nas.id, {
		fetchImpl: nasExport(1, 100),
	});
	expect(reading.ok).toBe(true);
	expect(reading.certificate).toBeDefined();
	expect(
		await t.listSyncedProviderReadings({ providerId: nas.id }),
	).toHaveLength(1);
});

it("keeps the switchable things of a large home by name, without states, noise or lost storage", async () => {
	const t = await setup();
	const nas = saveNas(t);
	await t.pollProvider(nas.id, { fetchImpl: nasExport(1, 100) });
	const { provider: ha } = t.saveProvider({
		action: "save",
		driver: "home-assistant",
		name: "Home Assistant",
		baseUrl: "http://192.168.1.50:8123",
		token: "synthetic-ha-secret",
	});
	const home = (lamps: number, state: (index: number) => string) => async () =>
		Response.json([
			...Array.from({ length: lamps }, (_, index) => ({
				entity_id: `light.lamp_${String(index).padStart(3, "0")}`,
				state: state(index),
				attributes: {
					friendly_name: index ? `Lamp ${index}` : "Desk - latest (old)",
				},
			})),
			...["climate", "cover", "fan", "sensor", "sun", "update"].map(
				(domain) => ({ entity_id: `${domain}.one`, state: "on" }),
			),
			{
				entity_id: "lock.front_door",
				state: "unlocked",
				attributes: { friendly_name: "Front door" },
			},
			{ entity_id: "person.sam", state: "home" },
		]);
	const kept = async () =>
		t.listSyncedProviderReadings({ providerId: ha.id, limit: 1000 });

	const { reading } = await t.pollProvider(ha.id, {
		fetchImpl: home(250, () => "on"),
	});
	expect(reading.items).toHaveLength(200);
	expect(reading.items.at(-1)?.status).toBe("55 devices not listed");
	expect(await kept()).toHaveLength(200);
	// With nothing asked, the assistant still hears about the storage, and a cut list keeps it.
	expect(await t.compileAgentContextPack()).toContain("Volume 1");
	expect(
		(await t.listSyncedProviderReadings({ limit: 10 })).map(
			({ providerId }) => providerId,
		),
	).toContain(nas.id);

	// Removed lamps go, and what is switched is no new knowledge.
	await t.pollProvider(ha.id, { fetchImpl: home(3, () => "on") });
	const lamp = "home-assistant:entity:light.lamp_001";
	const before = await historyOf(ha.id, lamp);
	const { reading: later } = await t.pollProvider(ha.id, {
		fetchImpl: home(3, (index) => (index === 1 ? "unavailable" : "off")),
	});
	expect(await historyOf(ha.id, lamp)).toHaveLength(before.length);
	const rows = await kept();
	expect(rows).toHaveLength(7);
	expect(rows.find(({ itemId }) => itemId === lamp)).toMatchObject({
		status: "Light",
		summary: expect.stringContaining("Not reachable"),
		checkedAt: later.checkedAt,
	});
	expect(rows.map(({ summary }) => summary).join()).toContain(
		"Desk - latest (old)",
	);
	expect(
		await t.compileAgentContextPack(undefined, "Lamp Not reachable"),
	).toContain("Not reachable");
	const door = await historyOf(ha.id, "home-assistant:entity:lock.front_door");
	expect(door.length).toBeGreaterThan(0);
	expect(JSON.stringify([rows, door])).not.toMatch(/unlocked|"home"|sam/i);
});

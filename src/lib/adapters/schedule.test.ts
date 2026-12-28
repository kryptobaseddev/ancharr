import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";
import type { ProviderReader } from "./provider-fetch.server";
import type { Provider, Reading } from "./providers";

const TEST_MASTER_KEY = "0123456789abcdef".repeat(4);
const MINUTE = 60_000;
const SECRET = "synthetic-dns-secret-999";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** Isolated temp DB, synthetic auth, fake clock and a counting mock reader; no network. */
async function setup(
	reader?: ProviderReader,
	options: { seedKb?: boolean } = {},
) {
	vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00.000Z") });
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-schedule-"));
	const kbDir = join(dir, "kb");
	if (options.seedKb) {
		mkdirSync(kbDir, { recursive: true });
		writeFileSync(
			join(kbDir, "inventory.json"),
			JSON.stringify({ owner: "Synthetic" }),
		);
	}
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", kbDir);
	vi.stubEnv("ANCHARR_MASTER_KEY", TEST_MASTER_KEY);
	const { db, sqlite } = await import("#/db");
	const { providers, auditLog } = await import("#/db/schema");
	const { handleProvidersRequest } = await import("./registry.server");
	const { createProviderScheduler } = await import("./schedule.server");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const { closePrimary } = await import("#/lib/kb/akb/runtime.server");

	const readInfra = vi.fn<ProviderReader>(
		reader ??
			(async () => [{ id: "z1", name: "lan", kind: "dns", status: "ok" }]),
	);
	const deps = { readInfra, readMedia: readInfra };
	const scheduler = createProviderScheduler({ deps });
	onTestFinished(async () => {
		await scheduler.stop();
		vi.useRealTimers();
		await closePrimary();
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function call(method: "GET" | "POST", body?: unknown) {
		const response = await handleProvidersRequest(
			new Request(`${testOrigin}/api/providers`, {
				method,
				headers: sessionHeaders("admin", testOrigin),
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			deps,
		);
		return {
			status: response.status,
			body: (await response.json()) as {
				provider: Provider;
				providers: Provider[];
				reading: Reading;
			},
		};
	}

	async function save(extra: Record<string, unknown> = {}) {
		const { body } = await call("POST", {
			action: "save",
			driver: "technitium",
			name: "LAN DNS",
			baseUrl: "http://10.7.64.11:5380",
			token: SECRET,
			...extra,
		});
		return body.provider.id as string;
	}

	const config = (id: string) =>
		JSON.parse(
			db
				.select()
				.from(providers)
				.all()
				.find((row) => row.id === id)?.configJson ?? "{}",
		);
	const audits = () => db.select().from(auditLog).all();
	return {
		call,
		save,
		config,
		audits,
		readInfra,
		scheduler,
		runAsSignedInUser,
		sqlite,
		db,
		providers,
	};
}

it.each([
	"pihole",
	"technitium",
	"docker",
	"synology",
] as const)("checks a new %s connection every hour from the start", async (driver) => {
	const { save, readInfra, scheduler, config } = await setup();
	const id = await save({ driver });
	expect(config(id).schedule).toMatchObject({
		intervalMinutes: 60,
		failures: 0,
	});
	scheduler.start();
	await vi.advanceTimersByTimeAsync(58 * MINUTE);
	expect(readInfra).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(24);
});

it("checks a new Beszel connection often enough for its hourly chart", async () => {
	const { save, config } = await setup();
	const id = await save({ driver: "beszel", identity: "home@example.test" });
	expect(config(id).schedule.intervalMinutes).toBe(15);
});

it.each([
	"home-assistant",
	"tailscale",
	"plex",
	"qbittorrent",
] as const)("never polls a new %s before an admin opts in", async (driver) => {
	const { save, readInfra, scheduler, config } = await setup();
	const id = await save({
		driver,
		...(driver === "tailscale" && { baseUrl: "https://api.tailscale.com" }),
	});
	scheduler.start();
	await vi.advanceTimersByTimeAsync(3 * 24 * 60 * MINUTE);
	expect(readInfra).not.toHaveBeenCalled();
	expect(config(id).schedule).toBeUndefined();
});

it("leaves an existing connection off through edits and a new address", async () => {
	const { call, save, readInfra, scheduler, config } = await setup();
	const id = await save();
	await call("POST", { action: "schedule", id, intervalMinutes: null });
	scheduler.start();
	await save({ id, name: "Renamed" });
	expect(config(id).schedule).toBeUndefined();
	await save({ id, baseUrl: "http://10.7.64.12:5380" });
	await vi.advanceTimersByTimeAsync(3 * 24 * 60 * MINUTE);
	expect(config(id).schedule).toBeUndefined();
	expect(readInfra).not.toHaveBeenCalled();
});

it("tries a silent name server every 4 hours, and records one outage once", async () => {
	let down = true;
	const { save, readInfra, scheduler, audits, config } = await setup(
		async () => {
			if (down) throw new Error("synthetic outage");
			return [];
		},
	);
	const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const id = await save();
	const outcomes = () =>
		audits()
			.filter((row) => row.actor === "provider-schedule")
			.map((row) => row.outcome);
	scheduler.start();
	await vi.advanceTimersByTimeAsync(7 * 24 * 60 * MINUTE);
	// After 1, 3 and 7 hours, then every 4.
	expect(readInfra).toHaveBeenCalledTimes(43);
	expect(outcomes()).toEqual(["error"]);
	expect(errors).not.toHaveBeenCalled();
	down = false;
	await vi.advanceTimersByTimeAsync(3.5 * 60 * MINUTE);
	expect(outcomes()).toEqual(["error", "ok"]);
	expect(config(id).schedule.failures).toBe(0);
	down = true;
	await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
	expect(outcomes().filter((outcome) => outcome === "error")).toHaveLength(2);
});

it.each([
	["technitium", 4],
	["caddy", 4],
	["home-assistant", 24],
] as const)("checks %s again after the clock was a year ahead", async (driver, hours) => {
	const { call, save, readInfra, scheduler, config, db, providers } =
		await setup();
	const token = driver === "caddy" ? undefined : SECRET;
	const id = await save({ driver, token });
	await call("POST", { action: "schedule", id, intervalMinutes: 60 });
	const plan = (nextAt: number) =>
		db
			.update(providers)
			.set({
				configJson: JSON.stringify({
					...config(id),
					schedule: {
						intervalMinutes: 60,
						failures: 0,
						nextAt: new Date(nextAt).toISOString(),
					},
				}),
			})
			.run();
	scheduler.start();
	// The longest wait after failures is a real plan and stays.
	plan(Date.now() + hours * 60 * MINUTE);
	await vi.advanceTimersByTimeAsync(5 * MINUTE);
	expect(readInfra).not.toHaveBeenCalled();
	plan(Date.now() + 365 * 24 * 60 * MINUTE);
	await vi.advanceTimersByTimeAsync(2 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(1);
	expect(Date.parse(config(id).schedule.nextAt) - Date.now()).toBeLessThan(
		61 * MINUTE,
	);
});

it("tries a Home Assistant that keeps failing once a day at last", async () => {
	const { call, save, readInfra, scheduler } = await setup(async () => {
		throw new Error("synthetic outage");
	});
	const id = await save({ driver: "home-assistant" });
	await call("POST", { action: "schedule", id, intervalMinutes: 60 });
	scheduler.start();
	await vi.advanceTimersByTimeAsync(7 * 24 * 60 * MINUTE);
	// After 1, 3, 7, 15 and 31 hours, then daily.
	expect(readInfra).toHaveBeenCalledTimes(10);
});

it("keeps scheduled cadence for KB-synced drivers while an existing KB folder imports", async () => {
	const byDriver: Record<string, number> = {};
	const { call, save, scheduler, config } = await setup(
		async ({ driver }) => {
			byDriver[driver] = (byDriver[driver] ?? 0) + 1;
			if (driver === "home-assistant") throw new Error("synthetic outage");
			return [{ id: "z1", name: "lan", kind: "dns", status: "ok" }];
		},
		{ seedKb: true },
	);
	await save({ driver: "synology" });
	const ha = await save({ driver: "home-assistant" });
	await call("POST", { action: "schedule", id: ha, intervalMinutes: 60 });
	scheduler.start();
	await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
	expect(byDriver.synology).toBe(24);
	// After 1, 3, 7 and 15 hours (next at 31 hours).
	expect(byDriver["home-assistant"]).toBe(4);
	expect(config(ha).schedule.failures).toBe(4);
});

it("runs one scheduled read-only check per due slot and exposes no credentials", async () => {
	const { call, save, readInfra, scheduler, config, audits } = await setup();
	const id = await save();
	const enabled = await call("POST", {
		action: "schedule",
		id,
		intervalMinutes: 15,
	});
	expect(enabled.status).toBe(200);
	expect(enabled.body.provider.schedule).toMatchObject({
		intervalMinutes: 15,
		failures: 0,
	});
	// Re-selecting the same interval does not create a second slot or move it.
	const again = await call("POST", {
		action: "schedule",
		id,
		intervalMinutes: 15,
	});
	expect(again.body.provider.schedule?.nextAt).toBe(
		enabled.body.provider.schedule?.nextAt,
	);

	scheduler.start();
	scheduler.start();
	await vi.advanceTimersByTimeAsync(14 * MINUTE);
	expect(readInfra).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(2 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(1);

	const list = await call("GET");
	const text = JSON.stringify(list.body);
	expect(text).not.toContain(SECRET);
	expect(text).not.toContain("credentialsEnc");
	expect(list.body.providers[0].reading).toMatchObject({
		ok: true,
		trigger: "scheduled",
	});
	expect(config(id).credentialsEnc).toBeTruthy();
	expect(
		audits().some(
			(row) =>
				row.actor === "provider-schedule" && row.action === "provider.poll",
		),
	).toBe(true);

	await vi.advanceTimersByTimeAsync(15 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(2);
});

it("never attributes scheduled checks to the admin who enabled them", async () => {
	const { call, save, scheduler, audits, runAsSignedInUser } = await setup();
	const id = await save();
	await call("POST", { action: "schedule", id, intervalMinutes: 15 });
	expect(
		audits().find((row) => row.action === "provider.schedule")?.userId,
	).toBe("u-admin");
	// Even a runner started inside a signed-in context must not inherit that account.
	runAsSignedInUser({ user: { id: "u-admin" } }, () => scheduler.start());
	await vi.advanceTimersByTimeAsync(16 * MINUTE);
	const scheduled = audits().filter((row) => row.actor === "provider-schedule");
	expect(scheduled).toHaveLength(1);
	expect(scheduled[0].userId).toBeNull();
});

it("keeps running and reports one generic diagnostic when a pass fails", async () => {
	const { call, save, readInfra, scheduler, sqlite } = await setup();
	const id = await save();
	await call("POST", { action: "schedule", id, intervalMinutes: 15 });
	const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
	// Synthetic store failure: every claim throws until the table is restored.
	sqlite.exec("ALTER TABLE providers RENAME TO providers_offline");
	scheduler.start();
	await vi.advanceTimersByTimeAsync(3 * MINUTE);
	expect(errors).toHaveBeenCalledTimes(1);
	expect(String(errors.mock.calls[0])).not.toMatch(/providers_offline|SQLITE/);
	sqlite.exec("ALTER TABLE providers_offline RENAME TO providers");
	await vi.advanceTimersByTimeAsync(14 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(1);
});

it("never contacts a disabled row, even a legacy one with a due schedule", async () => {
	const { call, save, readInfra, scheduler, config, db, providers } =
		await setup();
	const live = await save({ driver: "caddy", token: undefined });
	await call("POST", { action: "schedule", id: live, intervalMinutes: null });
	const legacyConfig = JSON.stringify({
		schedule: {
			intervalMinutes: 15,
			nextAt: new Date(Date.now() - MINUTE).toISOString(),
			failures: 0,
		},
	});
	db.insert(providers)
		.values({
			id: "legacy-off",
			kind: "dns",
			driver: "technitium",
			name: "Legacy disabled",
			baseUrl: "http://10.7.64.13:5380",
			enabled: false,
			configJson: legacyConfig,
		})
		.run();
	scheduler.start();
	await vi.advanceTimersByTimeAsync(2 * 24 * 60 * MINUTE);
	expect(readInfra).not.toHaveBeenCalled();
	expect(JSON.parse(legacyConfig)).toEqual(config("legacy-off"));
	expect(
		(await call("POST", { action: "poll", id: "legacy-off" })).status,
	).toBe(409);
	expect(
		(
			await call("POST", {
				action: "schedule",
				id: "legacy-off",
				intervalMinutes: 60,
			})
		).status,
	).toBe(409);
	// Turning automatic checks off is always allowed.
	expect(
		(
			await call("POST", {
				action: "schedule",
				id: "legacy-off",
				intervalMinutes: null,
			})
		).status,
	).toBe(200);
	expect(readInfra).not.toHaveBeenCalled();
	expect(config(live).schedule).toBeUndefined();
});

it("disable stops further checks and survives restart of the runner", async () => {
	const { call, save, readInfra, scheduler, config } = await setup();
	const id = await save();
	await call("POST", { action: "schedule", id, intervalMinutes: 15 });
	scheduler.start();
	await vi.advanceTimersByTimeAsync(16 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(1);
	const off = await call("POST", {
		action: "schedule",
		id,
		intervalMinutes: null,
	});
	expect(off.body.provider.schedule).toBeUndefined();
	await scheduler.stop();
	scheduler.start();
	await vi.advanceTimersByTimeAsync(2 * 24 * 60 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(1);
	expect(config(id).schedule).toBeUndefined();
	expect(config(id).reading).toBeTruthy();
});

it("stop clears the timer so nothing fires afterwards", async () => {
	const { call, save, readInfra, scheduler } = await setup();
	const id = await save();
	await call("POST", { action: "schedule", id, intervalMinutes: 15 });
	scheduler.start();
	await scheduler.stop();
	await vi.advanceTimersByTimeAsync(60 * MINUTE);
	expect(readInfra).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

it("never overlaps a slow check and backs off after failures", async () => {
	let release: () => void = () => undefined;
	const { call, save, readInfra, scheduler, config } = await setup(
		() =>
			new Promise((_, reject) => {
				release = () => reject(new Error("synthetic outage"));
			}),
	);
	const id = await save();
	await call("POST", { action: "schedule", id, intervalMinutes: 15 });
	scheduler.start();
	await vi.advanceTimersByTimeAsync(16 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(1);
	// Still in flight: further ticks and even past-due time must not start another check.
	await vi.advanceTimersByTimeAsync(40 * MINUTE);
	expect(readInfra).toHaveBeenCalledTimes(1);
	const failedAt = Date.now();
	release();
	await vi.advanceTimersByTimeAsync(0);
	const schedule = config(id).schedule;
	expect(schedule.failures).toBe(1);
	expect(Date.parse(schedule.nextAt) - failedAt).toBe(30 * MINUTE);
	expect(config(id).reading).toMatchObject({ ok: false, trigger: "scheduled" });
});

it("drops a reading when credentials or endpoint change mid-check", async () => {
	let resolve: () => void = () => undefined;
	const { call, save, scheduler, config } = await setup(
		() =>
			new Promise((done) => {
				resolve = () =>
					done([{ id: "z1", name: "stale", kind: "dns", status: "old" }]);
			}),
	);
	const id = await save();
	await call("POST", { action: "schedule", id, intervalMinutes: 15 });
	scheduler.start();
	await vi.advanceTimersByTimeAsync(16 * MINUTE);
	const before = config(id).credentialsEnc;
	await save({ id, token: "rotated-synthetic-secret-1" });
	expect(config(id).credentialsEnc).not.toBe(before);
	resolve();
	await vi.advanceTimersByTimeAsync(0);
	expect(config(id).reading).toBeUndefined();
	// The admin's choice stays, for the same target and for another one.
	expect(config(id).schedule).toMatchObject({
		intervalMinutes: 15,
		failures: 0,
	});
	await save({
		id,
		baseUrl: "http://10.7.64.12:5380",
		token: "another-synthetic-1",
	});
	expect(config(id).schedule).toMatchObject({
		intervalMinutes: 15,
		failures: 0,
	});
});

it("keeps one-click Check working and rejects invalid intervals", async () => {
	const { call, save, readInfra } = await setup();
	const id = await save();
	const polled = await call("POST", { action: "poll", id });
	expect(polled.status).toBe(200);
	expect(polled.body.reading).toMatchObject({ ok: true, trigger: "manual" });
	expect(readInfra).toHaveBeenCalledTimes(1);
	expect(
		(await call("POST", { action: "schedule", id, intervalMinutes: 1 })).status,
	).toBe(400);
	expect(
		(
			await call("POST", {
				action: "schedule",
				id: "missing",
				intervalMinutes: 15,
			})
		).status,
	).toBe(404);
});

it("blocks scheduled Docker polls before any request when saved token conflicts with ANCHARR_DOCKER_RESTART_TOKEN, while distinct tokens succeed", async () => {
	const restartToken = "synthetic-scheduled-restart-key-".padEnd(44, "w");
	const distinctReadToken = "synthetic-scheduled-read-key-".padEnd(44, "r");
	const { call, save, readInfra, scheduler, config, audits } = await setup(
		async () => [
			{
				id: "container:abcdef012345",
				name: "jellyfin",
				kind: "container",
				status: "running",
			},
		],
	);
	const logged = (["log", "info", "warn", "error", "debug"] as const).map(
		(level) => vi.spyOn(console, level).mockImplementation(() => undefined),
	);

	// Save conflicting Docker token before restart token is configured.
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", undefined);
	const conflictingId = await save({
		driver: "docker",
		name: "Conflicting Docker",
		baseUrl: "http://192.168.10.20:2377",
		token: `Bearer ${restartToken}==`,
	});
	await call("POST", {
		action: "schedule",
		id: conflictingId,
		intervalMinutes: 15,
	});

	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", restartToken);

	// Save a distinct-token Docker connection under the same restart token.
	const distinctId = await save({
		driver: "docker",
		name: "Distinct Docker",
		baseUrl: "http://192.168.10.21:2377",
		token: distinctReadToken,
	});
	await call("POST", {
		action: "schedule",
		id: distinctId,
		intervalMinutes: 15,
	});

	scheduler.start();
	await vi.advanceTimersByTimeAsync(16 * MINUTE);

	// Only the distinct Docker connection invoked the reader; conflicting connection made zero requests.
	expect(readInfra).toHaveBeenCalledTimes(1);
	expect(readInfra.mock.calls[0]?.[0]).toMatchObject({
		driver: "docker",
		baseUrl: "http://192.168.10.21:2377",
		token: distinctReadToken,
	});
	expect(config(conflictingId).reading).toMatchObject({
		ok: false,
		trigger: "scheduled",
		detail: expect.stringContaining("must differ"),
		items: [],
	});
	expect(config(conflictingId).schedule.failures).toBe(1);
	expect(config(distinctId).reading).toMatchObject({
		ok: true,
		trigger: "scheduled",
	});

	const observable = JSON.stringify([
		config(conflictingId).reading,
		audits(),
		logged.map(({ mock }) => mock.calls.map((c) => c.map(String))),
	]);
	expect(observable).not.toContain(restartToken);
});

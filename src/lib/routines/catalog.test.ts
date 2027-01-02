import { describe, expect, it } from "vitest";
import {
	type Driver,
	homeRoomsMissingId,
	type Provider,
	type ReadingItem,
} from "#/lib/adapters/providers";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	builtinRoutines,
	type CustomCheck,
	composeBriefing,
	customCheckPrerequisite,
	defaultRoutineOptions,
	evaluateAll,
	evaluateCustomCheck,
	findRoutine,
	type HubState,
	storageProblems,
} from "./catalog";

const now = new Date("2026-06-01T12:00:00.000Z");
const minutesAgo = (m: number) =>
	new Date(now.getTime() - m * 60_000).toISOString();

function provider(
	id: string,
	driver: Provider["driver"],
	items: ReadingItem[],
	extra: Partial<Provider> & { ok?: boolean; age?: number } = {},
): Provider {
	const { ok = true, age = 5, ...rest } = extra;
	return {
		id,
		driver,
		name: id,
		baseUrl: "https://example.test",
		updatedAt: minutesAgo(age),
		reading: {
			ok,
			checkedAt: minutesAgo(age),
			detail: ok ? "ok" : "Connection refused",
			items,
		},
		...rest,
	};
}

const emptyArchive: KnowledgeArchive = { version: 1, inventory: {}, facts: [] };

function state(partial: Partial<HubState>): HubState {
	return {
		now,
		archive: emptyArchive,
		providers: [],
		approvals: [],
		...partial,
	};
}

function run(id: string, s: HubState) {
	const routine = findRoutine(id);
	if (!routine) throw new Error(id);
	return routine.evaluate(s, defaultRoutineOptions);
}

describe("built-in routines", () => {
	it("flags failed checks and down or degraded items", () => {
		const out = run(
			"connection-health",
			state({
				providers: [
					provider("dns", "pihole", [], { ok: false }),
					provider("docker", "docker", [
						{ id: "c1", name: "plex", kind: "container", status: "running" },
						{
							id: "c2",
							name: "bazarr",
							kind: "container",
							status: "Exited (1)",
						},
						{
							id: "c3",
							name: "sonarr",
							kind: "container",
							status: "restarting",
						},
						{ id: "t1", name: "movie", kind: "transfer", status: "failed" },
					]),
				],
			}),
		);
		expect(out.map((f) => [f.subject.id, f.severity])).toEqual([
			["dns", "critical"],
			["c2", "critical"],
			["c3", "warning"],
		]);
		expect(out[0].fingerprint).toBe(
			"connection-health:provider:dns:check-failed",
		);
		expect(out[0].source).toContain("dns check at");
	});

	it("reports never-checked, overdue and unscheduled stale readings", () => {
		const out = run(
			"stale-checks",
			state({
				providers: [
					{
						id: "new",
						driver: "plex",
						name: "new",
						baseUrl: "https://x.test",
						updatedAt: minutesAgo(1),
					},
					provider("late", "plex", [], {
						age: 90,
						schedule: {
							intervalMinutes: 15,
							nextAt: minutesAgo(75),
							failures: 0,
						},
					}),
					provider("fresh", "plex", [], {
						age: 20,
						schedule: {
							intervalMinutes: 15,
							nextAt: minutesAgo(5),
							failures: 0,
						},
					}),
					provider("manual", "plex", [], { age: 3 * 1440 }),
				],
			}),
		);
		expect(
			out.map((f) => [
				f.subject.id,
				f.fingerprint.split(":").at(-1),
				f.severity,
			]),
		).toEqual([
			["new", "never-checked", "info"],
			["late", "overdue", "warning"],
			["manual", "no-schedule", "info"],
		]);
	});

	it("tells once of a failed connection, however long the next check waits", () => {
		const failed = provider("dns", "pihole", [], {
			ok: false,
			age: 5 * 60,
			schedule: { intervalMinutes: 60, nextAt: minutesAgo(-180), failures: 3 },
		});
		expect(run("stale-checks", state({ providers: [failed] }))).toEqual([]);
		expect(
			run("connection-health", state({ providers: [failed] })),
		).toHaveLength(1);
	});

	it("says that device names go missing when their server is not checked", () => {
		const detail = (driver: Driver) =>
			run(
				"stale-checks",
				state({ providers: [provider("one", driver, [], { age: 3 * 1440 })] }),
			)[0].detail;
		expect(detail("pihole")).toContain("names of your devices");
		expect(detail("plex")).not.toContain("names of your devices");
	});

	it("applies storage thresholds to pools and volumes but not drive rows", () => {
		const out = run(
			"storage-capacity",
			state({
				providers: [
					provider("nas", "synology", [
						{
							id: "p1",
							name: "Media",
							kind: "drive",
							status: "Normal",
							progress: 96,
							labels: { type: "storage" },
						},
						{
							id: "p2",
							name: "Backup",
							kind: "drive",
							status: "Normal",
							progress: 86,
							labels: { type: "volume" },
						},
						{
							id: "p3",
							name: "Photos",
							kind: "drive",
							status: "Normal",
							progress: 40,
						},
						{
							id: "d1",
							name: "Disk 1",
							kind: "drive",
							status: "Normal",
							progress: 99,
							labels: { type: "drive" },
						},
					]),
				],
			}),
		);
		expect(out.map((f) => [f.subject.id, f.severity])).toEqual([
			["p1", "critical"],
			["p2", "warning"],
		]);
	});

	it("ignores storage and downloads from failed readings", () => {
		const s = state({
			providers: [
				provider(
					"nas",
					"synology",
					[{ id: "p1", name: "M", kind: "drive", status: "x", progress: 99 }],
					{ ok: false },
				),
				provider(
					"sab",
					"sabnzbd",
					[{ id: "t", name: "T", kind: "transfer", status: "Stalled" }],
					{ ok: false },
				),
			],
		});
		expect(run("storage-capacity", s)).toEqual([]);
		expect(run("stalled-downloads", s)).toEqual([]);
	});

	it("spots stalled transfers", () => {
		const out = run(
			"stalled-downloads",
			state({
				providers: [
					provider("sab", "sabnzbd", [
						{
							id: "t1",
							name: "Show",
							kind: "transfer",
							status: "Stalled",
							progress: 37,
						},
						{
							id: "t2",
							name: "Film",
							kind: "transfer",
							status: "Downloading",
							progress: 10,
						},
					]),
				],
			}),
		);
		expect(out).toHaveLength(1);
		expect(out[0].detail).toBe("37% done · sab");
	});

	it("keeps the inventory clean", () => {
		const archive: KnowledgeArchive = {
			version: 1,
			inventory: {
				hosts: [
					{ id: "a", name: "A", role: "nas", ip: "192.0.2.10" },
					{
						id: "b",
						name: "B",
						role: "pc",
						ip: "192.0.2.11",
						aliasIps: ["192.0.2.10"],
					},
				],
				services: [
					{
						id: "s1",
						name: "One",
						category: "x",
						host: "a",
						ip: "192.0.2.10",
						port: 80,
						domain: "app.example.test",
						url: "http://192.0.2.10",
					},
					{
						id: "s2",
						name: "Two",
						category: "x",
						host: "ghost",
						ip: "192.0.2.10",
						port: 80,
						domain: "APP.example.test",
						url: "http://192.0.2.10",
					},
				],
			},
			facts: [
				{
					slug: "f1",
					category: "caveat",
					title: "Maybe",
					summary: "s",
					content: "c",
					confidence: "inferred",
				},
				{
					slug: "f2",
					category: "caveat",
					title: "Sure",
					summary: "s",
					content: "c",
					confidence: "verified",
				},
			],
		};
		const codes = run("inventory-hygiene", state({ archive })).map(
			(f) => f.fingerprint,
		);
		expect(codes).toEqual([
			"inventory-hygiene:host:192.0.2.10:duplicate-ip",
			"inventory-hygiene:service:s2:unknown-host",
			"inventory-hygiene:service:app.example.test:duplicate-domain",
			"inventory-hygiene:service:192.0.2.10:80:duplicate-address",
			"inventory-hygiene:fact:inferred:unverified-facts",
		]);
	});

	it("reports only that knowledge is unavailable, never hygiene over an empty archive", () => {
		const reason = "There is not enough free disk space.";
		expect(
			run("inventory-hygiene", state({ knowledgeProblem: reason })),
		).toMatchObject([{ severity: "warning", detail: reason }]);
		expect(run("inventory-hygiene", state({}))).toEqual([]);
	});

	it("detects inventory drift against Docker both ways, only with a working Docker reading", () => {
		const archive: KnowledgeArchive = {
			version: 1,
			inventory: {
				services: [
					{
						id: "plex",
						name: "Plex",
						category: "media",
						ip: "192.0.2.2",
						port: 32400,
						container: "plex",
						url: "http://192.0.2.2",
					},
					{
						id: "old",
						name: "Old",
						category: "media",
						ip: "192.0.2.2",
						port: 1,
						container: "removed",
						url: "http://192.0.2.2",
					},
				],
			},
			facts: [],
		};
		const docker = provider("docker", "docker", [
			{ id: "c1", name: "/plex", kind: "container", status: "running" },
			{ id: "c2", name: "watchtower", kind: "container", status: "running" },
		]);
		const out = run("inventory-drift", state({ archive, providers: [docker] }));
		expect(out.map((f) => f.fingerprint)).toEqual([
			"inventory-drift:service:docker-missing:missing-containers",
			"inventory-drift:service:docker:unrecorded-containers",
		]);
		expect(out[1].detail).toBe("watchtower");
		expect(run("inventory-drift", state({ archive }))).toEqual([]);
	});

	it("surfaces pending approvals and warns when they are about to expire", () => {
		const out = run(
			"pending-approvals",
			state({
				approvals: [
					{
						id: "j1",
						action: "kb_record_fact",
						target: "nas-caveat",
						expiresAt: new Date(now.getTime() + 60_000).toISOString(),
					},
					{
						id: "j2",
						action: "kb_add_device",
						target: "nas-02",
						expiresAt: new Date(now.getTime() + 4 * 60_000).toISOString(),
					},
				],
			}),
		);
		expect(out.map((f) => f.severity)).toEqual(["warning", "info"]);
		expect(out[0].title).toBe("kb record fact waits for approval");
	});

	it("never produces findings for a hub with nothing in it", () => {
		expect(evaluateAll(state({})).flatMap((r) => r.findings)).toEqual([]);
		expect(builtinRoutines.length).toBe(7);
	});
});

describe("custom checks", () => {
	const docker = provider("docker", "docker", [
		{ id: "c1", name: "plex", kind: "container", status: "running" },
		{
			id: "c2",
			name: "plex-meta",
			kind: "container",
			status: "paused",
			progress: 70,
			labels: { tier: "gold" },
		},
	]);
	const base: CustomCheck = {
		id: "k1",
		title: "Not running",
		severity: "warning",
		enabled: true,
		match: { driver: "docker", kind: "container", name: "PLEX" },
		when: { field: "status", op: "not-equals", value: "Running" },
	};

	it("matches items by connection, kind, name and rule", () => {
		const out = evaluateCustomCheck(base, { providers: [docker] });
		expect(out.map((f) => f.fingerprint)).toEqual(["custom:k1:c2"]);
		expect(out[0].detail).toBe('status not equals "Running" · docker');
	});

	it("leaves library totals to checks that name that kind", () => {
		const plex = provider("plex", "plex", [
			{ id: "l1", name: "Movies", kind: "library", status: "1428 movies" },
		]);
		const count = (kind?: "library") =>
			evaluateCustomCheck(
				{
					...base,
					match: { driver: "plex", kind },
					when: { field: "status", op: "above", value: "1000" },
				},
				{ providers: [plex] },
			).length;
		expect([count(), count("library")]).toEqual([0, 1]);
	});

	it("does not take missing rooms for a room, and does not call them checked", () => {
		const refused = provider(
			"home",
			"home-assistant",
			[
				{
					id: homeRoomsMissingId,
					name: "Rooms",
					kind: "room",
					status: "Not read",
				},
			],
			{ homeRooms: true },
		);
		const read = provider(
			"cabin",
			"home-assistant",
			[{ id: "r1", name: "Hall", kind: "room", status: "3 devices" }],
			{ homeRooms: true },
		);
		for (const match of [
			{ kind: "room" as const },
			{ driver: "home-assistant" as const },
			{ driver: "home-assistant" as const, kind: "room" as const },
			{ providerId: "home", kind: "room" as const },
		]) {
			const check = { ...base, match };
			expect(evaluateCustomCheck(check, { providers: [refused] })).toEqual([]);
			// Finding nothing would close what an earlier check found in a room.
			expect(customCheckPrerequisite(check, [refused]).available).toBe(
				match.kind !== "room",
			);
		}
		const rooms = { match: { kind: "room" as const } };
		expect(customCheckPrerequisite(rooms, [refused]).detail).toContain(
			"refused",
		);
		expect(customCheckPrerequisite(rooms, [read]).available).toBe(true);
		// One home of two is not all rooms.
		expect(customCheckPrerequisite(rooms, [read, refused]).available).toBe(
			false,
		);
	});

	it("supports numeric and label rules and skips disabled checks", () => {
		const above = {
			...base,
			when: { field: "progress" as const, op: "above" as const, value: "50" },
		};
		expect(evaluateCustomCheck(above, { providers: [docker] })).toHaveLength(1);
		const label = {
			...base,
			when: {
				field: "label" as const,
				label: "tier",
				op: "equals" as const,
				value: "GOLD",
			},
		};
		expect(evaluateCustomCheck(label, { providers: [docker] })).toHaveLength(1);
		const nan = {
			...base,
			when: { field: "status" as const, op: "below" as const, value: "5" },
		};
		expect(evaluateCustomCheck(nan, { providers: [docker] })).toEqual([]);
		expect(
			evaluateCustomCheck({ ...base, enabled: false }, { providers: [docker] }),
		).toEqual([]);
	});

	it("runs with built-in routines through evaluateAll", () => {
		const results = evaluateAll(state({ providers: [docker] }), {
			enabled: () => false,
			checks: [base],
		});
		expect(results).toEqual([
			{ routine: "custom", findings: expect.any(Array) },
		]);
	});
});

describe("briefing", () => {
	it("summarises status, counts and order", () => {
		const f = (severity: "critical" | "warning" | "info", title: string) => ({
			fingerprint: title,
			routine: "custom" as const,
			severity,
			title,
			detail: "",
			subject: { type: "item" as const, id: title, name: title },
			source: "s",
			ask: "q",
		});
		expect(composeBriefing([]).headline).toBe("All clear");
		expect(composeBriefing([f("info", "a")]).headline).toBe("1 note to read");
		// "All clear" only when every check ran and nothing at all is open.
		const missed = [{ id: "a", title: "A", why: "It has not run yet." }];
		expect(composeBriefing([], [], missed)).toMatchObject({
			status: "unchecked",
			headline: "No problems found, but 1 check has no current result",
			notChecked: missed,
		});
		expect(composeBriefing([f("info", "a")], [], missed)).toMatchObject({
			status: "unchecked",
			headline: "1 note to read · 1 check has no current result",
		});
		expect(composeBriefing([], [], [], 2)).toMatchObject({
			status: "attention",
			headline: "2 decisions wait for you",
		});
		// Unhealthy storage is said whether or not a routine ran or found it.
		const pool = (status: string, type = "storage") => [
			provider("nas", "ugreen", [
				{ id: "p", name: "Pool 1", kind: "drive", status, labels: { type } },
			]),
		];
		const recorded = (health: string): KnowledgeArchive => ({
			version: 1,
			inventory: {
				hosts: [
					{
						id: "nas",
						name: "Attic box",
						role: "NAS",
						ip: "192.0.2.10",
						volumes: [{ name: "Volume 1", state: health }],
					},
				],
			},
			facts: [],
		});
		const read = storageProblems(pool("Degraded"), emptyArchive);
		for (const found of [[], [f("info", "a")]])
			expect(composeBriefing(found, read)).toMatchObject({
				status: "attention",
				headline: "Storage is degraded",
				storage: [expect.stringContaining("Pool 1: degraded · the UGREEN")],
			});
		const [told] = run(
			"connection-health",
			state({ providers: pool("Degraded") }),
		);
		if (!told) throw new Error("no finding");
		expect(composeBriefing([told], read)).toMatchObject({
			headline: "1 critical need attention · storage is degraded",
			storage: [],
		});
		// Another finding on the pool, or one from another NAS, does not name this problem.
		for (const other of [
			{ ...told, fingerprint: "storage-capacity:item:p:usage" },
			{ ...told, source: "other check" },
		])
			expect(composeBriefing([other], read).storage).toHaveLength(1);
		// A pool that is only reshaping is not called degraded.
		expect(
			composeBriefing([], storageProblems(pool("Warning"), emptyArchive))
				.headline,
		).toBe("Storage needs attention");
		// The inventory may be behind, so it is said as a record, with what to do.
		expect(
			composeBriefing(
				[],
				storageProblems(pool("Normal"), recorded("degraded")),
			),
		).toMatchObject({
			status: "attention",
			headline: "Storage is recorded as degraded",
			storage: [expect.stringContaining("Attic box is recorded as “degraded”")],
		});
		for (const state of [
			"Degraded",
			"Repairing",
			"FAULTED",
			"Removed",
			"Crashed",
			"Missing",
			"SMART: failing",
			"Predictive failure",
			"Disconnected",
			"Not usable · health Warning",
		]) {
			expect(storageProblems(pool(state, "volume"), emptyArchive)).toHaveLength(
				1,
			);
			expect(storageProblems([], recorded(state))).toHaveLength(1);
		}
		for (const state of ["Normal", "healthy", "ONLINE", "default"]) {
			expect(storageProblems(pool(state), emptyArchive)).toEqual([]);
			expect(storageProblems([], recorded(state))).toEqual([]);
		}
		for (const good of [
			"no failed disks",
			"no missing disks",
			"not degraded",
			"Repaired",
			"Rebuild complete",
		])
			for (const problems of [
				storageProblems([], recorded(good)),
				storageProblems(pool(good), emptyArchive),
			])
				expect(problems).toEqual([]);
		for (const bad of ["degraded, not rebuilt yet", "RAID 0 degraded"])
			expect(storageProblems([], recorded(bad))).toHaveLength(1);
		// A single disk counts too, as on the storage card, and a finding about it says it once.
		for (const status of ["Disconnected", "Crashed", "Failed"])
			expect(storageProblems(pool(status, "drive"), emptyArchive)).toEqual([
				expect.objectContaining({ recorded: false, degraded: false }),
			]);
		const crashed = pool("Crashed", "drive");
		expect(
			composeBriefing(
				run("connection-health", state({ providers: crashed })),
				storageProblems(crashed, emptyArchive),
			).storage,
		).toEqual([]);
		// Recorded drive and host health match StoragePanel attention even when volumes are healthy or absent.
		const recordedHost = (
			host: Partial<
				NonNullable<KnowledgeArchive["inventory"]["hosts"]>[number]
			>,
		): KnowledgeArchive => ({
			version: 1,
			inventory: {
				hosts: [
					{
						id: "nas",
						name: "Attic box",
						role: "NAS",
						ip: "192.0.2.10",
						status: "online",
						...host,
					},
				],
			},
			facts: [],
		});
		for (const driveArchive of [
			recordedHost({
				volumes: [{ name: "Archive", state: "healthy" }],
				drives: [
					{ bay: "01", status: "healthy" },
					{ bay: "04", status: "degraded" },
				],
			}),
			recordedHost({
				drives: [{ bay: "04", status: "degraded" }],
			}),
		]) {
			expect(
				composeBriefing([], storageProblems([], driveArchive)),
			).toMatchObject({
				status: "attention",
				headline: "Storage is recorded as degraded",
				storage: [
					expect.stringContaining("Attic box is recorded as “degraded”"),
				],
			});
		}
		for (const hostArchive of [
			recordedHost({
				role: "Server",
				status: "degraded",
				volumes: [{ name: "Archive", state: "healthy" }],
				drives: [{ bay: "01", status: "healthy" }],
			}),
			recordedHost({ status: "degraded" }),
			recordedHost({ role: "Storage and Docker", status: "degraded" }),
		]) {
			expect(
				composeBriefing([], storageProblems([], hostArchive)),
			).toMatchObject({
				status: "attention",
				headline: "Storage is recorded as degraded",
				storage: [
					expect.stringContaining("Attic box is recorded as “degraded”"),
				],
			});
		}
		expect(
			composeBriefing(
				[],
				storageProblems([], recordedHost({ role: "NAS", status: "offline" })),
			),
		).toMatchObject({
			status: "attention",
			headline: "Storage needs attention",
			storage: [expect.stringContaining("Attic box is recorded as “offline”")],
		});
		// People type a role in their own words. Each of these is a storage device, nothing else is.
		for (const role of [
			"NAS",
			"Storage",
			"TrueNAS",
			"FreeNAS box",
			"Unraid server",
			"Synology",
			"QNAP",
			"OpenMediaVault",
			"File server",
			"fileserver",
			"Backup server",
			"Offsite backup target",
			"File-server",
			"backup-target",
			"OMV",
			"UGREEN",
			"DSM",
		]) {
			expect(
				storageProblems([], recordedHost({ role, status: "degraded" })),
			).toHaveLength(1);
			expect(
				storageProblems([], recordedHost({ role, status: "online" })),
			).toEqual([]);
		}
		for (const role of [
			"Mini PC",
			"Compute",
			"Laptop",
			"Router",
			"Network switch",
			"Storage switch",
			"Docker host",
			"Backup internet line",
			"No storage",
			"Synology router",
			"Storage network",
			"NAS network",
			"Not a Synology NAS",
			"Not a UGREEN NAS",
			"Not an Unraid NAS",
			"Not a TrueNAS NAS",
			"Not a NAS storage server",
			"Homebridge on NAS",
		])
			expect(
				storageProblems([], recordedHost({ role, status: "degraded" })),
			).toEqual([]);
		// A NAS connection at its address makes it one too, whatever its role says.
		const mini = recordedHost({ role: "Mini PC", status: "offline" });
		const itsOwn = pool("Normal").map((nas) => ({
			...nas,
			baseUrl: "https://192.0.2.10:5001",
		}));
		expect(storageProblems(pool("Normal"), mini)).toEqual([]);
		expect(storageProblems(itsOwn, mini)).toEqual([
			expect.objectContaining({ recorded: true }),
		]);
		// Non-storage hosts without recorded volumes or drives never raise storage notices.
		for (const nonStorage of [
			recordedHost({
				id: "laptop",
				name: "Laptop",
				role: "Laptop",
				status: "offline",
			}),
			recordedHost({
				id: "router",
				name: "Router",
				role: "Router or access point",
				status: "failed",
			}),
			recordedHost({
				id: "printer",
				name: "Printer",
				role: "Printer",
				status: "degraded",
			}),
		]) {
			expect(storageProblems([], nonStorage)).toEqual([]);
			expect(
				composeBriefing([], storageProblems([], nonStorage)),
			).toMatchObject({ status: "clear", headline: "All clear", storage: [] });
		}
		// Unconfirmed storage records never echo unconfirmed host names or status wording.
		const unconfirmedHost: KnowledgeArchive = {
			version: 1,
			inventory: {
				hosts: [
					Object.assign(
						{
							id: "nas-unconfirmed",
							name: "Untrusted NAS Name",
							role: "NAS",
							ip: "192.0.2.10",
							status: "degraded",
						},
						{ provenance: { run: "chat.1" } },
					),
				],
			},
			facts: [],
		};
		expect(
			composeBriefing([], storageProblems([], unconfirmedHost)),
		).toMatchObject({
			status: "attention",
			headline: "Storage is recorded as degraded",
			storage: [
				"Storage on nas-unconfirmed is recorded with a problem. If that is solved, update the device.",
			],
		});
		expect(
			composeBriefing(
				[],
				storageProblems([], recordedHost({ status: " WARNING " })),
			),
		).toMatchObject({
			status: "attention",
			headline: "Storage needs attention",
			storage: [expect.stringContaining("Attic box is recorded as “WARNING”")],
		});
		expect(
			composeBriefing(
				[],
				storageProblems(
					[],
					recordedHost({
						status: "online",
						volumes: [{ name: "Archive", state: "healthy" }],
						drives: [{ bay: "01", status: "healthy" }],
					}),
				),
			),
		).toMatchObject({
			status: "clear",
			headline: "All clear",
			storage: [],
		});
		for (const benign of [
			"online",
			"no warnings",
			"warnings: 0",
			"not degraded",
		])
			expect(
				storageProblems(
					[],
					recordedHost({
						status: benign,
						drives: [{ bay: "01", status: benign }],
					}),
				),
			).toEqual([]);
		const mixed = composeBriefing([
			f("info", "a"),
			f("warning", "b"),
			f("critical", "c"),
			f("warning", "d"),
		]);
		expect(mixed.status).toBe("critical");
		expect(mixed.headline).toBe("1 critical · 2 warnings need attention");
		expect(mixed.findings.map((x) => x.title)).toEqual(["c", "b", "d", "a"]);
	});
});

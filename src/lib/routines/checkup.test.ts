import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Provider, Reading } from "#/lib/adapters/providers";
import {
	editKnowledge,
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testOrigin,
} from "#/lib/test-auth";
import { evaluateAll, type Finding } from "./catalog";
import {
	buildCheckup,
	type CheckupHistory,
	type CheckupInput,
	type CheckupReport,
	withoutFindings,
} from "./checkup";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

const now = new Date("2026-12-20T12:00:00.000Z");
const ago = (minutes: number) =>
	new Date(now.getTime() - minutes * 60_000).toISOString();

const provider = (
	id: string,
	driver: Provider["driver"],
	reading?: Partial<Reading>,
): Provider => ({
	id,
	driver,
	name: id,
	baseUrl:
		driver === "docker"
			? "http://192.0.2.10:2375"
			: `https://${id}.example.test`,
	updatedAt: ago(600),
	schedule: { intervalMinutes: 15, nextAt: ago(-10), failures: 0 },
	...(reading && {
		reading: {
			ok: true,
			checkedAt: ago(5),
			detail: "ok",
			items: [],
			...reading,
		},
	}),
});

const docker = (reading: Partial<Reading> = {}) =>
	provider("docker", "docker", {
		vitals: { cpu: 12 },
		items: [{ id: "c1", name: "plex", kind: "container", status: "running" }],
		...reading,
	});
const nas = (reading: Partial<Reading> = {}) =>
	provider("nas", "synology", {
		items: [
			{
				id: "v1",
				name: "Media",
				kind: "drive",
				status: "Normal",
				progress: 40,
				labels: { type: "volume" },
			},
		],
		...reading,
	});

const service = (id: string, port: number, container?: string) => ({
	id,
	name: id,
	host: "server",
	ip: "192.0.2.10",
	port,
	...(container && { container }),
});

/** A home in which every source is covered and well. */
function home(change: Partial<CheckupInput> = {}): CheckupInput {
	const input = {
		now,
		providers: [docker(), nas()],
		archive: {
			version: 1,
			inventory: {
				hosts: [
					{ id: "server", name: "Server", role: "server", ip: "192.0.2.10" },
				],
				services: [service("plex", 32400, "plex"), service("dns", 53)],
			},
			facts: [],
		} as unknown as CheckupInput["archive"],
		checks: [{ title: "Connection health", enabled: true, finished: true }],
		network: {
			enabled: true,
			ranges: 1,
			lastLookAt: new Date(ago(10)),
			staleAfterMs: 120 * 60_000,
		},
		seenOpenAt: (_ip: string, port: number) =>
			port === 53 ? ago(10) : undefined,
		setup: { status: "completed", at: new Date(ago(6000)) },
		scan: {
			enabled: true,
			doneAt: new Date(ago(600)),
			staleAfterMs: 1560 * 60_000,
			newestRangeAt: new Date(ago(9000)),
		},
		upkeep: {
			enabled: true,
			doneAt: new Date(ago(600)),
			staleAfterMs: 1560 * 60_000,
		},
		...change,
	};
	const findings = evaluateAll({
		now,
		archive: input.archive,
		providers: [...input.providers],
		approvals: [],
	}).flatMap((result) => result.findings);
	const open = change.findings ?? findings.map((finding) => stored(finding));
	const counts = { critical: 0, warning: 0, info: 0 };
	for (const { severity } of open) counts[severity]++;
	return { ...input, findings: open, itemFindings: open, counts };
}

const stored = (finding: Finding, lastSeen = now.toISOString()) => ({
	...finding,
	status: "open",
	firstSeen: lastSeen,
	lastSeen,
});

const states = (input: CheckupInput) =>
	Object.fromEntries(
		buildCheckup(input).coverage.map(({ name, state }) => [name, state]),
	);

describe("what a checkup says", () => {
	it("calls a home clear only when every source is covered and well", () => {
		const report = buildCheckup(home());
		expect(report).toMatchObject({
			status: "clear",
			headline: "No problems found",
			findings: [],
		});
		expect(new Set(report.coverage.map(({ state }) => state))).toEqual(
			new Set(["current"]),
		);
		for (const { checkedAt } of report.coverage)
			expect(checkedAt).toEqual(expect.any(String));
	});

	it("gives a warning its severity, evidence, confidence and a next step to review", () => {
		const full = nas();
		if (full.reading) full.reading.items[0].progress = 90;
		const report = buildCheckup(home({ providers: [docker(), full] }));
		expect(report.status).toBe("attention");
		expect(report.findings).toEqual([
			expect.objectContaining({
				severity: "warning",
				title: "Media is 90% full",
				evidence: [
					{
						name: "nas",
						checkedAt: ago(5),
						freshness: "Working",
						providerId: "nas",
					},
				],
				confidence: "high",
				remediation: expect.stringContaining("Review what uses the space"),
			}),
		]);
	});

	it("never calls old readings healthy and trusts what they show less", () => {
		const old = nas({ checkedAt: ago(300) });
		if (old.reading) old.reading.items[0].progress = 97;
		const input = home({ providers: [docker(), old] });
		expect(states(input)).toMatchObject({ nas: "stale", docker: "current" });
		const report = buildCheckup(input);
		expect(report.headline).toContain("not fully covered");
		expect(
			report.findings.find(({ title }) => title === "Media is 97% full"),
		).toMatchObject({ severity: "critical", confidence: "low" });

		// The check is new, but the export it read is old. No finding says so; the coverage does.
		const exported = nas();
		if (exported.reading)
			exported.reading.items[0].labels = {
				type: "volume",
				exported: ago(3000),
			};
		const behind = buildCheckup(home({ providers: [docker(), exported] }));
		expect(behind.status).toBe("incomplete");
		expect(behind.coverage).toContainEqual(
			expect.objectContaining({
				name: "nas",
				state: "stale",
				checkedAt: ago(3000),
			}),
		);

		const look = { ...home().network, lastLookAt: new Date(ago(600)) };
		expect(states(home({ network: look }))).toMatchObject({
			"Network observations": "stale",
			"Registered services": "partial",
		});
	});

	it("reports failed and never checked sources as unavailable, not as well", () => {
		const failed = docker({ ok: false, detail: "No answer", items: [] });
		const input = home({
			providers: [failed, provider("dns", "pihole")],
			seenOpenAt: () => undefined,
			setup: { status: "failed", at: new Date(ago(60)) },
			checks: [{ title: "Connection health", enabled: true, finished: false }],
			network: { ...home().network, lastLookAt: null },
		});
		expect(states(input)).toEqual({
			docker: "unavailable",
			dns: "unavailable",
			"Ancharr host": "not-covered",
			"Network observations": "unavailable",
			"Network scan": "current",
			"Knowledge base": "current",
			"Registered services": "unavailable",
			Setup: "unavailable",
			"Ancharr's own checks": "unavailable",
			"Knowledge upkeep": "current",
		});
		const { findings, status } = buildCheckup(input);
		expect(status).toBe("critical");
		expect(findings).toContainEqual(
			expect.objectContaining({
				title: "docker check failed",
				confidence: "medium",
				unknowns: expect.arrayContaining(["docker: last check failed."]),
			}),
		);
		expect(findings).toContainEqual(
			expect.objectContaining({
				title: "dns has never been checked",
				confidence: "low",
				evidence: [expect.objectContaining({ checkedAt: null })],
			}),
		);

		const closed = home({
			knowledgeProblem: "Closed.",
			archive: { version: 1, inventory: {}, facts: [] },
			findings: [],
		});
		expect(buildCheckup(closed).status).toBe("incomplete");
		expect(states(closed)).toMatchObject({
			"Knowledge base": "unavailable",
			"Registered services": "unavailable",
		});
	});

	it("names what a partly covered home leaves out", () => {
		const input = home({
			providers: [docker({ vitals: undefined })],
			seenOpenAt: () => undefined,
			setup: null,
			checks: [
				{ title: "Connection health", enabled: true, finished: true },
				{ title: "Storage capacity", enabled: false, finished: false },
			],
			network: { ...home().network, ranges: 0 },
		});
		const report = buildCheckup(input);
		expect(states(input)).toEqual({
			docker: "current",
			Connections: "not-covered",
			"Ancharr host": "not-covered",
			"Network observations": "not-covered",
			"Network scan": "not-covered",
			"Knowledge base": "current",
			"Registered services": "partial",
			Setup: "not-covered",
			"Ancharr's own checks": "partial",
			"Knowledge upkeep": "current",
		});
		expect(report).toMatchObject({
			status: "incomplete",
			headline:
				"No problems found in what was checked · 7 of 10 sources not fully covered",
		});
		expect(report.coverage.map(({ detail }) => detail)).toEqual(
			expect.arrayContaining([
				"1 of 2 services has a current observation from Docker or the device check.",
				"1 of 2 finished. Without a result: Storage capacity (off).",
			]),
		);
	});

	it("never calls a home clear while the scan or the upkeep is off, unfinished or old", () => {
		const { scan, upkeep } = home();
		const old = new Date(ago(3000));
		const cases: [Partial<CheckupInput>, string, string][] = [
			[{ scan: { ...scan, enabled: false } }, "Network scan", "not-covered"],
			[{ scan: { ...scan, doneAt: null } }, "Network scan", "unavailable"],
			[{ scan: { ...scan, doneAt: old } }, "Network scan", "stale"],
			[
				{ scan: { ...scan, newestRangeAt: new Date(ago(60)) } },
				"Network scan",
				"partial",
			],
			[
				{ upkeep: { ...upkeep, enabled: false } },
				"Knowledge upkeep",
				"not-covered",
			],
			[
				{ upkeep: { ...upkeep, doneAt: null } },
				"Knowledge upkeep",
				"unavailable",
			],
			[{ upkeep: { ...upkeep, doneAt: old } }, "Knowledge upkeep", "stale"],
		];
		for (const [change, name, state] of cases) {
			const input = home(change);
			expect(states(input)[name]).toBe(state);
			expect(buildCheckup(input)).toMatchObject({
				status: "incomplete",
				headline:
					"No problems found in what was checked · 1 of 10 sources not fully covered",
			});
		}
	});

	describe("with several Docker connections", () => {
		const at = (id: string, address: string, minutes = 5): Provider => ({
			...docker({ checkedAt: ago(minutes) }),
			id,
			name: id,
			baseUrl: `http://${address}:2375`,
		});
		const host = (id: string, ip: string, aliasIps?: string[]) => ({
			id,
			name: id,
			role: "server",
			ip,
			...(aliasIps && { aliasIps }),
		});
		const covered = (
			providers: Provider[],
			hosts = [host("server", "192.0.2.10"), host("other", "192.0.2.20")],
			services: object[] = [service("plex", 32400, "plex")],
			change: Partial<CheckupInput> = {},
		) =>
			buildCheckup(
				home({
					providers,
					archive: {
						version: 1,
						inventory: { hosts, services },
						facts: [],
					} as unknown as CheckupInput["archive"],
					seenOpenAt: () => undefined,
					findings: [],
					...change,
				}),
			).coverage.find(({ area }) => area === "services");

		it("does not take a container of the same name on another device for the service", () => {
			expect(covered([at("b", "192.0.2.20")])).toMatchObject({
				state: "unavailable",
				checkedAt: null,
				detail: expect.stringMatching(/^0 of 1 service .* check\.$/),
			});
		});

		it("dates a duplicate name by the connection of its own device only", () => {
			const both = [at("a", "192.0.2.10"), at("b", "192.0.2.20", 25)];
			expect(covered(both)).toMatchObject({
				state: "current",
				checkedAt: ago(5),
			});
			// The same service on the other device rests on the other reading.
			expect(
				covered(both, undefined, [
					{ ...service("plex", 32400, "plex"), host: "other" },
				]),
			).toMatchObject({ state: "current", checkedAt: ago(25) });
		});

		it("ignores the time of an older reading that observed no service", () => {
			const unrelated = at("b", "192.0.2.10", 25);
			if (unrelated.reading) unrelated.reading.items[0].name = "unrelated";
			expect(covered([at("a", "192.0.2.10"), unrelated])).toMatchObject({
				state: "current",
				checkedAt: ago(5),
			});
		});

		it("says that a container is not placed when its device is not certain", () => {
			const placed = { ...service("dns", 53, "dns"), host: "other" };
			const report = covered(
				[at("a", "docker-proxy")],
				undefined,
				[service("plex", 32400, "plex"), placed],
				{ seenOpenAt: (_ip, port) => (port === 53 ? ago(40) : undefined) },
			);
			expect(report).toMatchObject({
				state: "partial",
				// When the port was seen, not when the last look ended.
				checkedAt: ago(40),
				detail: expect.stringContaining(
					"1 more container by name, but on which device is not known",
				),
			});
			// Two records claim the address of the connection.
			expect(
				covered(
					[at("a", "192.0.2.10")],
					[
						host("server", "192.0.2.10"),
						host("other", "192.0.2.20", ["192.0.2.10"]),
					],
				),
			).toMatchObject({ state: "unavailable", checkedAt: null });
		});

		it("does not take what answers at a proxy for the service behind it", () => {
			const { host: _host, ...record } = service("plex", 443, "plex");
			expect(
				covered(
					[at("a", "192.0.2.10")],
					undefined,
					[
						{
							...record,
							domain: "plex.example.test",
							url: "https://plex.example.test",
						},
					],
					{ seenOpenAt: () => ago(10) },
				),
			).toMatchObject({ state: "unavailable", checkedAt: null });
		});
	});

	it("marks a finding that this checkup could not confirm", () => {
		const full = nas();
		if (full.reading) full.reading.items[0].progress = 90;
		const [finding] = home({ providers: [docker(), full] }).findings;
		const report = buildCheckup(
			home({
				findings: [{ ...finding, lastSeen: ago(60) }],
			}),
		);
		expect(report.findings[0]).toMatchObject({
			confidence: "low",
			unknowns: expect.arrayContaining([
				"The last check could not confirm whether it still holds.",
			]),
		});
	});

	it("does not tell of cut findings that were never checked for being shared", () => {
		const report = buildCheckup(home());
		const [listed] = buildCheckup(
			home({ providers: [docker(), nas({ ok: false })] }),
		).findings;
		const about = (fingerprint: string, severity: "critical" | "info") => ({
			...listed,
			fingerprint,
			severity,
		});
		const capped: CheckupReport = {
			...report,
			status: "critical",
			headline: "1 critical · 2 warnings · 1 note",
			counts: { critical: 1, warning: 2, info: 1 },
			findings: [about("private", "critical"), about("shared", "info")],
			omittedFindings: 2,
		};
		const hidden = ({ fingerprint }: { fingerprint: string }) =>
			fingerprint === "private";
		expect(withoutFindings(capped, hidden)).toMatchObject({
			status: "clear",
			headline: "No problems found · 1 note",
			counts: { critical: 0, warning: 0, info: 1 },
			findings: [{ fingerprint: "shared" }],
			omittedFindings: 0,
		});
		// Known to be shared, the cut ones stay counted.
		expect(
			withoutFindings({ ...capped, omittedAreShared: true }, hidden),
		).toMatchObject({
			status: "attention",
			headline: "2 warnings · 1 note",
			counts: { critical: 0, warning: 2, info: 1 },
			omittedFindings: 2,
		});
	});

	it("tells of storage that is recorded as degraded without a finding", () => {
		const input = home();
		const host = input.archive.inventory.hosts?.[0];
		Object.assign(host ?? {}, {
			drives: [{ bay: "1", status: "degraded" }],
		});
		expect(buildCheckup(input)).toMatchObject({
			status: "attention",
			findings: [
				{
					severity: "warning",
					detail: expect.stringContaining("degraded"),
					evidence: [{ name: "Knowledge base hosts" }],
					confidence: "medium",
				},
			],
		});
	});
});

/** Isolated temp DB and KB dir with synthetic auth; every request to the network fails. */
async function setup() {
	vi.resetModules();
	stubAuth();
	const fetch = vi.fn(() => Promise.reject(new Error("network disabled")));
	vi.stubGlobal("fetch", fetch);
	const dir = mkdtempSync(join(tmpdir(), "ancharr-checkup-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	await (await import("#/lib/kb/engine.server")).ensureKnowledgeBaseLoaded();
	const schema = await import("#/db/schema");
	const checkups = await import("./checkup.server");
	const { handleRoutinesRequest } = await import("./http.server");
	const tools = await import("#/lib/mcp/tools");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const save = (progress: number, status = "Normal") => {
		const configJson = JSON.stringify({
			reading: {
				...nas().reading,
				checkedAt: new Date().toISOString(),
				items: [{ ...nas().reading?.items[0], progress, status }],
			},
		});
		db.insert(schema.providers)
			.values({
				id: "nas",
				kind: "nas",
				driver: "synology",
				name: "nas",
				baseUrl: "https://nas.example.test",
				configJson,
			})
			.onConflictDoUpdate({
				target: schema.providers.id,
				set: { configJson },
			})
			.run();
	};
	const call = async (session: string, query = "", body?: object) => {
		const response = await handleRoutinesRequest(
			new Request(`${testOrigin}/api/routines${query}`, {
				method: body ? "POST" : "GET",
				headers: sessionHeaders(session, testOrigin),
				body: body && JSON.stringify(body),
			}),
		);
		return {
			status: response.status,
			// biome-ignore lint/suspicious/noExplicitAny: tests read loose JSON answers
			body: (await response.json()) as Record<string, any>,
		};
	};
	return { db, sqlite, schema, checkups, tools, save, call, fetch };
}

it("keeps each checkup under its date and lets Hub AI open it again, but not start one", async () => {
	const { checkups, tools, save, call, fetch, db, schema } = await setup();
	await editKnowledge({
		inventory: {
			hosts: [{ id: "nas", name: "NAS", role: "NAS", ip: "192.0.2.43" }],
		},
	});
	save(90);
	const providers = () => db.select().from(schema.providers).all();
	const before = providers();
	expect((await call("member", "", { action: "checkup" })).status).toBe(403);
	expect(checkups.listCheckups()).toEqual({ checkups: [], nextCursor: null });
	const { status, body } = await call("admin", "", { action: "checkup" });
	expect(status).toBe(200);
	const first = body.checkup;
	expect(first).toMatchObject({
		status: "attention",
		startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
	});
	// Nothing was contacted, and no look at the network was started or brought forward.
	expect(fetch).not.toHaveBeenCalled();
	expect(providers()).toEqual(before);
	expect(db.select().from(schema.discoveryRuns).all()).toEqual([]);
	expect(
		db
			.select()
			.from(schema.routineSettings)
			.all()
			.some(({ id }) => id === "device-check"),
	).toBe(false);

	// The home changes, and a later checkup says so. The first one stays as it was.
	save(40);
	const second = await checkups.runCheckup(new Date(Date.now() + 1000));
	const read = async (name: string, input: unknown = {}) =>
		// biome-ignore lint/suspicious/noExplicitAny: tests read loose tool answers
		(await tools.invokeAction(name, input, "hub-ai")).result as any;
	expect(
		(await read("checkups_list")).checkups.map(({ id }: { id: string }) => id),
	).toEqual([second.id, first.id]);
	const latest = await read("checkup_read");
	expect(latest.id).toBe(second.id);
	expect(latest.coverage).toContainEqual(
		expect.objectContaining({ area: "upkeep", state: "unavailable" }),
	);
	const reopened = await read("checkup_read", { id: first.id });
	expect(reopened).toMatchObject({
		...first,
		findings: [
			expect.objectContaining({
				title: "Media is 90% full",
				evidence: [expect.objectContaining({ providerId: "nas" })],
			}),
		],
	});
	expect((await call("member", `?checkup=${first.id}`)).body.checkup).toEqual(
		reopened,
	);
	expect((await call("member")).body.review.checkups).toHaveLength(2);
	expect((await call("member", "?checkup=nope")).status).toBe(404);
	await expect(read("checkup_read", { id: "nope" })).rejects.toMatchObject({
		status: 404,
	});
	expect(checkups.listCheckups().checkups).toHaveLength(2);
	expect(
		tools.assistantActions
			.filter(({ name }) => name.startsWith("checkup"))
			.map(({ name, risk }) => [name, risk]),
	).toEqual([
		["checkups_list", "read"],
		["checkup_read", "read"],
	]);
});

it("keeps the checkups of one organization from another", async () => {
	const { checkups, tools, sqlite } = await setup();
	const { runInOrganization } = await import("#/db/tenant");
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT);
		INSERT INTO organization (id, name, slug, createdAt) VALUES ('cabin', 'Cabin', 'cabin', '2');
	`);
	const { id } = await checkups.runCheckup();
	await runInOrganization("cabin", async () => {
		expect(
			(await tools.invokeAction("checkups_list", {}, "hub-ai")).result,
		).toEqual({ checkups: [], nextCursor: null });
		await expect(
			tools.invokeAction("checkup_read", { id }, "hub-ai"),
		).rejects.toMatchObject({ status: 404 });
	});
	(await import("#/db")).closeOrganization("cabin");
	expect(checkups.listCheckups().checkups).toHaveLength(1);
});

it("still keeps a dated result that is not healthy when the records cannot be read", async () => {
	const { checkups, save } = await setup();
	save(40);
	const kb = await import("#/lib/kb/engine.server");
	const read = vi
		.spyOn(kb, "exportKnowledgeBase")
		.mockRejectedValue(new Error("private text"));
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const { id } = await checkups.runCheckup();
	read.mockRestore();
	log.mockRestore();
	const checkup = checkups.readCheckup(id);
	expect(checkup.status).toBe("attention");
	expect(checkup.coverage).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ area: "inventory", state: "unavailable" }),
			expect.objectContaining({ area: "checks", state: "unavailable" }),
		]),
	);
	expect(JSON.stringify(checkup)).not.toContain("private text");
});

it("counts every open finding, however many there are, and keeps the most severe", async () => {
	const { checkups, tools, save, db, schema } = await setup();
	const at = new Date();
	// The routines that a checkup runs leave the findings of a network scan as they are.
	const add = (
		severity: "critical" | "info",
		from: number,
		total: number,
		lastSeen = at,
	) =>
		db
			.insert(schema.findings)
			.values(
				Array.from({ length: total }, (_, n) => ({
					fingerprint: `network-scan:host:h${from + n}:x`,
					routine: "network-scan",
					severity,
					title: `A synthetic ${severity} finding`,
					detail: "Synthetic",
					subjectJson: JSON.stringify({ type: "host", id: "h", name: "h" }),
					source: `Network look at ${at.toISOString()}`,
					ask: "?",
					status: "open" as const,
					firstSeen: lastSeen,
					lastSeen,
				})),
			)
			.run();
	save(40);
	add("info", 0, 520);
	// Seen before all others, so a limit by time would lose the one that matters.
	add("critical", 520, 1, new Date(at.getTime() - 60 * 60_000));
	const first = checkups.readCheckup((await checkups.runCheckup()).id);
	const total = ({ counts }: typeof first) =>
		counts.critical + counts.warning + counts.info;
	expect(first.status).toBe("critical");
	expect(first.headline).toMatch(/^1 critical · /);
	expect(first.counts.critical).toBe(1);
	expect(first.counts.info).toBeGreaterThanOrEqual(520);
	expect(first.findings).toHaveLength(200);
	expect(first.findings[0].severity).toBe("critical");
	expect(first.omittedFindings).toBe(total(first) - 200);

	// A finding that is counted but not listed still tells of its degraded storage.
	add("critical", 521, 520);
	save(40, "Degraded");
	const second = checkups.readCheckup((await checkups.runCheckup()).id);
	expect(second.counts).toMatchObject({ critical: 522, warning: 0 });
	expect(second.findings.map(({ title }) => title)).not.toContain(
		"Media is degraded",
	);
	expect(second.omittedFindings).toBe(total(second) - 200);

	const read = async (input: object) =>
		(await tools.invokeAction("checkup_read", input, "hub-ai"))
			.result as typeof second;
	const short = await read({});
	expect(short.findings).toEqual(second.findings.slice(0, 50));
	expect(short.omittedFindings).toBe(total(second) - 50);
	expect((await read({ limit: 200 })).findings).toHaveLength(200);
});

it("reads when the scan and the upkeep last came to their end", async () => {
	const { checkups } = await setup();
	const curator = await import("#/lib/curator/store.server");
	const at = new Date();
	const { approvedRanges } = await import(
		"#/lib/discovery/approved-scope.server"
	);
	expect(approvedRanges()).toEqual([]);
	curator.afterPass(() => curator.writeState("upkeep-done", at.toISOString()));
	const { coverage } = checkups.readCheckup((await checkups.runCheckup(at)).id);
	expect(coverage).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ area: "scan", state: "not-covered" }),
			expect.objectContaining({
				area: "upkeep",
				state: "current",
				checkedAt: at.toISOString(),
			}),
		]),
	);
});

it("hides another person's proposal in checkups kept before it was left out, without rewriting them", async () => {
	const { checkups, tools, call, db, schema } = await setup();
	const { runAsAssistant, runAsSignedInUser } = await import(
		"#/lib/audit-context.server"
	);
	const as = <T>(id: string, work: () => T) =>
		runAsSignedInUser({ user: { id } }, work);
	const propose = async (action: string, input: unknown) => {
		const { job } = await as("u-admin", () =>
			tools.invokeAction(action, input, "hub-ai"),
		);
		if (!job) throw new Error("No proposal");
		return job;
	};
	const own = await propose("setup_guide_set", { goals: ["media"] });
	const shared = await propose("routines_run_propose", {
		routines: ["connection-health"],
	});
	const { id } = await checkups.runCheckup();
	const stored = () =>
		db
			.select()
			.from(schema.checkups)
			.all()
			.find((row) => row.id === id);
	const fresh = JSON.parse(stored()?.reportJson ?? "") as CheckupReport;
	const sharedFinding = fresh.findings.find(({ fingerprint }) =>
		fingerprint.includes(shared.id),
	);
	if (!sharedFinding) throw new Error("The shared finding was not kept");
	expect(JSON.stringify(fresh)).not.toContain(own.id);

	// As it was kept before: everybody's proposals, the private one about to expire, and one of a
	// proposal nobody can look up any more.
	const gone = crypto.randomUUID();
	const about = (job: string, title: string, detail: string) => ({
		...sharedFinding,
		fingerprint: `pending-approvals:approval:${job}:waiting`,
		severity: "warning" as const,
		title,
		detail,
	});
	const old: CheckupReport = {
		...fresh,
		status: "attention",
		headline: "2 warnings · as it was kept then",
		counts: { ...fresh.counts, warning: fresh.counts.warning + 2 },
		findings: [
			about(own.id, "setup guide set waits for approval", "setup-guide"),
			about(gone, "notification preferences set waits", "notifications:1"),
			...fresh.findings,
		],
	};
	db.update(schema.checkups)
		.set({
			status: old.status,
			headline: old.headline,
			reportJson: JSON.stringify(old),
		})
		.run();
	const before = stored();

	const secrets = [
		own.id,
		gone,
		"setup guide set",
		"setup-guide",
		"2 warnings",
	];
	const clean = (value: unknown) => {
		for (const secret of [...secrets, "notifications:1"])
			expect(JSON.stringify(value)).not.toContain(secret);
	};
	const { status, headline } = fresh;
	for (const other of ["second", "member"]) {
		const list = (await call(other)).body.review.checkups;
		expect(list).toEqual([expect.objectContaining({ id, status, headline })]);
		clean(list);
		const { checkup } = (await call(other, `?checkup=${id}`)).body;
		// Exactly what a checkup made today shows: to a member, shared proposals only as a number.
		const findings = fresh.findings.filter(
			(finding) => other !== "member" || finding !== sharedFinding,
		);
		expect(checkup).toEqual({
			...fresh,
			id,
			startedAt: before?.startedAt.toISOString(),
			findings,
			omittedFindings: fresh.findings.length - findings.length,
		});
		clean(checkup);
	}

	// The person who asked still finds their own, and nobody finds the one without a proposal.
	const mine = (await call("admin", `?checkup=${id}`)).body.checkup;
	expect(mine.findings).toHaveLength(fresh.findings.length + 1);
	expect(JSON.stringify(mine)).toContain(own.id);
	expect(JSON.stringify(mine)).not.toContain(gone);
	expect(mine.counts.warning).toBe(fresh.counts.warning + 1);
	expect((await call("admin")).body.review.checkups[0]).toMatchObject({
		status: "attention",
		headline: mine.headline,
	});

	const read = async (action: string, input: unknown, user?: string) => {
		const work = () =>
			tools.invokeAction(action, input, user ? "hub-ai" : "mcp");
		return (await (user ? as(user, () => runAsAssistant(work)) : work()))
			.result;
	};
	for (const [action, input] of [
		["checkups_list", {}],
		["checkup_read", { id }],
		["checkup_read", {}],
	] as const) {
		clean(await read(action, input, "u-second"));
		clean(await read(action, input));
	}
	expect(
		JSON.stringify(await read("checkup_read", { id }, "u-admin")),
	).toContain(own.id);

	// Reading changed nothing that was kept.
	expect(stored()).toEqual(before);
});

it("shows a member only the number of shared proposals, and nothing of a private one or of unknown cut findings", async () => {
	const { checkups, tools, call, db, schema } = await setup();
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const propose = async (action: string, input: unknown) => {
		const { job } = await runAsSignedInUser({ user: { id: "u-admin" } }, () =>
			tools.invokeAction(action, input, "hub-ai"),
		);
		if (!job) throw new Error("No proposal");
		return job;
	};
	const own = await propose("setup_guide_set", { goals: ["media"] });
	const shared = await propose("routines_run_propose", {
		routines: ["connection-health"],
	});
	const { id } = await checkups.runCheckup();
	const { omittedAreShared: _, ...fresh } = JSON.parse(
		db.select().from(schema.checkups).get()?.reportJson ?? "",
	) as CheckupReport;
	const sharedFinding = fresh.findings.find(({ fingerprint }) =>
		fingerprint.includes(shared.id),
	);
	if (!sharedFinding) throw new Error("The shared finding was not kept");
	// As it was kept before: one proposal for all administrators, one of a single person, and two
	// findings beyond the limit that nobody can look up.
	const headline = "1 critical · 2 warnings · 1 note";
	db.update(schema.checkups)
		.set({
			status: "critical",
			headline,
			reportJson: JSON.stringify({
				...fresh,
				status: "critical",
				headline,
				counts: { critical: 1, warning: 2, info: 1 },
				findings: [
					{
						...sharedFinding,
						fingerprint: `pending-approvals:approval:${own.id}:waiting`,
						severity: "critical",
						title: "private proposal title",
						detail: "private proposal detail",
					},
					{ ...sharedFinding, severity: "info" },
				],
				omittedFindings: 2,
			} satisfies CheckupReport),
		})
		.run();

	const page = (await call("member")).body.review.checkups;
	const { checkup } = (await call("member", `?checkup=${id}`)).body;
	const agent = async (action: string, input: object) =>
		// biome-ignore lint/suspicious/noExplicitAny: tests read loose tool answers
		(await tools.invokeAction(action, input, "mcp")).result as any;
	const rows = (await agent("checkups_list", {})).checkups;
	const read = await agent("checkup_read", { id });
	for (const detail of [checkup, read])
		expect(detail).toMatchObject({
			counts: { critical: 0, warning: 0, info: 1 },
			findings: [],
			omittedFindings: 1,
		});
	for (const summary of [page[0], rows[0], checkup, read]) {
		expect(summary.status).not.toMatch(/critical|attention/);
		expect(summary.headline).toContain("1 note");
		expect(summary.headline).not.toMatch(/critical|warning/);
	}
	for (const value of [page, rows, checkup, read])
		for (const secret of [own.id, shared.id, "private proposal"])
			expect(JSON.stringify(value)).not.toContain(secret);
});

it("keeps findings cut from an older checkup out of its summary, though none that it lists is hidden", async () => {
	const { checkups, tools, call, db, schema } = await setup();
	const { id } = await checkups.runCheckup();
	const stored = () => db.select().from(schema.checkups).get();
	const { omittedAreShared, ...fresh } = JSON.parse(
		stored()?.reportJson ?? "",
	) as CheckupReport;
	expect(fresh.counts.warning).toBe(0);
	// As it was kept before: two findings beyond the limit, which may be anybody's proposals.
	const old: CheckupReport = {
		...fresh,
		status: "attention",
		headline: "2 warnings · as it was kept then",
		counts: { ...fresh.counts, warning: 2 },
		omittedFindings: 2,
	};
	db.update(schema.checkups)
		.set({
			status: old.status,
			headline: old.headline,
			reportJson: JSON.stringify(old),
		})
		.run();
	const before = stored();

	const { status, headline } = fresh;
	const summary = {
		id,
		status,
		headline,
		startedAt: before?.startedAt.toISOString(),
	};
	const read = async (action: string, input: object) =>
		(await tools.invokeAction(action, input, "mcp")).result;
	for (const omitted of [
		undefined,
		false,
		0,
		"",
		null,
		1,
		"true",
		"false",
		{},
		[],
	]) {
		const reportJson = JSON.stringify({
			...old,
			...(omitted === undefined ? {} : { omittedAreShared: omitted }),
		});
		db.update(schema.checkups).set({ reportJson }).run();
		for (const person of ["admin", "second", "member"]) {
			expect((await call(person)).body.review.checkups).toEqual([
				expect.objectContaining(summary),
			]);
			const { checkup } = (await call(person, `?checkup=${id}`)).body;
			expect(checkup).toEqual({
				...fresh,
				id,
				startedAt: before?.startedAt.toISOString(),
			});
		}
		expect(await read("checkups_list", {})).toEqual({
			checkups: [summary],
			nextCursor: null,
		});
		for (const input of [{ id }, {}]) {
			expect(await read("checkup_read", input)).toMatchObject({
				...summary,
				counts: fresh.counts,
				omittedFindings: 0,
			});
		}
		expect(stored()?.reportJson).toBe(reportJson);
	}
	// A checkup made today says that its cut findings are everybody's.
	expect(omittedAreShared).toBe(true);
});

it("skips a malformed stored report in every checkup reader", async () => {
	const { checkups, tools, call, db, schema } = await setup();
	const valid = await checkups.runCheckup();
	const malformed = {
		id: "malformed",
		startedAt: new Date(Date.now() + 60_000),
		status: "attention" as const,
		headline: "private malformed headline",
		reportJson: '{"findings":[',
	};
	db.insert(schema.checkups).values(malformed).run();
	const summaries = [expect.objectContaining({ id: valid.id })];

	expect(checkups.listCheckups()).toEqual({
		checkups: summaries,
		nextCursor: null,
	});
	expect((await call("member")).body.review.checkups).toEqual(summaries);
	expect(
		(await tools.invokeAction("checkups_list", {}, "hub-ai")).result,
	).toEqual({ checkups: summaries, nextCursor: null });
	expect(
		(await tools.invokeAction("checkup_read", {}, "hub-ai")).result,
	).toMatchObject({ id: valid.id });
	await expect(
		tools.invokeAction("checkup_read", { id: malformed.id }, "hub-ai"),
	).rejects.toMatchObject({ status: 404 });
	expect((await call("member", `?checkup=${malformed.id}`)).status).toBe(404);
});

it("skips syntactically valid stored values that are not checkup reports", async () => {
	const { checkups, tools, call, db, schema, save } = await setup();
	save(90);
	const valid = await checkups.runCheckup();
	const stored = db
		.select()
		.from(schema.checkups)
		.all()
		.find((row) => row.id === valid.id);
	const original = JSON.parse(stored?.reportJson ?? "") as CheckupReport;
	const privateHeadline = "private invalid report headline";
	const privateReport: CheckupReport = {
		...original,
		status: "critical",
		headline: privateHeadline,
	};
	const invalidReports: unknown[] = [
		null,
		[],
		{},
		1,
		"not a report",
		true,
		{ ...privateReport, findings: null },
		{ ...privateReport, findings: [null] },
		{ ...privateReport, counts: null },
		{ ...privateReport, coverage: null },
		{ ...privateReport, coverage: [null] },
		{ ...privateReport, omittedFindings: null },
		{
			...privateReport,
			omittedFindings: privateReport.omittedFindings + 1,
		},
		{
			...privateReport,
			counts: { critical: 0, warning: 0, info: 1 },
			findings: [
				{
					...privateReport.findings[0],
					fingerprint: "pending-approvals:approval:missing:waiting",
					title: "private hidden finding",
					detail: "private hidden detail",
				},
			],
			omittedFindings: 0,
		},
		{
			...privateReport,
			coverage: [{ ...privateReport.coverage[0], state: "invalid" }],
		},
		{
			...privateReport,
			coverage: [{ ...privateReport.coverage[0], area: "invalid" }],
		},
	];
	const invalidRows = invalidReports.map((report, index) => ({
		id: `invalid-${index}`,
		startedAt: new Date(Date.now() + 60_000 + index),
		status: "critical" as const,
		headline: privateHeadline,
		reportJson: JSON.stringify(report),
	}));
	db.insert(schema.checkups).values(invalidRows).run();
	const before = db.select().from(schema.checkups).all();
	const read = async (action: string, input: object = {}) =>
		(await tools.invokeAction(action, input, "hub-ai")).result;

	expect(checkups.listCheckups()).toEqual({
		checkups: [valid],
		nextCursor: null,
	});
	const httpList = await call("member");
	expect(httpList.status).toBe(200);
	expect(httpList.body.review.checkups).toEqual([valid]);
	const mcpList = await read("checkups_list");
	expect(mcpList).toEqual({ checkups: [valid], nextCursor: null });
	const defaultRead = await read("checkup_read");
	expect(defaultRead).toMatchObject({
		id: valid.id,
		status: valid.status,
		headline: valid.headline,
	});
	expect((await call("member", `?checkup=${valid.id}`)).status).toBe(200);
	for (const value of [httpList.body, mcpList, defaultRead]) {
		expect(JSON.stringify(value)).not.toContain(privateHeadline);
		expect(JSON.stringify(value)).not.toContain("private hidden detail");
	}

	for (const { id } of invalidRows) {
		const detail = await call("member", `?checkup=${id}`);
		expect(detail.status).toBe(404);
		expect(JSON.stringify(detail.body)).not.toContain(privateHeadline);
		await expect(
			tools.invokeAction("checkup_read", { id }, "hub-ai"),
		).rejects.toMatchObject({ status: 404 });
	}
	expect(db.select().from(schema.checkups).all()).toEqual(before);
});

it("sanitizes stored reports and rebuilds stale summaries when nothing is hidden", async () => {
	const { checkups, tools, call, db, schema } = await setup();
	const valid = await checkups.runCheckup();
	const stored = () =>
		db
			.select()
			.from(schema.checkups)
			.all()
			.find((row) => row.id === valid.id);
	const original = JSON.parse(stored()?.reportJson ?? "") as CheckupReport;
	const reportJson = JSON.stringify({
		...original,
		id: "stored-private-id",
		startedAt: "2000-01-01T00:00:00.000Z",
		status: "critical",
		headline: "private stale headline",
		privateStoredKey: "private stored value",
		counts: { ...original.counts, privateSeverity: 99 },
	});
	db.update(schema.checkups).set({ reportJson }).run();
	const before = stored();
	const summary = {
		id: valid.id,
		startedAt: valid.startedAt,
		status: original.status,
		headline: original.headline,
	};
	const expected = { ...original, ...summary };
	const read = async (action: string, input: object = {}) =>
		(await tools.invokeAction(action, input, "hub-ai")).result;

	expect(checkups.listCheckups(1)).toEqual({
		checkups: [summary],
		nextCursor: null,
	});
	expect(checkups.readCheckup(valid.id)).toEqual(expected);
	expect((await call("member")).body.review.checkups).toEqual([summary]);
	expect((await call("member", `?checkup=${valid.id}`)).body.checkup).toEqual(
		expected,
	);
	expect(await read("checkups_list", { limit: 1 })).toEqual({
		checkups: [summary],
		nextCursor: null,
	});
	expect(await read("checkup_read", { id: valid.id })).toEqual(expected);
	expect(await read("checkup_read")).toEqual(expected);
	expect(stored()).toEqual(before);
});

it("bounds every history page and continues past invalid rows to all older valid history", async () => {
	const { checkups, db, sqlite, schema } = await setup();
	const valid = await checkups.runCheckup();
	const reportJson = db.select().from(schema.checkups).get()?.reportJson;
	if (!reportJson) throw new Error("The valid report was not kept");
	const at = Date.now();
	const malformed = '{"findings":[';
	db.insert(schema.checkups)
		.values(
			Array.from({ length: 25 }, (_, index) => ({
				id: `invalid-${String(index).padStart(2, "0")}`,
				startedAt: new Date(at + 60_000),
				status: "attention" as const,
				headline: "private malformed headline",
				reportJson: malformed,
			})),
		)
		.run();
	const older = Array.from({ length: 10 }, (_, index) => ({
		id: `older-${index}`,
		startedAt: new Date(at - (Math.floor(index / 2) + 1) * 1000),
		status: valid.status,
		headline: valid.headline,
		reportJson,
	}));
	db.insert(schema.checkups).values(older).run();
	const expected = [
		valid.id,
		...older
			.sort(
				(a, b) =>
					b.startedAt.getTime() - a.startedAt.getTime() ||
					b.id.localeCompare(a.id),
			)
			.map(({ id }) => id),
	];
	expect(() => checkups.readCheckup()).toThrow("newest history page");
	const firstPage = checkups.listCheckups(3);
	expect(firstPage.nextCursor).toEqual(expect.any(String));
	let actualQuery: string | undefined;
	let actualParams: unknown[] = [];
	const prepare = sqlite.prepare.bind(sqlite);
	const preparing = vi.spyOn(sqlite, "prepare").mockImplementation(((
		query: string,
	) => {
		const statement = prepare(query);
		if (query.includes('from "checkups"') && query.includes("order by")) {
			const all = statement.all.bind(statement) as (
				...params: unknown[]
			) => unknown;
			statement.all = ((...params: unknown[]) => {
				actualQuery = query;
				actualParams = params;
				return all(...params);
			}) as typeof statement.all;
		}
		return statement;
	}) as typeof sqlite.prepare);
	onTestFinished(() => preparing.mockRestore());
	checkups.listCheckups(3, firstPage.nextCursor ?? undefined);
	preparing.mockRestore();
	if (!actualQuery)
		throw new Error("The actual history query was not captured");
	expect(actualQuery).toContain(
		'("checkups"."started_at", "checkups"."id") < (?, ?)',
	);
	expect(actualQuery).not.toContain('"checkups"."started_at" <=');
	const plan = sqlite
		.prepare(`EXPLAIN QUERY PLAN ${actualQuery}`)
		.all(...actualParams);
	expect(plan).toContainEqual(
		expect.objectContaining({
			detail: expect.stringMatching(
				/^SEARCH .*checkups_history_idx.*\(started_at,id\)<\(\?,\?\)/,
			),
		}),
	);

	const parse = vi.spyOn(JSON, "parse");
	onTestFinished(() => parse.mockRestore());
	const found: string[] = [];
	let cursor: string | undefined;
	for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
		parse.mockClear();
		const page = checkups.listCheckups(3, cursor);
		expect(
			parse.mock.calls.filter(
				([value]) => value === reportJson || value === malformed,
			),
		).toHaveLength(Math.min(3, 36 - pageNumber * 3));
		found.push(...page.checkups.map(({ id }) => id));
		cursor = page.nextCursor ?? undefined;
		if (!cursor) break;
	}
	expect(cursor).toBeUndefined();
	expect(found).toEqual(expected);
});

it("exposes bounded history continuation through HTTP and MCP", async () => {
	const { checkups, tools, call, db, schema } = await setup();
	const valid = await checkups.runCheckup();
	const reportJson = db.select().from(schema.checkups).get()?.reportJson;
	if (!reportJson) throw new Error("The valid report was not kept");
	const at = Date.now();
	db.insert(schema.checkups)
		.values(
			Array.from({ length: 20 }, (_, index) => ({
				id: `extra-${String(index).padStart(2, "0")}`,
				startedAt: new Date(at + index * 1000),
				status: valid.status,
				headline: valid.headline,
				reportJson,
			})),
		)
		.run();

	const firstHttp = await call("member");
	expect(firstHttp.body.review.checkups).toHaveLength(20);
	expect(firstHttp.body.review.checkupsCursor).toEqual(expect.any(String));
	const nextHttp = await call(
		"member",
		`?checkupCursor=${encodeURIComponent(firstHttp.body.review.checkupsCursor)}`,
	);
	expect(nextHttp.status).toBe(200);
	expect(nextHttp.body.checkups).toHaveLength(1);
	expect(nextHttp.body.nextCursor).toBeNull();
	expect(nextHttp.body.checkups[0].id).toBe(valid.id);
	expect((await call("member", "?checkupCursor=bad")).status).toBe(400);

	const read = async (input: object) =>
		(await tools.invokeAction("checkups_list", input, "hub-ai"))
			.result as CheckupHistory;
	const firstMcp = await read({ limit: 1 });
	expect(firstMcp.checkups).toHaveLength(1);
	expect(firstMcp.nextCursor).toEqual(expect.any(String));
	const secondMcp = await read({ limit: 1, cursor: firstMcp.nextCursor });
	expect(secondMcp.checkups).toHaveLength(1);
	expect(secondMcp.checkups[0].id).not.toBe(firstMcp.checkups[0].id);
	expect(secondMcp.nextCursor).not.toBe(firstMcp.nextCursor);
	await expect(read({ cursor: "bad" })).rejects.toMatchObject({ status: 400 });
});

it("skips corrupt stored timestamps and rejects invalid cursor timestamps without stranding valid history", async () => {
	const { checkups, sqlite } = await setup();
	const valid = await checkups.runCheckup();
	const reportJson = sqlite
		.prepare("SELECT report_json FROM checkups WHERE id = ?")
		.pluck()
		.get(valid.id) as string;
	const insert = sqlite.prepare(
		"INSERT INTO checkups (id,started_at,status,headline,report_json) VALUES (?,?,?,?,?)",
	);
	for (const [id, startedAt] of [
		["text-time", "not-a-time"],
		["negative-time", -1],
		["fractional-time", 1.5],
		["too-large-time", 8_640_000_000_000_001],
	] as const)
		insert.run(id, startedAt, valid.status, valid.headline, reportJson);

	expect(checkups.listCheckups()).toEqual({
		checkups: [valid],
		nextCursor: null,
	});
	expect(checkups.readCheckup()).toMatchObject({ id: valid.id });
	for (const id of [
		"text-time",
		"negative-time",
		"fractional-time",
		"too-large-time",
	])
		expect(() => checkups.readCheckup(id)).toThrow("Checkup not found");
	for (const startedAt of [-1, 1.5, 8_640_000_000_000_001]) {
		const cursor = Buffer.from(
			JSON.stringify({ startedAt, id: "cursor" }),
		).toString("base64url");
		expect(() => checkups.listCheckups(1, cursor)).toThrow(
			"Invalid checkup history cursor",
		);
	}
});

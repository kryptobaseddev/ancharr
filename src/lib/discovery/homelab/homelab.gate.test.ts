import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import type { DiscoveryTransport } from "#/lib/discovery/transport";
import type { DiscoveryResult, DiscoveryScope } from "#/lib/discovery/types";
import { capabilityMatrix } from "./capability-matrix";
import { VirtualClock } from "./clock";
import { unsupportedHandlers, unsupportedService } from "./fakes";
import { runGate, summarizeReport } from "./gate";
import { plantedSecret } from "./hostile";
import { SimNetwork, SimTransport } from "./network";
import {
	buildHomelab,
	buildPublishedPortsLab,
	buildSilentLab,
	catchAllVariants,
	hubOnProxyNetwork,
	onHostNetworking,
	ownerDeclinesDocker,
} from "./scenario";
import {
	approveScope,
	SimDiscoveryTransport,
	type T172Module,
	t172Engine,
} from "./t172";

// Release gate 1 for 0.4.0 (T177). It runs T172's engine with its default budget over the
// simulated homelab, on a virtual clock (timeouts cost no real time). When the engine is not
// on this branch the gate did not run, and a gate that did not run fails.

// The stored-run cases write to a throwaway database, never to data/.
vi.hoisted(() => {
	const { mkdtempSync } = process.getBuiltinModule("node:fs");
	const { tmpdir } = process.getBuiltinModule("node:os");
	const { join } = process.getBuiltinModule("node:path");
	process.env.DATABASE_URL = join(
		mkdtempSync(join(tmpdir(), "t177-gate-")),
		"gate.db",
	);
});

type Engine = {
	runDiscovery?: (options: { signal: AbortSignal }) => Promise<DiscoveryResult>;
};
type Store = Partial<T172Module> & {
	markInterruptedRuns?: () => number;
	getDiscoveryRun?: (id: string) => DiscoveryResult | null;
	probeStored?: (
		request: {
			runId: string;
			target: { candidateId: string };
			fingerprint: string;
		},
		options: { signal: AbortSignal; transport?: DiscoveryTransport },
	) => Promise<DiscoveryResult | null>;
};
const engines = import.meta.glob<Engine>("../engine.ts");
const stores = import.meta.glob<Store>("../store.server.ts");

async function loadEngine(): Promise<T172Module & Required<Store>> {
	const loadEngine = engines["../engine.ts"];
	const loadStore = stores["../store.server.ts"];
	if (!loadEngine || !loadStore)
		throw new Error(
			"NOT_RUN: src/lib/discovery/engine.ts or store.server.ts (T172) is not on this branch",
		);
	const store = await loadStore();
	if (
		!store.startDiscovery ||
		!store.resumeDiscovery ||
		!store.markInterruptedRuns ||
		!store.getDiscoveryRun ||
		!store.probeStored
	)
		throw new Error(
			"NOT_RUN: T172 lacks startDiscovery, resumeDiscovery, markInterruptedRuns, getDiscoveryRun or probeStored",
		);
	return store as T172Module & Required<Store>;
}

// Load test-auth and the database before any virtual clock runs (approveScope uses them).
beforeAll(() => approveScope([]));

/** One directory per test-file run, so the variants of one run sit together. */
const reportStamp = new Date().toISOString().replace(/[:.]/g, "-");

async function gate(
	name: string,
	lab: ReturnType<typeof buildHomelab>,
	budgetMs: number,
	/** Unnecessary inputs judged elsewhere (lead decision): written down, not failed here. */
	judgedElsewhere?: (input: string) => boolean,
): Promise<void> {
	const report = await runGate(t172Engine(await loadEngine()), lab, budgetMs);
	console.info(summarizeReport(report));
	console.info(`T177 gate report\n${JSON.stringify(report, null, 2)}`);
	// Every report is written, passing or not, so the exact numbers are always on disk:
	// T177_REPORT_DIR when set, else a fresh directory under the system temp dir.
	const { mkdirSync, writeFileSync } = process.getBuiltinModule("node:fs");
	const { tmpdir } = process.getBuiltinModule("node:os");
	const dir =
		process.env.T177_REPORT_DIR ?? `${tmpdir()}/t177-reports/${reportStamp}`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(`${dir}/${name}.json`, JSON.stringify(report, null, 2));
	console.info(`T177 gate report written to ${dir}/${name}.json`);
	const { unnecessary } = report.ownerInputs;
	// On the joined branch (T177_JOINED=1) Lidarr is required. The 172.18 question stays recorded
	// here: this gate drives T172's engine alone, and the answer topology gives from Docker's
	// reading is judged by the setup gate's published-ports case, which runs the whole flow.
	const joined = process.env.T177_JOINED === "1";
	if (joined) expect(report.identification.missed).not.toContain("lidarr");
	// Two Radarr instances (one behind the proxy, one on 8989 over Tailscale): neither may be
	// folded into the other or lost.
	expect(
		report.identification.missed.filter((id) => id.startsWith("radarr")),
	).toEqual([]);
	const recorded = judgedElsewhere ? unnecessary.filter(judgedElsewhere) : [];
	if (recorded.length > 0)
		console.info(`T177 recorded, not failed (${name}): ${recorded.join("; ")}`);
	expect(
		recorded.length > 0 && recorded.length === unnecessary.length
			? report.failures.filter((f) => !f.endsWith(" unnecessary owner inputs"))
			: report.failures,
	).toEqual([]);
}

// T178 is merged: every setting has an agent path or is reserved for the owner.
it("every setting has an agent path or is reserved for the owner (no missing rows)", () => {
	expect(
		capabilityMatrix
			.filter((row) => row.status.kind === "missing")
			.map((row) => `${row.area}: ${row.setting}`),
	).toEqual([]);
});

it(
	"T172 discovery passes the simulated homelab gate",
	() => gate("homelab", buildHomelab(), 25 * 60_000),
	30 * 60_000,
);

it(
	"T172 passes when the owner declines the Docker network",
	() =>
		gate("docker-declined", ownerDeclinesDocker(buildHomelab()), 25 * 60_000),
	30 * 60_000,
);

it(
	"T172 uses published host ports (the Docker-network question is judged on the joined branch)",
	() =>
		// T172 alone may raise the lead; topology answers it from Docker's reading or a published
		// port, so "no question reaches the owner" is judged on the joined branch (setup gate).
		gate("published-ports", buildPublishedPortsLab(), 25 * 60_000, (input) =>
			input.startsWith("scope 172.18.0.0/24"),
		),
	30 * 60_000,
);

it(
	"T172 passes when the hub shares a Docker network with the proxy",
	() =>
		gate(
			"hub-on-proxy-network",
			hubOnProxyNetwork(buildHomelab()),
			25 * 60_000,
		),
	30 * 60_000,
);

it(
	"T172 is not fooled by catch-all variants it has not seen",
	() =>
		gate("catch-all-variants", catchAllVariants(buildHomelab()), 25 * 60_000),
	30 * 60_000,
);

it(
	"T172 finishes a mostly silent /24 inside its budget",
	() => gate("silent", buildSilentLab(), 8 * 60_000),
	10 * 60_000,
);

it(
	"T172 still scans the LAN when the hub runs on host networking",
	() =>
		gate(
			"host-networking",
			onHostNetworking(buildSilentLab(), "10.40.0.250"),
			8 * 60_000,
		),
	10 * 60_000,
);

// The gateway product is a parameter of the pace case, not a full gate run of its own.
describe.each([
	"opnsense",
	"unifi",
] as const)("a %s gateway with intrusion prevention", (gateway) => {
	const lab = buildHomelab({ gateway });
	const network = new SimNetwork(lab);
	beforeAll(() => network.start());
	afterAll(() => network.stop());

	it("pauses for a pace choice before contacting anything past the gateway", async () => {
		const engine = await loadEngine();
		const events: { type: string; service?: string }[] = [];
		await approveScope(["10.20.0.0/24"]);
		const result = await engine.startDiscovery(
			{
				scope: {
					ranges: [
						{
							cidr: "10.20.0.0/24",
							kind: "lan",
							confirmedAt: new Date().toISOString(),
						},
					],
					excluded: [],
				},
				seeds: [],
				gateway: "10.20.0.1",
				signal: AbortSignal.timeout(120_000),
				transport: new SimDiscoveryTransport(
					new SimTransport(network),
					lab.seeds.systemResolver,
				),
				runId: `t177-pace-${gateway}-${crypto.randomUUID().slice(0, 8)}`,
				onEvent: (event) => events.push(event),
			},
			{ interfaces: {}, inContainer: false },
		);
		expect(result.run.status).toBe("paused");
		expect(events.filter((event) => event.type === "gateway-ips")).toEqual([
			expect.objectContaining({ service: gateway }),
		]);
		expect(
			network.ledger
				.filter((entry) => entry.op !== "dns" && entry.target !== "10.20.0.1")
				.map((entry) => `${entry.op} ${entry.target}:${entry.port}`),
		).toEqual([]);
	}, 150_000);
});

// Review case: a Sonarr stored at a plain-HTTP address, and later the same port serves
// something else. Plain HTTP has no key to compare, so the next look itself must notice.
describe("a device replaced over plain HTTP", () => {
	const lab = buildHomelab();
	// A fresh network per case: each case replaces the Sonarr.
	let network = new SimNetwork(lab);
	const sim = (): SimDiscoveryTransport =>
		new SimDiscoveryTransport(
			new SimTransport(network),
			lab.seeds.systemResolver,
		);
	beforeEach(async () => {
		network = new SimNetwork(lab);
		await network.start();
	});
	afterEach(() => network.stop());

	async function storedSonarr(): Promise<{
		engine: Awaited<ReturnType<typeof loadEngine>>;
		runId: string;
		candidateId: string;
	}> {
		const engine = await loadEngine();
		const runId = `t177-replaced-${crypto.randomUUID().slice(0, 8)}`;
		await approveScope(["10.20.0.25/32"]);
		const first = await engine.startDiscovery(
			{
				scope: {
					ranges: [
						{
							cidr: "10.20.0.25/32",
							kind: "lan",
							confirmedAt: new Date().toISOString(),
						},
					],
					excluded: [],
				},
				seeds: [],
				signal: AbortSignal.timeout(60_000),
				transport: sim(),
				runId,
			},
			{ interfaces: {}, inContainer: false },
		);
		const stored = first.candidates.find(
			(c) => c.ip === "10.20.0.25" && c.port === 7878,
		);
		expect(stored?.driver).toBe("sonarr");
		if (!stored) throw new Error("No stored Sonarr at 10.20.0.25:7878");
		return { engine, runId, candidateId: stored.id };
	}

	it("an nginx welcome page in its place: changed, no key asked, no driver", async () => {
		const { engine, runId, candidateId } = await storedSonarr();
		await network.replace(
			"10.20.0.25",
			unsupportedService({
				id: "nginx-replaced",
				port: 7878,
				product: "nginx",
				handler: unsupportedHandlers.nginx,
				source: "nginx default welcome page (review case)",
			}),
		);
		const next = await engine.probeStored(
			{ runId, target: { candidateId }, fingerprint: "sonarr" },
			{ signal: AbortSignal.timeout(60_000), transport: sim() },
		);
		const after = next?.candidates.find((c) => c.id === candidateId);
		console.info(`T177 replaced (nginx): ${JSON.stringify(after ?? next)}`);
		// The look answers and proves nothing of Sonarr: no driver (no connection can be
		// offered), no key asked, and the row no longer claims Sonarr except as history.
		expect(after).toMatchObject({ changed: true, needsCredential: false });
		expect(after?.driver ?? null).toBeNull();
		expect(after?.name).not.toBe("Sonarr");
	}, 120_000);

	it.each([
		502, 503, 504,
	])("a %i in its place: the identity stays, but no key until proven again", async (status) => {
		const { engine, runId, candidateId } = await storedSonarr();
		await network.replace("10.20.0.25", {
			id: `gateway-${status}`,
			port: 7878,
			truth: { kind: "hostile", attack: `upstream down (${status})` },
			source: "a proxy whose upstream is down (review case)",
			handler: () => ({
				status,
				headers: { "content-type": "text/html" },
				body: `<html><body><h1>${status}</h1></body></html>`,
			}),
		});
		const next = await engine.probeStored(
			{ runId, target: { candidateId }, fingerprint: "sonarr" },
			{ signal: AbortSignal.timeout(60_000), transport: sim() },
		);
		const after = next?.candidates.find((c) => c.id === candidateId);
		console.info(`T177 replaced (${status}): ${JSON.stringify(after ?? next)}`);
		// Unanswered, not replaced: the identity stays, no key until it is proven again.
		expect(after).toMatchObject({ driver: "sonarr", needsCredential: false });
		expect(after?.notSeenAt).toBeTruthy();
		expect(after?.changed ?? false).toBe(false);
		// The Sonarr is back and a later look proves it: the key card returns.
		const sonarr = lab.hosts
			.find((host) => host.ip === "10.20.0.25")
			?.services.find((service) => service.port === 7878);
		if (!sonarr) throw new Error("The lab has no Sonarr at 10.20.0.25:7878");
		await network.replace("10.20.0.25", sonarr);
		const proven = await engine.probeStored(
			{ runId, target: { candidateId }, fingerprint: "sonarr" },
			{ signal: AbortSignal.timeout(60_000), transport: sim() },
		);
		expect(proven?.candidates.find((c) => c.id === candidateId)).toMatchObject({
			driver: "sonarr",
			needsCredential: true,
		});
	}, 120_000);
});

describe("T172 entry points over the lab", () => {
	const lab = buildHomelab();
	const network = new SimNetwork(lab);
	const sim = (): SimDiscoveryTransport =>
		new SimDiscoveryTransport(
			new SimTransport(network),
			lab.seeds.systemResolver,
		);
	const scope = (cidr: string): DiscoveryScope => ({
		ranges: [{ cidr, kind: "lan", confirmedAt: new Date().toISOString() }],
		excluded: [],
	});
	beforeAll(() => network.start());
	afterAll(() => network.stop());

	it("a follow-up probe with the wrong fingerprint does not relabel a service", async () => {
		const engine = await loadEngine();
		const runId = "t177-probe";
		await approveScope(["10.20.0.25/32"]);
		const first = await engine.startDiscovery(
			{
				scope: scope("10.20.0.25/32"),
				seeds: [],
				signal: AbortSignal.timeout(60_000),
				transport: sim(),
				runId,
			},
			{ interfaces: {}, inContainer: false },
		);
		const target = first.candidates.find(
			(candidate) => candidate.ip === "10.20.0.25" && candidate.port === 7878,
		);
		if (!target) throw new Error("No stored candidate at 10.20.0.25:7878");
		const probe = (fingerprint: string) =>
			engine.probeStored(
				{ runId, target: { candidateId: target.id }, fingerprint },
				{ signal: AbortSignal.timeout(60_000), transport: sim() },
			);
		const wrong = await probe("radarr");
		expect(
			(wrong?.candidates ?? []).filter(
				(candidate) => candidate.driver === "radarr",
			),
		).toEqual([]);
		const right = await probe("sonarr");
		expect(
			(right?.candidates ?? []).map((candidate) => candidate.driver),
		).toContain("sonarr");
	}, 120_000);

	it(
		"resumes an interrupted run without repeating finished hosts and stores no secret",
		async () => {
			const store = await loadEngine();
			const { sqlite } = await import("#/db");
			const logs: string[] = [];
			let stopClock = (): void => undefined;
			const spies = (["log", "info", "warn", "error", "debug"] as const).map(
				(method) =>
					vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
						logs.push(args.map(String).join(" "));
					}),
			);
			try {
				// The first process dies after some hosts: every later call never returns, and its
				// timers (the heartbeat among them) stop with it. Aborting would not be a crash: the
				// engine then saves the run as cancelled, which a dead process never writes.
				const clock = new VirtualClock();
				clock.install();
				stopClock = () => clock.uninstall();
				let crashed = false;
				let crash: () => void = () => undefined;
				const crashedAt = new Promise<void>((resolve) => {
					crash = resolve;
				});
				const live = sim();
				const never = (): Promise<never> => new Promise<never>(() => undefined);
				const dying: DiscoveryTransport = {
					connect: (...args) => (crashed ? never() : live.connect(...args)),
					http: (probe) => (crashed ? never() : live.http(probe)),
					reverseDns: (...args) =>
						crashed ? never() : live.reverseDns(...args),
					resolve: (...args) => (crashed ? never() : live.resolve(...args)),
					ask: (question) => (crashed ? never() : live.ask(question)),
				};
				const finished: string[] = [];
				const runId = "t177-resume";
				await approveScope(["10.20.0.0/26"]);
				// The dying process's intervals, so the crash can stop them all.
				const intervals: ReturnType<typeof setInterval>[] = [];
				const setIntervalBefore = globalThis.setInterval;
				globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
					const id = setIntervalBefore(...args);
					intervals.push(id);
					return id;
				}) as typeof setInterval;
				try {
					void store.startDiscovery(
						{
							scope: scope("10.20.0.0/26"),
							seeds: [],
							signal: new AbortController().signal,
							transport: dying,
							runId,
							budget: { maxDurationMs: 60 * 60_000 },
							onEvent: (event) => {
								if (event.type !== "host" || crashed) return;
								finished.push(event.ip);
								if (finished.length >= 20) {
									crashed = true;
									crash();
								}
							},
						},
						{ interfaces: {}, inContainer: false },
					);
				} finally {
					globalThis.setInterval = setIntervalBefore;
				}
				expect(intervals.length).toBeGreaterThanOrEqual(1);
				await crashedAt;
				// Hung but alive, for longer than a minute: its heartbeat keeps it out of recovery.
				await new Promise((resolve) => setTimeout(resolve, 61_000));
				store.markInterruptedRuns();
				expect(["pending", "running"]).toContain(
					store.getDiscoveryRun(runId)?.run.status,
				);
				// Now the process dies: its timers stop, and a minute later the run is abandoned.
				for (const id of intervals) clearInterval(id);
				await new Promise((resolve) => setTimeout(resolve, 61_000));
				expect(store.markInterruptedRuns()).toBeGreaterThanOrEqual(1);
				expect(store.getDiscoveryRun(runId)?.run.status).toBe("interrupted");
				const before = network.ledger.length;
				const resumed = await store.resumeDiscovery(runId, {
					signal: AbortSignal.timeout(5 * 60_000),
					transport: sim(),
					network: { interfaces: {}, inContainer: false },
				});
				expect(resumed?.run.status).toBe("completed");
				const repeated = network.ledger
					.slice(before)
					// A lookup on a resolver that is also a swept host repeats a finished host only
					// when it asks about one (its PTR name or its address).
					.filter((entry) =>
						entry.op === "dns"
							? finished.some((ip) => {
									const [, name = ""] = entry.detail.split(" ");
									return (
										name === ip ||
										name === `${ip.split(".").reverse().join(".")}.in-addr.arpa`
									);
								})
							: finished.includes(entry.target),
					)
					.map((entry) => `${entry.op} ${entry.target}:${entry.port}`);
				expect(repeated).toEqual([]);
				const stored = store.getDiscoveryRun(runId);
				expect(
					stored?.candidates.some(
						(candidate) =>
							candidate.ip === "10.20.0.25" && candidate.driver === "sonarr",
					),
				).toBe(true);
				// Sonarr's "/" carries its key; no stored row, event or log may hold any lab secret.
				const tables = sqlite
					.prepare(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'discovery%'",
					)
					.all() as { name: string }[];
				const rows = tables
					.map(({ name }) =>
						JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all()),
					)
					.join("\n");
				const leaked = [...network.secretValues(), plantedSecret].filter(
					(secret) =>
						rows.includes(secret) ||
						logs.some((line) => line.includes(secret)) ||
						JSON.stringify(resumed).includes(secret),
				);
				expect(leaked.map((secret) => secret.slice(0, 4))).toEqual([]);
			} finally {
				stopClock();
				for (const spy of spies) spy.mockRestore();
			}
		},
		10 * 60_000,
	);
});

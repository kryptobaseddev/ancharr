import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { seedApprovedRanges, stubAuth, testProof } from "#/lib/test-auth";
import type { HostNetwork } from "./host.server";
import {
	bazarrRoutes,
	jsonReply,
	page,
	routes,
	type SimHost,
	servarrRoutes,
	simulatedLab,
} from "./simulated-lab";
import { speak } from "./simulated-speaker";
import type { DiscoveryTransport } from "./transport";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Load the store on a database in dir; loading again on the same dir is a restart. */
async function open(dir: string) {
	vi.resetModules();
	stubAuth();
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	const { sqlite } = await import("#/db");
	seedApprovedRanges(sqlite, ["192.168.0.0/16", "172.16.0.0/12"]);
	return { sqlite, ...(await import("./store.server")) };
}

async function store() {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-discovery-"));
	const loaded = await open(dir);
	onTestFinished(() => {
		loaded.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return loaded;
}

it("stores a run with its observations, candidates and leads, and reads it back", async () => {
	const { startDiscovery, getDiscoveryRun, listDiscoveryRuns } = await store();
	const transport = simulatedLab({
		"192.168.1.19": {
			ports: {
				6767: bazarrRoutes({ "/": page("Bazarr\u0007", "bazarr subtitles") }),
			},
		},
		"192.168.1.20": {
			ports: {
				80: routes({ "/": page("", "", 302, { location: "http://8.8.8.8/" }) }),
			},
		},
	});
	const result = await startDiscovery({
		scope: {
			ranges: [
				{
					cidr: "192.168.1.0/24",
					kind: "lan",
					confirmedAt: "2026-12-24T08:00:00Z",
				},
			],
			excluded: [],
		},
		seeds: [],
		signal: new AbortController().signal,
		transport,
		budget: { concurrency: 8, perHostDelayMs: 0, timeoutMs: 50 },
		ports: [80, 6767],
	});
	const stored = getDiscoveryRun(result.run.id);
	expect(stored?.run).toMatchObject({ id: result.run.id, status: "completed" });
	expect(stored?.observations).toHaveLength(result.observations.length);
	expect(stored?.observations.every((o) => o.value.untrusted)).toBe(true);
	expect(stored?.candidates.find((c) => c.port === 6767)).toMatchObject({
		driver: "bazarr",
		name: "Bazarr",
		needsCredential: true,
	});
	expect(stored?.leads).toContainEqual({
		host: { untrusted: true, text: "8.8.8.8", truncated: false },
		port: 80,
		reason: "HTTP redirect",
		inScope: false,
		addresses: ["8.8.8.8"],
	});
	expect(JSON.stringify(stored)).not.toContain("\u0007");
	expect(listDiscoveryRuns().map((r) => r.id)).toEqual([result.run.id]);
	expect(getDiscoveryRun("missing")).toBeNull();
});

it("marks a run that was going at restart as interrupted", async () => {
	const { sqlite, markInterruptedRuns, getDiscoveryRun } = await store();
	sqlite
		.prepare(
			"INSERT INTO discovery_runs (id, scope_json, budget_json, status) VALUES ('r1', '{\"ranges\":[]}', '{}', 'running')",
		)
		.run();
	expect(markInterruptedRuns()).toBe(1);
	expect(getDiscoveryRun("r1")?.run).toMatchObject({
		status: "interrupted",
		error: expect.stringMatching(/restart/),
	});
	expect(markInterruptedRuns()).toBe(0);
});

it("probes a stored candidate with a fingerprint id and adds to the same run", async () => {
	const { startDiscovery, probeStored, getDiscoveryRun } = await store();
	const transport = simulatedLab({
		"192.168.1.19": {
			ports: {
				6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }),
			},
		},
	});
	const scope = {
		ranges: [
			{
				cidr: "192.168.1.0/28",
				kind: "lan" as const,
				confirmedAt: "2026-12-24T08:00:00Z",
			},
		],
		excluded: [],
	};
	const first = await startDiscovery({
		scope,
		seeds: [],
		signal: new AbortController().signal,
		transport: simulatedLab({}),
		budget: { concurrency: 4, perHostDelayMs: 0, timeoutMs: 10 },
	});
	expect(first.candidates).toEqual([]);
	const before = getDiscoveryRun(first.run.id);
	await startDiscovery({
		scope: {
			...scope,
			ranges: [{ ...scope.ranges[0], cidr: "192.168.1.16/28" }],
		},
		seeds: [],
		signal: new AbortController().signal,
		transport,
		budget: { concurrency: 4, perHostDelayMs: 0, timeoutMs: 10 },
		ports: [6767],
		runId: "r2",
	});
	const stored = getDiscoveryRun("r2");
	const candidate = stored?.candidates[0];
	expect(candidate?.service).toBe("bazarr");
	const probed = await probeStored(
		{
			runId: "r2",
			target: { candidateId: candidate?.id ?? "" },
			fingerprint: "bazarr",
		},
		{ signal: new AbortController().signal, transport },
	);
	expect(probed?.candidates[0]).toMatchObject({
		service: "bazarr",
		id: candidate?.id,
	});
	expect(getDiscoveryRun("r2")?.run.status).toBe("completed");
	expect(
		await probeStored(
			{
				runId: "r2",
				target: { candidateId: "missing" },
				fingerprint: "bazarr",
			},
			{ signal: new AbortController().signal, transport },
		),
	).toBeNull();
	expect(before?.run.status).toBe("completed");
});

it("resumes an interrupted run after a restart without repeating finished hosts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-discovery-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const hosts = {
		"192.168.1.19": {
			ports: {
				6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }),
			},
		},
		"192.168.1.200": {
			ports: {
				7878: servarrRoutes("v3", {
					"/": page("Radarr", "<script>window.Radarr = {};</script>"),
				}),
			},
		},
	};
	const scope = {
		ranges: [
			{
				cidr: "192.168.1.0/24",
				kind: "lan" as const,
				confirmedAt: "2026-12-24T08:00:00Z",
			},
		],
		excluded: [],
	};
	const budget = { concurrency: 4, perHostDelayMs: 0, timeoutMs: 10 };

	const first = await open(dir);
	const stop = new AbortController();
	const finishedFirst: string[] = [];
	await first.startDiscovery({
		scope,
		seeds: [],
		signal: stop.signal,
		transport: simulatedLab(hosts),
		budget,
		ports: [6767, 7878],
		runId: "run-1",
		onEvent: (event) => {
			if (event.type !== "host") return;
			finishedFirst.push(event.ip);
			if (finishedFirst.length === 100) stop.abort();
		},
	});
	// The process dies mid-run: the row is left running, as a crash would leave it.
	first.sqlite
		.prepare(
			"UPDATE discovery_runs SET status = 'running', heartbeat_at = '2026-01-01T00:00:00.000Z' WHERE id = 'run-1'",
		)
		.run();
	first.sqlite.close();

	const second = await open(dir);
	onTestFinished(() => {
		second.sqlite.close();
	});
	expect(second.markInterruptedRuns()).toBe(1);
	expect(second.getDiscoveryRun("run-1")?.run.status).toBe("interrupted");
	const transport = simulatedLab(hosts);
	const resumed = await second.resumeDiscovery("run-1", {
		signal: new AbortController().signal,
		transport,
	});
	expect(resumed?.run.status).toBe("completed");
	expect(finishedFirst.filter((ip) => transport.contacted.has(ip))).toEqual([]);
	const hostsStored = second.sqlite
		.prepare("SELECT COUNT(*) AS n FROM discovery_hosts WHERE run_id = 'run-1'")
		.get() as { n: number };
	expect(hostsStored.n).toBe(254);
	const stored = second.getDiscoveryRun("run-1");
	expect(stored?.run.status).toBe("completed");
	expect(stored?.candidates.map((c) => c.service).sort()).toEqual([
		"bazarr",
		"radarr",
	]);
	expect(
		await second.resumeDiscovery("run-1", {
			signal: new AbortController().signal,
		}),
	).toBeNull();
});

const lan24 = {
	ranges: [
		{
			cidr: "192.168.1.0/24",
			kind: "lan" as const,
			confirmedAt: "2026-12-24T08:00:00Z",
		},
	],
	excluded: [],
};
const quick = { concurrency: 8, perHostDelayMs: 0, timeoutMs: 10 };
const iface = (address: string, netmask: string) => ({
	address,
	netmask,
	family: "IPv4" as const,
	mac: "02:42:ac:12:00:05",
	internal: false,
	cidr: null,
});

it("never lets a narrower follow-up probe downgrade a stored candidate, and returns its stored id", async () => {
	const { startDiscovery, probeStored, getDiscoveryRun } = await store();
	const transport = simulatedLab({
		"192.168.1.14": {
			ports: {
				2375: routes({
					"/version": {
						status: 200,
						headers: {
							"content-type": "application/json",
							"api-version": "1.45",
						},
						body: '{"ApiVersion":"1.45","Version":"27.1.1"}',
						truncated: false,
					},
				}),
			},
		},
	});
	const run = await startDiscovery({
		scope: lan24,
		seeds: [],
		signal: new AbortController().signal,
		transport,
		budget: quick,
		ports: [2375],
	});
	// Docker is proven on /version; a probe with another id fetches only "/" and sees less.
	const docker = run.candidates[0];
	expect(docker?.service).toBe("docker");
	const probed = await probeStored(
		{
			runId: run.run.id,
			target: { candidateId: docker?.id ?? "" },
			fingerprint: "sonarr",
		},
		{ signal: new AbortController().signal, transport },
	);
	expect(probed?.candidates[0]).toMatchObject({
		id: docker?.id,
		service: "docker",
	});
	expect(getDiscoveryRun(run.run.id)?.candidates).toMatchObject([
		{ id: docker?.id, service: "docker", driver: "docker" },
	]);
});

it("excludes a container bridge but never the LAN the owner confirmed", async () => {
	const { startDiscovery, getDiscoveryRun } = await store();
	const { planExclusions } = await import("./host.server");
	const bridge: HostNetwork = {
		interfaces: { eth0: [iface("172.18.0.5", "255.255.0.0")] },
		inContainer: true,
	};
	const hostNet: HostNetwork = {
		interfaces: { br0: [iface("192.168.1.5", "255.255.255.0")] },
		inContainer: true,
	};
	expect(planExclusions(lan24, bridge)).toEqual({
		excluded: ["172.18.0.0/16"],
		overlaps: [],
		hubAddresses: [],
	});
	expect(planExclusions(lan24, hostNet)).toEqual({
		excluded: [],
		overlaps: ["192.168.1.0/24"],
		hubAddresses: ["192.168.1.5"],
	});
	for (const network of [bridge, hostNet]) {
		const transport = simulatedLab({});
		const result = await startDiscovery(
			{
				scope: lan24,
				seeds: [],
				signal: new AbortController().signal,
				transport,
				budget: quick,
				ports: [80],
			},
			network,
		);
		// The whole confirmed LAN stays in scope in both cases.
		expect(result.coverage.total).toBe(254);
		expect(transport.contacted.size).toBe(254);
		expect(getDiscoveryRun(result.run.id)?.run.scope.excluded).toEqual(
			network === bridge ? ["172.18.0.0/16"] : [],
		);
	}
});

it("stops and marks the run failed when a write fails", async () => {
	const { sqlite, startDiscovery } = await store();
	sqlite.exec("DROP TABLE discovery_observations");
	const result = await startDiscovery({
		scope: lan24,
		seeds: [],
		signal: new AbortController().signal,
		transport: simulatedLab({
			"192.168.1.19": {
				ports: {
					6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }),
				},
			},
		}),
		budget: quick,
		ports: [6767],
	});
	expect(result.run).toMatchObject({
		status: "failed",
		error: expect.stringMatching(/saved/),
	});
	expect(
		sqlite
			.prepare("SELECT status FROM discovery_runs WHERE id = ?")
			.get(result.run.id),
	).toEqual({ status: "failed" });
});

it("resumes a run paused on a firewall gateway once the owner picks the slow pace", async () => {
	const { startDiscovery, resumeDiscovery, getDiscoveryRun } = await store();
	const hosts = {
		"192.168.1.1": {
			ports: { 8443: routes({ "/": page("UniFi Network") }) },
		},
		"192.168.1.19": {
			ports: {
				6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }),
			},
		},
	};
	const paused = await startDiscovery({
		scope: lan24,
		seeds: [],
		gateway: "192.168.1.1",
		signal: new AbortController().signal,
		transport: simulatedLab(hosts),
		budget: quick,
		ports: [6767, 8443],
	});
	expect(paused.run.status).toBe("paused");
	const transport = simulatedLab(hosts);
	const resumed = await resumeDiscovery(paused.run.id, {
		signal: new AbortController().signal,
		transport,
		budget: { pace: "slow", concurrency: 8, perHostDelayMs: 0, timeoutMs: 10 },
		paceConfirmed: true,
	});
	expect(resumed?.run).toMatchObject({
		status: "completed",
		budget: { pace: "slow" },
	});
	expect(transport.contacted.has("192.168.1.1")).toBe(false);
	const stored = getDiscoveryRun(paused.run.id);
	expect(stored?.coverage.answered).toEqual(
		expect.arrayContaining(["192.168.1.1", "192.168.1.19"]),
	);
	expect(
		(stored?.coverage.answered.length ?? 0) +
			(stored?.coverage.unanswered.length ?? 0),
	).toBe(254);
});

/** The lab with a TLS key the test can change, and a switch that silences every reply. */
function changeable(lab: DiscoveryTransport) {
	const state = { key: "aa".repeat(32), silent: false };
	const transport: DiscoveryTransport = {
		...lab,
		http: async (probe) => {
			if (state.silent) throw new Error("timeout");
			const reply = await lab.http(probe);
			return reply.tls
				? { ...reply, tls: { ...reply.tls, publicKeySha256: state.key } }
				: reply;
		},
	};
	return { state, transport };
}

const sonarrPage = page(
	"Sonarr",
	"<script>window.Sonarr = { urlBase: '' };</script>",
);

async function storedAt(
	handler: ReturnType<typeof routes>,
	fingerprint: "sonarr" | "bazarr",
) {
	const loaded = await store();
	const { state, transport } = changeable(
		simulatedLab({
			"192.168.1.30": {
				ports: { 443: handler },
				tls: { 443: ["app.home.lan"] },
			},
		}),
	);
	const run = await loaded.startDiscovery({
		scope: lan24,
		seeds: [],
		signal: new AbortController().signal,
		transport,
		budget: quick,
		ports: [443],
	});
	const first = run.candidates.find((c) => c.port === 443);
	expect(first).toMatchObject({
		service: fingerprint,
		tlsKeySha256: state.key,
	});
	const probe = () =>
		loaded.probeStored(
			{
				runId: run.run.id,
				target: { candidateId: first?.id ?? "" },
				fingerprint,
			},
			{ signal: new AbortController().signal, transport },
		);
	return { ...loaded, state, first, probe, runId: run.run.id };
}

it("keeps a service proven again under a new key, marked changed with the old key", async () => {
	const { state, first, probe, getDiscoveryRun, runId } = await storedAt(
		servarrRoutes("v3", { "/": sonarrPage }),
		"sonarr",
	);
	const old = state.key;
	state.key = "bb".repeat(32);
	await probe();
	const expected = {
		id: first?.id,
		service: "sonarr",
		changed: true,
		previousTlsKeySha256: old,
		tlsKeySha256: state.key,
	};
	expect(getDiscoveryRun(runId)?.candidates[0]).toMatchObject(expected);
	// A device that shows the marker again under the new key is still not the old device.
	await probe();
	expect(getDiscoveryRun(runId)?.candidates[0]).toMatchObject(expected);
});

it("replaces an identification that a new key's look proves only by title and words", async () => {
	const bazarr = bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") });
	const titleOnly = routes({ "/": page("Bazarr", "bazarr subtitles") });
	let full = true;
	const { state, probe, getDiscoveryRun, runId } = await storedAt(
		(probe) => (full ? bazarr(probe) : titleOnly(probe)),
		"bazarr",
	);
	state.key = "cc".repeat(32);
	full = false;
	await probe();
	expect(getDiscoveryRun(runId)?.candidates[0]).toMatchObject({
		service: null,
		driver: null,
		needsCredential: false,
		possible: ["bazarr"],
		changed: true,
		tlsKeySha256: state.key,
	});
});

it("marks a proxy error under a new TLS key as changed, and asks for the key once proven again", async () => {
	let down = false;
	const sonarr = servarrRoutes("v3", { "/": sonarrPage });
	const { state, probe, getDiscoveryRun, runId } = await storedAt(
		(p) =>
			down ? { ...page("503 Service Unavailable"), status: 503 } : sonarr(p),
		"sonarr",
	);
	const old = state.key;
	state.key = "dd".repeat(32);
	down = true;
	await probe();
	const row = getDiscoveryRun(runId)?.candidates[0];
	expect(row).toMatchObject({
		service: "sonarr",
		needsCredential: false,
		changed: true,
		previousTlsKeySha256: old,
		tlsKeySha256: state.key,
	});
	expect(row?.notSeenAt).toEqual(expect.any(String));
	down = false;
	await probe();
	expect(getDiscoveryRun(runId)?.candidates[0]).toMatchObject({
		service: "sonarr",
		needsCredential: true,
		changed: true,
	});
});

it("keeps a row that a look gets no answer from, as not seen and asking for nothing", async () => {
	const { state, probe, getDiscoveryRun, runId } = await storedAt(
		servarrRoutes("v3", { "/": sonarrPage }),
		"sonarr",
	);
	state.silent = true;
	await probe();
	const row = getDiscoveryRun(runId)?.candidates[0];
	expect(row).toMatchObject({ service: "sonarr", needsCredential: false });
	expect(row?.notSeenAt).toEqual(expect.any(String));
});

it("follows a stored name's probe mode, refuses a blocked one, and fails the run on a lost write", async () => {
	const { sqlite, startDiscovery, probeStored } = await store();
	const requested: string[] = [];
	const transport = simulatedLab(
		{
			"192.168.1.5": {
				ports: {
					80: (probe) => {
						requested.push(`${probe.hostHeader ?? ""} ${probe.path}`);
						return probe.path === "/api/system/ping"
							? jsonReply({ status: "OK" })
							: page("Default Site");
					},
				},
			},
		},
		{ "app.home.lan": ["192.168.1.5"] },
	);
	const run = await startDiscovery({
		scope: lan24,
		seeds: [
			// No route is known for this name: only "/" may be asked for under it.
			{ host: "app.home.lan", port: 80, source: "connection" },
		],
		signal: new AbortController().signal,
		transport,
		budget: quick,
		ports: [],
	});
	const named = run.candidates.find((c) => c.hostHeader === "app.home.lan");
	expect(named?.lead?.probe).toBe("root-only");
	requested.length = 0;
	const probe = () =>
		probeStored(
			{
				runId: run.run.id,
				target: { candidateId: named?.id ?? "" },
				fingerprint: "bazarr",
			},
			{ signal: new AbortController().signal, transport },
		);
	await probe();
	expect(requested).toEqual(["app.home.lan /"]);
	sqlite
		.prepare("UPDATE discovery_candidates SET lead_json = ? WHERE id = ?")
		.run(JSON.stringify({ ...named?.lead, probe: "blocked" }), named?.id);
	await expect(probe()).rejects.toThrow(/outside/);
	sqlite
		.prepare("UPDATE discovery_candidates SET lead_json = NULL WHERE id = ?")
		.run(named?.id);
	sqlite.exec("DROP TABLE discovery_observations");
	const failed = await probe();
	expect(failed?.run.status).toBe("failed");
	expect(
		sqlite
			.prepare("SELECT status FROM discovery_runs WHERE id = ?")
			.get(run.run.id),
	).toEqual({ status: "failed" });
});

it("proves a name behind an unknown upstream only after the owner confirms its service", async () => {
	const { sqlite, startDiscovery, probeStored } = await store();
	const requested: string[] = [];
	const lidarr = servarrRoutes("v1", {
		"/login": page(
			"Login - Lidarr",
			'<form method="POST" action="/login"></form>',
		),
	});
	const transport = simulatedLab(
		{
			"192.168.1.6": {
				ports: {
					80: (probe) => {
						requested.push(`${probe.hostHeader ?? ""} ${probe.path}`);
						const reply = lidarr(probe);
						// Forms login: every other page goes to /login, "/" included.
						const answer =
							reply && reply.status !== 404 && probe.path !== "/"
								? reply
								: page("", "", 302, { location: "/login" });
						return {
							...answer,
							headers: { ...answer.headers, server: "Caddy" },
						};
					},
				},
			},
		},
		{ "lidarr.lan": ["192.168.1.6"] },
	);
	const run = await startDiscovery({
		scope: lan24,
		seeds: [{ host: "lidarr.lan", port: 80, source: "connection" }],
		signal: new AbortController().signal,
		transport,
		budget: quick,
		ports: [],
	});
	const named = run.candidates.find((c) => c.hostHeader === "lidarr.lan");
	expect(named?.lead?.probe).toBe("root-only");
	// Only a hint from the name: no service, no driver, no key.
	expect(named).toMatchObject({
		service: null,
		driver: null,
		needsCredential: false,
		confidence: 0,
		possible: ["lidarr"],
	});
	expect(requested.filter((r) => !r.startsWith(" "))).toEqual(["lidarr.lan /"]);
	const look = (ownerConfirmed?: true) =>
		probeStored(
			{
				runId: run.run.id,
				target: { candidateId: named?.id ?? "" },
				fingerprint: "lidarr",
			},
			{
				signal: new AbortController().signal,
				transport,
				...(ownerConfirmed && { ownerConfirmed }),
			},
		);
	requested.length = 0;
	await look();
	expect(requested).toEqual(["lidarr.lan /"]);
	requested.length = 0;
	const confirmed = await look(true);
	const proven = confirmed?.candidates.find(
		(c) => c.hostHeader === "lidarr.lan",
	);
	expect(proven).toMatchObject({ service: "lidarr", driver: "lidarr" });
	expect(proven?.possible).toBeUndefined();
	// Lidarr's own paths and the impossible one, nothing of any other product.
	const paths = requested.map((r) => r.split(" ")[1]);
	expect(paths).toEqual(
		expect.arrayContaining(["/", "/ping", "/api/v1/system/status", "/login"]),
	);
	expect(
		paths.filter(
			(p) =>
				!["/", "/ping", "/api/v1/system/status", "/login"].includes(p) &&
				!/^\/[0-9a-f-]{36}$/.test(p),
		),
	).toEqual([]);
	sqlite
		.prepare("UPDATE discovery_candidates SET lead_json = ? WHERE id = ?")
		.run(JSON.stringify({ ...named?.lead, probe: "blocked" }), named?.id);
	requested.length = 0;
	await expect(look(true)).rejects.toThrow(/outside/);
	expect(requested).toEqual([]);
});

it("drops a plain-HTTP identity that a look answers without proving, but not on a proxy error", async () => {
	const loaded = await store();
	const sonarr = servarrRoutes("v3", { "/": sonarrPage });
	const nginx = routes({ "/": page("Welcome to nginx!", "<h1>nginx</h1>") });
	const gateway = (): ReturnType<typeof page> => ({
		...page("502 Bad Gateway", "<center>nginx</center>"),
		status: 502,
	});
	let serve: (
		probe: Parameters<typeof sonarr>[0],
	) => ReturnType<typeof sonarr> = sonarr;
	const transport = simulatedLab({
		"192.168.1.31": { ports: { 8989: (probe) => serve(probe) } },
	});
	const run = await loaded.startDiscovery({
		scope: lan24,
		seeds: [],
		signal: new AbortController().signal,
		transport,
		budget: quick,
		ports: [8989],
	});
	const first = run.candidates.find((c) => c.port === 8989);
	expect(first).toMatchObject({ service: "sonarr", needsCredential: true });
	const probe = async () => {
		await loaded.probeStored(
			{
				runId: run.run.id,
				target: { candidateId: first?.id ?? "" },
				fingerprint: "sonarr",
			},
			{ signal: new AbortController().signal, transport },
		);
		return loaded.getDiscoveryRun(run.run.id)?.candidates[0];
	};
	// Something behind a proxy is down: no answer about the device, the identity is kept.
	serve = gateway;
	const down = await probe();
	expect(down).toMatchObject({ service: "sonarr", needsCredential: false });
	expect(down?.notSeenAt).toEqual(expect.any(String));
	// Seen again and proven: the new look decides whether a key is needed.
	serve = sonarr;
	const back = await probe();
	expect(back).toMatchObject({ service: "sonarr", needsCredential: true });
	expect(back?.notSeenAt ?? null).toBeNull();
	// Another device answers on the port: the old identity is not kept.
	serve = nginx;
	const replaced = await probe();
	expect(replaced).toMatchObject({
		service: null,
		driver: null,
		needsCredential: false,
		changed: true,
	});
});

it("leaves a run another loaded copy drives alone until its heartbeat is a minute old", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const dir = mkdtempSync(join(tmpdir(), "ancharr-discovery-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const driver = await open(dir);
	let release = (): void => undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const lab = simulatedLab({});
	const running = driver.startDiscovery({
		scope: lan24,
		seeds: [],
		signal: new AbortController().signal,
		transport: {
			...lab,
			connect: async () => {
				await gate;
				return "timeout" as const;
			},
		},
		budget: quick,
		ports: [80],
		runId: "driven",
	});
	const other = await open(dir);
	onTestFinished(() => {
		other.sqlite.close();
	});
	vi.advanceTimersByTime(55_000);
	expect(other.markInterruptedRuns()).toBe(0);
	// The driving copy dies: its heartbeats stop reaching the database.
	driver.sqlite.close();
	vi.advanceTimersByTime(30_000);
	expect(other.markInterruptedRuns()).toBe(0);
	vi.advanceTimersByTime(31_000);
	expect(other.markInterruptedRuns()).toBe(1);
	release();
	await running.catch(() => undefined);
});

it("stops a stalled driver once another copy interrupted and resumed its run", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const dir = mkdtempSync(join(tmpdir(), "ancharr-discovery-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const hosts = {
		"192.168.1.19": {
			ports: {
				6767: bazarrRoutes({ "/": page("Bazarr", "bazarr subtitles") }),
			},
		},
	};
	const stalledCopy = await open(dir);
	let release = (): void => undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const lab = simulatedLab(hosts);
	const stalled = stalledCopy.startDiscovery({
		scope: lan24,
		seeds: [],
		signal: new AbortController().signal,
		transport: {
			...lab,
			connect: async (...args: Parameters<typeof lab.connect>) => {
				await gate;
				return lab.connect(...args);
			},
		},
		budget: quick,
		ports: [6767],
		runId: "stall",
	});
	const other = await open(dir);
	onTestFinished(() => {
		other.sqlite.close();
	});
	const resume = () =>
		other.resumeDiscovery("stall", {
			signal: new AbortController().signal,
			transport: simulatedLab(hosts),
		});
	expect(other.markInterruptedRuns()).toBe(0);
	// The stalled copy's timers do not run: its heartbeat ages.
	vi.setSystemTime(Date.now() + 61_000);
	expect(other.markInterruptedRuns()).toBe(1);
	// A fresh heartbeat on the row means a live driver: no second one.
	other.sqlite
		.prepare("UPDATE discovery_runs SET heartbeat_at = ? WHERE id = 'stall'")
		.run(new Date().toISOString());
	await expect(resume()).rejects.toThrow(/another process/);
	other.sqlite
		.prepare("UPDATE discovery_runs SET heartbeat_at = NULL WHERE id = 'stall'")
		.run();
	expect((await resume())?.run.status).toBe("completed");
	// The stalled copy wakes up, sees the run is no longer its own, and stops.
	release();
	const late = await stalled;
	expect(late.run.status).toBe("failed");
	expect(other.getDiscoveryRun("stall")?.run.status).toBe("completed");
	stalledCopy.sqlite.close();
});

it("leaves alone a run with a fresh heartbeat, and marks it once the heartbeat is a minute old", async () => {
	const { sqlite, markInterruptedRuns } = await store();
	const insert = sqlite.prepare(
		"INSERT INTO discovery_runs (id, scope_json, budget_json, status, heartbeat_at) VALUES (?, '{\"ranges\":[]}', '{}', 'running', ?)",
	);
	const now = Date.parse("2026-12-24T12:00:00Z");
	insert.run("live", new Date(now - 30_000).toISOString());
	insert.run("stale", new Date(now - 61_000).toISOString());
	const status = (id: string) =>
		sqlite.prepare("SELECT status FROM discovery_runs WHERE id = ?").get(id);
	expect(markInterruptedRuns(now)).toBe(1);
	expect(status("live")).toEqual({ status: "running" });
	expect(status("stale")).toEqual({ status: "interrupted" });
	expect(markInterruptedRuns(now + 31_000)).toBe(1);
	expect(status("live")).toEqual({ status: "interrupted" });
});

it("beats the heartbeat every 10 seconds while a run is driven", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
	try {
		const { sqlite, startDiscovery } = await store();
		let release = (): void => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const lab = simulatedLab({});
		const running = startDiscovery({
			scope: lan24,
			seeds: [],
			signal: new AbortController().signal,
			transport: {
				...lab,
				connect: async () => {
					await gate;
					return "timeout" as const;
				},
			},
			budget: quick,
			ports: [80],
			runId: "beating",
		});
		const beatAt = () =>
			(
				sqlite
					.prepare(
						"SELECT heartbeat_at AS at FROM discovery_runs WHERE id = 'beating'",
					)
					.get() as { at: string }
			).at;
		const first = beatAt();
		vi.advanceTimersByTime(10_000);
		expect(Date.parse(beatAt()) - Date.parse(first)).toBe(10_000);
		release();
		await running;
	} finally {
		vi.useRealTimers();
	}
});

it("keeps what a device said until a newer scan hears something else, and asks nobody on the owner's list", async () => {
	const { startDiscovery, askedHosts, sqlite } = await store();
	const { neverContact } = await import("./approved-scope.server");
	const printer = (ty: string): SimHost => ({
		ports: {},
		rdns: ["office.home.lan"],
		udp: (port, payload) =>
			speak(
				{
					host: "brother",
					services: [{ type: "_ipp._tcp", instance: "One", txt: { ty } }],
				},
				port,
				payload,
			),
	});
	const hosts: Record<string, SimHost> = {
		"192.168.1.20": printer("Example P1"),
		"192.168.1.21": printer("Example P2"),
		"192.168.1.22": { ports: {} },
	};
	await neverContact("192.168.1.21", await testProof("ranges", "u-admin"));
	const scan = async (runId: string, more: { ask?: undefined } = {}) => {
		const lab = simulatedLab(hosts);
		await startDiscovery({
			runId,
			scope: {
				ranges: [
					{
						cidr: "192.168.1.16/28",
						kind: "lan",
						confirmedAt: "2026-12-24T08:00:00.000Z",
					},
				],
				excluded: [],
			},
			seeds: [],
			known: ["192.168.1.21"],
			ports: [],
			signal: new AbortController().signal,
			transport: { ...lab, ...more },
			budget: { perHostDelayMs: 0, timeoutMs: 20 },
		});
		return lab;
	};
	const first = await scan("first");
	expect(first.asked).toContain("192.168.1.20:5353");
	expect(first.asked.join()).not.toContain("192.168.1.21");
	const said = {
		ip: "192.168.1.20",
		says: {
			kind: "Printer",
			product: "Example P1",
			name: "brother",
			source: "mdns",
		},
		dnsName: "office.home.lan",
	};
	expect(askedHosts()).toMatchObject([
		said,
		{ ip: "192.168.1.22", asked: true, says: null, dnsName: null },
	]);
	expect(askedHosts([])).toEqual([]);
	// A kind that is none of the fixed ones was not written by the rules.
	sqlite
		.prepare(
			"UPDATE discovery_observations SET value = 'Owner' WHERE kind = 'self-kind'",
		)
		.run();
	expect(askedHosts()[0].says?.kind).toBeNull();
	hosts["192.168.1.20"] = { ports: {} };
	await new Promise((resolve) => setTimeout(resolve, 5));
	await scan("second");
	expect(askedHosts()[0]).toMatchObject({ says: null, dnsName: null });
	expect(askedHosts(["first"])[0].says?.product).toBe("Example P1");
	// As an older version left it, and as a scan without a way to ask leaves it.
	sqlite
		.prepare(
			"UPDATE discovery_runs SET options_json = '{}' WHERE id = 'second'",
		)
		.run();
	expect(askedHosts().map(({ asked }) => asked)).toEqual([false, false]);
	await scan("third", { ask: undefined });
	expect(askedHosts().map(({ asked }) => asked)).toEqual([false, false]);
});

it("stops a question that comes after the owner said never", async () => {
	const { guarded } = await store();
	const { neverContact } = await import("./approved-scope.server");
	const lab = simulatedLab({});
	const refused: unknown[] = [];
	const transport = await guarded(
		lab,
		{ interfaces: {}, inContainer: false },
		(refusal) => refused.push(refusal),
	);
	const question = {
		ip: "192.168.1.20",
		port: 5353 as const,
		payload: new Uint8Array(),
		timeoutMs: 10,
		signal: new AbortController().signal,
	};
	await transport.ask?.(question);
	await neverContact("192.168.1.20", await testProof("ranges", "u-admin"));
	await expect(transport.ask?.(question)).rejects.toThrow();
	await expect(
		transport.ask?.({ ...question, ip: "10.9.9.9" }),
	).rejects.toThrow();
	expect(lab.asked).toEqual(["192.168.1.20:5353"]);
	expect(refused).toHaveLength(2);
});

/** As the host shows it: LAN neighbors, a stale one, an unanswered one, a repeater, Docker's own. */
const deviceTable = [
	"IP address       HW type     Flags       HW address            Mask     Device",
	"192.168.1.20     0x1         0x2         02:42:c0:a8:01:14     *        eth0",
	"192.168.1.21     0x1         0x0         00:00:00:00:00:00     *        eth0",
	"192.168.1.22     0x1         0x2         00:11:32:AA:BB:CC     *        br0",
	"192.168.1.23     0x1         0x2         b8:27:eb:01:02:03     *        eth0",
	"192.168.1.24     0x1         0x2         60:22:32:0a:0b:0c     *        eth0",
	"192.168.1.25     0x1         0x2         60:22:32:0a:0b:0c     *        eth0",
	"192.168.1.26     0x1         0x2         02:42:c0:a8:01:1a     *        br-0123456789ab",
	"172.17.0.2       0x1         0x2         02:42:ac:11:00:02     *        docker0",
	"",
].join("\n");

it("reads one hardware address from the host's table, and none that does not tell one device", async () => {
	const { hardwareReader } = await import("./host.server");
	const at = (ip: string, table: string | null = deviceTable) =>
		hardwareReader(() => table)(ip).mac;
	expect(at("192.168.1.20")).toBe("02:42:c0:a8:01:14");
	expect(at("192.168.1.22")).toBe("00:11:32:aa:bb:cc");
	for (const last of [21, 24, 25, 26, 99])
		expect(at(`192.168.1.${last}`)).toBeNull();
	expect(at("172.17.0.2")).toBeNull();
	expect(at("192.168.1.20", "not a table")).toBeNull();
	expect(at("192.168.1.20", null)).toBeNull();
});

it("takes a hardware address back when the table later shows it at a second device", async () => {
	const { startDiscovery, askedHosts, sqlite } = await store();
	const repeater = "60:22:32:0a:0b:0c";
	const row = (last: number, mac = repeater) =>
		`192.168.1.${last} 0x1 0x2 ${mac} * eth0`;
	// Each finished device reads the table again. The first shows .24 alone, the last .26 alone.
	const tables = [
		row(24),
		[row(24), row(25)].join("\n"),
		[row(26), row(27, "00:11:32:aa:bb:cc")].join("\n"),
	];
	let reads = 0;
	await startDiscovery(
		{
			runId: "grows",
			scope: {
				ranges: [
					{
						cidr: "192.168.1.16/28",
						kind: "lan",
						confirmedAt: "2026-12-24T08:00:00.000Z",
					},
				],
				excluded: [],
			},
			seeds: [],
			ports: [],
			signal: new AbortController().signal,
			transport: simulatedLab(
				Object.fromEntries(
					[24, 25, 26, 27].map((last) => [`192.168.1.${last}`, { ports: {} }]),
				),
			),
			budget: { perHostDelayMs: 0, timeoutMs: 20 },
		},
		{
			interfaces: {},
			inContainer: true,
			deviceTable: () => tables[Math.min(reads++, 2)],
		},
	);
	expect(reads).toBe(4);
	expect(
		askedHosts(["grows"])
			.map(({ ip, mac }) => [ip, mac])
			.sort(),
	).toEqual([
		["192.168.1.24", undefined],
		["192.168.1.25", undefined],
		["192.168.1.26", undefined],
		["192.168.1.27", "00:11:32:aa:bb:cc"],
	]);
	// As a scan leaves it that was stopped and resumed, with a new reader each time.
	sqlite.exec(
		"UPDATE discovery_hosts SET mac = '00:11:32:aa:bb:cc' WHERE ip = '192.168.1.24'",
	);
	expect(askedHosts(["grows"]).flatMap(({ mac }) => mac ?? [])).toEqual([]);
});

it("keeps the hardware address of a device that answered, only when the host's table is shared", async () => {
	const { startDiscovery, askedHosts, getDiscoveryRun } = await store();
	const { withAsked } = await import("./identity");
	const scan = async (runId: string, table?: string | null) =>
		startDiscovery(
			{
				runId,
				scope: {
					ranges: [
						{
							cidr: "192.168.1.16/28",
							kind: "lan",
							confirmedAt: "2026-12-24T08:00:00.000Z",
						},
					],
					excluded: [],
				},
				seeds: [],
				ports: [],
				signal: new AbortController().signal,
				transport: simulatedLab({
					"192.168.1.22": { ports: {} },
					"192.168.1.24": { ports: {} },
				}),
				budget: { perHostDelayMs: 0, timeoutMs: 20 },
			},
			{
				interfaces: {},
				inContainer: true,
				...(table !== undefined && { deviceTable: () => table }),
			},
		);
	for (const [runId, table] of [
		["not-shared", undefined],
		["unreadable", null],
	] as const) {
		expect((await scan(runId, table)).run).toMatchObject({
			status: "completed",
		});
		expect(askedHosts([runId]).map(({ mac }) => mac)).toEqual([
			undefined,
			undefined,
		]);
	}
	await scan("shared", deviceTable);
	// 192.168.1.23 is in the table and did not answer: an old entry is not a sighting.
	expect(askedHosts(["shared"]).map(({ ip, mac }) => [ip, mac])).toEqual([
		["192.168.1.22", "00:11:32:aa:bb:cc"],
		["192.168.1.24", undefined],
	]);
	expect(withAsked([], askedHosts(["shared"]))[0]).toMatchObject({
		mac: "00:11:32:aa:bb:cc",
		addresses: ["192.168.1.22"],
		observations: [{ source: "This server’s device table" }],
	});
	// What a run hands on to assistants never holds a hardware address.
	expect(JSON.stringify(getDiscoveryRun("shared"))).not.toMatch(/00:11:32/);
});

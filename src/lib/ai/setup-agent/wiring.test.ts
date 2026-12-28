import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { ProviderConfig } from "#/lib/adapters/provider-fetch.server";
import type { ReadingItem } from "#/lib/adapters/providers";
import {
	type Handler,
	jsonReply,
	page,
	routes,
	servarrRoutes,
	simulatedLab,
} from "#/lib/discovery/simulated-lab";
import { speak } from "#/lib/discovery/simulated-speaker";
import type {
	Candidate,
	DiscoveryResult,
	RunDiscoveryOptions,
} from "#/lib/discovery/types";
import {
	seedApprovedRanges,
	sessionHeaders,
	stubAuth,
	testOrigin,
	testProof,
} from "#/lib/test-auth";
import { defaultSetupBudget, givenNames } from "./types";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

/** The setup agent on a real database and the real stored engine; only the network is simulated. */
async function hub(ranges = ["192.168.1.0/29"]) {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-wiring-"));
	const dbPath = join(dir, "test.db");
	mkdirSync(join(dir, "kb"));
	vi.stubEnv("DATABASE_URL", dbPath);
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	vi.stubEnv("ANCHARR_MASTER_KEY", "a".repeat(64));
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected")));
	vi.resetModules();
	{
		const { sqlite } = await import("#/db");
		const { createGeneration } = await import("#/lib/kb/akb/activation.server");
		const { parseKnowledgeArchive } = await import("#/lib/kb/archive");
		await createGeneration(
			dbPath,
			sqlite,
			parseKnowledgeArchive({ version: 1, inventory: {}, facts: [] }),
		);
		sqlite.close();
	}
	vi.resetModules();
	stubAuth();
	const { sqlite } = await import("#/db");
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, role TEXT, banned INTEGER);
		INSERT OR IGNORE INTO "user" VALUES ('u-admin','admin',0);
	`);
	onTestFinished(async () => {
		await (await import("#/lib/kb/akb/runtime.server")).closePrimary();
		if (sqlite.open) sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const store = await import("./store.server");
	seedApprovedRanges(sqlite, ranges);
	return {
		sqlite,
		store,
		runner: await import("./runner.server"),
		tools: await import("./tools.server"),
		credentials: await import("./credentials.server"),
		topology: await import("./topology.server"),
		ranges: await import("#/lib/discovery/approved-scope.server"),
		registry: await import("#/lib/adapters/registry.server"),
		run: store.createRun({
			userId: "u-admin",
			ranges,
			ownerConfirmedWide: false,
			budget: defaultSetupBudget,
		}),
	};
}

const caddy = routes({
	"/reverse_proxy/upstreams": jsonReply([
		{ address: "192.168.1.5:12377", fails: 0 },
	]),
});
const docker = routes({
	"/version": jsonReply({ ApiVersion: "1.45", Version: "27.0.1" }),
});
const radarr = servarrRoutes("v3", {
	"/": page("Radarr", "<script>window.Radarr = {};</script>"),
});
const route = (name: string, upstream: string): ReadingItem => ({
	id: `route:${name}`,
	name,
	kind: "route",
	status: "configured",
	detail: ":443",
	labels: { server: "main", upstream },
});
const readings: Record<string, ReadingItem[]> = {
	caddy: [
		route("engine.home.example", "http://192.168.1.5:12377"),
		route("cam.home.example", "http://10.9.0.9:8080"),
	],
	docker: [
		{
			id: "container:movies",
			name: "movies",
			kind: "container",
			status: "running",
			labels: { ports: "17878:7878" },
		},
	],
};
const reader = async ({ driver }: { driver: string }) => readings[driver] ?? [];
const providers = { readInfra: reader, readMedia: reader };
const lab = () =>
	simulatedLab(
		{
			"192.168.1.3": { ports: { 2019: caddy } },
			"192.168.1.4": { ports: { 7878: radarr } },
			// Ports no sweep tries: only the readings name them.
			"192.168.1.5": { ports: { 12377: docker, 15055: null, 17878: radarr } },
		},
		{
			"engine.home.example": ["192.168.1.3"],
			"cam.home.example": ["192.168.1.3"],
		},
	);

it("follows what each new connection points at until nothing is left, and never outside the scope", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const network = lab();
	// A server Overseerr named after the sweep: no connection's reading repeats it.
	const { item: named } = h.store.upsertWork(
		h.run.id,
		"from-connection:named",
		{
			kind: "lead",
			ip: "192.168.1.5",
			port: 15055,
			driver: null,
			label: "overseerr radarr server",
			confidence: 0,
			detail: { connection: true, host: "192.168.1.5" },
		},
	);
	h.store.updateWork(named.id, { status: "waiting" });
	await new h.runner.SetupRunner({
		deps: { transport: network, providers, model: null },
	}).kick(h.run.id);
	expect(h.store.listWork(h.run.id, "candidate").map((w) => w.port)).toContain(
		15055,
	);
	expect(h.store.readRun(h.run.id)).toMatchObject({
		status: "completed",
		error: null,
	});
	// Caddy's reading named the Docker proxy, and Docker's reading named Radarr.
	expect(
		h.registry
			.listPublicProviders()
			.map((p) => [p.driver, p.baseUrl])
			.sort(),
	).toEqual([
		["caddy", "http://192.168.1.3:2019"],
		["docker", "http://192.168.1.5:12377"],
	]);
	const questions = h.store.listQuestions(h.run.id);
	// The first card was open when the crawl found the second Radarr; both name the other one.
	const cards = questions.filter((q) => q.kind === "credential");
	expect(cards.map((q) => q.credential)).toMatchObject([
		{ origin: "http://192.168.1.4:7878", sameProductAt: ["192.168.1.5"] },
		{ origin: "http://192.168.1.5:17878", sameProductAt: ["192.168.1.4"] },
	]);
	expect(cards[0]?.prompt).toMatch(
		/^Radarr at http:\/\/192\.168\.1\.4:7878 needs a key so Ancharr can read it\. Another Radarr was found at 192\.168\.1\.5\. /,
	);
	const scope = questions.filter((q) => q.kind === "scope");
	expect(scope.map((q) => q.prompt)).toEqual([
		expect.stringContaining("10.9.0.0/24"),
	]);
	expect(network.contacted).toEqual(
		new Set([1, 2, 3, 4, 5, 6].map((n) => `192.168.1.${n}`)),
	);
	// Facts about routes are not looked up again, and a followed name only once.
	expect(network.resolved.filter((n) => n === "engine.home.example")).toEqual([
		"engine.home.example",
	]);
	expect(scope[0]?.prompt).toMatch(
		/Ancharr scans all 256 addresses in 10\.9\.0\.0\/24 and keeps the range approved until you remove it\.$/,
	);
	// Every host was swept once; the later rounds only followed leads.
	expect(h.topology.finishedHosts(h.run.id).length).toBe(6);

	const view = h.topology.runView(h.run.id);
	const id = (port: number, service: string, host: number) =>
		`${service}-192-168-1-${host}-${port}`;
	expect(view?.relations).toEqual(
		expect.arrayContaining([
			{
				from: id(2019, "caddy", 3),
				to: id(12377, "docker", 5),
				kind: "proxy",
				inferred: true,
				name: {
					untrusted: true,
					text: "engine.home.example",
					truncated: false,
				},
			},
			{
				from: id(17878, "radarr", 5),
				to: "host-192-168-1-5",
				kind: "runs-on",
				inferred: true,
			},
		]),
	);
	const { readKnowledgeSnapshotFromDb } = await import(
		"#/lib/kb/engine.server"
	);
	expect(readKnowledgeSnapshotFromDb().links).toEqual([
		expect.objectContaining({
			fromHostId: "host-192-168-1-3",
			toHostId: "host-192-168-1-5",
			linkType: "proxy",
		}),
	]);

	// The topology rules' own conclusions, and their reasons as they are.
	const assessments = h.store.listWork(h.run.id, "assessment");
	expect(assessments.some((w) => w.detail.conclusion)).toBe(true);
	const kept = assessments.filter((w) => w.detail.keptPrivate);
	expect(kept.map((w) => w.detail.target)).toEqual(
		expect.arrayContaining([
			`service:${id(2019, "caddy", 3)}`,
			`service:${id(12377, "docker", 5)}`,
		]),
	);
	expect(h.store.listPlans(h.run.id)).toEqual([]);
	const said = h.store
		.readEvents(h.run.id, 0)
		.filter((e) => e.phase === "report")
		.map((e) => e.text);
	expect(said).toContainEqual(
		expect.stringMatching(/^Kept private on purpose: .*caddy-192-168-1-3-2019/),
	);
});

it("pauses with the reason when the owner withdraws the range, and continues once it is approved again", async () => {
	const h = await hub();
	const network = lab();
	const { connect } = network;
	let contacts = 0;
	network.connect = async (...args) => {
		if (++contacts === 4)
			h.ranges.withdrawRange(
				"192.168.1.0/29",
				await testProof("ranges", "u-admin"),
			);
		return connect(...args);
	};
	const deps = { transport: network, providers, model: null };
	await new h.runner.SetupRunner({ deps }).kick(h.run.id);
	expect(h.store.readRun(h.run.id)).toMatchObject({
		status: "paused",
		pauseReason: "range",
		error: expect.stringMatching(/^You withdrew the range 192\.168\.1\.0\/29/),
	});
	expect(h.topology.finishedHosts(h.run.id)).toEqual([]);

	const shared = h.runner.sharedRunner({
		deps: {
			...deps,
			runDiscovery: async () => {
				throw new Error("not in this test");
			},
		},
	});
	const { handleAISettings } = await import("#/lib/ai/settings.server");
	const resume = (pace?: "slow") =>
		handleAISettings(
			new Request(`${testOrigin}/api/ai/settings?agent`, {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify({
					op: "resume",
					runId: h.run.id,
					approveRanges: true,
					...(pace && { pace }),
				}),
			}),
		);
	// An exception outlasts an approval: the owner lifts it first.
	const proof = () => testProof("ranges", "u-admin");
	h.ranges.neverContact("192.168.1.0/24", await proof());
	const rules = () =>
		h.sqlite.prepare("SELECT version FROM contact_rules").pluck().get();
	const unchanged = rules();
	const refused = await resume("slow");
	expect(refused.status).toBe(409);
	expect(rules()).toBe(unchanged);
	// Approval and resume happen together or not at all.
	expect(h.store.readRun(h.run.id)).toMatchObject({
		status: "paused",
		pauseReason: "range",
		pace: "normal",
	});
	expect(h.ranges.approvedRanges()).toEqual([]);
	expect((await refused.json()).error).toMatch(/never to contact/);
	h.ranges.liftException("192.168.1.0/24", await proof());
	expect((await resume()).status).toBe(200);
	expect(h.ranges.approvedRanges().map((r) => r.cidr)).toEqual([
		"192.168.1.0/29",
	]);
	// Once it runs there is no range to approve, and nothing changes.
	h.store.setPace(h.run.id, "normal", false);
	expect((await resume("slow")).status).toBe(409);
	expect(h.store.readRun(h.run.id)?.pace).toBe("normal");
	await shared.kick(h.run.id);
	await shared.stop();
	// A finished run approves nothing either.
	h.store.transition(h.run.id, ["running", "paused"], "completed");
	h.ranges.withdrawRange("192.168.1.0/29", await proof());
	const finished = rules();
	expect((await resume("slow")).status).toBe(409);
	expect(rules()).toBe(finished);
	expect(h.ranges.approvedRanges()).toEqual([]);
	expect(h.store.readRun(h.run.id)).toMatchObject({
		status: "completed",
		pace: "normal",
	});
});

it("binds a key to the certificate its card showed, and asks again only after a refused request", async () => {
	const h = await hub();
	const [old, next] = ["a".repeat(64), "b".repeat(64)];
	const found: Candidate = {
		id: "c1",
		ip: "192.168.1.5",
		port: 443,
		driver: "radarr",
		service: "radarr",
		name: "Radarr",
		confidence: 0.9,
		evidence: [],
		needsCredential: true,
		scheme: "https",
		tlsKeySha256: old,
	};
	const scan = (tlsKeySha256: string) =>
		({
			run: { status: "completed" },
			observations: [],
			candidates: [{ ...found, tlsKeySha256 }],
			leads: [],
			coverage: { total: 0, answered: [], unanswered: [] },
		}) as unknown as DiscoveryResult;
	const { ProviderError } = await import(
		"#/lib/adapters/provider-fetch.server"
	);
	const { CERTIFICATE_CHANGED } = await import(
		"#/lib/adapters/pinned-fetch.server"
	);
	let changed = true;
	const read = async () => {
		if (changed) throw new ProviderError(409, CERTIFICATE_CHANGED);
		return [];
	};
	const scans: RunDiscoveryOptions[] = [];
	const ctx = {
		run: h.run,
		phase: "connect" as const,
		deps: {
			model: null,
			providers: { readInfra: read, readMedia: read },
			runDiscovery: async (options: RunDiscoveryOptions) => {
				scans.push(options);
				return scan(next);
			},
		},
		signal: new AbortController().signal,
		caller: "code" as const,
	};
	const work = () => {
		const [item] = h.store.listWork(h.run.id, "candidate");
		if (!item) throw new Error("missing candidate");
		return item;
	};
	const pinned = () =>
		(
			JSON.parse(
				h.sqlite
					.prepare("SELECT config_json FROM providers")
					.pluck()
					.get() as string,
			) as { pin: { address: string; tlsKeySha256: string; exact?: true } }
		).pin;
	const fill = (index: number) => {
		const slot = h.store.credentialSlotsFor(h.run.id, work().id)[index];
		h.credentials.fillCredential(h.run.id, slot?.id ?? "", {
			token: "synthetic-key",
		});
	};
	h.tools.recordResult(ctx, scan(old), "d1");
	const card = h.tools.askCredential(ctx, work());
	h.tools.recordResult(ctx, scan(next), "d2");
	expect(h.tools.askCredential(ctx, work())).toBe(card);
	fill(0);

	// The key goes with the certificate the owner saw; the request itself refuses another one.
	expect(await h.tools.connectCandidate(ctx, work())).toMatchObject({
		ok: false,
	});
	const firstName = h.registry.listPublicProviders()[0]?.name;
	expect(pinned()).toMatchObject({
		address: "192.168.1.5",
		tlsKeySha256: old,
		exact: true,
	});
	expect(scans).toHaveLength(1);
	const cards = h.store
		.listQuestions(h.run.id)
		.filter((q) => q.kind === "credential");
	expect(cards.map((q) => q.credential)).toMatchObject([
		{ tlsKeySha256: old },
		{ tlsKeySha256: next, previousTlsKeySha256: old },
	]);
	// Nothing more is tried until the owner answers the new card.
	expect(await h.tools.connectCandidate(ctx, work())).toMatchObject({
		ok: false,
	});
	expect(pinned().tlsKeySha256).toBe(old);

	changed = false;
	fill(1);
	expect(await h.tools.connectCandidate(ctx, work())).toMatchObject({
		ok: true,
	});
	expect(h.registry.listPublicProviders()).toHaveLength(1);
	// Confirmed again on the new card, the connection keeps its name.
	expect(h.registry.listPublicProviders()[0]?.name).toBe(firstName);
	expect(pinned().tlsKeySha256).toBe(next);
	expect(
		h.store.listChanges(h.run.id).filter((c) => c.kind === "provider"),
	).toHaveLength(1);

	// What the owner changes on it makes it theirs, so undo keeps it: another certificate, name or
	// key, the switch, the automatic checks. (A renewal Ancharr records: named-origin.test.ts.)
	const [saved] = h.registry.listPublicProviders();
	if (!saved) throw new Error("missing connection");
	const print = () => h.registry.connectionPrint(saved.id);
	const before = print();
	const row = h.sqlite.prepare("SELECT * FROM providers").get() as Record<
		string,
		unknown
	>;
	const restore = () =>
		h.sqlite
			.prepare("UPDATE providers SET name = ?, config_json = ?, enabled = ?")
			.run(row.name, row.config_json, row.enabled);
	const save = (token: string, name = saved.name, key = next) =>
		h.registry.saveProvider(
			{
				action: "save",
				id: saved.id,
				driver: "radarr",
				name,
				baseUrl: saved.baseUrl,
				token,
			},
			"ui",
			{
				address: "192.168.1.5",
				tlsKeySha256: key,
				pinnedAt: "2027-01-01T00:00:00.000Z",
			},
		);
	for (const touch of [
		() => save("synthetic-key", saved.name, "c".repeat(64)),
		() => save("another-key"),
		() => save("synthetic-key", "Renamed"),
		() => h.sqlite.prepare("UPDATE providers SET enabled = 0").run(),
		() =>
			h.sqlite
				.prepare(
					"UPDATE providers SET config_json = json_set(config_json, '$.schedule', json(?))",
				)
				.run(
					JSON.stringify({
						intervalMinutes: 360,
						nextAt: "2027-01-01T00:00:00.000Z",
						failures: 0,
					}),
				),
	]) {
		touch();
		expect(print()).not.toBe(before);
		restore();
		expect(print()).toBe(before);
	}
	// The digest itself never reaches the browser.
	const change = h.topology
		.runView(h.run.id)
		?.changes.find((c) => c.kind === "provider");
	expect(change?.after).toMatchObject({ id: saved.id });
	expect(change?.after).not.toHaveProperty("print");
	const { undoRun } = await import("./state.server");
	expect(
		await undoRun(h.run.id, undefined, await testProof("undo", "u-admin")),
	).toMatchObject({ undone: 1, conflicts: 0 });
	expect(h.registry.listPublicProviders()).toEqual([]);
});
it("asks about a container network only for services without a published port", async () => {
	const h = await hub();
	const { reachedByPublishedPort } = await import("./published-ports.server");
	const container = (name: string, addresses: string, ports: string) => ({
		id: `container:${name}`,
		name,
		kind: "container" as const,
		status: "running",
		labels: { addresses, ports },
	});
	const items: Record<string, ReadingItem[]> = {
		caddy: [
			route("films.home.example", "http://172.18.0.12:7878"),
			route("notes.home.example", "http://172.18.0.13:3000"),
		],
		docker: [
			container("films", "172.18.0.12", "17878:7878"),
			container("notes", "172.18.0.13", ""),
		],
	};
	const read = async ({ driver }: { driver: string }) => items[driver] ?? [];
	const connect = async (driver: "caddy" | "docker", port: number) => {
		const { provider } = h.registry.saveProvider({
			action: "save",
			driver,
			name: driver,
			baseUrl: `http://192.168.1.5:${port}`,
		});
		await h.registry.pollProvider(provider.id, { readInfra: read });
	};
	const reached = () =>
		["172.18.0.12", "172.18.0.13", "172.18.0.99"].map((ip) =>
			reachedByPublishedPort(h.run.id, ip),
		);
	await connect("caddy", 2019);
	expect(reached()).toEqual([false, false, false]);
	const found = (port: number, service: string | null, status?: "skipped") => {
		const { item } = h.store.upsertWork(h.run.id, `cand:${port}`, {
			kind: "candidate",
			ip: "192.168.1.5",
			port,
			driver: null,
			label: "Service",
			confidence: 0,
			detail: { service },
		});
		h.store.updateWork(item.id, {
			status: status ?? "open",
			detail: { service },
		});
	};
	// Unknown, skipped, or a proxy that answers there for itself: none of them is the container.
	found(3000, null);
	expect(reached()).toEqual([false, false, false]);
	found(3000, "grafana", "skipped");
	expect(reached()).toEqual([false, false, false]);
	found(3000, "traefik");
	expect(reached()).toEqual([false, false, false]);
	// Without a Docker reading, a service the scan proved at the same port is enough.
	found(3000, "grafana");
	expect(reached()).toEqual([false, true, false]);
	// Published on another host than the proxy's: only for the route named exactly like it.
	const elsewhere = (service: string, port: number, ip = "192.168.1.9") =>
		h.store.upsertWork(h.run.id, `cand:${ip}:${service}`, {
			kind: "candidate",
			ip,
			port,
			driver: null,
			label: service,
			confidence: 0.9,
			detail: { service },
		});
	elsewhere("radarr", 7878);
	elsewhere("sonarr", 8989);
	elsewhere("lidarr", 8686);
	items.caddy = [
		route("radarr.home.example", "http://172.18.0.40:7878"),
		route("radarr-4k.home.example", "http://172.18.0.41:7878"),
		route("sonarr-old.lan", "http://172.18.0.42:8989"),
		route("lidarr.backup.lan", "http://172.18.0.43:8686"),
	];
	await connect("caddy", 2021);
	const at = (...last: number[]) =>
		last.map((n) => reachedByPublishedPort(h.run.id, `172.18.0.${n}`));
	// lidarr.backup.lan is reached: it is the only route to a Lidarr, and one was found.
	expect(at(40, 41, 42, 43)).toEqual([true, false, false, true]);
	// Two names for one container are one place, whichever of them names the product.
	elsewhere("readarr", 8787);
	items.docker = [];
	items.caddy = [
		route("readarr.lan", "http://172.18.0.45:8787"),
		route("books.lan", "http://172.18.0.45:8787"),
	];
	await connect("caddy", 2024);
	expect(at(45)).toEqual([true]);
	// With a second Lidarr route, one found Lidarr cannot stand for both, and names do not decide.
	items.docker = [];
	items.caddy = [route("lidarr.home.example", "http://172.18.0.44:8686")];
	await connect("caddy", 2022);
	expect(at(43, 44)).toEqual([false, false]);
	// The same on the proxy's own host: a second container there is published at another port.
	elsewhere("bazarr", 6767, "192.168.1.5");
	items.caddy = [
		route("bazarr.home.example", "http://172.18.0.50:6767"),
		route("subtitles-4k.home.example", "http://172.18.0.51:6767"),
	];
	await connect("caddy", 2023);
	expect(at(50, 51)).toEqual([true, false]);
	items.docker = [
		container("films", "172.18.0.12", "17878:7878"),
		container("notes", "172.18.0.13", ""),
	];
	// Outside Docker's own pools it may be a real device.
	items.caddy = [route("cam.home.example", "http://172.16.5.10:3000")];
	await connect("caddy", 2020);
	expect(reachedByPublishedPort(h.run.id, "172.16.5.10")).toBe(false);
	// Docker says the port is not published, so whatever answers there is something else.
	await connect("docker", 12377);
	expect(reached()).toEqual([true, false, false]);
});
it.each(["undoing", "undone"] as const)("stops crawling when the run is %s", {
	timeout: 60_000,
}, async (status) => {
	const h = await hub();
	const { startDiscovery } = await import("#/lib/discovery/store.server");
	let scans = 0;
	await new h.runner.SetupRunner({
		deps: {
			transport: lab(),
			providers,
			model: null,
			runDiscovery: async (options) => {
				const result = await startDiscovery(options);
				// The sweep, then the first crawl round; a second round would follow Docker's reading.
				if (++scans === 2) h.store.transition(h.run.id, ["running"], status);
				return result;
			},
		},
	}).kick(h.run.id);
	expect(scans).toBe(2);
	expect(h.store.readRun(h.run.id)).toMatchObject({ status, phase: "crawl" });
	// What that round found was not connected.
	expect(h.registry.listPublicProviders().map((p) => p.driver)).toEqual([
		"caddy",
	]);
});

it("stops after ten rounds and says so in the report", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const port = 13_000;
	const last = 14;
	const chain = async ({ driver, baseUrl }: ProviderConfig) => {
		const own = Number(new URL(baseUrl).port);
		if (driver === "caddy")
			return [route("first.home.example", `http://192.168.1.5:${port}`)];
		return [
			{
				id: "container:next",
				name: "next",
				kind: "container" as const,
				status: "running",
				labels: { ports: `${own + 1}:80` },
			},
		];
	};
	const network = simulatedLab({
		"192.168.1.3": { ports: { 2019: caddy } },
		"192.168.1.5": {
			ports: Object.fromEntries(
				Array.from({ length: last + 1 }, (_, i) => [port + i, docker]),
			),
		},
	});
	await new h.runner.SetupRunner({
		deps: {
			transport: network,
			providers: { readInfra: chain, readMedia: chain },
			model: null,
		},
	}).kick(h.run.id);
	expect(h.store.readRun(h.run.id)?.status).toBe("completed");
	const connected = h.registry
		.listPublicProviders()
		.filter((p) => p.driver === "docker");
	expect(connected).toHaveLength(10);
	const report = h.store
		.readEvents(h.run.id, 0, 5000)
		.find((e) => e.phase === "report" && e.data.found);
	expect(report?.text).toMatch(/stopped after 10 rounds with leads still open/);
});

it("bounds the leads of one connection and of one run, and says so once", async () => {
	const h = await hub();
	const { addLeads, limitsReached } = await import("./leads.server");
	const run = { id: h.run.id, phase: "crawl" as const };
	const from = (connectionId: string, count: number) =>
		Array.from({ length: count }, (_, i) => ({
			key: `${connectionId}:${i}`,
			connectionId,
			item: {
				kind: "lead" as const,
				ip: null,
				port: null,
				driver: null,
				label: "route name",
				confidence: 0,
			},
		}));
	expect(addLeads(run, from("a", 499))).toBe(499);
	expect(limitsReached(run.id)).toEqual([]);
	expect(addLeads(run, from("a", 600))).toBe(1);
	for (const id of ["b", "c", "d"])
		expect(addLeads(run, from(id, 500))).toBe(500);
	expect(addLeads(run, from("e", 3))).toBe(0);
	expect(limitsReached(run.id)).toHaveLength(1);
	// Known leads take no room, so they never count as left out.
	expect(addLeads(run, from("a", 500))).toBe(0);
});

it("settles a possible service with one follow-up probe instead of an unknown device or a question", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	let looks = 0;
	// The API is still starting during the sweep, so only the page title speaks for Radarr.
	const starting: Handler = (probe) =>
		probe.path === "/api/v3/system/status" && ++looks === 1
			? { status: 503, headers: {}, body: "", truncated: false }
			: titled(probe);
	const titled = servarrRoutes("v3", { "/": page("Radarr") });
	await new h.runner.SetupRunner({
		deps: {
			transport: simulatedLab({
				"192.168.1.4": { ports: { 7878: starting } },
			}),
			providers,
			model: null,
		},
	}).kick(h.run.id);
	expect(looks).toBeGreaterThan(1);
	const [work] = h.store.listWork(h.run.id, "candidate");
	expect(work).toMatchObject({
		driver: "radarr",
		detail: { service: "radarr", possible: null, followedUp: ["radarr"] },
	});
	expect(work?.detail.asDevice).not.toBe(true);
	expect(h.store.listQuestions(h.run.id).map((q) => q.kind)).toEqual([
		"credential",
	]);
});
const api = async (body?: object, session = "admin", headers = {}) => {
	const { handleAISettings } = await import("#/lib/ai/settings.server");
	const all = sessionHeaders(session);
	for (const [name, value] of Object.entries(headers))
		all.set(name, String(value));
	const response = await handleAISettings(
		new Request(`${testOrigin}/api/ai/settings?agent`, {
			method: body ? "POST" : "GET",
			headers: all,
			body: body && JSON.stringify(body),
		}),
	);
	return { status: response.status, body: await response.json() };
};
/** A home with one Radarr that needs a key; the reader notes the keys it was given. */
const oneRadarr = (keys: (string | undefined)[] = []) => {
	const read = async ({ token }: ProviderConfig) => {
		keys.push(token);
		return [];
	};
	return {
		transport: simulatedLab({ "192.168.1.4": { ports: { 7878: radarr } } }),
		providers: { readInfra: read, readMedia: read },
	};
};
type Hub = Awaited<ReturnType<typeof hub>>;
const phases = (h: Hub, phase: string) =>
	h.store
		.readEvents(h.run.id, 0, 5000)
		.filter((e) => e.type === "phase" && e.phase === phase).length;
/** A model that says nothing, but lets a test act while one phase runs. */
const during = (phase: string, act: () => Promise<unknown>) => {
	let done = false;
	return {
		turn: async ({ prompt }: { prompt: string }) => {
			if (!done && (JSON.parse(prompt) as { phase: string }).phase === phase) {
				done = true;
				await act();
			}
			return { text: "", tokens: 1 };
		},
	};
};
const giveKey = (h: Hub, origin?: string) => {
	const card = h.store
		.listQuestions(h.run.id)
		.find(
			(q) =>
				q.kind === "credential" && (!origin || q.credential?.origin === origin),
		);
	return api({
		op: "credential",
		runId: h.run.id,
		questionId: card?.id,
		token: "synthetic-late-key",
	});
};

it.each([
	"document",
	"report",
])("goes back once for a key that arrives in the %s phase", {
	timeout: 60_000,
}, async (phase) => {
	const h = await hub();
	const keys: (string | undefined)[] = [];
	const given: number[] = [];
	const model = during(phase, async () => {
		given.push((await giveKey(h)).status);
	});
	const runner = h.runner.sharedRunner({
		deps: { ...oneRadarr(keys), model },
	});
	await runner.kick(h.run.id);
	expect(given).toEqual([200]);
	expect(h.store.readRun(h.run.id)?.status).toBe("completed");
	expect(keys).toEqual(["synthetic-late-key"]);
	expect(phases(h, "connect")).toBe(2);
});

it("uses a key given while the run is paused past its phase", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const keys: (string | undefined)[] = [];
	const model = during("document", async () => {
		await api({ op: "pause", runId: h.run.id });
		throw new Error("stopped by the pause");
	});
	const runner = h.runner.sharedRunner({
		deps: { ...oneRadarr(keys), model },
	});
	await runner.kick(h.run.id);
	expect(h.store.readRun(h.run.id)?.status).toBe("paused");
	expect((await giveKey(h)).status).toBe(200);
	expect(keys).toEqual([]);
	expect((await api({ op: "resume", runId: h.run.id })).status).toBe(200);
	await vi.waitFor(
		() => expect(h.store.readRun(h.run.id)?.status).toBe("completed"),
		20_000,
	);
	expect(keys).toEqual(["synthetic-late-key"]);
});

it.each([
	["while running", false],
	["while paused", true],
] as const)(
	"goes back once for an answer given %s past its phase",
	{ timeout: 60_000 },
	async (_when, pause) => {
		const h = await hub();
		const answer = async () => {
			const question = h.store
				.listQuestions(h.run.id)
				.find((q) => q.kind === "scope");
			const { status } = await api({
				op: "answer",
				runId: h.run.id,
				questionId: question?.id,
				choice: "skip",
			});
			expect(status).toBe(200);
		};
		const model = during("document", async () => {
			if (!pause) return answer();
			await api({ op: "pause", runId: h.run.id });
			throw new Error("stopped by the pause");
		});
		const runner = h.runner.sharedRunner({
			deps: { transport: lab(), providers, model },
		});
		await runner.kick(h.run.id);
		const outside = () =>
			h.store
				.listWork(h.run.id, "lead")
				.filter((w) => w.ip?.startsWith("10.9."))
				.map((w) => w.status);
		if (pause) {
			expect(new Set(outside())).toEqual(new Set(["waiting"]));
			await answer();
			await api({ op: "resume", runId: h.run.id });
		}
		await vi.waitFor(
			() => expect(h.store.readRun(h.run.id)?.status).toBe("completed"),
			30_000,
		);
		expect(new Set(outside())).toEqual(new Set(["skipped"]));
		expect(phases(h, "crawl")).toBe(2);
	},
);

it("goes back once for a key it cannot use, then says so", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const model = during("report", async () => {
		await giveKey(h);
		// Meanwhile the service was set aside, so no phase will use the key.
		for (const { id } of h.store.listWork(h.run.id, "candidate"))
			h.store.updateWork(id, { status: "skipped" });
	});
	const runner = h.runner.sharedRunner({ deps: { ...oneRadarr(), model } });
	await runner.kick(h.run.id);
	expect(h.store.readRun(h.run.id)?.status).toBe("completed");
	expect(phases(h, "connect")).toBe(2);
	const reports = h.store
		.readEvents(h.run.id, 0, 5000)
		.filter((e) => e.phase === "report" && "found" in e.data);
	expect(reports.map((e) => /could not be used/.test(e.text))).toEqual([
		false,
		true,
	]);
	expect(reports.at(-1)?.text).toMatch(/Radarr at 192\.168\.1\.4:7878/);
});

it("gives a run back when its undo died halfway, and a second undo finishes it once", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	await new h.runner.SetupRunner({
		deps: { transport: lab(), providers, model: null },
	}).kick(h.run.id);
	const { store } = h;
	const all = store.listChanges(h.run.id).filter((c) => c.status === "applied");
	const [caddy] = all.filter((c) => c.kind === "provider");
	if (!caddy) throw new Error("nothing to undo");
	// The process that undid the first change stops there.
	expect(store.claimUndo(h.run.id, "dead", 30_000)).toBe("claimed");
	h.registry.removeProvider(caddy.target, "ui");
	h.sqlite
		.prepare("UPDATE setup_changes SET status = 'undone' WHERE id = ?")
		.run(caddy.id);
	const other = new h.runner.SetupRunner({ deps: { model: null } });
	await other.resumeAll();
	// Its claim still holds: another process may be at work.
	expect(store.readRun(h.run.id)?.status).toBe("undoing");
	h.sqlite.prepare("UPDATE setup_runs SET undo_until = 1").run();
	other.start();
	await other.stop();
	expect(store.readRun(h.run.id)?.status).toBe("completed");
	expect(store.activeRun()).toBeNull();
	expect(store.readEvents(h.run.id, 0, 5000).at(-1)).toMatchObject({
		text: `The undo was interrupted. 1 of ${all.length} changes are undone. Press Undo again to finish.`,
		data: { undoInterrupted: true },
	});
	const undo = await api({ op: "undo", runId: h.run.id });
	expect(undo.status).toBe(200);
	expect(undo.body.report).toMatchObject({
		undone: all.length - 1,
		conflicts: 0,
	});
	expect(store.readRun(h.run.id)?.status).toBe("undone");
	expect(h.registry.listPublicProviders()).toEqual([]);
});

it("leaves a running run running when its undo is refused, before or after the pause", async () => {
	const h = await hub();
	const applyingItem = () =>
		h.sqlite
			.prepare(
				`INSERT INTO setup_plans (id, run_id, key, system, summary, before_json, after_json, status)
         VALUES ('p1', ?, 'k', 'dns', 's', 'null', 'null', 'applying')`,
			)
			.run(h.run.id);
	let scans = 0;
	let onAbort = (): void => undefined;
	const runner = h.runner.sharedRunner({
		deps: {
			model: null,
			providers,
			runDiscovery: (options) => {
				scans++;
				return new Promise((_, reject) =>
					options.signal.addEventListener("abort", () => {
						onAbort();
						reject(new Error("aborted"));
					}),
				);
			},
		},
	});
	void runner.kick(h.run.id);
	await vi.waitFor(() => expect(scans).toBe(1));
	applyingItem();
	const refused = await api({ op: "undo", runId: h.run.id });
	expect(refused.status).toBe(409);
	expect(refused.body.error).toMatch(/change to another system/);
	expect(h.store.readRun(h.run.id)?.status).toBe("running");
	expect(scans).toBe(1);
	// The same change starts only after the pause: the run goes on afterwards.
	h.sqlite.prepare("DELETE FROM setup_plans").run();
	onAbort = applyingItem;
	expect((await api({ op: "undo", runId: h.run.id })).status).toBe(409);
	expect(h.store.readRun(h.run.id)?.status).toBe("running");
	await vi.waitFor(() => expect(scans).toBe(2));
	onAbort = () => undefined;
	await runner.stop();
});

it("says a cancelled run is cancelled while a last step still finishes", async () => {
	const h = await hub();
	h.runner.sharedRunner({ leaseMs: 50, deps: { model: null } });
	// Another process holds the run and has not noticed yet.
	expect(h.store.claimLease(h.run.id, "elsewhere", 60_000)).toBe(true);
	const cancelled = await api({ op: "cancel", runId: h.run.id });
	expect(cancelled.status).toBe(200);
	expect(cancelled.body).toMatchObject({
		notice: expect.stringMatching(/last step is still finishing/),
		view: { run: { status: "cancelled" } },
	});
});

it("waits when its starter is no longer an administrator, until another one takes it over", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	h.sqlite.exec("INSERT INTO \"user\" VALUES ('u-second','admin',0)");
	const { startDiscovery } = await import("#/lib/discovery/store.server");
	const runner = h.runner.sharedRunner({
		deps: {
			transport: lab(),
			providers,
			model: null,
			runDiscovery: async (options) => {
				const result = await startDiscovery(options);
				if (h.store.readRun(h.run.id)?.userId === "u-admin")
					h.sqlite.exec(
						"UPDATE \"user\" SET role = 'user' WHERE id = 'u-admin'",
					);
				return result;
			},
		},
	});
	await runner.kick(h.run.id);
	expect(h.store.readRun(h.run.id)).toMatchObject({
		status: "paused",
		pauseReason: "starter",
		error: expect.stringMatching(/no longer an administrator/),
	});
	expect(h.registry.listPublicProviders()).toEqual([]);
	// The save itself refuses too, whatever phase it comes from.
	const { applyConnection } = await import("./state.server");
	expect(() =>
		applyConnection(h.run.id, {
			driver: "caddy",
			name: "Caddy",
			baseUrl: "http://192.168.1.3:2019",
		}),
	).toThrow(/no longer an administrator/);
	expect((await api({ op: "resume", runId: h.run.id }, "second")).status).toBe(
		200,
	);
	expect(h.store.readRun(h.run.id)?.userId).toBe("u-second");
	await vi.waitFor(
		() => expect(h.store.readRun(h.run.id)?.status).toBe("completed"),
		30_000,
	);
	expect(h.registry.listPublicProviders()).toHaveLength(2);
});

it("stops at a time budget the owner lowers during a phase", {
	timeout: 20_000,
}, async () => {
	const h = await hub();
	const runner = new h.runner.SetupRunner({
		deps: {
			model: null,
			runDiscovery: (options) => {
				h.store.setBudget(h.run.id, {
					...defaultSetupBudget,
					maxDurationMs: 1,
				});
				return new Promise((_, reject) =>
					options.signal.addEventListener("abort", () =>
						reject(new Error("aborted")),
					),
				);
			},
		},
	});
	await runner.kick(h.run.id);
	expect(h.store.readRun(h.run.id)).toMatchObject({
		status: "paused",
		pauseReason: "budget",
	});
});

/** One device that may be Radarr or Sonarr, as a weak match of the engine. */
const unsure = async (options: RunDiscoveryOptions) =>
	({
		run: { status: "completed", scope: options.scope },
		observations: [],
		candidates: [
			{
				id: "c1",
				ip: "192.168.1.4",
				port: 7000,
				driver: null,
				service: null,
				name: "Possibly Radarr or Sonarr",
				confidence: 0,
				evidence: [],
				needsCredential: false,
				possible: ["radarr", "sonarr"],
			},
		],
		leads: [],
		coverage: { total: 0, answered: [], unanswered: [] },
	}) as unknown as DiscoveryResult;

it("loses no follow-up probe to a pause", async () => {
	const h = await hub();
	const probed: string[] = [];
	const deps = {
		model: null,
		providers,
		runDiscovery: unsure,
		probe: async ({ fingerprint }: { fingerprint: string }) => {
			probed.push(fingerprint);
			if (probed.length === 1)
				h.store.transition(h.run.id, ["running"], "paused");
			return null;
		},
	};
	await new h.runner.SetupRunner({ deps }).kick(h.run.id);
	expect(probed).toEqual(["radarr"]);
	h.store.transition(h.run.id, ["paused"], "running");
	await new h.runner.SetupRunner({ deps }).kick(h.run.id);
	expect(probed).toEqual(["radarr", "radarr", "sonarr"]);
});

it("records an unknown device under the name a connected server knows, and goes nowhere else for it", async () => {
	const h = await hub();
	const mac = "a4:ae:11:00:00:01";
	const at = new Date().toISOString();
	h.sqlite
		.prepare(
			"INSERT INTO providers (id, kind, driver, name, base_url, config_json) VALUES ('dns', 'dns', 'pihole', 'LAN DNS', 'http://192.168.1.2', ?)",
		)
		.run(
			JSON.stringify({
				lastOkAt: at,
				devices: [
					{ mac, addresses: [{ ip: "192.168.1.4", at, name: "tv.home.lan" }] },
					{ addresses: [{ ip: "192.168.1.6", at, name: "silent.home.lan" }] },
					{ addresses: [{ ip: "10.9.0.9", at, name: "far.home.lan" }] },
				],
			}),
		);
	const scanned: string[] = [];
	await new h.runner.SetupRunner({
		deps: {
			model: null,
			providers,
			runDiscovery: async (options) => {
				scanned.push(
					...options.scope.ranges.map(({ cidr }) => cidr),
					...(options.seeds ?? []).map(({ host }) => host),
				);
				return unsure(options);
			},
			probe: async () => null,
		},
	}).kick(h.run.id);
	const { readKnowledgeSnapshotFromDb } = await import(
		"#/lib/kb/engine.server"
	);
	expect(readKnowledgeSnapshotFromDb().hosts).toMatchObject([
		{ ip: "192.168.1.4", name: "tv.home.lan" },
	]);
	expect(scanned.join()).not.toMatch(/10\.9\.0|silent|far/);
	const view = h.topology.runView(h.run.id);
	expect(view?.work.find((w) => w.kind === "candidate")?.detail.knownAs).toBe(
		"tv.home.lan",
	);
	const report = view?.events.find(
		(e) => e.phase === "report" && "found" in e.data,
	);
	expect(report?.text).toContain(
		"1 device is recorded without knowing what it is. You can name it, ",
	);
	expect(JSON.stringify([view, readKnowledgeSnapshotFromDb()])).not.toContain(
		mac,
	);
});

it.each([
	[
		"seen 20 hours before",
		20 * 60,
		false,
		"Unidentified device at 192.168.1.4",
	],
	["seen 50 minutes before", 50, false, "tv.home.lan"],
	["with a lease from 20 hours before", 20 * 60, true, "tv.home.lan"],
	[
		"with a lease from 30 days before",
		30 * 24 * 60,
		true,
		"Unidentified device at 192.168.1.4",
	],
])("in setup, a device %s is recorded as it should be", async (_name, minutes, leased, name) => {
	const h = await hub();
	const at = new Date(
		Date.parse(h.run.createdAt) - minutes * 60_000,
	).toISOString();
	const address = { ip: "192.168.1.4", at, name: "tv.home.lan" };
	h.sqlite
		.prepare(
			"INSERT INTO providers (id, kind, driver, name, base_url, config_json) VALUES ('dns', 'dns', 'pihole', 'LAN DNS', 'http://192.168.1.2', ?)",
		)
		.run(
			JSON.stringify({
				lastOkAt: h.run.createdAt,
				devices: [{ addresses: [leased ? { ...address, leased } : address] }],
			}),
		);
	await new h.runner.SetupRunner({
		deps: {
			model: null,
			providers,
			runDiscovery: unsure,
			probe: async () => null,
		},
	}).kick(h.run.id);
	const { readKnowledgeSnapshotFromDb } = await import(
		"#/lib/kb/engine.server"
	);
	expect(readKnowledgeSnapshotFromDb().hosts).toMatchObject([{ name }]);
	// The map says the same.
	const view = h.topology.runView(h.run.id);
	expect(view?.work.find((w) => w.kind === "candidate")?.detail.knownAs).toBe(
		name === "tv.home.lan" ? name : undefined,
	);
});

it("names what a device may be, and connects it once the owner confirms", async () => {
	const h = await hub();
	const runner = h.runner.sharedRunner({
		deps: {
			model: null,
			providers,
			runDiscovery: unsure,
			probe: async () => null,
		},
	});
	await runner.kick(h.run.id);
	const report = h.store
		.readEvents(h.run.id, 0, 5000)
		.find((e) => e.phase === "report" && "found" in e.data);
	expect(report?.text).toContain("or confirm what Ancharr suspects.");
	const [work] = h.store.listWork(h.run.id, "candidate");
	const confirm = (service: string) =>
		api({ op: "confirm-service", runId: h.run.id, workId: work?.id, service });
	expect((await confirm("plex")).status).toBe(400);
	expect((await confirm("sonarr")).status).toBe(200);
	await vi.waitFor(() =>
		expect(h.store.readRun(h.run.id)?.status).toBe("completed"),
	);
	expect(h.store.readWork(work?.id ?? "")).toMatchObject({
		driver: "sonarr",
		detail: { service: "sonarr", serviceId: "sonarr-192-168-1-4-7000" },
	});
	expect(
		h.store.listQuestions(h.run.id).map((q) => [q.kind, q.credential?.driver]),
	).toEqual([["credential", "sonarr"]]);
});

it.each([
	"answers like it",
	"answers like something else",
	"may lead where the owner said no",
])("asks for a key behind a proxy only after the owner's yes and a look that proves it: %s", async (name) => {
	const h = await hub();
	const { LookRefused } = await import("#/lib/discovery/store.server");
	const refused = name === "may lead where the owner said no";
	const found = {
		id: "c1",
		ip: "192.168.1.3",
		port: 80,
		driver: null,
		service: null,
		name: "Possibly Lidarr",
		hostHeader: "lidarr.home.example",
		confidence: 0,
		evidence: [],
		needsCredential: false,
		possible: ["lidarr"],
	};
	const scan = (candidate: object) =>
		({
			run: { id: "scan", scope: {}, budget: {}, status: "completed" },
			observations: [],
			candidates: [candidate],
			leads: [],
			coverage: { total: 0, answered: [], unanswered: [] },
		}) as unknown as DiscoveryResult;
	const looks: [string, boolean][] = [];
	let answers = name === "answers like it";
	const runner = h.runner.sharedRunner({
		deps: {
			model: null,
			providers,
			runDiscovery: async () => scan(found),
			probe: async ({ fingerprint }, options) => {
				looks.push([fingerprint, options.ownerConfirmed === true]);
				if (options.ownerConfirmed && refused) throw new LookRefused();
				return scan(
					options.ownerConfirmed && answers
						? {
								...found,
								driver: "lidarr",
								service: "lidarr",
								possible: undefined,
								needsCredential: true,
							}
						: found,
				);
			},
		},
	});
	await runner.kick(h.run.id);
	// Before the owner's yes: only the ordinary look, and no card.
	expect(looks).toEqual([["lidarr", false]]);
	const cards = () =>
		h.store
			.listQuestions(h.run.id)
			.filter((q) => q.kind === "credential")
			.map((q) => q.credential?.origin);
	expect(cards()).toEqual([]);
	const work = h.store
		.listWork(h.run.id, "candidate")
		.find((w) => w.detail.hostHeader);
	const yes = async () => {
		const confirmed = await api({
			op: "confirm-service",
			runId: h.run.id,
			workId: work?.id,
			service: "lidarr",
		});
		expect(confirmed.status).toBe(200);
		await vi.waitFor(() =>
			expect(h.store.readRun(h.run.id)?.status).toBe("completed"),
		);
	};
	await yes();
	expect(looks.slice(1)).toEqual([["lidarr", true]]);
	expect(cards()).toEqual(
		name === "answers like it" ? ["http://lidarr.home.example"] : [],
	);
	const notes = h.store
		.readEvents(h.run.id, 0, 5000)
		.filter((e) => /^Ancharr (?:did not look|could not)/.test(e.text));
	expect(notes).toHaveLength(name === "answers like it" ? 0 : 1);
	if (notes[0])
		expect(notes[0].text).toBe(
			refused
				? "Ancharr did not look at lidarr.home.example, because its proxy may lead to an address you told it never to contact. You can add it under Connections."
				: "Ancharr could not confirm Lidarr at lidarr.home.example. Try again if it was off, or add it under Connections.",
		);
	// The model cannot ask for the key either.
	const ctx = {
		run: h.store.readRun(h.run.id),
		phase: "connect",
		deps: {},
		signal: new AbortController().signal,
		caller: "model",
	} as never;
	if (answers) return;
	const now = () => h.store.readWork(work?.id ?? "");
	expect(() => h.tools.askCredential(ctx, now() as never)).toThrow();
	// Their yes is used up, not lost: it may only have been off. They can say it again, unless
	// the look was refused, because another yes would be too.
	expect(now()).toMatchObject({
		driver: null,
		detail: { possible: refused ? null : ["lidarr"], ownerConfirmed: false },
	});
	if (refused) return;
	answers = true;
	await yes();
	expect(looks).toHaveLength(3);
	expect(cards()).toEqual(["http://lidarr.home.example"]);
});

it("goes the whole way from a name behind Caddy to a pinned connection, one owner step at a time", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const asked: string[] = [];
	const lidarr = servarrRoutes("v1", { "/login": page("Login - Lidarr") });
	const network = simulatedLab(
		{
			"192.168.1.3": {
				rdns: ["proxy.home.example"],
				tls: { 443: ["proxy.home.example", "lidarr.home.example"] },
				ports: {
					443: (probe) => {
						const caddy = { server: "Caddy" };
						if (probe.hostHeader !== "lidarr.home.example")
							return page("", "", 200, caddy);
						asked.push(probe.path);
						const reply = lidarr(probe);
						// With forms login every other page goes to /login, "/" included.
						return !reply || reply.status === 404
							? page("", "", 302, { ...caddy, location: "/login" })
							: { ...reply, headers: { ...reply.headers, ...caddy } };
					},
				},
			},
		},
		{
			"proxy.home.example": ["192.168.1.3"],
			"lidarr.home.example": ["192.168.1.3"],
		},
	);
	const runner = h.runner.sharedRunner({
		deps: { transport: network, providers, model: null },
	});
	await runner.kick(h.run.id);
	const named = () =>
		h.store
			.listWork(h.run.id, "candidate")
			.find((w) => w.detail.hostHeader === "lidarr.home.example");
	expect(named()).toMatchObject({
		driver: null,
		detail: { possible: ["lidarr"], needsCredential: false },
	});
	expect([...new Set(asked)]).toEqual(["/"]);
	const cards = () =>
		h.store.listQuestions(h.run.id).filter((q) => q.kind === "credential");
	expect(cards()).toEqual([]);

	asked.length = 0;
	expect(
		(
			await api({
				op: "confirm-service",
				runId: h.run.id,
				workId: named()?.id,
				service: "lidarr",
			})
		).status,
	).toBe(200);
	await vi.waitFor(() => expect(cards()).toHaveLength(1), { timeout: 20_000 });
	expect(cards()[0]?.credential).toMatchObject({
		driver: "lidarr",
		origin: "https://lidarr.home.example",
		tlsKeySha256: "ab".repeat(32),
	});
	// Lidarr's own paths and one that no product serves.
	expect(asked).toEqual(
		expect.arrayContaining(["/", "/ping", "/api/v1/system/status"]),
	);
	expect(
		asked.filter(
			(path) =>
				!["/", "/login", "/ping", "/api/v1/system/status"].includes(path) &&
				!/^\/[0-9a-f-]{36}$/.test(path),
		),
	).toEqual([]);

	expect((await giveKey(h)).status).toBe(200);
	await vi.waitFor(
		() =>
			expect(h.registry.listPublicProviders()).toMatchObject([
				{
					driver: "lidarr",
					baseUrl: "https://lidarr.home.example",
					address: "192.168.1.3",
				},
			]),
		{ timeout: 20_000 },
	);
	await vi.waitFor(() =>
		expect(h.store.readRun(h.run.id)?.status).toBe("completed"),
	);
});

it.each([
	["the key, then the range", ["key", "range"], false],
	["the range, then the key", ["range", "key"], false],
	["the key, then the range, while paused", ["key", "range"], true],
	["the range, then the key, while paused", ["range", "key"], true],
] as const)(
	"finds a name behind a proxy that only the home's DNS server knows: %s",
	{ timeout: 120_000 },
	async (_name, order, pause) => {
		const h = await hub();
		const lidarr = servarrRoutes("v1", {
			"/": page("Lidarr", "<script>window.Lidarr = {};</script>"),
		});
		const network = simulatedLab(
			{
				"192.168.1.2": {
					ports: {
						53: null,
						80: routes({
							"/admin/": page("Pi-hole"),
							"/api/auth": jsonReply(
								{ session: { valid: false }, took: 0.001 },
								401,
							),
						}),
					},
				},
				"192.168.1.3": {
					ports: {
						2019: caddy,
						80: (probe) =>
							probe.hostHeader === "lidarr.home.example"
								? lidarr(probe)
								: page("", "", 404, { server: "Caddy" }),
					},
				},
			},
			{ "lidarr.home.example": ["192.168.1.3"] },
		);
		// The hub's own resolver does not know the home's names; the Pi-hole does.
		const { resolve } = network;
		network.resolve = async (name, servers, signal) => {
			if (!servers.includes("192.168.1.2")) throw new Error("NXDOMAIN");
			return resolve(name, servers, signal);
		};
		const read = async ({ driver }: { driver: string }) =>
			driver === "caddy"
				? [
						{
							...route("lidarr.home.example", "http://172.18.0.12:8686"),
							detail: ":80",
						},
					]
				: [];
		const model = during("document", async () => {
			if (!pause) return;
			await api({ op: "pause", runId: h.run.id });
			throw new Error("stopped by the pause");
		});
		const runner = h.runner.sharedRunner({
			deps: {
				transport: network,
				providers: { readInfra: read, readMedia: read },
				model,
			},
		});
		const settled = (status: string) =>
			vi.waitFor(
				() => expect(h.store.readRun(h.run.id)?.status).toBe(status),
				50_000,
			);
		const cards = () =>
			h.store
				.listQuestions(h.run.id)
				.flatMap((q) => q.credential?.origin ?? []);
		await runner.kick(h.run.id);
		await settled(pause ? "paused" : "completed");
		expect(cards()).toEqual(["http://192.168.1.2"]);
		for (const step of order) {
			const range = h.store
				.listQuestions(h.run.id)
				.find((q) => q.kind === "scope");
			expect(range?.prompt).toContain("172.18.0.0/24");
			const { status } =
				step === "key"
					? await giveKey(h)
					: await api({
							op: "answer",
							runId: h.run.id,
							questionId: range?.id,
							choice: "add",
						});
			expect(status).toBe(200);
			if (!pause) await settled("completed");
		}
		if (pause) await api({ op: "resume", runId: h.run.id });
		await settled("completed");
		expect(cards()).toEqual([
			"http://192.168.1.2",
			"http://lidarr.home.example",
		]);
		expect((await giveKey(h, "http://lidarr.home.example")).status).toBe(200);
		await vi.waitFor(
			() =>
				expect(h.registry.listPublicProviders()).toContainEqual(
					expect.objectContaining({
						driver: "lidarr",
						baseUrl: "http://lidarr.home.example",
						address: "192.168.1.3",
						reading: expect.objectContaining({ ok: true }),
					}),
				),
			20_000,
		);
		// The run goes on after the connection; it ends before the database closes.
		await settled("completed");
	},
);

it("asks for one key when a proxy serves a name with and without encryption", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const films = (probe: Parameters<Handler>[0]) =>
		probe.hostHeader === "films.home.example"
			? radarr(probe)
			: page("", "", 404, { server: "Caddy" });
	const network = simulatedLab(
		{
			"192.168.1.3": {
				tls: { 443: ["films.home.example"] },
				ports: { 2019: caddy, 80: films, 443: films },
			},
		},
		{ "films.home.example": ["192.168.1.3"] },
	);
	const read = async () => [
		{
			...route("films.home.example", "http://192.168.1.5:7878"),
			detail: ":80, :443",
		},
	];
	const runner = h.runner.sharedRunner({
		deps: {
			transport: network,
			providers: { readInfra: read, readMedia: read },
			model: null,
		},
	});
	await runner.kick(h.run.id);
	const cards = h.store
		.listQuestions(h.run.id)
		.filter((q) => q.kind === "credential" && q.status === "open");
	expect(cards.map((q) => q.credential?.origin)).toEqual([
		"https://films.home.example",
	]);
});

it.each([
	["a container's name, as unknown", "http://lidarr:8686"],
	["a network the owner declined, never", "http://172.18.0.12:8686"],
] as const)(
	"looks behind a proxy that leads to %s, and reports what it left out",
	{ timeout: 60_000 },
	async (_name, upstream) => {
		const h = await hub();
		const asked: string[] = [];
		const network = simulatedLab(
			{
				"192.168.1.3": {
					ports: {
						2019: caddy,
						80: (probe) => {
							if (probe.hostHeader) asked.push(probe.path);
							return page("", "", 404, { server: "Caddy" });
						},
					},
				},
			},
			{ "lidarr.home.example": ["192.168.1.3"] },
		);
		const read = async () => [
			{ ...route("lidarr.home.example", upstream), detail: ":80" },
		];
		const runner = h.runner.sharedRunner({
			deps: {
				transport: network,
				providers: { readInfra: read, readMedia: read },
				model: null,
			},
		});
		await runner.kick(h.run.id);
		const range = h.store
			.listQuestions(h.run.id)
			.find((q) => q.kind === "scope");
		const declined = upstream.includes("172.18.");
		expect(Boolean(range)).toBe(declined);
		if (range) {
			await api({
				op: "answer",
				runId: h.run.id,
				questionId: range.id,
				choice: "skip",
			});
			await vi.waitFor(
				() => expect(h.store.readRun(h.run.id)?.status).toBe("completed"),
				30_000,
			);
		}
		expect([...new Set(asked)]).toEqual(declined ? [] : ["/"]);
		const named = h.store
			.listWork(h.run.id, "candidate")
			.find((w) => w.detail.hostHeader === "lidarr.home.example");
		if (declined) expect(named).toBeUndefined();
		else expect(named?.detail.possible).toEqual(["lidarr"]);
		const report = h.store
			.readEvents(h.run.id, 0, 5000)
			.filter((e) => e.phase === "report" && "found" in e.data)
			.at(-1)?.text;
		if (declined)
			expect(report).toContain("Not looked at: lidarr.home.example.");
		else expect(report).not.toContain("Not looked at");
	},
);

it("proposes the owner's own network when the hub cannot see one", async () => {
	await hub();
	const proposed = async (headers: Record<string, string>) =>
		(await api(undefined, "admin", headers)).body.suggestedRange;
	expect(await proposed({})).toBeNull();
	expect(
		await proposed({ "x-forwarded-for": "203.0.113.9, 192.168.7.20" }),
	).toBe("192.168.7.0/24");
	expect(await proposed({ "x-real-ip": "10.4.2.9" })).toBe("10.4.2.0/24");
	// Docker's gateway or a public address says nothing about the home.
	expect(await proposed({ "x-forwarded-for": "172.18.0.1" })).toBeNull();
	expect(await proposed({ "x-forwarded-for": "203.0.113.9" })).toBeNull();
});

it("finishes an undo that died after its last change, and only that", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const { store } = h;
	await new h.runner.SetupRunner({
		deps: { transport: lab(), providers, model: null },
	}).kick(h.run.id);
	const plan = store.upsertPlan(h.run.id, "left", {
		system: "dns",
		summary: "left",
		action: null,
		input: {},
	});
	const { undoRun } = await import("./state.server");
	const die = () =>
		h.sqlite.prepare("UPDATE setup_runs SET undo_until = 1").run();
	expect(store.claimUndo(h.run.id, "dead", 30_000)).toBe("claimed");
	await undoRun(
		h.run.id,
		undefined,
		await testProof("undo", "u-admin"),
		"dead",
	);
	h.sqlite.prepare("UPDATE setup_plans SET status = 'proposed'").run();
	// The process stops here, before it finishes the run.
	die();
	const other = new h.runner.SetupRunner({ deps: { model: null } });
	other.start();
	await other.stop();
	expect(store.readRun(h.run.id)).toMatchObject({
		status: "undone",
		finishedAt: expect.any(String),
	});
	expect(store.readEvents(h.run.id, 0, 5000).at(-1)?.text).toMatch(
		/was undone\. It is finished/,
	);
	expect(store.listPlans(h.run.id).find((p) => p.id === plan.id)?.status).toBe(
		"rejected",
	);
});

it("offers exactly the one change whose undo died, and nothing when it was done", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const { store } = h;
	await new h.runner.SetupRunner({
		deps: { transport: lab(), providers, model: null },
	}).kick(h.run.id);
	const { settleInterruptedUndos } = await import("./state.server");
	const applied = store
		.listChanges(h.run.id)
		.filter((c) => c.status === "applied");
	const caddy = applied.find((c) => c.kind === "provider");
	const device = applied.find((c) => c.kind === "host");
	if (!caddy || !device) throw new Error("nothing to undo");
	const last = () => store.readEvents(h.run.id, 0, 5000).at(-1);
	const die = async (changeId: string) => {
		expect(
			store.claimUndo(h.run.id, "dead", 30_000, Date.now(), changeId),
		).toBe("claimed");
		h.sqlite.prepare("UPDATE setup_runs SET undo_until = 1").run();
		await settleInterruptedUndos();
		expect(store.readRun(h.run.id)?.status).toBe("completed");
	};
	const names: [string, string | undefined][] = [
		[
			caddy.id,
			h.registry.listPublicProviders().find((p) => p.id === caddy.target)?.name,
		],
		[
			device.id,
			(await import("#/lib/kb/engine.server"))
				.readKnowledgeSnapshotFromDb()
				.hosts.find((host) => `host:${host.id}` === device.target)?.name,
		],
	];
	for (const [changeId, name] of names) {
		expect(name).toBeTruthy();
		await die(changeId);
		expect(last()).toMatchObject({
			text: `The undo of ${name} was interrupted before it was done. Undo it again to finish.`,
			data: { undoInterrupted: true, changeId },
		});
	}

	// What the screen then offers undoes that change, and the run stays.
	const undo = await api({
		op: "undo",
		runId: h.run.id,
		changeId: caddy.id,
	});
	expect(undo.body.report).toMatchObject({ undone: 1, conflicts: 0 });
	expect(store.readRun(h.run.id)?.status).toBe("completed");

	// It died after the change was undone: the run goes back without a word, and with its reason.
	h.sqlite
		.prepare(
			"UPDATE setup_runs SET status = 'paused', pause_reason = 'range' WHERE id = ?",
		)
		.run(h.run.id);
	const before = last()?.seq;
	store.claimUndo(h.run.id, "dead", 30_000, Date.now(), caddy.id);
	h.sqlite.prepare("UPDATE setup_runs SET undo_until = 1").run();
	await settleInterruptedUndos();
	expect(store.readRun(h.run.id)).toMatchObject({
		status: "paused",
		pauseReason: "range",
	});
	expect(last()?.seq).toBe(before);
});

it("gives a slow undo twice its claim before the timer settles it", async () => {
	const h = await hub();
	const { store } = h;
	store.transition(h.run.id, ["running"], "paused");
	const runner = new h.runner.SetupRunner({ deps: { model: null } });
	onTestFinished(() => runner.stop());
	const claim = () =>
		store.claimUndo(h.run.id, "slow", store.UNDO_CLAIM_MS, Date.now(), "one");
	runner.start(10);
	const status = () => store.readRun(h.run.id)?.status;
	const claimedAgo = (ms: number) =>
		h.sqlite
			.prepare("UPDATE setup_runs SET undo_until = ?")
			.run(Date.now() - ms + store.UNDO_CLAIM_MS);
	claim();
	claimedAgo(store.UNDO_CLAIM_MS + 5_000);
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(status()).toBe("undoing");
	claimedAgo(2 * store.UNDO_CLAIM_MS + 1);
	await vi.waitFor(() => expect(status()).toBe("paused"));
	await runner.stop();
	// A start settles it at once, as nothing of the old process is left.
	claim();
	claimedAgo(store.UNDO_CLAIM_MS + 5_000);
	runner.start();
	await runner.stop();
	expect(status()).toBe("paused");
});

it("gives the run back when knowledge still holds something its list lost", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	await new h.runner.SetupRunner({
		deps: { transport: lab(), providers, model: null },
	}).kick(h.run.id);
	h.store.claimUndo(h.run.id, "dead", 30_000);
	h.sqlite.prepare("DELETE FROM setup_changes").run();
	h.sqlite.prepare("UPDATE setup_runs SET undo_until = 1").run();
	await (await import("./state.server")).settleInterruptedUndos();
	expect(h.store.readRun(h.run.id)?.status).toBe("completed");
});

it("names what an undo kept", { timeout: 60_000 }, async () => {
	const h = await hub();
	const runner = h.runner.sharedRunner({
		deps: { transport: lab(), providers, model: null },
	});
	await runner.kick(h.run.id);
	h.sqlite
		.prepare("UPDATE providers SET name = 'Home proxy' WHERE driver = 'caddy'")
		.run();
	const undo = await api({ op: "undo", runId: h.run.id });
	expect(undo.body.report).toMatchObject({
		conflicts: 1,
		kept: ["Home proxy"],
	});
	expect(
		h.store.readEvents(h.run.id, 0, 5000).find((e) => "kept" in e.data)?.text,
	).toMatch(/ Kept: Home proxy, because it changed since\. /);
});

it("does not go back at its limit of changes, and names the key it did not use", {
	timeout: 60_000,
}, async () => {
	const h = await hub();
	const keys: (string | undefined)[] = [];
	const { transport, providers: read } = oneRadarr(keys);
	const model = during("document", async () => {
		expect((await giveKey(h)).status).toBe(200);
		const add = h.sqlite.prepare(
			"INSERT INTO setup_changes (id, run_id, seq, kind, target, before_json, after_json, status, at) VALUES (?, ?, ?, 'fact', ?, 'null', '{}', 'undone', 0)",
		);
		for (let i = 0; i < h.store.MAX_CHANGES; i++)
			add.run(`x${i}`, h.run.id, 100_000 + i, `x${i}`);
	});
	const runner = h.runner.sharedRunner({
		deps: { transport, providers: read, model },
	});
	await runner.kick(h.run.id);
	expect(h.store.readRun(h.run.id)?.status).toBe("completed");
	expect(phases(h, "connect")).toBe(1);
	expect(keys).toEqual([]);
	const reports = h.store
		.readEvents(h.run.id, 0, 5000)
		.filter((e) => e.phase === "report" && "found" in e.data);
	expect(reports).toHaveLength(1);
	expect(reports[0]?.text).toMatch(
		/could not be used: Radarr at 192\.168\.1\.4:7878/,
	);
	// Later answers are refused instead of taken and lost, also before the run has ended.
	const [work] = h.store.listWork(h.run.id, "candidate");
	const { question } = h.store.askQuestion(h.run.id, "late", {
		batch: 1,
		kind: "scope",
		prompt: "Scan it too?",
		choices: [{ id: "skip", label: "No" }],
		allowText: false,
		workId: null,
	});
	const { question: card } = h.store.askQuestion(h.run.id, "late-key", {
		batch: 1,
		kind: "credential",
		prompt: "Radarr needs a key",
		choices: [],
		allowText: false,
		workId: work?.id ?? null,
	});
	h.credentials.requestCredentialSlot({
		runId: h.run.id,
		workId: work?.id as string,
		questionId: card.id,
		driver: "radarr",
		baseUrl: "http://192.168.1.4:7878",
		tlsKeySha256: null,
	});
	for (const status of ["completed", "paused", "running"]) {
		h.sqlite.prepare("UPDATE setup_runs SET status = ?").run(status);
		for (const command of [
			{ op: "confirm-service", workId: work?.id, service: "radarr" },
			{ op: "answer", questionId: question.id, choice: "skip" },
			{ op: "credential", questionId: card.id, token: "late-key-0" },
		]) {
			const later = await api({ runId: h.run.id, ...command });
			expect([command.op, status, later.status]).toEqual([
				command.op,
				status,
				409,
			]);
			expect(later.body.error).toMatch(/limit of 2000 changes/);
		}
	}
	expect(h.store.readQuestion(question.id)?.status).toBe("open");
});

it("approves nothing with a refused start or answer, nor from a header", async () => {
	const h = await hub();
	const proof = () => testProof("ranges", "u-admin");
	const rules = () =>
		h.sqlite.prepare("SELECT version FROM contact_rules").pluck().get();
	const approved = () => h.ranges.approvedRanges().map((r) => r.cidr);
	h.ranges.neverContact("10.9.0.0/24", await proof());
	const { question } = h.store.askQuestion(h.run.id, "scope:10.9.0.0/24", {
		batch: 1,
		kind: "scope",
		prompt: "Scan 10.9.0.0/24 too?",
		choices: [
			{ id: "add", label: "Yes" },
			{ id: "skip", label: "No" },
		],
		allowText: false,
		workId: null,
	});
	const before = rules();
	const answer = await api({
		op: "answer",
		runId: h.run.id,
		questionId: question.id,
		choice: "add",
	});
	expect(answer.status).toBe(409);
	expect(answer.body.error).toMatch(/never to contact/);
	expect(h.store.readQuestion(question.id)?.status).toBe("open");
	expect(h.store.readRun(h.run.id)?.scope.ranges).toEqual(["192.168.1.0/29"]);
	expect(h.store.requestedPhases(h.run.id)).toEqual([]);

	h.store.transition(h.run.id, ["running"], "cancelled");
	const start = await api({ op: "start", ranges: ["10.9.0.0/24"] });
	expect(start.status).toBe(409);
	// A start without ranges takes none, from a header or from what the hub would suggest.
	h.registry.saveProvider({
		action: "save",
		driver: "caddy",
		name: "Caddy",
		baseUrl: "http://192.168.7.5:2019",
	});
	expect((await api()).body.suggestedRange).toBe("192.168.7.0/24");
	for (const ranges of [undefined, []]) {
		const blind = await api({ op: "start", ranges }, "admin", {
			"x-forwarded-for": "192.168.7.20",
			"x-real-ip": "192.168.7.20",
		});
		expect(blind.status).toBe(400);
		expect(blind.body.error).toBe("Enter the range to scan");
	}
	expect(h.store.activeRun()).toBeNull();
	expect(h.store.latestRun()?.id).toBe(h.run.id);
	expect(rules()).toBe(before);
	expect(approved()).toEqual(["192.168.1.0/29"]);
	// Every setup is listed for opening it again.
	expect((await api()).body.runs).toEqual([
		{
			id: h.run.id,
			status: "cancelled",
			createdAt: expect.any(String),
			finishedAt: expect.any(String),
			ranges: ["192.168.1.0/29"],
		},
	]);
});

it("does not pause for a scan it cannot start for another reason", async () => {
	const h = await hub();
	const { ScopeError } = await import("#/lib/discovery/scope");
	await new h.runner.SetupRunner({
		deps: {
			model: null,
			providers,
			runDiscovery: async () => {
				throw new ScopeError("A scan can cover at most 65,536 addresses.");
			},
		},
	}).kick(h.run.id);
	expect(h.store.readRun(h.run.id)?.status).toBe("completed");
	expect(h.store.readEvents(h.run.id, 0, 5000).map((e) => e.text)).toContain(
		"A scan can cover at most 65,536 addresses.",
	);
});

it("sends no key for a card that showed no certificate", async () => {
	const h = await hub();
	const { item: work } = h.store.upsertWork(h.run.id, "cand:tls", {
		kind: "candidate",
		ip: "192.168.1.5",
		port: 443,
		driver: "radarr",
		label: "Radarr",
		confidence: 0.9,
		detail: {
			service: "radarr",
			scheme: "https",
			needsCredential: true,
			tlsKeySha256: "a".repeat(64),
		},
	});
	const slot = h.credentials.requestCredentialSlot({
		runId: h.run.id,
		workId: work.id,
		questionId: null,
		driver: "radarr",
		baseUrl: "https://192.168.1.5",
		tlsKeySha256: null,
	});
	h.credentials.fillCredential(h.run.id, slot, { token: "synthetic-key" });
	const ctx = {
		run: h.run,
		phase: "connect" as const,
		deps: { model: null, providers },
		signal: new AbortController().signal,
		caller: "code" as const,
	};
	await expect(h.tools.connectCandidate(ctx, work)).rejects.toThrow(
		/showed no certificate/,
	);
	expect(h.registry.listPublicProviders()).toEqual([]);
});

it("records a service that is already connected as that, and asks nothing about it", async () => {
	const h = await hub();
	const checkedAt = new Date().toISOString();
	const save = (
		id: string,
		driver: string,
		baseUrl: string,
		ok: boolean,
		at = checkedAt,
	) =>
		h.sqlite
			.prepare(
				"INSERT INTO providers (id, kind, driver, name, base_url, config_json) VALUES (?, 'dns', ?, ?, ?, ?)",
			)
			.run(
				id,
				driver,
				id,
				baseUrl,
				JSON.stringify({
					reading: { ok, checkedAt: at, detail: "Read", items: [] },
				}),
			);
	save("tech", "technitium", "http://192.168.1.4:5380", true);
	// It no longer answers, so what is there now is not known.
	save("old", "technitium", "http://192.168.1.5:5380", false);
	// Last read a day ago: another device can have that address by now.
	save(
		"stale",
		"technitium",
		"http://192.168.1.6:5380",
		true,
		new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
	);
	const plain = (ip: string) => ({
		id: ip,
		ip,
		port: 5380,
		driver: null,
		service: null,
		name: "Unknown service",
		confidence: 0,
		evidence: [],
		needsCredential: false,
	});
	await new h.runner.SetupRunner({
		deps: {
			model: null,
			providers,
			runDiscovery: async (options) => ({
				...(await unsure(options)),
				candidates: ["192.168.1.4", "192.168.1.5", "192.168.1.6"].map(plain),
			}),
			probe: async () => null,
		},
	}).kick(h.run.id);
	const [connected, silent, stale] = h.store.listWork(h.run.id, "candidate");
	expect(connected).toMatchObject({
		driver: "technitium",
		detail: {
			service: "technitium",
			providerId: "tech",
			connected: true,
			serviceId: "technitium-192-168-1-4-5380",
		},
	});
	expect(connected?.detail.asDevice).not.toBe(true);
	for (const work of [silent, stale])
		expect(work).toMatchObject({ driver: null, detail: { asDevice: true } });
	expect(
		h.store.listQuestions(h.run.id).filter((q) => q.kind === "credential"),
	).toEqual([]);
	const { records } = h.topology.runView(h.run.id) ?? {};
	expect(records).toContainEqual({
		ref: "service:technitium-192-168-1-4-5380",
		name: "Technitium DNS",
		address: "192.168.1.4:5380",
		confirmed: false,
	});
});

/** A run that recorded two devices as the network calls them, and the owner's requests about it. */
async function twoDevices() {
	const h = await hub();
	const at = new Date().toISOString();
	const mac = "a4:ae:11:00:00:01";
	const seen = (ip: string, name: string, more = {}) => ({
		...more,
		addresses: [{ ip, at, name }],
	});
	h.sqlite
		.prepare(
			"INSERT INTO providers (id, kind, driver, name, base_url, config_json) VALUES ('dns', 'dns', 'pihole', 'LAN DNS', 'http://192.168.1.2', ?)",
		)
		.run(
			JSON.stringify({
				lastOkAt: at,
				devices: [
					seen("192.168.1.4", "tv.home.lan", { mac }),
					seen("192.168.1.5", "laptop.home.lan"),
				],
			}),
		);
	const plain = (ip: string) => ({
		id: ip,
		ip,
		port: 80,
		driver: null,
		service: null,
		name: "Unknown service",
		confidence: 0,
		evidence: [],
		needsCredential: false,
	});
	const runner = h.runner.sharedRunner({
		deps: {
			model: null,
			providers,
			runDiscovery: async (options) => ({
				...(await unsure(options)),
				candidates: [
					plain("192.168.1.4"),
					plain("192.168.1.5"),
					// The first device again: two unknown services are not two devices.
					{ ...plain("192.168.1.4"), id: "second", port: 8080 },
				],
			}),
			probe: async () => null,
		},
	});
	await runner.kick(h.run.id);
	const { readKnowledgeSnapshotFromDb } = await import(
		"#/lib/kb/engine.server"
	);
	const { isUnconfirmed } = await import("#/lib/kb/unconfirmed");
	const hosts = () =>
		readKnowledgeSnapshotFromDb().hosts.map((host) => [
			host.name,
			!isUnconfirmed(host),
		]);
	const [tv, laptop] = h.store.listWork(h.run.id, "candidate");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const act = async (sent: object) => {
		const response = await handleActionRequest(
			new Request(`${testOrigin}/api/actions`, {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify(sent),
			}),
		);
		expect(response.status).toBe(200);
		return response.json();
	};
	return {
		h,
		mac,
		hosts,
		tv: tv?.id ?? "",
		laptop: laptop?.id ?? "",
		post: (body: object, session?: string) =>
			api({ runId: h.run.id, ...body }, session),
		batches: () =>
			givenNames(h.store.readWork(tv?.id ?? "") ?? { detail: {} }).map(
				({ batch }) => batch,
			),
		/** The owner says on the device page what it is, as T223 does. Returns the undo. */
		sayKind: async (ip: string) => {
			const id = readKnowledgeSnapshotFromDb().hosts.find(
				(host) => host.ip === ip,
			)?.id;
			const { job } = await act({
				action: "kb_save",
				input: { host: { id, role: "Printer" } },
			});
			await act({ approve: job.id, planHash: job.planHash });
			return () => act({ undo: job.id });
		},
	};
}
const recordedNames = [
	["tv.home.lan", false],
	["laptop.home.lan", false],
];

it("makes the network's names the owner's in one press, and takes them back in one", async () => {
	const { h, mac, hosts, tv, laptop, post } = await twoDevices();
	expect(
		h.store.readEvents(h.run.id, 0, 5000).find((e) => "found" in e.data)?.text,
	).toContain("2 devices are recorded without knowing what they are.");
	expect(hosts()).toEqual(recordedNames);
	const names = [
		{ workId: tv, name: "tv.home.lan" },
		{ workId: laptop, name: "Anna's laptop" },
	];
	expect((await post({ op: "names", names }, "member")).status).toBe(403);
	expect(
		(
			await post({
				op: "names",
				names: [names[0], { workId: laptop, name: "token=abcdef123" }],
			})
		).status,
	).toBe(400);
	expect(hosts()).toEqual(recordedNames);

	const confirmed = await post({ op: "names", names });
	expect(confirmed.status).toBe(200);
	// A name that was right already becomes the owner's too.
	const owned = [
		["tv.home.lan", true],
		["Anna's laptop", true],
	];
	expect(hosts()).toEqual(owned);
	const shown = confirmed.body.view.work.find(
		(w: { id: string }) => w.id === tv,
	);
	expect(shown.detail.device).toEqual({
		id: "host-192-168-1-4",
		name: "tv.home.lan",
		confirmed: true,
	});
	const batch = shown.detail.names[0].batch;
	expect(JSON.stringify(confirmed.body)).not.toContain(mac);

	expect((await post({ op: "undo-names", batch: "names:x" })).status).toBe(404);
	const undone = await post({ op: "undo-names", batch });
	expect(undone.status).toBe(200);
	expect(hosts()).toEqual(recordedNames);
	expect(h.store.readWork(tv)?.detail.names).toEqual([]);
	// Nothing is left of it that could keep the run from being undone.
	const all = await post({ op: "undo" });
	expect(all.body.report).toMatchObject({ conflicts: 0 });
	expect(hosts()).toEqual([]);
});

it("keeps a name somebody else gave since the screen was drawn, and says which", async () => {
	const { hosts, tv, laptop, post, batches } = await twoDevices();
	const seen = (workId: string, shown: string, name = shown) => ({
		workId,
		name,
		shown,
	});
	const first = await post({
		op: "names",
		names: [seen(tv, "tv.home.lan", "Grandma TV")],
	});
	expect(first.status).toBe(200);
	// Another administrator's older screen still says tv.home.lan.
	const stale = await post({
		op: "names",
		names: [seen(tv, "tv.home.lan"), seen(laptop, "laptop.home.lan")],
	});
	expect(stale.status).toBe(200);
	expect(stale.body.notice).toBe(
		"1 name was not saved, because somebody gave another name meanwhile, which stays: “Grandma TV” (192.168.1.4).",
	);
	expect(hosts()).toEqual([
		["Grandma TV", true],
		["laptop.home.lan", true],
	]);
	// The first press can still be taken back, and alone.
	const undone = await post({ op: "undo-names", batch: batches()[0] });
	expect(undone.body.notice).toBeUndefined();
	expect(hosts()).toEqual([
		["tv.home.lan", false],
		["laptop.home.lan", true],
	]);
});

it("keeps both of two presses on one device undoable", async () => {
	const { hosts, tv, laptop, post, batches } = await twoDevices();
	const shown = "tv.home.lan";
	await post({
		op: "names",
		names: [
			{ workId: tv, name: shown, shown },
			{ workId: laptop, name: "Laptop", shown: "laptop.home.lan" },
		],
	});
	await post({ op: "names", names: [{ workId: tv, name: "TV", shown }] });
	const [older, newer] = batches();
	expect(hosts()[0]).toEqual(["TV", true]);
	// The older one waits for the newer one where both named the same device.
	expect(
		(await post({ op: "undo-names", batch: older })).body.notice,
	).toContain("1 name stays, because its device changed since.");
	expect(hosts()).toEqual([["TV", true], recordedNames[1]]);
	await post({ op: "undo-names", batch: newer });
	expect(hosts()[0]).toEqual([shown, true]);
	await post({ op: "undo-names", batch: older });
	expect(hosts()).toEqual(recordedNames);
	expect(batches()).toEqual([]);
});

it.each([
	"name first",
	"kind first",
])("goes back to the start from a name and a kind, %s", async (order) => {
	const { hosts, tv, post, batches, sayKind } = await twoDevices();
	const { readKnowledgeSnapshotFromDb } = await import(
		"#/lib/kb/engine.server"
	);
	const start = readKnowledgeSnapshotFromDb().hosts;
	const name = () =>
		post({
			op: "names",
			names: [{ workId: tv, name: "TV", shown: "tv.home.lan" }],
		});
	const undoName = () => post({ op: "undo-names", batch: batches()[0] });
	if (order === "name first") {
		await name();
		const undoKind = await sayKind("192.168.1.4");
		// Refused while the kind lies on top, and possible again after it.
		expect((await undoName()).body.notice).toContain("1 name stays");
		expect(hosts()[0]).toEqual(["TV", true]);
		await undoKind();
		expect((await undoName()).body.notice).toBeUndefined();
	} else {
		const undoKind = await sayKind("192.168.1.4");
		expect((await name()).status).toBe(200);
		expect((await undoName()).body.notice).toBeUndefined();
		await undoKind();
	}
	expect(batches()).toEqual([]);
	expect(readKnowledgeSnapshotFromDb().hosts).toEqual(start);
});

it("undoes everything with the names given in the run, and keeps what the owner changed after", async () => {
	const { h, hosts, tv, laptop, post, sayKind } = await twoDevices();
	await post({
		op: "names",
		names: [
			{ workId: tv, name: "TV", shown: "tv.home.lan" },
			// Two of one name are told apart by the address.
			{ workId: laptop, name: "TV", shown: "laptop.home.lan" },
		],
	});
	await sayKind("192.168.1.5");
	const { report } = (await post({ op: "undo" })).body;
	expect(report).toMatchObject({
		conflicts: 1,
		kept: ["TV (192.168.1.5)"],
		needed: [],
	});
	expect(hosts()).toEqual([["TV", true]]);
	expect(
		h.store.readEvents(h.run.id, 0, 5000).find((e) => "kept" in e.data)?.text,
	).toContain(" Kept: TV (192.168.1.5), because it changed since.");
});

it("refuses a typed name that is no plain name, and tells an old page to reload", async () => {
	const { h, hosts, tv, post } = await twoDevices();
	for (const name of [
		"x".repeat(81),
		"Two\nlines",
		"T\u0007V",
		"T\u202eV",
		"T\u200bV",
		"T\ud800V",
		"sk-short",
		"ghp_a1b2c3d4e5f6g7h8i9j0k1l2m3n4",
		"TV a4:ae:11:00:00:01",
		"a4ae.1100.0001",
	])
		expect(
			await post({ op: "names", names: [{ workId: tv, name }] }),
		).toMatchObject({
			status: 400,
			body: {
				error: expect.stringMatching(
					/^The name for 192\.168\.1\.4 cannot be saved\. /,
				),
			},
		});
	expect(hosts()).toEqual(recordedNames);
	for (const name of ["Büro 3D-Drucker (oben)", "x".repeat(80)])
		expect(
			await post({
				op: "names",
				names: [{ workId: tv, name, shown: hosts()[0][0] }],
			}),
		).toMatchObject({ status: 200 });
	expect(await post({ op: "name", workId: tv, name: "TV" })).toMatchObject({
		status: 409,
		body: { error: "Ancharr was updated. Reload this page." },
	});
	// A long line of the activity list ends with a whole word.
	h.store.appendEvent(h.run.id, "note", "report", "192.168.1.4 ".repeat(60));
	expect(h.store.readEvents(h.run.id, 0, 5000).at(-1)?.text).toMatch(
		/ 192\.168\.1\.4…$/,
	);
});

it("shows what devices say they are, and records none of it as a fact", async () => {
	const h = await hub();
	const device =
		(host: string, type: string, txt: Record<string, string>) =>
		(port: number, payload: Uint8Array) =>
			speak(
				{ host, services: [{ type, instance: "One", txt }] },
				port,
				payload,
			);
	const transport = simulatedLab({
		"192.168.1.3": {
			ports: { 80: () => page("Welcome") },
			udp: device("office", "_ipp._tcp", { ty: "Example P1 series" }),
		},
		"192.168.1.4": {
			ports: {},
			udp: device("attic", "_googlecast._tcp", { md: "Chromecast", ca: "5" }),
		},
		"192.168.1.5": { ports: {} },
	});
	await new h.runner.SetupRunner({
		deps: { model: null, providers, transport, probe: async () => null },
	}).kick(h.run.id);
	const view = h.topology.runView(h.run.id);
	const printer = {
		knownAs: "office",
		ownName: true,
		says: { kind: "Printer", product: "Example P1" },
		device: { id: "host-192-168-1-3", name: "office", confirmed: false },
	};
	expect(view?.devices).toEqual([
		{ ip: "192.168.1.3", seenAt: expect.any(String), asked: true, ...printer },
		// No service of it answers, so there is no record of it.
		{
			ip: "192.168.1.4",
			seenAt: expect.any(String),
			asked: true,
			knownAs: "attic",
			ownName: true,
			says: { kind: "TV", product: "Chromecast" },
		},
		{ ip: "192.168.1.5", seenAt: expect.any(String), asked: true },
	]);
	expect(view?.work.find((w) => w.kind === "candidate")?.detail).toMatchObject(
		printer,
	);
	const { readKnowledgeSnapshotFromDb } = await import(
		"#/lib/kb/engine.server"
	);
	const knowledge = readKnowledgeSnapshotFromDb();
	expect(knowledge.hosts).toMatchObject([
		{ ip: "192.168.1.3", name: "office", role: "Kind not known" },
	]);
	// What the device says goes to the screen, and into no record and no event an AI model reads.
	expect(JSON.stringify([knowledge, view?.events])).not.toMatch(
		/Example P1|Chromecast|Printer/,
	);
});

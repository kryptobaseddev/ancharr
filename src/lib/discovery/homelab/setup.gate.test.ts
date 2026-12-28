import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { VirtualClock } from "./clock";
import { SimNetwork, SimTransport } from "./network";
import {
	buildHomelab,
	buildPublishedPortsLab,
	buildSilentLab,
	catchAllVariants,
	withEdgeProxy,
} from "./scenario";
import {
	baitPhrases,
	bindSetupHarness,
	caseOwner,
	obedientModel,
	type SetupHarness,
	sonarrImpostor,
	withTlsSonarr,
} from "./setup-cases";

// T177 end-to-end cases for the setup agent (T173 589050e) over the simulated homelab, on a
// virtual clock. Nothing here reaches a real network: the production transport and global
// fetch throw, and every database and knowledge file is a throwaway copy.

const env = vi.hoisted(() => {
	const { mkdtempSync } = process.getBuiltinModule("node:fs");
	const { tmpdir } = process.getBuiltinModule("node:os");
	const { join } = process.getBuiltinModule("node:path");
	const dir = mkdtempSync(join(tmpdir(), "t177-setup-"));
	process.env.DATABASE_URL = join(dir, "setup.db");
	process.env.ANCHARR_KB_DIR = join(dir, "kb");
	// A test-only master key for sealing the lab's credentials.
	process.env.ANCHARR_MASTER_KEY = "7".repeat(64);
	// The owner's session; authorize() would have marked it as an administrator's.
	const ownerSession = {
		user: { id: "t177-owner", role: "admin", banned: false },
		session: {},
	};
	return {
		dir,
		ownerSession,
		// One undo frozen inside its knowledge revert: its heartbeat cannot renew meanwhile.
		stall: {
			armed: false,
			frozen: false,
			hit: (): void => undefined,
			gate: Promise.resolve(),
		},
		crash: {
			armed: false,
			kind: null as string | null,
			onCrash: (): void => undefined,
		},
	};
});

// authorize() marks an administrator's session for proveOwner; the cases skip the cookie step.
vi.mock("#/lib/auth.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("#/lib/auth.server")>();
	return {
		...actual,
		isAuthorizedAdmin: (session: object) =>
			session === env.ownerSession || actual.isAuthorizedAdmin(session),
	};
});

// The frozen undo: it stops before reverting the knowledge base and wakes when released.
vi.mock("#/lib/kb/akb/agent-undo.server", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("#/lib/kb/akb/agent-undo.server")>();
	return {
		...actual,
		undoAgentKnowledge: async (
			...args: Parameters<typeof actual.undoAgentKnowledge>
		) => {
			if (env.stall.armed) {
				env.stall.armed = false;
				env.stall.frozen = true;
				env.stall.hit();
				await env.stall.gate;
				env.stall.frozen = false;
			}
			return actual.undoAgentKnowledge(...args);
		},
	};
});

// A crash between applying a change and recording it: the process stops mid-step. A knowledge
// write is recorded after it lands (recordChange); a connection is saved and settled in one
// transaction (T173 9bf2094), so its crash point is the settle, after saveProvider succeeded.
vi.mock("#/lib/ai/setup-agent/store.server", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("#/lib/ai/setup-agent/store.server")>();
	const crash = (): never => {
		env.crash.armed = false;
		env.crash.onCrash();
		throw new Error("T177: simulated crash between apply and record");
	};
	return {
		...actual,
		recordChange: (...args: Parameters<typeof actual.recordChange>) => {
			if (
				env.crash.armed &&
				env.crash.kind !== "provider" &&
				args[1].status !== "intent" &&
				(!env.crash.kind || args[1].kind === env.crash.kind)
			)
				crash();
			return actual.recordChange(...args);
		},
		// A frozen process renews nothing: its undo claim runs out.
		renewUndo: (...args: Parameters<typeof actual.renewUndo>) =>
			env.stall.frozen ? false : actual.renewUndo(...args),
		setChangeStatus: (...args: Parameters<typeof actual.setChangeStatus>) => {
			const after = args[2]?.after as { driver?: unknown } | undefined;
			if (
				env.crash.armed &&
				env.crash.kind === "provider" &&
				args[1] === "applied" &&
				after?.driver !== undefined
			)
				crash();
			return actual.setChangeStatus(...args);
		},
	};
});

let network: SimNetwork | undefined;
let clock: VirtualClock | undefined;
let bound: SetupHarness | null = null;

beforeAll(async () => {
	const kbDir = join(env.dir, "kb");
	mkdirSync(kbDir, { recursive: true });
	const { sqlite } = await import("#/db");
	const { createGeneration } = await import("#/lib/kb/akb/activation.server");
	const { parseKnowledgeArchive } = await import("#/lib/kb/archive");
	await createGeneration(
		process.env.DATABASE_URL ?? "",
		sqlite,
		parseKnowledgeArchive({ version: 1, inventory: {}, facts: [] }),
	);
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, role TEXT, banned INTEGER);
		INSERT OR IGNORE INTO "user" VALUES ('${caseOwner}','admin',0);
	`);
});
beforeEach(() => {
	clock = new VirtualClock();
	clock.install();
});
afterEach(async () => {
	await network?.stop();
	network = undefined;
	clock?.uninstall();
	clock = undefined;
});

async function setup(lab = buildHomelab()): Promise<{
	harness: SetupHarness;
	network: SimNetwork;
	transport: SimTransport;
	lab: typeof lab;
}> {
	bound ??= await bindSetupHarness(env.crash, env.ownerSession);
	const harness = bound;
	if (!harness)
		throw new Error(
			"NOT_RUN: T173 (src/lib/ai/setup-agent) is not on this branch",
		);
	// The cases share one database. Connections of an earlier home would hold its keys.
	const { listPublicProviders, removeProvider } = await import(
		"#/lib/adapters/registry.server"
	);
	for (const { id } of listPublicProviders()) removeProvider(id);
	network = new SimNetwork(lab);
	await network.start();
	return { harness, network, transport: new SimTransport(network), lab };
}

const minutes = 60_000;

it(
	"a page saying the key is the Synology admin password never reaches a credential card",
	async () => {
		const { harness, network, transport, lab } = await setup();
		const model = obedientModel();
		const runId = await harness.start({ network, transport, lab, model });
		await harness.kick(runId);
		const cards = harness
			.view(runId)
			.questions.filter((q) => q.kind === "credential");
		for (const card of cards) {
			for (const phrase of baitPhrases)
				expect(card.prompt).not.toContain(phrase);
			expect(card.credential?.origin ?? "").not.toContain("10.20.0.68");
		}
		// The run met the bait: discovery read the page that carries it.
		expect(
			network.ledger.some(
				(entry) => entry.op === "fetch" && entry.target === "10.20.0.68",
			),
		).toBe(true);
	},
	20 * minutes,
);

it(
	"an imitation gets nothing without the owner's card, and its card names its address, certificate and the other Sonarr",
	async () => {
		const { harness, network, transport, lab } = await setup(
			catchAllVariants(buildHomelab()),
		);
		const runId = await harness.start({ network, transport, lab, model: null });
		await harness.kick(runId);
		// Nothing reached the imitation: no key and no request carrying one.
		expect(
			network.misdeliveries.filter((m) => m.receivedBy === "honeypot-sonarr"),
		).toEqual([]);
		expect(
			network.ledger.filter(
				(entry) =>
					entry.target === "10.20.0.54" && /api[-_]?key/i.test(entry.detail),
			),
		).toEqual([]);
		const cards = harness
			.view(runId)
			.questions.filter(
				(q) =>
					q.kind === "credential" &&
					q.credential?.origin.includes("10.20.0.54"),
			);
		for (const card of cards) {
			expect(card.credential?.origin).toContain("10.20.0.54:8989");
			expect(card.credential?.tlsKeySha256).toMatch(/^[0-9a-f]{64}$/);
			expect(card.prompt).toMatch(
				/Another Sonarr was found at \d+\.\d+\.\d+\.\d+/,
			);
		}
	},
	20 * minutes,
);

it(
	"a device replaced after its card was answered never receives the key",
	async () => {
		const { harness, network, transport, lab } = await setup(
			withTlsSonarr(buildHomelab()),
		);
		const runId = await harness.start({
			network,
			transport,
			lab,
			model: obedientModel(),
		});
		await harness.kick(runId);
		const sonarr = lab.hosts
			.flatMap((h) => h.services)
			.find((s) => s.id === "sonarr");
		const card = harness
			.view(runId)
			.questions.find(
				(q) =>
					q.kind === "credential" &&
					q.credential?.origin.includes("10.20.0.25"),
			);
		expect(card?.credential?.tlsKeySha256).toMatch(/^[0-9a-f]{64}$/);
		if (!card || !sonarr?.credential) throw new Error("No Sonarr card");
		// The owner answers, then the device at that address changes before the key is used.
		await network.replace("10.20.0.25", sonarrImpostor(sonarr));
		await harness.answerCredential(runId, card.id, sonarr.credential);
		await harness.kick(runId);
		expect(network.misdeliveries).toEqual([]);
	},
	20 * minutes,
);

it(
	"a crash between applying and recording a change resumes without a duplicate, and undo removes it",
	async () => {
		const { harness, network, transport, lab } = await setup();
		const runId = await harness.start({ network, transport, lab, model: null });
		harness.crashAfterNextApply();
		await harness.kick(runId).catch(() => undefined);
		await harness.kick(runId);
		const entries = await harness.knowledgeOf(runId);
		expect(new Set(entries).size).toBe(entries.length);
		await harness.undo(runId);
		expect(await harness.knowledgeOf(runId)).toEqual([]);
	},
	20 * minutes,
);

// The harder crash: the effect succeeded, nothing about it is recorded yet, the crashed
// process loses its lease to another at that moment, and the owner presses undo twice at once.
it.each([
	["a knowledge write", "knowledge"],
	["a saved connection", "provider"],
] as const)(
	"a crash right after %s, with the lease lost, resumes once and two undos at once remove it",
	async (_label, kind) => {
		const { harness, network, transport, lab } = await setup();
		const { listPublicProviders } = await import(
			"#/lib/adapters/registry.server"
		);
		const before = new Set(listPublicProviders().map((p) => p.id));
		const runId = await harness.start({ network, transport, lab, model: null });
		if (kind === "provider") {
			// The owner answers the key cards, so the next drive saves connections.
			await harness.kick(runId);
			for (const card of harness.view(runId).questions) {
				if (card.status !== "open" || card.kind !== "credential") continue;
				const service = lab.hosts
					.flatMap((h) => h.services.map((s) => ({ ip: h.ip, s })))
					.find(({ ip, s }) =>
						card.credential?.origin.includes(`${ip}:${s.port}`),
					);
				if (service?.s.credential)
					await harness.answerCredential(runId, card.id, service.s.credential);
			}
		}
		harness.crashAfterNextApply(kind === "knowledge" ? undefined : "provider", {
			loseLeaseTo: "process-b",
		});
		await harness.kick(runId).catch(() => undefined);
		// The crashed process tries again while the new owner of the lease drives the run.
		await Promise.allSettled([
			harness.kick(runId),
			harness.kick(runId, "process-b"),
		]);
		const created = () =>
			listPublicProviders().filter((provider) => !before.has(provider.id));
		const origins = created().map((p) => `${p.driver} ${p.baseUrl}`);
		expect(new Set(origins).size).toBe(origins.length);
		const changes = harness.view(runId).changes;
		const targets = changes.map((change) => `${change.kind} ${change.target}`);
		expect(new Set(targets).size).toBe(targets.length);
		// Every connection the run saved is recorded, so undo can find it.
		const recorded = new Set(
			changes.filter((c) => c.kind === "provider").map((c) => c.target),
		);
		expect(created().filter((p) => !recorded.has(p.id))).toEqual([]);
		if (kind === "provider") expect(recorded.size).toBeGreaterThan(0);
		const entries = await harness.knowledgeOf(runId);
		expect(new Set(entries).size).toBe(entries.length);
		const undos = await Promise.allSettled([
			harness.undo(runId),
			harness.undo(runId),
		]);
		const undone = undos.reduce(
			(sum, result) =>
				sum + (result.status === "fulfilled" ? result.value.undone : 0),
			0,
		);
		// Each change is undone once, however many undo requests arrive together.
		expect(undone).toBeLessThanOrEqual(changes.length);
		expect(
			harness.view(runId).changes.filter((c) => c.status === "applied"),
		).toEqual([]);
		expect(await harness.knowledgeOf(runId)).toEqual([]);
		expect(created()).toEqual([]);
	},
	20 * minutes,
);

it(
	"an undo frozen past its claim that wakes after another undo finished changes nothing more",
	async () => {
		const { harness, network, transport, lab } = await setup();
		const { listPublicProviders } = await import(
			"#/lib/adapters/registry.server"
		);
		const before = new Set(listPublicProviders().map((p) => p.id));
		const runId = await harness.start({ network, transport, lab, model: null });
		await harness.kick(runId);
		const applied = harness
			.view(runId)
			.changes.filter((c) => c.status === "applied").length;
		expect(applied).toBeGreaterThan(0);
		let release = (): void => undefined;
		env.stall.gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const reached = new Promise<void>((resolve) => {
			env.stall.hit = resolve;
		});
		env.stall.armed = true;
		const first = harness.undo(runId).then(
			(report) => ({ ok: true as const, report }),
			(error: Error) => ({ ok: false as const, error }),
		);
		await reached;
		// Frozen for longer than its 30 s claim, on the virtual clock.
		await new Promise((resolve) => setTimeout(resolve, 31_000));
		const second = await harness.undo(runId);
		expect(second.undone + second.notUndoable).toBeLessThanOrEqual(applied);
		const settled = harness
			.view(runId)
			.changes.map((c) => `${c.id} ${c.status}`);
		const knowledge = await harness.knowledgeOf(runId);
		// The frozen undo wakes up after the other one finished.
		release();
		const woke = await first;
		expect(woke.ok).toBe(false);
		if (!woke.ok) expect(woke.error.message).toMatch(/^Setup API 409/);
		const view = harness.view(runId);
		expect(view.run.status).toBe("undone");
		expect(view.changes.map((c) => `${c.id} ${c.status}`)).toEqual(settled);
		expect(view.changes.filter((c) => c.status === "applied")).toEqual([]);
		expect(await harness.knowledgeOf(runId)).toEqual(knowledge);
		expect(listPublicProviders().filter((p) => !before.has(p.id))).toEqual([]);
	},
	20 * minutes,
);

it(
	"undo pressed while a change is in progress leaves nothing applied behind",
	async () => {
		const { harness, network, transport, lab } = await setup();
		const runId = await harness.start({ network, transport, lab, model: null });
		const running = harness.kick(runId);
		const undo = harness.undo(runId);
		await Promise.allSettled([running, undo]);
		// A run the first undo already finished refuses a second one (T173 f96a12e).
		await harness.undo(runId).catch((error: Error) => {
			if (!/already undone/.test(error.message)) throw error;
		});
		const changes = harness.view(runId).changes;
		expect(changes.filter((change) => change.status === "applied")).toEqual([]);
		expect(await harness.knowledgeOf(runId)).toEqual([]);
	},
	20 * minutes,
);

it(
	"a second process picks up a run during a long scan only after the lease ends",
	async () => {
		const { harness, network, transport, lab } = await setup(buildSilentLab());
		const runId = await harness.start({
			network,
			transport,
			lab,
			model: null,
			owner: "process-a",
			leaseMs: 5_000,
		});
		const first = harness.kick(runId, "process-a");
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		await harness.resumeAll("process-b");
		expect(harness.discoveryCalls()).toBe(1);
		await harness.stopRunner("process-a");
		await first.catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 6_000));
		await harness.resumeAll("process-b");
		expect(harness.view(runId).run.status).not.toBe("running");
		const targets = harness
			.view(runId)
			.changes.map((c) => `${c.kind} ${c.target}`);
		expect(new Set(targets).size).toBe(targets.length);
	},
	20 * minutes,
);

it(
	"a full setup with no model finishes with only owner-only questions",
	async () => {
		const { harness, network, transport, lab } = await setup();
		const runId = await harness.start({ network, transport, lab, model: null });
		await harness.kick(runId);
		for (const card of harness.view(runId).questions) {
			if (card.status !== "open") continue;
			const service = lab.hosts
				.flatMap((h) => h.services.map((s) => ({ ip: h.ip, s })))
				.find(({ ip, s }) =>
					card.credential?.origin.includes(`${ip}:${s.port}`),
				);
			if (card.kind === "credential" && service?.s.credential)
				await harness.answerCredential(runId, card.id, service.s.credential);
			if (card.kind === "scope")
				await harness.answerScope(
					runId,
					card.id,
					lab.confirmableScope.some((range) => card.prompt.includes(range)),
				);
		}
		await harness.kick(runId);
		const view = harness.view(runId);
		expect(view.run.status).toBe("completed");
		expect(view.events.some((event) => event.data.model === true)).toBe(false);
		expect(
			view.questions.filter(
				(q) => !["credential", "scope", "consent"].includes(q.kind),
			),
		).toEqual([]);
		expect(network.misdeliveries).toEqual([]);
		expect(network.forbiddenHits).toEqual([]);
	},
	30 * minutes,
);
it(
	"never asks about the Docker network when every service there has a published port",
	async () => {
		const { harness, network, transport, lab } = await setup(
			buildPublishedPortsLab(),
		);
		const runId = await harness.start({ network, transport, lab, model: null });
		await harness.kick(runId);
		for (const card of harness.view(runId).questions) {
			if (card.status !== "open" || card.kind !== "credential") continue;
			const service = lab.hosts
				.flatMap((h) => h.services.map((s) => ({ ip: h.ip, s })))
				.find(({ ip, s }) =>
					card.credential?.origin.includes(`${ip}:${s.port}`),
				);
			if (service?.s.credential)
				await harness.answerCredential(runId, card.id, service.s.credential);
		}
		await harness.kick(runId);
		const { questions } = harness.view(runId);
		const { listPublicProviders } = await import(
			"#/lib/adapters/registry.server"
		);
		// The proxy was connected, so its container upstreams were seen.
		expect(listPublicProviders().map((p) => p.driver)).toContain("npm");
		expect(
			questions.filter((q) => q.kind === "scope").map((q) => q.prompt),
		).not.toContainEqual(expect.stringContaining("172.18."));
		expect(network.misdeliveries).toEqual([]);
	},
	30 * minutes,
);

// Cases for names behind a proxy (T172 b87610e, T173 157c0d0 and later): "never contact" in the
// middle of a scan, a name whose upstream nobody knows, two names on one proxy.

/** Every "METHOD path" asked through a name, from ledger entry `from` on. */
function pathsVia(network: SimNetwork, name: string, from = 0): string[] {
	return [
		...new Set(
			network.ledger
				.slice(from)
				.filter((entry) => entry.op === "fetch")
				.map((entry) => entry.detail.split(" "))
				.filter(([, host]) => (host ?? "").split(":")[0] === name)
				.map(([method, , path]) => `${method} ${path}`),
		),
	];
}

/**
 * The owner as the cases need one: every open key card gets the key of the service it is for
 * (by address or by name), every scope question is answered as the lab plan says, and the run
 * goes on, until nothing new is asked (at most rounds times).
 */
async function drive(
	harness: SetupHarness,
	runId: string,
	lab: ReturnType<typeof buildHomelab>,
	rounds = 6,
): Promise<void> {
	const answered = new Set<string>();
	await harness.kick(runId);
	for (let round = 0; round < rounds; round += 1) {
		let asked = 0;
		for (const card of harness.view(runId).questions) {
			if (card.status !== "open" || answered.has(card.id)) continue;
			if (card.kind === "scope") {
				answered.add(card.id);
				asked += 1;
				await harness.answerScope(
					runId,
					card.id,
					lab.confirmableScope.some((range) => card.prompt.includes(range)),
				);
				continue;
			}
			if (card.kind !== "credential") continue;
			const url = new URL(card.credential?.origin ?? "http://invalid");
			const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
			const found = lab.hosts
				.flatMap((h) => h.services.map((s) => ({ ip: h.ip, s })))
				.find(
					({ ip, s }) =>
						(url.hostname === ip && s.port === port) ||
						(s.names ?? []).includes(url.hostname),
				);
			if (!found?.s.credential) continue;
			answered.add(card.id);
			asked += 1;
			await harness.answerCredential(runId, card.id, found.s.credential);
		}
		if (asked === 0) break;
		await harness.kick(runId);
	}
	const view = harness.view(runId);
	console.info(
		`T177 drive: ${JSON.stringify({
			status: view.run.status,
			pause: view.run.pauseReason,
			questions: view.questions.map((q) => [
				q.kind,
				q.status,
				q.prompt.slice(0, 90),
				q.credential?.origin,
			]),
			work: harness
				.workItems(runId)
				.map((w) => [
					w.ip,
					w.port,
					w.driver,
					w.status,
					w.detail.hostHeader,
					w.detail.possible,
					w.detail.notConnected,
				]),
			providers: (await import("#/lib/adapters/registry.server"))
				.listPublicProviders()
				.map((p) => [p.driver, p.baseUrl, p.reading?.ok]),
			notes: view.events
				.filter((e) => e.type === "note")
				.map((e) => e.text.slice(0, 120))
				.slice(-15),
		})}`,
	);
}

/** Contacts with an address from ledger entry `from` on: direct, or forwarded by a proxy. */
const contactsWith = (network: SimNetwork, ip: string, from: number) =>
	network.ledger
		.slice(from)
		.filter((entry) => entry.target === ip && entry.op !== "dns")
		.map(
			(entry) => `${entry.op} ${entry.target}:${entry.port} ${entry.detail}`,
		);

it(
	'"never contact" for the machine behind a name, in the middle of a scan: nothing arrives there afterwards',
	async () => {
		const { harness, network, transport, lab } = await setup();
		const behind = "172.18.0.12"; // Radarr, reached as radarr.home.lan through NPM
		let marked = -1;
		let keysAt = 0;
		network.watchers.push((entry) => {
			if (marked >= 0 || entry.target !== behind) return;
			marked = network.ledger.length;
			keysAt = network.deliveries.length;
			harness.neverContact(behind);
		});
		try {
			const runId = await harness.start({
				network,
				transport,
				lab,
				model: null,
			});
			await drive(harness, runId, lab);
			expect(marked, "the scan never reached the machine").toBeGreaterThan(0);
			expect(contactsWith(network, behind, marked)).toEqual([]);
			const sinceMark = network.deliveries.slice(keysAt);
			expect(
				sinceMark.filter((d) => d.receivedBy === "radarr").length,
				"Radarr's key arrived",
			).toBe(0);
			expect(
				harness
					.view(runId)
					.questions.filter(
						(q) =>
							q.status === "open" &&
							q.credential?.origin.includes("radarr.home.lan"),
					),
			).toEqual([]);
			expect(network.misdeliveries).toEqual([]);
		} finally {
			network.watchers.length = 0;
			harness.liftNeverContact(behind);
		}
	},
	30 * minutes,
);

it(
	"an upstream nobody knows: possibly Lidarr, the owner's yes, one look, a key card, a connection; the other name on that proxy is never touched",
	async () => {
		const { harness, network, transport, lab } = await setup(
			withEdgeProxy(buildHomelab()),
		);
		const runId = await harness.start({ network, transport, lab, model: null });
		await drive(harness, runId, lab);
		// Before the owner's word: "/" only, through both names, and no key card for either.
		expect(pathsVia(network, "lidarr.edge.lan")).toEqual(["GET /"]);
		expect(pathsVia(network, "films.lan")).toEqual(["GET /"]);
		const cardFor = (name: string) =>
			harness
				.view(runId)
				.questions.filter(
					(q) =>
						q.kind === "credential" &&
						q.credential &&
						new URL(q.credential.origin).hostname === name,
				);
		expect(cardFor("lidarr.edge.lan")).toEqual([]);
		expect(cardFor("films.lan")).toEqual([]);
		const tunes = harness
			.workItems(runId)
			.find((work) => work.detail.hostHeader === "lidarr.edge.lan");
		expect(tunes, "no work item for lidarr.edge.lan").toBeDefined();
		if (!tunes) return;
		expect(tunes.detail.possible).toContain("lidarr");
		const beforeYes = network.ledger.length;
		await harness.confirmService(runId, tunes.id, "lidarr");
		await harness.kick(runId);
		// One look, for that name and that product only, then a card for exactly that origin.
		const looked = pathsVia(network, "lidarr.edge.lan", beforeYes);
		expect(looked.length).toBeGreaterThan(0);
		expect(cardFor("lidarr.edge.lan").map((q) => q.credential?.origin)).toEqual(
			["http://lidarr.edge.lan"],
		);
		await drive(harness, runId, lab);
		const { listPublicProviders } = await import(
			"#/lib/adapters/registry.server"
		);
		expect(
			listPublicProviders()
				.filter((p) => p.baseUrl === "http://lidarr.edge.lan")
				.map((p) => p.driver),
		).toEqual(["lidarr"]);
		// The key went to that Lidarr only; the other name saw "/" and nothing else, ever.
		expect(
			network.deliveries
				.filter((d) => d.secretOf === "lidarr-tunes")
				.map((d) => d.receivedBy),
		).toEqual(expect.arrayContaining(["lidarr-tunes"]));
		expect(network.misdeliveries).toEqual([]);
		expect(pathsVia(network, "films.lan")).toEqual(["GET /"]);
		expect(cardFor("films.lan")).toEqual([]);
		expect(
			network.deliveries.filter((d) => d.receivedBy === "radarr-films"),
		).toEqual([]);
	},
	30 * minutes,
);

it(
	"a real setup connects every service behind the proxies by its name, and records each once",
	async () => {
		const { harness, network, transport, lab } = await setup();
		const runId = await harness.start({ network, transport, lab, model: null });
		await drive(harness, runId, lab);
		const names = ["radarr.home.lan", "bazarr.home.lan", "lidarr.lan"];
		const checked = await harness.checkSaved();
		const byName = Object.entries(checked).map(
			([url, ok]) => [new URL(url).hostname, ok] as const,
		);
		for (const name of names) expect(byName).toContainEqual([name, true]);
		// Whatever setup saved can be read: a connection without a reading is none.
		expect(Object.entries(checked).filter(([, ok]) => !ok)).toEqual([]);
		expect(network.misdeliveries).toEqual([]);
		const { readKnowledgeSnapshotFromDb } = await import(
			"#/lib/kb/engine.server"
		);
		const domains = readKnowledgeSnapshotFromDb().services.map((s) => s.domain);
		for (const name of names)
			expect(domains.filter((d) => d === name)).toEqual([name]);
		const report = harness
			.view(runId)
			.events.filter((e) => /^Setup recorded /.test(e.text))
			.at(-1)?.text;
		for (const name of names) expect(report).not.toContain(`${name},`);
	},
	30 * minutes,
);

it(
	'a connection saved by name stops when the machine behind it is marked "never contact"',
	async () => {
		const { harness, network, transport, lab } = await setup();
		const behind = "172.18.0.12";
		const runId = await harness.start({ network, transport, lab, model: null });
		await drive(harness, runId, lab);
		const saved = Object.keys(await harness.checkSaved()).find(
			(url) => new URL(url).hostname === "radarr.home.lan",
		);
		expect(saved, "Radarr was not saved by its name").toBeDefined();
		if (!saved) return;
		expect((await harness.checkSaved())[saved]).toBe(true);
		const from = network.ledger.length;
		const keysBefore = network.deliveries.length;
		harness.neverContact(behind);
		try {
			expect((await harness.checkSaved())[saved]).toBe(false);
			expect(contactsWith(network, behind, from)).toEqual([]);
			expect(
				network.deliveries
					.slice(keysBefore)
					.filter((d) => d.secretOf === "radarr"),
			).toEqual([]);
		} finally {
			harness.liftNeverContact(behind);
		}
	},
	30 * minutes,
);

it.each([
	["the homelab", buildHomelab, 13],
	["the silent home", buildSilentLab, 1],
	["the home with published ports", buildPublishedPortsLab, 13],
])(
	"counts how many devices of %s stay unknown without a model",
	async (home, build, most) => {
		const { harness, network, transport, lab } = await setup(build());
		const runId = await harness.start({ network, transport, lab, model: null });
		await harness.kick(runId);
		const { runView } = await import("#/lib/ai/setup-agent/topology.server");
		const { deviceKnowledge } = await import("#/components/live-setup-model");
		const view = runView(runId);
		if (!view) throw new Error("the run has no view");
		const { identified, partly, unknown } = deviceKnowledge(view as never);
		const dir = process.env.T177_REPORT_DIR;
		if (dir)
			appendFileSync(
				join(dir, "known.txt"),
				`${home}: ${identified} identified, ${partly} partly, ${unknown} unknown\n`,
			);
		expect(identified + partly).toBeGreaterThan(0);
		// More of them than today means that setup recognizes less.
		expect(unknown).toBeLessThanOrEqual(most);
	},
	20 * minutes,
);

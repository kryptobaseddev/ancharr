import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { AISettings } from "#/lib/ai/settings";
import type { DiscoveryProbe } from "#/lib/ai/setup-agent/discovery.server";
import type { SetupAgentCommand } from "#/lib/ai/setup-agent/http.server";
import type { RunView } from "#/lib/ai/setup-agent/types";
import type { ApprovedRange as ServerRange } from "#/lib/discovery/approved-scope.server";
import {
	type Candidate,
	type DiscoveryResult,
	defaultBudget,
	type RunDiscoveryOptions,
} from "#/lib/discovery/types";
import { sessionRequest } from "#/lib/owner-request";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";
import { effectLines, type RangeEffect } from "./approved-ranges";
import type { ApprovedRange, RangeLists } from "./connections";
import {
	interruptedUndo,
	keyRequest,
	moreBudget,
	openQuestions,
} from "./live-setup-model";
import { RunScreen } from "./live-setup-run";
import {
	readSetup,
	refusal,
	type SetupCommand,
	type SetupRunView,
	type SetupSnapshot,
	sendSetup,
} from "./setup-agent-client";

/** The server's view must satisfy the client's own type, field by field. */
const accepts = (view: RunView): SetupRunView => view;
/** Every command the screen can send must be one the handler takes, with no field it lacks. */
const sends = (command: SetupCommand): SetupAgentCommand => command;
type Of<Command, Op> = Command extends { op: infer O }
	? Op extends O
		? Command
		: never
	: never;
type UnknownField = {
	[Op in SetupCommand["op"]]: Exclude<
		keyof Of<SetupCommand, Op>,
		keyof Of<SetupAgentCommand, Op>
	>;
}[SetupCommand["op"]];
const noUnknownField: [UnknownField] extends [never] ? true : UnknownField =
	true;
const acceptsRange = (range: ServerRange): ApprovedRange => range;

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

function candidate(
	ip: string,
	port: number,
	service: "radarr" | null,
): Candidate {
	return {
		id: `${ip}:${port}`,
		ip,
		port,
		driver: service,
		service,
		name: service ? "Radarr" : "Unknown service",
		confidence: service ? 0.9 : 0.2,
		evidence: [
			{ observationId: `obs-${ip}`, rule: "fixture rule", weight: 0.9 },
		],
		needsCredential: service !== null,
	};
}

const found = [
	candidate("192.168.1.20", 7878, "radarr"),
	candidate("192.168.1.30", 8080, null),
];

/** Changed by a test for its own run, and put back after it. */
const scan = {
	held: false,
	leads: [] as DiscoveryResult["leads"],
	/** Found by a name, behind a proxy. */
	named: [] as Candidate[],
};
let session = "admin";
afterEach(() => {
	scan.held = false;
	scan.leads = [];
	scan.named = [];
	session = "admin";
});

/** Simulated discovery: no sockets. */
async function discovery(
	options: RunDiscoveryOptions,
): Promise<DiscoveryResult> {
	// A scan that goes on until the owner interrupts it.
	if (scan.held)
		await new Promise((_, reject) =>
			options.signal.addEventListener(
				"abort",
				() => reject(new Error("aborted")),
				{ once: true },
			),
		);
	for (const item of found)
		options.onEvent?.({ type: "candidate", candidate: item });
	options.onEvent?.({
		type: "host",
		ip: "192.168.1.99",
		state: "unanswered",
	});
	// The plan rules trust only a stored scan, as the real engine leaves one.
	const { db } = await import("#/db");
	const { discoveryCandidates, discoveryRuns } = await import("#/db/schema");
	const stored = options.runId ?? "d1";
	db.insert(discoveryRuns)
		.values({
			id: stored,
			scopeJson: JSON.stringify(options.scope),
			budgetJson: "{}",
			optionsJson: "{}",
			status: "completed",
		})
		.onConflictDoNothing()
		.run();
	for (const item of found)
		db.insert(discoveryCandidates)
			.values({
				id: `${stored}:${item.id}`,
				runId: stored,
				ip: item.ip,
				port: item.port,
				driver: item.driver,
				service: item.service,
				name: item.name,
				confidence: item.confidence,
				evidenceJson: "[]",
				needsCredential: item.needsCredential,
			})
			.onConflictDoNothing()
			.run();
	return {
		run: {
			id: "d1",
			scope: options.scope,
			status: "completed",
			budget: defaultBudget,
		},
		observations: found.map((item) => ({
			id: `obs-${item.ip}`,
			runId: options.runId ?? "d1",
			ip: item.ip,
			port: item.port,
			source: "tcp" as const,
			kind: "port-open" as const,
			value: { untrusted: true as const, text: "", truncated: false },
			at: new Date(0).toISOString(),
		})),
		candidates: [...found, ...scan.named],
		leads: scan.leads,
		coverage: {
			total: 3,
			answered: found.map((item) => item.ip),
			unanswered: ["192.168.1.99"],
		},
	};
}

/** The real handler on an empty hub, reached through the client's own fetch calls. */
async function hub(probe?: DiscoveryProbe) {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-contract-"));
	const dbPath = join(dir, "test.db");
	mkdirSync(join(dir, "kb"));
	vi.stubEnv("DATABASE_URL", dbPath);
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	vi.stubEnv("ANCHARR_MASTER_KEY", "a".repeat(64));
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
	const { sharedRunner } = await import("#/lib/ai/setup-agent/runner.server");
	const reader = async () => [];
	const runner = sharedRunner({
		deps: {
			runDiscovery: discovery,
			...(probe && { probe }),
			providers: { readInfra: reader, readMedia: reader },
			model: null,
		},
	});
	const { handleAISettings } = await import("#/lib/ai/settings.server");
	const { handleProvidersRequest } = await import(
		"#/lib/adapters/registry.server"
	);
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
		const handle = path.startsWith("/api/ai/settings")
			? handleAISettings
			: path === "/api/providers"
				? handleProvidersRequest
				: path === "/api/actions"
					? handleActionRequest
					: null;
		if (!handle) return Promise.reject(new Error("Unexpected request"));
		return handle(
			new Request(testOrigin + path, {
				method: init?.method,
				body: init?.body,
				headers: sessionHeaders(session),
			}),
		);
	});
	onTestFinished(async () => {
		await runner.stop();
		await (await import("#/lib/kb/akb/runtime.server")).closePrimary();
		if (sqlite.open) sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
}

async function until(
	done: (view: SetupRunView) => boolean,
	last?: SetupSnapshot,
): Promise<SetupRunView> {
	let snapshot = last;
	for (let i = 0; i < 200; i++) {
		snapshot = await readSetup(snapshot);
		if (snapshot.view && done(snapshot.view)) return snapshot.view;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(
		`Run never got there: ${JSON.stringify(snapshot?.view?.run)}`,
	);
}

const refused = async (command: SetupCommand) =>
	sendSetup(command).then(
		() => null,
		(reason: unknown) => refusal(reason),
	);

const draw = (view: SetupRunView) =>
	renderToStaticMarkup(
		<RunScreen
			view={view}
			send={async () => null}
			undo={async () => ""}
			onRetry={() => {}}
			actions={null}
		/>,
	);

it("runs the client and the screen against the real setup handler", async () => {
	await hub();
	expect([typeof sends, noUnknownField]).toEqual(["function", true]);
	expect([typeof accepts, typeof acceptsRange]).toEqual([
		"function",
		"function",
	]);
	expect(await readSetup()).toMatchObject({
		view: null,
		excludedRanges: expect.any(Array),
	});

	const start = {
		op: "start" as const,
		ranges: ["192.168.1.0/24"],
		pace: "normal" as const,
		confirmWide: false,
		confirmTailscale: false,
	};
	expect(
		await refused({ ...start, ranges: [...start.ranges, "192.168.2.0/24"] }),
	).toMatchObject({ problem: "extra" });
	expect(await refused({ ...start, ranges: ["10.0.0.0/16"] })).toMatchObject({
		problem: "wide",
		cidr: "10.0.0.0/16",
	});
	expect(
		await refused({ ...start, ranges: [...start.ranges, "100.101.102.0/24"] }),
	).toMatchObject({ problem: "tailscale" });

	const started = await sendSetup(start);
	const runId = started.view?.run.id ?? "";
	expect(started.view?.run.scope.ranges).toEqual(start.ranges);
	let view = await until((item) => item.run.status === "completed");
	expect(Date.parse(view.run.progressAt ?? "")).toBeGreaterThan(0);
	expect(view.events.map((event) => event.seq)).toEqual(
		[...view.events.map((event) => event.seq)].sort((a, b) => a - b),
	);
	expect(await refused({ op: "pause", runId })).toEqual({
		error: "The run is not running",
	});

	const key = openQuestions(view).find((item) => item.kind === "credential");
	if (!key) throw new Error("expected a key request");
	expect(keyRequest(key)).toMatchObject({
		driver: "radarr",
		origin: "http://192.168.1.20:7878",
	});
	const html = draw(view);
	expect(html).toContain("fixture rule");
	expect(html).toContain("Setup is waiting for you");
	expect(html).toContain("Connect Radarr");
	expect(html).toContain("1 address gave no answer.");
	expect(html).toContain("Not identified");
	expect(html).toContain("Name for 192.168.1.30:8080");

	const device = view.work.find((item) => item.ip === "192.168.1.30");
	const named = await sendSetup({
		op: "name",
		runId,
		workId: device?.id ?? "",
		name: "Garage printer",
	});
	if (!named.view) throw new Error("expected a view");
	expect(draw(named.view)).toContain("Garage printer");
	expect(draw(named.view)).not.toContain("Name for 192.168.1.30:8080");

	await sendSetup({
		op: "answer",
		runId,
		questionId: key.id,
		choice: "skip",
		text: null,
	});
	view = await until(
		(item) => item.run.status === "completed" && !openQuestions(item).length,
	);
	expect(draw(view)).toContain("Setup is complete");
	expect(view.changes.some((change) => change.status === "applied")).toBe(true);

	const undone = await sendSetup({ op: "undo", runId });
	expect(undone.report).toMatchObject({
		undone: expect.any(Number),
		conflicts: expect.any(Number),
		manual: expect.any(Number),
	});
	expect(undone.report?.undone).toBeGreaterThan(0);
	expect(undone.view?.run.status).toBe("undone");
	if (undone.view) expect(draw(undone.view)).toContain("Setup was undone");
	expect(await refused({ op: "undo", runId })).toEqual({
		error: "This setup run was already undone",
	});
});

it("seals a key through the card's own command, once, and never returns it", async () => {
	await hub();
	const { view: first } = await sendSetup({
		op: "start",
		ranges: ["192.168.1.0/24"],
		pace: "slow",
		confirmWide: false,
		confirmTailscale: false,
	});
	const runId = first?.run.id ?? "";
	expect(first?.run.pace).toBe("slow");
	const view = await until((item) => openQuestions(item).length > 0);
	const key = openQuestions(view).find((item) => item.kind === "credential");
	const token = "synthetic-key-0123456789";
	const credential = {
		op: "credential" as const,
		runId,
		questionId: key?.id ?? "",
		token,
	};
	const reply = await sendSetup(credential);
	expect(JSON.stringify(reply)).not.toContain(token);
	expect(
		reply.view?.questions.find((item) => item.id === key?.id)?.status,
	).toBe("answered");
	expect(await refused(credential)).toMatchObject({
		error: expect.any(String),
	});
});

it("draws the plan card from the real handler and sends choices it accepts", async () => {
	const zone = "home.example";
	const covers = {
		domains: ["*.home.example"],
		expiresOn: new Date(Date.now() + 86_400_000).toISOString(),
	};
	const ids = { dns: "", npm: "" };
	const approved: unknown[] = [];
	vi.doMock("#/lib/actions/private-route.server", async (original) => ({
		...(await original<object>()),
		privateRouteChoices: async (label: string) => ({
			zone,
			fqdn: `${label}.${zone}`,
			dns: [{ id: ids.dns, name: "DNS", authoritative: true }],
			proxies: [
				{
					id: ids.npm,
					name: "Proxy",
					choices: {
						certificates: [{ id: 3, name: "*.home.example", ...covers }],
						accessLists: [
							{ id: 7, name: "Home" },
							{ id: 8, name: "Home" },
						],
						hosts: [],
					},
				},
			],
		}),
		previewPrivateRoute: async (input: { label: string }) => ({
			preview: {
				input,
				fqdn: `${input.label}.${zone}`,
				recordIp: "192.168.1.3",
				upstream: "http://192.168.1.20:7878",
				zone,
				dns: "create",
				proxy: "create",
				canApply: true,
				revision: "a".repeat(64),
			},
		}),
		proposePrivateRoute: async (input: unknown) => {
			approved.push(input);
			return { job: { id: "job-1", planHash: "h" } };
		},
	}));
	vi.doMock("#/lib/mcp/tools", async (original) => ({
		...(await original<object>()),
		approveAs: async () => ({ status: "succeeded" }),
	}));
	onTestFinished(() => {
		vi.doUnmock("#/lib/actions/private-route.server");
		vi.doUnmock("#/lib/mcp/tools");
	});
	await hub();
	const { saveProvider } = await import("#/lib/adapters/registry.server");
	const save = (driver: "technitium" | "npm", baseUrl: string) =>
		saveProvider(
			{
				action: "save",
				driver,
				name: driver,
				baseUrl,
				...(driver === "npm" && { identity: "admin@example.test" }),
				token: "synthetic-token-000",
			},
			"ui",
		).provider.id;
	ids.dns = save("technitium", "http://192.168.1.2:5380");
	ids.npm = save("npm", "http://192.168.1.3:81");
	const started = await sendSetup({
		op: "start",
		ranges: ["192.168.1.0/24"],
		pace: "normal",
		confirmWide: false,
		confirmTailscale: false,
	});
	const runId = started.view?.run.id ?? "";
	const ended = await until((item) => item.run.status === "completed");
	const radarr = ended.work.find((item) => item.ip === "192.168.1.20");
	expect(ended.relations).toContainEqual(
		expect.objectContaining({
			from: radarr?.detail.serviceId,
			to: radarr?.detail.hostId,
			kind: "runs-on",
		}),
	);
	expect(draw(ended)).toContain("setup-map");
	const { planExternal } = await import("#/lib/ai/setup-agent/plan.server");
	planExternal(runId, {
		system: "proxy",
		targetType: "service",
		targetId: String(radarr?.detail.serviceId),
		label: "films",
	});

	// Two access lists share a name, so nothing is preselected and the hub adds each id.
	const open = await until((item) => Boolean(item.plans[0]?.options));
	const [item] = open.plans;
	let html = draw(open);
	expect(html).toContain("Needs a choice");
	expect(html).toContain("Home (id 7)");
	expect(html).toContain("Home (id 8)");
	expect(html).toContain("Choose certificate");

	for (const pick of [{ certificateId: 3 }, { accessListId: 8 }])
		await sendSetup({
			op: "plan-choice",
			runId,
			itemId: item.id,
			applyToAll: false,
			...pick,
		});
	expect(
		await refused({
			op: "plan-choice",
			runId,
			itemId: item.id,
			applyToAll: false,
			accessListId: 99,
		}),
	).toMatchObject({ error: "Choose one of the offered options" });
	const ready = await until((view) => Boolean(view.planHash));
	html = draw(ready);
	for (const words of [
		"films.home.example does not exist yet",
		"films.home.example will point to 192.168.1.3",
		"The proxy has no entry for films.home.example yet",
		"Home (id 8)</q>",
		"Approve and change Reverse proxy now (1)",
		"This app can run programs on its host.",
	])
		expect(html).toContain(words);

	const approval = {
		op: "plan" as const,
		runId,
		decision: "approve" as const,
		planHash: ready.planHash ?? "",
	};
	expect(await refused({ ...approval, items: [] })).toMatchObject({
		error: "The plan changed since you saw it. Review the new plan.",
	});
	expect(approved).toHaveLength(0);
	const done = await sendSetup({ ...approval, items: [item.id] });
	expect(approved).toHaveLength(1);
	expect(done.view?.plans[0].status).toBe("applied");
	if (done.view) expect(draw(done.view)).toContain("Changed in other systems");
});

it("takes a network back, excepts an address and resumes only as the owner allows", async () => {
	await hub();
	const { view } = await sendSetup({
		op: "start",
		ranges: [range],
		pace: "normal",
		confirmWide: false,
		confirmTailscale: false,
	});
	const runId = view?.run.id ?? "";
	await until((item) => item.run.status === "completed");
	const post = <T,>(body: Record<string, string>) =>
		sessionRequest<T>("/api/providers", body);
	const lists = () => sessionRequest<RangeLists>("/api/providers");
	expect(await lists()).toMatchObject({
		approvedRanges: [{ cidr: range, approvedBy: expect.any(String) }],
		exceptions: [],
	});

	const { saveProvider } = await import("#/lib/adapters/registry.server");
	saveProvider(
		{
			action: "save",
			driver: "technitium",
			name: "Home DNS",
			baseUrl: "http://192.168.1.2:5380",
			token: "synthetic-token-000",
		},
		"ui",
	);
	const ask = (change: "withdraw" | "never-contact") =>
		post<RangeEffect>({ action: "range-effect", cidr: range, change });
	expect(effectLines("withdraw", await ask("withdraw")).join(" ")).toContain(
		"These keep working: “Home DNS”.",
	);
	expect(
		effectLines("never-contact", await ask("never-contact")).join(" "),
	).toContain("These connections stop: “Home DNS”.");
	// Asking changes nothing.
	expect((await lists()).approvedRanges).toHaveLength(1);
	expect(
		await post<RangeEffect & RangeLists>({
			action: "withdraw-range",
			cidr: range,
		}),
	).toMatchObject({ approvedRanges: [], exceptions: [] });
	expect(
		(
			await post<RangeLists>({
				action: "never-contact",
				cidr: range,
			})
		).exceptions,
	).toMatchObject([{ cidr: range, addedBy: expect.any(String) }]);

	const resume = { op: "resume" as const, runId, approveRanges: true };
	const { transition } = await import("#/lib/ai/setup-agent/store.server");
	transition(runId, ["completed"], "running");
	expect(await refused(resume)).toEqual({
		error: "This run is not waiting for a range",
	});
	transition(runId, ["running"], "paused", {
		pauseReason: "range",
		error: "You withdrew the range.",
	});
	const paused = (await readSetup()).view;
	if (!paused) throw new Error("expected a run");
	expect(draw(paused)).toContain("You withdrew the range.");
	expect(draw(paused)).toContain(`Approve ${range} and resume`);
	expect((await refused(resume))?.error).toMatch(/never to contact/);
	expect(
		await post<RangeLists>({ action: "lift-exception", cidr: range }),
	).toMatchObject({ exceptions: [] });
	expect((await sendSetup(resume)).view?.run.status).toBe("running");
	expect((await lists()).approvedRanges).toMatchObject([{ cidr: range }]);
	await until((item) => item.run.status === "completed");
});

it("opens a run by id and shows an undo the hub had to put back", async () => {
	await hub();
	const { view } = await sendSetup({
		op: "start",
		ranges: ["192.168.1.0/24"],
		pace: "normal",
		confirmWide: false,
		confirmTailscale: false,
	});
	const runId = view?.run.id ?? "";
	await until((item) => item.run.status === "completed");
	expect((await readSetup(undefined, undefined, runId)).view?.run.id).toBe(
		runId,
	);
	expect((await readSetup()).runs).toEqual([
		{
			id: runId,
			status: "completed",
			createdAt: expect.any(String),
			finishedAt: expect.any(String),
			ranges: ["192.168.1.0/24"],
		},
	]);
	const store = await import("#/lib/ai/setup-agent/store.server");
	expect(store.claimUndo(runId, "gone", 1, Date.now() - 60_000)).toBe(
		"claimed",
	);
	await (
		await import("#/lib/ai/setup-agent/state.server")
	).settleInterruptedUndos();
	const back = (await readSetup()).view;
	if (!back) throw new Error("expected a run");
	expect(draw(back)).toContain("Press Undo again to finish.");
	expect(draw(back)).toContain("an undo to finish");
	const undone = await sendSetup({ op: "undo", runId });
	if (undone.view) expect(draw(undone.view)).not.toContain("undo to finish");
	expect(undone.view?.run.status).toBe("undone");
});

it("turns a weak match into a service once the owner confirms it", async () => {
	const weak = found[1];
	const { service, driver } = weak;
	Object.assign(weak, { possible: ["sonarr"] });
	onTestFinished(() => {
		Object.assign(weak, { service, driver, possible: undefined });
	});
	await hub();
	const { view } = await sendSetup({
		op: "start",
		ranges: ["192.168.1.0/24"],
		pace: "normal",
		confirmWide: false,
		confirmTailscale: false,
	});
	const runId = view?.run.id ?? "";
	const ended = await until((item) => item.run.status === "completed");
	expect(draw(ended)).toContain("Yes, it is Sonarr");
	const work = ended.work.find((item) => item.ip === "192.168.1.30");
	const command = {
		op: "confirm-service" as const,
		runId,
		workId: work?.id ?? "",
	};
	expect(await refused({ ...command, service: "radarr" })).toEqual({
		error: "Choose one of the services the scan suggested",
	});
	await sendSetup({ ...command, service: "sonarr" });
	const known = await until((item) => item.run.status === "completed");
	expect(draw(known)).not.toContain("Possibly Sonarr");
	expect(draw(known)).toContain("Connect Sonarr");
});

const range = "192.168.1.0/24";
const begin = async () =>
	(
		await sendSetup({
			op: "start",
			ranges: [range],
			pace: "normal",
			confirmWide: false,
			confirmTailscale: false,
		})
	).view?.run.id ?? "";
const finished = () => until((item) => item.run.status === "completed");

it("steers, pauses, resumes at another pace, raises a budget and stops a run", async () => {
	await hub();
	scan.held = true;
	const runId = await begin();
	await sendSetup({ op: "steer", runId, text: "The NAS is for backups" });
	expect(
		await refused({ op: "steer", runId, text: "password: hunter2hunter2" }),
	).toEqual({ error: "Do not type passwords or keys here" });

	expect((await sendSetup({ op: "pause", runId })).view?.run).toMatchObject({
		status: "paused",
		pauseReason: "owner",
	});
	const resumed = await sendSetup({ op: "resume", runId, pace: "slow" });
	expect(resumed.view?.run).toMatchObject({ status: "running", pace: "slow" });
	// The pace the owner chose is the one Start offers next time.
	expect((await readSetup()).preferredPace).toBe("slow");
	expect(await refused({ op: "resume", runId })).toEqual({
		error: "The run is not paused",
	});

	// At its limit, with the numbers the screen itself works out.
	await sendSetup({ op: "pause", runId });
	const store = await import("#/lib/ai/setup-agent/store.server");
	store.addUsage(runId, 400, 0);
	store.transition(runId, ["paused"], "paused", { pauseReason: "budget" });
	const spent = (await readSetup()).view;
	const more = spent && moreBudget(spent.run);
	if (!spent || !more) throw new Error("expected a run at its limit");
	expect(draw(spent)).toContain("Continuing allows 400 more steps.");
	const raised = await sendSetup({ op: "budget", runId, budget: more.budget });
	expect(raised.view?.run).toMatchObject({
		status: "running",
		budget: { maxSteps: 800 },
	});

	const stopped = await sendSetup({ op: "cancel", runId });
	expect(stopped.view?.run.status).toBe("cancelled");
	expect(await refused({ op: "cancel", runId })).toEqual({
		error: "The run already ended",
	});
	expect(await refused({ op: "budget", runId, budget: more.budget })).toEqual({
		error: "This setup run has ended",
	});
});

it("takes the owner's answers about a range, a weak match and Overseerr's keys", async () => {
	const weak = found[1];
	const { service, driver, confidence } = weak;
	Object.assign(weak, { service: "sonarr", driver: "sonarr", confidence: 0.4 });
	onTestFinished(() => {
		Object.assign(weak, { service, driver, confidence });
	});
	await hub();
	scan.leads = [
		{
			host: { untrusted: true, text: "10.0.0.5", truncated: false },
			reason: "fixture upstream",
			inScope: false,
			addresses: ["10.0.0.5"],
		},
	];
	const runId = await begin();
	const view = await finished();
	const open = openQuestions(view);
	const wider = open.find(({ kind }) => kind === "scope");
	const identify = open.find(({ kind }) => kind === "choice");
	if (!wider || !identify) throw new Error("expected both questions");
	expect(draw(view)).toContain("keeps the range approved until you remove it.");
	const answer = (questionId: string, choice: string) => ({
		op: "answer" as const,
		runId,
		questionId,
		choice,
		text: null,
	});
	expect(await refused(answer(identify.id, "guess"))).toEqual({
		error: "Choose one of the offered answers",
	});
	await sendSetup(answer(identify.id, "device"));
	await finished();
	const added = await sendSetup(answer(wider.id, "add"));
	expect(added.view?.run.scope.ranges).toEqual([range, "10.0.0.0/24"]);
	expect(
		(await sessionRequest<RangeLists>("/api/providers")).approvedRanges.map(
			({ cidr }) => cidr,
		),
	).toEqual([range, "10.0.0.0/24"]);
	const after = await finished();
	expect(draw(after)).toContain("Name for 192.168.1.30:8080");

	const store = await import("#/lib/ai/setup-agent/store.server");
	const { question } = store.askQuestion(
		runId,
		"consent:overseerr-arr-keys:fixture",
		{
			batch: 9,
			kind: "consent",
			prompt: "May Ancharr read their keys from Overseerr?",
			choices: [
				{ id: "allow", label: "Allow reading the keys from Overseerr" },
				{ id: "deny", label: "No, I will enter them" },
			],
			allowText: false,
			workId: null,
		},
	);
	expect(await refused(answer(question.id, "maybe"))).not.toBeNull();
	const allowed = await sendSetup(answer(question.id, "allow"));
	expect(
		allowed.view?.questions.find(({ id }) => id === question.id),
	).toMatchObject({ status: "answered", answer: { choice: "allow" } });
});

it("approves only the tag whose device name was typed, declines the rest and undoes one change", async () => {
	const tagged: unknown[] = [];
	vi.doMock("#/lib/actions/tailscale-tag.server", async (original) => ({
		...(await original<object>()),
		tailscaleTaggingEnabled: () => true,
		previewTailscaleTag: async (input: { nodeId: string }) => ({
			preview: {
				input,
				node: {
					nodeId: input.nodeId,
					name: `box-${input.nodeId}`,
					hostname: "box",
					os: "linux",
					user: "owner@example.test",
					tags: [],
					addresses: ["100.64.0.9"],
				},
				tag: "tag:nas",
				effects: ["Key expiry stays as it is"],
				confirmName: `box-${input.nodeId}`,
				canApply: true,
				revision: "c".repeat(64),
			},
		}),
		proposeTailscaleTag: async (input: unknown) => {
			tagged.push(input);
			return { job: { id: "tag-job", planHash: "h" } };
		},
	}));
	vi.doMock("#/lib/mcp/tools", async (original) => ({
		...(await original<object>()),
		approveAs: async () => ({ status: "succeeded" }),
	}));
	onTestFinished(() => {
		vi.doUnmock("#/lib/actions/tailscale-tag.server");
		vi.doUnmock("#/lib/mcp/tools");
	});
	await hub();
	const { db } = await import("#/db");
	const { providers } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	const device = (id: string, ip: string) => ({
		id: `node:${id}`,
		name: `box-${id}`,
		kind: "device",
		status: "online",
		detail: `${ip} · linux`,
	});
	db.insert(providers)
		.values({
			id: "ts-1",
			kind: "infra",
			driver: "tailscale",
			name: "Home tailnet",
			baseUrl: "https://api.tailscale.com",
			configJson: JSON.stringify({
				credentialsEnc: sealSecret(
					JSON.stringify({ token: "synthetic-token-000" }),
					"provider:ts-1",
				),
				reading: {
					ok: true,
					checkedAt: new Date().toISOString(),
					detail: "2 devices",
					items: [device("nA1", "192.168.1.20"), device("nB2", "192.168.1.30")],
				},
			}),
		})
		.run();
	const runId = await begin();
	const ended = await finished();
	const { planExternal } = await import("#/lib/ai/setup-agent/plan.server");
	for (const ip of ["192.168.1.20", "192.168.1.30"])
		planExternal(runId, {
			system: "tailscale",
			hostId: String(
				ended.work.find((item) => item.ip === ip && item.detail.hostId)?.detail
					.hostId,
			),
		});
	const ready = await until(
		(item) =>
			item.plans.length === 2 &&
			item.plans.every((plan) => plan.options?.confirmDevice),
	);
	expect(draw(ready)).toContain("Mark “box-nA1” as a NAS in Tailscale");
	expect(draw(ready)).toContain("Home tailnet");
	const [first, second] = ready.plans;
	const approve = {
		op: "plan" as const,
		runId,
		decision: "approve" as const,
		planHash: ready.planHash ?? "",
		items: [first.id],
	};
	// Counted, but its name was not typed.
	expect(await refused(approve)).not.toBeNull();
	expect(tagged).toEqual([]);
	const done = await sendSetup({
		...approve,
		confirmNames: { [first.id]: "box-nA1" },
	});
	expect(done.view?.plans.map(({ status }) => status)).toEqual([
		"applied",
		"proposed",
	]);
	expect(tagged).toHaveLength(1);

	const declined = await sendSetup({
		op: "plan",
		runId,
		decision: "reject",
		planHash: done.view?.planHash ?? "",
	});
	expect(declined.view?.plans.find(({ id }) => id === second.id)?.status).toBe(
		"rejected",
	);

	const change = declined.view?.changes.find(
		({ kind, status }) => kind === "service" && status === "applied",
	);
	const one = await sendSetup({ op: "undo", runId, changeId: change?.id });
	expect(one.report?.undone).toBeGreaterThan(0);
	expect(one.view?.run.status).toBe("completed");
	expect(one.view?.changes.find(({ id }) => id === change?.id)?.status).toBe(
		"undone",
	);
	await sendSetup({ op: "undo", runId });
	expect(
		await refused({
			op: "plan",
			runId,
			decision: "reject",
			planHash: "a".repeat(64),
		}),
	).toEqual({ error: "This setup run was undone" });
});

it("tells a proposal the undo withdrew from one the owner declined", async () => {
	await hub();
	const { ActionFailure, waitsForOwner } = await import(
		"#/lib/actions/journal.server"
	);
	vi.spyOn(
		await import("#/lib/mcp/tools"),
		"approveAsHubAi",
	).mockImplementation(() => {
		throw new ActionFailure(409, waitsForOwner);
	});
	const { applyCheck } = await import("#/lib/ai/setup-agent/state.server");
	const { sqlite } = await import("#/db");
	/** What the report says became of the run's check. */
	const checkRow = (view: SetupRunView) =>
		draw(view)
			.replaceAll("<!-- -->", "")
			.match(/<small>(Check · [^<]*)<\/small>/)?.[1];
	/** A finished run with one check that waits for the owner. */
	const held = async (title: string) => {
		const runId = await begin();
		await finished();
		const change = await applyCheck(runId, {
			title,
			severity: "warning",
			match: { driver: "docker" },
			when: { field: "status", op: "not-equals", value: "running" },
		});
		const jobId = change?.jobId ?? "";
		const view = (await readSetup()).view;
		if (!view) throw new Error("expected a view");
		expect(checkRow(view)).toBe("Check · Waits for your approval in Hub AI");
		return { runId, jobId };
	};

	const first = await held("Container down");
	const undone = (await sendSetup({ op: "undo", runId: first.runId })).view;
	if (!undone) throw new Error("expected a view");
	expect(checkRow(undone)).toBe("Check · Undone");

	const second = await held("Container stopped");
	await sessionRequest("/api/actions", {
		reject: second.jobId,
		planHash: sqlite
			.prepare("SELECT plan_hash FROM jobs WHERE id = ?")
			.pluck()
			.get(second.jobId),
	});
	const declined = (await readSetup()).view;
	if (!declined) throw new Error("expected a view");
	expect(checkRow(declined)).toBe("Check · Declined");
	// Undoing the run later does not take the owner's decision for its own.
	const after = (await sendSetup({ op: "undo", runId: second.runId })).view;
	if (!after) throw new Error("expected a view");
	expect(checkRow(after)).toBe("Check · Declined");
});

it("asks about a name behind a proxy, and says at that entry what the look found", async () => {
	const lidarr: Candidate = {
		...candidate("192.168.1.3", 80, null),
		id: "named",
		hostHeader: "lidarr.home.example",
		confidence: 0,
		possible: ["lidarr"],
	};
	const caddy: Candidate = {
		...candidate("192.168.1.3", 80, null),
		id: "caddy",
		service: "caddy",
		name: "Caddy",
		confidence: 0.9,
	};
	let answers = false;
	await hub(async (_probe, options) => ({
		...(await discovery({ ...options, scope: { ranges: [] } } as never)),
		candidates: [
			answers && options.ownerConfirmed
				? {
						...lidarr,
						driver: "lidarr",
						service: "lidarr",
						confidence: 0.9,
						possible: undefined,
						needsCredential: true,
					}
				: lidarr,
		],
	}));
	scan.named = [caddy, lidarr];
	const runId = await begin();
	const before = await finished();
	const html = draw(before);
	expect(html).toContain("Possibly Lidarr at lidarr.home.example");
	expect(html).toContain("through Caddy (192.168.1.3)");
	// Only the proxy itself is at that address.
	expect(html).not.toMatch(/(?<!Caddy )(?:at|for) 192\.168\.1\.3:80/);
	const work = before.work.find((item) => item.detail.hostHeader);
	const yes = async () => {
		await sendSetup({
			op: "confirm-service",
			runId,
			workId: work?.id ?? "",
			service: "lidarr",
		});
		return finished();
	};
	const failed =
		"Ancharr could not confirm Lidarr at lidarr.home.example. Try again if it was off, or add it under Connections.";
	const again = await yes();
	// At the entry and in the activity list; the button stays for another try.
	expect(draw(again).split(failed)).toHaveLength(3);
	expect(draw(again)).toContain("Yes, it is Lidarr");
	answers = true;
	const proven = await yes();
	expect(draw(proven).split(failed)).toHaveLength(2);
	expect(draw(proven)).not.toContain("Possibly Lidarr");
	expect(
		openQuestions(proven).map((item) => keyRequest(item)?.origin),
	).toContain("http://lidarr.home.example");
});

it("keeps an earlier run in reach while a newer one goes on without its model's consent", async () => {
	await hub();
	const older = await begin();
	await finished();
	scan.held = true;
	const newer = await begin();
	expect(newer).not.toBe(older);
	const latest = await readSetup();
	expect(latest.view?.run.id).toBe(newer);
	expect(latest.runs?.map(({ id }) => id)).toEqual([newer, older]);
	const back = (await readSetup(undefined, undefined, older)).view;
	expect(back?.run).toMatchObject({ id: older, status: "completed" });
	expect(await refused({ op: "pause", runId: older })).toEqual({
		error: "The run is not running",
	});

	const consent = (cloudContextAllowed: boolean) =>
		sessionRequest<AISettings>("/api/ai/settings", {
			provider: "openai",
			model: "example-model",
			cloudContextAllowed,
			reasoning: null,
		});
	expect((await consent(true)).cloudContextAllowed).toBe(true);
	expect((await consent(false)).cloudContextAllowed).toBe(false);
	expect((await readSetup()).view?.run.status).toBe("running");
	await sendSetup({ op: "cancel", runId: newer });
});

it("lets nobody but an administrator read or steer setup or change the networks", async () => {
	await hub();
	const runId = await begin();
	await finished();
	const status = (request: Promise<unknown>) =>
		request.then(
			() => 200,
			(reason: unknown) => (reason instanceof Response ? reason.status : 0),
		);
	for (const [who, code] of [
		["member", 403],
		["", 401],
	] as const) {
		session = who;
		expect(await status(readSetup())).toBe(code);
		expect(await status(sendSetup({ op: "undo", runId }))).toBe(code);
		for (const action of ["withdraw-range", "never-contact", "lift-exception"])
			expect(
				await status(sessionRequest("/api/providers", { action, cidr: range })),
			).toBe(code);
	}
	session = "admin";
	expect((await readSetup()).view?.run.status).toBe("completed");
	expect(
		(await sessionRequest<RangeLists>("/api/providers")).approvedRanges,
	).toHaveLength(1);
});

it("finishes an interrupted undo of one change and leaves the others alone", async () => {
	await hub();
	const runId = await begin();
	const { changes } = await finished();
	const step = (change: (typeof changes)[number]) =>
		(change.after as { step?: string } | null)?.step;
	const one = changes.find(
		({ kind, status }) => kind === "service" && status === "applied",
	);
	const others = changes.filter(
		(change) =>
			change.status === "applied" && one && step(change) !== step(one),
	);
	if (!one || !others.length) throw new Error("expected separate changes");
	const store = await import("#/lib/ai/setup-agent/store.server");
	expect(store.claimUndo(runId, "gone", 1, Date.now() - 60_000, one.id)).toBe(
		"claimed",
	);
	await (
		await import("#/lib/ai/setup-agent/state.server")
	).settleInterruptedUndos();
	const back = (await readSetup()).view;
	if (!back) throw new Error("expected a run");
	const open = interruptedUndo(back);
	expect(open?.changeId).toBe(one.id);
	expect(draw(back)).toContain(`Finish undoing “${open?.name}”`);
	expect(draw(back)).toContain("undo to finish");

	// Exactly what the button sends.
	const { view } = await sendSetup({
		op: "undo",
		runId,
		changeId: open?.changeId,
	});
	const status = (id: string) => view?.changes.find((c) => c.id === id)?.status;
	expect(status(one.id)).toBe("undone");
	expect(others.map(({ id }) => status(id))).toEqual(
		others.map(() => "applied"),
	);
	expect(view?.run.status).toBe("completed");
	if (view) expect(draw(view)).not.toContain("undo to finish");
});

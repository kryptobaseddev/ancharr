import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testOrigin,
	testProof,
} from "#/lib/test-auth";
import type { DockerRestartDeps } from "./docker-restart.server";

const CONTAINER = "abcdef012345";
const FULL_CONTAINER = `${CONTAINER.repeat(5)}abcd`;
const OTHER_CONTAINER = "0123456789ab";
const OTHER_FULL_CONTAINER = `${OTHER_CONTAINER.repeat(5)}0123`;
const ANCHARR_FULL_CONTAINER = "a".repeat(64);
const INGRESS_FULL_CONTAINER = "b".repeat(64);
const READ_ORIGIN = "http://192.168.10.20:2377";
const WRITE_ORIGIN = "https://192.168.10.21:2378";
const READ_TOKEN = "synthetic-read-key-".padEnd(40, "r");
const RESTART_TOKEN = "synthetic-restart-key-".padEnd(40, "w");
const DAEMON = "7c4bb2a5-9f3e-4b1d-8a60-1f2e3d4c5b6a";

interface TestJob {
	id: string;
	planHash: string;
	status: string;
	target: string;
	input: {
		providerId: string;
		containerId: string;
		observed: {
			id: string;
			name: string;
			state: string;
			startedAt: string | null;
		};
	};
	result: {
		outcome?: string;
		guidance?: string;
		observedId?: string;
	} | null;
	steps: { name: string; status: string; resourceId?: string }[];
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

async function proposedJob(response: Promise<Response>): Promise<TestJob> {
	const settled = await response;
	const body = await settled.json();
	expect(settled.status, JSON.stringify(body)).toBe(200);
	return (body as { job: TestJob }).job;
}

function syntheticDocker() {
	const state = {
		container: {
			Id: FULL_CONTAINER,
			Name: "/jellyfin",
			State: {
				Status: "running",
				StartedAt: "2026-12-27T09:00:00.000Z",
				FinishedAt: "0001-01-01T00:00:00Z",
				ExitCode: 0,
				Health: { Status: "healthy" },
			},
			Config: {
				Image: "jellyfin/jellyfin:latest",
				Env: ["API_TOKEN=synthetic-container-secret-do-not-return"],
			},
			RestartCount: 0,
		},
		postStatus: 204,
		postThrows: false,
		applyOnPost: true,
		readFails: false,
		/** Protected containers that were recreated, so their saved IDs are gone. */
		gone: [] as string[],
		postHangs: false,
		holdPost: null as (() => Promise<void>) | null,
		abortedAfterMs: null as number | null,
		postStartedAt: 0,
		/** What GET /info answers on each side. */
		readInfo: () => Response.json({ ID: DAEMON }),
		restartInfo: () => Response.json({ ID: DAEMON }),
		unauthenticatedStatus: 401,
		acceptAnyBearer: false,
		/** The proxy checks the key for reading, but lets these restarts through to Docker. */
		openRestart: null as "no key" | "any key" | null,
		/** The proxy refuses restarts of containers that are not on its own list, before any key check. */
		allowList: false,
		calls: [] as { client: string; method: string; url: string }[],
		keys: [] as { client: string; authorization: string | null }[],
	};
	const snapshot = () => JSON.parse(JSON.stringify(state.container)) as object;
	const dockerFetch = vi.fn<typeof fetch>(async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		state.calls.push({ client: "read", method, url });
		state.keys.push({
			client: "read",
			authorization: new Headers(init?.headers).get("authorization"),
		});
		expect(init?.redirect).toBe("error");
		if (method === "GET" && url === `${READ_ORIGIN}/info`)
			return state.readInfo();
		if (
			method !== "GET" ||
			!url.startsWith(`${READ_ORIGIN}/containers/`) ||
			!url.endsWith("/json")
		)
			throw new Error("Unexpected ordinary Docker request");
		if (state.readFails) return Response.json({}, { status: 500 });
		const guarded = [ANCHARR_FULL_CONTAINER, INGRESS_FULL_CONTAINER].find(
			(id) => url.includes(id),
		);
		if (guarded)
			return state.gone.includes(guarded)
				? Response.json({}, { status: 404 })
				: Response.json({
						Id: guarded,
						Name: "/guarded",
						State: { Status: "running" },
					});
		return Response.json(snapshot());
	});
	const restartFetch = vi.fn<typeof fetch>(async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		const authorization = new Headers(init?.headers).get("authorization");
		state.calls.push({ client: "restart", method, url });
		state.keys.push({ client: "restart", authorization });
		expect(init?.redirect).toBe("error");
		expect(init?.body).toBeUndefined();
		if (method === "POST") {
			const named = url.includes(FULL_CONTAINER);
			if (state.allowList && !named) return Response.json({}, { status: 403 });
			if (authorization === `Bearer ${RESTART_TOKEN}`)
				return named
					? restartPost(input, init)
					: Response.json({}, { status: 404 });
			// Without the real key only a container that does not exist may be named.
			expect(url).toMatch(/\/containers\/[0-9a-f]{64}\/restart$/);
			expect(url).not.toContain(FULL_CONTAINER);
			const open =
				state.openRestart === (authorization === null ? "no key" : "any key");
			return Response.json({}, { status: open ? 404 : 401 });
		}
		if (method !== "GET" || !/^https:\/\/[^/]+\/info$/.test(url))
			throw new Error("Unexpected restart endpoint request");
		if (authorization === null)
			return state.unauthenticatedStatus === 200
				? state.restartInfo()
				: Response.json({}, { status: state.unauthenticatedStatus });
		return state.acceptAnyBearer || authorization === `Bearer ${RESTART_TOKEN}`
			? state.restartInfo()
			: Response.json({}, { status: 401 });
	});
	/** Every restart write, apart from the identity check on the same endpoint. */
	const restartPost = vi.fn<typeof fetch>(async (_input, init) => {
		state.postStartedAt = Date.now();
		if (state.postHangs) {
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => {
						state.abortedAfterMs = Date.now() - state.postStartedAt;
						reject(init?.signal?.reason);
					},
					{ once: true },
				);
			});
		}
		const hold = state.holdPost;
		state.holdPost = null;
		if (hold) await hold();
		if (state.postThrows) {
			state.readFails = true;
			throw new TypeError("synthetic lost response");
		}
		if (state.postStatus === 204 && state.applyOnPost) {
			state.container.State.StartedAt = "2026-12-27T10:00:00.000Z";
			state.container.RestartCount += 1;
		}
		return new Response(state.postStatus === 204 ? null : "{}", {
			status: state.postStatus,
		});
	});
	return { state, dockerFetch, restartFetch, restartPost };
}

async function setup(enabled = true) {
	vi.resetModules();
	stubAuth();
	vi.stubGlobal(
		"fetch",
		vi.fn(() => Promise.reject(new Error("Unexpected live network call"))),
	);
	const dir = mkdtempSync(join(tmpdir(), "ancharr-docker-restart-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	vi.stubEnv("HOSTNAME", undefined);
	vi.stubEnv(
		"ANCHARR_DOCKER_RESTART_ENDPOINT",
		enabled ? WRITE_ORIGIN : undefined,
	);
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", RESTART_TOKEN);
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", undefined);
	vi.stubEnv("ANCHARR_DOCKER_ANCHARR_CONTAINER_ID", ANCHARR_FULL_CONTAINER);
	vi.stubEnv("ANCHARR_DOCKER_INGRESS_CONTAINER_ID", INGRESS_FULL_CONTAINER);

	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const schema = await import("#/db/schema");
	db.insert(schema.providers)
		.values({
			id: "dock-1",
			kind: "docker",
			driver: "docker",
			name: "Synthetic Docker",
			baseUrl: READ_ORIGIN,
			enabled: true,
			configJson: "{}",
		})
		.run();
	const { handleActionRequest } = await import("./http.server");
	const restart = await import("./docker-restart.server");
	const providerFetch = await import("#/lib/adapters/provider-fetch.server");
	const tools = await import("#/lib/mcp/tools");
	const { auth } = await import("#/lib/better-auth.server");
	const { authorize } = await import("#/lib/auth.server");
	const context = await import("#/lib/audit-context.server");

	const call = (
		body?: unknown,
		session: "admin" | "member" | "banned" = "admin",
		deps?: DockerRestartDeps,
	) =>
		handleActionRequest(
			new Request(`${testOrigin}/`, {
				method: body === undefined ? "GET" : "POST",
				headers: sessionHeaders(session),
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
			deps,
		);
	const propose = (deps: DockerRestartDeps, containerId = CONTAINER) =>
		call(
			{
				action: restart.DOCKER_RESTART_ACTION,
				input: { providerId: "dock-1", containerId },
			},
			"admin",
			deps,
		);
	const approve = (
		job: Pick<TestJob, "id" | "planHash">,
		deps: DockerRestartDeps,
	) => call({ approve: job.id, planHash: job.planHash }, "admin", deps);
	const jobs = () => db.select().from(schema.jobs).all();
	const audit = () => db.select().from(schema.auditLog).all();
	const except = async () => {
		const { neverContact } = await import(
			"#/lib/discovery/approved-scope.server"
		);
		neverContact("192.168.10.21", await testProof("ranges", "u-admin"));
	};
	/** The admin session as authorize() hands it to a route. */
	const signIn = async (headers = sessionHeaders("admin")) => {
		const viewer = await authorize(
			new Request(`${testOrigin}/`, { method: "POST", headers }),
			"admin",
		);
		if (viewer instanceof Response) throw new Error("Expected a session");
		return viewer;
	};
	return {
		db,
		sqlite,
		schema,
		auth,
		context,
		signIn,
		except,
		call,
		propose,
		approve,
		jobs,
		audit,
		restart,
		providerFetch,
		tools,
	};
}

it("is disabled by default, hidden from agents, and leaves ordinary Docker transport GET-only", async () => {
	const t = await setup(false);
	const lab = syntheticDocker();
	const catalog = (await (await t.call()).json()) as {
		actions: { name: string }[];
	};
	expect(catalog.actions.map(({ name }) => name)).not.toContain(
		t.restart.DOCKER_RESTART_ACTION,
	);
	expect(
		t.tools.agentActions.some(
			({ name }) => name === t.restart.DOCKER_RESTART_ACTION,
		),
	).toBe(false);
	expect(t.providerFetch.allowedMethodsForDriver("docker")).toEqual(["GET"]);

	expect((await t.propose(lab, CONTAINER)).status).toBe(404);
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
	expect(t.jobs()).toHaveLength(0);
	expect(t.audit()).toContainEqual(
		expect.objectContaining({
			action: "docker.restart.plan",
			outcome: "denied",
			target: `docker:dock-1:${CONTAINER}`,
		}),
	);
});

it("binds admin approval to the exact ID and observed state, then performs one verified restart", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	lab.state.unauthenticatedStatus = 403;
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };

	expect(
		(
			await t.call(
				{
					action: t.restart.DOCKER_RESTART_ACTION,
					input: { providerId: "dock-1", containerId: CONTAINER },
				},
				"member",
				deps,
			)
		).status,
	).toBe(403);
	const job = await proposedJob(t.propose(deps));
	expect(job.status).toBe("pending");
	expect(JSON.stringify(job)).not.toContain(
		"synthetic-container-secret-do-not-return",
	);
	expect(job.input).toMatchObject({
		providerId: "dock-1",
		containerId: FULL_CONTAINER,
		observed: {
			id: FULL_CONTAINER,
			name: "jellyfin",
			state: "running",
			startedAt: "2026-12-27T09:00:00.000Z",
		},
	});
	expect(job.planHash).toMatch(/^[0-9a-f]{64}$/);
	expect(job.target).toBe(`docker:dock-1:${FULL_CONTAINER}`);

	const wrong = { ...job, planHash: "0".repeat(64) };
	expect((await t.approve(wrong, deps)).status).toBe(409);
	expect(lab.restartPost).not.toHaveBeenCalled();
	lab.state.calls.length = 0;

	const approved = await t.approve(job, deps);
	expect(approved.status).toBe(200);
	const finished = ((await approved.json()) as { job: TestJob }).job;
	expect(JSON.stringify(finished)).not.toContain(
		"synthetic-container-secret-do-not-return",
	);
	expect(finished.status).toBe("succeeded");
	expect(finished.result).toMatchObject({
		outcome: "succeeded",
		observedId: FULL_CONTAINER,
	});
	expect(finished.steps).toContainEqual(
		expect.objectContaining({ name: "docker.recheck", status: "matched" }),
	);
	expect(finished.steps).toContainEqual(
		expect.objectContaining({ name: "docker.write", status: "accepted" }),
	);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
	expect(lab.state.calls).toContainEqual({
		client: "restart",
		method: "POST",
		url: `${WRITE_ORIGIN}/containers/${FULL_CONTAINER}/restart`,
	});
	expect(
		lab.state.calls.map(({ client, method }) => `${client}:${method}`),
	).toEqual([
		"read:GET",
		"read:GET",
		"read:GET",
		"read:GET",
		"restart:GET",
		"restart:GET",
		"restart:POST",
		"restart:POST",
		"restart:POST",
		"restart:GET",
		"restart:POST",
		"read:GET",
	]);

	const replay = await t.approve(job, deps);
	expect(replay.status).toBe(200);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
	expect(t.audit()).toContainEqual(
		expect.objectContaining({
			action: "docker.restart",
			outcome: "ok",
			target: job.target,
		}),
	);
	expect(t.audit()).toContainEqual(
		expect.objectContaining({
			action: "docker.restart.plan",
			outcome: "ok",
			target: job.target,
		}),
	);
});

it("makes the plan stale when the observed container state changes before approval", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const job = await proposedJob(t.propose(deps));

	lab.state.container.State.Status = "exited";
	lab.state.container.State.ExitCode = 1;
	const refused = await t.approve(job, deps);
	expect(refused.status).toBe(409);
	expect(lab.restartPost).not.toHaveBeenCalled();
	expect(t.jobs()[0]?.status).toBe("stale");
	expect(t.audit()).toContainEqual(
		expect.objectContaining({
			action: "docker.restart",
			outcome: "denied",
			target: job.target,
		}),
	);
});

it("rejects Ancharr and the configured ingress container before any restart and audits every refusal", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };

	vi.stubEnv("ANCHARR_DOCKER_ANCHARR_CONTAINER_ID", FULL_CONTAINER);
	expect((await t.propose(deps)).status).toBe(403);
	vi.stubEnv("ANCHARR_DOCKER_ANCHARR_CONTAINER_ID", ANCHARR_FULL_CONTAINER);
	vi.stubEnv("ANCHARR_DOCKER_INGRESS_CONTAINER_ID", CONTAINER);
	expect((await t.propose(deps)).status).toBe(403);
	vi.stubEnv("ANCHARR_DOCKER_INGRESS_CONTAINER_ID", INGRESS_FULL_CONTAINER);
	vi.stubEnv("HOSTNAME", CONTAINER);
	expect((await t.propose(deps)).status).toBe(403);
	vi.stubEnv("HOSTNAME", undefined);

	lab.state.container.Id = OTHER_FULL_CONTAINER;
	lab.state.container.Name = "/ancharr";
	expect((await t.propose(deps, OTHER_CONTAINER)).status).toBe(403);
	lab.state.container.Name = "/ingress";
	lab.state.container.Config.Image = "ghcr.io/example/ancharr:latest";
	expect((await t.propose(deps, OTHER_CONTAINER)).status).toBe(403);

	expect(lab.restartPost).not.toHaveBeenCalled();
	expect(
		t
			.audit()
			.filter(
				({ action, outcome }) =>
					action === "docker.restart.plan" && outcome === "denied",
			),
	).toHaveLength(5);
});

it("records an endpoint refusal without treating it as a restart or retrying it", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	lab.state.postStatus = 403;
	lab.state.applyOnPost = false;
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const job = await proposedJob(t.propose(deps));

	const response = await t.approve(job, deps);
	const finished = ((await response.json()) as { job: TestJob }).job;
	expect(finished.status).toBe("failed");
	expect(finished.result?.outcome).toBe("failed");
	expect(finished.steps).toContainEqual(
		expect.objectContaining({ name: "docker.write", status: "rejected" }),
	);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
	expect(t.audit()).toContainEqual(
		expect.objectContaining({
			action: "docker.restart",
			outcome: "denied",
			target: job.target,
		}),
	);
});

it("surfaces an unknown outcome with no automatic or repeated restart", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	lab.state.postThrows = true;
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const job = await proposedJob(t.propose(deps));

	const response = await t.approve(job, deps);
	const body = await response.json();
	expect(response.status, JSON.stringify(body)).toBe(200);
	const finished = (body as { job: TestJob }).job;
	expect(finished.status).toBe("unverified");
	expect(finished.result).toMatchObject({
		outcome: "unverified",
		observedState: "unknown",
	});
	expect(finished.result?.guidance).toContain("will not retry");
	expect(finished.steps).toContainEqual(
		expect.objectContaining({ name: "docker.write", status: "unknown" }),
	);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);

	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
	expect(t.audit()).toContainEqual(
		expect.objectContaining({
			action: "docker.restart",
			outcome: "error",
			target: job.target,
		}),
	);
});

it.each([
	"ANCHARR_DOCKER_ANCHARR_CONTAINER_ID",
	"ANCHARR_DOCKER_INGRESS_CONTAINER_ID",
] as const)("refuses to offer or propose restart without %s", async (name) => {
	const t = await setup();
	const lab = syntheticDocker();
	vi.stubEnv(name, undefined);
	const catalog = (await (await t.call()).json()) as {
		actions: { name: string }[];
	};
	expect(catalog.actions.map(({ name }) => name)).not.toContain(
		t.restart.DOCKER_RESTART_ACTION,
	);
	expect((await t.propose(lab)).status).toBe(409);
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
});

it.each([
	"abcdef0123456",
	"a".repeat(63),
	"ABCDEF012345",
])("rejects invalid restart container ID %s before any Docker read", async (containerId) => {
	const t = await setup();
	const lab = syntheticDocker();
	expect((await t.propose(lab, containerId)).status).toBe(400);
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
});

it.each([
	"ANCHARR_DOCKER_ANCHARR_CONTAINER_ID",
	"ANCHARR_DOCKER_INGRESS_CONTAINER_ID",
] as const)("rejects an intermediate-length protected ID in %s", async (name) => {
	const t = await setup();
	const lab = syntheticDocker();
	vi.stubEnv(name, "a".repeat(20));
	expect((await t.propose(lab, FULL_CONTAINER)).status).toBe(500);
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
});

it.each([
	"proposal",
	"approval",
] as const)("enforces never-contact at %s time", async (moment) => {
	const t = await setup();
	const lab = syntheticDocker();
	const deps = {
		dockerFetch: lab.dockerFetch,
		restartFetch: lab.restartFetch,
	};
	const job = moment === "approval" ? await proposedJob(t.propose(deps)) : null;
	await t.except();
	lab.restartFetch.mockClear();
	const response = job ? await t.approve(job, deps) : await t.propose(deps);
	expect(response.status).toBe(409);
	expect(lab.restartFetch).not.toHaveBeenCalled();
});

type SyntheticContainer = ReturnType<
	typeof syntheticDocker
>["state"]["container"];

it.each([
	{
		field: "id",
		change: (container: SyntheticContainer) => {
			container.Id = OTHER_FULL_CONTAINER;
		},
	},
	{
		field: "name",
		change: (container: SyntheticContainer) => {
			container.Name = "/renamed";
		},
	},
	{
		field: "state",
		change: (container: SyntheticContainer) => {
			container.State.Status = "paused";
		},
	},
	{
		field: "health",
		change: (container: SyntheticContainer) => {
			container.State.Health = { Status: "unhealthy" };
		},
	},
	{
		field: "image",
		change: (container: SyntheticContainer) => {
			container.Config.Image = "jellyfin/jellyfin:other";
		},
	},
	{
		field: "startedAt",
		change: (container: SyntheticContainer) => {
			container.State.StartedAt = "2026-12-27T09:01:00.000Z";
		},
	},
	{
		field: "finishedAt",
		change: (container: SyntheticContainer) => {
			container.State.FinishedAt = "2026-12-27T09:02:00.000Z";
		},
	},
	{
		field: "exitCode",
		change: (container: SyntheticContainer) => {
			container.State.ExitCode = 1;
		},
	},
	{
		field: "restartCount",
		change: (container: SyntheticContainer) => {
			container.RestartCount = 1;
		},
	},
])("makes approval stale when displayed observed $field changes", async ({
	change,
}) => {
	const t = await setup();
	const lab = syntheticDocker();
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const job = await proposedJob(t.propose(deps));
	change(lab.state.container);
	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartPost).not.toHaveBeenCalled();
});

it.each([
	["ANCHARR_DOCKER_RESTART_ENDPOINT", "https://192.168.10.22:2378"],
	["ANCHARR_DOCKER_ANCHARR_CONTAINER_ID", "c".repeat(64)],
	["ANCHARR_DOCKER_INGRESS_CONTAINER_ID", "d".repeat(64)],
] as const)("makes approval stale when %s changes", async (name, value) => {
	const t = await setup();
	const lab = syntheticDocker();
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const job = await proposedJob(t.propose(deps));
	vi.stubEnv(name, value);
	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartPost).not.toHaveBeenCalled();
});

it.each([
	["Ancharr", ANCHARR_FULL_CONTAINER],
	["the proxy", INGRESS_FULL_CONTAINER],
])("restarts nothing once the saved ID of %s is gone", async (_, id) => {
	const t = await setup();
	const lab = syntheticDocker();
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const job = await proposedJob(t.propose(deps));
	lab.state.gone.push(id);
	const approved = await t.approve(job, deps);
	expect(approved.status).toBe(409);
	expect(JSON.stringify(await approved.json())).toContain("no longer exists");
	expect((await t.propose(deps)).status).toBe(409);
	expect(lab.restartPost).not.toHaveBeenCalled();
});

it("serializes separate approvals for one full container ID", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const first = await proposedJob(t.propose(deps));
	let release: () => void = () => undefined;
	lab.state.holdPost = () =>
		new Promise<void>((resolve) => {
			release = resolve;
		});
	const firstApproval = t.approve(first, deps);
	await vi.waitFor(() => expect(lab.restartPost).toHaveBeenCalledTimes(1));

	const second = await proposedJob(t.propose(deps));
	expect(second.id).not.toBe(first.id);
	const secondResponse = await t.approve(second, deps);
	release();
	const firstResponse = await firstApproval;
	expect(firstResponse.status).toBe(200);
	expect(secondResponse.status).toBe(409);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
});

it("bounds the restart-specific timeout and never retries the unknown outcome", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	lab.state.postHangs = true;
	const deps = {
		dockerFetch: lab.dockerFetch,
		restartFetch: lab.restartFetch,
		restartTimeoutMs: 50,
	};
	const job = await proposedJob(t.propose(deps));
	const response = await t.approve(job, deps);
	const finished = ((await response.json()) as { job: TestJob }).job;
	expect(finished.status).toBe("unverified");
	expect(lab.state.abortedAfterMs).not.toBeNull();
	expect(lab.state.abortedAfterMs).toBeLessThan(1_000);
	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
}, 10_000);

it("treats HTTP 408 as unknown and never retries it", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	lab.state.postStatus = 408;
	lab.state.applyOnPost = false;
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const job = await proposedJob(t.propose(deps));
	const response = await t.approve(job, deps);
	const finished = ((await response.json()) as { job: TestJob }).job;
	expect(finished.status).toBe("unverified");
	expect(finished.result?.outcome).toBe("unverified");
	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
});

/** Offered nowhere, refused at proposal, and neither Docker side is contacted. */
async function expectNotConfigured(
	t: Awaited<ReturnType<typeof setup>>,
	status: number,
	secret?: string,
) {
	const lab = syntheticDocker();
	expect(t.restart.dockerRestartAvailable()).toBe(false);
	const refused = await t.propose(lab);
	expect(refused.status).toBe(status);
	if (secret) expect(await refused.text()).not.toContain(secret);
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
}

it.each([
	["a plaintext endpoint", "http://192.168.10.21:2378"],
	["a public address", "https://203.0.113.10:2378"],
	["a name", "https://docker.example.org:2378"],
	["a key in the address", "https://key:secret@192.168.10.21:2378"],
	["the Docker daemon's own port", "https://192.168.10.21:2376"],
])("contacts nothing with %s as the restart endpoint", async (_, endpoint) => {
	const t = await setup();
	vi.stubEnv("ANCHARR_DOCKER_RESTART_ENDPOINT", endpoint);
	await expectNotConfigured(t, 500);
});

it.each([
	["no", undefined, 409],
	["a blank", "  ", 409],
	["a short", "too-short-key", 500],
	["a malformed", `${"k".repeat(40)} two words`, 500],
] as const)("contacts nothing with %s restart key", async (_, token, status) => {
	const t = await setup();
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", token);
	await expectNotConfigured(t, status, token?.trim());
});

it("contacts nothing while certificate checks are turned off for the server", async () => {
	const t = await setup();
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
	await expectNotConfigured(t, 500);
});

it.each([
	"ANCHARR_CADDY_ROUTE_TOKEN",
	"ANCHARR_TAILSCALE_TAG_TOKEN",
] as const)("refuses a restart key reused by %s", async (otherName) => {
	const t = await setup();
	const lab = syntheticDocker();
	const job = await proposedJob(t.propose(lab));
	vi.stubEnv(otherName, RESTART_TOKEN);
	expect(t.restart.dockerRestartAvailable()).toBe(false);
	lab.dockerFetch.mockClear();
	lab.restartFetch.mockClear();
	for (const refused of [await t.propose(lab), await t.approve(job, lab)]) {
		expect(refused.status).toBe(409);
		const body = await refused.text();
		expect(body).toContain(
			`ANCHARR_DOCKER_RESTART_TOKEN must differ from ${otherName}`,
		);
		expect(body).not.toContain(RESTART_TOKEN);
	}
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
});

it.each([
	["ANCHARR_DOCKER_RESTART_ENDPOINT", "http://192.168.10.21:2378"],
	["ANCHARR_DOCKER_RESTART_TOKEN", undefined],
	["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
] as const)("contacts nothing for a pending plan once %s is no longer safe", async (name, value) => {
	const t = await setup();
	const lab = syntheticDocker();
	const job = await proposedJob(t.propose(lab));
	lab.dockerFetch.mockClear();
	lab.restartFetch.mockClear();
	vi.stubEnv(name, value);
	expect((await t.approve(job, lab)).ok).toBe(false);
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
});

async function saveReadToken(token: string) {
	const { saveProvider } = await import("#/lib/adapters/registry.server");
	saveProvider({
		action: "save",
		id: "dock-1",
		driver: "docker",
		name: "Synthetic Docker",
		baseUrl: READ_ORIGIN,
		token,
	});
}

it("sends each key only to its own side and shows neither to anyone", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const logged = (["log", "info", "warn", "error", "debug"] as const).map(
		(level) => vi.spyOn(console, level).mockImplementation(() => undefined),
	);
	await saveReadToken(READ_TOKEN);
	const proposed = await t.propose(lab);
	const shown = [await proposed.clone().text()];
	const job = await proposedJob(Promise.resolve(proposed));
	const approved = await t.approve(job, lab);
	shown.push(await approved.text(), await (await t.call()).text());
	expect(t.jobs()[0]?.status).toBe("succeeded");

	const keysOf = (side: string) =>
		new Set(
			lab.state.keys
				.filter(({ client }) => client === side)
				.map(({ authorization }) => authorization),
		);
	expect(keysOf("read")).toEqual(new Set([`Bearer ${READ_TOKEN}`]));
	const restartKeys = keysOf("restart");
	expect(restartKeys).toContain(null);
	expect(restartKeys).toContain(`Bearer ${RESTART_TOKEN}`);
	const wrongKeys = [...restartKeys].filter(
		(key) => key !== null && key !== `Bearer ${RESTART_TOKEN}`,
	);
	expect(wrongKeys).toHaveLength(2);
	for (const key of wrongKeys)
		expect(key).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);

	lab.restartFetch.mockRejectedValueOnce(
		new Error(`synthetic failure with ${RESTART_TOKEN}`),
	);
	const failed = await t.propose(lab);
	expect(failed.status).toBe(502);
	shown.push(await failed.text());
	const kept = JSON.stringify([
		shown,
		t.jobs(),
		t.db.select().from(t.schema.jobSteps).all(),
		t.audit(),
		logged.map(({ mock }) => mock.calls.map((call) => call.map(String))),
	]);
	expect(kept).not.toContain(READ_TOKEN);
	expect(kept).not.toContain(RESTART_TOKEN);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
});

it.each([
	["the same", RESTART_TOKEN],
	["padded in front", `  ${RESTART_TOKEN}`],
	["padded behind", `${RESTART_TOKEN} \t`],
	["behind a scheme", `Bearer ${RESTART_TOKEN}`],
	["with base64 padding", `${RESTART_TOKEN}==`],
])("never sends the restart key as the saved read-only key: %s", async (_, saved) => {
	const t = await setup();
	const lab = syntheticDocker();
	const job = await proposedJob(t.propose(lab));
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", undefined);
	await saveReadToken(saved);
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", RESTART_TOKEN);
	lab.dockerFetch.mockClear();
	lab.restartFetch.mockClear();
	for (const refused of [await t.propose(lab), await t.approve(job, lab)]) {
		expect(refused.status).toBe(409);
		const said = await refused.text();
		expect(said).toContain("must differ");
		expect(said).not.toContain(RESTART_TOKEN);
	}
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
});

it.each([
	"token",
	"identity",
] as const)("refuses restart when a pre-existing plaintext provider holds its key in %s", async (field) => {
	const t = await setup();
	const lab = syntheticDocker();
	const job = await proposedJob(t.propose(lab));
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", undefined);
	const { saveProvider } = await import("#/lib/adapters/registry.server");
	saveProvider({
		action: "save",
		driver: "adguard",
		name: "Pre-existing plaintext provider",
		baseUrl: "http://192.168.10.30:3000",
		token: field === "token" ? RESTART_TOKEN : "distinct-read-password",
		identity: field === "identity" ? RESTART_TOKEN : "admin",
	});
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", RESTART_TOKEN);
	expect(t.restart.dockerRestartAvailable()).toBe(false);
	lab.dockerFetch.mockClear();
	lab.restartFetch.mockClear();

	for (const refused of [await t.propose(lab), await t.approve(job, lab)]) {
		expect(refused.status).toBe(409);
		const body = await refused.text();
		expect(body).toContain("must differ");
		expect(body).not.toContain(RESTART_TOKEN);
	}
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
	expect(lab.restartPost).not.toHaveBeenCalled();
	expect(t.jobs()[0]?.status).toBe("pending");
});

it.each([
	200, 201, 400, 404, 500,
])("sends no credential or restart when the unauthenticated preflight returns HTTP %d", async (status) => {
	const t = await setup();
	const lab = syntheticDocker();
	lab.state.unauthenticatedStatus = status;
	expect((await t.propose(lab)).status).toBe(502);
	expect(t.jobs()).toHaveLength(0);
	expect(lab.restartPost).not.toHaveBeenCalled();
	expect(lab.state.keys.filter(({ client }) => client === "restart")).toEqual([
		{ client: "restart", authorization: null },
	]);

	lab.state.unauthenticatedStatus = 401;
	const job = await proposedJob(t.propose(lab));
	lab.state.keys.length = 0;
	lab.state.unauthenticatedStatus = status;
	expect((await t.approve(job, lab)).status).toBe(502);
	expect(t.jobs()[0]?.status).toBe("pending");
	expect(lab.restartPost).not.toHaveBeenCalled();
	expect(lab.state.keys.filter(({ client }) => client === "restart")).toEqual([
		{ client: "restart", authorization: null },
	]);
});

it("refuses a proxy that rejects missing auth but accepts any bearer before sending the configured key", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const expectOnlyFailedProbes = () => {
		const probes = lab.state.keys.filter(({ client }) => client === "restart");
		expect(probes).toHaveLength(2);
		expect(probes[0]).toEqual({ client: "restart", authorization: null });
		expect(probes[1]?.authorization).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
		expect(probes[1]?.authorization).not.toBe(`Bearer ${RESTART_TOKEN}`);
		expect(lab.restartPost).not.toHaveBeenCalled();
	};

	lab.state.acceptAnyBearer = true;
	expect((await t.propose(lab)).status).toBe(502);
	expect(t.jobs()).toHaveLength(0);
	expectOnlyFailedProbes();

	lab.state.acceptAnyBearer = false;
	const job = await proposedJob(t.propose(lab));
	lab.state.keys.length = 0;
	lab.state.acceptAnyBearer = true;
	expect((await t.approve(job, lab)).status).toBe(502);
	expect(t.jobs()[0]?.status).toBe("pending");
	expectOnlyFailedProbes();
});

it.each([
	"no key",
	"any key",
] as const)("refuses a proxy that guards reading but restarts with %s, without sending the real key", async (open) => {
	const t = await setup();
	const lab = syntheticDocker();
	const keptTheKey = () => {
		const sent = lab.state.keys.filter(({ client }) => client === "restart");
		expect(sent).toHaveLength(open === "no key" ? 3 : 4);
		expect(JSON.stringify(sent)).not.toContain(RESTART_TOKEN);
		expect(lab.restartPost).not.toHaveBeenCalled();
	};
	lab.state.openRestart = open;
	expect((await t.propose(lab)).status).toBe(502);
	expect(t.jobs()).toHaveLength(0);
	keptTheKey();

	lab.state.openRestart = null;
	const job = await proposedJob(t.propose(lab));
	lab.state.keys.length = 0;
	lab.state.openRestart = open;
	expect((await t.approve(job, lab)).status).toBe(502);
	expect(t.jobs()[0]?.status).toBe("pending");
	keptTheKey();
});

it("refuses a proxy whose refusal comes from a container list instead of the key", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	lab.state.allowList = true;
	const refused = await t.propose(lab);
	expect(refused.status).toBe(502);
	expect(await refused.text()).toContain("must check the key first");
	expect(t.jobs()).toHaveLength(0);

	lab.state.allowList = false;
	const job = await proposedJob(t.propose(lab));
	lab.state.allowList = true;
	expect((await t.approve(job, lab)).status).toBe(502);
	expect(t.jobs()[0]?.status).toBe("pending");
	expect(lab.restartPost).not.toHaveBeenCalled();
});

const badIdentity: [string, () => Response, number][] = [
	["another daemon", () => Response.json({ ID: `${DAEMON}-other` }), 409],
	["no ID", () => Response.json({ Name: "nas" }), 502],
	["an empty ID", () => Response.json({ ID: "" }), 502],
	["an ID that is no text", () => Response.json({ ID: 42 }), 502],
	["an ID with spaces", () => Response.json({ ID: `${DAEMON} ` }), 502],
	["no JSON", () => new Response("<html>"), 502],
	["an empty reply", () => new Response(null, { status: 204 }), 502],
	["a refused key", () => Response.json({}, { status: 401 }), 502],
	["a blocked section", () => Response.json({}, { status: 403 }), 502],
];

it.each(
	(["readInfo", "restartInfo"] as const).flatMap((side) =>
		badIdentity.map(([what, reply, status]) => ({ side, what, reply, status })),
	),
)("sends no restart when $side answers with $what", async ({
	side,
	reply,
	status,
}) => {
	const t = await setup();
	const lab = syntheticDocker();
	const matching = lab.state[side];
	lab.state[side] = reply;
	expect((await t.propose(lab)).status).toBe(status);
	expect(t.jobs()).toHaveLength(0);

	lab.state[side] = matching;
	const job = await proposedJob(t.propose(lab));
	lab.state[side] = reply;
	expect((await t.approve(job, lab)).status).toBe(status);
	expect(t.jobs()[0]?.status).toBe("pending");
	expect(lab.restartPost).not.toHaveBeenCalled();
});

it("sends no restart when two empty identities agree", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	lab.state.readInfo = lab.state.restartInfo = () => Response.json({ ID: "" });
	expect((await t.propose(lab)).status).toBe(502);
	expect(lab.restartPost).not.toHaveBeenCalled();
});

it("makes the plan stale when both sides moved to another daemon", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const job = await proposedJob(t.propose(lab));
	lab.state.readInfo = lab.state.restartInfo = () =>
		Response.json({ ID: `${DAEMON}-other` });
	expect((await t.approve(job, lab)).status).toBe(409);
	expect(t.jobs()[0]?.status).toBe("stale");
	expect(lab.restartPost).not.toHaveBeenCalled();
});

type Setup = Awaited<ReturnType<typeof setup>>;

const lostAccess: [string, (t: Setup) => void][] = [
	[
		"the admin role is taken away",
		(t) => t.sqlite.exec(`UPDATE "user" SET role='user' WHERE id='u-admin'`),
	],
	[
		"the account is banned",
		(t) => t.sqlite.exec(`UPDATE "user" SET banned=1 WHERE id='u-admin'`),
	],
	[
		"the session ends",
		(t) => void vi.spyOn(t.auth.api, "getSession").mockResolvedValue(null),
	],
	["another organization is opened", (t) => signedInAs(t, "admin", "cabin")],
	["somebody else signs in", (t) => signedInAs(t, "second", "home")],
];

/** From now on the browser's cookie stands for this person with this organization open. */
function signedInAs(t: Setup, name: string, activeOrganizationId: string) {
	vi.spyOn(t.auth.api, "getSession").mockResolvedValue({
		user: { id: `u-${name}`, role: "admin", banned: false },
		session: { activeOrganizationId },
	} as never);
}

it.each(
	lostAccess,
)("neither proposes nor restarts once %s while Docker is read", async (_, lose) => {
	for (const moment of ["proposal", "approval"] as const) {
		const t = await setup();
		const lab = syntheticDocker();
		const job =
			moment === "approval" ? await proposedJob(t.propose(lab)) : null;
		// The last answer before the decision, so every check made earlier had passed.
		const answer = lab.state.restartInfo;
		const lost = vi.fn(() => lose(t));
		lab.state.restartInfo = () => {
			lost();
			return answer();
		};
		const refused = await (job ? t.approve(job, lab) : t.propose(lab));
		expect(lost).toHaveBeenCalledTimes(1);
		expect(refused.status).toBe(403);
		expect(lab.restartPost).not.toHaveBeenCalled();
		expect(t.jobs().map(({ status }) => status)).toEqual(
			job ? ["pending"] : [],
		);
		vi.restoreAllMocks();
	}
});

it("refuses direct calls that are not an administrator's own open request", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const job = await proposedJob(t.propose(lab));
	lab.dockerFetch.mockClear();
	lab.restartFetch.mockClear();
	const viewer = await t.signIn();
	const { runAsAssistant, runAsSignedInUser } = t.context;
	const input = { providerId: "dock-1", containerId: CONTAINER };
	const late = runAsSignedInUser(viewer, () =>
		t.context.keepAuditContext((act: () => Promise<unknown>) => act()),
	);
	const callers: ((act: () => Promise<unknown>) => Promise<unknown>)[] = [
		(act) => act(),
		// A lookalike that authorize() never returned.
		(act) => runAsSignedInUser({ user: { id: "u-admin" } }, act),
		(act) => runAsSignedInUser(viewer, () => runAsAssistant(act)),
		late,
	];
	for (const as of callers)
		for (const act of [
			() => t.restart.proposeDockerRestart(input, "ui", lab),
			() => t.restart.approveDockerRestart(job.id, job.planHash, lab),
		])
			await expect(as(act)).rejects.toMatchObject({ status: 403 });
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
	expect(t.jobs().map(({ status }) => status)).toEqual(["pending"]);

	// The same direct call in that administrator's own request goes through.
	await runAsSignedInUser(viewer, () =>
		t.restart.approveDockerRestart(job.id, job.planHash, lab),
	);
	expect(lab.restartPost).toHaveBeenCalledTimes(1);
});

it("refuses an organization other than home, also for its owner", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	t.sqlite.exec(`
		CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT);
		CREATE TABLE member (id TEXT PRIMARY KEY, userId TEXT, organizationId TEXT, role TEXT, createdAt TEXT);
		INSERT INTO organization VALUES ('home','Home','home','1'), ('cabin','Cabin','cabin','2');
		INSERT INTO member VALUES ('1','u-admin','home','owner','1'), ('2','u-admin','cabin','owner','2');
	`);
	signedInAs(t, "admin", "cabin");
	const headers = sessionHeaders("admin");
	headers.set("X-Ancharr-Expected-Organization", "cabin");
	const viewer = await t.signIn(headers);
	const { runInOrganization } = await import("#/db");
	const propose = () =>
		t.restart.proposeDockerRestart(
			{ providerId: "dock-1", containerId: CONTAINER },
			"ui",
			lab,
		);
	await t.context.runAsSignedInUser(viewer, async () => {
		expect(t.restart.dockerRestartAvailable()).toBe(false);
		await expect(propose()).rejects.toMatchObject({ status: 404 });
		// Opening home inside that request does not make it a request of the home organization.
		await expect(runInOrganization("home", propose)).rejects.toMatchObject({
			status: 403,
		});
	});
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
	expect(t.jobs()).toHaveLength(0);
});

it.each([
	["has another plan hash", "pending"],
	["is unknown", "pending"],
	["has expired", "expired"],
	["was already decided", "failed"],
	["is for another action", "pending"],
] as const)("reads nothing for an approval that %s", async (what, status) => {
	const t = await setup();
	const lab = syntheticDocker();
	const job = await proposedJob(t.propose(lab));
	const change = (values: Partial<ReturnType<Setup["jobs"]>[number]>) =>
		t.db.update(t.schema.jobs).set(values).run();
	const asked = { ...job };
	if (what === "has another plan hash") asked.planHash = "0".repeat(64);
	if (what === "is unknown") asked.id = crypto.randomUUID();
	if (what === "has expired") change({ expiresAt: new Date(0) });
	if (what === "was already decided") change({ status: "failed" });
	if (what === "is for another action") change({ action: "another_action" });
	lab.dockerFetch.mockClear();
	lab.restartFetch.mockClear();
	await expect(
		t.context.runAsSignedInUser(await t.signIn(), () =>
			t.restart.approveDockerRestart(asked.id, asked.planHash, lab),
		),
	).rejects.toMatchObject({ status: 409 });
	expect(lab.dockerFetch).not.toHaveBeenCalled();
	expect(lab.restartFetch).not.toHaveBeenCalled();
	expect(t.jobs()[0]?.status).toBe(status);
	expect(t.audit()).toContainEqual(
		expect.objectContaining({ action: "docker.restart", outcome: "denied" }),
	);
});

// Real certificates, on this machine's loopback only.
const realFetch = globalThis.fetch;

/** A throwaway self-signed certificate for one address. */
function certificate(address: string) {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-restart-tls-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
	execFileSync(
		"openssl",
		[
			...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
			...["-subj", "/CN=Synthetic restart endpoint"],
			...["-addext", `subjectAltName=IP:${address}`],
			...["-keyout", key, "-out", cert],
		],
		{ stdio: "ignore" },
	);
	return { key: readFileSync(key), cert: readFileSync(cert, "utf8") };
}

/** Trust this certificate as NODE_EXTRA_CA_CERTS would, for one test. */
function trust(cert: string) {
	const before = tls.getCACertificates("default");
	onTestFinished(() => tls.setDefaultCACertificates(before));
	tls.setDefaultCACertificates([...before, cert]);
}

/** A restart endpoint with real TLS; the client under test goes through Node's own fetch. */
async function tlsEndpoint(
	lab: ReturnType<typeof syntheticDocker>,
	identity: ReturnType<typeof certificate>,
) {
	const state = {
		received: [] as string[],
		redirect: null as { method: string; to: string } | null,
		ignoreAuthorization: false,
	};
	const server = https.createServer(identity, (request, response) => {
		state.received.push(
			`${request.method} ${request.url} ${request.headers.authorization}`,
		);
		const { redirect } = state;
		if (
			!state.ignoreAuthorization &&
			request.headers.authorization !== `Bearer ${RESTART_TOKEN}`
		)
			response.writeHead(401).end();
		else if (
			request.method === "POST" &&
			!request.url?.includes(FULL_CONTAINER)
		)
			response.writeHead(404).end();
		else if (redirect && request.method === redirect.method)
			response.writeHead(307, { Location: redirect.to }).end();
		else if (request.method === "GET")
			response.end(JSON.stringify({ ID: DAEMON }));
		else {
			lab.state.container.State.StartedAt = "2026-12-27T10:00:00.000Z";
			response.writeHead(204).end();
		}
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	onTestFinished(() => {
		server.closeAllConnections();
		server.close();
	});
	const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const deps: DockerRestartDeps = {
		dockerFetch: lab.dockerFetch,
		restartFetch: (input, init) =>
			realFetch(String(input).replace(WRITE_ORIGIN, origin), init),
	};
	return { state, server, origin, deps };
}

it("sends the restart key only after the endpoint's real certificate is accepted", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const own = certificate("127.0.0.1");
	const endpoint = await tlsEndpoint(lab, own);
	expect((await t.propose(endpoint.deps)).status).toBe(502);
	expect(endpoint.state.received).toEqual([]);

	trust(own.cert);
	const job = await proposedJob(t.propose(endpoint.deps));
	// Another certificate at approval time, which nobody trusts.
	endpoint.server.setSecureContext(certificate("127.0.0.1"));
	endpoint.server.closeAllConnections();
	endpoint.state.received.length = 0;
	expect((await t.approve(job, endpoint.deps)).status).toBe(502);
	expect(endpoint.state.received).toEqual([]);

	endpoint.server.setSecureContext(own);
	const approved = await t.approve(job, endpoint.deps);
	expect(((await approved.json()) as { job: TestJob }).job.status).toBe(
		"succeeded",
	);
	expect(endpoint.state.received).toEqual([
		"GET /info undefined",
		expect.stringMatching(/^GET \/info Bearer [A-Za-z0-9_-]{43}$/),
		expect.stringMatching(
			/^POST \/containers\/[0-9a-f]{64}\/restart undefined$/,
		),
		expect.stringMatching(
			/^POST \/containers\/[0-9a-f]{64}\/restart Bearer [A-Za-z0-9_-]{43}$/,
		),
		expect.stringMatching(
			new RegExp(
				`^POST /containers/(?!${FULL_CONTAINER})[0-9a-f]{64}/restart Bearer ${RESTART_TOKEN}$`,
			),
		),
		`GET /info Bearer ${RESTART_TOKEN}`,
		`POST /containers/${FULL_CONTAINER}/restart Bearer ${RESTART_TOKEN}`,
	]);
}, 20_000);

it("refuses an open real TLS endpoint before sending credentials or a restart", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const own = certificate("127.0.0.1");
	trust(own.cert);
	const endpoint = await tlsEndpoint(lab, own);
	endpoint.state.ignoreAuthorization = true;
	expect((await t.propose(endpoint.deps)).status).toBe(502);
	expect(endpoint.state.received).toEqual(["GET /info undefined"]);

	endpoint.state.ignoreAuthorization = false;
	const job = await proposedJob(t.propose(endpoint.deps));
	endpoint.state.received.length = 0;
	endpoint.state.ignoreAuthorization = true;
	expect((await t.approve(job, endpoint.deps)).status).toBe(502);
	expect(t.jobs()[0]?.status).toBe("pending");
	expect(endpoint.state.received).toEqual(["GET /info undefined"]);
}, 20_000);

it.each([
	["missing", null],
	["wrong", `Bearer ${RESTART_TOKEN}-wrong`],
] as const)(
	"sends no restart POST when the real TLS endpoint refuses a %s credential",
	async (_, credential) => {
		const t = await setup();
		const lab = syntheticDocker();
		const own = certificate("127.0.0.1");
		trust(own.cert);
		const endpoint = await tlsEndpoint(lab, own);
		const authenticated = endpoint.deps.restartFetch;
		const sendWith = (authorization: string | null) => {
			endpoint.deps.restartFetch = (input, init) => {
				const headers = new Headers(init?.headers);
				if (authorization === null) headers.delete("authorization");
				else headers.set("authorization", authorization);
				return realFetch(String(input).replace(WRITE_ORIGIN, endpoint.origin), {
					...init,
					headers,
				});
			};
		};
		const expectNoPost = () =>
			expect(
				endpoint.state.received.filter((line) =>
					line.startsWith(`POST /containers/${FULL_CONTAINER}/`),
				),
			).toEqual([]);

		sendWith(credential);
		expect((await t.propose(endpoint.deps)).status).toBe(502);
		expectNoPost();

		endpoint.deps.restartFetch = authenticated;
		const job = await proposedJob(t.propose(endpoint.deps));
		sendWith(credential);
		expect((await t.approve(job, endpoint.deps)).status).toBe(502);
		expect(t.jobs()[0]?.status).toBe("pending");
		expectNoPost();
	},
	20_000,
);

it("sends no restart key to a trusted certificate for another address", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const other = certificate("192.0.2.1");
	trust(other.cert);
	const endpoint = await tlsEndpoint(lab, other);
	expect((await t.propose(endpoint.deps)).status).toBe(502);
	expect(endpoint.state.received).toEqual([]);
}, 20_000);

it("follows no redirect from the restart endpoint, for the check or the restart", async () => {
	const t = await setup();
	const lab = syntheticDocker();
	const own = certificate("127.0.0.1");
	trust(own.cert);
	const elsewhere = await tlsEndpoint(lab, own);
	const endpoint = await tlsEndpoint(lab, own);
	endpoint.state.redirect = { method: "GET", to: `${elsewhere.origin}/info` };
	expect((await t.propose(endpoint.deps)).status).toBe(502);

	endpoint.state.redirect = { method: "POST", to: `${elsewhere.origin}/` };
	const job = await proposedJob(t.propose(endpoint.deps));
	const approved = await t.approve(job, endpoint.deps);
	expect(((await approved.json()) as { job: TestJob }).job.status).toBe(
		"unverified",
	);
	expect(
		endpoint.state.received.filter((line) =>
			line.startsWith(`POST /containers/${FULL_CONTAINER}/`),
		),
	).toHaveLength(1);
	expect(elsewhere.state.received).toEqual([]);
}, 20_000);

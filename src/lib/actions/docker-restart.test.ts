import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const WRITE_ORIGIN = "http://192.168.10.21:2378";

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
			Config: { Image: "jellyfin/jellyfin:latest" },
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
		calls: [] as { client: string; method: string; url: string }[],
	};
	const snapshot = () => JSON.parse(JSON.stringify(state.container)) as object;
	const dockerFetch = vi.fn<typeof fetch>(async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		state.calls.push({ client: "read", method, url });
		expect(init?.redirect).toBe("error");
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
		state.calls.push({ client: "restart", method, url });
		expect(init?.redirect).toBe("error");
		expect(method).toBe("POST");
		expect(init?.body).toBeUndefined();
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
	return { state, dockerFetch, restartFetch };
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
	return {
		db,
		schema,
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
	expect(lab.restartFetch).not.toHaveBeenCalled();
	lab.state.calls.length = 0;

	const approved = await t.approve(job, deps);
	expect(approved.status).toBe(200);
	const finished = ((await approved.json()) as { job: TestJob }).job;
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
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);
	expect(lab.state.calls).toContainEqual({
		client: "restart",
		method: "POST",
		url: `${WRITE_ORIGIN}/containers/${FULL_CONTAINER}/restart`,
	});
	expect(
		lab.state.calls.map(({ client, method }) => `${client}:${method}`),
	).toEqual(["read:GET", "read:GET", "read:GET", "restart:POST", "read:GET"]);

	const replay = await t.approve(job, deps);
	expect(replay.status).toBe(200);
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);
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
	expect(lab.restartFetch).not.toHaveBeenCalled();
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

	expect(lab.restartFetch).not.toHaveBeenCalled();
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
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);
	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);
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
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);

	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);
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
	expect(lab.restartFetch).not.toHaveBeenCalled();
});

it.each([
	["ANCHARR_DOCKER_RESTART_ENDPOINT", "http://192.168.10.22:2378"],
	["ANCHARR_DOCKER_ANCHARR_CONTAINER_ID", "c".repeat(64)],
	["ANCHARR_DOCKER_INGRESS_CONTAINER_ID", "d".repeat(64)],
] as const)("makes approval stale when %s changes", async (name, value) => {
	const t = await setup();
	const lab = syntheticDocker();
	const deps = { dockerFetch: lab.dockerFetch, restartFetch: lab.restartFetch };
	const job = await proposedJob(t.propose(deps));
	vi.stubEnv(name, value);
	expect((await t.approve(job, deps)).status).toBe(409);
	expect(lab.restartFetch).not.toHaveBeenCalled();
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
	expect(lab.restartFetch).not.toHaveBeenCalled();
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
	await vi.waitFor(() => expect(lab.restartFetch).toHaveBeenCalledTimes(1));

	const second = await proposedJob(t.propose(deps));
	expect(second.id).not.toBe(first.id);
	const secondResponse = await t.approve(second, deps);
	release();
	const firstResponse = await firstApproval;
	expect(firstResponse.status).toBe(200);
	expect(secondResponse.status).toBe(409);
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);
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
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);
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
	expect(lab.restartFetch).toHaveBeenCalledTimes(1);
});

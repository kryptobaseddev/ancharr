import { createHash, randomBytes } from "node:crypto";
import { and, eq, gte, ne, or } from "drizzle-orm";
import { z } from "zod";
import { currentOrganization, db, HOME_ORGANIZATION } from "#/db";
import { jobSteps, jobs, providers as providersTable } from "#/db/schema";
import {
	DOCKER_RESTART_TOKEN_CONFLICT,
	dockerRestartCredentialsConflict,
	dockerRestartTokenConflict,
} from "#/lib/adapters/docker-token.server";
import { connectionOrigin } from "#/lib/adapters/pinned-fetch.server";
import {
	createProviderRequest,
	ProviderError,
	validateProviderOrigin,
} from "#/lib/adapters/provider-fetch.server";
import {
	openSavedConnection,
	parseStoredConfig,
	savedDockerRestartCredentialConflict,
} from "#/lib/adapters/registry.server";
import { signedInRequest } from "#/lib/audit-context.server";
import { isStillAdmin } from "#/lib/auth.server";
import { connectionRefusal } from "#/lib/discovery/approved-scope.server";
import { accountAccess } from "#/lib/organization.server";
import {
	type ActionActor,
	ActionFailure,
	auditAction,
	checkApproval,
	claimAction,
	proposeAction,
	recordRunningStep,
	settleAction,
	type WritePlan,
} from "./journal.server";

export const DOCKER_RESTART_ACTION = "docker_container_restart";
const VERSION = 1;
const RESTART_STATES = new Set(["created", "running", "paused", "exited"]);
const CONTAINER_ID_PATTERN = /^(?:[0-9a-f]{12}|[0-9a-f]{64})$/;
const RESTART_TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]{32,512}=*$/;
const RESTART_TIMEOUT_MS = 15_000;
const WRITE_LOCK_MS = 2 * 60_000;

const containerId = z.string().regex(CONTAINER_ID_PATTERN);
export const dockerRestartInputSchema = z.strictObject({
	providerId: z.string().trim().min(1).max(128),
	containerId,
});

const observedSchema = z.strictObject({
	id: containerId,
	name: z.string().min(1).max(255),
	state: z.string().min(1).max(32),
	health: z.string().max(32).nullable(),
	image: z.string().max(255).nullable(),
	startedAt: z.string().max(64).nullable(),
	finishedAt: z.string().max(64).nullable(),
	exitCode: z.number().int().nullable(),
	restartCount: z.number().int().min(0).nullable(),
});
type Observed = z.output<typeof observedSchema>;

const storedInputSchema = dockerRestartInputSchema.extend({
	observed: observedSchema,
});
type Input = z.output<typeof dockerRestartInputSchema>;
type StoredInput = z.output<typeof storedInputSchema>;

/** Independent clients make the read-only and write paths explicit in synthetic tests. */
export interface DockerRestartDeps {
	dockerFetch?: typeof fetch;
	restartFetch?: typeof fetch;
	restartTimeoutMs?: number;
}

interface RestartConfig {
	endpoint: string;
	/** Sent to `endpoint` only. Never part of a plan, fingerprint, response, audit entry or log. */
	token: string;
	ancharrId: string | null;
	ingressId: string | null;
	fingerprint: string;
}

interface Prepared {
	provider: ReturnType<typeof loadProvider>;
	config: RestartConfig;
	observed: Observed;
}

/** What a plan is bound to, with the Docker daemon both connections proved to reach. */
interface Proven extends Prepared {
	daemon: string;
}

/**
 * The administrator whose own open request this is, asked anew each time: the actor is only a label
 * a caller passes, and a session, role or open organization can change while Docker is being read.
 * What is checked last is not awaited, so a caller that goes on without awaiting acts on it.
 */
async function requireAdmin(): Promise<void> {
	const request = signedInRequest();
	if (
		!request ||
		!(await isStillAdmin(request.session)) ||
		request.ended ||
		request.organization !== currentOrganization() ||
		!accountAccess(request.userId)?.canManage
	)
		throw new ActionFailure(403, "Admin role required");
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
	const parsed = schema.safeParse(raw);
	if (!parsed.success) throw new ActionFailure(400, "Invalid action input");
	return parsed.data;
}

function configuredId(name: string, raw: string | undefined): string | null {
	if (!raw) return null;
	if (!CONTAINER_ID_PATTERN.test(raw))
		throw new ActionFailure(500, `${name} must be a hexadecimal container ID`);
	return raw;
}

function restartConfig(required: true): RestartConfig;
function restartConfig(required?: false): RestartConfig | null;
function restartConfig(required = false): RestartConfig | null {
	// The endpoint is this server's own Docker, which only the home organization runs.
	const raw =
		currentOrganization() === HOME_ORGANIZATION
			? process.env.ANCHARR_DOCKER_RESTART_ENDPOINT?.trim()
			: undefined;
	if (!raw) {
		if (required)
			throw new ActionFailure(
				404,
				"Docker restart is disabled until the owner configures a dedicated endpoint",
			);
		return null;
	}
	let endpoint: string;
	try {
		endpoint = validateProviderOrigin("docker", raw);
	} catch {
		throw new ActionFailure(500, "Docker restart endpoint is invalid");
	}
	if (!endpoint.startsWith("https://"))
		throw new ActionFailure(500, "Docker restart endpoint must use HTTPS");
	if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
		throw new ActionFailure(
			500,
			"Docker restart needs certificate checks, which NODE_TLS_REJECT_UNAUTHORIZED turns off",
		);
	const token = process.env.ANCHARR_DOCKER_RESTART_TOKEN?.trim();
	if (!token) {
		if (required)
			throw new ActionFailure(
				409,
				"Docker restart requires ANCHARR_DOCKER_RESTART_TOKEN",
			);
		return null;
	}
	if (!RESTART_TOKEN_PATTERN.test(token))
		throw new ActionFailure(
			500,
			"ANCHARR_DOCKER_RESTART_TOKEN must be a bearer token of at least 32 characters",
		);
	for (const [name, other] of [
		["ANCHARR_CADDY_ROUTE_TOKEN", process.env.ANCHARR_CADDY_ROUTE_TOKEN],
		["ANCHARR_TAILSCALE_TAG_TOKEN", process.env.ANCHARR_TAILSCALE_TAG_TOKEN],
	] as const) {
		const otherToken = other?.trim();
		if (
			otherToken &&
			(dockerRestartTokenConflict(otherToken, token) ||
				dockerRestartTokenConflict(token, otherToken))
		)
			throw new ActionFailure(
				409,
				`ANCHARR_DOCKER_RESTART_TOKEN must differ from ${name}`,
			);
	}
	const savedConflict = savedDockerRestartCredentialConflict(token);
	if (savedConflict) throw new ActionFailure(409, savedConflict);
	const ancharrId = configuredId(
		"ANCHARR_DOCKER_ANCHARR_CONTAINER_ID",
		process.env.ANCHARR_DOCKER_ANCHARR_CONTAINER_ID,
	);
	const ingressId = configuredId(
		"ANCHARR_DOCKER_INGRESS_CONTAINER_ID",
		process.env.ANCHARR_DOCKER_INGRESS_CONTAINER_ID,
	);
	if (!ancharrId || !ingressId) {
		if (required)
			throw new ActionFailure(
				409,
				"Docker restart requires configured Ancharr and ingress container IDs",
			);
		return null;
	}
	return {
		endpoint,
		token,
		ancharrId,
		ingressId,
		fingerprint: digest({ endpoint, ancharrId, ingressId }),
	};
}

function requireRestartConnection(config: RestartConfig): void {
	const refusal = connectionRefusal(config.endpoint);
	if (refusal) throw new ActionFailure(409, refusal);
}

/** The action is offered only when the owner configured a usable separate origin. */
export function dockerRestartAvailable(): boolean {
	try {
		return restartConfig() !== null;
	} catch {
		return false;
	}
}

function loadProvider(providerId: string) {
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, providerId))
		.get();
	if (!row || row.driver !== "docker")
		throw new ActionFailure(404, "Docker connection not found");
	if (!row.enabled)
		throw new ActionFailure(409, "Docker connection is disabled");
	const stored = parseStoredConfig(row.configJson);
	const origin = connectionOrigin("docker", row.baseUrl, stored.pin);
	return {
		id: row.id,
		origin,
		fingerprint: digest({
			id: row.id,
			baseUrl: row.baseUrl,
			enabled: row.enabled,
			credentialsEnc: stored.credentialsEnc ?? null,
			pin: stored.pin ?? null,
		}),
	};
}

function sameId(left: string, right: string): boolean {
	return (
		left === right ||
		(left.length === 12 && right.startsWith(left)) ||
		(right.length === 12 && left.startsWith(right))
	);
}

const liveSchema = z.looseObject({
	Id: containerId,
	Name: z.string().min(1).max(256),
	State: z.looseObject({
		Status: z.string().min(1).max(32),
		StartedAt: z.string().max(64).optional(),
		FinishedAt: z.string().max(64).optional(),
		ExitCode: z.number().int().optional(),
		Health: z.looseObject({ Status: z.string().max(32) }).optional(),
	}),
	Config: z.looseObject({ Image: z.string().max(255).optional() }).optional(),
	RestartCount: z.number().int().min(0).optional(),
});

function observed(raw: unknown): Observed {
	const parsed = liveSchema.safeParse(raw);
	if (!parsed.success)
		throw new ActionFailure(502, "Docker returned an invalid container state");
	const value = parsed.data;
	return {
		id: value.Id,
		name: value.Name.replace(/^\/+/, ""),
		state: value.State.Status,
		health: value.State.Health?.Status ?? null,
		image: value.Config?.Image || null,
		startedAt: value.State.StartedAt ?? null,
		finishedAt: value.State.FinishedAt ?? null,
		exitCode: value.State.ExitCode ?? null,
		restartCount: value.RestartCount ?? null,
	};
}

/** One GET through the saved read-only connection, with that connection's own key. */
async function readDocker(
	provider: Prepared["provider"],
	path: string,
	deps?: DockerRestartDeps,
): Promise<unknown> {
	let saved: ReturnType<typeof openSavedConnection>;
	try {
		saved = openSavedConnection(provider.id, {
			fetchImpl: deps?.dockerFetch,
		});
	} catch (error) {
		if (
			error instanceof ProviderError &&
			error.message === DOCKER_RESTART_TOKEN_CONFLICT
		)
			throw new ActionFailure(error.status, error.message);
		throw error;
	}
	// The saved key may travel over plain HTTP, so it must not carry the restart key in any form:
	// a header drops spaces around it, and its "=" padding is no secret.
	const conflict = dockerRestartCredentialsConflict(
		saved.credentials,
		restartConfig(true).token,
	);
	if (conflict) throw new ActionFailure(409, conflict);
	const read = createProviderRequest(provider.origin, {
		fetchImpl: saved.fetchImpl,
		allowedMethods: ["GET"],
	});
	return read(path, {
		headers: saved.credentials.token
			? { Authorization: `Bearer ${saved.credentials.token}` }
			: undefined,
	});
}

/** One request to the owner's restart endpoint, with its own key. */
async function callRestartEndpoint(
	config: RestartConfig,
	method: "GET" | "POST",
	path: string,
	options: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<unknown> {
	requireRestartConnection(config);
	return createProviderRequest(config.endpoint, {
		...options,
		allowedMethods: [method],
	})(path, {
		method,
		headers: { Authorization: `Bearer ${config.token}` },
	});
}

/**
 * The endpoint must refuse both a missing key and a random wrong key before it receives the real one,
 * for reading and for restarting. The restart asked for names a random container ID that no daemon has,
 * so an endpoint that lets it through answers "not found" and nothing is restarted.
 *
 * A refusal may also come from a list of allowed containers instead of the key. So the same request with
 * the real key must reach Docker and answer "not found": only the key then decides.
 */
async function requireRestartAuthentication(
	config: RestartConfig,
	deps?: DockerRestartDeps,
): Promise<void> {
	requireRestartConnection(config);
	const nobody = randomBytes(32).toString("hex");
	const wrong = `Bearer ${randomBytes(32).toString("base64url")}`;
	const restart = `/containers/${nobody}/restart`;
	for (const [method, path, authorization] of [
		["GET", "/info", undefined],
		["GET", "/info", wrong],
		["POST", restart, undefined],
		["POST", restart, wrong],
		["POST", restart, `Bearer ${config.token}`],
	] as const) {
		const real = authorization === `Bearer ${config.token}`;
		let status: number | undefined;
		await createProviderRequest(config.endpoint, {
			allowedMethods: [method],
			fetchImpl: async (...args) => {
				const response = await (deps?.restartFetch ?? fetch)(...args);
				status = response.status;
				return response;
			},
		})(path, {
			method,
			headers: authorization ? { Authorization: authorization } : undefined,
		}).catch(() => undefined);
		if (real && status !== 404)
			throw new ActionFailure(
				502,
				"Docker restart endpoint must check the key first and pass any container ID on to Docker",
			);
		if (!real && status !== 401 && status !== 403)
			throw new ActionFailure(
				502,
				"Docker restart endpoint must refuse unauthenticated requests with HTTP 401 or 403",
			);
	}
}

// Docker does not promise a format for the daemon's ID, only that it is unique.
const daemonSchema = z.looseObject({
	ID: z.string().regex(/^[\x21-\x7e]{16,256}$/),
});

async function daemonId(side: string, info: Promise<unknown>): Promise<string> {
	const raw = await info.catch((error) => {
		if (error instanceof ActionFailure) throw error;
		throw new ActionFailure(
			502,
			`Could not read the Docker daemon's identity through the ${side}`,
		);
	});
	const parsed = daemonSchema.safeParse(raw);
	if (!parsed.success)
		throw new ActionFailure(
			502,
			`The ${side} returned no valid Docker daemon identity`,
		);
	return parsed.data.ID;
}

/**
 * Both connections must reach the same Docker daemon, or a restart would act on another host than
 * the one read. The read-only side is asked first, so a refusal there contacts nothing else.
 */
async function proveSameDaemon(
	{ provider, config }: Prepared,
	deps?: DockerRestartDeps,
): Promise<string> {
	const readable = await daemonId(
		"read-only connection",
		readDocker(provider, "/info", deps),
	);
	await requireRestartAuthentication(config, deps);
	const writable = await daemonId(
		"restart endpoint",
		callRestartEndpoint(config, "GET", "/info", {
			fetchImpl: deps?.restartFetch,
		}),
	);
	if (readable !== writable)
		throw new ActionFailure(
			409,
			"The restart endpoint and the read-only connection reach different Docker daemons",
		);
	return digest(writable);
}

async function inspect(
	input: Input,
	deps?: DockerRestartDeps,
): Promise<Prepared> {
	const provider = loadProvider(input.providerId);
	try {
		const state = observed(
			await readDocker(provider, `/containers/${input.containerId}/json`, deps),
		);
		if (!sameId(input.containerId, state.id))
			throw new ActionFailure(409, "Docker returned a different container");
		return { provider, config: restartConfig(true), observed: state };
	} catch (error) {
		if (error instanceof ActionFailure) throw error;
		if (error instanceof ProviderError)
			throw new ActionFailure(error.status, error.message);
		throw new ActionFailure(502, "Could not read Docker container state");
	}
}

function isAncharr(state: Observed): boolean {
	return (
		/(?:^|[._-])ancharr(?:$|[._-])/i.test(state.name) ||
		/(?:^|\/)ancharr(?::|@|$)/i.test(state.image ?? "")
	);
}

function assertAllowed(input: Input, prepared: Prepared): void {
	const { config, observed: state } = prepared;
	const hostname = process.env.HOSTNAME;
	const hostId =
		hostname && CONTAINER_ID_PATTERN.test(hostname) ? hostname : null;
	if (
		[config.ancharrId, hostId, config.ingressId].some(
			(id) => id && sameId(id, input.containerId),
		) ||
		[config.ancharrId, hostId, config.ingressId].some(
			(id) => id && sameId(id, state.id),
		)
	)
		throw new ActionFailure(403, "This container is protected from restart");
	if (isAncharr(state))
		throw new ActionFailure(403, "Ancharr cannot restart its own container");
	if (!RESTART_STATES.has(state.state))
		throw new ActionFailure(
			409,
			`Container state ${state.state} cannot be restarted`,
		);
	if (prepared.provider.origin === config.endpoint)
		throw new ActionFailure(
			409,
			"Docker restart requires an endpoint separate from the read-only connection",
		);
}

async function prepare(
	input: Input,
	deps?: DockerRestartDeps,
): Promise<Proven> {
	const config = restartConfig(true);
	requireRestartConnection(config);
	if (
		[config.ancharrId, config.ingressId].some(
			(id) => id && sameId(id, input.containerId),
		)
	)
		throw new ActionFailure(403, "This container is protected from restart");
	const prepared = await inspect(input, deps);
	assertAllowed(input, prepared);
	// A recreated container has a new ID, and the saved one then protects nothing.
	for (const [name, id] of [
		["ANCHARR_DOCKER_ANCHARR_CONTAINER_ID", config.ancharrId],
		["ANCHARR_DOCKER_INGRESS_CONTAINER_ID", config.ingressId],
	] as const) {
		if (!id) throw new ActionFailure(409, `${name} is not set`);
		await inspect({ ...input, containerId: id }, deps).catch((error) => {
			// The JSON transport answers 502 for every refusal; its message has the real status.
			if (error instanceof ActionFailure && error.message.endsWith("HTTP 404"))
				throw new ActionFailure(
					409,
					`The container in ${name} no longer exists. Save its current ID before a restart.`,
				);
			throw error;
		});
	}
	return { ...prepared, daemon: await proveSameDaemon(prepared, deps) };
}

function plan(
	input: StoredInput,
	actor: ActionActor,
	prepared: Proven,
): WritePlan {
	return {
		action: DOCKER_RESTART_ACTION,
		version: VERSION,
		actor,
		target: `docker:${input.providerId}:${input.containerId}`,
		input,
		current: {
			provider: prepared.provider.fingerprint,
			restart: prepared.config.fingerprint,
			daemon: prepared.daemon,
			observed: prepared.observed,
		},
		expiresInMs: 60_000,
		execute() {
			throw new ActionFailure(500, "Remote action needs a claimed approval");
		},
	};
}

/** Propose one restart against live state; only the signed-in admin UI may call this action. */
export async function proposeDockerRestart(
	raw: unknown,
	actor: ActionActor,
	deps?: DockerRestartDeps,
) {
	let target: string | undefined;
	try {
		if (actor !== "ui") throw new ActionFailure(404, "Unknown action");
		await requireAdmin();
		const ids = parse(dockerRestartInputSchema, raw);
		target = `docker:${ids.providerId}:${ids.containerId}`;
		const prepared = await prepare(ids, deps);
		const input: StoredInput = {
			...ids,
			containerId: prepared.observed.id,
			observed: prepared.observed,
		};
		await requireAdmin();
		const job = proposeAction(plan(input, actor, prepared));
		target = job.target;
		auditAction(actor, "docker.restart.plan", "ok", target);
		return { job };
	} catch (error) {
		auditAction(actor, "docker.restart.plan", "denied", target);
		throw error;
	}
}

function busy(id: string, target: string, readAt: Date): boolean {
	const lockSince = new Date(Date.now() - WRITE_LOCK_MS);
	return Boolean(
		db
			.select({ id: jobs.id })
			.from(jobSteps)
			.innerJoin(jobs, eq(jobSteps.jobId, jobs.id))
			.where(
				and(
					eq(jobs.action, DOCKER_RESTART_ACTION),
					eq(jobs.target, target),
					ne(jobs.id, id),
					or(
						and(eq(jobSteps.name, "verify"), gte(jobSteps.createdAt, readAt)),
						and(
							eq(jobSteps.name, "approval"),
							eq(jobSteps.status, "approved"),
							or(
								gte(jobSteps.createdAt, readAt),
								and(eq(jobs.status, "running"), gte(jobs.createdAt, lockSince)),
							),
						),
					),
				),
			)
			.get(),
	);
}

function unchanged(before: Observed, after: Observed): boolean {
	return JSON.stringify(before) === JSON.stringify(after);
}

function restarted(before: Observed, after: Observed): boolean {
	if (after.state !== "running") return false;
	if (before.state !== "running") return true;
	if (before.startedAt && after.startedAt)
		return before.startedAt !== after.startedAt;
	if (before.restartCount !== null && after.restartCount !== null)
		return after.restartCount > before.restartCount;
	return false;
}

/**
 * Re-read the approved container, claim its exact hash once, send one POST to the separate
 * owner-configured origin, then settle from one read-back. Unknown outcomes are never retried.
 */
export async function approveDockerRestart(
	id: string,
	planHash: string,
	deps?: DockerRestartDeps,
) {
	let target = id;
	let claimed = false;
	try {
		await requireAdmin();
		const open = checkApproval(id, planHash);
		if ("replay" in open) return open.replay;
		const { action, actor, inputJson } = open.pending;
		if (action !== DOCKER_RESTART_ACTION || actor !== "ui")
			throw new ActionFailure(409, "Approval does not match");
		const input = parse(storedInputSchema, JSON.parse(inputJson));
		target = `docker:${input.providerId}:${input.containerId}`;
		const readAt = new Date();
		const fresh = await prepare(input, deps);
		// Nothing is awaited between this answer and the restart request.
		await requireAdmin();
		const claim = claimAction(id, planHash, (name, storedInput, actor) => {
			if (
				name !== DOCKER_RESTART_ACTION ||
				actor !== "ui" ||
				JSON.stringify(storedInput) !== JSON.stringify(input)
			)
				throw new ActionFailure(409, "Approval does not match");
			if (busy(id, target, readAt))
				throw new ActionFailure(
					409,
					"Another restart for this container was just attempted",
				);
			return plan(input, actor, {
				provider: loadProvider(input.providerId),
				config: restartConfig(true),
				observed: fresh.observed,
				daemon: fresh.daemon,
			});
		});
		if ("replay" in claim) return claim.replay;
		claimed = true;
		const step = (name: string, status: string, observedState?: Observed) =>
			recordRunningStep(
				id,
				`docker.${name}`,
				status,
				observedState
					? `docker:${input.providerId}:${observedState.id}`
					: target,
			);
		step("recheck", "matched", fresh.observed);
		step("write", "sending");

		let httpStatus: number | undefined;
		let applied: "accepted" | "rejected" | "unknown";
		try {
			await callRestartEndpoint(
				fresh.config,
				"POST",
				`/containers/${fresh.observed.id}/restart`,
				{
					fetchImpl: async (...args) => {
						const response = await (deps?.restartFetch ?? fetch)(...args);
						httpStatus = response.status;
						return response;
					},
					timeoutMs: deps?.restartTimeoutMs ?? RESTART_TIMEOUT_MS,
				},
			);
			applied =
				httpStatus === 204 || httpStatus === 200 ? "accepted" : "unknown";
		} catch (error) {
			applied =
				error instanceof ActionFailure
					? "rejected"
					: httpStatus === 408
						? "unknown"
						: httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500
							? "rejected"
							: "unknown";
		}
		step("write", applied);

		const after = await inspect(input, deps)
			.then((result) => result.observed)
			.catch(() => null);
		const same =
			after !== null &&
			after.id === fresh.observed.id &&
			after.name === fresh.observed.name &&
			after.image === fresh.observed.image;
		const verified = same && restarted(fresh.observed, after);
		step(
			"readback",
			verified ? "restarted" : same ? after.state : "unknown",
			after ?? undefined,
		);
		const status =
			applied === "accepted" && verified
				? "succeeded"
				: applied === "rejected" && same && unchanged(fresh.observed, after)
					? "failed"
					: "unverified";
		const guidance =
			status === "succeeded"
				? `Read-back confirms ${fresh.observed.name} restarted.`
				: status === "failed"
					? "The dedicated Docker restart endpoint refused the request and the observed state is unchanged."
					: `Outcome unknown for ${fresh.observed.name}. Inspect the container manually; Ancharr will not retry this restart.`;
		const settled = settleAction(id, {
			status,
			applied,
			resourceId: target,
			result: {
				providerId: input.providerId,
				containerId: input.containerId,
				observedId: fresh.observed.id,
				previousState: fresh.observed.state,
				observedState: after?.state ?? "unknown",
				outcome: status,
				guidance,
			},
		});
		auditAction(
			"ui",
			"docker.restart",
			status === "succeeded" ? "ok" : status === "failed" ? "denied" : "error",
			target,
		);
		return settled;
	} catch (error) {
		auditAction("ui", "docker.restart", claimed ? "error" : "denied", target);
		throw error;
	}
}

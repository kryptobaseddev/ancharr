import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { providers as providersTable, providerWriteGrants } from "#/db/schema";
import {
	type ActionActor,
	ActionFailure,
	auditAction,
	claimAction,
	settleAction,
	type WritePlan,
} from "#/lib/actions/journal.server";
import { connectionRefusal } from "#/lib/discovery/approved-scope.server";
import { needsPin, scenePinId } from "#/lib/pins/pins.server";
import {
	type DownloadControlDeps,
	fingerprint,
} from "./download-control.server";
import {
	homeEntityName,
	homeEntitySchema,
	sceneContents,
} from "./media.server";
import { connectionOrigin } from "./pinned-fetch.server";
import { createProviderRequest, ProviderError } from "./provider-fetch.server";
import { homeEntityPrefix } from "./providers";
import {
	listPublicProviders,
	openSavedConnection,
	parseStoredConfig,
} from "./registry.server";
import { upstreamsOf } from "./upstreams.server";

/** Registry name of the one Home Assistant write; approvals route here by this name. */
export const SCENE_CONTROL_ACTION = "home_turn_on_scene";
const CAPABILITY = "home.scenes.turn_on";
const sceneIdSchema = z.string().regex(/^scene\.[a-z0-9_]{1,140}$/);

/** No address, service name or data input: only a saved connection and a scene it listed. */
export const sceneControlInputSchema = z.strictObject({
	providerId: z
		.string()
		.trim()
		.min(1)
		.max(128)
		.describe("ID of a saved Home Assistant connection from home_list_scenes"),
	sceneId: sceneIdSchema.describe(
		"Exact scene ID from home_list_scenes, such as scene.movie_night",
	),
});
type SceneInput = z.output<typeof sceneControlInputSchema>;

/** Resolve an owner-saved, enabled Home Assistant connection; never accepts caller URLs. */
function loadConnection(providerId: string) {
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, providerId))
		.get();
	if (!row) throw new ActionFailure(404, "Home Assistant connection not found");
	if (row.driver !== "home-assistant")
		throw new ActionFailure(409, "This connection has no scenes");
	if (!row.enabled)
		throw new ActionFailure(409, "Home Assistant connection is disabled");
	const stored = parseStoredConfig(row.configJson);
	let origin: string;
	try {
		origin = connectionOrigin(row.driver, row.baseUrl, stored.pin);
	} catch {
		throw new ActionFailure(
			409,
			"Home Assistant connection address is not allowed",
		);
	}
	const upstreams =
		(stored.pin && upstreamsOf(origin, stored.pin, listPublicProviders())) ??
		[];
	const refusal = connectionRefusal(origin, stored.pin?.address, upstreams);
	if (refusal) throw new ActionFailure(409, refusal);
	if (!stored.credentialsEnc)
		throw new ActionFailure(409, "Home Assistant has no saved token");
	return { row, origin, stored, fingerprint: fingerprint(row, stored) };
}
type Connection = ReturnType<typeof loadConnection>;

function controlsEnabled(connection: Connection): boolean {
	const grant = db
		.select()
		.from(providerWriteGrants)
		.where(eq(providerWriteGrants.providerId, connection.row.id))
		.get();
	return (
		grant?.capability === CAPABILITY &&
		grant.fingerprint === connection.fingerprint
	);
}

function requireControls(connection: Connection): void {
	if (!controlsEnabled(connection))
		throw new ActionFailure(409, "Scenes are off for this connection");
}

/** What the owner confirms: the scene's name and every thing it switches, shown or counted. */
interface SceneIdentity {
	name: string;
	members: string;
}

/**
 * The scene as the last check saved it, which is what every screen shows. Asked again at approval:
 * without it the page could not have said what the scene switches.
 */
function savedScene({ stored }: Connection, sceneId: string): SceneIdentity {
	const { reading } = stored;
	const listed = reading?.ok
		? reading.items.find(({ id }) => id === `${homeEntityPrefix}${sceneId}`)
		: undefined;
	if (!listed?.labels?.members)
		throw new ActionFailure(
			409,
			"The last check does not say what this scene switches; select Check and try again",
		);
	if (listed.detail === "Not reachable")
		throw new ActionFailure(409, "Home Assistant could not reach this scene");
	return { name: listed.name, members: listed.labels.members };
}

function plan(
	input: SceneInput,
	connection: Connection,
	{ name, members }: SceneIdentity,
): Pick<WritePlan, "current" | "execute" | "target"> {
	return {
		target: `home-assistant:${input.providerId}:${input.sceneId}`,
		current: {
			providerId: connection.row.id,
			fingerprint: connection.fingerprint,
			sceneId: input.sceneId,
			name,
			members,
		},
		execute() {
			// Remote effects never run inside the SQLite approval transaction.
			throw new ActionFailure(500, "Remote action needs a claimed approval");
		},
	};
}

/** Checked against the saved connection and its last reading only. No network traffic. */
export function prepareSceneControl(
	input: SceneInput,
	_actor: ActionActor,
): Pick<WritePlan, "current" | "execute" | "target"> {
	const connection = loadConnection(input.providerId);
	requireControls(connection);
	return plan(input, connection, savedScene(connection, input.sceneId));
}

export const sceneRows = z.object({
	connections: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			controlsEnabled: z.boolean(),
			checkedAt: z.string().nullable(),
		}),
	),
	scenes: z.array(
		z.object({
			providerId: z.string(),
			sceneId: z.string(),
			name: z.string(),
			/** Null when the last check does not tell. */
			changes: z.string().nullable(),
			kinds: z.string().nullable(),
			/** False for a reading from before scenes were told: one check is needed first. */
			known: z.boolean(),
			reachable: z.boolean(),
			/** Whether turning it on also asks for a PIN. */
			pin: z.boolean(),
		}),
	),
});

/** Every saved Home Assistant connection with its opt-in state, and the scenes of its last check. */
export async function listScenes(): Promise<z.output<typeof sceneRows>> {
	const rows = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.driver, "home-assistant"))
		.all();
	return {
		connections: rows.map((row) => {
			let enabled = false;
			try {
				enabled = controlsEnabled(loadConnection(row.id));
			} catch {
				// A connection that cannot be used cannot turn anything on.
			}
			return {
				providerId: row.id,
				providerName: row.name,
				controlsEnabled: enabled,
				checkedAt: parseStoredConfig(row.configJson).reading?.checkedAt ?? null,
			};
		}),
		scenes: await withPinRule(
			rows.flatMap((row) => {
				const { reading } = parseStoredConfig(row.configJson);
				if (!reading?.ok) return [];
				return reading.items.flatMap(({ id, name, detail, labels }) => {
					const sceneId = id.slice(homeEntityPrefix.length);
					return id.startsWith(homeEntityPrefix) &&
						sceneIdSchema.safeParse(sceneId).success
						? [
								{
									providerId: row.id,
									sceneId,
									name,
									changes: labels?.changes ?? null,
									kinds: labels?.kinds ?? null,
									known: labels?.members !== undefined,
									reachable: detail !== "Not reachable",
								},
							]
						: [];
				});
			}),
		),
	};
}

const withPinRule = <T extends { providerId: string; sceneId: string }>(
	scenes: T[],
) =>
	Promise.all(
		scenes.map(async (scene) => ({
			...scene,
			pin: await needsPin(scenePinId(scene.sceneId)),
		})),
	);

/** Human admin opt-in, off by default. Never exposed to AI or MCP. */
export function setSceneAccess(
	providerId: string,
	enabled: boolean,
	adminId: string,
) {
	const result = db.transaction(
		(tx) => {
			// Turning it off needs only the connection; turning it on needs a usable one.
			const row = tx
				.select({ driver: providersTable.driver })
				.from(providersTable)
				.where(eq(providersTable.id, providerId))
				.get();
			if (!row)
				throw new ActionFailure(404, "Home Assistant connection not found");
			if (row.driver !== "home-assistant")
				throw new ActionFailure(409, "This connection has no scenes");
			const connection = enabled ? loadConnection(providerId) : null;
			tx.delete(providerWriteGrants)
				.where(
					and(
						eq(providerWriteGrants.providerId, providerId),
						eq(providerWriteGrants.capability, CAPABILITY),
					),
				)
				.run();
			if (connection)
				tx.insert(providerWriteGrants)
					.values({
						providerId,
						capability: CAPABILITY,
						fingerprint: connection.fingerprint,
						grantedBy: adminId,
						grantedAt: new Date(),
					})
					.run();
			return { providerId, controlsEnabled: enabled };
		},
		{ behavior: "immediate" },
	);
	auditAction(
		"ui",
		enabled ? "home.scenes.enable" : "home.scenes.disable",
		"ok",
		providerId,
	);
	return result;
}

type LiveScene =
	| { found: true; scene: SceneIdentity; state: string }
	| { found: false }
	| undefined;

/** The scene as Home Assistant has it now; undefined when it could not be read. */
async function readScene(
	{ origin }: Connection,
	headers: HeadersInit,
	sceneId: string,
	fetchImpl: typeof fetch,
): Promise<LiveScene> {
	let status: number | undefined;
	try {
		const read = createProviderRequest(origin, {
			fetchImpl: async (...args) => {
				const response = await fetchImpl(...args);
				status = response.status;
				return response;
			},
			allowedMethods: ["GET"],
		});
		const parsed = homeEntitySchema.safeParse(
			await read(`/api/states/${sceneId}`, { headers }),
		);
		if (!parsed.success || parsed.data.entity_id !== sceneId) return;
		return {
			found: true,
			scene: {
				name: homeEntityName(parsed.data),
				members: sceneContents(parsed.data).members,
			},
			state: parsed.data.state,
		};
	} catch {
		return status === 404 ? { found: false } : undefined;
	}
}

async function turnOn(
	{ origin }: Connection,
	headers: HeadersInit,
	sceneId: string,
	fetchImpl: typeof fetch,
): Promise<"accepted" | "rejected" | "unknown"> {
	let status: number | undefined;
	try {
		await createProviderRequest(origin, {
			fetchImpl: async (...args) => {
				const response = await fetchImpl(...args);
				status = response.status;
				return response;
			},
			allowedMethods: ["POST"],
		})("/api/services/scene/turn_on", {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ entity_id: sceneId }),
		});
		return "accepted";
	} catch (error) {
		return error instanceof ProviderError &&
			status !== undefined &&
			status >= 400 &&
			status < 500
			? "rejected"
			: "unknown";
	}
}

/**
 * Fresh read, one-shot claim, one write, read back, settle; the write is never repeated.
 * A scene's state is the time it was last turned on, written before its devices are switched. So a
 * new time proves that Home Assistant started the scene, never that each device followed.
 */
export async function approveSceneControl(
	id: string,
	planHash: string,
	job: { inputJson: string; status: string },
	deps?: DownloadControlDeps,
	/** Asked once more after the scene was read and right before it is turned on. */
	stillAllowed?: () => Promise<void>,
) {
	const refuse = (message = "Plan is no longer pending"): never => {
		throw new ActionFailure(409, message);
	};
	if (job.status !== "pending") {
		const claim = claimAction(id, planHash, () => refuse());
		return "replay" in claim ? claim.replay : refuse();
	}
	const parsed = sceneControlInputSchema.safeParse(JSON.parse(job.inputJson));
	if (!parsed.success) throw new ActionFailure(409, "Approval does not match");
	const input = parsed.data;
	const connection = loadConnection(input.providerId);
	requireControls(connection);
	savedScene(connection, input.sceneId);

	let saved: ReturnType<typeof openSavedConnection>;
	try {
		saved = openSavedConnection(connection.row.id, {
			fetchImpl: deps?.fetchImpl,
			reach: deps?.reach,
		});
	} catch {
		throw new ActionFailure(
			409,
			"The saved Home Assistant token is unavailable",
		);
	}
	if (!saved.credentials.token)
		throw new ActionFailure(
			409,
			"The saved Home Assistant token is unavailable",
		);
	const headers = { Authorization: `Bearer ${saved.credentials.token}` };
	const fetchImpl = saved.fetchImpl ?? fetch;

	const before = await readScene(connection, headers, input.sceneId, fetchImpl);
	if (!before)
		throw new ActionFailure(502, "Could not recheck the scene; try again");
	await stillAllowed?.();

	const claim = claimAction(id, planHash, (name, storedInput, actor) => {
		if (name !== SCENE_CONTROL_ACTION) refuse("Approval does not match");
		const current = loadConnection(input.providerId);
		requireControls(current);
		savedScene(current, input.sceneId);
		if (
			current.fingerprint !== connection.fingerprint ||
			!before.found ||
			before.state === "unavailable" ||
			JSON.stringify(storedInput) !== JSON.stringify(input)
		)
			throw new ActionFailure(409, "Scene changed");
		return {
			action: SCENE_CONTROL_ACTION,
			version: 1,
			actor,
			input,
			// Another name or other things to switch make another revision: the plan is stale.
			...plan(input, current, before.scene),
		};
	});
	if ("replay" in claim) return claim.replay;
	if (!before.found) throw new ActionFailure(409, "Scene changed");

	const applied = await turnOn(connection, headers, input.sceneId, fetchImpl);
	const after = await readScene(connection, headers, input.sceneId, fetchImpl);
	const turnedOnAt =
		after?.found &&
		after.state !== before.state &&
		z.iso.datetime({ offset: true }).safeParse(after.state).success
			? after.state
			: undefined;
	return settleAction(id, {
		status:
			turnedOnAt && applied === "accepted"
				? "succeeded"
				: applied === "rejected" && after?.found && after.state === before.state
					? "failed"
					: "unverified",
		applied,
		resourceId: `${homeEntityPrefix}${input.sceneId}`,
		result: {
			providerId: input.providerId,
			sceneId: input.sceneId,
			name: before.scene.name,
			applied,
			observed: turnedOnAt
				? "turned on"
				: !after
					? "unreadable"
					: after.found
						? "unchanged"
						: "missing",
			...(turnedOnAt && { turnedOnAt }),
			verifiedAt: new Date().toISOString(),
		},
	});
}

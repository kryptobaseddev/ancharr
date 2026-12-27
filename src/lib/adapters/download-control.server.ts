import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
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
import {
	classifyTransferStatus,
	type DownloadOperation,
	type DownloadTransferState,
	isSupportedDownloadDriver,
	isValidTransferId,
	SUPPORTED_DOWNLOAD_DRIVERS,
	type SupportedDownloadDriver,
	supportedOperationsFor,
} from "./download-control";
import { connectionOrigin, type Reach } from "./pinned-fetch.server";
import { createProviderRequest, ProviderError } from "./provider-fetch.server";
import {
	listPublicProviders,
	openSavedConnection,
	parseStoredConfig,
} from "./registry.server";
import { upstreamsOf } from "./upstreams.server";

export {
	classifyTransferStatus,
	type DownloadOperation,
	type DownloadTransferState,
	isSupportedDownloadDriver,
	SUPPORTED_DOWNLOAD_DRIVERS,
	type SupportedDownloadDriver,
};

/** Registry name of the per-download pause/resume write; approvals route here by this name. */
export const DOWNLOAD_CONTROL_ACTION = "download_control_transfer";
const CAPABILITY = "downloads.transfers.control";

/** No address, path, credential or permission input: only a saved connection ID, transfer ID and operation. */
export const downloadControlInputSchema = z.strictObject({
	providerId: z
		.string()
		.trim()
		.min(1)
		.max(128)
		.describe(
			"ID of a saved SABnzbd or NZBGet connection from downloads_list_transfers",
		),
	transferId: z
		.string()
		.trim()
		.min(1)
		.max(128)
		.describe(
			"Exact transfer ID from the downloader (SABnzbd nzo_id or NZBGet NZBID)",
		),
	operation: z.enum(["pause", "resume"]),
});
type ControlInput = z.output<typeof downloadControlInputSchema>;

/** Injected transport for synthetic tests; production uses the platform or pinned fetch. */
export interface DownloadControlDeps {
	fetchImpl?: typeof fetch;
	reach?: Reach;
}

function assertValidTransferId(
	driver: SupportedDownloadDriver,
	transferId: string,
): void {
	if (!isValidTransferId(driver, transferId)) {
		throw new ActionFailure(
			400,
			driver === "sabnzbd"
				? "Invalid SABnzbd transfer ID"
				: "Invalid NZBGet transfer ID",
		);
	}
}

function requiredPreState(
	operation: DownloadOperation,
): Exclude<DownloadTransferState, "other"> {
	return operation === "pause" ? "pausable" : "paused";
}

function targetStateFor(
	operation: DownloadOperation,
): Exclude<DownloadTransferState, "other"> {
	return operation === "pause" ? "paused" : "pausable";
}

function normalizeTransferName(
	raw: string | undefined,
	secrets: readonly string[] = [],
): string | null {
	if (!raw) return null;
	let output = raw.trim();
	if (!output) return null;
	for (const secret of secrets) {
		if (secret.length >= 4 && output.includes(secret)) {
			output = output.split(secret).join("[redacted]");
		}
	}
	output = output.slice(0, 160).trim();
	return output || null;
}

type ProviderRow = typeof providersTable.$inferSelect;
type StoredConfig = ReturnType<typeof parseStoredConfig>;

/** One address, one credential: a grant ends when either changes. */
export function fingerprint(row: ProviderRow, stored: StoredConfig): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				row.id,
				row.driver,
				row.baseUrl,
				stored.credentialsEnc ?? null,
				stored.pin?.address ?? null,
				stored.pin?.tlsKeySha256 ?? null,
			]),
		)
		.digest("hex");
}

function loadProviderRow(providerId: string): {
	row: ProviderRow;
	driver: SupportedDownloadDriver;
} {
	const row = db
		.select()
		.from(providersTable)
		.where(eq(providersTable.id, providerId))
		.get();
	if (!row) throw new ActionFailure(404, "Download connection not found");
	if (!isSupportedDownloadDriver(row.driver))
		throw new ActionFailure(
			409,
			"Provider does not support per-download pause or resume",
		);
	return { row, driver: row.driver };
}

/** Resolve an owner-saved, enabled SABnzbd/NZBGet connection; never accepts caller URLs. */
function loadConnection(providerId: string) {
	const { row, driver } = loadProviderRow(providerId);
	if (!row.enabled)
		throw new ActionFailure(409, "Download connection is disabled");
	const stored = parseStoredConfig(row.configJson);
	let origin: string;
	try {
		origin = connectionOrigin(driver, row.baseUrl, stored.pin);
	} catch {
		throw new ActionFailure(409, "Download connection address is not allowed");
	}
	const upstreams =
		(stored.pin && upstreamsOf(origin, stored.pin, listPublicProviders())) ??
		[];
	const refusal = connectionRefusal(origin, stored.pin?.address, upstreams);
	if (refusal) throw new ActionFailure(409, refusal);
	if (!stored.credentialsEnc)
		throw new ActionFailure(
			409,
			"Download connection has no saved credentials",
		);
	return {
		row,
		driver,
		origin,
		stored,
		fingerprint: fingerprint(row, stored),
	};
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
		throw new ActionFailure(
			409,
			"Download controls are off for this connection",
		);
}

function readingItemId(
	driver: SupportedDownloadDriver,
	transferId: string,
): string {
	return `${driver}:transfer:${transferId}`;
}

interface TransferSnapshot {
	name: string;
	state: DownloadTransferState;
}

function plan(
	input: ControlInput,
	connection: Connection,
	transfer: TransferSnapshot,
): Pick<WritePlan, "current" | "execute" | "target"> {
	return {
		target: `${connection.driver}:${input.providerId}:transfer:${input.transferId}`,
		// Revision binds exact connection, credentials/pin, transfer identity and pre-action state.
		current: {
			providerId: connection.row.id,
			driver: connection.driver,
			fingerprint: connection.fingerprint,
			transferId: input.transferId,
			name: transfer.name,
			state: transfer.state,
		},
		execute() {
			// Remote effects never run inside the SQLite approval transaction.
			throw new ActionFailure(500, "Remote action needs a claimed approval");
		},
	};
}

/** Propose-time validation against saved connection policy and last confirmed reading only. Zero network traffic. */
export function prepareDownloadControl(
	input: ControlInput,
	_actor: ActionActor,
): Pick<WritePlan, "current" | "execute" | "target"> {
	// Validate provider capability and transfer ID format before touching grants or readings.
	const { driver } = loadProviderRow(input.providerId);
	assertValidTransferId(driver, input.transferId);
	const connection = loadConnection(input.providerId);
	requireControls(connection);

	const listed = connection.stored.reading?.ok
		? connection.stored.reading.items.find(
				(item) =>
					item.kind === "transfer" &&
					item.id === readingItemId(connection.driver, input.transferId),
			)
		: undefined;
	if (!listed)
		throw new ActionFailure(
			409,
			"Transfer is not present in the last check; select Check and try again",
		);
	const name = normalizeTransferName(listed.name);
	if (!name)
		throw new ActionFailure(
			409,
			"Transfer has no verified identity; select Check and try again",
		);
	const state = classifyTransferStatus(connection.driver, listed.status);
	if (state !== requiredPreState(input.operation)) {
		if (input.operation === "pause") {
			throw new ActionFailure(
				409,
				state === "paused"
					? "Transfer is already paused in the last check"
					: "Transfer cannot be paused in its current state",
			);
		}
		throw new ActionFailure(409, "Transfer is not paused in the last check");
	}
	return plan(input, connection, { name, state });
}

/**
 * Every saved SABnzbd/NZBGet connection with its opt-in state, plus transfers from the last
 * confirmed readings. Connections are listed even when disabled, unchecked or failed so an
 * admin can always revoke write access. No provider calls are made.
 */
export async function listDownloadTransfers() {
	const rows = db
		.select()
		.from(providersTable)
		.where(inArray(providersTable.driver, [...SUPPORTED_DOWNLOAD_DRIVERS]))
		.all();
	const connections = rows.map((row) => {
		const driver = row.driver as SupportedDownloadDriver;
		const reading = parseStoredConfig(row.configJson).reading;
		let enabled = false;
		try {
			enabled = controlsEnabled(loadConnection(row.id));
		} catch {
			enabled = false;
		}
		return {
			providerId: row.id,
			providerName: row.name,
			driver,
			controlsEnabled: enabled,
			lastCheck: reading ? (reading.ok ? "ok" : "failed") : "unchecked",
			checkedAt: reading?.checkedAt ?? null,
		} as const;
	});
	const transfers = rows.flatMap((row) => {
		const driver = row.driver as SupportedDownloadDriver;
		const reading = parseStoredConfig(row.configJson).reading;
		if (!reading?.ok) return [];
		const enabled =
			connections.find((entry) => entry.providerId === row.id)
				?.controlsEnabled ?? false;
		const prefix = `${driver}:transfer:`;
		return reading.items.flatMap((item) => {
			if (item.kind !== "transfer" || !item.id.startsWith(prefix)) return [];
			const transferId = item.id.slice(prefix.length);
			if (!isValidTransferId(driver, transferId)) return [];
			const name = normalizeTransferName(item.name);
			if (!name) return [];
			const state = classifyTransferStatus(driver, item.status);
			return [
				{
					providerId: row.id,
					providerName: row.name,
					driver,
					transferId,
					name,
					status: item.status,
					state,
					progress: item.progress ?? null,
					detail: item.detail ?? "",
					checkedAt: reading.checkedAt,
					controlsEnabled: enabled,
					supportedOperations: supportedOperationsFor(state),
				},
			];
		});
	});
	return { connections, transfers };
}

export const downloadTransferRows = z.object({
	connections: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			driver: z.enum(SUPPORTED_DOWNLOAD_DRIVERS),
			controlsEnabled: z.boolean(),
			lastCheck: z.enum(["ok", "failed", "unchecked"]),
			checkedAt: z.string().nullable(),
		}),
	),
	transfers: z.array(
		z.object({
			providerId: z.string(),
			providerName: z.string(),
			driver: z.enum(SUPPORTED_DOWNLOAD_DRIVERS),
			transferId: z.string(),
			name: z.string(),
			status: z.string(),
			state: z.enum(["paused", "pausable", "other"]),
			progress: z.number().nullable(),
			detail: z.string(),
			checkedAt: z.string(),
			controlsEnabled: z.boolean(),
			supportedOperations: z.array(z.enum(["pause", "resume"])),
		}),
	),
});

/** Human admin opt-in, off by default. Never exposed to AI or MCP. */
export function setDownloadControlAccess(
	providerId: string,
	enabled: boolean,
	adminId: string,
) {
	const result = db.transaction(
		(tx) => {
			// Revoking needs only an existing supported downloader row; granting needs a usable connection.
			const row = tx
				.select({ driver: providersTable.driver })
				.from(providersTable)
				.where(eq(providersTable.id, providerId))
				.get();
			if (!row) throw new ActionFailure(404, "Download connection not found");
			if (!isSupportedDownloadDriver(row.driver))
				throw new ActionFailure(
					409,
					"Provider does not support per-download pause or resume",
				);
			const connection = enabled ? loadConnection(providerId) : null;
			tx.delete(providerWriteGrants)
				.where(
					and(
						eq(providerWriteGrants.providerId, providerId),
						eq(providerWriteGrants.capability, CAPABILITY),
					),
				)
				.run();
			if (connection) {
				tx.insert(providerWriteGrants)
					.values({
						providerId,
						capability: CAPABILITY,
						fingerprint: connection.fingerprint,
						grantedBy: adminId,
						grantedAt: new Date(),
					})
					.run();
			}
			return { providerId, controlsEnabled: enabled };
		},
		{ behavior: "immediate" },
	);
	auditAction(
		"ui",
		enabled ? "downloads.control.enable" : "downloads.control.disable",
		"ok",
		providerId,
	);
	return result;
}

const sabQueueSchema = z.object({
	queue: z.object({
		slots: z
			.array(
				z.object({
					nzo_id: z.string().optional(),
					filename: z.string().optional(),
					status: z.string().optional(),
				}),
			)
			.default([]),
	}),
});
const sabWriteSchema = z.object({
	status: z.boolean(),
});

const nzbGroupsSchema = z.object({
	result: z.array(
		z.object({
			NZBID: z.number().optional(),
			NZBName: z.string().optional(),
			Status: z.string().optional(),
		}),
	),
	error: z.unknown().optional(),
});
const nzbWriteSchema = z.object({
	result: z.boolean().nullable().optional(),
	error: z.unknown().optional(),
});

type LiveReadResult =
	| { ok: true; found: true; transfer: TransferSnapshot }
	| { ok: true; found: false }
	| { ok: false };

function nzbAuthHeaders(identity: string, token: string): HeadersInit {
	return {
		"Content-Type": "application/json",
		Authorization: `Basic ${Buffer.from(`${identity}:${token}`).toString("base64")}`,
	};
}

async function readLiveTransfer(
	connection: Connection,
	credentials: { identity?: string; token: string },
	transferId: string,
	fetchImpl: typeof fetch,
): Promise<LiveReadResult> {
	const secrets = [credentials.token, credentials.identity].filter(
		(value): value is string => Boolean(value),
	);
	try {
		if (connection.driver === "sabnzbd") {
			const read = createProviderRequest(connection.origin, {
				fetchImpl,
				allowedMethods: ["GET"],
			});
			const query = new URLSearchParams({
				mode: "queue",
				output: "json",
				apikey: credentials.token,
			});
			const parsed = sabQueueSchema.safeParse(await read(`/api?${query}`));
			if (!parsed.success) return { ok: false };
			const matches = parsed.data.queue.slots.filter(
				(slot) => slot.nzo_id === transferId,
			);
			if (matches.length === 0) return { ok: true, found: false };
			if (matches.length > 1) return { ok: false };
			const [slot] = matches;
			const name = normalizeTransferName(slot.filename, secrets);
			if (!name || !slot.status?.trim()) return { ok: false };
			return {
				ok: true,
				found: true,
				transfer: {
					name,
					state: classifyTransferStatus("sabnzbd", slot.status),
				},
			};
		}

		const identity = credentials.identity;
		if (!identity) return { ok: false };
		const read = createProviderRequest(connection.origin, {
			fetchImpl,
			allowedMethods: ["POST"],
		});
		const parsed = nzbGroupsSchema.safeParse(
			await read("/jsonrpc", {
				method: "POST",
				headers: nzbAuthHeaders(identity, credentials.token),
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: "listgroups",
					method: "listgroups",
					params: [0],
				}),
			}),
		);
		if (!parsed.success || parsed.data.error != null) return { ok: false };
		const numericId = Number(transferId);
		const matches = parsed.data.result.filter(
			(group) => group.NZBID === numericId,
		);
		if (matches.length === 0) return { ok: true, found: false };
		if (matches.length > 1) return { ok: false };
		const [group] = matches;
		const name = normalizeTransferName(group.NZBName, secrets);
		if (!name || !group.Status?.trim()) return { ok: false };
		return {
			ok: true,
			found: true,
			transfer: {
				name,
				state: classifyTransferStatus("nzbget", group.Status),
			},
		};
	} catch {
		return { ok: false };
	}
}

async function sendTransferControl(
	connection: Connection,
	credentials: { identity?: string; token: string },
	transferId: string,
	operation: DownloadOperation,
	fetchImpl: typeof fetch,
): Promise<"accepted" | "rejected" | "unknown"> {
	let httpStatus: number | undefined;
	const write = createProviderRequest(connection.origin, {
		fetchImpl: async (...args) => {
			const response = await fetchImpl(...args);
			httpStatus = response.status;
			return response;
		},
		allowedMethods: ["POST"],
	});
	try {
		if (connection.driver === "sabnzbd") {
			const body = new URLSearchParams({
				mode: "queue",
				name: operation,
				value: transferId,
				output: "json",
				apikey: credentials.token,
			}).toString();
			const raw = await write("/api", {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body,
			});
			const parsed = sabWriteSchema.safeParse(raw);
			if (!parsed.success) return "unknown";
			return parsed.data.status ? "accepted" : "rejected";
		}

		const identity = credentials.identity;
		if (!identity) return "rejected";
		const command = operation === "pause" ? "GroupPause" : "GroupResume";
		const raw = await write("/jsonrpc", {
			method: "POST",
			headers: nzbAuthHeaders(identity, credentials.token),
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: "editqueue",
				method: "editqueue",
				params: [command, "", [Number(transferId)]],
			}),
		});
		const parsed = nzbWriteSchema.safeParse(raw);
		if (!parsed.success) return "unknown";
		if (parsed.data.error != null || parsed.data.result === false)
			return "rejected";
		return parsed.data.result === true ? "accepted" : "unknown";
	} catch (error) {
		return error instanceof ProviderError &&
			httpStatus !== undefined &&
			httpStatus >= 400 &&
			httpStatus < 500
			? "rejected"
			: "unknown";
	}
}

function refuse(): never {
	throw new ActionFailure(409, "Plan is no longer pending");
}

function replayOrReject(claim: ReturnType<typeof claimAction>) {
	if ("replay" in claim) return claim.replay;
	throw new ActionFailure(409, "Plan is no longer pending");
}

/**
 * Two-phase approval: fresh live read, one-shot SQLite claim, single write, verification read,
 * settle. Never retries the write; any ambiguity is recorded as unverified rather than succeeded.
 */
export async function approveDownloadControl(
	id: string,
	planHash: string,
	job: { inputJson: string; status: string },
	deps?: DownloadControlDeps,
) {
	// A verified job replays its receipt without touching the provider again.
	if (job.status !== "pending")
		return replayOrReject(claimAction(id, planHash, refuse));
	const parsed = downloadControlInputSchema.safeParse(
		JSON.parse(job.inputJson),
	);
	if (!parsed.success) throw new ActionFailure(409, "Approval does not match");
	const input = parsed.data;

	// 1. Re-verify connection capability, transfer ID, grant and saved credentials before any call.
	const connection = loadConnection(input.providerId);
	assertValidTransferId(connection.driver, input.transferId);
	requireControls(connection);

	let saved: ReturnType<typeof openSavedConnection>;
	try {
		saved = openSavedConnection(connection.row.id, {
			fetchImpl: deps?.fetchImpl,
			reach: deps?.reach,
		});
	} catch {
		throw new ActionFailure(
			409,
			"Saved download client credentials are unavailable",
		);
	}
	const { identity, token } = saved.credentials;
	if (!token || (connection.driver === "nzbget" && !identity))
		throw new ActionFailure(
			409,
			"Saved download client credentials are unavailable",
		);
	const credentials = { identity, token };
	const fetchImpl = saved.fetchImpl ?? fetch;

	// Fresh live read outside any SQLite transaction. An unreadable provider leaves the plan pending.
	const before = await readLiveTransfer(
		connection,
		credentials,
		input.transferId,
		fetchImpl,
	);
	if (!before.ok)
		throw new ActionFailure(502, "Could not recheck the transfer; try again");

	// 2. Atomic one-shot claim. Connection, grant, identity and live state are re-verified under lock.
	const claim = claimAction(id, planHash, (name, storedInput, actor) => {
		if (name !== DOWNLOAD_CONTROL_ACTION)
			throw new ActionFailure(409, "Approval does not match");
		let current: Connection;
		try {
			current = loadConnection(input.providerId);
			requireControls(current);
		} catch {
			throw new ActionFailure(409, "Connection changed");
		}
		if (
			current.fingerprint !== connection.fingerprint ||
			!before.found ||
			before.transfer.state !== requiredPreState(input.operation) ||
			JSON.stringify(storedInput) !== JSON.stringify(input)
		)
			throw new ActionFailure(409, "Transfer changed");
		return {
			action: DOWNLOAD_CONTROL_ACTION,
			version: 1,
			actor,
			input,
			// A renamed/reused ID or changed live state produces a different revision -> stale.
			...plan(input, current, before.transfer),
		};
	});
	if ("replay" in claim) return claim.replay;
	// Type narrowing: claimAction above rejected when !before.found.
	if (!before.found) throw new ActionFailure(409, "Transfer changed");

	// 3. Exactly one outbound write to a server-built request on the saved origin. Never retried.
	const applied = await sendTransferControl(
		connection,
		credentials,
		input.transferId,
		input.operation,
		fetchImpl,
	);

	// 4. Final verification read-back; succeeded only when the downloader confirms the target state.
	const after = await readLiveTransfer(
		connection,
		credentials,
		input.transferId,
		fetchImpl,
	);
	const expectedTarget = targetStateFor(input.operation);
	const unchangedState = requiredPreState(input.operation);
	const sameItem =
		after.ok && after.found && after.transfer.name === before.transfer.name;
	const reached = sameItem && after.transfer.state === expectedTarget;
	const status = reached
		? "succeeded"
		: sameItem &&
				after.transfer.state === unchangedState &&
				applied === "rejected"
			? "failed"
			: "unverified";
	const observed = !after.ok
		? "unreadable"
		: after.found
			? after.transfer.state
			: "missing";

	return settleAction(id, {
		status,
		applied,
		resourceId: readingItemId(connection.driver, input.transferId),
		result: {
			providerId: input.providerId,
			driver: connection.driver,
			transferId: input.transferId,
			operation: input.operation,
			applied,
			observed,
			verifiedAt: new Date().toISOString(),
		},
	});
}

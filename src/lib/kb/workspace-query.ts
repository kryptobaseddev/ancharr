import { queryOptions } from "@tanstack/react-query";
import type { DeviceAt } from "#/lib/discovery/identity";
import {
	beginPrivateSnapshotRead,
	isPrivateSnapshotReadCurrent,
	savePrivateOfflineSnapshot,
} from "#/lib/offline-snapshot";
import { ANSWERED_ORGANIZATION_HEADER } from "#/lib/organization-access";
import {
	OrganizationChangedError,
	SessionChangedError,
	sessionFetch,
} from "#/lib/owner-request";
import type { KnowledgeArchive } from "./archive";

export class WorkspaceUnauthorizedError extends Error {
	constructor() {
		super("Workspace session expired");
		this.name = "WorkspaceUnauthorizedError";
	}
}

/** The hub is running but its knowledge is not open. The message is fixed, owner-visible text. */
export class KnowledgeUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "KnowledgeUnavailableError";
	}
}

/** The cached workspace, with the organization the hub said its records are from. */
export interface WorkspaceRead {
	userId: string;
	organizationId?: string;
	archive: KnowledgeArchive;
}

type Row = Record<string, unknown>;

function record(value: unknown): value is Row {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rows(value: unknown, fields: string[], valid?: (row: Row) => boolean) {
	return (
		value === undefined ||
		(Array.isArray(value) &&
			value.every(
				(row) =>
					record(row) &&
					fields.every(
						(key) => typeof row[key] === "string" && row[key].length > 0,
					) &&
					(!valid || valid(row)),
			))
	);
}

function strings(value: unknown) {
	return (
		value === undefined ||
		(Array.isArray(value) && value.every((item) => typeof item === "string"))
	);
}

/** The server validates the archive. Guard the collections consumed by the UI before caching a response. */
export function readWorkspaceArchive(value: unknown): KnowledgeArchive {
	if (
		!record(value) ||
		Object.keys(value).length !== 3 ||
		value.version !== 1 ||
		!record(value.inventory) ||
		!Array.isArray(value.facts)
	)
		throw new Error("Invalid workspace response");
	const { owner, domain, hosts, links, services, network } = value.inventory;
	if (
		(owner !== undefined && typeof owner !== "string") ||
		(domain !== undefined && typeof domain !== "string") ||
		!rows(
			hosts,
			["id", "name", "role", "ip"],
			(host) =>
				strings(host.aliasIps) &&
				rows(host.volumes, ["name"]) &&
				rows(host.drives, ["bay"]),
		) ||
		!rows(
			services,
			["id", "name", "category", "ip", "url"],
			({ port }) =>
				typeof port === "number" &&
				Number.isInteger(port) &&
				port > 0 &&
				port <= 65535,
		) ||
		!rows(links, ["from", "to", "label"]) ||
		!rows(
			value.facts,
			["slug", "title", "category", "summary", "content"],
			(fact) => strings(fact.tags),
		) ||
		(network !== undefined &&
			(!record(network) ||
				(network.dns !== undefined && !record(network.dns)) ||
				(network.gateway !== undefined &&
					(!record(network.gateway) ||
						!rows(network.gateway.portForwards, ["target", "service"])))))
	)
		throw new Error("Invalid workspace response");
	return value as KnowledgeArchive;
}

/** One read of the workspace, or nothing when the account may have changed before it ended. */
async function readWorkspace(
	userId: string,
	signal?: AbortSignal,
): Promise<WorkspaceRead | undefined> {
	const readToken = beginPrivateSnapshotRead(userId);
	const response = await sessionFetch("/api/kb?format=workspace", {
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
		signal,
	}).catch((error: unknown) => {
		// Asking again would bring the other organization's records again: the page has to move there.
		if (
			error instanceof SessionChangedError &&
			!(error instanceof OrganizationChangedError)
		)
			return;
		throw error;
	});
	if (!response) return;
	if (response.status === 401) throw new WorkspaceUnauthorizedError();
	if (response.status === 503) {
		const body: unknown = await response.json().catch(() => null);
		if (
			record(body) &&
			body.code === "kb_unavailable" &&
			typeof body.error === "string"
		)
			throw new KnowledgeUnavailableError(body.error);
	}
	if (!response.ok) throw new Error("Workspace unavailable");
	const archive = readWorkspaceArchive(await response.json());
	if (signal?.aborted || !isPrivateSnapshotReadCurrent(readToken)) return;
	const organizationId =
		response.headers.get(ANSWERED_ORGANIZATION_HEADER) ?? undefined;
	savePrivateOfflineSnapshot(
		{ ...readToken, organizationId: organizationId ?? "" },
		archive,
	);
	return { userId, ...(organizationId && { organizationId }), archive };
}

export function workspaceSnapshotQuery(userId: string) {
	return queryOptions({
		queryKey: ["workspace-archive", userId] as const,
		queryFn: async ({ signal }) => {
			// Signing in, or another tab, can end a read of someone who is still allowed to read.
			// So ask the hub once more: it answers for whoever is signed in by then.
			const read =
				(await readWorkspace(userId, signal)) ??
				(signal.aborted ? undefined : await readWorkspace(userId, signal));
			if (!read)
				throw new DOMException(
					"Workspace read cancelled after session change",
					"AbortError",
				);
			return read;
		},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
		retry: false,
	});
}

/** What connected servers know about each recorded device, by its ID. Under the archive's key, so it goes with it. */
export function knownDevicesQuery(userId: string) {
	return queryOptions({
		queryKey: ["workspace-archive", userId, "devices"] as const,
		queryFn: async ({ signal }) => {
			const response = await sessionFetch("/api/kb?format=devices", {
				credentials: "same-origin",
				cache: "no-store",
				redirect: "error",
				signal,
			});
			const body: unknown = response.ok ? await response.json() : null;
			if (!record(body) || !record(body.devices))
				throw new Error("Devices unavailable");
			return body.devices as Record<string, DeviceAt>;
		},
		staleTime: 30_000,
		refetchOnWindowFocus: false,
		retry: false,
	});
}

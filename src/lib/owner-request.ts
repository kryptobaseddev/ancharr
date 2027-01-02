import {
	beginSessionRequest,
	clearPrivateOfflineSnapshot,
	getActiveSnapshotOwner,
	isPrivateWriteCurrent,
	isSessionRequestCurrent,
	type PrivateSnapshotReadToken,
} from "#/lib/offline-snapshot";
import { assertOnlineForWrite } from "#/lib/offline-status";
import { ANSWERED_ORGANIZATION_HEADER } from "#/lib/organization-access";

type ApiPath =
	| `/api/routines?checkup=${string}`
	| `/api/routines?checkupCursor=${string}`
	| "/api/setup?wizard"
	| "/api/setup?proxy"
	| "/api/agent-keys"
	| "/api/organization"
	| "/api/ai/settings"
	| "/api/ai/settings?check"
	| "/api/ai/settings?test"
	| "/api/ai/settings?models"
	| `/api/ai/settings?agent${string}`
	| "/api/actions"
	| "/api/pins"
	| `/api/pins?entity=${string}`
	| "/api/providers"
	| "/api/dns-drift"
	| `/api/docker/logs?${string}`
	| "/api/routines";

export const EXPECTED_ORGANIZATION_HEADER = "X-Ancharr-Expected-Organization";
const EXPECTED_ORGANIZATION_KEY = "ancharr.expectedOrganization.v1";
let memoryExpectedOrganization: string | undefined;
let initializedTabStorage: Storage | null | undefined;

function tabStorage(): Storage | null {
	try {
		return typeof window === "undefined" ? null : window.sessionStorage;
	} catch {
		return null;
	}
}

function expectedOrganization(): string | undefined {
	const storage = tabStorage();
	if (storage)
		try {
			return storage.getItem(EXPECTED_ORGANIZATION_KEY) ?? undefined;
		} catch {
			// Use the current visit's copy when storage is unavailable.
		}
	return memoryExpectedOrganization;
}

function writeExpectedOrganization(id: string): void {
	memoryExpectedOrganization = id;
	try {
		tabStorage()?.setItem(EXPECTED_ORGANIZATION_KEY, id);
	} catch {
		// The in-memory copy still pins this page.
	}
}

/** Initialize each page load from its first verified session; later refreshes cannot move it. */
export function initializeExpectedOrganization(id: unknown): void {
	const storage = tabStorage();
	if (initializedTabStorage === storage) return;
	if (typeof id === "string" && id.length > 0) writeExpectedOrganization(id);
	else clearExpectedOrganization();
	initializedTabStorage = storage;
}

/** Move this tab after an organization switch explicitly completed here. */
export function setExpectedOrganization(id: string): void {
	writeExpectedOrganization(id);
	initializedTabStorage = tabStorage();
}

/** Remove the pin when this tab signs out or changes accounts. */
export function clearExpectedOrganization(): void {
	memoryExpectedOrganization = undefined;
	initializedTabStorage = undefined;
	try {
		tabStorage()?.removeItem(EXPECTED_ORGANIZATION_KEY);
	} catch {
		// The in-memory copy is already clear.
	}
}

/** Add this tab's pin to a browser write, when an organization is open. */
export function setExpectedOrganizationHeader(headers: Headers): void {
	const organization = expectedOrganization();
	if (organization) headers.set(EXPECTED_ORGANIZATION_HEADER, organization);
}

/**
 * Sent as X-Forwarded-For with the question about the proxy; an address reserved for documentation.
 * A proxy that hands it on as the last hop would believe any visitor, so it is never offered.
 */
export const forwardProbe = "192.0.2.1";

/** The answer belongs to a session that is no longer the current one, so nothing may act on it. */
export class SessionChangedError extends Error {
	override name = "SessionChangedError";
	constructor() {
		super(
			"Your sign-in changed before the hub answered, so this may not have been saved. Refresh to see the current state.",
		);
	}
}

/** The records in the answer are another organization's than the one this page shows. */
export class OrganizationChangedError extends SessionChangedError {
	override name = "OrganizationChangedError";
}

/** Sent to the window when an answer was from another organization, so the page reads its session again. */
export const ORGANIZATION_CHANGED_EVENT = "ancharr:organization-changed";

/** Have the page read its session again, and take in nothing of this answer. */
function movedOrganization(): never {
	window.dispatchEvent(new Event(ORGANIZATION_CHANGED_EVENT));
	throw new OrganizationChangedError();
}

/** For an answer that says in its body which organization is open: it has to be the one of this tab. */
export function assertSameOrganization(open: string | undefined): void {
	const shown = expectedOrganization();
	if (open && shown && open !== shown) movedOrganization();
}

/** Whether an answer names another organization than this tab's pin or the owner whose copy is saved. */
function answersForAnotherOrganization(response: Response): boolean {
	const answered = response.headers.get(ANSWERED_ORGANIZATION_HEADER);
	return (
		!!answered &&
		[expectedOrganization(), getActiveSnapshotOwner()?.organizationId].some(
			(shown) => !!shown && shown !== answered,
		)
	);
}

/**
 * A fetch whose 401 is judged by the session it was sent for: a current one removes the private offline
 * copy and is returned; one that arrives after somebody else signed in is a SessionChangedError.
 * An answer from another organization than this page shows is an OrganizationChangedError.
 */
export async function sessionFetch(
	input: string,
	init?: RequestInit,
): Promise<Response> {
	const session = beginSessionRequest();
	const method = (init?.method ?? "GET").toUpperCase();
	const organization =
		method === "GET" || method === "HEAD" ? undefined : expectedOrganization();
	let request = init;
	if (organization) {
		const headers = new Headers(init?.headers);
		setExpectedOrganizationHeader(headers);
		request = { ...init, headers };
	}
	const response = await fetch(input, request);
	if (response.status === 401) {
		if (!isSessionRequestCurrent(session)) throw new SessionChangedError();
		clearPrivateOfflineSnapshot();
	}
	if (answersForAnotherOrganization(response)) movedOrganization();
	return response;
}

/**
 * Send same-origin session cookies without exposing credentials to application state.
 * A 401 that arrives after somebody else signed in is a SessionChangedError for every caller: it says
 * nothing about whoever is signed in now. With `startedBy`, any other late answer is one as well.
 */
export async function sessionRequest<T>(
	path: ApiPath,
	data?: unknown,
	signal?: AbortSignal,
	startedBy?: PrivateSnapshotReadToken,
): Promise<T> {
	if (data !== undefined) assertOnlineForWrite();
	const response = await sessionFetch(path, {
		credentials: "same-origin",
		signal,
		headers: {
			...(data !== undefined && { "Content-Type": "application/json" }),
			...(path === "/api/setup?proxy" && { "X-Forwarded-For": forwardProbe }),
		},
		method: data === undefined ? "GET" : "POST",
		body: data === undefined ? undefined : JSON.stringify(data),
		cache: "no-store",
		redirect: "error",
	});
	if (response.status === 401) throw response;
	const body = response.ok ? await response.json() : undefined;
	if (startedBy && !isPrivateWriteCurrent(startedBy))
		throw new SessionChangedError();
	if (!response.ok) throw response;
	return body;
}

import {
	beginSessionRequest,
	clearPrivateOfflineSnapshot,
	isPrivateWriteCurrent,
	isSessionRequestCurrent,
	type PrivateSnapshotReadToken,
} from "#/lib/offline-snapshot";
import { assertOnlineForWrite } from "#/lib/offline-status";

type ApiPath =
	| "/api/setup?wizard"
	| "/api/setup?proxy"
	| "/api/agent-keys"
	| "/api/ai/settings"
	| "/api/ai/settings?check"
	| "/api/ai/settings?test"
	| "/api/ai/settings?models"
	| `/api/ai/settings?agent${string}`
	| "/api/actions"
	| "/api/providers"
	| `/api/docker/logs?${string}`
	| "/api/routines";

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

/**
 * A fetch whose 401 is judged by the session it was sent for: a current one removes the private offline
 * copy and is returned; one that arrives after somebody else signed in is a SessionChangedError.
 */
export async function sessionFetch(
	input: string,
	init?: RequestInit,
): Promise<Response> {
	const session = beginSessionRequest();
	const response = await fetch(input, init);
	if (response.status === 401) {
		if (!isSessionRequestCurrent(session)) throw new SessionChangedError();
		clearPrivateOfflineSnapshot();
	}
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

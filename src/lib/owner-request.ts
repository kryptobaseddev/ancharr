import { clearPrivateOfflineSnapshot } from "#/lib/offline-snapshot";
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

/** Send same-origin session cookies without exposing credentials to application state. */
export async function sessionRequest<T>(
	path: ApiPath,
	data?: unknown,
	signal?: AbortSignal,
): Promise<T> {
	if (data !== undefined) assertOnlineForWrite();
	const response = await fetch(path, {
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
	if (response.status === 401) clearPrivateOfflineSnapshot();
	if (!response.ok) throw response;
	return response.json();
}

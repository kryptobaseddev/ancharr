type ApiPath =
	| "/api/setup?wizard"
	| "/api/agent-keys"
	| "/api/ai/settings"
	| "/api/ai/settings?check"
	| "/api/ai/settings?test"
	| "/api/ai/settings?models"
	| `/api/ai/settings?agent${string}`
	| "/api/actions"
	| "/api/providers"
	| "/api/routines";

/** Send same-origin session cookies without exposing credentials to application state. */
export async function sessionRequest<T>(
	path: ApiPath,
	data?: unknown,
	signal?: AbortSignal,
): Promise<T> {
	const response = await fetch(path, {
		credentials: "same-origin",
		signal,
		headers:
			data === undefined ? undefined : { "Content-Type": "application/json" },
		method: data === undefined ? "GET" : "POST",
		body: data === undefined ? undefined : JSON.stringify(data),
		cache: "no-store",
		redirect: "error",
	});
	if (!response.ok) throw response;
	return response.json();
}

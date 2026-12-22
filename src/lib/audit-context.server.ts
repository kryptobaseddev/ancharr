import { AsyncLocalStorage } from "node:async_hooks";

// Server-owned: set only from a Better Auth session returned by authorize(), never from input or headers.
const signedInUser = new AsyncLocalStorage<string>();

/** Run fn with the authorized session's immutable internal user ID as audit context. */
export function runAsSignedInUser<T>(
	session: { user: { id: string } },
	fn: () => T,
): T {
	return signedInUser.run(session.user.id, fn);
}

/** User ID for the audit row being written, or null outside a signed-in request (MCP, sync). */
export function auditUserId(): string | null {
	return signedInUser.getStore() ?? null;
}

/** Keep the current audit context for callbacks that run later, such as streamed AI tool calls. */
export function keepAuditContext<A extends unknown[], R>(
	fn: (...args: A) => R,
): (...args: A) => R {
	const restore = AsyncLocalStorage.snapshot();
	return (...args) => restore(() => fn(...args));
}

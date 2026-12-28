import { AsyncLocalStorage } from "node:async_hooks";

/** The organization that owns the main database file. It holds what an installation had before there were others. */
export const HOME_ORGANIZATION = "home";

// The server build loads its code more than once. Work queued by one copy may run in the other's.
const key = Symbol.for("ancharr.organization");
const holder = globalThis as { [key]?: AsyncLocalStorage<string> };
holder[key] ??= new AsyncLocalStorage();
const context = holder[key];

/** The organization whose data the running work reads and writes. */
export function currentOrganization(): string {
	return context.getStore() ?? HOME_ORGANIZATION;
}

/** Run fn, and everything it starts, on one organization's data only. */
export function runInOrganization<T>(id: string, fn: () => T): T {
	// The id names a folder.
	if (!/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid organization");
	return context.run(id, fn);
}

import { AsyncLocalStorage } from "node:async_hooks";
import { currentOrganization, runInOrganization } from "#/db/tenant";
import { ANSWERED_ORGANIZATION_HEADER } from "#/lib/organization-access";

// Server-owned: set only from a Better Auth session returned by authorize(), never from input or headers.
export interface SignedInRequest {
	readonly userId: string;
	/** The session object it was opened with. Only authorize() can vouch for it. */
	readonly session: object;
	/** The organization this request works in, whatever a step inside it opens. */
	readonly organization: string;
	/** The handler has answered. Work it left running no longer speaks for this person. */
	ended: boolean;
	/** A streamed answer goes on after the handler returned, and says itself when it is over. */
	streaming?: true;
	/** Whether this person's session and administrator role still hold, asked anew each time. */
	readonly stillAdmin?: () => Promise<boolean>;
	/** Notes nobody confirmed that an assistant has read while answering it. */
	readonly notes: Set<string>;
}
const context = new AsyncLocalStorage<{
	request: SignedInRequest;
	/** An assistant is acting for this user, who is not doing it themselves. */
	assistant?: true;
	/** The plan is the assistant's, but this person filled in its form and sent it themselves. */
	form?: true;
}>();

const organizations = new WeakMap<object, string>();

/** Remember which organization authorize() let this session into, for as long as its request runs. */
export function openedOrganization(session: object, id: string): void {
	organizations.set(session, id);
}

/** The organization authorize() let this session into. */
export function openOrganization(session: object): string | undefined {
	return organizations.get(session);
}

/** Another tab may have opened another organization. The page checks whose records an answer has. */
function nameOrganization<T>(session: object, result: T): T {
	const organization = organizations.get(session);
	if (organization && result instanceof Response)
		result.headers.set(ANSWERED_ORGANIZATION_HEADER, organization);
	return result;
}

/**
 * Run fn on the data of the session's organization, which an answer it returns then names, with the authorized session's immutable internal user ID as audit context. The request
 * ends when fn returns, or when the promise it returns settles. Only with stillAdmin may an
 * assistant change anything directly for this person.
 */
export function runAsSignedInUser<T>(
	session: { user: { id: string } },
	fn: () => T,
	stillAdmin?: () => Promise<boolean>,
): T {
	const organization = organizations.get(session) ?? currentOrganization();
	const request: SignedInRequest = {
		userId: session.user.id,
		session,
		organization,
		ended: false,
		stillAdmin,
		notes: new Set(),
	};
	const end = () => {
		if (!request.streaming) request.ended = true;
	};
	const fail = () => {
		request.ended = true;
	};
	let pending = false;
	try {
		const result = runInOrganization(organization, () =>
			context.run({ request }, fn),
		);
		if (result instanceof Promise) {
			pending = true;
			// A handler that failed streams nothing, whatever it had announced.
			void result.then(end, fail);
			return result.then((answer) => nameOrganization(session, answer)) as T;
		}
		return nameOrganization(session, result);
	} catch (error) {
		fail();
		throw error;
	} finally {
		if (!pending) end();
	}
}

/** Run a model's tool call. The audit log still names whose chat it was, but nobody is signed in. */
export function runAsAssistant<T>(fn: () => T): T {
	const current = context.getStore();
	return current
		? context.run({ request: current.request, assistant: true }, fn)
		: fn();
}

/**
 * File a form the signed-in person filled in and sent themselves. The plan is the assistant's, as
 * if a tool call had made it; the asking is theirs.
 */
export function runAsOwnerForm<T>(fn: () => T): T {
	const current = context.getStore();
	return current
		? context.run({ request: current.request, assistant: true, form: true }, fn)
		: fn();
}

/** Whether a signed-in person is filing a form themselves right now. */
export function inOwnerForm(): boolean {
	const store = context.getStore();
	return Boolean(store?.form && !store.request.ended);
}

/** Run fn with no signed-in user, for background work that must not act as the person who started it. */
export function runWithoutSignedInUser<T>(fn: () => T): T {
	return context.exit(fn);
}

/** User ID for the audit row being written, or null outside a signed-in request (MCP, sync). */
export function auditUserId(): string | null {
	return context.getStore()?.request.userId ?? null;
}

/** The answer is streamed, so the request lasts until the returned function is called. */
export function keepRequestOpen(): () => void {
	const request = context.getStore()?.request;
	if (request) request.streaming = true;
	return () => {
		if (request) request.ended = true;
	};
}

/**
 * Whether an assistant may act directly right now: its request is still being answered, and the
 * person is still signed in as an administrator. Ask right before each change, never once a chat.
 */
export async function mayActNow(): Promise<boolean> {
	const request = context.getStore()?.request;
	if (!request?.stillAdmin || request.ended) return false;
	const allowed = await request.stillAdmin().catch(() => false);
	return allowed && !request.ended;
}

/**
 * Whether this runs in the chat of a signed-in administrator whose request is still open. The
 * role itself is asked again by mayActNow before any change.
 */
export function inAdminChat(): boolean {
	const request = context.getStore()?.request;
	return Boolean(request?.stillAdmin && !request.ended);
}

/** Whether this is work that an administrator's chat left running after its request ended. */
export function adminChatEnded(): boolean {
	const request = context.getStore()?.request;
	return Boolean(request?.stillAdmin && request.ended);
}

/** Remember which unconfirmed notes an assistant was shown while answering this request. */
export function notesRead(refs: readonly string[]): void {
	const notes = context.getStore()?.request.notes;
	for (const ref of refs) notes?.add(ref);
}

/** The unconfirmed notes behind whatever an assistant proposes in this request. */
export function unconfirmedNotes(): string[] {
	return [...(context.getStore()?.request.notes ?? [])];
}

/** The request a person is making themselves. Undefined in a tool call, whoever's chat it is in. */
export function signedInRequest(): SignedInRequest | undefined {
	const current = context.getStore();
	return current?.assistant ? undefined : current?.request;
}

export function signedInUserId(): string | null {
	return signedInRequest()?.userId ?? null;
}

/** Keep the current audit context for callbacks that run later, such as streamed AI tool calls. */
export function keepAuditContext<A extends unknown[], R>(
	fn: (...args: A) => R,
): (...args: A) => R {
	const restore = AsyncLocalStorage.snapshot();
	return (...args) => restore(() => fn(...args));
}

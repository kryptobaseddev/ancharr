import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/*
 * The real hub page, dialog and auth client against a synthetic hub that, like the real one, ends the
 * session at the second-factor challenge and opens the pinned organization only for its members.
 */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// A missing screen must fail in its own test, not run on into the next one.
vi.setConfig({ testTimeout: 20_000 });

// The test renderer has no DOM for portals.
vi.mock("radix-ui", async (original) => {
	const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
	return {
		...(await original<typeof import("radix-ui")>()),
		Dialog: {
			Root: Pass,
			Trigger: Pass,
			Portal: Pass,
			Overlay: () => null,
			Content: Pass,
			Title: Pass,
			Description: Pass,
			Close: Pass,
		},
	};
});
vi.mock("#/components/ui/select", () => {
	const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
	return {
		Select: Pass,
		SelectContent: Pass,
		SelectItem: Pass,
		SelectTrigger: Pass,
		SelectValue: () => null,
	};
});

const pinKey = "ancharr.expectedOrganization.v1";
const signOutMarkerKey = "ancharr.privateOfflineSignOut.v1";
const user = {
	id: "owner",
	name: "Synthetic Owner",
	email: "owner@example.test",
	role: "user",
	isAnonymous: false,
};

function syntheticHub() {
	const hub = {
		session: { id: "s1", organization: "cabin", fresh: true } as
			| {
					id: string;
					organization: string;
					fresh: boolean;
					/** Somebody else than the owner. */
					by?: typeof user;
					/** Their role no longer manages the organization. */
					viewer?: true;
			  }
			| undefined,
		memberOf: ["home", "cabin"],
		offline: false,
		needsSetup: false,
		keys: [] as { id: string; name: string }[],
		/** Every write except a sign-in step, with where it landed. */
		writes: [] as string[],
		sessionReads: [] as (string | null)[],
	};
	const answer = (
		path: string,
		method: string,
		headers: Headers,
		body: Record<string, string>,
	) => {
		const { session } = hub;
		const pin = headers.get("X-Ancharr-Expected-Organization");
		if (path === "/api/setup")
			return Response.json({ needsSetup: hub.needsSetup });
		if (path === "/api/auth/get-session") {
			if (hub.offline) return Response.json({}, { status: 503 });
			hub.sessionReads.push(session?.organization ?? null);
			return Response.json(
				session
					? {
							session: {
								id: session.id,
								token: session.id,
								userId: (session.by ?? user).id,
								expiresAt: "2099-01-01T00:00:00.000Z",
								activeOrganizationId: session.organization,
							},
							user: session.by ?? user,
							access: {
								canManageUsers: false,
								organization: {
									id: session.organization,
									name: session.organization,
									canManage: !session.viewer,
								},
							},
						}
					: null,
			);
		}
		if (path === "/api/auth/sign-in/email") {
			if (body.password === "unsent-password") throw new TypeError("offline");
			if (body.password !== "synthetic-password")
				return Response.json({ message: "Wrong password" }, { status: 401 });
			hub.session = undefined;
			return Response.json({ twoFactorRedirect: true });
		}
		if (path === "/api/auth/two-factor/verify-totp") {
			if (body.code !== "123456")
				return Response.json({ message: "Wrong code" }, { status: 401 });
			hub.session = {
				id: "s2",
				organization: pin && hub.memberOf.includes(pin) ? pin : "home",
				fresh: true,
			};
			return Response.json({ token: "t", user });
		}
		if (method !== "GET")
			hub.writes.push(
				`${method} ${path} ${session ? `${session.organization} ${session.fresh ? "fresh" : "stale"}` : "signed out"}`,
			);
		if (path === "/api/auth/sign-out") {
			hub.session = undefined;
			return Response.json({ success: true });
		}
		if (!session) return Response.json({}, { status: 401 });
		if (method !== "GET" && pin !== session.organization)
			return Response.json({}, { status: 409 });
		if (path === "/api/kb")
			return Response.json(
				{ version: 1, inventory: { owner: session.organization }, facts: [] },
				{ headers: { "X-Ancharr-Organization": session.organization } },
			);
		if (path === "/api/providers")
			return Response.json(
				{ drivers: [], providers: [], readings: [] },
				{ headers: { "X-Ancharr-Organization": session.organization } },
			);
		if (path === "/api/auth/list-sessions")
			return session.fresh
				? Response.json([
						{ id: "s2", token: "s2", userAgent: "Synthetic browser" },
					])
				: Response.json({ code: "SESSION_NOT_FRESH" }, { status: 403 });
		if (path.startsWith("/api/auth/list-") || path.includes("/passkey/"))
			return Response.json([]);
		if (path === "/api/agent-keys") {
			if (method === "GET") return Response.json({ keys: hub.keys });
			if (!session.fresh)
				return Response.json({ code: "SESSION_NOT_FRESH" }, { status: 403 });
			if (method === "DELETE") return Response.json({ ok: true, id: body.id });
			const key = {
				id: `key-${body.name}`,
				name: body.name,
				maskedKey: "ak_…",
				prefix: "ak",
				scope: "read",
				enabled: true,
				createdAt: "2026-01-01T00:00:00.000Z",
				expiresAt: null,
				lastRequest: null,
			};
			hub.keys = [...hub.keys, key];
			return Response.json({ key, secret: `ak_secret-of-${body.name}` });
		}
		return Response.json({}, { status: 404 });
	};
	const send = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = input instanceof Request ? input : undefined;
		const url = new URL(request?.url ?? String(input), "http://localhost");
		const text = init?.body ?? (await request?.clone().text());
		const response = answer(
			url.pathname,
			(init?.method ?? request?.method ?? "GET").toUpperCase(),
			new Headers(init?.headers ?? request?.headers),
			text ? JSON.parse(String(text)) : {},
		);
		await new Promise((resolve) => setTimeout(resolve, 1));
		if (init?.signal?.aborted) throw init.signal.reason;
		return response;
	};
	return { hub, send };
}

let tree: ReactTestRenderer | undefined;
let client: QueryClient;
const reload = vi.fn();
const windowListeners = new Map<string, Set<(event: unknown) => void>>();

beforeEach(() => {
	vi.resetModules();
	const storage = () => {
		const items = new Map<string, string>();
		return {
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, value),
			removeItem: (key: string) => void items.delete(key),
		};
	};
	const events = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
	windowListeners.clear();
	vi.stubGlobal("window", {
		addEventListener: (type: string, listener: (event: unknown) => void) => {
			const all = windowListeners.get(type) ?? new Set();
			windowListeners.set(type, all.add(listener));
		},
		removeEventListener: (type: string, listener: (event: unknown) => void) =>
			void windowListeners.get(type)?.delete(listener),
		dispatchEvent: (event: Event) => {
			for (const listener of windowListeners.get(event.type) ?? [])
				listener(event);
			return true;
		},
		location: {
			origin: "http://localhost",
			href: "http://localhost/",
			pathname: "/",
			search: "",
			hash: "",
			reload,
		},
		localStorage: storage(),
		sessionStorage: storage(),
		scrollTo: vi.fn(),
		confirm: () => true,
		setTimeout: globalThis.setTimeout,
		clearTimeout: globalThis.clearTimeout,
	});
	vi.stubGlobal("document", {
		...events,
		activeElement: null,
		cookie: "",
		body: null,
		visibilityState: "visible",
		querySelector: () => null,
		getElementById: () => null,
		getRootNode() {
			return this;
		},
	});
	vi.stubGlobal("self", {});
	vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(async () => {
	await act(async () => tree?.unmount());
	tree = undefined;
	client.clear();
	reload.mockClear();
	vi.unstubAllGlobals();
});

const page = () => JSON.stringify(tree?.toJSON());
/** Let requests, Better Auth's delayed refreshes and lazy screens finish. */
const settle = (ms = 60) =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});
async function shows(text: string) {
	const deadline = Date.now() + 3000;
	while (!page().includes(text) && Date.now() < deadline) await settle(20);
	expect(page()).toContain(text);
}
const event = { preventDefault() {}, stopPropagation() {} };
async function press(label: string) {
	const button = tree?.root
		.findAllByType("button")
		.find((item) => item.children.includes(label));
	if (!button) throw new Error(`Missing button: ${label}`);
	await act(async () => button.props.onClick(event));
}
/** Fill in one field and send its form. */
async function submit(field: { id?: string; name?: string }, value: string) {
	const input = tree?.root
		.findAllByType("input")
		.find(({ props }) =>
			Object.entries(field).every(([key, wanted]) => props[key] === wanted),
		);
	if (!input) throw new Error(`Missing input: ${JSON.stringify(field)}`);
	await act(async () => input.props.onChange({ target: { value } }));
	await act(async () => {
		let form = input.parent;
		while (form && form.type !== "form") form = form.parent;
		void form?.props.onSubmit(event);
	});
}
const pin = () => window.sessionStorage.getItem(pinKey);

async function open(
	screen: "admin" | "settings" | "ai",
	fresh: boolean,
	prepare?: (hub: ReturnType<typeof syntheticHub>["hub"]) => void,
) {
	const { hub, send } = syntheticHub();
	prepare?.(hub);
	if (hub.session) hub.session.fresh = fresh;
	vi.stubGlobal("fetch", send);
	window.location.hash = `#${screen}`;
	const { Hub } = await import("./hub");
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const router = createRouter({
		routeTree: createRootRoute({
			component: () => (
				<QueryClientProvider client={client}>
					<Hub />
				</QueryClientProvider>
			),
		}),
		history: createMemoryHistory({ initialEntries: [`/#${screen}`] }),
	});
	await router.load();
	await act(async () => {
		tree = create(<RouterProvider router={router} />);
	});
	return hub;
}

const secret = "ak_secret-of-first";

/** In the Cabin, not the default organization, with a secret on screen and its revocation at the challenge. */
async function revocationAtChallenge() {
	const hub = await open("admin", true);
	await shows("Issue MCP key");
	await submit({ name: "name" }, "first");
	await shows(secret);
	if (hub.session) hub.session.fresh = false;
	await press("Revoke");
	await shows("Confirm it’s you");
	hub.sessionReads.length = 0;
	await submit({ id: "fresh-password" }, "synthetic-password");
	await shows("6-digit authenticator code");
	await settle();
	// The hub did say that nobody is signed in, and the page saw it.
	expect(hub.sessionReads).toContain(null);
	expect(page()).toContain(secret);
	expect(pin()).toBe("cabin");
	hub.writes.length = 0;
	return hub;
}

it("keeps the secret, the pending revocation and the organization through a second-factor challenge", async () => {
	const hub = await revocationAtChallenge();
	// A refused background read is not a sign-out either.
	await act(async () => client.invalidateQueries());
	await submit({ id: "fresh-second-factor" }, "000000");
	await shows("Wrong code");
	await settle();
	expect(page()).toContain(secret);
	expect(hub.writes).toEqual([]);

	await submit({ id: "fresh-second-factor" }, "123456");
	await shows('Revoked \\"first\\".');
	await settle();
	expect(hub.writes).toEqual(["DELETE /api/agent-keys cabin fresh"]);
	expect(hub.session).toMatchObject({ id: "s2", organization: "cabin" });
	expect(pin()).toBe("cabin");
	expect(page()).not.toContain("Confirm it’s you");
	expect(page()).not.toContain(secret);
	expect(reload).not.toHaveBeenCalled();
});

it("finishes a pending key creation in the organization on screen", async () => {
	const hub = await open("admin", false);
	await shows("Issue MCP key");
	await submit({ name: "name" }, "second");
	await shows("Confirm it’s you");
	await submit({ id: "fresh-password" }, "synthetic-password");
	await shows("6-digit authenticator code");
	await settle();
	await submit({ id: "fresh-second-factor" }, "123456");
	await shows("ak_secret-of-second");
	expect(hub.writes).toEqual([
		"POST /api/agent-keys cabin stale",
		"POST /api/agent-keys cabin fresh",
	]);
	expect(reload).not.toHaveBeenCalled();
});

it("cancelling at the challenge drops the action and everything private", async () => {
	const hub = await revocationAtChallenge();
	await press("Cancel");
	await settle();
	expect(page()).not.toContain(secret);
	expect(page()).not.toContain("MCP key");
	expect(page()).toContain("auth-shell");
	expect(pin()).toBeNull();
	expect(hub.writes).toEqual([]);
	expect(client.getQueryData(["workspace-archive", user.id])).toBeUndefined();
});

it("cancelling before the challenge leaves the signed-in page as it was", async () => {
	const hub = await open("admin", false);
	await shows("Issue MCP key");
	await submit({ name: "name" }, "second");
	await shows("Confirm it’s you");
	await submit({ id: "fresh-password" }, "wrong");
	await shows("Wrong password");
	await press("Cancel");
	await settle();
	expect(page()).toContain("Issue MCP key");
	expect(page()).not.toContain("Confirm it’s you");
	expect(pin()).toBe("cabin");
	expect(hub.session?.id).toBe("s1");
	expect(hub.writes).toEqual(["POST /api/agent-keys cabin stale"]);
});

it("a sign-out in another tab ends the held page at once", async () => {
	const hub = await revocationAtChallenge();
	window.localStorage.setItem(signOutMarkerKey, "another-tab");
	await act(async () => {
		for (const listener of windowListeners.get("storage") ?? [])
			listener({ key: signOutMarkerKey, newValue: "another-tab" });
	});
	expect(page()).not.toContain(secret);
	expect(page()).toContain("auth-shell");
	expect(pin()).toBeNull();
	expect(hub.writes).toEqual([]);
});

it("does not act in another organization when the person was removed from this one", async () => {
	const hub = await revocationAtChallenge();
	hub.memberOf = ["home"];
	await submit({ id: "fresh-second-factor" }, "123456");
	await settle();
	expect(hub.session?.organization).toBe("home");
	expect(hub.writes).toEqual([]);
	// The page starts over in the organization the hub opened.
	expect(reload).toHaveBeenCalledTimes(1);
	expect(pin()).not.toBe("cabin");
});

it("keeps the page when the new session cannot be read, and finishes after another sign-in", async () => {
	const hub = await revocationAtChallenge();
	hub.offline = true;
	await submit({ id: "fresh-second-factor" }, "123456");
	await shows("the hub did not answer");
	expect(page()).toContain(secret);
	expect(hub.writes).toEqual([]);
	hub.offline = false;
	await submit({ id: "fresh-password" }, "synthetic-password");
	await shows("6-digit authenticator code");
	await submit({ id: "fresh-second-factor" }, "123456");
	await shows('Revoked \\"first\\".');
	expect(hub.writes).toEqual(["DELETE /api/agent-keys cabin fresh"]);
});

it("the account page keeps its place through the challenge and then shows the sessions", async () => {
	const hub = await open("settings", false);
	await shows("Sign in again to manage sessions");
	await press("Sign in again to manage sessions");
	await submit({ id: "fresh-password" }, "synthetic-password");
	await shows("6-digit authenticator code");
	await settle();
	expect(page()).toContain("Profile, sign-in methods and active sessions.");
	await submit({ id: "fresh-second-factor" }, "123456");
	await shows("Synthetic browser");
	expect(page()).not.toContain("Confirm it’s you");
	expect(hub.session).toMatchObject({ id: "s2", organization: "cabin" });
	expect(reload).not.toHaveBeenCalled();
});

/** The page asks the hub about the session again, as it does on focus. */
async function readSessionAgain() {
	const { authClient } = await import("#/lib/auth-client");
	await act(async () => authClient.$store.atoms.session.get().refetch());
	await settle();
}

it("a page left at the challenge closes once the hub has forgotten it", async () => {
	await revocationAtChallenge();
	const later = Date.now() + 10 * 60_000 + 1;
	const clock = vi.spyOn(Date, "now").mockReturnValue(later);
	await act(async () => {
		for (const listener of windowListeners.get("focus") ?? []) listener({});
	});
	clock.mockRestore();
	await settle();
	expect(page()).not.toContain(secret);
	expect(page()).not.toContain("Issue MCP key");
	expect(pin()).toBeNull();
});

it("a refused password does not keep the page open after the session ends", async () => {
	const hub = await open("admin", false);
	await shows("Issue MCP key");
	await submit({ name: "name" }, "first");
	await shows("Confirm it’s you");
	await submit({ id: "fresh-password" }, "wrong");
	await shows("Wrong password");
	expect(page()).toContain("Issue MCP key");
	hub.session = undefined;
	await readSessionAgain();
	expect(page()).not.toContain("Issue MCP key");
});

it("a password that could not be sent does not keep the page open after the session ends", async () => {
	const hub = await open("admin", false);
	await shows("Issue MCP key");
	await submit({ name: "name" }, "first");
	await shows("Confirm it’s you");
	await submit({ id: "fresh-password" }, "unsent-password");
	await shows("Check the connection and retry");
	expect(page()).toContain("Issue MCP key");
	hub.session = undefined;
	await readSessionAgain();
	expect(page()).not.toContain("Issue MCP key");
});

it.each([
	["wrong", "Wrong password"],
	["unsent-password", "Check the connection and retry"],
])("going back from the challenge, %s keeps the page the earlier password held", async (password, problem) => {
	const hub = await revocationAtChallenge();
	await press("Back to password");
	await submit({ id: "fresh-password" }, password);
	await shows(problem);
	await readSessionAgain();
	expect(page()).toContain(secret);
	expect(pin()).toBe("cabin");
	await submit({ id: "fresh-password" }, "synthetic-password");
	await shows("6-digit authenticator code");
	await submit({ id: "fresh-second-factor" }, "123456");
	await shows('Revoked \\"first\\".');
	expect(hub.writes).toEqual(["DELETE /api/agent-keys cabin fresh"]);
});

it("only the submission that began a hold can release it", async () => {
	const reauth = await import("#/lib/session-reauth");
	const session = { session: { id: "s1" }, user } as unknown as Parameters<
		typeof reauth.beginReauth
	>[0];
	const first = reauth.beginReauth(session);
	const second = reauth.beginReauth(session);
	expect(first).toBeDefined();
	expect(second).toBeUndefined();
	reauth.releaseReauth(second);
	expect(reauth.isReauthenticating()).toBe(true);
	reauth.releaseReauth(first);
	expect(reauth.isReauthenticating()).toBe(false);
	// A late refusal says nothing about a hold that began since.
	const next = reauth.beginReauth(session);
	reauth.releaseReauth(first);
	expect(reauth.isReauthenticating()).toBe(true);
	reauth.releaseReauth(next);
	expect(reauth.isReauthenticating()).toBe(false);
});

const cachedWorkspace = () =>
	client.getQueryData(["workspace-archive", user.id]);

it("never takes in records of an organization another tab opened, and moves there", async () => {
	const hub = await open("admin", true);
	await shows("Issue MCP key");
	const cabin = {
		userId: user.id,
		organizationId: "cabin",
		archive: { version: 1, inventory: { owner: "cabin" }, facts: [] },
	};
	expect(cachedWorkspace()).toEqual(cabin);
	hub.session = { id: "s1", organization: "home", fresh: true };
	const seen: unknown[] = [];
	const stop = client
		.getQueryCache()
		.subscribe(() => seen.push(cachedWorkspace()));
	await act(async () => client.invalidateQueries());
	await settle();
	stop();
	expect(JSON.stringify(seen)).not.toContain('"owner":"home"');
	expect(reload).toHaveBeenCalledTimes(1);
});

it("refuses connections of an organization another tab opened, and moves there without a knowledge read", async () => {
	const hub = await open("admin", true);
	await shows("Issue MCP key");
	const { OrganizationChangedError, sessionRequest } = await import(
		"#/lib/owner-request"
	);
	await sessionRequest("/api/providers");
	hub.session = { id: "s1", organization: "home", fresh: true };
	const reads = hub.sessionReads.length;
	await act(async () => {
		await Promise.all(
			Array.from({ length: 5 }, () =>
				expect(sessionRequest("/api/providers")).rejects.toBeInstanceOf(
					OrganizationChangedError,
				),
			),
		);
	});
	await settle();
	// One question to the hub settles it for all of them.
	expect(hub.sessionReads.length).toBe(reads + 1);
	expect(reload).toHaveBeenCalledTimes(1);
});

it("starts over when the person no longer manages the organization", async () => {
	const hub = await open("admin", true);
	await shows("Issue MCP key");
	await readSessionAgain();
	expect(reload).not.toHaveBeenCalled();
	if (hub.session) hub.session.viewer = true;
	await readSessionAgain();
	expect(reload).toHaveBeenCalledTimes(1);
});

it("another person who signs in from another tab gets their own page and organization", async () => {
	const hub = await revocationAtChallenge();
	hub.session = {
		id: "s3",
		organization: "home",
		fresh: true,
		by: { ...user, id: "other", email: "other@example.test" },
	};
	await readSessionAgain();
	expect(page()).not.toContain(secret);
	expect(pin()).toBe("home");
	expect(hub.writes).toEqual([]);
});

it("another person who signs in from another tab opens their own workspace when nothing was held", async () => {
	const hub = await open("admin", true);
	await settle(300);
	expect(pin()).toBe("cabin");
	hub.session = {
		id: "s3",
		organization: "home",
		fresh: true,
		by: { ...user, id: "other", email: "other@example.test" },
	};
	await readSessionAgain();
	await settle(300);
	expect(pin()).toBe("home");
	expect(page()).not.toContain("Could not load your private knowledge base");
	expect(hub.writes).toEqual([]);
});

const sampleText = "Example conversation.";
const expiredText = "Your session expired. Sign in again";

it("a cold signed-out Hub AI link opens sign-in without saying that a session ended", async () => {
	await open("ai", true, (hub) => {
		hub.session = undefined;
	});
	await shows("auth-shell");
	expect(page()).not.toContain(expiredText);
	// Every sign-in step reads the session again; none of them ends one.
	await readSessionAgain();
	expect(page()).toContain("auth-shell");
	expect(page()).not.toContain(sampleText);
});

it("a first-run Hub AI link stays at owner setup", async () => {
	await open("ai", true, (hub) => {
		hub.session = undefined;
		hub.needsSetup = true;
	});
	await shows("auth-shell");
	await readSessionAgain();
	expect(page()).toContain("auth-shell");
	expect(page()).not.toContain(sampleText);
});

it.each([
	["expired", true],
	["revoked, found by a session read", true],
	["revoked, found by a refused request", true],
	["signed out here", false],
])("a session on Hub AI that was %s ends at sign-in, never in the sample", async (how, notice) => {
	const hub = await open("ai", true);
	await settle();
	expect(page()).not.toContain("auth-shell");
	expect(page()).not.toContain(sampleText);
	if (how === "expired") {
		const clock = vi
			.spyOn(Date, "now")
			.mockReturnValue(Date.parse("2099-01-01T00:00:01.000Z"));
		await act(async () => {
			for (const listener of windowListeners.get("focus") ?? []) listener({});
		});
		clock.mockRestore();
		hub.session = undefined;
	} else if (how === "signed out here") {
		const { Workspace } = await import("./hub");
		await act(async () => tree?.root.findByType(Workspace).props.onSignOut());
	} else hub.session = undefined;
	if (how === "revoked, found by a refused request")
		await act(async () => client.invalidateQueries());
	else await readSessionAgain();
	await shows("auth-shell");
	// The hub confirms that nobody is signed in, which is not a cold link.
	await readSessionAgain();
	expect(page()).toContain("auth-shell");
	expect(page()).not.toContain(sampleText);
	expect(page().includes(expiredText)).toBe(notice);
});

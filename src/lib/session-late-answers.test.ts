import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestKnowledge } from "#/components/knowledge-import-review";
import { authClient } from "#/lib/auth-client";
import { workspaceSnapshotQuery } from "#/lib/kb/workspace-query";
import {
	getActiveSnapshotOwner,
	resetOfflineSnapshotStateForTests,
	setActiveSnapshotOwner,
} from "#/lib/offline-snapshot";
import { SessionChangedError, sessionFetch } from "#/lib/owner-request";
import { loadPushConfiguration } from "#/lib/push-client";

const signIn = (userId: string) =>
	setActiveSnapshotOwner({
		userId,
		sessionId: `session-${userId}`,
		organizationId: "home",
		ownerName: userId,
		sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
	});
const owner = () => getActiveSnapshotOwner()?.userId;
const refused = () => new Response("{}", { status: 401 });

/** The hub answers 401; with a next person, they sign in while the answer is on its way. */
function answer401(next?: string) {
	const send = vi.fn(async () => {
		if (next) signIn(next);
		return refused();
	});
	vi.stubGlobal("fetch", send);
	return send;
}

function stubTab() {
	const storage = () => {
		const items = new Map<string, string>();
		return {
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, value),
			removeItem: (key: string) => void items.delete(key),
		};
	};
	vi.stubGlobal("window", {
		localStorage: storage(),
		sessionStorage: storage(),
		location: { origin: "http://localhost" },
	});
}

const sessionOrganization = (id: string) =>
	authClient.$fetch("http://localhost/api/auth/get-session", {
		method: "GET",
		customFetchImpl: async () =>
			Response.json({ user: { id: "ada" }, access: { organization: { id } } }),
	});

const switchOrganization = (id: string, status = 200) =>
	authClient.$fetch("http://localhost/api/auth/organization/set-active", {
		method: "POST",
		body: { organizationId: id },
		customFetchImpl: async () => Response.json({ id }, { status }),
	});

async function writtenOrganization(): Promise<string | null> {
	let init: RequestInit | undefined;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_input: unknown, request?: RequestInit) => {
			init = request;
			return Response.json({});
		}),
	);
	await sessionFetch("/api/kb", { method: "POST", body: "{}" });
	return new Headers(init?.headers).get("X-Ancharr-Expected-Organization");
}

beforeEach(() => {
	resetOfflineSnapshotStateForTests();
	signIn("synthetic-a");
});
afterEach(() => {
	vi.unstubAllGlobals();
	resetOfflineSnapshotStateForTests();
});

it.each([
	["a shared request", () => sessionFetch("/api/kb")],
	["a knowledge request", () => requestKnowledge("")],
	["a push request", () => loadPushConfiguration()],
])("%s: a late 401 leaves the next person alone", async (_, ask) => {
	answer401("synthetic-b");
	await expect(ask()).rejects.toBeInstanceOf(SessionChangedError);
	expect(owner()).toBe("synthetic-b");
});

it("a current 401 still ends the session's private data", async () => {
	answer401();
	expect((await sessionFetch("/api/kb")).status).toBe(401);
	expect(owner()).toBeUndefined();
});

it("a workspace read ended by a new sign-in is asked once more, not taken as signed out", async () => {
	const send = answer401("synthetic-b");
	const { queryFn } = workspaceSnapshotQuery("synthetic-b");
	const read = (queryFn as (context: unknown) => Promise<unknown>)({
		signal: new AbortController().signal,
	});
	// The second answer is for the person who is signed in by then, so it counts.
	await expect(read).rejects.toThrow();
	expect(send).toHaveBeenCalledTimes(2);
});

it("Better Auth: only a 401 for the current session removes the copy", async () => {
	const stored = new Map<string, string>();
	const storage = {
		getItem: (key: string) => stored.get(key) ?? null,
		setItem: (key: string, value: string) => void stored.set(key, value),
		removeItem: (key: string) => void stored.delete(key),
	};
	vi.stubGlobal("window", {
		localStorage: storage,
		location: { origin: "http://localhost" },
	});
	const key = "ancharr.privateOfflineSnapshot.v1";
	// The client keeps the fetch it was made with, so the answer is given per call.
	const ask = (customFetchImpl: () => Promise<Response>) =>
		authClient.$fetch("http://localhost/api/auth/list-sessions", {
			method: "GET",
			customFetchImpl,
		});
	await ask(async () => {
		signIn("synthetic-b");
		// The next person's own copy, saved before the late answer arrives.
		stored.set(key, "copy");
		return refused();
	});
	expect(stored.get(key)).toBe("copy");
	await ask(async () => refused());
	expect(stored.has(key)).toBe(false);
});

it("keeps this tab's organization pin across later session refreshes", async () => {
	stubTab();
	await sessionOrganization("home");
	await sessionOrganization("cabin");
	expect(await writtenOrganization()).toBe("home");
});

it("moves the pin only after a successful organization switch in this tab", async () => {
	stubTab();
	await sessionOrganization("home");
	await switchOrganization("cabin");
	expect(await writtenOrganization()).toBe("cabin");
	await switchOrganization("home", 403);
	expect(await writtenOrganization()).toBe("cabin");
});

it("sends this tab's pin with Better Auth account, member and team writes", async () => {
	stubTab();
	await sessionOrganization("home");
	const requests: Request[] = [];
	const customFetchImpl = async (
		input: RequestInfo | URL,
		init?: RequestInit,
	) => {
		const url = input instanceof Request ? input.url : input.toString();
		requests.push(new Request(new URL(url, "http://localhost"), init));
		return Response.json({});
	};
	await authClient.admin.createUser(
		{
			name: "Mia",
			email: "mia@example.test",
			password: "synthetic-passphrase-42",
			role: "user",
		},
		{ customFetchImpl },
	);
	await authClient.organization.removeMember(
		{ memberIdOrEmail: "m-mia", organizationId: "home" },
		{ customFetchImpl },
	);
	await authClient.organization.addTeamMember(
		{ teamId: "t-guides", userId: "u-mia" },
		{ customFetchImpl },
	);
	await authClient.organization.removeTeamMember(
		{ teamId: "t-guides", userId: "u-mia" },
		{ customFetchImpl },
	);
	await authClient.organization.updateTeam(
		{ teamId: "t-guides", data: { name: "Hosts" } },
		{ customFetchImpl },
	);
	expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
		"/api/auth/admin/create-user",
		"/api/auth/organization/remove-member",
		"/api/auth/organization/add-team-member",
		"/api/auth/organization/remove-team-member",
		"/api/auth/organization/update-team",
	]);
	for (const request of requests)
		expect(request.headers.get("X-Ancharr-Expected-Organization")).toBe("home");
});

it("moves the pin only after creating or accepting opens another organization", async () => {
	stubTab();
	await sessionOrganization("home");
	const open = (path: string, body: object, response: object, status = 200) =>
		authClient.$fetch(`http://localhost/api/auth/organization/${path}`, {
			method: "POST",
			body,
			customFetchImpl: async () => Response.json(response, { status }),
		});
	await open("create", { name: "Cabin", slug: "cabin" }, { id: "cabin" });
	expect(await writtenOrganization()).toBe("cabin");
	await open("create", { name: "Boat", slug: "boat" }, { id: "boat" }, 403);
	expect(await writtenOrganization()).toBe("cabin");
	await open(
		"accept-invitation",
		{ invitationId: "i-boat" },
		{ member: { organizationId: "boat" } },
	);
	expect(await writtenOrganization()).toBe("boat");
	await open(
		"accept-invitation",
		{ invitationId: "i-home" },
		{ member: { organizationId: "home" } },
		403,
	);
	expect(await writtenOrganization()).toBe("boat");
});

it("replaces a persisted pin from the first server session after a reload", async () => {
	stubTab();
	await sessionOrganization("home");
	vi.resetModules();
	const { authClient: reloaded } = await import("#/lib/auth-client");
	await reloaded.$fetch("http://localhost/api/auth/get-session", {
		method: "GET",
		customFetchImpl: async () =>
			Response.json({ access: { organization: { id: "cabin" } } }),
	});
	let write: Request | undefined;
	await reloaded.$fetch("http://localhost/api/auth/organization/update-team", {
		method: "POST",
		body: { teamId: "t-guides", data: { name: "Hosts" } },
		customFetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
			write = new Request(input, init);
			return Response.json({});
		},
	});
	expect(write?.headers.get("X-Ancharr-Expected-Organization")).toBe("cabin");
});

it("clears the pin on sign-out and account changes", async () => {
	stubTab();
	for (const path of ["sign-out", "multi-session/set-active"]) {
		await sessionOrganization("home");
		await authClient.$fetch(`http://localhost/api/auth/${path}`, {
			method: "POST",
			body: {},
			customFetchImpl: async () => Response.json({}),
		});
		expect(await writtenOrganization()).toBeNull();
	}
});

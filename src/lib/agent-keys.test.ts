import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testOrigin,
} from "#/lib/test-auth";

const origin = "http://localhost:3077";
const ownerAccount = {
	name: "Test Owner",
	email: "owner@example.test",
	password: "synthetic-owner-passphrase-42",
};
const memberAccount = {
	name: "Test Member",
	email: "member@example.test",
	password: "synthetic-member-passphrase-42",
};
const sampleFact = {
	slug: "scoped-mcp-note",
	title: "Scoped MCP note",
	category: "caveat",
	summary: "Only proposal-scoped keys may suggest notes.",
	content: "Verify that read-only MCP keys cannot create write proposals.",
};

afterEach(() => {
	vi.unstubAllEnvs();
});

function cookieOf(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

async function setup(options: { freshAge?: number } = {}) {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-agent-keys-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", "http://127.0.0.1:3077");
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_BEARER_AUTH", "true");
	if (options.freshAge !== undefined) {
		vi.stubEnv("ANCHARR_SESSION_FRESH_AGE", String(options.freshAge));
	}
	// Former shared-token settings stay set so every case proves they grant nothing.
	vi.stubEnv("ANCHARR_MCP_TOKEN", "legacy-mcp-token-synthetic");
	vi.stubEnv("ANCHARR_MCP_LEGACY_SCOPE", "propose");
	vi.stubEnv("ANCHARR_OWNER_TOKEN", "legacy-owner-token-synthetic");
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({
			domain: "example.test",
			hosts: [
				{ id: "nas", role: "Storage", name: "Test NAS", ip: "192.0.2.10" },
			],
			services: [
				{
					id: "sonarr",
					host: "nas",
					name: "Sonarr",
					category: "Automation",
					ip: "192.0.2.10",
					port: 8989,
					domain: "shows.example.test",
					url: "https://shows.example.test",
				},
			],
		}),
	);

	const { db, sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const betterAuthMod = await import("#/lib/better-auth.server");
	await betterAuthMod.authReady;

	const setupResponse = await betterAuthMod.handleSetup(
		new Request(`${origin}/api/setup`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: origin,
				"Sec-Fetch-Site": "same-origin",
			},
			body: JSON.stringify({
				...ownerAccount,
				setupCode: readFileSync(join(dir, ".setup-code"), "utf8").trim(),
			}),
		}),
	);
	expect(setupResponse.status).toBe(201);

	await betterAuthMod.auth.api.createUser({
		body: { ...memberAccount, role: "user" },
	});

	async function signIn(account: { email: string; password: string }) {
		const res = await betterAuthMod.auth.handler(
			new Request(`${origin}/api/auth/sign-in/email`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
				},
				body: JSON.stringify(account),
			}),
		);
		expect(res.status).toBe(200);
		return cookieOf(res);
	}

	const ownerCookie = await signIn(ownerAccount);
	const memberCookie = await signIn(memberAccount);

	const { handleAgentKeysRequest } = await import("#/lib/agent-keys.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const { exportKnowledgeBase } = await import("#/lib/kb/engine.server");
	const { auditLog, jobs } = await import("#/db/schema");

	function apiKeys(
		method: "GET" | "POST" | "DELETE",
		options: {
			cookie?: string;
			body?: unknown;
			originHeader?: string | null;
			headers?: Record<string, string>;
		} = {},
	) {
		const headers = new Headers({
			"X-Ancharr-Expected-Organization": "home",
			...options.headers,
		});
		if (options.cookie) headers.set("Cookie", options.cookie);
		if (options.body !== undefined) {
			headers.set("Content-Type", "application/json");
		}
		if (options.originHeader !== undefined) {
			if (options.originHeader !== null) {
				headers.set("Origin", options.originHeader);
			}
		} else if (method !== "GET") {
			headers.set("Origin", origin);
		}
		return handleAgentKeysRequest(
			new Request(`${origin}/api/agent-keys`, {
				method,
				headers,
				body:
					options.body === undefined ? undefined : JSON.stringify(options.body),
			}),
		);
	}

	function mcp(
		method: string,
		params: unknown = {},
		credential?: { bearer?: string; apiKey?: string },
	) {
		const headers = new Headers({ "Content-Type": "application/json" });
		if (credential?.bearer) {
			headers.set("Authorization", `Bearer ${credential.bearer}`);
		}
		if (credential?.apiKey) {
			headers.set("x-api-key", credential.apiKey);
		}
		return handleMcpRequest(
			new Request(`${origin}/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
			}),
		);
	}

	return {
		sqlite,
		auth: betterAuthMod.auth,
		currentSessionPolicy: betterAuthMod.currentSessionPolicy,
		ownerCookie,
		memberCookie,
		signIn,
		apiKeys,
		mcp,
		jobs: () => db.select().from(jobs).all(),
		facts: async () => (await exportKnowledgeBase()).facts,
		audit: () => db.select().from(auditLog).all(),
	};
}

it("restricts key management to same-origin owner admin sessions via shared authorize and blocks machine credentials", async () => {
	const { auth, ownerCookie, memberCookie, apiKeys } = await setup();

	expect((await apiKeys("GET")).status).toBe(401);
	expect(
		(await apiKeys("POST", { body: { name: "anon", scope: "read" } })).status,
	).toBe(401);

	expect((await apiKeys("GET", { cookie: memberCookie })).status).toBe(403);
	expect(
		(
			await apiKeys("POST", {
				cookie: memberCookie,
				body: { name: "member-key", scope: "read" },
			})
		).status,
	).toBe(403);

	// Same-origin enforcement on mutations
	expect(
		(
			await apiKeys("POST", {
				cookie: ownerCookie,
				originHeader: "https://evil.example.test",
				body: { name: "cross-origin", scope: "read" },
			})
		).status,
	).toBe(403);
	expect(
		(
			await apiKeys("POST", {
				cookie: ownerCookie,
				originHeader: null,
				body: { name: "missing-origin", scope: "read" },
			})
		).status,
	).toBe(403);
	expect(
		(
			await apiKeys("POST", {
				cookie: ownerCookie,
				headers: { "Sec-Fetch-Site": "cross-site" },
				body: { name: "cross-site", scope: "read" },
			})
		).status,
	).toBe(403);

	// Defaults to read-only scope when scope is omitted.
	const created = await apiKeys("POST", {
		cookie: ownerCookie,
		body: { name: "Claude Desktop", expiresInDays: 14 },
	});
	expect(created.status).toBe(201);
	expect(created.headers.get("Cache-Control")).toBe("no-store");
	const issued = (await created.json()) as {
		key: {
			id: string;
			name: string;
			maskedKey: string;
			scope: string;
			expiresAt: string | null;
		};
		secret: string;
	};
	expect(issued.secret).toMatch(/^ak_/);
	expect(issued.key.name).toBe("Claude Desktop");
	expect(issued.key.scope).toBe("read");
	expect(issued.key.expiresAt).toBeTruthy();
	expect(issued.key.maskedKey).toContain("••••••••");
	expect(issued.key.maskedKey).not.toBe(issued.secret);

	// Listing returns masked keys only, never plaintext secrets.
	const listRes = await apiKeys("GET", { cookie: ownerCookie });
	expect(listRes.status).toBe(200);
	const listText = await listRes.text();
	expect(listText).not.toContain(issued.secret);
	const listed = JSON.parse(listText) as {
		keys: { id: string; maskedKey: string; scope: string }[];
	};
	expect(listed).not.toHaveProperty("legacyMcpEnabled");
	expect(listed.keys).toHaveLength(1);
	expect(listed.keys[0]).toMatchObject({
		id: issued.key.id,
		maskedKey: issued.key.maskedKey,
		scope: "read",
	});

	// API keys cannot create Better Auth sessions or enter owner routes.
	const apiKeySession = await auth.api.getSession({
		headers: new Headers({ "x-api-key": issued.secret }),
	});
	expect(apiKeySession).toBeNull();
	expect(
		(
			await apiKeys("GET", {
				headers: { "x-api-key": issued.secret },
			})
		).status,
	).toBe(401);
	expect(
		(
			await apiKeys("GET", {
				headers: { Authorization: `Bearer ${issued.secret}` },
			})
		).status,
	).toBe(401);
	const ownerSessionToken = ownerCookie.match(
		/better-auth\.session_token=([^;]+)/,
	)?.[1];
	expect(ownerSessionToken).toBeTruthy();
	expect(
		(
			await apiKeys("GET", {
				cookie: ownerCookie,
				headers: { Authorization: `Bearer ${ownerSessionToken}` },
			})
		).status,
	).toBe(401);
	expect(
		(
			await apiKeys("GET", {
				headers: { Authorization: "Bearer legacy-mcp-token-synthetic" },
			})
		).status,
	).toBe(401);
});

it("enforces read vs proposal-only MCP scopes, revocation and expiry", async () => {
	const { sqlite, ownerCookie, apiKeys, mcp, jobs, facts, audit } =
		await setup();

	const readCreated = await (
		await apiKeys("POST", {
			cookie: ownerCookie,
			body: { name: "Read Agent", scope: "read", expiresInDays: 7 },
		})
	).json();
	const proposeCreated = await (
		await apiKeys("POST", {
			cookie: ownerCookie,
			body: { name: "Propose Agent", scope: "propose", expiresInDays: 7 },
		})
	).json();

	// Read-only key sees only read tools and can read KB resources/tools.
	const readTools = await (
		await mcp("tools/list", {}, { bearer: readCreated.secret })
	).json();
	const readNames = readTools.result.tools.map((t: { name: string }) => t.name);
	expect(readNames).toContain("kb_list_hosts");
	expect(readNames).not.toContain("kb_record_fact");
	expect(readNames).not.toContain("kb_add_device");

	const hostRead = await mcp(
		"tools/call",
		{ name: "kb_list_hosts", arguments: {} },
		{ apiKey: readCreated.secret },
	);
	expect(hostRead.status).toBe(200);
	expect(await hostRead.text()).toContain("Test NAS");

	// Read-only key is blocked from proposing writes.
	const deniedWrite = await mcp(
		"tools/call",
		{ name: "kb_record_fact", arguments: sampleFact },
		{ bearer: readCreated.secret },
	);
	expect(deniedWrite.status).toBe(403);
	expect(jobs()).toHaveLength(0);
	expect(audit()).toContainEqual(
		expect.objectContaining({
			actor: "mcp",
			action: "kb_record_fact",
			outcome: "denied",
			target: readCreated.key.id,
		}),
	);

	// Proposal-only key can propose facts, never directly writes or approves.
	const proposeTools = await (
		await mcp("tools/list", {}, { bearer: proposeCreated.secret })
	).json();
	const proposeNames = proposeTools.result.tools.map(
		(t: { name: string }) => t.name,
	);
	expect(proposeNames).toContain("kb_record_fact");
	expect(proposeNames.some((n: string) => /approve/i.test(n))).toBe(false);

	const proposalRes = await mcp(
		"tools/call",
		{ name: "kb_record_fact", arguments: sampleFact },
		{ bearer: proposeCreated.secret },
	);
	expect(proposalRes.status).toBe(200);
	const proposalText = await proposalRes.text();
	expect(proposalText).toContain("pending");
	expect(proposalText).not.toContain("planHash");
	expect(await facts()).toHaveLength(0);
	expect(jobs()).toHaveLength(1);
	expect(jobs()[0]).toMatchObject({
		actor: "mcp",
		action: "kb_record_fact",
		status: "pending",
	});

	// Revocation takes effect immediately.
	const revokeRes = await apiKeys("DELETE", {
		cookie: ownerCookie,
		body: { id: readCreated.key.id },
	});
	expect(revokeRes.status).toBe(200);
	expect(
		(await mcp("tools/list", {}, { bearer: readCreated.secret })).status,
	).toBe(401);
	expect(
		(
			await apiKeys("DELETE", {
				cookie: ownerCookie,
				body: { id: readCreated.key.id },
			})
		).status,
	).toBe(404);

	// Expired keys are rejected on MCP.
	sqlite
		.prepare('UPDATE apikey SET "expiresAt" = ? WHERE id = ?')
		.run(new Date(Date.now() - 60_000).toISOString(), proposeCreated.key.id);
	expect(
		(await mcp("tools/list", {}, { bearer: proposeCreated.secret })).status,
	).toBe(401);
});

it("immediately blocks MCP keys when the issuing administrator is banned, demoted or deleted", async () => {
	const { auth, ownerCookie, signIn, apiKeys, mcp } = await setup();

	const ownerKey = await (
		await apiKeys("POST", {
			cookie: ownerCookie,
			body: { name: "Primary Owner Key", expiresInDays: 7 },
		})
	).json();

	async function createSecondaryAdminKey(tag: string) {
		const account = {
			name: `Admin ${tag}`,
			email: `admin-${tag}@example.test`,
			password: `synthetic-admin-pass-${tag}-42`,
		};
		const { user } = await auth.api.createUser({
			body: { ...account, role: "admin" },
		});
		const cookie = await signIn(account);
		const res = await apiKeys("POST", {
			cookie,
			body: { name: `Key ${tag}`, expiresInDays: 7 },
		});
		expect(res.status).toBe(201);
		const issued = (await res.json()) as { secret: string };
		expect(
			(await mcp("tools/list", {}, { bearer: issued.secret })).status,
		).toBe(200);
		return { userId: user.id, secret: issued.secret };
	}

	const bannedAdmin = await createSecondaryAdminKey("banned");
	const demotedAdmin = await createSecondaryAdminKey("demoted");
	const deletedAdmin = await createSecondaryAdminKey("deleted");

	const ownerHeaders = new Headers({
		Cookie: ownerCookie,
		Origin: origin,
	});

	await auth.api.banUser({
		headers: ownerHeaders,
		body: { userId: bannedAdmin.userId, banReason: "revoked" },
	});
	expect(
		(await mcp("tools/list", {}, { bearer: bannedAdmin.secret })).status,
	).toBe(401);

	await auth.api.setRole({
		headers: ownerHeaders,
		body: { userId: demotedAdmin.userId, role: "user" },
	});
	expect(
		(await mcp("tools/list", {}, { bearer: demotedAdmin.secret })).status,
	).toBe(401);

	await auth.api.removeUser({
		headers: ownerHeaders,
		body: { userId: deletedAdmin.userId },
	});
	expect(
		(await mcp("tools/list", {}, { bearer: deletedAdmin.secret })).status,
	).toBe(401);

	// Unaffected active administrator's key remains valid.
	expect(
		(await mcp("tools/list", {}, { bearer: ownerKey.secret })).status,
	).toBe(200);
});

it("never authenticates MCP with the former ANCHARR_MCP_TOKEN or the owner token", async () => {
	const { mcp, jobs, audit } = await setup();
	const before = audit().length;
	for (const token of [
		"legacy-mcp-token-synthetic",
		"legacy-owner-token-synthetic",
	]) {
		for (const credential of [{ bearer: token }, { apiKey: token }]) {
			expect((await mcp("tools/list", {}, credential)).status).toBe(401);
			const write = await mcp(
				"tools/call",
				{ name: "kb_record_fact", arguments: sampleFact },
				credential,
			);
			expect(write.status).toBe(401);
			expect(await write.text()).not.toContain("pending");
		}
	}
	expect(jobs()).toHaveLength(0);
	expect(audit()).toHaveLength(before);
});

it("maps every agent-key and MCP method to the session role with isolated synthetic sessions", async () => {
	vi.resetModules();
	stubAuth();
	onTestFinished(() => {
		vi.doUnmock("#/lib/better-auth.server");
	});
	const dir = mkdtempSync(join(tmpdir(), "ancharr-agent-keys-roles-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("ANCHARR_OWNER_TOKEN", undefined);
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	seedAccounts(sqlite);
	const { handleAgentKeysRequest, verifyAgentApiKey } = await import(
		"#/lib/agent-keys.server"
	);
	const { handleMcpRequest } = await import("#/utils/mcp-handler");

	function keys(
		method: string,
		session: string,
		extra: Record<string, string> = {},
		origin: string | null = testOrigin,
	) {
		const headers = sessionHeaders(session, origin);
		for (const [name, value] of Object.entries(extra)) headers.set(name, value);
		return handleAgentKeysRequest(
			new Request(`${testOrigin}/api/agent-keys`, {
				method,
				headers,
				body:
					method === "GET" ? undefined : JSON.stringify({ name: "k", id: "k" }),
			}),
		);
	}

	for (const method of ["GET", "POST", "DELETE"]) {
		expect((await keys(method, "")).status).toBe(401);
		expect((await keys(method, "member")).status).toBe(403);
		expect((await keys(method, "banned")).status).toBe(403);
		// Machine credentials never enter owner routes, even beside an admin cookie.
		expect((await keys(method, "admin", { "x-api-key": "ak_x" })).status).toBe(
			401,
		);
		expect(
			(await keys(method, "admin", { Authorization: "Bearer ak_x" })).status,
		).toBe(401);
	}
	for (const method of ["POST", "DELETE"]) {
		expect(
			(await keys(method, "admin", { "Sec-Fetch-Site": "cross-site" })).status,
		).toBe(403);
		expect((await keys(method, "admin", {}, null)).status).toBe(403);
		expect(
			(await keys(method, "admin", {}, "https://evil.example.org")).status,
		).toBe(403);
	}
	for (const session of ["", "member", "admin"]) {
		for (const method of ["PUT", "PATCH"]) {
			expect((await keys(method, session)).status).toBe(405);
		}
	}

	// MCP accepts machine credentials only: a signed-in admin session alone is anonymous there.
	const mcp = (session: string, method: string, params = {}, key?: string) => {
		const headers = sessionHeaders(session);
		if (key) headers.set("Authorization", `Bearer ${key}`);
		return handleMcpRequest(
			new Request(`${testOrigin}/mcp`, {
				method: "POST",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			}),
		);
	};
	const write = { name: "kb_record_fact", arguments: sampleFact };
	for (const session of ["", "member", "banned", "admin"]) {
		for (const [method, params] of [
			["initialize", {}],
			["ping", {}],
			["tools/list", {}],
			["tools/call", write],
			["resources/list", {}],
			["resources/read", { uri: "ancharr://kb/context" }],
		] as const)
			expect((await mcp(session, method, params)).status, method).toBe(401);
		// The key alone decides: no session adds to a read key or takes from it.
		expect(
			(await mcp(session, "tools/list", {}, testMcpKeys.read)).status,
		).toBe(200);
		expect(
			(await mcp(session, "tools/call", write, testMcpKeys.read)).status,
		).toBe(403);
	}
	expect(await verifyAgentApiKey("")).toEqual({ ok: false });

	// The routes expose exactly these methods, each through its guarded handler.
	for (const [path, { Route }, methods] of [
		["/api/ai/settings", await import("#/routes/api.ai.settings"), "GET POST"],
		["/api/ai/chat", await import("#/routes/api.ai.chat"), "POST"],
		[
			"/api/agent-keys",
			await import("#/routes/api.agent-keys"),
			"GET POST DELETE",
		],
		["/mcp", await import("#/routes/mcp"), "POST GET DELETE"],
	] as const) {
		const handlers = Route.options.server?.handlers as unknown as Record<
			string,
			(context: { request: Request }) => Promise<Response>
		>;
		expect(Object.keys(handlers).join(" "), path).toBe(methods);
		for (const [method, handle] of Object.entries(handlers)) {
			const request = new Request(`${testOrigin}${path}`, {
				method,
				headers: sessionHeaders(""),
				body: method === "GET" ? undefined : "{}",
			});
			expect((await handle({ request })).status, `${method} ${path}`).toBe(401);
		}
	}
});

it("lets any admin list and revoke another admin's MCP key while other API keys stay hidden and unrevokable", async () => {
	const { auth, sqlite, ownerCookie, signIn, apiKeys, mcp, audit } =
		await setup();
	const secondAccount = {
		name: "Second Admin",
		email: "second-admin@example.test",
		password: "synthetic-second-admin-42",
	};
	const { user: secondAdmin } = await auth.api.createUser({
		body: { ...secondAccount, role: "admin" },
	});
	const secondCookie = await signIn(secondAccount);
	const { id: ownerId } = sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(ownerAccount.email) as { id: string };

	const issuedRes = await apiKeys("POST", {
		cookie: secondCookie,
		body: { name: "Second Admin Key", expiresInDays: 7 },
	});
	expect(issuedRes.status).toBe(201);
	const issued = (await issuedRes.json()) as {
		key: { id: string };
		secret: string;
	};
	expect((await mcp("tools/list", {}, { bearer: issued.secret })).status).toBe(
		200,
	);

	// Keys that are not Ancharr MCP keys, for either admin, never reach this route.
	const unrelated = await Promise.all(
		[
			{ userId: secondAdmin.id, permissions: { billing: ["read"] } },
			{ userId: ownerId, permissions: { billing: ["read"] } },
			{ userId: secondAdmin.id },
		].map((body) =>
			auth.api.createApiKey({ body: { name: "unrelated", ...body } }),
		),
	);
	const unrelatedIds = unrelated.map((key) => key.id);
	const stored = () =>
		(sqlite.prepare("SELECT id FROM apikey").all() as { id: string }[]).map(
			(row) => row.id,
		);

	const listedBy = async (cookie: string) => {
		const res = await apiKeys("GET", { cookie });
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).not.toContain(issued.secret);
		for (const key of unrelated) expect(text).not.toContain(key.key);
		return (JSON.parse(text) as { keys: { id: string; name: string }[] }).keys;
	};
	for (const cookie of [ownerCookie, secondCookie]) {
		const keys = await listedBy(cookie);
		expect(keys.map((key) => key.id)).toEqual([issued.key.id]);
		expect(keys[0].name).toBe("Second Admin Key");
	}

	for (const id of unrelatedIds) {
		for (const cookie of [ownerCookie, secondCookie]) {
			const res = await apiKeys("DELETE", { cookie, body: { id } });
			expect(res.status).toBe(404);
		}
	}
	expect(stored()).toEqual(expect.arrayContaining(unrelatedIds));

	const revoked = await apiKeys("DELETE", {
		cookie: ownerCookie,
		body: { id: issued.key.id },
	});
	expect(revoked.status).toBe(200);
	expect((await mcp("tools/list", {}, { bearer: issued.secret })).status).toBe(
		401,
	);
	expect(stored()).not.toContain(issued.key.id);
	expect(stored()).toEqual(expect.arrayContaining(unrelatedIds));
	expect(await listedBy(secondCookie)).toEqual([]);
	expect(audit().filter((row) => row.action === "agent_keys.revoke")).toEqual([
		expect.objectContaining({
			actor: "ui",
			outcome: "ok",
			target: issued.key.id,
			userId: ownerId,
		}),
	]);
});

it("requires fresh non-impersonated admin sessions for POST and DELETE while keeping GET admin-only and leak-free", async () => {
	const freshAge = 120;
	const {
		sqlite,
		auth,
		currentSessionPolicy,
		ownerCookie,
		memberCookie,
		signIn,
		apiKeys,
		mcp,
		audit,
	} = await setup({ freshAge });

	expect(currentSessionPolicy().freshAge).toBe(freshAge);

	const secondAdminAccount = {
		name: "Secondary Admin",
		email: "freshness-admin@example.test",
		password: "synthetic-freshness-admin-42",
	};
	const { user: secondAdmin } = await auth.api.createUser({
		body: { ...secondAdminAccount, role: "admin" },
	});
	const staleAdminCookie = await signIn(secondAdminAccount);
	const impersonatedAdminCookie = await signIn(secondAdminAccount);

	const { adapter } = await auth.$context;
	const staleSession = await auth.api.getSession({
		headers: new Headers({ Cookie: staleAdminCookie }),
	});
	const impersonatedSession = await auth.api.getSession({
		headers: new Headers({ Cookie: impersonatedAdminCookie }),
	});
	if (!staleSession || !impersonatedSession) {
		throw new Error("Missing synthetic admin session");
	}

	// Age one admin session past currentSessionPolicy().freshAge (well within the 24h default).
	await adapter.update({
		model: "session",
		where: [{ field: "id", value: staleSession.session.id }],
		update: {
			createdAt: new Date(
				Date.now() - (currentSessionPolicy().freshAge + 60) * 1000,
			),
		},
	});
	// Mark another fresh admin session as actively impersonated.
	const ownerRow = sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(ownerAccount.email) as { id: string };
	expect(ownerRow.id).not.toBe(secondAdmin.id);
	await adapter.update({
		model: "session",
		where: [{ field: "id", value: impersonatedSession.session.id }],
		update: { impersonatedBy: ownerRow.id },
	});

	// Fresh non-impersonated admin succeeds on POST.
	const createdRes = await apiKeys("POST", {
		cookie: ownerCookie,
		body: { name: "Fresh Admin Key", scope: "read", expiresInDays: 7 },
	});
	expect(createdRes.status).toBe(201);
	expect(createdRes.headers.get("Cache-Control")).toBe("no-store");
	const issued = (await createdRes.json()) as {
		key: { id: string; maskedKey: string };
		secret: string;
	};
	const storedRows = () =>
		sqlite.prepare("SELECT id, key FROM apikey").all() as {
			id: string;
			key: string;
		}[];
	expect(storedRows()).toHaveLength(1);
	const storedHash = storedRows()[0].key;
	expect(storedHash).toBeTruthy();
	expect(storedHash).not.toBe(issued.secret);

	const auditCountBeforeFailures = audit().length;
	const assertNoKeyLeak = (text: string) => {
		expect(text).not.toContain(issued.secret);
		expect(text).not.toContain(storedHash);
		expect(text).not.toContain("ak_");
	};

	// Stale admin: GET still works (admin-only unchanged), POST and DELETE fail with SESSION_NOT_FRESH before mutation.
	const staleGet = await apiKeys("GET", { cookie: staleAdminCookie });
	expect(staleGet.status).toBe(200);
	expect(staleGet.headers.get("Cache-Control")).toBe("no-store");
	const staleGetText = await staleGet.text();
	expect(staleGetText).not.toContain(issued.secret);
	expect(staleGetText).not.toContain(storedHash);
	expect(JSON.parse(staleGetText).keys).toEqual([
		expect.objectContaining({ id: issued.key.id }),
	]);

	for (const res of [
		await apiKeys("POST", {
			cookie: staleAdminCookie,
			body: { name: "Stale Create", scope: "read" },
		}),
		await apiKeys("DELETE", {
			cookie: staleAdminCookie,
			body: { id: issued.key.id },
		}),
	]) {
		expect(res.status).toBe(403);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const text = await res.text();
		assertNoKeyLeak(text);
		expect(JSON.parse(text)).toMatchObject({ code: "SESSION_NOT_FRESH" });
	}

	// Impersonated fresh admin: GET still works, POST and DELETE fail before mutation.
	const impGet = await apiKeys("GET", { cookie: impersonatedAdminCookie });
	expect(impGet.status).toBe(200);
	expect(impGet.headers.get("Cache-Control")).toBe("no-store");
	const impGetText = await impGet.text();
	expect(impGetText).not.toContain(issued.secret);
	expect(impGetText).not.toContain(storedHash);
	expect(JSON.parse(impGetText).keys).toEqual([
		expect.objectContaining({ id: issued.key.id }),
	]);

	for (const res of [
		await apiKeys("POST", {
			cookie: impersonatedAdminCookie,
			body: { name: "Impersonated Create", scope: "read" },
		}),
		await apiKeys("DELETE", {
			cookie: impersonatedAdminCookie,
			body: { id: issued.key.id },
		}),
	]) {
		expect(res.status).toBe(403);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const text = await res.text();
		assertNoKeyLeak(text);
		expect(JSON.parse(text)).toMatchObject({
			error: expect.stringMatching(/impersonated/i),
		});
	}

	// Non-admin member: GET, POST, and DELETE all fail with 403 and no-store, leaking no key material.
	for (const res of [
		await apiKeys("GET", { cookie: memberCookie }),
		await apiKeys("POST", {
			cookie: memberCookie,
			body: { name: "Member Create", scope: "read" },
		}),
		await apiKeys("DELETE", {
			cookie: memberCookie,
			body: { id: issued.key.id },
		}),
	]) {
		expect(res.status).toBe(403);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		assertNoKeyLeak(await res.text());
	}

	// Missing session: GET, POST, and DELETE all fail with 401 and no-store, leaking no key material.
	for (const res of [
		await apiKeys("GET"),
		await apiKeys("POST", {
			body: { name: "Missing Session Create", scope: "read" },
		}),
		await apiKeys("DELETE", { body: { id: issued.key.id } }),
	]) {
		expect(res.status).toBe(401);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		assertNoKeyLeak(await res.text());
	}

	// None of the rejected attempts created, revoked, or audited any key mutation.
	expect(storedRows().map((row) => row.id)).toEqual([issued.key.id]);
	expect(audit()).toHaveLength(auditCountBeforeFailures);
	expect((await mcp("tools/list", {}, { bearer: issued.secret })).status).toBe(
		200,
	);

	// Fresh non-impersonated admin succeeds on DELETE.
	const revokedRes = await apiKeys("DELETE", {
		cookie: ownerCookie,
		body: { id: issued.key.id },
	});
	expect(revokedRes.status).toBe(200);
	expect(revokedRes.headers.get("Cache-Control")).toBe("no-store");
	expect(await revokedRes.json()).toEqual({ ok: true, id: issued.key.id });
	expect(storedRows()).toEqual([]);
});

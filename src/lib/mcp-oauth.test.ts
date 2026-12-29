import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Client,
	DpopSession,
	type OAuthClientInformationMixed,
	type OAuthClientProvider,
	type OAuthTokens,
	StreamableHTTPClientTransport,
	UnauthorizedError,
} from "@modelcontextprotocol/client";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as V1Transport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { readClientMetadataOrigins } from "#/lib/oauth-provider-policy.server";

const origin = "http://localhost:3077";
const mcpUrl = `${origin}/mcp`;
const metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
const clientOrigin = "https://agent.example.com";
const clientId = `${clientOrigin}/client.json`;
const redirectUri = "http://127.0.0.1:8765/callback";
const owner = {
	name: "MCP Test Owner",
	email: "owner@example.test",
	password: "synthetic-owner-passphrase-42",
};
const fact = {
	slug: "oauth-mcp-note",
	title: "OAuth MCP note",
	category: "caveat",
	summary: "Only connections allowed to propose may suggest notes.",
	content: "A synthetic note proposed over OAuth.",
};
const both = "ancharr:mcp:read ancharr:mcp:propose offline_access";

const document = (extra: Record<string, unknown> = {}) => ({
	client_id: clientId,
	client_name: "Synthetic agent",
	redirect_uris: [redirectUri],
	grant_types: ["authorization_code", "refresh_token"],
	response_types: ["code"],
	token_endpoint_auth_method: "none",
	...extra,
});

/** Stands in for the network: nothing in this file leaves the process. */
const fetchDocument = vi.fn(
	async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
		Response.json(document()),
);

afterEach(() => {
	vi.unstubAllEnvs();
	vi.doUnmock("@better-auth/cimd/node");
	fetchDocument.mockReset();
	fetchDocument.mockImplementation(async () => Response.json(document()));
});

const cookiesOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");

type Handlers = Record<
	string,
	(context: { request: Request }) => Response | Promise<Response>
>;

async function open({
	enabled = true,
	origins = clientOrigin,
	registration = false,
}: {
	enabled?: boolean;
	origins?: string;
	registration?: boolean;
} = {}) {
	vi.resetModules();
	vi.doMock("@better-auth/cimd/node", () => ({
		fetchClientMetadataResource: fetchDocument,
	}));
	vi.doMock("@tanstack/react-start/server", () => ({
		getRequestIP: () => "127.0.0.1",
		getResponseHeader: () => undefined,
		setResponseHeader: () => undefined,
	}));
	const dir = mkdtempSync(join(tmpdir(), "ancharr-mcp-oauth-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_OAUTH_PROVIDER_AUTH", String(enabled));
	vi.stubEnv("ANCHARR_OAUTH_DYNAMIC_REGISTRATION", String(registration));
	vi.stubEnv("ANCHARR_OAUTH_PUBLIC_REGISTRATION", String(registration));
	vi.stubEnv("ANCHARR_OAUTH_CLIENT_METADATA_ORIGINS", enabled ? origins : "");

	const { controlSqlite: sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { auth, authReady, handleSetup } = await import(
		"#/lib/better-auth.server"
	);
	await authReady;
	const routes = new Map<string, { options: { server?: unknown } }>([
		["/mcp", (await import("#/routes/mcp")).Route],
		["/oauth/consent", (await import("#/routes/oauth.consent")).Route],
		["/api/actions", (await import("#/routes/api.actions")).Route],
		["/api/agent-keys", (await import("#/routes/api.agent-keys")).Route],
		[
			"/api/oauth/resource",
			(await import("#/routes/api.oauth.resource")).Route,
		],
		[
			"/api/admin/oauth-clients",
			(await import("#/routes/api.admin.oauth-clients")).Route,
		],
		[
			"/api/account/oauth-consents",
			(await import("#/routes/api.account.oauth-consents")).Route,
		],
		[
			"/.well-known/oauth-protected-resource/mcp",
			(await import("#/routes/[.]well-known.oauth-protected-resource.mcp"))
				.Route,
		],
		[
			"/.well-known/oauth-authorization-server/api/auth",
			(
				await import(
					"#/routes/[.]well-known.oauth-authorization-server.api.auth"
				)
			).Route,
		],
	]);
	const { Route: authRoute } = await import("#/routes/api.auth.$");
	const seen: { url: string; headers: Headers }[] = [];

	/** The hub's own routes, reached without a socket. */
	const hub = async (
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> => {
		const request = new Request(input, init);
		seen.push({ url: request.url, headers: request.headers });
		const { pathname } = new URL(request.url);
		const route = pathname.startsWith("/api/auth/")
			? authRoute
			: routes.get(pathname);
		const { handlers } = (route?.options.server ?? {}) as {
			handlers?: Handlers;
		};
		return (
			(await handlers?.[request.method]?.({ request })) ??
			new Response("Not found", { status: 404 })
		);
	};

	const own = (cookie = ""): Record<string, string> => ({
		"Content-Type": "application/json",
		Origin: origin,
		"Sec-Fetch-Site": "same-origin",
		"X-Ancharr-Expected-Organization": "home",
		Cookie: cookie,
	});
	const send = (path: string, method: string, body: unknown, cookie?: string) =>
		hub(`${origin}${path}`, {
			method,
			headers: own(cookie),
			body: JSON.stringify(body),
		});
	const signIn = async ({ email, password }: typeof owner) => {
		const response = await send("/api/auth/sign-in/email", "POST", {
			email,
			password,
		});
		expect(response.status).toBe(200);
		return cookiesOf(response);
	};
	expect(
		(
			await handleSetup(
				new Request(`${origin}/api/setup`, {
					method: "POST",
					headers: own(),
					body: JSON.stringify({
						...owner,
						setupCode: readFileSync(join(dir, ".setup-code"), "utf8").trim(),
					}),
				}),
			)
		).status,
	).toBe(201);
	const ownerCookie = await signIn(owner);

	/** Follow an authorization request in the owner's browser as far as the consent page. */
	async function consentPage(url: URL, cookie = ownerCookie) {
		const response = await hub(url, {
			headers: { Cookie: cookie, Accept: "application/json" },
		});
		if (!response.ok && response.status !== 302) return { response };
		const location =
			response.headers.get("location") ??
			((await response.json()) as { url: string }).url;
		const page = new URL(location, origin);
		return {
			response,
			page,
			html:
				page.pathname === "/oauth/consent"
					? await (await hub(page, { headers: { Cookie: cookie } })).text()
					: "",
		};
	}
	async function allow(
		url: URL,
		{
			cookie = ownerCookie,
			without = [] as string[],
			organization = "home",
		} = {},
	) {
		const { page, html } = await consentPage(url, cookie);
		if (!page) throw new Error("No consent page");
		const form = new URLSearchParams({
			oauth_query: page.searchParams.toString(),
			accept: "true",
			scope_form: "1",
			organization,
		});
		for (const scope of page.searchParams.get("scope")?.split(" ") ?? [])
			if (!without.includes(scope)) form.append("scope", scope);
		const { "Content-Type": _json, ...headers } = own(cookie);
		const response = await hub(page, { method: "POST", headers, body: form });
		return { response, html };
	}

	function agent({
		dpop,
		information,
		scope,
	}: {
		dpop?: DpopSession;
		information?: OAuthClientInformationMixed;
		scope?: string;
	} = {}) {
		const state = {
			tokens: undefined as OAuthTokens | undefined,
			information,
			verifier: "",
			authorization: undefined as URL | undefined,
		};
		const provider: OAuthClientProvider = {
			redirectUrl: redirectUri,
			clientMetadataUrl: information ? undefined : clientId,
			clientMetadata: {
				client_name: "Synthetic agent",
				redirect_uris: [redirectUri],
				grant_types: ["authorization_code", "refresh_token"],
				token_endpoint_auth_method: "none",
				...(scope && { scope }),
			},
			clientInformation: () => state.information,
			saveClientInformation: (value) => {
				state.information = value;
			},
			tokens: () => state.tokens,
			saveTokens: (value) => {
				state.tokens = value;
			},
			redirectToAuthorization: (url) => {
				state.authorization = url;
			},
			saveCodeVerifier: (value) => {
				state.verifier = value;
			},
			codeVerifier: () => state.verifier,
			sdkLogger: {},
			...(dpop && { dpop: () => dpop }),
		};
		const transport = () =>
			new StreamableHTTPClientTransport(new URL(mcpUrl), {
				authProvider: provider,
				fetch: hub,
			});
		const connect = async (mode: "auto" | "legacy" = "auto") => {
			const client = new Client(
				{ name: "synthetic", version: "1.0.0" },
				mode === "auto" ? { versionNegotiation: { mode } } : {},
			);
			await client.connect(transport());
			return client;
		};
		/** Discover, sign in, get consent and connect, as a real client does. */
		const signUp = async (
			options?: Parameters<typeof allow>[1],
			mode?: "auto" | "legacy",
		) => {
			const first = transport();
			await expect(
				new Client({ name: "synthetic", version: "1.0.0" }).connect(first),
			).rejects.toBeInstanceOf(UnauthorizedError);
			if (!state.authorization) throw new Error("No authorization request");
			if (scope) state.authorization.searchParams.set("scope", scope);
			const { response, html } = await allow(state.authorization, options);
			const callback = response.headers.get("location");
			if (!callback) throw new Error(`Refused: ${response.status}`);
			await first.finishAuth(new URL(callback).searchParams);
			return { client: await connect(mode), html };
		};
		return { state, provider, connect, signUp };
	}

	const rpc = (
		authorization: string,
		method = "tools/list",
		params: unknown = {},
		headers: Record<string, string> = {},
	) =>
		hub(mcpUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: authorization,
				...headers,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		});
	const issueKey = async (scope: "read" | "propose") =>
		(await (
			await send(
				"/api/agent-keys",
				"POST",
				{ name: `${scope} agent`, scope },
				ownerCookie,
			)
		).json()) as { secret: string; key: { id: string } };
	const jobs = async () =>
		(
			(await (
				await hub(`${origin}/api/actions`, { headers: own(ownerCookie) })
			).json()) as { jobs: { id: string; planHash: string; status: string }[] }
		).jobs;
	const approve = async (headers: Record<string, string>) => {
		const [job] = await jobs();
		return hub(`${origin}/api/actions`, {
			method: "POST",
			headers,
			body: JSON.stringify({ approve: job?.id, planHash: job?.planHash }),
		});
	};
	return {
		auth,
		sqlite,
		seen,
		hub,
		own,
		send,
		signIn,
		ownerCookie,
		consentPage,
		allow,
		agent,
		rpc,
		issueKey,
		jobs,
		approve,
	};
}

const toolNames = async (client: {
	listTools(): Promise<{ tools: { name: string }[] }>;
}) => (await client.listTools()).tools.map(({ name }) => name);

const authorizeUrl = (extra: Record<string, string> = {}, id = clientId) =>
	new URL(
		`${origin}/api/auth/oauth2/authorize?${new URLSearchParams({
			response_type: "code",
			client_id: id,
			redirect_uri: redirectUri,
			scope: "ancharr:mcp:read",
			state: "synthetic-state",
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
			resource: mcpUrl,
			...extra,
		})}`,
	);

it("lets an SDK v2 client discover, sign in with CIMD, PKCE and DPoP, propose and refresh", async () => {
	const h = await open();
	const dpop = await DpopSession.create();
	const agent = h.agent({ dpop, scope: both });
	const { client, html } = await agent.signUp();

	expect(html).toContain("agent.example.com");
	expect(html).toContain("Organization: <strong>Home</strong>");
	expect(html).toContain("Approval boundary.");
	const requested = agent.state.authorization?.searchParams;
	expect(requested?.get("client_id")).toBe(clientId);
	expect(requested?.get("resource")).toBe(mcpUrl);
	expect(requested?.get("code_challenge_method")).toBe("S256");
	expect(h.seen.map(({ url }) => url)).toContain(metadataUrl);

	expect(client.getProtocolEra()).toBe("modern");
	expect(agent.state.tokens?.token_type).toBe("DPoP");
	expect(await toolNames(client)).toContain("kb_record_fact");
	const { contents } = await client.readResource({
		uri: "ancharr://kb/context",
	});
	expect(contents).toHaveLength(1);
	const proposed = await client.callTool({
		name: "kb_record_fact",
		arguments: fact,
	});
	expect(JSON.stringify(proposed.content)).toContain("pending");

	// The stolen token alone opens nothing: not as a bearer token, not without a proof.
	const token = agent.state.tokens?.access_token ?? "";
	expect((await h.rpc(`Bearer ${token}`)).status).toBe(401);
	expect((await h.rpc(`DPoP ${token}`)).status).toBe(401);
	const proof = await dpop.buildProof({
		htm: "POST",
		htu: mcpUrl,
		accessToken: token,
	});
	expect(
		(await h.rpc(`DPoP ${token}`, "tools/list", {}, { DPoP: proof })).status,
	).toBe(200);
	const replayed = await h.rpc(
		`DPoP ${token}`,
		"tools/list",
		{},
		{ DPoP: proof },
	);
	expect(replayed.status).toBe(401);
	expect(replayed.headers.get("www-authenticate")).toContain("DPoP");

	// A token the hub no longer accepts makes the client refresh by itself.
	const refreshToken = agent.state.tokens?.refresh_token;
	if (agent.state.tokens) agent.state.tokens.access_token = "a.b.c";
	expect(await toolNames(client)).toContain("kb_record_fact");
	expect(agent.state.tokens?.refresh_token).toBeTruthy();
	expect(agent.state.tokens?.refresh_token).not.toBe(refreshToken);
	// One connection keeps one identity, so it still finds its own proposal.
	expect(
		h.sqlite.prepare("SELECT DISTINCT agent_key_id FROM jobs").pluck().all(),
	).toEqual([expect.stringMatching(/^oauth-/)]);

	// Only a signed-in owner approves, whatever the connection may propose.
	const machine = { "Content-Type": "application/json", Origin: origin };
	expect((await h.approve(machine)).status).toBe(401);
	expect(
		(await h.approve({ ...machine, Authorization: `DPoP ${token}` })).status,
	).toBe(401);
	expect((await h.jobs())[0]?.status).toBe("pending");
	expect((await h.approve(h.own(h.ownerCookie))).status).toBe(200);
	expect((await h.jobs())[0]?.status).toBe("succeeded");
});

it("serves metadata and challenges for the MCP server alone", async () => {
	const h = await open();
	const metadata = await h.hub(metadataUrl);
	expect(metadata.status).toBe(200);
	expect(await metadata.json()).toMatchObject({
		resource: mcpUrl,
		authorization_servers: [`${origin}/api/auth`],
		scopes_supported: ["ancharr:mcp:read", "ancharr:mcp:propose"],
		bearer_methods_supported: ["header"],
		dpop_signing_alg_values_supported: expect.arrayContaining(["ES256"]),
	});
	expect(
		await (
			await h.hub(`${origin}/.well-known/oauth-authorization-server/api/auth`)
		).json(),
	).toMatchObject({
		client_id_metadata_document_supported: true,
		code_challenge_methods_supported: ["S256"],
	});
	for (const [method, authorization] of [
		["POST", ""],
		["GET", ""],
		["POST", "Bearer a.b.c"],
		["POST", "Bearer ak_unknown"],
	] as const) {
		const refused = await h.hub(mcpUrl, {
			method,
			headers: authorization ? { Authorization: authorization } : {},
		});
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate")).toContain(
			`resource_metadata="${metadataUrl}"`,
		);
		expect(refused.headers.get("www-authenticate")).toContain(
			'scope="ancharr:mcp:read"',
		);
	}
});

it("keeps read and propose, and each resource's tokens, apart", async () => {
	const h = await open();
	const agent = h.agent({ scope: both });
	const { client } = await agent.signUp({ without: ["ancharr:mcp:propose"] });
	expect(await toolNames(client)).not.toContain("kb_record_fact");
	const bearer = `Bearer ${agent.state.tokens?.access_token}`;
	const denied = await h.rpc(bearer, "tools/call", {
		name: "kb_record_fact",
		arguments: fact,
	});
	expect(denied.status).toBe(403);
	expect(denied.headers.get("www-authenticate")).toMatch(
		/^Bearer error="insufficient_scope", scope="ancharr:mcp:read ancharr:mcp:propose"/,
	);
	expect(await h.jobs()).toHaveLength(0);

	// The same person's token for the status resource is refused here, and the other way round.
	expect(
		(
			await h.hub(`${origin}/api/oauth/resource`, {
				headers: { Authorization: bearer },
			})
		).status,
	).toBe(401);
	const created = await h.send(
		"/api/admin/oauth-clients",
		"POST",
		{
			client_name: "Status reader",
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: "none",
			application_type: "native",
			resources: [`${origin}/api/oauth/resource`],
		},
		h.ownerCookie,
	);
	expect(created.status).toBe(201);
	const status = (await created.json()) as { client_id: string };
	const unlinked = await h.consentPage(authorizeUrl({}, status.client_id));
	expect(unlinked.html ?? "").not.toContain("MCP server");
	const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
	const { response } = await h.allow(
		authorizeUrl(
			{ resource: `${origin}/api/oauth/resource`, scope: "ancharr:read" },
			status.client_id,
		),
	);
	const code = new URL(response.headers.get("location") ?? "").searchParams.get(
		"code",
	);
	const exchange = (code_verifier: string) =>
		h.hub(`${origin}/api/auth/oauth2/token`, {
			method: "POST",
			body: new URLSearchParams({
				grant_type: "authorization_code",
				client_id: status.client_id,
				redirect_uri: redirectUri,
				resource: `${origin}/api/oauth/resource`,
				code: code ?? "",
				code_verifier,
			}),
		});
	const tokens = (await (await exchange(verifier)).json()) as OAuthTokens;
	expect(tokens.access_token).toBeTruthy();
	expect(
		(
			await h.hub(`${origin}/api/oauth/resource`, {
				headers: { Authorization: `Bearer ${tokens.access_token}` },
			})
		).status,
	).toBe(200);
	expect((await h.rpc(`Bearer ${tokens.access_token}`)).status).toBe(401);
});

it("refuses a wrong PKCE verifier, MCP scopes without the resource, and silent consent", async () => {
	const h = await open();
	const { response } = await h.allow(authorizeUrl());
	const code = new URL(response.headers.get("location") ?? "").searchParams.get(
		"code",
	);
	expect(code).toBeTruthy();
	const exchanged = await h.hub(`${origin}/api/auth/oauth2/token`, {
		method: "POST",
		body: new URLSearchParams({
			grant_type: "authorization_code",
			client_id: clientId,
			redirect_uri: redirectUri,
			resource: mcpUrl,
			code: code ?? "",
			code_verifier: "x".repeat(43),
		}),
	});
	expect(exchanged.ok).toBe(false);

	const plain = authorizeUrl();
	plain.searchParams.delete("code_challenge");
	plain.searchParams.delete("code_challenge_method");
	expect((await h.consentPage(plain)).html || "").toBe("");
	const bare = authorizeUrl();
	bare.searchParams.delete("resource");
	expect((await h.consentPage(bare)).response.status).toBe(400);
	expect(
		(await h.consentPage(authorizeUrl({ prompt: "none" }))).response.status,
	).toBe(400);
	// Allowed once already, and still asked again.
	expect((await h.consentPage(authorizeUrl())).html).toContain(
		"Synthetic agent",
	);
});

it("ties a connection to the organization and the person that allowed it", async () => {
	const h = await open();
	expect(
		(await h.allow(authorizeUrl(), { organization: "elsewhere" })).response
			.status,
	).toBe(409);

	const member = {
		name: "Member",
		email: "member@example.test",
		password: "synthetic-member-passphrase-42",
	};
	await h.auth.api.createUser({ body: { ...member, role: "user" } });
	const memberCookie = await h.signIn(member);
	expect((await h.consentPage(authorizeUrl(), memberCookie)).html).toContain(
		"Only someone who manages the open organization",
	);
	expect(
		(await h.allow(authorizeUrl(), { cookie: memberCookie })).response.status,
	).toBe(403);

	const admin = {
		name: "Second admin",
		email: "second@example.test",
		password: "synthetic-second-passphrase-42",
	};
	const { user } = await h.auth.api.createUser({
		body: { ...admin, role: "admin" },
	});
	const agent = h.agent({ scope: both });
	const { client } = await agent.signUp({ cookie: await h.signIn(admin) });
	await client.callTool({ name: "kb_record_fact", arguments: fact });
	const bearer = `Bearer ${agent.state.tokens?.access_token}`;
	expect((await h.rpc(bearer)).status).toBe(200);

	// A code that never passed the consent page belongs to no organization.
	h.sqlite.exec(
		"CREATE TEMP TABLE kept AS SELECT organizationId FROM ancharr_oauth_code_grants; UPDATE ancharr_oauth_code_grants SET organizationId = NULL",
	);
	expect((await h.rpc(bearer)).status).toBe(401);
	h.sqlite.exec("UPDATE ancharr_oauth_code_grants SET organizationId = 'home'");
	expect((await h.rpc(bearer)).status).toBe(200);

	await h.auth.api.setRole({
		headers: new Headers({ Cookie: h.ownerCookie }),
		body: { userId: user.id, role: "user" },
	});
	expect((await h.rpc(bearer)).status).toBe(401);
	// Like a revoked key, it takes its open proposal along.
	expect((await h.approve(h.own(h.ownerCookie))).status).not.toBe(200);
});

it("ends a connection as soon as the person or an owner ends it", async () => {
	for (const end of ["person", "owner"] as const) {
		const h = await open();
		const agent = h.agent({ scope: both });
		const { client } = await agent.signUp();
		await client.callTool({ name: "kb_record_fact", arguments: fact });
		const bearer = `Bearer ${agent.state.tokens?.access_token}`;
		expect((await h.rpc(bearer)).status).toBe(200);
		const ended =
			end === "person"
				? await h.send(
						"/api/account/oauth-consents",
						"DELETE",
						{ client_id: clientId },
						h.ownerCookie,
					)
				: await h.send(
						"/api/admin/oauth-clients",
						"PATCH",
						{ client_id: clientId },
						h.ownerCookie,
					);
		expect(ended.status).toBe(200);
		expect((await h.rpc(bearer)).status).toBe(401);
		expect((await h.approve(h.own(h.ownerCookie))).status).not.toBe(200);
		if (end === "owner")
			// Its document is still published, and does not bring it back.
			expect((await h.consentPage(authorizeUrl())).html || "").toBe("");
	}
});

it("keeps self-registered and machine clients out of the MCP server", async () => {
	const h = await open({ registration: true });
	const registered = await h.hub(`${origin}/api/auth/oauth2/register`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_name: "Self-registered",
			redirect_uris: [redirectUri],
			application_type: "native",
			token_endpoint_auth_method: "none",
			scope: "ancharr:mcp:read",
		}),
	});
	expect(registered.status).toBe(201);
	const { client_id } = (await registered.json()) as { client_id: string };
	expect((await h.consentPage(authorizeUrl({}, client_id))).html || "").toBe(
		"",
	);
	expect(
		h.sqlite.prepare("SELECT count(*) FROM oauthClientResource").pluck().get(),
	).toBe(0);

	// No person stands behind a machine client, so nobody could answer for what it does.
	const machine = await h.send(
		"/api/admin/oauth-clients",
		"POST",
		{
			client_name: "Machine",
			grant_types: ["client_credentials"],
			client_credentials_scopes: ["ancharr:mcp:read"],
			resources: [mcpUrl],
		},
		h.ownerCookie,
	);
	expect(machine.status).toBe(400);
});

it("limits a connection to the calls a machine key gets", async () => {
	const h = await open();
	const agent = h.agent();
	await agent.signUp();
	const bearer = `Bearer ${agent.state.tokens?.access_token}`;
	let status = 200;
	for (let calls = 0; status === 200 && calls < 130; calls++)
		status = (await h.rpc(bearer, "ping")).status;
	expect(status).toBe(429);
});

it("fetches client documents only from named origins, within strict limits", async () => {
	const h = await open();
	const refused = async (id = clientId) => {
		const { html = "", response } = await h.consentPage(authorizeUrl({}, id));
		expect(html).toBe("");
		expect(response.headers.get("location") ?? "").not.toContain("code=");
		expect(
			h.sqlite.prepare("SELECT 1 FROM oauthClient WHERE clientId = ?").get(id),
		).toBeUndefined();
	};
	for (const id of [
		"https://other.example.com/client.json",
		"https://agent.example.com.evil.example/client.json",
		"https://agent.example.com:8443/client.json",
		"http://agent.example.com/client.json",
		"https://user@agent.example.com/client.json",
		"https://127.0.0.1/client.json",
		"https://192.168.1.10/client.json",
		"https://169.254.169.254/latest/meta-data",
		"https://[::1]/client.json",
		"https://localhost/client.json",
	])
		await refused(id);
	expect(fetchDocument).not.toHaveBeenCalled();

	let n = 0;
	for (const respond of [
		() => Response.redirect("https://169.254.169.254/latest/meta-data", 302),
		() =>
			new Response("<html></html>", {
				headers: { "Content-Type": "text/html" },
			}),
		() =>
			new Response("{", { headers: { "Content-Type": "application/json" } }),
		(id: string) =>
			Response.json(document({ client_id: id, padding: "x".repeat(6000) })),
		() =>
			Response.json(document({ client_id: `${clientOrigin}/someone-else` })),
		(id: string) =>
			Response.json(document({ client_id: id, redirect_uris: [] })),
		(id: string) =>
			Response.json(document({ client_id: id, client_secret: "synthetic" })),
		(id: string) =>
			Response.json(
				document({
					client_id: id,
					token_endpoint_auth_method: "client_secret_basic",
				}),
			),
		(id: string) =>
			Response.json(
				document({
					client_id: id,
					token_endpoint_auth_method: "private_key_jwt",
					jwks_uri: "https://other.example.com/jwks.json",
				}),
			),
		(id: string) =>
			Response.json(document({ client_id: id, scope: "openid ancharr:read" })),
		() => {
			throw new TypeError("metadata hostname must resolve only to public");
		},
	]) {
		const id = `${clientOrigin}/bad-${n++}.json`;
		fetchDocument.mockImplementationOnce(async () => respond(id));
		await refused(id);
		expect(fetchDocument).toHaveBeenCalledTimes(n);
		const init = fetchDocument.mock.lastCall?.[1];
		expect(init?.redirect).toBe("manual");
		expect(init?.signal).toBeInstanceOf(AbortSignal);
		expect(new Headers(init?.headers).has("cookie")).toBe(false);
	}
});

it("uses a transport that connects only to public HTTPS addresses", async () => {
	const { fetchClientMetadataResource } = await vi.importActual<
		typeof import("@better-auth/cimd/node")
	>("@better-auth/cimd/node");
	for (const url of [
		"http://agent.example.com/client.json",
		"https://127.0.0.1/client.json",
		"https://10.0.0.1/client.json",
		"https://169.254.169.254/latest/meta-data",
		"https://[::1]/client.json",
		"https://[::ffff:127.0.0.1]/client.json",
		// A name, so this goes through the resolver and is refused for its address.
		"https://localhost/client.json",
	])
		await expect(fetchClientMetadataResource(url), url).rejects.toThrow(
			/HTTPS|public-routable/,
		);
});

it("keeps client documents off until an owner names exact HTTPS origins", async () => {
	expect(readClientMetadataOrigins({})).toEqual([]);
	const on = (origins: string) => ({
		ANCHARR_OAUTH_PROVIDER_AUTH: "true",
		ANCHARR_OAUTH_CLIENT_METADATA_ORIGINS: origins,
	});
	expect(
		readClientMetadataOrigins(on(`${clientOrigin}, https://b.example.com/`)),
	).toEqual([clientOrigin, "https://b.example.com"]);
	for (const bad of [
		"*",
		"agent.example.com",
		"http://agent.example.com",
		"https://*.example.com/x",
		clientId,
	])
		expect(() => readClientMetadataOrigins(on(bad))).toThrow("exact HTTPS");
	expect(() =>
		readClientMetadataOrigins({
			ANCHARR_OAUTH_CLIENT_METADATA_ORIGINS: clientOrigin,
		}),
	).toThrow("requires ANCHARR_OAUTH_PROVIDER_AUTH");

	const h = await open({ origins: "" });
	expect(
		await (
			await h.hub(`${origin}/.well-known/oauth-authorization-server/api/auth`)
		).json(),
	).not.toHaveProperty("client_id_metadata_document_supported");
	expect((await h.consentPage(authorizeUrl())).html || "").toBe("");
	expect(fetchDocument).not.toHaveBeenCalled();
});

it("lets an owner add an MCP client by hand, with proposing only by name", async () => {
	const h = await open({ origins: "" });
	const provision = async (extra: Record<string, unknown> = {}) => {
		const response = await h.send(
			"/api/admin/oauth-clients",
			"POST",
			{
				client_name: "Desk agent",
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
				application_type: "native",
				resources: [mcpUrl],
				...extra,
			},
			h.ownerCookie,
		);
		return { status: response.status, body: await response.json() };
	};
	expect((await provision({ skip_consent: true })).status).toBe(400);
	expect(
		(await provision({ resources: [], scope: "ancharr:mcp:read" })).status,
	).toBe(400);
	const { status, body } = await provision();
	expect(status, JSON.stringify(body)).toBe(201);
	expect(body.scope.split(" ")).toContain("ancharr:mcp:read");
	expect(body.scope).not.toContain("propose");
	const agent = h.agent({ information: { client_id: body.client_id } });
	const { client, html } = await agent.signUp();
	expect(html).toContain("Read-only boundary.");
	expect(await toolNames(client)).not.toContain("kb_record_fact");
	expect(fetchDocument).not.toHaveBeenCalled();
});

it.each([
	true,
	false,
])("keeps machine keys and owner approval as they were (OAuth on: %s)", async (enabled) => {
	const h = await open({ enabled });
	const read = await h.issueKey("read");
	const propose = await h.issueKey("propose");

	// As before the migration: one plain JSON answer, whatever the request accepts.
	for (const [name, value] of [
		["Authorization", `Bearer ${read.secret}`],
		["x-api-key", read.secret],
	] as const) {
		const response = await h.hub(mcpUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json", [name]: value },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		expect(response.headers.get("cache-control")).toBe("no-store");
	}
	const denied = await h.rpc(`Bearer ${read.secret}`, "tools/call", {
		name: "kb_record_fact",
		arguments: fact,
	});
	expect(denied.status).toBe(403);
	expect(denied.headers.get("www-authenticate")).toBeNull();
	expect(await denied.json()).toMatchObject({ error: { code: -32003 } });

	const requestInit = (secret: string) => ({
		headers: { Authorization: `Bearer ${secret}` },
	});
	const v2 = async (secret: string, mode: "auto" | "legacy") => {
		const client = new Client(
			{ name: "synthetic", version: "1.0.0" },
			mode === "auto" ? { versionNegotiation: { mode } } : {},
		);
		await client.connect(
			new StreamableHTTPClientTransport(new URL(mcpUrl), {
				requestInit: requestInit(secret),
				fetch: h.hub,
			}),
		);
		expect(client.getProtocolEra()).toBe(mode === "auto" ? "modern" : "legacy");
		return client;
	};
	const v1 = async (secret: string) => {
		const client = new V1Client({ name: "synthetic", version: "1.0.0" });
		await client.connect(
			new V1Transport(new URL(mcpUrl), {
				requestInit: requestInit(secret),
				fetch: h.hub,
			}),
		);
		return client;
	};
	const lists: string[][] = [];
	for (const connect of [
		v1,
		(secret: string) => v2(secret, "legacy"),
		(secret: string) => v2(secret, "auto"),
	]) {
		expect(await toolNames(await connect(read.secret))).not.toContain(
			"kb_record_fact",
		);
		lists.push(await toolNames(await connect(propose.secret)));
	}
	expect(lists[0]).toContain("kb_record_fact");
	expect(lists[0]?.some((name) => /approve/i.test(name))).toBe(false);
	expect(lists[1]).toEqual(lists[0]);
	expect(lists[2]).toEqual(lists[0]);

	const client = await v2(propose.secret, "auto");
	await client.callTool({ name: "kb_record_fact", arguments: fact });
	expect(
		h.sqlite.prepare("SELECT agent_key_id FROM jobs").pluck().all(),
	).toEqual([propose.key.id]);
	expect(
		(
			await h.approve({
				"Content-Type": "application/json",
				Origin: origin,
				Authorization: `Bearer ${propose.secret}`,
			})
		).status,
	).toBe(401);
	expect((await h.jobs())[0]?.status).toBe("pending");
	expect((await h.approve(h.own(h.ownerCookie))).status).toBe(200);
	expect((await h.jobs())[0]?.status).toBe("succeeded");

	if (!enabled) {
		expect((await h.hub(metadataUrl)).status).toBe(404);
		for (const authorization of ["", "Bearer a.b.c", "DPoP a.b.c"]) {
			const refused = await h.rpc(authorization);
			expect(refused.status).toBe(401);
			expect(refused.headers.get("www-authenticate")).toBe(
				'Bearer realm="ancharr-mcp"',
			);
		}
	}
});

it("adds the organization to grants saved before MCP access, opening nothing for them", async () => {
	const h = await open();
	const { installOAuthGrantGuards, readMcpGrant } = await import(
		"#/lib/oauth-grants.server"
	);
	h.sqlite.exec(
		"DROP TRIGGER ancharr_track_oauth_code; ALTER TABLE ancharr_oauth_code_grants DROP COLUMN organizationId; INSERT INTO ancharr_oauth_code_grants (authorizationCodeId, userId, clientId) VALUES ('old', 'u', 'c')",
	);
	installOAuthGrantGuards(h.sqlite);
	installOAuthGrantGuards(h.sqlite);
	expect(
		h.sqlite
			.prepare(
				"SELECT organizationId FROM ancharr_oauth_code_grants WHERE authorizationCodeId = 'old'",
			)
			.get(),
	).toEqual({ organizationId: null });
	expect(
		readMcpGrant(h.sqlite, { ancharr_grant: "old", sub: "u", azp: "c" }),
	).toBeUndefined();
	expect(h.sqlite).toBeInstanceOf(Database);
});

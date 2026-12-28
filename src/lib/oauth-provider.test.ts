import {
	createHash,
	createHmac,
	generateKeyPairSync,
	randomBytes,
	sign as signData,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	readOAuthProviderConfig,
	redirectSource,
} from "#/lib/oauth-provider-policy.server";

const owner = {
	name: "OAuth Test Owner",
	email: "owner@example.test",
	password: "synthetic-owner-passphrase-42",
};
const redirectUri = "https://client.example.test/oauth/callback";
const postLogoutRedirectUri = "https://client.example.test/logged-out";

type TokenSet = {
	access_token: string;
	refresh_token?: string;
	id_token?: string;
	scope: string;
};
type RegisteredClient = {
	client_id: string;
	client_secret?: string;
	client_credentials_scopes?: string[];
};
function routeProperty(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null
		? Reflect.get(value, key)
		: undefined;
}

async function callRoute(
	route: unknown,
	method: "GET" | "HEAD" | "POST" | "PATCH" | "DELETE",
	request: Request,
): Promise<Response> {
	const handlers = routeProperty(routeProperty(route, "options"), "server");
	const handler = routeProperty(routeProperty(handlers, "handlers"), method);
	if (typeof handler !== "function") {
		throw new Error(`Missing ${method} route handler`);
	}
	const result: unknown = Reflect.apply(handler, undefined, [{ request }]);
	const response: unknown = await result;
	if (!(response instanceof Response)) {
		throw new Error("Route handler did not return a Response");
	}
	return response;
}

function cookiesOf(response: Response): string {
	const jar = new Map<string, string>();
	for (const header of response.headers.getSetCookie()) {
		const pair = header.split(";")[0];
		const name = pair.split("=")[0];
		if (/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(header)) jar.delete(name);
		else jar.set(name, pair);
	}
	return [...jar.values()].join("; ");
}

function pkce() {
	const verifier = randomBytes(48).toString("base64url");
	return {
		verifier,
		challenge: createHash("sha256").update(verifier).digest("base64url"),
	};
}

function authenticatorCode(uri: string): string {
	const secret = new URL(uri).searchParams.get("secret");
	if (!secret) throw new Error("Missing synthetic TOTP secret");
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	let bits = 0;
	let value = 0;
	const key: number[] = [];
	for (const char of secret.toUpperCase().replace(/=+$/, "")) {
		value = (value << 5) | alphabet.indexOf(char);
		bits += 5;
		if (bits >= 8) {
			key.push((value >>> (bits - 8)) & 255);
			bits -= 8;
		}
	}
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
	const digest = createHmac("sha1", Buffer.from(key)).update(counter).digest();
	const offset = digest[digest.length - 1] & 15;
	const number =
		((digest[offset] & 127) << 24) |
		((digest[offset + 1] & 255) << 16) |
		((digest[offset + 2] & 255) << 8) |
		(digest[offset + 3] & 255);
	return String(number % 1_000_000).padStart(6, "0");
}

function assertion(
	clientId: string,
	audience: string,
	key: ReturnType<typeof generateKeyPairSync>,
): string {
	const header = Buffer.from(
		JSON.stringify({ alg: "EdDSA", kid: "synthetic-key", typ: "JWT" }),
	).toString("base64url");
	const now = Math.floor(Date.now() / 1000);
	const payload = Buffer.from(
		JSON.stringify({
			iss: clientId,
			sub: clientId,
			aud: audience,
			iat: now,
			exp: now + 120,
			jti: randomBytes(16).toString("base64url"),
		}),
	).toString("base64url");
	const input = `${header}.${payload}`;
	const signature = signData(null, Buffer.from(input), key.privateKey).toString(
		"base64url",
	);
	return `${input}.${signature}`;
}

/** Headers on the server event, which replace the same ones of a route's response. */
const serverEventHeaders = new Headers();

async function openProvider({
	dynamic = false,
	publicRegistration = false,
	jwt = false,
	enabled = true,
} = {}) {
	vi.resetModules();
	// The routes read the socket peer from the server's request context, which tests do not have.
	vi.doMock("@tanstack/react-start/server", () => ({
		getRequestIP: () => "127.0.0.1",
		getResponseHeader: () => undefined,
		setResponseHeader: (name: string, value: string) =>
			serverEventHeaders.set(name, value),
	}));
	const dir = mkdtempSync(join(tmpdir(), "ancharr-oauth-provider-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", "http://127.0.0.1:3077");
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_OAUTH_PROVIDER_AUTH", String(enabled));
	vi.stubEnv("ANCHARR_OAUTH_DYNAMIC_REGISTRATION", String(dynamic));
	vi.stubEnv("ANCHARR_OAUTH_PUBLIC_REGISTRATION", String(publicRegistration));
	vi.stubEnv("ANCHARR_JWT_AUTH", String(jwt));

	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const mod = await import("#/lib/better-auth.server");
	await mod.authReady;
	const { Route: AdminRoute } = await import(
		"#/routes/api.admin.oauth-clients"
	);
	const { Route: AuthRoute } = await import("#/routes/api.auth.$");
	const { Route: AuthServerRoute } = await import(
		"#/routes/[.]well-known.oauth-authorization-server.api.auth"
	);
	const { Route: ConsentRoute } = await import("#/routes/oauth.consent");

	const setup = await mod.handleSetup(
		new Request(`${mod.authOrigin}/api/setup`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: mod.authOrigin,
				"Sec-Fetch-Site": "same-origin",
			},
			body: JSON.stringify({
				...owner,
				setupCode: readFileSync(join(dir, ".setup-code"), "utf8").trim(),
			}),
		}),
	);
	expect(setup.status).toBe(201);
	const signIn = await mod.auth.handler(
		new Request(`${mod.authOrigin}/api/auth/sign-in/email`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: mod.authOrigin,
			},
			body: JSON.stringify({ email: owner.email, password: owner.password }),
		}),
	);
	expect(signIn.status).toBe(200);
	const ownerCookie = cookiesOf(signIn);

	function authRequest(
		path: string,
		{
			method = "GET",
			form,
			body,
			cookie,
			headers: extraHeaders,
		}: {
			method?: "GET" | "HEAD" | "POST";
			form?: URLSearchParams;
			body?: unknown;
			cookie?: string;
			headers?: HeadersInit;
		} = {},
	): Promise<Response> {
		const headers = new Headers(extraHeaders);
		if (cookie) headers.set("Cookie", cookie);
		let requestBody: BodyInit | undefined;
		if (form) {
			headers.set("Content-Type", "application/x-www-form-urlencoded");
			requestBody = form;
		} else if (body !== undefined) {
			headers.set("Content-Type", "application/json");
			requestBody = JSON.stringify(body);
		}
		return callRoute(
			AuthRoute,
			method,
			new Request(`${mod.authOrigin}/api/auth${path}`, {
				method,
				headers,
				body: requestBody,
			}),
		);
	}

	function post(
		path: string,
		body: unknown,
		cookie?: string,
		headers: Record<string, string> = {},
	): Promise<Response> {
		return authRequest(path, {
			method: "POST",
			body,
			cookie,
			headers: { Origin: mod.authOrigin, ...headers },
		});
	}

	async function signInAs(email: string, password: string): Promise<string> {
		const response = await post("/sign-in/email", { email, password });
		expect(response.status).toBe(200);
		return cookiesOf(response);
	}

	async function addUser(name: string, role: "admin" | "user" = "user") {
		const email = `${name}@example.test`;
		const password = `synthetic-${name}-passphrase-7`;
		const { user } = await mod.auth.api.createUser({
			body: { name, email, password, role },
		});
		return { id: user.id, email, cookie: await signInAs(email, password) };
	}

	function manage(
		method: "GET" | "PATCH" | "DELETE",
		clientId?: string,
		cookie = ownerCookie,
	): Promise<Response> {
		return callRoute(
			AdminRoute,
			method,
			new Request(`${mod.authOrigin}/api/admin/oauth-clients`, {
				method,
				headers: {
					"Content-Type": "application/json",
					Origin: mod.authOrigin,
					Cookie: cookie,
				},
				body: clientId ? JSON.stringify({ client_id: clientId }) : undefined,
			}),
		);
	}

	function provision(
		body: unknown,
		cookie = ownerCookie,
		headers: HeadersInit = {},
	): Promise<Response> {
		return callRoute(
			AdminRoute,
			"POST",
			new Request(`${mod.authOrigin}/api/admin/oauth-clients`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: mod.authOrigin,
					"Sec-Fetch-Site": "same-origin",
					Cookie: cookie,
					...headers,
				},
				body: JSON.stringify(body),
			}),
		);
	}

	function register(body: unknown, cookie?: string): Promise<Response> {
		return authRequest("/oauth2/register", {
			method: "POST",
			body,
			cookie,
			headers: cookie ? { Origin: mod.authOrigin } : undefined,
		});
	}

	function token(form: URLSearchParams): Promise<Response> {
		return authRequest("/oauth2/token", { method: "POST", form });
	}

	function authorize(
		client: RegisteredClient,
		flow: ReturnType<typeof pkce>,
		redirect = redirectUri,
		cookie = ownerCookie,
		extra: Record<string, string> = {},
	): Promise<Response> {
		const query = new URLSearchParams({
			response_type: "code",
			client_id: client.client_id,
			redirect_uri: redirect,
			scope: "openid profile email offline_access",
			state: "synthetic-state",
			nonce: "synthetic-nonce",
			code_challenge: flow.challenge,
			code_challenge_method: "S256",
			...extra,
		});
		return authRequest(`/oauth2/authorize?${query}`, {
			cookie,
			headers: { Accept: "application/json" },
		});
	}

	async function redirectedUrl(response: Response): Promise<URL> {
		const location = response.headers.get("location");
		if (location) return new URL(location, mod.authOrigin);
		const body = (await response.json()) as {
			redirect?: boolean;
			url?: string;
		};
		expect(body.redirect).toBe(true);
		if (!body.url) throw new Error("Missing OAuth redirect URL");
		return new URL(body.url, mod.authOrigin);
	}

	function consent(
		url: URL,
		accept = "true",
		oauthQuery?: string,
		cookie = ownerCookie,
	): Promise<Response> {
		return callRoute(
			ConsentRoute,
			"POST",
			new Request(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Origin: mod.authOrigin,
					"Sec-Fetch-Site": "same-origin",
					Cookie: cookie,
				},
				body: new URLSearchParams({
					oauth_query: oauthQuery ?? url.searchParams.toString(),
					accept,
				}),
			}),
		);
	}

	async function exchangeCode(
		client: RegisteredClient,
		code: string,
		flow: ReturnType<typeof pkce>,
		redirect = redirectUri,
	): Promise<Response> {
		const form = new URLSearchParams({
			grant_type: "authorization_code",
			client_id: client.client_id,
			code,
			code_verifier: flow.verifier,
			redirect_uri: redirect,
		});
		const headers: Record<string, string> = {};
		if (client.client_secret) {
			headers.Authorization = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`;
		}
		return authRequest("/oauth2/token", { method: "POST", form, headers });
	}

	function consentPage(url: URL, cookie = ownerCookie): Promise<Response> {
		return callRoute(
			ConsentRoute,
			"GET",
			new Request(url, { headers: { Cookie: cookie } }),
		);
	}

	/** A trusted client with tokens for the given account, through the whole code flow. */
	async function connect(cookie = ownerCookie) {
		const created = await provision({
			client_name: "Connected client",
			redirect_uris: [redirectUri],
			post_logout_redirect_uris: [postLogoutRedirectUri],
			grant_types: ["authorization_code", "refresh_token"],
		});
		expect(created.status).toBe(201);
		const client = (await created.json()) as RegisteredClient;
		const flow = pkce();
		const callback = await redirectedUrl(
			await authorize(client, flow, redirectUri, cookie),
		);
		const exchanged = await exchangeCode(
			client,
			callback.searchParams.get("code") ?? "missing",
			flow,
		);
		expect(exchanged.status).toBe(200);
		return { client, tokens: (await exchanged.json()) as TokenSet };
	}

	function refresh(client: RegisteredClient, value = "missing") {
		return authRequest("/oauth2/token", {
			method: "POST",
			form: new URLSearchParams({
				grant_type: "refresh_token",
				client_id: client.client_id,
				refresh_token: value,
			}),
			headers: client.client_secret
				? {
						Authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`,
					}
				: {},
		});
	}

	function userInfo(accessToken: string) {
		return authRequest("/oauth2/userinfo", {
			headers: { Authorization: `Bearer ${accessToken}` },
		});
	}

	const audited = (action: string) =>
		sqlite
			.prepare(
				"SELECT target, user_id AS userId FROM audit_log WHERE action = ? ORDER BY id",
			)
			.all(action) as { target: string; userId: string | null }[];

	return {
		dir,
		sqlite,
		mod,
		ownerCookie,
		AdminRoute,
		AuthServerRoute,
		ConsentRoute,
		post,
		addUser,
		manage,
		consentPage,
		connect,
		refresh,
		userInfo,
		audited,
		authRequest,
		provision,
		register,
		token,
		authorize,
		redirectedUrl,
		consent,
		exchangeCode,
	};
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("keeps provider and registration flags explicit and dependent", () => {
	expect(readOAuthProviderConfig({})).toEqual({
		enabled: false,
		dynamicRegistration: false,
		publicRegistration: false,
	});
	expect(
		readOAuthProviderConfig({
			ANCHARR_OAUTH_PROVIDER_AUTH: "true",
			ANCHARR_OAUTH_DYNAMIC_REGISTRATION: "true",
		}),
	).toEqual({
		enabled: true,
		dynamicRegistration: true,
		publicRegistration: false,
	});
	expect(() =>
		readOAuthProviderConfig({ ANCHARR_OAUTH_DYNAMIC_REGISTRATION: "true" }),
	).toThrow("requires ANCHARR_OAUTH_PROVIDER_AUTH");
	expect(() =>
		readOAuthProviderConfig({
			ANCHARR_OAUTH_PROVIDER_AUTH: "true",
			ANCHARR_OAUTH_PUBLIC_REGISTRATION: "true",
		}),
	).toThrow("requires ANCHARR_OAUTH_DYNAMIC_REGISTRATION");
});

it("mounts provisioning, enforces fresh owner writes and client authentication", async () => {
	const h = await openProvider();
	expect((await h.authRequest("/jwks")).status).toBe(200);
	expect(
		(await h.authRequest("/token", { cookie: h.ownerCookie })).status,
	).toBe(404);

	const generatedRouter = readFileSync(
		join(import.meta.dirname, "..", "routeTree.gen.ts"),
		"utf8",
	);
	for (const path of [
		"/api/admin/oauth-clients",
		"/.well-known/oauth-authorization-server/api/auth",
		"/oauth/consent",
	]) {
		expect(generatedRouter).toContain(`'${path}'`);
	}

	expect(
		(
			await h.provision({
				client_name: "Scope-less machine",
				grant_types: ["client_credentials"],
			})
		).status,
	).toBe(400);
	for (const scope of [
		"ancharr:read",
		"openid ancharr:read",
		"openid unsupported",
	]) {
		expect(
			(
				await h.provision({
					client_name: "Unsafe delegated scope",
					redirect_uris: [redirectUri],
					grant_types: ["authorization_code"],
					scope,
				})
			).status,
		).toBe(400);
	}
	const delegatedResponse = await h.provision({
		client_name: "Delegated scopes",
		redirect_uris: [redirectUri],
		grant_types: ["authorization_code"],
		scope: "openid profile email offline_access",
	});
	expect(delegatedResponse.status).toBe(201);
	const basicResponse = await h.provision({
		client_name: "Basic machine",
		grant_types: ["client_credentials"],
		client_credentials_scopes: ["ancharr:read"],
	});
	expect(basicResponse.status).toBe(201);
	const basic = (await basicResponse.json()) as RegisteredClient;
	expect(basic.client_secret).toBeTruthy();
	const stored = h.sqlite
		.prepare("SELECT clientSecret FROM oauthClient WHERE clientId = ?")
		.get(basic.client_id) as { clientSecret: string };
	expect(stored.clientSecret).not.toBe(basic.client_secret);
	expect(stored.clientSecret).not.toContain(basic.client_secret ?? "missing");
	const basicToken = await h.token(
		new URLSearchParams({
			grant_type: "client_credentials",
			scope: "ancharr:read",
		}),
	);
	expect(basicToken.status).toBe(400);
	const basicAuthenticated = await h.authRequest("/oauth2/token", {
		method: "POST",
		form: new URLSearchParams({
			grant_type: "client_credentials",
			scope: "ancharr:read",
		}),
		headers: {
			Authorization: `Basic ${Buffer.from(`${basic.client_id}:${basic.client_secret}`).toString("base64")}`,
		},
	});
	expect(basicAuthenticated.status).toBe(200);
	const basicTokens = (await basicAuthenticated.json()) as TokenSet;
	expect(basicTokens.scope).toBe("ancharr:read");
	expect(
		(
			await h.provision(
				{ client_name: "Machine cannot provision" },
				h.ownerCookie,
				{ Authorization: `Bearer ${basicTokens.access_token}` },
			)
		).status,
	).toBe(401);

	const postResponse = await h.provision({
		client_name: "Post machine",
		token_endpoint_auth_method: "client_secret_post",
		grant_types: ["client_credentials"],
		client_credentials_scopes: ["ancharr:read"],
	});
	const post = (await postResponse.json()) as RegisteredClient;
	const postToken = await h.token(
		new URLSearchParams({
			grant_type: "client_credentials",
			client_id: post.client_id,
			client_secret: post.client_secret ?? "missing",
			scope: "ancharr:read",
		}),
	);
	expect(postToken.status).toBe(200);

	const key = generateKeyPairSync("ed25519");
	const publicJwk = key.publicKey.export({ format: "jwk" });
	const privateResponse = await h.provision({
		client_name: "Private key machine",
		token_endpoint_auth_method: "private_key_jwt",
		jwks: {
			keys: [
				{
					...publicJwk,
					alg: "EdDSA",
					kid: "synthetic-key",
					use: "sig",
				},
			],
		},
		grant_types: ["client_credentials"],
		client_credentials_scopes: ["ancharr:read"],
	});
	expect(privateResponse.status).toBe(201);
	const privateClient = (await privateResponse.json()) as RegisteredClient;
	const clientAssertion = assertion(
		privateClient.client_id,
		`${h.mod.authOrigin}/api/auth/oauth2/token`,
		key,
	);
	const privateForm = () =>
		new URLSearchParams({
			grant_type: "client_credentials",
			client_id: privateClient.client_id,
			client_assertion: clientAssertion,
			client_assertion_type:
				"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
			scope: "ancharr:read",
		});
	expect((await h.token(privateForm())).status).toBe(200);
	expect((await h.token(privateForm())).status).toBe(400);

	h.sqlite
		.prepare(
			'UPDATE session SET createdAt = ? WHERE userId = (SELECT id FROM "user" WHERE email = ?)',
		)
		.run(Date.now() - 3 * 86_400_000, owner.email);
	const staleProvision = await h.provision({
		client_name: "Stale owner",
		grant_types: ["client_credentials"],
		client_credentials_scopes: ["ancharr:read"],
	});
	expect(staleProvision.status).toBe(403);
	expect((await h.manage("DELETE", basic.client_id)).status).toBe(403);
	expect((await h.manage("PATCH", basic.client_id)).status).toBe(403);
});

it("keeps session JWT and OAuth client-credentials endpoints available together", async () => {
	const h = await openProvider({ jwt: true });
	const sessionJwt = await h.authRequest("/token", { cookie: h.ownerCookie });
	expect(sessionJwt.status).toBe(200);
	expect((await sessionJwt.json()) as { token?: string }).toEqual({
		token: expect.any(String),
	});
	const created = await h.provision({
		client_name: "Coexisting machine",
		grant_types: ["client_credentials"],
		client_credentials_scopes: ["ancharr:read"],
	});
	const client = (await created.json()) as RegisteredClient;
	const oauthToken = await h.authRequest("/oauth2/token", {
		method: "POST",
		form: new URLSearchParams({
			grant_type: "client_credentials",
			scope: "ancharr:read",
		}),
		headers: {
			Authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`,
		},
	});
	expect(oauthToken.status).toBe(200);
	expect((await h.authRequest("/jwks")).status).toBe(200);
});

it("returns 404 for provider HTTP surfaces when the feature is disabled", async () => {
	const h = await openProvider({ enabled: false });
	expect(
		(
			await callRoute(
				h.AuthServerRoute,
				"GET",
				new Request(
					`${h.mod.authOrigin}/.well-known/oauth-authorization-server/api/auth`,
				),
			)
		).status,
	).toBe(404);
	expect(
		(await h.authRequest("/.well-known/openid-configuration")).status,
	).toBe(404);
	expect((await h.manage("GET")).status).toBe(404);
	expect((await h.provision({ client_name: "Disabled" })).status).toBe(404);
	expect(
		(await h.token(new URLSearchParams({ grant_type: "client_credentials" })))
			.status,
	).toBe(404);
});

it("supports authenticated dynamic registration without enabling public registration", async () => {
	const h = await openProvider({ dynamic: true });
	const body = {
		client_name: "Authenticated dynamic client",
		redirect_uris: [redirectUri],
		token_endpoint_auth_method: "none",
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
	};
	expect((await h.register(body)).status).toBe(401);
	const created = await h.register(body, h.ownerCookie);
	expect(created.status).toBe(201);
	expect(
		((await created.json()) as RegisteredClient).client_secret,
	).toBeUndefined();
});

it("uses real consent for dynamic code clients and detects code and refresh replay", async () => {
	const h = await openProvider({ dynamic: true, publicRegistration: true });
	const discovery = await callRoute(
		h.AuthServerRoute,
		"GET",
		new Request(
			`${h.mod.authOrigin}/.well-known/oauth-authorization-server/api/auth`,
		),
	);
	expect(
		(await discovery.json()) as { registration_endpoint?: string },
	).toEqual(
		expect.objectContaining({
			registration_endpoint: `${h.mod.authOrigin}/api/auth/oauth2/register`,
		}),
	);

	for (const cookie of [undefined, h.ownerCookie]) {
		const machineRegistration = await h.register(
			{
				client_name: "Dynamic machine",
				grant_types: ["client_credentials"],
			},
			cookie,
		);
		expect(machineRegistration.status).toBe(400);
	}
	for (const scope of ["openid ancharr:read", "openid unsupported"]) {
		const unsafeScope = await h.register({
			client_name: "Unsafe dynamic scope",
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			scope,
		});
		expect(unsafeScope.status).toBe(400);
	}
	const backchannel = await h.register({
		client_name: "Dynamic rebinding target",
		redirect_uris: [redirectUri],
		grant_types: ["authorization_code"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
		backchannel_logout_uri: "https://public-looking.example.test/logout",
	});
	expect(backchannel.status).toBe(400);

	const registeredResponse = await h.register({
		client_name: "Synthetic consent client",
		redirect_uris: [redirectUri],
		token_endpoint_auth_method: "none",
		application_type: "web",
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		scope: "openid profile email offline_access",
	});
	expect(registeredResponse.status).toBe(201);
	const client = (await registeredResponse.json()) as RegisteredClient;
	expect(client.client_secret).toBeUndefined();

	const flow = pkce();
	expect(h.audited("oauth_client.register")).toEqual([
		{ target: client.client_id, userId: null },
	]);
	const badRedirect = await h.authorize(
		client,
		flow,
		"https://attacker.example.test/callback",
	);
	expect(badRedirect.status).toBe(200);
	expect(badRedirect.headers.get("location")).toBeNull();
	const rejectedRedirect = await h.redirectedUrl(badRedirect);
	expect(rejectedRedirect.origin).toBe(h.mod.authOrigin);
	expect(rejectedRedirect.searchParams.get("error")).toBe("invalid_redirect");

	const authorization = await h.authorize(client, flow);
	expect(authorization.status).toBe(200);
	const consentUrl = await h.redirectedUrl(authorization);
	expect(consentUrl.pathname).toBe("/oauth/consent");
	const page = await callRoute(
		h.ConsentRoute,
		"GET",
		new Request(consentUrl, { headers: { Cookie: h.ownerCookie } }),
	);
	expect(page.status).toBe(200);
	const pageText = await page.text();
	expect(pageText).toContain("Synthetic consent client");
	expect(pageText).toContain("client.example.test");
	expect(pageText).toContain("Keep this access while you are away");

	const signedQuery = consentUrl.searchParams.toString();
	expect(signedQuery).toContain("sig=");
	const tampered = new URLSearchParams(signedQuery);
	tampered.set("scope", "openid ancharr:read");
	expect(
		(await h.consent(consentUrl, "true", tampered.toString())).status,
	).toBe(400);

	const consented = await h.consent(consentUrl);
	expect(consented.status).toBe(303);
	const callback = new URL(consented.headers.get("location") ?? "missing");
	expect(callback.origin).toBe(new URL(redirectUri).origin);
	expect(callback.searchParams.get("state")).toBe("synthetic-state");
	const code = callback.searchParams.get("code");
	expect(code).toBeTruthy();
	const wrongVerifier = await h.exchangeCode(client, code ?? "missing", {
		...flow,
		verifier: randomBytes(48).toString("base64url"),
	});
	expect(wrongVerifier.status).toBe(400);
	const exchanged = await h.exchangeCode(client, code ?? "missing", flow);
	expect(exchanged.status).toBe(200);
	const first = (await exchanged.json()) as TokenSet;
	expect(first.refresh_token).toBeTruthy();
	expect(first.id_token).toBeTruthy();
	const userInfo = await h.authRequest("/oauth2/userinfo", {
		headers: { Authorization: `Bearer ${first.access_token}` },
	});
	expect(userInfo.status).toBe(200);
	expect(await userInfo.json()).toMatchObject({ email: owner.email });

	const refresh = (value: string) =>
		h.token(
			new URLSearchParams({
				grant_type: "refresh_token",
				client_id: client.client_id,
				refresh_token: value,
			}),
		);
	const rotatedResponse = await refresh(first.refresh_token ?? "missing");
	expect(rotatedResponse.status).toBe(200);
	const rotated = (await rotatedResponse.json()) as TokenSet;
	expect(rotated.refresh_token).not.toBe(first.refresh_token);
	expect((await refresh(first.refresh_token ?? "missing")).status).toBe(400);
	expect((await refresh(rotated.refresh_token ?? "missing")).status).toBe(400);
	expect(
		(
			await h.authRequest("/oauth2/userinfo", {
				headers: { Authorization: `Bearer ${rotated.access_token}` },
			})
		).status,
	).toBe(401);
	expect((await h.exchangeCode(client, code ?? "missing", flow)).status).toBe(
		400,
	);
});

it("revokes access on RP-initiated logout independently of refresh replay", async () => {
	const h = await openProvider();
	const created = await h.provision({
		client_name: "Trusted logout client",
		redirect_uris: [redirectUri],
		post_logout_redirect_uris: [postLogoutRedirectUri],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
	});
	expect(created.status).toBe(201);
	const client = (await created.json()) as RegisteredClient;
	const flow = pkce();
	const authorized = await h.authorize(client, flow);
	const callback = await h.redirectedUrl(authorized);
	expect(callback.origin).toBe(new URL(redirectUri).origin);
	const exchanged = await h.exchangeCode(
		client,
		callback.searchParams.get("code") ?? "missing",
		flow,
	);
	expect(exchanged.status).toBe(200);
	const tokens = (await exchanged.json()) as TokenSet;
	expect(tokens.id_token).toBeTruthy();

	const logout = await h.authRequest(
		`/oauth2/end-session?${new URLSearchParams({
			client_id: client.client_id,
			id_token_hint: tokens.id_token ?? "missing",
			post_logout_redirect_uri: postLogoutRedirectUri,
			state: "logout-state",
		})}`,
		{ cookie: h.ownerCookie, headers: { Accept: "application/json" } },
	);
	expect(logout.status).toBe(200);
	expect(await logout.json()).toMatchObject({ redirect: true });
	expect(
		(
			await h.authRequest("/oauth2/userinfo", {
				headers: { Authorization: `Bearer ${tokens.access_token}` },
			})
		).status,
	).toBe(401);
});

it("serves accurate metadata at the issuer's own URLs through the routes", async () => {
	const h = await openProvider();
	const issuer = `${h.mod.authOrigin}/api/auth`;
	const rfc8414 = (method: "GET" | "HEAD") =>
		callRoute(
			h.AuthServerRoute,
			method,
			new Request(
				`${h.mod.authOrigin}/.well-known/oauth-authorization-server/api/auth`,
				{ method },
			),
		);
	for (const response of [
		await rfc8414("GET"),
		await h.authRequest("/.well-known/oauth-authorization-server"),
		await h.authRequest("/.well-known/openid-configuration"),
	]) {
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		const metadata = (await response.json()) as Record<string, unknown>;
		expect(metadata).toMatchObject({
			issuer,
			authorization_endpoint: `${issuer}/oauth2/authorize`,
			token_endpoint: `${issuer}/oauth2/token`,
			userinfo_endpoint: `${issuer}/oauth2/userinfo`,
			end_session_endpoint: `${issuer}/oauth2/end-session`,
			jwks_uri: `${issuer}/jwks`,
			scopes_supported: ["openid", "profile", "email", "offline_access"],
			code_challenge_methods_supported: ["S256"],
			prompt_values_supported: ["login", "consent", "none"],
			backchannel_logout_supported: false,
			backchannel_logout_session_supported: false,
		});
		expect(metadata.registration_endpoint).toBeUndefined();
	}
	for (const head of [
		await rfc8414("HEAD"),
		await h.authRequest("/.well-known/openid-configuration", {
			method: "HEAD",
		}),
	]) {
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
	}
});

it("resumes the authorization after sign-in, also for prompt=login and max_age", async () => {
	const h = await openProvider();
	const { client } = await h.connect();
	const cases: [string | undefined, Record<string, string>][] = [
		["", {}],
		[undefined, { prompt: "login" }],
		[undefined, { max_age: "0" }],
	];
	for (const [cookie, extra] of cases) {
		const flow = pkce();
		const login = await h.redirectedUrl(
			await h.authorize(client, flow, redirectUri, cookie, extra),
		);
		expect(login.origin + login.pathname).toBe(`${h.mod.authOrigin}/`);
		const credentials = { email: owner.email, password: owner.password };
		const oauth_query = login.searchParams.toString();
		const tampered = new URLSearchParams(oauth_query);
		tampered.set("redirect_uri", "https://attacker.example.test/");
		expect(
			(
				await h.post("/sign-in/email", {
					...credentials,
					oauth_query: tampered.toString(),
				})
			).status,
		).toBe(400);
		const callback = await h.redirectedUrl(
			await h.post("/sign-in/email", { ...credentials, oauth_query }),
		);
		expect(callback.origin + callback.pathname).toBe(redirectUri);
		expect(
			(
				await h.exchangeCode(
					client,
					callback.searchParams.get("code") ?? "missing",
					flow,
				)
			).status,
		).toBe(200);
	}
	for (const prompt of ["create", "select_account"])
		expect(
			(await h.authorize(client, pkce(), redirectUri, undefined, { prompt }))
				.status,
		).toBe(400);
});

it("resumes authorization after Email OTP sign-in", async () => {
	vi.stubEnv("ANCHARR_EMAIL_OTP_AUTH", "true");
	const h = await openProvider();
	const { client } = await h.connect();
	h.sqlite
		.prepare('UPDATE "user" SET emailVerified = 1 WHERE email = ?')
		.run(owner.email);
	const flow = pkce();
	const login = await h.redirectedUrl(
		await h.authorize(client, flow, redirectUri, ""),
	);
	const oauth_query = login.searchParams.toString();
	expect(login.origin + login.pathname).toBe(`${h.mod.authOrigin}/`);
	const requested = await h.post("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "sign-in",
		oauth_query,
	});
	expect(requested.status, await requested.clone().text()).toBe(200);
	let otp = "";
	await vi.waitFor(() => {
		const messages = readFileSync(join(h.dir, ".auth-email-outbox"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { kind: string; text: string });
		otp =
			/code is (\d{6})/.exec(
				messages.find((message) => message.kind === "email-otp")?.text ?? "",
			)?.[1] ?? "";
		expect(otp).toMatch(/^\d{6}$/);
	});
	const redeemed = await h.post(
		"/sign-in/email-otp",
		{ email: owner.email, otp, oauth_query },
		cookiesOf(requested),
	);
	expect(redeemed.status, await redeemed.clone().text()).toBe(200);
	const callback = await h.redirectedUrl(redeemed);
	expect(callback.origin + callback.pathname).toBe(redirectUri);
	expect(
		(
			await h.exchangeCode(
				client,
				callback.searchParams.get("code") ?? "missing",
				flow,
			)
		).status,
	).toBe(200);
});

it("resumes authorization after TOTP and backup-code verification", async () => {
	const h = await openProvider();
	const { client } = await h.connect();
	const enabled = await h.post(
		"/two-factor/enable",
		{ password: owner.password, method: "totp" },
		h.ownerCookie,
	);
	expect(enabled.status).toBe(200);
	const enrollment = (await enabled.json()) as {
		totpURI: string;
		backupCodes: string[];
	};
	expect(
		(
			await h.post(
				"/two-factor/verify-totp",
				{ code: authenticatorCode(enrollment.totpURI) },
				h.ownerCookie,
			)
		).status,
	).toBe(200);

	for (const method of ["totp", "backup-code"] as const) {
		const flow = pkce();
		const login = await h.redirectedUrl(
			await h.authorize(client, flow, redirectUri, ""),
		);
		expect(login.origin + login.pathname).toBe(`${h.mod.authOrigin}/`);
		const oauth_query = login.searchParams.toString();
		const challenge = await h.post("/sign-in/email", {
			email: owner.email,
			password: owner.password,
			oauth_query,
		});
		expect(challenge.status).toBe(200);
		expect(await challenge.json()).toMatchObject({ twoFactorRedirect: true });
		const verified = await h.post(
			`/two-factor/verify-${method}`,
			{
				code:
					method === "totp"
						? authenticatorCode(enrollment.totpURI)
						: enrollment.backupCodes[0],
				oauth_query,
			},
			cookiesOf(challenge),
		);
		expect(verified.status).toBe(200);
		const callback = await h.redirectedUrl(verified);
		expect(callback.origin + callback.pathname).toBe(redirectUri);
		expect(
			(
				await h.exchangeCode(
					client,
					callback.searchParams.get("code") ?? "missing",
					flow,
				)
			).status,
		).toBe(200);
	}
});

it("lets the consent form lead only to the client's validated redirect", async () => {
	expect(redirectSource("https://client.example.test/a?b=c")).toBe(
		"https://client.example.test",
	);
	expect(redirectSource("http://127.0.0.1:4100/cb")).toBe(
		"http://127.0.0.1:4100",
	);
	expect(redirectSource("com.example.app:/callback")).toBe("com.example.app:");
	for (const uri of [
		"http://[::1]:4100/cb",
		"https://a.example;script-src/cb",
		"not a uri",
	])
		expect(redirectSource(uri)).toBeUndefined();

	const h = await openProvider({ dynamic: true });
	const register = (redirect: string) =>
		h.register(
			{
				client_name: "<b>Native</b>",
				redirect_uris: [redirect],
				token_endpoint_auth_method: "none",
				application_type: "native",
				grant_types: ["authorization_code"],
				response_types: ["code"],
			},
			h.ownerCookie,
		);
	expect((await register("http://[::1]:4100/cb")).status).toBe(400);
	for (const [redirect, source, shown] of [
		["http://127.0.0.1:4100/cb", "http://127.0.0.1:4100", "127.0.0.1:4100"],
		[
			"com.example.app:/callback",
			"com.example.app:",
			"com.example.app:/callback",
		],
	]) {
		const client = (await (
			await register(redirect)
		).json()) as RegisteredClient;
		const url = await h.redirectedUrl(
			await h.authorize(client, pkce(), redirect, undefined, {
				scope: "openid",
				claims: JSON.stringify({
					userinfo: { email: null, name: null, "custom:admin": null },
				}),
			}),
		);
		const page = await h.consentPage(url);
		const csp = page.headers.get("content-security-policy") ?? "";
		expect(csp).toContain(`form-action 'self' ${source};`);
		expect(csp).toContain("default-src 'none'");
		expect(serverEventHeaders.get("content-security-policy")).toBe(csp);
		const text = await page.text();
		expect(text).toContain(`<strong>${shown}</strong>`);
		expect(text).toContain("&lt;b&gt;Native&lt;/b&gt;");
		expect(text).toContain("<li>email</li>");
		expect(text).toContain("<li>name</li>");
		expect(text).not.toContain("custom:admin");

		const arrayClaims = await h.redirectedUrl(
			await h.authorize(client, pkce(), redirect, undefined, {
				scope: "openid",
				claims: JSON.stringify({ userinfo: ["email", "name"] }),
			}),
		);
		const arrayText = await (await h.consentPage(arrayClaims)).text();
		expect(arrayText).not.toContain("<li>0</li>");
		expect(arrayText).not.toContain("<li>1</li>");

		const forged = new URL(url);
		forged.searchParams.set("redirect_uri", "https://attacker.example.test/");
		const refused = await h.consentPage(forged);
		expect(refused.status).toBe(400);
		expect(refused.headers.get("content-security-policy")).toContain(
			"form-action 'self';",
		);

		const denied = await h.consent(url, "false");
		expect(denied.status).toBe(303);
		expect(denied.headers.get("location")).toContain(redirect);
		expect(denied.headers.get("location")).toContain("error=access_denied");
	}
});

it("returns a controlled client error for malformed consent form data", async () => {
	const h = await openProvider();
	const response = await callRoute(
		h.ConsentRoute,
		"POST",
		new Request(`${h.mod.authOrigin}/oauth/consent`, {
			method: "POST",
			headers: {
				"Content-Type": "text/plain",
				Origin: h.mod.authOrigin,
				"Sec-Fetch-Site": "same-origin",
				Cookie: h.ownerCookie,
			},
			body: "not a form",
		}),
	);
	expect(response.status).toBe(400);
	expect(await response.text()).toContain(
		"Invalid or expired authorization request",
	);
});

it("asks for consent for public and native clients even when an owner creates them", async () => {
	const h = await openProvider();
	for (const [body, path] of [
		[{ token_endpoint_auth_method: "none" }, "/oauth/consent"],
		[{ application_type: "native" }, "/oauth/consent"],
		[{}, "/oauth/callback"],
	] as const) {
		const created = await h.provision({
			client_name: "Provisioned",
			redirect_uris: [redirectUri],
			...body,
		});
		expect(created.status).toBe(201);
		const client = (await created.json()) as RegisteredClient;
		expect(
			(await h.redirectedUrl(await h.authorize(client, pkce()))).pathname,
		).toBe(path);
	}
});

it("refuses a raw session token as Bearer everywhere while bearer sign-in is off", async () => {
	const h = await openProvider({ dynamic: true });
	const { client } = await h.connect();
	const { token } = h.sqlite
		.prepare("SELECT token FROM session ORDER BY createdAt DESC LIMIT 1")
		.get() as { token: string };
	const headers = { Authorization: `Bearer ${token}` };
	const query = new URLSearchParams({
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: redirectUri,
		scope: "openid",
		code_challenge: pkce().challenge,
		code_challenge_method: "S256",
	});
	expect(
		(await h.authRequest(`/oauth2/authorize?${query}`, { headers })).status,
	).toBe(403);
	for (const path of [
		"/oauth2/consent",
		"/oauth2/continue",
		"/oauth2/register",
		"/oauth2/end-session",
	])
		expect((await h.post(path, {}, undefined, headers)).status).toBe(403);
	expect((await h.userInfo(token)).status).toBe(401);
	expect(
		(await h.provision({ client_name: "Bearer" }, "", headers)).status,
	).toBe(401);
});

it("turns off built-in client and resource writes, which keep no audit trail", async () => {
	const h = await openProvider();
	for (const path of [
		"/oauth2/create-client",
		"/oauth2/update-client",
		"/oauth2/delete-client",
		"/oauth2/client/rotate-secret",
		"/oauth2/client/rotate-keys",
		"/admin/oauth2/create-client",
		"/admin/oauth2/update-client",
	])
		expect((await h.post(path, {}, h.ownerCookie)).status).toBe(404);
	const resource = await h.post(
		"/admin/oauth2/resources",
		{ identifier: "https://api.example.test", name: "API" },
		h.ownerCookie,
	);
	expect(resource.status).toBe(404);
});

it("ends every OAuth grant of a banned user and refuses their codes", async () => {
	const h = await openProvider();
	const member = await h.addUser("member");
	const { client, tokens } = await h.connect(member.cookie);
	const other = await h.connect();
	expect((await h.userInfo(tokens.access_token)).status).toBe(200);
	const flow = pkce();
	const pending = await h.redirectedUrl(
		await h.authorize(client, flow, redirectUri, member.cookie),
	);
	const ban = await h.post(
		"/admin/ban-user",
		{ userId: member.id },
		h.ownerCookie,
	);
	expect(ban.status).toBe(200);
	expect((await h.userInfo(tokens.access_token)).status).toBe(401);
	expect((await h.refresh(client, tokens.refresh_token)).status).toBe(400);
	expect(
		(
			await h.exchangeCode(
				client,
				pending.searchParams.get("code") ?? "missing",
				flow,
			)
		).status,
	).toBe(400);
	for (const table of ["oauthAccessToken", "oauthRefreshToken"]) {
		expect(
			h.sqlite
				.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE userId = ?`)
				.get(member.id),
		).toEqual({ n: 0 });
		// An exchange that was already past its checks cannot store a token after the ban.
		expect(() =>
			h.sqlite
				.prepare(
					`INSERT INTO ${table} (id, token, clientId, userId, scopes) VALUES ('late', 'late', ?, ?, '[]')`,
				)
				.run(client.client_id, member.id),
		).toThrow("OAuth access was revoked");
	}
	expect((await h.userInfo(other.tokens.access_token)).status).toBe(200);

	// Even a session that outlived the ban gets no code.
	const banned = await h.addUser("late");
	h.sqlite.prepare('UPDATE "user" SET banned = 1 WHERE id = ?').run(banned.id);
	const refused = await h.redirectedUrl(
		await h.authorize(client, pkce(), redirectUri, banned.cookie),
	);
	expect(refused.searchParams.get("code")).toBeNull();
	expect(refused.searchParams.get("error")).toBe("server_error");
});

it("ends OAuth grants when an administrator sets a new password", async () => {
	const h = await openProvider();
	const member = await h.addUser("member");
	const { client, tokens } = await h.connect(member.cookie);
	expect(
		(
			await h.post(
				"/admin/set-user-password",
				{ userId: member.id, newPassword: "another-synthetic-passphrase-9" },
				h.ownerCookie,
			)
		).status,
	).toBe(200);
	expect((await h.userInfo(tokens.access_token)).status).toBe(401);
	expect((await h.refresh(client, tokens.refresh_token)).status).toBe(400);
});

it.each([
	[
		"changing your own password",
		"/change-password",
		{
			currentPassword: "synthetic-member-passphrase-7",
			newPassword: "another-synthetic-passphrase-9",
		},
	],
	["signing out other sessions", "/revoke-other-sessions", {}],
	["signing out everywhere", "/revoke-sessions", {}],
])("ends your OAuth grants after %s, and nobody else's", async (_, path, body) => {
	const h = await openProvider();
	const member = await h.addUser("member");
	const { client, tokens } = await h.connect(member.cookie);
	const other = await h.connect();
	if (path === "/change-password") {
		const refused = await h.post(
			path,
			{ ...body, currentPassword: "not-the-synthetic-password" },
			member.cookie,
		);
		expect(refused.status).toBe(400);
		expect((await h.userInfo(tokens.access_token)).status).toBe(200);
	}
	expect((await h.post(path, body, member.cookie)).status).toBe(200);
	expect((await h.userInfo(tokens.access_token)).status).toBe(401);
	expect((await h.refresh(client, tokens.refresh_token)).status).toBe(400);
	expect((await h.userInfo(other.tokens.access_token)).status).toBe(200);
});

it.each([
	["deleted", undefined],
	["demoted first and then deleted", "user"],
	["deleted while holding several roles", ["admin", "user"]],
])("keeps an app working when the owner who added it is %s", async (_, role) => {
	const h = await openProvider();
	const second = await h.addUser("second", "admin");
	const { client, tokens } = await h.connect();
	h.sqlite
		.prepare("UPDATE oauthClient SET userId = ? WHERE clientId = ?")
		.run(second.id, client.client_id);
	if (role) {
		const changed = await h.post(
			"/admin/set-role",
			{ userId: second.id, role },
			h.ownerCookie,
		);
		expect(changed.status).toBe(200);
	}
	const removed = await h.post(
		"/admin/remove-user",
		{ userId: second.id },
		h.ownerCookie,
	);
	expect(removed.status).toBe(200);
	expect((await h.userInfo(tokens.access_token)).status).toBe(200);
	expect((await h.refresh(client, tokens.refresh_token)).status).toBe(200);
	const listed = await (await h.manage("GET")).json();
	expect(listed.clients).toEqual([
		expect.objectContaining({
			client_id: client.client_id,
			owner_user_id: null,
		}),
	]);
	expect((await h.manage("DELETE", client.client_id)).status).toBe(200);
});

it("gives guests and impersonated sessions no code on any consent route", async () => {
	vi.stubEnv("ANCHARR_ANONYMOUS_AUTH", "true");
	vi.stubEnv("ANCHARR_ADMIN_IMPERSONATION", "true");
	const h = await openProvider({ dynamic: true });
	const member = await h.addUser("member");
	const guest = await h.post("/sign-in/anonymous", {});
	expect(guest.status).toBe(200);
	const impersonated = await h.post(
		"/admin/impersonate-user",
		{ userId: member.id },
		h.ownerCookie,
	);
	expect(impersonated.status).toBe(200);
	const trusted = (await h.connect()).client;
	const asking = (await (
		await h.register(
			{
				client_name: "Asks first",
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code"],
				response_types: ["code"],
			},
			h.ownerCookie,
		)
	).json()) as RegisteredClient;

	for (const cookie of [cookiesOf(guest), cookiesOf(impersonated)]) {
		const direct = await h.redirectedUrl(
			await h.authorize(trusted, pkce(), redirectUri, cookie),
		);
		expect(direct.searchParams.get("code")).toBeNull();
		expect(direct.searchParams.get("error")).toBe("server_error");

		const url = await h.redirectedUrl(
			await h.authorize(asking, pkce(), redirectUri, cookie, {
				scope: "openid",
			}),
		);
		expect(url.pathname).toBe("/oauth/consent");
		expect((await h.consentPage(url, cookie)).status).toBe(403);
		expect((await h.consent(url, "true", undefined, cookie)).status).toBe(403);
		const oauth_query = url.searchParams.toString();
		for (const path of ["/oauth2/consent", "/oauth2/continue"])
			expect(
				(await h.post(path, { accept: true, oauth_query }, cookie)).status,
			).toBe(403);
	}
	expect(h.sqlite.prepare("SELECT 1 FROM oauthConsent").get()).toBeUndefined();

	const own = await h.redirectedUrl(
		await h.authorize(asking, pkce(), redirectUri, member.cookie, {
			scope: "openid",
		}),
	);
	const allowed = await h.consent(own, "true", undefined, member.cookie);
	expect(allowed.headers.get("location")).toContain("code=");
});

it("explicitly refuses OAuth client writes from impersonated admin sessions", async () => {
	const h = await openProvider();
	const created = await h.provision({
		client_name: "Before impersonation",
		redirect_uris: [redirectUri],
		grant_types: ["authorization_code"],
	});
	expect(created.status).toBe(201);
	const client = (await created.json()) as RegisteredClient;
	const real = await h.mod.auth.api.getSession({
		headers: new Headers({ Cookie: h.ownerCookie }),
	});
	if (!real) throw new Error("Missing synthetic owner session");
	vi.spyOn(h.mod.auth.api, "getSession").mockResolvedValue({
		...real,
		session: { ...real.session, impersonatedBy: real.user.id },
	});

	expect(
		(
			await h.provision({
				client_name: "Impersonated create",
				redirect_uris: [redirectUri],
				grant_types: ["authorization_code"],
			})
		).status,
	).toBe(403);
	expect((await h.manage("PATCH", client.client_id)).status).toBe(403);
	expect((await h.manage("DELETE", client.client_id)).status).toBe(403);
});

it("lets any owner list, revoke and delete every client, with an audit entry", async () => {
	const h = await openProvider({ dynamic: true, publicRegistration: true });
	const second = await h.addUser("second", "admin");
	const member = await h.addUser("member");
	const { client, tokens } = await h.connect(member.cookie);
	const selfRegistered = (await (
		await h.register({
			client_name: "Stranger",
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code"],
			response_types: ["code"],
		})
	).json()) as RegisteredClient;

	expect((await h.manage("GET", undefined, member.cookie)).status).toBe(403);
	expect((await h.manage("GET", undefined, "")).status).toBe(401);
	expect(
		(await h.manage("DELETE", client.client_id, member.cookie)).status,
	).toBe(403);
	const listed = await h.manage("GET", undefined, second.cookie);
	expect(listed.status).toBe(200);
	const text = await listed.text();
	expect(text).not.toMatch(/secret"/i);
	expect(JSON.parse(text).clients).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				client_id: selfRegistered.client_id,
				client_name: "Stranger",
				owner_user_id: null,
				redirect_uris: [redirectUri],
				requires_consent: true,
				disabled: false,
			}),
			expect.objectContaining({
				client_id: client.client_id,
				requires_consent: false,
			}),
		]),
	);

	expect(
		(await h.manage("PATCH", client.client_id, second.cookie)).status,
	).toBe(200);
	expect((await h.userInfo(tokens.access_token)).status).toBe(401);
	expect((await h.refresh(client, tokens.refresh_token)).status).not.toBe(200);
	const disabled = await h.redirectedUrl(await h.authorize(client, pkce()));
	expect(disabled.searchParams.get("error")).toBe("client_disabled");

	for (const { client_id } of [selfRegistered, client])
		expect((await h.manage("DELETE", client_id, second.cookie)).status).toBe(
			200,
		);
	expect((await h.manage("DELETE", client.client_id)).status).toBe(404);
	expect(
		h.sqlite.prepare("SELECT COUNT(*) AS n FROM oauthClient").get(),
	).toEqual({ n: 0 });
	expect(h.audited("oauth_client.revoke")).toEqual([
		{ target: client.client_id, userId: second.id },
	]);
	expect(h.audited("oauth_client.delete")).toEqual([
		{ target: selfRegistered.client_id, userId: second.id },
		{ target: client.client_id, userId: second.id },
	]);
});

it("accepts cross-site form posts only where OpenID Connect needs them", async () => {
	const h = await openProvider();
	const { client, tokens } = await h.connect();
	const form = new URLSearchParams({
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: redirectUri,
		scope: "openid",
		code_challenge: pkce().challenge,
		code_challenge_method: "S256",
	});
	for (const site of ["cross-site", "same-site"]) {
		const headers = {
			Origin: "https://client.example.test",
			"Sec-Fetch-Site": site,
			"Sec-Fetch-Mode": "navigate",
			Accept: "text/html",
		};
		// A sibling host's post carries the session cookie; a cross-site one does not.
		const cookie = site === "same-site" ? h.ownerCookie : undefined;
		const authorized = await h.authRequest("/oauth2/authorize", {
			method: "POST",
			form,
			cookie,
			headers,
		});
		expect(authorized.status).toBe(302);
		expect(authorized.headers.get("location")).toMatch(
			cookie
				? /^https:\/\/client\.example\.test\/oauth\/callback\?code=/
				: /^\/\?/,
		);
		// No hint: the person confirms on Ancharr's own page, and only from there.
		const asked = await h.authRequest("/oauth2/end-session", {
			method: "POST",
			form: new URLSearchParams({ client_id: client.client_id }),
			cookie,
			headers,
		});
		expect(asked.status).toBe(200);
		expect(await asked.text()).toContain("<form");
		expect(serverEventHeaders.get("content-security-policy")).toBe(
			asked.headers.get("content-security-policy"),
		);
		for (const path of ["/oauth2/end-session/confirm", "/oauth2/token"])
			expect(
				(
					await h.authRequest(path, {
						method: "POST",
						form: new URLSearchParams({ client_id: client.client_id }),
						cookie,
						headers,
					})
				).status,
			).toBe(403);
		const strippedOrigin = await h.authRequest("/oauth2/end-session/confirm", {
			method: "POST",
			form: new URLSearchParams({ client_id: client.client_id }),
			cookie,
		});
		expect(strippedOrigin.status).toBe(403);
	}
	expect((await h.userInfo(tokens.access_token)).status).toBe(200);
	const unregistered = await h.authRequest("/oauth2/end-session", {
		method: "POST",
		form: new URLSearchParams({
			id_token_hint: tokens.id_token ?? "missing",
			post_logout_redirect_uri: "https://attacker.example.test/",
		}),
		headers: {
			Origin: "https://client.example.test",
			"Sec-Fetch-Site": "cross-site",
			"Sec-Fetch-Mode": "navigate",
		},
	});
	expect(unregistered.headers.get("location")).toBeNull();
	expect((await h.userInfo(tokens.access_token)).status).toBe(401);
});

it("issues no stateless access token that a ban could not end", async () => {
	const h = await openProvider();
	const { client } = await h.connect();
	const resource = `${h.mod.authOrigin}/api/auth/oauth2/userinfo`;
	expect(
		(await h.authorize(client, pkce(), redirectUri, undefined, { resource }))
			.status,
	).toBe(400);
	const token = await h.token(
		new URLSearchParams({
			grant_type: "refresh_token",
			client_id: client.client_id,
			refresh_token: "missing",
			resource,
		}),
	);
	expect(token.status).toBe(400);
	expect(await token.json()).toMatchObject({ error: "invalid_target" });
});

it("keeps the owner of an organization out of OAuth clients, which belong to the server", async () => {
	const h = await openProvider();
	const cam = await h.addUser("cam");
	const { controlSqlite } = await import("#/db");
	controlSqlite
		.prepare("UPDATE member SET role = 'owner' WHERE userId = ?")
		.run(cam.id);
	const { accountAccess } = await import("#/lib/organization.server");
	expect(accountAccess(cam.id)?.canManage).toBe(true);
	expect((await h.manage("GET", undefined, cam.cookie)).status).toBe(403);
	expect((await h.manage("DELETE", "any", cam.cookie)).status).toBe(403);
	expect((await h.provision({ client_name: "Mine" }, cam.cookie)).status).toBe(
		403,
	);
});

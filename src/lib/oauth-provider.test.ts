import {
	createHash,
	createHmac,
	generateKeyPairSync,
	randomBytes,
	sign as signData,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDpopAth, deriveDpopJkt } from "better-auth/oauth2";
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
type ClientAuthMethod =
	| "none"
	| "client_secret_basic"
	| "client_secret_post"
	| "private_key_jwt";
type RegisteredClient = {
	client_id: string;
	client_secret?: string;
	client_credentials_scopes?: string[];
	token_endpoint_auth_method?: ClientAuthMethod;
	key?: ReturnType<typeof generateKeyPairSync>;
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

function jwtClaims(token: string): Record<string, unknown> {
	return JSON.parse(
		Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
	) as Record<string, unknown>;
}

async function dpopProof(
	key: ReturnType<typeof generateKeyPairSync>,
	url: string,
	method: "GET" | "POST",
	accessToken?: string,
	overrides: {
		header?: Record<string, unknown>;
		payload?: Record<string, unknown>;
	} = {},
): Promise<string> {
	const header = Buffer.from(
		JSON.stringify({
			alg: "EdDSA",
			typ: "dpop+jwt",
			jwk: key.publicKey.export({ format: "jwk" }),
			...overrides.header,
		}),
	).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			htm: method,
			htu: url,
			jti: randomBytes(16).toString("base64url"),
			iat: Math.floor(Date.now() / 1000),
			...(accessToken ? { ath: await deriveDpopAth(accessToken) } : {}),
			...overrides.payload,
		}),
	).toString("base64url");
	const input = `${header}.${payload}`;
	return `${input}.${signData(null, Buffer.from(input), key.privateKey).toString("base64url")}`;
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
let setupIpOptions: unknown;

async function openProvider({
	dynamic = false,
	publicRegistration = false,
	jwt = false,
	enabled = true,
	origin = "http://127.0.0.1:3077",
} = {}) {
	vi.resetModules();
	// The routes read the socket peer from the server's request context, which tests do not have.
	vi.doMock("@tanstack/react-start/server", () => ({
		getRequestIP: (options?: unknown) => {
			setupIpOptions = options;
			return "127.0.0.1";
		},
		getResponseHeader: () => undefined,
		setResponseHeader: (name: string, value: string) =>
			serverEventHeaders.set(name, value),
	}));
	const dir = mkdtempSync(join(tmpdir(), "ancharr-oauth-provider-"));
	const remoteOrigin = new URL(origin).protocol === "https:";
	const enrollmentProof = remoteOrigin ? randomBytes(32).toString("hex") : null;
	if (enrollmentProof)
		writeFileSync(
			join(dir, ".lan-setup.sha256"),
			createHash("sha256").update(enrollmentProof).digest("hex"),
			{ mode: 0o600 },
		);
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", origin);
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
	const { Route: SetupRoute } = await import("#/routes/api.setup");
	const { Route: AuthServerRoute } = await import(
		"#/routes/[.]well-known.oauth-authorization-server.api.auth"
	);
	const { Route: ConsentRoute } = await import("#/routes/oauth.consent");
	const { Route: ResourceRoute } = await import("#/routes/api.oauth.resource");
	const { Route: ResourceMetadataRoute } = await import(
		"#/routes/[.]well-known.oauth-protected-resource.api.oauth.resource"
	);
	const { Route: AccountConsentsRoute } = await import(
		"#/routes/api.account.oauth-consents"
	);

	const setup = await callRoute(
		SetupRoute,
		"POST",
		new Request(`${mod.authOrigin}/api/setup`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: mod.authOrigin,
				Host: new URL(mod.authOrigin).host,
				"Sec-Fetch-Site": "same-origin",
				...(enrollmentProof && {
					"X-Forwarded-Proto": "https",
					"X-Ancharr-Enrollment": enrollmentProof,
				}),
			},
			body: JSON.stringify({
				...owner,
			}),
		}),
	);
	expect(setupIpOptions).toEqual({ xForwardedFor: false });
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

	function accountConsents(
		method: "GET" | "DELETE",
		cookie = ownerCookie,
		body?: unknown,
	): Promise<Response> {
		return callRoute(
			AccountConsentsRoute,
			method,
			new Request(`${mod.authOrigin}/api/account/oauth-consents`, {
				method,
				headers: {
					"Content-Type": "application/json",
					Origin: mod.authOrigin,
					"Sec-Fetch-Site": "same-origin",
					Cookie: cookie,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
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
		scopes?: string[],
	): Promise<Response> {
		const form = new URLSearchParams({
			oauth_query: oauthQuery ?? url.searchParams.toString(),
			accept,
		});
		if (scopes) {
			form.set("scope_form", "1");
			for (const scope of scopes) form.append("scope", scope);
		}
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
				body: form,
			}),
		);
	}

	function clientAuthentication(
		client: RegisteredClient,
		form: URLSearchParams,
		endpoint: "token" | "introspect" | "revoke",
		basicScheme = "Basic",
	): Record<string, string> {
		const method =
			client.token_endpoint_auth_method ??
			(client.client_secret ? "client_secret_basic" : "none");
		const headers: Record<string, string> = {};
		if (method !== "private_key_jwt") form.set("client_id", client.client_id);
		if (method === "client_secret_basic") {
			headers.Authorization = `${basicScheme} ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`;
		} else if (method === "client_secret_post") {
			form.set("client_secret", client.client_secret ?? "missing");
		} else if (method === "private_key_jwt") {
			if (!client.key) throw new Error("Missing synthetic client key");
			form.set(
				"client_assertion",
				assertion(
					client.client_id,
					`${mod.authOrigin}/api/auth/oauth2/${endpoint}`,
					client.key,
				),
			);
			form.set(
				"client_assertion_type",
				"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
			);
		}
		return headers;
	}

	async function exchangeCode(
		client: RegisteredClient,
		code: string,
		flow: ReturnType<typeof pkce>,
		redirect = redirectUri,
		extra: Record<string, string> = {},
		proof?: string,
		basicScheme?: string,
	): Promise<Response> {
		const form = new URLSearchParams({
			grant_type: "authorization_code",
			code,
			code_verifier: flow.verifier,
			redirect_uri: redirect,
			...extra,
		});
		const headers = clientAuthentication(client, form, "token", basicScheme);
		if (proof) headers.DPoP = proof;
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
	async function connect(
		cookie = ownerCookie,
		scope = "openid profile email offline_access",
	) {
		const created = await provision({
			client_name: "Connected client",
			redirect_uris: [redirectUri],
			post_logout_redirect_uris: [postLogoutRedirectUri],
			grant_types: ["authorization_code", "refresh_token"],
			scope,
			skip_consent: true,
		});
		expect(created.status).toBe(201);
		const client = (await created.json()) as RegisteredClient;
		const flow = pkce();
		const callback = await redirectedUrl(
			await authorize(client, flow, redirectUri, cookie, { scope }),
		);
		const exchanged = await exchangeCode(
			client,
			callback.searchParams.get("code") ?? "missing",
			flow,
		);
		expect(exchanged.status).toBe(200);
		return { client, tokens: (await exchanged.json()) as TokenSet };
	}

	/** A resource-linked client through consent and the complete authorization-code flow. */
	async function connectResource(
		cookie = ownerCookie,
		scope = "openid profile offline_access ancharr:read",
		authMethod: ClientAuthMethod = "client_secret_basic",
	) {
		const resource = `${mod.authOrigin}/api/oauth/resource`;
		const key =
			authMethod === "private_key_jwt"
				? generateKeyPairSync("ed25519")
				: undefined;
		const publicJwk = key?.publicKey.export({ format: "jwk" });
		const created = await provision({
			client_name: "Read-only resource client",
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code", "refresh_token"],
			resources: [resource],
			scope,
			dpop_bound_access_tokens: false,
			token_endpoint_auth_method: authMethod,
			...(publicJwk
				? {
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
					}
				: {}),
		});
		if (created.status !== 201)
			throw new Error(
				`Resource client provisioning failed: ${await created.text()}`,
			);
		const client = {
			...((await created.json()) as RegisteredClient),
			token_endpoint_auth_method: authMethod,
			key,
		};
		const flow = pkce();
		const asked = await redirectedUrl(
			await authorize(client, flow, redirectUri, cookie, {
				resource,
				scope,
			}),
		);
		expect(asked.pathname).toBe("/oauth/consent");
		const consentHtml = await (await consentPage(asked, cookie)).text();
		const allowed = await consent(asked, "true", undefined, cookie);
		expect(allowed.status).toBe(303);
		const callback = new URL(allowed.headers.get("location") ?? "missing");
		const code = callback.searchParams.get("code") ?? "missing";
		const exchanged = await exchangeCode(client, code, flow, redirectUri, {
			resource,
		});
		expect(exchanged.status).toBe(200);
		return {
			client,
			tokens: (await exchanged.json()) as TokenSet,
			resource,
			consentHtml,
			code,
			flow,
		};
	}

	async function connectDpop(cookie = ownerCookie) {
		const resource = `${mod.authOrigin}/api/oauth/resource`;
		const key = generateKeyPairSync("ed25519");
		const publicJwk = key.publicKey.export({ format: "jwk" });
		const jkt = await deriveDpopJkt(publicJwk);
		const created = await provision({
			client_name: "DPoP resource client",
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code", "refresh_token"],
			resources: [resource],
			scope: "openid offline_access ancharr:read",
			dpop_bound_access_tokens: true,
		});
		expect(created.status).toBe(201);
		const client = (await created.json()) as RegisteredClient;
		const flow = pkce();
		const asked = await redirectedUrl(
			await authorize(client, flow, redirectUri, cookie, {
				resource,
				scope: "openid offline_access ancharr:read",
				dpop_jkt: jkt,
			}),
		);
		const allowed = await consent(asked, "true", undefined, cookie);
		const callback = new URL(allowed.headers.get("location") ?? "missing");
		const proof = await dpopProof(
			key,
			`${mod.authOrigin}/api/auth/oauth2/token`,
			"POST",
		);
		const exchanged = await exchangeCode(
			client,
			callback.searchParams.get("code") ?? "missing",
			flow,
			redirectUri,
			{ resource },
			proof,
		);
		expect(exchanged.status).toBe(200);
		return {
			client,
			key,
			jkt,
			resource,
			tokens: (await exchanged.json()) as TokenSet,
		};
	}

	function resourceGet(
		accessToken: string,
		scheme: "Bearer" | "DPoP" = "Bearer",
		headers: HeadersInit = {},
		requestUrl = `${mod.authOrigin}/api/oauth/resource`,
	) {
		return callRoute(
			ResourceRoute,
			"GET",
			new Request(requestUrl, {
				headers: { Authorization: `${scheme} ${accessToken}`, ...headers },
			}),
		);
	}

	function introspect(client: RegisteredClient, value: string) {
		const form = new URLSearchParams({ token: value });
		return authRequest("/oauth2/introspect", {
			method: "POST",
			form,
			headers: clientAuthentication(client, form, "introspect"),
		});
	}

	function revoke(
		client: RegisteredClient,
		value: string,
		tokenTypeHint?: "access_token" | "refresh_token",
	) {
		const form = new URLSearchParams({
			token: value,
			...(tokenTypeHint ? { token_type_hint: tokenTypeHint } : {}),
		});
		return authRequest("/oauth2/revoke", {
			method: "POST",
			form,
			headers: clientAuthentication(client, form, "revoke"),
		});
	}

	function refresh(
		client: RegisteredClient,
		value = "missing",
		resource?: string,
		proof?: string,
		scope?: string,
	) {
		const form = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: value,
			...(resource ? { resource } : {}),
			...(scope ? { scope } : {}),
		});
		return authRequest("/oauth2/token", {
			method: "POST",
			form,
			headers: {
				...clientAuthentication(client, form, "token"),
				...(proof ? { DPoP: proof } : {}),
			},
		});
	}

	function refreshBasic(
		client: RegisteredClient,
		value: string,
		resource?: string,
	) {
		return authRequest("/oauth2/token", {
			method: "POST",
			form: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: value,
				...(resource ? { resource } : {}),
			}),
			headers: {
				Authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`,
			},
		});
	}

	function userInfo(accessToken: string) {
		return authRequest("/oauth2/userinfo", {
			headers: { Authorization: `Bearer ${accessToken}` },
		});
	}

	async function tokenStatus(client: RegisteredClient, accessToken: string) {
		const form = await authRequest("/oauth2/userinfo", {
			method: "POST",
			form: new URLSearchParams({ access_token: accessToken }),
		});
		const introspection = (await (
			await introspect(client, accessToken)
		).json()) as { active: boolean };
		return {
			resource: (await resourceGet(accessToken)).status,
			header: (await userInfo(accessToken)).status,
			form: form.status,
			active: introspection.active,
		};
	}

	async function reauthorize(
		client: RegisteredClient,
		resource: string,
		cookie: string,
		scope: string,
	): Promise<Response> {
		const flow = pkce();
		let url = await redirectedUrl(
			await authorize(client, flow, redirectUri, cookie, { resource, scope }),
		);
		if (url.pathname === "/oauth/consent") {
			const allowed = await consent(url, "true", undefined, cookie);
			url = new URL(allowed.headers.get("location") ?? "missing");
		}
		return exchangeCode(
			client,
			url.searchParams.get("code") ?? "missing",
			flow,
			redirectUri,
			{ resource },
		);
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
		ResourceRoute,
		ResourceMetadataRoute,
		post,
		addUser,
		manage,
		accountConsents,
		consentPage,
		connect,
		connectResource,
		connectDpop,
		resourceGet,
		introspect,
		revoke,
		refresh,
		refreshBasic,
		userInfo,
		tokenStatus,
		reauthorize,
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
		"/api/oauth/resource",
		"/api/account/oauth-consents",
		"/.well-known/oauth-protected-resource/api/oauth/resource",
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
	expect((await h.accountConsents("GET")).status).toBe(404);
	expect((await h.resourceGet("disabled")).status).toBe(404);
	expect(
		(
			await callRoute(
				h.ResourceMetadataRoute,
				"GET",
				new Request(
					`${h.mod.authOrigin}/.well-known/oauth-protected-resource/api/oauth/resource`,
				),
			)
		).status,
	).toBe(404);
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
		skip_consent: true,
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
			scopes_supported: [
				"openid",
				"profile",
				"email",
				"offline_access",
				"ancharr:read",
				"ancharr:mcp:read",
				"ancharr:mcp:propose",
			],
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

it("narrows optional consent scopes without accepting unrequested capabilities", async () => {
	const h = await openProvider();
	const client = (await (
		await h.provision({
			client_name: "Narrowed consent",
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code"],
			scope: "openid profile",
		})
	).json()) as RegisteredClient;
	const flow = pkce();
	const asked = await h.redirectedUrl(
		await h.authorize(client, flow, redirectUri, undefined, {
			scope: "openid profile",
		}),
	);
	const allowed = await h.consent(asked, "true", undefined, h.ownerCookie, [
		"openid",
	]);
	const callback = new URL(allowed.headers.get("location") ?? "missing");
	const exchanged = await h.exchangeCode(
		client,
		callback.searchParams.get("code") ?? "missing",
		flow,
	);
	expect(exchanged.status).toBe(200);
	expect(((await exchanged.json()) as TokenSet).scope).toBe("openid");
	expect(
		(
			await h.consent(asked, "true", undefined, h.ownerCookie, [
				"openid",
				"ancharr:approve",
			])
		).status,
	).toBe(400);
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
		[{ skip_consent: true }, "/oauth/callback"],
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
		for (const path of ["/oauth2/get-consent", "/oauth2/get-consents"])
			expect(
				(
					await h.authRequest(`${path}?id=any`, {
						cookie,
					})
				).status,
			).toBe(403);
		for (const path of ["/oauth2/update-consent", "/oauth2/delete-consent"])
			expect((await h.post(path, { id: "any" }, cookie)).status).toBe(403);
		expect((await h.accountConsents("GET", cookie)).status).toBe(403);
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

it("lists connected apps without token material and revokes them through the audited account API", async () => {
	const h = await openProvider();
	const member = await h.addUser("member");
	const connected = await h.connectResource(member.cookie);
	const other = await h.connectResource();
	const listed = await h.accountConsents("GET", member.cookie);
	expect(listed.status).toBe(200);
	const text = await listed.text();
	expect(text).not.toMatch(
		/"(?:access_token|refresh_token|client_secret)":|token hash/i,
	);
	const body = JSON.parse(text) as {
		consents: {
			consent_id: string;
			client_id: string;
			scopes: string[];
			resources: string[];
			offline_access: boolean;
			active_token_count: number;
		}[];
	};
	expect(body.consents).toEqual([
		expect.objectContaining({
			client_id: connected.client.client_id,
			scopes: ["openid", "profile", "offline_access", "ancharr:read"],
			resources: [connected.resource],
			offline_access: true,
			active_token_count: 1,
		}),
	]);
	const oidcMember = await h.addUser("oidc");
	const oidcFlow = pkce();
	const oidcAsked = await h.redirectedUrl(
		await h.authorize(
			connected.client,
			oidcFlow,
			redirectUri,
			oidcMember.cookie,
			{ scope: "openid profile" },
		),
	);
	const oidcAllowed = await h.consent(
		oidcAsked,
		"true",
		undefined,
		oidcMember.cookie,
	);
	const oidcCallback = new URL(
		oidcAllowed.headers.get("location") ?? "missing",
	);
	expect(
		(
			await h.exchangeCode(
				connected.client,
				oidcCallback.searchParams.get("code") ?? "missing",
				oidcFlow,
			)
		).status,
	).toBe(200);
	const oidcListing = await h.accountConsents("GET", oidcMember.cookie);
	const oidcBody = (await oidcListing.json()) as typeof body;
	expect(oidcBody.consents[0].resources).toEqual([]);
	expect(oidcBody.consents[0].active_token_count).toBe(1);
	const shortMember = await h.addUser("short-resource");
	const shortConnected = await h.connectResource(
		shortMember.cookie,
		"openid profile ancharr:read",
	);
	const shortListing = await h.accountConsents("GET", shortMember.cookie);
	const shortBody = (await shortListing.json()) as {
		consents: {
			client_id: string;
			offline_access: boolean;
			active_token_count: number;
			active_expires_at: string | null;
		}[];
	};
	expect(shortBody.consents).toEqual([
		expect.objectContaining({
			client_id: shortConnected.client.client_id,
			offline_access: false,
			active_token_count: 1,
			active_expires_at: expect.any(String),
		}),
	]);
	expect(
		h.sqlite
			.prepare("SELECT resourceId FROM oauthClientResource WHERE clientId = ?")
			.all(connected.client.client_id),
	).toEqual([{ resourceId: connected.resource }]);
	expect(
		(
			await h.accountConsents("DELETE", h.ownerCookie, {
				consent_id: body.consents[0].consent_id,
			})
		).status,
	).toBe(404);
	const revoked = await h.accountConsents("DELETE", member.cookie, {
		client_id: connected.client.client_id,
		consent_id: body.consents[0].consent_id,
	});
	expect(revoked.status).toBe(200);
	expect((await h.resourceGet(connected.tokens.access_token)).status).toBe(401);
	expect(
		(await h.refresh(connected.client, connected.tokens.refresh_token)).status,
	).toBe(400);
	expect((await h.resourceGet(other.tokens.access_token)).status).toBe(200);
	expect(h.audited("oauth_consent.revoke")).toEqual([
		{ target: connected.client.client_id, userId: member.id },
	]);
	const machine = await h.accountConsents("GET", member.cookie);
	expect(machine.status).toBe(200);
	expect(await machine.json()).toEqual({ consents: [] });
});

it("revokes session-bound grants and codes when expired sessions are pruned", async () => {
	const h = await openProvider();
	const member = await h.addUser("member");
	const opaque = await h.connect(member.cookie, "openid profile");
	const resource = await h.connectResource(member.cookie);
	const flow = pkce();
	const pending = await h.redirectedUrl(
		await h.authorize(opaque.client, flow, redirectUri, member.cookie, {
			scope: "openid profile",
		}),
	);
	expect(pending.searchParams.get("code")).toBeTruthy();
	h.sqlite
		.prepare(
			"INSERT INTO oauthClientAssertion (id, expiresAt) VALUES ('expired-assertion', ?), ('live-assertion', ?)",
		)
		.run(Date.now() - 1000, Date.now() + 60_000);
	h.sqlite
		.prepare(
			"INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES ('expired-proof', 'dpop-proof:expired', 'expired', ?, ?, 0), ('live-proof', 'dpop-proof:live', 'live', ?, ?, 0), ('other-verification', 'other', 'keep', ?, ?, 0)",
		)
		.run(
			Date.now() - 1000,
			Date.now(),
			Date.now() + 60_000,
			Date.now(),
			Date.now() - 1000,
			Date.now(),
		);
	h.sqlite
		.prepare("UPDATE session SET expiresAt = ? WHERE userId = ?")
		.run(Date.now() - 1000, member.id);
	const { pruneExpiredSessions } = await import("#/lib/auth-lifecycle.server");
	expect(pruneExpiredSessions(h.sqlite)).toBeGreaterThan(0);
	expect(
		h.sqlite.prepare("SELECT id FROM oauthClientAssertion ORDER BY id").all(),
	).toEqual([{ id: "live-assertion" }]);
	expect(
		h.sqlite
			.prepare(
				"SELECT identifier FROM verification WHERE id IN ('expired-proof', 'live-proof', 'other-verification') ORDER BY identifier",
			)
			.all(),
	).toEqual([{ identifier: "dpop-proof:live" }, { identifier: "other" }]);
	expect(
		h.sqlite
			.prepare("SELECT COUNT(*) AS n FROM oauthAccessToken WHERE userId = ?")
			.get(member.id),
	).toEqual({ n: 0 });
	expect(
		h.sqlite
			.prepare("SELECT COUNT(*) AS n FROM oauthRefreshToken WHERE clientId = ?")
			.get(opaque.client.client_id),
	).toEqual({ n: 0 });
	expect((await h.userInfo(opaque.tokens.access_token)).status).toBe(401);
	expect((await h.resourceGet(resource.tokens.access_token)).status).toBe(401);
	expect(
		await (
			await h.introspect(resource.client, resource.tokens.access_token)
		).json(),
	).toEqual({ active: false });
	expect(
		(
			await h.exchangeCode(
				opaque.client,
				pending.searchParams.get("code") ?? "missing",
				flow,
			)
		).status,
	).toBe(400);
	expect(
		(await h.refresh(opaque.client, opaque.tokens.refresh_token)).status,
	).toBe(400);
	const offline = await h.refresh(
		resource.client,
		resource.tokens.refresh_token,
	);
	expect(offline.status).toBe(200);
	const offlineTokens = (await offline.json()) as TokenSet;
	expect(jwtClaims(offlineTokens.access_token).sid).toBeUndefined();
	expect((await h.resourceGet(offlineTokens.access_token)).status).toBe(200);
});

it("cascades consent deletion to opaque and stateless tokens, refresh grants and codes", async () => {
	const h = await openProvider();
	const member = await h.addUser("member");
	const connected = await h.connectResource(member.cookie);
	const other = await h.connectResource();
	const flow = pkce();
	const opaqueCallback = await h.redirectedUrl(
		await h.authorize(connected.client, flow, redirectUri, member.cookie, {
			scope: "openid profile offline_access ancharr:read",
		}),
	);
	const opaqueExchange = await h.exchangeCode(
		connected.client,
		opaqueCallback.searchParams.get("code") ?? "missing",
		flow,
	);
	expect(opaqueExchange.status).toBe(200);
	const opaque = (await opaqueExchange.json()) as TokenSet;
	const pendingFlow = pkce();
	const pending = await h.redirectedUrl(
		await h.authorize(
			connected.client,
			pendingFlow,
			redirectUri,
			member.cookie,
			{
				scope: "openid profile offline_access ancharr:read",
			},
		),
	);
	const consent = h.sqlite
		.prepare("SELECT id FROM oauthConsent WHERE userId = ? AND clientId = ?")
		.get(member.id, connected.client.client_id) as { id: string };
	expect((await h.userInfo(opaque.access_token)).status).toBe(200);
	const resourceUser = await h.userInfo(connected.tokens.access_token);
	expect(resourceUser.status).toBe(200);
	expect(await resourceUser.json()).toMatchObject({ name: "member" });
	expect(
		(await h.post("/oauth2/delete-consent", { id: consent.id }, member.cookie))
			.status,
	).toBe(200);
	expect((await h.userInfo(opaque.access_token)).status).toBe(401);
	expect((await h.userInfo(connected.tokens.access_token)).status).toBe(401);
	expect((await h.resourceGet(connected.tokens.access_token)).status).toBe(401);
	expect(
		await (
			await h.introspect(connected.client, connected.tokens.access_token)
		).json(),
	).toEqual({ active: false });
	expect(
		(await h.refresh(connected.client, connected.tokens.refresh_token)).status,
	).toBe(400);
	expect((await h.refresh(connected.client, opaque.refresh_token)).status).toBe(
		400,
	);
	expect(
		(
			await h.exchangeCode(
				connected.client,
				pending.searchParams.get("code") ?? "missing",
				pendingFlow,
			)
		).status,
	).toBe(400);
	for (const table of ["oauthAccessToken", "oauthRefreshToken"]) {
		expect(
			h.sqlite
				.prepare(
					`SELECT COUNT(*) AS n FROM ${table} WHERE userId = ? AND clientId = ?`,
				)
				.get(member.id, connected.client.client_id),
		).toEqual({ n: 0 });
	}
	expect((await h.resourceGet(other.tokens.access_token)).status).toBe(200);
});

it("cascades consent narrowing and rejects consentless resource reads", async () => {
	const h = await openProvider();
	const connected = await h.connectResource();
	const consent = h.sqlite
		.prepare("SELECT id FROM oauthConsent WHERE clientId = ?")
		.get(connected.client.client_id) as { id: string };
	const narrowed = await h.post(
		"/oauth2/update-consent",
		{ id: consent.id, update: { scopes: ["openid"] } },
		h.ownerCookie,
	);
	expect(narrowed.status).toBe(200);
	expect((await h.resourceGet(connected.tokens.access_token)).status).toBe(401);
	expect(
		await (
			await h.introspect(connected.client, connected.tokens.access_token)
		).json(),
	).toEqual({ active: false });
	expect(
		(await h.refresh(connected.client, connected.tokens.refresh_token)).status,
	).toBe(400);
	h.sqlite.prepare("DELETE FROM oauthConsent WHERE id = ?").run(consent.id);
	expect((await h.resourceGet(connected.tokens.access_token)).status).toBe(401);
});

it("immediately revokes stateless JWTs after session end, bulk security events and client disable", async () => {
	const h = await openProvider();
	const member = await h.addUser("member");
	const connected = await h.connectResource(member.cookie);
	const pendingFlow = pkce();
	const pending = await h.redirectedUrl(
		await h.authorize(
			connected.client,
			pendingFlow,
			redirectUri,
			member.cookie,
			{
				resource: connected.resource,
				scope: "openid profile offline_access ancharr:read",
			},
		),
	);
	expect(typeof jwtClaims(connected.tokens.access_token).sid).toBe("string");
	expect((await h.post("/sign-out", {}, member.cookie)).status).toBe(200);
	expect((await h.resourceGet(connected.tokens.access_token)).status).toBe(401);
	const offline = await h.refresh(
		connected.client,
		connected.tokens.refresh_token,
	);
	expect(offline.status).toBe(200);
	const offlineTokens = (await offline.json()) as TokenSet;
	expect(jwtClaims(offlineTokens.access_token).sid).toBeUndefined();
	expect((await h.resourceGet(offlineTokens.access_token)).status).toBe(200);
	const activeUser = await h.userInfo(offlineTokens.access_token);
	expect(activeUser.status).toBe(200);
	expect(await activeUser.json()).toMatchObject({ name: "member" });
	expect(
		(
			await h.exchangeCode(
				connected.client,
				pending.searchParams.get("code") ?? "missing",
				pendingFlow,
				redirectUri,
				{ resource: connected.resource },
			)
		).status,
	).toBe(400);
	expect((await h.resourceGet(offlineTokens.access_token)).status).toBe(200);
	expect(
		(
			await h.post(
				"/admin/revoke-user-sessions",
				{ userId: member.id },
				h.ownerCookie,
			)
		).status,
	).toBe(200);
	expect((await h.resourceGet(offlineTokens.access_token)).status).toBe(401);
	expect((await h.userInfo(offlineTokens.access_token)).status).toBe(401);
	expect(
		await (
			await h.introspect(connected.client, offlineTokens.access_token)
		).json(),
	).toEqual({ active: false });
	expect(
		(await h.refresh(connected.client, offlineTokens.refresh_token)).status,
	).toBe(400);

	const banned = await h.addUser("banned");
	const bannedConnection = await h.connectResource(banned.cookie);
	expect((await h.post("/sign-out", {}, banned.cookie)).status).toBe(200);
	const bannedOffline = await h.refresh(
		bannedConnection.client,
		bannedConnection.tokens.refresh_token,
	);
	const bannedTokens = (await bannedOffline.json()) as TokenSet;
	expect(jwtClaims(bannedTokens.access_token).sid).toBeUndefined();
	expect((await h.resourceGet(bannedTokens.access_token)).status).toBe(200);
	const bannedUser = await h.userInfo(bannedTokens.access_token);
	expect(bannedUser.status).toBe(200);
	expect(await bannedUser.json()).toMatchObject({ name: "banned" });
	expect(
		(await h.post("/admin/ban-user", { userId: banned.id }, h.ownerCookie))
			.status,
	).toBe(200);
	expect((await h.resourceGet(bannedTokens.access_token)).status).toBe(401);
	expect((await h.userInfo(bannedTokens.access_token)).status).toBe(401);
	expect(
		await (
			await h.introspect(bannedConnection.client, bannedTokens.access_token)
		).json(),
	).toEqual({ active: false });

	const disabled = await h.connectResource();
	const introspector = await h.connectResource();
	expect((await h.manage("PATCH", disabled.client.client_id)).status).toBe(200);
	expect((await h.resourceGet(disabled.tokens.access_token)).status).toBe(401);
	expect(
		await (
			await h.introspect(introspector.client, disabled.tokens.access_token)
		).json(),
	).toEqual({ active: false });
});

it("enforces DPoP at token and resource endpoints with persistent replay rejection", async () => {
	const h = await openProvider();
	const connected = await h.connectDpop();
	const { client, key, jkt, resource, tokens } = connected;
	expect(jwtClaims(tokens.access_token)).toMatchObject({ cnf: { jkt } });
	expect(
		await (await h.introspect(client, tokens.access_token)).json(),
	).toMatchObject({ active: true, token_type: "DPoP", cnf: { jkt } });
	const resourceUrl = `${h.mod.authOrigin}/api/oauth/resource`;
	const proof = await dpopProof(key, resourceUrl, "GET", tokens.access_token);
	expect(
		(await h.resourceGet(tokens.access_token, "DPoP", { DPoP: proof })).status,
	).toBe(200);
	expect(
		(await h.resourceGet(tokens.access_token, "DPoP", { DPoP: proof })).status,
	).toBe(401);
	expect(
		h.sqlite
			.prepare(
				"SELECT COUNT(*) AS n FROM verification WHERE identifier LIKE 'dpop-proof:%'",
			)
			.get(),
	).toEqual({ n: 2 });
	expect((await h.resourceGet(tokens.access_token)).status).toBe(401);
	expect((await h.resourceGet(tokens.access_token, "DPoP")).status).toBe(401);

	const userinfoUrl = `${h.mod.authOrigin}/api/auth/oauth2/userinfo`;
	const userinfoProof = await dpopProof(
		key,
		userinfoUrl,
		"GET",
		tokens.access_token,
	);
	expect(
		(
			await h.authRequest("/oauth2/userinfo", {
				headers: {
					Authorization: `DPoP ${tokens.access_token}`,
					DPoP: userinfoProof,
				},
			})
		).status,
	).toBe(200);

	const wrongKey = generateKeyPairSync("ed25519");
	const privateJwk = key.privateKey.export({ format: "jwk" });
	const publicJwk = key.publicKey.export({ format: "jwk" });
	const invalidProofs = [
		await dpopProof(wrongKey, resourceUrl, "GET", tokens.access_token),
		await dpopProof(key, resourceUrl, "GET", tokens.access_token, {
			payload: { htm: "POST" },
		}),
		await dpopProof(key, resourceUrl, "GET", tokens.access_token, {
			payload: { htu: `${h.mod.authOrigin}/api/oauth/other` },
		}),
		await dpopProof(key, resourceUrl, "GET", tokens.access_token, {
			payload: { ath: "wrong" },
		}),
		await dpopProof(key, resourceUrl, "GET", tokens.access_token, {
			payload: { iat: Math.floor(Date.now() / 1000) - 120 },
		}),
		await dpopProof(key, resourceUrl, "GET", tokens.access_token, {
			payload: { iat: Math.floor(Date.now() / 1000) + 60 },
		}),
		await dpopProof(key, resourceUrl, "GET", tokens.access_token, {
			header: { alg: "none" },
		}),
		await dpopProof(key, resourceUrl, "GET", tokens.access_token, {
			header: { alg: "HS256" },
		}),
		await dpopProof(key, resourceUrl, "GET", tokens.access_token, {
			header: { jwk: { ...publicJwk, d: privateJwk.d } },
		}),
	];
	for (const invalid of invalidProofs) {
		const refused = await h.resourceGet(tokens.access_token, "DPoP", {
			DPoP: invalid,
		});
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate")).toContain("DPoP");
	}
	expect(resource).toBe(`${h.mod.authOrigin}/api/oauth/resource`);
});

it("verifies DPoP against the configured public URL behind a TLS proxy", async () => {
	const h = await openProvider({ origin: "https://ancharr.example.test" });
	const connected = await h.connectDpop();
	const proof = await dpopProof(
		connected.key,
		"https://ancharr.example.test/api/oauth/resource",
		"GET",
		connected.tokens.access_token,
	);
	const response = await h.resourceGet(
		connected.tokens.access_token,
		"DPoP",
		{
			DPoP: proof,
			"X-Forwarded-Proto": "https",
			"X-Forwarded-Host": "ancharr.example.test",
		},
		"http://127.0.0.1:8080/api/oauth/resource",
	);
	expect(response.status).toBe(200);
});

it("requires DPoP for configured clients and preserves legitimate grants on wrong-key refresh", async () => {
	const h = await openProvider();
	const connected = await h.connectDpop();
	const wrongKey = generateKeyPairSync("ed25519");
	const tokenUrl = `${h.mod.authOrigin}/api/auth/oauth2/token`;
	const wrongProof = await dpopProof(wrongKey, tokenUrl, "POST");
	const wrong = await h.refresh(
		connected.client,
		connected.tokens.refresh_token,
		connected.resource,
		wrongProof,
	);
	expect(wrong.status).toBe(400);
	expect(await wrong.json()).toMatchObject({ error: "invalid_dpop_proof" });
	const rotated = await h.refresh(
		connected.client,
		connected.tokens.refresh_token,
		connected.resource,
		await dpopProof(connected.key, tokenUrl, "POST"),
	);
	expect(rotated.status).toBe(200);
	const rotatedTokens = (await rotated.json()) as TokenSet;
	expect(
		(
			await h.resourceGet(rotatedTokens.access_token, "DPoP", {
				DPoP: await dpopProof(
					connected.key,
					`${h.mod.authOrigin}/api/oauth/resource`,
					"GET",
					rotatedTokens.access_token,
				),
			})
		).status,
	).toBe(200);
	const replay = await h.refresh(
		connected.client,
		connected.tokens.refresh_token,
		connected.resource,
		await dpopProof(connected.key, tokenUrl, "POST"),
	);
	expect(replay.status).toBe(400);
	expect(
		(
			await h.resourceGet(rotatedTokens.access_token, "DPoP", {
				DPoP: await dpopProof(
					connected.key,
					`${h.mod.authOrigin}/api/oauth/resource`,
					"GET",
					rotatedTokens.access_token,
				),
			})
		).status,
	).toBe(401);
	expect(
		(
			await h.refresh(
				connected.client,
				rotatedTokens.refresh_token,
				connected.resource,
				await dpopProof(connected.key, tokenUrl, "POST"),
			)
		).status,
	).toBe(400);

	const created = await h.provision({
		client_name: "Missing token proof",
		redirect_uris: [redirectUri],
		grant_types: ["authorization_code"],
		resources: [connected.resource],
		scope: "openid ancharr:read",
		dpop_bound_access_tokens: true,
	});
	const client = (await created.json()) as RegisteredClient;
	const flow = pkce();
	const asked = await h.redirectedUrl(
		await h.authorize(client, flow, redirectUri, undefined, {
			resource: connected.resource,
			scope: "openid ancharr:read",
		}),
	);
	const allowed = await h.consent(asked);
	const callback = new URL(allowed.headers.get("location") ?? "missing");
	const missing = await h.exchangeCode(
		client,
		callback.searchParams.get("code") ?? "missing",
		flow,
		redirectUri,
		{ resource: connected.resource },
	);
	expect(missing.status).toBe(400);
	expect(await missing.json()).toMatchObject({ error: "invalid_dpop_proof" });
});

it("enforces protected-resource audience, type and scope challenges", async () => {
	const h = await openProvider({ jwt: true });
	const insufficient = await h.connectResource(h.ownerCookie, "openid");
	const missingScope = await h.resourceGet(insufficient.tokens.access_token);
	expect(missingScope.status).toBe(403);
	expect(missingScope.headers.get("www-authenticate")).toContain(
		'error="insufficient_scope"',
	);
	expect(missingScope.headers.get("www-authenticate")).toContain(
		'scope="ancharr:read"',
	);
	expect(missingScope.headers.get("www-authenticate")).toContain(
		"resource_metadata=",
	);
	const missing = await callRoute(
		h.ResourceRoute,
		"GET",
		new Request(`${h.mod.authOrigin}/api/oauth/resource`),
	);
	expect(missing.status).toBe(401);
	expect(missing.headers.get("www-authenticate")).toContain("Bearer");
	expect(missing.headers.get("www-authenticate")).toContain(
		"resource_metadata=",
	);
	const opaque = await h.connect();
	expect((await h.resourceGet(opaque.tokens.access_token)).status).toBe(401);
	const sessionResponse = await h.authRequest("/token", {
		cookie: h.ownerCookie,
	});
	const sessionToken = (await sessionResponse.json()) as { token: string };
	expect((await h.resourceGet(sessionToken.token)).status).toBe(401);
	const resource = await h.connectResource();
	expect(jwtClaims(resource.tokens.id_token ?? "missing").aud).toBe(
		resource.client.client_id,
	);
	expect(
		(await h.resourceGet(resource.tokens.id_token ?? "missing")).status,
	).toBe(401);
});

it("issues read-only resource JWTs to linked machine clients without user capabilities", async () => {
	const h = await openProvider();
	const resource = `${h.mod.authOrigin}/api/oauth/resource`;
	const created = await h.provision({
		client_name: "Resource machine",
		grant_types: ["client_credentials"],
		client_credentials_scopes: ["ancharr:read"],
		resources: [resource],
	});
	expect(created.status).toBe(201);
	const client = (await created.json()) as RegisteredClient;
	const response = await h.authRequest("/oauth2/token", {
		method: "POST",
		form: new URLSearchParams({
			grant_type: "client_credentials",
			scope: "ancharr:read",
			resource,
		}),
		headers: {
			Authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`,
		},
	});
	expect(response.status).toBe(200);
	const tokens = (await response.json()) as TokenSet;
	expect(jwtClaims(tokens.access_token)).toMatchObject({
		sub: client.client_id,
		azp: client.client_id,
		aud: resource,
		scope: "ancharr:read",
	});
	expect((await h.resourceGet(tokens.access_token)).status).toBe(200);
	expect((await h.userInfo(tokens.access_token)).status).not.toBe(200);
	expect(
		(
			await h.provision({ client_name: "Forbidden" }, h.ownerCookie, {
				Authorization: `Bearer ${tokens.access_token}`,
			})
		).status,
	).toBe(401);
	for (const [path, route] of [
		["/api/actions", (await import("#/routes/api.actions")).Route],
		["/api/providers", (await import("#/routes/api.providers")).Route],
		["/api/agent-keys", (await import("#/routes/api.agent-keys")).Route],
	] as const) {
		const refused = await callRoute(
			route,
			"GET",
			new Request(`${h.mod.authOrigin}${path}`, {
				headers: { Authorization: `Bearer ${tokens.access_token}` },
			}),
		);
		expect(refused.status).toBe(401);
		expect(await refused.json()).toMatchObject({
			error: expect.stringMatching(/session required/i),
		});
	}
});

it("issues audience-bound read-only JWTs and serves protected-resource metadata", async () => {
	const h = await openProvider();
	const { client, tokens, resource, consentHtml } = await h.connectResource();
	expect(consentHtml).toContain("Ancharr Read-Only Status");
	expect(consentHtml).toContain(resource);
	expect(consentHtml).toContain(
		"Read that Ancharr is there and what this access allows",
	);
	expect(consentHtml).toContain("never approve changes, run owner actions");
	expect(consentHtml).toContain('aria-labelledby="resources-heading"');
	expect(consentHtml).toContain('type="checkbox"');
	expect(consentHtml).toContain("min-height: 48px");
	const claims = jwtClaims(tokens.access_token);
	expect(claims).toMatchObject({
		iss: `${h.mod.authOrigin}/api/auth`,
		azp: client.client_id,
		client_id: client.client_id,
		scope: "openid profile offline_access ancharr:read",
	});
	expect(claims.aud).toContain(resource);
	const read = await h.resourceGet(tokens.access_token);
	expect({
		status: read.status,
		body: await read.json(),
		challenge: read.headers.get("www-authenticate"),
	}).toEqual({ status: 200, body: expect.any(Object), challenge: null });
	expect(
		await (await h.introspect(client, tokens.access_token)).json(),
	).toMatchObject({
		active: true,
		azp: client.client_id,
		scope: "openid profile offline_access ancharr:read",
		token_type: "Bearer",
	});

	const metadataUrl = `${h.mod.authOrigin}/.well-known/oauth-protected-resource/api/oauth/resource`;
	const metadata = await callRoute(
		h.ResourceMetadataRoute,
		"GET",
		new Request(metadataUrl),
	);
	expect(metadata.status).toBe(200);
	expect(await metadata.json()).toMatchObject({
		resource,
		authorization_servers: [`${h.mod.authOrigin}/api/auth`],
		scopes_supported: ["ancharr:read"],
	});
	expect(
		(
			await callRoute(
				h.ResourceMetadataRoute,
				"HEAD",
				new Request(metadataUrl, { method: "HEAD" }),
			)
		).status,
	).toBe(200);
});

it("revokes tokens issued by a replayed authorization code", async () => {
	const h = await openProvider();
	const created = await h.provision({
		client_name: "Code replay",
		redirect_uris: [redirectUri],
		grant_types: ["authorization_code", "refresh_token"],
		scope: "openid offline_access",
		skip_consent: true,
	});
	const client = (await created.json()) as RegisteredClient;
	const flow = pkce();
	const callback = await h.redirectedUrl(
		await h.authorize(client, flow, redirectUri, undefined, {
			scope: "openid offline_access",
		}),
	);
	const code = callback.searchParams.get("code") ?? "missing";
	const exchanged = await h.exchangeCode(client, code, flow);
	expect(exchanged.status).toBe(200);
	const tokens = (await exchanged.json()) as TokenSet;
	expect((await h.userInfo(tokens.access_token)).status).toBe(200);
	expect((await h.exchangeCode(client, code, flow)).status).toBe(400);
	expect((await h.userInfo(tokens.access_token)).status).toBe(401);
	expect((await h.refresh(client, tokens.refresh_token)).status).toBe(400);
});

it("revokes stateless JWTs issued by a replayed authorization code", async () => {
	const h = await openProvider();
	const connected = await h.connectResource();
	expect((await h.resourceGet(connected.tokens.access_token)).status).toBe(200);
	const replay = await h.exchangeCode(
		connected.client,
		connected.code,
		connected.flow,
		redirectUri,
		{ resource: connected.resource },
	);
	expect(replay.status).toBe(400);
	expect((await h.resourceGet(connected.tokens.access_token)).status).toBe(401);
	expect((await h.userInfo(connected.tokens.access_token)).status).toBe(401);
	expect(
		await (
			await h.introspect(connected.client, connected.tokens.access_token)
		).json(),
	).toEqual({ active: false });
});

it("enforces refresh downscoping, resource narrowing, client binding and replay revocation", async () => {
	const h = await openProvider();
	const connected = await h.connectResource();
	const downscoped = await h.refresh(
		connected.client,
		connected.tokens.refresh_token,
		connected.resource,
		undefined,
		"openid",
	);
	expect(downscoped.status).toBe(200);
	const downTokens = (await downscoped.json()) as TokenSet;
	expect(downTokens.scope).toBe("openid");
	const upscoped = await h.refresh(
		connected.client,
		downTokens.refresh_token,
		connected.resource,
		undefined,
		"openid profile ancharr:read",
	);
	expect(upscoped.status).toBe(400);
	expect(await upscoped.json()).toMatchObject({ error: "invalid_scope" });

	const widened = await h.connectResource();
	const widening = await h.refresh(
		widened.client,
		widened.tokens.refresh_token,
		`${h.mod.authOrigin}/api/oauth/unknown`,
	);
	expect(widening.status).toBe(400);
	expect(await widening.json()).toMatchObject({ error: "invalid_target" });
	const other = await h.connectResource();
	const stolen = await h.refresh(
		other.client,
		widened.tokens.refresh_token,
		widened.resource,
	);
	expect(stolen.status).toBe(400);
	expect(await stolen.json()).toMatchObject({ error: "invalid_grant" });

	const rotated = await h.refresh(
		widened.client,
		widened.tokens.refresh_token,
		widened.resource,
	);
	expect(rotated.status).toBe(200);
	const rotatedTokens = (await rotated.json()) as TokenSet;
	expect(rotatedTokens.refresh_token).not.toBe(widened.tokens.refresh_token);
	expect(
		(
			await h.refresh(
				widened.client,
				widened.tokens.refresh_token,
				widened.resource,
			)
		).status,
	).toBe(400);
	expect((await h.resourceGet(rotatedTokens.access_token)).status).toBe(401);
	expect(
		(await h.refresh(widened.client, rotatedTokens.refresh_token)).status,
	).toBe(400);
});

it("cuts off resource JWTs when a Basic-authenticated refresh token is replayed", async () => {
	const h = await openProvider();
	const connected = await h.connectResource();
	const rotated = await h.refreshBasic(
		connected.client,
		connected.tokens.refresh_token ?? "missing",
		connected.resource,
	);
	expect(rotated.status).toBe(200);
	const rotatedTokens = (await rotated.json()) as TokenSet;
	expect((await h.resourceGet(rotatedTokens.access_token)).status).toBe(200);
	const replay = await h.refreshBasic(
		connected.client,
		connected.tokens.refresh_token ?? "missing",
		connected.resource,
	);
	expect(replay.status).toBe(400);
	expect((await h.resourceGet(rotatedTokens.access_token)).status).toBe(401);
	expect((await h.userInfo(rotatedTokens.access_token)).status).toBe(401);
	expect(
		(
			await h.refreshBasic(
				connected.client,
				rotatedTokens.refresh_token ?? "missing",
				connected.resource,
			)
		).status,
	).toBe(400);
});

it.each([
	"none",
	"client_secret_basic",
	"client_secret_post",
	"private_key_jwt",
] as const)("binds access JWTs to their persisted grant with %s authentication", async (method) => {
	const h = await openProvider();

	const formBody = await h.connectResource(
		h.ownerCookie,
		"openid profile offline_access ancharr:read",
		method,
	);
	const userInfoBody = () =>
		h.authRequest("/oauth2/userinfo", {
			method: "POST",
			form: new URLSearchParams({
				access_token: formBody.tokens.access_token,
			}),
		});
	expect((await userInfoBody()).status).toBe(200);
	h.sqlite
		.prepare("DELETE FROM oauthConsent WHERE clientId = ?")
		.run(formBody.client.client_id);
	expect((await userInfoBody()).status).toBe(401);

	const replayed = await h.connectResource(
		h.ownerCookie,
		"openid profile offline_access ancharr:read",
		method,
	);
	expect(jwtClaims(replayed.tokens.access_token).ancharr_grant).toEqual(
		expect.any(String),
	);
	expect((await h.resourceGet(replayed.tokens.access_token)).status).toBe(200);
	const replay = await h.exchangeCode(
		replayed.client,
		replayed.code,
		replayed.flow,
		redirectUri,
		{ resource: replayed.resource },
		undefined,
		method === "client_secret_basic" ? "basic" : undefined,
	);
	expect(replay.status).toBe(400);
	expect((await h.resourceGet(replayed.tokens.access_token)).status).toBe(401);

	const revoked = await h.connectResource(
		h.ownerCookie,
		"openid profile offline_access ancharr:read",
		method,
	);
	const rotated = await h.refresh(
		revoked.client,
		revoked.tokens.refresh_token,
		revoked.resource,
	);
	expect(rotated.status, await rotated.clone().text()).toBe(200);
	const rotatedTokens = (await rotated.json()) as TokenSet;
	expect((await h.resourceGet(rotatedTokens.access_token)).status).toBe(200);
	expect(
		(
			await h.revoke(
				revoked.client,
				revoked.tokens.refresh_token ?? "missing",
				"refresh_token",
			)
		).status,
	).toBe(200);
	expect((await h.resourceGet(rotatedTokens.access_token)).status).toBe(401);
	expect(
		(
			await h.refresh(
				revoked.client,
				rotatedTokens.refresh_token,
				revoked.resource,
			)
		).status,
	).toBe(400);

	const unknown = await h.revoke(
		replayed.client,
		"unknown-access-token",
		"access_token",
	);
	expect(unknown.status).toBe(200);
});

it("prunes expired code grants during session pruning after the access-token grace period", async () => {
	const h = await openProvider();
	const connected = await h.connectResource();
	const pendingFlow = pkce();
	const pendingCallback = await h.redirectedUrl(
		await h.authorize(
			connected.client,
			pendingFlow,
			redirectUri,
			h.ownerCookie,
			{
				resource: connected.resource,
				scope: "openid profile offline_access ancharr:read",
			},
		),
	);
	const pendingId = createHash("sha256")
		.update(pendingCallback.searchParams.get("code") ?? "missing")
		.digest("base64url");
	const liveId = jwtClaims(connected.tokens.access_token).ancharr_grant;
	if (typeof liveId !== "string") throw new Error("Missing grant binding");
	const now = Date.now();
	h.sqlite
		.prepare(
			"UPDATE ancharr_oauth_code_grants SET expiresAt = ? WHERE authorizationCodeId = ?",
		)
		.run(now - 1000, pendingId);
	h.sqlite
		.prepare(
			"UPDATE ancharr_oauth_code_grants SET expiresAt = ? WHERE authorizationCodeId = ?",
		)
		.run(now - 301_000, liveId);
	const { pruneExpiredSessions } = await import("#/lib/auth-lifecycle.server");
	const grant = (id: string) =>
		h.sqlite
			.prepare(
				"SELECT authorizationCodeId FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ?",
			)
			.get(id);
	pruneExpiredSessions(h.sqlite, now);
	expect(grant(pendingId)).toEqual({ authorizationCodeId: pendingId });
	expect(grant(liveId)).toEqual({ authorizationCodeId: liveId });
	h.sqlite
		.prepare(
			"UPDATE ancharr_oauth_code_grants SET expiresAt = ? WHERE authorizationCodeId = ?",
		)
		.run(now - 300_000, pendingId);
	pruneExpiredSessions(h.sqlite, now);
	expect(grant(pendingId)).toBeUndefined();
	expect(grant(liveId)).toEqual({ authorizationCodeId: liveId });
	expect((await h.resourceGet(connected.tokens.access_token)).status).toBe(200);
});

it("authorizes introspection only for issuers and linked resource servers", async () => {
	const h = await openProvider();
	const issued = await h.connectResource();
	const linked = await h.connectResource();
	const outsider = await h.connect();
	expect(
		await (
			await h.introspect(linked.client, issued.tokens.access_token)
		).json(),
	).toMatchObject({ active: true, client_id: issued.client.client_id });
	expect(
		await (
			await h.introspect(outsider.client, issued.tokens.access_token)
		).json(),
	).toEqual({ active: false });
	expect(
		await (await h.introspect(issued.client, "unknown-token")).json(),
	).toEqual({ active: false });
	const publicClient = (await (
		await h.provision({
			client_name: "Public introspector",
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code"],
			resources: [issued.resource],
			scope: "openid ancharr:read",
		})
	).json()) as RegisteredClient;
	const refused = await h.introspect(publicClient, issued.tokens.access_token);
	expect(refused.status).toBe(401);
	expect(await refused.json()).toMatchObject({ error: "invalid_client" });
});

it("implements RFC 7009 revocation, no-op and cache semantics", async () => {
	const h = await openProvider();
	const own = await h.connect();
	const other = await h.connect();
	expect(
		await (await h.introspect(own.client, own.tokens.access_token)).json(),
	).toMatchObject({
		active: true,
	});
	const cross = await h.revoke(other.client, own.tokens.access_token);
	expect(cross.status).toBe(200);
	expect(cross.headers.get("cache-control")).toBe("no-store");
	expect((await h.userInfo(own.tokens.access_token)).status).toBe(200);
	const unknown = await h.revoke(own.client, "unknown-token");
	if (unknown.status !== 200)
		throw new Error(
			`Unknown-token revocation failed (${unknown.status}): ${await unknown.text()}`,
		);
	expect(unknown.status).toBe(200);
	const revoked = await h.revoke(
		own.client,
		own.tokens.access_token,
		"access_token",
	);
	expect(revoked.status).toBe(200);
	expect(revoked.headers.get("cache-control")).toBe("no-store");
	expect((await h.userInfo(own.tokens.access_token)).status).toBe(401);
	expect(
		await (await h.introspect(own.client, own.tokens.access_token)).json(),
	).toEqual({ active: false });

	const refreshing = await h.connect();
	expect(
		(
			await h.revoke(
				refreshing.client,
				refreshing.tokens.refresh_token ?? "missing",
				"refresh_token",
			)
		).status,
	).toBe(200);
	expect((await h.userInfo(refreshing.tokens.access_token)).status).toBe(401);
	expect(
		(await h.refresh(refreshing.client, refreshing.tokens.refresh_token))
			.status,
	).toBe(400);

	const jwt = await h.connectResource();
	const unsupported = await h.revoke(
		jwt.client,
		jwt.tokens.access_token,
		"access_token",
	);
	expect(unsupported.status).toBe(400);
	expect(unsupported.headers.get("cache-control")).toBe("no-store");
	expect(await unsupported.json()).toMatchObject({
		error: "unsupported_token_type",
	});
	const tamperedParts = jwt.tokens.access_token.split(".");
	const signature = tamperedParts[2] ?? "";
	tamperedParts[2] = `${signature.startsWith("x") ? "y" : "x"}${signature.slice(1)}`;
	const malformed = await h.revoke(
		jwt.client,
		tamperedParts.join("."),
		"access_token",
	);
	expect(malformed.status).toBe(200);
	expect(malformed.headers.get("cache-control")).toBe("no-store");

	expect((await h.resourceGet(jwt.tokens.access_token)).status).toBe(200);
	const refreshRevocation = await h.revoke(
		jwt.client,
		jwt.tokens.refresh_token ?? "missing",
		"refresh_token",
	);
	expect(refreshRevocation.status).toBe(200);
	expect((await h.resourceGet(jwt.tokens.access_token)).status).toBe(401);
	expect((await h.userInfo(jwt.tokens.access_token)).status).toBe(401);
	expect(
		(
			await h.revoke(
				jwt.client,
				jwt.tokens.refresh_token ?? "missing",
				"refresh_token",
			)
		).status,
	).toBe(200);

	const publicClient = (await (
		await h.provision({
			client_name: "Public revoker",
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code"],
			scope: "openid",
		})
	).json()) as RegisteredClient;
	const flow = pkce();
	const asked = await h.redirectedUrl(
		await h.authorize(publicClient, flow, redirectUri, undefined, {
			scope: "openid",
		}),
	);
	const allowed = await h.consent(asked);
	const callback = new URL(allowed.headers.get("location") ?? "missing");
	const exchanged = await h.exchangeCode(
		publicClient,
		callback.searchParams.get("code") ?? "missing",
		flow,
	);
	const publicTokens = (await exchanged.json()) as TokenSet;
	expect(
		(await h.revoke(publicClient, publicTokens.access_token, "access_token"))
			.status,
	).toBe(200);
	expect((await h.userInfo(publicTokens.access_token)).status).toBe(401);
});

it("denies unconfigured and unlinked resources", async () => {
	const h = await openProvider();
	const { client, tokens } = await h.connect();
	for (const resource of [
		`${h.mod.authOrigin}/api/oauth/unknown`,
		`${h.mod.authOrigin}/api/oauth/resource`,
	]) {
		const denied = await h.redirectedUrl(
			await h.authorize(client, pkce(), redirectUri, undefined, { resource }),
		);
		expect(denied.searchParams.get("code")).toBeNull();
		expect(denied.searchParams.get("error")).toBe("invalid_target");
	}
	const resource = `${h.mod.authOrigin}/api/oauth/unknown`;
	expect(
		(
			await h.provision({
				client_name: "Implicit resource consent",
				redirect_uris: [redirectUri],
				grant_types: ["authorization_code"],
				resources: [`${h.mod.authOrigin}/api/oauth/resource`],
				scope: "openid ancharr:read",
				skip_consent: true,
			})
		).status,
	).toBe(400);
	expect(
		(
			await h.provision({
				client_name: "Implicit public consent",
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code"],
				skip_consent: true,
			})
		).status,
	).toBe(400);
	const token = await h.refresh(client, tokens.refresh_token, resource);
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

const grantScopes = [
	{ label: "session-bound", scope: "openid profile ancharr:read" },
	{
		label: "offline",
		scope: "openid profile offline_access ancharr:read",
	},
] as const;
type ProviderHarness = Awaited<ReturnType<typeof openProvider>>;
type ResourceConnection = Awaited<
	ReturnType<ProviderHarness["connectResource"]>
>;

async function expectTokenInactive(
	h: ProviderHarness,
	connection: ResourceConnection,
	accessToken: string,
) {
	const status = await h.tokenStatus(connection.client, accessToken);
	expect(status.resource).toBe(401);
	expect(status.header).toBe(401);
	expect(status.form).toBe(401);
	expect(status.active).toBe(false);
}

it.each(
	grantScopes,
)("withdraws $label consent permanently without invalidating a replacement grant", async ({
	label,
	scope,
}) => {
	const h = await openProvider();
	const member = await h.addUser("consent");
	const connected = await h.connectResource(member.cookie, scope);
	expect(Boolean(connected.tokens.refresh_token)).toBe(label === "offline");
	expect(
		await h.tokenStatus(connected.client, connected.tokens.access_token),
	).toEqual({
		resource: 200,
		header: 200,
		form: 200,
		active: true,
	});
	expect(
		(
			await h.accountConsents("DELETE", member.cookie, {
				client_id: connected.client.client_id,
			})
		).status,
	).toBe(200);
	await expectTokenInactive(h, connected, connected.tokens.access_token);
	if (connected.tokens.refresh_token)
		expect(
			(
				await h.refresh(
					connected.client,
					connected.tokens.refresh_token,
					connected.resource,
				)
			).status,
		).toBe(400);
	const replacement = await h.reauthorize(
		connected.client,
		connected.resource,
		member.cookie,
		scope,
	);
	expect(replacement.status).toBe(200);
	const replacementTokens = (await replacement.json()) as TokenSet;
	expect(
		await h.tokenStatus(connected.client, replacementTokens.access_token),
	).toEqual({ resource: 200, header: 200, form: 200, active: true });
	await expectTokenInactive(h, connected, connected.tokens.access_token);
	if (connected.tokens.refresh_token)
		expect(
			(
				await h.refresh(
					connected.client,
					connected.tokens.refresh_token,
					connected.resource,
				)
			).status,
		).toBe(400);
});

it.each(grantScopes)("ends a $label grant when consent is narrowed", async ({
	scope,
}) => {
	const h = await openProvider();
	const member = await h.addUser("narrowing");
	const connected = await h.connectResource(member.cookie, scope);
	const consent = h.sqlite
		.prepare("SELECT id FROM oauthConsent WHERE userId = ? AND clientId = ?")
		.get(member.id, connected.client.client_id) as { id: string };
	expect(
		(
			await h.post(
				"/oauth2/update-consent",
				{
					id: consent.id,
					update: { scopes: ["openid", "ancharr:read"] },
				},
				member.cookie,
			)
		).status,
	).toBe(200);
	await expectTokenInactive(h, connected, connected.tokens.access_token);
	if (connected.tokens.refresh_token)
		expect(
			(
				await h.refresh(
					connected.client,
					connected.tokens.refresh_token,
					connected.resource,
				)
			).status,
		).toBe(400);
});

it.each(
	grantScopes,
)("ends $label grants for session and password events", async ({
	label,
	scope,
}) => {
	const h = await openProvider();
	const events = [
		"/change-password",
		"/revoke-other-sessions",
		"/revoke-sessions",
		"/sign-out",
	] as const;
	for (const [index, path] of events.entries()) {
		const name = `event-${label}-${index}`;
		const member = await h.addUser(name);
		const connected = await h.connectResource(member.cookie, scope);
		const response = await h.post(
			path,
			path === "/change-password"
				? {
						currentPassword: `synthetic-${name}-passphrase-7`,
						newPassword: "another-synthetic-passphrase-9",
					}
				: {},
			member.cookie,
		);
		expect(response.status).toBe(200);
		await expectTokenInactive(h, connected, connected.tokens.access_token);
		if (connected.tokens.refresh_token)
			expect(
				(
					await h.refresh(
						connected.client,
						connected.tokens.refresh_token,
						connected.resource,
					)
				).status,
			).toBe(path === "/sign-out" ? 200 : 400);
		const session = (await (
			await h.authRequest("/get-session", { cookie: member.cookie })
		).json()) as { user?: unknown } | null;
		expect(Boolean(session?.user)).toBe(
			path === "/change-password" || path === "/revoke-other-sessions",
		);
	}
});

it.each(
	grantScopes,
)("ends $label grants for admin events and actual membership removal", async ({
	label,
	scope,
}) => {
	const h = await openProvider();
	const actions = [
		"ban-user",
		"revoke-user-sessions",
		"set-user-password",
		"remove-user",
	] as const;
	for (const [index, action] of actions.entries()) {
		const member = await h.addUser(`admin-${label}-${index}`);
		const connected = await h.connectResource(member.cookie, scope);
		if (action === "revoke-user-sessions" || action === "set-user-password")
			h.sqlite
				.prepare(
					"INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.run(
					`trusted-${action}-${label}`,
					action === "revoke-user-sessions"
						? "trust-device-test"
						: "trust-device-password-test",
					member.id,
					Date.now() + 60_000,
					Date.now(),
					Date.now(),
				);
		const response = await h.post(
			`/admin/${action}`,
			{
				userId: member.id,
				...(action === "set-user-password"
					? { newPassword: "another-synthetic-passphrase-9" }
					: {}),
			},
			h.ownerCookie,
		);
		expect(response.status).toBe(200);
		await expectTokenInactive(h, connected, connected.tokens.access_token);
		if (connected.tokens.refresh_token)
			expect(
				(
					await h.refresh(
						connected.client,
						connected.tokens.refresh_token,
						connected.resource,
					)
				).status,
			).toBe(400);
		if (action === "ban-user") {
			expect(
				(
					await h.post(
						"/admin/unban-user",
						{ userId: member.id },
						h.ownerCookie,
					)
				).status,
			).toBe(200);
			await expectTokenInactive(h, connected, connected.tokens.access_token);
			if (connected.tokens.refresh_token)
				expect(
					(
						await h.refresh(
							connected.client,
							connected.tokens.refresh_token,
							connected.resource,
						)
					).status,
				).toBe(400);
		}
		if (action === "revoke-user-sessions")
			expect(
				h.sqlite
					.prepare("SELECT value FROM verification WHERE id = ?")
					.get(`trusted-${action}-${label}`),
			).toEqual({ value: member.id });
		if (action === "set-user-password")
			expect(
				h.sqlite
					.prepare("SELECT value FROM verification WHERE id = ?")
					.get(`trusted-${action}-${label}`),
			).toBeUndefined();
	}

	const member = await h.addUser(`membership-${label}`);
	const connected = await h.connectResource(member.cookie, scope);
	const pendingFlow = pkce();
	await h.authorize(connected.client, pendingFlow, redirectUri, member.cookie, {
		resource: connected.resource,
		scope,
	});
	const memberships = h.sqlite
		.prepare("SELECT id, organizationId FROM member WHERE userId = ?")
		.all(member.id) as { id: string; organizationId: string }[];
	expect(memberships.length).toBeGreaterThan(0);
	for (const membership of memberships) {
		expect(
			(
				await h.post(
					"/organization/remove-member",
					{
						memberIdOrEmail: membership.id,
						organizationId: membership.organizationId,
					},
					h.ownerCookie,
					{
						"X-Ancharr-Expected-Organization": membership.organizationId,
					},
				)
			).status,
		).toBe(200);
	}
	expect(
		h.sqlite
			.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?")
			.get(member.id),
	).toEqual({ n: 0 });
	const { authorize } = await import("#/lib/auth.server");
	const accountCheck = await authorize(
		new Request(`${h.mod.authOrigin}/x`, {
			headers: { Cookie: member.cookie },
		}),
		"account",
	);
	expect(accountCheck instanceof Response).toBe(false);
	const memberCheck = await authorize(
		new Request(`${h.mod.authOrigin}/x`, {
			headers: { Cookie: member.cookie },
		}),
		"member",
	);
	expect(memberCheck instanceof Response ? memberCheck.status : 200).toBe(403);
	await expectTokenInactive(h, connected, connected.tokens.access_token);
	expect(
		h.sqlite
			.prepare(
				"SELECT COUNT(*) AS n FROM ancharr_oauth_code_grants WHERE userId = ?",
			)
			.get(member.id),
	).toEqual({ n: 0 });
	expect(
		h.sqlite
			.prepare("SELECT COUNT(*) AS n FROM oauthRefreshToken WHERE userId = ?")
			.get(member.id),
	).toEqual({ n: 0 });
	expect(
		h.sqlite
			.prepare("SELECT COUNT(*) AS n FROM oauthAccessToken WHERE userId = ?")
			.get(member.id),
	).toEqual({ n: 0 });
	expect(
		h.sqlite
			.prepare("SELECT COUNT(*) AS n FROM oauthConsent WHERE userId = ?")
			.get(member.id),
	).toEqual({ n: 0 });
	expect(
		h.sqlite
			.prepare(
				"SELECT COUNT(*) AS n FROM verification WHERE json_valid(value) AND json_extract(value, '$.type') = 'authorization_code' AND json_extract(value, '$.userId') = ?",
			)
			.get(member.id),
	).toEqual({ n: 0 });
	if (connected.tokens.refresh_token)
		expect(
			(
				await h.refresh(
					connected.client,
					connected.tokens.refresh_token,
					connected.resource,
				)
			).status,
		).toBe(400);
	const deniedWhileRemoved = await h.redirectedUrl(
		await h.authorize(connected.client, pkce(), redirectUri, member.cookie, {
			resource: connected.resource,
			scope,
		}),
	);
	expect(deniedWhileRemoved.pathname).toBe("/oauth/consent");
	expect(
		(await h.consent(deniedWhileRemoved, "true", undefined, member.cookie))
			.status,
	).toBe(403);

	const restoredOrg = memberships[0]?.organizationId ?? "home";
	h.sqlite
		.prepare(
			"INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)",
		)
		.run(`restored-${label}`, restoredOrg, member.id, new Date().toISOString());
	await expectTokenInactive(h, connected, connected.tokens.access_token);
	if (connected.tokens.refresh_token)
		expect(
			(
				await h.refresh(
					connected.client,
					connected.tokens.refresh_token,
					connected.resource,
				)
			).status,
		).toBe(400);
	const freshPrompt = await h.redirectedUrl(
		await h.authorize(connected.client, pkce(), redirectUri, member.cookie, {
			resource: connected.resource,
			scope,
		}),
	);
	expect(freshPrompt.pathname).toBe("/oauth/consent");

	const promoted = await h.addUser(`promoted-${label}`);
	const promotedGrant = await h.connectResource(promoted.cookie, scope);
	expect(
		(
			await h.post(
				"/admin/set-role",
				{ userId: promoted.id, role: "admin" },
				h.ownerCookie,
			)
		).status,
	).toBe(200);
	expect(
		h.sqlite
			.prepare(
				"SELECT role FROM member WHERE userId = ? AND organizationId = 'home'",
			)
			.get(promoted.id),
	).toEqual({ role: "owner" });
	expect(
		await h.tokenStatus(
			promotedGrant.client,
			promotedGrant.tokens.access_token,
		),
	).toEqual({ resource: 200, header: 200, form: 200, active: true });
	if (promotedGrant.tokens.refresh_token) {
		const rotated = await h.refresh(
			promotedGrant.client,
			promotedGrant.tokens.refresh_token,
			promotedGrant.resource,
		);
		expect(rotated.status).toBe(200);
	}
});

it("normalizes revocation no-ops and rejects lowercase-Basic refresh replay", async () => {
	const h = await openProvider();
	const connected = await h.connectResource();
	const basic = `basic ${Buffer.from(`${connected.client.client_id}:${connected.client.client_secret}`).toString("base64")}`;
	const replay = (value: string) =>
		h.authRequest("/oauth2/token", {
			method: "POST",
			form: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: value,
				resource: connected.resource,
			}),
			headers: { Authorization: basic },
		});
	const rotated = await replay(connected.tokens.refresh_token ?? "missing");
	expect(rotated.status).toBe(200);
	const rotatedTokens = (await rotated.json()) as TokenSet;
	expect(
		(await replay(connected.tokens.refresh_token ?? "missing")).status,
	).toBe(400);
	await expectTokenInactive(h, connected, rotatedTokens.access_token);

	for (const value of ["nope", "a.b.c"]) {
		for (const hint of [undefined, "refresh_token", "access_token"] as const) {
			expect((await h.revoke(connected.client, value, hint)).status).toBe(200);
		}
	}
	const rotatedGrant = await h.connectResource();
	const refreshed = await h.refresh(
		rotatedGrant.client,
		rotatedGrant.tokens.refresh_token,
		rotatedGrant.resource,
	);
	const refreshedTokens = (await refreshed.json()) as TokenSet;
	expect(
		(
			await h.revoke(
				rotatedGrant.client,
				rotatedGrant.tokens.refresh_token ?? "missing",
				"refresh_token",
			)
		).status,
	).toBe(200);
	await expectTokenInactive(h, rotatedGrant, refreshedTokens.access_token);
	expect(
		(
			await h.revoke(
				rotatedGrant.client,
				refreshedTokens.refresh_token ?? "missing",
				"refresh_token",
			)
		).status,
	).toBe(200);

	const twice = await h.connectResource();
	expect(
		(
			await h.revoke(
				twice.client,
				twice.tokens.refresh_token ?? "missing",
				"refresh_token",
			)
		).status,
	).toBe(200);
	expect(
		(
			await h.revoke(
				twice.client,
				twice.tokens.refresh_token ?? "missing",
				"refresh_token",
			)
		).status,
	).toBe(200);
	await expectTokenInactive(h, twice, twice.tokens.access_token);
});

it("leaves no valid token after two parallel exchanges of one code", async () => {
	const h = await openProvider();
	for (const { scope } of grantScopes) {
		const connected = await h.connectResource(h.ownerCookie, scope);
		const flow = pkce();
		const callback = await h.redirectedUrl(
			await h.authorize(connected.client, flow, redirectUri, h.ownerCookie, {
				resource: connected.resource,
				scope,
			}),
		);
		const code = callback.searchParams.get("code") ?? "missing";
		const responses = await Promise.all(
			[0, 1].map(() =>
				h.exchangeCode(connected.client, code, flow, redirectUri, {
					resource: connected.resource,
				}),
			),
		);
		const statuses = responses.map((response) => response.status);
		expect(
			statuses.filter((status) => status === 200).length,
		).toBeLessThanOrEqual(1);
		expect(statuses).toContain(400);
		const winner = responses.find((response) => response.status === 200);
		if (winner) {
			const tokens = (await winner.json()) as TokenSet;
			await expectTokenInactive(h, connected, tokens.access_token);
			if (tokens.refresh_token)
				expect(
					(
						await h.refresh(
							connected.client,
							tokens.refresh_token,
							connected.resource,
						)
					).status,
				).toBe(400);
		}
		const authorizationCodeId = createHash("sha256")
			.update(code)
			.digest("base64url");
		expect(
			h.sqlite
				.prepare(
					"SELECT 1 FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ?",
				)
				.get(authorizationCodeId),
		).toBeUndefined();
		expect(
			h.sqlite
				.prepare(
					"SELECT 1 FROM oauthRefreshToken WHERE authorizationCodeId = ?",
				)
				.get(authorizationCodeId),
		).toBeUndefined();
	}

	for (const opaqueScope of [
		"openid profile",
		"openid profile offline_access",
	]) {
		const opaqueClient = (await h.connect(h.ownerCookie, opaqueScope)).client;
		const flow = pkce();
		const callback = await h.redirectedUrl(
			await h.authorize(opaqueClient, flow, redirectUri, h.ownerCookie, {
				scope: opaqueScope,
			}),
		);
		const code = callback.searchParams.get("code") ?? "missing";
		const responses = await Promise.all(
			[0, 1].map(() => h.exchangeCode(opaqueClient, code, flow, redirectUri)),
		);
		const statuses = responses.map((response) => response.status);
		expect(
			statuses.filter((status) => status === 200).length,
		).toBeLessThanOrEqual(1);
		expect(statuses).toContain(400);
		const winner = responses.find((response) => response.status === 200);
		if (winner) {
			const tokens = (await winner.json()) as TokenSet;
			expect((await h.userInfo(tokens.access_token)).status).toBe(401);
			expect(
				(
					await h.authRequest("/oauth2/userinfo", {
						method: "POST",
						form: new URLSearchParams({ access_token: tokens.access_token }),
					})
				).status,
			).toBe(401);
			expect(
				await (await h.introspect(opaqueClient, tokens.access_token)).json(),
			).toEqual({ active: false });
			if (tokens.refresh_token)
				expect(
					(await h.refresh(opaqueClient, tokens.refresh_token)).status,
				).toBe(400);
		}
		const authorizationCodeId = createHash("sha256")
			.update(code)
			.digest("base64url");
		expect(
			h.sqlite
				.prepare(
					"SELECT 1 FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ?",
				)
				.get(authorizationCodeId),
		).toBeUndefined();
		expect(
			h.sqlite
				.prepare("SELECT 1 FROM oauthAccessToken WHERE authorizationCodeId = ?")
				.get(authorizationCodeId),
		).toBeUndefined();
		expect(
			h.sqlite
				.prepare(
					"SELECT 1 FROM oauthRefreshToken WHERE authorizationCodeId = ?",
				)
				.get(authorizationCodeId),
		).toBeUndefined();
	}
});

it("aborts token inserts for missing code grants while preserving pre-table refresh families", async () => {
	const h = await openProvider();
	const connected = await h.connectResource();
	const grantId = jwtClaims(connected.tokens.access_token).ancharr_grant;
	if (typeof grantId !== "string") throw new Error("Missing grant binding");
	const ownerRow = h.sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(owner.email) as { id: string };
	h.sqlite
		.prepare(
			"DELETE FROM ancharr_oauth_code_grants WHERE authorizationCodeId = ?",
		)
		.run(grantId);
	const now = Date.now();
	expect(() =>
		h.sqlite
			.prepare(
				"INSERT INTO oauthAccessToken (id, token, clientId, userId, authorizationCodeId, scopes, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"aborted-access",
				"aborted-access-hash",
				connected.client.client_id,
				ownerRow.id,
				grantId,
				'["openid"]',
				now,
				now + 60_000,
			),
	).toThrow(/OAuth access was revoked/);
	expect(() =>
		h.sqlite
			.prepare(
				"INSERT INTO oauthRefreshToken (id, token, clientId, userId, authorizationCodeId, scopes, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"aborted-refresh",
				"aborted-refresh-hash",
				connected.client.client_id,
				ownerRow.id,
				grantId,
				'["openid","offline_access"]',
				now,
				now + 60_000,
			),
	).toThrow(/OAuth access was revoked/);

	const { installOAuthGrantGuards } = await import("#/lib/oauth-grants.server");
	installOAuthGrantGuards(h.sqlite);
	const rotated = await h.refresh(
		connected.client,
		connected.tokens.refresh_token,
		connected.resource,
	);
	expect(rotated.status).toBe(200);
	const rotatedTokens = (await rotated.json()) as TokenSet;
	expect((await h.resourceGet(rotatedTokens.access_token)).status).toBe(200);
});

it("keeps provider-off sessions independent of OAuth lifecycle changes", async () => {
	const h = await openProvider({ enabled: false });
	const member = await h.addUser("provider-off");
	const hasSession = async () =>
		(await (
			await h.authRequest("/get-session", { cookie: member.cookie })
		).json()) !== null;
	expect(await hasSession()).toBe(true);
	expect(
		(
			await h.post(
				"/change-password",
				{
					currentPassword: "synthetic-provider-off-passphrase-7",
					newPassword: "another-synthetic-passphrase-9",
				},
				member.cookie,
			)
		).status,
	).toBe(200);
	expect(await hasSession()).toBe(true);
	expect((await h.post("/sign-out", {}, member.cookie)).status).toBe(200);
	expect(await hasSession()).toBe(false);
	expect(
		h.sqlite
			.prepare(
				"SELECT name FROM sqlite_schema WHERE name LIKE '%oauth%' AND name NOT LIKE '%ancharr_oauth_providers%'",
			)
			.all(),
	).toEqual([]);
	expect((await h.resourceGet("missing")).status).toBe(404);
	expect((await h.accountConsents("GET")).status).toBe(404);
	expect((await h.userInfo("missing")).status).toBe(404);
});

it("ends a live token also when the client names the wrong type", async () => {
	const h = await openProvider();
	const own = await h.connectResource();
	expect(
		(await h.revoke(own.client, own.tokens.refresh_token ?? "", "access_token"))
			.status,
	).toBe(200);
	expect(
		await h.tokenStatus(own.client, own.tokens.access_token),
	).toMatchObject({ active: false, form: 401, header: 401, resource: 401 });
	expect(
		(await h.refresh(own.client, own.tokens.refresh_token, own.resource))
			.status,
	).toBe(400);

	const opaque = await h.connect();
	expect((await h.userInfo(opaque.tokens.access_token)).status).toBe(200);
	expect(
		(await h.revoke(opaque.client, opaque.tokens.access_token, "refresh_token"))
			.status,
	).toBe(200);
	expect((await h.userInfo(opaque.tokens.access_token)).status).toBe(401);
}, 60_000);

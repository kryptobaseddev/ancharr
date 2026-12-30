import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	deviceCodeExchange,
	deviceCodeGrantType,
	normalizeUserCode,
	readDeviceAuthorizationConfig,
	readDeviceRequest,
	settleDeviceTokens,
} from "#/lib/device-codes.server";
import {
	enforceCanonicalGrantType,
	enforceDynamicRegistrationPolicy,
	enforceMcpAuthorizationPolicy,
	splitScopes,
} from "#/lib/oauth-provider-policy.server";

const owner = {
	name: "Device Test Owner",
	email: "owner@example.test",
	password: "synthetic-owner-passphrase-42",
};

type DeviceGrant = {
	device_code: string;
	user_code: string;
	verification_uri: string;
	verification_uri_complete: string;
	expires_in: number;
	interval: number;
};
type OAuthError = { error: string; error_description?: string };
type TokenSet = {
	access_token: string;
	token_type: string;
	scope: string;
	refresh_token?: string;
	id_token?: string;
};

function routeHandler(route: unknown, method: string) {
	const options = Reflect.get(route as object, "options") as {
		server: { handlers: Record<string, unknown> };
	};
	const handler = options.server.handlers[method];
	if (typeof handler !== "function")
		throw new Error(`Missing ${method} route handler`);
	return handler as (input: { request: Request }) => Promise<Response>;
}

const callRoute = (route: unknown, request: Request) =>
	routeHandler(route, request.method)({ request });

function cookiesOf(response: Response): string {
	return response.headers
		.getSetCookie()
		.filter((header) => !/Max-Age=0/i.test(header))
		.map((header) => header.split(";")[0])
		.join("; ");
}

function jwtClaims(token: string): Record<string, unknown> {
	return JSON.parse(
		Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
	) as Record<string, unknown>;
}

/** Each harness is its own client address, so one test's requests never use up another's allowance. */
let harnesses = 0;

async function openDevices({
	oauth = true,
	sessionClients = "",
	provider = true,
	dynamic = false,
	metadataOrigins = "",
	guests = false,
	/** The directory of an earlier harness: the same database, started again with other switches. */
	reopen = undefined as string | undefined,
} = {}) {
	vi.resetModules();
	const harness = ++harnesses;
	let devices = 0;
	let address = `198.51.${harness}.0`;
	vi.doMock("@tanstack/react-start/server", () => ({
		getRequestIP: () => address,
		getResponseHeader: () => undefined,
		setResponseHeader: () => undefined,
	}));
	// Every attempt to fetch a client's own description lands here; no test reaches a network.
	const fetched: unknown[] = [];
	vi.doMock("@better-auth/cimd/node", () => ({
		fetchClientMetadataResource: (...request: unknown[]) => {
			fetched.push(request);
			throw new Error("No network in tests");
		},
	}));
	const dir = reopen ?? mkdtempSync(join(tmpdir(), "ancharr-device-auth-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", "http://127.0.0.1:3077");
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_OAUTH_PROVIDER_AUTH", String(provider));
	vi.stubEnv("ANCHARR_DEVICE_AUTH_OAUTH", String(oauth));
	vi.stubEnv("ANCHARR_DEVICE_AUTH_SESSION_CLIENTS", sessionClients);
	vi.stubEnv("ANCHARR_BEARER_AUTH", String(Boolean(sessionClients)));
	vi.stubEnv("ANCHARR_OAUTH_DYNAMIC_REGISTRATION", String(dynamic));
	vi.stubEnv("ANCHARR_OAUTH_PUBLIC_REGISTRATION", String(dynamic));
	vi.stubEnv("ANCHARR_OAUTH_CLIENT_METADATA_ORIGINS", metadataOrigins);
	vi.stubEnv("ANCHARR_ANONYMOUS_AUTH", String(guests));

	const { sqlite, controlSqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const mod = await import("#/lib/better-auth.server");
	await mod.authReady;
	const origin = mod.authOrigin;
	const { Route: AuthRoute } = await import("#/routes/api.auth.$");
	const { Route: DeviceRoute } = await import("#/routes/device");
	const { Route: AdminRoute } = await import(
		"#/routes/api.admin.oauth-clients"
	);
	const { Route: ResourceRoute } = await import("#/routes/api.oauth.resource");
	const { Route: ConsentsRoute } = await import(
		"#/routes/api.account.oauth-consents"
	);
	const { Route: DiscoveryRoute } = await import(
		"#/routes/[.]well-known.oauth-authorization-server.api.auth"
	);

	if (!reopen) {
		const setup = await mod.handleSetup(
			new Request(`${origin}/api/setup`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					"Sec-Fetch-Site": "same-origin",
				},
				body: JSON.stringify({
					...owner,
					setupCode: readFileSync(join(dir, ".setup-code"), "utf8").trim(),
				}),
			}),
		);
		expect(setup.status).toBe(201);
	}

	function auth(
		path: string,
		{
			form,
			raw,
			body,
			cookie,
			headers = {},
		}: {
			form?: Record<string, string>;
			/** A form body exactly as sent, for fields a map cannot repeat. */
			raw?: string;
			body?: unknown;
			cookie?: string;
			headers?: Record<string, string>;
		} = {},
	): Promise<Response> {
		const all = new Headers(headers);
		if (cookie) all.set("Cookie", cookie);
		let payload: BodyInit | undefined;
		if (form || raw !== undefined) {
			all.set("Content-Type", "application/x-www-form-urlencoded");
			payload = raw ?? new URLSearchParams(form);
		} else if (body !== undefined) {
			all.set("Content-Type", "application/json");
			payload = JSON.stringify(body);
		}
		return callRoute(
			AuthRoute,
			new Request(`${origin}/api/auth${path}`, {
				method: payload ? "POST" : "GET",
				headers: all,
				body: payload,
			}),
		);
	}

	async function signIn(email: string, password: string): Promise<string> {
		const response = await auth("/sign-in/email", {
			body: { email, password },
			headers: { Origin: origin },
		});
		expect(response.status).toBe(200);
		return cookiesOf(response);
	}
	const ownerCookie = await signIn(owner.email, owner.password);
	const ownerId = (
		controlSqlite
			.prepare('SELECT id FROM "user" WHERE email = ?')
			.get(owner.email) as { id: string }
	).id;

	async function addUser(name: string) {
		const email = `${name}@example.test`;
		const password = `synthetic-${name}-passphrase-7`;
		const { user } = await mod.auth.api.createUser({
			body: { name, email, password, role: "user" },
		});
		return { id: user.id, cookie: await signIn(email, password) };
	}

	/** An owner adds an OAuth client; by default a public one for devices that may read the status resource. */
	async function provision(
		extra: Record<string, unknown> = {},
	): Promise<{ client_id: string; client_secret?: string }> {
		const response = await provisionRaw(extra);
		expect(response.status).toBe(201);
		return (await response.json()) as {
			client_id: string;
			client_secret?: string;
		};
	}
	function provisionRaw(extra: Record<string, unknown>): Promise<Response> {
		return callRoute(
			AdminRoute,
			new Request(`${origin}/api/admin/oauth-clients`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					"Sec-Fetch-Site": "same-origin",
					Cookie: ownerCookie,
				},
				body: JSON.stringify({
					client_name: "Hall display",
					token_endpoint_auth_method: "none",
					grant_types: [deviceCodeGrantType, "refresh_token"],
					resources: [`${origin}/api/oauth/resource`],
					scope: "openid offline_access ancharr:read",
					...extra,
				}),
			}),
		);
	}

	/** A device asking for a code. Each asks from its own address, as devices in different homes do. */
	const requestCode = (form: Record<string, string>) => {
		address = `198.51.${harness}.${++devices}`;
		return auth("/device/code", { form });
	};

	const requestRaw = (raw: string, headers: Record<string, string> = {}) => {
		address = `198.51.${harness}.${++devices}`;
		return auth("/device/code", { raw, headers });
	};

	async function start(form: Record<string, string>): Promise<DeviceGrant> {
		const response = await requestCode(form);
		expect(response.status).toBe(200);
		return (await response.json()) as DeviceGrant;
	}

	/** A device asking the OAuth token endpoint, or the session endpoint, for what its code became. */
	const poll = (
		grant: DeviceGrant,
		clientId: string,
		path: "/oauth2/token" | "/device/token" = "/oauth2/token",
		extra: Record<string, string> = {},
	) =>
		auth(path, {
			form: {
				grant_type: deviceCodeGrantType,
				device_code: grant.device_code,
				client_id: clientId,
				...extra,
			},
		});

	const errorOf = async (response: Response) =>
		((await response.json()) as OAuthError).error;

	const row = (grant: DeviceGrant) =>
		controlSqlite
			.prepare("SELECT * FROM deviceCode WHERE deviceCode = ?")
			.get(grant.device_code) as
			| {
					status: string;
					userId: string | null;
					pollingInterval: number;
					expiresAt: string | number;
			  }
			| undefined;

	/** Moves the device's last accepted poll into the past, as if it had waited that long. */
	function waited(grant: DeviceGrant, seconds: number): void {
		const at = Date.now() - seconds * 1000;
		const stored = controlSqlite
			.prepare("SELECT typeof(expiresAt) AS kind FROM deviceCode")
			.get() as { kind: string };
		controlSqlite
			.prepare("UPDATE deviceCode SET lastPolledAt = ? WHERE deviceCode = ?")
			.run(
				stored.kind === "text" ? new Date(at).toISOString() : at,
				grant.device_code,
			);
	}

	function expire(grant: DeviceGrant): void {
		const at = Date.now() - 1000;
		controlSqlite
			.prepare("UPDATE deviceCode SET expiresAt = ? WHERE deviceCode = ?")
			.run(
				typeof row(grant)?.expiresAt === "string"
					? new Date(at).toISOString()
					: at,
				grant.device_code,
			);
	}

	/** The approval page as a signed-in person's browser opens it. */
	function page(userCode?: string, cookie = ownerCookie): Promise<Response> {
		const url = new URL(`${origin}/device`);
		if (userCode !== undefined) url.searchParams.set("user_code", userCode);
		return callRoute(
			DeviceRoute,
			new Request(url, { headers: cookie ? { Cookie: cookie } : {} }),
		);
	}

	/** The page's own form, posted by the same browser. */
	function decide(
		grant: DeviceGrant,
		accept: boolean,
		{
			cookie = ownerCookie,
			confirm = accept,
			headers = { Origin: origin },
			extra = {},
		}: {
			cookie?: string;
			confirm?: boolean;
			headers?: Record<string, string>;
			extra?: Record<string, string>;
		} = {},
	): Promise<Response> {
		return callRoute(
			DeviceRoute,
			new Request(`${origin}/device`, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Cookie: cookie,
					...headers,
				},
				body: new URLSearchParams({
					user_code: grant.user_code,
					accept: String(accept),
					...(confirm ? { confirm: "1" } : {}),
					...extra,
				}),
			}),
		);
	}

	const resource = (accessToken: string) =>
		callRoute(
			ResourceRoute,
			new Request(`${origin}/api/oauth/resource`, {
				headers: { Authorization: `Bearer ${accessToken}` },
			}),
		);

	const audited = (action: string) =>
		controlSqlite
			.prepare(
				"SELECT target, user_id AS userId FROM audit_log WHERE action = ? ORDER BY id",
			)
			.all(action) as { target: string; userId: string }[];

	const statusResource = `${origin}/api/oauth/resource`;
	const statusRequest = (clientId: string, scope = "openid ancharr:read") => ({
		client_id: clientId,
		scope,
		resource: statusResource,
	});

	return {
		mod,
		origin,
		dir,
		signIn,
		db: controlSqlite,
		ownerCookie,
		ownerId,
		AuthRoute,
		ConsentsRoute,
		DiscoveryRoute,
		auth,
		addUser,
		provision,
		provisionRaw,
		requestCode,
		requestRaw,
		fetched,
		start,
		poll,
		errorOf,
		row,
		waited,
		expire,
		page,
		decide,
		resource,
		audited,
		statusResource,
		statusRequest,
	};
}

it("names what an approved code may become, and refuses half a configuration", () => {
	expect(readDeviceAuthorizationConfig({})).toEqual({
		sessionClients: [],
		oauth: false,
		enabled: false,
	});
	expect(
		readDeviceAuthorizationConfig({
			ANCHARR_OAUTH_PROVIDER_AUTH: "true",
			ANCHARR_DEVICE_AUTH_OAUTH: "true",
			ANCHARR_BEARER_AUTH: "true",
			ANCHARR_DEVICE_AUTH_SESSION_CLIENTS: "hall-display, kitchen.panel",
		}),
	).toEqual({
		sessionClients: ["hall-display", "kitchen.panel"],
		oauth: true,
		enabled: true,
	});
	expect(() =>
		readDeviceAuthorizationConfig({ ANCHARR_DEVICE_AUTH_OAUTH: "true" }),
	).toThrow("requires ANCHARR_OAUTH_PROVIDER_AUTH=true");
	expect(() =>
		readDeviceAuthorizationConfig({
			ANCHARR_DEVICE_AUTH_SESSION_CLIENTS: "hall-display",
		}),
	).toThrow("requires ANCHARR_BEARER_AUTH=true");
	for (const names of [
		"ab",
		"https://client.example.test",
		"a b c",
		"x,x-1,x-1",
	])
		expect(() =>
			readDeviceAuthorizationConfig({
				ANCHARR_BEARER_AUTH: "true",
				ANCHARR_DEVICE_AUTH_SESSION_CLIENTS: names,
			}),
		).toThrow("ANCHARR_DEVICE_AUTH_SESSION_CLIENTS");
	// People type codes with spaces, hyphens and small letters; nothing else is ever looked up.
	expect(normalizeUserCode(" abcd-efgh ")).toBe("ABCDEFGH");
	for (const junk of ["", "ABCDEFG", "ABCDEFGHJ", "ABCD0FGH", "ABCD'--H"])
		expect(normalizeUserCode(junk)).toBeUndefined();
});

it("stays closed until an owner turns it on", async () => {
	const h = await openDevices({ oauth: false });
	expect(h.mod.deviceAuthorizationConfig.enabled).toBe(false);
	expect((await h.requestCode({ client_id: "anything" })).status).toBe(404);
	expect((await h.auth("/device/token", { form: {} })).status).toBe(404);
	const closed = await h.page("ABCDEFGH");
	expect(closed.status).toBe(404);
	expect(await closed.text()).toContain("Not found");
	// The provider itself does not know the grant, so no client can be given it either.
	expect((await h.provisionRaw({})).status).toBe(400);
	const discovery = (await (
		await callRoute(
			h.DiscoveryRoute,
			new Request(
				`${h.origin}/.well-known/oauth-authorization-server/api/auth`,
			),
		)
	).json()) as {
		device_authorization_endpoint?: string;
		grant_types_supported: string[];
	};
	expect(discovery.device_authorization_endpoint).toBeUndefined();
	expect(discovery.grant_types_supported).not.toContain(deviceCodeGrantType);
	expect(
		h.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'deviceCode'").get(),
	).toBeUndefined();
});

it("takes a limited-input device from a code, through an accessible approval page, to scoped tokens", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const discovery = (await (
		await callRoute(
			h.DiscoveryRoute,
			new Request(
				`${h.origin}/.well-known/oauth-authorization-server/api/auth`,
			),
		)
	).json()) as {
		device_authorization_endpoint: string;
		grant_types_supported: string[];
	};
	expect(discovery.device_authorization_endpoint).toBe(
		`${h.origin}/api/auth/device/code`,
	);
	expect(discovery.grant_types_supported).toContain(deviceCodeGrantType);

	const asked = await h.requestCode(
		h.statusRequest(client.client_id, "openid ancharr:read offline_access"),
	);
	expect(asked.status).toBe(200);
	expect(asked.headers.get("cache-control")).toBe("no-store");
	const grant = (await asked.json()) as DeviceGrant;
	expect(grant).toMatchObject({
		verification_uri: `${h.origin}/device`,
		verification_uri_complete: `${h.origin}/device?user_code=${grant.user_code}`,
		expires_in: 900,
		interval: 5,
	});
	expect(grant.user_code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
	expect(grant.device_code).toHaveLength(40);
	expect(await h.errorOf(await h.poll(grant, client.client_id))).toBe(
		"authorization_pending",
	);

	// The page a person reaches by hand: one labelled field, described, on a page that loads nothing.
	const entry = await h.page();
	expect(entry.status).toBe(200);
	expect(entry.headers.get("cache-control")).toBe("no-store");
	expect(entry.headers.get("content-security-policy")).toContain(
		"default-src 'none'",
	);
	expect(entry.headers.get("content-security-policy")).toContain(
		"frame-ancestors 'none'",
	);
	const entryHtml = await entry.text();
	expect(entryHtml).toContain('<html lang="en">');
	expect(entryHtml).toContain('<h1 id="device-heading">Connect a device</h1>');
	expect(entryHtml).toContain(
		'<label class="wide" for="user-code">Code from your device</label>',
	);
	expect(entryHtml).toContain('id="user-code" name="user_code" type="text"');
	expect(entryHtml).toContain('aria-describedby="code-help"');
	expect(entryHtml).not.toContain("aria-invalid");

	// The link from the device shows the request. It decides nothing.
	const review = await h.page(
		`${grant.user_code.slice(0, 4).toLowerCase()}-${grant.user_code.slice(4)}`,
	);
	expect(review.status).toBe(200);
	const reviewHtml = await review.text();
	expect(reviewHtml).toContain(
		"<h1>Connect “Hall display” to your Ancharr account?</h1>",
	);
	expect(reviewHtml).toContain(
		`<p class="code">${grant.user_code.slice(0, 4)}-${grant.user_code.slice(4)}</p>`,
	);
	expect(reviewHtml).toContain("This code works for about 15 more minutes.");
	expect(reviewHtml).toContain("start again on the device to get a new one");
	expect(reviewHtml).toContain("<code>ancharr:read</code>");
	expect(reviewHtml).toContain(
		"Keep this access while you are away, until it is revoked",
	);
	expect(reviewHtml).toContain(`<code>${h.statusResource}</code>`);
	expect(reviewHtml).toContain("Read-only boundary.");
	expect(reviewHtml).not.toContain("A full sign-in");
	expect(reviewHtml).toContain(`Signed in as ${owner.email}`);
	expect(reviewHtml).toContain(
		'<label class="wide" for="confirm"><input id="confirm" type="checkbox" name="confirm" value="1" required>',
	);
	expect(reviewHtml).toContain(
		'<button type="submit" name="accept" value="false" formnovalidate>Deny</button>',
	);
	expect(reviewHtml).toContain(
		'<button type="submit" name="accept" value="true">Approve</button>',
	);
	expect(h.row(grant)).toMatchObject({ status: "pending", userId: h.ownerId });

	const approved = await h.decide(grant, true);
	expect(approved.status).toBe(200);
	const approvedHtml = await approved.text();
	expect(approvedHtml).toContain('role="status"');
	expect(approvedHtml).toContain("Approved");
	expect(h.row(grant)?.status).toBe("approved");
	expect(h.audited("device_authorization.approve")).toEqual([
		{ target: client.client_id, userId: h.ownerId },
	]);
	const consents = async () =>
		(
			(await (
				await callRoute(
					h.ConsentsRoute,
					new Request(`${h.origin}/api/account/oauth-consents`, {
						headers: { Cookie: h.ownerCookie },
					}),
				)
			).json()) as {
				consents: {
					client_id: string;
					scopes: string[];
					active_token_count: number;
				}[];
			}
		).consents;
	// What the person allowed is theirs to see and end at once; nothing has been issued yet.
	expect(await consents()).toMatchObject([
		{
			client_id: client.client_id,
			scopes: ["openid", "ancharr:read", "offline_access"],
			active_token_count: 0,
		},
	]);

	h.waited(grant, 6);
	const issued = await h.poll(grant, client.client_id);
	expect(issued.status).toBe(200);
	expect(issued.headers.get("cache-control")).toBe("no-store");
	const tokens = (await issued.json()) as TokenSet;
	expect(tokens.token_type).toBe("Bearer");
	// Exactly what the person approved: no more, and for this resource.
	const approvedScopes = ["ancharr:read", "offline_access", "openid"];
	expect(tokens.scope.split(" ").sort()).toEqual(approvedScopes);
	expect(tokens.id_token).toBeTruthy();
	expect(tokens.refresh_token).toBeTruthy();
	const claims = jwtClaims(tokens.access_token);
	expect(claims).toMatchObject({ sub: h.ownerId, azp: client.client_id });
	expect(String(claims.scope).split(" ").sort()).toEqual(approvedScopes);
	expect([claims.aud].flat()).toContain(h.statusResource);
	expect([claims.aud].flat()).not.toContain(`${h.origin}/mcp`);
	expect(claims.ancharr_grant).toMatch(/^device:/);
	// Not a session: it names none, and it opens only the resource it was issued for.
	expect(claims.sid).toBeUndefined();
	expect((await h.resource(tokens.access_token)).status).toBe(200);
	expect(
		(
			await h.auth("/get-session", {
				headers: { Authorization: `Bearer ${tokens.access_token}` },
			})
		).status,
	).toBe(403);
	expect((await consents())[0].active_token_count).toBeGreaterThan(0);

	// A code is spent once.
	expect(await h.errorOf(await h.poll(grant, client.client_id))).toBe(
		"invalid_grant",
	);
	expect(h.row(grant)).toBeUndefined();

	// The refresh token belongs to the same approval, and ends with it.
	const refreshed = await h.auth("/oauth2/token", {
		form: {
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token ?? "",
			client_id: client.client_id,
			resource: h.statusResource,
		},
	});
	expect(refreshed.status).toBe(200);
	const renewed = (await refreshed.json()) as TokenSet;
	expect(jwtClaims(renewed.access_token).ancharr_grant).toBe(
		claims.ancharr_grant,
	);
	expect((await h.resource(renewed.access_token)).status).toBe(200);
	const ended = await callRoute(
		h.ConsentsRoute,
		new Request(`${h.origin}/api/account/oauth-consents`, {
			method: "DELETE",
			headers: {
				"Content-Type": "application/json",
				Origin: h.origin,
				"Sec-Fetch-Site": "same-origin",
				Cookie: h.ownerCookie,
			},
			body: JSON.stringify({ client_id: client.client_id }),
		}),
	);
	expect(ended.status).toBe(200);
	expect((await h.resource(renewed.access_token)).status).toBe(401);
	expect(
		(
			await h.auth("/oauth2/token", {
				form: {
					grant_type: "refresh_token",
					refresh_token: renewed.refresh_token ?? "",
					client_id: client.client_id,
					resource: h.statusResource,
				},
			})
		).ok,
	).toBe(false);
});

it("gives a denied device nothing", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const grant = await h.start(h.statusRequest(client.client_id));
	expect((await h.page(grant.user_code)).status).toBe(200);
	// Denying needs no tick in the box.
	const denied = await h.decide(grant, false);
	expect(denied.status).toBe(200);
	expect(await denied.text()).toContain("Nothing was shared with the device.");
	expect(h.row(grant)?.status).toBe("denied");
	expect(h.audited("device_authorization.deny")).toEqual([
		{ target: client.client_id, userId: h.ownerId },
	]);
	// A decision is final: the same code cannot be approved afterwards.
	expect((await h.decide(grant, true)).status).toBe(400);
	const refused = await h.poll(grant, client.client_id);
	expect(refused.status).toBe(400);
	expect(await h.errorOf(refused)).toBe("access_denied");
	expect(await h.errorOf(await h.poll(grant, client.client_id))).toBe(
		"invalid_grant",
	);
	expect(h.db.prepare("SELECT 1 FROM oauthConsent").get()).toBeUndefined();
	expect(
		h.db.prepare("SELECT 1 FROM ancharr_oauth_code_grants").get(),
	).toBeUndefined();
});

it("lets a code run out, before or after approval", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const unapproved = await h.start(h.statusRequest(client.client_id));
	h.expire(unapproved);
	// The page says so in the field's own error, and points to a new code.
	const late = await h.page(unapproved.user_code);
	expect(late.status).toBe(400);
	const lateHtml = await late.text();
	expect(lateHtml).toContain('<p id="code-error" role="alert">');
	expect(lateHtml).toContain("start again on the device to get a new one");
	expect(lateHtml).toContain('aria-describedby="code-help code-error"');
	expect(lateHtml).toContain('aria-invalid="true"');
	expect((await h.decide(unapproved, true)).status).toBe(400);
	expect(await h.errorOf(await h.poll(unapproved, client.client_id))).toBe(
		"expired_token",
	);

	const approved = await h.start(h.statusRequest(client.client_id));
	expect((await h.page(approved.user_code)).status).toBe(200);
	expect((await h.decide(approved, true)).status).toBe(200);
	h.expire(approved);
	const expired = await h.poll(approved, client.client_id);
	expect(expired.status).toBe(400);
	expect(await h.errorOf(expired)).toBe("expired_token");
	expect(h.row(approved)).toBeUndefined();
});

it("makes a device that polls too fast wait longer each time, and limits how many codes an address may ask for", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const grant = await h.start(h.statusRequest(client.client_id));
	const answer = async () => h.errorOf(await h.poll(grant, client.client_id));
	expect(await answer()).toBe("authorization_pending");
	expect(h.row(grant)?.pollingInterval).toBe(5000);
	// At once again: slow down, and from now on five seconds more.
	expect(await answer()).toBe("slow_down");
	expect(h.row(grant)?.pollingInterval).toBe(10_000);
	// Six seconds would have been enough before; it no longer is.
	h.waited(grant, 6);
	expect(await answer()).toBe("slow_down");
	expect(h.row(grant)?.pollingInterval).toBe(15_000);
	h.waited(grant, 16);
	expect(await answer()).toBe("authorization_pending");
	// However often it is told, a device never has to wait more than a minute.
	for (let hurried = 0; hurried < 12; hurried++) await answer();
	expect(h.row(grant)?.pollingInterval).toBe(60_000);
	// An approval does not excuse the wait either.
	expect((await h.page(grant.user_code)).status).toBe(200);
	expect((await h.decide(grant, true)).status).toBe(200);
	expect(await answer()).toBe("slow_down");
	h.waited(grant, 61);
	expect((await h.poll(grant, client.client_id)).status).toBe(200);

	// Six codes a minute for one address; the next request waits.
	const again = () =>
		h.auth("/device/code", { form: h.statusRequest(client.client_id) });
	for (let asked = 1; asked < 6; asked++)
		expect((await again()).status).toBe(200);
	const flooded = await again();
	expect(flooded.status).toBe(429);
	expect(Number(flooded.headers.get("retry-after"))).toBeGreaterThan(0);
});

it("gives codes only to device clients an owner added, for what each may ask", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const browserOnly = await h.provision({
		client_name: "Browser application",
		token_endpoint_auth_method: "client_secret_post",
		grant_types: ["authorization_code", "refresh_token"],
		redirect_uris: ["https://client.example.test/oauth/callback"],
	});
	const refusals: [Record<string, string>, string | undefined][] = [
		[{ scope: "openid" }, "invalid_request"],
		[{ client_id: "never-registered", scope: "openid" }, "invalid_client"],
		// An owner's client that was not added for devices, even when it proves who it is.
		[
			{
				...h.statusRequest(browserOnly.client_id),
				client_secret: browserOnly.client_secret ?? "",
			},
			"unauthorized_client",
		],
		[
			{ client_id: "https://client.example.test/app.json", scope: "openid" },
			"invalid_client",
		],
		// A device never chooses whose approval it gets.
		[
			{ ...h.statusRequest(client.client_id), user_id: h.ownerId },
			"invalid_request",
		],
		[{ client_id: client.client_id }, "invalid_scope"],
		[h.statusRequest(client.client_id, "openid profile"), "invalid_scope"],
		[
			h.statusRequest(client.client_id, "openid ancharr:mcp:read"),
			"invalid_scope",
		],
		[
			// A resource this client was never linked to.
			{
				client_id: client.client_id,
				scope: "openid",
				resource: `${h.origin}/mcp`,
			},
			undefined,
		],
	];
	for (const [form, error] of refusals) {
		const response = await h.requestCode(form);
		expect([response.status, form]).toEqual([400, form]);
		if (error) expect([await h.errorOf(response), form]).toEqual([error, form]);
	}
	expect(h.db.prepare("SELECT 1 FROM deviceCode").get()).toBeUndefined();
	// A device client is never trusted without asking the person.
	const trusted = await h.provisionRaw({
		token_endpoint_auth_method: "client_secret_post",
		resources: [],
		scope: "openid",
		skip_consent: true,
	});
	expect(trusted.status).toBe(400);
});

it("keeps a code with the client it was given to, and ends it with that client", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const other = await h.provision({ client_name: "Other display" });
	const secret = await h.provision({
		client_name: "Kiosk",
		token_endpoint_auth_method: "client_secret_post",
	});
	// A client with a secret proves itself when it asks and when it collects.
	const unproven = await h.requestCode(h.statusRequest(secret.client_id));
	expect(await h.errorOf(unproven)).toBe("invalid_client");
	const wrong = await h.requestCode({
		...h.statusRequest(secret.client_id),
		client_secret: "not-the-secret",
	});
	expect(wrong.ok).toBe(false);
	expect(await h.errorOf(wrong)).toBe("invalid_client");
	expect(h.db.prepare("SELECT 1 FROM deviceCode").get()).toBeUndefined();
	const kiosk = await h.start({
		...h.statusRequest(secret.client_id),
		client_secret: secret.client_secret ?? "",
	});
	expect((await h.page(kiosk.user_code)).status).toBe(200);
	expect((await h.decide(kiosk, true)).status).toBe(200);
	expect(await h.errorOf(await h.poll(kiosk, secret.client_id))).toBe(
		"invalid_client",
	);
	expect(await h.errorOf(await h.poll(kiosk, client.client_id))).toBe(
		"invalid_grant",
	);
	expect(
		(
			await h.poll(kiosk, secret.client_id, "/oauth2/token", {
				client_secret: secret.client_secret ?? "",
			})
		).status,
	).toBe(200);

	const grant = await h.start(h.statusRequest(client.client_id));
	expect((await h.page(grant.user_code)).status).toBe(200);
	expect((await h.decide(grant, true)).status).toBe(200);
	const stolen = await h.poll(grant, other.client_id);
	expect(stolen.status).toBe(400);
	expect(await h.errorOf(stolen)).toBe("invalid_grant");
	// The owner disables the client between approval and collection.
	const disabled = await callRoute(
		(await import("#/routes/api.admin.oauth-clients")).Route,
		new Request(`${h.origin}/api/admin/oauth-clients`, {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Origin: h.origin,
				"Sec-Fetch-Site": "same-origin",
				Cookie: h.ownerCookie,
			},
			body: JSON.stringify({ client_id: client.client_id }),
		}),
	);
	expect(disabled.status).toBe(200);
	expect((await h.poll(grant, client.client_id)).status).toBe(400);
	expect(
		await h.errorOf(await h.requestCode(h.statusRequest(client.client_id))),
	).toBe("invalid_client");
});

it("keeps a device sign-in and scoped OAuth tokens apart", async () => {
	const h = await openDevices({ sessionClients: "hall-display" });
	const client = await h.provision();
	// A sign-in has no scopes to pretend with.
	for (const extra of [
		{ scope: "openid" },
		{ resource: h.statusResource },
	] as Record<string, string>[]) {
		const scoped = await h.requestCode({ client_id: "hall-display", ...extra });
		expect(scoped.status).toBe(400);
		expect(await h.errorOf(scoped)).toBe("invalid_scope");
	}
	expect(
		await h.errorOf(await h.requestCode({ client_id: "kitchen-display" })),
	).toBe("invalid_client");

	const signIn = await h.start({ client_id: "hall-display" });
	const review = await h.page(signIn.user_code);
	expect(review.status).toBe(200);
	const reviewHtml = await review.text();
	expect(reviewHtml).toContain(
		"Connect “hall-display” to your Ancharr account?",
	);
	expect(reviewHtml).toContain("<strong>A full sign-in.</strong>");
	expect(reviewHtml).toContain("can do everything you can do in Ancharr");
	expect(reviewHtml).not.toContain("It asks to");

	// Handing out a session takes a recent sign-in.
	const { createdAt } = h.db
		.prepare("SELECT createdAt FROM session WHERE userId = ?")
		.get(h.ownerId) as { createdAt: string | number };
	const twoDaysAgo = Date.now() - 2 * 86_400_000;
	h.db
		.prepare("UPDATE session SET createdAt = ? WHERE userId = ?")
		.run(
			typeof createdAt === "string"
				? new Date(twoDaysAgo).toISOString()
				: twoDaysAgo,
			h.ownerId,
		);
	const stale = await h.decide(signIn, true);
	expect(stale.status).toBe(403);
	expect(await stale.text()).toContain("Sign in again first");
	expect(h.row(signIn)?.status).toBe("pending");
	h.db
		.prepare("UPDATE session SET createdAt = ? WHERE userId = ?")
		.run(createdAt, h.ownerId);
	expect((await h.decide(signIn, true)).status).toBe(200);
	// A session code records no OAuth consent and no OAuth grant.
	expect(h.db.prepare("SELECT 1 FROM oauthConsent").get()).toBeUndefined();
	expect(
		h.db.prepare("SELECT 1 FROM ancharr_oauth_code_grants").get(),
	).toBeUndefined();

	// The OAuth token endpoint never turns it into tokens, whoever asks.
	expect(
		await h.errorOf(await h.poll(signIn, "hall-display", "/oauth2/token")),
	).toBe("invalid_client");
	const crossed = await h.poll(signIn, client.client_id, "/oauth2/token");
	expect(crossed.status).toBe(400);
	expect(await h.errorOf(crossed)).toBe("invalid_grant");
	expect(h.row(signIn)?.status).toBe("approved");
	const session = await h.poll(signIn, "hall-display", "/device/token");
	expect(session.status).toBe(200);
	const output = (await session.json()) as TokenSet;
	expect(output).toMatchObject({ token_type: "Bearer", scope: "" });
	expect(output.refresh_token).toBeUndefined();
	expect(output.id_token).toBeUndefined();
	// It is the person's session, and no OAuth access token.
	const who = await h.auth("/get-session", {
		headers: { Authorization: `Bearer ${output.access_token}` },
	});
	expect(who.status).toBe(200);
	expect(((await who.json()) as { user: { id: string } }).user.id).toBe(
		h.ownerId,
	);
	expect((await h.resource(output.access_token)).status).toBe(401);

	// And a registered client's code never becomes a session.
	const scoped = await h.start(h.statusRequest(client.client_id));
	expect((await h.page(scoped.user_code)).status).toBe(200);
	expect((await h.decide(scoped, true)).status).toBe(200);
	expect(
		await h.errorOf(await h.poll(scoped, client.client_id, "/device/token")),
	).toBe("invalid_grant");
	const sessions = () =>
		h.db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number };
	const before = sessions().n;
	const asSession = await h.poll(scoped, "hall-display", "/device/token");
	expect(asSession.status).toBe(400);
	expect(await h.errorOf(asSession)).toBe("invalid_grant");
	expect(sessions().n).toBe(before);
	expect((await h.poll(scoped, client.client_id)).status).toBe(200);

	// With only the OAuth switch on, the session endpoint does not exist.
	const oauthOnly = await openDevices();
	expect(
		(
			await oauthOnly.auth("/device/token", {
				form: {
					grant_type: deviceCodeGrantType,
					device_code: "x",
					client_id: "hall-display",
				},
			})
		).status,
	).toBe(404);
	expect(
		await oauthOnly.errorOf(
			await oauthOnly.requestCode({ client_id: "hall-display" }),
		),
	).toBe("invalid_client");
});

it("signs a listed device in without the OAuth provider", async () => {
	const h = await openDevices({
		provider: false,
		oauth: false,
		sessionClients: "hall-display",
	});
	expect(
		await h.errorOf(await h.requestCode({ client_id: "someone-else" })),
	).toBe("invalid_client");
	const grant = await h.start({ client_id: "hall-display" });
	expect((await h.page(grant.user_code)).status).toBe(200);
	expect((await h.decide(grant, true)).status).toBe(200);
	h.waited(grant, 6);
	const session = await h.poll(grant, "hall-display", "/device/token");
	expect(session.status).toBe(200);
	expect(
		(await h.auth("/oauth2/token", { form: { grant_type: "x" } })).status,
	).toBe(404);
});

it("lets nobody be tricked or bypassed into approving a code", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const grant = await h.start(h.statusRequest(client.client_id));

	// A signed-out visitor is asked to sign in, and the code stays unclaimed.
	const signedOut = await h.page(grant.user_code, "");
	expect(signedOut.status).toBe(401);
	expect(await signedOut.text()).toContain("Sign in first");
	expect(h.row(grant)).toMatchObject({ status: "pending", userId: null });

	// Better Auth's own review and decision endpoints are not served at all.
	for (const [path, body] of [
		[`/device?user_code=${grant.user_code}`, undefined],
		["/device/approve", { userCode: grant.user_code }],
		["/device/deny", { userCode: grant.user_code }],
	] as const)
		expect(
			(
				await h.auth(path, {
					body,
					cookie: h.ownerCookie,
					headers: { Origin: h.origin },
				})
			).status,
		).toBe(404);

	// Opening the link is not approving: that takes the tick, the page's own form and its origin.
	expect((await h.page(grant.user_code)).status).toBe(200);
	const unticked = await h.decide(grant, true, { confirm: false });
	expect(unticked.status).toBe(400);
	const untickedHtml = await unticked.text();
	expect(untickedHtml).toContain('<p id="confirm-error" role="alert">');
	expect(untickedHtml).toContain(
		'required aria-invalid="true" aria-describedby="confirm-error"',
	);
	for (const headers of [
		{ Origin: "https://evil.example.test" },
		{ Origin: h.origin, "Sec-Fetch-Site": "cross-site" },
		{},
	] as Record<string, string>[])
		expect((await h.decide(grant, true, { headers })).status).toBe(403);
	expect(h.row(grant)?.status).toBe("pending");

	// Whoever opened a code first holds it: another account can neither see nor decide it.
	const other = await h.addUser("bystander");
	expect((await h.page(grant.user_code, other.cookie)).status).toBe(400);
	for (const accept of [true, false])
		expect(
			(await h.decide(grant, accept, { cookie: other.cookie })).status,
		).toBe(400);
	expect(h.row(grant)).toMatchObject({ status: "pending", userId: h.ownerId });

	// An administrator viewing someone's account cannot connect a device to it.
	const fresh = await h.start(h.statusRequest(client.client_id));
	h.db
		.prepare("UPDATE session SET impersonatedBy = ? WHERE userId = ?")
		.run(h.ownerId, other.id);
	const impersonated = await h.page(fresh.user_code, other.cookie);
	expect(impersonated.status).toBe(403);
	expect(await impersonated.text()).toContain(
		"An administrator viewing another account cannot connect devices to it.",
	);
	expect(h.row(fresh)?.userId).toBeNull();
	h.db
		.prepare("UPDATE session SET impersonatedBy = NULL WHERE userId = ?")
		.run(other.id);

	// Ten wrong codes a minute for one account, then even a right one waits.
	for (let guess = 3; guess < 10; guess++)
		expect((await h.page("ABCDEFGH", other.cookie)).status).toBe(400);
	const limited = await h.page(fresh.user_code, other.cookie);
	expect(limited.status).toBe(429);
	expect(await limited.text()).toContain("Too many attempts");
	expect(h.row(fresh)?.userId).toBeNull();

	// "Sign out everywhere" after a mistaken approval also ends that approval.
	expect((await h.decide(grant, true)).status).toBe(200);
	expect(
		(
			await h.auth("/revoke-other-sessions", {
				body: {},
				cookie: h.ownerCookie,
				headers: { Origin: h.origin },
			})
		).status,
	).toBe(200);
	const ended = await h.poll(grant, client.client_id);
	expect(ended.status).toBe(400);
	expect(await h.errorOf(ended)).toBe("invalid_grant");

	// So does losing the account between approving and the device collecting.
	const leaver = await h.addUser("leaver");
	const theirs = await h.start(h.statusRequest(client.client_id));
	expect((await h.page(theirs.user_code, leaver.cookie)).status).toBe(200);
	expect((await h.decide(theirs, true, { cookie: leaver.cookie })).status).toBe(
		200,
	);
	expect(
		(
			await h.auth("/admin/ban-user", {
				body: { userId: leaver.id },
				cookie: h.ownerCookie,
				headers: { Origin: h.origin },
			})
		).status,
	).toBe(200);
	// The ban itself ends the code; the device then holds nothing worth polling with.
	expect(h.row(theirs)).toBeUndefined();
	const banned = await h.poll(theirs, client.client_id);
	expect(banned.status).toBe(400);
	expect(await h.errorOf(banned)).toBe("invalid_grant");
});

it("binds MCP access from a device to the organization open at approval", async () => {
	const h = await openDevices();
	const mcp = `${h.origin}/mcp`;
	const client = await h.provision({
		client_name: "Workshop agent",
		resources: [mcp],
		scope: "ancharr:mcp:read ancharr:mcp:propose",
	});
	const grant = await h.start({
		client_id: client.client_id,
		scope: "ancharr:mcp:read ancharr:mcp:propose",
		resource: mcp,
	});
	const review = await h.page(grant.user_code);
	expect(review.status).toBe(200);
	const reviewHtml = await review.text();
	expect(reviewHtml).toContain("Approval boundary.");
	expect(reviewHtml).toContain("Organization: <strong>");
	const organization = /name="organization" value="([^"]+)"/.exec(
		reviewHtml,
	)?.[1];
	expect(organization).toBeTruthy();
	// The form names the organization the person saw; any other answer is refused.
	const moved = await h.decide(grant, true, {
		extra: { organization: "another-organization" },
	});
	expect(moved.status).toBe(409);
	expect(h.row(grant)?.status).toBe("pending");
	// Someone who does not manage the organization cannot open its MCP server to a device.
	const member = await h.addUser("member");
	const theirs = await h.start({
		client_id: client.client_id,
		scope: "ancharr:mcp:read",
		resource: mcp,
	});
	expect((await h.page(theirs.user_code, member.cookie)).status).toBe(403);

	expect(
		(
			await h.decide(grant, true, {
				extra: { organization: organization ?? "" },
			})
		).status,
	).toBe(200);
	const issued = await h.poll(grant, client.client_id);
	expect(issued.status).toBe(200);
	const tokens = (await issued.json()) as TokenSet;
	const claims = jwtClaims(tokens.access_token);
	expect([claims.aud].flat()).toEqual([mcp]);
	expect(String(claims.scope).split(" ").sort()).toEqual([
		"ancharr:mcp:propose",
		"ancharr:mcp:read",
	]);
	const { readMcpGrant } = await import("#/lib/oauth-grants.server");
	expect(readMcpGrant(h.db, claims)).toMatchObject({
		userId: h.ownerId,
		organizationId: organization,
	});
});

it("records a decision about a device in the organization it is for", async () => {
	const h = await openDevices();
	const { closeOrganization, runInOrganization, sqlite } = await import("#/db");
	const created = await h.auth("/organization/create", {
		body: { name: "Cabin", slug: "cabin" },
		cookie: h.ownerCookie,
		headers: { Origin: h.origin, "X-Ancharr-Expected-Organization": "home" },
	});
	expect(created.status).toBe(200);
	const { id: cabin } = (await created.json()) as { id: string };
	onTestFinished(() => closeOrganization(cabin));
	const mcp = `${h.origin}/mcp`;
	const client = await h.provision({
		client_name: "Cabin agent",
		resources: [mcp],
		scope: "ancharr:mcp:read",
	});
	for (const [accept, action] of [
		[true, "device_authorization.approve"],
		[false, "device_authorization.deny"],
	] as const) {
		const grant = await h.start({
			client_id: client.client_id,
			scope: "ancharr:mcp:read",
			resource: mcp,
		});
		expect(
			(await h.decide(grant, accept, { extra: { organization: cabin } }))
				.status,
		).toBe(200);
		expect(
			runInOrganization(cabin, () =>
				sqlite
					.prepare(
						"SELECT target, user_id AS userId FROM audit_log WHERE action = ?",
					)
					.all(action),
			),
		).toEqual([{ target: client.client_id, userId: h.ownerId }]);
		expect(h.audited(action)).toEqual([]);
	}

	// Deleted while the decision was under way: the row goes to the default log and names it.
	const late = await h.start({
		client_id: client.client_id,
		scope: "ancharr:mcp:read",
		resource: mcp,
	});
	closeOrganization(cabin);
	expect(
		(await h.decide(late, true, { extra: { organization: cabin } })).status,
	).toBe(200);
	expect(h.audited("device_authorization.approve")).toEqual([
		expect.objectContaining({
			target: `${client.client_id} (unavailable organization ${cabin})`,
		}),
	]);
});

const enc = encodeURIComponent;
const formRequest = (
	raw: string,
	contentType = "application/x-www-form-urlencoded",
) =>
	readDeviceRequest(
		new Request("http://localhost:3077/api/auth/device/code", {
			method: "POST",
			headers: { "Content-Type": contentType },
			body: raw,
		}),
		// What a form parser that keeps the last value of a repeated field would hand on.
		Object.fromEntries(new URLSearchParams(raw)),
	);
const refusedAs = (error: string) => ({ body: { error } });
/** What a policy check refuses with, or undefined when it lets the request through. */
function refusalOf(check: () => void): string | undefined {
	try {
		check();
	} catch (error) {
		const { body } = error as {
			body?: { error?: string; error_description?: string };
		};
		return `${body?.error}: ${body?.error_description}`;
	}
	return undefined;
}

// Blocker 1: the check reads the request the provider will read, not a parsed copy of it.
it("reads a device request so that a repeated or empty field hides nothing from the check", async () => {
	const mcp = "https://ancharr.example.test/mcp";
	const api = "https://ancharr.example.test/api/oauth/resource";
	for (const field of [
		"client_id",
		"user_id",
		"scope",
		"client_secret",
		"client_assertion",
		"client_assertion_type",
	])
		for (const raw of [`${field}=real&${field}=`, `${field}=&${field}=real`])
			await expect(formRequest(`${raw}&x=1`), raw).rejects.toMatchObject(
				refusedAs("invalid_request"),
			);
	// user_id in any form, also empty: a device never chooses whose approval it gets.
	for (const raw of ["client_id=a&user_id=victim", "client_id=a&user_id="])
		await expect(formRequest(raw), raw).rejects.toMatchObject(
			refusedAs("invalid_request"),
		);
	for (const body of [
		{ client_id: "a", user_id: "victim" },
		{ client_id: "a", user_id: "" },
		{ client_id: "a", user_id: null },
		{ client_id: ["a"] },
		{ client_id: "a", scope: 7 },
	])
		await expect(readDeviceRequest(undefined, body)).rejects.toMatchObject(
			refusedAs("invalid_request"),
		);
	await expect(
		readDeviceRequest(undefined, { client_id: "a", resource: [mcp, 7] }),
	).rejects.toMatchObject(refusedAs("invalid_target"));

	// Every resource is read, in order, whichever comes last; scopes split on any whitespace.
	const asked = await formRequest(
		`client_id=abc&scope=openid%09ancharr%3Amcp%3Aread%0Aprofile&resource=${enc(mcp)}&resource=&resource=${enc(api)}`,
		"application/x-www-form-urlencoded; charset=UTF-8",
	);
	expect(asked).toEqual({
		clientId: "abc",
		assertion: false,
		scopes: ["openid", "ancharr:mcp:read", "profile"],
		resources: [mcp, api],
	});
	expect(
		refusalOf(() =>
			enforceMcpAuthorizationPolicy(mcp, {
				scope: asked.scopes.join(" "),
				resource: asked.resources,
			}),
		),
	).toBeUndefined();
	expect(
		refusalOf(() =>
			enforceMcpAuthorizationPolicy(mcp, {
				scope: asked.scopes.join(" "),
				resource: [api, api],
			}),
		),
	).toContain("invalid_scope: MCP scopes need resource=");
	expect(
		await readDeviceRequest(undefined, {
			client_id: "abc",
			scope: "a  b",
			resource: [api, mcp],
		}),
	).toEqual({
		clientId: "abc",
		assertion: false,
		scopes: ["a", "b"],
		resources: [api, mcp],
	});
	// A client named only in an Authorization header is read as the provider will read it.
	const byHeader = (authorization: string, raw = "scope=openid") =>
		readDeviceRequest(
			new Request("http://localhost:3077/api/auth/device/code", {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Authorization: authorization,
				},
				body: raw,
			}),
			{},
		);
	const basic = (credentials: string) =>
		`Basic ${Buffer.from(credentials).toString("base64")}`;
	expect(
		await byHeader(basic(`${enc("https://client.example.test/app.json")}:s`)),
	).toMatchObject({ clientId: "https://client.example.test/app.json" });
	expect(
		await byHeader(basic("abc:s:with:colons"), "client_id=abc"),
	).toMatchObject({ clientId: "abc" });
	for (const [authorization, raw] of [
		[basic("abc:s"), "client_id=other"],
		[basic("no-separator")],
		[basic(":s")],
		["Bearer abc"],
		["Basic"],
	])
		await expect(
			byHeader(authorization, raw),
			authorization,
		).rejects.toMatchObject(refusedAs("invalid_client"));
	// A client that proves itself by assertion is seen, with or without a name in the body.
	expect(
		await formRequest("scope=openid&client_assertion_type=x"),
	).toMatchObject({ clientId: undefined, assertion: true });
});

it("gives no code, fetches nothing and registers nothing for a client hidden behind a repeated field, a header or an assertion", async () => {
	const h = await openDevices({
		sessionClients: "hall-display",
		metadataOrigins: "https://client.example.test",
	});
	const client = await h.provision();
	const described = "https://client.example.test/app.json";
	const assertion = `client_assertion=a.b.c&client_assertion_type=${enc("urn:ietf:params:oauth:client-assertion-type:jwt-bearer")}`;
	const basic = `Basic ${Buffer.from(`${enc(described)}:synthetic-secret`).toString("base64")}`;
	const hidden: [string, string | undefined, Record<string, string>?][] = [
		// Someone else's approval, behind an empty twin.
		[
			`client_id=${client.client_id}&scope=openid&user_id=${h.ownerId}&user_id=`,
			"invalid_request",
		],
		[`client_id=${client.client_id}&scope=openid&user_id=`, "invalid_request"],
		// A client that describes itself, behind an empty twin, either way round.
		[`client_id=${enc(described)}&client_id=&scope=openid`, "invalid_request"],
		[`client_id=&client_id=${enc(described)}&scope=openid`, "invalid_request"],
		// A sign-in client asking for scopes, behind an empty twin.
		["client_id=hall-display&client_id=&scope=openid", "invalid_request"],
		[`client_id=${client.client_id}&scope=openid&scope=`, "invalid_request"],
		// Named outright, or only by an assertion or an Authorization header.
		[`client_id=${enc(described)}&scope=openid`, "invalid_client"],
		[`client_id=${enc(described)}&scope=openid&${assertion}`, "invalid_client"],
		[`scope=openid&${assertion}`, "invalid_request"],
		["scope=openid", undefined, { Authorization: basic }],
	];
	for (const [raw, error, headers] of hidden) {
		const response = await h.requestRaw(raw, headers);
		expect([response.ok, raw]).toEqual([false, raw]);
		if (error) expect([await h.errorOf(response), raw]).toEqual([error, raw]);
	}
	expect(h.fetched).toEqual([]);
	expect(
		h.db.prepare("SELECT 1 FROM oauthClient WHERE clientId = ?").get(described),
	).toBeUndefined();
	expect(h.db.prepare("SELECT 1 FROM deviceCode").get()).toBeUndefined();
	// The same header at the token endpoint does make the server look that client up: there the
	// owner allowed its origin. Only a device request never does.
	await h.auth("/oauth2/token", {
		form: { grant_type: "client_credentials" },
		headers: { Authorization: basic },
	});
	expect(h.fetched.length).toBeGreaterThan(0);

	// A client that was registered from its own description stays shut out, also at approval.
	const grant = await h.start(h.statusRequest(client.client_id));
	h.db
		.prepare(
			"UPDATE oauthClient SET clientDiscoveryId = 'cimd' WHERE clientId = ?",
		)
		.run(client.client_id);
	expect(
		await h.errorOf(await h.requestCode(h.statusRequest(client.client_id))),
	).toBe("invalid_client");
	const review = await h.page(grant.user_code);
	expect(review.status).toBe(404);
	expect(await review.text()).toContain("Unknown application");
	expect((await h.decide(grant, true)).status).toBe(404);
	expect(h.row(grant)?.status).toBe("pending");
});

// Blocker 2: the provider trims each grant type after the registration check has run.
it("lets no self-registered client give itself the device grant, however it is spelled", async () => {
	for (const grant of [
		deviceCodeGrantType,
		` ${deviceCodeGrantType} `,
		`\t${deviceCodeGrantType}\n`,
		"implicit",
		7,
	])
		expect(
			refusalOf(() =>
				enforceDynamicRegistrationPolicy({
					grant_types: ["authorization_code", grant],
				}),
			),
		).toContain("an owner must add any other client");
	expect(
		refusalOf(() =>
			enforceDynamicRegistrationPolicy({
				grant_types: [" client_credentials\n"],
			}),
		),
	).toContain("Dynamic clients cannot use client_credentials");
	expect(
		refusalOf(() =>
			enforceDynamicRegistrationPolicy({
				grant_types: [" authorization_code", "refresh_token\n"],
			}),
		),
	).toBeUndefined();

	const h = await openDevices({ dynamic: true });
	const register = (grantTypes: string[]) =>
		h.auth("/oauth2/register", {
			body: {
				client_name: "Hall display",
				redirect_uris: ["https://client.example.test/oauth/callback"],
				token_endpoint_auth_method: "none",
				grant_types: grantTypes,
				response_types: ["code"],
			},
		});
	for (const grant of [deviceCodeGrantType, ` ${deviceCodeGrantType} `]) {
		const padded = await register(["authorization_code", grant]);
		expect(padded.status).toBe(400);
		expect(await h.errorOf(padded)).toBe("invalid_client_metadata");
	}
	expect(h.db.prepare("SELECT 1 FROM oauthClient").get()).toBeUndefined();
	// A client that did register itself gets no device code and no approval page.
	const plain = await register(["authorization_code"]);
	expect(plain.ok).toBe(true);
	const { client_id: selfMade } = (await plain.json()) as { client_id: string };
	expect(
		await h.errorOf(
			await h.requestCode({ client_id: selfMade, scope: "openid" }),
		),
	).toBe("unauthorized_client");
	expect(h.db.prepare("SELECT 1 FROM deviceCode").get()).toBeUndefined();
});

// Blocker 3: every way a person's access ends also ends the codes they approved.
it("ends approved codes when their person resets the password, loses the account or is banned", async () => {
	const h = await openDevices({ sessionClients: "hall-display" });
	const client = await h.provision();
	const approved = async (
		form: Record<string, string>,
		cookie = h.ownerCookie,
	) => {
		const grant = await h.start(form);
		expect((await h.page(grant.user_code, cookie)).status).toBe(200);
		expect((await h.decide(grant, true, { cookie })).status).toBe(200);
		return grant;
	};
	const sessions = () =>
		(h.db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number })
			.n;

	const signIn = await approved({ client_id: "hall-display" });
	const scoped = await approved(h.statusRequest(client.client_id));
	// The one callback every password reset runs, by link, email code or phone code.
	await h.mod.auth.options.emailAndPassword.onPasswordReset({
		user: {
			id: h.ownerId,
			name: owner.name,
			email: owner.email,
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	expect(h.row(signIn)).toBeUndefined();
	expect(h.row(scoped)).toBeUndefined();
	const before = sessions();
	const session = await h.poll(signIn, "hall-display", "/device/token");
	expect(session.status).toBe(400);
	expect(await h.errorOf(session)).toBe("invalid_grant");
	expect(sessions()).toBe(before);
	expect(await h.errorOf(await h.poll(scoped, client.client_id))).toBe(
		"invalid_grant",
	);

	// A deleted account leaves no code behind to sign a device in with.
	const orphan = await approved({ client_id: "hall-display" });
	const { cleanupDeletedAccountState } = await import(
		"#/lib/auth-lifecycle.server"
	);
	cleanupDeletedAccountState(h.db, h.ownerId);
	expect(h.row(orphan)).toBeUndefined();

	// A ban between approval and collection ends the code; the device hears a refusal, not a fault.
	const leaver = await h.addUser("leaver");
	const theirs = await approved({ client_id: "hall-display" }, leaver.cookie);
	expect(
		(
			await h.auth("/admin/ban-user", {
				body: { userId: leaver.id },
				cookie: h.ownerCookie,
				headers: { Origin: h.origin },
			})
		).status,
	).toBe(200);
	expect(h.row(theirs)).toBeUndefined();
	const banned = await h.poll(theirs, "hall-display", "/device/token");
	expect(banned.status).toBe(400);
	expect(await h.errorOf(banned)).toBe("invalid_grant");
});

// Blocker 4: scopes are split on any whitespace, and the stored request is checked again.
it("holds MCP scopes to the MCP server however the scopes are spaced, and again at approval", async () => {
	expect(splitScopes(" openid\tancharr:read\n profile ")).toEqual([
		"openid",
		"ancharr:read",
		"profile",
	]);
	expect(splitScopes(undefined)).toEqual([]);
	for (const scope of [
		"openid\tancharr:mcp:read",
		"openid\nancharr:mcp:propose",
		"openid  ancharr:mcp:read",
	])
		expect(
			refusalOf(() =>
				enforceMcpAuthorizationPolicy("https://ancharr.example.test/mcp", {
					scope,
				}),
			),
		).toContain("invalid_scope: MCP scopes need resource=");

	const h = await openDevices();
	const client = await h.provision({
		resources: [h.statusResource, `${h.origin}/mcp`],
		scope: "openid ancharr:read ancharr:mcp:read",
	});
	for (const raw of [
		`client_id=${client.client_id}&scope=openid%09ancharr%3Amcp%3Aread`,
		`client_id=${client.client_id}&scope=openid%0Aancharr%3Amcp%3Aread&resource=${enc(h.statusResource)}`,
	]) {
		const response = await h.requestRaw(raw);
		expect([response.status, raw]).toEqual([400, raw]);
		expect([await h.errorOf(response), raw]).toEqual(["invalid_scope", raw]);
	}
	const json = await h.auth("/device/code", {
		body: { client_id: client.client_id, scope: "openid\tancharr:mcp:read" },
	});
	expect(json.status).toBe(400);
	expect(await h.errorOf(json)).toBe("invalid_scope");
	expect(h.db.prepare("SELECT 1 FROM deviceCode").get()).toBeUndefined();

	// Should a stored request ever carry MCP scopes without the MCP server, nobody can approve it:
	// not even someone who could never open the MCP server to an application.
	const grant = await h.start(h.statusRequest(client.client_id));
	h.db
		.prepare("UPDATE deviceCode SET scope = ? WHERE deviceCode = ?")
		.run("openid ancharr:mcp:read", grant.device_code);
	const member = await h.addUser("member");
	const review = await h.page(grant.user_code, member.cookie);
	expect(review.status).toBe(400);
	expect(await review.text()).toContain("asks for access it cannot have");
	expect((await h.decide(grant, true, { cookie: member.cookie })).status).toBe(
		400,
	);
	expect(h.row(grant)?.status).toBe("pending");
	expect(h.db.prepare("SELECT 1 FROM oauthConsent").get()).toBeUndefined();
});

// Blocker 5: stored tokens join the approval's grant, and none is delivered once it has ended.
it("binds stored device tokens to their approval, and delivers none when it ended while they were made", async () => {
	const h = await openDevices();
	// No resource, so the access token is a stored one rather than a signed one.
	const client = await h.provision({
		client_name: "Bedroom display",
		resources: [],
		scope: "openid profile offline_access",
	});
	const approved = async () => {
		const grant = await h.start({
			client_id: client.client_id,
			scope: "openid offline_access",
		});
		expect((await h.page(grant.user_code)).status).toBe(200);
		expect((await h.decide(grant, true)).status).toBe(200);
		return grant;
	};
	const stored = (table: "oauthAccessToken" | "oauthRefreshToken") =>
		h.db.prepare(`SELECT authorizationCodeId FROM ${table}`).all() as {
			authorizationCodeId: string | null;
		}[];

	// The approval ends at the worst moment: after the check before issuance, while tokens are made.
	const raced = await approved();
	h.db.exec(
		"CREATE TRIGGER test_approval_ends AFTER INSERT ON oauthAccessToken BEGIN DELETE FROM ancharr_oauth_code_grants; END",
	);
	const refused = await h.poll(raced, client.client_id);
	expect(refused.status).toBe(400);
	const refusal = (await refused.json()) as Record<string, unknown>;
	expect(refusal.error).toBe("access_denied");
	expect(refusal.access_token).toBeUndefined();
	expect(refusal.refresh_token).toBeUndefined();
	expect(stored("oauthAccessToken")).toEqual([]);
	expect(stored("oauthRefreshToken")).toEqual([]);
	expect(h.row(raced)).toBeUndefined();
	h.db.exec("DROP TRIGGER test_approval_ends");

	const grant = await approved();
	const issued = await h.poll(grant, client.client_id);
	expect(issued.status).toBe(200);
	const tokens = (await issued.json()) as TokenSet;
	expect(tokens.access_token.split(".")).toHaveLength(1);
	expect(tokens.refresh_token).toBeTruthy();
	const [{ authorizationCodeId: grantId }] = h.db
		.prepare("SELECT authorizationCodeId FROM ancharr_oauth_code_grants")
		.all() as { authorizationCodeId: string }[];
	expect(grantId).toMatch(/^device:/);
	expect(stored("oauthAccessToken")).toEqual([
		{ authorizationCodeId: grantId },
	]);
	expect(stored("oauthRefreshToken")).toEqual([
		{ authorizationCodeId: grantId },
	]);
	// Ending the consent ends the grant and both tokens with it.
	h.db.prepare("DELETE FROM oauthConsent").run();
	expect(stored("oauthAccessToken")).toEqual([]);
	expect(stored("oauthRefreshToken")).toEqual([]);
	expect(
		h.db.prepare("SELECT 1 FROM ancharr_oauth_code_grants").get(),
	).toBeUndefined();
});

// Second review, High: the provider trims grant_type, the checks around the exchange compared it exactly.
it("takes only the exact grant name at the token endpoint, so no check around the exchange is skipped", async () => {
	expect(
		refusalOf(() =>
			enforceCanonicalGrantType({ grant_type: " authorization_code" }),
		),
	).toContain("invalid_request");
	expect(
		refusalOf(() =>
			enforceCanonicalGrantType({ grant_type: "authorization_code" }),
		),
	).toBeUndefined();
	// Both checks ask one question, and it reads the name as the provider would.
	expect(
		deviceCodeExchange("/oauth2/token", {
			grant_type: ` ${deviceCodeGrantType}\n`,
			device_code: "x",
		}),
	).toBe("x");
	expect(deviceCodeExchange("/device/token", { device_code: "x" })).toBe("x");
	expect(
		deviceCodeExchange("/oauth2/token", {
			grant_type: "refresh_token",
			device_code: "x",
		}),
	).toBeUndefined();

	const h = await openDevices();
	// No resource, so the tokens would be stored ones.
	const client = await h.provision({
		client_name: "Bedroom display",
		resources: [],
		scope: "openid profile offline_access",
	});
	const ask = () =>
		h.start({ client_id: client.client_id, scope: "openid offline_access" });
	const padded = [
		` ${deviceCodeGrantType}`,
		`${deviceCodeGrantType} `,
		`\t${deviceCodeGrantType}\n`,
	];
	const pollAs = (grant: DeviceGrant, grantType: string) =>
		h.auth("/oauth2/token", {
			form: {
				grant_type: grantType,
				device_code: grant.device_code,
				client_id: client.client_id,
			},
		});
	const stored = (table: "oauthAccessToken" | "oauthRefreshToken") =>
		h.db.prepare(`SELECT 1 FROM ${table}`).all();

	// A padded name is no way to poll without waiting: it never reaches the code at all.
	const waiting = await ask();
	expect(await h.errorOf(await h.poll(waiting, client.client_id))).toBe(
		"authorization_pending",
	);
	for (const name of padded) {
		const hurried = await pollAs(waiting, name);
		expect([hurried.status, name]).toEqual([400, name]);
		expect([await h.errorOf(hurried), name]).toEqual(["invalid_request", name]);
	}
	expect(h.row(waiting)?.pollingInterval).toBe(5000);
	expect(await h.errorOf(await h.poll(waiting, client.client_id))).toBe(
		"slow_down",
	);
	expect(h.row(waiting)?.pollingInterval).toBe(10_000);

	// Nor is it a way around a consent that was taken back after approval.
	const revoked = await ask();
	expect((await h.page(revoked.user_code)).status).toBe(200);
	expect((await h.decide(revoked, true)).status).toBe(200);
	h.db.prepare("DELETE FROM oauthConsent").run();
	for (const name of padded) {
		const sneaked = await pollAs(revoked, name);
		expect([sneaked.status, name]).toEqual([400, name]);
		const answer = (await sneaked.json()) as Record<string, unknown>;
		expect(answer.error).toBe("invalid_request");
		expect(answer.access_token).toBeUndefined();
		expect(answer.refresh_token).toBeUndefined();
	}
	expect(stored("oauthAccessToken")).toEqual([]);
	expect(stored("oauthRefreshToken")).toEqual([]);
	expect(h.row(revoked)?.status).toBe("approved");
	// The exact name meets the check it was meant to meet.
	const exact = await h.poll(revoked, client.client_id);
	expect(exact.status).toBe(400);
	expect(await h.errorOf(exact)).toBe("access_denied");
	expect(stored("oauthAccessToken")).toEqual([]);
	expect(stored("oauthRefreshToken")).toEqual([]);
	expect(h.row(revoked)).toBeUndefined();
});

// Second review, Medium: the router reads the media type, the provider looks for "form" anywhere in the header.
it("refuses a Content-Type that the router and the provider could read differently", async () => {
	const json = JSON.stringify({ client_id: "abc", scope: "openid" });
	const sentAs = (contentType: string, raw = json) =>
		readDeviceRequest(
			new Request("http://localhost:3077/api/auth/device/code", {
				method: "POST",
				headers: contentType ? { "Content-Type": contentType } : {},
				body: raw,
			}),
			raw === json
				? JSON.parse(json)
				: Object.fromEntries(new URLSearchParams(raw)),
		);
	for (const contentType of [
		"application/json; x=application/x-www-form-urlencoded",
		"application/x-www-form-urlencoded; x=application/json",
		"application/json, application/x-www-form-urlencoded",
		"application/json; charset=utf-8; x=application/x-www-form-urlencoded",
		"application/json;",
		"application/jsonx",
		"multipart/form-data",
		"text/plain",
		"",
	])
		await expect(sentAs(contentType), contentType).rejects.toMatchObject(
			refusedAs("invalid_request"),
		);
	for (const contentType of [
		"application/json",
		"APPLICATION/JSON",
		"application/json; charset=utf-8",
		'application/json;charset="UTF-8"',
	])
		expect(await sentAs(contentType), contentType).toMatchObject({
			clientId: "abc",
			scopes: ["openid"],
		});
	for (const contentType of [
		"application/x-www-form-urlencoded",
		"application/x-www-form-urlencoded;charset=UTF-8",
	])
		expect(
			await sentAs(contentType, "client_id=abc&scope=openid"),
			contentType,
		).toMatchObject({ clientId: "abc", scopes: ["openid"] });

	const h = await openDevices({
		metadataOrigins: "https://client.example.test",
	});
	const assertionOnly = {
		scope: "openid",
		client_assertion: "a.b.c",
		client_assertion_type:
			"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
	};
	// JSON to the router, a form to the provider: the body's client assertion would have gone on
	// without the client_id it must come with.
	const confused = await callRoute(
		h.AuthRoute,
		new Request(`${h.origin}/api/auth/device/code`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json; x=application/x-www-form-urlencoded",
			},
			body: JSON.stringify(assertionOnly),
		}),
	);
	expect(confused.status).toBe(400);
	expect(await h.errorOf(confused)).toBe("invalid_request");
	// Read plainly as JSON, the same request is refused for what it lacks.
	const plain = await h.auth("/device/code", { body: assertionOnly });
	expect(plain.status).toBe(400);
	expect(await h.errorOf(plain)).toBe("invalid_request");
	expect(h.fetched).toEqual([]);
	expect(h.db.prepare("SELECT 1 FROM deviceCode").get()).toBeUndefined();
});

// Second review, Medium: a sign-in code must not outlive a ban or the person's last organization.
it("ends a sign-in code on a ban or the loss of the last organization, and collects none without a membership", async () => {
	const h = await openDevices({ sessionClients: "hall-display" });
	const approvedBy = async (name: string) => {
		const person = await h.addUser(name);
		const grant = await h.start({ client_id: "hall-display" });
		expect((await h.page(grant.user_code, person.cookie)).status).toBe(200);
		expect(
			(await h.decide(grant, true, { cookie: person.cookie })).status,
		).toBe(200);
		expect(h.row(grant)).toMatchObject({
			status: "approved",
			userId: person.id,
		});
		return { person, grant };
	};
	const admin = (path: string, userId: string) =>
		h.auth(path, {
			body: { userId },
			cookie: h.ownerCookie,
			headers: { Origin: h.origin },
		});
	const sessions = () =>
		(h.db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number })
			.n;
	/** The device tries to collect: what it hears, and whether anyone got signed in. */
	const collect = async (grant: DeviceGrant) => {
		const before = sessions();
		const response = await h.poll(grant, "hall-display", "/device/token");
		return {
			status: response.status,
			error: await h.errorOf(response),
			signedIn: sessions() - before,
		};
	};

	// Banned, then unbanned: the code went with the ban and does not come back.
	const banned = await approvedBy("banned");
	expect((await admin("/admin/ban-user", banned.person.id)).status).toBe(200);
	expect(h.row(banned.grant)).toBeUndefined();
	expect((await admin("/admin/unban-user", banned.person.id)).status).toBe(200);
	expect(await collect(banned.grant)).toEqual({
		status: 400,
		error: "invalid_grant",
		signedIn: 0,
	});

	// A ban set any other way ends the code just the same.
	const silenced = await approvedBy("silenced");
	h.db
		.prepare('UPDATE "user" SET banned = 1 WHERE id = ?')
		.run(silenced.person.id);
	expect(h.row(silenced.grant)).toBeUndefined();

	// Losing the last organization ends it too.
	const leaver = await approvedBy("leaver");
	h.db.prepare("DELETE FROM member WHERE userId = ?").run(leaver.person.id);
	expect(h.row(leaver.grant)).toBeUndefined();
	expect(await collect(leaver.grant)).toEqual({
		status: 400,
		error: "invalid_grant",
		signedIn: 0,
	});

	// Should a code ever outlive either, collecting it still takes a member in good standing.
	h.db.exec(
		"DROP TRIGGER ancharr_end_memberless_device_codes; DROP TRIGGER ancharr_end_banned_device_codes",
	);
	const stray = await approvedBy("stray");
	h.db.prepare("DELETE FROM member WHERE userId = ?").run(stray.person.id);
	expect(h.row(stray.grant)?.status).toBe("approved");
	expect(await collect(stray.grant)).toEqual({
		status: 400,
		error: "access_denied",
		signedIn: 0,
	});
	expect(h.row(stray.grant)).toBeUndefined();
	const barred = await approvedBy("barred");
	h.db
		.prepare('UPDATE "user" SET banned = 1 WHERE id = ?')
		.run(barred.person.id);
	expect(h.row(barred.grant)?.status).toBe("approved");
	expect(await collect(barred.grant)).toEqual({
		status: 400,
		error: "access_denied",
		signedIn: 0,
	});
	expect(h.row(barred.grant)).toBeUndefined();
});

/** Remove a person from every organization through the endpoint an owner's browser calls. */
async function removeFromEveryOrganization(
	h: Awaited<ReturnType<typeof openDevices>>,
	userId: string,
): Promise<void> {
	const memberships = h.db
		.prepare("SELECT id, organizationId FROM member WHERE userId = ?")
		.all(userId) as { id: string; organizationId: string }[];
	expect(memberships.length).toBeGreaterThan(0);
	for (const { id, organizationId } of memberships)
		expect(
			(
				await h.auth("/organization/remove-member", {
					body: { memberIdOrEmail: id, organizationId },
					cookie: h.ownerCookie,
					headers: {
						Origin: h.origin,
						"X-Ancharr-Expected-Organization": organizationId,
					},
				})
			).status,
		).toBe(200);
	expect(
		h.db
			.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?")
			.get(userId),
	).toEqual({ n: 0 });
}

// Third review, residual 1: the code is spent before the session is stored, so nothing was left to revoke.
it("delivers no session when its person loses their last organization or is banned while the session is being made", async () => {
	const h = await openDevices({ sessionClients: "hall-display" });
	const sessions = () =>
		(h.db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number })
			.n;
	// What happens at the worst moment: after every check, as the session row is written.
	for (const [name, lost] of [
		["evicted", "DELETE FROM member WHERE userId = NEW.userId"],
		["barred", 'UPDATE "user" SET banned = 1 WHERE id = NEW.userId'],
		["guest", 'UPDATE "user" SET isAnonymous = 1 WHERE id = NEW.userId'],
	]) {
		const person = await h.addUser(name);
		const grant = await h.start({ client_id: "hall-display" });
		expect((await h.page(grant.user_code, person.cookie)).status).toBe(200);
		expect(
			(await h.decide(grant, true, { cookie: person.cookie })).status,
		).toBe(200);
		h.db.exec(
			`CREATE TRIGGER test_standing_ends AFTER INSERT ON session BEGIN ${lost}; END`,
		);
		const before = sessions();
		const refused = await h.poll(grant, "hall-display", "/device/token");
		h.db.exec("DROP TRIGGER test_standing_ends");
		expect([refused.status, name]).toEqual([400, name]);
		const answer = (await refused.json()) as Record<string, unknown>;
		expect([answer.error, name]).toEqual(["access_denied", name]);
		expect(answer.access_token).toBeUndefined();
		expect(refused.headers.get("set-auth-token")).toBeNull();
		// The code is spent and the session it became is gone.
		expect(h.row(grant)).toBeUndefined();
		expect([sessions(), name]).toEqual([before, name]);
	}
	// Without such a loss the same path signs the device in.
	const steady = await h.addUser("steady");
	const grant = await h.start({ client_id: "hall-display" });
	expect((await h.page(grant.user_code, steady.cookie)).status).toBe(200);
	expect((await h.decide(grant, true, { cookie: steady.cookie })).status).toBe(
		200,
	);
	const before = sessions();
	expect((await h.poll(grant, "hall-display", "/device/token")).status).toBe(
		200,
	);
	expect(sessions()).toBe(before + 1);
});

// Third review, residual 2: guests.
it("lets a guest neither review nor approve a code, and collects none approved by a guest account", async () => {
	const h = await openDevices({ sessionClients: "hall-display", guests: true });
	const client = await h.provision();
	const signedIn = await h.auth("/sign-in/anonymous", {
		body: {},
		headers: { Origin: h.origin },
	});
	expect(signedIn.status).toBe(200);
	const guest = cookiesOf(signedIn);
	const asked = {
		"a sign-in": { client_id: "hall-display" },
		"scoped access": h.statusRequest(client.client_id),
	};
	for (const [kind, form] of Object.entries(asked)) {
		const grant = await h.start(form);
		const review = await h.page(grant.user_code, guest);
		expect([review.status, kind]).toEqual([403, kind]);
		expect(await review.text()).toContain("Guest sessions");
		for (const accept of [true, false])
			expect([
				(await h.decide(grant, accept, { cookie: guest })).status,
				kind,
			]).toEqual([403, kind]);
		// Not even held for the guest: the code is still anyone's to open.
		expect(h.row(grant)).toMatchObject({ status: "pending", userId: null });
	}
	expect(h.db.prepare("SELECT 1 FROM oauthConsent").get()).toBeUndefined();

	// Should an approved code ever belong to a guest account, neither endpoint collects it.
	const sessions = () =>
		(h.db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number })
			.n;
	const person = await h.addUser("turned");
	const codes: [DeviceGrant, string, "/device/token" | "/oauth2/token"][] = [];
	for (const [form, clientId, path] of [
		[asked["a sign-in"], "hall-display", "/device/token"],
		[asked["scoped access"], client.client_id, "/oauth2/token"],
	] as const) {
		const grant = await h.start(form);
		expect((await h.page(grant.user_code, person.cookie)).status).toBe(200);
		expect(
			(await h.decide(grant, true, { cookie: person.cookie })).status,
		).toBe(200);
		codes.push([grant, clientId, path]);
	}
	h.db.prepare('UPDATE "user" SET isAnonymous = 1 WHERE id = ?').run(person.id);
	const before = sessions();
	for (const [grant, clientId, path] of codes) {
		const refused = await h.poll(grant, clientId, path);
		expect([refused.status, path]).toEqual([400, path]);
		expect([await h.errorOf(refused), path]).toEqual(["access_denied", path]);
		expect(h.row(grant)).toBeUndefined();
	}
	expect(sessions()).toBe(before);
	expect(h.db.prepare("SELECT 1 FROM oauthRefreshToken").get()).toBeUndefined();
	expect(h.db.prepare("SELECT 1 FROM oauthAccessToken").get()).toBeUndefined();
});

// Third review, residual 5: whitespace beyond ASCII.
it("treats every kind of whitespace around a grant name as the provider does", async () => {
	// What the provider's trim removes, and one look-alike it does not.
	const trimmed = ["\u00A0", "\u3000", "\uFEFF", "\u2028", "\u2003", "\r\n"];
	const zeroWidth = "\u200B";
	for (const space of trimmed) {
		expect(
			refusalOf(() =>
				enforceCanonicalGrantType({
					grant_type: `${space}${deviceCodeGrantType}`,
				}),
			),
		).toContain("invalid_request");
		expect(
			deviceCodeExchange("/oauth2/token", {
				grant_type: `${space}${deviceCodeGrantType}${space}`,
				device_code: "x",
			}),
		).toBe("x");
	}
	// Not whitespace to the provider either: it stays a different, unknown grant.
	expect(
		refusalOf(() =>
			enforceCanonicalGrantType({
				grant_type: `${zeroWidth}${deviceCodeGrantType}`,
			}),
		),
	).toBeUndefined();
	expect(
		deviceCodeExchange("/oauth2/token", {
			grant_type: `${zeroWidth}${deviceCodeGrantType}`,
			device_code: "x",
		}),
	).toBeUndefined();

	const h = await openDevices();
	const client = await h.provision({
		client_name: "Bedroom display",
		resources: [],
		scope: "openid profile offline_access",
	});
	const grant = await h.start({
		client_id: client.client_id,
		scope: "openid offline_access",
	});
	expect((await h.page(grant.user_code)).status).toBe(200);
	expect((await h.decide(grant, true)).status).toBe(200);
	const pollAs = (grantType: string) =>
		h.auth("/oauth2/token", {
			form: {
				grant_type: grantType,
				device_code: grant.device_code,
				client_id: client.client_id,
			},
		});
	for (const space of trimmed)
		for (const name of [
			`${space}${deviceCodeGrantType}`,
			`${deviceCodeGrantType}${space}`,
		]) {
			const padded = await pollAs(name);
			expect([padded.status, JSON.stringify(name)]).toEqual([
				400,
				JSON.stringify(name),
			]);
			expect(await h.errorOf(padded)).toBe("invalid_request");
		}
	const lookalike = await pollAs(`${zeroWidth}${deviceCodeGrantType}`);
	expect(lookalike.status).toBe(400);
	expect(await h.errorOf(lookalike)).toBe("unsupported_grant_type");
	// None of them touched the code or made a token; the exact name still collects.
	expect(h.row(grant)?.status).toBe("approved");
	expect(h.db.prepare("SELECT 1 FROM oauthAccessToken").get()).toBeUndefined();
	expect(h.db.prepare("SELECT 1 FROM oauthRefreshToken").get()).toBeUndefined();
	expect((await h.poll(grant, client.client_id)).status).toBe(200);
});

// Third review, residuals 3 and 4: scoped codes over a ban and unban, and the real endpoint that removes a member.
it("ends scoped and sign-in codes, and what a scoped code issued, through the real ban and member-removal endpoints", async () => {
	const h = await openDevices({ sessionClients: "hall-display" });
	const client = await h.provision();
	const scoped = h.statusRequest(
		client.client_id,
		"openid ancharr:read offline_access",
	);
	const approvedBy = async (
		person: { id: string; cookie: string },
		form: Record<string, string>,
	) => {
		const grant = await h.start(form);
		expect((await h.page(grant.user_code, person.cookie)).status).toBe(200);
		expect(
			(await h.decide(grant, true, { cookie: person.cookie })).status,
		).toBe(200);
		expect(h.row(grant)).toMatchObject({
			status: "approved",
			userId: person.id,
		});
		return grant;
	};
	const admin = (path: string, userId: string) =>
		h.auth(path, {
			body: { userId },
			cookie: h.ownerCookie,
			headers: { Origin: h.origin },
		});
	const tokensOf = (userId: string) =>
		(
			[
				"oauthAccessToken",
				"oauthRefreshToken",
				"ancharr_oauth_code_grants",
			] as const
		).map(
			(table) =>
				(
					h.db
						.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE userId = ?`)
						.get(userId) as { n: number }
				).n,
		);
	const sessions = () =>
		(h.db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number })
			.n;
	const refresh = (refreshToken: string | undefined) =>
		h.auth("/oauth2/token", {
			form: {
				grant_type: "refresh_token",
				refresh_token: refreshToken ?? "",
				client_id: client.client_id,
				resource: h.statusResource,
			},
		});

	// A scoped code that was collected, and one that was not, across a ban and an unban.
	const banned = await h.addUser("banned");
	const collected = await approvedBy(banned, scoped);
	const issued = await h.poll(collected, client.client_id);
	expect(issued.status).toBe(200);
	const tokens = (await issued.json()) as TokenSet;
	expect((await h.resource(tokens.access_token)).status).toBe(200);
	const waiting = await approvedBy(banned, scoped);
	expect((await admin("/admin/ban-user", banned.id)).status).toBe(200);
	expect(h.row(waiting)).toBeUndefined();
	expect(tokensOf(banned.id)).toEqual([0, 0, 0]);
	expect((await admin("/admin/unban-user", banned.id)).status).toBe(200);
	const afterUnban = await h.poll(waiting, client.client_id);
	expect(afterUnban.status).toBe(400);
	expect(await h.errorOf(afterUnban)).toBe("invalid_grant");
	expect((await h.resource(tokens.access_token)).status).toBe(401);
	expect((await refresh(tokens.refresh_token)).ok).toBe(false);
	expect(tokensOf(banned.id)).toEqual([0, 0, 0]);

	// An owner removes a member from their last organization, as the settings page does.
	const leaver = await h.addUser("leaver");
	const theirTokens = (await (
		await h.poll(await approvedBy(leaver, scoped), client.client_id)
	).json()) as TokenSet;
	expect((await h.resource(theirTokens.access_token)).status).toBe(200);
	const scopedCode = await approvedBy(leaver, scoped);
	const signInCode = await approvedBy(leaver, { client_id: "hall-display" });
	await removeFromEveryOrganization(h, leaver.id);
	expect(h.row(scopedCode)).toBeUndefined();
	expect(h.row(signInCode)).toBeUndefined();
	expect(tokensOf(leaver.id)).toEqual([0, 0, 0]);
	const before = sessions();
	const scopedAnswer = await h.poll(scopedCode, client.client_id);
	expect(scopedAnswer.status).toBe(400);
	expect(await h.errorOf(scopedAnswer)).toBe("invalid_grant");
	const signInAnswer = await h.poll(
		signInCode,
		"hall-display",
		"/device/token",
	);
	expect(signInAnswer.status).toBe(400);
	expect(await h.errorOf(signInAnswer)).toBe("invalid_grant");
	expect(sessions()).toBe(before);
	expect((await h.resource(theirTokens.access_token)).status).toBe(401);
	expect((await refresh(theirTokens.refresh_token)).ok).toBe(false);
});

// Better Auth 1.7 upgrade guide: the OAuth device grant adds two nullable columns to deviceCode, and
// rows from before it stay on the session path.
it("adds the OAuth columns to an existing device table and leaves its sign-in codes sign-in codes", async () => {
	type Db = Awaited<ReturnType<typeof openDevices>>["db"];
	const columns = (db: Db) =>
		(
			db.prepare("SELECT name FROM pragma_table_info('deviceCode')").all() as {
				name: string;
			}[]
		).map((column) => column.name);
	const uniqueColumns = (db: Db) =>
		(
			db
				.prepare(
					`SELECT ii.name AS name FROM pragma_index_list('deviceCode') AS il,
						pragma_index_info(il.name) AS ii WHERE il."unique" = 1`,
				)
				.all() as { name: string }[]
		).map((column) => column.name);

	// A server that only signs listed devices in has no OAuth columns at all.
	const before = await openDevices({
		oauth: false,
		sessionClients: "hall-display",
	});
	expect(columns(before.db)).not.toContain("oauthClientId");
	expect(columns(before.db)).not.toContain("resources");
	expect(uniqueColumns(before.db)).toEqual(
		expect.arrayContaining(["deviceCode", "userCode"]),
	);
	const old = await before.start({ client_id: "hall-display" });
	expect((await before.page(old.user_code)).status).toBe(200);
	expect((await before.decide(old, true)).status).toBe(200);

	// The same database, started again with scoped device access switched on.
	const after = await openDevices({
		sessionClients: "hall-display",
		reopen: before.dir,
	});
	expect(columns(after.db)).toEqual(
		expect.arrayContaining(["oauthClientId", "resources"]),
	);
	expect(uniqueColumns(after.db)).toEqual(
		expect.arrayContaining(["deviceCode", "userCode"]),
	);
	const kept = (deviceCode: string) =>
		after.db
			.prepare(
				"SELECT status, clientId, oauthClientId, resources FROM deviceCode WHERE deviceCode = ?",
			)
			.get(deviceCode);
	expect(kept(old.device_code)).toEqual({
		status: "approved",
		clientId: "hall-display",
		oauthClientId: null,
		resources: null,
	});

	// The code from before is still only a sign-in: no tokens for a registered client, a session for its device.
	const client = await after.provision();
	expect(await after.errorOf(await after.poll(old, client.client_id))).toBe(
		"invalid_grant",
	);
	after.waited(old, 6);
	const signedIn = await after.poll(old, "hall-display", "/device/token");
	expect(signedIn.status).toBe(200);
	const session = (await signedIn.json()) as TokenSet;
	const whoami = await after.auth("/get-session", {
		headers: { Authorization: `Bearer ${session.access_token}` },
	});
	expect(whoami.status).toBe(200);
	expect(((await whoami.json()) as { user: { id: string } }).user.id).toBe(
		after.ownerId,
	);

	// A registered client's new code names the client and the resource, and never becomes a session.
	const grant = await after.start(after.statusRequest(client.client_id));
	expect(kept(grant.device_code)).toEqual({
		status: "pending",
		clientId: client.client_id,
		oauthClientId: client.client_id,
		resources: JSON.stringify([after.statusResource]),
	});
	expect((await after.page(grant.user_code)).status).toBe(200);
	expect((await after.decide(grant, true)).status).toBe(200);
	const asSession = await after.poll(grant, "hall-display", "/device/token");
	expect(asSession.status).toBe(400);
	expect(await after.errorOf(asSession)).toBe("invalid_grant");
	after.waited(grant, 6);
	const issued = await after.poll(grant, client.client_id);
	expect(issued.status).toBe(200);
	const tokens = (await issued.json()) as TokenSet;
	expect((await after.resource(tokens.access_token)).status).toBe(200);
	// With bearer sessions on, a scoped token offered as one is still nobody's session.
	const asBearer = await after.auth("/get-session", {
		headers: { Authorization: `Bearer ${tokens.access_token}` },
	});
	expect(asBearer.status).toBe(200);
	expect(await asBearer.json()).toBeNull();
});

// 1.7 audit: an authorization-code grant ends with the sign-in that gave it unless it may be kept
// while the person is away; a device grant named no sign-in, so signing out ended nothing.
it("ends a scoped approval with the sign-in that gave it, unless the device may keep access while the person is away", async () => {
	const h = await openDevices();
	const client = await h.provision();
	// No resource, so its access token is a stored one rather than a signed one.
	const plain = await h.provision({
		client_name: "Bedroom display",
		resources: [],
		scope: "openid profile offline_access",
	});
	const person = await h.addUser("leaving");
	const signInAgain = () =>
		h.signIn("leaving@example.test", "synthetic-leaving-passphrase-7");
	const approve = async (cookie: string, form: Record<string, string>) => {
		const grant = await h.start(form);
		expect((await h.page(grant.user_code, cookie)).status).toBe(200);
		expect((await h.decide(grant, true, { cookie })).status).toBe(200);
		return grant;
	};
	const signOut = async (cookie: string) =>
		expect(
			(
				await h.auth("/sign-out", {
					body: {},
					cookie,
					headers: { Origin: h.origin },
				})
			).status,
		).toBe(200);
	const sessionIds = (table: string) =>
		(
			h.db
				.prepare(`SELECT sessionId FROM ${table} WHERE userId = ?`)
				.all(person.id) as { sessionId: string | null }[]
		).map((row) => row.sessionId);
	const signedInAs = () =>
		(
			h.db
				.prepare("SELECT id FROM session WHERE userId = ?")
				.all(person.id) as { id: string }[]
		).map((row) => row.id);
	const keeping = h.statusRequest(
		client.client_id,
		"openid ancharr:read offline_access",
	);

	// Approved, then signed out before the device collected: nothing is left to collect.
	const uncollected = await approve(person.cookie, keeping);
	expect(sessionIds("ancharr_oauth_code_grants")).toEqual(signedInAs());
	expect(signedInAs()).toHaveLength(1);
	await signOut(person.cookie);
	expect(sessionIds("ancharr_oauth_code_grants")).toEqual([]);
	expect(await h.errorOf(await h.poll(uncollected, client.client_id))).toBe(
		"access_denied",
	);
	expect(h.row(uncollected)).toBeUndefined();

	// Collected without offline_access: the signed token and the stored one both end with the sign-in.
	const second = await signInAgain();
	const signed = (await (
		await h.poll(
			await approve(second, h.statusRequest(client.client_id)),
			client.client_id,
		)
	).json()) as TokenSet;
	expect(signed.refresh_token).toBeUndefined();
	expect((await h.resource(signed.access_token)).status).toBe(200);
	const stored = (await (
		await h.poll(
			await approve(second, { client_id: plain.client_id, scope: "openid" }),
			plain.client_id,
		)
	).json()) as TokenSet;
	expect(stored.access_token.split(".")).toHaveLength(1);
	expect(stored.refresh_token).toBeUndefined();
	expect(sessionIds("oauthAccessToken")).toEqual(signedInAs());
	await signOut(second);
	expect((await h.resource(signed.access_token)).status).toBe(401);
	expect(sessionIds("oauthAccessToken")).toEqual([]);
	expect(sessionIds("ancharr_oauth_code_grants")).toEqual([]);

	// Collected with offline_access: the person let it outlast the sign-in, and it does.
	const third = await signInAgain();
	const tokens = (await (
		await h.poll(await approve(third, keeping), client.client_id)
	).json()) as TokenSet;
	expect(tokens.refresh_token).toBeTruthy();
	await signOut(third);
	expect(sessionIds("ancharr_oauth_code_grants")).toHaveLength(1);
	const refreshed = await h.auth("/oauth2/token", {
		form: {
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token ?? "",
			client_id: client.client_id,
			resource: h.statusResource,
		},
	});
	expect(refreshed.status).toBe(200);
	expect(
		(await h.resource(((await refreshed.json()) as TokenSet).access_token))
			.status,
	).toBe(200);
});

// Independent review of 40e79e8d, L1 and L2: a failed approval left a widened consent behind, and
// the second of two overlapping approvals removed the grant the first one stood on.
it("takes back what a failed approval recorded, and leaves a successful one its grant", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const other = await h.provision({ client_name: "Kitchen display" });
	const narrow = h.statusRequest(client.client_id);
	const wide = h.statusRequest(
		client.client_id,
		"openid ancharr:read offline_access",
	);
	const consent = (clientId: string) => {
		const row = h.db
			.prepare("SELECT scopes FROM oauthConsent WHERE clientId = ?")
			.get(clientId) as { scopes: string } | undefined;
		return row && (JSON.parse(row.scopes) as string[]).sort();
	};
	const grants = () =>
		(
			h.db
				.prepare("SELECT COUNT(*) AS n FROM ancharr_oauth_code_grants")
				.get() as {
				n: number;
			}
		).n;
	/** An approval that fails at its last step, after the consent and the grant were recorded. */
	const failingApproval = async (form: Record<string, string>) => {
		const grant = await h.start(form);
		expect((await h.page(grant.user_code)).status).toBe(200);
		h.db.exec(
			"CREATE TRIGGER test_no_approval BEFORE UPDATE OF status ON deviceCode WHEN NEW.status = 'approved' BEGIN SELECT RAISE(ABORT, 'approval failed'); END",
		);
		const status = await h.decide(grant, true).then(
			(response) => response.status,
			() => 500,
		);
		h.db.exec("DROP TRIGGER test_no_approval");
		expect(status).not.toBe(200);
		expect(h.row(grant)?.status).toBe("pending");
		return grant;
	};

	const first = await h.start(narrow);
	expect((await h.page(first.user_code)).status).toBe(200);
	expect((await h.decide(first, true)).status).toBe(200);
	expect(consent(client.client_id)).toEqual(["ancharr:read", "openid"]);

	// A wider request that is not approved after all leaves the consent as narrow as it was.
	await failingApproval(wide);
	expect(consent(client.client_id)).toEqual(["ancharr:read", "openid"]);
	// And a first request that is not approved leaves no consent at all.
	await failingApproval(h.statusRequest(other.client_id));
	expect(consent(other.client_id)).toBeUndefined();
	expect(grants()).toBe(0);

	// The second of two approvals at once finds the code already approved by the same person and
	// fails. Here the approval is recorded and then reported as failed, which is what that second
	// request sees. It takes nothing from the approval that stands.
	const twice = await h.start(wide);
	expect((await h.page(twice.user_code)).status).toBe(200);
	h.db.exec(
		"CREATE TRIGGER test_approved_elsewhere AFTER UPDATE OF status ON deviceCode WHEN NEW.status = 'approved' BEGIN SELECT RAISE(FAIL, 'already approved'); END",
	);
	const second = await h.decide(twice, true).then(
		(response) => response.status,
		() => 500,
	);
	h.db.exec("DROP TRIGGER test_approved_elsewhere");
	expect(second).not.toBe(200);
	expect(h.row(twice)).toMatchObject({ status: "approved", userId: h.ownerId });
	expect(grants()).toBe(1);
	expect(consent(client.client_id)).toEqual([
		"ancharr:read",
		"offline_access",
		"openid",
	]);
	const issued = await h.poll(twice, client.client_id);
	expect(issued.status).toBe(200);
	expect(
		(await h.resource(((await issued.json()) as TokenSet).access_token)).status,
	).toBe(200);
});

// Independent review of 40e79e8d, I1: one name as both a listed device and a registered client.
it("lets one name be a listed device or a registered client, never both, and no scoped code a session", async () => {
	const scopedOnly = await openDevices();
	const client = await scopedOnly.provision();
	const grant = await scopedOnly.start(
		scopedOnly.statusRequest(client.client_id),
	);
	expect((await scopedOnly.page(grant.user_code)).status).toBe(200);
	expect((await scopedOnly.decide(grant, true)).status).toBe(200);

	// Scoped device access switched off, and the registered client's id listed as a device: the
	// plain plugin would hand a session to whoever holds the approved scoped code.
	const signInOnly = await openDevices({
		oauth: false,
		sessionClients: client.client_id,
		reopen: scopedOnly.dir,
	});
	const sessions = () =>
		(
			signInOnly.db.prepare("SELECT COUNT(*) AS n FROM session").get() as {
				n: number;
			}
		).n;
	const before = sessions();
	const asSession = await signInOnly.poll(
		grant,
		client.client_id,
		"/device/token",
	);
	expect(asSession.status).toBe(400);
	expect(await signInOnly.errorOf(asSession)).toBe("invalid_grant");
	expect(sessions()).toBe(before);
	expect(signInOnly.row(grant)?.status).toBe("approved");

	// Both switched on: the name gets no code of either kind, and the scoped code is still only that.
	const both = await openDevices({
		sessionClients: client.client_id,
		reopen: scopedOnly.dir,
	});
	for (const form of [
		{ client_id: client.client_id },
		both.statusRequest(client.client_id),
	]) {
		const refused = await both.requestCode(form);
		expect(refused.status).toBe(400);
		expect(await both.errorOf(refused)).toBe("invalid_client");
	}
	expect(
		await both.errorOf(
			await both.poll(grant, client.client_id, "/device/token"),
		),
	).toBe("invalid_grant");
	both.waited(grant, 6);
	const issued = await both.poll(grant, client.client_id);
	expect(issued.status).toBe(200);
	expect(
		(await both.resource(((await issued.json()) as TokenSet).access_token))
			.status,
	).toBe(200);
});

// Independent review of 40e79e8d, I2: a stored token that did not join the approval was delivered.
it("delivers no stored token that it could not tie to the approval", async () => {
	const h = await openDevices();
	const client = await h.provision();
	const grant = await h.start(h.statusRequest(client.client_id));
	expect((await h.page(grant.user_code)).status).toBe(200);
	expect((await h.decide(grant, true)).status).toBe(200);
	// A signed access token is not stored, so there is nothing to tie.
	expect(settleDeviceTokens(h.db, grant.device_code, {})).toBe(true);
	// A token the provider stored but that is not found: nothing is delivered.
	expect(
		settleDeviceTokens(h.db, grant.device_code, { access: "not-stored" }),
	).toBe(false);
	expect(
		settleDeviceTokens(h.db, grant.device_code, { refresh: "not-stored" }),
	).toBe(false);
	expect(settleDeviceTokens(h.db, "no-such-code", {})).toBe(false);
});

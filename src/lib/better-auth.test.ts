import type { JsonWebKey as NodeJsonWebKey } from "node:crypto";
import {
	createHash,
	createHmac,
	createPublicKey,
	randomBytes,
	verify as verifySignature,
} from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

const origin = "http://localhost:3077";
const owner = {
	name: "Test Owner",
	email: "owner@example.test",
	password: "synthetic-passphrase-42",
};

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function openAuth({
	url = "http://127.0.0.1:3077",
	dir = "",
	trustedProxies = "",
	bindAddress = "",
}: {
	url?: string;
	dir?: string;
	trustedProxies?: string;
	bindAddress?: string;
} = {}) {
	// Each import opens only a disposable database and generated secret; pass dir to restart on it.
	vi.resetModules();
	const fresh = !dir;
	if (fresh) dir = mkdtempSync(join(tmpdir(), "ancharr-auth-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("BETTER_AUTH_URL", url);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_TRUSTED_PROXIES", trustedProxies);
	vi.stubEnv("ANCHARR_BIND_ADDRESS", bindAddress);
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		if (fresh) rmSync(dir, { recursive: true, force: true });
	});
	const mod = await import("./better-auth.server");
	await mod.authReady;
	const setup = (
		body?: unknown,
		headers: HeadersInit = {},
		clientAddress = "127.0.0.1",
	) =>
		mod.handleSetup(
			new Request(`${mod.authOrigin}/api/setup`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: mod.authOrigin,
					Host: new URL(mod.authOrigin).host,
					...headers,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			clientAddress,
		);
	const call = (
		path: string,
		body?: unknown,
		cookie = "",
		headers: Record<string, string> = {},
	) =>
		mod.auth.handler(
			new Request(`${origin}/api/auth${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					Cookie: cookie,
					...headers,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
	return { dir, sqlite, mod, setup, call };
}

const cookieOf = (response: Response) => {
	const jar = new Map<string, string>();
	for (const header of response.headers.getSetCookie()) {
		const pair = header.split(";")[0];
		const name = pair.split("=")[0];
		if (/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(header)) jar.delete(name);
		else jar.set(name, pair);
	}
	return [...jar.values()].join("; ");
};

function mergeCookies(...values: string[]): string {
	const jar = new Map<string, string>();
	for (const value of values)
		for (const pair of value.split("; ")) {
			if (!pair) continue;
			jar.set(pair.split("=")[0], pair);
		}
	return [...jar.values()].join("; ");
}

function verifyJwt(
	token: string,
	keys: NodeJsonWebKey[],
): Record<string, unknown> {
	const [headerPart, payloadPart, signaturePart] = token.split(".");
	if (!headerPart || !payloadPart || !signaturePart)
		throw new Error("Invalid JWT");
	const header = JSON.parse(
		Buffer.from(headerPart, "base64url").toString(),
	) as {
		kid?: string;
	};
	const jwk = keys.find((key) => key.kid === header.kid);
	if (!jwk) throw new Error("JWT key is not present in JWKS");
	const key = createPublicKey({ key: jwk, format: "jwk" });
	if (
		!verifySignature(
			null,
			Buffer.from(`${headerPart}.${payloadPart}`),
			key,
			Buffer.from(signaturePart, "base64url"),
		)
	)
		throw new Error("Invalid JWT signature");
	const payload = JSON.parse(
		Buffer.from(payloadPart, "base64url").toString(),
	) as Record<string, unknown>;
	if (
		payload.iss !== origin ||
		payload.aud !== origin ||
		typeof payload.exp !== "number" ||
		payload.exp * 1000 <= Date.now()
	)
		throw new Error("Invalid JWT claims");
	return payload;
}

async function bearerSession(
	auth: { handler: (request: Request) => Promise<Response> },
	token: string,
) {
	const response = await auth.handler(
		new Request(`${origin}/api/auth/get-session`, {
			headers: { Authorization: `Bearer ${token}` },
		}),
	);
	return response.json();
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
		(digest[offset + 1] << 16) |
		(digest[offset + 2] << 8) |
		digest[offset + 3];
	return String(number % 1_000_000).padStart(6, "0");
}

type OutboxMessage = {
	kind:
		| "email-verification"
		| "password-reset"
		| "change-email-confirmation"
		| "magic-link"
		| "email-otp";
	to: string;
	text: string;
};

function outboxMessages(dir: string): OutboxMessage[] {
	const file = join(dir, ".auth-email-outbox");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as OutboxMessage);
}

async function waitForEmail(
	dir: string,
	kind: OutboxMessage["kind"],
	count = 1,
): Promise<OutboxMessage[]> {
	let messages: OutboxMessage[] = [];
	await vi.waitFor(() => {
		messages = outboxMessages(dir).filter((message) => message.kind === kind);
		expect(messages).toHaveLength(count);
	});
	return messages;
}

function emailLink(message: OutboxMessage): string {
	const link = /https?:\/\/\S+/.exec(message.text)?.[0];
	if (!link) throw new Error("Synthetic email has no authentication link");
	return link;
}

function emailOtpCode(message: OutboxMessage): string {
	const code = /code is (\d{6})/.exec(message.text)?.[1];
	if (!code) throw new Error("Synthetic email has no six-digit code");
	return code;
}

type SmsMessage = {
	kind: "phone-verification" | "password-reset";
	to: string;
	code: string;
};

function smsMessages(dir: string): SmsMessage[] {
	const file = join(dir, ".auth-sms-outbox");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as SmsMessage);
}

async function waitForSms(
	dir: string,
	kind: SmsMessage["kind"],
	count = 1,
): Promise<SmsMessage[]> {
	let messages: SmsMessage[] = [];
	await vi.waitFor(() => {
		messages = smsMessages(dir).filter((message) => message.kind === kind);
		expect(messages).toHaveLength(count);
	});
	return messages;
}

it("enrolls exactly one local owner, then signs in and out with a SQLite session", async () => {
	const { dir, mod, setup, call } = await openAuth();
	expect(mod.authOrigin).toBe(origin);
	expect(statSync(join(dir, ".better-auth-secret")).mode & 0o777).toBe(0o600);
	const publicSetup = await (await setup()).json();
	expect(publicSetup).toMatchObject({ needsSetup: true });
	for (const flag of [
		"jwt",
		"bearer",
		"oneTimeToken",
		"multiSession",
		"impersonation",
	])
		expect(publicSetup.authMethods).not.toHaveProperty(flag);

	const enrolled = owner;
	expect((await setup(enrolled, { Origin: "http://evil.test" })).status).toBe(
		403,
	);
	expect(
		(await setup(enrolled, { "Sec-Fetch-Site": "cross-site" })).status,
	).toBe(403);
	expect((await setup({ ...enrolled, password: "short" })).status).toBe(400);

	const results = await Promise.all([
		setup(enrolled),
		setup({ ...enrolled, email: "second@example.test" }),
	]);
	expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
	const created = results.find((r) => r.status === 201) as Response;
	expect((await created.json()).user).toMatchObject({
		email: owner.email,
		role: "admin",
	});
	expect((await setup(owner)).status).toBe(409);
	expect(await (await setup()).json()).toMatchObject({ needsSetup: false });

	const signIn = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(signIn.status).toBe(200);
	const cookie = cookieOf(signIn);
	const session = await (await call("/get-session", undefined, cookie)).json();
	expect(session.user).toMatchObject({ email: owner.email, role: "admin" });
	const privateSetup = await (
		await setup(undefined, { Cookie: cookie })
	).json();
	expect(privateSetup.authMethods).toMatchObject({
		jwt: false,
		bearer: false,
		oneTimeToken: false,
		multiSession: false,
		impersonation: false,
	});

	expect((await call("/sign-out", {}, cookie)).status).toBe(200);
	expect(
		await (await call("/get-session", undefined, cookie)).json(),
	).toBeNull();
});

it("preserves legacy 0.3.1/0.4.0 data while requiring first-owner enrollment", async () => {
	for (const version of ["0.3.1", "0.4.0"]) {
		const dir = mkdtempSync(join(tmpdir(), `ancharr-legacy-${version}-`));
		const legacy = new Database(join(dir, "test.db"));
		legacy.exec(
			"CREATE TABLE providers (id TEXT PRIMARY KEY); INSERT INTO providers (id) VALUES ('legacy-provider')",
		);
		legacy.close();
		const current = await openAuth({ dir });
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		expect(await (await current.setup()).json()).toMatchObject({
			needsSetup: true,
		});
		expect((await current.setup(owner)).status).toBe(201);
		expect(current.sqlite.prepare("SELECT id FROM providers").all()).toEqual([
			{ id: "legacy-provider" },
		]);
		const signedIn = await current.call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		});
		expect(signedIn.status).toBe(200);
		expect(
			(
				await current.call("/get-session", undefined, "", {
					Authorization: "Bearer legacy-owner-token",
				})
			).status,
		).toBe(403);
	}
});

it("prunes expired sessions on restart without touching active sessions", async () => {
	const first = await openAuth();
	await first.setup(owner);
	const expiredCookie = cookieOf(
		await first.call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const activeCookie = cookieOf(
		await first.call(
			"/sign-in/email",
			{ email: owner.email, password: owner.password },
			"",
			{ "X-Forwarded-For": "192.0.2.1" },
		),
	);
	const context = await first.mod.auth.$context;
	expect(context.options.session).toMatchObject({
		expiresIn: 604800,
		updateAge: 86400,
		freshAge: 86400,
		cookieCache: { enabled: false },
		storeSessionInDatabase: true,
	});
	expect(context.options.advanced).toMatchObject({
		useSecureCookies: false,
		ipAddress: { ipAddressHeaders: ["x-ancharr-client"] },
	});
	const expiredSession = await (
		await first.call("/get-session", undefined, expiredCookie)
	).json();
	const activeSession = await (
		await first.call("/get-session", undefined, activeCookie)
	).json();
	expect(
		first.sqlite.prepare("SELECT COUNT(*) AS n FROM session").get(),
	).toEqual({
		n: 2,
	});
	// Forged X-Forwarded-For must never be recorded on the session; Better Auth only reads x-ancharr-client.
	expect(activeSession.session.ipAddress).not.toBe("192.0.2.1");
	const expiredId = expiredSession.session.id as string;
	const activeId = activeSession.session.id as string;
	// Insert a second expired session stored as integer epoch ms (Better Auth SQLite default)
	// alongside an ISO-text expired session so both encodings are proven to prune safely.
	first.sqlite
		.prepare("UPDATE session SET expiresAt = ? WHERE id = ?")
		.run(new Date(Date.now() - 1000).toISOString(), expiredId);
	const ownerRow = first.sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(owner.email) as { id: string };
	first.sqlite
		.prepare(
			"INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.run(
			"expired-int-session",
			Date.now() - 5000,
			"expired-int-token",
			Date.now() - 60_000,
			Date.now() - 60_000,
			ownerRow.id,
		);

	const restarted = await openAuth({ dir: first.dir });
	expect(
		restarted.sqlite
			.prepare("SELECT id FROM session")
			.all()
			.map((row) => (row as { id: string }).id),
	).toEqual([activeId]);
	expect(
		await (
			await restarted.call("/get-session", undefined, activeCookie)
		).json(),
	).toMatchObject({ user: { email: owner.email } });
	expect(
		await (
			await restarted.call("/get-session", undefined, expiredCookie)
		).json(),
	).toBeNull();
});

it("renews stale sessions for passkey setup and session management", async () => {
	const { sqlite, mod, setup, call } = await openAuth();
	expect((await setup(owner)).status).toBe(201);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const stored = sqlite.prepare("SELECT id FROM session").get() as {
		id: string;
	};
	const { adapter } = await mod.auth.$context;
	await adapter.update({
		model: "session",
		where: [{ field: "id", value: stored.id }],
		update: { createdAt: new Date(Date.now() - 2 * 86_400_000) },
	});

	const staleList = await call("/list-sessions", undefined, cookie);
	expect(staleList.status).toBe(403);
	expect(await staleList.json()).toMatchObject({ code: "SESSION_NOT_FRESH" });
	expect(
		(await call("/passkey/generate-register-options", undefined, cookie))
			.status,
	).toBe(403);

	const renewed = cookieOf(
		await call(
			"/sign-in/email",
			{ email: owner.email, password: owner.password },
			cookie,
		),
	);
	const sessions = await call("/list-sessions", undefined, renewed);
	expect(sessions.status).toBe(200);
	expect(await sessions.json()).toHaveLength(2);
	const registration = await call(
		"/passkey/generate-register-options",
		undefined,
		renewed,
	);
	expect(registration.status).toBe(200);
	expect(await registration.json()).toMatchObject({
		authenticatorSelection: {
			residentKey: "preferred",
			userVerification: "preferred",
		},
		pubKeyCredParams: [
			{ type: "public-key", alg: -8 },
			{ type: "public-key", alg: -7 },
			{ type: "public-key", alg: -257 },
		],
	});
	const authentication = await call(
		"/passkey/generate-authenticate-options",
		undefined,
		renewed,
	);
	expect(authentication.status).toBe(200);
	expect(await authentication.json()).toMatchObject({
		userVerification: "preferred",
	});
});

it("lists, renames, and deletes owned passkeys with authenticator metadata", async () => {
	const { sqlite, setup, call } = await openAuth();
	await setup(owner);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const user = sqlite.prepare('SELECT id FROM "user"').get() as { id: string };
	sqlite
		.prepare(
			`INSERT INTO passkey
			(id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt, aaguid)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			"synthetic-passkey-id",
			"Test security key",
			"synthetic-public-key",
			user.id,
			"synthetic-credential-id",
			0,
			"multiDevice",
			1,
			Date.now(),
			"bada5566-a7aa-401f-bd96-45619a55120d",
		);
	const listed = await call("/passkey/list-user-passkeys", undefined, cookie);
	expect(listed.status).toBe(200);
	expect(await listed.json()).toMatchObject([
		{
			id: "synthetic-passkey-id",
			name: "Test security key",
			aaguid: "bada5566-a7aa-401f-bd96-45619a55120d",
		},
	]);
	expect(
		(
			await call(
				"/passkey/update-passkey",
				{ id: "synthetic-passkey-id", name: "Renamed security key" },
				cookie,
			)
		).status,
	).toBe(200);
	expect(
		await (await call("/passkey/list-user-passkeys", undefined, cookie)).json(),
	).toMatchObject([{ name: "Renamed security key" }]);
	expect(
		(
			await call(
				"/passkey/delete-passkey",
				{ id: "synthetic-passkey-id" },
				cookie,
			)
		).status,
	).toBe(200);
	expect(
		await (await call("/passkey/list-user-passkeys", undefined, cookie)).json(),
	).toEqual([]);
});

it("honors the explicit required passkey user-verification policy", async () => {
	vi.stubEnv("ANCHARR_PASSKEY_USER_VERIFICATION", "required");
	const { setup, call } = await openAuth();
	await setup(owner);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const registration = await call(
		"/passkey/generate-register-options",
		undefined,
		cookie,
	);
	expect(registration.status).toBe(200);
	expect(await registration.json()).toMatchObject({
		authenticatorSelection: { userVerification: "required" },
	});
	const authentication = await call(
		"/passkey/generate-authenticate-options",
		undefined,
		cookie,
	);
	expect(authentication.status).toBe(200);
	expect(await authentication.json()).toMatchObject({
		userVerification: "required",
	});
});

it("renews a stale two-factor session through the authenticator challenge", async () => {
	const { sqlite, mod, setup, call } = await openAuth();
	await setup(owner);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const enabled = await call(
		"/two-factor/enable",
		{ password: owner.password, method: "totp" },
		cookie,
	);
	expect(enabled.status).toBe(200);
	const enrollment = await enabled.json();
	expect(
		(
			await call(
				"/two-factor/verify-totp",
				{ code: authenticatorCode(enrollment.totpURI) },
				cookie,
			)
		).status,
	).toBe(200);

	const stored = sqlite.prepare("SELECT id FROM session").get() as {
		id: string;
	};
	const { adapter } = await mod.auth.$context;
	await adapter.update({
		model: "session",
		where: [{ field: "id", value: stored.id }],
		update: { createdAt: new Date(Date.now() - 2 * 86_400_000) },
	});
	expect(
		(
			await call(
				"/sign-in/email",
				{ email: owner.email, password: "incorrect-synthetic-password" },
				cookie,
			)
		).status,
	).toBe(401);
	const challenge = await call(
		"/sign-in/email",
		{ email: owner.email, password: owner.password },
		cookie,
	);
	expect(challenge.status).toBe(200);
	expect(await challenge.json()).toMatchObject({ twoFactorRedirect: true });
	const verified = await call(
		"/two-factor/verify-totp",
		{ code: authenticatorCode(enrollment.totpURI) },
		cookieOf(challenge),
	);
	expect(verified.status).toBe(200);
	const renewed = cookieOf(verified);
	expect((await call("/list-sessions", undefined, renewed)).status).toBe(200);
	expect(
		(await call("/passkey/generate-register-options", undefined, renewed))
			.status,
	).toBe(200);
});

it("supports trusted devices, rotating single-use recovery codes, and disabling 2FA", async () => {
	const { setup, call } = await openAuth();
	await setup(owner);
	let cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const enabled = await call(
		"/two-factor/enable",
		{ password: owner.password, method: "totp" },
		cookie,
	);
	expect(enabled.status).toBe(200);
	const enrollment = await enabled.json();
	expect(enrollment.totpURI).toMatch(/^otpauth:\/\/totp\/Ancharr/);
	expect(enrollment.backupCodes).toHaveLength(10);
	expect(
		(
			await call(
				"/two-factor/verify-totp",
				{ code: authenticatorCode(enrollment.totpURI) },
				cookie,
			)
		).status,
	).toBe(200);

	const challenge = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(await challenge.json()).toMatchObject({ twoFactorRedirect: true });
	const trusted = await call(
		"/two-factor/verify-totp",
		{ code: authenticatorCode(enrollment.totpURI), trustDevice: true },
		cookieOf(challenge),
	);
	expect(trusted.status).toBe(200);
	const trustCookie = cookieOf(trusted)
		.split("; ")
		.find((value) => value.includes(".trust_device="));
	expect(trustCookie).toBeTruthy();

	const remembered = await call(
		"/sign-in/email",
		{ email: owner.email, password: owner.password },
		trustCookie,
	);
	expect(remembered.status).toBe(200);
	expect(await remembered.json()).not.toMatchObject({
		twoFactorRedirect: true,
	});
	const rememberedCookie = cookieOf(remembered);
	expect(rememberedCookie).toContain(".trust_device=");

	const recoveryChallenge = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	const redeemed = await call(
		"/two-factor/verify-backup-code",
		{ code: enrollment.backupCodes[0] },
		cookieOf(recoveryChallenge),
	);
	expect(redeemed.status).toBe(200);
	cookie = cookieOf(redeemed);

	const reuseChallenge = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(
		(
			await call(
				"/two-factor/verify-backup-code",
				{ code: enrollment.backupCodes[0] },
				cookieOf(reuseChallenge),
			)
		).status,
	).toBe(401);

	const regenerated = await call(
		"/two-factor/generate-backup-codes",
		{ password: owner.password },
		cookie,
	);
	expect(regenerated.status).toBe(200);
	const replacement = await regenerated.json();
	expect(replacement.backupCodes).toHaveLength(10);
	expect(replacement.backupCodes).not.toEqual(enrollment.backupCodes);

	const oldCodeChallenge = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(
		(
			await call(
				"/two-factor/verify-backup-code",
				{ code: enrollment.backupCodes[1] },
				cookieOf(oldCodeChallenge),
			)
		).status,
	).toBe(401);

	const newCodeChallenge = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(
		(
			await call(
				"/two-factor/verify-backup-code",
				{ code: replacement.backupCodes[0] },
				cookieOf(newCodeChallenge),
			)
		).status,
	).toBe(200);

	const disabled = await call(
		"/two-factor/disable",
		{ password: owner.password },
		rememberedCookie,
	);
	expect(disabled.status).toBe(200);
	expect(
		disabled.headers
			.getSetCookie()
			.some(
				(value) =>
					value.includes(".trust_device=") &&
					(value.includes("Max-Age=0") ||
						value.includes("Expires=Thu, 01 Jan 1970")),
			),
	).toBe(true);
	const afterDisable = await call(
		"/sign-in/email",
		{ email: owner.email, password: owner.password },
		rememberedCookie,
	);
	expect(afterDisable.status).toBe(200);
	expect(await afterDisable.json()).not.toMatchObject({
		twoFactorRedirect: true,
	});
});

it("resets passwords with a private local link, preserves rejected tokens, and revokes sessions and trusted devices", async () => {
	const { dir, sqlite, mod, setup, call } = await openAuth();
	await setup(owner);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const userId = (
		sqlite.prepare('SELECT id FROM "user"').get() as { id: string }
	).id;
	const { internalAdapter } = await mod.auth.$context;
	for (const [identifier, value] of [
		["trust-device-owner-reset", userId],
		["trust-device-other-reset", "other-synthetic-user"],
	])
		await internalAdapter.createVerificationValue({
			identifier,
			value,
			expiresAt: new Date(Date.now() + 60_000),
		});
	const requested = await call("/request-password-reset", {
		email: owner.email,
		redirectTo: `${origin}/#reset-password`,
	});
	expect(requested.status).toBe(200);
	const responseBody = await requested.json();
	const unknown = await call("/request-password-reset", {
		email: "unknown@example.test",
		redirectTo: `${origin}/#reset-password`,
	});
	expect(unknown.status).toBe(200);
	expect(await unknown.json()).toEqual(responseBody);

	const [message] = await waitForEmail(dir, "password-reset");
	expect(message.to).toBe(owner.email);
	const link = new URL(emailLink(message));
	const token =
		link.searchParams.get("token") ??
		link.pathname.split("/reset-password/")[1]?.split("/")[0];
	expect(token).toBeTruthy();
	expect(
		(
			await call("/reset-password", {
				newPassword: "short",
				token,
			})
		).status,
	).toBe(400);
	const newPassword = "new-synthetic-passphrase-43";
	expect(
		(
			await call("/reset-password", {
				newPassword,
				token,
			})
		).status,
	).toBe(200);
	expect(
		await (await call("/get-session", undefined, cookie)).json(),
	).toBeNull();
	expect(
		sqlite
			.prepare(
				"SELECT identifier FROM verification WHERE identifier LIKE 'trust-device-%'",
			)
			.all(),
	).toEqual([{ identifier: "trust-device-other-reset" }]);
	expect(
		(
			await call("/sign-in/email", {
				email: owner.email,
				password: owner.password,
			})
		).status,
	).toBe(401);
	expect(
		(
			await call("/sign-in/email", {
				email: owner.email,
				password: newPassword,
			})
		).status,
	).toBe(200);
});

it("verifies email and requires current and new address confirmation for changes", async () => {
	const { dir, sqlite, mod, setup, call } = await openAuth();
	await setup(owner);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	expect(
		(
			await call("/send-verification-email", {
				email: owner.email,
				callbackURL: `${origin}/#settings`,
			})
		).status,
	).toBe(200);
	let verification: OutboxMessage[] = [];
	await vi.waitFor(() => {
		verification = outboxMessages(dir).filter(
			(message) =>
				message.kind === "email-verification" && message.to === owner.email,
		);
		expect(verification.length).toBeGreaterThan(0);
	});
	expect(
		(await mod.auth.handler(new Request(emailLink(verification[0])))).status,
	).toBe(302);

	const newEmail = "new-owner@example.test";
	expect(
		(
			await call(
				"/change-email",
				{ newEmail, callbackURL: `${origin}/#settings` },
				cookie,
			)
		).status,
	).toBe(200);
	const [confirmation] = await waitForEmail(dir, "change-email-confirmation");
	expect(confirmation.to).toBe(owner.email);
	expect(
		(await mod.auth.handler(new Request(emailLink(confirmation)))).status,
	).toBe(302);
	let newVerification: OutboxMessage[] = [];
	await vi.waitFor(() => {
		newVerification = outboxMessages(dir).filter(
			(message) =>
				message.kind === "email-verification" && message.to === newEmail,
		);
		expect(newVerification).toHaveLength(1);
	});
	expect(
		(await mod.auth.handler(new Request(emailLink(newVerification[0])))).status,
	).toBe(302);
	expect(
		sqlite.prepare('SELECT email, emailVerified FROM "user"').get(),
	).toMatchObject({ email: newEmail, emailVerified: 1 });
});

it("keeps reset responses generic when the configured email webhook fails", async () => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("ANCHARR_HIBP_MODE", "disabled");
	vi.stubEnv("ANCHARR_EMAIL_WEBHOOK_URL", "https://email.example.test/hook");
	vi.stubEnv("ANCHARR_EMAIL_WEBHOOK_TOKEN", "synthetic-webhook-token");
	const delivery = vi
		.fn()
		.mockResolvedValue(new Response(null, { status: 503 }));
	vi.stubGlobal("fetch", delivery);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	const { setup, call } = await openAuth();
	await setup(owner);
	const response = await call("/request-password-reset", {
		email: owner.email,
		redirectTo: `${origin}/#reset-password`,
	});
	expect(response.status).toBe(200);
	await vi.waitFor(() => expect(delivery).toHaveBeenCalledTimes(1));
	expect(String(delivery.mock.calls[0][0])).toBe(
		"https://email.example.test/hook",
	);
});

it("rejects breached passwords with only a five-character hash prefix leaving the server", async () => {
	vi.stubEnv("ANCHARR_HIBP_MODE", "required");
	const digest = createHash("sha1")
		.update(owner.password)
		.digest("hex")
		.toUpperCase();
	const checker = vi
		.fn()
		.mockResolvedValueOnce(
			new Response(`${digest.slice(5)}:42`, {
				status: 200,
				headers: { "Content-Type": "text/plain" },
			}),
		)
		.mockResolvedValue(
			new Response("0123456789ABCDEF:1", {
				status: 200,
				headers: { "Content-Type": "text/plain" },
			}),
		);
	vi.stubGlobal("fetch", checker);
	const { setup, call } = await openAuth();
	const rejected = await setup(owner);
	expect(rejected.status).toBe(400);
	expect(await rejected.json()).toMatchObject({
		error:
			"This password appears in a known breach. Choose a different password.",
	});
	expect(String(checker.mock.calls[0][0])).toBe(
		`https://api.pwnedpasswords.com/range/${digest.slice(0, 5)}`,
	);
	expect(JSON.stringify(checker.mock.calls[0])).not.toContain(owner.password);
	expect([null, undefined]).toContain(checker.mock.calls[0][1]?.body);
	expect((await setup(owner)).status).toBe(201);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const newPassword = "new-synthetic-passphrase-43";
	const newDigest = createHash("sha1")
		.update(newPassword)
		.digest("hex")
		.toUpperCase();
	checker.mockResolvedValue(
		new Response(`${newDigest.slice(5)}:7`, {
			status: 200,
			headers: { "Content-Type": "text/plain" },
		}),
	);
	const changed = await call(
		"/change-password",
		{ currentPassword: owner.password, newPassword },
		cookie,
	);
	expect(changed.status).toBe(400);
	expect(await changed.json()).toMatchObject({ code: "PASSWORD_COMPROMISED" });
});

it("follows required, offline-allowed, and disabled breach-check policies", async () => {
	for (const [mode, expected] of [
		["required", 503],
		["allow-offline", 201],
		["disabled", 201],
	] as const) {
		vi.stubEnv("ANCHARR_HIBP_MODE", mode);
		const checker = vi.fn().mockRejectedValue(new Error("Synthetic offline"));
		vi.stubGlobal("fetch", checker);
		const { setup } = await openAuth();
		expect((await setup(owner)).status).toBe(expected);
		if (mode === "disabled") expect(checker).not.toHaveBeenCalled();
		else expect(checker).toHaveBeenCalled();
	}
});

async function expectCompromisedPassword(
	checker: ReturnType<typeof vi.fn>,
	password: string,
	request: () => Promise<Response>,
) {
	const digest = createHash("sha1")
		.update(password)
		.digest("hex")
		.toUpperCase();
	checker.mockClear();
	checker.mockResolvedValue(
		new Response(`${digest.slice(5)}:42`, {
			status: 200,
			headers: { "Content-Type": "text/plain" },
		}),
	);
	const response = await request();
	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({
		code: "PASSWORD_COMPROMISED",
		message:
			"This password appears in a known breach. Choose a different password.",
	});
	expect(checker).toHaveBeenCalledTimes(1);
	expect(String(checker.mock.calls[0][0])).toBe(
		`https://api.pwnedpasswords.com/range/${digest.slice(0, 5)}`,
	);
	const outbound = JSON.stringify(checker.mock.calls[0]);
	expect(outbound).not.toContain(password);
	expect(outbound).not.toContain(digest);
	expect(outbound).not.toContain(digest.slice(5));
	expect([null, undefined]).toContain(checker.mock.calls[0][1]?.body);
}

async function expectOfflinePasswordCheck(
	checker: ReturnType<typeof vi.fn>,
	mode: "required" | "allow-offline",
	request: () => Promise<Response>,
) {
	checker.mockClear();
	checker.mockRejectedValue(new Error("Synthetic offline"));
	const response = await request();
	expect(response.status).toBe(mode === "required" ? 503 : 200);
	expect(checker).toHaveBeenCalledTimes(1);
	if (mode === "required")
		expect(await response.json()).toMatchObject({
			code: "PASSWORD_CHECK_UNAVAILABLE",
			message:
				"Password breach checking is unavailable. Try again when online.",
		});
}

it("checks reset-password with k-anonymity and explicit offline policy", async () => {
	const password = "reset-synthetic-passphrase-compromised";
	for (const mode of ["required", "allow-offline", "disabled"] as const) {
		vi.stubEnv("ANCHARR_HIBP_MODE", mode);
		const checker = vi.fn().mockImplementation(
			async () =>
				new Response("0123456789ABCDEF:1", {
					status: 200,
					headers: { "Content-Type": "text/plain" },
				}),
		);
		vi.stubGlobal("fetch", checker);
		const { dir, setup, call } = await openAuth();
		expect((await setup(owner)).status).toBe(201);
		expect(
			(
				await call("/request-password-reset", {
					email: owner.email,
					redirectTo: `${origin}/#reset-password`,
				})
			).status,
		).toBe(200);
		const [message] = await waitForEmail(dir, "password-reset");
		const link = new URL(emailLink(message));
		const token =
			link.searchParams.get("token") ??
			link.pathname.split("/reset-password/")[1]?.split("/")[0];
		expect(token).toBeTruthy();
		const request = () =>
			call("/reset-password", { newPassword: password, token });
		if (mode === "disabled") {
			expect((await request()).status).toBe(200);
			expect(checker).not.toHaveBeenCalled();
			continue;
		}
		await expectCompromisedPassword(checker, password, request);
		await expectOfflinePasswordCheck(checker, mode, request);
	}
});

it("checks admin create-user with k-anonymity and explicit offline policy", async () => {
	const password = "create-synthetic-passphrase-compromised";
	for (const mode of ["required", "allow-offline", "disabled"] as const) {
		vi.stubEnv("ANCHARR_HIBP_MODE", mode);
		const checker = vi.fn().mockImplementation(
			async () =>
				new Response("0123456789ABCDEF:1", {
					status: 200,
					headers: { "Content-Type": "text/plain" },
				}),
		);
		vi.stubGlobal("fetch", checker);
		const { setup, call } = await openAuth();
		expect((await setup(owner)).status).toBe(201);
		const adminCookie = cookieOf(
			await call("/sign-in/email", {
				email: owner.email,
				password: owner.password,
			}),
		);
		const request = () =>
			call(
				"/admin/create-user",
				{
					name: "Synthetic Member",
					email: "member@example.test",
					password,
					role: "user",
				},
				adminCookie,
				{ "X-Ancharr-Expected-Organization": "home" },
			);
		if (mode === "disabled") {
			expect((await request()).status).toBe(200);
			expect(checker).not.toHaveBeenCalled();
			continue;
		}
		await expectCompromisedPassword(checker, password, request);
		await expectOfflinePasswordCheck(checker, mode, request);
	}
});

it("checks admin set-user-password with k-anonymity and explicit offline policy", async () => {
	const password = "admin-synthetic-passphrase-compromised";
	for (const mode of ["required", "allow-offline", "disabled"] as const) {
		vi.stubEnv("ANCHARR_HIBP_MODE", mode);
		const checker = vi.fn().mockImplementation(
			async () =>
				new Response("0123456789ABCDEF:1", {
					status: 200,
					headers: { "Content-Type": "text/plain" },
				}),
		);
		vi.stubGlobal("fetch", checker);
		const { setup, call } = await openAuth();
		expect((await setup(owner)).status).toBe(201);
		const adminCookie = cookieOf(
			await call("/sign-in/email", {
				email: owner.email,
				password: owner.password,
			}),
		);
		const created = await call(
			"/admin/create-user",
			{
				name: "Synthetic Member",
				email: "member@example.test",
				password: "member-synthetic-passphrase-1",
				role: "user",
			},
			adminCookie,
			{ "X-Ancharr-Expected-Organization": "home" },
		);
		expect(created.status).toBe(200);
		const member = (await created.json()).user as { id: string };
		const request = () =>
			call(
				"/admin/set-user-password",
				{ userId: member.id, newPassword: password },
				adminCookie,
			);
		if (mode === "disabled") {
			expect((await request()).status).toBe(200);
			expect(checker).not.toHaveBeenCalled();
			continue;
		}
		await expectCompromisedPassword(checker, password, request);
		await expectOfflinePasswordCheck(checker, mode, request);
	}
});

it("keeps username, guest, and username-availability endpoints disabled by default", async () => {
	const { mod, setup, call } = await openAuth();
	expect((await call("/sign-in/anonymous", {})).status).toBe(403);
	await setup(owner);
	const disabledBearerSignIn = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(disabledBearerSignIn.headers.get("set-auth-token")).toBeNull();
	const disabledBearerToken = cookieOf(disabledBearerSignIn).match(
		/better-auth\.session_token=([^;]+)/,
	)?.[1];
	expect(disabledBearerToken).toBeTruthy();
	await expect(
		mod.auth.api.getSession({
			headers: new Headers({ Authorization: `Bearer ${disabledBearerToken}` }),
		}),
	).rejects.toMatchObject({ status: "FORBIDDEN" });
	expect(
		(
			await call("/sign-in/username", {
				username: "owner",
				password: owner.password,
			})
		).status,
	).toBe(403);
	expect(
		(await call("/is-username-available", { username: "owner" })).status,
	).toBe(404);
	expect(
		(
			await call("/sign-in/magic-link", {
				email: owner.email,
				callbackURL: `${origin}/`,
			})
		).status,
	).toBe(403);
	expect(
		(
			await call("/email-otp/send-verification-otp", {
				email: owner.email,
				type: "sign-in",
			})
		).status,
	).toBe(403);
	expect(
		(
			await call("/sign-in/phone-number", {
				phoneNumber: "+15551234567",
				password: owner.password,
			})
		).status,
	).toBe(403);
	expect((await call("/token")).status).toBe(404);
	expect((await call("/jwks")).status).toBe(404);
	expect((await call("/one-time-token/generate")).status).toBe(404);
	expect((await call("/multi-session/list-device-sessions")).status).toBe(404);
	expect(
		(await call("/multi-session/set-active", { sessionToken: "synthetic" }))
			.status,
	).toBe(404);
	expect(disabledBearerSignIn.headers.getSetCookie().join("; ")).not.toContain(
		"_multi-",
	);
});

it("supports provisioned usernames and sample-only guest account conversion", async () => {
	vi.stubEnv("ANCHARR_USERNAME_AUTH", "true");
	vi.stubEnv("ANCHARR_ANONYMOUS_AUTH", "true");
	const { sqlite, setup, call } = await openAuth();
	expect((await call("/sign-in/anonymous", {})).status).toBe(403);
	expect(await (await setup()).json()).toMatchObject({
		authMethods: { username: true, anonymous: true },
	});
	await setup(owner);
	const adminCookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	// A person who already has an account chooses a user name once.
	expect(
		(await call("/update-user", { username: "The.Owner" }, adminCookie)).status,
	).toBe(200);
	expect(
		(
			await call("/sign-in/username", {
				username: "the.owner",
				password: owner.password,
			})
		).status,
	).toBe(200);
	expect(
		(await call("/update-user", { username: "other" }, adminCookie)).status,
	).toBe(400);
	// The password of a proxy is refused with a reason, not with a server error.
	const proxied = await setup(undefined, { Authorization: "Basic c3ludGg=" });
	expect(proxied.status).toBe(403);
	expect((await proxied.json()).error).toContain("in front of Ancharr");
	expect(
		(
			await call(
				"/admin/create-user",
				{
					name: "Member",
					email: "member@example.test",
					password: owner.password,
					role: "user",
					data: { username: "Test.User" },
				},
				adminCookie,
				{ "X-Ancharr-Expected-Organization": "home" },
			)
		).status,
	).toBe(200);
	expect(
		sqlite
			.prepare('SELECT username, displayUsername FROM "user" WHERE email = ?')
			.get("member@example.test"),
	).toMatchObject({ username: "test.user", displayUsername: "Test.User" });
	const memberCookie = cookieOf(
		await call("/sign-in/username", {
			username: "test.user",
			password: owner.password,
		}),
	);
	expect(memberCookie).toContain("session_token");
	expect(
		(await call("/admin/list-users", undefined, memberCookie)).status,
	).toBe(403);

	const guestCookie = cookieOf(await call("/sign-in/anonymous", {}));
	const guest = await (
		await call("/get-session", undefined, guestCookie)
	).json();
	expect(guest.user).toMatchObject({ isAnonymous: true, role: "user" });
	const { authorize } = await import("./auth.server");
	const denied = await authorize(
		new Request(`${origin}/api/kb`, {
			headers: { Cookie: guestCookie },
		}),
		"member",
	);
	expect(denied).toBeInstanceOf(Response);
	expect((denied as Response).status).toBe(403);

	const converted = cookieOf(
		await call(
			"/sign-in/email",
			{ email: owner.email, password: owner.password },
			guestCookie,
		),
	);
	const ownerSession = await (
		await call("/get-session", undefined, converted)
	).json();
	expect(ownerSession.user.email).toBe(owner.email);
	expect(
		sqlite
			.prepare('SELECT COUNT(*) AS count FROM "user" WHERE isAnonymous = 1')
			.get(),
	).toEqual({ count: 0 });
});

it("issues hashed single-use Magic Links only to eligible verified accounts", async () => {
	vi.stubEnv("ANCHARR_MAGIC_LINK_AUTH", "true");
	const { dir, sqlite, mod, setup, call } = await openAuth();
	await setup(owner);
	const first = await call("/sign-in/magic-link", {
		email: owner.email,
		callbackURL: `${origin}/`,
	});
	expect(first.status).toBe(200);
	const [unverified] = await waitForEmail(dir, "magic-link");
	expect(unverified.text).not.toContain("/magic-link/verify");

	await call("/send-verification-email", {
		email: owner.email,
		callbackURL: `${origin}/#settings`,
	});
	let verification: OutboxMessage[] = [];
	await vi.waitFor(() => {
		verification = outboxMessages(dir).filter(
			(message) =>
				message.kind === "email-verification" && message.to === owner.email,
		);
		expect(verification.length).toBeGreaterThan(0);
	});
	await mod.auth.handler(new Request(emailLink(verification[0])));

	const requested = await call("/sign-in/magic-link", {
		email: owner.email,
		callbackURL: `${origin}/`,
	});
	expect(requested.status).toBe(200);
	const responseBody = await requested.json();
	const messages = await waitForEmail(dir, "magic-link", 2);
	const link = emailLink(messages[1]);
	expect(link).toContain("/magic-link/verify");
	const token = new URL(link).searchParams.get("token");
	expect(token).toBeTruthy();
	const stored = sqlite
		.prepare("SELECT identifier, value FROM verification")
		.all();
	expect(JSON.stringify(stored)).not.toContain(token);
	const unknown = await call("/sign-in/magic-link", {
		email: "unknown@example.test",
		callbackURL: `${origin}/`,
	});
	expect(unknown.status).toBe(200);
	expect(await unknown.json()).toEqual(responseBody);
	expect(sqlite.prepare('SELECT COUNT(*) AS count FROM "user"').get()).toEqual({
		count: 1,
	});

	const redeemed = await mod.auth.handler(new Request(link));
	expect(redeemed.status).toBe(302);
	const cookie = cookieOf(redeemed);
	const session = await (await call("/get-session", undefined, cookie)).json();
	expect(session.user.email).toBe(owner.email);
	const replay = await mod.auth.handler(new Request(link));
	expect(replay.headers.get("Location")).toContain("error=INVALID_TOKEN");

	await call("/sign-in/magic-link", {
		email: owner.email,
		callbackURL: `${origin}/`,
	});
	const expiring = await waitForEmail(dir, "magic-link", 3);
	sqlite
		.prepare(
			"UPDATE verification SET expiresAt = ? WHERE identifier LIKE 'magic-link:%'",
		)
		.run(new Date(Date.now() - 1000).toISOString());
	const expired = await mod.auth.handler(new Request(emailLink(expiring[2])));
	expect(expired.headers.get("Location")).toContain("error=INVALID_TOKEN");
});

it("revokes Magic Link eligibility when 2FA is enabled before or after issuance", async () => {
	vi.stubEnv("ANCHARR_MAGIC_LINK_AUTH", "true");
	const { dir, sqlite, mod, setup, call } = await openAuth();
	await setup(owner);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	await call("/send-verification-email", {
		email: owner.email,
		callbackURL: `${origin}/#settings`,
	});
	let verification: OutboxMessage[] = [];
	await vi.waitFor(() => {
		verification = outboxMessages(dir).filter(
			(message) =>
				message.kind === "email-verification" && message.to === owner.email,
		);
		expect(verification.length).toBeGreaterThan(0);
	});
	await mod.auth.handler(new Request(emailLink(verification[0])));
	await call("/sign-in/magic-link", {
		email: owner.email,
		callbackURL: `${origin}/`,
	});
	const issued = await waitForEmail(dir, "magic-link");
	const enabled = await call(
		"/two-factor/enable",
		{ password: owner.password, method: "totp" },
		cookie,
	);
	const enrollment = await enabled.json();
	await call(
		"/two-factor/verify-totp",
		{ code: authenticatorCode(enrollment.totpURI) },
		cookie,
	);
	const sessions = sqlite
		.prepare("SELECT COUNT(*) AS count FROM session")
		.get();
	const stale = await mod.auth.handler(new Request(emailLink(issued[0])));
	expect(stale.headers.get("Location")).toContain("error=INVALID_TOKEN");
	expect(cookieOf(stale)).not.toContain("session_token");
	expect(sqlite.prepare("SELECT COUNT(*) AS count FROM session").get()).toEqual(
		sessions,
	);

	const response = await call("/sign-in/magic-link", {
		email: owner.email,
		callbackURL: `${origin}/`,
	});
	expect(response.status).toBe(200);
	const messages = await waitForEmail(dir, "magic-link", 2);
	expect(messages[1].text).not.toContain("/magic-link/verify");
});

it("supports Email OTP verification, rotation, sign-in, attempts, expiry, and 2FA policy", async () => {
	vi.stubEnv("ANCHARR_EMAIL_OTP_AUTH", "true");
	const { dir, sqlite, setup, call } = await openAuth();
	await setup(owner);
	expect(
		(
			await call("/email-otp/send-verification-otp", {
				email: owner.email,
				type: "sign-in",
			})
		).status,
	).toBe(200);
	expect(
		outboxMessages(dir).filter((message) => message.kind === "email-otp"),
	).toHaveLength(0);
	expect(
		sqlite
			.prepare("SELECT 1 FROM verification WHERE identifier = ?")
			.get(`sign-in-otp-${owner.email}`),
	).toBeUndefined();

	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "email-verification",
	});
	let codes = await waitForEmail(dir, "email-otp", 1);
	const firstVerification = emailOtpCode(codes[0]);
	expect(
		JSON.stringify(
			sqlite.prepare("SELECT identifier, value FROM verification").all(),
		),
	).not.toContain(firstVerification);
	const wrong = String((Number(firstVerification) + 1) % 1_000_000).padStart(
		6,
		"0",
	);
	for (let attempt = 0; attempt < 3; attempt++)
		await call("/email-otp/verify-email", {
			email: owner.email,
			otp: wrong,
		});
	await expect(
		(
			await call("/email-otp/verify-email", {
				email: owner.email,
				otp: firstVerification,
			})
		).json(),
	).resolves.toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "email-verification",
	});
	codes = await waitForEmail(dir, "email-otp", 2);
	expect(
		(
			await call("/email-otp/verify-email", {
				email: owner.email,
				otp: emailOtpCode(codes[1]),
			})
		).status,
	).toBe(200);

	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "sign-in",
	});
	codes = await waitForEmail(dir, "email-otp", 3);
	const oldSignIn = emailOtpCode(codes[2]);
	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "sign-in",
	});
	codes = await waitForEmail(dir, "email-otp", 4);
	const currentSignIn = emailOtpCode(codes[3]);
	expect(currentSignIn).not.toBe(oldSignIn);
	expect(
		(
			await call("/sign-in/email-otp", {
				email: owner.email,
				otp: oldSignIn,
			})
		).status,
	).toBe(400);
	const redeemed = await call("/sign-in/email-otp", {
		email: owner.email,
		otp: currentSignIn,
	});
	expect(redeemed.status).toBe(200);
	const cookie = cookieOf(redeemed);
	expect(
		(await (await call("/get-session", undefined, cookie)).json()).user.email,
	).toBe(owner.email);

	const unknownCount = outboxMessages(dir).length;
	await call("/email-otp/send-verification-otp", {
		email: "unknown@example.test",
		type: "sign-in",
	});
	expect(outboxMessages(dir)).toHaveLength(unknownCount);
	expect(
		sqlite
			.prepare("SELECT 1 FROM verification WHERE identifier = ?")
			.get("sign-in-otp-unknown@example.test"),
	).toBeUndefined();
	expect(
		(
			await call("/sign-in/email-otp", {
				email: "unknown@example.test",
				otp: currentSignIn,
			})
		).status,
	).toBe(400);
	expect(sqlite.prepare('SELECT COUNT(*) AS count FROM "user"').get()).toEqual({
		count: 1,
	});

	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "sign-in",
	});
	codes = await waitForEmail(dir, "email-otp", 5);
	sqlite
		.prepare("UPDATE verification SET expiresAt = ?")
		.run(new Date(Date.now() - 1000).toISOString());
	expect(
		(
			await call("/sign-in/email-otp", {
				email: owner.email,
				otp: emailOtpCode(codes[4]),
			})
		).status,
	).toBe(400);

	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "sign-in",
	});
	codes = await waitForEmail(dir, "email-otp", 6);
	const preTwoFactorCode = emailOtpCode(codes[5]);
	const enabled = await call(
		"/two-factor/enable",
		{ password: owner.password, method: "totp" },
		cookie,
	);
	const enrollment = await enabled.json();
	await call(
		"/two-factor/verify-totp",
		{ code: authenticatorCode(enrollment.totpURI) },
		cookie,
	);
	const sessions = sqlite
		.prepare("SELECT COUNT(*) AS count FROM session")
		.get();
	const stale = await call("/sign-in/email-otp", {
		email: owner.email,
		otp: preTwoFactorCode,
	});
	expect(stale.status).toBe(400);
	expect(await stale.json()).toMatchObject({ code: "INVALID_OTP" });
	expect(cookieOf(stale)).not.toContain("session_token");
	expect(sqlite.prepare("SELECT COUNT(*) AS count FROM session").get()).toEqual(
		sessions,
	);
	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "sign-in",
	});
	expect(outboxMessages(dir)).toHaveLength(6);
	expect(
		sqlite
			.prepare("SELECT 1 FROM verification WHERE identifier = ?")
			.get(`sign-in-otp-${owner.email}`),
	).toBeUndefined();
});

it("uses Email OTP for reset revocation and verified email changes", async () => {
	vi.stubEnv("ANCHARR_EMAIL_OTP_AUTH", "true");
	const { dir, sqlite, setup, call } = await openAuth();
	await setup(owner);
	let cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	await call("/email-otp/request-password-reset", { email: owner.email });
	let codes = await waitForEmail(dir, "email-otp", 1);
	const resetCode = emailOtpCode(codes[0]);
	expect(
		(
			await call("/email-otp/reset-password", {
				email: owner.email,
				otp: resetCode,
				password: "short",
			})
		).status,
	).toBe(400);
	const newPassword = "new-synthetic-passphrase-43";
	expect(
		(
			await call("/email-otp/reset-password", {
				email: owner.email,
				otp: resetCode,
				password: newPassword,
			})
		).status,
	).toBe(200);
	expect(
		await (await call("/get-session", undefined, cookie)).json(),
	).toBeNull();
	cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: newPassword,
		}),
	);

	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "email-verification",
	});
	codes = await waitForEmail(dir, "email-otp", 2);
	await call("/email-otp/verify-email", {
		email: owner.email,
		otp: emailOtpCode(codes[1]),
	});
	await call("/email-otp/send-verification-otp", {
		email: owner.email,
		type: "email-verification",
	});
	codes = await waitForEmail(dir, "email-otp", 3);
	const newEmail = "otp-new-owner@example.test";
	expect(
		(
			await call(
				"/email-otp/request-email-change",
				{ newEmail, otp: emailOtpCode(codes[2]) },
				cookie,
			)
		).status,
	).toBe(200);
	let newEmailCodes: OutboxMessage[] = [];
	await vi.waitFor(() => {
		newEmailCodes = outboxMessages(dir).filter(
			(message) => message.kind === "email-otp" && message.to === newEmail,
		);
		expect(newEmailCodes).toHaveLength(1);
	});
	expect(
		(
			await call(
				"/email-otp/change-email",
				{ newEmail, otp: emailOtpCode(newEmailCodes[0]) },
				cookie,
			)
		).status,
	).toBe(200);
	expect(
		sqlite.prepare('SELECT email, emailVerified FROM "user"').get(),
	).toMatchObject({ email: newEmail, emailVerified: 1 });
});

it("supports verified phone sign-in, attempts, updates, 2FA, and SMS recovery", async () => {
	vi.stubEnv("ANCHARR_PHONE_AUTH", "true");
	const { dir, sqlite, setup, call } = await openAuth();
	await setup(owner);
	let cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	expect(await (await setup()).json()).toMatchObject({
		authMethods: { phone: true },
	});
	const phone = "+15551234567";
	expect(
		(await call("/phone-number/send-otp", { phoneNumber: "123" })).status,
	).toBe(400);
	expect(
		(await call("/phone-number/send-otp", { phoneNumber: phone })).status,
	).toBe(200);
	const [verification] = await waitForSms(dir, "phone-verification");
	const sessionCount = sqlite
		.prepare("SELECT COUNT(*) AS count FROM session")
		.get();
	expect(
		(
			await call(
				"/phone-number/verify",
				{
					phoneNumber: phone,
					code: verification.code,
					disableSession: true,
					updatePhoneNumber: true,
				},
				cookie,
			)
		).status,
	).toBe(200);
	expect(sqlite.prepare("SELECT COUNT(*) AS count FROM session").get()).toEqual(
		sessionCount,
	);
	expect(
		sqlite.prepare('SELECT phoneNumber, phoneNumberVerified FROM "user"').get(),
	).toMatchObject({ phoneNumber: phone, phoneNumberVerified: 1 });

	const updatedPhone = "+15557654321";
	await call("/phone-number/send-otp", { phoneNumber: updatedPhone });
	const updated = await waitForSms(dir, "phone-verification", 2);
	const wrong = String((Number(updated[1].code) + 1) % 1_000_000).padStart(
		6,
		"0",
	);
	for (let attempt = 0; attempt < 3; attempt++)
		await call(
			"/phone-number/verify",
			{
				phoneNumber: updatedPhone,
				code: wrong,
				disableSession: true,
				updatePhoneNumber: true,
			},
			cookie,
		);
	expect(
		(
			await call(
				"/phone-number/verify",
				{
					phoneNumber: updatedPhone,
					code: updated[1].code,
					disableSession: true,
					updatePhoneNumber: true,
				},
				cookie,
			)
		).status,
	).toBe(403);

	const phoneCookie = cookieOf(
		await call("/sign-in/phone-number", {
			phoneNumber: phone,
			password: owner.password,
		}),
	);
	expect(
		(await (await call("/get-session", undefined, phoneCookie)).json()).user
			.phoneNumber,
	).toBe(phone);
	const enabled = await call(
		"/two-factor/enable",
		{ password: owner.password, method: "totp" },
		phoneCookie,
	);
	const enrollment = await enabled.json();
	await call(
		"/two-factor/verify-totp",
		{ code: authenticatorCode(enrollment.totpURI) },
		phoneCookie,
	);
	await call("/sign-out", {}, phoneCookie);
	const sessions = sqlite
		.prepare("SELECT COUNT(*) AS count FROM session")
		.get();
	await call("/phone-number/send-otp", { phoneNumber: phone });
	const verificationAfterTwoFactor = await waitForSms(
		dir,
		"phone-verification",
		3,
	);
	const unauthenticated = await call("/phone-number/verify", {
		phoneNumber: phone,
		code: verificationAfterTwoFactor[2].code,
	});
	expect(unauthenticated.status).toBe(200);
	expect(await unauthenticated.json()).toMatchObject({ token: null });
	expect(cookieOf(unauthenticated)).not.toContain("session_token");
	expect(sqlite.prepare("SELECT COUNT(*) AS count FROM session").get()).toEqual(
		sessions,
	);
	const challenge = await call("/sign-in/phone-number", {
		phoneNumber: phone,
		password: owner.password,
	});
	expect(await challenge.json()).toMatchObject({ twoFactorRedirect: true });
	const verified = await call(
		"/two-factor/verify-totp",
		{ code: authenticatorCode(enrollment.totpURI) },
		cookieOf(challenge),
	);
	expect(verified.status).toBe(200);
	cookie = cookieOf(verified);

	expect(
		(await call("/phone-number/request-password-reset", { phoneNumber: phone }))
			.status,
	).toBe(200);
	const [reset] = await waitForSms(dir, "password-reset");
	expect(
		(
			await call("/phone-number/reset-password", {
				phoneNumber: phone,
				otp: reset.code,
				newPassword: "short",
			})
		).status,
	).toBe(400);
	const newPassword = "new-synthetic-passphrase-43";
	expect(
		(
			await call("/phone-number/reset-password", {
				phoneNumber: phone,
				otp: reset.code,
				newPassword,
			})
		).status,
	).toBe(200);
	expect(
		await (await call("/get-session", undefined, cookie)).json(),
	).toBeNull();
	expect(
		(
			await call("/sign-in/phone-number", {
				phoneNumber: phone,
				password: newPassword,
			})
		).status,
	).toBe(200);

	const unknownPhone = "+15550000000";
	await call("/phone-number/send-otp", { phoneNumber: unknownPhone });
	const unknown = await waitForSms(dir, "phone-verification", 4);
	expect(
		(
			await call("/phone-number/verify", {
				phoneNumber: unknownPhone,
				code: unknown[3].code,
				disableSession: true,
			})
		).status,
	).toBeGreaterThanOrEqual(400);
	expect(sqlite.prepare('SELECT COUNT(*) AS count FROM "user"').get()).toEqual({
		count: 1,
	});
});

it("switches and revokes opt-in browser accounts with typed access and cookie-only last-login tracking", async () => {
	vi.stubEnv("ANCHARR_MULTI_SESSION_AUTH", "true");
	const { mod, setup, call } = await openAuth();
	await setup(owner);
	const first = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(first.status).toBe(200);
	expect(first.headers.getSetCookie().join("; ")).toContain(
		"better-auth.last_used_login_method=email",
	);
	let browserCookie = cookieOf(first);
	expect(
		await (await call("/get-session", undefined, browserCookie)).json(),
	).toMatchObject({
		user: { email: owner.email },
		access: { canManageUsers: true },
	});
	const created = await mod.auth.api.createUser({
		body: {
			name: "Synthetic Member",
			email: "member@example.test",
			password: "member-synthetic-passphrase-1",
			role: "user",
		},
	});
	const second = await call(
		"/sign-in/email",
		{
			email: "member@example.test",
			password: "member-synthetic-passphrase-1",
		},
		browserCookie,
	);
	expect(second.status).toBe(200);
	browserCookie = mergeCookies(browserCookie, cookieOf(second));
	expect(
		await (await call("/get-session", undefined, browserCookie)).json(),
	).toMatchObject({
		user: { id: created.user.id },
		access: { canManageUsers: false },
	});
	expect(
		await (await setup(undefined, { Cookie: browserCookie })).json(),
	).toMatchObject({ authMethods: { multiSession: true } });

	const listed = await call(
		"/multi-session/list-device-sessions",
		undefined,
		browserCookie,
	);
	expect(listed.status).toBe(200);
	const accounts = (await listed.json()) as {
		session: { token: string };
		user: { id: string; email: string };
	}[];
	expect(accounts).toHaveLength(2);
	const ownerAccount = accounts.find((item) => item.user.email === owner.email);
	const memberAccount = accounts.find(
		(item) => item.user.id === created.user.id,
	);
	expect(ownerAccount).toBeTruthy();
	expect(memberAccount).toBeTruthy();
	if (!ownerAccount || !memberAccount) throw new Error("Missing test accounts");

	const switched = await call(
		"/multi-session/set-active",
		{ sessionToken: ownerAccount.session.token },
		browserCookie,
	);
	expect(switched.status).toBe(200);
	browserCookie = mergeCookies(browserCookie, cookieOf(switched));
	expect(
		await (await call("/get-session", undefined, browserCookie)).json(),
	).toMatchObject({
		user: { email: owner.email },
		access: { canManageUsers: true },
	});

	const revoked = await call(
		"/multi-session/revoke",
		{ sessionToken: memberAccount.session.token },
		browserCookie,
	);
	expect(revoked.status).toBe(200);
	browserCookie = mergeCookies(browserCookie, cookieOf(revoked));
	expect(
		await (
			await call(
				"/multi-session/list-device-sessions",
				undefined,
				browserCookie,
			)
		).json(),
	).toHaveLength(1);

	const removed = await call(
		"/multi-session/revoke",
		{ sessionToken: ownerAccount.session.token },
		browserCookie,
	);
	expect(removed.status).toBe(200);
	browserCookie = mergeCookies(browserCookie, cookieOf(removed));
	expect(
		await (await call("/get-session", undefined, browserCookie)).json(),
	).toBeNull();
});

it("verifies rotating JWTs, revokes bearer sessions, and keeps one-time tokens hashed and single-use", async () => {
	vi.stubEnv("ANCHARR_JWT_AUTH", "true");
	vi.stubEnv("ANCHARR_BEARER_AUTH", "true");
	vi.stubEnv("ANCHARR_ONE_TIME_TOKEN_AUTH", "true");
	vi.stubEnv("ANCHARR_JWT_ROTATION_SECONDS", "1");
	const { sqlite, mod, setup, call } = await openAuth();
	await setup(owner);
	const initialSignIn = await call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	expect(initialSignIn.headers.get("set-auth-token")).toBeTruthy();
	expect(initialSignIn.headers.get("Cache-Control")).toBe("no-store");
	let cookie = cookieOf(initialSignIn);
	const firstResponse = await call("/token", undefined, cookie);
	expect(firstResponse.status).toBe(200);
	expect(firstResponse.headers.get("Cache-Control")).toBe("no-store");
	const first = (await firstResponse.json()).token as string;
	const firstKeysResponse = await call("/jwks");
	expect(firstKeysResponse.status).toBe(200);
	const firstKeys = (await firstKeysResponse.json()).keys;
	const verifiedFirst = verifyJwt(first, firstKeys);
	expect(verifiedFirst).toMatchObject({ role: "admin" });
	expect(verifiedFirst.email).toBeUndefined();
	const firstKid = JSON.parse(
		Buffer.from(first.split(".")[0], "base64url").toString(),
	).kid;

	await new Promise((resolve) => setTimeout(resolve, 1100));
	const secondResponse = await call("/token", undefined, cookie);
	const second = (await secondResponse.json()).token as string;
	const secondKid = JSON.parse(
		Buffer.from(second.split(".")[0], "base64url").toString(),
	).kid;
	expect(secondKid).not.toBe(firstKid);
	const secondKeys = (await (await call("/jwks")).json()).keys;
	expect(secondKeys.length).toBeGreaterThan(1);
	verifyJwt(first, secondKeys);

	const sessionToken = cookie.match(/better-auth\.session_token=([^;]+)/)?.[1];
	expect(sessionToken).toBeTruthy();
	if (!sessionToken) throw new Error("Missing synthetic session token");
	const bearerSessionResult = await bearerSession(mod.auth, sessionToken);
	expect(bearerSessionResult.user.email).toBe(owner.email);
	expect((await call("/sign-out", {}, cookie)).status).toBe(200);
	expect(await bearerSession(mod.auth, sessionToken)).toBeNull();

	cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const generated = await call("/one-time-token/generate", undefined, cookie);
	expect(generated.status).toBe(200);
	expect(generated.headers.get("Cache-Control")).toBe("no-store");
	const oneTime = (await generated.json()).token as string;
	expect(
		JSON.stringify(
			sqlite.prepare("SELECT identifier, value FROM verification").all(),
		),
	).not.toContain(oneTime);
	expect(
		(await call("/one-time-token/verify", { token: oneTime })).status,
	).toBe(200);
	expect(
		(await call("/one-time-token/verify", { token: oneTime })).status,
	).toBe(400);

	const expiringResponse = await call(
		"/one-time-token/generate",
		undefined,
		cookie,
	);
	const expiring = (await expiringResponse.json()).token as string;
	sqlite
		.prepare("UPDATE verification SET expiresAt = ?")
		.run(new Date(Date.now() - 1000).toISOString());
	expect(
		(await call("/one-time-token/verify", { token: expiring })).status,
	).toBe(400);
});

it("refuses open signup and raw API-key routes", async () => {
	const { sqlite, setup, call } = await openAuth();
	const signUp = await call("/sign-up/email", {
		...owner,
		email: "intruder@example.test",
	});
	expect(signUp.status).toBe(400);
	expect(sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get()).toEqual({
		n: 0,
	});

	await setup(owner);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	expect(
		(await call("/api-key/create", { name: "agent" }, cookie)).status,
	).toBe(403);
	expect((await call("/api-key/list", undefined, cookie)).status).toBe(403);
	expect(sqlite.prepare("SELECT COUNT(*) AS n FROM apikey").get()).toEqual({
		n: 0,
	});
});

it("rejects proxies and other hosts for localhost setup and limits request size", async () => {
	const { mod, setup } = await openAuth();
	const enrolled = owner;
	for (const [name, value] of [
		["Forwarded", "for=192.0.2.7"],
		["X-Forwarded-For", "192.0.2.7"],
		["X-Forwarded-Host", "ancharr.example.test"],
		["X-Real-IP", "192.0.2.7"],
	])
		expect((await setup(enrolled, { [name]: value })).status).toBe(403);
	const proxiedHost = await mod.handleSetup(
		new Request("http://ancharr.example.test/api/setup", {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: origin },
			body: JSON.stringify(enrolled),
		}),
	);
	expect(proxiedHost.status).toBe(403);
	expect((await setup({ ...enrolled, name: "x".repeat(5000) })).status).toBe(
		413,
	);
	expect(await (await setup()).json()).toMatchObject({ needsSetup: true });
	expect((await setup(enrolled)).status).toBe(201);

	const remote = await openAuth({ url: "https://ancharr.example.test" });
	const response = await remote.mod.handleSetup(
		new Request("http://localhost:3077/api/setup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "https://ancharr.example.test",
			},
			body: JSON.stringify(owner),
		}),
	);
	expect(response.status).toBe(403);
	expect((await response.json()).error).toContain("HTTPS");
	expect(await (await remote.setup()).json()).toMatchObject({
		needsSetup: true,
	});
});

it("enrolls once through the configured HTTPS host only with trusted proxy proof", async () => {
	const host = "ancharr.example.test:8443";
	const url = `https://${host}`;
	const { mod, dir } = await openAuth({ url });
	expect((await mod.auth.$context).options.advanced).toMatchObject({
		useSecureCookies: true,
	});
	const proof = randomBytes(32).toString("hex");
	writeFileSync(
		join(dir, ".lan-setup.sha256"),
		createHash("sha256").update(proof).digest("hex"),
		{ mode: 0o600 },
	);
	const trustedHeaders = { "X-Ancharr-Enrollment": proof };
	const post = (headers = {}, body: object = owner) =>
		mod.handleSetup(
			new Request(`http://${host}/api/setup`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: url,
					Host: host,
					"X-Forwarded-Proto": "https",
					"X-Forwarded-For": "192.0.2.7",
					...headers,
				},
				body: JSON.stringify(body),
			}),
		);
	for (const headers of [
		{ Origin: "" },
		{ Origin: "https://ancharr.example.test" },
		{ Host: "other.example.test" },
		{ "Sec-Fetch-Site": "same-site" },
		{ "X-Forwarded-Proto": "http" },
	])
		expect((await post(headers)).status).toBe(403);
	expect((await post()).status).toBe(403);
	// The proof does not outweigh a forwarded address from outside, or a tunnel.
	expect((await post(trustedHeaders)).status).toBe(403);
	const home = { ...trustedHeaders, "X-Forwarded-For": "10.20.30.24" };
	expect(
		(await post({ ...home, "Cf-Ray": "230b030023ae2822-SJC" })).status,
	).toBe(403);
	expect((await post(home)).status).toBe(201);
	expect(existsSync(join(dir, ".setup-code"))).toBe(false);
	expect((await post(trustedHeaders)).status).toBe(409);
});

it("never allows a non-local HTTP origin to enroll an owner", async () => {
	const { setup } = await openAuth({
		url: "http://nas.example.test",
	});
	expect((await setup(owner, { "X-Forwarded-Proto": "https" })).status).toBe(
		403,
	);
});

it("preserves a legacy setup file until the first owner is claimed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-auth-stale-code-"));
	writeFileSync(join(dir, ".setup-code"), "obsolete generated secret", {
		mode: 0o600,
	});
	const { setup } = await openAuth({ dir });
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	expect(existsSync(join(dir, ".setup-code"))).toBe(true);
	expect((await setup(owner, { "Sec-Fetch-Site": "same-origin" })).status).toBe(
		201,
	);
	expect(existsSync(join(dir, ".setup-code"))).toBe(false);
});

it("gives a leftover setup code no power over an untrusted HTTPS proxy", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-auth-legacy-code-"));
	writeFileSync(join(dir, ".setup-code"), "legacy-owner-secret", {
		mode: 0o600,
	});
	const { setup } = await openAuth({ url: "https://hub.example.test", dir });
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	expect(
		(await setup({ ...owner, setupCode: "legacy-owner-secret" })).status,
	).toBe(403);
	expect((await setup(owner)).status).toBe(403);
	expect(await (await setup()).json()).toMatchObject({ needsSetup: true });
});

it("refuses a valid leftover setup code from a client that is not local", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-auth-remote-code-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, ".setup-code"), "legacy-owner-secret");
	const withCode = { ...owner, setupCode: "legacy-owner-secret" };
	const direct = await openAuth({ dir });
	expect((await direct.setup(withCode, {}, "203.0.113.24")).status).toBe(403);

	const proxied = await openAuth({
		url: "https://hub.example.test",
		dir,
		trustedProxies: "172.18.0.2",
	});
	expect(
		(
			await proxied.setup(
				withCode,
				{ "X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.24" },
				"172.18.0.2",
			)
		).status,
	).toBe(403);
	expect(await (await proxied.setup()).json()).toMatchObject({
		needsSetup: true,
	});
	expect(existsSync(join(dir, ".setup-code"))).toBe(true);
});

it("never lets refused setup traffic use up the attempts of a local claimant", async () => {
	const { setup } = await openAuth();
	for (let i = 0; i < 25; i++) {
		expect((await setup(owner, {}, "203.0.113.24")).status).toBe(403);
		// Refused requests that share the claimant's own address do not count either.
		expect(
			(await setup(owner, { Origin: "https://evil.example.test" })).status,
		).toBe(403);
		expect(
			(await setup(owner, { "X-Forwarded-For": "127.0.0.1" })).status,
		).toBe(403);
	}
	for (let i = 0; i < 20; i++) expect((await setup({})).status).toBe(400);
	expect((await setup(owner)).status).toBe(429);
	expect((await setup(owner, {}, "127.0.0.2")).status).toBe(201);
});

it("counts setup attempts behind a trusted proxy for each private client", async () => {
	const { setup } = await openAuth({
		url: "https://hub.example.test",
		trustedProxies: "172.18.0.2",
	});
	const from = (client: string, body: object = owner, peer = "172.18.0.2") =>
		setup(
			body,
			{ "X-Forwarded-Proto": "https", "X-Forwarded-For": client },
			peer,
		);
	for (let i = 0; i < 25; i++) {
		expect((await from("203.0.113.24")).status).toBe(403);
		expect((await from("10.20.30.24", owner, "172.18.0.3")).status).toBe(403);
	}
	for (let i = 0; i < 20; i++)
		expect((await from("10.20.30.25", {})).status).toBe(400);
	expect((await from("10.20.30.25")).status).toBe(429);
	expect((await from("10.20.30.24")).status).toBe(201);
});

it.each([
	["no bind address", "", "http://127.0.0.1:3077"],
	["no bind address", "", "http://[::1]:3077"],
	["no bind address", "", "http://localhost:3077"],
	["a loopback bind", "127.0.0.1", "http://[::1]:3077"],
	["another loopback bind", "127.0.0.2", "http://127.0.0.2:3077"],
])("signs the new owner in at the address that created the account: %s (%s) at %s", async (_kind, bindAddress, hub) => {
	const { mod } = await openAuth({
		url: "http://localhost:3077",
		bindAddress,
	});
	const headers = {
		"Content-Type": "application/json",
		Origin: hub,
		Host: new URL(hub).host,
		"Sec-Fetch-Site": "same-origin",
	};
	const signIn = (extra: Record<string, string> = {}) =>
		mod.auth.handler(
			new Request(`${hub}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { ...headers, ...extra },
				body: JSON.stringify({ email: owner.email, password: owner.password }),
			}),
		);
	const claim = (extra: Record<string, string> = {}) =>
		mod.handleSetup(
			new Request(`${hub}/api/setup`, {
				method: "POST",
				headers: { ...headers, ...extra },
				body: JSON.stringify(owner),
			}),
			"127.0.0.1",
		);
	for (const extra of <Record<string, string>[]>[
		{ Origin: "http://evil.example.test:3077" },
		{ Origin: "http://127.0.0.1:3078" },
		{ "Sec-Fetch-Site": "cross-site" },
		{ "X-Forwarded-For": "127.0.0.1" },
	])
		expect((await claim(extra)).status).toBe(403);
	expect((await claim()).status).toBe(201);
	for (const extra of <Record<string, string>[]>[
		{ Origin: "http://evil.example.test:3077" },
		{ Origin: "http://127.0.0.1:3078" },
		{ "Sec-Fetch-Site": "cross-site" },
	])
		expect((await signIn(extra)).status).toBe(403);
	const signedIn = await signIn();
	expect(signedIn.status).toBe(200);
	expect(cookieOf(signedIn)).toContain("session_token");
});

it("trusts no loopback alias for sign-in on an HTTPS or private LAN hub", async () => {
	const https = await openAuth({ url: "https://hub.example.test" });
	expect((await https.mod.auth.$context).trustedOrigins).not.toContain(
		"http://127.0.0.1:3077",
	);
	const lan = await openAuth({ bindAddress: "10.20.30.5" });
	const { trustedOrigins } = await lan.mod.auth.$context;
	expect(trustedOrigins).toContain("http://10.20.30.5:3077");
	expect(trustedOrigins).not.toContain("http://127.0.0.1:3077");
});

it("allows loopback setup and denies public peers", async () => {
	const { dir, setup } = await openAuth();
	const local = { "Sec-Fetch-Site": "same-origin" };
	expect(await (await setup()).json()).toMatchObject({ needsSetup: true });
	expect((await setup(owner, local, "203.0.113.24")).status).toBe(403);
	expect((await setup(owner, local)).status).toBe(201);
	expect(existsSync(join(dir, ".setup-code"))).toBe(false);
	expect(
		(await setup({ ...owner, email: "b@example.test" }, local)).status,
	).toBe(409);
});

it("allows direct setup from a private host when Compose publishes to a private bind address", async () => {
	const lan = await openAuth({ bindAddress: "10.20.30.5" });
	const lanResponse = await lan.mod.handleSetup(
		new Request("http://10.20.30.5:3077/api/setup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "http://10.20.30.5:3077",
				Host: "10.20.30.5:3077",
				"Sec-Fetch-Site": "same-origin",
			},
			body: JSON.stringify({ ...owner, email: "lan-owner@example.test" }),
		}),
		"10.20.30.24",
	);
	expect(lanResponse.status).toBe(201);
	const signIn = await lan.mod.auth.handler(
		new Request("http://10.20.30.5:3077/api/auth/sign-in/email", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "http://10.20.30.5:3077",
			},
			body: JSON.stringify({
				email: "lan-owner@example.test",
				password: owner.password,
			}),
		}),
	);
	expect(signIn.status).toBe(200);
});

it("requires a private LAN request to use the configured bind address", async () => {
	const { mod } = await openAuth({
		url: "http://localhost:3077",
		bindAddress: "10.20.30.5",
	});
	for (const host of ["10.20.30.6:3077", "10.9.9.9:3077"]) {
		const response = await mod.handleSetup(
			new Request(`http://${host}/api/setup`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: `http://${host}`,
					Host: host,
					"Sec-Fetch-Site": "same-origin",
				},
				body: JSON.stringify(owner),
			}),
			"10.20.30.24",
		);
		expect(response.status).toBe(403);
	}
});

it("trusts only the exact Docker gateway for a loopback-published port", async () => {
	const { mod } = await openAuth({ bindAddress: "127.0.0.1" });
	expect(
		mod.localSetupPeerAllowed("172.18.0.1", "127.0.0.1", "172.18.0.1"),
	).toBe(true);
	expect(
		mod.localSetupPeerAllowed("172.18.0.2", "127.0.0.1", "172.18.0.1"),
	).toBe(false);
	// Docker Desktop shows the host's own browser with an address of its default network.
	expect(
		mod.localSetupPeerAllowed("192.168.65.1", "127.0.0.1", "172.18.0.1"),
	).toBe(true);
	expect(mod.localSetupPeerAllowed("192.168.65.1", "", "172.18.0.1")).toBe(
		false,
	);
	expect(mod.localSetupPeerAllowed("::1", "[::1]")).toBe(true);
	expect(mod.localSetupPeerAllowed("fd00::1", "[::1]", "fd00::1")).toBe(true);
	for (const bind of ["0.0.0.0", "203.0.113.7", "invalid"]) {
		expect(mod.localSetupPeerAllowed("127.0.0.1", bind, "172.18.0.1")).toBe(
			false,
		);
		expect(mod.localSetupPeerAllowed("10.20.30.24", bind, "172.18.0.1")).toBe(
			false,
		);
	}
});

it.each([
	["private IPv4", "10.20.30.24"],
	["mapped private IPv4", "::ffff:192.168.1.24"],
	["private IPv6", "fd12:3456::24"],
	["link-local IPv4", "169.254.10.24"],
	["link-local IPv6", "fe80::24"],
])("allows private direct setup peers on a private bind address: %s", async (_kind, peer) => {
	const { mod } = await openAuth({
		url: "http://localhost:3077",
		bindAddress: "10.20.30.5",
	});
	const response = await mod.handleSetup(
		new Request("http://10.20.30.5:3077/api/setup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "http://10.20.30.5:3077",
				Host: "10.20.30.5:3077",
				"Sec-Fetch-Site": "same-origin",
			},
			body: JSON.stringify(owner),
		}),
		peer,
	);
	expect(response.status).toBe(201);
});

it("rejects the Docker gateway and peers on the container bridge during LAN setup", async () => {
	const { mod } = await openAuth({ bindAddress: "10.20.30.5" });
	expect(
		mod.localSetupPeerAllowed("172.18.0.1", "10.20.30.5", "172.18.0.1", [
			"172.18.0.0/16",
		]),
	).toBe(false);
	expect(
		mod.localSetupPeerAllowed("172.18.0.2", "10.20.30.5", "172.18.0.1", [
			"172.18.0.0/16",
		]),
	).toBe(false);
	expect(
		mod.localSetupPeerAllowed("10.20.30.24", "10.20.30.5", "172.18.0.1", [
			"172.18.0.0/16",
		]),
	).toBe(true);
	// Docker Desktop's default network, also when it is not a network of the hub.
	expect(
		mod.localSetupPeerAllowed("192.168.65.1", "10.20.30.5", "172.18.0.1", []),
	).toBe(false);
});

it("cleanly refuses an IPv6 link-local peer with a zone identifier", async () => {
	const { mod } = await openAuth({ bindAddress: "10.20.30.5" });
	expect(
		mod.localSetupPeerAllowed("fe80::1%eth0", "10.20.30.5", "172.18.0.1", []),
	).toBe(false);
});

it.each([
	"203.0.113.24",
	"2001:db8::24",
])("rejects a public direct setup peer: %s", async (peer) => {
	const { mod } = await openAuth({ url: "http://localhost:3077" });
	const response = await mod.handleSetup(
		new Request("http://127.0.0.1:3077/api/setup", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: "http://127.0.0.1:3077",
				"Sec-Fetch-Site": "same-origin",
			},
			body: JSON.stringify(owner),
		}),
		peer,
	);
	expect(response.status).toBe(403);
});

it("allows a private LAN claim only when its HTTPS proxy is explicitly trusted", async () => {
	const host = "ancharr.example.test";
	const { mod } = await openAuth({
		url: `https://${host}`,
		trustedProxies: "172.18.0.2",
	});
	const setup = (peer: string, forwarded: string) =>
		mod.handleSetup(
			new Request(`https://${host}/api/setup`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: `https://${host}`,
					Host: host,
					"X-Forwarded-Proto": "https",
					"X-Forwarded-For": forwarded,
				},
				body: JSON.stringify(owner),
			}),
			peer,
		);
	expect((await setup("172.18.0.3", "10.20.30.24")).status).toBe(403);
	expect((await setup("172.18.0.2", "203.0.113.24")).status).toBe(403);
	for (const forwarded of ["", "not-an-ip", "172.18.0.2"]) {
		expect((await setup("172.18.0.2", forwarded)).status).toBe(403);
	}
	expect((await setup("172.18.0.2", "203.0.113.24, 10.20.30.24")).status).toBe(
		403,
	);
	expect((await setup("172.18.0.2", "10.20.30.8, 10.20.30.24")).status).toBe(
		201,
	);
});

it("refuses a forwarded address that can hide an outside visitor", async () => {
	const { mod } = await openAuth({ url: "https://ancharr.example.test" });
	const allowed = (forwarded: string | null) =>
		mod.forwardedSetupAllowed(forwarded, "172.18.0.1", ["172.18.0.0/16"]);
	for (const forwarded of [
		"10.20.30.24",
		"10.20.30.8, 192.168.1.24",
		"fd12:3456::24",
	])
		expect(allowed(forwarded), forwarded).toBe(true);
	for (const forwarded of [
		null,
		"",
		"10.20.30.24,",
		"not-an-ip",
		"203.0.113.24",
		// Docker's gateway, another container such as a tunnel, and a tunnel beside the proxy.
		"172.18.0.1",
		"::ffff:172.18.0.1",
		"::ffff:ac12:1",
		"172.18.0.5",
		// Docker Desktop's default network.
		"192.168.65.1",
		"::ffff:c0a8:4101",
		"10.20.30.24, 172.18.0.1",
		"172.18.0.1, 10.20.30.24",
		"127.0.0.1",
		"::1",
	])
		expect(allowed(forwarded), String(forwarded)).toBe(false);
	// The gateway counts even when the networks of the hub are unknown.
	expect(mod.forwardedSetupAllowed("172.18.0.1", "172.18.0.1", [])).toBe(false);
});

it("asks for the forwarded chain in the claim itself, and names the setting when it is refused", async () => {
	const host = "ancharr.example.test";
	const { mod } = await openAuth({
		url: `https://${host}`,
		trustedProxies: "172.18.0.2",
	});
	const claim = (headers: Record<string, string>) =>
		mod.handleSetup(
			new Request(`https://${host}/api/setup`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: `https://${host}`,
					Host: host,
					"X-Forwarded-Proto": "https",
					...headers,
				},
				body: JSON.stringify(owner),
			}),
			"172.18.0.2",
		);
	for (const headers of <Record<string, string>[]>[
		{},
		{ "X-Forwarded-For": "127.0.0.1" },
	]) {
		const refused = await claim(headers);
		expect(refused.status).toBe(403);
		// scripts/smoke-container.sh looks for the same name.
		expect((await refused.json()).error).toContain("ANCHARR_TRUSTED_PROXIES");
	}
	expect((await claim({ "X-Forwarded-For": "10.20.30.24" })).status).toBe(201);
});

it("refuses the first owner through Cloudflare or Tailscale Funnel, even with a home address", async () => {
	const { setup } = await openAuth({
		url: "https://ancharr.example.test",
		trustedProxies: "172.18.0.2",
	});
	const home = {
		"X-Forwarded-Proto": "https",
		"X-Forwarded-For": "10.20.30.24",
	};
	for (const header of [
		"CF-Connecting-IP",
		"CF-Connecting-IPv6",
		"Cf-Ray",
		"CF-Visitor",
		"CDN-Loop",
		"True-Client-IP",
		"Tailscale-Funnel-Request",
	]) {
		const refused = await setup(
			owner,
			{ ...home, [header]: "1" },
			"172.18.0.2",
		);
		expect(refused.status, header).toBe(403);
		expect((await refused.json()).error).toContain("without the tunnel");
	}
	expect((await setup(owner, home, "172.18.0.2")).status).toBe(201);
	// Once the hub has an owner, a tunnel changes nothing.
	expect(
		(await setup(owner, { ...home, "Cf-Ray": "1" }, "172.18.0.2")).status,
	).toBe(409);
});

it("creates the owner at localhost on Docker Desktop, and refuses another Host", async () => {
	const { setup } = await openAuth({ bindAddress: "127.0.0.1" });
	const wrongHost = await setup(
		owner,
		{ Host: "ancharr.example.test:3077" },
		"192.168.65.1",
	);
	expect(wrongHost.status).toBe(403);
	expect((await setup(owner, {}, "192.168.65.1")).status).toBe(201);
});

it("says why a device at the right address is refused, not to open that address", async () => {
	const { mod } = await openAuth({ bindAddress: "10.20.30.5" });
	const claim = (origin: string) =>
		mod.handleSetup(
			new Request("http://10.20.30.5:3077/api/setup", {
				method: "POST",
				headers: { Origin: origin, Host: "10.20.30.5:3077" },
				body: JSON.stringify(owner),
			}),
			"192.168.65.1",
		);
	const refused = await claim("http://10.20.30.5:3077");
	expect(refused.status).toBe(403);
	expect((await refused.json()).error).toContain("cannot tell this device");
	expect((await (await claim("http://evil.test")).json()).error).toContain(
		"http://10.20.30.5:3077/",
	);
});

it("inside Docker, refuses its gateway as the proxy and explains a hub on the home network", async () => {
	const { default: nodeFs } = await import("node:fs");
	const { existsSync: exists, readFileSync: read } = nodeFs;
	vi.spyOn(nodeFs, "existsSync").mockImplementation(
		(file) => file === "/.dockerenv" || exists(file),
	);
	vi.spyOn(nodeFs, "readFileSync").mockImplementation(((
		...args: Parameters<typeof read>
	) =>
		args[0] === "/proc/net/route"
			? "Iface\tDestination\tGateway\tFlags\neth0\t00000000\t010012AC\t0003\n"
			: read(...args)) as typeof read);
	vi.doMock("node:os", async (original) => ({
		...(await original<typeof import("node:os")>()),
		networkInterfaces: () => ({
			eth0: [{ cidr: "10.20.30.5/24", internal: false }],
		}),
	}));
	onTestFinished(() => vi.doUnmock("node:os"));
	const { setup } = await openAuth({
		url: "https://ancharr.example.test",
		trustedProxies: "172.18.0.1, 172.18.0.2",
	});
	const from = (address: string) => ({
		"X-Forwarded-Proto": "https",
		"X-Forwarded-For": address,
	});
	const neighbour = await setup(owner, from("10.20.30.24"), "172.18.0.2");
	expect(neighbour.status).toBe(403);
	expect((await neighbour.json()).error).toContain("host networking");
	const gateway = await setup(owner, from("192.168.1.24"), "172.18.0.1");
	expect(gateway.status).toBe(403);
	expect((await gateway.json()).error).toContain("on the Docker host itself");
	expect((await setup(owner, from("192.168.1.24"), "172.18.0.2")).status).toBe(
		201,
	);
});

it("allows only one simultaneous local first-owner claim", async () => {
	const { setup, sqlite } = await openAuth();
	const responses = await Promise.all([
		setup(owner),
		setup({ ...owner, email: "second-owner@example.test" }),
	]);
	expect(responses.map((response) => response.status).sort()).toEqual([
		201, 409,
	]);
	expect(sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get()).toEqual({
		n: 1,
	});
});

it("releases the atomic owner claim after a failed account create", async () => {
	const { mod, setup } = await openAuth();
	const create = vi
		.spyOn(mod.auth.api, "createUser")
		.mockRejectedValueOnce(new Error("synthetic failure"));
	await expect(setup(owner)).rejects.toThrow("synthetic failure");
	create.mockRestore();
	expect((await setup(owner)).status).toBe(201);
});

it("accepts the 127.0.0.1 alias for the canonical localhost owner setup origin", async () => {
	const { dir, mod } = await openAuth({
		url: "http://localhost:3077",
	});
	const request = (
		body: object,
		requestUrl = "http://127.0.0.1:3077/api/setup",
		origin = new URL(requestUrl).origin,
		headers = {},
	) =>
		mod.handleSetup(
			new Request(requestUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					Host: new URL(requestUrl).host,
					"Sec-Fetch-Site": "same-origin",
					...headers,
				},
				body: JSON.stringify(body),
			}),
			"127.0.0.1",
		);

	expect(
		(
			await request(
				owner,
				"http://hub.attacker.test:3077/api/setup",
				"http://hub.attacker.test:3077",
			)
		).status,
	).toBe(403);
	expect((await request(owner)).status).toBe(201);
	expect(
		(
			await request(
				owner,
				"http://127.0.0.1:3077/api/setup",
				"http://localhost:3077",
			)
		).status,
	).toBe(403);
	expect(
		(
			await request(owner, undefined, undefined, {
				"X-Forwarded-For": "192.0.2.8",
			})
		).status,
	).toBe(403);
	expect((await request(owner, "http://127.0.0.1:3078/api/setup")).status).toBe(
		403,
	);
	expect(existsSync(join(dir, ".setup-code"))).toBe(false);
});

it("releases a setup claim stranded by a crash on restart and keeps an enrolled owner", async () => {
	const first = await openAuth();
	first.sqlite.prepare("INSERT INTO ancharr_owner_setup (id) VALUES (1)").run();
	expect(await (await first.setup()).json()).toMatchObject({
		needsSetup: false,
	});

	const restarted = await openAuth({ dir: first.dir });
	expect(await (await restarted.setup()).json()).toMatchObject({
		needsSetup: true,
	});
	expect((await restarted.setup(owner)).status).toBe(201);

	const again = await openAuth({ dir: first.dir });
	expect(await (await again.setup()).json()).toMatchObject({
		needsSetup: false,
	});
	expect(
		again.sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get(),
	).toEqual({ n: 1 });
	expect(existsSync(join(first.dir, ".setup-code"))).toBe(false);
});

it("limits enabled admin impersonation to one hour and restores the admin session", async () => {
	vi.stubEnv("ANCHARR_ADMIN_IMPERSONATION", "true");
	const { sqlite, setup, call } = await openAuth();
	await setup(owner);
	const adminCookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const adminId = (
		sqlite.prepare('SELECT id FROM "user"').get() as {
			id: string;
		}
	).id;
	const created = await call(
		"/admin/create-user",
		{
			name: "Synthetic Member",
			email: "member@example.test",
			password: "member-synthetic-passphrase-1",
			role: "user",
		},
		adminCookie,
		{ "X-Ancharr-Expected-Organization": "home" },
	);
	const member = (await created.json()).user as { id: string };
	const started = Date.now();
	const impersonated = await call(
		"/admin/impersonate-user",
		{ userId: member.id },
		adminCookie,
	);
	expect(impersonated.status).toBe(200);
	const impersonation = await impersonated.json();
	expect(impersonation.user).toMatchObject({ id: member.id, role: "user" });
	expect(impersonation.session.impersonatedBy).toBe(adminId);
	const expiresAt = new Date(impersonation.session.expiresAt).getTime();
	expect(expiresAt).toBeGreaterThanOrEqual(started + 3_590_000);
	expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
	const impersonatedCookie = cookieOf(impersonated);
	expect(
		await (await call("/get-session", undefined, impersonatedCookie)).json(),
	).toMatchObject({ user: { id: member.id } });
	const stopped = await call(
		"/admin/stop-impersonating",
		{},
		impersonatedCookie,
	);
	expect(stopped.status).toBe(200);
	expect(
		await (await call("/get-session", undefined, cookieOf(stopped))).json(),
	).toMatchObject({ user: { id: adminId, role: "admin" } });
});

it("lets admins manage profiles, passwords, sessions, removal, and impersonation policy", async () => {
	const { sqlite, mod, setup, call } = await openAuth();
	await setup(owner);
	const adminCookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const created = await call(
		"/admin/create-user",
		{
			name: "Synthetic Member",
			email: "member@example.test",
			password: "member-synthetic-passphrase-1",
			role: "user",
		},
		adminCookie,
		{ "X-Ancharr-Expected-Organization": "home" },
	);
	expect(created.status).toBe(200);
	const member = (await created.json()).user as { id: string; name: string };
	expect(
		(
			await call(
				"/admin/update-user",
				{ userId: member.id, data: { name: "Managed Member" } },
				adminCookie,
			)
		).status,
	).toBe(200);
	let memberCookie = cookieOf(
		await call("/sign-in/email", {
			email: "member@example.test",
			password: "member-synthetic-passphrase-1",
		}),
	);
	const memberSetup = await (
		await setup(undefined, { Cookie: memberCookie })
	).json();
	expect(memberSetup.authMethods).toMatchObject({
		oneTimeToken: false,
		multiSession: false,
	});
	for (const flag of ["jwt", "bearer", "impersonation"])
		expect(memberSetup.authMethods).not.toHaveProperty(flag);
	let sessions = await call(
		"/admin/list-user-sessions",
		{ userId: member.id },
		adminCookie,
	);
	expect(sessions.status).toBe(200);
	expect((await sessions.json()).sessions).toHaveLength(1);
	expect(
		(await call("/admin/impersonate-user", { userId: member.id }, adminCookie))
			.status,
	).toBe(404);

	expect(
		(
			await call(
				"/admin/set-user-password",
				{
					userId: "missing-synthetic-user",
					newPassword: "member-synthetic-passphrase-2",
				},
				adminCookie,
			)
		).status,
	).toBe(404);
	expect(
		await (await call("/get-session", undefined, memberCookie)).json(),
	).toMatchObject({ user: { id: member.id } });
	const { internalAdapter } = await mod.auth.$context;
	for (const [identifier, value] of [
		["trust-device-member-admin-reset", member.id],
		["trust-device-other-admin-reset", "other-synthetic-user"],
	])
		await internalAdapter.createVerificationValue({
			identifier,
			value,
			expiresAt: new Date(Date.now() + 60_000),
		});
	const reset = await call(
		"/admin/set-user-password",
		{ userId: member.id, newPassword: "member-synthetic-passphrase-2" },
		adminCookie,
	);
	expect(reset.status).toBe(200);
	expect(
		await (await call("/get-session", undefined, memberCookie)).json(),
	).toBeNull();
	expect(
		sqlite
			.prepare(
				"SELECT identifier FROM verification WHERE identifier LIKE 'trust-device-%'",
			)
			.all(),
	).toEqual([{ identifier: "trust-device-other-admin-reset" }]);
	expect(
		(
			await call("/sign-in/email", {
				email: "member@example.test",
				password: "member-synthetic-passphrase-1",
			})
		).status,
	).toBe(401);
	memberCookie = cookieOf(
		await call("/sign-in/email", {
			email: "member@example.test",
			password: "member-synthetic-passphrase-2",
		}),
	);
	sessions = await call(
		"/admin/list-user-sessions",
		{ userId: member.id },
		adminCookie,
	);
	const token = (await sessions.json()).sessions[0].token as string;
	expect(
		(
			await call(
				"/admin/revoke-user-session",
				{ sessionToken: token },
				adminCookie,
			)
		).status,
	).toBe(200);
	expect(
		await (await call("/get-session", undefined, memberCookie)).json(),
	).toBeNull();
	expect(
		(await call("/admin/remove-user", { userId: member.id }, adminCookie))
			.status,
	).toBe(200);
	expect(
		(
			await call("/sign-in/email", {
				email: "member@example.test",
				password: "member-synthetic-passphrase-2",
			})
		).status,
	).toBe(401);
});

it("keeps an active admin when concurrent demotions, bans or removals race past the hook", async () => {
	const { mod, sqlite, setup, call } = await openAuth();
	expect((await setup(owner)).status).toBe(201);
	const cookie = cookieOf(
		await call("/sign-in/email", {
			email: owner.email,
			password: owner.password,
		}),
	);
	const second = await mod.auth.api.createUser({
		body: {
			name: "Second",
			email: "second@example.test",
			password: owner.password,
			role: "admin",
		},
	});
	const ids = (
		sqlite.prepare('SELECT id FROM "user" ORDER BY email').all() as {
			id: string;
		}[]
	).map((u) => u.id);
	const activeAdmins = () =>
		(
			sqlite
				.prepare(
					`SELECT COUNT(*) AS n FROM "user" WHERE role = 'admin' AND banned IS NOT 1`,
				)
				.get() as { n: number }
		).n;

	// Both demotions pass the read-then-write hook together; the trigger stops the second write.
	const results = await Promise.all(
		ids.map((userId) =>
			call("/admin/set-role", { userId, role: "user" }, cookie),
		),
	);
	expect(results.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
	expect(activeAdmins()).toBe(1);

	// Direct writes are held to the same invariant.
	const [last] = sqlite
		.prepare(`SELECT id FROM "user" WHERE role = 'admin'`)
		.all() as { id: string }[];
	for (const statement of [
		`UPDATE "user" SET role = 'user' WHERE id = ?`,
		`UPDATE "user" SET banned = 1 WHERE id = ?`,
		`DELETE FROM "user" WHERE id = ?`,
	])
		expect(() => sqlite.prepare(statement).run(last.id)).toThrow(
			"Keep at least one active admin",
		);
	expect(activeAdmins()).toBe(1);

	// Promotions and changes to other accounts still work.
	const other = ids.find((id) => id !== last.id) as string;
	sqlite.prepare(`UPDATE "user" SET role = 'admin' WHERE id = ?`).run(other);
	sqlite.prepare(`UPDATE "user" SET role = 'user' WHERE id = ?`).run(last.id);
	expect(activeAdmins()).toBe(1);
	expect(second.user.email).toBe("second@example.test");
});

it("allows a proxy-attested LAN setup once without exposing the proof", async () => {
	const { setup, dir } = await openAuth({ url: "https://hub.example.test" });
	const file = join(dir, ".lan-setup.sha256");
	const proof = randomBytes(32).toString("hex");
	const lan = { "X-Forwarded-Proto": "https", "X-Ancharr-Enrollment": proof };
	const spoofed = { "X-Real-IP": "10.0.0.2", "X-Forwarded-For": "10.0.0.2" };
	expect((await setup(owner, lan)).status).toBe(403);
	writeFileSync(file, createHash("sha256").update(proof).digest("hex"), {
		mode: 0o600,
	});
	for (const headers of [
		spoofed,
		{ ...lan, "X-Ancharr-Enrollment": "a".repeat(64) },
		{ ...lan, "X-Forwarded-Proto": "http" },
		{ ...lan, Origin: "https://wrong.example.test" },
	]) {
		expect((await setup(owner, headers)).status).toBe(403);
	}
	expect(await (await setup(undefined, spoofed)).json()).toMatchObject({
		needsSetup: true,
	});
	expect(await (await setup(undefined, lan)).json()).toMatchObject({
		needsSetup: true,
	});
	expect((await setup(owner, lan)).status).toBe(201);
	expect(existsSync(file)).toBe(false);
	expect(existsSync(join(dir, ".setup-code"))).toBe(false);
	expect((await setup(owner, lan)).status).toBe(409);
	expect(await (await setup(undefined, lan)).json()).toMatchObject({
		needsSetup: false,
	});
});

it("uses the environment only once and never reopens ownership even if the wizard restarts", async () => {
	vi.stubEnv("ANCHARR_FIRST_RUN", "false");
	const first = await openAuth();
	const file = join(first.dir, "wizard.json");
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ enabled: false });
	expect((await first.setup(owner)).status).toBe(403);
	vi.stubEnv("ANCHARR_FIRST_RUN", "true");
	const next = await openAuth({ dir: first.dir });
	expect(await (await next.setup()).json()).toMatchObject({
		needsSetup: false,
	});
	writeFileSync(file, '{"enabled":"true"}');
	expect((await next.setup(owner)).status).toBe(403);
	writeFileSync(file, '{"enabled":true}');
	expect((await next.setup(owner)).status).toBe(201);
	const { handleWizard } = await import("./wizard-request.server");
	const signIn = await next.call("/sign-in/email", {
		email: owner.email,
		password: owner.password,
	});
	const cookie = cookieOf(signIn);
	const toggle = (enabled: boolean, authCookie = cookie, source = origin) =>
		handleWizard(
			new Request(`${origin}/api/setup?wizard`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: source,
					Cookie: authCookie,
					...(authCookie && { "X-Ancharr-Expected-Organization": "home" }),
				},
				body: JSON.stringify({ enabled }),
			}),
		);
	expect((await toggle(false, "")).status).toBe(401);
	expect((await toggle(false, cookie, "https://wrong.test")).status).toBe(403);
	expect((await toggle(false)).status).toBe(200);
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ enabled: false });
	expect((await toggle(true)).status).toBe(200);
	const restart = await openAuth({ dir: first.dir });
	expect(await (await restart.setup()).json()).toMatchObject({
		needsSetup: false,
	});
	expect((await restart.setup(owner)).status).toBe(409);
	expect(existsSync(join(first.dir, ".setup-code"))).toBe(false);
});

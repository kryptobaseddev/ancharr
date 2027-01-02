import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

const origin = "http://localhost:3077";
const password = "synthetic-passphrase-42";

afterEach(() => vi.unstubAllEnvs());

/** The real sign-in with header sessions on, an owner and a member. */
async function setup() {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-header-session-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_BEARER_AUTH", "true");
	vi.stubEnv("ANCHARR_PHONE_AUTH", "true");
	vi.stubEnv("ANCHARR_OAUTH_PROVIDER_AUTH", "true");
	vi.stubEnv("ANCHARR_EMAIL_OTP_AUTH", "true");
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const auth = await import("#/lib/better-auth.server");
	await auth.authReady;
	const owner = { name: "Owner", email: "owner@example.test", password };
	const member = { name: "Member", email: "member@example.test", password };
	const claimed = await auth.handleSetup(
		new Request(`${origin}/api/setup`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: origin,
				Host: "localhost:3077",
			},
			body: JSON.stringify(owner),
		}),
		"127.0.0.1",
	);
	expect(claimed.status).toBe(201);
	await auth.auth.api.createUser({ body: { ...member, role: "user" } });
	const call = (
		path: string,
		headers: Record<string, string>,
		body: unknown,
		method = "POST",
	) =>
		auth.auth.handler(
			new Request(`${origin}/api/auth${path}`, {
				method,
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					...headers,
				},
				body: method === "POST" ? JSON.stringify(body) : undefined,
			}),
		);
	const signIn = async ({ email }: { email: string }) => {
		const answer = await call("/sign-in/email", {}, { email, password });
		expect(answer.status).toBe(200);
		const cookie = answer.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		const id = sqlite
			.prepare('SELECT id FROM "user" WHERE email = ?')
			.pluck()
			.get(email) as string;
		const token = sqlite
			.prepare(
				"SELECT token FROM session WHERE userId = ? ORDER BY createdAt DESC",
			)
			.pluck()
			.get(id) as string;
		return {
			id,
			cookie: { Cookie: cookie, "X-Ancharr-Expected-Organization": "home" },
			header: { Authorization: `Bearer ${token}` },
		};
	};
	return {
		sqlite,
		call,
		owner: await signIn(owner),
		member: await signIn(member),
	};
}

it("checks a session in a header like one in a cookie, and before a cookie beside it", async () => {
	const t = await setup();
	t.sqlite
		.prepare(
			"INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt, aaguid) VALUES ('only', 'Only', 'pk', ?, 'cred', 0, 'singleDevice', 0, ?, '')",
		)
		.run(t.member.id, Date.now());
	t.sqlite
		.prepare(
			"UPDATE account SET password = NULL WHERE userId = ? AND providerId = 'credential'",
		)
		.run(t.member.id);
	const ways = (who: "owner" | "member") => {
		const other = who === "owner" ? t.member : t.owner;
		return {
			cookie: t[who].cookie,
			header: t[who].header,
			"header beside another person's cookie": {
				...other.cookie,
				...t[who].header,
			},
		};
	};
	for (const [way, headers] of Object.entries(ways("member"))) {
		const answer = await t.call("/passkey/delete-passkey", headers, {
			id: "only",
		});
		expect(answer.ok, way).toBe(false);
		expect(await answer.text(), way).toMatch(/sign-in method/i);
	}
	expect(t.sqlite.prepare("SELECT id FROM passkey").pluck().all()).toEqual([
		"only",
	]);
	for (const [way, headers] of Object.entries(ways("owner"))) {
		const answer = await t.call("/organization/leave", headers, {
			organizationId: "home",
		});
		expect(answer.status, way).toBe(403);
		expect(await answer.text(), way).toContain(
			"always own the home organization",
		);
	}
}, 60_000);

it("never acts for the cookie's person when a header names somebody else or nobody", async () => {
	const t = await setup();
	const members = () =>
		t.sqlite
			.prepare("SELECT userId FROM member WHERE organizationId = 'home'")
			.pluck()
			.all();
	const leave = (header: Record<string, string>) =>
		t.call(
			"/organization/leave",
			{ ...t.owner.cookie, ...header },
			{ organizationId: "home" },
		);
	expect(members()).toHaveLength(2);
	expect((await leave({ Authorization: "Bearer nosuchtoken" })).status).toBe(
		401,
	);
	expect(members()).toHaveLength(2);
	expect((await leave(t.member.header)).status).toBe(200);
	expect(members()).toEqual([t.owner.id]);
}, 60_000);

it("still lets a header session do what its cookie may", async () => {
	const t = await setup();
	const answer = await t.call("/update-user", t.member.header, { name: "New" });
	expect(answer.status).toBe(200);
	expect(
		t.sqlite
			.prepare('SELECT name FROM "user" WHERE id = ?')
			.pluck()
			.get(t.member.id),
	).toBe("New");
}, 60_000);

const fields = {
	"/passkey/generate-register-options": {},
	"/passkey/verify-registration": { response: {} },
	"/link-social": { provider: "google" },
	"/phone-number/verify": { phoneNumber: "+15551234567", code: "000000" },
	"/change-email": { newEmail: "new@example.test" },
	"/email-otp/request-email-change": { newEmail: "new@example.test" },
	"/email-otp/change-email": { newEmail: "new@example.test", otp: "000000" },
	"/admin/create-user": {
		name: "New",
		email: "new@example.test",
		password,
		role: "user",
	},
	"/admin/update-user": { data: { name: "New" } },
	"/admin/set-role": { role: "admin" },
	"/admin/set-user-password": { newPassword: `${password}-new` },
};

it("gives no header session a way to sign in, for itself or for somebody else", async () => {
	const t = await setup();
	const accounts = () =>
		t.sqlite
			.prepare(
				'SELECT u.id, u.name, u.email, u.role, a.password FROM "user" u LEFT JOIN account a ON a.userId = u.id ORDER BY u.id',
			)
			.all();
	const before = accounts();
	for (const [path, body] of Object.entries(fields)) {
		const answer = await t.call(
			path,
			t.owner.header,
			{ userId: t.member.id, ...body },
			path === "/passkey/generate-register-options" ? "GET" : "POST",
		);
		expect(answer.status, path).toBe(403);
		expect(await answer.json(), path).toMatchObject({
			code: "SESSION_NOT_FRESH",
		});
	}
	// This Better Auth links every provider through /link-social; the older path answers nobody.
	expect(
		(await t.call("/oauth2/link", t.owner.header, { providerId: "synthetic" }))
			.status,
	).toBe(404);
	expect(accounts()).toEqual(before);
}, 60_000);

it("lets no impersonated header session approve an application or a device", async () => {
	const t = await setup();
	t.sqlite
		.prepare("UPDATE session SET impersonatedBy = ? WHERE userId = ?")
		.run(t.owner.id, t.member.id);
	for (const [path, body] of [
		["/oauth2/consent", { accept: true }],
		["/oauth2/continue", { selected: true }],
		["/oauth2/update-consent", { id: "1", update: { scopes: [] } }],
		["/oauth2/delete-consent", { id: "1" }],
		["/oauth2/get-consent", undefined],
		["/oauth2/get-consents", undefined],
	] as const) {
		const answer = await t.call(
			path,
			t.member.header,
			body,
			body ? "POST" : "GET",
		);
		expect(answer.status, path).toBe(403);
		expect(await answer.json(), path).toMatchObject({
			error: "access_denied",
		});
	}
	// Better Auth's own device pages are never served, with any session.
	for (const path of ["/device/approve", "/device/deny"])
		expect(
			(await t.call(path, t.owner.header, { userCode: "ABCDEFGH" })).ok,
			path,
		).toBe(false);
}, 60_000);

it("keeps the owner's account and the last way to sign in from a header session", async () => {
	const t = await setup();
	const unlink = await t.call("/unlink-account", t.member.header, {
		providerId: "credential",
	});
	expect(unlink.ok).toBe(false);
	expect(await unlink.text()).toMatch(/sign-in method/i);
	const removed = await t.call("/delete-user", t.owner.header, { password });
	expect(removed.ok).toBe(false);
	t.sqlite
		.prepare("UPDATE session SET createdAt = ? WHERE userId = ?")
		.run(Date.now() - 3 * 86_400_000, t.member.id);
	const stale = await t.call("/delete-user", t.member.header, {});
	expect(stale.status).toBe(400);
	expect(await stale.json()).toMatchObject({ code: "SESSION_EXPIRED" });
	const phone = await t.call("/phone-number/send-otp", t.member.header, {
		phoneNumber: "+15551234567",
	});
	expect(phone.status).toBe(403);
	expect(await phone.json()).toMatchObject({ code: "SESSION_NOT_FRESH" });
	expect(t.sqlite.prepare('SELECT count(*) FROM "user"').pluck().get()).toBe(2);
	expect(
		t.sqlite
			.prepare("SELECT count(*) FROM account WHERE userId = ?")
			.pluck()
			.get(t.member.id),
	).toBe(1);
}, 60_000);

it("refuses a header session that names another organization than it has open", async () => {
	const t = await setup();
	const remove = (organization?: string) =>
		t.call(
			"/organization/remove-member",
			{
				...t.owner.header,
				...(organization && {
					"X-Ancharr-Expected-Organization": organization,
				}),
			},
			{ memberIdOrEmail: "member@example.test", organizationId: "home" },
		);
	const members = () =>
		t.sqlite
			.prepare("SELECT count(*) FROM member WHERE organizationId = 'home'")
			.pluck()
			.get();
	expect((await remove("cabin")).status).toBe(409);
	expect(members()).toBe(2);
	// A cookie session stays a page, whatever a proxy or a broken client puts in the header.
	const { Cookie } = t.owner.cookie;
	for (const Authorization of [
		undefined,
		"Basic dTpw",
		"Bearer",
		"Bearer ",
		"Bearer a.b",
		"Bearer %",
		"Token abc",
	]) {
		const answer = await t.call(
			"/organization/remove-member",
			{ Cookie, ...(Authorization && { Authorization }) },
			{ memberIdOrEmail: "member@example.test", organizationId: "home" },
		);
		expect([401, 409], String(Authorization)).toContain(answer.status);
		expect(members(), String(Authorization)).toBe(2);
	}
	// A device shows no organization, so it names none and acts where its session is.
	expect((await remove()).status).toBe(200);
	expect(members()).toBe(1);
}, 60_000);

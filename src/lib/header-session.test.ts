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
	const call = (path: string, headers: Record<string, string>, body: unknown) =>
		auth.auth.handler(
			new Request(`${origin}/api/auth${path}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					...headers,
				},
				body: JSON.stringify(body),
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

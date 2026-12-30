import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { OrganizationSnapshot } from "./organization-access";

/*
 * Two organizations on one server, through the real sign-in and the real request handlers. Ada runs
 * the server and its home organization, Mia only looks at the home one, and Cam owns the Cabin.
 */

const origin = "http://localhost:3077";
const password = "synthetic-passphrase-42";
const masterKey = "ab".repeat(32);
const moduleCopyPath = "../db/index.ts?module-copy";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const cookieOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((header) => header.split(";")[0])
		.join("; ");

async function start(dir?: string) {
	vi.resetModules();
	const fresh = !dir;
	const folder = dir ?? mkdtempSync(join(tmpdir(), "ancharr-organizations-"));
	vi.stubEnv("DATABASE_URL", join(folder, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(folder, "kb"));
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("ANCHARR_MASTER_KEY", masterKey);
	vi.stubEnv("VAPID_PUBLIC_KEY", "");
	vi.stubEnv("VAPID_PRIVATE_KEY", "");
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => {
			throw new Error("No test may use the network");
		}),
	);
	const database = await import("#/db");
	onTestFinished(async () => {
		const { closePrimary } = await import("#/lib/kb/akb/runtime.server");
		await database.inEveryOrganization(closePrimary);
		for (const id of database.organizationIds())
			if (id !== "home") database.closeOrganization(id);
		database.controlSqlite.close();
		if (fresh) rmSync(folder, { recursive: true, force: true });
	});
	const mod = await import("./better-auth.server");
	await mod.authReady;

	const request = (
		path: string,
		cookie: string,
		body?: unknown,
		method?: string,
	) => {
		const headers = new Headers({
			"Content-Type": "application/json",
			Origin: origin,
			Cookie: cookie,
		});
		const token = /(?:^|;\s*)better-auth\.session_token=([^;]+)/.exec(
			cookie,
		)?.[1];
		const active = token
			? (database.controlSqlite
					.prepare("SELECT activeOrganizationId FROM session WHERE token = ?")
					.get(decodeURIComponent(token).split(".")[0]) as
					| { activeOrganizationId?: string | null }
					| undefined)
			: undefined;
		if ((method || body !== undefined) && active?.activeOrganizationId)
			headers.set(
				"X-Ancharr-Expected-Organization",
				active.activeOrganizationId,
			);
		return new Request(`${origin}${path}`, {
			method: method ?? (body === undefined ? "GET" : "POST"),
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	};
	const call = (path: string, cookie = "", body?: unknown) =>
		mod.auth.handler(request(`/api/auth${path}`, cookie, body));
	/** With `shown` as a page that has this organization on screen. */
	const signIn = async (name: string, shown?: string) => {
		const sent = request("/api/auth/sign-in/email", "", {
			email: `${name}@example.test`,
			password,
		});
		if (shown) sent.headers.set("X-Ancharr-Expected-Organization", shown);
		const response = await mod.auth.handler(sent);
		expect(response.status).toBe(200);
		return cookieOf(response);
	};
	return { ...database, dir: folder, mod, request, call, signIn };
}

type Hub = Awaited<ReturnType<typeof start>>;

async function enroll(hub: Hub): Promise<string> {
	const setup = await hub.mod.handleSetup(
		hub.request("/api/setup", "", {
			name: "Ada",
			email: "ada@example.test",
			password,
			setupCode: readFileSync(join(hub.dir, ".setup-code"), "utf8").trim(),
		}),
	);
	expect(setup.status).toBe(201);
	return hub.signIn("ada");
}

const addAccount = async (hub: Hub, by: string, name: string) => {
	const response = await hub.call("/admin/create-user", by, {
		name,
		email: `${name}@example.test`,
		password,
		role: "user",
	});
	expect(response.status).toBe(200);
	return ((await response.json()) as { user: { id: string } }).user.id;
};

const ok = async <T>(response: Response): Promise<T> => {
	const text = await response.text();
	expect(response.status, text).toBeLessThan(300);
	return JSON.parse(text) as T;
};

const snapshot = async (hub: Hub, cookie: string) => {
	const { handleOrganizationRequest } = await import(
		"./organization-request.server"
	);
	return ok<OrganizationSnapshot>(
		await handleOrganizationRequest(hub.request("/api/organization", cookie)),
	);
};

/** Ada, Mia and Cam, with Cam the owner of the Cabin and working in it. */
async function twoOrganizations() {
	const hub = await start();
	const ada = await enroll(hub);
	const miaId = await addAccount(hub, ada, "mia");
	const camId = await addAccount(hub, ada, "cam");
	const cabin = await ok<{ id: string }>(
		await hub.call("/organization/create", ada, {
			name: "Cabin",
			slug: "cabin",
			keepCurrentActiveOrganization: true,
		}),
	);
	const invitation = await ok<{ id: string }>(
		await hub.call("/organization/invite-member", ada, {
			email: "cam@example.test",
			role: "owner",
			organizationId: cabin.id,
		}),
	);
	const cam = await hub.signIn("cam");
	await ok(
		await hub.call("/organization/accept-invitation", cam, {
			invitationId: invitation.id,
		}),
	);
	await ok(
		await hub.call("/organization/set-active", cam, {
			organizationId: cabin.id,
		}),
	);
	// Cam is only in the Cabin. The home membership came with the account.
	const home = (await snapshot(hub, ada)).active;
	const camAtHome = home?.members.find(({ userId }) => userId === camId);
	await ok(
		await hub.call("/organization/remove-member", ada, {
			memberIdOrEmail: camAtHome?.id,
			organizationId: "home",
		}),
	);
	return {
		...hub,
		hub,
		ada,
		mia: await hub.signIn("mia"),
		cam,
		miaId,
		camId,
		cabin: cabin.id,
	};
}

it("fails closed when the active organization is cleared", async () => {
	const { hub, cabin } = await twoOrganizations();
	const account = hub.controlSqlite
		.prepare('SELECT * FROM "user" WHERE email = ?')
		.get("ada@example.test") as { id: string };
	const { sessionOrganization } = await import("./organization.server");
	expect(sessionOrganization(account, null)).toBeUndefined();
	expect(sessionOrganization(account, undefined)).toBeUndefined();
	expect(sessionOrganization(account, "home")?.id).toBe("home");
	expect(sessionOrganization(account, cabin)?.id).toBe(cabin);
});

it("rejects a stale tab write before it changes the current organization", async () => {
	const { hub, ada, cabin } = await twoOrganizations();
	const { handleAgentKeysRequest } = await import("./agent-keys.server");
	const count = () =>
		hub.controlSqlite
			.prepare("SELECT COUNT(*) FROM apikey")
			.pluck()
			.get() as number;
	const before = count();
	const stale = hub.request("/api/agent-keys", ada, {
		name: "Stale tab",
		scope: "read",
	});
	stale.headers.set("X-Ancharr-Expected-Organization", cabin);
	const conflict = await handleAgentKeysRequest(stale);
	expect(conflict.status).toBe(409);
	expect(await conflict.json()).toMatchObject({
		ok: false,
		error: expect.stringContaining("organization"),
	});
	expect(count()).toBe(before);

	const matching = hub.request("/api/agent-keys", ada, {
		name: "Current tab",
		scope: "read",
	});
	matching.headers.set("X-Ancharr-Expected-Organization", "home");
	await ok(await handleAgentKeysRequest(matching));
	expect(count()).toBe(before + 1);
});

it("requires fresh non-impersonated sessions to issue and revoke agent keys in each organization", async () => {
	const { hub, ada, cam, cabin } = await twoOrganizations();
	const { handleAgentKeysRequest } = await import("./agent-keys.server");
	const { currentSessionPolicy } = await import("./better-auth.server");
	const { adapter } = await hub.mod.auth.$context;
	const ownerId = (email: string) =>
		(
			hub.controlSqlite
				.prepare('SELECT id FROM "user" WHERE email = ?')
				.get(email) as { id: string }
		).id;
	const preparedSession = async (
		cookie: string,
		organizationId: string,
		condition: "fresh" | "stale" | "impersonated",
	) => {
		await ok(
			await hub.call("/organization/set-active", cookie, { organizationId }),
		);
		const session = await hub.mod.auth.api.getSession({
			headers: new Headers({ Cookie: cookie }),
		});
		if (!session) throw new Error("Missing organization admin session");
		if (condition === "stale")
			await adapter.update({
				model: "session",
				where: [{ field: "id", value: session.session.id }],
				update: {
					createdAt: new Date(
						Date.now() - (currentSessionPolicy().freshAge + 60) * 1000,
					),
				},
			});
		if (condition === "impersonated")
			await adapter.update({
				model: "session",
				where: [{ field: "id", value: session.session.id }],
				update: { impersonatedBy: ownerId("ada@example.test") },
			});
		return cookie;
	};
	const organizations = [
		{
			id: "home",
			cookie: ada,
			email: "ada@example.test",
		},
		{ id: cabin, cookie: cam, email: "cam@example.test" },
	];
	const keyCount = () =>
		hub.controlSqlite
			.prepare("SELECT COUNT(*) FROM apikey")
			.pluck()
			.get() as number;

	for (const organization of organizations) {
		const stale = await preparedSession(
			await hub.signIn(organization.email.split("@")[0]),
			organization.id,
			"stale",
		);
		const impersonated = await preparedSession(
			await hub.signIn(organization.email.split("@")[0]),
			organization.id,
			"impersonated",
		);
		const fresh = await preparedSession(
			await hub.signIn(organization.email.split("@")[0]),
			organization.id,
			"fresh",
		);
		const write = (cookie: string, method: "POST" | "DELETE", body: unknown) =>
			handleAgentKeysRequest(
				hub.request("/api/agent-keys", cookie, body, method),
			);

		const beforeRefusedCreates = keyCount();
		for (const [cookie, reason] of [
			[stale, "stale"],
			[impersonated, "impersonated"],
		] as const) {
			const refused = await write(cookie, "POST", {
				name: "Refused key",
				scope: "read",
			});
			expect(refused.status).toBe(403);
			const text = await refused.text();
			expect(text).not.toContain("ak_");
			if (reason === "stale")
				expect(JSON.parse(text)).toMatchObject({ code: "SESSION_NOT_FRESH" });
			else expect(JSON.parse(text).error).toMatch(/impersonated/i);
		}
		expect(keyCount()).toBe(beforeRefusedCreates);

		const issued = await ok<{ key: { id: string } }>(
			await write(fresh, "POST", {
				name: "Fresh key",
				scope: "read",
			}),
		);
		for (const [cookie, reason] of [
			[stale, "stale"],
			[impersonated, "impersonated"],
		] as const) {
			const refused = await write(cookie, "DELETE", { id: issued.key.id });
			expect(refused.status).toBe(403);
			const text = await refused.text();
			expect(text).not.toContain("ak_");
			if (reason === "stale")
				expect(JSON.parse(text)).toMatchObject({ code: "SESSION_NOT_FRESH" });
			else expect(JSON.parse(text).error).toMatch(/impersonated/i);
		}
		const stillListed = await handleAgentKeysRequest(
			hub.request("/api/agent-keys", fresh),
		);
		expect((await stillListed.json()).keys).toContainEqual(
			expect.objectContaining({ id: issued.key.id }),
		);
		expect(await write(fresh, "DELETE", { id: issued.key.id })).toMatchObject({
			status: 200,
		});
	}
});

it("refuses stale or missing browser pins without creating members, while API keys still work", async () => {
	const { hub, ada, camId, cabin } = await twoOrganizations();
	await ok(
		await hub.call("/organization/set-active", ada, {
			organizationId: cabin,
		}),
	);
	const memberCount = () =>
		hub.controlSqlite
			.prepare("SELECT COUNT(*) FROM member")
			.pluck()
			.get() as number;
	const memberships = (email: string) =>
		hub.controlSqlite
			.prepare(
				'SELECT m.organizationId FROM member m JOIN "user" u ON u.id = m.userId WHERE u.email = ?',
			)
			.all(email);
	const account = (email: string) => ({
		name: "Synthetic person",
		email,
		password,
		role: "user",
	});
	const before = memberCount();

	const stale = hub.request(
		"/api/auth/admin/create-user",
		ada,
		account("stale@example.test"),
	);
	stale.headers.set("X-Ancharr-Expected-Organization", "home");
	expect((await hub.mod.auth.handler(stale)).status).toBe(409);
	expect(memberCount()).toBe(before);
	expect(memberships("stale@example.test")).toEqual([]);

	const missing = hub.request(
		"/api/auth/admin/create-user",
		ada,
		account("missing@example.test"),
	);
	missing.headers.delete("X-Ancharr-Expected-Organization");
	expect((await hub.mod.auth.handler(missing)).status).toBe(409);
	expect(memberCount()).toBe(before);
	expect(memberships("missing@example.test")).toEqual([]);

	const { authorize } = await import("./auth.server");
	const applicationWrite = hub.request("/api/agent-keys", ada, {
		name: "Missing pin",
		scope: "read",
	});
	applicationWrite.headers.delete("X-Ancharr-Expected-Organization");
	expect(await authorize(applicationWrite, "admin")).toMatchObject({
		status: 409,
	});

	const beforeWrites = await snapshot(hub, ada);
	const memberId = beforeWrites.active?.members.find(
		({ userId }) => userId === camId,
	)?.id;
	for (const [path, body] of [
		["update", { organizationId: cabin, data: { name: "Stale tab" } }],
		["update-member-role", { memberId, role: "member", organizationId: cabin }],
		["create-team", { name: "Stale tab", organizationId: cabin }],
		[
			"invite-member",
			{
				email: "stale-invitation@example.test",
				role: "member",
				organizationId: cabin,
			},
		],
	] as const) {
		for (const pin of ["home", undefined]) {
			const write = hub.request(`/api/auth/organization/${path}`, ada, body);
			if (pin) write.headers.set("X-Ancharr-Expected-Organization", pin);
			else write.headers.delete("X-Ancharr-Expected-Organization");
			const response = await hub.mod.auth.handler(write);
			expect(response.status, `${path} with ${pin ?? "missing"} pin`).toBe(409);
		}
	}
	expect(await snapshot(hub, ada)).toEqual(beforeWrites);

	await addAccount(hub, ada, "current");
	expect(memberCount()).toBe(before + 1);
	expect(memberships("current@example.test")).toEqual([
		{ organizationId: cabin },
	]);

	const { handleAgentKeysRequest } = await import("./agent-keys.server");
	const key = await ok<{ secret: string }>(
		await handleAgentKeysRequest(
			hub.request("/api/agent-keys", ada, { name: "Agent", scope: "read" }),
		),
	);
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const agent = await handleMcpRequest(
		new Request(`${origin}/mcp`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${key.secret}`,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: {},
			}),
		}),
	);
	expect(agent.status).toBe(200);
});

it("keeps everybody's access when a server from before organizations starts again", async () => {
	const first = await start();
	const ada = await enroll(first);
	await addAccount(first, ada, "mia");
	// As an earlier release left it: accounts, and no organization.
	first.controlSqlite.exec(`
		DROP TRIGGER ancharr_home_owner_insert; DROP TRIGGER ancharr_home_owner_promote;
		DROP TRIGGER ancharr_home_owner_demote;
		DROP TABLE teamMember; DROP TABLE team; DROP TABLE organizationRole;
		DROP TABLE invitation; DROP TABLE member; DROP TABLE organization;
		UPDATE session SET activeOrganizationId = NULL;
	`);
	const again = await start(first.dir);
	// Ada stayed signed in through the upgrade, and still manages the hub.
	expect((await snapshot(again, ada)).active?.id).toBe("home");
	const members = () =>
		again.controlSqlite
			.prepare(
				'SELECT u.name, m.role, m.organizationId FROM member m JOIN "user" u ON u.id = m.userId ORDER BY u.name',
			)
			.all();
	const kept = [
		{ name: "Ada", role: "owner", organizationId: "home" },
		{ name: "mia", role: "member", organizationId: "home" },
	];
	expect(members()).toEqual(kept);
	// Somebody removed later is not added again by the next start.
	again.controlSqlite.exec("DELETE FROM member WHERE role = 'member'");
	const { prepareOrganizations } = await import("./organization.server");
	prepareOrganizations();
	expect(members()).toEqual(kept.slice(0, 1));
});

it("creates, renames, switches and deletes organizations, for server administrators only", async () => {
	const { hub, ada, mia, cam, cabin, organizationDbPath } =
		await twoOrganizations();
	expect(
		(
			await hub.call("/organization/create", mia, {
				name: "Mine",
				slug: "mine",
			})
		).status,
	).toBe(403);
	expect(
		(
			await hub.call("/organization/create", cam, {
				name: "Mine",
				slug: "mine",
			})
		).status,
	).toBe(403);

	expect((await snapshot(hub, cam)).organizations).toEqual([
		{ id: cabin, name: "Cabin", role: "owner", canManage: true, home: false },
	]);
	await ok(
		await hub.call("/organization/update", cam, {
			data: { name: "Lake cabin" },
			organizationId: cabin,
		}),
	);
	expect((await snapshot(hub, cam)).organizations[0]?.name).toBe("Lake cabin");
	expect(
		(
			await hub.call("/organization/update", cam, {
				data: { name: "Taken" },
				organizationId: "home",
			})
		).ok,
	).toBe(false);
	// Nobody opens one they are not in.
	for (const [cookie, organizationId] of [
		[mia, cabin],
		[cam, "home"],
	])
		expect(
			(await hub.call("/organization/set-active", cookie, { organizationId }))
				.ok,
		).toBe(false);
	await ok(
		await hub.call("/organization/set-active", cam, { organizationId: cabin }),
	);

	expect(
		(await hub.call("/organization/delete", ada, { organizationId: "home" }))
			.status,
	).toBe(403);
	const file = organizationDbPath(cabin);
	const { handleAgentKeysRequest } = await import("./agent-keys.server");
	await ok(
		await handleAgentKeysRequest(
			hub.request("/api/agent-keys", cam, { name: "Agent", scope: "read" }),
		),
	);
	await ok(
		await hub.call("/organization/create-team", cam, {
			name: "Guides",
			organizationId: cabin,
		}),
	);
	await ok(
		await hub.call("/organization/delete", cam, { organizationId: cabin }),
	);
	const left = (table: string) =>
		hub.controlSqlite
			.prepare(`SELECT COUNT(*) FROM ${table} WHERE organizationId = ?`)
			.pluck()
			.get(cabin);
	for (const table of ["member", "invitation", "team", "organizationRole"])
		expect(left(table), table).toBe(0);
	expect(
		hub.controlSqlite.prepare("SELECT COUNT(*) FROM apikey").pluck().get(),
	).toBe(0);
	// Its records stay on disk, closed. Cam's session shows nobody else's instead.
	expect(existsSync(file)).toBe(true);
	expect(() => hub.runInOrganization(cabin, () => hub.sqlite.name)).toThrow();
	const { authorize } = await import("./auth.server");
	expect(await authorize(hub.request("/api/kb", cam), "member")).toMatchObject({
		status: 403,
	});
	expect(await snapshot(hub, cam)).toMatchObject({ organizations: [] });
});

it("shares open organization databases across module copies", async () => {
	const { hub, cabin } = await twoOrganizations();
	hub.runInOrganization(cabin, () => hub.sqlite.name);
	const copy = (await import(moduleCopyPath)) as typeof import("#/db");
	onTestFinished(() => {
		copy.controlSqlite.close();
	});
	const opened: string[] = [];
	copy.onDatabaseOpen((sqlite) => opened.push(sqlite.name));
	expect(opened).toContain(hub.organizationDbPath(cabin));
});

it("does not let queued module-copy work write after organization deletion", async () => {
	const { hub, cam, cabin, organizationDbPath } = await twoOrganizations();
	const file = organizationDbPath(cabin);
	const copy = (await import(moduleCopyPath)) as typeof import("#/db");
	onTestFinished(() => {
		copy.closeOrganization(cabin);
		copy.controlSqlite.close();
	});
	copy.runInOrganization(cabin, () =>
		copy.sqlite.exec("CREATE TABLE deletion_probe (value TEXT)"),
	);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const stale = copy.runInOrganization(cabin, async () => {
		await gate;
		copy.sqlite
			.prepare("INSERT INTO deletion_probe (value) VALUES ('stale')")
			.run();
	});
	await ok(
		await hub.call("/organization/delete", cam, { organizationId: cabin }),
	);
	release();
	await expect(stale).rejects.toThrow("This organization no longer exists");
	expect(existsSync(file)).toBe(true);
	const preserved = new Database(file, { readonly: true });
	try {
		expect(
			preserved.prepare("SELECT COUNT(*) FROM deletion_probe").pluck().get(),
		).toBe(0);
	} finally {
		preserved.close();
	}
});

it("invites, changes roles and removes members, and access follows at once", async () => {
	const { hub, ada, mia, miaId, cam, cabin } = await twoOrganizations();
	const { authorize } = await import("./auth.server");
	const status = async (cookie: string, need: "member" | "admin") => {
		const result = await authorize(hub.request("/api/kb", cookie), need);
		return result instanceof Response ? result.status : 200;
	};
	const invite = (role: string, by = cam) =>
		hub.call("/organization/invite-member", by, {
			email: "mia@example.test",
			role,
			organizationId: cabin,
		});
	expect((await invite("member", mia)).ok).toBe(false);

	const cancelled = await ok<{ id: string }>(await invite("member"));
	expect((await snapshot(hub, mia)).received).toMatchObject([
		{ id: cancelled.id, organization: "Cabin", role: "member" },
	]);
	await ok(
		await hub.call("/organization/cancel-invitation", cam, {
			invitationId: cancelled.id,
		}),
	);
	expect(
		(
			await hub.call("/organization/accept-invitation", mia, {
				invitationId: cancelled.id,
			})
		).ok,
	).toBe(false);

	const { id: invitationId } = await ok<{ id: string }>(await invite("member"));
	// Only the person it names can use it, whoever has the link.
	expect(
		(await hub.call("/organization/accept-invitation", ada, { invitationId }))
			.ok,
	).toBe(false);
	await ok(
		await hub.call("/organization/accept-invitation", mia, { invitationId }),
	);
	const active = async (cookie: string) => (await snapshot(hub, cookie)).active;
	expect((await active(mia))?.id).toBe(cabin);
	expect(await status(mia, "member")).toBe(200);
	expect(await status(mia, "admin")).toBe(403);
	expect(await active(mia)).toMatchObject({
		canManagePeople: false,
		invitations: [],
	});

	const memberId = (await active(cam))?.members.find(
		({ userId }) => userId === miaId,
	)?.id;
	const setRole = (role: string, by = cam) =>
		hub.call("/organization/update-member-role", by, {
			memberId,
			role,
			organizationId: cabin,
		});
	expect((await setRole("owner", mia)).ok).toBe(false);
	await ok(await setRole("admin"));
	expect(await status(mia, "admin")).toBe(200);
	// Managing the Cabin is nothing at home.
	await ok(
		await hub.call("/organization/set-active", mia, { organizationId: "home" }),
	);
	expect(await status(mia, "admin")).toBe(403);
	await ok(
		await hub.call("/organization/set-active", mia, { organizationId: cabin }),
	);
	await ok(
		await hub.call("/organization/remove-member", cam, {
			memberIdOrEmail: memberId,
			organizationId: cabin,
		}),
	);
	// An open page is refused. It never goes on in another organization by itself.
	expect(await status(mia, "member")).toBe(403);
	expect(await active(mia)).toBeUndefined();
	const session = await ok<{ access: { organization: null } }>(
		await hub.call("/get-session", mia),
	);
	expect(session.access.organization).toBeNull();
	// Reload clears the removed organization's pin; Mia can still open her home.
	const reopen = hub.request("/api/auth/organization/set-active", mia, {
		organizationId: "home",
	});
	reopen.headers.delete("X-Ancharr-Expected-Organization");
	await ok(await hub.mod.auth.handler(reopen));
	expect((await active(mia))?.id).toBe("home");
});

it("lets only owners see and cancel owner invitations", async () => {
	const { hub, mia, miaId, cam, cabin } = await twoOrganizations();
	const join = await ok<{ id: string }>(
		await hub.call("/organization/invite-member", cam, {
			email: "mia@example.test",
			role: "member",
			organizationId: cabin,
		}),
	);
	await ok(
		await hub.call("/organization/accept-invitation", mia, {
			invitationId: join.id,
		}),
	);
	const memberId = (await snapshot(hub, cam)).active?.members.find(
		({ userId }) => userId === miaId,
	)?.id;
	await ok(
		await hub.call("/organization/update-member-role", cam, {
			memberId,
			role: "admin",
			organizationId: cabin,
		}),
	);
	const invite = async (role: "member" | "owner") =>
		ok<{ id: string }>(
			await hub.call("/organization/invite-member", cam, {
				email: `future-${role}@example.test`,
				role,
				organizationId: cabin,
			}),
		);
	const ownerInvitation = await invite("owner");
	const memberInvitation = await invite("member");
	expect((await snapshot(hub, mia)).active).toMatchObject({
		canManagePeople: true,
		isOwner: false,
		invitations: [{ id: memberInvitation.id, role: "member" }],
	});
	expect((await snapshot(hub, cam)).active?.invitations).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: ownerInvitation.id, role: "owner" }),
			expect.objectContaining({ id: memberInvitation.id, role: "member" }),
		]),
	);
	expect(
		(
			await hub.call("/organization/cancel-invitation", mia, {
				invitationId: ownerInvitation.id,
			})
		).status,
	).toBe(403);
	expect(
		hub.controlSqlite
			.prepare("SELECT status FROM invitation WHERE id = ?")
			.pluck()
			.get(ownerInvitation.id),
	).toBe("pending");
	await ok(
		await hub.call("/organization/cancel-invitation", mia, {
			invitationId: memberInvitation.id,
		}),
	);
	await ok(
		await hub.call("/organization/cancel-invitation", cam, {
			invitationId: ownerInvitation.id,
		}),
	);
});

it("keeps server administrators the owners of the home organization", async () => {
	const { hub, ada, mia, miaId, controlSqlite } = await twoOrganizations();
	const homeRole = () =>
		controlSqlite
			.prepare(
				"SELECT role FROM member WHERE userId = ? AND organizationId = 'home'",
			)
			.pluck()
			.get(miaId);
	const setServerRole = async (role: string) =>
		ok(await hub.call("/admin/set-role", ada, { userId: miaId, role }));
	await setServerRole("admin");
	expect(homeRole()).toBe("owner");
	const memberId = (await snapshot(hub, ada)).active?.members.find(
		({ userId }) => userId === miaId,
	)?.id;
	for (const [path, body] of [
		["update-member-role", { memberId, role: "member" }],
		["remove-member", { memberIdOrEmail: memberId }],
	] as const)
		expect(
			(
				await hub.call(`/organization/${path}`, ada, {
					...body,
					organizationId: "home",
				})
			).status,
		).toBe(403);
	expect(
		(await hub.call("/organization/leave", mia, { organizationId: "home" }))
			.status,
	).toBe(403);
	expect(homeRole()).toBe("owner");
	await setServerRole("user");
	expect(homeRole()).toBe("member");
});

it("keeps teams and an organization's own roles, which never grant power over people", async () => {
	const { hub, ada, mia, miaId, cam, cabin } = await twoOrganizations();
	const createRole = (role: string, permission: object, by = cam) =>
		hub.call("/organization/create-role", by, {
			role,
			permission,
			organizationId: cabin,
		});
	for (const permission of [
		{ hub: ["view", "manage"], member: ["update"] },
		{ hub: ["manage"] },
		{ ac: ["create"] },
		{},
	])
		expect((await createRole("sneaky", permission)).status).toBe(403);
	expect((await createRole("caretaker", { hub: ["view"] }, mia)).ok).toBe(
		false,
	);
	await ok(await createRole("caretaker", { hub: ["view", "manage"] }));
	const { id: invitationId } = await ok<{ id: string }>(
		await hub.call("/organization/invite-member", cam, {
			email: "mia@example.test",
			role: "caretaker",
			organizationId: cabin,
		}),
	);
	await ok(
		await hub.call("/organization/accept-invitation", mia, { invitationId }),
	);
	const { authorize } = await import("./auth.server");
	const manages = async () =>
		!(
			(await authorize(hub.request("/api/kb", mia), "admin")) instanceof
			Response
		);
	expect(await manages()).toBe(true);
	expect(
		(
			await hub.call("/organization/invite-member", mia, {
				email: "ada@example.test",
				role: "member",
				organizationId: cabin,
			})
		).ok,
	).toBe(false);
	const update = (permission: object) =>
		hub.call("/organization/update-role", cam, {
			roleName: "caretaker",
			data: { permission },
			organizationId: cabin,
		});
	expect((await update({ member: ["create"] })).status).toBe(403);
	const decoy = await hub.call("/organization/update-role", cam, {
		roleName: "caretaker",
		permission: { hub: ["view"] },
		data: { permission: { member: ["create"] } },
		organizationId: cabin,
	});
	expect(decoy.status).toBe(403);
	await ok(await update({ hub: ["view"] }));
	expect(await manages()).toBe(false);

	const team = await ok<{ id: string }>(
		await hub.call("/organization/create-team", cam, {
			name: "Guides",
			organizationId: cabin,
		}),
	);
	expect(
		(
			await hub.call("/organization/create-team", mia, {
				name: "Mine",
				organizationId: cabin,
			})
		).ok,
	).toBe(false);
	await ok(
		await hub.call("/organization/add-team-member", cam, {
			teamId: team.id,
			userId: miaId,
		}),
	);
	await ok(
		await hub.call("/organization/update-team", cam, {
			teamId: team.id,
			data: { name: "Hosts" },
		}),
	);
	const teams = async () => (await snapshot(hub, cam)).active?.teams;
	expect(await teams()).toEqual([
		{ id: team.id, name: "Hosts", userIds: [miaId] },
	]);
	// Ada works at home, where the Cabin's team does not exist.
	expect(
		(await hub.call("/organization/remove-team", mia, { teamId: team.id })).ok,
	).toBe(false);
	expect((await snapshot(hub, ada)).active?.teams).toEqual([]);
	await ok(
		await hub.call("/organization/remove-team-member", cam, {
			teamId: team.id,
			userId: miaId,
		}),
	);
	expect((await teams())?.[0]?.userIds).toEqual([]);
	await ok(
		await hub.call("/organization/remove-team", cam, {
			teamId: team.id,
			organizationId: cabin,
		}),
	);
	expect(await teams()).toEqual([]);
});

/** Every kind of record, made in one organization through its own handlers. */
async function furnish(hub: Hub, cookie: string, name: string) {
	const { handleKbRequest } = await import("./kb/http.server");
	const { handleProvidersRequest } = await import("./adapters/registry.server");
	const { handleAgentKeysRequest } = await import("./agent-keys.server");
	const { handlePushRequest } = await import("./push.server");
	const { handleActionRequest } = await import("./actions/http.server");
	const { handleRoutinesRequest } = await import("./routines/http.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const kb = (path = "", body?: unknown) =>
		handleKbRequest(hub.request(`/api/kb${path}`, cookie, body));
	await ok(
		await kb("", {
			action: "import",
			data: {
				version: 1,
				inventory: {
					hosts: [
						{
							id: `${name}-nas`,
							name: `${name} storage`,
							role: "NAS",
							ip: "192.0.2.3",
						},
					],
					services: [
						{
							id: `${name}-films`,
							host: `${name}-nas`,
							name: `${name} films`,
							category: "Media",
							ip: "192.0.2.3",
							port: 8096,
							url: `https://${name}.example.test`,
						},
					],
				},
				facts: [],
			},
		}),
	);
	await ok(
		await kb("", {
			title: `${name} gate code place`,
			category: "decision",
			summary: `${name} keeps it in the drawer`,
			content: `${name} keeps the gate code in the kitchen drawer.`,
		}),
	);
	const provider = await ok<{ provider: { id: string } }>(
		await handleProvidersRequest(
			hub.request("/api/providers", cookie, {
				action: "save",
				driver: "technitium",
				name: `${name} DNS`,
				baseUrl: "http://10.7.64.11:5380",
				token: `${name}-synthetic-secret`,
			}),
		),
	);
	const key = await ok<{ key: { id: string }; secret: string }>(
		await handleAgentKeysRequest(
			hub.request("/api/agent-keys", cookie, {
				name: `${name} agent`,
				scope: "propose",
			}),
		),
	);
	const mcp = (method: string, params: unknown) =>
		handleMcpRequest(
			new Request(`${origin}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${key.secret}`,
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			}),
		);
	const endpoint = `https://fcm.googleapis.com/fcm/send/${name}`;
	const keys = {
		p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString(
			"base64url",
		),
		auth: Buffer.alloc(16, 9).toString("base64url"),
	};
	await ok(
		await handlePushRequest(
			hub.request("/api/push", cookie, { subscription: { endpoint, keys } }),
		),
	);
	const proposed = await mcp("tools/call", {
		name: "kb_record_fact",
		arguments: {
			title: `${name} proposed note`,
			category: "caveat",
			summary: `${name} proposal summary`,
			content: `${name} proposal, waiting for its owner.`,
		},
	});
	expect(proposed.status).toBe(200);
	const actions = () =>
		handleActionRequest(hub.request("/api/actions", cookie));
	const { jobs } = await ok<{
		jobs: { id: string; planHash: string; status: string }[];
	}>(await actions());
	const job = jobs.find(({ status }) => status === "pending");
	if (!job) throw new Error("Nothing was proposed");
	return {
		name,
		cookie,
		mcp,
		job,
		endpoint,
		providerId: provider.provider.id,
		keyId: key.key.id,
		/** Everything a page or an agent can read here, as one text. */
		async reads() {
			const answers = await Promise.all([
				kb(),
				kb("?format=workspace"),
				kb("?format=export"),
				kb("?format=markdown"),
				kb("?format=memory"),
				kb("?format=devices"),
				kb("?format=readings"),
				kb(`?q=${name}`),
				handleProvidersRequest(hub.request("/api/providers", cookie)),
				handleAgentKeysRequest(hub.request("/api/agent-keys", cookie)),
				handlePushRequest(hub.request("/api/push", cookie)),
				handleRoutinesRequest(hub.request("/api/routines", cookie)),
				actions(),
				mcp("tools/call", { name: "kb_get_context_pack", arguments: {} }),
			]);
			for (const answer of answers) expect(answer.status).toBe(200);
			return (await Promise.all(answers.map((a) => a.text()))).join("\n");
		},
	};
}

it("shows no organization another's hosts, services, facts, providers, keys, actions or subscriptions", async () => {
	const { hub, ada, cam } = await twoOrganizations();
	const home = await furnish(hub, ada, "homeplace");
	const cabin = await furnish(hub, cam, "lakeside");
	for (const [mine, other] of [
		[home, cabin],
		[cabin, home],
	]) {
		const text = await mine.reads();
		for (const kind of [
			"-nas",
			"-films",
			" gate code place",
			" DNS",
			" agent",
			" proposed note",
		])
			expect(text, kind).toContain(`${mine.name}${kind}`);
		expect(text).toContain(mine.endpoint);
		expect(text.toLowerCase()).not.toContain(other.name);
		for (const id of [other.providerId, other.keyId, other.job.id])
			expect(text).not.toContain(id);
	}
});

it("names the organization in every other signed-in answer, also after another tab opened another one", async () => {
	const { hub, ada, cabin } = await twoOrganizations();
	const { handleProvidersRequest } = await import("./adapters/registry.server");
	const { handleAgentKeysRequest } = await import("./agent-keys.server");
	const { handlePushRequest } = await import("./push.server");
	const { handleRoutinesRequest } = await import("./routines/http.server");
	const { handleActionRequest } = await import("./actions/http.server");
	const named = async () => {
		const answers = await Promise.all([
			handleProvidersRequest(hub.request("/api/providers", ada)),
			handleAgentKeysRequest(hub.request("/api/agent-keys", ada)),
			handlePushRequest(hub.request("/api/push", ada)),
			handleRoutinesRequest(hub.request("/api/routines", ada)),
			handleActionRequest(hub.request("/api/actions", ada)),
		]);
		for (const { status } of answers) expect(status).toBe(200);
		return new Set(
			answers.map(({ headers }) => headers.get("X-Ancharr-Organization")),
		);
	};
	expect(await named()).toEqual(new Set(["home"]));
	await ok(
		await hub.call("/organization/set-active", ada, { organizationId: cabin }),
	);
	expect(await named()).toEqual(new Set([cabin]));
	expect(
		(
			await handleProvidersRequest(hub.request("/api/providers", ""))
		).headers.has("X-Ancharr-Organization"),
	).toBe(false);
});

it("names the organization in each knowledge answer, also after another tab opened another one", async () => {
	const { hub, ada, cabin } = await twoOrganizations();
	const { handleKbRequest } = await import("./kb/http.server");
	const answered = async (format: string) => {
		const response = await handleKbRequest(
			hub.request(`/api/kb?format=${format}`, ada),
		);
		expect(response.status).toBe(200);
		return response.headers.get("X-Ancharr-Organization");
	};
	for (const format of ["workspace", "devices", "export"])
		expect(await answered(format)).toBe("home");
	await ok(
		await hub.call("/organization/set-active", ada, { organizationId: cabin }),
	);
	for (const format of ["workspace", "devices", "export"])
		expect(await answered(format)).toBe(cabin);
	expect(
		(await handleKbRequest(hub.request("/api/kb", ""))).headers.has(
			"X-Ancharr-Organization",
		),
	).toBe(false);
});

it("lets no organization act on another's providers, keys, proposals or subscriptions", async () => {
	const { hub, ada, cam } = await twoOrganizations();
	const home = await furnish(hub, ada, "homeplace");
	const cabin = await furnish(hub, cam, "lakeside");
	const { handleProvidersRequest } = await import("./adapters/registry.server");
	const { handleAgentKeysRequest } = await import("./agent-keys.server");
	const { handlePushRequest } = await import("./push.server");
	const { handleActionRequest } = await import("./actions/http.server");
	const send = vi.fn().mockResolvedValue({ statusCode: 201 });
	const before = [await home.reads(), await cabin.reads()];
	for (const [mine, other] of [
		[home, cabin],
		[cabin, home],
	]) {
		const refused = async (response: Promise<Response> | Response) =>
			expect((await response).ok).toBe(false);
		const provider = (body: object) =>
			handleProvidersRequest(hub.request("/api/providers", mine.cookie, body));
		await refused(provider({ action: "poll", id: other.providerId }));
		await refused(provider({ action: "delete", id: other.providerId }));
		await refused(
			provider({
				action: "schedule",
				id: other.providerId,
				intervalMinutes: 15,
			}),
		);
		await refused(
			provider({
				action: "save",
				id: other.providerId,
				driver: "technitium",
				name: "Taken over",
				baseUrl: "http://10.7.64.11:5380",
			}),
		);
		await refused(
			handleAgentKeysRequest(
				hub.request(
					"/api/agent-keys",
					mine.cookie,
					{ id: other.keyId },
					"DELETE",
				),
			),
		);
		const { id, planHash } = other.job;
		const act = (body: object) =>
			handleActionRequest(hub.request("/api/actions", mine.cookie, body));
		await refused(act({ approve: id, planHash }));
		await refused(act({ reject: id, planHash }));
		await refused(act({ undo: id }));
		await refused(
			handlePushRequest(
				hub.request("/api/push", mine.cookie, {
					action: "test",
					endpoint: other.endpoint,
				}),
				send,
			),
		);
	}
	expect(send).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
	const { listPublicProviders } = await import("./adapters/registry.server");
	for (const [index, { name }] of [home, cabin].entries())
		expect(before[index]).toContain(`${name} proposed note`);
	expect(hub.runInOrganization("home", listPublicProviders)).toHaveLength(1);
	// Each owner can still decide on their own.
	for (const { cookie, job } of [home, cabin])
		await ok(
			await handleActionRequest(
				hub.request("/api/actions", cookie, {
					approve: job.id,
					planHash: job.planHash,
				}),
			),
		);
});

it("ends an agent key when its issuer stops managing the organization, wherever else they do", async () => {
	const { hub, ada, cam, camId, cabin } = await twoOrganizations();
	const { mcp } = await furnish(hub, cam, "lakeside");
	const list = () => mcp("tools/list", {});
	expect((await list()).status).toBe(200);
	// A server administrator runs the home organization, and still not the Cabin.
	await ok(
		await hub.call("/admin/set-role", ada, { userId: camId, role: "admin" }),
	);
	hub.controlSqlite
		.prepare(
			"UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?",
		)
		.run(camId, cabin);
	expect((await list()).status).toBe(401);
});

it("keeps server settings and accounts from an organization's owner, and its data from the server's", async () => {
	const { hub, ada, cam, miaId, cabin } = await twoOrganizations();
	const { handleAdminOAuthRequest } = await import("./admin-oauth.server");
	const { handleProxyQuestion } = await import("./trusted-proxy.server");
	expect(
		(await handleAdminOAuthRequest(hub.request("/api/admin/oauth", cam)))
			.status,
	).toBe(403);
	expect(
		(await handleAdminOAuthRequest(hub.request("/api/admin/oauth", ada)))
			.status,
	).toBe(200);
	expect(
		(
			await handleProxyQuestion(
				hub.request("/api/setup?proxy", cam, {}),
				undefined,
			)
		).status,
	).toBe(403);
	expect((await hub.call("/admin/list-users", cam)).status).toBe(403);
	expect(
		(await hub.call("/admin/set-role", cam, { userId: miaId, role: "admin" }))
			.status,
	).toBe(403);
	const session = await ok<{ access: object }>(
		await hub.call("/get-session", cam),
	);
	expect(session.access).toEqual({
		canManageUsers: false,
		organization: { id: cabin, name: "Cabin", role: "owner", canManage: true },
	});
	// Ada made the Cabin and then left it.
	const { active } = await (async () => {
		await ok(
			await hub.call("/organization/set-active", ada, {
				organizationId: cabin,
			}),
		);
		await ok(
			await hub.call("/organization/leave", ada, { organizationId: cabin }),
		);
		return snapshot(hub, cam);
	})();
	expect(active?.members.map(({ name }) => name)).toEqual(["cam"]);
	expect(
		(await hub.call("/organization/set-active", ada, { organizationId: cabin }))
			.ok,
	).toBe(false);
});

it("separates stored chats, history and background work, and the server's own settings stay at home", async () => {
	const { hub, ada, cam, cabin } = await twoOrganizations();
	await furnish(hub, ada, "homeplace");
	await furnish(hub, cam, "lakeside");
	const { db, sqlite, runInOrganization, inEveryOrganization } = hub;
	const { aiThreads, auditLog } = await import("#/db/schema");
	const inHome = <T>(fn: () => T) => runInOrganization("home", fn);
	const inCabin = <T>(fn: () => T) => runInOrganization(cabin, fn);
	inHome(() =>
		db
			.insert(aiThreads)
			.values({ id: "t-home", title: "Homeplace chat" })
			.run(),
	);
	inCabin(() =>
		db
			.insert(aiThreads)
			.values({ id: "t-cabin", title: "Lakeside chat" })
			.run(),
	);
	const threads = () => db.select({ id: aiThreads.id }).from(aiThreads).all();
	expect(inHome(threads)).toEqual([{ id: "t-home" }]);
	expect(inCabin(threads)).toEqual([{ id: "t-cabin" }]);
	const history = () => JSON.stringify(db.select().from(auditLog).all());
	expect(inHome(history)).not.toContain("lakeside");
	expect(inCabin(history)).not.toContain("homeplace");

	// Every organization gets its turn, also after one fails.
	const visited: string[] = [];
	await expect(
		inEveryOrganization(async () => {
			await Promise.resolve();
			visited.push(sqlite.name);
			if (visited.length === 1) throw new Error("synthetic");
		}),
	).rejects.toThrow("synthetic");
	expect(new Set(visited).size).toBe(2);

	vi.stubEnv("ANCHARR_AI_PROVIDER", "anthropic");
	vi.stubEnv("ANCHARR_AI_MODEL", "synthetic-model");
	vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-home-key");
	const { handleAISettings } = await import("./ai/settings.server");
	const keys = async (cookie: string) =>
		(
			await ok<{ keys: { anthropic: string } }>(
				await handleAISettings(hub.request("/api/ai/settings", cookie)),
			)
		).keys.anthropic;
	expect(await keys(ada)).toBe("environment");
	expect(await keys(cam)).toBe("none");
});

async function syntheticChat(hub: Hub, cookies: string[]) {
	vi.stubEnv("ANCHARR_AI_PROVIDER", "ollama");
	vi.stubEnv("ANCHARR_AI_MODEL", "synthetic-model");
	const settings = await import("./ai/settings.server");
	for (const cookie of cookies) {
		const saved = await settings.handleAISettings(
			hub.request("/api/ai/settings", cookie, {
				provider: "ollama",
				model: "synthetic-model",
				cloudContextAllowed: false,
			}),
		);
		expect(saved.status).toBe(200);
	}
	vi.spyOn(settings, "stillChecked").mockReturnValue(true);
	const { fakeText } = await import("@tanstack/ai/testing");
	const fake = fakeText();
	vi.spyOn(
		await import("./ai/provider.server"),
		"resolveByokAdapter",
	).mockReturnValue(fake);
	const { handleAIChat } = await import("./ai/chat.server");
	const { provider, model, ollamaOrigin } = settings.chatConfig();
	return {
		fake,
		handleAIChat,
		forwardedProps: { provider, model, ollamaOrigin },
	};
}

it("keeps chat threads, messages, context and selected logs in their own organization", async () => {
	const { hub, ada, cam, cabin } = await twoOrganizations();
	await furnish(hub, ada, "homeplace");
	await furnish(hub, cam, "lakeside");
	const { fake, handleAIChat, forwardedProps } = await syntheticChat(hub, [
		ada,
		cam,
	]);
	const { providers } = await import("#/db/schema");
	const { CONTAINER_LOGS_FIELD } = await import("./adapters/docker-logs");
	const { PAGE_CONTEXT_FIELD } = await import("./ai/page-context");
	const containerId = "abcdef012345";
	for (const [id, name] of [
		["home", "homeplace"],
		[cabin, "lakeside"],
	] as const)
		hub.runInOrganization(id, () => {
			hub.sqlite
				.prepare("INSERT INTO ai_threads (id, title) VALUES (?, ?)")
				.run(`t-${name}`, `${name} chat`);
			hub.sqlite
				.prepare(
					"INSERT INTO ai_messages (id, thread_id, role, parts_json) VALUES (?, ?, ?, ?)",
				)
				.run(
					`m-${name}`,
					`t-${name}`,
					"user",
					JSON.stringify([{ type: "text", text: `${name} stored question` }]),
				);
			hub.db
				.insert(providers)
				.values({
					id: `docker-${name}`,
					kind: "docker",
					driver: "docker",
					name: `${name} Docker`,
					baseUrl: `http://192.168.10.${name === "homeplace" ? "20" : "21"}:2377`,
					enabled: true,
					configJson: JSON.stringify({
						reading: {
							ok: true,
							checkedAt: new Date().toISOString(),
							detail: "1 item reported.",
							items: [
								{
									id: `container:${containerId}`,
									name: `${name} container`,
									kind: "container",
									status: "running",
									detail: "Up",
									labels: { state: "running" },
								},
							],
						},
					}),
				})
				.run();
		});
	const dockerFetch = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		const name = url.includes("192.168.10.20:")
			? "homeplace"
			: url.includes("192.168.10.21:")
				? "lakeside"
				: undefined;
		if (!name) throw new Error(`Unexpected Docker URL: ${url}`);
		return new Response(`${name} selected container logs\n`, { status: 200 });
	});
	const captures: { prompts: string; messages: string; tools: string[] }[] = [];
	const capture = (index: number, text: string) => {
		fake.setResponses([
			({ request }) => {
				captures[index] = {
					prompts: JSON.stringify(request.systemPrompts),
					messages: JSON.stringify(request.messages),
					tools: request.tools?.map((tool) => tool.name) ?? [],
				};
				return { text };
			},
		]);
	};
	for (const [index, cookie, name] of [
		[0, ada, "homeplace"],
		[1, cam, "lakeside"],
	] as const) {
		capture(index, `${name} answer`);
		const response = await handleAIChat(
			hub.request("/api/ai/chat", cookie, {
				threadId: `t-${name}`,
				runId: `r-${name}`,
				messages: [
					{ id: `q-${name}`, role: "user", content: `${name} question` },
				],
				tools: [],
				context: [],
				forwardedProps: {
					...forwardedProps,
					[CONTAINER_LOGS_FIELD]: {
						providerId: `docker-${name}`,
						containerId,
						tail: 20,
					},
					[PAGE_CONTEXT_FIELD]: { page: "devices", deviceId: `${name}-nas` },
				},
			}),
			{ dockerLogs: { fetchImpl: dockerFetch } },
		);
		expect(response.status, await response.clone().text()).toBe(200);
		await response.text();
	}
	for (const [index, id, name, other] of [
		[0, "home", "homeplace", "lakeside"],
		[1, cabin, "lakeside", "homeplace"],
	] as const) {
		const seen = captures[index];
		if (!seen) throw new Error(`Missing ${name} chat capture`);
		expect(seen.prompts).toContain(`${name} gate code place`);
		// The selected device is read in the organization that is open, by its id alone.
		expect(seen.prompts).toContain("Where this question was asked");
		expect(seen.prompts).toContain(`${name} storage`);
		expect(seen.prompts).not.toContain(other);
		expect(seen.messages).toContain(`${name} selected container logs`);
		expect(seen.messages).not.toContain(other);
		expect(seen.tools).toContain("kb_record_fact");
		expect(
			seen.tools.some((tool) => /docker.*log|container.*log/i.test(tool)),
		).toBe(false);
		const stored = hub.runInOrganization(id, () => ({
			threads: hub.sqlite.prepare("SELECT id FROM ai_threads").all(),
			messages: hub.sqlite
				.prepare(
					"SELECT id, thread_id AS threadId, parts_json AS partsJson FROM ai_messages",
				)
				.all(),
		}));
		expect(stored.threads).toEqual([{ id: `t-${name}` }]);
		expect(stored.messages).toEqual([
			{
				id: `m-${name}`,
				threadId: `t-${name}`,
				partsJson: JSON.stringify([
					{ type: "text", text: `${name} stored question` },
				]),
			},
		]);
	}
});

it("does not read another organization's device into the page context", async () => {
	const { hub, ada, cam } = await twoOrganizations();
	await furnish(hub, ada, "homeplace");
	await furnish(hub, cam, "lakeside");
	const { fake, handleAIChat, forwardedProps } = await syntheticChat(hub, [
		ada,
		cam,
	]);
	const { PAGE_CONTEXT_FIELD } = await import("./ai/page-context");
	let prompts = "";
	fake.setResponses([
		({ request }) => {
			prompts = JSON.stringify(request.systemPrompts);
			return { text: "lakeside answer" };
		},
	]);
	// Cam names a device that exists only in Ada's organization.
	const response = await handleAIChat(
		hub.request("/api/ai/chat", cam, {
			threadId: "t-cross",
			runId: "r-cross",
			messages: [{ id: "q-cross", role: "user", content: "What is this?" }],
			tools: [],
			context: [],
			forwardedProps: {
				...forwardedProps,
				[PAGE_CONTEXT_FIELD]: { page: "devices", deviceId: "homeplace-nas" },
			},
		}),
	);
	expect(response.status, await response.clone().text()).toBe(200);
	await response.text();
	expect(prompts).toContain("A device that is not in this hub.");
	expect(prompts).toContain("lakeside gate code place");
	expect(prompts).not.toContain("homeplace");
});

it("keeps streamed chat tools as proposals after the session opens another organization", async () => {
	const { hub, ada, cabin } = await twoOrganizations();
	await furnish(hub, ada, "homeplace");
	const { fake, handleAIChat, forwardedProps } = await syntheticChat(hub, [
		ada,
	]);
	const jobs = (id: string) =>
		hub.runInOrganization(
			id,
			() =>
				hub.sqlite
					.prepare("SELECT COUNT(*) AS n FROM jobs")
					.pluck()
					.get() as number,
		);
	const before = [jobs("home"), jobs(cabin)];
	fake.setResponses([
		async () => {
			await ok(
				await hub.call("/organization/set-active", ada, {
					organizationId: cabin,
				}),
			);
			return {
				toolCalls: [
					{
						name: "routine_configure_propose",
						input: { id: "stale-checks", enabled: false },
					},
				],
			};
		},
		{ text: "Done" },
	]);
	const response = await handleAIChat(
		hub.request("/api/ai/chat", ada, {
			threadId: "t-home-switch",
			runId: "r-home-switch",
			messages: [{ id: "q-home", role: "user", content: "Record this" }],
			tools: [],
			context: [],
			forwardedProps,
		}),
	);
	expect(response.status).toBe(200);
	const output = await response.text();
	expect(output).toContain("RUN_FINISHED");
	expect(output).toContain("routine:stale-checks");
	expect([jobs("home"), jobs(cabin)]).toEqual([before[0] + 1, before[1]]);
	expect(
		hub.runInOrganization("home", () =>
			hub.sqlite
				.prepare(
					"SELECT status FROM jobs WHERE target = 'routine:stale-checks'",
				)
				.pluck()
				.all(),
		),
	).toEqual(["pending"]);
	expect((await snapshot(hub, ada)).active?.id).toBe(cabin);
});

it("stops work begun in one organization once its person opens another", async () => {
	const { hub, ada, cabin } = await twoOrganizations();
	const { authorize } = await import("./auth.server");
	const { openOrganization, runAsSignedInUser } = await import(
		"./audit-context.server"
	);
	const session = await authorize(hub.request("/api/kb", ada), "admin");
	if (session instanceof Response) throw new Error("Ada was refused");
	await ok(
		await hub.call("/organization/set-active", ada, { organizationId: cabin }),
	);
	const now = await authorize(hub.request("/api/kb", ada), "admin");
	expect(openOrganization(now)).toBe(cabin);
	expect(runAsSignedInUser(session, hub.currentOrganization)).toBe("home");
});

it("checks each organization's own connections in the background and keeps one runner for each", async () => {
	const { hub, ada, cam, cabin } = await twoOrganizations();
	const home = await furnish(hub, ada, "homeplace");
	const lakeside = await furnish(hub, cam, "lakeside");
	const { createProviderScheduler } = await import(
		"./adapters/schedule.server"
	);
	const readInfra = vi.fn(async () => [
		{ id: "z1", name: "lan", kind: "dns" as const, status: "ok" as const },
	]);
	const scheduler = createProviderScheduler({
		deps: { readInfra },
		now: () => Date.now() + 2 * 60 * 60_000,
	});
	scheduler.start();
	await scheduler.tick();
	await scheduler.stop();
	expect(readInfra).toHaveBeenCalledTimes(2);
	const { listPublicProviders } = await import("./adapters/registry.server");
	for (const [id, { providerId }] of [
		["home", home],
		[cabin, lakeside],
	] as const)
		expect(
			hub
				.runInOrganization(id, listPublicProviders)
				.map((provider) => [provider.id, provider.reading?.ok]),
		).toEqual([[providerId, true]]);

	const { sharedRunner } = await import("./ai/setup-agent/runner.server");
	const runner = (id: string) =>
		hub.runInOrganization(id, () => sharedRunner());
	expect(runner(cabin)).not.toBe(runner("home"));
	expect(runner(cabin)).toBe(runner(cabin));
});

it("lets only server administrators turn the setup guide on or off for everybody", async () => {
	const { hub, ada, cam } = await twoOrganizations();
	const { handleWizard } = await import("./wizard-request.server");
	const wizard = async (cookie: string, body?: object) =>
		ok<{ enabled: boolean }>(
			await handleWizard(hub.request("/api/setup?wizard", cookie, body)),
		);
	const { enabled } = await wizard(ada, { enabled: true });
	expect(enabled).toBe(true);
	expect((await wizard(cam, { enabled: false })).enabled).toBe(true);
	expect((await wizard(cam, { outcome: "skipped" })).enabled).toBe(true);
	expect((await wizard(ada, { enabled: false })).enabled).toBe(false);
	expect((await wizard(cam, { enabled: true })).enabled).toBe(false);
});

it("gives a key of another organization nothing in a version from before organizations", async () => {
	const { hub, ada, cam } = await twoOrganizations();
	const { handleAgentKeysRequest, verifyAgentApiKey } = await import(
		"./agent-keys.server"
	);
	const issue = async (cookie: string) =>
		(
			await ok<{ secret: string }>(
				await handleAgentKeysRequest(
					hub.request("/api/agent-keys", cookie, {
						name: "Agent",
						scope: "propose",
					}),
				),
			)
		).secret;
	const [home, cabin] = [await issue(ada), await issue(cam)];
	// Those versions ask for exactly this, and open the home organization.
	const before = async (key: string) =>
		(
			await hub.mod.auth.api.verifyApiKey({
				body: { key, permissions: { mcp: ["read"] } },
			})
		).valid;
	expect([await before(home), await before(cabin)]).toEqual([true, false]);
	expect(await verifyAgentApiKey(cabin)).toMatchObject({
		ok: true,
		scope: "propose",
	});
	// A key that lost its organization does not become one of the home's.
	hub.controlSqlite.exec("UPDATE apikey SET metadata = NULL");
	expect((await verifyAgentApiKey(home)).ok).toBe(true);
	expect((await verifyAgentApiKey(cabin)).ok).toBe(false);
});

it("removes a person's notifications from every organization with their account", async () => {
	const { hub, ada, mia, miaId } = await twoOrganizations();
	const { handlePushRequest } = await import("./push.server");
	const keys = {
		p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString(
			"base64url",
		),
		auth: Buffer.alloc(16, 9).toString("base64url"),
	};
	await ok(
		await handlePushRequest(
			hub.request("/api/push", mia, {
				subscription: {
					endpoint: "https://fcm.googleapis.com/fcm/send/m",
					keys,
				},
			}),
		),
	);
	const left = () =>
		hub.controlSqlite
			.prepare("SELECT count(*) FROM push_subscriptions")
			.pluck()
			.get();
	expect(left()).toBe(1);
	await ok(await hub.call("/admin/remove-user", ada, { userId: miaId }));
	expect(left()).toBe(0);
});

it("keeps the organization a page shows when somebody signs in again there, and only their own", async () => {
	const { hub, cabin } = await twoOrganizations();
	const opened = async (name: string, shown?: string) => {
		const cookie = await hub.signIn(name, shown);
		return (await snapshot(hub, cookie)).active?.id;
	};
	expect(await opened("ada")).toBe("home");
	expect(await opened("ada", cabin)).toBe(cabin);
	expect(await opened("ada", "gone")).toBe("home");
	// Neither Mia at the Cabin nor Cam at home is a member.
	expect(await opened("mia", cabin)).toBe("home");
	expect(await opened("cam", "home")).toBe(cabin);
});

it("opens the organization a page shows after a second-factor challenge, only while it is theirs", async () => {
	const { hub, ada, cabin } = await twoOrganizations();
	const { backupCodes } = await ok<{ backupCodes: string[] }>(
		await hub.call("/two-factor/enable", ada, { password, method: "totp" }),
	);
	hub.controlSqlite.exec(`
		UPDATE "user" SET twoFactorEnabled = 1 WHERE email = 'ada@example.test';
		UPDATE twoFactor SET verified = 1;
	`);
	const opened = async (code: string, shown: string) => {
		const step = async (path: string, cookie: string, body: unknown) => {
			const sent = hub.request(`/api/auth${path}`, cookie, body);
			sent.headers.set("X-Ancharr-Expected-Organization", shown);
			const response = await hub.mod.auth.handler(sent);
			expect(response.status).toBe(200);
			return response;
		};
		const challenge = await step("/sign-in/email", "", {
			email: "ada@example.test",
			password,
		});
		expect(await challenge.clone().json()).toMatchObject({
			twoFactorRedirect: true,
		});
		const verified = await step(
			"/two-factor/verify-backup-code",
			cookieOf(challenge),
			{ code },
		);
		return (await snapshot(hub, cookieOf(verified))).active?.id;
	};
	expect(await opened(backupCodes[0], cabin)).toBe(cabin);
	hub.controlSqlite
		.prepare(
			"DELETE FROM member WHERE organizationId = ? AND userId = (SELECT id FROM \"user\" WHERE email = 'ada@example.test')",
		)
		.run(cabin);
	expect(await opened(backupCodes[1], cabin)).toBe("home");
});

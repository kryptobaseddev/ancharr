import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

const origin = "http://localhost:3077";
const password = "synthetic-passphrase-42";

afterEach(() => {
	vi.unstubAllEnvs();
});

const cookieOf = (response: Response) =>
	response.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");

it("authorizes KB routes from real Better Auth cookies by role, origin and ban state", async () => {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-roles-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { auth, handleSetup } = await import("./better-auth.server");
	const { handleKbRequest } = await import("./kb/http.server");
	const call = (path: string, body: unknown, cookie = "") =>
		auth.handler(
			new Request(`${origin}/api/auth${path}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					Cookie: cookie,
					"X-Ancharr-Expected-Organization": "home",
				},
				body: JSON.stringify(body),
			}),
		);
	const kb = (cookie: string, body?: unknown, from: string | null = origin) => {
		const headers = new Headers({
			"Content-Type": "application/json",
			Cookie: cookie,
			"X-Ancharr-Expected-Organization": "home",
		});
		if (from) headers.set("Origin", from);
		return handleKbRequest(
			new Request(`${origin}/api/kb`, {
				method: body === undefined ? "GET" : "POST",
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
	};
	const signIn = async (email: string) =>
		cookieOf(await call("/sign-in/email", { email, password }));

	const ownerSetup = await handleSetup(
		new Request(`${origin}/api/setup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: origin },
			body: JSON.stringify({
				name: "Owner",
				email: "owner@example.test",
				password,
				setupCode: readFileSync(join(dir, ".setup-code"), "utf8").trim(),
			}),
		}),
	);
	expect(ownerSetup.status).toBe(201);
	const { user: owner } = await ownerSetup.json();
	const admin = await signIn("owner@example.test");
	const created = await call(
		"/admin/create-user",
		{ name: "Viewer", email: "viewer@example.test", password, role: "user" },
		admin,
	);
	expect(created.status).toBe(200);
	const { user: viewer } = await created.json();
	const member = await signIn("viewer@example.test");
	const retry = { action: "retry" };

	expect((await kb("")).status).toBe(401);
	expect((await kb(member)).status).toBe(200);
	expect((await kb(member, retry)).status).toBe(403);
	expect((await kb(admin, retry, null)).status).toBe(403);
	expect((await kb(admin, retry, "http://evil.test")).status).toBe(403);
	expect((await kb(admin, retry)).status).toBe(200);

	// The only admin cannot be demoted; a member cannot promote itself.
	expect(
		(await call("/admin/set-role", { userId: owner.id, role: "user" }, admin))
			.status,
	).toBe(400);
	expect(
		(
			await call(
				"/admin/set-role",
				{ userId: viewer.id, role: "admin" },
				member,
			)
		).status,
	).toBe(403);

	expect(
		(await call("/admin/ban-user", { userId: viewer.id }, admin)).status,
	).toBe(200);
	expect((await kb(member)).status).toBe(401);
	expect((await signIn("viewer@example.test")).length).toBe(0);
});

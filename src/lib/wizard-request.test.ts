import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";

afterEach(() => {
	vi.unstubAllEnvs();
});

async function setup(initial?: string) {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-wizard-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	const file = join(dir, "wizard.json");
	if (initial !== undefined) writeFileSync(file, initial);
	const { sqlite } = await import("#/db");
	const wizard = await import("./setup-wizard.server");
	const { handleWizard } = await import("./wizard-request.server");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const call = async (session: string, body?: unknown) => {
		const response = await handleWizard(
			new Request(`${testOrigin}/api/setup?wizard`, {
				method: body === undefined ? "GET" : "POST",
				headers: sessionHeaders(session, testOrigin),
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	};
	const stored = () => JSON.parse(readFileSync(file, "utf8"));
	return { file, wizard, call, stored };
}

it("keeps the original { enabled } contract and file shape", async () => {
	const { wizard, call, stored, file } = await setup();
	wizard.initializeWizard(true);
	expect(stored()).toEqual({ enabled: true });
	expect(statSync(file).mode & 0o777).toBe(0o600);
	expect(await call("admin")).toEqual({
		status: 200,
		body: { enabled: true, goals: [], outcome: null, updatedAt: null },
	});
	expect((await call("admin", { enabled: false })).body).toMatchObject({
		enabled: false,
	});
	expect(stored()).toEqual({ enabled: false });
	expect(wizard.wizardEnabled()).toBe(false);
});

it("lets only signed-in admins read or change setup state", async () => {
	const { call, stored, wizard } = await setup();
	wizard.initializeWizard(true);
	for (const session of ["nobody", "member", "banned"]) {
		const read = await call(session);
		const write = await call(session, { goals: ["media"], enabled: false });
		expect([401, 403]).toContain(read.status);
		expect([401, 403]).toContain(write.status);
		expect(read.body).not.toHaveProperty("goals");
	}
	expect(stored()).toEqual({ enabled: true });
});

it("rejects invalid updates without touching saved state", async () => {
	const { call, stored, wizard } = await setup();
	wizard.initializeWizard(true);
	await call("admin", { goals: ["media"] });
	const snapshot = JSON.stringify(stored());
	for (const body of [
		{},
		{ enabled: "true" },
		{ goals: ["media", "media"] },
		{ goals: ["media", "crypto"] },
		{ goals: "media" },
		{ goals: ["infrastructure", "media", "smart", "ai", "ai"] },
		{ outcome: "done" },
		{ enabled: false, extra: true },
		{ userId: "u-second", goals: ["ai"] },
		[],
		null,
	])
		expect((await call("admin", body)).status).toBe(400);
	expect(JSON.stringify(stored())).toBe(snapshot);
});

it("saves goals and outcomes per admin, keeps them across toggles and never leaks them", async () => {
	const { call, stored, wizard } = await setup();
	wizard.initializeWizard(true);
	const saved = await call("admin", { goals: ["infrastructure", "ai"] });
	expect(saved.body).toMatchObject({
		enabled: true,
		goals: ["infrastructure", "ai"],
		outcome: null,
	});
	expect(typeof saved.body.updatedAt).toBe("string");

	expect((await call("second")).body).toMatchObject({
		goals: [],
		outcome: null,
	});
	await call("second", { goals: ["media"] });
	expect((await call("admin")).body.goals).toEqual(["infrastructure", "ai"]);
	expect((await call("second")).body.goals).toEqual(["media"]);
	expect(JSON.stringify((await call("second")).body)).not.toContain("u-admin");

	expect(
		(await call("admin", { enabled: false, outcome: "skipped" })).body,
	).toMatchObject({
		enabled: false,
		goals: ["infrastructure", "ai"],
		outcome: "skipped",
	});
	expect((await call("second")).body).toMatchObject({
		enabled: false,
		goals: ["media"],
		outcome: null,
	});

	expect((await call("admin", { enabled: true })).body).toMatchObject({
		enabled: true,
		goals: ["infrastructure", "ai"],
		outcome: null,
	});
	expect(
		(await call("admin", { enabled: false, outcome: "completed" })).body,
	).toMatchObject({ outcome: "completed", goals: ["infrastructure", "ai"] });
	expect((await call("admin", { goals: [] })).body).toMatchObject({
		goals: [],
		outcome: "completed",
	});

	expect(stored().users["u-member"]).toBeUndefined();
	expect(wizard.wizardEnabled()).toBe(false);
});

it("serializes concurrent writes without losing either admin's update", async () => {
	const { call } = await setup('{"enabled":true}');
	await Promise.all([
		call("admin", { goals: ["smart"] }),
		call("second", { goals: ["ai"] }),
		call("admin", { outcome: "skipped" }),
		call("second", { enabled: false }),
	]);
	expect((await call("admin")).body).toMatchObject({
		enabled: false,
		goals: ["smart"],
		outcome: "skipped",
	});
	expect((await call("second")).body).toMatchObject({ goals: ["ai"] });
});

it("fails closed on malformed files and drops unknown stored goals", async () => {
	const bad = await setup('{"enabled":"true"}');
	expect((await bad.call("admin")).body).toMatchObject({
		enabled: false,
		goals: [],
	});
	const junk = await setup("not json");
	expect(junk.wizard.wizardEnabled()).toBe(false);
	const legacy = await setup(
		JSON.stringify({
			enabled: true,
			users: {
				"u-admin": { goals: ["media", "evil", "media"], outcome: "nope" },
				"u-second": "broken",
			},
		}),
	);
	expect((await legacy.call("admin")).body).toMatchObject({
		enabled: true,
		goals: ["media"],
		outcome: null,
	});
	expect((await legacy.call("second")).body).toMatchObject({ goals: [] });
});

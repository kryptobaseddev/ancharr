import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { PushTransport } from "#/lib/push.server";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";
import {
	createProviderRequest,
	type ProviderError,
	type ProviderReader,
} from "./adapters/provider-fetch.server";
import type { ReadingItem } from "./adapters/providers";

const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString(
	"base64url",
);
const auth = Buffer.alloc(16, 9).toString("base64url");
const privateKey = Buffer.alloc(32, 5).toString("base64url");
const adminEndpoint = "https://fcm.googleapis.com/fcm/send/synthetic-admin";
const memberEndpoint = "https://fcm.googleapis.com/fcm/send/synthetic-member";
const bannedEndpoint = "https://web.push.apple.com/synthetic-banned";
const optedOutEndpoint =
	"https://updates.push.services.mozilla.com/wpush/v2/synthetic-opted-out";
const fact = {
	slug: "synthetic-push-event",
	title: "Synthetic push event",
	category: "caveat",
	summary: "Synthetic action event",
	content: "Only synthetic data is used.",
};

afterEach(() => {
	vi.unstubAllEnvs();
	vi.doUnmock("web-push");
	vi.doUnmock("#/lib/better-auth.server");
});

async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-push-events-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("VAPID_PUBLIC_KEY", p256dh);
	vi.stubEnv("VAPID_PRIVATE_KEY", privateKey);
	vi.stubEnv("VAPID_SUBJECT", "https://ancharr.example.test");
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({ domain: "example.test", hosts: [], services: [] }),
	);
	const transport = vi
		.fn<PushTransport>()
		.mockResolvedValue({ statusCode: 201 });
	vi.doMock("web-push", () => ({
		sendNotification: transport,
		generateVAPIDKeys: () => ({ publicKey: p256dh, privateKey }),
	}));

	const { db, sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	sqlite.exec(
		'CREATE TABLE "user" (id TEXT PRIMARY KEY, role TEXT, banned INTEGER)',
	);
	for (const user of [
		{ id: "u-admin", role: "admin", banned: 0 },
		{ id: "u-member", role: "user", banned: 0 },
		{ id: "u-banned", role: "admin", banned: 1 },
	]) {
		sqlite
			.prepare('INSERT INTO "user" (id, role, banned) VALUES (?, ?, ?)')
			.run(user.id, user.role, user.banned);
	}
	const { providers, pushSubscriptions, jobs } = await import("#/db/schema");
	for (const [userId, endpoint] of [
		["u-admin", adminEndpoint],
		["u-member", memberEndpoint],
		["u-banned", bannedEndpoint],
	] as const) {
		db.insert(pushSubscriptions)
			.values({
				userId,
				endpoint,
				p256dh,
				auth,
				eventsJson: JSON.stringify([
					"service-status",
					"media-activity",
					"action-status",
				]),
				createdAt: new Date(),
				updatedAt: new Date(),
			})
			.run();
	}
	db.insert(pushSubscriptions)
		.values({
			userId: "u-admin",
			endpoint: optedOutEndpoint,
			p256dh,
			auth,
			eventsJson: "[]",
			createdAt: new Date(),
			updatedAt: new Date(),
		})
		.run();

	const { handleProvidersRequest } = await import("./adapters/registry.server");
	const { handleActionRequest } = await import("./actions/http.server");

	function poll(items: ReadingItem[], readInfra?: ProviderReader) {
		return handleProvidersRequest(
			new Request(`${testOrigin}/api/providers`, {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify({ action: "poll", id: "provider-1" }),
			}),
			{
				readInfra:
					readInfra ??
					(async () => items.map((item) => ({ ...item, detail: "changed" }))),
				pushTransport: transport,
			},
		);
	}

	function action(body: unknown) {
		return handleActionRequest(
			new Request(`${testOrigin}/api/actions`, {
				method: "POST",
				headers: sessionHeaders("admin"),
				body: JSON.stringify(body),
			}),
		);
	}

	return {
		db,
		sqlite,
		transport,
		providers,
		jobs,
		poll,
		action,
	};
}

function service(status: string, progress?: number): ReadingItem[] {
	return [
		{
			id: "synthetic-service",
			name: "Private service name",
			kind: "service",
			status,
		},
		{
			id: "synthetic-transfer",
			name: "Private download name",
			kind: "transfer",
			status: "Downloading",
			progress,
		},
	];
}

it("sends service and media events only for changed subsequent statuses to active opted-in accounts", async () => {
	const { db, transport, providers, poll } = await setup();
	// The class the registry knows after the modules were reset.
	const { ProviderError: Failure } = await import(
		"./adapters/provider-fetch.server"
	);
	db.insert(providers)
		.values({
			id: "provider-1",
			kind: "docker",
			driver: "docker",
			name: "Synthetic provider",
			baseUrl: "http://192.168.1.20:8080",
			enabled: true,
			configJson: "{}",
			createdAt: new Date(),
			updatedAt: new Date(),
		})
		.run();

	expect((await poll(service("Running", 10))).status).toBe(200);
	expect(transport).not.toHaveBeenCalled();
	expect((await poll(service("Running", 20))).status).toBe(200);
	expect(transport).not.toHaveBeenCalled();

	const pendingPushes: ((result: { statusCode: number }) => void)[] = [];
	transport.mockImplementation(
		() =>
			new Promise((resolve) => {
				pendingPushes.push(resolve);
			}),
	);
	const changed = await poll(service("Stopped", 30));
	expect(changed.status).toBe(200);
	await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
	expect(transport.mock.calls.map((call) => call[0].endpoint).sort()).toEqual([
		adminEndpoint,
		memberEndpoint,
	]);
	for (const call of transport.mock.calls) {
		expect(call[1]).not.toContain("Private service name");
		expect(call[1]).not.toContain("Stopped");
		expect(JSON.parse(call[1])).toMatchObject({
			title: "Ancharr",
			tag: "ancharr-service-status",
			data: { url: "/" },
		});
	}
	for (const resolve of pendingPushes) resolve({ statusCode: 201 });

	transport.mockResolvedValue({ statusCode: 201 });
	const mediaItems = service("Stopped", 40);
	mediaItems[1].status = "Complete";
	expect((await poll(mediaItems)).status).toBe(200);
	await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(4));
	expect(
		transport.mock.calls.slice(2).map((call) => JSON.parse(call[1]).tag),
	).toEqual(["ancharr-media-activity", "ancharr-media-activity"]);

	expect((await poll(mediaItems)).status).toBe(200);
	expect(transport).toHaveBeenCalledTimes(4);
	transport.mockRejectedValue(new Error("synthetic push outage"));
	// Change only the service status so this step sends service-status alone.
	const recovered = service("Running", 50);
	recovered[1].status = "Complete";
	expect((await poll(recovered)).status).toBe(200);
	await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(6));

	transport.mockResolvedValue({ statusCode: 201 });
	expect(
		(
			await poll([], async () => {
				throw new Failure(502, "synthetic provider offline");
			})
		).status,
	).toBe(200);
	await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(8));
	const tags = (from: number) =>
		transport.mock.calls
			.slice(from, from + 2)
			.map((call) => JSON.parse(call[1]).tag);
	expect(tags(6)[0]).toMatch(/^[\w-]{32}$/);
	expect(JSON.parse(transport.mock.calls[6][1]).body).toBe(
		"A connection stopped working, so what is behind it may be down. Open Ancharr for details.",
	);

	// Tried again and still failing: the same outage, told once.
	await poll([], async () => {
		throw new Failure(502, "synthetic provider offline");
	});
	expect(transport).toHaveBeenCalledTimes(8);

	// An answer that is an error says nothing about the device behind it.
	const { readState } = await import("#/lib/curator/store.server");
	expect(readState("told", {})).toEqual({});

	expect((await poll(service("Running", 50))).status).toBe(200);
	await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(10));
	// News about the same connection takes the place of the older one.
	expect(tags(8).sort()).toEqual(tags(6).sort());
	expect(JSON.parse(transport.mock.calls[8][1]).body).toBe(
		"A connection works again.",
	);
	await poll([], async () => {
		throw new Failure(504, "Provider request timed out", true);
	});
	expect(readState("told", {})).toEqual({ "192.168.1.20": expect.any(Number) });
	await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(12));
	// Once "works again" replaced that push, it stands for no outage any more.
	expect((await poll(service("Running", 50))).status).toBe(200);
	await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(14));
	expect(readState("told", {})).toEqual({});
	await Promise.resolve();
	await Promise.resolve();
});

it("tells no answer at all from a refusal", async () => {
	const failure = (error: unknown) =>
		createProviderRequest("http://192.168.1.20:8080", async () => {
			throw error;
		})("/").catch((e: ProviderError) => e.noAnswer);
	const failed = (code: string) =>
		new TypeError("fetch failed", { cause: { code } });
	expect(await failure(failed("EHOSTUNREACH"))).toBe(true);
	expect(
		await failure(
			new TypeError("fetch failed", {
				cause: { code: "ETIMEDOUT", syscall: "read" },
			}),
		),
	).toBe(false);
	const late = (reachable: boolean, signal?: AbortSignal) =>
		createProviderRequest("http://192.168.1.20:8080", {
			fetchImpl: async () => {
				throw new DOMException("late", "TimeoutError");
			},
			reachable: async () => reachable,
		})("/", { signal }).catch((e: ProviderError) => e.noAnswer);
	expect(await late(false)).toBe(true);
	expect(await late(true)).toBe(false);
	expect(await late(false, AbortSignal.abort())).toBe(false);
	expect(await failure(failed("ECONNREFUSED"))).toBe(false);
	expect(
		await createProviderRequest(
			"http://192.168.1.20:8080",
			async () => new Response("", { status: 401 }),
		)("/").catch((e: ProviderError) => e.noAnswer),
	).toBe(false);
});

it("emits action status once after successful approval, to admins only, without push failures blocking it", async () => {
	const { db, transport, jobs, action } = await setup();
	const proposed = await action({ action: "kb_record_fact", input: fact });
	expect(proposed.status).toBe(200);
	expect(transport).not.toHaveBeenCalled();
	const [job] = db.select().from(jobs).all();
	expect(job.status).toBe("pending");

	expect(
		(await action({ approve: job.id, planHash: "0".repeat(64) })).status,
	).toBe(409);
	expect(transport).not.toHaveBeenCalled();
	transport.mockRejectedValueOnce(new Error("synthetic push outage"));
	const approved = await action({ approve: job.id, planHash: job.planHash });
	expect(approved.status).toBe(200);
	await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
	expect(transport.mock.calls[0][0].endpoint).toBe(adminEndpoint);
	expect(JSON.parse(transport.mock.calls[0][1])).toEqual({
		title: "Ancharr",
		body: "An action needs your attention.",
		tag: "ancharr-action-status",
		data: { url: "/" },
	});
	expect(db.select().from(jobs).get()?.status).toBe("succeeded");

	expect(
		(await action({ approve: job.id, planHash: job.planHash })).status,
	).toBe(200);
	expect(transport).toHaveBeenCalledOnce();
	await Promise.resolve();
	await Promise.resolve();
});

it("pushes the status of a per-user action only to the person it belongs to, and of a shared one to every admin", async () => {
	const { db, sqlite, transport, action } = await setup();
	const { pushSubscriptions } = await import("#/db/schema");
	const { invokeAction } = await import("#/lib/mcp/tools");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const secondEndpoint =
		"https://fcm.googleapis.com/fcm/send/synthetic-second-admin";
	sqlite
		.prepare('INSERT INTO "user" (id, role, banned) VALUES (?, ?, ?)')
		.run("u-second", "admin", 0);
	db.insert(pushSubscriptions)
		.values({
			userId: "u-second",
			endpoint: secondEndpoint,
			p256dh,
			auth,
			eventsJson: '["action-status"]',
			createdAt: new Date(),
			updatedAt: new Date(),
		})
		.run();
	const approve = async (name: string, input: unknown) => {
		const { job } = await runAsSignedInUser({ user: { id: "u-admin" } }, () =>
			invokeAction(name, input, "hub-ai"),
		);
		if (!job) throw new Error("No proposal");
		const done = await action({ approve: job.id, planHash: job.planHash });
		expect(done.status).toBe(200);
	};
	const told = () => transport.mock.calls.map(([{ endpoint }]) => endpoint);

	await approve("setup_guide_set", { goals: ["media"] });
	await approve("notification_preferences_set", { events: ["action-status"] });
	await vi.waitFor(() => expect(told()).toContain(optedOutEndpoint));
	expect(told()).not.toContain(secondEndpoint);

	transport.mockClear();
	await approve("routine_configure_propose", {
		id: "stale-checks",
		enabled: false,
	});
	await vi.waitFor(() =>
		expect(told().sort()).toEqual(
			[adminEndpoint, optedOutEndpoint, secondEndpoint].sort(),
		),
	);
});

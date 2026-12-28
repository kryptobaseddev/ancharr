import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { PushTransport } from "./push.server";

const origin = "http://localhost:3077";
const ownerAccount = {
	name: "Test Owner",
	email: "owner@example.test",
	password: "synthetic-owner-passphrase-42",
};
const memberAccount = {
	name: "Test Member",
	email: "member@example.test",
	password: "synthetic-member-passphrase-42",
};
const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString(
	"base64url",
);
const auth = Buffer.alloc(16, 9).toString("base64url");
const ownerEndpoint = "https://fcm.googleapis.com/fcm/send/synthetic-owner";
const secondOwnerEndpoint =
	"https://updates.push.services.mozilla.com/wpush/v2/synthetic-second";
const memberEndpoint = "https://web.push.apple.com/synthetic-member";

afterEach(() => {
	vi.unstubAllEnvs();
});

function cookieOf(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

function subscription(endpoint: string) {
	return { endpoint, expirationTime: null, keys: { p256dh, auth } };
}

async function setup() {
	vi.resetModules();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-push-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("BETTER_AUTH_URL", origin);
	vi.stubEnv("BETTER_AUTH_SECRET", "");
	vi.stubEnv("VAPID_PUBLIC_KEY", "");
	vi.stubEnv("VAPID_PRIVATE_KEY", "");
	vi.stubEnv("VAPID_SUBJECT", "https://ancharr.example.test");
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const betterAuth = await import("#/lib/better-auth.server");
	await betterAuth.authReady;
	const setupResponse = await betterAuth.handleSetup(
		new Request(`${origin}/api/setup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: origin },
			body: JSON.stringify({
				...ownerAccount,
				setupCode: readFileSync(join(dir, ".setup-code"), "utf8").trim(),
			}),
		}),
	);
	expect(setupResponse.status).toBe(201);
	await betterAuth.auth.api.createUser({
		body: { ...memberAccount, role: "user" },
	});

	async function signIn(account: { email: string; password: string }) {
		const response = await betterAuth.auth.handler(
			new Request(`${origin}/api/auth/sign-in/email`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: origin },
				body: JSON.stringify(account),
			}),
		);
		expect(response.status).toBe(200);
		return cookieOf(response);
	}
	const ownerCookie = await signIn(ownerAccount);
	const memberCookie = await signIn(memberAccount);
	const ownerSession = await betterAuth.auth.api.getSession({
		headers: new Headers({ Cookie: ownerCookie }),
	});
	if (!ownerSession) throw new Error("Synthetic owner session missing");
	const { handlePushRequest, sendPushEvent } = await import("./push.server");
	const transport = vi
		.fn<PushTransport>()
		.mockResolvedValue({ statusCode: 201 });

	function api(
		method: "GET" | "POST" | "DELETE",
		options: {
			cookie?: string;
			body?: unknown;
			rawBody?: string;
			originHeader?: string | null;
			query?: string;
		} = {},
	) {
		const headers = new Headers();
		if (options.cookie) {
			headers.set("Cookie", options.cookie);
			headers.set("X-Ancharr-Expected-Organization", "home");
		}
		if (options.body !== undefined || options.rawBody !== undefined) {
			headers.set("Content-Type", "application/json");
		}
		if (options.originHeader !== undefined) {
			if (options.originHeader !== null)
				headers.set("Origin", options.originHeader);
		} else if (method !== "GET") {
			headers.set("Origin", origin);
		}
		return handlePushRequest(
			new Request(`${origin}/api/push${options.query ?? ""}`, {
				method,
				headers,
				body:
					options.rawBody ??
					(options.body === undefined
						? undefined
						: JSON.stringify(options.body)),
			}),
			transport,
		);
	}

	return {
		dir,
		sqlite,
		ownerCookie,
		memberCookie,
		ownerId: ownerSession.user.id,
		transport,
		api,
		sendPushEvent,
	};
}

it("requires a cookie session and trusted origin, and rejects malformed or unsafe subscriptions", async () => {
	const { sqlite, ownerCookie, memberCookie, api } = await setup();
	expect((await api("GET")).status).toBe(401);
	expect(
		(await api("POST", { body: { action: "test", endpoint: ownerEndpoint } }))
			.status,
	).toBe(401);
	expect(
		(
			await api("POST", {
				cookie: memberCookie,
				originHeader: "https://evil.example.test",
				body: { action: "test", endpoint: ownerEndpoint },
			})
		).status,
	).toBe(403);
	expect(
		(
			await api("POST", {
				cookie: memberCookie,
				originHeader: null,
				body: { action: "test", endpoint: ownerEndpoint },
			})
		).status,
	).toBe(403);
	expect(
		(await api("POST", { cookie: ownerCookie, rawBody: "{" })).status,
	).toBe(400);
	expect(
		(
			await api("POST", {
				cookie: ownerCookie,
				rawBody: JSON.stringify({ padding: "x".repeat(9000) }),
			})
		).status,
	).toBe(413);
	for (const endpoint of [
		"http://fcm.googleapis.com/fcm/send/insecure",
		"https://user:pass@fcm.googleapis.com/fcm/send/credentials",
		"https://evil.example.test/notify",
		"https://fcm.googleapis.com.evil.example.test/notify",
		"https://fcm.googleapis.com:444/fcm/send/port",
	]) {
		expect(
			(
				await api("POST", {
					cookie: ownerCookie,
					body: { subscription: subscription(endpoint) },
				})
			).status,
		).toBe(400);
	}
	expect(
		(
			await api("POST", {
				cookie: ownerCookie,
				body: {
					subscription: {
						...subscription(ownerEndpoint),
						keys: { p256dh: "bad", auth: "bad" },
					},
				},
			})
		).status,
	).toBe(400);
	expect(
		sqlite.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get(),
	).toEqual({ n: 0 });
});

it("persists idempotent user-bound subscriptions, preferences and deletion without cross-account access", async () => {
	const { dir, sqlite, ownerCookie, memberCookie, api } = await setup();
	const listed = await api("GET", { cookie: ownerCookie });
	expect(listed.status).toBe(200);
	expect(await listed.text()).not.toContain("publicKey");
	expect(() => statSync(join(dir, ".web-push-vapid.json"))).toThrow();
	const initial = await api("GET", { cookie: ownerCookie, query: "?key=1" });
	expect(initial.status).toBe(200);
	expect(initial.headers.get("Cache-Control")).toBe("no-store");
	const initialText = await initial.text();
	expect(initialText).toContain("publicKey");
	expect(initialText).not.toContain("privateKey");
	expect(statSync(join(dir, ".web-push-vapid.json")).mode & 0o777).toBe(0o600);

	const created = await api("POST", {
		cookie: ownerCookie,
		body: {
			subscription: subscription(ownerEndpoint),
			events: ["service-status", "action-status"],
		},
	});
	expect(created.status).toBe(201);
	expect(
		(
			await api("POST", {
				cookie: ownerCookie,
				body: {
					subscription: subscription(ownerEndpoint),
					events: ["service-status", "action-status"],
				},
			})
		).status,
	).toBe(200);
	expect(
		(
			await api("POST", {
				cookie: memberCookie,
				body: { subscription: subscription(ownerEndpoint) },
			})
		).status,
	).toBe(409);
	expect(
		(
			await api("POST", {
				cookie: memberCookie,
				body: { subscription: subscription(memberEndpoint) },
			})
		).status,
	).toBe(201);

	const ownerList = (await (
		await api("GET", { cookie: ownerCookie })
	).json()) as { subscriptions: { endpoint: string; events: string[] }[] };
	expect(ownerList.subscriptions).toEqual([
		{ endpoint: ownerEndpoint, events: ["service-status", "action-status"] },
	]);
	const memberText = await (await api("GET", { cookie: memberCookie })).text();
	expect(memberText).toContain(memberEndpoint);
	expect(memberText).not.toContain(ownerEndpoint);
	expect(memberText).not.toContain(p256dh);
	expect(memberText).not.toContain(auth);

	expect(
		(
			await api("POST", {
				cookie: ownerCookie,
				body: {
					action: "preferences",
					endpoint: ownerEndpoint,
					events: ["action-status"],
				},
			})
		).status,
	).toBe(200);
	expect(
		(
			await api("POST", {
				cookie: ownerCookie,
				body: { action: "test", endpoint: memberEndpoint },
			})
		).status,
	).toBe(404);
	expect(
		(
			await api("DELETE", {
				cookie: ownerCookie,
				body: { endpoint: memberEndpoint },
			})
		).status,
	).toBe(200);
	expect(
		sqlite.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get(),
	).toEqual({ n: 2 });
	expect(
		(
			await api("DELETE", {
				cookie: ownerCookie,
				body: { endpoint: ownerEndpoint },
			})
		).status,
	).toBe(200);
	const remaining = (await (
		await api("GET", { cookie: ownerCookie })
	).json()) as { subscriptions: unknown[] };
	expect(remaining.subscriptions).toEqual([]);
});

it("lets an alarm wait a day, with its time and a topic that tells the push service nothing", async () => {
	const {
		ownerCookie,
		memberCookie,
		ownerId,
		sqlite,
		transport,
		api,
		sendPushEvent,
	} = await setup();
	for (const [cookie, endpoint] of [
		[ownerCookie, ownerEndpoint],
		[memberCookie, memberEndpoint],
	])
		await api("POST", {
			cookie,
			body: {
				subscription: subscription(endpoint),
				events: ["service-status"],
			},
		});
	const { id: memberId } = sqlite
		.prepare('SELECT id FROM "user" WHERE email = ?')
		.get(memberAccount.email) as { id: string };
	const { generateRequestDetails } = await import("web-push");
	const at = new Date("2026-06-01T16:11:00.000Z");
	const send = async (
		news: "device" | "connection-failed" | "connection-back",
		problem: string,
		userId = ownerId,
	) => {
		await sendPushEvent(userId, "service-status", transport, {
			news,
			problem,
			at,
		});
		const [to, payload, options] = transport.mock
			.lastCall as Parameters<PushTransport>;
		// The headers as the library really sends them. It cannot encrypt for a made-up browser key.
		const { headers } = generateRequestDetails(to, null, options);
		return {
			sent: JSON.parse(payload),
			headers: headers as Record<string, unknown>,
		};
	};
	const nas = "device-check:host:nas-192.168.1.10:silent";
	const first = await send("device", nas);
	expect(first.headers).toMatchObject({ TTL: 86_400, Urgency: "high" });
	expect(first.headers.Topic).toMatch(/^[\w-]{32}$/);
	expect(first.sent).toEqual({
		title: "Ancharr",
		body: "A device you rely on stopped answering. Open Ancharr for details.",
		tag: first.headers.Topic,
		at: at.toISOString(),
		data: { url: "/" },
	});
	expect(JSON.stringify(transport.mock.lastCall)).not.toMatch(/192\.168|nas-/);
	// The same problem replaces it. Another problem, or another browser, has its own topic.
	expect((await send("device", nas)).headers.Topic).toBe(first.headers.Topic);
	const failed = await send("connection-failed", "provider:one");
	const member = await send("device", nas, memberId);
	expect(
		new Set([first, failed, member].map(({ headers }) => headers.Topic)).size,
	).toBe(3);
	const back = await send("connection-back", "provider:one");
	expect(back.headers).toMatchObject({
		TTL: 86_400,
		Urgency: "normal",
		Topic: failed.headers.Topic,
	});
	expect(back.sent).toMatchObject({
		body: "A connection works again.",
		at: at.toISOString(),
	});
});

it("uses mock delivery for explicit tests and per-account event choices, cleaning 404/410 subscriptions", async () => {
	const {
		sqlite,
		ownerCookie,
		memberCookie,
		ownerId,
		transport,
		api,
		sendPushEvent,
	} = await setup();
	for (const [endpoint, events] of [
		[ownerEndpoint, ["service-status"]],
		[secondOwnerEndpoint, ["action-status"]],
	] as const) {
		expect(
			(
				await api("POST", {
					cookie: ownerCookie,
					body: { subscription: subscription(endpoint), events },
				})
			).status,
		).toBe(201);
	}
	expect(
		(
			await api("POST", {
				cookie: memberCookie,
				body: {
					subscription: subscription(memberEndpoint),
					events: ["service-status"],
				},
			})
		).status,
	).toBe(201);

	expect(await sendPushEvent(ownerId, "service-status", transport)).toEqual({
		sent: 1,
		removed: 0,
		failed: 0,
	});
	expect(transport).toHaveBeenCalledTimes(1);
	expect(transport.mock.calls[0][0].endpoint).toBe(ownerEndpoint);
	const payload = JSON.parse(transport.mock.calls[0][1]) as {
		title: string;
		body: string;
		data: { url: string };
	};
	expect(payload).toEqual({
		title: "Ancharr",
		body: "A service status changed.",
		tag: "ancharr-service-status",
		data: { url: "/" },
	});
	expect(transport.mock.calls[0][1]).not.toContain(ownerEndpoint);

	expect(await sendPushEvent(ownerId, "action-status", transport)).toEqual({
		sent: 1,
		removed: 0,
		failed: 0,
	});
	expect(transport.mock.calls[1][0].endpoint).toBe(secondOwnerEndpoint);
	expect(transport.mock.calls[1][2]).toMatchObject({
		TTL: 300,
		urgency: "normal",
	});

	const tested = await api("POST", {
		cookie: ownerCookie,
		body: { action: "test", endpoint: ownerEndpoint },
	});
	expect(tested.status).toBe(200);
	expect(transport.mock.calls[2][0].endpoint).toBe(ownerEndpoint);
	expect(JSON.parse(transport.mock.calls[2][1])).toEqual({
		title: "Ancharr",
		body: "Test notification",
		tag: "ancharr-test",
		data: { url: "/" },
	});

	transport.mockRejectedValueOnce({ statusCode: 410 });
	expect(
		(
			await api("POST", {
				cookie: ownerCookie,
				body: { action: "test", endpoint: ownerEndpoint },
			})
		).status,
	).toBe(410);
	expect(
		sqlite
			.prepare(
				"SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = ?",
			)
			.get(ownerEndpoint),
	).toEqual({ n: 0 });

	transport.mockResolvedValueOnce({ statusCode: 404 });
	expect(await sendPushEvent(ownerId, "action-status", transport)).toEqual({
		sent: 0,
		removed: 1,
		failed: 0,
	});
	expect(
		sqlite
			.prepare(
				"SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = ?",
			)
			.get(secondOwnerEndpoint),
	).toEqual({ n: 0 });

	transport.mockRejectedValueOnce({
		statusCode: 500,
		body: "private upstream",
	});
	const failed = await api("POST", {
		cookie: memberCookie,
		body: { action: "test", endpoint: memberEndpoint },
	});
	expect(failed.status).toBe(502);
	expect(await failed.text()).not.toContain("private upstream");
	expect(
		sqlite
			.prepare(
				"SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = ?",
			)
			.get(memberEndpoint),
	).toEqual({ n: 1 });
});

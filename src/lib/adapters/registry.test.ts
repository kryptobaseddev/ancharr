import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { sessionHeaders, stubAuth, testOrigin } from "#/lib/test-auth";
import type { ProviderReader } from "./provider-fetch.server";
import type { ReadingItem } from "./providers";

const TEST_MASTER_KEY = "0123456789abcdef".repeat(4);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function setup() {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-providers-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_MASTER_KEY", TEST_MASTER_KEY);

	const { db, sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const { auditLog, providers } = await import("#/db/schema");
	const { handleProvidersRequest } = await import("./registry.server");
	const {
		allowedMethodsForDriver,
		createProviderRequest,
		ProviderError,
		validateProviderOrigin,
	} = await import("./provider-fetch.server");

	function call(
		method: string,
		session: "admin" | "member" | "banned" | "",
		body?: unknown,
		options?: {
			origin?: string | null;
			extraHeaders?: Record<string, string>;
			readInfra?: ProviderReader;
			readMedia?: ProviderReader;
			fetchImpl?: typeof fetch;
		},
	) {
		const headers = sessionHeaders(
			session,
			options?.origin === undefined ? testOrigin : options.origin,
		);
		if (options?.extraHeaders) {
			for (const [key, value] of Object.entries(options.extraHeaders)) {
				headers.set(key, value);
			}
		}
		return handleProvidersRequest(
			new Request(`${testOrigin}/api/providers`, {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			{
				readInfra: options?.readInfra,
				readMedia: options?.readMedia,
				fetchImpl: options?.fetchImpl,
			},
		);
	}

	return {
		call,
		rows: () => db.select().from(providers).all(),
		audits: () => db.select().from(auditLog).all(),
		allowedMethodsForDriver,
		validateProviderOrigin,
		createProviderRequest,
		ProviderError,
	};
}

it("enforces member read vs admin mutations, same-origin checks, and blocks machine credentials", async () => {
	const { call } = await setup();

	expect((await call("GET", "")).status).toBe(401);
	expect((await call("GET", "banned")).status).toBe(403);
	expect(
		(
			await call("GET", "admin", undefined, {
				extraHeaders: { "x-api-key": "ak_machine_key" },
			})
		).status,
	).toBe(401);
	expect(
		(
			await call("GET", "admin", undefined, {
				extraHeaders: { Authorization: "Bearer ak_machine_key" },
			})
		).status,
	).toBe(401);

	const memberGet = await call("GET", "member");
	expect(memberGet.status).toBe(200);
	expect(await memberGet.json()).toEqual({ providers: [], canSave: false });

	const saveBody = {
		action: "save",
		driver: "technitium",
		name: "LAN DNS",
		baseUrl: "http://10.7.64.11:5380",
		token: "synthetic-dns-secret-999",
	};

	expect((await call("POST", "member", saveBody)).status).toBe(403);
	expect(
		(
			await call("POST", "admin", saveBody, {
				origin: "https://evil.example.org",
			})
		).status,
	).toBe(403);
	expect((await call("POST", "admin", saveBody, { origin: null })).status).toBe(
		403,
	);
	expect(
		(
			await call("POST", "admin", saveBody, {
				extraHeaders: { "Sec-Fetch-Site": "cross-site" },
			})
		).status,
	).toBe(403);
});

it("maps every provider method and action to anonymous, member and admin", async () => {
	const { call, rows } = await setup();
	const save = {
		action: "save",
		driver: "technitium",
		name: "LAN DNS",
		baseUrl: "http://10.7.64.11:5380",
		token: "synthetic-dns-secret-999",
	};
	// Missing ids keep admin polls offline: the handler answers 404 before any provider fetch.
	const others = [
		{ action: "poll", id: "missing" },
		{ action: "schedule", id: "missing", intervalMinutes: null },
		{ action: "delete", id: "missing" },
	];
	for (const body of [save, ...others]) {
		expect((await call("POST", "", body)).status).toBe(401);
		for (const session of ["member", "banned"] as const)
			expect((await call("POST", session, body)).status).toBe(403);
	}
	expect(rows()).toHaveLength(0);
	for (const method of ["PUT", "PATCH", "DELETE", "HEAD"])
		for (const session of ["", "member", "admin"] as const)
			expect((await call(method, session)).status).toBe(405);

	const created = await call("POST", "admin", save);
	expect(created.status).toBe(201);
	for (const body of others)
		expect((await call("POST", "admin", body)).status).toBe(404);
	const adminGet = await call("GET", "admin");
	expect(adminGet.status).toBe(200);
	expect(await adminGet.json()).toMatchObject({
		canSave: true,
		providers: [{ name: "LAN DNS" }],
	});
	const { provider } = (await created.json()) as { provider: { id: string } };
	expect(
		(await call("POST", "admin", { action: "delete", id: provider.id })).status,
	).toBe(200);
	expect(rows()).toHaveLength(0);
});

it("enforces strict private IPv4 origins, minimal per-driver method allowlists, redirect refusal and size bounds", async () => {
	const {
		allowedMethodsForDriver,
		validateProviderOrigin,
		createProviderRequest,
	} = await setup();

	expect(validateProviderOrigin("technitium", "http://10.7.64.11:5380/")).toBe(
		"http://10.7.64.11:5380",
	);
	expect(validateProviderOrigin("docker", "http://10.7.64.11:8080")).toBe(
		"http://10.7.64.11:8080",
	);
	expect(validateProviderOrigin("tailscale", "https://api.tailscale.com")).toBe(
		"https://api.tailscale.com",
	);

	for (const bad of [
		["technitium", "http://169.254.169.254"],
		["technitium", "http://127.0.0.1:3077"],
		["technitium", "http://localhost:5380"],
		["technitium", "http://dns.internal:5380"],
		["technitium", "http://8.8.8.8:5380"],
		["technitium", "http://0177.0.0.1:5380"],
		["technitium", "http://user:pass@10.7.64.11:5380"],
		["technitium", "http://10.7.64.11:5380/api"],
		["docker", "http://10.7.64.11:2375"],
		["docker", "https://10.7.64.11:2376"],
		["tailscale", "http://10.7.64.11:443"],
		["tailscale", "https://evil.example.org"],
	] as const) {
		expect(() => validateProviderOrigin(bad[0], bad[1])).toThrow();
	}

	// Minimal method allowlists keep GET-only drivers from issuing mutations.
	expect(allowedMethodsForDriver("docker")).toEqual(["GET"]);
	expect(allowedMethodsForDriver("synology")).toEqual(["GET"]);
	expect(allowedMethodsForDriver("ugreen")).toEqual(["GET"]);
	expect(allowedMethodsForDriver("caddy")).toEqual(["GET"]);
	expect(allowedMethodsForDriver("home-assistant")).toEqual(["GET", "POST"]);
	expect(allowedMethodsForDriver("pihole")).toEqual(["GET", "POST", "DELETE"]);
	const getOnlyReq = createProviderRequest("http://10.7.64.11:8080", {
		allowedMethods: allowedMethodsForDriver("docker"),
		fetchImpl: async () => Response.json([]),
	});
	await expect(
		getOnlyReq("/containers/abc/restart", { method: "POST" }),
	).rejects.toThrow(/method/i);

	const redirectFetch: typeof fetch = async () =>
		new Response(null, {
			status: 302,
			headers: { Location: "http://169.254.169.254/latest/meta-data" },
		});
	const redirectReq = createProviderRequest(
		"http://10.7.64.11:5380",
		redirectFetch,
	);
	await expect(redirectReq("/api/zones/list")).rejects.toThrow(/redirect/i);
	await expect(redirectReq("//169.254.169.254/latest")).rejects.toThrow();

	const oversizedFetch: typeof fetch = async () =>
		new Response("x".repeat(1024 * 1024 + 64), { status: 200 });
	await expect(
		createProviderRequest("http://10.7.64.11:5380", oversizedFetch)("/big"),
	).rejects.toThrow(/too large/i);

	const noContentFetch: typeof fetch = async () =>
		new Response(null, { status: 204 });
	expect(
		await createProviderRequest("http://10.7.64.11:5380", noContentFetch)(
			"/api/auth",
			{ method: "DELETE" },
		),
	).toBeNull();
});

it("persists the Home Assistant state choice and hides people and presence from members", async () => {
	const { call, rows } = await setup();
	const saved = await call("POST", "admin", {
		action: "save",
		driver: "home-assistant",
		name: "Home hub",
		baseUrl: "http://192.168.1.50:8123",
		token: "synthetic-ha-token",
		homeStates: true,
		homeRooms: true,
		homeNetwork: true,
	});
	expect(saved.status).toBe(201);
	const { provider } = (await saved.json()) as {
		provider: { id: string; homeStates?: boolean };
	};
	expect(provider.homeStates).toBe(true);
	const choices: boolean[] = [];
	const rooms: boolean[] = [];
	const network: boolean[] = [];
	const readMedia: ProviderReader = async (config) => {
		choices.push(config.homeStates === true);
		rooms.push(config.homeRooms === true);
		network.push(config.homeNetwork === true);
		return [
			{
				id: "home-assistant:person",
				name: "Private person",
				kind: "service",
				status: "Home",
			},
			{
				id: "home-assistant:entity:device_tracker.phone",
				name: "Private phone",
				kind: "service",
				status: "Home",
			},
			{
				id: "home-assistant:entity:light.lamp",
				name: "Synthetic lamp",
				kind: "service",
				status: "Light",
			},
		];
	};
	const polled = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ readMedia },
	);
	expect(polled.status).toBe(200);
	expect(JSON.stringify(await polled.json())).not.toMatch(
		/Private person|Private phone|"status":"Home"/,
	);
	expect(rows()[0].configJson).not.toMatch(/Private person|Private phone/);

	const member = await (await call("GET", "member")).text();
	expect(member).not.toMatch(/Private person|Private phone|"Home"/);
	expect(member).toContain("Synthetic lamp");

	// A check writes its result back without losing the choices.
	await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ readMedia },
	);

	const omitted = await call("POST", "admin", {
		action: "save",
		id: provider.id,
		driver: "home-assistant",
		name: "Home hub",
		baseUrl: "http://192.168.1.50:8123",
		homeStates: false,
	});
	expect(omitted.status).toBe(200);
	expect((await omitted.json()).provider.homeStates).toBe(false);
	await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ readMedia },
	);
	expect(choices).toEqual([true, true, false]);
	expect(network).toEqual([true, true, true]);

	// A choice changed while a check runs: what that check read under the old one is not saved.
	const { db } = await import("#/db");
	const { providers } = await import("#/db/schema");
	const choose = (homeStates: boolean) =>
		db
			.update(providers)
			.set({
				configJson: JSON.stringify({
					...JSON.parse(rows()[0].configJson),
					homeStates,
				}),
			})
			.run();
	choose(true);
	const late = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{
			readMedia: async () => {
				choose(false);
				return [
					{
						id: "home-assistant:entity:lock.door",
						name: "Door",
						kind: "service",
						status: "Lock",
						detail: "Unlocked",
					},
				];
			},
		},
	);
	expect(late.status).toBe(409);
	expect(rows()[0].configJson).not.toContain("Unlocked");
	// A save that does not mention rooms keeps the choice.
	expect(rooms).toEqual([true, true, true]);
});

it("encrypts credentials at rest, never exposes secrets, and handles concurrent edits/deletes during polls safely", async () => {
	const { call, rows, ProviderError } = await setup();
	const secret = "synthetic-provider-secret-xyz";

	// Refuses saving credentials when ANCHARR_MASTER_KEY is absent.
	vi.stubEnv("ANCHARR_MASTER_KEY", "");
	const noKeyRes = await call("POST", "admin", {
		action: "save",
		driver: "sonarr",
		name: "Sonarr",
		baseUrl: "http://192.168.1.25:8989",
		token: secret,
	});
	expect(noKeyRes.status).toBe(409);

	vi.stubEnv("ANCHARR_MASTER_KEY", TEST_MASTER_KEY);
	const savedRes = await call("POST", "admin", {
		action: "save",
		driver: "sonarr",
		name: "Sonarr",
		baseUrl: "http://192.168.1.25:8989",
		token: secret,
	});
	expect(savedRes.status).toBe(201);
	expect(savedRes.headers.get("Cache-Control")).toBe("no-store");
	const savedText = await savedRes.text();
	expect(savedText).not.toContain(secret);
	const { provider } = JSON.parse(savedText) as {
		provider: { id: string; reading?: unknown };
	};
	expect(provider.reading).toBeUndefined();

	const [dbRow] = rows();
	expect(dbRow.configJson).toContain("v1.");
	expect(dbRow.configJson).not.toContain(secret);

	const listText = await (await call("GET", "admin")).text();
	expect(listText).not.toContain(secret);
	expect(listText).not.toContain("v1.");
	expect(listText).not.toContain("credentialsEnc");

	// Same-origin rename preserves secret; origin change requires re-entering credentials.
	expect(
		(
			await call("POST", "admin", {
				action: "save",
				id: provider.id,
				driver: "sonarr",
				name: "Sonarr Main",
				baseUrl: "http://192.168.1.25:8989",
			})
		).status,
	).toBe(200);
	expect(
		(
			await call("POST", "admin", {
				action: "save",
				id: provider.id,
				driver: "sonarr",
				name: "Sonarr Moved",
				baseUrl: "http://192.168.1.99:8989",
			})
		).status,
	).toBe(400);

	// Explicit poll decrypts credential, redacts leaked secrets, and stamps checkedAt.
	const seen: { token?: string; href?: string } = {};
	const mockFetch: typeof fetch = async (input) => {
		seen.href = String(input);
		return Response.json({ records: [] });
	};
	const readMedia: ProviderReader = async (config, request) => {
		seen.token = config.token;
		await request("/api/v3/queue");
		return [
			{
				id: "q-1",
				name: "Episode 1",
				kind: "transfer",
				status: "downloading",
				detail: `leaked ${secret}`,
				progress: 42,
			},
		];
	};
	const pollRes = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ readMedia, fetchImpl: mockFetch },
	);
	expect(pollRes.status).toBe(200);
	const pollText = await pollRes.text();
	expect(pollText).not.toContain(secret);
	const polled = JSON.parse(pollText) as {
		reading: { ok: boolean; checkedAt: string; items: { detail?: string }[] };
	};
	expect(seen.token).toBe(secret);
	expect(seen.href).toBe("http://192.168.1.25:8989/api/v3/queue");
	expect(polled.reading.ok).toBe(true);
	expect(Date.parse(polled.reading.checkedAt)).not.toBeNaN();
	expect(polled.reading.items[0]?.detail).toContain("[redacted]");

	// Failed poll records explicit ok:false + checkedAt without leaking secrets.
	const failedPoll = await (
		await call(
			"POST",
			"admin",
			{ action: "poll", id: provider.id },
			{
				readMedia: async () => {
					throw new ProviderError(502, `Upstream rejected ${secret}`);
				},
			},
		)
	).json();
	expect(failedPoll.reading.ok).toBe(false);
	expect(Date.parse(failedPoll.reading.checkedAt)).not.toBeNaN();
	expect(failedPoll.reading.detail).not.toContain(secret);

	// Concurrent duplicate poll returns 409, and deleting during an in-flight poll fails cleanly with 404.
	let releasePoll: (() => void) | undefined;
	const slowReader: ProviderReader = () =>
		new Promise((resolve) => {
			releasePoll = () => resolve([]);
		});
	const firstPoll = call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ readMedia: slowReader },
	);
	await Promise.resolve();
	const duplicatePoll = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ readMedia: slowReader },
	);
	expect(duplicatePoll.status).toBe(409);

	expect(
		(await call("POST", "admin", { action: "delete", id: provider.id })).status,
	).toBe(200);
	releasePoll?.();
	expect((await firstPoll).status).toBe(404);
	expect(rows()).toHaveLength(0);
});

it("keeps the last successful check through failures and shows the sign-in origin to admins only", async () => {
	const { call, rows } = await setup();
	const { authOrigin } = await import("#/lib/better-auth.server");
	const saved = await call("POST", "admin", {
		action: "save",
		driver: "technitium",
		name: "LAN DNS",
		baseUrl: "http://10.7.64.11:5380",
		token: "synthetic-dns-secret-123",
	});
	const { provider } = (await saved.json()) as { provider: { id: string } };
	const poll = (readInfra: ProviderReader) =>
		call("POST", "admin", { action: "poll", id: provider.id }, { readInfra });
	const list = async (session: "admin" | "member") =>
		(await (await call("GET", session)).json()) as {
			providers: {
				lastOkAt?: string;
				reading?: { ok: boolean; checkedAt: string };
			}[];
			signInOrigin?: string;
		};

	expect((await list("admin")).providers[0].lastOkAt).toBeUndefined();
	await poll(async () => {
		throw new Error("down");
	});
	expect((await list("admin")).providers[0]).not.toHaveProperty("lastOkAt");

	await poll(async () => []);
	const ok = (await list("admin")).providers[0];
	expect(ok.lastOkAt).toBe(ok.reading?.checkedAt);

	await new Promise((resolve) => setTimeout(resolve, 5));
	await poll(async () => {
		throw new Error("down again");
	});
	const failed = (await list("admin")).providers[0];
	expect(failed.reading?.ok).toBe(false);
	expect(failed.lastOkAt).toBe(ok.lastOkAt);
	expect(failed.reading?.checkedAt).not.toBe(ok.lastOkAt);

	// Readings saved before lastOkAt existed still report their success.
	const { db } = await import("#/db");
	const { providers } = await import("#/db/schema");
	const legacy = JSON.parse(rows()[0].configJson);
	delete legacy.lastOkAt;
	legacy.reading = { ...ok.reading, ok: true, detail: "ok", items: [] };
	db.update(providers)
		.set({ configJson: JSON.stringify(legacy) })
		.run();
	expect((await list("admin")).providers[0].lastOkAt).toBe(
		ok.reading?.checkedAt,
	);

	// Editing the target drops the old success: it was proven against another endpoint.
	await call("POST", "admin", {
		action: "save",
		id: provider.id,
		driver: "technitium",
		name: "LAN DNS",
		baseUrl: "http://10.7.64.12:5380",
		token: "synthetic-dns-secret-456",
	});
	expect((await list("admin")).providers[0]).not.toHaveProperty("lastOkAt");

	expect((await list("admin")).signInOrigin).toBe(authOrigin);
	const member = await list("member");
	expect(member).not.toHaveProperty("signInOrigin");
	expect(JSON.stringify(member)).not.toContain("synthetic-dns-secret");
});

it("keeps a server's devices out of the public provider, and their coming and going raises no message", async () => {
	const { call, rows } = await setup();
	const { parseStoredConfig } = await import("./registry.server");
	const push = await import("#/lib/push.server");
	const sent = vi.spyOn(push, "broadcastPushEvent");
	const saved = await call("POST", "admin", {
		action: "save",
		driver: "pihole",
		name: "LAN DNS",
		baseUrl: "http://10.7.64.12",
		token: "synthetic-dns-secret-999",
	});
	const { id } = (await saved.json()).provider;
	const phone = { mac: "00:11:22:33:44:55", addresses: [{ ip: "10.7.64.50" }] };
	const tv = {
		addresses: [{ ip: "10.7.64.51", name: "synthetic-dns-secret-999" }],
	};
	// Text that would hide or turn around what the page says.
	const odd = {
		addresses: [{ ip: "10.7.64.52", name: "a\u0000b\u202ec\u200bd" }],
		maker: "\u2066Example\nAudio\u2069",
	};
	for (const devices of [[phone], [phone, tv, odd]]) {
		const polled = await call(
			"POST",
			"admin",
			{ action: "poll", id },
			{
				readInfra: async (_config, _request, onDevices) => {
					onDevices?.(devices);
					return [];
				},
			},
		);
		expect(polled.status).toBe(200);
		expect(await polled.text()).not.toContain("10.7.64.50");
	}
	expect(await (await call("GET", "admin")).text()).not.toContain("10.7.64.50");
	const stored = parseStoredConfig(rows()[0].configJson).devices;
	expect(stored?.[0]).toEqual(phone);
	expect(stored?.[1].addresses[0].name).toBe("[redacted]");
	expect(stored?.[2]).toEqual({
		addresses: [{ ip: "10.7.64.52", name: "a b c d" }],
		maker: "Example Audio",
	});
	expect(sent).not.toHaveBeenCalled();
	// A check that fails forgets no device, and says when each was heard last.
	const { knownDevices } = await import("./registry.server");
	const heard = knownDevices();
	expect(heard.map(({ mac }) => mac)).toContain(phone.mac);
	expect(heard[0].observations[0]).toMatchObject({ source: "LAN DNS" });
	const failing = async () => {
		throw new Error("down");
	};
	await call("POST", "admin", { action: "poll", id }, { readInfra: failing });
	expect(knownDevices()).toEqual(heard);
});

it("keeps the backup dates a service reports, and an unusable one as not known", async () => {
	const { rows } = await setup();
	const { saveProvider, parseStoredConfig, pollProvider } = await import(
		"./registry.server"
	);
	const { provider } = saveProvider({
		action: "save",
		driver: "prowlarr",
		name: "Indexers",
		baseUrl: "http://192.168.1.41:9696",
		token: "k3y-z",
	});
	const time = new Date(Date.now() - 86_400_000).toISOString();
	const poll = async (backup: () => Response) => {
		const { reading } = await pollProvider(provider.id, {
			fetchImpl: async (input) =>
				String(input).endsWith("/system/backup") ? backup() : Response.json([]),
		});
		expect(reading.ok).toBe(true);
		const saved = parseStoredConfig(rows()[0].configJson).reading?.backups;
		expect(saved).toEqual(reading.backups);
		return saved;
	};
	const known = { name: "System backup", lastAttemptAt: null };
	expect(await poll(() => Response.json([{ time }]))).toEqual([
		{ ...known, lastSuccessAt: time },
	]);
	for (const refused of [
		() => new Response("", { status: 401 }),
		() => Response.json([{ time: "yesterday" }]),
		() => Response.json([{ time: "2999-01-01T00:00:00Z" }]),
	])
		expect(await poll(refused)).toEqual([{ ...known, lastSuccessAt: null }]);

	// Whatever a reader hands over is checked again before it is kept.
	const { reading } = await pollProvider(provider.id, {
		readMedia: async (_config, _request, _devices, _vitals, onBackups) => {
			onBackups?.([
				{ name: "Odd", lastSuccessAt: "soon", lastAttemptAt: time },
				{ ...known, lastSuccessAt: time },
				{ ...known, name: `k3y-z${"x".repeat(113)}`, lastSuccessAt: time },
			]);
			return [];
		},
	});
	expect(reading.backups).toEqual([
		{ name: "Odd", lastSuccessAt: null, lastAttemptAt: time },
		{ ...known, lastSuccessAt: time },
		{ ...known, name: `[redacted]${"x".repeat(110)}`, lastSuccessAt: time },
	]);
	expect(parseStoredConfig(rows()[0].configJson).reading?.backups).toHaveLength(
		3,
	);
	const none = await pollProvider(provider.id, { readMedia: async () => [] });
	expect(none.reading).not.toHaveProperty("backups");
});

it("says in a connection's status when Home Assistant would not give the rooms", async () => {
	await setup();
	const { saveProvider, pollProvider } = await import("./registry.server");
	const { provider } = saveProvider({
		action: "save",
		driver: "home-assistant",
		name: "Home",
		baseUrl: "http://192.168.1.41:8123",
		token: "synthetic-home-token",
		homeRooms: true,
	});
	const lamp: ReadingItem = {
		id: "home-assistant:entity:light.lamp",
		name: "Lamp",
		kind: "service",
		status: "Light",
	};
	const poll = async (items: ReadingItem[]) =>
		(await pollProvider(provider.id, { readMedia: async () => items })).reading
			.detail;
	expect(await poll([lamp])).toBe("1 item reported.");
	expect(
		await poll([
			lamp,
			{
				id: "home-assistant:rooms-missing",
				name: "Rooms",
				kind: "room",
				status: "Not read",
				detail: "Rooms are missing.",
			},
		]),
	).toBe("2 items reported. Rooms are missing.");
});

it("shortens a long warning or name instead of dropping it, and hides the key first", async () => {
	await setup();
	const { saveProvider, pollProvider } = await import("./registry.server");
	const token = "synthetic-radarr-key";
	const { provider } = saveProvider({
		action: "save",
		driver: "radarr",
		name: "Movies",
		baseUrl: "http://192.168.1.40:7878",
		token,
	});
	const { reading } = await pollProvider(provider.id, {
		fetchImpl: async (input) => {
			const { pathname } = new URL(String(input));
			if (pathname.endsWith("/health"))
				return Response.json([
					{
						id: 1,
						source: "IndexerStatusCheck",
						type: "warning",
						message: `${"x".repeat(230)}${token}${"y".repeat(200)}`,
					},
				]);
			if (pathname.endsWith("/queue"))
				return Response.json({ records: [{ id: 2, title: "n".repeat(300) }] });
			return Response.json(
				pathname.endsWith("/missing") ? { totalRecords: 0, records: [] } : [],
			);
		},
	});
	const [warning, queued] = reading.items;
	expect(warning).toMatchObject({
		id: "radarr:health:1",
		name: "IndexerStatusCheck",
	});
	expect(warning?.detail).toHaveLength(240);
	expect(warning?.detail).not.toContain("synthetic");
	expect(queued?.name).toHaveLength(160);
});

it("enforces read-only method allowlists and credential rules for AdGuard Home, Traefik and Beszel", async () => {
	const { call, allowedMethodsForDriver } = await setup();
	expect(allowedMethodsForDriver("adguard")).toEqual(["GET"]);
	expect(allowedMethodsForDriver("traefik")).toEqual(["GET"]);
	expect(allowedMethodsForDriver("beszel")).toEqual(["GET", "POST"]);

	// AdGuard Home requires username + password and starts with an hourly schedule.
	expect(
		(
			await call("POST", "admin", {
				action: "save",
				driver: "adguard",
				name: "AdGuard",
				baseUrl: "http://192.168.1.2:3000",
				token: "only-pass",
			})
		).status,
	).toBe(400);
	const savedAdguard = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "AdGuard",
		baseUrl: "http://192.168.1.2:3000",
		identity: "admin",
		token: "ag-secret-pass",
	});
	expect(savedAdguard.status).toBe(201);
	expect(await savedAdguard.json()).toMatchObject({
		provider: {
			driver: "adguard",
			schedule: { intervalMinutes: 60 },
		},
	});

	// Traefik allows keyless or Basic Auth (both username and password), never partial.
	expect(
		(
			await call("POST", "admin", {
				action: "save",
				driver: "traefik",
				name: "Traefik",
				baseUrl: "http://192.168.1.5:8080",
				identity: "ops",
			})
		).status,
	).toBe(400);
	expect(
		(
			await call("POST", "admin", {
				action: "save",
				driver: "traefik",
				name: "Traefik LAN",
				baseUrl: "http://192.168.1.5:8080",
			})
		).status,
	).toBe(201);
	expect(
		(
			await call("POST", "admin", {
				action: "save",
				driver: "traefik",
				name: "Traefik Auth",
				baseUrl: "https://192.168.1.6:8443",
				identity: "ops",
				token: "tr-secret-pass",
			})
		).status,
	).toBe(201);

	// Beszel requires readonly email + password.
	expect(
		(
			await call("POST", "admin", {
				action: "save",
				driver: "beszel",
				name: "Beszel",
				baseUrl: "http://192.168.1.8:8090",
			})
		).status,
	).toBe(400);
	expect(
		(
			await call("POST", "admin", {
				action: "save",
				driver: "beszel",
				name: "Beszel",
				baseUrl: "http://192.168.1.8:8090",
				identity: "readonly@home.example",
				token: "bz-secret-pass",
			})
		).status,
	).toBe(201);

	const listing = await (await call("GET", "admin")).text();
	expect(listing).not.toContain("ag-secret-pass");
	expect(listing).not.toContain("tr-secret-pass");
	expect(listing).not.toContain("bz-secret-pass");
});

it("keeps DNS names that contain the AdGuard username, but no username in errors and no password anywhere", async () => {
	const { call, ProviderError } = await setup();
	const username = "operator";
	const password = "ag-private-password";
	const saved = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "AdGuard",
		baseUrl: "http://192.168.1.2:3000",
		identity: username,
		token: password,
	});
	const { provider } = (await saved.json()) as { provider: { id: string } };
	const readInfra: ProviderReader = async () => [
		{
			id: "rewrite:operator.home.lan",
			name: "operator.home.lan",
			kind: "dns",
			status: username,
			detail: `${username} ${password}`,
			labels: { owner: username, leaked: password },
		},
	];
	const success = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ readInfra },
	);
	expect(success.status).toBe(200);
	const successful = (await success.json()) as {
		reading: { items: Record<string, unknown>[] };
	};
	expect(successful.reading.items[0]).toMatchObject({
		name: "operator.home.lan",
		status: username,
		detail: `${username} [redacted]`,
		labels: { owner: username, leaked: "[redacted]" },
	});

	const failure = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{
			readInfra: async () => {
				throw new ProviderError(502, `${username} failed with ${password}`);
			},
		},
	);
	const failed = (await failure.json()) as { reading: { detail: string } };
	expect(failed.reading.detail).toBe("[redacted] failed with [redacted]");
	expect(failed.reading.detail).not.toContain(username);
	expect(failed.reading.detail).not.toContain(password);
});

it("still removes the username from the readings of other apps", async () => {
	const { call } = await setup();
	const username = "operator@home.example";
	const saved = await call("POST", "admin", {
		action: "save",
		driver: "npm",
		name: "Proxy",
		baseUrl: "http://192.168.1.2:81",
		identity: username,
		token: "npm-private-password",
	});
	const { provider } = (await saved.json()) as { provider: { id: string } };
	const checked = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{
			readInfra: async () => [
				{ id: "route:1", name: username, kind: "route", status: "enabled" },
			],
		},
	);
	expect(checked.status).toBe(200);
	const body = await checked.text();
	expect(body).toContain("route:1");
	expect(body).not.toContain(username);
});

const DOCKER_RESTART_TOKEN = "synthetic-docker-restart-key-".padEnd(44, "w");
const DOCKER_READ_TOKEN = "synthetic-docker-read-key-".padEnd(44, "r");

const CONFLICTING_DOCKER_TOKENS: [string, string, string][] = [
	["the same", DOCKER_RESTART_TOKEN, DOCKER_RESTART_TOKEN],
	["padded in front", DOCKER_RESTART_TOKEN, `  ${DOCKER_RESTART_TOKEN}`],
	["padded behind", DOCKER_RESTART_TOKEN, `${DOCKER_RESTART_TOKEN} \t`],
	["behind a scheme", DOCKER_RESTART_TOKEN, `Bearer ${DOCKER_RESTART_TOKEN}`],
	["with base64 padding", DOCKER_RESTART_TOKEN, `${DOCKER_RESTART_TOKEN}==`],
	[
		"with padding on the configured restart token",
		`  ${DOCKER_RESTART_TOKEN}==  `,
		DOCKER_RESTART_TOKEN,
	],
	[
		"embedded inside another value",
		DOCKER_RESTART_TOKEN,
		`prefix-${DOCKER_RESTART_TOKEN}-suffix`,
	],
];

it.each(
	CONFLICTING_DOCKER_TOKENS,
)("refuses saving a Docker read token that conflicts with ANCHARR_DOCKER_RESTART_TOKEN (%s)", async (_, configuredRestart, candidateRead) => {
	const { call, rows, audits } = await setup();
	const logged = (["log", "info", "warn", "error", "debug"] as const).map(
		(level) => vi.spyOn(console, level).mockImplementation(() => undefined),
	);
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", configuredRestart);

	const refused = await call("POST", "admin", {
		action: "save",
		driver: "docker",
		name: "Docker Proxy",
		baseUrl: "http://192.168.10.20:2377",
		token: candidateRead,
	});
	expect(refused.status).toBe(409);
	const body = await refused.text();
	expect(body).toContain("must differ");
	expect(rows()).toHaveLength(0);

	const observable = JSON.stringify([
		body,
		rows(),
		audits(),
		logged.map(({ mock }) => mock.calls.map((c) => c.map(String))),
	]);
	expect(observable).not.toContain(DOCKER_RESTART_TOKEN);
	expect(observable).not.toContain(candidateRead);
});

it.each(
	CONFLICTING_DOCKER_TOKENS,
)("blocks manual Docker poll, re-save, and direct readInfra before sending Authorization on token conflict (%s)", async (_, configuredRestart, savedRead) => {
	const { call, rows, audits } = await setup();
	const logged = (["log", "info", "warn", "error", "debug"] as const).map(
		(level) => vi.spyOn(console, level).mockImplementation(() => undefined),
	);

	// Simulate a read token saved before ANCHARR_DOCKER_RESTART_TOKEN was configured/rotated.
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", undefined);
	const created = await call("POST", "admin", {
		action: "save",
		driver: "docker",
		name: "Docker Proxy",
		baseUrl: "http://192.168.10.20:2377",
		token: savedRead,
	});
	expect(created.status).toBe(201);
	const { provider } = (await created.json()) as { provider: { id: string } };

	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", configuredRestart);

	// Re-saving without replacing the conflicting token is also refused.
	const renamed = await call("POST", "admin", {
		action: "save",
		id: provider.id,
		driver: "docker",
		name: "Renamed Docker Proxy",
		baseUrl: "http://192.168.10.20:2377",
	});
	expect(renamed.status).toBe(409);
	const renamedBody = await renamed.text();
	expect(renamedBody).toContain("must differ");

	// Manual poll makes zero outbound requests and records a credential-free failure.
	const fetchImpl = vi.fn<typeof fetch>(() =>
		Promise.reject(new Error("Should never contact Docker on token conflict")),
	);
	const polled = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ fetchImpl },
	);
	expect(polled.status).toBe(200);
	const polledBody = await polled.text();
	expect(JSON.parse(polledBody)).toMatchObject({
		reading: {
			ok: false,
			trigger: "manual",
			detail: expect.stringContaining("must differ"),
			items: [],
		},
	});
	expect(fetchImpl).not.toHaveBeenCalled();

	// Direct readInfra Docker call also refuses before issuing any request.
	const { readInfra } = await import("./infra.server");
	const directRequest = vi.fn(() =>
		Promise.reject(new Error("Should never call Docker request")),
	);
	await expect(
		readInfra(
			{
				driver: "docker",
				baseUrl: "http://192.168.10.20:2377",
				token: savedRead,
			},
			directRequest,
		),
	).rejects.toMatchObject({ status: 409 });
	expect(directRequest).not.toHaveBeenCalled();

	const observable = JSON.stringify([
		renamedBody,
		polledBody,
		rows(),
		audits(),
		logged.map(({ mock }) => mock.calls.map((c) => c.map(String))),
	]);
	expect(observable).not.toContain(DOCKER_RESTART_TOKEN);
	expect(observable).not.toContain(savedRead);
});

it.each([
	"token",
	"identity",
] as const)("blocks restart-key reuse in saved plaintext provider %s before any request, while HTTPS remains usable", async (field) => {
	const { call, rows, audits } = await setup();
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", undefined);
	const created = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Plaintext AdGuard",
		baseUrl: "http://192.168.10.30:3000",
		token: field === "token" ? DOCKER_RESTART_TOKEN : "distinct-password",
		identity: field === "identity" ? DOCKER_RESTART_TOKEN : "admin",
	});
	expect(created.status).toBe(201);
	const { provider } = (await created.json()) as { provider: { id: string } };
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", DOCKER_RESTART_TOKEN);

	const refused = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Another Plaintext AdGuard",
		baseUrl: "http://192.168.10.31:3000",
		token:
			field === "token" ? `Bearer ${DOCKER_RESTART_TOKEN}==` : "other-password",
		identity:
			field === "identity" ? `Bearer ${DOCKER_RESTART_TOKEN}==` : "admin",
	});
	expect(refused.status).toBe(409);
	expect(rows()).toHaveLength(1);

	const { openSavedConnection } = await import("./registry.server");
	expect(() => openSavedConnection(provider.id)).toThrow(/must differ/);
	const renamed = await call("POST", "admin", {
		action: "save",
		id: provider.id,
		driver: "adguard",
		name: "Renamed Plaintext AdGuard",
		baseUrl: "http://192.168.10.30:3000",
	});
	expect(renamed.status).toBe(409);

	const fetchImpl = vi.fn<typeof fetch>(() =>
		Promise.reject(new Error("Should never contact a plaintext provider")),
	);
	const polled = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ fetchImpl },
	);
	expect(polled.status).toBe(200);
	expect(JSON.stringify(await polled.json())).toContain("must differ");
	expect(fetchImpl).not.toHaveBeenCalled();

	const https = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "TLS AdGuard",
		baseUrl: "https://192.168.10.32:3000",
		token: DOCKER_RESTART_TOKEN,
		identity: field === "identity" ? DOCKER_RESTART_TOKEN : "admin",
	});
	expect(https.status).toBe(201);
	const observable = JSON.stringify([
		await refused.text(),
		await renamed.text(),
		rows(),
		audits(),
	]);
	expect(observable).not.toContain(DOCKER_RESTART_TOKEN);
});

const TAILSCALE_TAG_TOKEN = "synthetic-tailscale-tag-key-".padEnd(44, "t");

it("guards the Tailscale tag token on plaintext save, re-save, open and poll", async () => {
	const { call, rows, audits } = await setup();
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", undefined);
	const created = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Plaintext AdGuard",
		baseUrl: "http://192.168.10.30:3000",
		token: TAILSCALE_TAG_TOKEN,
		identity: "admin",
	});
	expect(created.status).toBe(201);
	const { provider } = (await created.json()) as { provider: { id: string } };
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", TAILSCALE_TAG_TOKEN);

	const refused = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Another Plaintext AdGuard",
		baseUrl: "http://192.168.10.31:3000",
		token: `Bearer ${TAILSCALE_TAG_TOKEN}==`,
		identity: "admin",
	});
	expect(refused.status).toBe(409);
	expect(rows()).toHaveLength(1);
	const { openSavedConnection } = await import("./registry.server");
	expect(() => openSavedConnection(provider.id)).toThrow(/must differ/);
	const renamed = await call("POST", "admin", {
		action: "save",
		id: provider.id,
		driver: "adguard",
		name: "Renamed Plaintext AdGuard",
		baseUrl: "http://192.168.10.30:3000",
	});
	expect(renamed.status).toBe(409);

	const fetchImpl = vi.fn<typeof fetch>(() =>
		Promise.reject(new Error("Should never contact a plaintext provider")),
	);
	const polled = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ fetchImpl },
	);
	expect(polled.status).toBe(200);
	expect(JSON.stringify(await polled.json())).toContain("must differ");
	expect(fetchImpl).not.toHaveBeenCalled();

	const observable = JSON.stringify([
		await refused.text(),
		await renamed.text(),
		rows(),
		audits(),
	]);
	expect(observable).not.toContain(TAILSCALE_TAG_TOKEN);
});

it.each([
	"token",
	"identity",
] as const)("guards the Tailscale tag token across HTTPS non-Docker and Tailscale providers on both-direction save, re-save, open and poll (%s)", async (field) => {
	const { call, rows, audits } = await setup();
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", undefined);
	const createdHttps = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "HTTPS AdGuard",
		baseUrl: "https://192.168.10.32:3000",
		token: field === "token" ? TAILSCALE_TAG_TOKEN : "distinct-password",
		identity: field === "identity" ? TAILSCALE_TAG_TOKEN : "admin",
	});
	expect(createdHttps.status).toBe(201);
	const { provider: httpsProvider } = (await createdHttps.json()) as {
		provider: { id: string };
	};
	let tailscaleProviderId: string | null = null;
	if (field === "token") {
		const createdTs = await call("POST", "admin", {
			action: "save",
			driver: "tailscale",
			name: "Saved Tailnet",
			baseUrl: "https://api.tailscale.com",
			token: TAILSCALE_TAG_TOKEN,
		});
		expect(createdTs.status).toBe(201);
		tailscaleProviderId = (
			(await createdTs.json()) as { provider: { id: string } }
		).provider.id;
	}
	const initialCount = rows().length;

	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", TAILSCALE_TAG_TOKEN);
	const {
		openSavedConnection,
		savedCredentialCarries,
		savedDockerRestartCredentialConflict,
		savedTailscaleTagCredentialConflict,
	} = await import("./registry.server");
	// Tailscale scan covers HTTPS non-Docker & Tailscale; Docker/Caddy helpers stay Docker/plaintext-scoped.
	expect(savedTailscaleTagCredentialConflict(TAILSCALE_TAG_TOKEN)).toContain(
		"must differ",
	);
	expect(savedCredentialCarries(TAILSCALE_TAG_TOKEN)).toBe(false);
	expect(savedDockerRestartCredentialConflict(TAILSCALE_TAG_TOKEN)).toBeNull();

	// Direction 1: saved first, then ANCHARR_TAILSCALE_TAG_TOKEN set -> re-save, open, and poll refuse.
	expect(() => openSavedConnection(httpsProvider.id)).toThrow(/must differ/);
	const renamedHttps = await call("POST", "admin", {
		action: "save",
		id: httpsProvider.id,
		driver: "adguard",
		name: "Renamed HTTPS AdGuard",
		baseUrl: "https://192.168.10.32:3000",
	});
	expect(renamedHttps.status).toBe(409);
	const resavedHttps = await call("POST", "admin", {
		action: "save",
		id: httpsProvider.id,
		driver: "adguard",
		name: "Re-keyed HTTPS AdGuard",
		baseUrl: "https://192.168.10.32:3000",
		token:
			field === "token"
				? `Bearer ${TAILSCALE_TAG_TOKEN}==`
				: "other-distinct-password",
		identity:
			field === "identity" ? `Bearer ${TAILSCALE_TAG_TOKEN}==` : "admin",
	});
	expect(resavedHttps.status).toBe(409);
	const fetchImpl = vi.fn<typeof fetch>(() =>
		Promise.reject(
			new Error("Should never contact a provider carrying the Tailscale key"),
		),
	);
	const polledHttps = await call(
		"POST",
		"admin",
		{ action: "poll", id: httpsProvider.id },
		{ fetchImpl },
	);
	expect(polledHttps.status).toBe(200);
	expect(JSON.parse(await polledHttps.text())).toMatchObject({
		reading: {
			ok: false,
			detail: expect.stringContaining("must differ"),
			items: [],
		},
	});
	expect(fetchImpl).not.toHaveBeenCalled();

	let renamedTsBody = "";
	if (tailscaleProviderId) {
		expect(() => openSavedConnection(tailscaleProviderId)).toThrow(
			/must differ/,
		);
		const renamedTs = await call("POST", "admin", {
			action: "save",
			id: tailscaleProviderId,
			driver: "tailscale",
			name: "Renamed Tailnet",
			baseUrl: "https://api.tailscale.com",
		});
		expect(renamedTs.status).toBe(409);
		renamedTsBody = await renamedTs.text();
		const polledTs = await call(
			"POST",
			"admin",
			{ action: "poll", id: tailscaleProviderId },
			{ fetchImpl },
		);
		expect(polledTs.status).toBe(200);
		expect(JSON.parse(await polledTs.text())).toMatchObject({
			reading: {
				ok: false,
				detail: expect.stringContaining("must differ"),
				items: [],
			},
		});
		expect(fetchImpl).not.toHaveBeenCalled();
	}

	// Direction 2: ANCHARR_TAILSCALE_TAG_TOKEN already set -> saving new HTTPS non-Docker or Tailscale refuses.
	const refusedNewHttps = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "New HTTPS AdGuard",
		baseUrl: "https://192.168.10.33:3000",
		token:
			field === "token" ? `Bearer ${TAILSCALE_TAG_TOKEN}==` : "distinct-pass",
		identity:
			field === "identity" ? `Bearer ${TAILSCALE_TAG_TOKEN}==` : "admin",
	});
	expect(refusedNewHttps.status).toBe(409);
	const refusedNewTs = await call("POST", "admin", {
		action: "save",
		driver: "tailscale",
		name: "Another Tailnet",
		baseUrl: "https://api.tailscale.com",
		token: `Bearer ${TAILSCALE_TAG_TOKEN}==`,
	});
	expect(refusedNewTs.status).toBe(409);
	expect(rows()).toHaveLength(initialCount);

	// Distinct credentials on HTTPS non-Docker still save cleanly.
	const distinctHttps = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Distinct HTTPS AdGuard",
		baseUrl: "https://192.168.10.34:3000",
		token: "completely-distinct-token",
		identity: "admin",
	});
	expect(distinctHttps.status).toBe(201);

	const observable = JSON.stringify([
		await renamedHttps.text(),
		await resavedHttps.text(),
		renamedTsBody,
		await refusedNewHttps.text(),
		await refusedNewTs.text(),
		rows(),
		audits(),
	]);
	expect(observable).not.toContain(TAILSCALE_TAG_TOKEN);
});

it("redacts the Tailscale tag token from provider poll errors", async () => {
	const { call, ProviderError } = await setup();
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", TAILSCALE_TAG_TOKEN);
	const created = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Plaintext AdGuard",
		baseUrl: "http://192.168.10.30:3000",
		token: "distinct-password",
		identity: "admin",
	});
	const { provider } = (await created.json()) as { provider: { id: string } };
	const polled = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{
			readInfra: async () => {
				throw new ProviderError(500, `provider echoed ${TAILSCALE_TAG_TOKEN}`);
			},
		},
	);
	const body = await polled.text();
	expect(body).toContain("[redacted]");
	expect(body).not.toContain(TAILSCALE_TAG_TOKEN);
});

const CADDY_ROUTE_TOKEN = "synthetic-caddy-route-key-".padEnd(44, "c");

it("guards the Caddy route token on plaintext save, re-save, open and poll", async () => {
	const { call, rows, audits } = await setup();
	vi.stubEnv("ANCHARR_CADDY_ROUTE_TOKEN", undefined);
	const created = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Plaintext AdGuard",
		baseUrl: "http://192.168.10.30:3000",
		token: CADDY_ROUTE_TOKEN,
		identity: "admin",
	});
	expect(created.status).toBe(201);
	const { provider } = (await created.json()) as { provider: { id: string } };
	vi.stubEnv("ANCHARR_CADDY_ROUTE_TOKEN", CADDY_ROUTE_TOKEN);

	const refused = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Another Plaintext AdGuard",
		baseUrl: "http://192.168.10.31:3000",
		token: `Bearer ${CADDY_ROUTE_TOKEN}==`,
		identity: "admin",
	});
	expect(refused.status).toBe(409);
	expect(rows()).toHaveLength(1);
	const { openSavedConnection } = await import("./registry.server");
	expect(() => openSavedConnection(provider.id)).toThrow(/must differ/);
	const renamed = await call("POST", "admin", {
		action: "save",
		id: provider.id,
		driver: "adguard",
		name: "Renamed Plaintext AdGuard",
		baseUrl: "http://192.168.10.30:3000",
	});
	expect(renamed.status).toBe(409);

	const fetchImpl = vi.fn<typeof fetch>(() =>
		Promise.reject(new Error("Should never contact a plaintext provider")),
	);
	const polled = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ fetchImpl },
	);
	expect(polled.status).toBe(200);
	expect(JSON.stringify(await polled.json())).toContain("must differ");
	expect(fetchImpl).not.toHaveBeenCalled();

	const https = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "TLS AdGuard",
		baseUrl: "https://192.168.10.32:3000",
		token: CADDY_ROUTE_TOKEN,
		identity: "admin",
	});
	expect(https.status).toBe(201);
	const observable = JSON.stringify([
		await refused.text(),
		await renamed.text(),
		rows(),
		audits(),
	]);
	expect(observable).not.toContain(CADDY_ROUTE_TOKEN);
});

it("redacts the Caddy route token from provider poll errors", async () => {
	const { call, ProviderError } = await setup();
	vi.stubEnv("ANCHARR_CADDY_ROUTE_TOKEN", CADDY_ROUTE_TOKEN);
	const created = await call("POST", "admin", {
		action: "save",
		driver: "adguard",
		name: "Plaintext AdGuard",
		baseUrl: "http://192.168.10.30:3000",
		token: "distinct-password",
		identity: "admin",
	});
	const { provider } = (await created.json()) as { provider: { id: string } };
	const polled = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{
			readInfra: async () => {
				throw new ProviderError(500, `provider echoed ${CADDY_ROUTE_TOKEN}`);
			},
		},
	);
	const body = await polled.text();
	expect(body).toContain("[redacted]");
	expect(body).not.toContain(CADDY_ROUTE_TOKEN);
});

it("preserves normal Docker save and manual poll when read and restart tokens are distinct", async () => {
	const { call } = await setup();
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", DOCKER_RESTART_TOKEN);

	const created = await call("POST", "admin", {
		action: "save",
		driver: "docker",
		name: "Docker Proxy",
		baseUrl: "http://192.168.10.20:2377",
		token: DOCKER_READ_TOKEN,
	});
	expect(created.status).toBe(201);
	const { provider } = (await created.json()) as { provider: { id: string } };

	const seenAuth: Array<string | null> = [];
	const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
		seenAuth.push(new Headers(init?.headers).get("authorization"));
		const { pathname } = new URL(String(input));
		if (pathname === "/containers/json") {
			return Response.json([
				{
					Id: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
					Names: ["/jellyfin"],
					Image: "jellyfin/jellyfin:latest",
					State: "running",
					Status: "Up 1 hour",
				},
			]);
		}
		if (pathname === "/version") {
			return Response.json({ ApiVersion: "1.41" });
		}
		throw new Error(`Unexpected path ${pathname}`);
	});

	const polled = await call(
		"POST",
		"admin",
		{ action: "poll", id: provider.id },
		{ fetchImpl },
	);
	expect(polled.status).toBe(200);
	expect(await polled.json()).toMatchObject({
		reading: {
			ok: true,
			items: [expect.objectContaining({ name: "jellyfin", kind: "container" })],
		},
	});
	expect(fetchImpl).toHaveBeenCalled();
	expect(
		seenAuth.every((header) => header === `Bearer ${DOCKER_READ_TOKEN}`),
	).toBe(true);
});

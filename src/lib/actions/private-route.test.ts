import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type {
	RouteInspection,
	RouteSpec,
} from "#/lib/adapters/route-providers.server";
import {
	editKnowledge,
	seedAccounts,
	seedApprovedRanges,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
	testProof,
} from "#/lib/test-auth";

const DNS_TOKEN = "synthetic-technitium-token";
const NPM_SECRET = "synthetic-npm-password";
const ZONE = "lan.example.org";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Synthetic route adapter: records calls, never opens a connection. */
function fakeRoutes() {
	const state = {
		dns: "create" as RouteInspection["dns"],
		proxy: "create" as RouteInspection["proxy"],
		fingerprint: "remote-v1",
		inspected: [] as RouteSpec[],
		applied: [] as RouteSpec[],
		outcome: "succeeded" as "succeeded" | "failed" | "unverified",
		throwApply: false,
	};
	const inspectRoute = async (spec: RouteSpec): Promise<RouteInspection> => {
		state.inspected.push(spec);
		return {
			dns: state.dns,
			proxy: spec.proxy ? state.proxy : "off",
			fingerprint: state.fingerprint,
		};
	};
	const applyRoute = async (
		spec: RouteSpec,
		_before: RouteInspection,
		step: (name: string, status: string, resourceId?: string) => void,
	) => {
		state.applied.push(spec);
		step("dns.create", "succeeded", `dns:${spec.fqdn}`);
		if (state.throwApply) throw new Error(`connection lost ${DNS_TOKEN}`);
		return { status: state.outcome, guidance: "A record read back." };
	};
	return { state, inspectRoute, applyRoute };
}

type Deps = {
	fetchImpl?: typeof fetch;
	inspectRoute?: (
		spec: RouteSpec,
		fetchImpl?: typeof fetch,
	) => Promise<RouteInspection>;
	applyRoute?: ReturnType<typeof fakeRoutes>["applyRoute"];
};

async function setup(
	options: { deps?: (fake: ReturnType<typeof fakeRoutes>) => Deps } = {},
) {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-route-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	const kbDir = join(dir, "kb");
	mkdirSync(kbDir, { recursive: true });
	vi.stubEnv("ANCHARR_KB_DIR", kbDir);
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	writeFileSync(
		join(kbDir, "inventory.json"),
		JSON.stringify({
			domain: ZONE,
			network: { dns: { wildcardTarget: "192.168.1.8" } },
			hosts: [
				{
					id: "nas",
					name: "Test NAS",
					role: "Storage",
					ip: "192.168.1.20",
					url: "https://192.168.1.20:5001",
				},
			],
			services: [
				{
					id: "sonarr",
					host: "nas",
					name: "Sonarr",
					category: "Media",
					ip: "192.168.1.20",
					port: 8989,
					url: "http://192.168.1.20:8989",
				},
				{
					id: "radarr",
					host: "nas",
					name: "Radarr",
					category: "Media",
					ip: "192.168.1.20",
					port: 7878,
					url: "http://192.168.1.20:7878",
					domain: `movies.${ZONE}`,
				},
			],
		}),
	);
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { exportKnowledgeBase } = await import("#/lib/kb/engine.server");
	const { providers, jobs, jobSteps, auditLog } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const { createAncharrAiTools, invokeAction } = await import(
		"#/lib/mcp/tools"
	);
	const seal = (id: string, value: unknown) =>
		JSON.stringify({
			credentialsEnc: sealSecret(JSON.stringify(value), `provider:${id}`),
		});
	db.insert(providers)
		.values([
			{
				id: "dns-1",
				kind: "infra",
				driver: "technitium",
				name: "DNS",
				baseUrl: "http://192.168.1.10:5380",
				configJson: seal("dns-1", { token: DNS_TOKEN }),
			},
			{
				id: "npm-1",
				kind: "infra",
				driver: "npm",
				name: "Proxy",
				baseUrl: "http://192.168.1.8:81",
				configJson: seal("npm-1", {
					identity: "proxy-admin@example.org",
					token: NPM_SECRET,
				}),
			},
			{
				id: "npm-other",
				kind: "infra",
				driver: "npm",
				name: "Other proxy",
				baseUrl: "http://192.168.1.9:81",
				configJson: seal("npm-other", {
					identity: "proxy-admin@example.org",
					token: NPM_SECRET,
				}),
			},
		])
		.run();
	const fake = fakeRoutes();
	const deps = options.deps?.(fake) ?? {
		inspectRoute: fake.inspectRoute,
		applyRoute: fake.applyRoute,
	};
	const call = (body?: unknown, session = "admin") =>
		handleActionRequest(
			new Request("https://hub.example.org/api/actions", {
				method: body === undefined ? "GET" : "POST",
				headers: sessionHeaders(session),
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			deps,
		);
	const serviceRoute = {
		targetType: "service",
		targetId: "sonarr",
		label: "shows",
		dnsProviderId: "dns-1",
	};
	const preview = async (input: unknown = serviceRoute) =>
		(await call({ routePreview: input })).json();
	const propose = async (input: unknown = serviceRoute) => {
		const { preview: p } = await preview(input);
		return call({
			action: "provision_private_route",
			input: { ...p.input, revision: p.revision },
		});
	};
	return {
		...fake,
		call,
		preview,
		propose,
		serviceRoute,
		sqlite,
		invokeAction,
		createAncharrAiTools,
		rpc: (method: string, params: unknown) =>
			handleMcpRequest(
				new Request("https://hub.example.org/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${testMcpKeys.propose}`,
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
				}),
			),
		jobs: () => db.select().from(jobs).all(),
		everything: () =>
			JSON.stringify([
				db.select().from(jobs).all(),
				db.select().from(jobSteps).all(),
				db.select().from(auditLog).all(),
			]),
		db,
		service: async (id: string) =>
			(await exportKnowledgeBase()).inventory.services?.find(
				(s) => s.id === id,
			),
		facts: async () => (await exportKnowledgeBase()).facts,
	};
}

it("previews, proposes and applies a service route exactly once, then records the name", async () => {
	const t = await setup();
	const { preview } = await t.preview();
	expect(preview).toMatchObject({
		input: t.serviceRoute,
		fqdn: `shows.${ZONE}`,
		recordIp: "192.168.1.20",
		upstream: "http://192.168.1.20:8989",
		zone: ZONE,
		dns: "create",
		proxy: "off",
		canApply: true,
		revision: expect.stringMatching(/^[0-9a-f]{64}$/),
	});
	expect(t.state.inspected).toHaveLength(1);
	expect(t.state.inspected[0].dns.token).toBe(DNS_TOKEN);
	const proposed = await t.call({
		action: "provision_private_route",
		input: { ...preview.input, revision: preview.revision },
	});
	expect(proposed.status).toBe(200);
	const { job } = await proposed.json();
	expect(job.status).toBe("pending");
	expect(t.state.applied).toEqual([]);
	const approve = { approve: job.id, planHash: job.planHash };
	expect((await t.call(approve, "member")).status).toBe(403);
	const [first, second] = await Promise.all([t.call(approve), t.call(approve)]);
	for (const response of [first, second])
		expect([200, 409]).toContain(response.status);
	const replay = await (await t.call(approve)).json();
	expect(replay.job).toMatchObject({
		status: "succeeded",
		result: { fqdn: `shows.${ZONE}`, outcome: "succeeded", kbRecorded: true },
	});
	expect(replay.job.steps.map((s: { name: string }) => s.name)).toEqual([
		"preview",
		"approval",
		"apply",
		"route.dns.create",
		"apply",
		"verify",
	]);
	expect(t.state.applied).toHaveLength(1);
	expect((await t.service("sonarr"))?.domain).toBe(`shows.${ZONE}`);
	const audit = JSON.parse(t.everything())[2] as {
		action: string;
		userId: string | null;
	}[];
	for (const action of [
		"route.preview",
		"provision_private_route",
		"actions.approve",
		"kb.record_route",
	])
		expect(audit.find((r) => r.action === action)?.userId).toBe("u-admin");
	const body = t.everything() + JSON.stringify(replay);
	expect(body).not.toContain(DNS_TOKEN);
	expect(body).not.toContain(NPM_SECRET);
});

it("refuses approval when the admin session is revoked during provider checks", async () => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	const auth = await import("#/lib/auth.server");
	const revoked = vi.spyOn(auth, "isStillAdmin").mockResolvedValue(false);
	onTestFinished(() => revoked.mockRestore());
	const response = await t.call({ approve: job.id, planHash: job.planHash });
	expect(response.status).toBe(403);
	expect(t.state.applied).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it("refuses approval when the request ends during provider checks", async () => {
	let endOnRead = false;
	const t = await setup({
		deps: (fake) => ({
			inspectRoute: async (spec) => {
				const inspection = await fake.inspectRoute(spec);
				if (endOnRead) {
					const { signedInRequest } = await import(
						"#/lib/audit-context.server"
					);
					const request = signedInRequest();
					expect(request).toBeDefined();
					if (request) request.ended = true;
				}
				return inspection;
			},
			applyRoute: fake.applyRoute,
		}),
	});
	const { job } = await (await t.propose()).json();
	endOnRead = true;
	const response = await t.call({ approve: job.id, planHash: job.planHash });
	expect(response.status).toBe(403);
	expect(t.state.applied).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it("lets the assistant propose a previewed route that only the owner's approval applies", async () => {
	const t = await setup();
	const { proposePrivateRoute } = await import("./private-route.server");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const { preview } = await t.preview();
	const { job } = await runAsSignedInUser({ user: { id: "u-admin" } }, () =>
		proposePrivateRoute(
			{ ...preview.input, revision: preview.revision },
			"hub-ai",
			{ inspectRoute: t.inspectRoute, applyRoute: t.applyRoute },
		),
	);
	expect(job).toMatchObject({
		actor: "hub-ai",
		status: "pending",
		input: { shown: { name: preview.fqdn, recordIp: preview.recordIp } },
	});
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job).toMatchObject({
		status: "succeeded",
		result: { fqdn: preview.fqdn, kbRecorded: true },
	});
});

it("says on the assistant's card what the stored preview found, without contacting anything", async () => {
	const t = await setup();
	const { proposePrivateRoute } = await import("./private-route.server");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const { inForceNow } = await import("#/lib/mcp/tools");
	const file = async () => {
		const { preview } = await t.preview({
			...t.serviceRoute,
			proxy: { providerId: "npm-1", accessListId: 1, certificateId: 1 },
		});
		const { job } = await runAsSignedInUser({ user: { id: "u-admin" } }, () =>
			proposePrivateRoute(
				{ ...preview.input, revision: preview.revision },
				"hub-ai",
				{ inspectRoute: t.inspectRoute, applyRoute: t.applyRoute },
			),
		);
		const reads = t.state.inspected.length;
		const { jobs } = await (await t.call()).json();
		expect(t.state.inspected).toHaveLength(reads);
		return jobs.find(({ id }: { id: string }) => id === job.id);
	};
	// It only creates, so there is nothing to replace and nothing to warn about.
	const fresh = await file();
	expect(fresh.current).toBeNull();
	expect(fresh).not.toHaveProperty("currentUnread");
	// One half is there already: the card says which, and when that was seen.
	t.state.dns = "matching";
	const half = await file();
	expect(half).not.toHaveProperty("currentUnread");
	expect(half.current).toEqual({
		addressRecord: "192.168.1.8, as planned",
		proxyHost: "None",
		seenAt: half.createdAt,
	});
	// A plan without its preview, or with an old one, says that the hub cannot tell.
	const plan = {
		action: "provision_private_route",
		actor: "hub-ai" as const,
		input: half.input,
		createdAt: new Date(),
	};
	expect(await inForceNow(plan)).toHaveProperty("current");
	const { shown: _shown, ...bare } = half.input;
	for (const unknown of [
		{ ...plan, input: bare },
		{ ...plan, createdAt: undefined },
		{ ...plan, createdAt: new Date(Date.now() - 6 * 60_000) },
	])
		expect(await inForceNow(unknown)).toEqual({ currentUnread: true });
});

/** The same waiting plan as Ancharr filed it before a form's plan carried its preview. */
function asFiledBefore(
	t: Awaited<ReturnType<typeof setup>>,
	id: string,
): { approve: string; planHash: string } {
	const digest = (value: unknown) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const row = t.jobs().find((job) => job.id === id);
	if (!row) throw new Error("Expected a waiting plan");
	const { shown, ...input } = JSON.parse(row.inputJson);
	expect(shown).toBeDefined();
	const { action, version, actor, target, revision, expiresAt } = row;
	const inputJson = JSON.stringify(input);
	const operation = { action, version, actor, target, inputJson, revision };
	const planHash = digest({ id, operation, expiresAt });
	t.sqlite
		.prepare(
			"UPDATE jobs SET input_json = ?, idempotency_key = ?, plan_hash = ? WHERE id = ?",
		)
		.run(inputJson, digest(operation), planHash, id);
	return { approve: id, planHash };
}

it("keeps in the form's own plan what the server read for it, and shows that on the card", async () => {
	const t = await setup();
	t.state.dns = "matching";
	const input = {
		...t.serviceRoute,
		proxy: { providerId: "npm-1", accessListId: 1, certificateId: 1 },
	};
	const { preview } = await t.preview(input);
	const command = {
		action: "provision_private_route",
		input: { ...preview.input, revision: preview.revision },
	};
	const shown = {
		name: preview.fqdn,
		recordIp: preview.recordIp,
		upstream: preview.upstream,
		dns: "matching",
		proxy: "create",
	};
	// What a browser says it saw is refused, true or not.
	for (const claimed of [shown, { ...shown, dns: "create" }])
		expect(
			(
				await t.call({
					...command,
					input: { ...command.input, shown: claimed },
				})
			).status,
		).toBe(400);
	const { job } = await (await t.call(command)).json();
	expect(job).toMatchObject({ actor: "ui", input: { shown } });
	const reads = t.state.inspected.length;
	const card = async () => (await (await t.call()).json()).jobs[0];
	const listed = await card();
	expect(listed.current).toEqual({
		addressRecord: "192.168.1.8, as planned",
		proxyHost: "None",
		seenAt: job.createdAt,
	});
	expect(listed).not.toHaveProperty("currentUnread");
	expect(t.state.inspected).toHaveLength(reads);
	// One that waited since before an update has no preview: it says so, and is approved as before.
	const old = asFiledBefore(t, job.id);
	expect(await card()).toMatchObject({
		status: "pending",
		currentUnread: true,
	});
	const done = await (await t.call(old)).json();
	expect(done.job.status).toBe("succeeded");
	expect(t.state.applied).toHaveLength(1);
});

it("keeps the action out of MCP, and rejects members and extra input", async () => {
	const t = await setup();
	const listed = await (await t.rpc("tools/list", {})).text();
	expect(listed).not.toContain("provision_private_route");
	const called = await (
		await t.rpc("tools/call", {
			name: "provision_private_route",
			arguments: { ...t.serviceRoute, revision: "0".repeat(64) },
		})
	).text();
	expect(called).not.toContain("pending");
	await expect(
		t.invokeAction("provision_private_route", t.serviceRoute, "mcp"),
	).rejects.toMatchObject({ status: 404 });
	for (const session of ["member", "banned", ""])
		expect(
			(await t.call({ routePreview: t.serviceRoute }, session)).status,
		).toBe(session ? 403 : 401);
	for (const extra of [
		{ ip: "10.0.0.9" },
		{ zone: "evil.example" },
		{ url: "http://10.0.0.9" },
		{ label: "two.labels" },
		{ label: "UPPER" },
		{
			proxy: {
				providerId: "npm-1",
				accessListId: 1,
				certificateId: 1,
				advanced: "x",
			},
		},
	])
		expect(
			(await t.call({ routePreview: { ...t.serviceRoute, ...extra } })).status,
		).toBe(400);
	expect(t.state.inspected).toEqual([]);
	expect(t.jobs()).toEqual([]);
});

it("reports KB conflicts without contacting providers and refuses to propose them", async () => {
	const t = await setup();
	const { preview } = await t.preview({ ...t.serviceRoute, label: "movies" });
	expect(preview).toMatchObject({ canApply: false, dns: "conflict" });
	expect(preview.reason).toContain("radarr");
	expect(t.state.inspected).toEqual([]);
	const renamed = await t.preview({
		...t.serviceRoute,
		targetId: "radarr",
		label: "films",
	});
	expect(renamed.preview.canApply).toBe(false);
	expect((await t.propose({ ...t.serviceRoute, label: "movies" })).status).toBe(
		409,
	);
	t.state.dns = "conflict";
	expect((await t.preview()).preview.canApply).toBe(false);
	t.state.dns = "matching";
	expect((await t.preview()).preview).toMatchObject({
		canApply: false,
		reason: "This route already exists",
	});
	expect(t.jobs()).toEqual([]);
});

it("rejects a stale revision and goes stale when remote state changes before approval", async () => {
	const t = await setup();
	const { preview } = await t.preview();
	t.state.fingerprint = "remote-v2";
	expect(
		(
			await t.call({
				action: "provision_private_route",
				input: { ...preview.input, revision: preview.revision },
			})
		).status,
	).toBe(409);
	const { job } = await (await t.propose()).json();
	t.state.fingerprint = "remote-v3";
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs().at(-1)?.status).toBe("stale");
	const again = await (await t.propose()).json();
	t.sqlite.exec(
		"UPDATE providers SET config_json = json_set(config_json, '$.credentialsEnc', 'changed') WHERE id = 'dns-1'",
	);
	expect(
		(await t.call({ approve: again.job.id, planHash: again.job.planHash }))
			.status,
	).toBe(409);
	expect(t.state.applied).toEqual([]);
});

it("goes stale when saved credentials cannot open after the final inspection", async () => {
	let conflict = false;
	const t = await setup({
		deps: (fake) => ({
			inspectRoute: async (route) => {
				const inspection = await fake.inspectRoute(route);
				if (conflict) {
					conflict = false;
					vi.stubEnv("ANCHARR_CADDY_ROUTE_TOKEN", DNS_TOKEN);
				}
				return inspection;
			},
			applyRoute: fake.applyRoute,
		}),
	});
	const { job } = await (await t.propose()).json();
	conflict = true;
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs().find((row) => row.id === job.id)?.status).toBe("stale");
	expect(t.state.applied).toEqual([]);
});

it("uses the under-lock plan and connections after an A-B-A local change", async () => {
	let restore: (() => void) | undefined;
	const t = await setup({
		deps: (fake) => ({
			inspectRoute: async (route) => {
				const inspection = await fake.inspectRoute(route);
				restore?.();
				restore = undefined;
				return inspection;
			},
			applyRoute: fake.applyRoute,
		}),
	});
	const { job } = await (await t.propose()).json();
	const { providers } = await import("#/db/schema");
	const original = t.db
		.select()
		.from(providers)
		.all()
		.find((row) => row.id === "dns-1")?.configJson;
	if (!original) throw new Error("Synthetic DNS connection missing");
	const { sealSecret } = await import("#/lib/secrets.server");
	const changed = JSON.stringify({
		credentialsEnc: sealSecret(
			JSON.stringify({ token: "synthetic-other-dns-token" }),
			"provider:dns-1",
		),
	});
	t.sqlite
		.prepare("UPDATE providers SET config_json = ? WHERE id = 'dns-1'")
		.run(changed);
	restore = () => {
		t.sqlite
			.prepare("UPDATE providers SET config_json = ? WHERE id = 'dns-1'")
			.run(original);
	};

	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job).toMatchObject({
		status: "succeeded",
		result: { kbRecorded: true },
	});
	expect(t.state.applied).toHaveLength(1);
	expect(t.state.applied[0].dns.token).toBe(DNS_TOKEN);
});

it("proxies a host route only through the inventory ingress and records a host fact", async () => {
	const t = await setup();
	const hostRoute = {
		targetType: "host",
		targetId: "nas",
		label: "nas",
		dnsProviderId: "dns-1",
		proxy: { providerId: "npm-other", accessListId: 2, certificateId: 3 },
	};
	expect((await t.call({ routePreview: hostRoute })).status).toBe(409);
	const ok = {
		...hostRoute,
		proxy: { ...hostRoute.proxy, providerId: "npm-1" },
	};
	const { preview } = await t.preview(ok);
	expect(preview).toMatchObject({
		recordIp: "192.168.1.8",
		upstream: "https://192.168.1.20:5001",
		proxy: "create",
		canApply: true,
	});
	const { job } = await (await t.propose(ok)).json();
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job.status).toBe("succeeded");
	expect(t.state.applied[0].proxy).toMatchObject({
		accessListId: 2,
		certificateId: 3,
	});
	expect(await t.facts()).toContainEqual(
		expect.objectContaining({
			slug: "private-route-nas-lan-example-org",
			hostId: "nas",
			confidence: "verified",
		}),
	);
	expect(t.everything()).not.toContain(NPM_SECRET);
});

it("records an unknown outcome with manual guidance, never retries and never records the KB", async () => {
	const t = await setup();
	t.state.throwApply = true;
	const { job } = await (await t.propose()).json();
	const settled = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(settled.job).toMatchObject({
		status: "unverified",
		result: { kbRecorded: false },
	});
	expect(settled.job.result.guidance).toContain("will not retry");
	expect(settled.job.result.verifiedAt).toBeUndefined();
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.state.applied).toHaveLength(1);
	expect((await t.service("sonarr"))?.domain ?? null).toBeNull();
	expect(t.everything()).not.toContain(DNS_TOKEN);
});

/** Synthetic Technitium and NPM behind the real route driver; every call recorded, no network. */
function lab() {
	const records: unknown[] = [];
	const proxyHosts: unknown[] = [];
	const calls: { method: string; url: string; auth: string | null }[] = [];
	const fqdnRecords = (domain: string) =>
		records.filter((r) => (r as { name: string }).name === domain);
	const fetchImpl = (async (
		input: RequestInfo | URL,
		init: RequestInit = {},
	) => {
		const url = new URL(String(input));
		const method = init.method ?? "GET";
		calls.push({
			method,
			url: url.href,
			auth: new Headers(init.headers).get("authorization"),
		});
		const json = (body: unknown) =>
			new Response(JSON.stringify(body), { status: 200 });
		const key = `${method} ${url.host}${url.pathname}`;
		if (key === "GET 192.168.1.10:5380/api/zones/records/get")
			return json({
				status: "ok",
				response: {
					zone: {
						name: ZONE,
						type: "Primary",
						internal: false,
						disabled: false,
					},
					records: fqdnRecords(url.searchParams.get("domain") ?? ""),
				},
			});
		if (key === "POST 192.168.1.10:5380/api/zones/records/add") {
			const form = new URLSearchParams(String(init.body ?? ""));
			const fields = Object.fromEntries(form);
			records.push({
				name: fields.domain,
				type: "A",
				ttl: 300,
				disabled: false,
				rData: { ipAddress: fields.ipAddress },
			});
			return json({ status: "ok", response: {} });
		}
		if (key === "POST 192.168.1.8:81/api/tokens")
			return json({ token: "synthetic-npm-jwt" });
		if (key === "GET 192.168.1.8:81/api/nginx/proxy-hosts")
			return json(proxyHosts);
		if (key === "GET 192.168.1.8:81/api/nginx/redirection-hosts")
			return json([]);
		if (key === "GET 192.168.1.8:81/api/nginx/dead-hosts") return json([]);
		if (key === "GET 192.168.1.8:81/api/nginx/certificates")
			return json([
				{
					id: 3,
					nice_name: "Home wildcard",
					domain_names: [`*.${ZONE}`],
					expires_on: "2099-01-01T00:00:00.000Z",
				},
			]);
		if (key === "GET 192.168.1.8:81/api/nginx/access-lists")
			return json([{ id: 2, name: "Home only" }]);
		if (key === "GET 192.168.1.8:81/api/nginx/certificates/3")
			return json({
				id: 3,
				domain_names: [`*.${ZONE}`],
				expires_on: "2099-01-01T00:00:00.000Z",
				provider: "other",
			});
		if (key === "GET 192.168.1.8:81/api/nginx/access-lists/2")
			return json({
				id: 2,
				satisfy_any: false,
				pass_auth: false,
				items: [],
				clients: [
					{ directive: "allow", address: "192.168.1.0/24" },
					{ directive: "deny", address: "all" },
				],
			});
		if (key === "POST 192.168.1.8:81/api/nginx/proxy-hosts") {
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			const host = { id: 42, ...body, meta: { nginx_online: true } };
			proxyHosts.push(host);
			return json(host);
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
	const writes = () =>
		calls.filter((c) => c.method === "POST" && !c.url.endsWith("/api/tokens"));
	return { calls, fetchImpl, writes, records, proxyHosts };
}

it("runs preview, propose and approve end to end through the real driver with injected fetch", async () => {
	const fake = lab();
	const t = await setup({ deps: () => ({ fetchImpl: fake.fetchImpl }) });
	const { preview } = await t.preview();
	expect(preview).toMatchObject({
		dns: "create",
		proxy: "off",
		canApply: true,
	});
	expect(fake.writes()).toEqual([]);
	const { job } = await (await t.propose()).json();
	expect(fake.writes()).toEqual([]);
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job).toMatchObject({
		status: "succeeded",
		result: {
			fqdn: `shows.${ZONE}`,
			kbRecorded: true,
			verifiedAt: expect.any(String),
		},
	});
	const names = done.job.steps.map(
		(s: { name: string; status: string }) => `${s.name}:${s.status}`,
	);
	expect(names).toEqual(
		expect.arrayContaining([
			"route.recheck:running",
			"route.dns:succeeded",
			"route.verify:succeeded",
		]),
	);
	expect(fake.writes()).toHaveLength(1);
	expect(fake.records).toHaveLength(1);
	for (const c of fake.calls) {
		expect(c.url).not.toContain(DNS_TOKEN);
		if (c.url.includes("5380")) expect(c.auth).toBe(`Bearer ${DNS_TOKEN}`);
	}
	expect((await t.service("sonarr"))?.domain).toBe(`shows.${ZONE}`);
	// Replay never reaches a provider again.
	const before = fake.calls.length;
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(200);
	expect(fake.calls).toHaveLength(before);
	const all = t.everything() + JSON.stringify(done);
	expect(all).not.toContain(DNS_TOKEN);
	expect(all).not.toContain(NPM_SECRET);
	expect(all).not.toContain("synthetic-npm-jwt");
});

it("creates a proxied host route end to end and records only its own route fact", async () => {
	const fake = lab();
	const t = await setup({ deps: () => ({ fetchImpl: fake.fetchImpl }) });
	const route = {
		targetType: "host",
		targetId: "nas",
		label: "nas",
		dnsProviderId: "dns-1",
		proxy: { providerId: "npm-1", accessListId: 2, certificateId: 3 },
	};
	const { preview } = await t.preview(route);
	expect(preview).toMatchObject({
		dns: "create",
		proxy: "create",
		canApply: true,
	});
	const { job } = await (await t.propose(route)).json();
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job.status).toBe("succeeded");
	expect(fake.proxyHosts).toHaveLength(1);
	expect(
		(await t.facts()).filter(
			(f) => f.slug === "private-route-nas-lan-example-org",
		),
	).toHaveLength(1);
	expect(t.everything()).not.toContain(NPM_SECRET);
});

it("refuses disabled connections and unrelated facts on the route slug before any provider call", async () => {
	const t = await setup();
	t.sqlite.exec("UPDATE providers SET enabled = 0 WHERE id = 'dns-1'");
	expect((await t.call({ routePreview: t.serviceRoute })).status).toBe(409);
	t.sqlite.exec("UPDATE providers SET enabled = 1 WHERE id = 'dns-1'");
	await editKnowledge({
		facts: [
			{
				slug: "private-route-nas-lan-example-org",
				category: "network",
				title: "Owner note",
				summary: "Hand-written note.",
				content: "Owner wrote this.",
				tags: ["private-route"],
				source: "user",
				confidence: "verified",
				hostId: "nas",
			},
		],
	});
	const { preview } = await t.preview({
		targetType: "host",
		targetId: "nas",
		label: "nas",
		dnsProviderId: "dns-1",
	});
	expect(preview).toMatchObject({ canApply: false, dns: "conflict" });
	expect(t.state.inspected).toEqual([]);
	expect(
		(await t.facts()).find(
			(f) => f.slug === "private-route-nas-lan-example-org",
		)?.summary,
	).toBe("Hand-written note.");
});

it("does not record a route whose target moved while the provider write ran", async () => {
	const t = await setup({
		deps: (fake) => ({
			inspectRoute: fake.inspectRoute,
			applyRoute: async (spec, before, step) => {
				const result = await fake.applyRoute(spec, before, step);
				await editKnowledge({
					inventory: {
						services: [
							{
								id: "sonarr",
								host: "nas",
								name: "Sonarr",
								category: "Media",
								ip: "192.168.1.20",
								port: 9999,
								url: "http://192.168.1.20:9999",
							},
						],
					},
				});
				return result;
			},
		}),
	});
	const { job } = await (await t.propose()).json();
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job).toMatchObject({
		status: "unverified",
		result: { kbRecorded: false },
	});
	expect(done.job.result.verifiedAt).toBeUndefined();
	expect((await t.service("sonarr"))?.domain ?? null).toBeNull();
});

it("stops the adapter when a step cannot be journaled and settles unverified", async () => {
	let sqlite: { exec: (sql: string) => void } | undefined;
	let wrote = false;
	const t = await setup({
		deps: (fake) => ({
			inspectRoute: fake.inspectRoute,
			applyRoute: async (_spec, _before, step) => {
				sqlite?.exec("ALTER TABLE job_steps RENAME TO job_steps_off");
				try {
					step("recheck", "running");
					wrote = true;
				} finally {
					sqlite?.exec("ALTER TABLE job_steps_off RENAME TO job_steps");
				}
				return { status: "succeeded" as const, guidance: "" };
			},
		}),
	});
	sqlite = t.sqlite;
	const { job } = await (await t.propose()).json();
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(wrote).toBe(false);
	expect(done.job).toMatchObject({
		status: "unverified",
		result: { kbRecorded: false },
	});
});

it("leaves the plan pending when the driver cannot load, before any claim", async () => {
	vi.doMock("#/lib/adapters/route-providers.server", () => {
		throw new Error("driver unavailable");
	});
	onTestFinished(() => {
		vi.doUnmock("#/lib/adapters/route-providers.server");
	});
	const t = await setup({
		deps: (fake) => ({ inspectRoute: fake.inspectRoute }),
	});
	const { job } = await (await t.propose()).json();
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(500);
	expect(t.jobs()[0].status).toBe("pending");
	expect(t.state.applied).toEqual([]);
});

it.each([
	false,
	true,
])("awaits the AKB route guard and never repeats the provider write (moved=%s)", async (moved) => {
	const t = await setup({
		deps: (fake) => ({
			inspectRoute: fake.inspectRoute,
			applyRoute: async (spec, before, step) => {
				const applied = await fake.applyRoute(spec, before, step);
				if (moved) {
					const kb = await import("#/lib/kb/engine.server");
					const archive = await kb.exportKnowledgeBase();
					const service = archive.inventory.services?.find(
						(s) => s.id === "sonarr",
					);
					if (!service) throw new Error("Missing test service");
					service.port = 9999;
					await kb.importKnowledgeBase(
						archive,
						await testProof("import", "u-admin"),
					);
				}
				return applied;
			},
		}),
	});
	const { job } = await (await t.propose()).json();
	const approval = { approve: job.id, planHash: job.planHash };
	const done = await (await t.call(approval)).json();
	expect(done.job).toMatchObject({
		status: moved ? "unverified" : "succeeded",
		result: { kbRecorded: !moved },
	});
	await t.call(approval);
	expect(t.state.applied).toHaveLength(1);
	const { primarySnapshot } = await import("#/lib/kb/akb/runtime.server");
	const saved = primarySnapshot().services.find((s) => s.id === "sonarr");
	expect(saved?.port).toBe(moved ? 9999 : 8989);
	expect(saved?.domain).toBe(moved ? null : `shows.${ZONE}`);
});

it("sends a DNS key over a pinned connection only to what it was confirmed for", async () => {
	const seen: (typeof fetch | undefined)[] = [];
	const t = await setup({
		deps: (fake) => ({
			applyRoute: fake.applyRoute,
			inspectRoute: async (spec: RouteSpec, fetchImpl?: typeof fetch) => {
				seen.push(fetchImpl);
				return fake.inspectRoute(spec);
			},
		}),
	});
	const { saveProvider } = await import("#/lib/adapters/registry.server");
	const dns = (address: string) => ({
		action: "save" as const,
		driver: "technitium" as const,
		name: "Secure DNS",
		baseUrl: `https://${address}:53443`,
		token: DNS_TOKEN,
	});
	const pin = {
		address: "192.168.1.11",
		tlsKeySha256: "a".repeat(64),
		pinnedAt: "2026-12-24T08:00:00.000Z",
	};
	expect(() => saveProvider(dns(pin.address), "ui", pin)).toThrow(
		/not in the approved ranges/,
	);
	seedApprovedRanges(t.sqlite, ["192.168.1.0/24"]);
	const { provider } = saveProvider(dns(pin.address), "ui", pin);
	const input = { ...t.serviceRoute, dnsProviderId: provider.id };
	expect((await t.preview(input)).preview.canApply).toBe(true);
	expect(t.state.inspected[0].dns.token).toBe(DNS_TOKEN);
	// The pinned origin never goes through the ordinary fetch, which would skip the pin.
	const ordinary = vi.fn(async () => new Response("{}"));
	vi.stubGlobal("fetch", ordinary);
	onTestFinished(() => void vi.unstubAllGlobals());
	const stopped = AbortSignal.abort(new Error("stopped before connecting"));
	await expect(
		seen[0]?.(`${provider.baseUrl}/api`, { signal: stopped }),
	).rejects.toThrow("stopped before connecting");
	expect(() => seen[0]?.("https://192.168.1.12:53443/api")).toThrow(
		/Not a connection/,
	);
	expect(ordinary).not.toHaveBeenCalled();
	// A connection without a pin uses it, for its own origin only.
	expect((await t.preview()).preview.canApply).toBe(true);
	await seen[1]?.("http://192.168.1.10:5380/api");
	expect(ordinary).toHaveBeenCalledOnce();
	// Withdrawing its range stops it here too, with the reason.
	seedApprovedRanges(t.sqlite, []);
	const refused = await t.call({ routePreview: input });
	expect(refused.status).toBe(409);
	expect((await refused.json()).error).toMatch(/approved ranges/);
});

it("suggests a route only where nothing is left to choose, and changes nothing", async () => {
	const fake = lab();
	const t = await setup({ deps: () => ({ fetchImpl: fake.fetchImpl }) });
	const suggest = async (session?: string) =>
		t.call({ routeSuggestion: { label: "tv" } }, session);
	const first = await (await suggest()).json();
	// No private route exists yet, so no certificate or access list is taken for granted.
	expect(first.suggestion).toEqual({
		dns: { id: "dns-1", name: "DNS" },
		problem: expect.stringContaining("choose it in route setup"),
	});
	fake.proxyHosts.push({
		id: 1,
		domain_names: [`old.${ZONE}`],
		certificate_id: 3,
		access_list_id: 2,
	});
	expect((await (await suggest()).json()).suggestion).toEqual({
		dns: { id: "dns-1", name: "DNS" },
		https: {
			providerId: "npm-1",
			name: "Proxy",
			address: "192.168.1.8",
			certificate: { id: 3, name: "Home wildcard" },
			accessList: { id: 2, name: "Home only" },
		},
	});
	// Two routes with different lists: the owner chooses.
	fake.proxyHosts.push({
		id: 2,
		domain_names: [`open.${ZONE}`],
		certificate_id: 3,
		access_list_id: 0,
	});
	const mixed = (await (await suggest()).json()).suggestion;
	expect(mixed.https).toBeUndefined();
	expect(mixed.problem).toContain("access list");
	expect((await suggest("member")).status).toBe(403);
	expect((await t.call({ routeSuggestion: { label: "a.b" } })).status).toBe(
		400,
	);
	expect(fake.writes()).toEqual([]);
	expect(t.jobs()).toEqual([]);
});

it("offers no name without a DNS server that hosts the zone", async () => {
	const t = await setup({
		deps: () => ({
			fetchImpl: (async () =>
				new Response("down", { status: 503 })) as typeof fetch,
		}),
	});
	const { suggestion } = await (
		await t.call({ routeSuggestion: { label: "tv" } })
	).json();
	expect(suggestion).toEqual({
		problem: `No saved Technitium connection that answers hosts ${ZONE}.`,
	});
});

const CADDY_KEY = "synthetic-caddy-admin-key-0123456789";
const CADDY_ENDPOINT = "https://192.168.1.8:2443";
/** The owner's saved, read-only Caddy connection. */
const CADDY_SAVED = "http://192.168.1.8:2019";
const caddyOwnRoute = (name: string) => ({
	"@id": expect.stringMatching(/^ancharr-route-[0-9a-f]{32}$/),
	match: [{ host: [name] }],
	handle: [
		{
			handler: "subroute",
			routes: [
				{
					match: [
						{
							remote_ip: {
								ranges: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
							},
						},
					],
					handle: [
						{
							handler: "reverse_proxy",
							upstreams: [{ dial: "192.168.1.20:8989" }],
						},
					],
					terminal: true,
				},
				{
					handle: [{ handler: "static_response", status_code: 403 }],
					terminal: true,
				},
			],
		},
	],
	terminal: true,
});

/** Synthetic Caddy admin API behind a key, in front of the Technitium lab; no network. */
function caddyLab(savedOrigin = CADDY_SAVED) {
	const base = lab();
	const routes: unknown[] = [];
	const caddyCalls: { method: string; url: string; keyed: boolean }[] = [];
	const savedCalls: { method: string; url: string; auth: string | null }[] = [];
	/** A test can hold a route change open here. */
	const hold: { write?: Promise<void> } = {};
	/** What the saved, read-only connection shows: by default the very same routes. */
	const saved: { routes: unknown[] } = { routes };
	const fetchImpl = (async (
		input: RequestInfo | URL,
		init: RequestInit = {},
	) => {
		const url = new URL(String(input));
		if (url.origin === savedOrigin) {
			savedCalls.push({
				method: init.method ?? "GET",
				url: url.href,
				auth: new Headers(init.headers).get("authorization"),
			});
			return new Response(
				JSON.stringify({ srv0: { listen: [":443"], routes: saved.routes } }),
			);
		}
		if (url.origin !== CADDY_ENDPOINT) return base.fetchImpl(input, init);
		const method = init.method ?? "GET";
		const headers = new Headers(init.headers);
		const keyed = headers.get("authorization") === `Bearer ${CADDY_KEY}`;
		caddyCalls.push({ method, url: url.href, keyed });
		if (!keyed)
			return new Response(null, {
				status: 401,
				headers: { "www-authenticate": "Bearer" },
			});
		const etag = `"/config/apps a${routes.length.toString(16).padStart(15, "0")}"`;
		if (method === "GET" && url.pathname === "/config/apps")
			return new Response(
				JSON.stringify({
					http: { servers: { srv0: { listen: [":443"], routes } } },
					tls: {
						automation: {
							policies: [
								{
									subjects: [`*.${ZONE}`],
									issuers: [{ module: "internal" }],
								},
							],
						},
					},
				}),
				{ headers: { etag } },
			);
		if (
			method === "POST" &&
			/^\/config\/apps\/http\/servers\/[\w-]+\/routes$/.test(url.pathname)
		) {
			if (headers.get("if-match") !== etag)
				return new Response(null, { status: 412 });
			if (!url.pathname.includes("/srv0/"))
				return new Response(null, { status: 400 });
			await hold.write;
			routes.push(JSON.parse(String(init.body)));
			return new Response(null, { status: 200 });
		}
		return new Response(null, { status: 404 });
	}) as typeof fetch;
	/** The changes sent to the real server; the probes name one that does not exist. */
	const caddyWrites = () =>
		caddyCalls.filter((c) => c.method === "POST" && c.url.includes("/srv0/"));
	return {
		...base,
		fetchImpl,
		routes,
		caddyCalls,
		savedCalls,
		caddyWrites,
		hold,
		saved,
	};
}

async function addCaddy(t: Awaited<ReturnType<typeof setup>>) {
	const { providers } = await import("#/db/schema");
	t.db
		.insert(providers)
		.values({
			id: "caddy-1",
			kind: "infra",
			driver: "caddy",
			name: "Caddy",
			baseUrl: CADDY_SAVED,
			configJson: "{}",
		})
		.run();
	return { ...t.serviceRoute, proxy: { providerId: "caddy-1" } };
}

function caddyEnv() {
	vi.stubEnv("ANCHARR_CADDY_ROUTE_ENDPOINT", CADDY_ENDPOINT);
	vi.stubEnv("ANCHARR_CADDY_ROUTE_TOKEN", CADDY_KEY);
	vi.stubEnv("ANCHARR_CADDY_ROUTE_CONNECTION", CADDY_SAVED);
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", undefined);
}

async function caddySetup() {
	const fake = caddyLab();
	const t = await setup({ deps: () => ({ fetchImpl: fake.fetchImpl }) });
	const route = await addCaddy(t);
	return { fake, t, route, fqdn: `shows.${ZONE}` };
}

it("offers no Caddy route unless the server's own endpoint and key are set safely", async () => {
	const { fake, t, route } = await caddySetup();
	const refused = async (input: unknown = route) => {
		const response = await t.call({ routePreview: input });
		return [response.status, (await response.json()).error];
	};
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", undefined);
	expect(await refused()).toEqual([
		409,
		expect.stringContaining("ANCHARR_CADDY_ROUTE_ENDPOINT"),
	]);
	vi.stubEnv("ANCHARR_CADDY_ROUTE_TOKEN", CADDY_KEY);
	// The endpoint is written to on the owner's word alone, so that word must be there: which
	// saved connection it stands for is never guessed from an address.
	vi.stubEnv("ANCHARR_CADDY_ROUTE_ENDPOINT", CADDY_ENDPOINT);
	expect(await refused()).toEqual([
		409,
		expect.stringContaining("ANCHARR_CADDY_ROUTE_CONNECTION"),
	]);
	for (const declared of [
		"http://192.168.1.8:2020",
		"http://192.168.1.9:2019",
		"https://192.168.1.8:2019",
		"not an address",
	]) {
		vi.stubEnv("ANCHARR_CADDY_ROUTE_CONNECTION", declared);
		expect(await refused()).toEqual([
			409,
			expect.stringContaining("does not name this Caddy connection"),
		]);
	}
	vi.stubEnv("ANCHARR_CADDY_ROUTE_CONNECTION", CADDY_SAVED);
	// A second Caddy connection on the same device is not the one the owner named.
	t.db
		.insert((await import("#/db/schema")).providers)
		.values({
			id: "caddy-2",
			kind: "infra",
			driver: "caddy",
			name: "Another Caddy",
			baseUrl: "http://192.168.1.8:2020",
			configJson: "{}",
		})
		.run();
	expect(await refused({ ...route, proxy: { providerId: "caddy-2" } })).toEqual(
		[409, expect.stringContaining("does not name this Caddy connection")],
	);
	// Plain HTTP, another device, a name, the read-only connection itself.
	for (const endpoint of [
		"http://192.168.1.8:2443",
		"https://192.168.1.9:2443",
		"https://caddy.example.org:2443",
		"http://192.168.1.8:2019",
	]) {
		vi.stubEnv("ANCHARR_CADDY_ROUTE_ENDPOINT", endpoint);
		expect((await refused())[0]).toBe(409);
	}
	vi.stubEnv("ANCHARR_CADDY_ROUTE_ENDPOINT", CADDY_ENDPOINT);
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
	expect((await refused())[0]).toBe(409);
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", undefined);
	vi.stubEnv("ANCHARR_CADDY_ROUTE_TOKEN", "short-key");
	expect((await refused())[0]).toBe(409);
	vi.stubEnv("ANCHARR_CADDY_ROUTE_TOKEN", CADDY_KEY);
	vi.stubEnv("ANCHARR_DOCKER_RESTART_TOKEN", CADDY_KEY);
	expect(await refused()).toEqual([
		409,
		expect.stringContaining("must differ from ANCHARR_DOCKER_RESTART_TOKEN"),
	]);
	vi.stubEnv(
		"ANCHARR_DOCKER_RESTART_TOKEN",
		"a-distinct-docker-restart-key-0123456789",
	);
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", CADDY_KEY);
	expect(await refused()).toEqual([
		409,
		expect.stringContaining("must differ from ANCHARR_TAILSCALE_TAG_TOKEN"),
	]);
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", undefined);
	// A key that is also saved for a plain HTTP connection has already travelled unprotected.
	const { providers } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	t.db
		.insert(providers)
		.values({
			id: "reused",
			kind: "infra",
			driver: "npm",
			name: "Reuses the key",
			baseUrl: "http://192.168.1.30:81",
			configJson: JSON.stringify({
				credentialsEnc: sealSecret(
					JSON.stringify({ identity: "admin@example.org", token: CADDY_KEY }),
					"provider:reused",
				),
			}),
		})
		.run();
	expect(await refused()).toEqual([
		409,
		expect.stringContaining("ANCHARR_CADDY_ROUTE_TOKEN must differ"),
	]);
	t.sqlite.exec("DELETE FROM providers WHERE id = 'reused'");
	// NGINX Proxy Manager's IDs belong to it alone, and it still needs both.
	expect(
		(
			await refused({
				...route,
				proxy: { providerId: "caddy-1", accessListId: 2, certificateId: 3 },
			})
		)[0],
	).toBe(400);
	expect((await refused({ ...route, proxy: { providerId: "npm-1" } }))[0]).toBe(
		400,
	);
	t.sqlite.exec("UPDATE providers SET enabled = 0 WHERE id = 'caddy-1'");
	expect((await refused())[0]).toBe(409);
	t.sqlite.exec("UPDATE providers SET enabled = 1 WHERE id = 'caddy-1'");
	// None of this contacted a provider.
	expect(fake.calls).toEqual([]);
	expect(fake.caddyCalls).toEqual([]);
	expect(fake.savedCalls).toEqual([]);
	expect((await t.preview(route)).preview).toMatchObject({
		proxy: "create",
		canApply: true,
	});
	expect(t.jobs()).toEqual([]);
});

it("previews and provisions a Caddy route through the shared action, with the plan hash checked before any provider is read", async () => {
	const { fake, t, route, fqdn } = await caddySetup();
	caddyEnv();
	const { preview } = await t.preview(route);
	expect(preview).toMatchObject({
		input: route,
		fqdn,
		recordIp: "192.168.1.8",
		upstream: "http://192.168.1.20:8989",
		dns: "create",
		proxy: "create",
		canApply: true,
	});
	const { job } = await (await t.propose(route)).json();
	expect(job.status).toBe("pending");
	// A wrong plan hash and a member are refused before anything is read for them.
	const read = [
		fake.calls.length,
		fake.caddyCalls.length,
		fake.savedCalls.length,
	];
	expect(
		(await t.call({ approve: job.id, planHash: "0".repeat(64) })).status,
	).toBe(409);
	const approve = { approve: job.id, planHash: job.planHash };
	expect((await t.call(approve, "member")).status).toBe(403);
	expect([
		fake.calls.length,
		fake.caddyCalls.length,
		fake.savedCalls.length,
	]).toEqual(read);
	expect(fake.writes()).toEqual([]);
	expect(fake.routes).toEqual([]);
	expect(t.jobs().at(-1)?.status).toBe("pending");

	const done = await (await t.call(approve)).json();
	expect(done.job).toMatchObject({
		status: "succeeded",
		result: { fqdn, proxy: "create", outcome: "succeeded", kbRecorded: true },
	});
	expect(
		done.job.steps.map(
			(s: { name: string; status: string; resourceId?: string | null }) =>
				`${s.name}:${s.status}:${s.resourceId ?? ""}`,
		),
	).toEqual(
		expect.arrayContaining([
			`route.dns:succeeded:technitium:${ZONE}/${fqdn}/A/192.168.1.8`,
			`route.proxy:succeeded:caddy-route:srv0/${fqdn}`,
			"route.verify:succeeded:",
		]),
	);
	expect(fake.routes).toEqual([caddyOwnRoute(fqdn)]);
	expect((await t.service("sonarr"))?.domain).toBe(fqdn);
	// A second approval replays the receipt and writes nothing.
	expect((await (await t.call(approve)).json()).job.status).toBe("succeeded");
	expect(fake.caddyWrites()).toHaveLength(1);
	expect(fake.records).toHaveLength(1);
	// The key went out only after the endpoint had refused to read and to change without it.
	const first = fake.caddyCalls.findIndex((c) => c.keyed);
	expect(fake.caddyCalls.slice(0, first).map((c) => c.method)).toEqual([
		"GET",
		"GET",
		"POST",
		"POST",
	]);
	// The saved connection was only read, and never saw the key.
	expect(fake.savedCalls.length).toBeGreaterThan(0);
	for (const call of fake.savedCalls)
		expect([call.method, call.auth]).toEqual(["GET", null]);
	const seen =
		t.everything() + JSON.stringify([done, fake.caddyCalls, fake.savedCalls]);
	expect(seen).not.toContain(CADDY_KEY);
	expect(seen).not.toContain(DNS_TOKEN);
});

it("provisions through a named saved Caddy connection with a discovery pin", async () => {
	const namedOrigin = "https://caddy.home.example:2019";
	const fake = caddyLab(namedOrigin);
	const t = await setup({ deps: () => ({ fetchImpl: fake.fetchImpl }) });
	const pin = {
		address: "192.168.1.8",
		tlsKeySha256: "a".repeat(64),
		pinnedAt: "2026-12-24T08:00:00.000Z",
	};
	t.db
		.insert((await import("#/db/schema")).providers)
		.values({
			id: "named-caddy",
			kind: "infra",
			driver: "caddy",
			name: "Named Caddy",
			baseUrl: namedOrigin,
			configJson: JSON.stringify({ pin }),
		})
		.run();
	seedApprovedRanges(t.sqlite, ["192.168.1.0/24"]);
	caddyEnv();
	vi.stubEnv("ANCHARR_CADDY_ROUTE_CONNECTION", namedOrigin);
	const route = { ...t.serviceRoute, proxy: { providerId: "named-caddy" } };

	const previewed = await t.call({ routePreview: route });
	expect(previewed.status).toBe(200);
	const { job } = await (await t.propose(route)).json();
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job).toMatchObject({
		status: "succeeded",
		result: { fqdn: `shows.${ZONE}`, kbRecorded: true },
	});
	expect(fake.caddyWrites()).toHaveLength(1);
	expect(fake.records).toHaveLength(1);
	expect(fake.savedCalls.length).toBeGreaterThan(0);
	for (const call of fake.savedCalls) {
		expect(call.url).toBe(`${namedOrigin}/config/apps/http/servers`);
		expect(call.auth).toBeNull();
	}
});

it("refuses a Caddy route that conflicts, and one whose Caddy state changed before approval", async () => {
	const { fake, t, route, fqdn } = await caddySetup();
	caddyEnv();
	const wildcard = { match: [{ host: [`*.${ZONE}`] }], terminal: true };
	fake.routes.push(wildcard);
	const { preview } = await t.preview(route);
	expect(preview).toMatchObject({ proxy: "conflict", canApply: false });
	expect(preview.reason).toContain(`${fqdn} is already served by Caddy`);
	expect((await t.propose(route)).status).toBe(409);
	expect(t.jobs()).toEqual([]);

	fake.routes.length = 0;
	const { job } = await (await t.propose(route)).json();
	fake.routes.push(wildcard);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs().at(-1)?.status).toBe("stale");
	expect(fake.writes()).toEqual([]);
	expect(fake.routes).toEqual([wildcard]);
	expect((await t.service("sonarr"))?.domain ?? null).toBeNull();
});

it("writes to one Caddy at a time, so a second approval leaves no DNS record behind", async () => {
	const { fake, t, route } = await caddySetup();
	caddyEnv();
	const first = (await (await t.propose(route)).json()).job;
	const second = (await (await t.propose({ ...route, label: "tv" })).json())
		.job;
	let release = () => {};
	fake.hold.write = new Promise<void>((resolve) => {
		release = resolve;
	});
	const running = t.call({ approve: first.id, planHash: first.planHash });
	await vi.waitFor(() => expect(fake.caddyWrites()).toHaveLength(1), {
		timeout: 5_000,
	});
	const blocked = await t.call({
		approve: second.id,
		planHash: second.planHash,
	});
	expect(blocked.status).toBe(409);
	expect((await blocked.json()).error).toContain(
		"Another route is being written",
	);
	// Refused before its claim: still pending, and nothing of it was written.
	expect(t.jobs().find((j) => j.id === second.id)?.status).toBe("pending");
	expect(fake.caddyWrites()).toHaveLength(1);
	expect(fake.records).toHaveLength(0);
	release();
	expect((await (await running).json()).job.status).toBe("succeeded");
	expect(fake.records).toHaveLength(1);
	expect(fake.routes).toHaveLength(1);
});

it("lets Hub AI propose a Caddy route that only the owner's approval applies, and keeps it out of MCP", async () => {
	const { fake, t, route, fqdn } = await caddySetup();
	caddyEnv();
	const { proposePrivateRoute } = await import("./private-route.server");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const { preview } = await t.preview(route);
	const { job } = await runAsSignedInUser({ user: { id: "u-admin" } }, () =>
		proposePrivateRoute(
			{ ...preview.input, revision: preview.revision },
			"hub-ai",
			{ fetchImpl: fake.fetchImpl },
		),
	);
	expect(job).toMatchObject({
		actor: "hub-ai",
		status: "pending",
		input: { shown: { name: fqdn, proxy: "create" } },
	});
	expect(fake.routes).toEqual([]);
	await expect(
		t.invokeAction("provision_private_route", route, "mcp"),
	).rejects.toMatchObject({ status: 404 });
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job).toMatchObject({
		status: "succeeded",
		result: { fqdn, kbRecorded: true },
	});
	expect(fake.routes).toEqual([caddyOwnRoute(fqdn)]);
});

it("reaches the Caddy endpoint only under the saved connection's own certificate rule and approved ranges", async () => {
	const seen: { spec: RouteSpec; fetchImpl?: typeof fetch }[] = [];
	const t = await setup({
		deps: (fake) => ({
			applyRoute: fake.applyRoute,
			inspectRoute: async (spec: RouteSpec, fetchImpl?: typeof fetch) => {
				seen.push({ spec, fetchImpl });
				return { dns: "create", proxy: "create", fingerprint: "caddy-v1" };
			},
		}),
	});
	const route = await addCaddy(t);
	caddyEnv();
	const transports = await import("#/lib/adapters/pinned-fetch.server");
	const pinned = vi.spyOn(transports, "trustedPinnedFetch");
	const direct = vi.spyOn(transports, "directHttpFetch");
	onTestFinished(() => void vi.restoreAllMocks());

	// A plain saved connection: Node checks the endpoint's certificate, and the key is not saved.
	expect((await t.preview(route)).preview.canApply).toBe(true);
	expect(seen[0].spec.proxy).toBeUndefined();
	expect(seen[0].spec.caddy?.config).toEqual({
		driver: "caddy",
		baseUrl: CADDY_ENDPOINT,
		token: CADDY_KEY,
	});
	expect(seen[0].spec.caddy?.saved).toBe(CADDY_SAVED);
	expect(seen[0].spec.caddy?.refused?.()).toBeNull();
	// The saved connection is read over its own transport, without what plain fetch adds.
	expect(direct).toHaveBeenCalledWith(CADDY_SAVED);
	expect(direct).toHaveBeenCalledWith(CADDY_ENDPOINT);
	expect(pinned).not.toHaveBeenCalled();
	// Only the route's own connections can be reached through what the driver is given.
	expect(() =>
		seen[0].fetchImpl?.("https://192.168.1.8:9443/config/apps"),
	).toThrow(/Not a connection/);

	// A connection confirmed with a certificate key: that same rule decides for the endpoint.
	const { saveProvider } = await import("#/lib/adapters/registry.server");
	const pin = {
		address: "192.168.1.8",
		tlsKeySha256: "a".repeat(64),
		pinnedAt: "2026-12-24T08:00:00.000Z",
	};
	seedApprovedRanges(t.sqlite, ["192.168.1.0/24"]);
	const { provider } = saveProvider(
		{
			action: "save",
			driver: "caddy",
			name: "Confirmed Caddy",
			baseUrl: "https://192.168.1.8:2019",
		},
		"ui",
		pin,
	);
	const confirmed = { ...route, proxy: { providerId: provider.id } };
	// Being on the same device does not make it the connection the owner named.
	const unnamed = await t.call({ routePreview: confirmed });
	expect(unnamed.status).toBe(409);
	expect((await unnamed.json()).error).toContain(
		"does not name this Caddy connection",
	);
	vi.stubEnv("ANCHARR_CADDY_ROUTE_CONNECTION", "https://192.168.1.8:2019");
	const firstPreview = await t.preview(confirmed);
	expect(firstPreview.preview.canApply).toBe(true);
	expect(pinned).toHaveBeenCalledWith(
		CADDY_ENDPOINT,
		expect.objectContaining({
			address: pin.address,
			tlsKeySha256: pin.tlsKeySha256,
		}),
	);
	saveProvider(
		{
			action: "save",
			id: provider.id,
			driver: "caddy",
			name: "Confirmed Caddy",
			baseUrl: "https://192.168.1.8:2019",
		},
		"ui",
		{
			...pin,
			tlsKeySha256: "b".repeat(64),
			pinnedAt: "2026-12-25T08:00:00.000Z",
		},
	);
	expect((await t.preview(confirmed)).preview.revision).not.toBe(
		firstPreview.preview.revision,
	);
	const named = saveProvider(
		{
			action: "save",
			driver: "caddy",
			name: "Named Caddy",
			baseUrl: "https://caddy.home.example:2019",
		},
		"ui",
		pin,
	).provider;
	vi.stubEnv(
		"ANCHARR_CADDY_ROUTE_CONNECTION",
		"https://caddy.home.example:2019",
	);
	vi.stubEnv("ANCHARR_CADDY_ROUTE_ENDPOINT", "https://192.168.1.8:2019");
	const sameSocket = await t.call({
		routePreview: { ...route, proxy: { providerId: named.id } },
	});
	expect(sameSocket.status).toBe(409);
	expect((await sameSocket.json()).error).toContain("separate endpoint");
	vi.stubEnv("ANCHARR_CADDY_ROUTE_ENDPOINT", CADDY_ENDPOINT);
	vi.stubEnv("ANCHARR_CADDY_ROUTE_CONNECTION", "https://192.168.1.8:2019");
	// Withdrawing its range stops it, at the preview and at the check right before a write.
	const ask = seen.at(-1)?.spec.caddy?.refused;
	expect(ask?.()).toBeNull();
	seedApprovedRanges(t.sqlite, []);
	expect(ask?.()).toMatch(/approved ranges/);
	const refused = await t.call({ routePreview: confirmed });
	expect(refused.status).toBe(409);
	expect((await refused.json()).error).toMatch(/approved ranges/);
});

it("creates no name and records nothing when the saved connection does not show what the endpoint shows", async () => {
	const { fake, t, route, fqdn } = await caddySetup();
	caddyEnv();
	// It shows other servers: refused at the preview, before any plan.
	fake.saved.routes = [{ match: [{ host: ["other.example.org"] }] }];
	const { preview } = await t.preview(route);
	expect(preview).toMatchObject({ proxy: "conflict", canApply: false });
	expect(preview.reason).toContain(
		"does not show the same servers as the saved Caddy connection",
	);
	expect((await t.propose(route)).status).toBe(409);
	expect(t.jobs()).toEqual([]);

	// A second Caddy with the very same configuration cannot be told apart by reading, so the
	// endpoint is written to on the owner's declaration. When the saved connection then does
	// not show the route, Ancharr says so and makes no name; it claims nothing about why.
	fake.saved.routes = [];
	const { job } = await (await t.propose(route)).json();
	const done = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done.job).toMatchObject({
		status: "unverified",
		result: { outcome: "unverified", kbRecorded: false },
	});
	expect(done.job.result.guidance).toContain("does not show the same servers");
	expect(done.job.result.guidance).toContain("created no DNS record");
	expect(done.job.result.guidance).not.toMatch(
		/one Caddy|same instance|proven/i,
	);
	expect(fake.routes).toEqual([caddyOwnRoute(fqdn)]);
	expect(fake.saved.routes).toEqual([]);
	expect(fake.writes()).toEqual([]);
	expect(fake.records).toEqual([]);
	expect((await t.service("sonarr"))?.domain ?? null).toBeNull();
	// Never retried.
	await t.call({ approve: job.id, planHash: job.planHash });
	expect(fake.caddyWrites()).toHaveLength(1);
});

it.each([
	false,
	true,
])("settles a route whose DNS write timed out as unknown, never as refused, and never repeats it (landed=%s)", async (landed) => {
	const fake = lab();
	let adds = 0;
	const fetchImpl = (async (
		input: RequestInfo | URL,
		init: RequestInit = {},
	) => {
		const url = new URL(String(input));
		if (init.method !== "POST" || !url.pathname.endsWith("/records/add"))
			return fake.fetchImpl(input, init);
		adds++;
		if (landed) await fake.fetchImpl(input, init);
		return new Response("{}", { status: 408 });
	}) as typeof fetch;
	const t = await setup({ deps: () => ({ fetchImpl }) });
	const { job } = await (await t.propose()).json();
	const approve = { approve: job.id, planHash: job.planHash };
	const done = await (await t.call(approve)).json();
	// Unknown is what the owner is told: a refusal would say nothing changed and invite another try.
	expect(done.job).toMatchObject({
		status: "unverified",
		result: { outcome: "unverified", kbRecorded: false },
	});
	expect(done.job.result.guidance).toContain("was not retried");
	expect(done.job.result.guidance).not.toMatch(/rejected|Nothing was changed/);
	expect(fake.records).toHaveLength(landed ? 1 : 0);
	expect((await t.service("sonarr"))?.domain ?? null).toBeNull();
	// The plan is spent: approving it again reaches no provider.
	expect((await t.call(approve)).status).toBe(409);
	expect(adds).toBe(1);
});

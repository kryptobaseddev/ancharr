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

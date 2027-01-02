import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	parseTagNasApprovalResponse,
	parseTagNasJobResponse,
	parseTagNasPreviewResponse,
	parseTailscaleTaggingCapability,
	tagNasApprovalCommand,
	tagNasPendingMatches,
	tagNasPreviewCommand,
	tagNasPreviewMatches,
	tagNasProposalCommand,
	tagNasSucceeded,
} from "#/components/tailscale-tagging-validation";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testMcpKeys,
} from "#/lib/test-auth";

const TOKEN = "tskey-api-synthetic-secret";
const TAG_TOKEN = "tskey-api-synthetic-write-secret";
const NODE = "n292kg92CNTRL";
const NAME = "nas.tailfe8c.ts.net";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** Synthetic Tailscale API: one device, documented field names, no network. */
function fakeTailnet() {
	const device: Record<string, unknown> = {
		id: "92960230385",
		nodeId: NODE,
		name: NAME,
		hostname: "nas",
		user: "amelie@example.com",
		os: "linux",
		addresses: ["100.87.74.78", "fd7a:115c:a1e0:ac82:4843:ca90:697d:c36e"],
		authorized: true,
		isExternal: false,
		keyExpiryDisabled: false,
		expires: new Date(Date.now() + 86_400_000).toISOString(),
		lastSeen: new Date().toISOString(),
		connectedToControl: true,
		// No "tags" key: personal devices omit it.
	};
	const state = {
		device,
		calls: [] as {
			method: string;
			url: string;
			body?: string;
			auth?: string;
		}[],
		postStatus: 200,
		postThrows: false,
		readFailsAfterPost: false,
		applyOnPost: true,
		readFails: false,
		afterPost: undefined as Record<string, unknown> | undefined,
		/** When set, the next POST waits for it. */
		postGate: undefined as Promise<void> | undefined,
		/** When set, the next GET answers with the state seen at request time, after it resolves. */
		getGate: undefined as Promise<void> | undefined,
	};
	const tailscaleFetch = (async (
		input: RequestInfo | URL,
		init?: RequestInit,
	) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		const headers = new Headers(init?.headers);
		state.calls.push({
			method,
			url,
			body: typeof init?.body === "string" ? init.body : undefined,
			auth: headers.get("authorization") ?? undefined,
		});
		if (init?.redirect !== "error")
			throw new Error("redirects must be refused");
		if (method === "POST") {
			const postGate = state.postGate;
			state.postGate = undefined;
			if (postGate) await postGate;
			if (state.postThrows) throw new TypeError("connection reset");
			if (state.postStatus === 200 && state.applyOnPost)
				state.device = { ...state.device, tags: ["tag:nas"] };
			if (state.afterPost)
				state.device = { ...state.device, ...state.afterPost };
			if (state.readFailsAfterPost) state.readFails = true;
			return new Response(
				state.postStatus === 200
					? ""
					: JSON.stringify({
							message: "requested tags [tag:nas] are invalid or not permitted",
						}),
				{ status: state.postStatus },
			);
		}
		if (state.readFails) return new Response("{}", { status: 500 });
		const getGate = state.getGate;
		state.getGate = undefined;
		const seen = { ...state.device };
		if (getGate) await getGate;
		return Response.json(seen);
	}) as typeof fetch;
	return { state, tailscaleFetch };
}

async function setup(options: { flag?: string | null; role?: string } = {}) {
	vi.resetModules();
	stubAuth();
	const dir = mkdtempSync(join(tmpdir(), "ancharr-tstag-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", dir);
	vi.stubEnv("ANCHARR_MASTER_KEY", "0123456789abcdef".repeat(4));
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", TAG_TOKEN);
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", undefined);
	if (options.flag !== null)
		vi.stubEnv("ANCHARR_TAILSCALE_TAGGING", options.flag ?? "true");
	writeFileSync(
		join(dir, "inventory.json"),
		JSON.stringify({
			domain: "lan.example.org",
			hosts: [
				{
					id: "nas",
					name: "Test NAS",
					role: options.role ?? "Storage",
					ip: "192.168.1.20",
					url: "https://192.168.1.20:5001",
				},
				{
					id: "router",
					name: "Router",
					role: "Router",
					ip: "192.168.1.1",
					url: "https://192.168.1.1",
				},
			],
			services: [],
		}),
	);
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const { providers, jobs, jobSteps, auditLog } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	const { handleActionRequest } = await import("#/lib/actions/http.server");
	const { handleMcpRequest } = await import("#/utils/mcp-handler");
	const { createAncharrAiTools, invokeAction } = await import(
		"#/lib/mcp/tools"
	);
	const reading = {
		ok: true,
		checkedAt: new Date().toISOString(),
		detail: "1 device",
		items: [
			{ id: `node:${NODE}`, name: "nas", kind: "device", status: "online" },
		],
	};
	db.insert(providers)
		.values({
			id: "ts-1",
			kind: "infra",
			driver: "tailscale",
			name: "Tailnet",
			baseUrl: "https://api.tailscale.com",
			configJson: JSON.stringify({
				credentialsEnc: sealSecret(
					JSON.stringify({ token: TOKEN }),
					"provider:ts-1",
				),
				reading,
			}),
		})
		.run();
	const fake = fakeTailnet();
	const deps = { tailscaleFetch: fake.tailscaleFetch };
	const call = (body?: unknown, session = "admin") =>
		handleActionRequest(
			new Request("https://hub.example.org/api/actions", {
				method: body === undefined ? "GET" : "POST",
				headers: sessionHeaders(session),
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
			deps,
		);
	const pick = { providerId: "ts-1", hostId: "nas", nodeId: NODE };
	const preview = async (input: unknown = pick, session = "admin") =>
		(await call({ tailscaleTagPreview: input }, session)).json();
	const propose = async (
		session = "admin",
		extra: Record<string, unknown> = {},
	) => {
		const { preview: p } = await preview(pick, session);
		return call(
			{
				action: "tag_tailscale_nas",
				input: {
					...p.input,
					revision: p.revision,
					acknowledgeOwnership: true,
					confirmName: p.confirmName,
					...extra,
				},
			},
			session,
		);
	};
	return {
		...fake,
		call,
		pick,
		preview,
		propose,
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
		posts: () => fake.state.calls.filter((c) => c.method === "POST"),
		everything: () =>
			JSON.stringify([
				db.select().from(jobs).all(),
				db.select().from(jobSteps).all(),
				db.select().from(auditLog).all(),
			]),
	};
}

it("previews, proposes and tags an untagged NAS node exactly once with verified read-back", async () => {
	const t = await setup();
	const listed = await (await t.call()).json();
	expect(listed.tailscaleTagging).toEqual({ available: true });
	expect(listed.actions.map((a: { name: string }) => a.name)).toContain(
		"tag_tailscale_nas",
	);

	const { preview } = await t.preview();
	expect(preview).toMatchObject({
		input: t.pick,
		host: { id: "nas", ip: "192.168.1.20" },
		node: {
			nodeId: NODE,
			name: NAME,
			user: "amelie@example.com",
			tags: [],
			authorized: true,
			isExternal: false,
		},
		tag: "tag:nas",
		confirmName: NAME,
		canApply: true,
		revision: expect.stringMatching(/^[0-9a-f]{64}$/),
	});
	expect(t.state.calls).toEqual([
		{
			method: "GET",
			url: `https://api.tailscale.com/api/v2/device/${NODE}`,
			body: undefined,
			auth: `Bearer ${TOKEN}`,
		},
	]);
	// lastSeen and address order are not part of the revision.
	t.state.device = {
		...t.state.device,
		lastSeen: new Date(0).toISOString(),
		addresses: ["fd7a::1", "100.1.1.1"],
	};
	expect((await t.preview()).preview.revision).toBe(preview.revision);

	const proposed = await t.propose();
	expect(proposed.status).toBe(200);
	const { job } = await proposed.json();
	expect(job).toMatchObject({
		status: "pending",
		target: `tailscale-node:${NODE}`,
		action: "tag_tailscale_nas",
	});
	expect(t.posts()).toEqual([]);

	const approve = { approve: job.id, planHash: job.planHash };
	expect((await t.call(approve, "member")).status).toBe(403);
	const [first, second] = await Promise.all([t.call(approve), t.call(approve)]);
	for (const response of [first, second])
		expect([200, 409]).toContain(response.status);
	expect(t.posts()).toEqual([
		expect.objectContaining({
			url: `https://api.tailscale.com/api/v2/device/${NODE}/tags`,
			auth: `Bearer ${TAG_TOKEN}`,
			body: '{"tags":["tag:nas"]}',
		}),
	]);
	expect(
		t.state.calls
			.filter((call) => call.method === "GET")
			.every((call) => call.auth === `Bearer ${TOKEN}`),
	).toBe(true);
	const replay = await (await t.call(approve)).json();
	expect(replay.job).toMatchObject({
		status: "succeeded",
		result: {
			nodeId: NODE,
			nodeName: NAME,
			previousUser: "amelie@example.com",
			tag: "tag:nas",
			outcome: "succeeded",
			verifiedAt: expect.any(String),
		},
	});
	expect(
		replay.job.steps.map(
			(s: { name: string; status: string }) => `${s.name}:${s.status}`,
		),
	).toEqual([
		"preview:pending",
		"approval:approved",
		"apply:running",
		"tailscale.write:sending",
		"tailscale.write:accepted",
		"tailscale.readback:tagged",
		"apply:accepted",
		"verify:succeeded",
	]);
	expect(t.posts()).toHaveLength(1);
	// Now tagged: a new preview refuses rather than replacing tags.
	expect((await t.preview()).preview).toMatchObject({
		canApply: false,
		reason: expect.stringContaining("never replaces tags"),
	});
	expect(t.everything()).not.toContain(TOKEN);
});

it("keeps tagging unavailable without a dedicated write token", async () => {
	const t = await setup();
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", " ");
	const listed = await (await t.call()).json();
	expect(listed.tailscaleTagging).toEqual({ available: false });
	expect((await t.call({ tailscaleTagPreview: t.pick })).status).toBe(404);
	expect(t.state.calls).toEqual([]);
});

it("restricts the host write token and every tag write path to the home organization", async () => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	const stored = t.jobs().find((candidate) => candidate.id === job.id);
	if (!stored) throw new Error("Missing synthetic proposal");
	t.state.calls.length = 0;
	const { runInOrganization } = await import("#/db");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const {
		approveTailscaleTag,
		previewTailscaleTag,
		proposeTailscaleTag,
		tailscaleTaggingAvailable,
		tailscaleTaggingEnabled,
	} = await import("./tailscale-tag.server");

	await runInOrganization("cabin", () =>
		runAsSignedInUser({ user: { id: "u-admin" } }, async () => {
			expect(tailscaleTaggingEnabled()).toBe(false);
			expect(tailscaleTaggingAvailable()).toBe(false);
			await expect(
				previewTailscaleTag(t.pick, { tailscaleFetch: t.tailscaleFetch }),
			).rejects.toMatchObject({ status: 404 });
			await expect(
				proposeTailscaleTag({ ...t.pick, revision: "0".repeat(64) }, "ui", {
					tailscaleFetch: t.tailscaleFetch,
				}),
			).rejects.toMatchObject({ status: 404 });
			await expect(
				approveTailscaleTag(
					job.id,
					job.planHash,
					{ inputJson: stored.inputJson, status: "pending" },
					{ tailscaleFetch: t.tailscaleFetch },
				),
			).rejects.toMatchObject({ status: 404 });
		}),
	);
	expect(t.state.calls).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it("fails closed while certificate checks are turned off", async () => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
	t.state.calls.length = 0;

	const listed = await (await t.call()).json();
	expect(listed.tailscaleTagging).toEqual({ available: false });
	expect(listed.actions.map((a: { name: string }) => a.name)).not.toContain(
		"tag_tailscale_nas",
	);
	expect((await t.call({ tailscaleTagPreview: t.pick })).status).toBe(404);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(404);
	expect(t.state.calls).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it("refuses a tagging token that reuses the saved read token", async () => {
	const t = await setup();
	vi.stubEnv("ANCHARR_TAILSCALE_TAG_TOKEN", TOKEN);
	expect((await t.call({ tailscaleTagPreview: t.pick })).status).toBe(409);
});

it.each([
	"docker",
	"adguard",
] as const)("refuses a tagging token saved for a plaintext %s provider", async (driver) => {
	const t = await setup();
	const { db } = await import("#/db");
	const { providers } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	db.insert(providers)
		.values({
			id: "plaintext-1",
			kind: "infra",
			driver,
			name: "Plaintext provider",
			baseUrl: "http://192.168.1.40:3000",
			configJson: JSON.stringify({
				credentialsEnc: sealSecret(
					JSON.stringify({ token: TAG_TOKEN }),
					"provider:plaintext-1",
				),
			}),
		})
		.run();

	expect((await t.call({ tailscaleTagPreview: t.pick })).status).toBe(409);
	expect(t.state.calls).toEqual([]);
});

it.each([
	"token",
	"identity",
] as const)("refuses a tagging token saved on an HTTPS non-Docker provider %s before fetching Tailscale", async (field) => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	t.state.calls.length = 0;
	const { db } = await import("#/db");
	const { providers } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	db.insert(providers)
		.values({
			id: "https-adguard-1",
			kind: "infra",
			driver: "adguard",
			name: "HTTPS AdGuard",
			baseUrl: "https://192.168.1.40:3000",
			configJson: JSON.stringify({
				credentialsEnc: sealSecret(
					JSON.stringify({
						token:
							field === "token" ? `Bearer ${TAG_TOKEN}==` : "distinct-password",
						identity: field === "identity" ? TAG_TOKEN : "admin",
					}),
					"provider:https-adguard-1",
				),
			}),
		})
		.run();

	const previewRes = await t.call({ tailscaleTagPreview: t.pick });
	expect(previewRes.status).toBe(409);
	expect(await previewRes.text()).not.toContain(TAG_TOKEN);
	const approveRes = await t.call({ approve: job.id, planHash: job.planHash });
	expect(approveRes.status).toBe(409);
	expect(await approveRes.text()).not.toContain(TAG_TOKEN);
	expect(t.state.calls).toEqual([]);
	expect(t.posts()).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it("refuses a tagging token that another organization saved, and names nothing of it", async () => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	t.state.calls.length = 0;
	const { db, runInOrganization, controlSqlite } = await import("#/db");
	const { providers } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	controlSqlite.exec(`
		CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT);
		INSERT INTO organization (id, name, slug, createdAt) VALUES ('cabin', 'Cabin', 'cabin', '2');
	`);
	const save = (token: string) =>
		runInOrganization("cabin", () =>
			db
				.insert(providers)
				.values({
					id: "cabin-adguard",
					kind: "infra",
					driver: "adguard",
					name: "Cabin AdGuard",
					baseUrl: "https://192.168.9.40:3000",
					configJson: JSON.stringify({
						credentialsEnc: sealSecret(
							JSON.stringify({ token }),
							"provider:cabin-adguard",
						),
					}),
				})
				.run(),
		);
	save("another-key-entirely");
	expect((await t.call({ tailscaleTagPreview: t.pick })).status).toBe(200);
	runInOrganization("cabin", () => db.delete(providers).run());
	t.state.calls.length = 0;
	save(TAG_TOKEN);

	for (const body of [
		{ tailscaleTagPreview: t.pick },
		{ approve: job.id, planHash: job.planHash },
	]) {
		const answer = await t.call(body);
		expect(answer.status).toBe(409);
		const text = await answer.text();
		expect(text).not.toContain(TAG_TOKEN);
		expect(text).not.toMatch(/cabin/i);
	}
	expect(t.state.calls).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it("refuses a tagging token saved on another Tailscale provider distinct from the one being read", async () => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	t.state.calls.length = 0;
	const { db } = await import("#/db");
	const { providers } = await import("#/db/schema");
	const { sealSecret } = await import("#/lib/secrets.server");
	db.insert(providers)
		.values({
			id: "ts-other",
			kind: "vpn",
			driver: "tailscale",
			name: "Other Tailnet",
			baseUrl: "https://api.tailscale.com",
			configJson: JSON.stringify({
				credentialsEnc: sealSecret(
					JSON.stringify({ token: TAG_TOKEN }),
					"provider:ts-other",
				),
			}),
		})
		.run();

	const previewRes = await t.call({ tailscaleTagPreview: t.pick });
	expect(previewRes.status).toBe(409);
	expect(await previewRes.text()).not.toContain(TAG_TOKEN);
	const approveRes = await t.call({ approve: job.id, planHash: job.planHash });
	expect(approveRes.status).toBe(409);
	expect(await approveRes.text()).not.toContain(TAG_TOKEN);
	expect(t.state.calls).toEqual([]);
	expect(t.posts()).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it.each([
	"corrupt-envelope",
	"malformed-config",
] as const)("refuses tagging with the safe unavailable error and no fetch when another saved provider has unreadable credentials (%s)", async (mode) => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	t.state.calls.length = 0;
	const { db } = await import("#/db");
	const { providers } = await import("#/db/schema");
	db.insert(providers)
		.values({
			id: "broken-https-1",
			kind: "infra",
			driver: "adguard",
			name: "Broken HTTPS AdGuard",
			baseUrl: "https://192.168.1.41:3000",
			configJson:
				mode === "corrupt-envelope"
					? JSON.stringify({ credentialsEnc: "not-valid-ciphertext" })
					: "{broken-json",
		})
		.run();

	const previewRes = await t.call({ tailscaleTagPreview: t.pick });
	expect(previewRes.status).toBe(409);
	const previewText = await previewRes.text();
	expect(JSON.parse(previewText)).toEqual({
		error: "Saved connection credentials are unavailable",
	});
	expect(previewText).not.toContain(TAG_TOKEN);
	expect(previewText).not.toContain("not-valid-ciphertext");

	const approveRes = await t.call({ approve: job.id, planHash: job.planHash });
	expect(approveRes.status).toBe(409);
	const approveText = await approveRes.text();
	expect(JSON.parse(approveText)).toEqual({
		error: "Saved connection credentials are unavailable",
	});
	expect(t.state.calls).toEqual([]);
	expect(t.posts()).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it.each([
	"ANCHARR_DOCKER_RESTART_TOKEN",
	"ANCHARR_CADDY_ROUTE_TOKEN",
] as const)("refuses reuse with %s before reading Tailscale", async (name) => {
	const t = await setup();
	vi.stubEnv(name, TAG_TOKEN);
	const response = await t.call({ tailscaleTagPreview: t.pick });
	expect(response.status).toBe(409);
	expect(await response.text()).not.toContain(TAG_TOKEN);
	expect(t.state.calls).toEqual([]);
});

it("does not tag after the admin role is removed during the final read", async () => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	t.state.calls.length = 0;
	let releaseRead: (() => void) | undefined;
	t.state.getGate = new Promise<void>((resolve) => {
		releaseRead = resolve;
	});
	const approval = t.call({ approve: job.id, planHash: job.planHash });
	await vi.waitFor(() => {
		expect(t.state.calls.some((call) => call.method === "GET")).toBe(true);
	});
	t.sqlite.exec(`UPDATE "user" SET role='user' WHERE id='u-admin'`);
	releaseRead?.();
	expect((await approval).status).toBe(403);
	expect(t.posts()).toEqual([]);
	expect(t.jobs()[0]?.status).toBe("pending");
});

it("does not issue a proposal after the admin role is removed during its preview read", async () => {
	const t = await setup();
	const { preview } = await t.preview();
	t.state.calls.length = 0;
	let releaseRead: (() => void) | undefined;
	t.state.getGate = new Promise<void>((resolve) => {
		releaseRead = resolve;
	});
	const proposal = t.call({
		action: "tag_tailscale_nas",
		input: {
			...preview.input,
			revision: preview.revision,
			acknowledgeOwnership: true,
			confirmName: preview.confirmName,
		},
	});
	await vi.waitFor(() => {
		expect(t.state.calls.some((call) => call.method === "GET")).toBe(true);
	});
	t.sqlite.exec(`UPDATE "user" SET role='user' WHERE id='u-admin'`);
	releaseRead?.();

	expect((await proposal).status).toBe(403);
	expect(t.jobs()).toEqual([]);
	expect(t.posts()).toEqual([]);
});

it("is hidden and refused when the server flag is off", async () => {
	for (const flag of [null, "false", "1", "TRUE", " true"]) {
		const t = await setup({ flag });
		const listed = await (await t.call()).json();
		expect(listed.tailscaleTagging).toEqual({ available: false });
		expect(listed.actions.map((a: { name: string }) => a.name)).not.toContain(
			"tag_tailscale_nas",
		);
		const res = await t.call({ tailscaleTagPreview: t.pick });
		expect(res.status).toBe(404);
		expect(
			(
				await t.call({
					action: "tag_tailscale_nas",
					input: {
						...t.pick,
						revision: "0".repeat(64),
						acknowledgeOwnership: true,
						confirmName: NAME,
					},
				})
			).status,
		).toBe(404);
		expect(t.state.calls).toEqual([]);
	}
});

it("refuses a pending approval once the flag is turned off", async () => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	vi.stubEnv("ANCHARR_TAILSCALE_TAGGING", "false");
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(404);
	expect(t.posts()).toEqual([]);
});

it("lets the assistant propose a tag that only the owner's typed name can approve", async () => {
	const t = await setup();
	const { proposeTailscaleTag } = await import("./tailscale-tag.server");
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const { preview } = await t.preview();
	const asAssistant = (extra: object = {}) =>
		runAsSignedInUser(
			{ user: { id: "u-admin" } },
			() =>
				proposeTailscaleTag(
					{ ...t.pick, revision: preview.revision, ...extra },
					"hub-ai",
					{ tailscaleFetch: t.tailscaleFetch },
				),
			async () => true,
		);
	// The model cannot supply the owner's confirmation.
	await expect(
		asAssistant({ acknowledgeOwnership: true, confirmName: NAME }),
	).rejects.toMatchObject({ status: 400 });
	const { job } = await asAssistant();
	expect(job).toMatchObject({ actor: "hub-ai", status: "pending" });
	const reads = t.state.calls.length;
	const listed = await (await t.call()).json();
	expect(listed.jobs[0]).toMatchObject({
		id: job.id,
		needs: { deviceName: NAME },
		input: { shown: { device: NAME, replacesUser: "amelie@example.com" } },
		// From the stored preview: Tailscale is not asked again to show the card.
		current: {
			user: "amelie@example.com",
			tags: [],
			seenAt: listed.jobs[0].createdAt,
		},
	});
	expect(listed.jobs[0]).not.toHaveProperty("currentUnread");
	expect(t.state.calls).toHaveLength(reads);
	const { inForceNow } = await import("#/lib/mcp/tools");
	const { shown: _shown, ...bare } = listed.jobs[0].input;
	for (const [input, age] of [
		[bare, 0],
		[listed.jobs[0].input, 6 * 60_000],
	])
		expect(
			await inForceNow({
				action: "tag_tailscale_nas",
				actor: "hub-ai",
				input,
				createdAt: new Date(Date.now() - age),
			}),
		).toEqual({ currentUnread: true });
	const approve = { approve: job.id, planHash: job.planHash };
	expect((await t.call(approve)).status).toBe(400);
	const confirm = { acknowledgeOwnership: true, confirmName: "other" };
	expect((await t.call({ ...approve, confirm })).status).toBe(400);
	expect(t.posts()).toEqual([]);
	const done = await (
		await t.call({ ...approve, confirm: { ...confirm, confirmName: NAME } })
	).json();
	expect(done.job.status).toBe("succeeded");
	expect(t.posts()).toHaveLength(1);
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
	const shown = {
		device: NAME,
		replacesUser: "amelie@example.com",
		tag: "tag:nas",
	};
	// What a browser says it saw is refused, true or not.
	for (const claimed of [shown, { ...shown, replacesUser: "nobody" }])
		expect((await t.propose("admin", { shown: claimed })).status).toBe(400);
	const { job } = await (await t.propose()).json();
	const reads = t.state.calls.length;
	const card = async () => (await (await t.call()).json()).jobs[0];
	const listed = await card();
	expect(listed).toMatchObject({
		actor: "ui",
		input: { confirmName: NAME, shown },
		current: { user: shown.replacesUser, tags: [], seenAt: job.createdAt },
		// The name was typed in the form already.
		needs: null,
	});
	expect(listed).not.toHaveProperty("currentUnread");
	expect(t.state.calls).toHaveLength(reads);
	// One that waited since before an update has no preview: it says so, and is approved as before.
	const old = asFiledBefore(t, job.id);
	expect(await card()).toMatchObject({
		status: "pending",
		currentUnread: true,
	});
	expect((await (await t.call(old)).json()).job.status).toBe("succeeded");
	expect(t.posts()).toHaveLength(1);
});

it("is never exposed to MCP or generic invoke, and accepts no extra fields", async () => {
	const t = await setup();
	expect(await (await t.rpc("tools/list", {})).text()).not.toContain(
		"tag_tailscale_nas",
	);
	expect(
		await (
			await t.rpc("tools/call", {
				name: "tag_tailscale_nas",
				arguments: { ...t.pick },
			})
		).text(),
	).not.toContain('"pending"');
	await expect(
		t.invokeAction("tag_tailscale_nas", { ...t.pick }, "mcp"),
	).rejects.toMatchObject({ status: 404 });
	// Even a well-formed UI input cannot bypass the preview-bound path through generic invoke.
	await expect(
		t.invokeAction(
			"tag_tailscale_nas",
			{
				...t.pick,
				revision: "0".repeat(64),
				acknowledgeOwnership: true,
				confirmName: NAME,
			},
			"ui",
		),
	).rejects.toMatchObject({ status: 403 });
	for (const session of ["member", "banned", ""])
		expect(
			(await t.call({ tailscaleTagPreview: t.pick }, session)).status,
		).toBe(session ? 403 : 401);
	for (const extra of [
		{ tag: "tag:other" },
		{ tags: ["tag:nas"] },
		{ url: "https://evil.example" },
		{ method: "DELETE" },
		{ nodeId: "../keys" },
		{ nodeId: "n1/tags" },
	])
		expect(
			(await t.call({ tailscaleTagPreview: { ...t.pick, ...extra } })).status,
		).toBe(400);
	const { preview } = await t.preview();
	const base = {
		...preview.input,
		revision: preview.revision,
		confirmName: NAME,
	};
	for (const input of [
		base,
		{ ...base, acknowledgeOwnership: false },
		{ ...base, acknowledgeOwnership: "yes" },
		{ ...base, acknowledgeOwnership: true, tag: "tag:x" },
	])
		expect((await t.call({ action: "tag_tailscale_nas", input })).status).toBe(
			400,
		);
	expect((await t.propose("admin", { confirmName: "nas" })).status).toBe(409);
	expect(t.jobs()).toEqual([]);
	expect(t.posts()).toEqual([]);
});

it("refuses tagged, shared-in, unauthorized, expired, ephemeral and tagged-devices nodes", async () => {
	const t = await setup();
	const base = { ...t.state.device };
	for (const change of [
		{ tags: ["tag:server"] },
		{ isExternal: true },
		{ authorized: false },
		{ expires: new Date(Date.now() - 1000).toISOString() },
		{ isEphemeral: true },
		{ user: "" },
		{ user: "   " },
		{ user: "tagged-devices" },
		{ user: "tagged-devices@example.com" },
	]) {
		t.state.device = { ...base, ...change };
		const { preview } = await t.preview();
		expect(preview.canApply).toBe(false);
		expect(preview.reason).toEqual(expect.any(String));
		expect((await t.propose()).status).toBe(409);
	}
	t.state.device = { ...base, tags: [] };
	expect((await t.preview()).preview.canApply).toBe(true);
	t.state.device = {
		...base,
		keyExpiryDisabled: true,
		expires: new Date(0).toISOString(),
	};
	expect((await t.preview()).preview.canApply).toBe(true);
	expect(t.posts()).toEqual([]);
});

it("needs a recorded NAS host and a node from the saved connection's latest check", async () => {
	const t = await setup();
	expect(
		(await t.call({ tailscaleTagPreview: { ...t.pick, hostId: "router" } }))
			.status,
	).toBe(409);
	expect(
		(await t.call({ tailscaleTagPreview: { ...t.pick, hostId: "missing" } }))
			.status,
	).toBe(404);
	expect(
		(
			await t.call({
				tailscaleTagPreview: { ...t.pick, nodeId: "nOTHER1CNTRL" },
			})
		).status,
	).toBe(409);
	expect(
		(await t.call({ tailscaleTagPreview: { ...t.pick, providerId: "nope" } }))
			.status,
	).toBe(404);
	t.state.device = { ...t.state.device, nodeId: "nSWAPPED" };
	expect((await t.call({ tailscaleTagPreview: t.pick })).status).toBe(502);
	expect(t.posts()).toEqual([]);
});

it.each([
	["Synology", 200],
	["UGREEN", 200],
	["DSM", 200],
	["Non-Synology NAS", 200],
	["Storage network", 409],
	["Not a Synology NAS", 409],
	["Not an Unraid NAS", 409],
	["Homebridge on NAS", 409],
	["Server", 409],
	["Computer", 409],
	["Unknown device", 409],
])("decides from the recorded role whether %s may be tagged: %i", async (role, status) => {
	const t = await setup({ role });
	const response = await t.call({ tailscaleTagPreview: t.pick });
	expect(response.status).toBe(status);
	if (status === 409) {
		expect(await response.json()).toMatchObject({
			error: "Host is not recorded as a NAS",
		});
		expect(t.state.calls).toEqual([]);
	}
	expect(t.posts()).toEqual([]);
});

it("goes stale on changed device, credentials or a different approving admin", async () => {
	const t = await setup();
	const { preview } = await t.preview();
	t.state.device = { ...t.state.device, hostname: "renamed" };
	expect(
		(
			await t.call({
				action: "tag_tailscale_nas",
				input: {
					...preview.input,
					revision: preview.revision,
					acknowledgeOwnership: true,
					confirmName: NAME,
				},
			})
		).status,
	).toBe(409);

	const a = await (await t.propose()).json();
	t.state.device = { ...t.state.device, user: "someone@example.com" };
	expect(
		(await t.call({ approve: a.job.id, planHash: a.job.planHash })).status,
	).toBe(409);
	expect(t.jobs().find((j) => j.id === a.job.id)?.status).toBe("stale");

	const b = await (await t.propose()).json();
	expect(
		(await t.call({ approve: b.job.id, planHash: b.job.planHash }, "second"))
			.status,
	).toBe(409);
	expect(t.jobs().find((j) => j.id === b.job.id)?.status).toBe("stale");

	const c = await (await t.propose()).json();
	t.sqlite.exec(
		"UPDATE providers SET config_json = json_set(config_json, '$.credentialsEnc', 'changed') WHERE id = 'ts-1'",
	);
	const res = await t.call({ approve: c.job.id, planHash: c.job.planHash });
	expect(res.status).toBe(409);
	expect(await res.text()).not.toContain("changed");
	expect(t.posts()).toEqual([]);
});

it("rejects mismatched, decided and expired approvals before any provider read", async () => {
	const t = await setup();
	const { job } = await (await t.propose()).json();
	const stored = t.jobs().find((candidate) => candidate.id === job.id);
	if (!stored) throw new Error("Missing synthetic proposal");
	t.state.calls.length = 0;
	expect(
		(await t.call({ approve: job.id, planHash: "f".repeat(64) })).status,
	).toBe(409);
	expect(t.state.calls).toEqual([]);
	t.sqlite.exec(`UPDATE jobs SET expires_at = 0 WHERE id = '${job.id}'`);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.jobs()[0].status).toBe("expired");
	expect(t.state.calls).toEqual([]);
	// Even with a stale pending snapshot passed directly, a decided approval reads nothing.
	const { runAsSignedInUser } = await import("#/lib/audit-context.server");
	const { approveTailscaleTag } = await import("./tailscale-tag.server");
	await expect(
		runAsSignedInUser({ user: { id: "u-admin" } }, () =>
			approveTailscaleTag(
				job.id,
				job.planHash,
				{ inputJson: stored.inputJson, status: "pending" },
				{ tailscaleFetch: t.tailscaleFetch },
			),
		),
	).rejects.toMatchObject({ status: 409 });
	expect(t.state.calls).toEqual([]);
});

it("serializes two admins' proposals for the same node to a single write", async () => {
	const t = await setup();
	const a = await (await t.propose("admin")).json();
	const b = await (await t.propose("second")).json();
	expect(a.job.id).not.toBe(b.job.id);
	const results = await Promise.all([
		t.call({ approve: a.job.id, planHash: a.job.planHash }, "admin"),
		t.call({ approve: b.job.id, planHash: b.job.planHash }, "second"),
	]);
	expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
	expect(t.posts()).toHaveLength(1);
});

it("reports a refused write as failed and never retries", async () => {
	const t = await setup();
	t.state.postStatus = 400;
	const { job } = await (await t.propose()).json();
	const { job: done } = await (
		await t.call({ approve: job.id, planHash: job.planHash })
	).json();
	expect(done).toMatchObject({
		status: "failed",
		result: {
			outcome: "failed",
			guidance: expect.stringContaining("tagOwners"),
		},
	});
	expect(t.posts()).toHaveLength(1);
	expect(
		(await t.call({ approve: job.id, planHash: job.planHash })).status,
	).toBe(409);
	expect(t.posts()).toHaveLength(1);
});

it("reports unknown outcomes as unverified with manual guidance", async () => {
	for (const mode of [
		"throw",
		"408",
		"500",
		"readback-fails",
		"accepted-not-tagged",
		"extra-tag",
		"identity-changed",
	] as const) {
		const t = await setup();
		const { job } = await (await t.propose()).json();
		if (mode === "throw") t.state.postThrows = true;
		if (mode === "408" || mode === "500") t.state.postStatus = Number(mode);
		if (mode === "accepted-not-tagged") t.state.applyOnPost = false;
		if (mode === "extra-tag")
			t.state.afterPost = { tags: ["tag:nas", "tag:other"] };
		if (mode === "identity-changed") t.state.afterPost = { id: "999" };
		if (mode === "readback-fails") t.state.readFailsAfterPost = true;
		const res = await t.call({ approve: job.id, planHash: job.planHash });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.job.status).toBe("unverified");
		expect(body.job.result.guidance).toContain("Machines");
		expect(body.job.result.guidance).toContain("will not retry");
		expect(t.posts()).toHaveLength(1);
		expect(t.everything()).not.toContain(TOKEN);
	}
});

it("blocks a concurrent running attempt but not a crashed one older than the lock window", async () => {
	const t = await setup();
	const a = await (await t.propose("admin")).json();
	const b = await (await t.propose("second")).json();
	const now = Date.now();
	t.sqlite.exec(`UPDATE jobs SET status = 'running' WHERE id = '${a.job.id}'`);
	t.sqlite.exec(
		`INSERT INTO job_steps (job_id, name, status, created_at) VALUES ('${a.job.id}', 'approval', 'approved', ${now - 30_000})`,
	);
	expect(
		(await t.call({ approve: b.job.id, planHash: b.job.planHash }, "second"))
			.status,
	).toBe(409);
	expect(t.posts()).toEqual([]);
	const c = await (await t.propose("second")).json();
	t.sqlite.exec(
		`UPDATE job_steps SET created_at = ${now - 10 * 60_000} WHERE job_id = '${a.job.id}'`,
	);
	const res = await t.call(
		{ approve: c.job.id, planHash: c.job.planHash },
		"second",
	);
	expect(res.status).toBe(200);
	expect(t.posts()).toHaveLength(1);
});

it("blocks an approval whose read began before another same-node attempt settled", async () => {
	const t = await setup();
	const until = async (check: () => boolean) => {
		for (let i = 0; i < 200 && !check(); i++)
			await new Promise((r) => setTimeout(r, 5));
		expect(check()).toBe(true);
	};
	const a = await (await t.propose("admin")).json();
	const b = await (await t.propose("second")).json();
	let releasePost = () => {};
	t.state.postGate = new Promise<void>((r) => {
		releasePost = r;
	});
	// A claims and waits inside its single write.
	const first = t.call(
		{ approve: a.job.id, planHash: a.job.planHash },
		"admin",
	);
	await until(() => t.state.calls.some((c) => c.method === "POST"));
	// B begins its fresh read after A claimed; the read sees the old, untagged state.
	let releaseGet = () => {};
	t.state.getGate = new Promise<void>((r) => {
		releaseGet = r;
	});
	const gets = t.state.calls.length;
	const second = t.call(
		{ approve: b.job.id, planHash: b.job.planHash },
		"second",
	);
	await until(() => t.state.calls.length > gets);
	// A settles while B's read is in flight, then B's stale read returns.
	releasePost();
	expect((await (await first).json()).job.status).toBe("succeeded");
	releaseGet();
	expect((await second).status).toBe(409);
	expect(t.jobs().find((j) => j.id === b.job.id)?.status).toBe("stale");
	expect(t.posts()).toHaveLength(1);
});

it("round-trips real handler JSON through the browser's tag:nas parsers and commands", async () => {
	const t = await setup();
	const json = async (body?: unknown) => {
		const res = await t.call(body);
		expect(res.status).toBe(200);
		return res.json();
	};
	expect(parseTailscaleTaggingCapability(await json())).toBe(true);
	const preview = parseTagNasPreviewResponse(
		await json(tagNasPreviewCommand(t.pick)),
	);
	expect(preview).toMatchObject({ canApply: true, confirmName: NAME });
	expect(tagNasPreviewMatches(preview, t.pick)).toBe(true);
	const confirmation = {
		acknowledgeOwnership: true,
		confirmName: preview.confirmName,
	};
	const pending = parseTagNasJobResponse(
		await json(tagNasProposalCommand(preview, confirmation)),
	);
	expect(tagNasPendingMatches(pending, preview, confirmation)).toBe(true);
	const receipt = parseTagNasApprovalResponse(
		await json(tagNasApprovalCommand(pending)),
		pending,
	);
	expect(tagNasSucceeded(receipt, preview)).toBe(true);
	expect(t.posts()).toHaveLength(1);
});

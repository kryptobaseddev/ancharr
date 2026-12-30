import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { Provider, Reading } from "#/lib/adapters/providers";
import { hiddenMark, shownText } from "#/lib/discovery/text";
import {
	seedAccounts,
	sessionHeaders,
	stubAuth,
	testOrigin,
} from "#/lib/test-auth";
import type { CheckupReport } from "./checkup";
import { buildReview, type KnownFinding, type ReviewInput } from "./review";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const now = new Date("2026-12-20T12:00:00.000Z");
const ago = (minutes: number) =>
	new Date(now.getTime() - minutes * 60_000).toISOString();
const provider = (
	id: string,
	driver: Provider["driver"],
	reading: Partial<Reading> = {},
): Provider => ({
	id,
	driver,
	name: id,
	baseUrl: `https://${id}.example.test`,
	updatedAt: ago(600),
	schedule: { intervalMinutes: 15, nextAt: ago(-10), failures: 0 },
	reading: { ok: true, checkedAt: ago(5), detail: "ok", items: [], ...reading },
});
const finding = (
	fingerprint: string,
	over: Partial<KnownFinding> = {},
): KnownFinding => ({
	fingerprint,
	routine: "connection-health",
	severity: "warning",
	title: fingerprint,
	detail: "",
	subject: { type: "provider", id: "dns", name: "dns" },
	source: "",
	ask: "",
	firstSeen: ago(60),
	lastSeen: ago(5),
	...over,
});
const routines = [
	"connection-health",
	"storage-capacity",
	"device-check",
	"network-scan",
	"stalled-downloads",
	"inventory-drift",
].map((id) => ({ id, title: `Check ${id}`, enabled: true }));

function build({
	findings = [],
	coverage = [],
	...over
}: Partial<ReviewInput> & { coverage?: CheckupReport["coverage"] } = {}) {
	return buildReview({
		now,
		briefing: { status: "clear", headline: "All clear", lastRunAt: ago(5) },
		report: {
			status: "clear",
			headline: "",
			counts: { critical: 0, warning: 0, info: 0 },
			coverage,
			omittedFindings: 0,
			findings: findings.map((row) => ({
				fingerprint: row.fingerprint,
				routine: row.routine,
				severity: row.severity,
				title: row.title,
				detail: row.detail,
				seenAt: ago(5),
				evidence: [],
				confidence: "high" as const,
				unknowns: [],
				remediation: "Look at it.",
			})),
		},
		findings,
		resolved: [],
		providers: [],
		routines,
		approvals: [],
		questions: [],
		setupQuestions: 0,
		checkups: [],
		...over,
	});
}
const area = (review: ReturnType<typeof build>, id: string) =>
	review.areas.find((entry) => entry.id === id);
const source = (
	id: string,
	state: CheckupReport["coverage"][number]["state"] = "current",
) => ({
	area: "connection" as const,
	name: id,
	state,
	checkedAt: ago(5),
	detail: "",
	providerId: id,
});

it("never calls an area good that was not checked as a whole", () => {
	const providers = [
		provider("dns", "technitium"),
		provider("nas", "synology"),
	];
	const good = build({ providers, coverage: [source("dns"), source("nas")] });
	expect(area(good, "network")?.status).toBe("good");
	expect(area(good, "storage")?.status).toBe("good");
	// No source at all.
	for (const id of ["apps", "backups", "security", "smart"])
		expect(area(good, id)?.status, id).toBe("unknown");

	const stale = build({
		providers,
		coverage: [source("dns", "stale"), source("nas")],
	});
	expect(area(stale, "network")?.status).toBe("unknown");
	expect(stale.notChecked).toContainEqual(
		expect.objectContaining({ name: "dns", state: "stale", area: "network" }),
	);

	const unrun = build({
		providers,
		coverage: [source("dns"), source("nas")],
		briefing: {
			status: "unchecked",
			headline: "",
			lastRunAt: ago(5),
			notChecked: [
				{ id: "storage-capacity", title: "Storage", why: "It failed." },
			],
		},
	});
	expect(area(unrun, "storage")).toMatchObject({
		status: "partial",
		detail: expect.stringContaining("Check storage-capacity"),
	});
	expect(unrun.notChecked).toEqual([
		expect.objectContaining({ id: "storage-capacity", why: "It failed." }),
	]);
});

it("does not call backups good without a date, nor security good at all", () => {
	const backup = { name: "Nightly", failed: false };
	const build2 = (lastSuccessAt?: string) =>
		build({
			providers: [
				provider("nas", "synology", {
					backups: [{ ...backup, lastSuccessAt }],
					certificate: { validTo: ago(-60 * 24 * 90) },
				} as never),
			],
		});
	const undated = build2();
	expect(area(undated, "backups")?.status).toBe("unknown");
	expect(undated.notChecked[0]).toMatchObject({ area: "backups" });
	expect(area(build2(ago(60)), "backups")?.status).toBe("good");
	expect(area(undated, "security")).toMatchObject({
		status: "partial",
		detail: expect.stringContaining("Sign-ins and open ports are not"),
	});
});

it("lists what nobody answered first and keeps the condition apart from the response", () => {
	const review = build({
		findings: [
			finding("seen", { severity: "critical", acknowledged: true }),
			finding("new", { severity: "info" }),
		],
		providers: [provider("dns", "technitium")],
		resolved: [finding("solved", { acknowledged: true, resolvedAt: ago(1) })],
	});
	expect(
		review.items.map(({ id, condition, response }) => [
			id,
			condition,
			response,
		]),
	).toEqual([
		["new", "open", "none"],
		["seen", "open", "acknowledged"],
	]);
	expect(review).toMatchObject({ open: 2, waiting: 1 });
	expect(review.resolved[0]).toMatchObject({
		condition: "resolved",
		response: "acknowledged",
	});
	expect(area(review, "network")?.status).toBe("critical");
});

it("always counts proposals and questions, and a proposal only once", () => {
	const review = build({
		findings: [
			finding("pending-approvals:item:p1", {
				routine: "pending-approvals",
				subject: { type: "item", id: "p1", name: "p1" },
			}),
		],
		approvals: [
			{
				id: "p1",
				action: "restart_container",
				target: "x",
				expiresAt: ago(-5),
			},
		],
		questions: [{ key: "q", title: "Which one?", why: "Two match." }],
		setupQuestions: 2,
	});
	expect(review.items.map(({ id, page }) => [id, page]).sort()).toEqual([
		["approval:p1", "ai"],
		["question:q", "review"],
		["question:setup", "overview"],
	]);
	expect(review.waiting).toBe(3);
});

it("cuts a long list and says how many are left", () => {
	const review = build({
		findings: Array.from({ length: 70 }, (_, i) => finding(`f${i}`)),
	});
	expect(review.items).toHaveLength(50);
	expect(review).toMatchObject({ open: 70, waiting: 70, omitted: 20 });
});

it("never cuts a critical problem that is still open, seen or not, and keeps what is new first", () => {
	const seen = { severity: "critical" as const, acknowledged: true };
	const notes = (count: number) =>
		Array.from({ length: count }, (_, i) => finding(`f${i}`));
	const review = build({
		findings: [...notes(70), finding("pool", seen), finding("array", seen)],
	});
	expect(review.items).toHaveLength(50);
	expect(review.items.slice(-2).map(({ id }) => id)).toEqual(["array", "pool"]);
	expect(
		review.items.slice(0, 48).every(({ response }) => response === "none"),
	).toBe(true);
	expect(review).toMatchObject({ open: 72, waiting: 70, omitted: 22 });

	// More of them than the list is long: all are listed, and nothing else.
	const many = build({
		findings: [
			...notes(5),
			...Array.from({ length: 60 }, (_, i) =>
				finding(`c${i}`, { ...seen, acknowledged: i > 20 }),
			),
		],
	});
	expect(many.items).toHaveLength(60);
	expect(many.items.every(({ severity }) => severity === "critical")).toBe(
		true,
	);
	expect(many).toMatchObject({ open: 65, omitted: 5 });
});

it("shows device text on one line, cut, with hidden direction marks named", () => {
	const title = `safe\u202egnp.exe\nnext\u0007${"x".repeat(5000)}`;
	const review = build({
		findings: [finding("f", { title, detail: title })],
	});
	const [item] = review.items;
	expect(item.title).toContain(hiddenMark);
	expect(item.title).toMatch(/…$/);
	expect(item.title.length).toBeLessThanOrEqual(161);
	expect(item.detail.length).toBeLessThanOrEqual(321);
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that none is left is the point
	expect(item.title + item.detail).not.toMatch(/[\u0000-\u001f\u202a-\u202e]/);
	expect(shownText("plain text", 40)).toBe("plain text");
});

/** Isolated temp DB with synthetic accounts; every request to the network fails. */
async function setup() {
	vi.resetModules();
	stubAuth();
	const fetch = vi.fn(() => Promise.reject(new Error("network disabled")));
	vi.stubGlobal("fetch", fetch);
	const dir = mkdtempSync(join(tmpdir(), "ancharr-review-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	vi.stubEnv("ANCHARR_KB_DIR", join(dir, "kb"));
	const { db, sqlite } = await import("#/db");
	seedAccounts(sqlite);
	await (await import("#/lib/kb/engine.server")).ensureKnowledgeBaseLoaded();
	const schema = await import("#/db/schema");
	const { handleRoutinesRequest } = await import("./http.server");
	const tools = await import("#/lib/mcp/tools");
	onTestFinished(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const page = async (session?: string) => {
		const response = await handleRoutinesRequest(
			new Request(`${testOrigin}/api/routines`, {
				headers: session ? sessionHeaders(session, testOrigin) : {},
			}),
		);
		return {
			status: response.status,
			// biome-ignore lint/suspicious/noExplicitAny: tests read loose JSON answers
			body: (await response.json()) as Record<string, any>,
		};
	};
	const tool = async () =>
		// biome-ignore lint/suspicious/noExplicitAny: tests read loose tool answers
		(await tools.invokeAction("hub_review", {}, "hub-ai")).result as any;
	const add = (fingerprint: string) =>
		db
			.insert(schema.findings)
			.values({
				fingerprint,
				routine: "connection-health",
				severity: "warning",
				title: fingerprint,
				detail: "",
				subjectJson: JSON.stringify({
					type: "item",
					id: fingerprint,
					name: fingerprint,
				}),
				source: "",
				ask: "",
				status: "open",
				firstSeen: new Date(),
				lastSeen: new Date(),
			})
			.run();
	return { db, sqlite, schema, page, tool, tools, add, fetch };
}

it("knows nothing before anything ran, and says so", async () => {
	const { tool, fetch } = await setup();
	const review = await tool();
	expect(review.status).toBe("unchecked");
	expect(review.headline).not.toMatch(/all clear/i);
	expect(review.checkedAt).toBeNull();
	expect(review.items).toEqual([]);
	expect(review.areas.map(({ status }: { status: string }) => status)).toEqual(
		Array(6).fill("unknown"),
	);
	expect(review.notChecked.length).toBeGreaterThan(0);
	expect(fetch).not.toHaveBeenCalled();
});

it("gives the page and the tool the same data, under the limits of hub_briefing", async () => {
	const { page, tool, tools, add } = await setup();
	add("shared");
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const seen = await page("member");
	expect(seen.status).toBe(200);
	expect(seen.body.review).toEqual(JSON.parse(JSON.stringify(await tool())));
	expect(seen.body.review.items).toHaveLength(1);
	expect((await page()).status).toBe(401);

	const {
		name: _a,
		description: _b,
		...limits
	} = tools.assistantActions.find(
		({ name }) => name === "hub_briefing",
	) as never as Record<string, unknown>;
	const own = tools.assistantActions.find(
		({ name }) => name === "hub_review",
	) as never as Record<string, unknown>;
	expect(own.risk).toBe("read");
	for (const [key, value] of Object.entries(limits))
		if (["string", "boolean"].includes(typeof value))
			expect(own[key], key).toEqual(value);
});

it("keeps what one organization has open from another", async () => {
	const { tool, add, sqlite } = await setup();
	const { runInOrganization } = await import("#/db/tenant");
	sqlite.exec(`
		CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT);
		INSERT INTO organization (id, name, slug, createdAt) VALUES ('cabin', 'Cabin', 'cabin', '2');
	`);
	add("home-only");
	expect((await tool()).open).toBe(1);
	await runInOrganization("cabin", async () => {
		const review = await tool();
		expect(review.open).toBe(0);
		expect(JSON.stringify(review)).not.toContain("home-only");
	});
	(await import("#/db")).closeOrganization("cabin");
});

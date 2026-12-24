import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { setupSteps } from "#/lib/ai/onboarding";
import type { AISettings } from "#/lib/ai/settings";
import { parseKnowledgeArchive } from "#/lib/kb/archive";
import { SetupChecklist } from "./ai-onboarding";
import {
	countActiveMcpKeys,
	GettingStarted,
	gettingStartedSteps,
} from "./getting-started";
import { parseGettingStartedGoals } from "./getting-started-model";

const emptyArchive = parseKnowledgeArchive({
	version: 1,
	inventory: {},
	facts: [],
});
const readyArchive = parseKnowledgeArchive({
	version: 1,
	inventory: {
		domain: "home.example",
		network: { subnet: "192.0.2.0/24" },
		hosts: [
			{
				id: "server",
				name: "Test server",
				role: "Compute",
				ip: "192.0.2.10",
			},
		],
		services: [
			{
				id: "files",
				name: "Files",
				category: "Storage",
				ip: "192.0.2.10",
				port: 443,
				url: "https://files.home.example",
			},
		],
	},
	facts: [],
});
const docker: Provider = {
	id: "provider-docker",
	driver: "docker",
	name: "Test containers",
	baseUrl: "https://192.0.2.10:8443",
	updatedAt: "2030-01-01T00:00:00Z",
};
const localAI: AISettings = {
	provider: "ollama",
	model: "llama3.2",
	cloudContextAllowed: false,
	ollamaOrigin: "http://127.0.0.1:11434",
	keys: { anthropic: "none", openai: "none", gemini: "none" },
	canSaveKey: true,
	source: "default",
	lastMcpRead: null,
	recent: [],
};
const now = Date.parse("2030-01-01T01:00:00Z");
const props = {
	userId: "owner-test",
	archive: emptyArchive,
	providers: [] as Provider[],
	sample: false,
	isAdmin: true,
	expanded: true,
	saving: false,
	error: false,
	onOpen: () => undefined,
	onNavigate: () => undefined,
	onSkip: () => undefined,
	onFinish: () => undefined,
	onUnauthorized: () => undefined,
};

afterEach(() => vi.unstubAllGlobals());

it("offers either setup first, with no model required", () => {
	const html = renderToStaticMarkup(<GettingStarted {...props} />);
	expect(html).toContain("Set up with an AI assistant");
	expect(html).toContain("Set up by hand");
	expect(html).toContain("Skip for now");
	expect(html).not.toContain("Create my setup guide");
});

it("remembers the path per account and keeps the manual guide switchable", () => {
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (key: string) =>
				key === "ancharr:getting-started:owner-test:mode" ? "manual" : null,
		},
	});
	expect(
		renderToStaticMarkup(<GettingStarted {...props} userId="other" />),
	).toContain("Set up by hand");
	const html = renderToStaticMarkup(<GettingStarted {...props} />);
	expect(html).toContain("What would you like to set up?");
	expect(html).toContain("Set up with an AI assistant");
	expect(html).toContain("<legend");
	expect(html.match(/type="checkbox"/g)).toHaveLength(4);
	expect(html).toContain("Create my setup guide");
	expect(html).toContain("Skip for now");
	expect(html).toContain("resume without losing your saved work");
});

it("resumes the AI guide without loading its provider form on Overview", () => {
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (key: string) => (key.endsWith(":mode") ? "ai" : null),
		},
	});
	const html = renderToStaticMarkup(
		<GettingStarted {...props} expanded={false} />,
	);
	expect(html).toContain("Resume setup");
	expect(html).toContain("saved AI setup");
	expect(html).not.toContain("Loading AI setup");
});

it("offers approval only for the current pending job and displays exact inputs", () => {
	const checklist = (
		status: string,
		expiresAt = "2999-01-01T00:00:00Z",
		input: unknown = { title: "Recorded baseline" },
	) =>
		renderToStaticMarkup(
			<SetupChecklist
				{...props}
				disabled={false}
				onPrepare={vi.fn()}
				onApprove={vi.fn()}
				progress={{
					guidance: "<script>ignore</script>",
					steps: setupSteps.map((step) => ({
						...step,
						job: {
							action: "kb_record_fact",
							id: step.id,
							status,
							target: "setup",
							actor: "hub-ai",
							planHash: "hash",
							createdAt: "2026-01-01T00:00:00Z",
							expiresAt,
							input,
						},
					})),
				}}
			/>,
		);
	const html = checklist("pending");
	expect(html.match(/Approve and apply/g)).toHaveLength(1);
	expect(html).toContain("Recorded baseline");
	expect(html).toContain("Title</dt>");
	const routine = checklist("pending", undefined, {
		routines: ["connection-health"],
	});
	expect(routine).toContain("Routines to run");
	expect(routine).toContain("<li>connection-health</li>");
	expect(html).toContain("kb_record_fact");
	expect(html).toContain("&lt;script&gt;");
	expect(html).not.toContain("Finish setup");
	for (const status of ["stale", "expired", "failed"]) {
		expect(checklist(status)).toContain("Prepare a new proposal");
	}
	expect(checklist("pending", "2000-01-01T00:00:00Z")).not.toContain(
		"Approve and apply",
	);
	for (const status of ["running", "unverified"]) {
		expect(checklist(status)).not.toMatch(
			/Prepare a new proposal|Approve and apply|Finish setup/,
		);
	}
	expect(checklist("succeeded")).toContain("Finish setup");
});

it("resumes saved goals with every selected destination and native progress", () => {
	const getItem = vi.fn(() =>
		JSON.stringify(["infrastructure", "media", "smart", "ai"]),
	);
	vi.stubGlobal("window", { localStorage: { getItem } });
	const html = renderToStaticMarkup(<GettingStarted {...props} />);
	expect(getItem).toHaveBeenCalledWith("ancharr:getting-started:owner-test");
	expect(html).toContain('aria-label="Setup progress"');
	expect(html).toContain('max="8"');
	for (const label of [
		"Open knowledge base",
		"Add devices",
		"Review network",
		"Review containers",
		"Review services",
		"Open smart home",
		"Open media",
		"Open downloads",
		"Review requests",
		"Open connections",
		"Choose an AI provider",
		"Set up scoped MCP",
		"Continue: Open knowledge base",
	])
		expect(html).toContain(label);
	expect(html).toContain("Network, Home and compute, and Media groups");
});

it("keeps a truly empty owner incomplete, including default Ollama", () => {
	const steps = gettingStartedSteps(
		["infrastructure", "media", "smart", "ai"],
		emptyArchive,
		[],
		localAI,
		0,
	);
	expect(steps).toHaveLength(8);
	expect(steps.every((step) => !step.done)).toBe(true);
	expect(steps.find((step) => step.id === "ai")?.status).toBeUndefined();
});

it("makes each selected goal change the checklist and next setup surface", () => {
	expect(
		gettingStartedSteps(["media"], emptyArchive, []).map((s) => s.id),
	).toEqual(["knowledge", "media"]);
	const infrastructure = gettingStartedSteps(
		["infrastructure"],
		emptyArchive,
		[],
	);
	expect(infrastructure.map((step) => step.id)).toEqual([
		"knowledge",
		"devices",
		"connections",
		"services",
	]);
	expect(infrastructure[1].actions[0]).toEqual({
		label: "Add devices",
		page: "devices",
	});
});

it("uses connectionHealth: blocks unchecked, never-worked failures, invalid and future checks, while counting historical lastOkAt without claiming current health", () => {
	const savedMedia: Provider = { ...docker, id: "media", driver: "plex" };
	const savedHome: Provider = {
		...docker,
		id: "home",
		driver: "home-assistant",
	};
	const scheduled: Provider["schedule"] = {
		intervalMinutes: 15,
		nextAt: "2030-01-01T01:15:00Z",
		failures: 0,
	};
	for (const candidate of [
		{ reading: undefined },
		{
			reading: {
				ok: false,
				checkedAt: "2030-01-01T00:55:00Z",
				detail: "",
				items: [],
			},
		},
		{
			reading: {
				ok: true,
				checkedAt: "invalid",
				detail: "",
				items: [],
			},
		},
		{
			// Beyond +5m clock skew
			reading: {
				ok: true,
				checkedAt: "2030-01-01T01:10:00Z",
				detail: "",
				items: [],
			},
		},
	]) {
		const steps = gettingStartedSteps(
			["infrastructure", "media", "smart"],
			readyArchive,
			[
				{ ...docker, ...candidate },
				{ ...savedMedia, ...candidate },
				{ ...savedHome, ...candidate },
			],
			undefined,
			undefined,
			now,
		);
		for (const id of ["connections", "services", "media", "smart"])
			expect(steps.find((step) => step.id === id)?.done).toBe(false);
	}

	// Historical lastOkAt with a failed latest check counts as past setup progress,
	// while keeping latest failure honest (never claiming current health).
	const failedAfterSuccess = gettingStartedSteps(
		["infrastructure", "media", "smart"],
		readyArchive,
		[
			{
				...docker,
				lastOkAt: "2030-01-01T00:00:00Z",
				reading: {
					ok: false,
					checkedAt: "2030-01-01T00:55:00Z",
					detail: "Refused",
					items: [],
				},
			},
			{
				...savedMedia,
				lastOkAt: "2030-01-01T00:00:00Z",
				reading: {
					ok: false,
					checkedAt: "2030-01-01T00:55:00Z",
					detail: "Refused",
					items: [],
				},
			},
		],
		undefined,
		undefined,
		now,
	);
	expect(
		failedAfterSuccess.find((step) => step.id === "connections"),
	).toMatchObject({
		done: true,
		status: "Connected earlier · last check failed",
	});
	expect(failedAfterSuccess.find((step) => step.id === "media")).toMatchObject({
		done: true,
		status: "Connected earlier · last check failed",
	});
	// Earlier readings were replaced by the failed check, so services stays incomplete.
	expect(failedAfterSuccess.find((step) => step.id === "services")?.done).toBe(
		false,
	);

	// Scheduled stale reading counts as past setup progress while stating staleness honestly.
	const staleScheduled = gettingStartedSteps(
		["infrastructure"],
		readyArchive,
		[
			{
				...docker,
				schedule: scheduled,
				reading: {
					ok: true,
					checkedAt: "2030-01-01T00:15:00Z",
					detail: "",
					items: [
						{
							id: "container:test",
							name: "Test",
							kind: "container",
							status: "running",
						},
					],
				},
			},
		],
		undefined,
		undefined,
		now,
	);
	expect(
		staleScheduled.find((step) => step.id === "connections"),
	).toMatchObject({
		done: true,
		status: "Connected earlier · reading out of date",
	});
	expect(staleScheduled.find((step) => step.id === "services")).toMatchObject({
		done: true,
		status: "Connected earlier · reading out of date",
	});

	const verified = gettingStartedSteps(
		["infrastructure", "media", "smart"],
		readyArchive,
		[
			{
				...docker,
				schedule: scheduled,
				reading: {
					ok: true,
					checkedAt: "2030-01-01T00:50:00Z",
					detail: "",
					items: [
						{
							id: "container:test",
							name: "Test",
							kind: "container",
							status: "running",
						},
					],
				},
			},
			{
				...savedMedia,
				reading: {
					ok: true,
					checkedAt: "2030-01-01T00:00:00Z",
					detail: "",
					items: [],
				},
			},
			{
				...savedHome,
				reading: {
					ok: true,
					checkedAt: "2030-01-01T00:00:00Z",
					detail: "",
					items: [],
				},
			},
		],
		undefined,
		undefined,
		now,
	);
	for (const id of [
		"knowledge",
		"devices",
		"connections",
		"services",
		"media",
		"smart",
	]) {
		const step = verified.find((entry) => entry.id === id);
		expect(step?.done).toBe(true);
		expect(step?.status).toBeUndefined();
	}
});

it("reuses modelSetupState for Ollama and cloud choices and distinguishes active MCP keys from confirmed reads", () => {
	const savedOllama = gettingStartedSteps(
		["ai"],
		emptyArchive,
		[],
		{ ...localAI, source: "saved" },
		0,
		now,
	);
	expect(savedOllama.find((step) => step.id === "ai")).toMatchObject({
		done: false,
		status: "Configured · run a connection check in AI setup",
	});

	expect(
		gettingStartedSteps(["ai"], emptyArchive, [], {
			...localAI,
			source: "saved",
			checked: true,
		}).find((step) => step.id === "ai"),
	).toMatchObject({ done: true, status: undefined });
	const envOllama = gettingStartedSteps(
		["ai"],
		emptyArchive,
		[],
		{ ...localAI, source: "environment" },
		0,
		now,
	);
	expect(envOllama.find((step) => step.id === "ai")).toMatchObject({
		done: false,
		status: "Configured · run a connection check in AI setup",
	});

	const remoteNeedsConsent = gettingStartedSteps(
		["ai"],
		emptyArchive,
		[],
		{
			...localAI,
			source: "saved",
			ollamaOrigin: "http://192.0.2.20:11434",
		},
		0,
		now,
	);
	expect(remoteNeedsConsent.find((step) => step.id === "ai")?.status).toBe(
		"Provider chosen · cloud consent needed",
	);

	const cloudMissingKey = gettingStartedSteps(
		["ai"],
		emptyArchive,
		[],
		{
			...localAI,
			source: "saved",
			provider: "openai",
			cloudContextAllowed: true,
		},
		0,
		now,
	);
	expect(cloudMissingKey.find((step) => step.id === "ai")?.status).toBe(
		"Provider chosen · API key needed",
	);

	const hosted = gettingStartedSteps(
		["ai"],
		emptyArchive,
		[],
		{
			...localAI,
			source: "saved",
			provider: "openai",
			cloudContextAllowed: true,
			keys: { ...localAI.keys, openai: "saved" },
		},
		1,
		now,
	);
	expect(hosted.find((step) => step.id === "ai")?.done).toBe(false);
	expect(hosted.find((step) => step.id === "ai")?.status).toBe(
		"Configured · run a connection check in AI setup",
	);
	expect(hosted.find((step) => step.id === "mcp")).toMatchObject({
		done: false,
		status: "Active key issued · no successful read yet",
	});

	const readWithoutKey = gettingStartedSteps(
		["ai"],
		emptyArchive,
		[],
		{
			...localAI,
			lastMcpRead: { action: "hub_briefing", at: "2030-01-01T00:45:00Z" },
		},
		0,
		now,
	);
	expect(readWithoutKey.find((step) => step.id === "mcp")).toMatchObject({
		done: false,
		status: "Earlier read recorded · no active key",
	});

	const verifiedMcp = gettingStartedSteps(
		["ai"],
		emptyArchive,
		[],
		{
			...localAI,
			lastMcpRead: { action: "hub_briefing", at: "2030-01-01T00:45:00Z" },
		},
		1,
		now,
	);
	expect(verifiedMcp.find((step) => step.id === "mcp")?.done).toBe(true);

	expect(
		countActiveMcpKeys(
			[
				{ enabled: true, expiresAt: null },
				{ enabled: false, expiresAt: null },
				{ enabled: true, expiresAt: "2029-01-01T00:00:00Z" },
				{ enabled: true, expiresAt: "2031-01-01T00:00:00Z" },
				{ enabled: true, expiresAt: "invalid" },
			],
			now,
		),
	).toBe(2);
});

it("keeps setup and its private state out of member and sample views", () => {
	expect(
		renderToStaticMarkup(<GettingStarted {...props} isAdmin={false} />),
	).toBe("");
	expect(renderToStaticMarkup(<GettingStarted {...props} sample />)).toBe("");
});

it("keeps a compact return point on Overview and ignores malformed goals", () => {
	const html = renderToStaticMarkup(
		<GettingStarted {...props} expanded={false} />,
	);
	expect(html).toContain("Open setup guide");
	expect(html).toContain("Choose your goals");
	expect(parseGettingStartedGoals(["media", "media", "unknown"])).toEqual([
		"media",
	]);
	expect(parseGettingStartedGoals({ goals: ["ai"] })).toEqual([]);
});

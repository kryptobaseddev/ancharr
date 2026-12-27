import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import type { AISettings } from "#/lib/ai/settings";
import { parseKnowledgeArchive } from "#/lib/kb/archive";
import {
	countActiveMcpKeys,
	GettingStarted,
	gettingStartedSteps,
} from "./getting-started";
import {
	parseGettingStartedGoals,
	type WizardSnapshot,
} from "./getting-started-model";
import {
	choiceQuestion,
	keyQuestion,
	radarr,
	view,
} from "./live-setup.fixture";
import { type SetupRunView, setupQueryKey } from "./setup-agent-client";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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

function collapsed(run: SetupRunView | null = null) {
	const client = new QueryClient();
	client.setQueryData(setupQueryKey(props.userId), {
		view: run,
		suggestedRange: null,
		excludedRanges: [],
	});
	return renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<GettingStarted {...props} expanded={false} />
		</QueryClientProvider>,
	);
}

it("says on Overview that a run is active, paused or waiting, whatever path was chosen", () => {
	expect(collapsed(view())).toContain(
		"Setup is running: Scanning your network",
	);
	expect(
		collapsed(view({ run: { status: "paused", pauseReason: "owner" } })),
	).toContain("Setup: Paused");
	const waiting = view({
		run: { status: "completed" },
		work: [radarr],
		questions: [keyQuestion, choiceQuestion],
	});
	expect(collapsed(waiting)).toContain("Setup is waiting for you");
	expect(collapsed(waiting)).toContain("Waiting for you: 1 key, 1 question.");
	expect(collapsed(waiting)).toContain("See what is open");
	expect(
		collapsed(
			view({
				run: { status: "completed" },
				work: [radarr],
				questions: [keyQuestion, { ...keyQuestion, id: "second" }],
			}),
		),
	).toContain("2 keys are still missing.");
	// Finished with nothing open: there is nothing left to finish.
	expect(
		collapsed(view({ run: { status: "completed" }, work: [radarr] })),
	).toBe("");
	expect(
		collapsed(view({ run: { status: "cancelled" }, questions: [keyQuestion] })),
	).toContain("Finish connecting your hub");
	vi.stubGlobal("window", {
		localStorage: { getItem: () => "manual" },
	});
	expect(collapsed(view())).toContain("Setup is running");
});

it("opens live setup first, without a choice screen", () => {
	const html = renderToStaticMarkup(<GettingStarted {...props} />);
	expect(html).toContain("Loading setup…");
	expect(html).not.toContain("What would you like to set up?");
	expect(html).not.toContain("How would you like");
});

it("remembers the manual path per account and can switch back", () => {
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (key: string) =>
				key === "ancharr:getting-started:owner-test:mode" ? "manual" : null,
		},
	});
	expect(
		renderToStaticMarkup(<GettingStarted {...props} userId="other" />),
	).toContain("Loading setup…");
	const html = renderToStaticMarkup(<GettingStarted {...props} />);
	expect(html).toContain("What would you like to set up?");
	expect(html).toContain("Set up automatically");
	expect(html).toContain("<legend");
	expect(html.match(/type="checkbox"/g)).toHaveLength(4);
	expect(html).toContain("Create my setup guide");
	expect(html).toContain("Skip for now");
	expect(html).toContain("resume without losing your saved work");
});

it("takes an owner from the earlier guided path to live setup", () => {
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (key: string) => (key.endsWith(":mode") ? "ai" : null),
		},
	});
	const html = collapsed();
	expect(html).toContain("Resume setup");
	expect(html).toContain("see how far it got");
	expect(html).not.toContain("Loading setup…");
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
	expect(html).toContain(
		"Optional: let people sign in with Google, GitHub or an e-mail link. Your password keeps working.",
	);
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
		status: "Configured · run a connection check in Hub AI",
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
		status: "Configured · run a connection check in Hub AI",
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
		"Configured · run a connection check in Hub AI",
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
	const html = collapsed();
	expect(html).toContain("Open setup");
	expect(html).toContain("find, connect and document your network");
	expect(parseGettingStartedGoals(["media", "media", "unknown"])).toEqual([
		"media",
	]);
	expect(parseGettingStartedGoals({ goals: ["ai"] })).toEqual([]);
});

it("requires a real network profile for devices and recognizes all Media group drivers", () => {
	const hostOnlyArchive = parseKnowledgeArchive({
		version: 1,
		inventory: {
			network: { gateway: {}, dns: {} },
			hosts: [
				{
					id: "server",
					name: "Test server",
					role: "Compute",
					ip: "192.0.2.10",
				},
			],
		},
		facts: [],
	});
	expect(
		gettingStartedSteps(["infrastructure"], hostOnlyArchive, []).find(
			(step) => step.id === "devices",
		),
	).toMatchObject({
		done: false,
		status: "Devices recorded · network profile still needed",
	});

	const networkOnlyArchive = parseKnowledgeArchive({
		version: 1,
		inventory: {
			network: { dns: { provider: "Technitium" } },
		},
		facts: [],
	});
	expect(
		gettingStartedSteps(["infrastructure"], networkOnlyArchive, []).find(
			(step) => step.id === "devices",
		),
	).toMatchObject({
		done: false,
		status: "Network recorded · add a device",
	});

	for (const driver of ["prowlarr", "bazarr"] as const) {
		const mediaStep = gettingStartedSteps(
			["media"],
			emptyArchive,
			[
				{
					...docker,
					id: `media-${driver}`,
					driver,
					reading: {
						ok: true,
						checkedAt: "2030-01-01T00:50:00Z",
						detail: "",
						items: [],
					},
				},
			],
			undefined,
			undefined,
			now,
		).find((step) => step.id === "media");
		expect(mediaStep).toMatchObject({ done: true, status: undefined });
	}
});

it("never marks unchosen Ollama or unready BYOK complete, surfaces failed checks, and rejects future MCP reads", () => {
	expect(
		gettingStartedSteps(
			["ai"],
			emptyArchive,
			[],
			{ ...localAI, source: "default", checked: true },
			0,
			now,
		).find((step) => step.id === "ai"),
	).toMatchObject({ done: false, status: undefined });

	expect(
		gettingStartedSteps(
			["ai"],
			emptyArchive,
			[],
			{
				...localAI,
				source: "saved",
				provider: "openai",
				cloudContextAllowed: true,
				checked: true,
			},
			0,
			now,
		).find((step) => step.id === "ai"),
	).toMatchObject({
		done: false,
		status: "Provider chosen · API key needed",
	});

	expect(
		gettingStartedSteps(
			["ai"],
			emptyArchive,
			[],
			{
				...localAI,
				source: "saved",
				checked: false,
				lastCheck: {
					provider: "ollama",
					model: "llama3.2",
					ok: false,
					cause: "ollama-down",
					at: "2030-01-01T00:55:00Z",
				},
			},
			0,
			now,
		).find((step) => step.id === "ai"),
	).toMatchObject({
		done: false,
		status: "Configured · last connection check failed",
	});

	expect(
		gettingStartedSteps(
			["ai"],
			emptyArchive,
			[],
			{
				...localAI,
				lastMcpRead: { action: "hub_briefing", at: "2030-01-01T01:10:00Z" },
			},
			1,
			now,
		).find((step) => step.id === "mcp"),
	).toMatchObject({
		done: false,
		status: "Active key issued · no successful read yet",
	});
});

it("respects parent wizard snapshot, loading suppression, skipped state, and retryable errors", () => {
	const renderCollapsedWith = (
		overrides: Partial<Parameters<typeof GettingStarted>[0]>,
	) => {
		const client = new QueryClient();
		client.setQueryData(setupQueryKey(props.userId), {
			view: null,
			suggestedRange: null,
			excludedRanges: [],
		});
		return renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<GettingStarted {...props} expanded={false} {...overrides} />
			</QueryClientProvider>,
		);
	};

	const completedWizard: WizardSnapshot = {
		enabled: false,
		goals: ["ai"],
		outcome: "completed",
		updatedAt: "2030-01-01T00:00:00Z",
		serverBacked: true,
	};
	expect(renderCollapsedWith({ wizard: completedWizard })).toBe("");

	const skippedWizard: WizardSnapshot = {
		enabled: false,
		goals: ["infrastructure"],
		outcome: "skipped",
		updatedAt: "2030-01-01T00:00:00Z",
		serverBacked: true,
	};
	const skippedHtml = renderCollapsedWith({ wizard: skippedWizard });
	expect(skippedHtml).toContain("Setup paused");
	expect(skippedHtml).toContain("Resume setup");

	// While wizard state is still loading, suppress the setup card; if loading failed, show retryable alert.
	expect(renderCollapsedWith({ wizardLoaded: false })).toBe("");
	const errorHtml = renderCollapsedWith({
		wizardLoaded: false,
		error: true,
		onRetry: () => undefined,
	});
	expect(errorHtml).toContain('role="alert"');
	expect(errorHtml).toContain("Try again");
});

it("suppresses stale or default collapsed SetupCard state when managed wizard fetch fails and restores after retry", async () => {
	const store = new Map<string, string>([
		["ancharr:getting-started:owner-test:mode", "manual"],
		["ancharr:getting-started:owner-test", JSON.stringify(["infrastructure"])],
	]);
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => {
				store.set(key, value);
			},
		},
	});

	const verifiedDocker: Provider = {
		...docker,
		reading: {
			ok: true,
			checkedAt: new Date(Date.now() - 60_000).toISOString(),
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
	};
	const client = new QueryClient();
	client.setQueryData(setupQueryKey(props.userId), {
		view: null,
		suggestedRange: null,
		excludedRanges: [],
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						view: null,
						suggestedRange: null,
						excludedRanges: [],
					}),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				),
		),
	);

	const onWizardChange = vi.fn();
	const onRetry = vi.fn();
	const renderManaged = (
		overrides: Partial<Parameters<typeof GettingStarted>[0]>,
	) => (
		<QueryClientProvider client={client}>
			<GettingStarted
				{...props}
				archive={readyArchive}
				providers={[verifiedDocker]}
				expanded={false}
				onWizardChange={onWizardChange}
				onRetry={onRetry}
				{...overrides}
			/>
		</QueryClientProvider>
	);

	// Managed initial fetch failed: Hub sets wizardLoading=false (wizardLoaded=true) and wizardError=true.
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(
			renderManaged({
				wizard: undefined,
				wizardLoaded: true,
				saving: false,
				error: true,
			}),
		);
	});

	const failedText = textOf(renderer.toJSON());
	expect(failedText).toContain("Could not load or save the setup setting");
	expect(failedText).toContain("Try again");
	expect(failedText).not.toContain("Your setup guide is complete");
	expect(failedText).not.toContain("Finish connecting your hub");
	expect(failedText).not.toContain("Setup paused");
	expect(failedText).not.toContain("steps complete");
	expect(failedText).not.toContain("Resume setup");
	expect(failedText).not.toContain("Open setup");

	// Also suppress stale server snapshot when a subsequent managed refresh fails.
	const staleSnapshot: WizardSnapshot = {
		enabled: false,
		goals: ["infrastructure"],
		outcome: "skipped",
		updatedAt: "2030-01-01T00:00:00Z",
		serverBacked: true,
	};
	await act(async () => {
		renderer.update(
			renderManaged({
				wizard: staleSnapshot,
				wizardLoaded: true,
				saving: false,
				error: true,
			}),
		);
	});
	const staleFailedText = textOf(renderer.toJSON());
	expect(staleFailedText).toContain("Could not load or save the setup setting");
	expect(staleFailedText).not.toContain("Setup paused");
	expect(staleFailedText).not.toContain("steps complete");
	expect(staleFailedText).not.toContain("Resume setup");

	// Clicking Try again invokes the managed retry handler.
	const retryButton = renderer.root
		.findAllByType("button")
		.find((btn) => btn.props.children === "Try again");
	expect(retryButton).toBeDefined();
	expect(retryButton?.props.disabled).toBe(false);
	await act(async () => {
		retryButton?.props.onClick();
	});
	expect(onRetry).toHaveBeenCalledTimes(1);

	// During retry loading, suppress the card cleanly.
	await act(async () => {
		renderer.update(
			renderManaged({
				wizard: undefined,
				wizardLoaded: false,
				saving: true,
				error: false,
			}),
		);
	});
	expect(renderer.toJSON()).toBeNull();

	// After retry succeeds with a server-backed snapshot, render the real loaded state.
	await act(async () => {
		renderer.update(
			renderManaged({
				wizard: {
					enabled: false,
					goals: ["infrastructure"],
					outcome: "skipped",
					updatedAt: "2030-01-01T00:05:00Z",
					serverBacked: true,
				},
				wizardLoaded: true,
				saving: false,
				error: false,
			}),
		);
	});
	const recoveredText = textOf(renderer.toJSON());
	expect(recoveredText).toContain("Setup paused");
	expect(recoveredText).toContain("4 of 4 steps complete");
	expect(recoveredText).toContain("Resume setup");
	expect(recoveredText).not.toContain(
		"Could not load or save the setup setting",
	);

	// Legitimate non-server-backed local fallback state still renders when loaded without error.
	await act(async () => {
		renderer.update(
			renderManaged({
				wizard: {
					enabled: true,
					goals: [],
					outcome: null,
					updatedAt: null,
					serverBacked: false,
				},
				wizardLoaded: true,
				saving: false,
				error: false,
			}),
		);
	});
	const localText = textOf(renderer.toJSON());
	expect(localText).toContain("Your setup guide is complete");
	expect(localText).toContain("4 of 4 steps complete");
	expect(localText).toContain("Resume setup");

	await act(async () => {
		renderer.unmount();
	});
	client.clear();
});

function textOf(node: unknown): string {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (node && typeof node === "object" && "children" in node)
		return textOf((node as { children?: unknown }).children);
	return "";
}

it("supports changing saved goals with validation, preserves partial AI/MCP progress on fetch error, and calls onUnauthorized on 401", async () => {
	const jsonResponse = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});

	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/setup?wizard" && init?.method === "POST") {
				const update = JSON.parse(String(init.body));
				return jsonResponse({
					enabled: true,
					goals: update.goals,
					outcome: null,
					updatedAt: "2030-01-01T00:00:00Z",
				});
			}
			if (url === "/api/ai/settings") {
				return jsonResponse({ ...localAI, source: "saved", checked: true });
			}
			if (url === "/api/agent-keys") {
				return jsonResponse({ error: "unavailable" }, 500);
			}
			return jsonResponse({
				enabled: true,
				goals: ["ai"],
				outcome: null,
				updatedAt: "2030-01-01T00:00:00Z",
			});
		},
	);
	vi.stubGlobal("fetch", fetchMock);

	const onWizardChange = vi.fn();
	const onUnauthorized = vi.fn();
	const wizard: WizardSnapshot = {
		enabled: true,
		goals: ["ai"],
		outcome: null,
		updatedAt: "2030-01-01T00:00:00Z",
		serverBacked: true,
	};

	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(
			<GettingStarted
				{...props}
				wizard={wizard}
				wizardLoaded
				onWizardChange={onWizardChange}
				onUnauthorized={onUnauthorized}
			/>,
		);
	});
	// Flush Promise.allSettled microtasks for AI/MCP progress fetch.
	await act(async () => {
		await Promise.resolve();
	});

	// AI step reflects the verified setting even though /api/agent-keys returned 500.
	const renderedText = textOf(renderer.toJSON());
	expect(renderedText).toContain("1 of 3 complete");
	expect(renderedText).toContain("AI or MCP progress is unavailable");
	expect(renderedText).toContain("Change goals");

	// Open Change goals editor and submit empty selection to verify accessible validation alert.
	const changeButton = renderer.root
		.findAllByType("button")
		.find((btn) => btn.props.children === "Change goals");
	expect(changeButton).toBeDefined();
	await act(async () => {
		changeButton?.props.onClick();
	});
	expect(textOf(renderer.toJSON())).toContain("Update my setup guide");
	expect(textOf(renderer.toJSON())).toContain("Back to checklist");

	const form = renderer.root.findByType("form");
	vi.stubGlobal(
		"FormData",
		class {
			getAll() {
				return [];
			}
		},
	);
	await act(async () => {
		form.props.onSubmit({
			preventDefault: () => undefined,
			currentTarget: {},
		});
	});
	expect(textOf(renderer.toJSON())).toContain(
		"Choose at least one goal to build your setup guide.",
	);

	vi.stubGlobal(
		"FormData",
		class {
			getAll() {
				return ["infrastructure", "ai"];
			}
		},
	);
	await act(async () => {
		form.props.onSubmit({
			preventDefault: () => undefined,
			currentTarget: {},
		});
		await Promise.resolve();
	});
	expect(onWizardChange).toHaveBeenCalledWith(
		expect.objectContaining({
			goals: ["infrastructure", "ai"],
			serverBacked: true,
		}),
	);

	// 401 from /api/agent-keys triggers onUnauthorized immediately.
	fetchMock.mockImplementationOnce(async () => jsonResponse(localAI));
	fetchMock.mockImplementationOnce(async () =>
		jsonResponse({ error: "unauthorized" }, 401),
	);
	const retryProgress = renderer.root
		.findAllByType("button")
		.find((btn) => btn.props.children === "Try again");
	expect(retryProgress).toBeDefined();
	await act(async () => {
		retryProgress?.props.onClick();
		await Promise.resolve();
	});
	expect(onUnauthorized).toHaveBeenCalledTimes(1);

	await act(async () => {
		renderer.unmount();
	});
});

it("clears stale completed outcome when standalone readWizard sees reopened guide", async () => {
	const jsonResponse = (body: unknown) =>
		new Response(JSON.stringify(body), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	const wizardResponses = [
		{
			enabled: false,
			goals: ["media"],
			outcome: "completed",
			updatedAt: "2030-01-01T00:00:00Z",
		},
		{
			enabled: false,
			goals: ["media"],
			outcome: "completed",
			updatedAt: "2030-01-01T00:01:00Z",
		},
		{
			enabled: true,
			goals: ["media"],
			outcome: null,
			updatedAt: "2030-01-01T00:05:00Z",
		},
	];
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		if (String(input) === "/api/setup?wizard") {
			return jsonResponse(wizardResponses.shift() ?? { enabled: true });
		}
		return jsonResponse({
			view: null,
			suggestedRange: null,
			excludedRanges: [],
		});
	});
	vi.stubGlobal("fetch", fetchMock);

	const client = new QueryClient();
	client.setQueryData(setupQueryKey(props.userId), {
		view: null,
		suggestedRange: null,
		excludedRanges: [],
	});

	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(
			<QueryClientProvider client={client}>
				<GettingStarted {...props} expanded={false} />
			</QueryClientProvider>,
		);
		await Promise.resolve();
	});
	// Completed outcome hides the collapsed SetupCard.
	expect(renderer.toJSON()).toBeNull();

	// Reopening via expanded toggle and returning to collapsed clears stale outcome.
	await act(async () => {
		renderer.update(
			<QueryClientProvider client={client}>
				<GettingStarted {...props} expanded />
			</QueryClientProvider>,
		);
		await Promise.resolve();
	});
	await act(async () => {
		renderer.update(
			<QueryClientProvider client={client}>
				<GettingStarted {...props} expanded={false} />
			</QueryClientProvider>,
		);
		await Promise.resolve();
	});
	expect(textOf(renderer.toJSON())).toContain("Finish connecting your hub");

	await act(async () => {
		renderer.unmount();
	});
	client.clear();
});

it("falls back to per-user localStorage goal persistence when serverBacked is false", async () => {
	const store = new Map<string, string>();
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => {
				store.set(key, value);
			},
		},
	});
	const fetchMock = vi.fn(
		async () =>
			new Response(JSON.stringify({ enabled: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetchMock);
	store.set("ancharr:getting-started:owner-test:mode", "manual");

	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(<GettingStarted {...props} expanded />);
		await Promise.resolve();
	});

	vi.stubGlobal(
		"FormData",
		class {
			getAll() {
				return ["smart"];
			}
		},
	);
	const form = renderer.root.findByType("form");
	await act(async () => {
		form.props.onSubmit({
			preventDefault: () => undefined,
			currentTarget: {},
		});
		await Promise.resolve();
	});

	expect(store.get("ancharr:getting-started:owner-test")).toBe(
		JSON.stringify(["smart"]),
	);
	expect(fetchMock).toHaveBeenCalledTimes(1);
	expect(textOf(renderer.toJSON())).toContain("Review smart home access");

	await act(async () => {
		renderer.unmount();
	});
});

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowRight,
	BookOpen,
	Box,
	Check,
	CheckCircle2,
	Circle,
	Cpu,
	House,
	KeyRound,
	Layers,
	ListChecks,
	Network,
	Plug,
	Server,
} from "lucide-react";
import {
	type ReactElement,
	type ReactNode,
	useCallback,
	useEffect,
	useState,
} from "react";
import type { Driver, Provider } from "#/lib/adapters/providers";
import { type AISettings, modelSetupState } from "#/lib/ai/settings";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import { clockSkewMs, connectionHealth } from "./connection-health";
import {
	type GettingStartedGoal,
	type GettingStartedOutcome,
	parseGettingStartedGoals,
	readWizard,
	saveWizardGoals,
	type WizardSnapshot,
} from "./getting-started-model";
import { intent, lazyScreen, SuspenseBoundary } from "./lazy-screen";
import { isOver, runStatus, whatWaits } from "./live-setup-model";
import {
	type SetupSnapshot,
	setupQuery,
	setupQueryKey,
} from "./setup-agent-client";
import { Button } from "./ui/button";

export const LiveSetup = lazyScreen(() => import("./live-setup"));

type SetupMode = "live" | "manual";

function savedMode(userId: string): SetupMode | undefined {
	try {
		const mode = window.localStorage.getItem(`${storageKey(userId)}:mode`);
		if (mode === "manual") return mode;
		// "ai" was the earlier guided path; live setup replaced it.
		if (mode === "live" || mode === "ai") return "live";
	} catch {
		// The hub still keeps the goals and proposals when storage is unavailable.
	}
}

const goalOptions = [
	{
		id: "infrastructure",
		title: "Run my home lab",
		description:
			"Inventory devices, containers, services and network connections.",
	},
	{
		id: "media",
		title: "Media and requests",
		description: "Bring together playback, downloads and media requests.",
	},
	{
		id: "smart",
		title: "Smart home",
		description: "Connect Home Assistant rooms and scenes.",
	},
	{
		id: "ai",
		title: "AI and agents",
		description: "Choose a model and issue narrowly scoped MCP keys.",
	},
] as const;

/** Existing Hub destinations used by the setup checklist. */
export type GettingStartedPage =
	| "knowledge"
	| "devices"
	| "network"
	| "containers"
	| "services"
	| "smart"
	| "media"
	| "downloads"
	| "requests"
	| "connections"
	| "ai"
	| "admin";

type Step = {
	id: string;
	title: string;
	description: string;
	icon: typeof BookOpen;
	done: boolean;
	status?: string;
	actions: { label: string; page: GettingStartedPage }[];
};

function storageKey(userId: string) {
	return `ancharr:getting-started:${userId}`;
}

const mediaDrivers: readonly Driver[] = [
	"plex",
	"tautulli",
	"jellyfin",
	"radarr",
	"sonarr",
	"lidarr",
	"bazarr",
	"prowlarr",
	"sabnzbd",
	"nzbget",
	"qbittorrent",
	"overseerr",
];

function hasNetworkProfile(inventory: KnowledgeArchive["inventory"]): boolean {
	if (inventory.domain?.trim()) return true;
	const { network } = inventory;
	if (!network) return false;
	return Boolean(
		network.subnet?.trim() ||
			network.gateway?.ip?.trim() ||
			network.gateway?.device?.trim() ||
			network.gateway?.dhcpPool?.trim() ||
			network.gateway?.portForwards?.length ||
			network.dns?.primary?.trim() ||
			network.dns?.secondary?.trim() ||
			network.dns?.provider?.trim() ||
			network.dns?.wildcardTarget?.trim() ||
			network.dns?.sslCert?.trim(),
	);
}

function readLegacyGoals(userId: string): GettingStartedGoal[] {
	try {
		return parseGettingStartedGoals(
			JSON.parse(window.localStorage.getItem(storageKey(userId)) ?? "[]"),
		);
	} catch {
		return [];
	}
}

function isValidPastTimestamp(iso: string | undefined, now: number): boolean {
	if (!iso) return false;
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) && now - parsed >= -clockSkewMs;
}

/**
 * Current working checks always count. A valid historical `lastOkAt` (or stale
 * successful reading with a non-future timestamp) counts as past setup progress
 * while latest failure/staleness stays explicit in status — never current health.
 */
function hasSetupSuccess(provider: Provider, now: number): boolean {
	const health = connectionHealth(provider, now);
	if (health.state === "ok") return true;
	if (isValidPastTimestamp(provider.lastOkAt, now)) return true;
	return (
		health.state === "stale" &&
		provider.reading?.ok === true &&
		isValidPastTimestamp(provider.reading.checkedAt, now)
	);
}

function connectionProgressStatus(
	providers: Provider[],
	now: number,
): string | undefined {
	if (!providers.length) return undefined;
	const healths = providers.map((provider) => connectionHealth(provider, now));
	if (healths.some((health) => health.state === "ok")) return undefined;
	const hadPastSuccess = providers.some((provider) =>
		hasSetupSuccess(provider, now),
	);
	if (hadPastSuccess) {
		if (healths.some((health) => health.state === "failed"))
			return "Connected earlier · last check failed";
		if (healths.some((health) => health.state === "stale"))
			return "Connected earlier · reading out of date";
		return "Connected earlier · refresh to verify current health";
	}
	if (healths.some((health) => health.state === "stale"))
		return "Saved · check time unclear or out of date";
	if (healths.some((health) => health.state === "failed"))
		return "Saved · last check failed";
	return "Saved · not checked yet";
}

function isAiStepComplete(settings: AISettings | undefined): boolean {
	if (!settings || settings.checked !== true) return false;
	const state = modelSetupState(settings);
	return state === "local-ready" || state === "cloud-ready";
}

function aiProgressStatus(
	settings: AISettings | undefined,
): string | undefined {
	if (!settings) return undefined;
	switch (modelSetupState(settings)) {
		case "local-ready":
		case "cloud-ready":
			if (settings.checked) return undefined;
			return settings.lastCheck?.ok === false
				? "Configured · last connection check failed"
				: "Configured · run a connection check in Hub AI";
		case "needs-key":
			return "Provider chosen · API key needed";
		case "needs-consent":
			return "Provider chosen · cloud consent needed";
		case "unchosen":
			return undefined;
	}
}

/** Count only enabled keys whose expiry is absent or still in the future. */
export function countActiveMcpKeys(input: unknown, now = Date.now()): number {
	if (!Array.isArray(input)) return 0;
	return input.filter((key) => {
		if (!key || typeof key !== "object") return false;
		if (!("enabled" in key) || key.enabled !== true || !("expiresAt" in key))
			return false;
		return (
			key.expiresAt === null ||
			(typeof key.expiresAt === "string" &&
				Number.isFinite(Date.parse(key.expiresAt)) &&
				Date.parse(key.expiresAt) > now)
		);
	}).length;
}

/** Build progress from populated inventory, verified/historical connection checks, AI config and MCP reads. */
export function gettingStartedSteps(
	goals: GettingStartedGoal[],
	archive: KnowledgeArchive,
	providers: Provider[],
	settings?: AISettings,
	mcpKeyCount?: number,
	now = Date.now(),
): Step[] {
	const { hosts = [], services = [] } = archive.inventory;
	const networkRecorded = hasNetworkProfile(archive.inventory);
	const connectedProviders = providers.filter((provider) =>
		hasSetupSuccess(provider, now),
	);
	const serviceProviders = providers.filter(
		(provider) =>
			provider.reading?.ok === true &&
			isValidPastTimestamp(provider.reading.checkedAt, now) &&
			provider.reading.items.some(
				(item) => item.kind === "container" || item.kind === "service",
			),
	);
	const mediaProviders = providers.filter((provider) =>
		mediaDrivers.includes(provider.driver),
	);
	const smartProviders = providers.filter(
		(provider) => provider.driver === "home-assistant",
	);
	const connectionStatus = connectionProgressStatus(providers, now);
	const hasActiveMcpKey = mcpKeyCount !== undefined && mcpKeyCount > 0;
	const hasConfirmedMcpRead = isValidPastTimestamp(
		settings?.lastMcpRead?.at,
		now,
	);
	const steps: Step[] = [
		{
			id: "knowledge",
			title: "Populate or import your knowledge base",
			description:
				"Populated inventory marks this step complete; it does not prove an import was reviewed. In Knowledge base, confirm the host, service and fact counts before merging a JSON export.",
			icon: BookOpen,
			done: hosts.length + services.length + archive.facts.length > 0,
			actions: [{ label: "Open knowledge base", page: "knowledge" }],
		},
	];
	if (goals.includes("infrastructure"))
		steps.push(
			{
				id: "devices",
				title: "Add devices and record your network",
				description:
					"Add a private device, then record its network profile. The existing guided DNS and private ingress setup remains available in Connections.",
				icon: Server,
				done: hosts.length > 0 && networkRecorded,
				status:
					hosts.length > 0 && !networkRecorded
						? "Devices recorded · network profile still needed"
						: hosts.length === 0 && networkRecorded
							? "Network recorded · add a device"
							: undefined,
				actions: [
					{ label: "Add devices", page: "devices" },
					{ label: "Review network", page: "network" },
				],
			},
			{
				id: "connections",
				title: "Choose and check provider connections",
				description:
					"Pair only what you use from Network, Home and compute, and Media groups. A saved connection is incomplete until a dated check succeeds.",
				icon: Plug,
				done: connectedProviders.length > 0,
				status: connectionStatus,
				actions: [{ label: "Open connections", page: "connections" }],
			},
			{
				id: "services",
				title: "Review containers and services",
				description:
					"Link container inventory to recognized services. Completion requires a successful dated container or service reading, not an inventory label.",
				icon: Box,
				done: serviceProviders.length > 0,
				status:
					serviceProviders.length > 0
						? connectionProgressStatus(serviceProviders, now)
						: services.length
							? "Recorded · no successful dated reading"
							: undefined,
				actions: [
					{ label: "Review containers", page: "containers" },
					{ label: "Review services", page: "services" },
				],
			},
		);
	if (goals.includes("media"))
		steps.push({
			id: "media",
			title: "Connect media, downloads and requests",
			description:
				"Review playback, downloads and requests after a successful dated reading from their provider. Inventory categories alone do not complete this step.",
			icon: Layers,
			done: mediaProviders.some((provider) => hasSetupSuccess(provider, now)),
			status: connectionProgressStatus(mediaProviders, now),
			actions: [
				{ label: "Open media", page: "media" },
				{ label: "Open downloads", page: "downloads" },
				{ label: "Review requests", page: "requests" },
			],
		});
	if (goals.includes("smart"))
		steps.push({
			id: "smart",
			title: "Review smart home access",
			description:
				"Connect Home Assistant and run a successful dated check before reviewing its rooms and scenes. Saved services do not prove connectivity.",
			icon: House,
			done: smartProviders.some((provider) => hasSetupSuccess(provider, now)),
			status: connectionProgressStatus(smartProviders, now),
			actions: [{ label: "Open smart home", page: "smart" }],
		});
	if (goals.includes("ai"))
		steps.push(
			{
				id: "ai",
				title: "Choose how Hub AI runs",
				description:
					"Review local Ollama or BYOK in Hub AI. Defaults and saved keys are choices, not proof that a model is reachable.",
				icon: Cpu,
				done: isAiStepComplete(settings),
				status: aiProgressStatus(settings),
				actions: [{ label: "Choose an AI provider", page: "ai" }],
			},
			{
				id: "mcp",
				title: "Issue a scoped MCP key and verify a read",
				description:
					"Create a named, expiring read-only key in Admin settings, then confirm a first read in Hub AI. Active keys and successful reads are tracked separately.",
				icon: KeyRound,
				done: hasActiveMcpKey && hasConfirmedMcpRead,
				status:
					hasActiveMcpKey && !hasConfirmedMcpRead
						? "Active key issued · no successful read yet"
						: !hasActiveMcpKey && hasConfirmedMcpRead
							? "Earlier read recorded · no active key"
							: undefined,
				actions: [
					{ label: "Set up scoped MCP", page: "admin" },
					{ label: "Review MCP guide", page: "ai" },
				],
			},
		);
	return steps;
}

/** Overview's way into setup. A run that is active or waiting for the owner speaks first. */
export function SetupCard({
	userId,
	title,
	detail,
	action,
	busy,
	ready = true,
	finished,
	onOpen,
	children,
}: {
	userId: string;
	/** Whether the admin's saved guide state has loaded (standalone callers default true). */
	ready?: boolean;
	/** The owner is done with this guide, or a finished run is all it has to offer. */
	finished: (completedRun: boolean) => boolean;
	title: string;
	detail: string;
	action: string;
	busy: boolean;
	onOpen: (active: boolean) => void;
	children?: ReactNode;
}): ReactElement | null {
	const cache = useQueryClient();
	const { data, isPending } = useQuery(
		setupQuery(userId, () =>
			cache.getQueryData<SetupSnapshot>(setupQueryKey(userId)),
		),
	);
	const view = data?.view;
	const waiting = view ? whatWaits(view) !== null : false;
	const active = Boolean(
		view && (!isOver(view.run) || waiting || view.run.status === "undoing"),
	);
	// Until the run and guide state are known, saying that setup is unfinished could be untrue.
	if (
		isPending ||
		!ready ||
		(!active && finished(view?.run.status === "completed"))
	)
		return children ? <>{children}</> : null;
	const status = view && active ? runStatus(view) : undefined;
	return (
		<section className="hub-card space-y-4" aria-labelledby="setup-summary">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="hub-row">
					<span className="hub-icon bg-accent text-primary">
						<ListChecks aria-hidden />
					</span>
					<div>
						<h2 id="setup-summary" className="hub-heading">
							{status
								? view?.run.status === "running"
									? `Setup is running: ${status.title}`
									: status.title.startsWith("Setup")
										? status.title
										: `Setup: ${status.title}`
								: title}
						</h2>
						<p className="hub-caption">{status?.detail ?? detail}</p>
					</div>
				</div>
				<Button
					type="button"
					variant={waiting ? "default" : "outline"}
					className="h-11"
					disabled={busy}
					{...intent(LiveSetup)}
					onClick={() => onOpen(active)}
				>
					{waiting ? "See what is open" : active ? "Open setup" : action}
					<ArrowRight aria-hidden />
				</Button>
			</div>
			{children}
		</section>
	);
}

/** Accessible, resumable admin setup guide backed by current workspace state. */
export function GettingStarted({
	userId,
	archive,
	providers,
	sample,
	isAdmin,
	expanded,
	saving,
	error,
	wizard,
	wizardLoaded = true,
	onWizardChange,
	onRetry,
	onOpen,
	onNavigate,
	onSkip,
	onFinish,
	onUnauthorized,
}: {
	userId: string;
	archive: KnowledgeArchive;
	providers: Provider[];
	sample: boolean;
	isAdmin: boolean;
	expanded: boolean;
	saving: boolean;
	error: boolean;
	wizard?: WizardSnapshot;
	wizardLoaded?: boolean;
	onWizardChange?: (snapshot: WizardSnapshot) => void;
	onRetry?: () => void;
	onOpen: () => void;
	onNavigate: (page: GettingStartedPage) => void;
	onSkip: () => void;
	onFinish: () => void;
	onUnauthorized: () => void;
}) {
	const [mode, setMode] = useState(() => savedMode(userId));
	const online = useOnlineStatus();
	function chooseMode(next: SetupMode) {
		setMode(next);
		try {
			window.localStorage.setItem(`${storageKey(userId)}:mode`, next);
		} catch {
			// The choice still works for the current visit.
		}
	}
	const managed = onWizardChange !== undefined;
	const [localGoals, setLocalGoals] = useState<GettingStartedGoal[]>(() =>
		readLegacyGoals(userId),
	);
	const [localOutcome, setLocalOutcome] =
		useState<GettingStartedOutcome | null>(null);
	const [localServerBacked, setLocalServerBacked] = useState(true);
	const [localReady, setLocalReady] = useState(false);
	const [goalsBusy, setGoalsBusy] = useState(false);
	const [goalError, setGoalError] = useState(false);
	const [editingGoals, setEditingGoals] = useState(false);
	const [goalSelectionError, setGoalSelectionError] = useState(false);
	const [settings, setSettings] = useState<AISettings>();
	const [mcpKeyCount, setMcpKeyCount] = useState<number>();
	const [progressError, setProgressError] = useState(false);
	const [progressAttempt, setProgressAttempt] = useState(0);

	const serverBacked = wizard ? wizard.serverBacked : localServerBacked;
	const goals = wizard?.serverBacked ? wizard.goals : localGoals;
	const outcome = wizard
		? wizard.serverBacked
			? wizard.outcome
			: null
		: localOutcome;
	const goalReady =
		managed || wizard !== undefined ? wizardLoaded && !error : localReady;
	// Owners who already chose goals keep their checklist; everyone else gets live setup.
	const live = mode === "live" || (!mode && !goals.length);

	const loadWizard = useCallback(async () => {
		if (sample || !isAdmin) return;
		if (managed || (error && onRetry)) {
			onRetry?.();
			return;
		}
		setLocalReady(false);
		setGoalError(false);
		try {
			const snapshot = await readWizard();
			setLocalServerBacked(snapshot.serverBacked);
			if (snapshot.serverBacked) {
				setLocalGoals(snapshot.goals);
				setLocalOutcome(snapshot.outcome);
			}
			setLocalReady(true);
		} catch (reason: unknown) {
			if (reason instanceof Response && reason.status === 401) {
				onUnauthorized();
				return;
			}
			setGoalError(true);
		}
	}, [error, isAdmin, managed, onRetry, onUnauthorized, sample]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: expanded triggers a fresh standalone wizard read when opening or collapsing the guide
	useEffect(() => {
		let active = true;
		if (sample || !isAdmin || managed) return;
		setLocalReady(false);
		setGoalError(false);
		void readWizard().then(
			(snapshot) => {
				if (!active) return;
				setLocalServerBacked(snapshot.serverBacked);
				if (snapshot.serverBacked) {
					setLocalGoals(snapshot.goals);
					setLocalOutcome(snapshot.outcome);
				}
				setLocalReady(true);
			},
			(reason: unknown) => {
				if (!active) return;
				if (reason instanceof Response && reason.status === 401) {
					onUnauthorized();
					return;
				}
				setGoalError(true);
			},
		);
		return () => {
			active = false;
		};
	}, [expanded, isAdmin, managed, onUnauthorized, sample]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: progressAttempt and expanded trigger explicit refreshes of real AI/MCP state
	useEffect(() => {
		if (sample || !isAdmin || live || !goals.includes("ai")) return;
		let active = true;
		setProgressError(false);
		void Promise.allSettled([
			sessionRequest<AISettings>("/api/ai/settings"),
			sessionRequest<{ keys: unknown[] }>("/api/agent-keys"),
		]).then(([configResult, keysResult]) => {
			if (!active) return;
			const reasons = [configResult, keysResult]
				.filter(
					(result): result is PromiseRejectedResult =>
						result.status === "rejected",
				)
				.map((result) => result.reason);
			if (
				reasons.some(
					(reason) => reason instanceof Response && reason.status === 401,
				)
			) {
				onUnauthorized();
				return;
			}
			if (configResult.status === "fulfilled") setSettings(configResult.value);
			if (keysResult.status === "fulfilled")
				setMcpKeyCount(countActiveMcpKeys(keysResult.value.keys));
			if (reasons.length > 0) setProgressError(true);
		});
		return () => {
			active = false;
		};
	}, [expanded, goals, isAdmin, live, onUnauthorized, progressAttempt, sample]);

	if (sample || !isAdmin) return null;

	const busy = saving || goalsBusy || !online;
	async function chooseGoals(selected: GettingStartedGoal[]) {
		if (!goalReady || busy) return;
		setGoalsBusy(true);
		setGoalError(false);
		setGoalSelectionError(false);
		try {
			if (serverBacked) {
				const snapshot = await saveWizardGoals(selected);
				if (!snapshot.serverBacked) throw new Error("Invalid setup response");
				setLocalGoals(snapshot.goals);
				setLocalOutcome(snapshot.outcome);
				onWizardChange?.(snapshot);
			} else {
				setLocalGoals(selected);
				try {
					window.localStorage.setItem(
						storageKey(userId),
						JSON.stringify(selected),
					);
				} catch {
					// The in-memory checklist still works when browser storage is blocked.
				}
			}
			setEditingGoals(false);
		} catch (reason) {
			if (reason instanceof Response && reason.status === 401) {
				onUnauthorized();
				return;
			}
			setGoalError(true);
		} finally {
			setGoalsBusy(false);
		}
	}

	const steps = gettingStartedSteps(
		goals,
		archive,
		providers,
		settings,
		mcpKeyCount,
	);
	const complete = steps.filter((step) => step.done).length;
	const next = steps.find((step) => !step.done);
	const canRetry = goalError || (error && Boolean(onRetry));
	const feedback = (error || goalError) && (
		<div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
			<p className="text-(--ancharr-warning)">
				Could not load or save the setup setting. Check your connection and try
				again.
			</p>
			{canRetry && (
				<Button
					type="button"
					variant="outline"
					size="sm"
					className="h-9"
					disabled={busy}
					onClick={() => void loadWizard()}
				>
					Try again
				</Button>
			)}
		</div>
	);

	if (!expanded)
		return (
			<SetupCard
				userId={userId}
				busy={busy}
				ready={wizardLoaded && !error && !goalError}
				finished={(completedRun) =>
					outcome === "completed" || (live && completedRun)
				}
				onOpen={(active) => {
					// A run in progress opens where it is, even for owners on the checklist.
					if (active) chooseMode("live");
					onOpen();
				}}
				title={
					outcome === "skipped"
						? "Setup paused"
						: !live && goals.length > 0 && complete === steps.length
							? "Your setup guide is complete"
							: "Finish connecting your hub"
				}
				detail={
					live
						? "Let Ancharr find, connect and document your network, or see how far it got."
						: goals.length
							? `${complete} of ${steps.length} steps complete · Progress comes from your saved hub state.`
							: "Choose your goals, or let Ancharr set itself up."
				}
				action={goals.length || mode ? "Resume setup" : "Open setup"}
			>
				{feedback}
			</SetupCard>
		);

	const switchMode = (
		<Button
			type="button"
			variant="outline"
			className="h-11"
			disabled={busy}
			onClick={() => chooseMode(live ? "manual" : "live")}
		>
			{live ? "Set up by hand" : "Set up automatically"}
		</Button>
	);
	const skip = (
		<Button
			type="button"
			variant="ghost"
			className="h-11"
			disabled={busy}
			onClick={onSkip}
		>
			Skip for now
		</Button>
	);

	if (live)
		return (
			<div className="setup-guide space-y-4 md:space-y-5">
				{feedback}
				<SuspenseBoundary
					fallback={
						<section className="hub-card" aria-busy="true" aria-live="polite">
							<p className="hub-caption">Loading setup…</p>
						</section>
					}
				>
					<LiveSetup
						userId={userId}
						saving={busy}
						onFinish={onFinish}
						onUnauthorized={onUnauthorized}
						exits={
							<>
								{switchMode}
								{skip}
							</>
						}
					/>
				</SuspenseBoundary>
			</div>
		);

	if (!goals.length || editingGoals)
		return (
			<section
				className="setup-guide hub-card mx-auto max-w-3xl space-y-6"
				aria-busy={busy}
			>
				<header className="space-y-2">
					<p className="auth-eyebrow">Your hub, your priorities</p>
					<h1 className="hub-title">What would you like to set up?</h1>
					<p className="text-sm leading-6 text-(--ancharr-secondary)">
						Choose one or more goals. We’ll make a checklist you can skip, leave
						and resume without losing your saved work.
					</p>
				</header>
				<form
					className="space-y-5"
					onSubmit={(event) => {
						event.preventDefault();
						const selected = parseGettingStartedGoals(
							new FormData(event.currentTarget).getAll("goal"),
						);
						if (!selected.length) {
							setGoalSelectionError(true);
							return;
						}
						setGoalSelectionError(false);
						void chooseGoals(selected);
					}}
				>
					<fieldset className="space-y-3">
						<legend className="sr-only">Setup goals</legend>
						{goalOptions.map((goal) => (
							<label
								key={goal.id}
								className="flex min-h-16 cursor-pointer items-start gap-3 rounded-xl border bg-background p-4 has-checked:border-primary has-checked:bg-accent"
							>
								<input
									type="checkbox"
									name="goal"
									value={goal.id}
									defaultChecked={goals.includes(goal.id)}
									onChange={() => setGoalSelectionError(false)}
									className="mt-1 size-4 accent-primary"
								/>
								<span>
									<strong className="block">{goal.title}</strong>
									<span className="hub-caption mt-1 block">
										{goal.description}
									</span>
								</span>
							</label>
						))}
					</fieldset>
					{goalSelectionError && (
						<p role="alert" className="text-sm text-(--ancharr-warning)">
							Choose at least one goal to build your setup guide.
						</p>
					)}
					{feedback}
					<div className="flex flex-wrap gap-3">
						<Button
							type="submit"
							className="h-11"
							disabled={!goalReady || busy}
						>
							{editingGoals ? "Update my setup guide" : "Create my setup guide"}{" "}
							<ArrowRight aria-hidden />
						</Button>
						<div className="flex flex-wrap gap-2">
							{editingGoals && (
								<Button
									type="button"
									variant="outline"
									className="h-11"
									disabled={busy}
									onClick={() => {
										setEditingGoals(false);
										setGoalSelectionError(false);
									}}
								>
									Back to checklist
								</Button>
							)}
							{switchMode}
							{skip}
						</div>
					</div>
				</form>
			</section>
		);

	return (
		<section className="setup-guide hub-card space-y-5" aria-busy={busy}>
			<header className="flex flex-wrap items-start justify-between gap-3">
				<div className="space-y-2">
					<p className="auth-eyebrow">Getting started</p>
					<h1 className="hub-title">Connect your hub, one step at a time</h1>
					<p className="max-w-2xl text-sm leading-6 text-(--ancharr-secondary)">
						Your progress updates from saved inventory, connections, AI choices
						and MCP keys. Leave at any time and resume from Overview.
					</p>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button
						type="button"
						variant="outline"
						className="h-11"
						disabled={busy}
						onClick={() => {
							setEditingGoals(true);
							setGoalSelectionError(false);
						}}
					>
						Change goals
					</Button>
					{switchMode}
					{skip}
				</div>
			</header>
			<div className="space-y-2">
				<div className="flex items-center justify-between gap-3 text-sm">
					<strong>Setup progress</strong>
					<span aria-live="polite">
						{complete} of {steps.length} complete
					</span>
				</div>
				<progress
					className="hub-progress"
					max={steps.length}
					value={complete}
					aria-label="Setup progress"
				/>
			</div>
			{progressError && (
				<div className="flex flex-wrap items-center gap-3 text-sm">
					<output className="block text-(--ancharr-warning)">
						AI or MCP progress is unavailable. Open those steps to review their
						current settings.
					</output>
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="h-11"
						onClick={() => setProgressAttempt((count) => count + 1)}
					>
						Try again
					</Button>
				</div>
			)}
			{feedback}
			{next && (
				<Button
					type="button"
					className="h-11"
					onClick={() => onNavigate(next.actions[0].page)}
				>
					Continue: {next.actions[0].label} <ArrowRight aria-hidden />
				</Button>
			)}
			<ol className="grid list-none gap-3 p-0 lg:grid-cols-2">
				{steps.map((step) => {
					const Icon = step.icon;
					return (
						<li
							key={step.id}
							className="rounded-xl border bg-background p-4 space-y-3"
						>
							<div className="flex items-start gap-3">
								<span className="hub-icon shrink-0 bg-accent text-primary">
									<Icon aria-hidden />
								</span>
								<div className="min-w-0 flex-1">
									<h2 className="font-semibold">{step.title}</h2>
									<p className="hub-caption mt-1">{step.description}</p>
									{step.status && (
										<p className="hub-caption mt-1 text-(--ancharr-warning)">
											{step.status}
										</p>
									)}
								</div>
								{step.done ? (
									<CheckCircle2
										className="size-5 shrink-0 text-primary"
										aria-label="Complete"
									/>
								) : (
									<Circle
										className="size-5 shrink-0 text-muted-foreground"
										aria-label={step.status ?? "Not complete"}
									/>
								)}
							</div>
							<div className="flex flex-wrap gap-2">
								{step.actions.map((action) => (
									<Button
										key={action.page}
										type="button"
										variant="outline"
										className="h-11"
										onClick={() => onNavigate(action.page)}
									>
										{action.label}
									</Button>
								))}
							</div>
						</li>
					);
				})}
			</ol>
			<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-background p-4">
				<div className="flex items-start gap-3">
					<span className="hub-icon shrink-0 bg-accent text-primary">
						<KeyRound aria-hidden />
					</span>
					<div className="min-w-0">
						<h2 className="font-semibold">Optional: Sign-in methods</h2>
						<p className="hub-caption mt-1">
							Optional: let people sign in with Google, GitHub or an e-mail
							link. Your password keeps working.
						</p>
					</div>
				</div>
				<Button
					type="button"
					variant="outline"
					className="h-11"
					onClick={() => onNavigate("admin")}
				>
					Open sign-in settings
				</Button>
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<Button
					type="button"
					variant={next ? "outline" : "default"}
					className="h-11"
					disabled={busy}
					onClick={onFinish}
				>
					Finish setup <Check aria-hidden />
				</Button>
				<p className="hub-caption">
					Finish records a completed guide. Skip leaves it paused for later.
				</p>
			</div>
			<div className="flex items-center gap-2 text-sm text-(--ancharr-secondary)">
				<Network aria-hidden className="size-4" />
				Need the network wizard? Open Connections and select Run network setup
				again.
			</div>
		</section>
	);
}

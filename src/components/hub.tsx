import { useHotkey } from "@tanstack/react-hotkeys";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Bell,
	BookOpen,
	Box,
	ChevronRight,
	Cpu,
	Download,
	House,
	Layers,
	Lightbulb,
	LogIn,
	Menu,
	MonitorPlay,
	Network,
	Plug,
	Plus,
	Search,
	Server,
	Settings,
	ShieldCheck,
	X,
} from "lucide-react";
import { Dialog } from "radix-ui";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { type AuthSession, authClient } from "#/lib/auth-client";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import {
	WorkspaceUnauthorizedError,
	workspaceSnapshotQuery,
} from "#/lib/kb/workspace-query";
import { sessionRequest } from "#/lib/owner-request";
import { clearBrowserPush, sessionConfirmedSignedOut } from "#/lib/push-client";
import { AccountSettings } from "./account-settings";
import { AddDevice } from "./add-device";
import { AddService } from "./add-service";
import { AgentKeys } from "./agent-keys";
import { AuthScreen } from "./auth-screen";
import {
	Connections,
	ProviderReadings,
	providersQueryKey,
	providersQueryRoot,
	useConnections,
} from "./connections";
import { ContainerInventory } from "./container-inventory";
import type { ServiceSuggestion } from "./container-inventory-model";
import {
	DeviceDetail,
	type DeviceDetailSource,
	deviceDetailHash,
	parseDevicesHash,
} from "./device-detail";
import {
	type HubHost,
	type HubService,
	needsAttention,
	sampleArchive,
} from "./hub-data";
import { NowPlaying, Queue, RequestReview } from "./hub-media";
import {
	Details,
	type Fields,
	type Inspect,
	ServiceTile,
	StoragePanel,
	Traffic,
} from "./hub-panels";
import { InventoryTable } from "./inventory-table";
import { KnowledgeExplorer } from "./knowledge-explorer";
import { MediaRequests } from "./media-requests";
import { NetworkProfileSetup } from "./network-profile";
import { NetworkTopology } from "./network-topology";
import { NotificationCenter } from "./notifications";
import { RouteSetup } from "./route-setup";
import type { RouteTarget } from "./route-setup-plan";
import { SmartHome } from "./smart-home";
import { TailscaleTagging } from "./tailscale-tagging";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { UserAdmin } from "./user-admin";

const pages = {
	overview: ["Overview", House],
	devices: ["Devices", Server],
	network: ["Network", Network],
	containers: ["Containers", Box],
	services: ["Services", Layers],
	smart: ["Smart home", Lightbulb],
	media: ["Media", MonitorPlay],
	downloads: ["Downloads", Download],
	requests: ["Requests", Bell],
	knowledge: ["Knowledge base", BookOpen],
	connections: ["Connections", Plug],
	ai: ["Hub AI and MCP", Cpu],
	settings: ["Account", Settings],
	admin: ["Admin settings", ShieldCheck],
	more: ["More", Menu],
} as const;

type Page = keyof typeof pages;
const desktop = Object.keys(pages).filter(
	(name): name is Page => name !== "more",
);
const tabs: Page[] = ["overview", "media", "downloads", "network", "more"];
const HubAI = lazy(() =>
	import("./hub-ai").then((module) => ({
		default: module.HubAI,
	})),
);
const ServiceHostChart = lazy(() =>
	import("./service-host-chart").then((module) => ({
		default: module.ServiceHostChart,
	})),
);

type Panel =
	| "search"
	| "notifications"
	| "add"
	| "add-service"
	| { title: string; addService: ServiceSuggestion }
	| { title: string; addServiceHostId: string }
	| {
			title: string;
			fields: Fields;
			route?: RouteTarget;
			tagNasHost?: HubHost;
	  }
	| { title: string; tagNas: HubHost }
	| { title: string; routeSetup: RouteTarget | undefined };

function Logo() {
	return (
		<img
			src="/brand/ancharr-logo-inverse.svg"
			alt="Ancharr"
			width="136"
			height="25"
			className="w-[136px]"
		/>
	);
}

function AuthLoading({
	error,
	onRetry,
}: {
	error?: string;
	onRetry?: () => void;
}) {
	return (
		<main className="auth-shell auth-loading" aria-live="polite">
			<img
				src="/brand/ancharr-logo-inverse.svg"
				alt="Ancharr"
				width="160"
				height="30"
			/>
			<p>{error || "Opening your workspace…"}</p>
			{onRetry && (
				<Button variant="outline" className="h-11" onClick={onRetry}>
					Try again
				</Button>
			)}
		</main>
	);
}

/** Private records and sample interactions are discarded when switching workspaces. */
export function Hub() {
	const sessionState = authClient.useSession();
	const { data: session, isPending, refetch } = sessionState;
	const signedOutConfirmed = sessionConfirmedSignedOut(sessionState);
	const queryClient = useQueryClient();
	const [needsSetup, setNeedsSetup] = useState<boolean>();
	const [localSetup, setLocalSetup] = useState(false);
	const [setupError, setSetupError] = useState("");
	const [showSample, setShowSample] = useState(false);
	const userId = session?.user.id;
	const archiveQuery = useQuery({
		...workspaceSnapshotQuery(userId ?? "signed-out"),
		enabled: !!userId && !showSample,
	});
	// Both sides are undefined while signed out; never read an archive then.
	const archive =
		userId && archiveQuery.data?.userId === userId
			? archiveQuery.data.archive
			: undefined;
	const archiveError =
		archiveQuery.error instanceof WorkspaceUnauthorizedError
			? ""
			: archiveQuery.isError
				? "Could not load your private knowledge base. Check hub health and try again."
				: "";
	const activeUserId = useRef(userId);
	const previousSessionUserId = useRef(userId);
	activeUserId.current = userId;

	const loadSetup = useCallback(async () => {
		setSetupError("");
		try {
			const response = await fetch("/api/setup", {
				credentials: "same-origin",
				cache: "no-store",
				redirect: "error",
			});
			if (!response.ok) throw response;
			const body: unknown = await response.json();
			if (
				!body ||
				typeof body !== "object" ||
				!("needsSetup" in body) ||
				typeof body.needsSetup !== "boolean"
			)
				throw new Error("Invalid setup response");
			setLocalSetup("localSetup" in body && body.localSetup === true);
			setNeedsSetup(body.needsSetup);
		} catch {
			setSetupError(
				"Could not check owner setup. Make sure the hub is running, then try again.",
			);
		}
	}, []);
	useEffect(() => {
		void loadSetup();
	}, [loadSetup]);

	const removeArchive = useCallback(
		async (id: string) => {
			const archiveKey = workspaceSnapshotQuery(id).queryKey;
			const providerKey = providersQueryKey(id);
			await Promise.all([
				queryClient.cancelQueries({ queryKey: archiveKey }),
				queryClient.cancelQueries({ queryKey: providerKey }),
			]);
			queryClient.removeQueries({ queryKey: archiveKey });
			queryClient.removeQueries({ queryKey: providerKey });
		},
		[queryClient],
	);
	const expireSession = useCallback(() => {
		setShowSample(false);
		void (async () => {
			if (userId) await removeArchive(userId);
			queryClient.removeQueries({ queryKey: providersQueryRoot });
			await clearBrowserPush().catch(() => undefined);
			await authClient.signOut();
			await refetch();
		})();
	}, [userId, removeArchive, queryClient, refetch]);

	useEffect(() => {
		if (archiveQuery.error instanceof WorkspaceUnauthorizedError)
			expireSession();
	}, [archiveQuery.error, expireSession]);

	// A subscription left by a session that expired while the browser was closed.
	useEffect(() => {
		if (signedOutConfirmed) void clearBrowserPush().catch(() => undefined);
	}, [signedOutConfirmed]);

	useEffect(() => {
		const previous = previousSessionUserId.current;
		if (previous && previous !== userId) {
			void removeArchive(previous);
			void clearBrowserPush().catch(() => undefined);
		}
		previousSessionUserId.current = userId;
	}, [userId, removeArchive]);

	const refreshArchive = useCallback(async () => {
		if (userId) await archiveQuery.refetch();
	}, [userId, archiveQuery.refetch]);

	const updateArchive = useCallback(
		(next: KnowledgeArchive) => {
			if (userId && activeUserId.current === userId)
				queryClient.setQueryData(workspaceSnapshotQuery(userId).queryKey, {
					userId,
					archive: next,
				});
		},
		[userId, queryClient],
	);

	async function signOut() {
		if (userId) await removeArchive(userId);
		queryClient.removeQueries({ queryKey: providersQueryRoot });
		await clearBrowserPush().catch(() => undefined);
		const result = await authClient.signOut();
		if (result.error) throw new Error(result.error.message);
		setShowSample(false);
		await refetch();
	}

	if (isPending || (needsSetup === undefined && !setupError))
		return <AuthLoading />;
	if (setupError && needsSetup === undefined)
		return <AuthLoading error={setupError} onRetry={() => void loadSetup()} />;
	if (!session && !showSample)
		return (
			<AuthScreen
				needsSetup={needsSetup ?? false}
				localSetup={localSetup}
				onSample={() => setShowSample(true)}
				onSetupComplete={() => {
					window.location.hash = "welcome";
					setNeedsSetup(false);
				}}
			/>
		);
	const workspaceArchive = showSample ? (archive ?? sampleArchive) : archive;
	if (!workspaceArchive)
		return (
			<AuthLoading
				error={archiveError || undefined}
				onRetry={archiveError ? () => void refreshArchive() : undefined}
			/>
		);

	return (
		<Workspace
			key={`${session?.user.id ?? "signed-out"}:${showSample ? "sample" : "private"}`}
			session={session ?? undefined}
			privateArchive={workspaceArchive}
			sample={showSample}
			onSample={setShowSample}
			onArchive={updateArchive}
			refreshArchive={refreshArchive}
			onUnauthorized={expireSession}
			onSignOut={signOut}
		/>
	);
}

export function HubAIView({
	sample,
	signedIn,
	isAdmin,
	onSample,
	onKnowledge,
	onApproved,
	onUnauthorized,
}: {
	sample: boolean;
	signedIn: boolean;
	isAdmin: boolean;
	onSample: (show: boolean) => void;
	onKnowledge: () => void;
	onApproved: () => Promise<void>;
	onUnauthorized: () => void;
}) {
	if (sample)
		return (
			<section className="hub-card max-w-2xl space-y-4">
				<h1 className="hub-title">Hub AI</h1>
				<p className="text-(--ancharr-secondary)">
					Hub AI works with your private knowledge base and providers. This
					sample contains example inventory only.
				</p>
				<Button className="h-11" onClick={() => onSample(false)}>
					{signedIn ? "Return to my hub" : "Sign in to your hub"}
				</Button>
			</section>
		);
	if (!isAdmin)
		return (
			<section className="hub-card">
				<h1 className="hub-heading">Hub AI</h1>
				<p className="hub-caption">Administrator access is required.</p>
			</section>
		);
	return (
		<Suspense
			fallback={
				<section className="hub-card" aria-busy="true" aria-live="polite">
					<p className="hub-caption">Loading Hub AI…</p>
				</section>
			}
		>
			<HubAI
				onKnowledge={onKnowledge}
				onApproved={onApproved}
				onUnauthorized={onUnauthorized}
			/>
		</Suspense>
	);
}

function Workspace({
	session,
	privateArchive,
	sample,
	onSample,
	onArchive,
	refreshArchive,
	onUnauthorized,
	onSignOut,
}: {
	session?: AuthSession;
	privateArchive: KnowledgeArchive;
	sample: boolean;
	onSample: (show: boolean) => void;
	onArchive: (archive: KnowledgeArchive) => void;
	refreshArchive: () => Promise<void>;
	onUnauthorized: () => void;
	onSignOut: () => Promise<void>;
}) {
	const [page, setPage] = useState<Page>("overview");
	const [welcome, setWelcome] = useState(false);
	const [selectedDeviceId, setSelectedDeviceId] = useState<string>();
	const [deviceSource, setDeviceSource] =
		useState<DeviceDetailSource>("devices");
	const [sampleData, setSampleData] = useState(sampleArchive);
	const [panel, setPanel] = useState<Panel>();
	const [query, setQuery] = useState("");
	const [paused, setPaused] = useState<string[]>([]);
	const [approved, setApproved] = useState(false);
	const main = useRef<HTMLElement>(null);
	const { inventory, facts } = sample ? sampleData : privateArchive;
	const { hosts = [], services = [], network, domain } = inventory;
	const warnings = hosts.filter(needsAttention);
	const primary =
		warnings[0] ??
		hosts.find((host) => host.drives?.length || host.volumes?.length) ??
		hosts[0];
	const containers = services.filter((service) => service.container);
	const owner = session?.user.name || inventory.owner || "Owner";
	const isAdmin =
		session?.user.role?.split(",").some((role) => role.trim() === "admin") ??
		false;
	const connections = useConnections({
		userId: session?.user.id,
		sample,
		isAdmin,
		onUnauthorized,
	});
	const manageConnections = isAdmin ? () => go("connections") : undefined;
	const canPreviewRoutes =
		!sample &&
		isAdmin &&
		connections.providers.some((item) =>
			["technitium", "pihole"].includes(item.driver),
		);
	const navigation = desktop.filter(
		(name) =>
			(!sample ||
				(name !== "settings" && name !== "admin" && name !== "connections")) &&
			(name !== "admin" || isAdmin) &&
			(name !== "connections" || isAdmin) &&
			(sample || name !== "ai" || isAdmin),
	);
	const title = pages[page][0];

	useHotkey(
		"Mod+K",
		() => {
			setPanel((previous) => (previous === "add" ? previous : "search"));
			setQuery("");
		},
		{ meta: { name: "Search dashboard", group: "Workspace" } },
	);
	useHotkey("Mod+Shift+A", () => setPanel("add"), {
		enabled: (sample || isAdmin) && (page === "overview" || page === "devices"),
		meta: { name: "Add device", group: "Workspace" },
	});

	useEffect(() => {
		function navigate() {
			const hash = window.location.hash.slice(1);
			const onboarding = hash === "welcome" && isAdmin && !sample;
			setWelcome(onboarding);
			const deviceRoute = parseDevicesHash(hash);
			if (onboarding) {
				setPage("connections");
				setPanel(undefined);
				window.scrollTo(0, 0);
				return;
			}
			if (deviceRoute.isDevices) {
				setPage("devices");
				setSelectedDeviceId(deviceRoute.deviceId);
				setDeviceSource(deviceRoute.from ?? "devices");
			} else {
				const next =
					[...desktop, "more" as const].find((name) => name === hash) ??
					"overview";
				setPage(next);
				setSelectedDeviceId(undefined);
				setDeviceSource("devices");
			}
			setPanel(undefined);
			window.scrollTo(0, 0);
		}
		navigate();
		window.addEventListener("hashchange", navigate);
		return () => window.removeEventListener("hashchange", navigate);
	}, [isAdmin, sample]);

	const [wizardError, setWizardError] = useState(false);
	const [savingWizard, setSavingWizard] = useState(false);
	useEffect(() => {
		if (sample || !isAdmin || window.location.hash === "#welcome") return;
		let cancelled = false;
		void sessionRequest<{ enabled: boolean }>("/api/setup?wizard").then(
			({ enabled }) => {
				if (!cancelled && enabled) window.location.hash = "welcome";
			},
			() => {
				if (!cancelled) setWizardError(true);
			},
		);
		return () => {
			cancelled = true;
		};
	}, [isAdmin, sample]);

	async function toggleWizard(enabled: boolean) {
		if (savingWizard) return;
		setSavingWizard(true);
		setWizardError(false);
		try {
			const result = await sessionRequest<{ enabled: boolean }>(
				"/api/setup?wizard",
				{ enabled },
			);
			if (result.enabled !== enabled) throw new Error();
			if (enabled) window.location.hash = "welcome";
			else go("overview");
		} catch {
			setWizardError(true);
		} finally {
			setSavingWizard(false);
		}
	}

	function go(next: Page) {
		setPanel(undefined);
		setSelectedDeviceId(undefined);
		setDeviceSource("devices");
		window.location.hash = next;
		window.scrollTo(0, 0);
		main.current?.focus({ preventScroll: true });
	}

	const inspect: Inspect = (title, fields) => setPanel({ title, fields });
	function device(h: HubHost, explicitFrom?: DeviceDetailSource) {
		const source: DeviceDetailSource =
			explicitFrom ??
			(page === "overview"
				? "overview"
				: page === "network"
					? "network"
					: "devices");
		setPanel(undefined);
		setPage("devices");
		setSelectedDeviceId(h.id);
		setDeviceSource(source);
		window.location.hash = deviceDetailHash(h.id, source);
		window.scrollTo(0, 0);
		main.current?.focus({ preventScroll: true });
	}
	function service(s: HubService) {
		setPanel({
			title: s.name,
			route:
				!sample && isAdmin
					? { targetType: "service", targetId: s.id }
					: undefined,
			fields: [
				["Category", s.category],
				["Host", hosts.find((h) => h.id === s.host)?.name],
				["Endpoint", `${s.ip}:${s.port}`],
				["Address", s.url],
				["Container", s.container],
				["Notes", s.desc],
				["Monitoring", sample ? "Online · example" : "Inventory only"],
			],
		});
	}

	function navItem(name: Page, mobile = false) {
		const [label, Icon] = pages[name];
		const active = page === name || (name === "more" && !tabs.includes(page));
		return (
			<button
				type="button"
				key={name}
				aria-current={active ? "page" : undefined}
				onClick={() => go(name)}
			>
				<Icon aria-hidden />
				{mobile && name === "overview"
					? "Home"
					: mobile && name === "downloads"
						? "Queue"
						: label}
			</button>
		);
	}

	function searchResults() {
		const matches = [
			...navigation.map((name) => ({
				label: pages[name][0],
				type: "View",
				action: () => go(name),
			})),
			...hosts.map((h) => ({
				label: h.name,
				type: h.ip,
				action: () => device(h),
			})),
			...services.map((s) => ({
				label: s.name,
				type: s.domain || s.ip,
				action: () => service(s),
			})),
			...facts.map((f) => ({
				label: f.title,
				type: f.category,
				action: () =>
					inspect(f.title, [
						["Summary", f.summary],
						["Details", f.content],
						["Source", f.source],
					]),
			})),
		].filter((entry) =>
			`${entry.label} ${entry.type}`
				.toLowerCase()
				.includes(query.toLowerCase().trim()),
		);
		return (
			<>
				<Input
					type="search"
					aria-label="Search dashboard"
					className="my-3 h-11"
					value={query}
					placeholder="Search devices, services and notes"
					onChange={(e) => setQuery(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") matches[0]?.action();
					}}
				/>
				{!matches.length && (
					<p className="hub-caption">No results for this search.</p>
				)}
				{matches.map((row) => (
					<button
						type="button"
						key={row.label + row.type}
						className="hub-row w-full justify-between"
						onClick={row.action}
					>
						{row.label}
						<span className="hub-caption">{row.type}</span>
					</button>
				))}
			</>
		);
	}

	const addButton = (
		<Button
			className="hub-add"
			aria-keyshortcuts="Meta+Shift+A Control+Shift+A"
			onClick={() => setPanel("add")}
		>
			<Plus aria-hidden />
			Add device
		</Button>
	);
	const queueProps = {
		approved,
		paused,
		inspect,
		toggle: (item: string) =>
			setPaused((items) =>
				items.includes(item)
					? items.filter((x) => x !== item)
					: [...items, item],
			),
	};
	const networkCard = (
		<section className="hub-card">
			<h2 className="hub-heading">Local network</h2>
			<Details
				fields={[
					["Domain", domain],
					["Subnet", network?.subnet],
					["Gateway", network?.gateway?.ip],
					["DHCP range", network?.gateway?.dhcpPool],
					["Primary DNS", network?.dns?.primary],
					["Private ingress", network?.dns?.wildcardTarget],
				]}
			/>
			{!sample && isAdmin && (!domain || !network?.dns?.wildcardTarget) ? (
				<NetworkProfileSetup
					recordedZone={domain || undefined}
					onSaved={refreshArchive}
					onUnauthorized={onUnauthorized}
				/>
			) : (
				!network && <p className="hub-caption">No network profile recorded.</p>
			)}
		</section>
	);

	function serviceGrid(items: HubService[], overview = false) {
		return (
			<section className={overview ? "hub-card hub-services" : "hub-card"}>
				<header className="flex items-center justify-between">
					<h2 className="hub-heading">
						{page === "containers" ? "Docker inventory" : "Services"}
					</h2>
					{overview ? (
						<button
							type="button"
							className="hub-link"
							onClick={() => go("services")}
						>
							View all
						</button>
					) : (
						<span className="hub-caption">{items.length} items</span>
					)}
				</header>
				<div className={overview ? "service-grid" : "service-grid all"}>
					{items.map((s) => (
						<ServiceTile
							key={s.id}
							service={s}
							container={page === "containers"}
							sample={sample}
							select={service}
						/>
					))}
				</div>
				{!items.length && (
					<p className="hub-caption">No matching services recorded.</p>
				)}
			</section>
		);
	}

	function devices() {
		return (
			<section className="hub-card">
				<header className="flex items-center justify-between">
					<h2 className="hub-heading">Managed devices</h2>
					<span className="hub-caption">
						{hosts.length} {hosts.length === 1 ? "item" : "items"}
					</span>
				</header>
				{!hosts.length && (
					<p className="hub-caption">
						Import a knowledge base or preview your first device.
					</p>
				)}
				{hosts.map((h) => (
					<button
						type="button"
						key={h.id}
						className="hub-row w-full gap-3 border-b py-3 last:border-b-0"
						onClick={() => device(h)}
					>
						<span className="hub-icon text-primary">
							<Server aria-hidden />
						</span>
						<span className="min-w-0 flex-1">
							<strong className="block truncate">{h.name}</strong>
							<span className="hub-caption">{h.ip}</span>
						</span>
						<span className="hub-caption hidden w-2/5 truncate md:block">
							{h.role}
						</span>
						<span
							className={needsAttention(h) ? "hub-status warn" : "hub-status"}
						>
							{h.status ?? "Recorded"}
						</span>
						<ChevronRight
							aria-hidden
							className="size-4 text-muted-foreground"
						/>
					</button>
				))}
			</section>
		);
	}

	const storage = primary ? (
		<StoragePanel
			host={primary}
			sample={sample}
			inspect={inspect}
			select={device}
		/>
	) : (
		devices()
	);
	const mediaServices = services.filter((s) =>
		/media|download|automation|request/i.test(s.category),
	);
	const mediaPage =
		page === "downloads" || page === "media" || page === "requests";

	function content() {
		switch (page) {
			case "knowledge":
				return (
					<KnowledgeExplorer
						archive={sample ? sampleData : privateArchive}
						sample={sample}
						canManage={isAdmin}
						onArchive={onArchive}
						onUnauthorized={onUnauthorized}
					/>
				);
			case "connections":
				if (sample)
					return (
						<section className="hub-card space-y-3">
							<h2 className="hub-heading">Private workspace required</h2>
							<p className="hub-caption">
								Provider connections are managed in your private workspace.
							</p>
							<Button className="h-11" onClick={() => onSample(false)}>
								{session ? "Return to my hub" : "Sign in to your hub"}
							</Button>
						</section>
					);
				if (!session || !isAdmin)
					return (
						<section className="hub-card space-y-2">
							<h2 className="hub-heading">Administrator access required</h2>
							<p className="hub-caption">
								Only hub administrators can pair, edit, or check providers.
							</p>
						</section>
					);
				return (
					<>
						{wizardError && (
							<p role="alert">
								Could not confirm the setup setting. Check your connection and
								try again.
							</p>
						)}
						{!welcome && (
							<Button
								type="button"
								variant="outline"
								disabled={savingWizard}
								onClick={() => void toggleWizard(true)}
							>
								Run network setup again
							</Button>
						)}
						<Connections
							model={connections}
							onboarding={
								welcome
									? {
											network: networkCard,
											finish: () => void toggleWizard(false),
										}
									: undefined
							}
						/>
					</>
				);
			case "ai":
				return (
					<HubAIView
						sample={sample}
						signedIn={!!session}
						isAdmin={isAdmin}
						onSample={onSample}
						onKnowledge={() => go("knowledge")}
						onApproved={refreshArchive}
						onUnauthorized={onUnauthorized}
					/>
				);
			case "settings":
				return !sample && session ? (
					<AccountSettings
						session={session}
						onSignOut={onSignOut}
						onViewSample={() => {
							window.location.hash = "overview";
							onSample(true);
						}}
					/>
				) : (
					<section className="hub-card space-y-3">
						<h1 className="hub-title">Account</h1>
						<p className="hub-caption">
							{session
								? "Return to your private workspace to manage account security."
								: "Sign in to manage your private account and security settings."}
						</p>
						<Button className="h-11" onClick={() => onSample(false)}>
							{session ? "Return to my hub" : "Sign in"}
						</Button>
					</section>
				);
			case "admin":
				if (sample)
					return (
						<section className="hub-card space-y-3">
							<h1 className="hub-title">Admin settings</h1>
							<p className="hub-caption">
								Administration is available in your private workspace.
							</p>
							<Button className="h-11" onClick={() => onSample(false)}>
								Return to my hub
							</Button>
						</section>
					);
				if (!session || !isAdmin)
					return (
						<section className="hub-card">
							<h1 className="hub-heading">Admin settings</h1>
							<p className="hub-caption">Administrator access is required.</p>
						</section>
					);
				return (
					<div className="space-y-5">
						<div>
							<h1 className="hub-title">Admin settings</h1>
							<p className="mt-2 text-sm text-(--ancharr-secondary)">
								Manage accounts and scoped agent access.
							</p>
						</div>
						<UserAdmin />
						<AgentKeys />
					</div>
				);
			case "overview":
				return (
					<>
						<div className="hub-top">
							{storage}
							{sample ? <Traffic /> : networkCard}
						</div>
						<div className="hub-middle">
							{serviceGrid(services.slice(0, 6), true)}
							{sample ? (
								<NowPlaying inspect={inspect} open={() => go("media")} />
							) : (
								<section className="hub-card">
									<h2 className="hub-heading">Operational notes</h2>
									{facts.slice(0, 3).map((f) => (
										<button
											className="hub-row w-full justify-between border-b py-2 last:border-b-0"
											key={f.slug}
											type="button"
											onClick={() =>
												inspect(f.title, [
													["Summary", f.summary],
													["Details", f.content],
													["Source", f.source],
												])
											}
										>
											{f.title}
											<ChevronRight aria-hidden className="size-4 shrink-0" />
										</button>
									))}
									<button
										type="button"
										className="hub-link"
										onClick={() => go("knowledge")}
									>
										Open knowledge base
									</button>
								</section>
							)}
						</div>
						{sample ? (
							<Queue {...queueProps} open={() => go("downloads")} />
						) : (
							<>
								<ProviderReadings
									view="overview"
									model={connections}
									manage={manageConnections}
									inspect={inspect}
								/>
								{/* Without a primary NAS, storage above already shows the device list. */}
								{primary && devices()}
							</>
						)}
					</>
				);
			case "devices": {
				if (selectedDeviceId !== undefined) {
					const activeHost = hosts.find((h) => h.id === selectedDeviceId);
					return (
						<DeviceDetail
							host={activeHost}
							requestedId={selectedDeviceId}
							from={deviceSource}
							inventory={inventory}
							facts={facts}
							providers={sample ? [] : connections.providers}
							sample={sample}
							isAdmin={isAdmin}
							inspect={inspect}
							onBack={(target) => go(target)}
							onNetwork={() => go("network")}
							onContainers={() => go("containers")}
							onNotifications={openNotifications}
							onConnections={manageConnections}
							onSelectService={service}
							onAddService={
								sample || isAdmin
									? (host) =>
											setPanel({
												title: `Add service on ${host.name}`,
												addServiceHostId: host.id,
											})
									: undefined
							}
							onSetupRoute={
								!sample && isAdmin
									? (host) =>
											setPanel({
												title: "Private route setup",
												routeSetup: {
													targetType: "host",
													targetId: host.id,
												},
											})
									: undefined
							}
							onTagNas={
								!sample && isAdmin
									? (host) =>
											setPanel({
												title: "Tailscale tag:nas",
												tagNas: host,
											})
									: undefined
							}
						/>
					);
				}
				return (
					<>
						<div className="hub-top">
							{hosts
								.filter((h) => h.drives?.length || h.volumes?.length)
								.map((host) => (
									<StoragePanel
										key={host.id}
										host={host}
										sample={sample}
										inspect={inspect}
										select={device}
									/>
								))}
						</div>
						<ProviderReadings
							view="devices"
							model={connections}
							manage={manageConnections}
							inspect={inspect}
						/>
						<InventoryTable
							hosts={hosts}
							services={services}
							selectDevice={device}
							selectService={service}
						/>
					</>
				);
			}
			case "network":
				return (
					<>
						{!sample && isAdmin && (
							<section className="hub-card flex flex-wrap items-center justify-between gap-3">
								<div>
									<h2 className="hub-heading">Private route setup</h2>
									<p className="hub-caption">
										Optional · Recorded inventory and saved connections only ·
										No device scan
									</p>
								</div>
								<Button
									type="button"
									variant="outline"
									onClick={() =>
										setPanel({
											title: "Private route setup",
											routeSetup: undefined,
										})
									}
								>
									Set up private route
								</Button>
							</section>
						)}
						{sample && <Traffic />}
						<ProviderReadings
							view="network"
							model={connections}
							manage={manageConnections}
							inspect={inspect}
						/>
						<Suspense
							fallback={
								<section className="hub-card" aria-busy="true">
									<p className="hub-caption">Loading service counts…</p>
								</section>
							}
						>
							<ServiceHostChart hosts={hosts} services={services} />
						</Suspense>
						<NetworkTopology
							inventory={inventory}
							inspect={inspect}
							selectDevice={device}
							selectService={service}
						/>
					</>
				);
			case "containers":
				return (
					<>
						<ContainerInventory
							model={connections}
							services={services}
							manage={manageConnections}
							inspect={inspect}
							onLink={
								!sample && isAdmin
									? (suggestion) =>
											setPanel({
												title: "Link service",
												addService: suggestion,
											})
									: undefined
							}
						/>
						{serviceGrid(containers)}
					</>
				);
			case "services":
				return (
					<>
						<ProviderReadings
							view="services"
							model={connections}
							manage={manageConnections}
							inspect={inspect}
						/>
						{serviceGrid(services)}
					</>
				);
			case "smart":
				return (
					<SmartHome
						providers={connections.providers}
						sample={sample}
						inspect={inspect}
						manage={manageConnections}
						onMedia={sample ? () => go("media") : undefined}
						busy={connections.busy}
						failed={connections.failed}
					/>
				);
			case "media":
			case "downloads":
			case "requests":
				if (!sample)
					return (
						<>
							{page === "requests" && isAdmin && (
								<MediaRequests
									onUnauthorized={onUnauthorized}
									openDownloads={() => go("downloads")}
								/>
							)}
							<ProviderReadings
								view={page}
								model={connections}
								manage={manageConnections}
								inspect={inspect}
							/>
							{serviceGrid(mediaServices)}
						</>
					);
				if (page === "requests")
					return (
						<RequestReview
							approved={approved}
							approve={() => setApproved(true)}
							open={() => go("downloads")}
						/>
					);
				return (
					<>
						{page === "media" && <NowPlaying inspect={inspect} />}
						<Queue
							{...queueProps}
							open={page === "media" ? () => go("downloads") : undefined}
						/>
						{page === "media" && serviceGrid(mediaServices)}
					</>
				);
			case "more":
				return (
					<section className="hub-card">
						{(sample ? navigation.concat("connections") : navigation)
							.filter((name) => !tabs.includes(name))
							.map((name) => {
								const [label, Icon] = pages[name];
								return (
									<button
										type="button"
										className="hub-row w-full border-b py-3 last:border-b-0"
										key={name}
										onClick={() => go(name)}
									>
										<span className="hub-icon text-primary">
											<Icon aria-hidden />
										</span>
										{name === "connections" ? "Adapters" : label}
										<ChevronRight aria-hidden className="ml-auto size-4" />
									</button>
								);
							})}
						<button
							type="button"
							className="hub-row w-full border-b py-3 last:border-b-0"
							onClick={openNotifications}
						>
							<span className="hub-icon text-primary">
								<Bell aria-hidden />
							</span>
							Notifications
							<ChevronRight aria-hidden className="ml-auto size-4" />
						</button>
					</section>
				);
		}
	}

	const subtitle = sample
		? `Home lab　·　${containers.length} containers　·　2 active streams`
		: `${hosts.length} devices　·　${services.length} services　·　${facts.length} facts`;
	const workspaceAction = () => {
		if (sample) onSample(false);
		else go("settings");
	};
	function openNotifications() {
		if (!sample && session) {
			setPanel("notifications");
			return;
		}
		inspect("Notifications", [
			[
				"Storage",
				warnings.length
					? `${warnings.map((h) => h.name).join(", ")} need attention`
					: "No recorded storage warnings",
			],
			[
				"Requests",
				sample && !approved ? "North Shore is awaiting review." : undefined,
			],
			["Source", sample ? "Sample data" : "Knowledge base snapshot"],
		]);
	}
	const linkDraft =
		panel && typeof panel === "object" && "addService" in panel
			? panel.addService
			: undefined;
	const serviceHostId =
		panel && typeof panel === "object" && "addServiceHostId" in panel
			? panel.addServiceHostId
			: undefined;
	const widePanel =
		panel === "add" ||
		panel === "add-service" ||
		!!linkDraft ||
		!!serviceHostId ||
		(panel && typeof panel === "object" && "routeSetup" in panel);
	const selectedHost =
		page === "devices" && selectedDeviceId !== undefined
			? hosts.find((h) => h.id === selectedDeviceId)
			: undefined;
	return (
		<div className="anchor-hub">
			<aside className="hub-rail">
				<button type="button" className="brand" onClick={() => go("overview")}>
					<Logo />
				</button>
				<nav aria-label="Home lab">
					{navigation.map((name) => navItem(name))}
				</nav>
				<button
					type="button"
					className="hub-row owner-control"
					onClick={workspaceAction}
				>
					<span className="grid size-10 shrink-0 place-items-center rounded-full bg-primary text-sm font-semibold text-primary-foreground">
						{sample ? (
							<LogIn aria-hidden className="size-4" />
						) : (
							owner.slice(0, 2).toUpperCase()
						)}
					</span>
					<span className="min-w-0">
						<strong className="block truncate">
							{sample ? (session ? "Sample dashboard" : "Sign in") : owner}
						</strong>
						<span className="hub-caption block truncate">
							{sample
								? session
									? "Return to my hub"
									: "Owner access"
								: "Account and security"}
						</span>
					</span>
				</button>
			</aside>
			<main ref={main} tabIndex={-1} className="hub-main">
				<header className="hub-toolbar">
					<button
						type="button"
						className="md:hidden"
						onClick={() => go("overview")}
					>
						<Logo />
					</button>
					<div className="hidden min-w-0 items-center gap-3 text-[15px] md:flex">
						<House aria-hidden className="size-5 text-(--ancharr-secondary)" />
						<button
							type="button"
							className="shrink-0 font-medium hover:text-primary"
							onClick={() => go("overview")}
						>
							Home lab
						</button>
						<span className="text-muted-foreground">/</span>
						{page === "devices" && selectedDeviceId !== undefined ? (
							<>
								<button
									type="button"
									className="shrink-0 text-(--ancharr-secondary) hover:text-primary"
									onClick={() => go("devices")}
								>
									{title}
								</button>
								<span className="text-muted-foreground">/</span>
								<span className="truncate text-(--ancharr-secondary)">
									{selectedHost?.name ?? "Device"}
								</span>
							</>
						) : (
							<span className="truncate text-(--ancharr-secondary)">
								{title}
							</span>
						)}
					</div>
					<button
						type="button"
						className="hub-workspace ml-auto"
						title={
							sample
								? session
									? "Return to my private hub"
									: "Sign in to your private hub"
								: "Open account settings"
						}
						onClick={workspaceAction}
					>
						{sample ? (
							<>
								<LogIn aria-hidden className="size-4" />
								{session ? "Sample · My hub" : "Sample · Sign in"}
							</>
						) : (
							<>
								<Settings aria-hidden className="size-4" />
								Account
							</>
						)}
					</button>
					<button
						type="button"
						className="hub-search"
						aria-label="Search dashboard"
						aria-keyshortcuts="Meta+k Control+k"
						onClick={() => {
							setPanel("search");
							setQuery("");
						}}
					>
						<Search aria-hidden className="size-5" />
						<span className="hidden text-sm md:inline">Search</span>
						<kbd className="hidden text-xs text-muted-foreground md:inline">
							⌘ K
						</kbd>
					</button>
					<button
						type="button"
						aria-label="Notifications"
						className="grid size-11 place-items-center hover:text-primary"
						onClick={openNotifications}
					>
						<Bell aria-hidden className="size-5" />
					</button>
				</header>
				{!(
					["knowledge", "ai", "settings", "admin"].includes(page) ||
					(page === "devices" && selectedDeviceId !== undefined)
				) && (
					<div className="hub-page-title">
						<div>
							<h1 className="hub-title">{title}</h1>
							{page === "overview" && (
								<p className="mt-1 hidden text-[15px] text-(--ancharr-secondary) md:block">
									{subtitle}
								</p>
							)}
						</div>
						{(page === "overview" || page === "devices") &&
							(sample || isAdmin) &&
							addButton}
						{(page === "services" ||
							page === "containers" ||
							page === "network") &&
							(sample || isAdmin) && (
								<Button
									className="hub-add"
									onClick={() => setPanel("add-service")}
								>
									<Plus aria-hidden />
									Add service
								</Button>
							)}
						{mediaPage && page !== "requests" && (
							<Button
								className="h-11"
								variant="outline"
								onClick={() => go("requests")}
							>
								Requests
							</Button>
						)}
					</div>
				)}
				<div className="hub-body">{content()}</div>
			</main>
			<nav className="hub-tabs" aria-label="Main tabs">
				{tabs.map((name) => navItem(name, true))}
			</nav>
			<Dialog.Root
				open={!!panel}
				onOpenChange={(open) => {
					if (!open) setPanel(undefined);
				}}
			>
				<Dialog.Portal>
					<Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs" />
					<Dialog.Content
						className={
							panel === "notifications"
								? "hub-dialog notification-dialog"
								: widePanel
									? "hub-dialog wide"
									: "hub-dialog"
						}
					>
						<Dialog.Title className="hub-heading pr-12">
							{panel === "notifications"
								? "Notifications"
								: panel === "search"
									? "Search dashboard"
									: panel === "add"
										? "Add device"
										: panel === "add-service"
											? "Add service"
											: panel?.title}
						</Dialog.Title>
						<Dialog.Description className="hub-caption mt-1">
							{panel === "notifications"
								? "Private in-app activity and optional alerts for this browser"
								: sample
									? "Sample data · Changes stay in this tab"
									: "Signed-in workspace · Private knowledge base"}
						</Dialog.Description>
						{panel === "notifications" ? (
							<NotificationCenter
								warnings={warnings}
								onClose={() => setPanel(undefined)}
							/>
						) : panel === "search" ? (
							searchResults()
						) : panel === "add" ? (
							<AddDevice
								inventory={inventory}
								sample={sample}
								onUnauthorized={onUnauthorized}
								onSaved={async (host) => {
									if (sample)
										setSampleData({
											...sampleData,
											inventory: { ...inventory, hosts: [...hosts, host] },
										});
									else await refreshArchive();
								}}
								onSetupRoute={
									canPreviewRoutes
										? (host) =>
												setPanel({
													title: "Private route setup",
													routeSetup: {
														targetType: "host",
														targetId: host.id,
													},
												})
										: undefined
								}
								onTagNas={
									!sample && isAdmin
										? (host) =>
												setPanel({
													title: "Tailscale tag:nas",
													tagNas: host,
												})
										: undefined
								}
								onView={(host) =>
									host ? device(host, "onboarding") : go("devices")
								}
								onEnableAlerts={
									!sample && session ? openNotifications : undefined
								}
								providers={
									sample ||
									connections.failed ||
									(connections.busy && !connections.providers.length)
										? undefined
										: connections.providers
								}
								onConnections={sample ? undefined : manageConnections}
							/>
						) : panel === "add-service" ||
							(typeof panel === "object" &&
								("addService" in panel || "addServiceHostId" in panel)) ? (
							<AddService
								key={linkDraft?.key ?? serviceHostId ?? "blank"}
								suggestion={linkDraft}
								hostId={serviceHostId}
								inventory={inventory}
								sample={sample}
								onUnauthorized={onUnauthorized}
								onSaved={async (service) => {
									if (sample)
										setSampleData({
											...sampleData,
											inventory: {
												...inventory,
												services: [...services, service],
											},
										});
									else await refreshArchive();
								}}
								onSetupRoute={
									canPreviewRoutes
										? (service) =>
												setPanel({
													title: "Private route setup",
													routeSetup: {
														targetType: "service",
														targetId: service.id,
													},
												})
										: undefined
								}
								onView={() => go("services")}
							/>
						) : panel && "routeSetup" in panel ? (
							<RouteSetup
								inventory={inventory}
								target={panel.routeSetup}
								providers={connections.providers}
								connectionsBusy={connections.busy}
								connectionsFailed={connections.failed}
								sample={sample}
								isAdmin={isAdmin}
								onReloadConnections={connections.load}
								onManageConnections={() => go("connections")}
								onCompleted={refreshArchive}
								onUnauthorized={onUnauthorized}
								onClose={() => setPanel(undefined)}
							/>
						) : panel && "tagNas" in panel ? (
							<TailscaleTagging
								host={panel.tagNas}
								userId={session?.user.id}
								providers={connections.providers}
								connectionsBusy={connections.busy}
								connectionsFailed={connections.failed}
								sample={sample}
								isAdmin={isAdmin}
								onReloadConnections={connections.load}
								onManageConnections={() => go("connections")}
								onUnauthorized={onUnauthorized}
								onClose={() => setPanel(undefined)}
							/>
						) : panel ? (
							<>
								<Details fields={panel.fields} />
								{panel.route && (
									<Button
										type="button"
										variant="outline"
										className="mt-4 h-11 w-full"
										onClick={() =>
											setPanel({
												title: "Private route setup",
												routeSetup: panel.route,
											})
										}
									>
										Set up private route (optional)
									</Button>
								)}
								{panel.tagNasHost && (
									<Button
										type="button"
										variant="outline"
										className="mt-4 h-11 w-full"
										data-tag-nas-open={panel.tagNasHost.id}
										onClick={() => {
											const host = panel.tagNasHost;
											if (host)
												setPanel({
													title: "Tailscale tag:nas",
													tagNas: host,
												});
										}}
									>
										Tag NAS with Tailscale (optional)
									</Button>
								)}
							</>
						) : null}
						<Dialog.Close asChild>
							<Button
								aria-label="Close"
								variant="ghost"
								size="icon"
								className="absolute top-3 right-3 size-11"
							>
								<X aria-hidden />
							</Button>
						</Dialog.Close>
					</Dialog.Content>
				</Dialog.Portal>
			</Dialog.Root>
		</div>
	);
}

import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import {
	Bell,
	BookOpen,
	Box,
	Check,
	ChevronRight,
	ChevronsUpDown,
	Cpu,
	Download,
	Ellipsis,
	HardDrive,
	House,
	Inbox,
	LayoutGrid,
	Lightbulb,
	ListChecks,
	LogIn,
	type LucideIcon,
	MonitorPlay,
	Network,
	PanelLeftClose,
	PanelLeftOpen,
	Plug,
	Plus,
	Route as RouteIcon,
	Router,
	Search,
	Server,
	Settings,
	UserCog,
	Workflow,
} from "lucide-react";
import { Dialog, DropdownMenu, Tooltip } from "radix-ui";
import {
	type MouseEvent,
	type ReactElement,
	type ReactNode,
	type RefObject,
	Suspense,
	startTransition,
	useCallback,
	useDeferredValue,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { type AuthSession, authClient } from "#/lib/auth-client";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import { isUnconfirmed, unconfirmedLabel } from "#/lib/kb/unconfirmed";
import {
	KnowledgeUnavailableError,
	knownDevicesQuery,
	WorkspaceUnauthorizedError,
	workspaceSnapshotQuery,
} from "#/lib/kb/workspace-query";
import { matchNasProviders } from "#/lib/match-providers";
import { useMediaQuery } from "#/lib/media-query";
import { dropOAuthRequest, readOAuthRequest } from "#/lib/oauth-request";
import {
	clearPrivateOfflineSnapshot,
	useSessionExpired,
} from "#/lib/offline-snapshot";
import { managesHub, runsServer } from "#/lib/organization-access";
import { ORGANIZATION_CHANGED_EVENT } from "#/lib/owner-request";
import { clearBrowserPush, sessionConfirmedSignedOut } from "#/lib/push-client";
import { isStorageHost } from "#/lib/routines/catalog";
import { sampleServiceState } from "#/lib/routines/sample";
import {
	isReauthenticating,
	useReauthenticating,
	useWorkspaceSession,
} from "#/lib/session-reauth";
import type { DeviceFormState } from "./add-device";
import { AuthScreen } from "./auth-screen";
import { ProviderReadings, useConnections } from "./connections";
import type {
	ContainerLogTarget,
	ServiceSuggestion,
} from "./container-inventory-model";
import { useDesktopNavigation } from "./desktop-navigation-store";
import {
	type DeviceReceipt,
	receiptLines,
	receiptSettled,
	recordRoute,
	recordTag,
	routeSettled,
	type ServiceReceipt,
} from "./device-receipt";
import { dialogFocusTarget } from "./dialog-focus";
import { DnsDriftCheck } from "./dns-drift-check";
import { GettingStarted, LiveSetup } from "./getting-started";
import {
	exitWizard,
	type GettingStartedOutcome,
	readWizard,
	resumeWizard,
	shouldAutoOpenWelcome,
	type WizardSnapshot,
} from "./getting-started-model";
import {
	type AssistantHandoff,
	type AssistantManualActionId,
	type AssistantReturnTarget,
	type AssistantSetupPath,
	askOpener,
	assistantContextKey,
	buildAssistantContext,
	contextualManualActions,
	followPage,
	HubAssistantBar,
	isValidReturnTarget,
	resolveAssistantHandoff,
	setupPathsForAccess,
	stripContextualPrefix,
} from "./hub-assistant";
import {
	type HubHost,
	type HubService,
	needsAttention,
	sampleArchive,
} from "./hub-data";
import { HubDialogContent } from "./hub-dialog";
import {
	DownloadsView,
	MediaView,
	MemberRequestsView,
	NowPlaying,
	PlayingSummary,
	Queue,
	QueueSummary,
	RequestReview,
} from "./hub-media";
import {
	type AccountPage,
	activeMobileTab,
	canAccessPage,
	type DesktopPage,
	type DeviceDetailSource,
	deviceDetailHash,
	deviceDetailLinkOptions,
	groupForPage,
	type HubPage,
	localSubnavForPage,
	type MobileTab,
	mobileBackPage,
	mobileMoreGroups,
	type NavAccess,
	opensItem,
	PAGE_LABELS,
	type PrimaryGroup,
	type PrimaryGroupId,
	resolveHashRoute,
	resolveHubLocation,
	serviceNavigationPage,
	visibleAccountPages,
	visibleDesktopPages,
	visibleMobileTabs,
	visiblePrimaryGroups,
} from "./hub-navigation";
import {
	Details,
	type Fields,
	type Inspect,
	SampleTraffic,
	ServiceTile,
	StoragePanel,
	storageTrouble,
	Traffic,
} from "./hub-panels";
import { keepClear } from "./keep-clear";
import { KnowledgeProblem } from "./knowledge-problem";
import {
	intent,
	lazyScreen,
	ScreenStatus,
	SuspenseBoundary,
	useScreens,
} from "./lazy-screen";
import { ownsInventory } from "./live-setup-model";
import {
	ALL_MEDIA_DRIVERS,
	downloadsHeaderSummary,
	mediaHeaderSummary,
} from "./media-model";
import { moreStatus } from "./more-status";
import { NetworkProfileForm, NetworkProfileSetup } from "./network-profile";
import { AddIcon, HeaderAction, PageFrame, PageHeader } from "./page-header";
import { ProxyQuestion } from "./proxy-question";
import { ownerPrivateQueryKeys } from "./pwa-manager";
import { ReviewStrip } from "./review-strip";
import type { RouteTarget } from "./route-setup-plan";
import { useRoutines } from "./routines";
import {
	type SetupSnapshot,
	setupQuery,
	setupQueryKey,
} from "./setup-agent-client";
import type {
	DeviceSuggestionDraft,
	ServiceSuggestionDraft,
} from "./source-suggestions-model";
import { tagNasHostEligible } from "./tailscale-tagging-plan";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
	type WidgetDefinition,
	WidgetGrid,
	WidgetLayoutProvider,
} from "./widget-grid";

type Page = HubPage;

const PAGE_ICONS: Record<HubPage, LucideIcon> = {
	overview: House,
	review: ListChecks,
	routines: Workflow,
	devices: HardDrive,
	network: Network,
	containers: Box,
	services: LayoutGrid,
	smart: Lightbulb,
	media: MonitorPlay,
	downloads: Download,
	requests: Inbox,
	knowledge: BookOpen,
	connections: Plug,
	ai: Cpu,
	settings: Settings,
	admin: UserCog,
	more: Ellipsis,
};

const GROUP_ICONS: Record<PrimaryGroupId, LucideIcon> = {
	overview: House,
	systems: Server,
	smart: Lightbulb,
	media: MonitorPlay,
	routines: Workflow,
	knowledge: BookOpen,
	review: ListChecks,
	connections: Plug,
	ai: Cpu,
};

const ACCOUNT_DESCRIPTIONS: Record<AccountPage, string> = {
	settings: "Profile, sign-in and sessions",
	admin: "Users and scoped agent keys",
};

const TABLET_MEDIA_QUERY = "(min-width: 768px) and (max-width: 1023.98px)";
const DESKTOP_MEDIA_QUERY = "(min-width: 1024px)";

type NavViewport = "mobile" | "tablet" | "desktop";

function resolveNavViewport(): NavViewport {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function")
		return "desktop";
	if (window.matchMedia(DESKTOP_MEDIA_QUERY).matches) return "desktop";
	if (window.matchMedia(TABLET_MEDIA_QUERY).matches) return "tablet";
	return "mobile";
}

function RailTooltip({
	label,
	enabled,
	children,
}: {
	label: string;
	enabled: boolean;
	children: ReactElement;
}) {
	if (!enabled) return children;
	return (
		<Tooltip.Root>
			<Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
			<Tooltip.Portal>
				<Tooltip.Content
					side="right"
					sideOffset={10}
					collisionPadding={8}
					className="hub-tooltip"
				>
					{label}
				</Tooltip.Content>
			</Tooltip.Portal>
		</Tooltip.Root>
	);
}

/** Accessible avatar menu exposing Account and, for admins, Admin settings. */
export function HubAccountMenu({
	owner,
	open,
	accountPages,
	activePage,
	compact = false,
	onIntent,
	onNavigate,
	onOpenChange,
}: {
	owner: string;
	open?: boolean;
	accountPages: readonly AccountPage[];
	activePage: HubPage;
	compact?: boolean;
	onIntent?: (page: Page) => void;
	onNavigate: (page: AccountPage) => void;
	onOpenChange?: (open: boolean) => void;
}): ReactElement {
	const [menuOpenState, setMenuOpen] = useState(false);
	const menuOpen = open ?? menuOpenState;
	const [tooltipOpen, setTooltipOpen] = useState(false);
	const navigatingRef = useRef(false);
	const isAdmin = accountPages.includes("admin");
	const accountActive = activePage === "settings" || activePage === "admin";
	const initials = owner.trim().slice(0, 2).toUpperCase() || "OW";
	const subtitle = isAdmin ? "Account & admin" : "Account & security";
	const triggerLabel = `${owner} — ${isAdmin ? "Account and admin menu" : "Account menu"}`;

	function handleOpenChange(next: boolean) {
		setMenuOpen(next);
		if (next) {
			navigatingRef.current = false;
			setTooltipOpen(false);
		}
		onOpenChange?.(next);
	}

	const trigger = (
		<button
			type="button"
			className="hub-row owner-control"
			aria-label={triggerLabel}
			data-active={accountActive ? "true" : undefined}
		>
			<span aria-hidden="true" className="hub-avatar-badge size-10 text-sm">
				{initials}
			</span>
			<span className="hub-owner-text min-w-0 flex-1">
				<strong className="block truncate">{owner}</strong>
				<span className="hub-caption block">{subtitle}</span>
			</span>
			<ChevronsUpDown
				aria-hidden="true"
				className="hub-owner-caret size-4 shrink-0 text-muted-foreground"
			/>
		</button>
	);

	return (
		<DropdownMenu.Root open={menuOpen} onOpenChange={handleOpenChange}>
			{compact ? (
				<Tooltip.Root
					open={!menuOpen && tooltipOpen}
					onOpenChange={(next) => setTooltipOpen(menuOpen ? false : next)}
				>
					<Tooltip.Trigger asChild>
						<DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
					</Tooltip.Trigger>
					<Tooltip.Portal>
						<Tooltip.Content
							side="right"
							sideOffset={10}
							collisionPadding={8}
							className="hub-tooltip"
						>
							{triggerLabel}
						</Tooltip.Content>
					</Tooltip.Portal>
				</Tooltip.Root>
			) : (
				<DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
			)}
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					className="hub-menu-content"
					side={compact ? "right" : "top"}
					align={compact ? "end" : "start"}
					sideOffset={10}
					collisionPadding={8}
					onCloseAutoFocus={(event) => {
						if (navigatingRef.current) {
							navigatingRef.current = false;
							event.preventDefault();
						}
					}}
				>
					<DropdownMenu.Label className="hub-menu-header">
						<strong className="block truncate text-sm font-semibold">
							{owner}
						</strong>
						<span className="hub-caption block truncate">
							{isAdmin ? "Administrator" : "Member"}
						</span>
					</DropdownMenu.Label>
					<DropdownMenu.Separator className="hub-menu-sep" />
					{accountPages.map((pageId) => {
						const Icon = PAGE_ICONS[pageId];
						const current = activePage === pageId;
						return (
							<DropdownMenu.Item
								key={pageId}
								className="hub-menu-item"
								data-current={current ? "page" : undefined}
								aria-current={current ? "page" : undefined}
								{...intent(() => onIntent?.(pageId))}
								onSelect={() => {
									navigatingRef.current = true;
									onNavigate(pageId);
								}}
							>
								<Icon aria-hidden="true" className="size-4 shrink-0" />
								<span className="min-w-0 flex-1">
									<span className="block truncate font-medium">
										{PAGE_LABELS[pageId]}
									</span>
									<span className="hub-caption block truncate">
										{ACCOUNT_DESCRIPTIONS[pageId]}
									</span>
								</span>
								{current && (
									<Check
										aria-hidden="true"
										className="size-4 shrink-0 text-primary"
									/>
								)}
							</DropdownMenu.Item>
						);
					})}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}

/** Adaptive side rail with primary destinations and pinned avatar menu. */
export function HubNavRail({
	groups,
	accountPages,
	activePage,
	compact,
	overlay = false,
	sample,
	signedIn,
	owner,
	searchHint,
	accountMenuOpen,
	railRef,
	toggleRef,
	onIntent,
	onNavigate,
	onNotifications,
	onNotificationsIntent,
	onSearch,
	onToggle,
	onWorkspaceAction,
	onAccountMenuOpenChange,
}: {
	groups: readonly PrimaryGroup[];
	accountPages: readonly AccountPage[];
	activePage: Page;
	compact: boolean;
	overlay?: boolean;
	sample: boolean;
	signedIn: boolean;
	owner: string;
	/** The key that opens search, as this computer writes it. */
	searchHint?: string;
	accountMenuOpen?: boolean;
	railRef?: RefObject<HTMLElement | null>;
	toggleRef?: RefObject<HTMLButtonElement | null>;
	onIntent?: (page: Page) => void;
	onNavigate: (page: Page) => void;
	onNotifications: () => void;
	onNotificationsIntent?: () => void;
	onSearch: () => void;
	onToggle: () => void;
	onWorkspaceAction: () => void;
	onAccountMenuOpenChange?: (open: boolean) => void;
}): ReactElement {
	const activeGroupId = groupForPage(activePage)?.id;
	const ownerTitle = sample
		? signedIn
			? "Sample dashboard"
			: "Sign in"
		: owner;
	const ownerSubtitle = sample
		? signedIn
			? "Return to my hub"
			: "Owner access"
		: "Account and security";
	const ownerLabel = `${ownerTitle} — ${ownerSubtitle}`;
	const toggleLabel = compact ? "Expand navigation" : "Collapse navigation";
	return (
		<Tooltip.Provider delayDuration={200} skipDelayDuration={100}>
			<aside
				ref={railRef}
				id="hub-nav-rail"
				className="hub-rail"
				data-compact={compact ? "true" : "false"}
				data-overlay={overlay ? "true" : "false"}
			>
				<div className="hub-rail-header">
					<RailTooltip label="Ancharr — Overview" enabled={compact}>
						<button
							type="button"
							className="brand"
							aria-label="Ancharr — Overview"
							onClick={() => onNavigate("overview")}
						>
							<img
								src="/brand/ancharr-logo-inverse.svg"
								alt=""
								aria-hidden="true"
								width="136"
								height="25"
								className="brand-wordmark"
							/>
							<img
								src="/brand/ancharr-mark-inverse.svg"
								alt=""
								aria-hidden="true"
								width="28"
								height="19"
								className="brand-mark"
							/>
						</button>
					</RailTooltip>
					<RailTooltip label={toggleLabel} enabled>
						<button
							ref={toggleRef}
							type="button"
							className="hub-rail-toggle"
							aria-controls="hub-nav-rail"
							aria-expanded={!compact}
							aria-label={toggleLabel}
							onClick={onToggle}
						>
							<PanelLeftClose
								aria-hidden="true"
								className="hub-rail-icon-collapse"
							/>
							<PanelLeftOpen
								aria-hidden="true"
								className="hub-rail-icon-expand"
							/>
						</button>
					</RailTooltip>
				</div>
				<div className="hub-rail-tools">
					<RailTooltip label="Search dashboard" enabled={compact}>
						<button
							type="button"
							className="hub-search"
							aria-label="Search dashboard"
							aria-keyshortcuts="Alt+K"
							onClick={onSearch}
						>
							<Search aria-hidden="true" />
							<span className="hub-nav-label">Search</span>
							{searchHint && <kbd>{searchHint}</kbd>}
						</button>
					</RailTooltip>
					<RailTooltip label="Notifications" enabled={compact}>
						<button
							type="button"
							aria-label="Notifications"
							{...intent(() => onNotificationsIntent?.())}
							onClick={onNotifications}
						>
							<Bell aria-hidden="true" />
							<span className="hub-nav-label">Notifications</span>
						</button>
					</RailTooltip>
				</div>
				<nav aria-label="Home lab">
					{groups.map((group) => {
						const Icon = GROUP_ICONS[group.id];
						const active = activeGroupId === group.id;
						return (
							<RailTooltip key={group.id} label={group.label} enabled={compact}>
								<button
									type="button"
									data-group={group.id}
									aria-current={active ? "page" : undefined}
									aria-label={group.label}
									{...intent(() => onIntent?.(group.defaultPage))}
									onClick={() => onNavigate(group.defaultPage)}
								>
									<Icon aria-hidden="true" className="shrink-0" />
									<span className="hub-nav-label">{group.label}</span>
								</button>
							</RailTooltip>
						);
					})}
				</nav>
				<div className="hub-rail-footer">
					{!sample && signedIn && accountPages.length > 0 ? (
						<HubAccountMenu
							owner={owner}
							open={accountMenuOpen}
							accountPages={accountPages}
							activePage={activePage}
							compact={compact}
							onIntent={onIntent}
							onNavigate={onNavigate}
							onOpenChange={onAccountMenuOpenChange}
						/>
					) : (
						<RailTooltip label={ownerLabel} enabled={compact}>
							<button
								type="button"
								className="hub-row owner-control"
								aria-label={ownerLabel}
								onClick={onWorkspaceAction}
							>
								<span
									aria-hidden="true"
									className="hub-avatar-badge size-10 text-sm"
								>
									{sample ? (
										<LogIn aria-hidden="true" className="size-4" />
									) : (
										owner.slice(0, 2).toUpperCase()
									)}
								</span>
								<span className="hub-owner-text min-w-0">
									<strong className="block truncate">{ownerTitle}</strong>
									<span className="hub-caption block">{ownerSubtitle}</span>
								</span>
							</button>
						</RailTooltip>
					)}
				</div>
			</aside>
		</Tooltip.Provider>
	);
}

/** Local subnavigation shown only for the current multi-view primary group. */
export function HubSubnav({
	group,
	pages,
	activePage,
	onIntent,
	onNavigate,
}: {
	group: PrimaryGroup;
	pages: readonly DesktopPage[];
	activePage: Page;
	onIntent?: (page: Page) => void;
	onNavigate: (page: Page) => void;
}): ReactElement {
	return (
		<nav
			className="hub-subnav"
			aria-label={`${group.label} views`}
			data-group={group.id}
		>
			{pages.map((name) => {
				const Icon = PAGE_ICONS[name];
				const active = activePage === name;
				return (
					<button
						key={name}
						type="button"
						className="hub-subnav-tab"
						aria-current={active ? "page" : undefined}
						{...intent(() => onIntent?.(name))}
						onClick={() => onNavigate(name)}
					>
						<Icon aria-hidden="true" />
						<span>{PAGE_LABELS[name]}</span>
					</button>
				);
			})}
		</nav>
	);
}

/** Secondary navigation index rendered for the mobile More destination. */
export function HubMoreView({
	groups,
	accountPages,
	status = {},
	onIntent,
	onNavigate,
	onNotifications,
	onSearch,
	onRestartSetupDemo,
	setupActionLabel = "Open setup guide",
	setupBusy = false,
	setupError = false,
}: {
	groups: readonly PrimaryGroup[];
	accountPages: readonly AccountPage[];
	/** Known state per page; a page without one keeps its fixed description. */
	status?: Partial<Record<Page, string>>;
	onIntent?: (page: Page) => void;
	onNavigate: (page: Page) => void;
	onNotifications: () => void;
	onSearch: () => void;
	onRestartSetupDemo?: () => void;
	setupActionLabel?: string;
	setupBusy?: boolean;
	setupError?: boolean;
}): ReactElement {
	const available = new Set<Page>([
		...groups.flatMap((group) => group.pages),
		...accountPages,
	]);
	const renderRow = (
		label: string,
		description: string,
		Icon: LucideIcon,
		onOpen: () => void,
		onRowIntent?: () => void,
	) => (
		<button
			type="button"
			className="hub-row w-full border-b py-3 last:border-b-0"
			key={label}
			{...intent(() => onRowIntent?.())}
			onClick={onOpen}
		>
			<span className="hub-icon text-primary">
				<Icon aria-hidden="true" />
			</span>
			<span className="min-w-0 flex-1">
				<span className="block break-words font-medium">{label}</span>
				<span className="hub-caption block break-words">{description}</span>
			</span>
			<ChevronRight
				aria-hidden="true"
				className="ml-auto size-4 shrink-0 text-muted-foreground"
			/>
		</button>
	);
	const renderPage = (page: Page, label: string, description: string) =>
		available.has(page) &&
		renderRow(
			label,
			status[page] ?? description,
			PAGE_ICONS[page],
			() => onNavigate(page),
			() => onIntent?.(page),
		);
	return (
		<div className="hub-more-groups">
			<section className="hub-card hub-more-group" aria-label="Home tools">
				<div className="hub-more-list">
					{renderRow(
						"Search dashboard",
						"Find a device, an app or a note",
						Search,
						onSearch,
					)}
					{renderPage(
						"smart",
						"Smart home",
						"Home Assistant devices and scenes",
					)}
					{renderPage(
						"knowledge",
						"Knowledge",
						"What Ancharr knows about your network",
					)}
					{renderPage(
						"review",
						"Review",
						"What needs you, and what was checked",
					)}
				</div>
			</section>
			<section className="space-y-3" aria-labelledby="hub-more-manage-heading">
				<h2 id="hub-more-manage-heading" className="hub-heading">
					Manage Ancharr
				</h2>
				<div className="hub-card hub-more-group">
					<div className="hub-more-list">
						{renderPage(
							"connections",
							"Connections",
							"DNS, proxy and telemetry",
						)}
						{renderPage("ai", "Hub AI and MCP", "AI chat and machine access")}
						{renderRow(
							"Notifications",
							"Health and storage",
							Bell,
							onNotifications,
						)}
						{accountPages.map((page) =>
							renderPage(page, PAGE_LABELS[page], ACCOUNT_DESCRIPTIONS[page]),
						)}
					</div>
				</div>
			</section>
			{onRestartSetupDemo && (
				<button
					type="button"
					className="hub-link w-full justify-center"
					disabled={setupBusy}
					aria-busy={setupBusy || undefined}
					onClick={onRestartSetupDemo}
				>
					{setupActionLabel}
				</button>
			)}
			{setupError && (
				<p className="hub-caption text-(--ancharr-warning)" role="alert">
					Could not reopen setup. Check the connection and try again.
				</p>
			)}
		</div>
	);
}

/** Mobile bottom tab bar shown on phone viewports. */
export function HubMobileTabs({
	tabs,
	activeTab,
	onIntent,
	onNavigate,
}: {
	tabs: readonly MobileTab[];
	activeTab?: HubPage;
	onIntent?: (page: Page) => void;
	onNavigate: (page: Page) => void;
}): ReactElement {
	return (
		<nav className="hub-tabs" aria-label="Main tabs">
			{tabs.map((tab) => {
				const Icon = PAGE_ICONS[tab.id];
				const active = activeTab === tab.id;
				return (
					<button
						type="button"
						key={tab.id}
						aria-current={active ? "page" : undefined}
						{...intent(() => onIntent?.(tab.id))}
						onClick={() => onNavigate(tab.id)}
					>
						<Icon aria-hidden="true" />
						{tab.label}
					</button>
				);
			})}
		</nav>
	);
}
const Connections = lazyScreen(async () => ({
	default: (await import("./connection-manager")).Connections,
}));
const ReviewPage = lazyScreen(async () => ({
	default: (await import("./review-page")).ReviewPage,
}));
const Routines = lazyScreen(async () => ({
	default: (await import("./routine-settings")).Routines,
}));
const DeviceDetail = lazyScreen(async () => ({
	default: (await import("./device-detail")).DeviceDetail,
}));
const NotificationCenter = lazyScreen(async () => ({
	default: (await import("./notifications")).NotificationCenter,
}));
const AccountSettings = lazyScreen(async () => ({
	default: (await import("./account-settings")).AccountSettings,
}));
const AgentKeys = lazyScreen(async () => ({
	default: (await import("./agent-keys")).AgentKeys,
}));
const OrganizationSettings = lazyScreen(async () => ({
	default: (await import("./organization-settings")).OrganizationSettings,
}));
const UserAdmin = lazyScreen(async () => ({
	default: (await import("./user-admin")).UserAdmin,
}));
const OAuthAdmin = lazyScreen(async () => ({
	default: (await import("./oauth-admin")).OAuthAdmin,
}));
const OAuthClientsAdmin = lazyScreen(async () => ({
	default: (await import("./oauth-clients-admin")).OAuthClientsAdmin,
}));
const NetworkTopology = lazyScreen(async () => ({
	default: (await import("./network-topology")).NetworkTopology,
}));
const PrivateRoutes = lazyScreen(async () => ({
	default: (await import("./network-tables")).PrivateRoutes,
}));
const ConnectedServices = lazyScreen(async () => ({
	default: (await import("./network-tables")).ConnectedServices,
}));
const NetworkAdapters = lazyScreen(async () => ({
	default: (await import("./summary-cards")).NetworkAdapters,
}));
const NasRoute = lazyScreen(async () => ({
	default: (await import("./summary-cards")).NasRoute,
}));
const NasSummary = lazyScreen(async () => ({
	default: (await import("./summary-cards")).NasSummary,
}));
const AvailableContainers = lazyScreen(async () => ({
	default: (await import("./summary-cards")).AvailableContainers,
}));
const ContainerInventory = lazyScreen(async () => ({
	default: (await import("./container-inventory")).ContainerInventory,
}));
const ContainerLogsPanel = lazyScreen(async () => ({
	default: (await import("./container-logs")).ContainerLogsPanel,
}));
const SmartHome = lazyScreen(async () => ({
	default: (await import("./smart-home")).SmartHome,
}));
const SceneControl = lazyScreen(async () => ({
	default: (await import("./scene-control")).SceneControl,
}));
const MediaRequests = lazyScreen(async () => ({
	default: (await import("./media-requests")).MediaRequests,
}));
const RouteSetup = lazyScreen(async () => ({
	default: (await import("./route-setup")).RouteSetup,
}));
const TailscaleTagging = lazyScreen(async () => ({
	default: (await import("./tailscale-tagging")).TailscaleTagging,
}));
const AddDevice = lazyScreen(async () => ({
	default: (await import("./add-device")).AddDevice,
}));
const AddService = lazyScreen(async () => ({
	default: (await import("./add-service")).AddService,
}));
const HubAI = lazyScreen(async () => ({
	default: (await import("./hub-ai")).HubAI,
}));
const InlineAskPanel = lazyScreen(async () => ({
	default: (await import("./inline-ask")).InlineAskPanel,
}));
const HubAISample = lazyScreen(() => import("./hub-ai-sample"));
const KnowledgeExplorer = lazyScreen(async () => ({
	default: (await import("./knowledge-explorer")).KnowledgeExplorer,
}));
const ServiceHostChart = lazyScreen(async () => ({
	default: (await import("./service-host-chart")).ServiceHostChart,
}));
const InventoryTable = lazyScreen(async () => ({
	default: (await import("./inventory-table")).InventoryTable,
}));
const DeviceInventoryDb = lazyScreen(async () => ({
	default: (await import("./device-inventory-db")).DeviceInventoryDb,
}));
const WorkspaceHotkeys = lazyScreen(async () => ({
	default: (await import("./workspace-hotkeys")).WorkspaceHotkeys,
}));
const ShortcutHelp = lazyScreen(async () => ({
	default: (await import("./workspace-hotkeys")).ShortcutHelp,
}));
const SourceSuggestions = lazyScreen(async () => ({
	default: (await import("./source-suggestions")).SourceSuggestions,
}));

const addLabels = {
	add: "Add device",
	"add-network": "Add network appliance",
	"link-container": "Link container",
	"add-service": "Add app",
};
type AddPanel = keyof typeof addLabels;
/** What each add button shows: the thing it adds, with a plus. */
const addIcons: Record<AddPanel, LucideIcon> = {
	add: HardDrive,
	"add-network": Router,
	"link-container": Box,
	"add-service": LayoutGrid,
};
const pageAddPanel: Partial<Record<Page, AddPanel>> = {
	overview: "add",
	devices: "add",
	network: "add-network",
	containers: "link-container",
	services: "add-service",
};
type Panel =
	| "search"
	| "notifications"
	| AddPanel
	| { title: string; addDevice: DeviceSuggestionDraft }
	| { title: string; addService: ServiceSuggestion }
	| { title: string; addServiceDraft: ServiceSuggestionDraft }
	| { title: string; addServiceHostId: string }
	| {
			title: string;
			fields: Fields;
			route?: RouteTarget;
			tagNasHost?: HubHost;
	  }
	// "receipt": started from an added device's receipt, on the panel to return to.
	| { title: string; tagNas: HubHost; receipt?: Panel }
	| {
			title: string;
			routeSetup: RouteTarget | undefined;
			receipt?: Panel;
			label?: string;
	  }
	| { title: string; containerLogs: ContainerLogTarget };

const neverChanges = () => () => undefined;

/** The lazy screens content() renders for one address, behind the same sample and access gates. */
export function pageScreens(hash: string, access: NavAccess) {
	const { sample, signedIn, isAdmin } = access;
	const { page, welcome, networkSetup, deviceId } = resolveHashRoute(
		hash,
		access,
	);
	if (welcome) return signedIn ? [LiveSetup] : [];
	switch (page) {
		case "knowledge":
			return [KnowledgeExplorer];
		case "connections":
			return !sample && signedIn && isAdmin
				? networkSetup
					? [NetworkProfileForm, Connections]
					: [Connections, SourceSuggestions]
				: [];
		case "ai":
			return sample ? [HubAISample] : signedIn && isAdmin ? [HubAI] : [];
		case "settings":
			return !sample && signedIn ? [AccountSettings] : [];
		case "admin":
			return !sample && signedIn && isAdmin
				? [UserAdmin, OAuthAdmin, OAuthClientsAdmin, AgentKeys]
				: [];
		case "review":
			return [ReviewPage];
		case "routines":
			return [Routines];
		case "devices":
			if (deviceId !== undefined) return [DeviceDetail];
			return [!sample && signedIn ? DeviceInventoryDb : InventoryTable];
		case "network":
			return [ServiceHostChart, NetworkTopology];
		case "containers":
			return [ContainerInventory];
		case "smart":
			return !sample && signedIn && isAdmin
				? [SmartHome, SceneControl]
				: [SmartHome];
		case "requests":
			return !sample && signedIn && isAdmin ? [MediaRequests] : [];
		default:
			return [];
	}
}

const isDevicePanel = (panel: Panel | undefined) =>
	panel === "add" ||
	panel === "add-network" ||
	(typeof panel === "object" && "addDevice" in panel);

const isServicePanel = (panel: Panel | undefined) =>
	panel === "add-service" ||
	panel === "link-container" ||
	(typeof panel === "object" &&
		("addService" in panel ||
			"addServiceDraft" in panel ||
			"addServiceHostId" in panel));

/** Where a dialog that was started from a receipt goes back to. */
const backLabel = (receipt: Panel) =>
	receipt === "link-container"
		? "Back to container setup"
		: receipt === "add-network"
			? "Back to network appliance setup"
			: `Back to ${isServicePanel(receipt) ? "service" : "device"} setup`;

function panelScreens(panel: Panel | undefined) {
	if (!panel || panel === "search") return [];
	if (panel === "notifications") return [NotificationCenter];
	if (isDevicePanel(panel)) return [AddDevice];
	if (isServicePanel(panel)) return [AddService];
	if (typeof panel !== "object") return [];
	if ("routeSetup" in panel) return [RouteSetup];
	if ("tagNas" in panel) return [TailscaleTagging];
	return [];
}

function countLabel(count: number, singular: string): string {
	return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

/** Singular/plural summary shown beneath the Overview title on desktop and tablet. */
export function overviewSubtitle({
	sample,
	hosts,
	services,
	facts,
	containers,
}: {
	sample: boolean;
	hosts: number;
	services: number;
	facts: number;
	containers: number;
}): string {
	return sample
		? `Home lab　·　${countLabel(containers, "container")}　·　2 active streams`
		: `${countLabel(hosts, "device")}　·　${countLabel(services, "service")}　·　${countLabel(facts, "fact")}`;
}

const isOverviewNetworkDestination = (
	service: HubService,
	pattern: RegExp,
): boolean =>
	serviceNavigationPage(service) === "network" &&
	[service.name, service.id, service.container].some((value) =>
		pattern.test(
			`${value ?? ""}`
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, " ")
				.trim(),
		),
	);

/**
 * Select up to `limit` services for the Overview grid while keeping Technitium
 * and Caddy reachable regardless of their position in the recorded inventory.
 */
export function overviewServices(
	services: readonly HubService[],
	limit = 6,
): HubService[] {
	if (services.length <= limit) return [...services];
	const pinned: HubService[] = [];
	for (const pattern of [/\btechnitium\b/, /\bcaddy\b/]) {
		const match = services.find((item) =>
			isOverviewNetworkDestination(item, pattern),
		);
		if (match && !pinned.some((existing) => existing.id === match.id)) {
			pinned.push(match);
		}
	}
	const initial = services.slice(0, limit);
	const pinnedIds = new Set(pinned.map((item) => item.id));
	const missing = pinned.filter(
		(item) => !initial.some((shown) => shown.id === item.id),
	);
	if (!missing.length) return initial;
	const kept = [...initial];
	let drop = missing.length;
	for (let i = kept.length - 1; i >= 0 && drop > 0; i -= 1) {
		if (!pinnedIds.has(kept[i].id)) {
			kept.splice(i, 1);
			drop -= 1;
		}
	}
	return [...kept, ...missing];
}

/** Preserve an intentional panel handoff only when navigation lands on its target route. */
export function resolveNavigationPanel<P>(
	hash: string,
	pending: { hash: string; panel: P } | undefined,
): P | undefined {
	return pending && pending.hash === hash ? pending.panel : undefined;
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

/** Cancel and remove every private query belonging to one workspace account. */
export async function removeWorkspaceQueries(
	queryClient: QueryClient,
	userId: string,
): Promise<void> {
	const keys = ownerPrivateQueryKeys(userId);
	await Promise.all(
		keys.map((queryKey) => queryClient.cancelQueries({ queryKey })),
	);
	for (const queryKey of keys) queryClient.removeQueries({ queryKey });
}

/** What this page load has seen of sign-in. Only effects and event handlers write it, never the server. */
const visit = {
	/** A real account, not the sample's anonymous one, was open. */
	account: false,
	/** Its person signed out here themselves. */
	signedOut: false,
};

/** Private records and sample interactions are discarded when switching workspaces. */
export function Hub() {
	const sessionState = authClient.useSession();
	const { data: liveSession, isPending, refetch } = sessionState;
	const reauthenticating = useReauthenticating();
	const knownSession = useWorkspaceSession(liveSession);
	// Every sign-in step refetches the session, which reports pending again while signed out.
	const [sessionLoaded, setSessionLoaded] = useState(false);
	if (!isPending && !sessionLoaded) setSessionLoaded(true);
	const expired = useSessionExpired(knownSession?.session?.expiresAt);
	const session = expired ? null : knownSession;
	const signedOutConfirmed =
		!reauthenticating && sessionConfirmedSignedOut(sessionState);
	const queryClient = useQueryClient();
	const [needsSetup, setNeedsSetup] = useState<boolean>();
	const [setupError, setSetupError] = useState("");
	const [showSample, setShowSample] = useState(false);
	const [addingAccount, setAddingAccount] = useState(false);
	const [oauthRequest, setOAuthRequest] = useState(() =>
		typeof window === "undefined"
			? null
			: readOAuthRequest(window.location.search),
	);
	const [oauthExpired, setOAuthExpired] = useState(false);
	const userId = session?.user.isAnonymous ? undefined : session?.user.id;
	// Null when none is open to this person, such as after they were removed from it.
	const organization = userId ? session?.access?.organization : undefined;
	const organizationId = organization?.id;
	const manages = managesHub(session);
	const opened = useRef<{
		userId: string;
		organizationId: string;
		manages: boolean;
	}>(undefined);
	useEffect(() => {
		if (!userId || !organizationId) return;
		const before = opened.current;
		opened.current = { userId, organizationId, manages };
		if (
			before?.userId !== userId ||
			(before.organizationId === organizationId && (manages || !before.manages))
		)
			return;
		// Everything on the page, and any request on its way, is another organization's, or a manager's.
		clearPrivateOfflineSnapshot({ keepOwner: true });
		window.location.reload();
	}, [userId, organizationId, manages]);
	// What was read between the two sessions was refused, so ask again with the new one.
	const wasReauthenticating = useRef(false);
	useEffect(() => {
		if (wasReauthenticating.current && !reauthenticating && userId)
			void queryClient.invalidateQueries();
		wasReauthenticating.current = reauthenticating;
	}, [reauthenticating, userId, queryClient]);
	const archiveQuery = useQuery({
		...workspaceSnapshotQuery(userId ?? "signed-out"),
		enabled: !!userId && !showSample && organization !== null,
	});
	// Both sides are undefined while signed out; never read an archive then.
	const read = archiveQuery.data;
	const archive =
		userId &&
		read?.userId === userId &&
		(read.organizationId ?? organizationId) === organizationId
			? read.archive
			: undefined;
	const knowledgeProblem =
		archiveQuery.error instanceof KnowledgeUnavailableError
			? archiveQuery.error.message
			: undefined;
	const archiveError =
		archiveQuery.error instanceof WorkspaceUnauthorizedError
			? ""
			: archiveQuery.isError
				? "Could not load your private knowledge base. Check hub health and try again."
				: "";
	const activeUserId = useRef(userId);
	const previousWorkspace = useRef({ userId, sample: showSample });
	activeUserId.current = userId;

	const leaveOAuthRequest = useCallback(() => {
		dropOAuthRequest();
		setOAuthRequest(null);
	}, []);
	useEffect(() => {
		if (!oauthRequest) return;
		const timer = setTimeout(
			() => {
				leaveOAuthRequest();
				setOAuthExpired(true);
			},
			Math.max(0, oauthRequest.expiresAt - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [oauthRequest, leaveOAuthRequest]);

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
		async (id: string) => removeWorkspaceQueries(queryClient, id),
		[queryClient],
	);
	useEffect(() => {
		if (session?.user.isAnonymous) setShowSample(true);
	}, [session?.user.isAnonymous]);

	useEffect(() => {
		if (!userId) return;
		setAddingAccount(false);
		visit.account = true;
		visit.signedOut = false;
	}, [userId]);

	const expireSession = useCallback(() => {
		// Refused between the two sessions of an identity check: the person is still here.
		if (isReauthenticating()) return;
		const expiredUserId = userId;
		if (activeUserId.current !== expiredUserId) return;
		setShowSample(false);
		void (async () => {
			if (expiredUserId) await removeArchive(expiredUserId);
			await clearBrowserPush().catch(() => undefined);
			if (activeUserId.current !== expiredUserId) return;
			await authClient.signOut();
			if (activeUserId.current === expiredUserId) await refetch();
		})();
	}, [userId, removeArchive, refetch]);

	useEffect(() => {
		if (archiveQuery.error instanceof WorkspaceUnauthorizedError)
			expireSession();
	}, [archiveQuery.error, expireSession]);

	// Another tab opened another organization. The session read again moves this page there.
	useEffect(() => {
		let reading = false;
		const moved = async () => {
			if (reading) return;
			reading = true;
			try {
				await refetch();
			} finally {
				reading = false;
			}
		};
		window.addEventListener(ORGANIZATION_CHANGED_EVENT, moved);
		return () => window.removeEventListener(ORGANIZATION_CHANGED_EVENT, moved);
	}, [refetch]);

	// A subscription left by a session that expired while the browser was closed.
	useEffect(() => {
		if (signedOutConfirmed) void clearBrowserPush().catch(() => undefined);
	}, [signedOutConfirmed]);

	useEffect(() => {
		const previous = previousWorkspace.current;
		if (
			previous.userId &&
			(previous.userId !== userId || (!previous.sample && showSample))
		)
			void removeArchive(previous.userId);
		// An expired session may still be good in another tab; alerts stop once the hub confirms it is over.
		if (previous.userId && previous.userId !== userId && !expired)
			void clearBrowserPush().catch(() => undefined);
		previousWorkspace.current = { userId, sample: showSample };
	}, [userId, expired, showSample, removeArchive]);

	const refreshArchive = useCallback(async () => {
		if (userId) await archiveQuery.refetch();
	}, [userId, archiveQuery.refetch]);

	const updateArchive = useCallback(
		(next: KnowledgeArchive) => {
			if (userId && activeUserId.current === userId)
				queryClient.setQueryData(workspaceSnapshotQuery(userId).queryKey, {
					userId,
					organizationId,
					archive: next,
				});
		},
		[userId, organizationId, queryClient],
	);

	async function signOut() {
		const result = await authClient.signOut();
		if (result.error) throw new Error(result.error.message);
		visit.signedOut = true;
		if (userId) await removeArchive(userId);
		await clearBrowserPush().catch(() => undefined);
		setShowSample(false);
		setAddingAccount(false);
		await refetch();
	}

	// Only the first load replaces the screen; a later one would lose the second-factor step.
	if (!sessionLoaded || (needsSetup === undefined && !setupError))
		return <AuthLoading />;
	if (setupError && needsSetup === undefined)
		return <AuthLoading error={setupError} onRetry={() => void loadSetup()} />;
	if (addingAccount && session)
		return (
			<AuthScreen
				needsSetup={false}
				onSample={() => undefined}
				onSetupComplete={() => undefined}
				onComplete={() => {
					setAddingAccount(false);
					void refetch();
				}}
				onCancel={() => setAddingAccount(false)}
			/>
		);
	// The application may ask a signed-in person to sign in again, so a session does not skip this.
	if (oauthRequest && !needsSetup)
		return (
			<AuthScreen
				key="application"
				forApplication
				needsSetup={false}
				onSample={() => undefined}
				onSetupComplete={() => undefined}
				onCancel={leaveOAuthRequest}
			/>
		);
	if ((!session || session.user.isAnonymous) && !showSample)
		return (
			<AuthScreen
				needsSetup={needsSetup ?? false}
				initialNotice={
					oauthExpired
						? "The application’s sign-in request expired. Go back to it and start again."
						: expired || (visit.account && !visit.signedOut)
							? "Your session expired. Sign in again to open your workspace."
							: undefined
				}
				onSample={() => {
					const { page } = resolveHashRoute(currentRoute(), {
						sample: true,
						isAdmin: false,
					});
					// The sample has nothing to show on a private page that was asked for.
					if (
						page !== "more" &&
						!canAccessPage(page, {
							sample: true,
							signedIn: false,
							isAdmin: false,
						})
					)
						window.location.hash = "overview";
					setShowSample(true);
				}}
				onSetupComplete={() => {
					window.location.hash = "welcome";
					setNeedsSetup(false);
				}}
			/>
		);
	if (organization === null && !showSample)
		return (
			<main className="mx-auto grid w-full max-w-2xl min-w-0 gap-4 p-4">
				<SuspenseBoundary
					fallback={<p className="hub-caption">Loading organizations…</p>}
				>
					<OrganizationSettings heading="h1" />
				</SuspenseBoundary>
				<Button
					type="button"
					variant="outline"
					className="h-11"
					onClick={() => void signOut().catch(() => undefined)}
				>
					Sign out
				</Button>
			</main>
		);
	const workspaceArchive = showSample
		? sampleArchive
		: knowledgeProblem
			? unreadArchive
			: archive;
	if (!workspaceArchive)
		return (
			<AuthLoading
				error={archiveError || undefined}
				onRetry={archiveError ? () => void refreshArchive() : undefined}
			/>
		);

	return (
		<Suspense
			key={`${session?.user.id ?? "signed-out"}:${session?.user.role ?? ""}:${showSample ? "sample" : "private"}`}
			fallback={null}
		>
			<Workspace
				session={session ?? undefined}
				privateArchive={workspaceArchive}
				knowledgeProblem={showSample ? undefined : knowledgeProblem}
				sample={showSample}
				onSample={setShowSample}
				onArchive={updateArchive}
				refreshArchive={refreshArchive}
				onUnauthorized={expireSession}
				onSignOut={signOut}
				onAddAccount={() => setAddingAccount(true)}
			/>
		</Suspense>
	);
}

/** Stands in for knowledge that could not be read. Views built on it show why instead. */
const unreadArchive: KnowledgeArchive = {
	version: 1,
	inventory: {},
	facts: [],
};
const pagesWithoutKnowledge: Page[] = [
	"connections",
	"ai",
	"settings",
	"admin",
	"review",
	"routines",
	"more",
];

export function HubAIView({
	userId,
	embedded = false,
	sample,
	signedIn,
	isAdmin,
	draft,
	handoff,
	onSample,
	onKnowledge,
	onReturnToSource,
	onAdminKeys,
	onConsumeHandoff,
	onClearContext,
	onAttachContext,
	onApproved,
	onUnauthorized,
}: {
	/** Rendered in place on another page instead of as the Hub AI page. */
	embedded?: boolean;
	userId?: string;
	sample: boolean;
	draft?: string;
	handoff?: AssistantHandoff;
	signedIn: boolean;
	isAdmin: boolean;
	onSample: (show: boolean) => void;
	onKnowledge: () => void;
	onReturnToSource?: (target: AssistantReturnTarget) => void;
	onAdminKeys?: () => void;
	onConsumeHandoff?: () => void;
	onClearContext?: () => void;
	onAttachContext?: () => void;
	onApproved: () => Promise<void>;
	onUnauthorized: () => void;
}) {
	const header = <PageHeader title="Hub AI" embedded={embedded} />;
	if (sample)
		return (
			<section className="@container space-y-4">
				{!embedded && header}
				{/* The sample never reaches a model, a provider or the database. */}
				<SuspenseBoundary
					fallback={
						<p className="hub-caption" aria-busy="true" aria-live="polite">
							Loading the example…
						</p>
					}
				>
					<HubAISample
						opened={!embedded}
						draft={handoff?.draft ?? draft}
						draftId={handoff?.id}
						context={handoff?.context}
						onClearContext={onClearContext}
						onAttachContext={onAttachContext}
						onConsumeHandoff={onConsumeHandoff}
					/>
				</SuspenseBoundary>
				<p className="max-w-prose text-(--ancharr-secondary)">
					Hub AI works with your private knowledge base and providers. This
					sample contains example inventory only.
				</p>
				<Button
					variant="outline"
					className="h-11"
					onClick={() => onSample(false)}
				>
					{signedIn ? "Return to my hub" : "Sign in to your hub"}
				</Button>
			</section>
		);
	if (!isAdmin)
		return (
			<>
				{header}
				<section className="hub-card">
					<p className="hub-caption">Administrator access is required.</p>
				</section>
			</>
		);
	return (
		<SuspenseBoundary
			fallback={
				<>
					{header}
					<section className="hub-card" aria-busy="true" aria-live="polite">
						<p className="hub-caption">Loading Hub AI…</p>
					</section>
				</>
			}
		>
			<HubAI
				userId={userId}
				embedded={embedded}
				draft={handoff?.draft ?? draft}
				draftId={handoff?.id}
				context={handoff?.context}
				containerLogs={handoff?.containerLogs}
				initialView={handoff?.initialView}
				onReturnToSource={onReturnToSource}
				onAdminKeys={onAdminKeys}
				onConsumeHandoff={onConsumeHandoff}
				onClearContext={onClearContext}
				onAttachContext={onAttachContext}
				onKnowledge={onKnowledge}
				onApproved={onApproved}
				onUnauthorized={onUnauthorized}
			/>
		</SuspenseBoundary>
	);
}

declare module "@tanstack/react-router" {
	interface HistoryState {
		/** An entry the hub added for an open dialog or wizard step. Holds no form content. */
		hubSurface?: { id: string; depth: number };
	}
}

/** The setup steps before the one on screen; 0 without a wizard, and on its receipt. */
function stepsBehind(root: HTMLElement | null) {
	const steps = root?.querySelectorAll('[aria-label="Setup steps"] > li') ?? [];
	return Math.max(
		0,
		Array.from(steps).findIndex(
			(step) => step.getAttribute("aria-current") === "step",
		),
	);
}

/** The wizard's own way to an earlier step, so browser Back does exactly what it does. */
function stepBackButton(root: HTMLElement | null) {
	if (!root || !stepsBehind(root)) return;
	return Array.from(
		root.querySelectorAll<HTMLButtonElement>('button[type="button"]'),
	).find((button) =>
		/^(Back|Back without approval|Edit route setup|Edit node selection)$/.test(
			button.textContent?.trim() ?? "",
		),
	);
}

type SurfaceHistory<S> = {
	/** What is open on top, if anything. */
	surface: S | undefined;
	/** How many entries belong to open surfaces, before the top one's own later steps. */
	levels: () => number;
	/** The element that holds the top surface's wizard. */
	root: () => HTMLElement | null;
	/** Close the top surface, or return to the one it was started from. */
	onBack: () => void;
	/** Forward to a surface that Back closed. */
	onReopen: (surface: S) => void;
	/** Browser history moved to another page. */
	onLeave: () => void;
};

/**
 * One browser history entry for each open surface and each wizard step taken in it. What is on
 * screen leads: after every change the entries are added or stepped over until they match it.
 */
function useSurfaceHistory<S>(current: SurfaceHistory<S>) {
	const router = useRouter();
	const now = useRef(current);
	now.current = current;
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	/** Surfaces by history entry; memory only, so a reload never brings one back. */
	const surfaces = useRef(new Map<string, S>());
	/** The browser was asked to step over entries and answers a moment later. */
	const stepping = useRef(false);

	const settle = useCallback(() => {
		clearTimeout(timer.current);
		// Waits for a navigation or render that the same event started.
		timer.current = setTimeout(() => {
			// Its answer settles again; a second step now would go too far.
			if (stepping.current) return;
			const { surface, levels, root } = now.current;
			const own = surface === undefined ? 0 : levels();
			const depth = own && own + stepsBehind(root());
			const entry = router.history.location.state.hubSurface;
			const at = entry?.depth ?? 0;
			if (at > depth) {
				stepping.current = true;
				router.history.go(depth - at);
				return;
			}
			if (surface === undefined) return;
			if (entry && at === own) surfaces.current.set(entry.id, surface);
			for (let next = at + 1; next <= depth; next++) {
				const id = Math.random().toString(36).slice(2);
				if (next === own) surfaces.current.set(id, surface);
				void router.navigate({
					to: ".",
					search: true,
					hash: true,
					state: { hubSurface: { id, depth: next } },
					resetScroll: false,
					hashScrollIntoView: false,
				});
				// Two entries added in one go would otherwise become one.
				router.history.flush();
			}
		}, 0);
	}, [router]);

	useEffect(() => {
		let page = resolveHubLocation(router.history.location);
		const unsubscribe = router.history.subscribe(({ location, action }) => {
			const samePage = page === resolveHubLocation(location);
			page = resolveHubLocation(location);
			if (action.type === "PUSH" || action.type === "REPLACE") return;
			const own = stepping.current;
			stepping.current = false;
			const shown = () => {
				const { surface, levels, root } = now.current;
				return surface === undefined ? 0 : levels() + stepsBehind(root());
			};
			const entry = location.state.hubSurface;
			const at = entry?.depth ?? 0;
			// Each change is rendered at once, so that the next one and settling see the result.
			if (!samePage) flushSync(() => now.current.onLeave());
			// The hub's own step follows the screen, on which something new may be open by now.
			else if (own) return settle();
			else if (entry && at === shown() + 1) {
				const reopened = surfaces.current.get(entry.id);
				if (reopened !== undefined)
					flushSync(() => now.current.onReopen(reopened));
			}
			// Several entries at once take as many steps back.
			for (
				let depth = shown(), last = depth + 1;
				at < depth && depth < last;
			) {
				flushSync(() => {
					const back = stepBackButton(now.current.root());
					// Disabled while a change is being sent: the step stays, as it does for the button.
					if (back) back.click();
					else now.current.onBack();
				});
				last = depth;
				depth = shown();
			}
			settle();
		});
		return () => {
			unsubscribe();
			clearTimeout(timer.current);
		};
	}, [router, settle]);

	const { surface } = current;
	useEffect(() => {
		settle();
		if (surface === undefined || typeof MutationObserver === "undefined")
			return;
		// The wizards keep their step to themselves; their step bar shows it.
		const observer = new MutationObserver(settle);
		observer.observe(document.body, {
			subtree: true,
			childList: true,
			attributeFilter: ["aria-current"],
		});
		return () => observer.disconnect();
	}, [surface, settle]);
}

function SampleSetupHome({
	adding,
	onAdding,
	wizard,
	inventory,
	onSaved,
	onView,
	onOverview,
	onCancel,
	onUnauthorized,
}: {
	adding: boolean;
	onAdding: () => void;
	wizard: RefObject<HTMLElement | null>;
	inventory: KnowledgeArchive["inventory"];
	onSaved: (host: HubHost) => Promise<void>;
	onView: (host: HubHost) => void;
	onOverview: () => void;
	onCancel: () => void;
	onUnauthorized: () => void;
}) {
	const opener = useRef<HTMLButtonElement>(null);
	const wasAdding = useRef(adding);
	useEffect(() => {
		if (wasAdding.current && !adding) opener.current?.focus();
		wasAdding.current = adding;
	}, [adding]);
	if (adding)
		return (
			<section ref={wizard} className="hub-card" aria-label="Add device demo">
				<SuspenseBoundary
					fallback={<p className="hub-caption">Loading device setup…</p>}
				>
					<AddDevice
						inventory={inventory}
						sample
						onSaved={onSaved}
						onView={onView}
						onOverview={onOverview}
						onCancel={onCancel}
						onUnauthorized={onUnauthorized}
					/>
				</SuspenseBoundary>
			</section>
		);
	return (
		<>
			<section
				className="hub-card space-y-4"
				aria-label="Example network devices"
			>
				<header className="flex items-center justify-between gap-3">
					<Server aria-hidden className="text-primary" />
					<span className="hub-status">Example</span>
				</header>
				<div>
					<h2 className="hub-heading">Example NAS</h2>
					<p className="hub-caption">192.0.2.42　·　8 bays</p>
				</div>
				<Button ref={opener} className="h-12 w-full" onClick={onAdding}>
					<Plus aria-hidden />
					{"Add device"}
				</Button>
				<p className="hub-caption text-center">
					Example devices shown for this preview
				</p>
			</section>
			<section
				className="hub-card space-y-3"
				aria-label="Sample hub connections"
			>
				<h2 className="hub-heading">Hub connections</h2>
				<Details
					fields={[
						["Technitium DNS", "Example zone · example.org"],
						["Caddy", "Example proxy · 192.0.2.10"],
						["Tailscale", "Example · one node"],
						["Health checks", "Example schedule · 30 seconds"],
					]}
				/>
			</section>
			<p className="hub-caption">
				Sample discovery is simulated. No devices are contacted and no requests
				are sent. Only devices you approve are added to this tab.
			</p>
		</>
	);
}

const currentRoute = () =>
	typeof window === "undefined"
		? "overview"
		: resolveHubLocation(window.location);

/** Workspace shell; Hub keys it by account and sample/private mode. */
export function Workspace({
	session,
	privateArchive,
	knowledgeProblem,
	sample,
	onSample,
	onArchive,
	refreshArchive,
	onUnauthorized,
	onSignOut,
	onAddAccount,
}: {
	session?: AuthSession;
	privateArchive: KnowledgeArchive;
	knowledgeProblem?: string;
	sample: boolean;
	onSample: (show: boolean) => void;
	onArchive: (archive: KnowledgeArchive) => void;
	refreshArchive: () => Promise<void>;
	onUnauthorized: () => void;
	onSignOut: () => Promise<void>;
	onAddAccount: () => void;
}) {
	const routerLocation = useLocation({
		select: (location) => ({
			pathname: location.pathname,
			route: resolveHubLocation({
				pathname: location.pathname,
				hash: location.hash,
				search: location.searchStr,
			}),
		}),
		structuralSharing: true,
	});
	const { pathname: routerPathname, route: routerRoute } = routerLocation;
	const routerNavigate = useNavigate();
	// Keep navigation feedback urgent. React can discard a suspended route when
	// a newer click or browser history change supersedes it.
	const [target, setTarget] = useState(currentRoute);
	// The page somebody arrives on shows its own loading card: there is no earlier one to keep.
	const [{ route, keepsLast }, setRoute] = useState(() => ({
		route: currentRoute(),
		keepsLast: false,
	}));
	const selectRoute = useCallback((hash: string) => {
		const next = hash.replace(/^#/, "") || "overview";
		setTarget(next);
		startTransition(() =>
			setRoute((last) =>
				last.route === next ? last : { route: next, keepsLast: true },
			),
		);
	}, []);
	const [sampleData, setSampleData] = useState(sampleArchive);
	const [requestedPanel, setPanel] = useState<Panel>();
	const deferredPanel = useDeferredValue(requestedPanel);
	/** The device wizard inside the sample's setup page, which is not a dialog. */
	const [sampleAdding, setSampleAdding] = useState(false);
	const sampleWizard = useRef<HTMLElement>(null);
	/** What was really set up for the device added last; gone with the account or a reload. */
	const [deviceReceipt, setDeviceReceipt] = useState<DeviceReceipt>();
	/** The same for the service added last. */
	const [serviceReceipt, setServiceReceipt] = useState<ServiceReceipt>();
	/** The dialog that Connections was opened from, and its form as typed. */
	const [returnTo, setReturnTo] = useState<{
		panel: Panel;
		form?: DeviceFormState;
	}>();
	const panel = requestedPanel && deferredPanel;
	const [query, setQuery] = useState("");
	const onMac = useSyncExternalStore(
		neverChanges,
		() => /Mac|iPad/.test(navigator.platform),
		() => false,
	);
	const [paused, setPaused] = useState<string[]>([]);
	const [approved, setApproved] = useState(false);
	const [assistantHandoff, setAssistantHandoff] = useState<AssistantHandoff>();
	const [inlineAskOpen, setInlineAskOpen] = useState(false);
	/** Collapsed, the open conversation is hidden behind the Ask button. */
	const [askExpanded, setAskExpanded] = useState(true);
	/** Read by the hash listener, which outlives the render that installed it. */
	const askOpen = useRef(false);
	askOpen.current = inlineAskOpen;
	const askedFrom = useRef<Element | null>(null);
	/** Below 1280 px the open conversation lies over the page; what leads elsewhere uncovers it first. */
	const askCovers = useRef(false);
	/** It was uncovered to show another page, which is where the keyboard goes on. */
	const askMovedOn = useRef(false);
	const uncoverPage = useCallback(() => {
		if (!askCovers.current) return;
		askMovedOn.current = true;
		setAskExpanded(false);
	}, []);
	const router = useRouter();
	const handoffSeq = useRef(0);
	const [navViewport, setNavViewport] =
		useState<NavViewport>(resolveNavViewport);
	const { collapsed: desktopCollapsed, toggle: toggleDesktopNavigation } =
		useDesktopNavigation();
	/** Too narrow for the page and the conversation beside each other, as in the stylesheet. */
	const askOverPage = useMediaQuery("(max-width: 1279.98px)");
	const [tabletExpanded, setTabletExpanded] = useState(false);
	const [accountMenuOpen, setAccountMenuOpen] = useState(false);
	const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
	const main = useRef<HTMLElement>(null);
	const railRef = useRef<HTMLElement>(null);
	const railToggleRef = useRef<HTMLButtonElement>(null);
	const dialogContent = useRef<HTMLDivElement>(null);
	const dialogClose = useRef<HTMLButtonElement>(null);
	const dialogInteracted = useRef(false);
	const dialogOpener = useRef<HTMLElement | null>(null);
	const hotkeyDialog = useRef(false);
	/** Safari does not focus a button when it is pressed, so the opener is remembered here. */
	const lastPressed = useRef<HTMLElement | null>(null);
	const focusLoadedDialogControl = useCallback(
		(marker: HTMLSpanElement | null) => {
			if (!marker || dialogInteracted.current) return;
			const content = dialogContent.current;
			if (!content || document.activeElement !== dialogClose.current) return;
			content
				.querySelector<HTMLElement>(
					'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
				)
				?.focus();
		},
		[],
	);
	const overlayCloseFocus = useRef<"toggle" | "main" | null>(null);
	const [openedTransfer, setOpenedTransfer] = useState<string>();
	const pendingPanel = useRef<
		{ hash: Page | "welcome"; panel: Panel } | undefined
	>(undefined);
	const pendingHandoff = useRef<AssistantHandoff | undefined>(undefined);
	const lastSyncedRoute = useRef<string | undefined>(undefined);
	const { inventory, facts } = sample ? sampleData : privateArchive;
	const { hosts = [], services = [], network, domain } = inventory;
	const warnings = hosts.filter(needsAttention);
	const containers = services.filter((service) => service.container);
	const owner = session?.user.name || inventory.owner || "Owner";
	const isAdmin = managesHub(session);
	const identified = !!session && !session.user.isAnonymous;
	const connections = useConnections({
		userId: identified ? session.user.id : undefined,
		sample,
		isAdmin,
		onUnauthorized,
	});
	const nasOf = (host: HubHost) =>
		sample ? [] : matchNasProviders(host, connections.providers);
	const storageHosts = hosts.filter((host) => isStorageHost(host, nasOf(host)));
	// The one with trouble, as in the briefing, else the one with most to show.
	const primary =
		storageHosts.find((host) => storageTrouble(host, nasOf(host))) ??
		storageHosts.find((host) => host.drives?.length || host.volumes?.length) ??
		storageHosts[0];
	const queryClient = useQueryClient();
	const setup = useQuery({
		...setupQuery(session?.user.id ?? "signed-out", () =>
			queryClient.getQueryData<SetupSnapshot>(
				setupQueryKey(session?.user.id ?? "signed-out"),
			),
		),
		enabled: Boolean(session) && isAdmin && !sample,
	});
	// Setup fills the inventory and the network profile, so Overview does not ask for them too.
	const setupOwns =
		isAdmin && !sample && (setup.isPending || ownsInventory(setup.data?.view));
	const manageConnections = isAdmin ? () => go("connections") : undefined;
	const routines = useRoutines({
		userId: session?.user.id,
		sample,
		archive: sample ? sampleData : privateArchive,
		onUnauthorized,
	});
	const acknowledge = ({ id }: { id: string }) =>
		void routines.send({ action: "acknowledge", fingerprints: [id] });
	// Hub AI is admin-only; the sample shows the bar so visitors see the flow.
	const canAsk = sample || isAdmin;
	const navAccess: NavAccess = { sample, signedIn: identified, isAdmin };
	const {
		page,
		welcome,
		networkSetup,
		deviceId: selectedDeviceId,
		deviceSource,
	} = resolveHashRoute(route, navAccess);
	const sampleSetup = sample && route === "welcome";
	const destination = resolveHashRoute(target, navAccess);
	const activePage = destination.page;
	askCovers.current =
		inlineAskOpen &&
		askExpanded &&
		askOverPage &&
		page !== "ai" &&
		!welcome &&
		!networkSetup;
	// Runs after the Ask button took the focus that the collapsed panel lost.
	useEffect(() => {
		if (!askExpanded && askMovedOn.current)
			main.current?.focus({ preventScroll: true });
		askMovedOn.current = false;
	}, [askExpanded]);
	// The conversation opens in place once its code is here, as a page or dialog does.
	const deferredAsk = useDeferredValue(inlineAskOpen);
	const askShown = inlineAskOpen && deferredAsk;
	const pendingLabel =
		target !== route
			? destination.welcome
				? "setup"
				: destination.networkSetup
					? "network setup"
					: PAGE_LABELS[activePage]
			: inlineAskOpen && !askShown
				? "Ask"
				: requestedPanel && requestedPanel !== panel
					? typeof requestedPanel === "object"
						? requestedPanel.title
						: {
								search: "Search",
								notifications: "Notifications",
								...addLabels,
							}[requestedPanel]
					: undefined;
	function preloadPage(hash: string) {
		for (const screen of pageScreens(hash, navAccess)) void screen.preload();
	}
	const askScreens = [InlineAskPanel, ...pageScreens("ai", navAccess)];
	// Whatever is listed here may only change with a deferred value: a wait in an urgent render
	// would blank the hub. So a knowledge problem, which can clear at any time, has no say.
	useScreens([
		...(keepsLast ? pageScreens(route, navAccess) : []),
		...panelScreens(panel),
		...(askShown ? askScreens : []),
	]);
	// Someone who moved on into the previous page while waiting must not lose their place.
	const lastFocus = useRef<Element | null>(null);
	const lastInput = useRef<"key" | "radio arrow" | "pointer">("key");
	// On the window: after a click Safari sends the next key to the page itself.
	useEffect(() => {
		const onKey = ({ key, target }: KeyboardEvent) => {
			// WebKit drops :focus-visible when arrow keys step through a radio group.
			lastInput.current =
				target instanceof HTMLInputElement &&
				target.type === "radio" &&
				/^Arrow/.test(key)
					? "radio arrow"
					: "key";
		};
		const onPointer = () => {
			lastInput.current = "pointer";
		};
		// The pressed field has its focus by now; what the app focuses next is kept in view again.
		const onClick = () => {
			lastInput.current = "key";
		};
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("pointerdown", onPointer, true);
		window.addEventListener("click", onClick, true);
		return () => {
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("pointerdown", onPointer, true);
			window.removeEventListener("click", onClick, true);
		};
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when another page has replaced the last one
	useEffect(() => {
		// Whoever scrolled the last page while waiting starts the new one at its top, or at the
		// item a link asked for, which came into view just before this runs.
		if (keepsLast && !opensItem(route)) window.scrollTo(0, 0);
		if (
			lastFocus.current?.isConnected === false &&
			document.activeElement === document.body
		)
			main.current?.focus({ preventScroll: true });
	}, [route]);
	const selectedHost =
		page === "devices" && selectedDeviceId !== undefined
			? hosts.find((h) => h.id === selectedDeviceId)
			: undefined;
	const knownDevices = useQuery({
		...knownDevicesQuery(session?.user.id ?? "signed-out"),
		enabled: Boolean(session) && !sample && selectedHost !== undefined,
	});
	const assistantContext = buildAssistantContext({
		page,
		device: selectedHost
			? { id: selectedHost.id, name: selectedHost.name }
			: undefined,
		deviceSource,
		access: navAccess,
	});
	const contextKey = assistantContextKey(assistantContext);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the context, which is rebuilt every render
	useEffect(() => {
		if (inlineAskOpen)
			setAssistantHandoff((current) => followPage(current, assistantContext));
	}, [contextKey, inlineAskOpen]);
	const assistantManualActions = contextualManualActions({
		page,
		sample,
		isAdmin,
		canManageRoutines: !sample && !!routines.data?.canManage,
		device: selectedHost
			? {
					id: selectedHost.id,
					name: selectedHost.name,
					planned: selectedHost.status === "planned",
					nasEligible: tagNasHostEligible(selectedHost),
				}
			: undefined,
	});
	const assistantSetupPaths = setupPathsForAccess(navAccess);
	function clearAssistantHandoff() {
		pendingHandoff.current = undefined;
		setAssistantHandoff(undefined);
		setInlineAskOpen(false);
	}
	/** Moving to another page never ends an open conversation; only Close does. */
	function leaveAssistant() {
		if (inlineAskOpen) pendingHandoff.current = undefined;
		else clearAssistantHandoff();
	}
	/** Uncovers the page for another one, which then takes over the panel's entry in the history. */
	function replacesAsk() {
		const replace =
			askCovers.current && !!router.history.location.state.hubSurface;
		uncoverPage();
		return replace;
	}
	/** A link in a conversation that covers the page. */
	function followAskLink(event: MouseEvent<HTMLElement>) {
		if (
			!askCovers.current ||
			event.defaultPrevented ||
			event.button ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey ||
			!(event.target instanceof Element)
		)
			return;
		const hash = event.target
			.closest('a[href^="#"]')
			?.getAttribute("href")
			?.slice(1);
		if (!hash) return;
		event.preventDefault();
		void routerNavigate({ to: "/", hash, search: {}, replace: replacesAsk() });
	}
	function closeInlineAsk() {
		const opener = askedFrom.current;
		// The Ask button is hidden while the conversation is open, so it comes back first.
		flushSync(() => clearAssistantHandoff());
		// Safari leaves a clicked button without focus, so the opener can be the page itself.
		if (
			opener instanceof HTMLElement &&
			opener.isConnected &&
			// Offline the Ask button itself is off once no conversation is open.
			!opener.matches(":disabled") &&
			opener !== main.current
		)
			opener.focus();
		else
			(
				document.querySelector<HTMLElement>(".ask-launcher-open:enabled") ??
				main.current
			)?.focus({ preventScroll: true });
	}
	function openAssistantHandoff(handoff: Omit<AssistantHandoff, "id">) {
		handoffSeq.current += 1;
		const next: AssistantHandoff = { ...handoff, id: handoffSeq.current };
		pendingHandoff.current = next;
		setAssistantHandoff(next);
		go("ai", undefined, { keepHandoff: true });
	}
	function openInlineAsk(handoff: Omit<AssistantHandoff, "id">) {
		handoffSeq.current += 1;
		pendingHandoff.current = undefined;
		askedFrom.current = askOpener(document.activeElement, () =>
			document.querySelector(".ask-launcher-open"),
		);
		setAssistantHandoff({ ...handoff, id: handoffSeq.current });
		setInlineAskOpen(true);
		setAskExpanded(true);
	}
	/** The Ask button: back to the open conversation, or a new one about this page. */
	function openAsk() {
		if (inlineAskOpen) setAskExpanded(true);
		else
			openInlineAsk({
				draft: "",
				context: assistantContext,
				initialView: "chat",
			});
	}
	function ask(question: string) {
		openInlineAsk({
			draft: question,
			context: assistantContext,
			initialView: "chat",
		});
	}
	function consumeAssistantHandoff() {
		pendingHandoff.current = undefined;
		setAssistantHandoff((current) =>
			current ? { ...current, draft: "" } : undefined,
		);
	}
	function clearAssistantContext() {
		pendingHandoff.current = undefined;
		setAssistantHandoff((current) =>
			current
				? {
						...current,
						context: undefined,
						containerLogs: undefined,
						draft: stripContextualPrefix(current.draft, current.context),
					}
				: undefined,
		);
	}
	function attachAssistantContext() {
		setAssistantHandoff(
			(current) => current && { ...current, context: assistantContext },
		);
	}
	function returnFromAssistant(target: AssistantReturnTarget) {
		if (!isValidReturnTarget(target, navAccess)) return;
		leaveAssistant();
		if (target.kind === "device") {
			const match = hosts.find((h) => h.id === target.deviceId);
			if (match) {
				device(match, target.from);
				return;
			}
			setPanel(undefined);
			selectRoute(target.hash);
			if (window.location.hash !== target.hash)
				window.location.hash = target.hash;
			window.scrollTo(0, 0);
			main.current?.focus({ preventScroll: true });
			return;
		}
		go(target.page);
	}
	function runAssistantAction(actionId: AssistantManualActionId) {
		switch (actionId) {
			case "search":
				setPanel("search");
				setQuery("");
				break;
			case "run-checks":
				if (!sample && routines.data?.canManage) {
					void routines.send(
						{ action: "run" },
						"Checks ran. The briefing is up to date.",
					);
				}
				break;
			case "add-device":
				if (sample || isAdmin) setPanel("add");
				break;
			case "add-service":
			case "add-network":
			case "link-container":
				if (sample || isAdmin) setPanel(actionId);
				break;
			case "add-device-service":
				if (
					(sample || isAdmin) &&
					selectedHost &&
					selectedHost.status !== "planned"
				) {
					setPanel({
						title: `Add service on ${selectedHost.name}`,
						addServiceHostId: selectedHost.id,
					});
				}
				break;
			case "route-setup":
				if (!sample && isAdmin) {
					setPanel({
						title: "Private route setup",
						routeSetup: selectedHost
							? { targetType: "host", targetId: selectedHost.id }
							: undefined,
					});
				}
				break;
			case "tag-nas":
				if (!sample && isAdmin && selectedHost) {
					setPanel({
						title: "Tailscale tag:nas",
						tagNas: selectedHost,
					});
				}
				break;
			case "notifications":
				openNotifications();
				break;
		}
	}
	function runAssistantSetupPath(pathId: AssistantSetupPath["id"]) {
		if (sample || !isAdmin) return;
		if (pathId === "open-admin-keys") {
			if (canAccessPage("admin", navAccess)) go("admin");
			return;
		}
		openAssistantHandoff({
			draft: "",
			context: assistantContext,
			initialView: "settings",
		});
	}
	const canPreviewRoutes =
		!sample &&
		isAdmin &&
		connections.providers.some((item) =>
			["technitium", "pihole"].includes(item.driver),
		);
	const primaryGroups = visiblePrimaryGroups(navAccess);
	const accountPages = visibleAccountPages(navAccess);
	const searchablePages = visibleDesktopPages(navAccess);
	const subnav = localSubnavForPage(page, navAccess);
	const mobileTabs = visibleMobileTabs();
	const currentMobileTab = activeMobileTab(activePage, navAccess);
	const backPage = mobileBackPage(page, navAccess);
	const moreGroups = mobileMoreGroups(navAccess);
	const title = sampleSetup ? "Home lab" : PAGE_LABELS[page];
	const opened = sample ? undefined : session?.access?.organization;
	// Every page says so when what it shows and changes is not the home's.
	const otherOrganization =
		opened && opened.id !== "home" ? opened.name : undefined;

	const addPanel =
		sampleSetup || knowledgeProblem || (!sample && !isAdmin)
			? undefined
			: pageAddPanel[page];
	useEffect(() => {
		function onKey(event: KeyboardEvent) {
			if (event.key === "Escape" && requestedPanel && !panel)
				setPanel(undefined);
		}
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [requestedPanel, panel]);

	const workspaceScope = `${session?.user.id ?? "signed-out"}:${sample ? "sample" : "private"}`;
	const lastWorkspaceScope = useRef(workspaceScope);
	useEffect(() => {
		if (lastWorkspaceScope.current === workspaceScope) return;
		lastWorkspaceScope.current = workspaceScope;
		pendingHandoff.current = undefined;
		setAssistantHandoff(undefined);
		setInlineAskOpen(false);
	}, [workspaceScope]);

	useEffect(() => {
		function syncRoute(next: string) {
			const nextPanel = resolveNavigationPanel(next, pendingPanel.current);
			if (lastSyncedRoute.current === next && nextPanel === undefined) return;
			lastSyncedRoute.current = next;
			pendingPanel.current = undefined;
			const resolved = resolveHashRoute(next, { isAdmin, sample });
			const nextHandoff = resolveAssistantHandoff(
				resolved.page,
				pendingHandoff.current,
			);
			pendingHandoff.current = undefined;
			selectRoute(next);
			if (!askOpen.current) setAssistantHandoff(nextHandoff);
			setPanel(nextPanel);
			setSampleAdding(false);
			uncoverPage();
			window.scrollTo(0, 0);
		}
		syncRoute(routerRoute);
		const onHashChange = () => syncRoute(currentRoute());
		window.addEventListener("hashchange", onHashChange);
		return () => window.removeEventListener("hashchange", onHashChange);
	}, [isAdmin, sample, selectRoute, routerRoute, uncoverPage]);

	const [wizard, setWizard] = useState<WizardSnapshot>();
	const [wizardError, setWizardError] = useState(false);
	const [savingWizard, setSavingWizard] = useState(false);
	const [wizardLoading, setWizardLoading] = useState(true);
	const autoOpenedWelcome = useRef(false);
	const wizardReq = useRef(0);

	const loadWizard = useCallback(
		async (silent = false) => {
			if (sample || !isAdmin) {
				setWizardLoading(false);
				return;
			}
			const seq = ++wizardReq.current;
			if (!silent) setWizardLoading(true);
			setWizardError(false);
			try {
				const snapshot = await readWizard();
				if (seq !== wizardReq.current) return;
				setWizard(snapshot);
				setWizardError(false);
				if (!autoOpenedWelcome.current) {
					autoOpenedWelcome.current = true;
					if (shouldAutoOpenWelcome(snapshot, currentRoute()))
						window.location.hash = "welcome";
				}
			} catch (reason: unknown) {
				if (seq !== wizardReq.current) return;
				if (reason instanceof Response && reason.status === 401) {
					onUnauthorized();
					return;
				}
				setWizardError(true);
			} finally {
				if (seq === wizardReq.current) setWizardLoading(false);
			}
		},
		[isAdmin, onUnauthorized, sample],
	);

	useEffect(() => {
		if (sample || !isAdmin) {
			setWizardLoading(false);
			return;
		}
		void loadWizard();
		return () => {
			wizardReq.current += 1;
		};
	}, [isAdmin, loadWizard, sample]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: welcome triggers a quiet refresh when opening or leaving the setup view
	useEffect(() => {
		if (sample || !isAdmin || page !== "overview" || !autoOpenedWelcome.current)
			return;
		void loadWizard(true);
		return () => {
			wizardReq.current += 1;
		};
	}, [isAdmin, loadWizard, page, sample, welcome]);

	async function resumeSetup() {
		if (savingWizard) return;
		setSavingWizard(true);
		setWizardError(false);
		try {
			const result = await resumeWizard();
			if (!result.enabled) throw new Error();
			setWizard(result);
			window.location.hash = "welcome";
		} catch (reason: unknown) {
			if (reason instanceof Response && reason.status === 401) {
				onUnauthorized();
				return;
			}
			setWizardError(true);
		} finally {
			setSavingWizard(false);
		}
	}

	async function exitSetup(outcome: GettingStartedOutcome) {
		if (savingWizard) return;
		setSavingWizard(true);
		setWizardError(false);
		try {
			const result = await exitWizard(outcome, wizard?.serverBacked ?? true);
			if (result.enabled) throw new Error();
			setWizard(result);
			go("overview");
		} catch (reason: unknown) {
			if (reason instanceof Response && reason.status === 401) {
				onUnauthorized();
				return;
			}
			setWizardError(true);
		} finally {
			setSavingWizard(false);
		}
	}

	function restartSample() {
		setSampleData(sampleArchive);
		setPaused([]);
		setApproved(false);
		setQuery("");
		clearAssistantHandoff();
		setDeviceReceipt(undefined);
		setServiceReceipt(undefined);
		go("welcome");
	}

	useEffect(() => {
		const syncViewport = () => {
			const next = resolveNavViewport();
			setNavViewport(next);
			if (next !== "tablet") {
				overlayCloseFocus.current = null;
				setTabletExpanded(false);
			}
		};
		syncViewport();
		if (typeof window.matchMedia !== "function") return;
		const tabletQuery = window.matchMedia(TABLET_MEDIA_QUERY);
		const desktopQuery = window.matchMedia(DESKTOP_MEDIA_QUERY);
		tabletQuery.addEventListener("change", syncViewport);
		desktopQuery.addEventListener("change", syncViewport);
		return () => {
			tabletQuery.removeEventListener("change", syncViewport);
			desktopQuery.removeEventListener("change", syncViewport);
		};
	}, []);

	const tabletOverlayOpen = navViewport === "tablet" && tabletExpanded;

	useEffect(() => {
		if (tabletOverlayOpen) {
			const rail = railRef.current;
			const target =
				rail?.querySelector<HTMLElement>('nav button[aria-current="page"]') ??
				rail?.querySelector<HTMLElement>("nav button") ??
				railToggleRef.current;
			target?.focus();
			return;
		}
		const pending = overlayCloseFocus.current;
		overlayCloseFocus.current = null;
		if (pending === "toggle") railToggleRef.current?.focus();
		else if (pending === "main") main.current?.focus({ preventScroll: true });
	}, [tabletOverlayOpen]);

	useEffect(() => {
		if (!tabletOverlayOpen || panel || accountMenuOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				overlayCloseFocus.current = "toggle";
				setTabletExpanded(false);
				return;
			}
			if (event.key !== "Tab") return;
			const rail = railRef.current;
			if (!rail) return;
			const focusables = Array.from(
				rail.querySelectorAll<HTMLElement>(
					'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
				),
			);
			if (!focusables.length) return;
			const first = focusables[0];
			const last = focusables[focusables.length - 1];
			const active = document.activeElement;
			if (!rail.contains(active)) {
				event.preventDefault();
				(event.shiftKey ? last : first).focus();
			} else if (event.shiftKey && active === first) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && active === last) {
				event.preventDefault();
				first.focus();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [tabletOverlayOpen, panel, accountMenuOpen]);

	const railCompact =
		navViewport === "tablet"
			? !tabletExpanded
			: navViewport === "desktop"
				? desktopCollapsed
				: false;

	function closeTabletOverlay(focusTarget: "toggle" | "main" = "toggle") {
		if (!tabletOverlayOpen) return;
		overlayCloseFocus.current = focusTarget;
		setTabletExpanded(false);
	}

	function toggleRail() {
		if (navViewport === "tablet") {
			if (tabletExpanded) {
				closeTabletOverlay("toggle");
			} else {
				setTabletExpanded(true);
			}
			return;
		}
		toggleDesktopNavigation();
	}

	function go(
		next: Page | "welcome",
		initialPanel?: Panel,
		options?: { keepHandoff?: boolean },
	) {
		// Another page is where the keyboard goes on, not the button that opened the dialog.
		dialogOpener.current = null;
		const closingOverlay = tabletOverlayOpen;
		if (closingOverlay) closeTabletOverlay("main");
		const nextHash = `#${next}`;
		if (!options?.keepHandoff) leaveAssistant();
		const replace = replacesAsk();
		pendingPanel.current =
			initialPanel !== undefined && window.location.hash !== nextHash
				? { hash: next, panel: initialPanel }
				: undefined;
		setPanel(initialPanel);
		selectRoute(next);
		if (routerPathname === "/" && !replace) {
			if (window.location.hash !== nextHash) window.location.hash = next;
		} else {
			void routerNavigate({ to: "/", hash: next, search: {}, replace });
		}
		window.scrollTo(0, 0);
		if (!closingOverlay) main.current?.focus({ preventScroll: true });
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
		leaveAssistant();
		dialogOpener.current = null;
		setPanel(undefined);
		const hash = deviceDetailHash(h.id, source);
		selectRoute(hash);
		void routerNavigate({
			...deviceDetailLinkOptions(h.id, source),
			replace: replacesAsk(),
		});
		window.scrollTo(0, 0);
		main.current?.focus({ preventScroll: true });
	}
	function openDownloads(entryId?: string) {
		setOpenedTransfer(entryId);
		go("downloads");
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
				[
					"Monitoring",
					sample ? `${sampleServiceState.label} · example` : "Inventory only",
				],
			],
		});
	}

	function openHotkeyPanel(next: "search" | AddPanel) {
		if (requestedPanel) return;
		setAccountMenuOpen(false);
		if (tabletOverlayOpen) closeTabletOverlay("main");
		hotkeyDialog.current = true;
		if (next === "search") setQuery("");
		setPanel(next);
	}

	function searchResults() {
		const matches: {
			label: string;
			type: string;
			preload?: () => unknown;
			action: () => void;
		}[] = [
			...searchablePages.map((name) => ({
				label: PAGE_LABELS[name],
				type: "View",
				// The name it had before, which people still type.
				also: name === "services" ? "Services" : "",
				preload: () => preloadPage(name),
				action: () => go(name),
			})),
			...hosts.map((h) => ({
				label: h.name,
				type: h.ip,
				also: h.aliasIps?.join(" ") ?? "",
				preload: DeviceDetail.preload,
				action: () => device(h),
			})),
			...services.map((s) => ({
				label: s.name,
				type: s.domain || s.ip,
				action: () => service(s),
			})),
			...facts.map((f) => ({
				label: f.title,
				type: isUnconfirmed(f) ? unconfirmedLabel(f) : f.category,
				action: () =>
					inspect(f.title, [
						...(isUnconfirmed(f)
							? [["Status", unconfirmedLabel(f)] as [string, string]]
							: []),
						["Summary", f.summary],
						["Details", f.content],
						["Source", f.source],
					]),
			})),
		].filter((entry) =>
			`${entry.label} ${entry.type} ${"also" in entry ? entry.also : ""}`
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
						{...(row.preload && intent(row.preload))}
						onClick={row.action}
					>
						{row.label}
						<span className="hub-caption">{row.type}</span>
					</button>
				))}
				<SuspenseBoundary fallback={null}>
					<ShortcutHelp />
				</SuspenseBoundary>
			</>
		);
	}

	const setUpRoute = () =>
		setPanel({ title: "Private route setup", routeSetup: undefined });
	const openSearch = () => {
		setPanel("search");
		setQuery("");
	};
	// Overview has no add button of its own; every page of Systems adds what it lists.
	const addActions = addPanel && page !== "overview" && (
		<>
			{page === "network" && !sample && (
				<HeaderAction
					variant="default"
					icon={<AddIcon of={RouteIcon} />}
					label="Add private address"
					{...intent(RouteSetup)}
					onClick={setUpRoute}
				/>
			)}
			<HeaderAction
				variant={page === "network" && !sample ? "outline" : "default"}
				className="hub-add"
				aria-keyshortcuts="Alt+Shift+A"
				icon={<AddIcon of={addIcons[addPanel]} />}
				label={addLabels[addPanel]}
				{...intent(isDevicePanel(addPanel) ? AddDevice : AddService)}
				onClick={() => setPanel(addPanel)}
			/>
		</>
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
	const checkConnection =
		!sample && isAdmin
			? (id: string) => connections.change({ action: "poll", id })
			: undefined;
	async function saveDevice(host: HubHost) {
		if (sample)
			setSampleData({
				...sampleData,
				inventory: { ...inventory, hosts: [...hosts, host] },
			});
		else await refreshArchive();
	}
	function viewSavedDevice(host: HubHost) {
		setDeviceReceipt(undefined);
		device(
			host,
			panel === "add-network"
				? "network"
				: page === "devices"
					? "devices"
					: "onboarding",
		);
	}
	function returnToOverview() {
		setDeviceReceipt(undefined);
		go("overview");
	}
	const trafficCard = <Traffic providers={connections.providers} />;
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
			{!sample && isAdmin && <DnsDriftCheck onUnauthorized={onUnauthorized} />}
		</section>
	);

	function openServiceDestination(s: HubService) {
		const destination = serviceNavigationPage(s);
		if (destination) go(destination);
		else service(s);
	}

	function serviceGrid(
		items: HubService[],
		{
			overview = false,
			navigate = false,
		}: { overview?: boolean; navigate?: boolean } = {},
	) {
		return (
			<section className={overview ? "hub-card hub-services" : "hub-card"}>
				<header className="flex items-center justify-between">
					<h2 className="hub-heading">
						{page === "containers" ? "Docker inventory" : "Apps"}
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
						<span className="hub-caption">
							{countLabel(items.length, "item")}
						</span>
					)}
				</header>
				<div className={overview ? "service-grid" : "service-grid all"}>
					{items.map((s) => (
						<ServiceTile
							key={s.id}
							service={s}
							container={page === "containers"}
							sample={sample}
							select={navigate ? openServiceDestination : service}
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
						className="hub-row device-line w-full gap-3 border-b py-3 last:border-b-0"
						{...intent(DeviceDetail)}
						onClick={() => device(h)}
					>
						<span className="hub-icon text-primary">
							<Server aria-hidden />
						</span>
						<span className="min-w-0 flex-1 @max-[280px]:basis-full">
							<strong className="block">{h.name}</strong>
							<span className="hub-caption block">
								{[h.ip, h.role].filter(Boolean).join(" · ")}
							</span>
						</span>
						<span
							className={needsAttention(h) ? "hub-status warn" : "hub-status"}
							data-urgent={needsAttention(h) || undefined}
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
			providers={nasOf(primary)}
			inspect={inspect}
			select={device}
		/>
	) : (
		devices()
	);
	const mediaServices = services.filter((s) =>
		/media|download|automation|request/i.test(s.category),
	);
	const mediaSummary = {
		model: connections,
		manage: manageConnections,
	};
	const emptyOverview = !sample && hosts.length === 0 && services.length === 0;
	const operationalNotesCard = (
		<section className="hub-card">
			<h2 className="hub-heading">Operational notes</h2>
			{!facts.length && (
				<p className="hub-caption">No operational notes recorded.</p>
			)}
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
				{...intent(() => preloadPage("knowledge"))}
				onClick={() => go("knowledge")}
			>
				Open knowledge base
			</button>
		</section>
	);

	// Overview's setup guide. Unfinished, it comes first: above the Ask bar, the briefing and the cards.
	const setupGuide =
		page === "overview" && !sample && session && isAdmin ? (
			<GettingStarted
				userId={session.user.id}
				archive={privateArchive}
				providers={connections.providers}
				sample={sample}
				isAdmin={isAdmin}
				expanded={welcome}
				saving={savingWizard || wizardLoading}
				error={wizardError}
				wizard={wizard}
				wizardLoaded={!wizardLoading}
				onWizardChange={setWizard}
				onRetry={() => void loadWizard()}
				onOpen={() => void resumeSetup()}
				onNavigate={(destination) =>
					go(destination, destination === "devices" ? "add" : undefined)
				}
				onSkip={() => void exitSetup("skipped")}
				onFinish={() => void exitSetup("completed")}
				onUnauthorized={onUnauthorized}
			/>
		) : null;

	const widgetUserScope =
		sample || !session
			? "sample"
			: `${session.access?.organization?.id ?? "personal"}:${session.user.id}`;
	const renderSmartHome = (overviewPins = false) => (
		<SmartHome
			providers={connections.providers}
			sample={sample}
			inspect={inspect}
			manage={manageConnections}
			onMedia={() => go("media")}
			busy={connections.busy}
			failed={connections.failed}
			userId={widgetUserScope}
			overviewPins={overviewPins}
			scenes={
				!sample && connections.isAdmin ? (
					<SceneControl
						userId={session?.user.id}
						onUnauthorized={onUnauthorized}
					/>
				) : undefined
			}
		/>
	);

	function content() {
		if (knowledgeProblem && !pagesWithoutKnowledge.includes(page))
			return (
				<KnowledgeProblem
					reason={knowledgeProblem}
					canRetry={isAdmin}
					onReload={refreshArchive}
					onUnauthorized={onUnauthorized}
				/>
			);
		switch (page) {
			case "knowledge":
				return (
					<SuspenseBoundary
						fallback={
							<section className="hub-card" aria-busy="true" aria-live="polite">
								<p className="hub-caption">Loading knowledge base…</p>
							</section>
						}
					>
						<KnowledgeExplorer
							archive={sample ? sampleData : privateArchive}
							sample={sample}
							canManage={isAdmin}
							onArchive={onArchive}
							onUnauthorized={onUnauthorized}
						/>
					</SuspenseBoundary>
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
						{networkSetup && (
							<>
								<section className="hub-card space-y-3">
									<p className="auth-eyebrow">Network setup</p>
									<h1 className="hub-title">Connect your network</h1>
									<p className="hub-caption">
										Review the saved network profile and add private ingress
										when you are ready. Existing DNS, proxies and devices stay
										unchanged until you approve a separate action.
									</p>
									<Button
										type="button"
										className="h-11"
										{...intent(() => preloadPage("connections"))}
										onClick={() => go("connections")}
									>
										Return to connections
									</Button>
								</section>
								{networkCard}
							</>
						)}
						{!networkSetup && (
							<Button
								type="button"
								variant="outline"
								className="h-11 justify-self-start"
								{...intent(() => preloadPage("network-setup"))}
								onClick={() => {
									window.location.hash = "network-setup";
								}}
							>
								Run network setup again
							</Button>
						)}
						<SuspenseBoundary
							fallback={
								<section
									className="hub-card"
									aria-busy="true"
									aria-live="polite"
								>
									<p className="hub-caption">Loading connections…</p>
								</section>
							}
						>
							<Connections model={connections} />
						</SuspenseBoundary>
						{!networkSetup && (
							<SuspenseBoundary
								fallback={
									<section
										className="hub-card"
										aria-busy="true"
										aria-live="polite"
									>
										<p className="hub-caption">Loading source suggestions…</p>
									</section>
								}
							>
								<SourceSuggestions
									userId={session.user.id}
									providers={connections.providers}
									inventory={inventory}
									sample={sample}
									isAdmin={isAdmin}
									busy={connections.busy}
									failed={connections.failed}
									notice={connections.notice}
									onInspect={inspect}
									onInspectHost={device}
									onInspectService={service}
									onReviewDevice={(suggestion) => {
										if (suggestion.deviceDraft)
											setPanel({
												title: `Review ${suggestion.title}`,
												addDevice: suggestion.deviceDraft,
											});
									}}
									onReviewService={(suggestion) => {
										if (suggestion.dockerSuggestion)
											setPanel({
												title: "Link service",
												addService: suggestion.dockerSuggestion,
											});
										else if (suggestion.serviceDraft)
											setPanel({
												title: `Review ${suggestion.title}`,
												addServiceDraft: suggestion.serviceDraft,
											});
									}}
									onRefreshProvider={(id) =>
										void connections.change({ action: "poll", id })
									}
									onReloadConnections={() => void connections.load()}
								/>
							</SuspenseBoundary>
						)}
					</>
				);
			case "ai":
				// An open conversation is already on screen above, as the page itself.
				if (inlineAskOpen) return null;
				return (
					<HubAIView
						sample={sample}
						userId={session?.user.id}
						signedIn={!!session}
						isAdmin={isAdmin}
						handoff={assistantHandoff}
						onSample={onSample}
						onKnowledge={() => go("knowledge")}
						onReturnToSource={returnFromAssistant}
						onAdminKeys={
							!sample && isAdmin && canAccessPage("admin", navAccess)
								? () => go("admin")
								: undefined
						}
						onConsumeHandoff={consumeAssistantHandoff}
						onClearContext={clearAssistantContext}
						onApproved={refreshArchive}
						onUnauthorized={onUnauthorized}
					/>
				);
			case "settings":
				return !sample && identified ? (
					<AccountSettings
						session={session}
						onSignOut={onSignOut}
						onAddAccount={onAddAccount}
						onViewSample={() => {
							window.location.hash = "overview";
							onSample(true);
						}}
					/>
				) : (
					<>
						<PageHeader title="Account" />
						<section className="hub-card space-y-3">
							<p className="hub-caption">
								{identified
									? "Return to your private workspace to manage account security."
									: "Sign in to manage your private account and security settings."}
							</p>
							<Button className="h-11" onClick={() => onSample(false)}>
								{identified ? "Return to my hub" : "Sign in"}
							</Button>
						</section>
					</>
				);
			case "admin":
				if (sample)
					return (
						<>
							<PageHeader title="Admin settings" />
							<section className="hub-card space-y-3">
								<p className="hub-caption">
									Administration is available in your private workspace.
								</p>
								<Button className="h-11" onClick={() => onSample(false)}>
									Return to my hub
								</Button>
							</section>
						</>
					);
				if (!session || !isAdmin)
					return (
						<>
							<PageHeader title="Admin settings" />
							<section className="hub-card">
								<p className="hub-caption">Administrator access is required.</p>
							</section>
						</>
					);
				return (
					<div className="space-y-5">
						<PageHeader
							title="Admin settings"
							subtitle="Manage accounts and scoped agent access."
						/>
						<ProxyQuestion settled />
						{runsServer(session) && (
							<>
								<UserAdmin />
								<OAuthAdmin />
								<OAuthClientsAdmin />
							</>
						)}
						<AgentKeys />
					</div>
				);
			case "review":
				return (
					<ReviewPage
						model={routines}
						sample={sample}
						access={navAccess}
						onAsk={canAsk ? ask : undefined}
						onRun={() =>
							void routines.send(
								{ action: "run" },
								"Checks ran. The review is up to date.",
							)
						}
						onAcknowledge={acknowledge}
					/>
				);
			case "routines":
				return (
					<Routines
						model={routines}
						sample={sample}
						onSample={onSample}
						providers={sample ? undefined : connections.providers}
						onOpenConnections={manageConnections}
					/>
				);
			case "overview": {
				if (sampleSetup)
					return (
						<SampleSetupHome
							adding={sampleAdding}
							onAdding={() => setSampleAdding(true)}
							wizard={sampleWizard}
							inventory={inventory}
							onSaved={saveDevice}
							onView={viewSavedDevice}
							onOverview={returnToOverview}
							onCancel={() => setSampleAdding(false)}
							onUnauthorized={onUnauthorized}
						/>
					);
				if (welcome && setupGuide)
					return (
						<>
							<ProxyQuestion />
							{setupGuide}
						</>
					);
				const strip = (
					<ReviewStrip
						review={routines.data?.review}
						sample={sample}
						canManage={!sample && !!routines.data?.canManage}
						access={navAccess}
						busy={routines.busy}
						notice={
							routines.notice ||
							(routines.failed
								? routines.retrying
									? "What needs you could not load. Trying again…"
									: "What needs you could not load. It will retry shortly."
								: "")
						}
						retrying={routines.retrying}
						onRetry={routines.failed ? routines.retry : undefined}
						onAcknowledge={acknowledge}
					/>
				);
				if (emptyOverview) {
					const emptyWidgets: WidgetDefinition[] = [];
					if (!setupOwns)
						emptyWidgets.push({
							id: "inventory",
							title: "Start your inventory",
							defaultSize: 2,
							content: (
								<section className="hub-card hub-empty-workspace">
									<header className="space-y-1">
										<h2 className="hub-heading">Start your inventory</h2>
										<p className="hub-caption">
											Manual-first setup · Nothing is scanned without approval.
											Record devices, services, and notes at your own pace.
										</p>
									</header>
									{isAdmin && (
										<Button
											type="button"
											className="mt-1 h-11 w-full"
											{...intent(AddDevice)}
											onClick={() => setPanel("add")}
										>
											<Plus aria-hidden />
											Add device
										</Button>
									)}
									<div className="hub-empty-actions">
										{!isAdmin && (
											<button
												type="button"
												className="hub-row w-full border-b py-3"
												{...intent(() => preloadPage("devices"))}
												onClick={() => go("devices")}
											>
												<span className="hub-icon text-primary">
													<Server aria-hidden="true" />
												</span>
												<span className="min-w-0 flex-1">
													<strong className="block truncate">Devices</strong>
													<span className="hub-caption block truncate">
														Record a server, NAS, router, or workstation
													</span>
												</span>
												<ChevronRight
													aria-hidden="true"
													className="size-4 shrink-0 text-muted-foreground"
												/>
											</button>
										)}
										<button
											type="button"
											className="hub-row w-full border-b py-3"
											{...intent(() => isAdmin && AddService.preload())}
											onClick={() =>
												isAdmin ? setPanel("add-service") : go("services")
											}
										>
											<span className="hub-icon text-primary">
												<LayoutGrid aria-hidden="true" />
											</span>
											<span className="min-w-0 flex-1">
												<strong className="block truncate">
													{isAdmin ? "Add a local app" : "Apps"}
												</strong>
												<span className="hub-caption block truncate">
													Track apps, ports, containers, and local URLs
												</span>
											</span>
											<ChevronRight
												aria-hidden="true"
												className="size-4 shrink-0 text-muted-foreground"
											/>
										</button>
										<button
											type="button"
											className="hub-row w-full border-b py-3 last:border-b-0"
											{...intent(() => preloadPage("knowledge"))}
											onClick={() => go("knowledge")}
										>
											<span className="hub-icon text-primary">
												<BookOpen aria-hidden="true" />
											</span>
											<span className="min-w-0 flex-1">
												<strong className="block truncate">
													Open knowledge base
												</strong>
												<span className="hub-caption block truncate">
													Import a snapshot or write operational notes
												</span>
											</span>
											<ChevronRight
												aria-hidden="true"
												className="size-4 shrink-0 text-muted-foreground"
											/>
										</button>
										{isAdmin && (
											<button
												type="button"
												className="hub-row w-full py-3"
												{...intent(() => preloadPage("connections"))}
												onClick={() => go("connections")}
											>
												<span className="hub-icon text-primary">
													<Plug aria-hidden="true" />
												</span>
												<span className="min-w-0 flex-1">
													<strong className="block truncate">
														Connect optional sources
													</strong>
													<span className="hub-caption block truncate">
														{connections.providers.length
															? `${countLabel(connections.providers.length, "connection")} saved`
															: "Pair read-only providers when you are ready"}
													</span>
												</span>
												<ChevronRight
													aria-hidden="true"
													className="size-4 shrink-0 text-muted-foreground"
												/>
											</button>
										)}
									</div>
								</section>
							),
						});
					emptyWidgets.push({
						id: "connections",
						title: "Hub connections",
						defaultSize: setupOwns ? 4 : 2,
						content: (
							<SuspenseBoundary
								fallback={
									<section
										className="hub-card"
										aria-busy="true"
										aria-live="polite"
									>
										<p className="hub-caption">Loading hub connections…</p>
									</section>
								}
							>
								<NetworkAdapters
									title="Hub connections"
									model={connections}
									manage={manageConnections}
									showSchedule
									link={{ label: "View network", open: () => go("network") }}
								/>
							</SuspenseBoundary>
						),
					});
					if (
						connections.providers.some(({ driver }) =>
							ALL_MEDIA_DRIVERS.includes(driver),
						)
					) {
						emptyWidgets.push(
							{
								id: "playing",
								title: "Now playing",
								defaultSize: 4,
								content: (
									<PlayingSummary {...mediaSummary} open={() => go("media")} />
								),
							},
							{
								id: "downloads",
								title: "Downloads",
								defaultSize: 4,
								content: (
									<QueueSummary {...mediaSummary} open={openDownloads} />
								),
							},
						);
					}
					if (facts.length > 0)
						emptyWidgets.push({
							id: "notes",
							title: "Operational notes",
							defaultSize: 4,
							content: operationalNotesCard,
						});
					if (!setupOwns)
						emptyWidgets.push({
							id: "network",
							title: "Local network",
							defaultSize: 4,
							content: networkCard,
						});
					emptyWidgets.push({
						id: "provider-readings",
						title: "Provider readings",
						defaultSize: 4,
						content: (
							<ProviderReadings
								view="overview"
								model={connections}
								manage={manageConnections}
								inspect={inspect}
							/>
						),
					});
					return (
						<>
							{strip}
							<WidgetGrid
								screen="overview"
								label="Overview widgets"
								definitions={emptyWidgets}
							/>
							{renderSmartHome(true)}
						</>
					);
				}
				const overviewWidgets: WidgetDefinition[] = [
					{ id: "storage", title: "Storage", defaultSize: 2, content: storage },
					{
						id: "traffic",
						title: "Network traffic",
						defaultSize: 2,
						content: sample ? (
							<SampleTraffic open={() => go("network")} />
						) : (
							<Traffic
								providers={connections.providers}
								open={() => go("network")}
							/>
						),
					},
					{
						id: "services",
						title: "Apps",
						defaultSize: 2,
						content: serviceGrid(overviewServices(services), {
							overview: true,
							navigate: true,
						}),
					},
					{
						id: "playing",
						title: "Now playing",
						defaultSize: 2,
						content: sample ? (
							<NowPlaying inspect={inspect} open={() => go("media")} />
						) : (
							<PlayingSummary {...mediaSummary} open={() => go("media")} />
						),
					},
					{
						id: "downloads",
						title: "Downloads",
						defaultSize: 4,
						content: sample ? (
							<Queue {...queueProps} open={() => go("downloads")} />
						) : (
							<QueueSummary {...mediaSummary} open={openDownloads} />
						),
					},
				];
				if (!sample) {
					if (!setupOwns)
						overviewWidgets.push({
							id: "network",
							title: "Local network",
							defaultSize: 4,
							content: networkCard,
						});
					overviewWidgets.push(
						{
							id: "notes",
							title: "Operational notes",
							defaultSize: 4,
							content: operationalNotesCard,
						},
						{
							id: "provider-readings",
							title: "Provider readings",
							defaultSize: 4,
							content: (
								<ProviderReadings
									view="overview"
									model={connections}
									manage={manageConnections}
									inspect={inspect}
								/>
							),
						},
					);
					if (primary)
						overviewWidgets.push({
							id: "devices",
							title: "Managed devices",
							defaultSize: 4,
							content: devices(),
						});
				}
				return (
					<>
						{strip}
						<WidgetGrid
							screen="overview"
							label="Overview widgets"
							definitions={overviewWidgets}
						/>
						{renderSmartHome(true)}
					</>
				);
			}
			case "devices": {
				if (selectedDeviceId !== undefined) {
					const activeHost = hosts.find((h) => h.id === selectedDeviceId);
					return (
						<DeviceDetail
							host={activeHost}
							known={activeHost && knownDevices.data?.[activeHost.id]}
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
							onKindSaved={refreshArchive}
							onUnauthorized={onUnauthorized}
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
								.filter(
									(h) =>
										h.drives?.length ||
										h.volumes?.length ||
										(!sample &&
											matchNasProviders(h, connections.providers).some(
												(p) => p.reading?.ok,
											)),
								)
								.map((host) => (
									<StoragePanel
										key={host.id}
										host={host}
										sample={sample}
										providers={
											sample
												? []
												: matchNasProviders(host, connections.providers)
										}
										inspect={inspect}
										select={device}
									/>
								))}
							{!sample && (
								<SuspenseBoundary
									fallback={
										<p className="hub-caption" aria-busy="true">
											Loading device details…
										</p>
									}
								>
									<NasSummary
										model={connections}
										inventory={inventory}
										select={device}
									/>
								</SuspenseBoundary>
							)}
						</div>
						<ProviderReadings
							view="devices"
							model={connections}
							manage={manageConnections}
							inspect={inspect}
						/>
						<SuspenseBoundary
							fallback={
								<section
									className="hub-card"
									aria-busy="true"
									aria-live="polite"
								>
									<p className="hub-caption">Loading inventory…</p>
								</section>
							}
						>
							{!sample && session ? (
								<DeviceInventoryDb
									userId={session.user.id}
									hosts={hosts}
									canEdit={isAdmin}
									services={services}
									selectDevice={device}
									selectService={service}
									onSaved={refreshArchive}
								/>
							) : (
								<InventoryTable
									hosts={hosts}
									services={services}
									selectDevice={device}
									selectService={service}
								/>
							)}
						</SuspenseBoundary>
					</>
				);
			}
			case "network":
				return (
					<>
						{sample ? <SampleTraffic /> : trafficCard}
						{!sample && (
							<SuspenseBoundary
								fallback={
									<p className="hub-caption" aria-busy="true">
										Loading network summary…
									</p>
								}
							>
								<div className="hub-top">
									<NasRoute
										model={connections}
										hosts={hosts}
										services={services}
										select={device}
										manage={manageConnections}
									/>
									<NetworkAdapters
										title="Adapters"
										model={connections}
										manage={manageConnections}
										link={
											manageConnections && {
												label: "Manage",
												open: manageConnections,
											}
										}
									/>
								</div>
							</SuspenseBoundary>
						)}
						{!sample && (
							<SuspenseBoundary
								fallback={
									<section className="hub-card" aria-busy="true">
										<p className="hub-caption">Loading private routes…</p>
									</section>
								}
							>
								<PrivateRoutes
									model={connections}
									hosts={hosts}
									services={services}
									inspect={inspect}
									manage={manageConnections}
								/>
							</SuspenseBoundary>
						)}
						<ProviderReadings
							view="network"
							model={connections}
							manage={manageConnections}
							inspect={inspect}
						/>
						<SuspenseBoundary
							fallback={
								<section className="hub-card" aria-busy="true">
									<p className="hub-caption">Loading service counts…</p>
								</section>
							}
						>
							<ServiceHostChart hosts={hosts} services={services} />
						</SuspenseBoundary>
						<SuspenseBoundary
							fallback={
								<section
									className="hub-card"
									aria-busy="true"
									aria-live="polite"
								>
									<p className="hub-caption">Loading network topology…</p>
								</section>
							}
						>
							<NetworkTopology
								inventory={inventory}
								inspect={inspect}
								selectDevice={device}
								selectService={service}
							/>
						</SuspenseBoundary>
					</>
				);
			case "containers":
				return (
					<>
						<SuspenseBoundary
							fallback={
								<section
									className="hub-card"
									aria-busy="true"
									aria-live="polite"
								>
									<p className="hub-caption">Loading container inventory…</p>
								</section>
							}
						>
							<ContainerInventory
								model={connections}
								services={services}
								manage={manageConnections}
								inspect={inspect}
								onOpenPage={go}
								onLink={
									!sample && isAdmin
										? (suggestion) =>
												setPanel({
													title: "Link service",
													addService: suggestion,
												})
										: undefined
								}
								onViewLogs={
									!sample && isAdmin
										? (target) =>
												setPanel({
													title: `Logs · ${target.containerName}`,
													containerLogs: target,
												})
										: undefined
								}
							/>
						</SuspenseBoundary>
						{serviceGrid(containers, { navigate: true })}
					</>
				);
			case "services":
				return (
					<>
						{!sample && (
							<SuspenseBoundary
								fallback={
									<section className="hub-card" aria-busy="true">
										<p className="hub-caption">Loading connected services…</p>
									</section>
								}
							>
								<ConnectedServices
									model={connections}
									hosts={hosts}
									services={services}
									open={go}
									manage={manageConnections}
								/>
								<AvailableContainers
									model={connections}
									services={services}
									onContainers={() => go("containers")}
									onLink={
										isAdmin
											? (suggestion) =>
													setPanel({
														title: "Link service",
														addService: suggestion,
													})
											: undefined
									}
								/>
							</SuspenseBoundary>
						)}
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
				return renderSmartHome();
			case "media":
				if (!sample)
					return (
						<MediaView
							model={connections}
							services={mediaServices}
							inspect={inspect}
							manage={manageConnections}
							onOpenDownloads={openDownloads}
							onOpenRequests={() => go("requests")}
							onSelectService={service}
						/>
					);
				return (
					<>
						<NowPlaying inspect={inspect} />
						<Queue {...queueProps} open={() => go("downloads")} />
						{serviceGrid(mediaServices)}
					</>
				);
			case "downloads":
				if (!sample)
					return (
						<DownloadsView
							model={connections}
							userId={session?.user.id}
							onUnauthorized={onUnauthorized}
							inspect={inspect}
							manage={manageConnections}
							onOpenRequests={() => go("requests")}
							initialId={openedTransfer}
						/>
					);
				return (
					<Queue
						{...queueProps}
						review={
							canAccessPage("requests", navAccess)
								? () => go("requests")
								: undefined
						}
					/>
				);
			case "requests":
				if (!sample) {
					if (isAdmin)
						return (
							<SuspenseBoundary
								fallback={
									<section
										className="hub-card"
										aria-busy="true"
										aria-live="polite"
									>
										<p className="hub-caption">Loading media requests…</p>
									</section>
								}
							>
								<MediaRequests
									userId={session?.user.id}
									providers={connections.providers}
									manageConnections={manageConnections}
									onUnauthorized={onUnauthorized}
									openDownloads={() => go("downloads")}
									openMedia={() => go("media")}
								/>
							</SuspenseBoundary>
						);
					return (
						<MemberRequestsView
							model={connections}
							inspect={inspect}
							onOpenDownloads={() => go("downloads")}
						/>
					);
				}
				return (
					<RequestReview
						approved={approved}
						approve={() => setApproved(true)}
						open={() => go("downloads")}
						openMedia={() => go("media")}
					/>
				);
			case "more":
				return (
					<HubMoreView
						groups={moreGroups}
						accountPages={accountPages}
						status={
							sample || connections.failed
								? undefined
								: moreStatus(connections.providers)
						}
						onIntent={preloadPage}
						onNavigate={go}
						onNotifications={openNotifications}
						onSearch={openSearch}
						onRestartSetupDemo={
							sample
								? restartSample
								: canAccessPage("admin", navAccess)
									? resumeSetup
									: undefined
						}
						setupBusy={!sample && (savingWizard || wizardLoading)}
						setupError={!sample && wizardError}
						setupActionLabel={
							sample ? "Restart setup demo" : "Open setup guide"
						}
					/>
				);
		}
	}

	const overviewLine = sampleSetup
		? "This sample shows how devices, services and alerts fit together."
		: overviewSubtitle({
				sample,
				hosts: hosts.length,
				services: services.length,
				facts: facts.length,
				containers: containers.length,
			});
	/** One plain line about the page, or what its readings say. */
	function pageSubtitle(): ReactNode {
		switch (page) {
			case "overview":
				return (
					<p className={sampleSetup ? undefined : "hidden md:block"}>
						{overviewLine}
					</p>
				);
			case "devices":
				return "The machines on your network";
			case "network":
				return (
					<p data-network-subtitle>
						How devices and apps are reached
						{!sample && domain ? ` · ${domain}` : ""}
					</p>
				);
			case "containers":
				return "What runs your apps, and how it was set up";
			case "services":
				return "What you open and use";
			case "review":
				return "What needs you, and what was checked";
			case "media":
				return (
					!sample &&
					mediaHeaderSummary(
						connections.providers,
						connections.failed,
						connections.busy,
					)
				);
			case "downloads":
				return (
					!sample &&
					downloadsHeaderSummary(
						connections.providers,
						connections.failed,
						connections.busy,
					)
				);
		}
	}
	const pageFrame = {
		slot: actionSlot,
		back:
			backPage && !welcome && !networkSetup
				? {
						label: `Back to ${PAGE_LABELS[backPage]}`,
						onClick: () => go(backPage),
					}
				: undefined,
	};
	const workspaceAction = () => {
		if (sample) {
			closeTabletOverlay("main");
			onSample(false);
		} else {
			go("settings");
		}
	};
	function openNotifications() {
		if (sample || session) {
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
	const deviceDraft =
		panel && typeof panel === "object" && "addDevice" in panel
			? panel.addDevice
			: undefined;
	const initialProfile = panel === "add-network" ? "network" : undefined;
	const formKey = deviceDraft?.key ?? initialProfile ?? "blank";
	// A form that waits for its return comes before the receipt of something saved meanwhile.
	const formWaits =
		returnTo?.form?.key === formKey && deviceReceipt?.key !== formKey;
	const shownReceipt =
		deviceReceipt &&
		!formWaits &&
		(deviceReceipt.key === formKey ||
			(panel === "add" && deviceReceipt.key !== "network"))
			? deviceReceipt
			: undefined;
	function connectionsFrom(from: Panel, form?: DeviceFormState) {
		// A receipt's own way to Connections never replaces a typed form that waits.
		setReturnTo((was) => (!form && was?.form ? was : { panel: from, form }));
		go("connections");
	}
	/** Forget where to return to, unless that is another device's form. */
	const forgetForm = () =>
		setReturnTo((was) =>
			was?.form && was.form.key !== formKey ? was : undefined,
		);
	function closePanel() {
		setPanel(undefined);
		if (isServicePanel(panel)) {
			setReturnTo((was) => (isServicePanel(was?.panel) ? undefined : was));
			if (shownServiceReceipt && routeSettled(shownServiceReceipt, sample))
				setServiceReceipt(undefined);
			return;
		}
		// Closing another dialog leaves the typed form alone, and a receipt that may still get a result.
		if (!isDevicePanel(panel)) return;
		forgetForm();
		if (
			shownReceipt &&
			receiptSettled(
				receiptLines({
					receipt: shownReceipt,
					host: hosts.find(({ id }) => id === shownReceipt.host.id),
					providers: connections.providers,
					sample,
				}),
			)
		)
			setDeviceReceipt(undefined);
	}
	const startedFrom =
		typeof requestedPanel === "object" && "receipt" in requestedPanel
			? requestedPanel.receipt
			: undefined;
	const inSampleWizard = sampleSetup && sampleAdding;
	useSurfaceHistory<Panel | "sample-setup" | "ask">({
		surface:
			requestedPanel ??
			(inSampleWizard ? "sample-setup" : askCovers.current ? "ask" : undefined),
		levels: () =>
			requestedPanel
				? (inSampleWizard
						? 1 + stepsBehind(sampleWizard.current)
						: Number(askCovers.current)) + (startedFrom ? 2 : 1)
				: 1,
		root: () => (requestedPanel ? dialogContent.current : sampleWizard.current),
		onBack: () => {
			if (startedFrom) setPanel(startedFrom);
			else if (requestedPanel) closePanel();
			else if (inSampleWizard) setSampleAdding(false);
			else setAskExpanded(false);
		},
		onReopen: (surface) => {
			if (surface === "sample-setup") setSampleAdding(true);
			else if (surface === "ask") setAskExpanded(true);
			else setPanel(surface);
		},
		onLeave: () => {
			// A page that opens with its own dialog keeps it.
			if (!pendingPanel.current) setPanel(undefined);
			setSampleAdding(false);
			uncoverPage();
		},
	});
	const linkDraft =
		panel && typeof panel === "object" && "addService" in panel
			? panel.addService
			: undefined;
	const serviceDraft =
		panel && typeof panel === "object" && "addServiceDraft" in panel
			? panel.addServiceDraft
			: undefined;
	const serviceHostId =
		panel && typeof panel === "object" && "addServiceHostId" in panel
			? panel.addServiceHostId
			: undefined;
	const serviceKey =
		linkDraft?.key ??
		serviceDraft?.key ??
		(serviceHostId
			? `host:${serviceHostId}`
			: panel === "link-container"
				? "container"
				: "blank");
	const shownServiceReceipt =
		serviceReceipt?.key === serviceKey ||
		(panel === "add-service" && serviceReceipt?.key !== "container")
			? serviceReceipt
			: undefined;
	/** Undefined while they could not be read, and in the sample. */
	const savedProviders =
		sample ||
		connections.failed ||
		(connections.busy && !connections.providers.length)
			? undefined
			: connections.providers;
	const widePanel =
		isDevicePanel(panel) ||
		isServicePanel(panel) ||
		(panel && typeof panel === "object" && "routeSetup" in panel);
	return (
		<div
			className="anchor-hub"
			data-desktop-nav={desktopCollapsed ? "collapsed" : "expanded"}
			data-tablet-nav={tabletOverlayOpen ? "expanded" : "collapsed"}
			onClickCapture={({ target }) => {
				lastPressed.current =
					target instanceof Element ? target.closest("button") : null;
			}}
		>
			{/* A button, since the address after # names the screen. */}
			<button
				type="button"
				className="hub-skip"
				inert={tabletOverlayOpen}
				onClick={() => main.current?.focus()}
			>
				Skip to content
			</button>
			{tabletOverlayOpen && (
				<button
					type="button"
					className="hub-rail-backdrop"
					aria-label="Collapse navigation"
					tabIndex={-1}
					onClick={() => closeTabletOverlay("toggle")}
				/>
			)}
			<HubNavRail
				groups={primaryGroups}
				accountPages={accountPages}
				activePage={activePage}
				compact={railCompact}
				overlay={tabletOverlayOpen}
				sample={sample}
				signedIn={identified}
				owner={owner}
				searchHint={onMac ? "⌥ K" : "Alt K"}
				accountMenuOpen={accountMenuOpen}
				railRef={railRef}
				toggleRef={railToggleRef}
				onIntent={preloadPage}
				onNavigate={go}
				onNotifications={openNotifications}
				onNotificationsIntent={() =>
					(sample || session) && NotificationCenter.preload()
				}
				onSearch={openSearch}
				onToggle={toggleRail}
				onWorkspaceAction={workspaceAction}
				onAccountMenuOpenChange={setAccountMenuOpen}
			/>
			<ScreenStatus label={!panel ? pendingLabel : undefined} />
			<main
				ref={main}
				aria-busy={target !== route || undefined}
				onFocus={(event) => {
					lastFocus.current = event.target;
					// Browsers call a clicked text field keyboard focus too; the page stays under the pointer.
					if (lastInput.current !== "pointer")
						keepClear(event.target, lastInput.current === "radio arrow");
					if (lastInput.current === "radio arrow") lastInput.current = "key";
				}}
				tabIndex={-1}
				className="hub-main"
				inert={tabletOverlayOpen}
				aria-hidden={tabletOverlayOpen || undefined}
			>
				<PageFrame value={pageFrame}>
					{(sample || otherOrganization) && (
						<div className="hub-context">
							<span className="min-w-0 wrap-anywhere">
								{sample ? "Sample data" : otherOrganization}
							</span>
							{sample && (
								<button
									type="button"
									className="hub-workspace"
									aria-label={
										identified
											? "Return to my private hub"
											: "Sign in to your private hub"
									}
									onClick={workspaceAction}
								>
									<LogIn aria-hidden className="size-4 shrink-0" />
									{identified ? "My hub" : "Sign in"}
								</button>
							)}
						</div>
					)}
					{!(
						welcome ||
						networkSetup ||
						(page === "knowledge" && !knowledgeProblem) ||
						["ai", "settings", "admin"].includes(page) ||
						(page === "devices" && selectedDeviceId !== undefined)
					) && (
						<PageHeader
							title={title}
							subtitle={pageSubtitle()}
							actions={addActions}
							actionsRef={setActionSlot}
						>
							{subnav && (
								<HubSubnav
									group={subnav.group}
									pages={subnav.pages}
									activePage={activePage}
									onIntent={preloadPage}
									onNavigate={go}
								/>
							)}
						</PageHeader>
					)}
					{returnTo && page === "connections" && (
						<section
							aria-label="Setup in progress"
							className="hub-card mb-4 flex flex-wrap items-center justify-between gap-3"
						>
							<p className="hub-caption">
								Your setup is kept until you are done here.
							</p>
							<Button
								type="button"
								className="h-11 w-full sm:w-auto"
								{...intent(
									isServicePanel(returnTo.panel) ? AddService : AddDevice,
								)}
								onClick={() => setPanel(returnTo.panel)}
							>
								{backLabel(returnTo.panel)}
							</Button>
						</section>
					)}
					{!welcome && !knowledgeProblem && setupGuide && (
						// A finished guide shows nothing, and then leaves no gap.
						<div className="mb-4 empty:hidden">{setupGuide}</div>
					)}
					{canAsk &&
						page !== "ai" &&
						!sampleSetup &&
						!welcome &&
						!networkSetup && (
							<HubAssistantBar
								count={routines.data?.review?.waiting}
								expanded={inlineAskOpen && askExpanded}
								conversationOpen={inlineAskOpen}
								context={assistantContext}
								manualActions={assistantManualActions}
								setupPaths={assistantSetupPaths}
								sample={sample}
								signedIn={!!session}
								onIntent={intent(...askScreens).onFocus}
								onAsk={openAsk}
								onDraftHandoff={openInlineAsk}
								onRunAction={runAssistantAction}
								onSetupPath={runAssistantSetupPath}
								onSampleAction={sample ? workspaceAction : undefined}
							/>
						)}
					{!welcome && !networkSetup && (
						<SuspenseBoundary fallback={null}>
							<WorkspaceHotkeys
								addLabel={addPanel && addLabels[addPanel]}
								onSearch={() => openHotkeyPanel("search")}
								onAdd={() => addPanel && openHotkeyPanel(addPanel)}
								onHelp={() => openHotkeyPanel("search")}
							/>
						</SuspenseBoundary>
					)}
					{canAsk && askShown && assistantHandoff && (
						// Another user or workspace gets a new panel by structure, never the old one for a frame.
						// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: it only watches for links inside, which answer the keyboard themselves
						<div
							key={workspaceScope}
							hidden={welcome || networkSetup}
							onClick={followAskLink}
						>
							<SuspenseBoundary
								fallback={
									<section
										className="hub-card"
										aria-busy="true"
										aria-live="polite"
									>
										<p className="hub-caption">Loading Ask…</p>
									</section>
								}
							>
								<InlineAskPanel
									askId={assistantHandoff.id}
									context={assistantHandoff.context}
									fullPage={page === "ai"}
									expanded={askExpanded}
									modal={askOverPage}
									onExpandedChange={setAskExpanded}
									onClose={closeInlineAsk}
								>
									<HubAIView
										embedded={page !== "ai"}
										sample={sample}
										userId={session?.user.id}
										signedIn={!!session}
										isAdmin={isAdmin}
										handoff={assistantHandoff}
										onSample={onSample}
										onKnowledge={() => go("knowledge")}
										onReturnToSource={
											page === "ai" ? returnFromAssistant : undefined
										}
										onAdminKeys={
											!sample && isAdmin && canAccessPage("admin", navAccess)
												? () => go("admin")
												: undefined
										}
										onConsumeHandoff={consumeAssistantHandoff}
										onClearContext={clearAssistantContext}
										onAttachContext={
											page === "ai" ? undefined : attachAssistantContext
										}
										onApproved={refreshArchive}
										onUnauthorized={onUnauthorized}
									/>
								</InlineAskPanel>
							</SuspenseBoundary>
						</div>
					)}
					<div className="hub-body">
						<WidgetLayoutProvider
							key={widgetUserScope}
							userScope={widgetUserScope}
						>
							<SuspenseBoundary
								key={`${workspaceScope}:${page}:${welcome}:${networkSetup}:${selectedDeviceId ?? ""}`}
								fallback={
									<section
										className="hub-card"
										aria-busy="true"
										aria-live="polite"
									>
										<p className="hub-caption">Loading…</p>
									</section>
								}
							>
								{content()}
							</SuspenseBoundary>
						</WidgetLayoutProvider>
					</div>
				</PageFrame>
			</main>
			<HubMobileTabs
				tabs={mobileTabs}
				activeTab={currentMobileTab}
				onIntent={preloadPage}
				onNavigate={go}
			/>
			<Dialog.Root
				open={!!panel}
				onOpenChange={(open) => {
					if (!open) closePanel();
				}}
			>
				<Dialog.Portal>
					<Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs" />
					<HubDialogContent
						scrollRef={dialogContent}
						closeRef={dialogClose}
						onOpenAutoFocus={() => {
							dialogInteracted.current = false;
							const { activeElement } = document;
							dialogOpener.current =
								activeElement instanceof HTMLElement &&
								activeElement !== document.body &&
								activeElement !== main.current
									? activeElement
									: hotkeyDialog.current
										? null // The button pressed last has nothing to do with it.
										: lastPressed.current;
						}}
						onCloseAutoFocus={(event) => {
							event.preventDefault();
							dialogFocusTarget(
								dialogOpener.current,
								main.current,
								hotkeyDialog.current,
							)?.focus({
								preventScroll: true,
							});
							hotkeyDialog.current = false;
						}}
						onPointerDownCapture={() => {
							dialogInteracted.current = true;
						}}
						onKeyDownCapture={() => {
							dialogInteracted.current = true;
						}}
						className={
							panel === "notifications"
								? "notification-dialog"
								: widePanel
									? "wide"
									: undefined
						}
					>
						<ScreenStatus label={panel ? pendingLabel : undefined} />
						<Dialog.Title className="hub-heading pr-12">
							{panel === "notifications"
								? "Notifications"
								: panel === "search"
									? "Search dashboard"
									: typeof panel === "string"
										? addLabels[panel]
										: panel?.title}
						</Dialog.Title>
						<Dialog.Description className="hub-caption mt-1">
							{panel === "notifications"
								? sample
									? "Sample in-app activity · No push messages are sent"
									: "Private in-app activity and optional alerts for this browser"
								: sample
									? "Sample data · Changes stay in this tab"
									: "Signed-in workspace · Private knowledge base"}
							{(isDevicePanel(panel) || isServicePanel(panel)) &&
								` · Close to return to ${selectedHost?.name ?? title}`}
						</Dialog.Description>
						<SuspenseBoundary
							key={typeof panel === "object" ? panel.title : panel}
							fallback={
								<p
									className="hub-caption mt-4"
									aria-busy="true"
									aria-live="polite"
								>
									Loading…
								</p>
							}
						>
							{panel === "notifications" ? (
								<NotificationCenter
									model={routines}
									sample={sample}
									access={navAccess}
									onNavigate={go}
									onClose={() => setPanel(undefined)}
								/>
							) : panel === "search" ? (
								searchResults()
							) : isDevicePanel(panel) ? (
								<AddDevice
									key={formKey}
									initialProfile={initialProfile}
									draft={deviceDraft}
									inventory={inventory}
									sample={sample}
									onUnauthorized={onUnauthorized}
									onSaved={saveDevice}
									onSetupRoute={
										canPreviewRoutes
											? (host, label) =>
													setPanel({
														title: "Private route setup",
														routeSetup: {
															targetType: "host",
															targetId: host.id,
														},
														receipt: panel,
														label,
													})
											: undefined
									}
									onTagNas={
										!sample && isAdmin
											? (host) =>
													setPanel({
														title: "Tailscale tag:nas",
														tagNas: host,
														receipt: panel,
													})
											: undefined
									}
									onView={viewSavedDevice}
									onOverview={returnToOverview}
									onCancel={closePanel}
									onEnableAlerts={
										!sample && session ? openNotifications : undefined
									}
									providers={savedProviders}
									scan={setup.data?.view}
									scanPending={setup.isLoading}
									scanFailed={setup.isError && !setup.data}
									onConnections={
										sample || !isAdmin
											? undefined
											: (form) => connectionsFrom(panel ?? "add", form)
									}
									receipt={shownReceipt}
									onReceipt={(next) => {
										// A later step of a saved device leaves a newer form alone.
										if (typeof next !== "function") forgetForm();
										setDeviceReceipt(next);
									}}
									onCheck={checkConnection}
									resume={
										returnTo?.form?.key === formKey ? returnTo.form : undefined
									}
								/>
							) : isServicePanel(panel) ? (
								<AddService
									key={serviceKey}
									receiptKey={serviceKey}
									linkContainer={panel === "link-container"}
									suggestion={linkDraft}
									draft={serviceDraft}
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
											? (service, label) =>
													setPanel({
														title: "Private route setup",
														routeSetup: {
															targetType: "service",
															targetId: service.id,
														},
														receipt: panel,
														label,
													})
											: undefined
									}
									onView={(page) => {
										setServiceReceipt(undefined);
										go(page);
									}}
									providers={savedProviders}
									onConnections={
										sample || !isAdmin
											? undefined
											: () => connectionsFrom(panel ?? "add-service")
									}
									receipt={shownServiceReceipt}
									onReceipt={setServiceReceipt}
									onCheck={checkConnection}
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
									onManageConnections={() =>
										panel.receipt
											? connectionsFrom(panel.receipt)
											: go("connections")
									}
									onCompleted={refreshArchive}
									onOutcome={(preview, outcome) => {
										setDeviceReceipt(
											(was) => was && recordRoute(was, preview, outcome),
										);
										setServiceReceipt(
											(was) => was && recordRoute(was, preview, outcome),
										);
									}}
									label={panel.label}
									closeLabel={panel.receipt && backLabel(panel.receipt)}
									onKeepPrivateIp={
										panel.receipt &&
										(() => {
											const nameless = <
												R extends DeviceReceipt | ServiceReceipt,
											>(
												was?: R,
											) => (was?.address ? was : was && { ...was, label: "" });
											if (isServicePanel(panel.receipt))
												setServiceReceipt(nameless);
											else setDeviceReceipt(nameless);
											setPanel(panel.receipt);
										})
									}
									onUnauthorized={onUnauthorized}
									onClose={() => setPanel(panel.receipt)}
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
									onManageConnections={() =>
										panel.receipt
											? connectionsFrom(panel.receipt)
											: go("connections")
									}
									onOutcome={(preview, outcome) =>
										setDeviceReceipt(
											(was) => was && recordTag(was, preview, outcome),
										)
									}
									closeLabel={panel.receipt && backLabel(panel.receipt)}
									onUnauthorized={onUnauthorized}
									onClose={() => setPanel(panel.receipt)}
								/>
							) : panel && "containerLogs" in panel ? (
								<ContainerLogsPanel
									target={panel.containerLogs}
									onUnauthorized={onUnauthorized}
									onAskAboutLogs={
										!sample && isAdmin
											? (selection) => {
													setPanel(undefined);
													openAssistantHandoff({
														draft: `Explain the recent logs for container ${selection.containerName}.`,
														context: assistantContext,
														containerLogs: selection,
														initialView: "chat",
													});
												}
											: undefined
									}
								/>
							) : panel ? (
								<>
									<Details fields={panel.fields} />
									{panel.route && (
										<Button
											type="button"
											variant="outline"
											className="mt-4 h-11 w-full"
											{...intent(RouteSetup)}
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
											{...intent(TailscaleTagging)}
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
							<span ref={focusLoadedDialogControl} hidden />
						</SuspenseBoundary>
					</HubDialogContent>
				</Dialog.Portal>
			</Dialog.Root>
		</div>
	);
}

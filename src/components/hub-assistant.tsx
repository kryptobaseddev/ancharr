import {
	ArrowLeft,
	BookOpen,
	Cpu,
	KeyRound,
	SlidersHorizontal,
	Sparkles,
} from "lucide-react";
import { Dialog } from "radix-ui";
import { type ReactElement, useEffect, useRef, useState } from "react";
import type { SelectedContainerLogsContext } from "#/lib/adapters/docker-logs";
import type { PageContextRef } from "#/lib/ai/page-context";
import { useOnlineStatus } from "#/lib/offline-status";
import { HubDialogContent } from "./hub-dialog";
import {
	canAccessPage,
	DESKTOP_PAGES,
	type DesktopPage,
	type DeviceDetailSource,
	deviceDetailHash,
	type HubPage,
	type NavAccess,
	PAGE_LABELS,
} from "./hub-navigation";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

const MAX_LABEL_LEN = 48;
const DESKTOP_SET = new Set<DesktopPage>(DESKTOP_PAGES);
const DEVICE_SOURCES = new Set<DeviceDetailSource>([
	"devices",
	"overview",
	"network",
	"onboarding",
]);

/** Minimal device reference for visible labels and canonical device hashes. */
export interface AssistantDeviceRef {
	id: string;
	name: string;
	planned?: boolean;
	nasEligible?: boolean;
}

/** Validated canonical destination for returning from Hub AI to its source view or device. */
export type AssistantReturnTarget =
	| { kind: "page"; page: DesktopPage; label: string; hash: string }
	| {
			kind: "device";
			deviceId: string;
			deviceName: string;
			from: DeviceDetailSource;
			label: string;
			hash: string;
	  };

/** User-facing context carried between a workspace screen and Hub AI. */
export interface AssistantContext {
	page: HubPage;
	/** Short visible label only (e.g. "Media NAS" or "Containers"), never opaque IDs. */
	label: string;
	/** Short breadcrumb label (e.g. "Devices · Media NAS" or "Network"). */
	scopeLabel: string;
	/** Single validated canonical return target. */
	returnTarget: AssistantReturnTarget;
}

/** Editable handoff from any workspace screen into Hub AI; never auto-sends. */
export interface AssistantHandoff {
	id: number;
	draft: string;
	context?: AssistantContext;
	/** Explicitly user-selected single container whose bounded logs may be included in Hub AI. */
	containerLogs?: SelectedContainerLogsContext;
	initialView?: "chat" | "settings" | "mcp";
}

/** High-value manual actions executable without any configured AI model or key. */
export type AssistantManualActionId =
	| "search"
	| "run-checks"
	| "add-device"
	| "add-network"
	| "link-container"
	| "add-service"
	| "add-device-service"
	| "route-setup"
	| "tag-nas"
	| "notifications";

/** Single manual action shown in the contextual launcher dialog. */
export interface AssistantManualAction {
	id: AssistantManualActionId;
	label: string;
	description: string;
}

/** Editable question starter or post-reply follow-up draft. */
export interface AssistantDraftSuggestion {
	id: string;
	label: string;
	prompt: string;
}

/** Direct optional setup link for local/BYOK models or scoped MCP keys. */
export interface AssistantSetupPath {
	id: "open-provider-settings" | "open-admin-keys";
	label: string;
	description: string;
	hash: string;
}

const SHARED_PROMPTS: readonly AssistantDraftSuggestion[] = [
	{
		id: "evidence-briefing",
		label: "What needs attention today?",
		prompt: "What needs my attention today from the latest briefing?",
	},
	{
		id: "evidence-stale",
		label: "Which sources are stale or unverified?",
		prompt: "Which sources or readings are stale or still unverified?",
	},
];

const PAGE_PROMPTS: Record<DesktopPage, string> = {
	overview: "Suggest a custom check for a gap in my routines.",
	review: "What needs me first, and what was not checked?",
	routines: "Summarize open briefing findings and their evidence.",
	devices: "Which recorded devices have warnings or missing details?",
	network: "Check my network profile, routes, and DNS notes for caveats.",
	containers: "Which containers are unlinked or have stale readings?",
	services: "Which services have stale readings, caveats, or missing hosts?",
	smart: "Summarize smart home readings and flag anything stale.",
	media: "Summarize media services, storage headroom, and findings.",
	downloads: "Are any downloads stalled in findings, and what links them?",
	requests: "Summarize pending media requests and linked download findings.",
	knowledge: "Which recorded operational notes or caveats need review?",
	connections: "Which saved connections have stale readings or errors?",
	ai: "Suggest a custom check for my home, and add it once I agree.",
	settings: "Review hub access or alert notes in my knowledge base.",
	admin:
		"Which checks can a read-only agent key run, and which changes need my approval?",
};

const ACTION_META: Record<
	AssistantManualActionId,
	{
		label: string;
		description: string;
		edit?: boolean;
		admin?: boolean;
		routines?: boolean;
	}
> = {
	search: {
		label: "Search dashboard",
		description: "Jump to devices, services, and notes",
	},
	"run-checks": {
		label: "Run routine checks",
		description: "Refresh local briefing findings without a model",
		admin: true,
		routines: true,
	},
	"add-device": {
		label: "Add device",
		description: "Record a host, appliance, smart-home bridge or peripheral",
		edit: true,
	},
	"add-network": {
		label: "Add network appliance",
		description: "Record a router, switch or access point",
		edit: true,
	},
	"link-container": {
		label: "Link container",
		description: "Record an existing container and its service on a host",
		edit: true,
	},
	"add-service": {
		label: "Add app",
		description: "Record an app and port on an existing host",
		edit: true,
	},
	"add-device-service": {
		label: "Add service on this device",
		description: "Record an app or container on this host",
		edit: true,
	},
	"route-setup": {
		label: "Set up private route",
		description: "Preview optional DNS and ingress changes",
		admin: true,
	},
	"tag-nas": {
		label: "Tag NAS with Tailscale",
		description: "Review optional tag:nas plan for this host",
		admin: true,
	},
	notifications: {
		label: "Open notifications",
		description: "Review warnings and browser alerts",
	},
};

const PAGE_ACTIONS: Partial<
	Record<HubPage, readonly AssistantManualActionId[]>
> = {
	overview: ["run-checks", "add-device", "search"],
	routines: ["run-checks", "notifications", "search"],
	devices: ["add-device", "add-service", "search"],
	network: ["route-setup", "add-network", "search"],
	containers: ["link-container", "search"],
	services: ["add-service", "search"],
	knowledge: ["search", "add-device"],
};

const DEFAULT_ACTIONS: readonly AssistantManualActionId[] = [
	"search",
	"notifications",
];

function sanitizeLabel(raw: string | undefined, fallback: string): string {
	const cleaned = (raw ?? "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return fallback;
	return cleaned.length > MAX_LABEL_LEN
		? `${cleaned.slice(0, MAX_LABEL_LEN - 1).trimEnd()}…`
		: cleaned;
}

const deviceHash = (id: string, from: DeviceDetailSource): string =>
	`#${deviceDetailHash(id, from)}`;

/** Build short visible context and a single validated canonical return target. */
export function buildAssistantContext({
	page,
	device,
	deviceSource = "devices",
	access,
}: {
	page: HubPage;
	device?: Pick<AssistantDeviceRef, "id" | "name">;
	deviceSource?: DeviceDetailSource;
	access: NavAccess;
}): AssistantContext {
	const from: DeviceDetailSource = DEVICE_SOURCES.has(deviceSource)
		? deviceSource
		: "devices";
	if (page === "devices" && device?.id.trim()) {
		const deviceName = sanitizeLabel(device.name, "Device");
		return {
			page: "devices",
			label: deviceName,
			scopeLabel: `Devices · ${deviceName}`,
			returnTarget: {
				kind: "device",
				deviceId: device.id,
				deviceName,
				from,
				label: `Back to ${deviceName}`,
				hash: deviceHash(device.id, from),
			},
		};
	}
	const canonical: DesktopPage =
		page !== "more" && DESKTOP_SET.has(page) && canAccessPage(page, access)
			? page
			: "overview";
	const label = PAGE_LABELS[canonical];
	return {
		page: canonical,
		label,
		scopeLabel: label,
		returnTarget: {
			kind: "page",
			page: canonical,
			label: `Back to ${label}`,
			hash: `#${canonical}`,
		},
	};
}

/** What a question sends about where it was asked: the page and the selected device, by reference. */
export function pageContextRef({
	page,
	returnTarget,
}: AssistantContext): PageContextRef {
	return returnTarget.kind === "device"
		? { page: "devices", deviceId: returnTarget.deviceId }
		: { page };
}

/** Stable primitive identity for the active page or selected device context. */
export function assistantContextKey(context: AssistantContext): string {
	return context.returnTarget.hash;
}

/** Preserve a pending assistant handoff only when navigation lands on `#ai` from an active launcher handoff. */
export function resolveAssistantHandoff(
	page: HubPage,
	pending: AssistantHandoff | undefined,
): AssistantHandoff | undefined {
	return page === "ai" ? pending : undefined;
}

/**
 * Move an open conversation to the page the owner went to. Only its label changes, for the next
 * question. On Hub AI itself it keeps the page it came from, and a cleared context stays cleared.
 */
export function followPage(
	handoff: AssistantHandoff | undefined,
	context: AssistantContext,
): AssistantHandoff | undefined {
	if (!handoff?.context || context.page === "ai") return handoff;
	return { ...handoff, context };
}

/** The control to return focus to after Ask closes; a dialog that is closing gives its trigger. */
export function askOpener(
	active: Element | null,
	dialogTrigger: () => Element | null,
): Element | null {
	if (!active || active.tagName === "BODY") return null;
	return active.closest('[role="dialog"]') ? dialogTrigger() : active;
}

/** Remove an auto-added `On <context>:` prefix from an editable draft when the user clears context. */
export function stripContextualPrefix(
	draft: string,
	context?: AssistantContext,
): string {
	const trimmed = draft.trim();
	if (!trimmed || !context) return trimmed;
	const candidates = [
		context.returnTarget.kind === "device" ? context.scopeLabel : context.label,
		context.scopeLabel,
		context.label,
	].filter(Boolean);
	const lower = trimmed.toLowerCase();
	for (const prefixLabel of candidates) {
		const prefix = `on ${prefixLabel.toLowerCase()}:`;
		if (lower.startsWith(prefix)) {
			return trimmed.slice(prefix.length).trimStart();
		}
	}
	return trimmed;
}

/** Move an unsent draft's auto-added prefix to the page the owner is on now; other text stays. */
export function followDraft(
	draft: string,
	previous: AssistantContext | undefined,
	next: AssistantContext | undefined,
): string {
	const bare = stripContextualPrefix(draft, previous);
	return bare === draft.trim() ? draft : formatContextualQuestion(bare, next);
}

/** Validate a return target against canonical routes and role permissions. */
export function isValidReturnTarget(
	target: AssistantReturnTarget,
	access: NavAccess,
): boolean {
	if (target.kind === "device") {
		return (
			Boolean(target.deviceId.trim()) &&
			DEVICE_SOURCES.has(target.from) &&
			canAccessPage("devices", access) &&
			target.hash === deviceHash(target.deviceId, target.from)
		);
	}
	return (
		DESKTOP_SET.has(target.page) &&
		canAccessPage(target.page, access) &&
		target.hash === `#${target.page}`
	);
}

/** Contextual placeholder for the compact Ask bar; concise so it fits 320px viewports. */
export function assistantPlaceholder(context: AssistantContext): string {
	if (context.returnTarget.kind === "device")
		return `Ask about ${context.label}`;
	if (context.page === "overview") return "Ask about your hub";
	const name =
		context.label === "Hub AI" ? context.label : context.label.toLowerCase();
	return `Ask about ${name}`;
}

/** Thread short visible context into a freeform question while keeping it editable. */
export function formatContextualQuestion(
	question: string,
	context?: AssistantContext,
): string {
	const trimmed = question.trim();
	if (!trimmed || !context || /\(Finding [^)]+\)/.test(trimmed)) return trimmed;
	const lower = trimmed.toLowerCase();
	if (context.label && lower.includes(context.label.toLowerCase()))
		return trimmed;
	const prefix =
		context.returnTarget.kind === "device" ? context.scopeLabel : context.label;
	return lower.startsWith(`on ${prefix.toLowerCase()}:`)
		? trimmed
		: `On ${prefix}: ${trimmed}`;
}

/** One short task-specific prompt for the page or device plus shared evidence prompts. */
export function contextualDrafts(
	context?: AssistantContext,
): readonly AssistantDraftSuggestion[] {
	if (context?.returnTarget.kind === "device") {
		const prompt = `What findings, linked services, or caveats mention ${context.label}?`;
		return [{ id: "device-context", label: prompt, prompt }, ...SHARED_PROMPTS];
	}
	const key: DesktopPage =
		context && context.page !== "more" && DESKTOP_SET.has(context.page)
			? context.page
			: "overview";
	const prompt = PAGE_PROMPTS[key];
	return [{ id: `page-${key}`, label: prompt, prompt }, ...SHARED_PROMPTS];
}

/** Concise evidence-based follow-up drafts shown after a Hub AI reply. */
export function contextualFollowUps(
	context?: AssistantContext,
): readonly AssistantDraftSuggestion[] {
	const next: AssistantDraftSuggestion =
		context?.returnTarget.kind === "device"
			? {
					id: "followup-next",
					label: `Next check on ${context.label}`,
					prompt: `What should I verify manually on ${context.label} before changing anything?`,
				}
			: {
					id: "followup-next",
					label: "Draft a custom check",
					prompt: "Suggest a custom check for this, and add it once I agree.",
				};
	return [
		{
			id: "followup-sources",
			label: "Show exact sources",
			prompt:
				"Cite the exact sources, readings, and timestamps behind that answer.",
		},
		{
			id: "followup-unknowns",
			label: "What is still unverified?",
			prompt: "What is still unknown, stale, or unverified?",
		},
		next,
	];
}

/** Declarative lookup of real manual actions that work without a model. */
export function contextualManualActions({
	page,
	sample,
	isAdmin,
	canManageRoutines,
	device,
}: {
	page: HubPage;
	sample: boolean;
	isAdmin: boolean;
	canManageRoutines: boolean;
	device?: AssistantDeviceRef;
}): readonly AssistantManualAction[] {
	const canEdit = sample || isAdmin;
	const privateAdmin = !sample && isAdmin;
	const ids: readonly AssistantManualActionId[] =
		page === "devices" && device?.id.trim()
			? [
					...(device.planned ? [] : (["add-device-service"] as const)),
					"route-setup",
					...(device.nasEligible ? (["tag-nas"] as const) : []),
					"search",
				]
			: (PAGE_ACTIONS[page] ?? DEFAULT_ACTIONS);
	const deviceName = device ? sanitizeLabel(device.name, "Device") : undefined;
	const result: AssistantManualAction[] = [];
	for (const id of ids) {
		const spec = ACTION_META[id];
		if (
			(spec.edit && !canEdit) ||
			(spec.admin && !privateAdmin) ||
			(spec.routines && !canManageRoutines)
		)
			continue;
		result.push({
			id,
			label:
				id === "add-device-service" && deviceName
					? `Add service on ${deviceName}`
					: spec.label,
			description: spec.description,
		});
		if (result.length >= 3) break;
	}
	return result;
}

/** Direct optional setup paths to local/BYOK models and scoped MCP keys (private admins only). */
export function setupPathsForAccess(
	access: NavAccess,
): readonly AssistantSetupPath[] {
	if (access.sample || !access.signedIn || !access.isAdmin) return [];
	return [
		{
			id: "open-provider-settings",
			label: "Local or BYOK model",
			description: "Pick Ollama or bring your own key · No silent calls",
			hash: "#ai",
		},
		{
			id: "open-admin-keys",
			label: "Scoped MCP keys",
			description: "Issue read-only or propose-only keys in Admin settings",
			hash: "#admin",
		},
	];
}

interface LauncherCommonProps {
	context: AssistantContext;
	manualActions: readonly AssistantManualAction[];
	setupPaths: readonly AssistantSetupPath[];
	sample: boolean;
	signedIn: boolean;
	onRunAction: (id: AssistantManualActionId) => void;
	onSetupPath: (id: AssistantSetupPath["id"]) => void;
	onSampleAction?: () => void;
}

function LauncherRows({
	items,
	onSelect,
}: {
	items: readonly {
		id: string;
		label: string;
		description?: string;
		icon?: ReactElement;
	}[];
	onSelect: (id: string) => void;
}) {
	return (
		<div className="min-w-0 divide-y divide-border">
			{items.map((item) => (
				<button
					key={item.id}
					type="button"
					className="hub-row w-full items-start gap-3 py-2.5 text-sm"
					onClick={() => onSelect(item.id)}
				>
					{item.icon && (
						<span className="hub-icon text-primary">{item.icon}</span>
					)}
					<span className="min-w-0 flex-1">
						<strong className="block break-words leading-snug">
							{item.label}
						</strong>
						{item.description && (
							<span className="hub-caption block break-words">
								{item.description}
							</span>
						)}
					</span>
				</button>
			))}
		</div>
	);
}

/** Dialog body for the compact contextual launcher; exported for direct behavior tests. */
export function HubAssistantDialogContent({
	context,
	manualActions,
	drafts,
	setupPaths,
	sample,
	signedIn,
	draftValue,
	onDraftChange,
	onRunAction,
	onOpenDraft,
	onSetupPath,
	onSampleAction,
}: LauncherCommonProps & {
	drafts: readonly AssistantDraftSuggestion[];
	draftValue: string;
	onDraftChange: (value: string) => void;
	onOpenDraft: (draft: string) => void;
}): ReactElement {
	const online = useOnlineStatus();
	const offline = !sample && !online;
	return (
		<div className="mt-4 min-w-0 space-y-4">
			{manualActions.length > 0 && (
				<section
					className="assistant-section"
					aria-labelledby="assistant-manual-heading"
				>
					<h3 id="assistant-manual-heading" className="assistant-section-title">
						Manual actions · No model needed
					</h3>
					<LauncherRows
						items={manualActions}
						onSelect={(id) => onRunAction(id as AssistantManualActionId)}
					/>
				</section>
			)}
			<section
				className="assistant-section"
				aria-labelledby="assistant-drafts-heading"
			>
				<h3 id="assistant-drafts-heading" className="assistant-section-title">
					Draft for Hub AI · Editable before sending
				</h3>
				<LauncherRows
					items={drafts}
					onSelect={(id) => {
						const match = drafts.find((item) => item.id === id);
						if (match)
							onDraftChange(formatContextualQuestion(match.prompt, context));
					}}
				/>
				<form
					className="assistant-draft-box"
					onSubmit={(event) => {
						event.preventDefault();
						if (offline || !draftValue.trim()) return;
						onOpenDraft(formatContextualQuestion(draftValue, context));
					}}
				>
					<label htmlFor="assistant-draft-input" className="sr-only">
						Edit question for Hub AI
					</label>
					<Textarea
						id="assistant-draft-input"
						rows={2}
						maxLength={500}
						value={draftValue}
						placeholder={assistantPlaceholder(context)}
						onChange={(event) => onDraftChange(event.target.value)}
					/>
					<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
						<span className="hub-caption min-w-0 flex-1 basis-40">
							{offline
								? "Offline · Read-only"
								: "Nothing is sent until you confirm in Hub AI."}
						</span>
						<Button
							type="submit"
							size="sm"
							className="min-h-11 max-w-full shrink-0 whitespace-normal"
							disabled={offline || !draftValue.trim()}
						>
							Review in Hub AI
						</Button>
					</div>
				</form>
			</section>
			{setupPaths.length > 0 ? (
				<section
					className="assistant-section"
					aria-labelledby="assistant-setup-heading"
				>
					<h3 id="assistant-setup-heading" className="assistant-section-title">
						Model &amp; agent setup · Optional
					</h3>
					<LauncherRows
						items={setupPaths.map((item) => ({
							...item,
							icon:
								item.id === "open-provider-settings" ? (
									<Cpu aria-hidden />
								) : (
									<KeyRound aria-hidden />
								),
						}))}
						onSelect={(id) => onSetupPath(id as AssistantSetupPath["id"])}
					/>
				</section>
			) : (
				sample &&
				onSampleAction && (
					<section className="assistant-section space-y-2">
						<p className="hub-caption">
							Sample mode uses example inventory only. Sign in to configure a
							local or BYOK model or scoped MCP keys.
						</p>
						<Button
							type="button"
							variant="outline"
							className="min-h-11 w-full"
							onClick={onSampleAction}
						>
							{signedIn ? "Return to my hub" : "Sign in to your hub"}
						</Button>
					</section>
				)
			)}
		</div>
	);
}

/**
 * The one way into Ask Ancharr on every page: a button at the bottom right that opens the
 * workspace, and beside it the page's actions and drafts. Shown to administrators and in the sample.
 */
export function HubAssistantBar({
	context,
	count,
	manualActions,
	setupPaths,
	sample,
	signedIn,
	expanded = false,
	conversationOpen = false,
	onIntent,
	onAsk,
	onDraftHandoff,
	onRunAction,
	onSetupPath,
	onSampleAction,
}: LauncherCommonProps & {
	/** How many things need the owner; undefined while nobody knows. */
	count?: number;
	/** The workspace is on screen, so the button that opens it is not. */
	expanded?: boolean;
	/** A conversation exists, shown or collapsed; the button then leads back to it. */
	conversationOpen?: boolean;
	/** Somebody is about to ask, so the conversation can start loading. */
	onIntent?: () => void;
	/** Opens the workspace, or brings a collapsed one back. */
	onAsk: () => void;
	onDraftHandoff: (handoff: Omit<AssistantHandoff, "id">) => void;
}): ReactElement {
	const [dialogOpen, setDialogOpen] = useState(false);
	const [dialogDraft, setDialogDraft] = useState("");
	const online = useOnlineStatus();
	const offline = !sample && !online;
	// Offline nothing new can be asked, but an open conversation and its draft stay in reach.
	const offlineAskBlocked = offline && !conversationOpen;
	const contextKey = assistantContextKey(context);
	const lastContext = useRef(context);
	const handingOff = useRef(false);
	const launcher = useRef<HTMLButtonElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const wasExpanded = useRef(expanded);
	useEffect(() => {
		// Collapsing or closing the workspace hides what had focus; the button that opens it takes over.
		if (wasExpanded.current && !expanded) {
			const active = document.activeElement;
			if (
				!active ||
				// Safari gives a mouse click on a button to the page's main landmark instead.
				active === document.body ||
				active.tagName === "MAIN" ||
				(active instanceof HTMLElement && !active.checkVisibility())
			)
				launcher.current?.focus();
		}
		wasExpanded.current = expanded;
	}, [expanded]);

	// A half-typed question stays when the page changes; only the page it named goes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the context, which is rebuilt every render
	useEffect(() => {
		const previous = lastContext.current;
		lastContext.current = context;
		if (assistantContextKey(previous) === contextKey) return;
		setDialogDraft((current) =>
			current.trim() ? stripContextualPrefix(current, previous) : current,
		);
	}, [contextKey]);

	const waiting = offline ? 0 : (count ?? 0);
	const name = [
		offlineAskBlocked ? "Ask Ancharr is offline" : "Ask Ancharr",
		waiting &&
			`${waiting} ${waiting === 1 ? "thing needs" : "things need"} you`,
		conversationOpen && "back to the open conversation",
	]
		.filter(Boolean)
		.join(", ");

	return (
		<>
			<div className="ask-launcher" hidden={expanded}>
				<button
					ref={trigger}
					type="button"
					className="ask-bar-trigger"
					aria-haspopup="dialog"
					aria-expanded={dialogOpen}
					aria-label={`Context actions and drafts for ${context.scopeLabel}`}
					onClick={() => setDialogOpen(true)}
				>
					<SlidersHorizontal aria-hidden />
				</button>
				<button
					ref={launcher}
					type="button"
					className="ask-launcher-open"
					aria-label={name}
					disabled={offlineAskBlocked}
					onFocus={onIntent}
					onPointerEnter={onIntent}
					onClick={onAsk}
				>
					<Sparkles aria-hidden />
					<span className="ask-launcher-label">
						{offlineAskBlocked ? "Offline" : "Ask Ancharr"}
					</span>
					{waiting > 0 && <span className="ask-launcher-count">{waiting}</span>}
					{conversationOpen && <i aria-hidden />}
				</button>
			</div>
			<Dialog.Root open={dialogOpen} onOpenChange={setDialogOpen}>
				<Dialog.Portal>
					<Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs" />
					<HubDialogContent
						onCloseAutoFocus={(event) => {
							// Ask takes focus itself once it has the question; otherwise the button that
							// opened the dialog gets it back, which the dialog cannot find by itself.
							if (handingOff.current) event.preventDefault();
							else trigger.current?.focus();
							handingOff.current = false;
						}}
					>
						<Dialog.Title className="hub-heading break-words pr-12">
							{context.scopeLabel}
						</Dialog.Title>
						<Dialog.Description className="hub-caption mt-1">
							{sample
								? "Sample data · Manual actions work without a model"
								: "Works without a model · Drafts stay editable until you send them"}
						</Dialog.Description>
						<HubAssistantDialogContent
							context={context}
							manualActions={manualActions}
							drafts={contextualDrafts(context)}
							setupPaths={setupPaths}
							sample={sample}
							signedIn={signedIn}
							draftValue={dialogDraft}
							onDraftChange={setDialogDraft}
							onRunAction={(id) => {
								setDialogOpen(false);
								onRunAction(id);
							}}
							onOpenDraft={(draft) => {
								handingOff.current = true;
								setDialogOpen(false);
								setDialogDraft("");
								onDraftHandoff({ draft, context, initialView: "chat" });
							}}
							onSetupPath={(id) => {
								setDialogOpen(false);
								onSetupPath(id);
							}}
							onSampleAction={
								onSampleAction
									? () => {
											setDialogOpen(false);
											onSampleAction();
										}
									: undefined
							}
						/>
					</HubDialogContent>
				</Dialog.Portal>
			</Dialog.Root>
		</>
	);
}

/** The names of the records a question carries besides its page. */
export function contextRecords(context: AssistantContext): string[] {
	return context.returnTarget.kind === "device"
		? [context.returnTarget.deviceName]
		: [];
}

/**
 * The page a question is asked from: what is attached can be opened and read, cleared, and
 * attached again. One strip, the same in Hub AI and in the example conversation.
 */
export function AssistantContextBanner({
	context,
	note,
	clearedNote,
	onReturnToSource,
	onClear,
	onAttach,
}: {
	/** Absent once the owner cleared it. */
	context?: AssistantContext;
	/** Who reads the context and where it goes. */
	note: string;
	/** What still goes with a question once the page is cleared. */
	clearedNote?: string;
	onReturnToSource?: (target: AssistantReturnTarget) => void;
	onClear?: () => void;
	onAttach?: () => void;
}): ReactElement {
	const change = context ? onClear : onAttach;
	return (
		<section className="assistant-context-bar" aria-label="Page context">
			{context ? (
				<details className="min-w-0 flex-1 text-sm">
					<summary className="min-h-11 cursor-pointer content-center font-medium">
						Looking at: {context.scopeLabel}
					</summary>
					<dl className="grid gap-1.5 py-2">
						<div className="flex justify-between gap-3">
							<dt className="shrink-0 text-muted-foreground">Page</dt>
							<dd className="text-right">{PAGE_LABELS[context.page]}</dd>
						</div>
						<div className="flex justify-between gap-3">
							<dt className="shrink-0 text-muted-foreground">Selected</dt>
							<dd className="text-right">
								{contextRecords(context).join(", ") || "Nothing selected"}
							</dd>
						</div>
					</dl>
					<p className="hub-caption pb-1">{note}</p>
				</details>
			) : (
				<div className="hub-caption min-w-0 flex-1">
					<p>No page attached</p>
					{clearedNote && <p>{clearedNote}</p>}
				</div>
			)}
			<div className="flex flex-wrap items-center gap-2">
				{context && onReturnToSource && (
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="min-h-11"
						onClick={() => onReturnToSource(context.returnTarget)}
					>
						<ArrowLeft aria-hidden />
						{context.returnTarget.label}
					</Button>
				)}
				{change && (
					// One button for both, so focus stays on it when its meaning flips.
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="min-h-11"
						aria-label={context ? "Clear page context" : "Attach this page"}
						onClick={change}
					>
						{context ? "Clear" : "Attach this page"}
					</Button>
				)}
			</div>
		</section>
	);
}

/** Concise post-reply evidence follow-ups and single return-to-source link in Hub AI. */
export function HubAIReplyFollowThrough({
	context,
	hasReply,
	isLoading,
	onPickFollowUp,
	onReturnToSource,
	onKnowledge,
}: {
	context?: AssistantContext;
	hasReply: boolean;
	isLoading: boolean;
	onPickFollowUp: (prompt: string) => void;
	onReturnToSource?: (target: AssistantReturnTarget) => void;
	onKnowledge: () => void;
}): ReactElement {
	const followUps = hasReply && !isLoading ? contextualFollowUps(context) : [];
	const alreadyKnowledge =
		context?.returnTarget.kind === "page" &&
		context.returnTarget.page === "knowledge";
	return (
		<div className="space-y-3">
			{followUps.length > 0 && (
				<section
					className="assistant-followups"
					aria-labelledby="assistant-followups-heading"
				>
					<p
						id="assistant-followups-heading"
						className="assistant-section-title"
					>
						Evidence-based follow-ups · Click to edit before sending
					</p>
					<div className="grid gap-2 sm:grid-cols-3">
						{followUps.map((item) => (
							<button
								key={item.id}
								type="button"
								className="hub-card w-full p-3 text-left text-sm"
								onClick={() => onPickFollowUp(item.prompt)}
							>
								{item.label}
							</button>
						))}
					</div>
				</section>
			)}
			<div className="assistant-actions-row">
				{context && onReturnToSource && (
					<Button
						type="button"
						variant="outline"
						className="min-h-11"
						onClick={() => onReturnToSource(context.returnTarget)}
					>
						<ArrowLeft aria-hidden />
						{context.returnTarget.label}
					</Button>
				)}
				{!alreadyKnowledge && (
					<Button
						type="button"
						variant="outline"
						className="min-h-11"
						onClick={onKnowledge}
					>
						<BookOpen aria-hidden />
						Source · Knowledge base
					</Button>
				)}
			</div>
		</div>
	);
}

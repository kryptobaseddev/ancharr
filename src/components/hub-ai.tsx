import {
	fetchServerSentEvents,
	generateMessageId,
	useChat,
} from "@tanstack/ai-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowUp,
	ChevronRight,
	CircleCheck,
	Cpu,
	KeyRound,
	Layers,
	RefreshCw,
	Square,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	ActionJournal,
	agentTools,
	canRejectProposal,
	decisionNotice,
	type Job,
	proposalStatus,
	reviewableJobs,
} from "#/components/action-journal";
import {
	McpFirstRead,
	ModelSetupGuide,
	modelSetupState,
} from "#/components/ai-setup";
import { AssistantChanges } from "#/components/assistant-changes";
import { AssistantMessage } from "#/components/hub-ai-message";
import {
	AnswerSources,
	AnswerStorageLink,
	answerSources,
} from "#/components/hub-ai-sources";
import {
	type AssistantContext,
	AssistantContextBanner,
	type AssistantReturnTarget,
	contextualDrafts,
	followDraft,
	formatContextualQuestion,
	HubAIReplyFollowThrough,
	stripContextualPrefix,
} from "#/components/hub-assistant";
import {
	type OwnerEntry,
	ProposalOwnerFields,
	takeOwnerEntry,
} from "#/components/proposal-owner-fields";
import {
	ProviderSettings,
	providerNames,
} from "#/components/provider-settings";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import {
	CONTAINER_LOGS_FIELD,
	type SelectedContainerLogsContext,
} from "#/lib/adapters/docker-logs";
import {
	actionCatalogQuery,
	hubAiQueryKey,
	hubAiSettingsQuery,
	hubAiSettingsQueryKey,
} from "#/lib/ai/hub-ai-query";
import {
	type AISettings,
	chatErrorMessage,
	needsConsent,
} from "#/lib/ai/settings";
import { NOTES_FIELD, noteRefs } from "#/lib/kb/unconfirmed";
import {
	beginPrivateSnapshotRead,
	isPrivateWriteCurrent,
	type PrivateSnapshotReadToken,
} from "#/lib/offline-snapshot";
import { assertOnlineForWrite, useOnlineStatus } from "#/lib/offline-status";
import {
	SessionChangedError,
	sessionFetch,
	sessionRequest,
} from "#/lib/owner-request";
import type { AgentKeySummary } from "./agent-keys";
import {
	activeAgentKeys,
	agentToolPermission,
	McpActiveKeys,
	mcpAccessSummary,
} from "./mcp-active-keys";
import { OfflineReadOnlyNotice } from "./offline-notice";

const actionsPath = "/api/actions";

/** Header summary for Hub AI; never displays the built-in Ollama fallback before a model is chosen. */
export function hubAiHeaderSummary(settings: AISettings): string {
	if (modelSetupState(settings) === "unchosen") return "No model chosen";
	const remote = needsConsent(
		settings.provider,
		settings.model,
		settings.ollamaOrigin,
	);
	return `${providerNames[settings.provider]}  ·  ${remote ? "External context" : "On this hub"}  ·  Small changes apply at once with undo, others need approval`;
}

/** Provider settings row summary; shows "No model chosen" when only the built-in default exists. */
export function providerSettingsSummary(
	settings: AISettings | undefined,
): string {
	if (!settings) return "Local and cloud models";
	if (modelSetupState(settings) === "unchosen") return "No model chosen";
	return `${providerNames[settings.provider]} · ${settings.model}`;
}

type Props = {
	/** Account that owns the private settings and action caches. */
	userId?: string;
	/** A question drafted elsewhere (Ask bar, "Ask about this"); the owner still sends it. */
	draft?: string;
	/** Monotonic handoff token so repeated drafts or view requests sync cleanly. */
	draftId?: number;
	/** Short visible page or device context carried from the originating screen. */
	context?: AssistantContext;
	/** Explicitly selected single container whose bounded logs the admin chose to share. */
	containerLogs?: SelectedContainerLogsContext;
	/** Rendered inside another page: headings nest below the panel's own heading. */
	embedded?: boolean;
	/** Optional initial Hub AI sub-view when jumping directly to provider or MCP setup. */
	initialView?: "chat" | "settings" | "mcp";
	/** Return to the validated originating page or selected device. */
	onReturnToSource?: (target: AssistantReturnTarget) => void;
	/** Jump to Admin settings to issue or revoke scoped MCP agent keys. */
	onAdminKeys?: () => void;
	/** Clear the handed-off draft once it has been sent so reopening `#ai` stays clean. */
	onConsumeHandoff?: () => void;
	/** Clear active handoff context when the user clicks Clear in Hub AI. */
	onClearContext?: () => void;
	onKnowledge: () => void;
	onApproved?: () => Promise<void>;
	onUnauthorized: () => void;
};

/** The model a conversation started with; the hub refuses a turn that no longer matches it. */
export type ChatModel = Pick<AISettings, "provider" | "model" | "ollamaOrigin">;

export const sameModel = (a: ChatModel, b: ChatModel): boolean =>
	a.provider === b.provider &&
	a.model === b.model &&
	// Only for Ollama does the address decide where a conversation goes.
	(a.provider !== "ollama" || a.ollamaOrigin === b.ollamaOrigin);

/** Whether the hub refused a turn because the saved provider is not the conversation's own. */
export async function providerChanged(response: Response): Promise<boolean> {
	if (response.status !== 409) return false;
	const body: unknown = await response
		.clone()
		.json()
		.catch(() => null);
	return (
		body !== null &&
		typeof body === "object" &&
		"code" in body &&
		body.code === "provider_changed"
	);
}

/** Shown when a conversation cannot go on with the provider that is saved now. */
export function ProviderChangedNotice({
	from,
	to,
	onRestart,
}: {
	from: ChatModel;
	to: ChatModel;
	onRestart: () => void;
}) {
	return (
		<div role="alert" className="hub-card space-y-3">
			<p className="font-medium">The AI provider changed</p>
			<p className="text-sm">
				This conversation started with {providerNames[from.provider]} ·{" "}
				{from.model} and stays there.{" "}
				{sameModel(from, to)
					? "The hub now uses a different one."
					: `The hub now uses ${providerNames[to.provider]} · ${to.model}.`}{" "}
				Nothing from it was sent to the new one. A new conversation keeps the
				text you have not sent.
			</p>
			<Button type="button" className="min-h-11" onClick={onRestart}>
				Start a new conversation
			</Button>
		</div>
	);
}

const removal = "kb_delete_propose";
const preference = "preference_propose";
const scene = "home_turn_on_scene";
const dockerRestart = "docker_container_restart";

export function ProposalActions({
	job,
	busy,
	decide,
}: {
	job: Job;
	busy: boolean;
	decide: (
		job: Job,
		decision: "approve" | "reject",
		entry?: OwnerEntry,
	) => void;
}) {
	const actions = (
		<>
			{job.notes && (
				<p className="mb-3 text-sm text-[var(--ancharr-warning)]">
					In this conversation, the assistant had read notes that nobody has
					confirmed: {job.notes}. Check that this does not rest on them.
				</p>
			)}
			{job.actor === "mcp" && job.status === "pending" && (
				<p className="mb-3 text-sm text-(--ancharr-secondary)">
					Ancharr cannot tell which notes this agent had read.
				</p>
			)}
			{job.action === preference && (
				<p className="mb-3 text-sm">
					Ancharr will remember this as your preference, in exactly these words:{" "}
					<q>{String((job.input as { value?: unknown } | null)?.value)}</q>
				</p>
			)}
			{job.action === removal && (
				<p className="mb-3 text-sm text-(--ancharr-secondary)">
					After you approve, you can undo this here under Changes by the
					assistant.
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				{job.status === "pending" && job.action === scene && (
					// Only that page says what the scene switches, locks included.
					<a
						href="#smart"
						className="flex min-h-11 flex-1 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
					>
						Review in Smart home
					</a>
				)}
				{job.status === "pending" &&
					job.action !== scene &&
					job.action !== dockerRestart && (
						<Button
							type={job.needs ? "submit" : "button"}
							className="min-h-11 flex-1"
							disabled={busy}
							onClick={
								job.needs ? undefined : () => void decide(job, "approve")
							}
						>
							{job.action === preference ? "Confirm" : "Approve and apply"}
						</Button>
					)}
				{canRejectProposal(job) && (
					<Button
						type="button"
						variant="outline"
						className="min-h-11 flex-1"
						aria-label={`Reject ${job.action} for ${job.target}`}
						disabled={busy}
						onClick={() => void decide(job, "reject")}
					>
						Reject
					</Button>
				)}
			</div>
		</>
	);
	if (!job.needs) return actions;
	return (
		<form
			autoComplete="off"
			onSubmit={(event) => {
				event.preventDefault();
				void decide(job, "approve", takeOwnerEntry(event.currentTarget));
			}}
		>
			<ProposalOwnerFields job={job} />
			{actions}
		</form>
	);
}

/** Authenticated provider selection, tool access, proposals and chat. */
export function HubAI({
	userId,
	draft,
	draftId,
	context,
	containerLogs,
	embedded = false,
	initialView,
	onReturnToSource,
	onAdminKeys,
	onConsumeHandoff,
	onClearContext,
	onKnowledge,
	onApproved,
	onUnauthorized,
}: Props) {
	const [view, setView] = useState<"chat" | "settings" | "mcp">(
		initialView ?? "chat",
	);
	const queryClient = useQueryClient();
	const settingsQuery = useQuery({
		...hubAiSettingsQuery(userId ?? "signed-out"),
		enabled: !!userId,
	});
	const catalogQuery = useQuery({
		...actionCatalogQuery(userId ?? "signed-out"),
		enabled: !!userId,
	});
	const mcpKeysQuery = useQuery({
		queryKey: [...hubAiQueryKey(userId ?? "signed-out"), "mcp-keys"],
		// Only administrators may list keys; onAdminKeys is given to them alone.
		enabled: !!userId && !!onAdminKeys && view !== "settings",
		queryFn: async () => {
			const response = await sessionFetch("/api/agent-keys", {
				credentials: "same-origin",
				cache: "no-store",
				redirect: "error",
			});
			if (!response.ok) throw response;
			const body = (await response.json()) as { keys: AgentKeySummary[] };
			return body.keys;
		},
	});
	const settings = userId ? settingsQuery.data : undefined;
	const catalog = userId ? catalogQuery.data : undefined;
	const activeMcpKeys = activeAgentKeys(mcpKeysQuery.data ?? []);
	const mcpSummary = onAdminKeys
		? mcpAccessSummary({
				keys: mcpKeysQuery.data ?? [],
				loading: mcpKeysQuery.isPending,
				failed: mcpKeysQuery.isError,
			})
		: "External key access is managed by administrators";
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);
	const online = useOnlineStatus();
	const writesDisabled = busy || !online;
	const [skippedSetup, setSkippedSetup] = useState(false);
	const [contextCleared, setContextCleared] = useState(false);
	const [logsCleared, setLogsCleared] = useState(false);
	const [clearedContext, setClearedContext] = useState<
		{ seq: number; context: AssistantContext } | undefined
	>();

	useEffect(() => {
		if (initialView) setView(initialView);
		if (draftId !== undefined) {
			setContextCleared(false);
			setLogsCleared(false);
			setClearedContext(undefined);
		}
	}, [draftId, initialView]);

	// A new conversation replaces the old one and takes over its unsent text.
	const [talk, setTalk] = useState({ id: 0, unsent: "" });
	const [talking, setTalking] = useState(false);
	const activeContext = contextCleared ? undefined : context;
	const activeContainerLogs = logsCleared ? undefined : containerLogs;
	const displayDraft =
		contextCleared && draft
			? stripContextualPrefix(draft, clearedContext?.context ?? context)
			: draft;
	function handleClearContext() {
		const previous = activeContext;
		setContextCleared(true);
		setLogsCleared(true);
		if (previous) {
			setClearedContext((current) => ({
				seq: (current?.seq ?? 0) + 1,
				context: previous,
			}));
		}
		onClearContext?.();
	}
	const unauthorized = [
		settingsQuery.error,
		catalogQuery.error,
		mcpKeysQuery.error,
	].some((error) => error instanceof Response && error.status === 401);
	useEffect(() => {
		if (unauthorized) onUnauthorized();
	}, [onUnauthorized, unauthorized]);
	const refresh = useCallback(
		async (writeToken?: PrivateSnapshotReadToken) => {
			if (userId && (!writeToken || isPrivateWriteCurrent(writeToken)))
				await queryClient.invalidateQueries({
					queryKey: hubAiQueryKey(userId),
				});
		},
		[queryClient, userId],
	);
	const queryNotice =
		!unauthorized &&
		(settingsQuery.isError || catalogQuery.isError || mcpKeysQuery.isError)
			? "Could not refresh access. Check the connection and try again."
			: "";
	const shownNotice = notice || queryNotice;

	async function decide(
		job: Job,
		decision: "approve" | "reject",
		entry?: OwnerEntry,
	) {
		if (!online) return;
		const writeToken = beginPrivateSnapshotRead(userId ?? "signed-out");
		setBusy(true);
		setNotice("");
		try {
			const result = await sessionRequest<{ job: Job }>(
				actionsPath,
				{
					[decision]: job.id,
					planHash: job.planHash,
					...entry,
				},
				undefined,
				writeToken,
			);
			setNotice(decisionNotice(result.job, decision));
			if (decision === "approve" && result.job.status === "succeeded")
				await onApproved?.().catch(() => {
					if (isPrivateWriteCurrent(writeToken))
						setNotice(
							"Approved. Refresh the knowledge base to see the latest changes.",
						);
				});
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			setNotice(
				error instanceof SessionChangedError
					? error.message
					: decision === "reject"
						? "Rejection not confirmed. Check the action journal for the latest status."
						: "Approval not confirmed. Check the latest status and request a fresh plan if needed.",
			);
		} finally {
			await refresh(writeToken);
			setBusy(false);
		}
	}

	const proposals = catalog ? reviewableJobs(catalog) : [];
	const Title = embedded ? "h3" : "h1";
	const Heading = embedded ? "h4" : "h2";
	const back = (
		<Button
			variant="outline"
			className="h-12 w-full"
			onClick={() => setView("chat")}
		>
			Back to Hub AI
		</Button>
	);
	return (
		<div className="max-w-3xl space-y-5 [overflow-wrap:anywhere]">
			<header className="flex items-center justify-between gap-3">
				<div>
					<Title className={embedded ? "hub-heading" : "hub-title"}>
						{view === "chat"
							? "Hub AI"
							: view === "mcp"
								? "MCP server"
								: "AI providers"}
					</Title>
					<p className="mt-2 text-sm text-muted-foreground">
						{view === "settings"
							? "Bring your own key or run a model locally."
							: !settings
								? "Loading access…"
								: view === "mcp"
									? mcpSummary
									: hubAiHeaderSummary(settings)}
					</p>
				</div>
				{view !== "settings" && (
					<Button
						variant="outline"
						className="size-11"
						aria-label="Refresh activity"
						disabled={writesDisabled}
						onClick={() => {
							if (!online) return;
							setNotice("");
							void refresh();
						}}
					>
						<RefreshCw aria-hidden />
					</Button>
				)}
			</header>
			<OfflineReadOnlyNotice message="Hub AI chat, provider changes, approvals, and undo actions are disabled while offline." />
			{shownNotice && (
				<output className="block text-sm text-[var(--ancharr-warning)]">
					{shownNotice}
				</output>
			)}
			{activeContext && (
				<AssistantContextBanner
					context={activeContext}
					onReturnToSource={onReturnToSource}
					onClear={view === "chat" ? handleClearContext : undefined}
				/>
			)}
			{activeContainerLogs && view === "chat" && (
				<div
					className="hub-card flex flex-wrap items-center justify-between gap-2 text-sm"
					data-ai-container-logs
				>
					<p className="min-w-0 flex-1">
						Your question goes to the AI provider together with the latest log
						lines of <strong>{activeContainerLogs.containerName}</strong>.
						Passwords and keys Ancharr recognizes are left out.
					</p>
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="min-h-11"
						onClick={() => setLogsCleared(true)}
					>
						Remove logs
					</Button>
				</div>
			)}
			{catalog && view !== "settings" && (
				<AssistantChanges
					jobs={catalog.jobs}
					busy={writesDisabled}
					onUndo={async (job) => {
						if (!online || !userId) return;
						const writeToken = beginPrivateSnapshotRead(userId);
						setBusy(true);
						setNotice("");
						try {
							await sessionRequest(
								actionsPath,
								{ undo: job.id },
								undefined,
								writeToken,
							);
							setNotice(`${job.target} · Undone.`);
							await onApproved?.().catch(() => undefined);
						} catch (error) {
							if (error instanceof Response && error.status === 401)
								return onUnauthorized();
							throw error;
						} finally {
							await refresh(writeToken);
							setBusy(false);
						}
					}}
				/>
			)}
			{catalog && view !== "settings" && <ActionJournal jobs={catalog.jobs} />}
			{view === "settings" ? (
				<>
					<ProviderSettings
						heading={Heading}
						key={settings?.provider ?? "loading"}
						userId={userId ?? "signed-out"}
						settings={settings}
						onUnauthorized={onUnauthorized}
						onSave={(next, startedBy) => {
							if (!userId || !isPrivateWriteCurrent(startedBy)) return;
							queryClient.setQueryData(hubAiSettingsQueryKey(userId), next);
							setView("chat");
							setNotice("Provider saved and tested.");
						}}
					/>
					{back}
				</>
			) : (
				<>
					{proposals.length > 0 && (
						<section className="space-y-3">
							<Heading className="hub-heading">Needs your review</Heading>
							{proposals.map((job) => (
								<details key={job.id} className="hub-card">
									<summary className="min-h-11 cursor-pointer">
										{job.action} · {job.target}
										{job.status === "unverified" && " · Interrupted"}
									</summary>
									<p className="text-sm text-muted-foreground">
										{job.actor} · {proposalStatus(job)}
									</p>
									<pre className="my-3 rounded-lg bg-background p-3 text-sm whitespace-pre-wrap">
										{JSON.stringify(job.input, null, 2)}
									</pre>
									<ProposalActions
										job={job}
										busy={writesDisabled}
										decide={decide}
									/>
								</details>
							))}
						</section>
					)}
					{view === "mcp" && (
						<>
							{onAdminKeys && (
								<McpActiveKeys
									keys={mcpKeysQuery.data ?? []}
									loading={mcpKeysQuery.isPending}
									failed={mcpKeysQuery.isError}
								/>
							)}
							{settings && (
								<McpFirstRead
									heading={Heading}
									origin={
										typeof window === "undefined" ? "" : window.location.origin
									}
									lastRead={settings.lastMcpRead}
								/>
							)}
							{onAdminKeys && (
								<Button
									type="button"
									variant="outline"
									className="min-h-11 w-full"
									onClick={onAdminKeys}
								>
									<KeyRound aria-hidden />
									Open Admin settings for scoped MCP keys
								</Button>
							)}
							<p className="hub-caption">
								Built-in tools work automatically. A key is only for external
								agent clients.
							</p>
							{settings && catalog && (
								<>
									<Heading className="hub-heading">Available tools</Heading>
									<div className="hub-card space-y-4">
										{agentTools(catalog).map((action) => {
											const permission = agentToolPermission(
												action.risk,
												activeMcpKeys,
											);
											const unknown =
												onAdminKeys &&
												(mcpKeysQuery.isPending || mcpKeysQuery.isError);
											return (
												<div
													className="flex min-h-11 flex-wrap items-center justify-between gap-2 text-sm"
													key={action.name}
												>
													<span className="min-w-0 wrap-anywhere">
														{action.name}
														{onAdminKeys && (
															<span className="hub-caption block">
																{mcpKeysQuery.isPending
																	? "Checking active keys"
																	: mcpKeysQuery.isError
																		? "Active-key permission unavailable"
																		: permission.detail}
															</span>
														)}
													</span>
													<span
														className={
															onAdminKeys &&
															permission.label === "Allowed" &&
															!unknown
																? "text-primary"
																: "text-[var(--ancharr-warning)]"
														}
													>
														{onAdminKeys
															? unknown
																? "Unknown"
																: permission.label
															: action.risk === "read"
																? "Read"
																: "Propose only"}
													</span>
												</div>
											);
										})}
									</div>
									<Heading className="hub-heading">Recent activity</Heading>
									<div className="hub-card space-y-4">
										{settings.recent.length ? (
											settings.recent.map((item) => (
												<div className="flex items-center gap-3" key={item.id}>
													<CircleCheck
														className={
															item.outcome === "ok"
																? "text-primary"
																: "text-[var(--ancharr-warning)]"
														}
														aria-hidden
													/>
													<div>
														{item.action}
														<p className="text-sm text-muted-foreground">
															{item.outcome} ·{" "}
															{item.createdAt &&
																new Date(item.createdAt).toLocaleString()}
														</p>
													</div>
												</div>
											))
										) : (
											<p className="text-sm text-muted-foreground">
												No MCP calls recorded.
											</p>
										)}
									</div>
								</>
							)}
							{back}
						</>
					)}
				</>
			)}
			{/* Hidden, not removed: opening settings must not end the conversation. */}
			<div hidden={view !== "chat"} className="space-y-5">
				{settings &&
					!["local-ready", "cloud-ready"].includes(
						modelSetupState(settings),
					) && (
						<>
							{!skippedSetup && (
								<ModelSetupGuide
									heading={Heading}
									settings={settings}
									onOpenSettings={() => setView("settings")}
									onSkip={() => setSkippedSetup(true)}
								/>
							)}
							{modelSetupState(settings) === "unchosen" && skippedSetup && (
								<p className="hub-card">
									Hub AI is off until you choose a model in Provider settings.
								</p>
							)}
							{modelSetupState(settings) !== "unchosen" && skippedSetup && (
								<p className="hub-card">
									Open provider settings to configure a key and review context
									sharing before chatting.
								</p>
							)}
							{displayDraft?.trim() && (
								<div className="hub-card space-y-1 text-sm">
									<p className="hub-caption">
										Saved draft (not sent · configure a model to ask):
									</p>
									<p className="whitespace-pre-wrap">{displayDraft.trim()}</p>
								</div>
							)}
						</>
					)}
				{settings &&
					["local-ready", "cloud-ready"].includes(modelSetupState(settings)) &&
					!settings.checked && (
						<div className="hub-card space-y-3">
							<p>
								Test {settings.model} in Provider settings before chatting. Hub
								AI starts once a check passes.
							</p>
							<Button className="h-11" onClick={() => setView("settings")}>
								Open provider settings
							</Button>
						</div>
					)}
				{settings &&
					(talking ||
						(["local-ready", "cloud-ready"].includes(
							modelSetupState(settings),
						) &&
							settings.checked)) && (
						<Conversation
							key={talk.id}
							userId={userId}
							current={settings}
							unsent={talk.unsent}
							onStarted={() => setTalking(true)}
							onRestart={(unsent) => {
								setTalking(false);
								setLogsCleared(true);
								setTalk((last) => ({ id: last.id + 1, unsent }));
							}}
							refresh={refresh}
							draft={displayDraft}
							draftId={draftId}
							context={activeContext}
							containerLogs={activeContainerLogs}
							clearedContext={clearedContext}
							onConsumeHandoff={onConsumeHandoff}
							onReturnToSource={onReturnToSource}
							onKnowledge={onKnowledge}
						/>
					)}
				<Heading className="hub-heading">Connected tools</Heading>
				<div className="hub-card divide-y">
					<button
						type="button"
						className="hub-row w-full gap-3 py-3"
						onClick={() => setView("settings")}
					>
						<span className="hub-icon text-[var(--ancharr-purple)]">
							<Cpu aria-hidden />
						</span>
						<span className="min-w-0 flex-1 text-left">
							Provider settings
							<span className="block text-sm text-muted-foreground">
								{providerSettingsSummary(settings)}
							</span>
						</span>
						<ChevronRight
							aria-hidden
							className="size-4 text-muted-foreground"
						/>
					</button>
					<button
						type="button"
						className="hub-row w-full gap-3 py-3"
						onClick={() => setView("mcp")}
					>
						<span className="hub-icon text-primary">
							<Layers aria-hidden />
						</span>
						<span className="flex-1 text-left">
							MCP server
							<span className="block text-sm text-muted-foreground">
								{mcpSummary}
							</span>
						</span>
						<ChevronRight
							aria-hidden
							className="size-4 text-muted-foreground"
						/>
					</button>
				</div>
			</div>
		</div>
	);
}

function Conversation({
	userId,
	current,
	unsent,
	onStarted,
	onRestart,
	refresh,
	draft,
	draftId,
	context,
	containerLogs,
	clearedContext,
	onConsumeHandoff,
	onReturnToSource,
	onKnowledge,
}: Pick<
	Props,
	| "userId"
	| "onKnowledge"
	| "draft"
	| "draftId"
	| "context"
	| "containerLogs"
	| "onReturnToSource"
	| "onConsumeHandoff"
> & {
	/** The provider and model saved on the hub now. */
	current: ChatModel;
	/** Text carried over from a conversation this one replaces. */
	unsent: string;
	onStarted: () => void;
	onRestart: (unsent: string) => void;
	refresh: (writeToken?: PrivateSnapshotReadToken) => void;
	clearedContext?: { seq: number; context: AssistantContext };
}) {
	const [input, setInput] = useState(unsent || (draft ?? ""));
	const [started, setStarted] = useState(current);
	const [refused, setRefused] = useState(false);
	const online = useOnlineStatus();
	/** The page each question was asked from, in order. */
	const [askedFrom, setAskedFrom] = useState<(string | undefined)[]>([]);
	const lastSent = useRef("");
	const lastDraftId = useRef<number | undefined>(draftId);
	const inputRef = useRef<HTMLInputElement>(null);
	const [threadId] = useState(generateMessageId);
	const startedRef = useRef(started);
	startedRef.current = started;
	const writeToken = useRef(beginPrivateSnapshotRead(userId ?? "signed-out"));
	const refreshWrite = () => refresh(writeToken.current);

	/** Unconfirmed notes this conversation has brought up, for the next question to name again. */
	const notes = useRef<string[]>([]);
	const { messages, sendMessage, error, isLoading, stop } = useChat({
		threadId,
		connection: fetchServerSentEvents("/api/ai/chat", () => {
			const { provider, model, ollamaOrigin } = startedRef.current;
			return {
				credentials: "same-origin",
				body: { provider, model, ollamaOrigin },
				fetchClient: async (url, init) => {
					assertOnlineForWrite();
					const response = await sessionFetch(url.toString(), init);
					if (await providerChanged(response)) {
						const token = writeToken.current;
						if (!isPrivateWriteCurrent(token)) return response;
						setRefused(true);
						// The question was not sent anywhere, so give it back.
						setInput((text) => text || lastSent.current);
						refresh(token);
					}
					return response;
				},
			};
		}),
		onFinish: refreshWrite,
		// What the assistant did before an answer broke off is listed all the same.
		onError: refreshWrite,
		onCustomEvent: (name, data) => {
			if (name === NOTES_FIELD) notes.current = noteRefs(data);
		},
	});
	// Until the first question there is nothing to protect, so follow the saved provider.
	if (!messages.length && !refused && !sameModel(started, current))
		setStarted(current);
	const changed = refused || !sameModel(started, current);
	useEffect(() => {
		if (
			draftId !== undefined &&
			draftId !== lastDraftId.current &&
			draft !== undefined
		) {
			lastDraftId.current = draftId;
			// Opening settings hands over no question; keep what the owner was typing.
			if (draft) setInput(draft);
		}
	}, [draft, draftId]);
	useEffect(() => {
		if (!clearedContext) return;
		setInput((current) =>
			stripContextualPrefix(current, clearedContext.context),
		);
	}, [clearedContext]);
	const lastContext = useRef(context);
	useEffect(() => {
		const previous = lastContext.current;
		lastContext.current = context;
		if (previous && context && previous !== context)
			setInput((text) => followDraft(text, previous, context));
	}, [context]);

	let asked = -1;
	const starters = contextualDrafts(context);
	const hasReply = messages.some(
		(message) =>
			message.role === "assistant" &&
			message.parts.some(
				(part) => part.type === "text" && part.content.trim().length > 0,
			),
	);

	return (
		<section className="space-y-4">
			<div role="log" className="space-y-4">
				{!messages.length && (
					<div className="grid gap-2 sm:grid-cols-3">
						{starters.map((item) => (
							<button
								key={item.id}
								type="button"
								className="hub-card w-full text-left text-sm"
								onClick={() => {
									setInput(formatContextualQuestion(item.prompt, context));
									inputRef.current?.focus();
								}}
							>
								<strong className="block font-medium">{item.label}</strong>
							</button>
						))}
					</div>
				)}
				{messages.map((message, index) => {
					const text = message.parts
						.map((part) => (part.type === "text" ? part.content : ""))
						.join("");
					if (!text) return null;
					if (message.role === "assistant") {
						const streaming = isLoading && index === messages.length - 1;
						const sources = answerSources(messages, index);
						return (
							<div key={message.id} className="hub-card space-y-2">
								<p className="font-semibold text-primary">Hub AI</p>
								<AssistantMessage text={text} streaming={streaming} />
								<AnswerSources sources={sources} />
								<AnswerStorageLink sources={sources} />
							</div>
						);
					}
					asked += 1;
					return (
						<div key={message.id} className="hub-card space-y-1">
							<p className="hub-caption">
								You{askedFrom[asked] && ` · asked from ${askedFrom[asked]}`}
							</p>
							<p className="whitespace-pre-wrap">{text}</p>
						</div>
					);
				})}
			</div>
			{changed && (
				<ProviderChangedNotice
					from={started}
					to={current}
					onRestart={() => onRestart(input)}
				/>
			)}
			{error && !changed && (
				<p role="alert" className="text-sm text-[var(--ancharr-warning)]">
					{chatErrorMessage(error.message, started)}
				</p>
			)}
			{isLoading && !hasReply && !changed && (
				<output aria-live="polite" className="text-sm text-muted-foreground">
					Waiting for {started.model}. You can stop this answer.
				</output>
			)}
			<form
				className="flex items-center gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					const outgoing = input.trim();
					if (!userId || !online || !outgoing || isLoading || changed) return;
					const token = beginPrivateSnapshotRead(userId);
					if (!isPrivateWriteCurrent(token)) return;
					writeToken.current = token;
					lastSent.current = outgoing;
					setAskedFrom((pages) => [...pages, context?.scopeLabel]);
					onStarted();
					void sendMessage(outgoing, {
						body: {
							[NOTES_FIELD]: notes.current,
							...(containerLogs && {
								[CONTAINER_LOGS_FIELD]: {
									providerId: containerLogs.providerId,
									containerId: containerLogs.containerId,
									...(containerLogs.tail !== undefined && {
										tail: containerLogs.tail,
									}),
								},
							}),
						},
					});
					setInput("");
					onConsumeHandoff?.();
				}}
			>
				<Input
					ref={inputRef}
					className="h-12"
					aria-label="Question"
					disabled={!online}
					placeholder={
						!online
							? "Offline — reconnect to ask Hub AI"
							: context
								? `Ask about ${context.scopeLabel}`
								: "Ask about your network"
					}
					value={input}
					onChange={(event) => setInput(event.target.value)}
				/>
				{isLoading ? (
					<Button
						type="button"
						aria-label="Stop reply"
						className="size-12"
						onClick={stop}
					>
						<Square aria-hidden />
					</Button>
				) : (
					<Button
						aria-label="Send message"
						className="size-12"
						disabled={!online || !input.trim() || changed}
						type="submit"
					>
						<ArrowUp aria-hidden />
					</Button>
				)}
			</form>
			<HubAIReplyFollowThrough
				context={context}
				hasReply={hasReply}
				isLoading={isLoading}
				onPickFollowUp={(prompt) => {
					setInput(formatContextualQuestion(prompt, context));
					inputRef.current?.focus();
				}}
				onReturnToSource={hasReply ? onReturnToSource : undefined}
				onKnowledge={onKnowledge}
			/>
		</section>
	);
}

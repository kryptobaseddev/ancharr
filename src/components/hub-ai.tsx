import {
	fetchServerSentEvents,
	generateMessageId,
	useChat,
} from "@tanstack/ai-react";
import {
	ArrowUp,
	Check,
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
	approvableJobs,
	type Catalog,
	type Job,
} from "#/components/action-journal";
import {
	McpFirstRead,
	ModelSetupGuide,
	modelSetupState,
} from "#/components/ai-setup";
import { AssistantMessage } from "#/components/hub-ai-message";
import {
	type AssistantContext,
	AssistantContextBanner,
	type AssistantReturnTarget,
	contextualDrafts,
	formatContextualQuestion,
	HubAIReplyFollowThrough,
	stripContextualPrefix,
} from "#/components/hub-assistant";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import {
	type AISettings,
	type ByokProvider,
	defaultModels,
	needsConsent,
	providers,
} from "#/lib/ai/settings";
import { sessionRequest } from "#/lib/owner-request";

const names = {
	ollama: "Ollama",
	anthropic: "Anthropic",
	openai: "OpenAI",
	gemini: "Gemini",
};
const keyLabels = {
	saved: "Key saved",
	environment: "Server key",
	none: "No key added",
};
const settingsPath = "/api/ai/settings";
const actionsPath = "/api/actions";

/** Header summary for Hub AI; never displays the built-in Ollama fallback before a model is chosen. */
export function hubAiHeaderSummary(settings: AISettings): string {
	if (modelSetupState(settings) === "unchosen")
		return "No model chosen  ·  Read only";
	const remote = needsConsent(
		settings.provider,
		settings.model,
		settings.ollamaOrigin,
	);
	return `${names[settings.provider]}  ·  ${remote ? "External context" : "On this hub"}  ·  Read only`;
}

/** Provider settings row summary; shows "No model chosen" when only the built-in default exists. */
export function providerSettingsSummary(
	settings: AISettings | undefined,
): string {
	if (!settings) return "Local and cloud models";
	if (modelSetupState(settings) === "unchosen") return "No model chosen";
	return `${names[settings.provider]} · ${settings.model}`;
}

type Props = {
	/** A question drafted elsewhere (Ask bar, "Ask about this"); the owner still sends it. */
	draft?: string;
	/** Monotonic handoff token so repeated drafts or view requests sync cleanly. */
	draftId?: number;
	/** Short visible page or device context carried from the originating screen. */
	context?: AssistantContext;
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

/** Authenticated provider selection, tool access, proposals and chat. */
export function HubAI({
	draft,
	draftId,
	context,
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
	const [settings, setSettings] = useState<AISettings>();
	const [catalog, setCatalog] = useState<Catalog>();
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);
	const [skippedSetup, setSkippedSetup] = useState(false);
	const [contextCleared, setContextCleared] = useState(false);
	const [clearedContext, setClearedContext] = useState<
		{ seq: number; context: AssistantContext } | undefined
	>();

	useEffect(() => {
		if (initialView) setView(initialView);
		if (draftId !== undefined) {
			setContextCleared(false);
			setClearedContext(undefined);
		}
	}, [draftId, initialView]);

	const activeContext = contextCleared ? undefined : context;
	const displayDraft =
		contextCleared && draft
			? stripContextualPrefix(draft, clearedContext?.context ?? context)
			: draft;
	function handleClearContext() {
		const previous = activeContext;
		setContextCleared(true);
		if (previous) {
			setClearedContext((current) => ({
				seq: (current?.seq ?? 0) + 1,
				context: previous,
			}));
		}
		onClearContext?.();
	}
	const refresh = useCallback(async () => {
		try {
			const [config, actions] = await Promise.all([
				sessionRequest<AISettings>(settingsPath),
				sessionRequest<Catalog>(actionsPath),
			]);
			setSettings(config);
			setCatalog(actions);
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			setNotice(
				"Could not refresh access. Check the connection and try again.",
			);
		}
	}, [onUnauthorized]);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	async function approve(job: Job) {
		setBusy(true);
		try {
			const result = await sessionRequest<{ job: Job }>(actionsPath, {
				approve: job.id,
				planHash: job.planHash,
			});
			setNotice(`${job.target} · ${result.job.status}`);
			if (result.job.status === "succeeded")
				await onApproved?.().catch(() =>
					setNotice(
						"Approved. Refresh the knowledge base to see the latest changes.",
					),
				);
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			setNotice(
				"Approval failed. Check the latest status and request a fresh plan if needed.",
			);
		} finally {
			await refresh();
			setBusy(false);
		}
	}

	const pending = catalog ? approvableJobs(catalog) : [];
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
					<h1 className="hub-title">
						{view === "chat"
							? "Hub AI"
							: view === "mcp"
								? "MCP server"
								: "AI providers"}
					</h1>
					<p className="mt-2 text-sm text-muted-foreground">
						{view === "settings"
							? "Bring your own key or run a model locally."
							: !settings
								? "Loading access…"
								: view === "mcp"
									? "Scoped agent keys in Admin settings  ·  Read, or propose for your approval"
									: hubAiHeaderSummary(settings)}
					</p>
				</div>
				{view !== "settings" && (
					<Button
						variant="outline"
						className="size-11"
						aria-label="Refresh activity"
						disabled={busy}
						onClick={() => {
							setNotice("");
							void refresh();
						}}
					>
						<RefreshCw aria-hidden />
					</Button>
				)}
			</header>
			{notice && (
				<output className="block text-sm text-[var(--ancharr-warning)]">
					{notice}
				</output>
			)}
			{activeContext && (
				<AssistantContextBanner
					context={activeContext}
					onReturnToSource={onReturnToSource}
					onClear={view === "chat" ? handleClearContext : undefined}
				/>
			)}
			{catalog && view !== "settings" && <ActionJournal jobs={catalog.jobs} />}
			{view === "settings" ? (
				<>
					<ProviderSettings
						key={settings?.provider ?? "loading"}
						settings={settings}
						onUnauthorized={onUnauthorized}
						onSave={(next) => {
							setSettings(next);
							setView("chat");
							setNotice("Provider settings saved.");
						}}
					/>
					{back}
				</>
			) : (
				<>
					{pending.length > 0 && (
						<section className="space-y-3">
							<h2 className="hub-heading">Needs your approval</h2>
							{pending.map((job) => (
								<details key={job.id} className="hub-card">
									<summary className="min-h-11 cursor-pointer">
										{job.action} · {job.target}
									</summary>
									<p className="text-sm text-muted-foreground">
										{job.actor} · Expires{" "}
										{new Date(job.expiresAt).toLocaleTimeString()}
									</p>
									<pre className="my-3 rounded-lg bg-background p-3 text-sm whitespace-pre-wrap">
										{JSON.stringify(job.input, null, 2)}
									</pre>
									<Button
										className="min-h-11 w-full"
										disabled={busy}
										onClick={() => void approve(job)}
									>
										Approve and apply
									</Button>
								</details>
							))}
						</section>
					)}
					{view === "mcp" ? (
						<>
							{settings && (
								<McpFirstRead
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
							{settings && catalog && (
								<>
									<h2 className="hub-heading">Available tools</h2>
									<div className="hub-card space-y-4">
										{agentTools(catalog).map((action) => (
											<div
												className="flex justify-between gap-2 text-sm"
												key={action.name}
											>
												<span>{action.name}</span>
												<span
													className={
														action.risk === "read"
															? "text-primary"
															: "text-[var(--ancharr-warning)]"
													}
												>
													{action.risk === "read" ? "Read" : "Propose only"}
												</span>
											</div>
										))}
									</div>
									<h2 className="hub-heading">Recent activity</h2>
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
					) : (
						<>
							{settings &&
								!["local-ready", "cloud-ready"].includes(
									modelSetupState(settings),
								) && (
									<>
										{!skippedSetup && (
											<ModelSetupGuide
												settings={settings}
												onOpenSettings={() => setView("settings")}
												onSkip={() => setSkippedSetup(true)}
											/>
										)}
										{modelSetupState(settings) === "unchosen" &&
											skippedSetup && (
												<p className="hub-card">
													Hub AI is off until you choose a model in Provider
													settings.
												</p>
											)}
										{modelSetupState(settings) !== "unchosen" &&
											skippedSetup && (
												<p className="hub-card">
													Open provider settings to configure a key and review
													context sharing before chatting.
												</p>
											)}
										{displayDraft?.trim() && (
											<div className="hub-card space-y-1 text-sm">
												<p className="hub-caption">
													Saved draft (not sent · configure a model to ask):
												</p>
												<p className="whitespace-pre-wrap">
													{displayDraft.trim()}
												</p>
											</div>
										)}
									</>
								)}
							{settings &&
								["local-ready", "cloud-ready"].includes(
									modelSetupState(settings),
								) && (
									<Conversation
										refresh={refresh}
										draft={displayDraft}
										draftId={draftId}
										context={activeContext}
										clearedContext={clearedContext}
										onConsumeHandoff={onConsumeHandoff}
										onReturnToSource={onReturnToSource}
										onKnowledge={onKnowledge}
										key={settings.provider + settings.model}
									/>
								)}
							<h2 className="hub-heading">Connected tools</h2>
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
											{settings
												? "Issue agent keys in Admin settings"
												: "Permissions and activity"}
										</span>
									</span>
									<ChevronRight
										aria-hidden
										className="size-4 text-muted-foreground"
									/>
								</button>
							</div>
						</>
					)}
				</>
			)}
		</div>
	);
}

function Conversation({
	refresh,
	draft,
	draftId,
	context,
	clearedContext,
	onConsumeHandoff,
	onReturnToSource,
	onKnowledge,
}: Pick<
	Props,
	| "onKnowledge"
	| "draft"
	| "draftId"
	| "context"
	| "onReturnToSource"
	| "onConsumeHandoff"
> & {
	refresh: () => void;
	clearedContext?: { seq: number; context: AssistantContext };
}) {
	const [input, setInput] = useState(draft ?? "");
	const lastDraftId = useRef<number | undefined>(draftId);
	const inputRef = useRef<HTMLInputElement>(null);
	const [threadId] = useState(generateMessageId);
	const { messages, sendMessage, error, isLoading, stop } = useChat({
		threadId,
		connection: fetchServerSentEvents("/api/ai/chat", {
			credentials: "same-origin",
		}),
		onFinish: refresh,
	});
	useEffect(() => {
		if (
			draftId !== undefined &&
			draftId !== lastDraftId.current &&
			draft !== undefined
		) {
			lastDraftId.current = draftId;
			setInput(draft);
		}
	}, [draft, draftId]);
	useEffect(() => {
		if (!clearedContext) return;
		setInput((current) =>
			stripContextualPrefix(current, clearedContext.context),
		);
	}, [clearedContext]);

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
								{item.prompt !== item.label && (
									<span className="hub-caption mt-1 block">{item.prompt}</span>
								)}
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
						return (
							<div key={message.id} className="hub-card space-y-2">
								<p className="font-semibold text-primary">Hub AI</p>
								<AssistantMessage text={text} streaming={streaming} />
							</div>
						);
					}
					return (
						<div key={message.id} className="hub-card whitespace-pre-wrap">
							{text}
						</div>
					);
				})}
			</div>
			{error && (
				<p role="alert" className="text-sm text-[var(--ancharr-warning)]">
					Could not reach the model. Check provider settings and try again.
				</p>
			)}
			<form
				className="flex items-center gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					const outgoing = input.trim();
					if (!outgoing || isLoading) return;
					void sendMessage(outgoing);
					setInput("");
					onConsumeHandoff?.();
				}}
			>
				<Input
					ref={inputRef}
					className="h-12"
					aria-label="Question"
					placeholder={
						context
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
						disabled={!input.trim()}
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

function ProviderSettings({
	settings,
	onSave,
	onUnauthorized,
}: {
	settings?: AISettings;
	onSave: (settings: AISettings) => void;
	onUnauthorized: () => void;
}) {
	const [provider, setProvider] = useState<ByokProvider>(
		settings?.provider ?? "ollama",
	);
	const [model, setModel] = useState(settings?.model ?? defaultModels.ollama);
	const [allow, setAllow] = useState(settings?.cloudContextAllowed ?? false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const [clearKey, setClear] = useState(false);
	const remote = needsConsent(
		provider,
		model,
		settings?.ollamaOrigin ?? "http://127.0.0.1:11434",
	);
	function row(name: ByokProvider) {
		return (
			<button
				aria-pressed={provider === name}
				key={name}
				type="button"
				className="flex min-h-14 w-full items-center justify-between gap-3 text-left"
				onClick={() => {
					if (name === provider) return;
					setProvider(name);
					setModel(
						name === settings?.provider ? settings.model : defaultModels[name],
					);
					setAllow(false);
					setError("");
					setClear(false);
				}}
			>
				<span className="flex items-center gap-2">
					{name === "ollama" && (
						<Cpu aria-hidden className="size-5 text-primary" />
					)}
					{names[name]}
				</span>
				<span className="ml-auto text-right text-sm text-muted-foreground">
					{name === "ollama"
						? "Local provider"
						: settings
							? keyLabels[settings.keys[name]]
							: "Cloud model"}
				</span>
				{provider === name && (
					<Check aria-hidden className="size-4 text-primary" />
				)}
			</button>
		);
	}
	return (
		<form
			className="space-y-4"
			onSubmit={async (event) => {
				event.preventDefault();
				if (!settings || saving) return;
				const form = event.currentTarget;
				const field = form.querySelector<HTMLInputElement>("[name=apiKey]");
				const apiKey = field?.value.trim();
				if (field) field.value = "";
				setSaving(true);
				setError("");
				try {
					onSave(
						await sessionRequest<AISettings>(settingsPath, {
							provider,
							model,
							apiKey: apiKey || undefined,
							clearKey,
							cloudContextAllowed: remote && allow,
						}),
					);
				} catch (cause) {
					if (cause instanceof Response && cause.status === 401) {
						onUnauthorized();
						return;
					}
					setError(
						"Unable to save. Check your model name and the hub’s encryption settings.",
					);
				} finally {
					setSaving(false);
				}
			}}
		>
			<div className="hub-card">{row("ollama")}</div>
			<h2 className="hub-heading">Cloud providers</h2>
			<div className="hub-card divide-y">
				{providers.filter((name) => name !== "ollama").map(row)}
			</div>
			{settings && (
				<>
					<label htmlFor="hub-ai-model" className="block space-y-2 text-sm">
						<span>Model</span>
						<Input
							id="hub-ai-model"
							className="h-11"
							value={model}
							onChange={(event) => {
								setModel(event.target.value);
								setAllow(false);
							}}
							required
							maxLength={150}
						/>
					</label>
					{provider === "ollama" ? (
						<p className="text-sm text-muted-foreground">
							Endpoint · {settings.ollamaOrigin}
						</p>
					) : (
						<div key={provider} className="space-y-3 text-sm">
							{settings.canSaveKey && !clearKey ? (
								<label htmlFor="hub-ai-key" className="block space-y-2">
									<span>{names[provider]} API key</span>
									<Input
										id="hub-ai-key"
										type="password"
										autoComplete="new-password"
										className="h-11"
										name="apiKey"
										placeholder="Leave blank to keep the current key"
									/>
								</label>
							) : (
								!settings.canSaveKey && (
									<p>Set ANCHARR_MASTER_KEY on the hub to save keys.</p>
								)
							)}
							{settings.keys[provider] === "saved" && (
								<label className="flex min-h-11 items-center gap-3">
									<input
										type="checkbox"
										checked={clearKey}
										onChange={(e) => setClear(e.target.checked)}
									/>
									Remove saved key
								</label>
							)}
						</div>
					)}
					{remote && (
						<label className="flex min-h-11 items-start gap-3 text-sm">
							<input
								type="checkbox"
								className="mt-1 size-4 shrink-0 accent-primary"
								checked={allow}
								onChange={(e) => setAllow(e.target.checked)}
							/>
							Allow {names[provider]} to receive chat messages, home inventory,
							operational notes and tool results outside this hub.
						</label>
					)}
				</>
			)}
			<p className="text-sm text-muted-foreground">
				Keys are encrypted on the hub. Saved keys never appear in chat.
			</p>
			{error && (
				<p role="alert" className="text-sm text-[var(--ancharr-warning)]">
					{error}
				</p>
			)}
			<Button
				disabled={!settings || saving}
				type="submit"
				className="h-12 w-full"
			>
				{saving ? "Saving…" : "Save provider"}
			</Button>
		</form>
	);
}

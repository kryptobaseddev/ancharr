import { Check, Cpu } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { SecretInput } from "#/components/ui/secret-input";
import {
	type AISettings,
	type ByokProvider,
	type CheckCause,
	checkCauseMessage,
	localDefaultModel,
	type ModelCatalog,
	needsConsent,
	ollamaName,
	type ProviderCheck,
	providers,
	type ReasoningLevel,
} from "#/lib/ai/settings";
import {
	beginPrivateSnapshotRead,
	type PrivateSnapshotReadToken,
} from "#/lib/offline-snapshot";
import { useOnlineStatus } from "#/lib/offline-status";
import { SessionChangedError, sessionRequest } from "#/lib/owner-request";
import { OfflineReadOnlyNotice } from "./offline-notice";

export const providerNames = {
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
export const settingsPath = "/api/ai/settings";

export type CheckResult = {
	ok: boolean;
	cause?: CheckCause;
	error?: string;
	settings: AISettings;
};

/** Provider, model, result and time of the latest check, with its fixed cause. */
export function LastCheck({
	check,
	ollamaOrigin = "http://127.0.0.1:11434",
	showCause = true,
}: {
	check?: ProviderCheck | null;
	ollamaOrigin?: string;
	showCause?: boolean;
}) {
	if (!check) return null;
	const what = [
		check.provider && providerNames[check.provider],
		check.model,
	].filter(Boolean);
	return (
		<output className="block space-y-1 text-sm">
			<span className="block">
				{check.ok ? "Last check passed" : "Last check failed"}
				{what.length > 0 && ` · ${what.join(" · ")}`}
				{check.at && ` · ${new Date(check.at).toLocaleString()}`}
			</span>
			{showCause && !check.ok && check.cause && (
				<span className="block text-[var(--ancharr-warning)]">
					{checkCauseMessage(check.cause, {
						provider: check.provider ?? "ollama",
						model: check.model ?? "",
						ollamaOrigin,
					})}
				</span>
			)}
		</output>
	);
}

/**
 * The reasoning level to submit. A fetched list decides what the model supports. Without one, the
 * saved model keeps its saved level: the hub's own check still refuses a level it cannot take.
 */
export function submittedReasoning({
	settings,
	provider,
	model,
	reasoning,
	catalog,
}: {
	settings: Pick<AISettings, "provider" | "model">;
	provider: ByokProvider;
	model: string;
	reasoning: ReasoningLevel | null;
	catalog: ModelCatalog | null;
}): ReasoningLevel | null {
	if (!reasoning) return null;
	if (catalog?.provider === provider && catalog.fetchedAt)
		return catalog.models
			.find((entry) => entry.id === model)
			?.reasoningLevels.includes(reasoning)
			? reasoning
			: null;
	return provider === settings.provider && model === settings.model
		? reasoning
		: null;
}

/** Fill only a blank choice from this provider's fetched list; an owner's ID always wins. */
export function catalogModelChoice(
	current: string,
	catalog: ModelCatalog | null,
	provider: ByokProvider,
): string {
	if (current || catalog?.provider !== provider || !catalog.fetchedAt)
		return current;
	return catalog.latest[0]?.id ?? "";
}

/** A vanished saved ID stays explicit until the owner picks a listed replacement. */
export function UnavailableModelNotice({
	model,
	provider,
	replacement,
	onChoose,
}: {
	model: string;
	provider: ByokProvider;
	replacement?: string;
	onChoose: (model: string) => void;
}) {
	return (
		<div
			role="alert"
			className="space-y-3 text-sm text-[var(--ancharr-warning)]"
		>
			<p>
				{model} is unavailable: {providerNames[provider]}{" "}
				{provider === "ollama"
					? "does not have it, or it cannot chat."
					: "no longer lists it."}{" "}
				It stays selected until you choose another model.
			</p>
			{replacement && (
				<Button
					type="button"
					variant="outline"
					className="min-h-11 w-full whitespace-normal"
					onClick={() => onChoose(replacement)}
				>
					Use {replacement}
				</Button>
			)}
		</div>
	);
}

/** The models the provider lists now, or in plain words why there are none. */
export function ModelList({
	provider,
	model,
	listed,
	listing,
	onRefresh,
	onChoose,
}: {
	provider: ByokProvider;
	model: string;
	listed: ModelCatalog | null;
	listing: boolean;
	onRefresh: (form: HTMLFormElement | null) => void;
	onChoose: (model: string) => void;
}) {
	const ollama = provider === "ollama";
	const chosen = listed?.latest.find(({ id }) =>
		ollama ? ollamaName(id) === ollamaName(model) : id === model,
	);
	return (
		<div className="space-y-2 text-sm">
			<div className="flex items-center justify-between gap-3">
				<label htmlFor="hub-ai-latest">
					{ollama ? "Installed models" : "Latest models"}
				</label>
				<Button
					type="button"
					variant="outline"
					className="h-11"
					disabled={listing}
					onClick={(event) => onRefresh(event.currentTarget.form)}
				>
					{listing ? "Refreshing…" : "Refresh models"}
				</Button>
			</div>
			{listed && listed.latest.length > 0 ? (
				<select
					id="hub-ai-latest"
					className="h-11 w-full rounded-md border bg-background px-3"
					value={chosen?.id ?? ""}
					onChange={(event) => {
						if (event.target.value) onChoose(event.target.value);
					}}
				>
					<option value="">Custom model ID</option>
					{listed.latest.map((entry) => (
						<option key={entry.id} value={entry.id}>
							{entry.displayName === entry.id
								? entry.id
								: `${entry.displayName} · ${entry.id}`}
						</option>
					))}
				</select>
			) : (
				<p id="hub-ai-latest" className="text-muted-foreground">
					{listing
						? "Loading models from the provider…"
						: (listed?.error ??
							(listed?.fetchedAt
								? "This provider listed no usable chat models. Enter a custom model ID or refresh."
								: ollama
									? "Could not read the installed models. Refresh to try again."
									: "Add a key, then refresh to list this provider’s models."))}
				</p>
			)}
			{listed?.fetchedAt && (
				<p className="text-muted-foreground">
					Listed {new Date(listed.fetchedAt).toLocaleTimeString()}
				</p>
			)}
		</div>
	);
}

/** Save a provider only after the hub has tested it with the submitted key. */
export function ProviderSettings({
	heading: Heading = "h2",
	userId,
	settings,
	onSave,
	onUnauthorized,
}: {
	heading?: "h2" | "h4";
	/** The account these settings belong to; an answer for an earlier session is not used. */
	userId: string;
	settings?: AISettings;
	/** With the token taken when the save started. */
	onSave: (settings: AISettings, startedBy: PrivateSnapshotReadToken) => void;
	onUnauthorized: () => void;
}) {
	const [provider, setProvider] = useState<ByokProvider>(
		settings?.provider ?? "ollama",
	);
	const [model, setModel] = useState(
		settings?.source === "default"
			? ""
			: (settings?.model ?? localDefaultModel),
	);
	const [allow, setAllow] = useState(settings?.cloudContextAllowed ?? false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const online = useOnlineStatus();
	const writesDisabled = saving || !online;
	const [clearKey, setClear] = useState(false);
	const [check, setCheck] = useState(settings?.lastCheck);
	const [reasoning, setReasoning] = useState<ReasoningLevel | null>(
		settings?.reasoning ?? null,
	);
	const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
	const [listing, setListing] = useState(false);
	const cloud = provider !== "ollama";
	async function loadModels(refresh = false, apiKey?: string) {
		setListing(true);
		try {
			setCatalog(
				await sessionRequest<ModelCatalog>(
					"/api/ai/settings?models",
					{
						provider,
						...(refresh && { refresh }),
						...(apiKey && { apiKey }),
					},
					undefined,
					beginPrivateSnapshotRead(userId),
				),
			);
		} catch (cause) {
			if (cause instanceof Response && cause.status === 401)
				return onUnauthorized();
			setCatalog(null);
		} finally {
			setListing(false);
		}
	}
	/** Take back the consent for the saved provider and nothing else. */
	async function stopSending(saved: AISettings) {
		if (saving) return;
		const startedBy = beginPrivateSnapshotRead(userId);
		setSaving(true);
		setError("");
		try {
			const next = await sessionRequest<AISettings>(
				"/api/ai/settings",
				{
					provider: saved.provider,
					model: saved.model,
					cloudContextAllowed: false,
					reasoning: saved.reasoning ?? null,
				},
				undefined,
				startedBy,
			);
			setAllow(false);
			onSave(next, startedBy);
		} catch (cause) {
			if (cause instanceof Response && cause.status === 401)
				return onUnauthorized();
			setError(
				`Could not confirm that it stopped. Ancharr may still send data to ${providerNames[saved.provider]}. Try again.`,
			);
		} finally {
			setSaving(false);
		}
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload only when the provider changes
	useEffect(() => {
		setCatalog(null);
		if (settings) void loadModels();
	}, [provider, Boolean(settings)]);
	useEffect(() => {
		setModel((current) => catalogModelChoice(current, catalog, provider));
	}, [catalog, provider]);
	const listed = catalog?.provider === provider ? catalog : null;
	const levels =
		listed?.models.find((entry) => entry.id === model)?.reasoningLevels ?? [];
	const vanished =
		listed?.saved && !listed.saved.available && listed.saved.model === model;
	const kept =
		settings &&
		!listing &&
		levels.length === 0 &&
		submittedReasoning({ settings, provider, model, reasoning, catalog });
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
					setModel(name === settings?.provider ? settings.model : "");
					setReasoning(
						name === settings?.provider ? (settings.reasoning ?? null) : null,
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
					{providerNames[name]}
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
				const startedBy = beginPrivateSnapshotRead(userId);
				setSaving(true);
				setError("");
				try {
					const result = await sessionRequest<CheckResult>(
						"/api/ai/settings?test",
						{
							provider,
							model,
							apiKey: apiKey || undefined,
							clearKey,
							cloudContextAllowed: remote && allow,
							reasoning: submittedReasoning({
								settings,
								provider,
								model,
								reasoning,
								catalog,
							}),
						},
						undefined,
						startedBy,
					);
					setCheck(result.settings.lastCheck);
					if (!result.ok) {
						setError(result.error ?? "The provider check failed.");
						return;
					}
					onSave(result.settings, startedBy);
					setClear(false);
				} catch (cause) {
					if (cause instanceof Response && cause.status === 401) {
						onUnauthorized();
						return;
					}
					const body =
						cause instanceof Response
							? await cause.json().catch(() => null)
							: null;
					setError(
						cause instanceof SessionChangedError
							? cause.message
							: typeof body?.error === "string"
								? body.error
								: "Unable to save. Check your model name and the hub’s encryption settings.",
					);
				} finally {
					setSaving(false);
				}
			}}
		>
			<div className="hub-card">{row("ollama")}</div>
			<Heading className="hub-heading">Cloud providers</Heading>
			<div className="hub-card divide-y">
				{providers.filter((name) => name !== "ollama").map(row)}
			</div>
			{settings && (
				<>
					<ModelList
						provider={provider}
						model={model}
						listed={listed}
						listing={listing}
						onRefresh={(form) => {
							const key = form
								?.querySelector<HTMLInputElement>("[name=apiKey]")
								?.value.trim();
							void loadModels(true, key || undefined);
						}}
						onChoose={(next) => {
							setModel(next);
							setAllow(false);
						}}
					/>
					<label htmlFor="hub-ai-model" className="block space-y-2 text-sm">
						<span>{cloud ? "Model ID" : "Model"}</span>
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
					{vanished && (
						<UnavailableModelNotice
							model={model}
							provider={provider}
							replacement={listed?.latest[0]?.id}
							onChoose={(next) => {
								setModel(next);
								setAllow(false);
							}}
						/>
					)}
					{levels.length > 0 && (
						<label
							htmlFor="hub-ai-reasoning"
							className="block space-y-2 text-sm"
						>
							<span>Reasoning</span>
							<select
								id="hub-ai-reasoning"
								className="h-11 w-full rounded-md border bg-background px-3"
								value={reasoning && levels.includes(reasoning) ? reasoning : ""}
								onChange={(event) =>
									setReasoning(
										(event.target.value || null) as ReasoningLevel | null,
									)
								}
							>
								<option value="">Provider default</option>
								{levels.map((level) => (
									<option key={level} value={level}>
										{level}
									</option>
								))}
							</select>
							{provider === "gemini" && (
								<span className="block text-muted-foreground">
									Some newer Gemini models may ignore this.
								</span>
							)}
						</label>
					)}
					{kept && (
						<p className="text-sm text-muted-foreground">
							Reasoning stays at {kept}. Refresh models to change it.
						</p>
					)}
					{provider === "ollama" ? (
						<p className="text-sm text-muted-foreground">
							Endpoint · {settings.ollamaOrigin}
						</p>
					) : (
						<div key={provider} className="space-y-3 text-sm">
							{settings.canSaveKey && !clearKey ? (
								<label htmlFor="hub-ai-key" className="block space-y-2">
									<span>{providerNames[provider]} API key</span>
									<SecretInput
										id="hub-ai-key"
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
							Allow {providerNames[provider]} to receive chat messages, home
							inventory, operational notes and tool results outside this hub.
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
			<LastCheck
				check={check}
				ollamaOrigin={settings?.ollamaOrigin}
				showCause={!error}
			/>
			<OfflineReadOnlyNotice message="AI provider settings, tests, and model updates are disabled while offline." />
			{settings && remote && !allow && (
				<p className="text-sm text-muted-foreground">
					Allow context sharing above to test and save this provider.
				</p>
			)}
			<Button
				disabled={!settings || writesDisabled || (remote && !allow)}
				type="submit"
				className="h-12 w-full"
			>
				{saving ? "Testing…" : "Save and test"}
			</Button>
			{settings?.cloudContextAllowed &&
				needsConsent(
					settings.provider,
					settings.model,
					settings.ollamaOrigin,
				) && (
					<div className="space-y-2 rounded-md border p-4 text-sm">
						<p id="hub-ai-stop">
							Takes effect at once, without a test. Your key stays saved. Setup,
							checks, routines and the briefing keep working on this hub; chat
							and explanations stop until you allow it again.
						</p>
						<Button
							type="button"
							variant="outline"
							disabled={writesDisabled}
							className="h-auto min-h-11 w-full whitespace-normal"
							aria-describedby="hub-ai-stop"
							onClick={() => {
								if (!writesDisabled) void stopSending(settings);
							}}
						>
							Stop sending data to {providerNames[settings.provider]}
						</Button>
					</div>
				)}
			{settings && settings.source !== "default" && (
				<Button
					type="button"
					variant="outline"
					disabled={writesDisabled}
					className="h-11 w-full"
					onClick={async () => {
						if (writesDisabled) return;
						const startedBy = beginPrivateSnapshotRead(userId);
						setSaving(true);
						setError("");
						try {
							const result = await sessionRequest<CheckResult>(
								"/api/ai/settings?check",
								{},
								undefined,
								startedBy,
							);
							setCheck(result.settings.lastCheck);
							if (result.ok) onSave(result.settings, startedBy);
						} catch (cause) {
							if (cause instanceof Response && cause.status === 401)
								return onUnauthorized();
							setError(
								cause instanceof SessionChangedError
									? cause.message
									: "Could not run the check. Refresh and try again.",
							);
						} finally {
							setSaving(false);
						}
					}}
				>
					Re-test {providerNames[settings.provider]} · {settings.model}
				</Button>
			)}
		</form>
	);
}

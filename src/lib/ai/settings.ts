/** Browser-safe metadata. Credentials stay on the hub. */
export const providers = ["ollama", "anthropic", "openai", "gemini"] as const;
export type ByokProvider = (typeof providers)[number];
export const localDefaultModel = "llama3.2";
/** Ollama reads a name without a tag as ":latest" and lists it with that tag. */
export const ollamaName = (model: string): string =>
	/:[^/]*$/.test(model) ? model : `${model}:latest`;

/** What the owner reads when the model answering them was switched off or changed. */
export const modelSwitchedOff =
	"You switched this AI model off, so this answer stops here.";
export const chatUnavailable =
	"The model could not respond. Check the selected model and provider settings, then try again.";

/** How hard a model thinks, least to most; the same order TanStack AI clamps in. */
export const reasoningLevels = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type ReasoningLevel = (typeof reasoningLevels)[number];

/** One model a provider lists for chat, normalized across providers. */
export interface CatalogModel {
	id: string;
	displayName: string;
	family: string;
	deprecated: boolean;
	/** Empty when the model takes no reasoning setting. */
	reasoningLevels: ReasoningLevel[];
}

export interface ModelCatalog {
	provider: ByokProvider;
	/** Newest first. */
	models: CatalogModel[];
	/** The newest usable model in each family; for Ollama every installed chat model. */
	latest: CatalogModel[];
	fetchedAt: string | null;
	/** The saved model for this provider, and whether the provider still lists it. */
	saved?: { model: string; available: boolean };
	cause?: CheckCause;
	error?: string;
}

/** Why a provider check failed. Fixed text only: provider responses are never shown. */
export const checkCauses = {
	unchosen: "Choose a model in Hub AI first.",
	consent: "Approve context sharing in AI providers first.",
	"no-key": "Configure a provider key first.",
	"invalid-key":
		"The provider rejected this API key. Paste a current key and test again.",
	"model-access":
		"This key cannot use the selected model. Choose a model the key has access to.",
	"model-unavailable":
		"The selected model is unavailable. Choose a currently listed model in AI providers, then test it.",
	"ollama-down":
		"Ollama is not running at the saved endpoint. Start Ollama there, then try again.",
	"ollama-model-missing":
		"The selected model is not installed in Ollama. Pull it with Ollama, then try again.",
	"ollama-crashed":
		"Ollama stopped or ran out of memory. Restart it, then try a model that fits this hub's memory.",
	"ollama-tools":
		"The selected model does not support tools in Ollama. Choose a model with tool support, then try again.",
	"no-credit":
		"The provider account has no available credit or billing is not set up. Review billing or add credit, then try again.",
	reasoning:
		"The selected model does not support this reasoning level. Choose another level.",
	"rate-limited":
		"The provider is rate limiting this key. Wait a minute, then test again.",
	unreachable:
		"The hub could not reach the provider. Check the hub's internet connection and try again.",
	refused:
		"The provider refused the check. Review the key's project, billing and region settings.",
	timeout: "The model check timed out or was cancelled. Try again.",
	"stream-timeout":
		"The model stopped responding before completing its answer. Check the provider connection and try again.",
	"no-reply":
		"The model did not answer. Check the model name, provider key and connection.",
	hub: "The model answered, but the hub briefing could not be read. Check hub health.",
	changed: "Provider settings or check status changed. Refresh and try again.",
	settings: "Could not load the saved model or key. Review provider settings.",
} as const;
export type CheckCause = keyof typeof checkCauses;

export interface ProviderFailureContext {
	provider: ByokProvider;
	model: string;
	ollamaOrigin: string;
}

/** Fixed actionable text, with only the owner's saved Ollama origin/model added. */
export function checkCauseMessage(
	cause: CheckCause,
	config?: ProviderFailureContext,
): string {
	if (cause === "ollama-down")
		return `Ollama is not running at ${config?.ollamaOrigin ?? "the saved endpoint"}. Start Ollama there, then try again.`;
	if (cause === "ollama-model-missing")
		return `${config?.model || "The selected model"} is not installed in Ollama. Pull it with Ollama, then try again.`;
	if (cause === "ollama-tools")
		return `${config?.model || "The selected model"} does not support tools in Ollama. Choose a model with tool support, then try again.`;
	if (cause === "stream-timeout")
		return `No answer from ${config?.model || "the model"} for 4 minutes. It may still be loading or thinking. Try again, or choose a smaller or faster model.`;
	if (cause === "timeout" && config)
		return `No answer from ${config.model} for ${config.provider === "ollama" ? 4 : 1} minute${config.provider === "ollama" ? "s" : ""}. It may still be loading or thinking. Try again, or choose a smaller or faster model.`;
	return checkCauses[cause];
}

const fixedChatErrors = new Set<string>(Object.values(checkCauses));

/** Only server-authored fixed causes reach the chat alert; browser and provider text stays out. */
export function chatErrorMessage(
	message: string,
	config?: ProviderFailureContext,
): string {
	const dynamic = config
		? [
				checkCauseMessage("ollama-down", config),
				checkCauseMessage("ollama-model-missing", config),
				checkCauseMessage("ollama-tools", config),
				checkCauseMessage("stream-timeout", config),
				checkCauseMessage("timeout", config),
			]
		: [];
	return message === modelSwitchedOff ||
		fixedChatErrors.has(message) ||
		dynamic.includes(message)
		? message
		: chatUnavailable;
}

/** The latest provider check, passed or failed, for the owner to read. */
export interface ProviderCheck {
	provider?: ByokProvider;
	model?: string;
	ok: boolean;
	cause?: CheckCause;
	at: string | null;
}

export interface AISettings {
	provider: ByokProvider;
	model: string;
	/** Unset: the provider's default effort. */
	reasoning?: ReasoningLevel | null;
	cloudContextAllowed: boolean;
	ollamaOrigin: string;
	keys: Record<
		Exclude<ByokProvider, "ollama">,
		"saved" | "environment" | "none"
	>;
	canSaveKey: boolean;
	/** A live model and read-only tool check passed for this configuration. */
	checked?: boolean;
	lastCheck?: ProviderCheck | null;
	/** "default": no owner choice yet; a cloud provider without a model is unchosen too. */
	source: "saved" | "environment" | "default";
	/** Latest successful read-only MCP tool call, from the audit log. */
	lastMcpRead: { action: string; at: string } | null;
	recent: {
		id: number;
		action: string;
		outcome: string;
		createdAt: string | null;
	}[];
}

/** Configuration state of Hub AI, independent of the live connection check. */
export type ModelSetupState =
	| "unchosen"
	| "needs-key"
	| "needs-consent"
	| "local-ready"
	| "cloud-ready";

/** A hosted model can run behind a loopback Ollama endpoint. */
export function needsConsent(
	provider: ByokProvider,
	model: string,
	ollamaOrigin: string,
): boolean {
	return (
		provider !== "ollama" ||
		!["localhost", "127.0.0.1", "[::1]"].includes(
			new URL(ollamaOrigin).hostname,
		) ||
		/cloud/i.test(model)
	);
}

/** Classify the settings without contacting a provider. */
export function modelSetupState(settings: AISettings): ModelSetupState {
	if (settings.source === "default" || !settings.model) return "unchosen";
	const remote = needsConsent(
		settings.provider,
		settings.model,
		settings.ollamaOrigin,
	);
	if (
		settings.provider !== "ollama" &&
		settings.keys[settings.provider] === "none"
	)
		return "needs-key";
	if (remote && !settings.cloudContextAllowed) return "needs-consent";
	return remote ? "cloud-ready" : "local-ready";
}

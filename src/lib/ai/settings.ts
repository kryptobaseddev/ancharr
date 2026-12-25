/** Browser-safe metadata. Credentials stay on the hub. */
export const providers = ["ollama", "anthropic", "openai", "gemini"] as const;
export type ByokProvider = (typeof providers)[number];
export const defaultModels = {
	ollama: "llama3.2",
	anthropic: "claude-haiku-5-5",
	openai: "gpt-5.4-mini",
	gemini: "gemini-4-neon",
};

/** What the owner reads when the model answering them was switched off or changed. */
export const modelSwitchedOff =
	"You switched this AI model off, so this answer stops here.";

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
	/** The newest usable model in each family. */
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
	reasoning:
		"The selected model does not support this reasoning level. Choose another level.",
	"rate-limited":
		"The provider is rate limiting this key. Wait a minute, then test again.",
	unreachable:
		"The hub could not reach the provider. Check the hub's internet connection and try again.",
	refused:
		"The provider refused the check. Review the key's project, billing and region settings.",
	timeout: "The model check timed out or was cancelled. Try again.",
	"no-reply":
		"The model did not answer. Check the model name, provider key and connection.",
	hub: "The model answered, but the hub briefing could not be read. Check hub health.",
	changed: "Provider settings or check status changed. Refresh and try again.",
	settings: "Could not load the saved model or key. Review provider settings.",
} as const;
export type CheckCause = keyof typeof checkCauses;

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
	/** "default": no owner choice yet, only the built-in fallback. */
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
	if (settings.source === "default") return "unchosen";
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

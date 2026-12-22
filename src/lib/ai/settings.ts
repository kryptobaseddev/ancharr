/** Browser-safe metadata. Credentials stay on the hub. */
export const providers = ["ollama", "anthropic", "openai", "gemini"] as const;
export type ByokProvider = (typeof providers)[number];
export const defaultModels = {
	ollama: "llama3.2",
	anthropic: "claude-sonnet-4-5",
	openai: "gpt-4o-mini",
	gemini: "gemini-2.5-flash",
};

export interface AISettings {
	provider: ByokProvider;
	model: string;
	cloudContextAllowed: boolean;
	ollamaOrigin: string;
	keys: Record<
		Exclude<ByokProvider, "ollama">,
		"saved" | "environment" | "none"
	>;
	canSaveKey: boolean;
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

/** Configuration state of Hub AI: reachability is only known after a real question. */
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

/** Configuration only: whether the model answers is known after a real question. */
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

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
	recent: {
		id: number;
		action: string;
		outcome: string;
		createdAt: string | null;
	}[];
}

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

import type { AnyTextAdapter } from "@tanstack/ai";
import { createAnthropicChat } from "@tanstack/ai-anthropic";
import { createGeminiChat } from "@tanstack/ai-gemini";
import { createOllamaChat } from "@tanstack/ai-ollama";
import { createOpenaiChat } from "@tanstack/ai-openai";
import { type ByokProvider, needsConsent } from "./settings";

export type { ByokProvider };

export interface ByokConfig {
	provider: ByokProvider;
	model: string;
	apiKey?: string;
	ollamaOrigin: string;
	cloudContextAllowed: boolean;
}

/** Construct only the provider selected and authorized by the owner. */
export function resolveByokAdapter(cfg: ByokConfig): AnyTextAdapter {
	const { provider, model, apiKey, ollamaOrigin } = cfg;
	if (needsConsent(provider, model, ollamaOrigin) && !cfg.cloudContextAllowed)
		throw new Error("Provider consent required");
	if (provider === "ollama") return createOllamaChat(model, ollamaOrigin);
	if (!apiKey) throw new Error("Provider key required");
	switch (provider) {
		case "anthropic":
			return createAnthropicChat(
				model as Parameters<typeof createAnthropicChat>[0],
				apiKey,
			);
		case "openai":
			return createOpenaiChat(
				model as Parameters<typeof createOpenaiChat>[0],
				apiKey,
			);
		case "gemini":
			return createGeminiChat(
				model as Parameters<typeof createGeminiChat>[0],
				apiKey,
			);
	}
}

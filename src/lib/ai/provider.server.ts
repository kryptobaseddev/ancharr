import type { AnyTextAdapter, FetchWrapper } from "@tanstack/ai";
import { createAnthropicChat } from "@tanstack/ai-anthropic";
import { createGeminiChat } from "@tanstack/ai-gemini";
import { createOllamaChat } from "@tanstack/ai-ollama";
import { createOpenaiChat } from "@tanstack/ai-openai";
import {
	type ByokProvider,
	needsConsent,
	type ReasoningLevel,
} from "./settings";

export type { ByokProvider };

export interface ByokConfig {
	provider: ByokProvider;
	model: string;
	apiKey?: string;
	ollamaOrigin: string;
	cloudContextAllowed: boolean;
	/** Unset: the provider default. The adapter clamps it to the model's levels. */
	reasoning?: ReasoningLevel;
}

/** The owner switched the model off or changed it while it was in use. */
export class ModelWithdrawn extends Error {
	override name = "ModelWithdrawn";
}

/**
 * Every request passes here, the SDKs' own retries too (Anthropic and OpenAI retry twice, Gemini
 * only with retryOptions, Ollama not at all), so a withdrawn model gets no further request. Pass
 * it as chat({ wrapFetch }) and to resolveByokAdapter, with allowed = () => stillChecked(config).
 */
export function guardFetch(allowed: () => boolean): FetchWrapper {
	return (next) => (input, init) =>
		allowed() ? next(input, init) : Promise.reject(new ModelWithdrawn());
}

/**
 * Construct only the provider selected and authorized by the owner. Gemini takes no per-call
 * `wrapFetch`, so a caller that guards every request gives it `wrapFetch` here.
 */
export function resolveByokAdapter(
	cfg: ByokConfig,
	wrapFetch?: FetchWrapper,
): AnyTextAdapter {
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
				wrapFetch && {
					httpOptions: {
						fetch: wrapFetch((input, init) => globalThis.fetch(input, init)),
					} as Record<string, unknown>,
				},
			);
	}
}

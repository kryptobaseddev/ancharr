import { randomUUID } from "node:crypto";
import {
	type AnyTextAdapter,
	chat,
	EventType,
	maxIterations,
	toolDefinition,
} from "@tanstack/ai";
import {
	guardFetch,
	ModelWithdrawn,
	resolveByokAdapter,
} from "#/lib/ai/provider.server";
import { checkedModel, stillChecked } from "#/lib/ai/settings.server";
import type { AgentTool } from "./tools.server";

/** One bounded model turn inside a phase. Tool calls go back through the server's dispatcher. */
export interface ModelTurn {
	system: string[];
	prompt: string;
	tools: AgentTool[];
	/** Upper bound on tool rounds in this turn. */
	maxToolCalls: number;
	signal: AbortSignal;
	call: (name: string, input: unknown) => Promise<unknown>;
	/** Tokens counted so far in this turn, after each tool round, so the runner can stop it. */
	onTokens?: (tokens: number) => void;
	/** The owner changed to another checked model since the last turn; this turn uses it. */
	onModel?: (model: string) => void;
}

export { ModelWithdrawn };

/** How often a turn reads the owner's settings again while a request is in flight. */
const WATCH_MS = 1000;

export interface ModelPort {
	turn(turn: ModelTurn): Promise<{ text: string; tokens: number }>;
}

function usageTokens(usage: unknown): number | null {
	const one = (value: unknown): number | null => {
		if (!value || typeof value !== "object") return null;
		const record = value as Record<string, unknown>;
		if (typeof record.totalTokens === "number") return record.totalTokens;
		const sum = [
			record.promptTokens,
			record.completionTokens,
			record.inputTokens,
			record.outputTokens,
		]
			.filter((n): n is number => typeof n === "number")
			.reduce((a, b) => a + b, 0);
		return sum || null;
	};
	if (Array.isArray(usage)) {
		const values = usage.map(one).filter((n): n is number => n !== null);
		return values.length ? values.reduce((a, b) => a + b, 0) : null;
	}
	return one(usage);
}

/** The model port over any TanStack AI text adapter, including a small local model. */
export function chatModel(
	adapter: AnyTextAdapter,
	reasoning?: string,
	allowed: () => boolean = () => true,
): ModelPort {
	return {
		async turn(turn) {
			if (!allowed()) throw new ModelWithdrawn();
			const abortController = new AbortController();
			turn.signal.addEventListener("abort", () => abortController.abort(), {
				once: true,
			});
			// A withdrawn model stops the request in flight, and its answer is not used.
			let withdrawn = false;
			const current = (): boolean => {
				if (!withdrawn && !allowed()) {
					withdrawn = true;
					abortController.abort();
				}
				return !withdrawn;
			};
			const watch = setInterval(current, WATCH_MS);
			watch.unref?.();
			try {
				return await stream();
			} catch (error) {
				if (withdrawn) throw new ModelWithdrawn();
				throw error;
			} finally {
				clearInterval(watch);
			}
			async function stream(): Promise<{ text: string; tokens: number }> {
				const stream = chat({
					adapter,
					threadId: randomUUID(),
					...(reasoning && { reasoning: reasoning as never }),
					systemPrompts: turn.system,
					messages: [{ role: "user", content: turn.prompt }],
					tools: turn.tools.map((tool) =>
						toolDefinition({
							name: tool.name,
							description: tool.description,
							inputSchema: tool.input,
						}).server(async (input: unknown) => {
							estimate += Math.ceil((base + io) / 4);
							if (!current()) return { error: "The model was switched off." };
							const result = await turn.call(tool.name, input);
							// Checked again before the next round goes to the model.
							if (!current()) return { error: "The model was switched off." };
							io +=
								(JSON.stringify(input) ?? "").length +
								(JSON.stringify(result) ?? "").length;
							turn.onTokens?.(estimate);
							return result;
						}),
					),
					agentLoopStrategy: maxIterations(Math.max(1, turn.maxToolCalls)),
					abortController,
					wrapFetch: guardFetch(current),
					debug: false,
				});
				let text = "";
				let reported: number | null = null;
				// Every tool round sends the whole conversation again, so each round is counted.
				const base = turn.system.join("").length + turn.prompt.length;
				let io = 0;
				let estimate = 0;
				for await (const chunk of stream) {
					if (chunk.type === EventType.TEXT_MESSAGE_CONTENT)
						text += (chunk as { delta?: string }).delta ?? "";
					if (chunk.type === EventType.RUN_FINISHED) {
						const used = usageTokens((chunk as { usage?: unknown }).usage);
						if (used !== null) reported = (reported ?? 0) + used;
					}
					if (chunk.type === EventType.RUN_ERROR)
						throw new Error("Model unavailable");
				}
				if (!current()) throw new ModelWithdrawn();
				estimate += Math.ceil((base + io + text.length) / 4);
				// A provider that reports only the last round cannot undercount below the estimate.
				return {
					text: text.slice(0, 2000),
					tokens: Math.max(reported ?? 0, estimate),
				};
			}
		},
	};
}

/**
 * The owner's checked model, or null when none is checked: setup then runs code-only. The
 * settings are read from the database again before every turn and every request in it.
 */
export function configuredModel(): ModelPort | null {
	let inUse = checkedModel();
	if (!inUse) return null;
	return {
		async turn(turn) {
			const config = checkedModel();
			if (!config) throw new ModelWithdrawn();
			if (inUse && !stillChecked(inUse)) turn.onModel?.(config.model);
			inUse = config;
			const allowed = () => stillChecked(config);
			let adapter: AnyTextAdapter;
			try {
				adapter = resolveByokAdapter(config, guardFetch(allowed));
			} catch {
				throw new ModelWithdrawn();
			}
			return chatModel(adapter, config.reasoning ?? undefined, allowed).turn(
				turn,
			);
		},
	};
}

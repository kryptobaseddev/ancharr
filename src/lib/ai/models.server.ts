import { createHash } from "node:crypto";
import { supportedReasoningLevels } from "@tanstack/ai";
import { createOpenaiChat } from "@tanstack/ai-openai";
import { ProviderFailure, providerFailureCause } from "./failures.server";
import type {
	ByokProvider,
	CatalogModel,
	CheckCause,
	ReasoningLevel,
} from "./settings";

export { ProviderFailure } from "./failures.server";

type CloudProvider = Exclude<ByokProvider, "ollama">;

const maxPages = 10;

function page(
	provider: CloudProvider,
	apiKey: string,
	cursor?: string,
): { url: string; headers: Record<string, string> } {
	const next = cursor ? encodeURIComponent(cursor) : "";
	switch (provider) {
		case "openai":
			return {
				url: "https://api.openai.com/v1/models",
				headers: { authorization: `Bearer ${apiKey}` },
			};
		case "anthropic":
			return {
				url: `https://api.anthropic.com/v1/models?limit=1000${next && `&after_id=${next}`}`,
				headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
			};
		case "gemini":
			return {
				url: `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000${next && `&pageToken=${next}`}`,
				headers: { "x-goog-api-key": apiKey },
			};
	}
}

async function failure(response: Response): Promise<CheckCause> {
	if (response.status === 401 || response.status === 403) return "invalid-key";
	if (response.status === 429) return "rate-limited";
	if (response.status >= 500) return "unreachable";
	// Gemini answers a bad key with 400 and a fixed reason code.
	const body = await response.text().catch(() => "");
	return body.includes("API_KEY_INVALID") ? "invalid-key" : "refused";
}

/** Every raw model record the key can list, across pages. Only the hub sees the key. */
export async function listProviderModels(
	provider: CloudProvider,
	apiKey: string,
	signal: AbortSignal,
): Promise<Record<string, unknown>[]> {
	const models: Record<string, unknown>[] = [];
	let cursor: string | undefined;
	for (let i = 0; i < maxPages; i++) {
		const { url, headers } = page(provider, apiKey, cursor);
		let response: Response;
		try {
			response = await fetch(url, {
				headers,
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
			});
		} catch {
			throw new ProviderFailure(signal.aborted ? "timeout" : "unreachable");
		}
		if (!response.ok) throw new ProviderFailure(await failure(response));
		const body = (await response.json().catch(() => null)) as {
			data?: unknown;
			models?: unknown;
			has_more?: unknown;
			last_id?: unknown;
			nextPageToken?: unknown;
		} | null;
		const list = provider === "gemini" ? body?.models : body?.data;
		if (!Array.isArray(list)) throw new ProviderFailure("unreachable");
		models.push(
			...list.filter(
				(m): m is Record<string, unknown> =>
					typeof m === "object" &&
					m !== null &&
					typeof (m as { id?: unknown; name?: unknown })[
						provider === "gemini" ? "name" : "id"
					] === "string",
			),
		);
		const more =
			provider === "anthropic"
				? body?.has_more === true && typeof body.last_id === "string"
					? body.last_id
					: undefined
				: provider === "gemini" && typeof body?.nextPageToken === "string"
					? body.nextPageToken
					: undefined;
		if (!more) break;
		cursor = more;
	}
	return models;
}

/** The ID a chat request takes: Gemini lists "models/<id>". */
export function modelId(
	provider: CloudProvider,
	model: Record<string, unknown>,
) {
	return provider === "gemini"
		? String(model.name).replace(/^models\//, "")
		: String(model.id);
}

/** A listed ID, or a dated snapshot of an alias such as claude-x-5 → claude-x-5-20261001. */
export function listsModel(ids: string[], model: string): boolean {
	return ids.some(
		(id) =>
			id === model ||
			(id.startsWith(`${model}-`) &&
				/^\d{4}-?\d{2}-?\d{2}$/.test(id.slice(model.length + 1))),
	);
}

const anthropicEfforts = ["low", "medium", "high", "xhigh", "max"] as const;
// Gemini lists only whether a model thinks; the adapter clamps these to the model's own levels.
const geminiThinking: ReasoningLevel[] = ["low", "medium", "high"];
// OpenAI lists every model it serves; keep the ones that take chat.
const openaiNonChat =
	/(embedding|tts|whisper|transcribe|dall-e|image|sora|audio|realtime|moderation|search|babbage|davinci|computer-use|fine-tun|instruct|robot|^ft:|:ft:)/;

/** A family groups versions of one model line: gpt-5.4-mini and gpt-5.5-mini are "gpt-mini". */
export function modelFamily(id: string): string {
	return (
		id
			.replace(/-\d{4}-?\d{2}-?\d{2}$/, "")
			.replace(/-(preview|latest|exp)(-.*)?$/, "")
			.replace(/(?<=[a-z])\d+(\.\d+)*(?=-|$)|-\d+(\.\d+)*(?=-|$)/g, "")
			.replace(/--+/g, "-")
			.replace(/^-|-$/g, "") || id
	);
}

function openaiLevels(id: string): ReasoningLevel[] {
	// OpenAI's model list has no reasoning field. The installed adapter's modelReasoning
	// table supplies support and valid levels; unknown models get no inferred options.
	const reasoning = (
		createOpenaiChat(id as never, "catalog") as unknown as {
			modelReasoning?: (
				model: string,
			) => Parameters<typeof supportedReasoningLevels>[0];
		}
	).modelReasoning?.(id);
	return reasoning ? [...supportedReasoningLevels(reasoning)] : [];
}

/** One raw record as a catalog entry, or null when it cannot take chat. */
export function normalizeModel(
	provider: CloudProvider,
	raw: Record<string, unknown>,
): CatalogModel | null {
	const id = modelId(provider, raw);
	switch (provider) {
		case "openai":
			if (openaiNonChat.test(id)) return null;
			return {
				id,
				displayName: id,
				family: modelFamily(id),
				deprecated: raw.shutdown_date != null,
				reasoningLevels: openaiLevels(id),
			};
		case "anthropic": {
			if (raw.lifecycle === "retired") return null;
			const caps = raw.capabilities as
				| {
						effort?: Record<string, unknown>;
						thinking?: { types?: Record<string, unknown> };
				  }
				| undefined;
			const on = (value: unknown) =>
				value === true ||
				(typeof value === "object" &&
					value !== null &&
					(value as { supported?: unknown }).supported === true);
			const effort = caps?.effort;
			const levels: ReasoningLevel[] =
				effort && on(effort.supported)
					? anthropicEfforts.filter((level) => on(effort[level]))
					: [];
			if (levels.length && on(caps?.thinking?.types?.disabled))
				levels.unshift("off");
			return {
				id,
				displayName:
					typeof raw.display_name === "string" ? raw.display_name : id,
				family: typeof raw.line === "string" ? raw.line : modelFamily(id),
				deprecated: raw.lifecycle === "deprecated" || raw.deprecated_at != null,
				reasoningLevels: levels,
			};
		}
		case "gemini": {
			const methods = raw.supportedGenerationMethods;
			if (
				!Array.isArray(methods) ||
				!methods.includes("generateContent") ||
				/^(gemma|.*robotics)|image/i.test(id)
			)
				return null;
			const name = typeof raw.displayName === "string" ? raw.displayName : id;
			return {
				id,
				displayName: name,
				family: modelFamily(id),
				deprecated: /deprecated/i.test(
					`${name} ${typeof raw.description === "string" ? raw.description : ""}`,
				),
				reasoningLevels: raw.thinking === true ? geminiThinking : [],
			};
		}
	}
}

const collator = new Intl.Collator("en", { numeric: true });

function newestFirst(
	provider: CloudProvider,
	raw: Record<string, unknown>[],
): Record<string, unknown>[] {
	// Anthropic already lists newest first; the others sort by date, else by version.
	if (provider === "anthropic") return raw;
	return [...raw].sort((a, b) => {
		const byDate = Number(b.created ?? 0) - Number(a.created ?? 0);
		return (
			byDate || collator.compare(modelId(provider, b), modelId(provider, a))
		);
	});
}

/** The newest general chat model in each family that is not deprecated or a preview. */
export function latestPerFamily(models: CatalogModel[]): CatalogModel[] {
	const latest = new Map<string, CatalogModel>();
	const generalChat = (m: CatalogModel) =>
		/^gpt-(?:\d+(?:\.\d+)?|4o)(?:-(?:mini|nano|pro))?(?:-\d{4}-?\d{2}-?\d{2})?$/i.test(
			m.id,
		) ||
		/^claude-[a-z0-9-]+$/i.test(m.id) ||
		/^gemini-.*-(?:pro|flash|flash-lite)(?:-\d{4}-?\d{2}-?\d{2})?$/i.test(m.id);
	const usable = (m: CatalogModel) =>
		generalChat(m) && !m.deprecated && !/(preview|exp)/.test(m.id);
	for (const m of models.filter(usable))
		if (!latest.has(m.family)) latest.set(m.family, m);
	for (const m of models.filter((m) => generalChat(m) && !m.deprecated))
		if (!latest.has(m.family)) latest.set(m.family, m);
	const pro = (m: CatalogModel) =>
		m.id.startsWith("gpt-") && m.id.endsWith("-pro") ? 1 : 0;
	return [...latest.values()].sort((a, b) => pro(a) - pro(b));
}

export interface Catalog {
	/** Every listed ID, chat or not, so a custom ID the hub cannot classify still checks. */
	ids: string[];
	models: CatalogModel[];
	fetchedAt: Date;
}

const ttl = 5 * 60_000;
const cache = new Map<string, Catalog>();

/** The provider's live model list, cached briefly per key; refresh skips the cache. */
export async function providerCatalog(
	provider: CloudProvider,
	apiKey: string,
	signal: AbortSignal,
	refresh = false,
): Promise<Catalog> {
	const key = `${provider}:${createHash("sha256").update(apiKey).digest("hex")}`;
	const hit = cache.get(key);
	if (!refresh && hit && Date.now() - hit.fetchedAt.getTime() < ttl) return hit;
	const raw = newestFirst(
		provider,
		await listProviderModels(provider, apiKey, signal),
	);
	const catalog: Catalog = {
		ids: raw.map((r) => modelId(provider, r)),
		models: raw
			.map((r) => normalizeModel(provider, r))
			.filter((m): m is CatalogModel => m !== null),
		fetchedAt: new Date(),
	};
	if (cache.size > 50) cache.clear();
	cache.set(key, catalog);
	return catalog;
}

/** Every installed Ollama name, and the models that can chat: an embedding model cannot. */
export async function ollamaCatalog(
	origin: string,
	signal: AbortSignal,
): Promise<Catalog> {
	try {
		const response = await fetch(`${origin}/api/tags`, {
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
		});
		if (!response.ok) {
			const message = await response.text().catch(() => "");
			throw new ProviderFailure(
				providerFailureCause({ status: response.status, message }, "ollama") ??
					"unreachable",
			);
		}
		const body = (await response.json().catch(() => null)) as {
			models?: {
				name?: unknown;
				model?: unknown;
				details?: { family?: unknown };
			}[];
		} | null;
		const ids: string[] = [];
		const models = (body?.models ?? []).flatMap((raw) => {
			const id =
				typeof raw.model === "string"
					? raw.model
					: typeof raw.name === "string"
						? raw.name
						: undefined;
			if (!id) return [];
			ids.push(id);
			const family =
				typeof raw.details?.family === "string"
					? raw.details.family
					: modelFamily(id);
			if (/^(nomic-)?bert/i.test(family) || /embed|bge/i.test(id)) return [];
			return [
				{
					id,
					displayName: id,
					family,
					deprecated: false,
					reasoningLevels: [],
				},
			];
		});
		return {
			ids,
			models,
			fetchedAt: new Date(),
		};
	} catch (error) {
		if (error instanceof ProviderFailure) throw error;
		throw new ProviderFailure(
			providerFailureCause(error, "ollama") ?? "ollama-down",
		);
	}
}

/** Test hook: forget every cached list. */
export function clearCatalogCache() {
	cache.clear();
}

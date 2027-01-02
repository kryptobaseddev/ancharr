import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { chat } from "@tanstack/ai";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { currentOrganization, db, HOME_ORGANIZATION } from "#/db";
import { aiSettings, auditLog } from "#/db/schema";
import { auditUserId, runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { readJson } from "#/lib/json.server";
import { invokeAction } from "#/lib/mcp/tools";
import { limitActionRequest } from "#/lib/rate-limit.server";
import { hasMasterKey, openSecret, sealSecret } from "#/lib/secrets.server";
import { providerFailureCause } from "./failures.server";
import {
	latestPerFamily,
	listsModel,
	ollamaCatalog,
	ProviderFailure,
	providerCatalog,
} from "./models.server";
import {
	type ByokConfig,
	guardFetch,
	resolveByokAdapter,
} from "./provider.server";
import {
	type AISettings,
	type ByokProvider,
	type CheckCause,
	checkCauseMessage,
	checkCauses,
	localDefaultModel,
	type ModelCatalog,
	needsConsent,
	ollamaName,
	providers,
	reasoningLevels,
} from "./settings";
import { keepAliveStream } from "./stream-keep-alive.server";

const headers = {
	"Cache-Control": "no-store, no-transform",
	"X-Accel-Buffering": "no",
};
const providerSchema = z.enum(providers);
const modelSchema = z
	.string()
	.trim()
	.regex(/^[\w./:-]{1,150}$/);
const updateSchema = z
	.strictObject({
		provider: providerSchema,
		model: modelSchema,
		cloudContextAllowed: z.boolean(),
		apiKey: z.string().trim().min(1).max(4096).optional(),
		clearKey: z.boolean().optional(),
		reasoning: z.enum(reasoningLevels).nullish(),
	})
	.refine(
		({ provider, apiKey, clearKey, reasoning }) =>
			!(clearKey && apiKey) &&
			!(provider === "ollama" && (apiKey || clearKey || reasoning)),
	);

function ollamaOrigin(): string {
	const url = new URL(process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434");
	if (
		!["http:", "https:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	) {
		throw new Error("Invalid Ollama origin");
	}
	return url.origin;
}

const envKeys = {
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	gemini: "GEMINI_API_KEY",
};

/** The server's own keys and choice of model are the home organization's. Others save their own. */
const fromEnvironment = (name: string): string | undefined =>
	currentOrganization() === HOME_ORGANIZATION
		? process.env[name]?.trim()
		: undefined;

function selection() {
	const rows = db.select().from(aiSettings).all();
	const active = rows.find((row) => row.id === "default");
	const provider = providerSchema.parse(
		active?.provider ?? (fromEnvironment("ANCHARR_AI_PROVIDER") || "ollama"),
	);
	const model = modelSchema
		.or(z.literal(""))
		.parse(
			active?.model ??
				(fromEnvironment("ANCHARR_AI_MODEL") ||
					(provider === "ollama" ? localDefaultModel : "")),
		);
	const origin = ollamaOrigin();
	const cloudContextAllowed = Boolean(
		active?.cloudContextAllowed &&
			(provider !== "ollama" || active.baseUrl === origin),
	);
	function savedKey(name: ByokProvider) {
		return rows.find(
			(row) =>
				row.provider === name &&
				row.id === (active?.provider === name ? "default" : name),
		)?.apiKeyEnc;
	}
	// A local fallback or a cloud provider alone is not a model choice.
	const chosen = Boolean(active || fromEnvironment("ANCHARR_AI_PROVIDER"));
	const reasoning = z
		.enum(reasoningLevels)
		.nullish()
		.catch(null)
		.parse(active?.reasoning);
	return {
		active,
		chosen,
		provider,
		model,
		reasoning,
		cloudContextAllowed,
		origin,
		savedKey,
	};
}

class CheckFailure extends Error {
	constructor(readonly cause: CheckCause) {
		super(checkCauses[cause]);
	}
}

/** Refuse unapproved provider calls before resolving any credential or reading household data. */
function savedConfig(): ByokConfig {
	const {
		chosen,
		provider,
		model,
		reasoning,
		cloudContextAllowed,
		origin,
		savedKey,
	} = selection();
	if (!chosen || !model) throw new CheckFailure("unchosen");
	if (needsConsent(provider, model, origin) && !cloudContextAllowed)
		throw new CheckFailure("consent");
	const credential = savedKey(provider);
	const apiKey =
		provider === "ollama"
			? undefined
			: credential
				? openSecret(credential, `ai:${provider}`)
				: fromEnvironment(envKeys[provider]);
	if (provider !== "ollama" && !apiKey) throw new CheckFailure("no-key");
	// Unset reasoning stays out of the config, so earlier check revisions still match.
	return {
		provider,
		model,
		cloudContextAllowed,
		ollamaOrigin: origin,
		apiKey,
		...(reasoning && { reasoning }),
	};
}

export function chatConfig(): ByokConfig {
	try {
		return savedConfig();
	} catch (error) {
		if (!(error instanceof CheckFailure)) throw error;
		throw Response.json(
			{ error: error.message },
			{ status: error.cause === "consent" ? 403 : 409, headers },
		);
	}
}

function latestModelEvent() {
	return db
		.select({
			id: auditLog.id,
			action: auditLog.action,
			outcome: auditLog.outcome,
			target: auditLog.target,
		})
		.from(auditLog)
		.where(
			and(
				eq(auditLog.actor, "ui"),
				inArray(auditLog.action, ["ai.settings", "ai.check"]),
			),
		)
		.orderBy(desc(auditLog.id))
		.limit(1)
		.get();
}

// A changed environment key or Ollama origin also invalidates a saved check.
function modelRevision(config: ByokConfig): string {
	return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

/**
 * The owner's model as the database holds it now, or null when none is checked or a cloud model
 * lost the owner's consent. A fresh save or failed check supersedes any previous success.
 */
export function checkedModel(): ByokConfig | null {
	const last = latestModelEvent();
	if (last?.action !== "ai.check" || last.outcome !== "ok") return null;
	try {
		const config = chatConfig();
		return last.target === modelRevision(config) ? config : null;
	} catch {
		return null;
	}
}

export function isModelChecked(): boolean {
	return checkedModel() !== null;
}

/**
 * Read before every request to a model outside a chat request: true only while `config` is still
 * the owner's checked model, with the same provider, model, key, address, reasoning and consent.
 */
export function stillChecked(config: ByokConfig): boolean {
	const now = checkedModel();
	return now !== null && modelRevision(now) === modelRevision(config);
}

/** One server-authored prompt without a conversation, system context or tools. */
async function setupModelReply(
	config: ByokConfig,
	prompt: string,
	signal: AbortSignal,
	maxTokens: number,
	/**
	 * For a model already checked: read before every request, its retries too, and once a second
	 * while it runs. When it turns false the request is aborted and its answer is not used.
	 */
	allowed?: () => boolean,
): Promise<string> {
	const abortController = new AbortController();
	const abort = () => abortController.abort();
	const timer = setTimeout(
		abort,
		config.provider === "ollama" ? 240_000 : 60_000,
	);
	signal.addEventListener("abort", abort, { once: true });
	const guard = allowed && guardFetch(allowed);
	const watch = allowed
		? setInterval(() => {
				if (!allowed()) abort();
			}, 1000)
		: undefined;
	watch?.unref?.();
	try {
		signal.throwIfAborted();
		const modelOptions = {
			anthropic: { max_tokens: maxTokens },
			openai: { max_output_tokens: maxTokens },
			gemini: { maxOutputTokens: maxTokens },
			ollama: { options: { num_predict: maxTokens } },
		}[config.provider];
		const { text } = await Promise.race([
			chat({
				adapter: guard
					? resolveByokAdapter(config, guard)
					: resolveByokAdapter(config),
				threadId: randomUUID(),
				messages: [{ role: "user", content: prompt }],
				modelOptions,
				...(guard && { wrapFetch: guard }),
				...(config.reasoning && { reasoning: config.reasoning }),
				stream: false,
				abortController,
				debug: false,
			}),
			// Some adapters may not settle immediately on cancellation.
			new Promise<never>((_, reject) => {
				abortController.signal.addEventListener(
					"abort",
					() => reject(new Error()),
					{ once: true },
				);
			}),
		]);
		if (!text.trim() || (allowed && !allowed())) throw new Error();
		return text.trim();
	} catch (error) {
		if (allowed && !allowed()) throw new CheckFailure("consent");
		throw new CheckFailure(
			abortController.signal.aborted || signal.aborted
				? "timeout"
				: (providerFailureCause(error, config.provider) ?? "no-reply"),
		);
	} finally {
		clearTimeout(timer);
		clearInterval(watch);
		signal.removeEventListener("abort", abort);
	}
}

/**
 * Lists the models the key can use (cloud providers), sends one fixed prompt, then reads the hub
 * briefing locally. Returns why it failed as a fixed cause, never the provider's own words.
 */
async function verify(
	config: ByokConfig,
	signal: AbortSignal,
	missingCause: "model-access" | "model-unavailable" = "model-access",
): Promise<CheckCause | undefined> {
	const { provider, model, apiKey } = config;
	if (
		needsConsent(provider, model, config.ollamaOrigin) &&
		!config.cloudContextAllowed
	)
		return "consent";
	try {
		if (provider !== "ollama") {
			if (!apiKey) return "no-key";
			const catalog = await providerCatalog(provider, apiKey, signal, true);
			if (!listsModel(catalog.ids, model)) return missingCause;
			const levels = catalog.models.find(
				(m) => m.id === model,
			)?.reasoningLevels;
			if (config.reasoning && !levels?.includes(config.reasoning))
				return "reasoning";
		}
		// Reasoning counts as output, so a high level needs room before it answers.
		await setupModelReply(
			config,
			"Reply with OK.",
			signal,
			config.reasoning ? 4096 : 128,
		);
	} catch (error) {
		return error instanceof CheckFailure || error instanceof ProviderFailure
			? error.cause
			: "no-reply";
	}
	try {
		// Keep the read on the hub. Its result never reaches the model.
		await invokeAction("hub_briefing", {}, "hub-ai");
	} catch {
		return "hub";
	}
}

function recordCheck(
	action: "ai.check" | "ai.test" | "ai.check.stale",
	config: Pick<ByokConfig, "provider" | "model"> | undefined,
	cause: CheckCause | undefined,
	revision?: string,
) {
	db.insert(auditLog)
		.values({
			actor: "ui",
			action,
			outcome: cause ? "error" : "ok",
			target: revision,
			argsJson: JSON.stringify(
				config ? { provider: config.provider, model: config.model } : {},
			),
			detail: cause ?? null,
			userId: auditUserId(),
		})
		.run();
}

function checkResponse(cause: CheckCause | undefined, config?: ByokConfig) {
	return Response.json(
		{
			ok: !cause,
			...(cause && { cause, error: checkCauseMessage(cause, config) }),
			settings: publicSettings(),
		},
		{ headers },
	);
}

function keepAliveJson(
	request: Request,
	produce: () => Promise<Response>,
): Response {
	const produced = produce();
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				const response = await produced;
				if (response.body)
					for await (const chunk of response.body) controller.enqueue(chunk);
				controller.close();
			} catch (error) {
				// Does nothing when the reader has already gone.
				controller.error(error);
			}
		},
	});
	return new Response(keepAliveStream(body, " ", request.signal), {
		status: 200,
		headers: { ...headers, "Content-Type": "application/json" },
	});
}

async function startCheck(request: Request): Promise<Response | undefined> {
	if (request.method !== "POST")
		return new Response(null, { status: 405, headers });
	const userId = auditUserId();
	if (!userId) return new Response(null, { status: 403, headers });
	return limitActionRequest(userId) ?? undefined;
}

/** Re-test the saved provider and model. */
async function checkModel(request: Request): Promise<Response> {
	const refused = await startCheck(request);
	if (refused) return refused;
	if (!z.strictObject({}).safeParse(await readJson(request, 1024)).success)
		return Response.json(
			{ ok: false, error: "Invalid check request" },
			{ status: 400, headers },
		);

	return keepAliveJson(request, async () => {
		const before = latestModelEvent()?.id;
		let config: ByokConfig | undefined;
		let cause: CheckCause | undefined;
		try {
			config = savedConfig();
			cause = await verify(config, request.signal, "model-unavailable");
		} catch (error) {
			cause = error instanceof CheckFailure ? error.cause : "settings";
		}
		return db.transaction(
			() => {
				const stale = before !== latestModelEvent()?.id;
				if (stale) cause = "changed";
				recordCheck(
					stale ? "ai.check.stale" : "ai.check",
					config ?? selection(),
					cause,
					config && modelRevision(config),
				);
				return checkResponse(cause, config);
			},
			{ behavior: "immediate" },
		);
	});
}

/** Save only when what the hub would then use is exactly what was tested; otherwise undo the save. */
function saveTested(
	input: z.infer<typeof updateSchema>,
	tested: ByokConfig,
): boolean {
	const mismatch = new Error("Settings differ from the tested ones");
	try {
		// Nested, so a mismatch rolls back this save and nothing else.
		db.transaction(() => {
			writeSettings(input);
			const config = savedConfig();
			if (!isDeepStrictEqual(config, tested)) throw mismatch;
			recordCheck("ai.check", config, undefined, modelRevision(config));
		});
		return true;
	} catch (error) {
		if (error === mismatch) return false;
		throw error;
	}
}

/**
 * Save and test: the submitted key is tried as a temporary credential and committed only when
 * the check passes. A failed attempt saves nothing and leaves the current check as it was.
 */
async function testAndSave(request: Request): Promise<Response> {
	const refused = await startCheck(request);
	if (refused) return refused;
	const parsed = updateSchema.safeParse(await readJson(request, 16 * 1024));
	if (!parsed.success)
		return Response.json(
			{ ok: false, error: "Invalid provider settings" },
			{ status: 400, headers },
		);
	const input = parsed.data;
	if (input.apiKey && !hasMasterKey())
		return Response.json(
			{
				ok: false,
				error: "Configure ANCHARR_MASTER_KEY on the hub before saving a key.",
			},
			{ status: 409, headers },
		);
	const before = latestModelEvent()?.id;
	const { origin, savedKey } = selection();
	const { provider, model } = input;
	const saved = provider === "ollama" ? undefined : savedKey(provider);
	const candidate: ByokConfig = {
		provider,
		model,
		cloudContextAllowed:
			input.cloudContextAllowed && needsConsent(provider, model, origin),
		ollamaOrigin: origin,
		apiKey:
			provider === "ollama"
				? undefined
				: input.apiKey ||
					(!input.clearKey && saved
						? openSecret(saved, `ai:${provider}`)
						: fromEnvironment(envKeys[provider])),
		...(input.reasoning && { reasoning: input.reasoning }),
	};
	return keepAliveJson(request, async () => {
		let cause = await verify(candidate, request.signal);
		return db.transaction(
			() => {
				if (!cause && before !== latestModelEvent()?.id) cause = "changed";
				if (!cause && saveTested(input, candidate))
					return checkResponse(undefined);
				cause ??= "changed";
				recordCheck("ai.test", candidate, cause);
				return checkResponse(cause, candidate);
			},
			{ behavior: "immediate" },
		);
	});
}

/**
 * The provider's live chat models, newest first, with the newest usable one per family.
 * A submitted key is used only for this listing; the saved model is flagged, never swapped.
 */
async function modelCatalog(request: Request): Promise<Response> {
	const refused = await startCheck(request);
	if (refused) return refused;
	const parsed = z
		.strictObject({
			provider: providerSchema,
			apiKey: z.string().trim().min(1).max(4096).optional(),
			refresh: z.boolean().optional(),
		})
		.safeParse(await readJson(request, 16 * 1024));
	if (!parsed.success)
		return Response.json(
			{ error: "Invalid model list request" },
			{ status: 400, headers },
		);
	const { provider, refresh } = parsed.data;
	const { active, model, origin, savedKey } = selection();
	const answer = (body: Omit<ModelCatalog, "provider">) =>
		Response.json({ provider, ...body }, { headers });
	if (provider === "ollama") {
		try {
			const catalog = await ollamaCatalog(origin, request.signal);
			return answer({
				models: catalog.models,
				latest: catalog.models,
				fetchedAt: catalog.fetchedAt.toISOString(),
				...(!catalog.models.length && {
					error: `${catalog.ids.length ? "The models installed in Ollama cannot chat" : "Ollama has no model installed"}. Install a chat model there, for example with “ollama pull ${localDefaultModel}”, then refresh.`,
				}),
				...(active?.provider === provider && {
					saved: {
						model,
						available: catalog.models
							.map(({ id }) => ollamaName(id))
							.includes(ollamaName(model)),
					},
				}),
			});
		} catch (error) {
			const cause =
				error instanceof ProviderFailure ? error.cause : "ollama-down";
			return answer({
				models: [],
				latest: [],
				fetchedAt: null,
				cause,
				error: checkCauseMessage(cause, {
					provider,
					model,
					ollamaOrigin: origin,
				}),
			});
		}
	}
	const credential = savedKey(provider);
	const apiKey =
		parsed.data.apiKey ||
		(credential
			? openSecret(credential, `ai:${provider}`)
			: fromEnvironment(envKeys[provider]));
	// Without a list nothing is known about the saved model, so nothing is said about it.
	const empty = { models: [], latest: [], fetchedAt: null };
	if (!apiKey)
		return answer({ ...empty, cause: "no-key", error: checkCauses["no-key"] });
	try {
		const catalog = await providerCatalog(
			provider,
			apiKey,
			request.signal,
			refresh,
		);
		return answer({
			models: catalog.models,
			latest: latestPerFamily(catalog.models),
			fetchedAt: catalog.fetchedAt.toISOString(),
			...(active?.provider === provider && {
				saved: { model, available: listsModel(catalog.ids, model) },
			}),
		});
	} catch (error) {
		const cause =
			error instanceof ProviderFailure ? error.cause : "unreachable";
		return answer({ ...empty, cause, error: checkCauses[cause] });
	}
}

function lastCheck(): AISettings["lastCheck"] {
	const row = db
		.select({
			outcome: auditLog.outcome,
			argsJson: auditLog.argsJson,
			detail: auditLog.detail,
			createdAt: auditLog.createdAt,
		})
		.from(auditLog)
		.where(
			and(
				eq(auditLog.actor, "ui"),
				inArray(auditLog.action, ["ai.check", "ai.test", "ai.check.stale"]),
			),
		)
		.orderBy(desc(auditLog.id))
		.limit(1)
		.get();
	if (!row) return null;
	const args = z
		.object({
			provider: providerSchema.optional(),
			model: modelSchema.optional(),
		})
		.catch({})
		.parse(JSON.parse(row.argsJson || "{}"));
	const cause =
		row.detail && row.detail in checkCauses
			? (row.detail as CheckCause)
			: undefined;
	return {
		...args,
		ok: row.outcome === "ok",
		...(row.outcome !== "ok" && { cause: cause ?? "settings" }),
		at: row.createdAt?.toISOString() ?? null,
	};
}

function publicSettings(): AISettings {
	const {
		active,
		provider,
		model,
		reasoning,
		cloudContextAllowed,
		origin,
		savedKey,
	} = selection();
	function status(name: keyof typeof envKeys) {
		if (savedKey(name)) return "saved";
		return fromEnvironment(envKeys[name]) ? "environment" : "none";
	}
	const recent = db
		.select({
			id: auditLog.id,
			action: auditLog.action,
			outcome: auditLog.outcome,
			createdAt: auditLog.createdAt,
		})
		.from(auditLog)
		.where(eq(auditLog.actor, "mcp"))
		.orderBy(desc(auditLog.id))
		.limit(5)
		.all();
	return {
		provider,
		model,
		reasoning: reasoning ?? null,
		cloudContextAllowed,
		ollamaOrigin: origin,
		keys: {
			anthropic: status("anthropic"),
			openai: status("openai"),
			gemini: status("gemini"),
		},
		canSaveKey: hasMasterKey(),
		checked: isModelChecked(),
		lastCheck: lastCheck(),
		source: active
			? "saved"
			: fromEnvironment("ANCHARR_AI_PROVIDER")
				? "environment"
				: "default",
		lastMcpRead: lastMcpRead(),
		recent: recent.map((row) => ({
			...row,
			createdAt: row.createdAt?.toISOString() ?? null,
		})),
	};
}

/** Reads are audited without a target; proposals carry their job id. */
function lastMcpRead(): AISettings["lastMcpRead"] {
	const row = db
		.select({ action: auditLog.action, createdAt: auditLog.createdAt })
		.from(auditLog)
		.where(
			and(
				eq(auditLog.actor, "mcp"),
				eq(auditLog.outcome, "ok"),
				isNull(auditLog.target),
			),
		)
		.orderBy(desc(auditLog.id))
		.limit(1)
		.get();
	return row?.createdAt
		? { action: row.action, at: row.createdAt.toISOString() }
		: null;
}

function saveSettings(input: z.infer<typeof updateSchema>) {
	db.transaction(() => writeSettings(input), { behavior: "immediate" });
}

/** Runs inside the caller's transaction. */
function writeSettings(input: z.infer<typeof updateSchema>) {
	const { provider, model, apiKey, clearKey } = input;
	const { active, origin, savedKey } = selection();
	// Keep inactive keys under their provider ID. Only the active row carries consent.
	if (active && active.provider !== provider && active.apiKeyEnc) {
		const previous = {
			...active,
			id: active.provider,
			cloudContextAllowed: false,
		};
		db.insert(aiSettings)
			.values(previous)
			.onConflictDoUpdate({ target: aiSettings.id, set: previous })
			.run();
	}
	const settings = {
		id: "default",
		provider,
		model,
		baseUrl: provider === "ollama" ? origin : null,
		reasoning: input.reasoning ?? null,
		cloudContextAllowed:
			input.cloudContextAllowed && needsConsent(provider, model, origin),
		apiKeyEnc:
			clearKey || provider === "ollama"
				? null
				: apiKey
					? sealSecret(apiKey, `ai:${provider}`)
					: (savedKey(provider) ?? null),
		updatedAt: new Date(),
	};
	db.insert(aiSettings)
		.values(settings)
		.onConflictDoUpdate({ target: aiSettings.id, set: settings })
		.run();
	db.delete(aiSettings).where(eq(aiSettings.id, provider)).run();
	db.insert(auditLog)
		.values({
			actor: "ui",
			action: "ai.settings",
			target: provider,
			outcome: "ok",
			argsJson: JSON.stringify({
				cloudContextAllowed: settings.cloudContextAllowed,
			}),
			userId: auditUserId(),
		})
		.run();
}

/** Authorize reads and writes before touching settings or consuming a key. */
export async function handleAISettings(request: Request): Promise<Response> {
	const viewer = await authorize(request, "admin");
	if (viewer instanceof Response) return viewer;
	return runAsSignedInUser(viewer, () => respond(request, viewer));
}

async function respond(
	request: Request,
	viewer: Exclude<Awaited<ReturnType<typeof authorize>>, Response>,
): Promise<Response> {
	try {
		const query = new URL(request.url).searchParams;
		if (query.has("agent")) {
			const { handleSetupAgent } = await import("./setup-agent/http.server");
			return await handleSetupAgent(request, viewer);
		}
		if (query.has("models")) return await modelCatalog(request);
		if (query.has("check") && query.has("test"))
			return new Response(null, { status: 400, headers });
		if (query.has("check")) return await checkModel(request);
		if (query.has("test")) return await testAndSave(request);
		if (request.method === "POST") {
			const parsed = updateSchema.safeParse(await readJson(request, 16 * 1024));
			if (!parsed.success)
				return Response.json(
					{ error: "Invalid provider settings" },
					{ status: 400, headers },
				);
			// A key is committed only through save and test.
			if (parsed.data.apiKey)
				return Response.json(
					{ error: "Save and test the key so the hub can check it first." },
					{ status: 400, headers },
				);
			saveSettings(parsed.data);
		} else if (request.method !== "GET")
			return new Response(null, { status: 405, headers });
		return Response.json(publicSettings(), { headers });
	} catch (error) {
		if (error instanceof Response) return error;
		return Response.json(
			{ error: "Provider settings unavailable" },
			{ status: 503, headers },
		);
	}
}

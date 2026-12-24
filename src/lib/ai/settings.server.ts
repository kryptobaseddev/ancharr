import { createHash, randomUUID } from "node:crypto";
import { chat } from "@tanstack/ai";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { aiSettings, auditLog } from "#/db/schema";
import { auditAction } from "#/lib/actions/journal.server";
import { auditUserId, runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { readJson } from "#/lib/json.server";
import { invokeAction } from "#/lib/mcp/tools";
import { limitActionRequest } from "#/lib/rate-limit.server";
import { hasMasterKey, openSecret, sealSecret } from "#/lib/secrets.server";
import { type ByokConfig, resolveByokAdapter } from "./provider.server";
import {
	type AISettings,
	type ByokProvider,
	defaultModels,
	needsConsent,
	providers,
} from "./settings";

const headers = { "Cache-Control": "no-store" };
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
	})
	.refine(
		({ provider, apiKey, clearKey }) =>
			!(clearKey && apiKey) && !(provider === "ollama" && (apiKey || clearKey)),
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

function selection() {
	const rows = db.select().from(aiSettings).all();
	const active = rows.find((row) => row.id === "default");
	const provider = providerSchema.parse(
		active?.provider ?? (process.env.ANCHARR_AI_PROVIDER?.trim() || "ollama"),
	);
	const model = modelSchema.parse(
		active?.model ??
			(process.env.ANCHARR_AI_MODEL?.trim() || defaultModels[provider]),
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
	// The built-in Ollama fallback is not a choice: Hub AI stays off until one is saved or set.
	const chosen = Boolean(active || process.env.ANCHARR_AI_PROVIDER?.trim());
	return {
		active,
		chosen,
		provider,
		model,
		cloudContextAllowed,
		origin,
		savedKey,
	};
}

/** Refuse unapproved provider calls before resolving any credential or reading household data. */
export function chatConfig(): ByokConfig {
	const { chosen, provider, model, cloudContextAllowed, origin, savedKey } =
		selection();
	if (!chosen)
		throw Response.json(
			{ error: "Choose a model in Hub AI first." },
			{ status: 409, headers },
		);
	if (needsConsent(provider, model, origin) && !cloudContextAllowed) {
		throw Response.json(
			{ error: "Approve context sharing in AI providers first." },
			{ status: 403, headers },
		);
	}
	const credential = savedKey(provider);
	const apiKey =
		provider === "ollama"
			? undefined
			: credential
				? openSecret(credential, `ai:${provider}`)
				: process.env[envKeys[provider]]?.trim();
	if (provider !== "ollama" && !apiKey)
		throw Response.json(
			{ error: "Configure a provider key first." },
			{ status: 409, headers },
		);
	return { provider, model, cloudContextAllowed, ollamaOrigin: origin, apiKey };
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

/** A fresh save or failed check supersedes any previous success. */
export function isModelChecked(): boolean {
	const last = latestModelEvent();
	if (last?.action !== "ai.check" || last.outcome !== "ok") return false;
	try {
		return last.target === modelRevision(chatConfig());
	} catch {
		return false;
	}
}

class ModelUnavailable extends Error {}

/** One server-authored prompt without a conversation, system context or tools. */
export async function setupModelReply(
	config: ByokConfig,
	prompt: string,
	signal: AbortSignal,
	maxTokens: number,
): Promise<string> {
	const abortController = new AbortController();
	const abort = () => abortController.abort();
	const timer = setTimeout(abort, 25_000);
	signal.addEventListener("abort", abort, { once: true });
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
				adapter: resolveByokAdapter(config),
				threadId: randomUUID(),
				messages: [{ role: "user", content: prompt }],
				modelOptions,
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
		if (!text.trim()) throw new Error();
		return text.trim();
	} catch {
		throw new ModelUnavailable(
			abortController.signal.aborted || signal.aborted
				? "The model check timed out or was cancelled. Try again."
				: "The model did not answer. Check the model name, provider key and connection.",
		);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
	}
}

async function checkModel(request: Request): Promise<Response> {
	if (request.method !== "POST")
		return new Response(null, { status: 405, headers });
	const userId = auditUserId();
	if (!userId) return new Response(null, { status: 403, headers });
	const limited = limitActionRequest(userId);
	if (limited) return limited;
	if (!z.strictObject({}).safeParse(await readJson(request, 1024)).success)
		return Response.json(
			{ ok: false, error: "Invalid check request" },
			{ status: 400, headers },
		);

	const before = latestModelEvent()?.id;
	let revision: string | undefined;
	let error: string | undefined;
	try {
		const config = chatConfig();
		revision = modelRevision(config);
		await setupModelReply(config, "Reply with OK.", request.signal, 128);
		// Keep the read on the hub. Its result never reaches the model.
		await invokeAction("hub_briefing", {}, "hub-ai");
	} catch (reason) {
		if (reason instanceof ModelUnavailable) error = reason.message;
		else if (revision)
			error =
				"The model answered, but the hub briefing could not be read. Check hub health.";
		else
			error =
				reason instanceof Response
					? (await reason.json()).error
					: "Could not load the saved model or key. Review provider settings.";
	}
	return db.transaction(
		() => {
			const stale = before !== latestModelEvent()?.id;
			if (stale)
				error =
					"Provider settings or check status changed. Refresh and try again.";
			auditAction(
				"ui",
				stale ? "ai.check.stale" : "ai.check",
				error ? "error" : "ok",
				revision,
			);
			return Response.json({ ok: !error, error }, { headers });
		},
		{ behavior: "immediate" },
	);
}

function publicSettings(): AISettings {
	const { active, provider, model, cloudContextAllowed, origin, savedKey } =
		selection();
	function status(name: keyof typeof envKeys) {
		if (savedKey(name)) return "saved";
		return process.env[envKeys[name]]?.trim() ? "environment" : "none";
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
		cloudContextAllowed,
		ollamaOrigin: origin,
		keys: {
			anthropic: status("anthropic"),
			openai: status("openai"),
			gemini: status("gemini"),
		},
		canSaveKey: hasMasterKey(),
		checked: isModelChecked(),
		source: active
			? "saved"
			: process.env.ANCHARR_AI_PROVIDER?.trim()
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
	const { provider, model, apiKey, clearKey } = input;
	db.transaction(
		(tx) => {
			const { active, origin, savedKey } = selection();
			// Keep inactive keys under their provider ID. Only the active row carries consent.
			if (active && active.provider !== provider && active.apiKeyEnc) {
				const previous = {
					...active,
					id: active.provider,
					cloudContextAllowed: false,
				};
				tx.insert(aiSettings)
					.values(previous)
					.onConflictDoUpdate({ target: aiSettings.id, set: previous })
					.run();
			}
			const settings = {
				id: "default",
				provider,
				model,
				baseUrl: provider === "ollama" ? origin : null,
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
			tx.insert(aiSettings)
				.values(settings)
				.onConflictDoUpdate({ target: aiSettings.id, set: settings })
				.run();
			tx.delete(aiSettings).where(eq(aiSettings.id, provider)).run();
			tx.insert(auditLog)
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
		},
		{ behavior: "immediate" },
	);
}

/** Authorize reads and writes before touching settings or consuming a key. */
export async function handleAISettings(request: Request): Promise<Response> {
	const viewer = await authorize(request, "admin");
	if (viewer instanceof Response) return viewer;
	return runAsSignedInUser(viewer, () => respond(request));
}

async function respond(request: Request): Promise<Response> {
	try {
		const query = new URL(request.url).searchParams;
		if (query.has("setup")) {
			if (query.has("check"))
				return new Response(null, { status: 400, headers });
			const { handleAISetup } = await import("./onboarding.server");
			return await handleAISetup(request);
		}
		if (query.has("check")) return await checkModel(request);
		if (request.method === "POST") {
			const parsed = updateSchema.safeParse(await readJson(request, 16 * 1024));
			if (!parsed.success)
				return Response.json(
					{ error: "Invalid provider settings" },
					{ status: 400, headers },
				);
			if (parsed.data.apiKey && !hasMasterKey())
				return Response.json(
					{
						error:
							"Configure ANCHARR_MASTER_KEY on the hub before saving a key.",
					},
					{ status: 409, headers },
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

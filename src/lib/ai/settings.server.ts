import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { aiSettings, auditLog } from "#/db/schema";
import { auditUserId, runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { readJson } from "#/lib/json.server";
import { hasMasterKey, openSecret, sealSecret } from "#/lib/secrets.server";
import type { ByokConfig } from "./provider.server";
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

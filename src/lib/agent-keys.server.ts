import { API_KEY_TABLE_NAME } from "@better-auth/api-key";
import { APIError } from "better-auth/api";
import { z } from "zod";
import { currentOrganization, HOME_ORGANIZATION } from "#/db";
import { auditAction } from "#/lib/actions/journal.server";
import { runAsSignedInUser } from "#/lib/audit-context.server";
import { authorize } from "#/lib/auth.server";
import { isSessionFresh } from "#/lib/auth-lifecycle.server";
import {
	type AuthSession,
	auth,
	authReady,
	currentSessionPolicy,
} from "#/lib/better-auth.server";
import { readJson } from "#/lib/json.server";
import { accountAccess } from "#/lib/organization.server";

/** Narrowly scoped MCP machine key capability levels. Approvals are never granted to keys. */
export type AgentKeyScope = "read" | "propose";

/** Masked key metadata safe to display in the owner UI. Never contains raw or hashed secrets. */
export interface AgentKeySummary {
	id: string;
	name: string;
	maskedKey: string;
	prefix: string | null;
	scope: AgentKeyScope;
	enabled: boolean;
	createdAt: string;
	expiresAt: string | null;
	lastRequest: string | null;
}

/** Result of verifying a Better Auth scoped MCP API key. */
export type VerifyAgentKeyResult =
	| {
			ok: true;
			keyId: string;
			name: string | null;
			scope: AgentKeyScope;
			/** The only organization whose data this key reaches. */
			organizationId: string;
	  }
	| {
			ok: false;
			rateLimited?: boolean;
	  };

const noStore = { "Cache-Control": "no-store" };
const keyPrefix = "ak_";
const secondsPerDay = 86_400;
const keyRateLimitWindowMs = 60_000;
const keyRateLimitMax = 120;

const createKeySchema = z.strictObject({
	name: z.string().trim().min(1).max(32),
	scope: z.enum(["read", "propose"]).default("read"),
	expiresInDays: z.number().int().min(1).max(365).default(30),
});

const revokeKeySchema = z.strictObject({
	id: z.string().trim().min(1).max(128),
});

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: noStore });
}

/**
 * Versions before organizations open the home one for every key with "mcp" and know no other name,
 * so after going back to one, a key of another organization opens nothing.
 */
const permissionName = (organizationId: string) =>
	organizationId === HOME_ORGANIZATION ? "mcp" : "organization-mcp";

function permissionsForScope(scope: AgentKeyScope): Record<string, string[]> {
	return {
		[permissionName(currentOrganization())]:
			scope === "propose" ? ["read", "propose"] : ["read"],
	};
}

/** Resolve an Ancharr MCP scope from stored Better Auth API key permissions. */
export function parseAgentKeyScope(permissions: unknown): AgentKeyScope | null {
	if (!permissions || typeof permissions !== "object") return null;
	const mcp =
		"mcp" in permissions
			? permissions.mcp
			: "organization-mcp" in permissions && permissions["organization-mcp"];
	if (!Array.isArray(mcp) || !mcp.includes("read")) return null;
	return mcp.includes("propose") ? "propose" : "read";
}

/**
 * The organization a key was issued in. Keys from before there were others belong to the home one;
 * metadata that cannot be read belongs to none.
 */
export function keyOrganization(metadata: unknown): string | null {
	if (metadata === null || metadata === undefined) return HOME_ORGANIZATION;
	try {
		const value: unknown =
			typeof metadata === "string" ? JSON.parse(metadata) : metadata;
		if (value === null) return HOME_ORGANIZATION;
		const { organizationId } = value as { organizationId?: unknown };
		return typeof organizationId === "string" ? organizationId : null;
	} catch {
		return null;
	}
}

function formatMaskedKey(start: string | null, prefix: string | null): string {
	const visible = start?.trim() || prefix?.trim();
	return visible ? `${visible}••••••••` : "••••••••";
}

function toIsoString(value: Date | string | null | undefined): string | null {
	if (!value) return null;
	const date = value instanceof Date ? value : new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toAgentKeySummary(record: {
	id: string;
	name: string | null;
	start: string | null;
	prefix: string | null;
	enabled: boolean;
	createdAt: Date | string;
	expiresAt: Date | string | null;
	lastRequest: Date | string | null;
	permissions?: Record<string, string[]> | null;
}): AgentKeySummary | null {
	const scope = parseAgentKeyScope(record.permissions);
	if (!scope) return null;
	return {
		id: record.id,
		name: record.name?.trim() || "MCP key",
		maskedKey: formatMaskedKey(record.start, record.prefix),
		prefix: record.prefix,
		scope,
		enabled: record.enabled,
		createdAt: toIsoString(record.createdAt) ?? new Date(0).toISOString(),
		expiresAt: toIsoString(record.expiresAt),
		lastRequest: toIsoString(record.lastRequest),
	};
}

/** Stored API key columns the owner UI needs; the hashed key is never selected. */
type StoredKey = {
	id: string;
	name: string | null;
	start: string | null;
	prefix: string | null;
	enabled: boolean;
	createdAt: Date | string;
	expiresAt: Date | string | null;
	lastRequest: Date | string | null;
	permissions: string | null;
	metadata: unknown;
};
const storedKeyFields = [
	"id",
	"name",
	"start",
	"prefix",
	"enabled",
	"createdAt",
	"expiresAt",
	"lastRequest",
	"permissions",
	"metadata",
];

function parsePermissions(raw: string | null): Record<string, string[]> | null {
	if (!raw) return null;
	try {
		return JSON.parse(raw) as Record<string, string[]>;
	} catch {
		return null;
	}
}

/*
 * auth.api.listApiKeys and deleteApiKey only reach keys whose referenceId is the caller
 * (@better-auth/api-key 1.7.31, list-api-keys and delete-api-key routes), so one admin could
 * not see or revoke another admin's key. Ancharr keys use the default database storage, so
 * whoever manages an organization manages all of its MCP keys through the adapter here. Keys of
 * another organization, and keys without mcp permissions, stay invisible and unrevokable.
 */
async function listMcpKeys(): Promise<AgentKeySummary[]> {
	const { adapter } = await auth.$context;
	const rows = await adapter.findMany<StoredKey>({
		model: API_KEY_TABLE_NAME,
		where: [{ field: "permissions", operator: "contains", value: 'mcp"' }],
		select: storedKeyFields,
		sortBy: { field: "createdAt", direction: "desc" },
		// Of every organization together; they are told apart below.
		limit: 10_000,
	});
	return rows
		.filter((row) => keyOrganization(row.metadata) === currentOrganization())
		.map((row) =>
			toAgentKeySummary({
				...row,
				permissions: parsePermissions(row.permissions),
			}),
		)
		.filter((entry): entry is AgentKeySummary => entry !== null);
}

/** Delete one MCP key whoever issued it; false when the id is unknown or not an MCP key. */
async function revokeMcpKey(id: string): Promise<boolean> {
	const { adapter } = await auth.$context;
	const where = [{ field: "id", value: id }];
	const row = await adapter.findOne<
		Pick<StoredKey, "id" | "permissions" | "metadata">
	>({
		model: API_KEY_TABLE_NAME,
		where,
		select: ["id", "permissions", "metadata"],
	});
	if (
		!row ||
		!parseAgentKeyScope(parsePermissions(row.permissions)) ||
		keyOrganization(row.metadata) !== currentOrganization()
	)
		return false;
	await adapter.delete({ model: API_KEY_TABLE_NAME, where });
	return true;
}

/** Verify a Better Auth MCP API key, its scope, and that its issuing admin is still active. */
export async function verifyAgentApiKey(
	rawKey: string,
): Promise<VerifyAgentKeyResult> {
	if (!rawKey) return { ok: false };
	try {
		await authReady;
		const verified = await auth.api.verifyApiKey({
			body: { key: rawKey },
		});
		if (!verified.valid || !verified.key) {
			const code = verified.error?.code;
			const rateLimited =
				code === "RATE_LIMITED" ||
				code === "RATE_LIMIT_EXCEEDED" ||
				code === "USAGE_EXCEEDED";
			return rateLimited ? { ok: false, rateLimited: true } : { ok: false };
		}
		const scope = parseAgentKeyScope(verified.key.permissions);
		if (!scope) return { ok: false };

		// A key works only while the person who issued it still manages its organization.
		const organizationId = keyOrganization(verified.key.metadata);
		if (
			!organizationId ||
			!verified.key.permissions?.[permissionName(organizationId)] ||
			!accountAccess(verified.key.referenceId, organizationId)?.canManage
		) {
			return { ok: false };
		}

		return {
			ok: true,
			keyId: verified.key.id,
			name: verified.key.name,
			scope,
			organizationId,
		};
	} catch {
		return { ok: false };
	}
}

/** Admin-only API surface for listing, issuing and revoking the organization's scoped MCP agent keys. */
export async function handleAgentKeysRequest(
	request: Request,
): Promise<Response> {
	const method = request.method.toUpperCase();
	if (method !== "GET" && method !== "POST" && method !== "DELETE") {
		return json({ error: "Method not allowed" }, 405);
	}
	// Machine credentials (API keys or bearer tokens) must never enter owner routes.
	if (
		request.headers.has("x-api-key") ||
		request.headers.has("authorization")
	) {
		return json({ error: "Owner session required" }, 401);
	}
	if (method === "POST" || method === "DELETE") {
		const site = request.headers.get("sec-fetch-site");
		if (site !== null && site !== "same-origin") {
			return json({ error: "Cross-origin request rejected" }, 403);
		}
	}
	const session = await authorize(request, "admin");
	if (session instanceof Response) return session;
	if (method === "POST" || method === "DELETE") {
		if (session.session.impersonatedBy) {
			return json(
				{ error: "Impersonated sessions cannot manage agent keys" },
				403,
			);
		}
		if (
			!isSessionFresh(
				session.session.createdAt,
				currentSessionPolicy().freshAge,
			)
		) {
			return json(
				{
					code: "SESSION_NOT_FRESH",
					error: "Sign in again to manage agent keys.",
				},
				403,
			);
		}
	}
	return runAsSignedInUser(session, () => respond(request, method, session));
}

async function respond(
	request: Request,
	method: string,
	session: AuthSession,
): Promise<Response> {
	try {
		if (method === "GET") {
			const keys = await listMcpKeys();
			return json({ keys });
		}

		if (method === "POST") {
			const parsed = createKeySchema.safeParse(
				await readJson(request, 16 * 1024),
			);
			if (!parsed.success) {
				return json({ error: "Invalid agent key settings" }, 400);
			}
			// Omit headers so Better Auth treats this as a trusted server-only call
			// and accepts server-enforced permissions and rate-limit bounds.
			const created = await auth.api.createApiKey({
				body: {
					name: parsed.data.name,
					userId: session.user.id,
					prefix: keyPrefix,
					expiresIn: parsed.data.expiresInDays * secondsPerDay,
					permissions: permissionsForScope(parsed.data.scope),
					metadata: { organizationId: currentOrganization() },
					rateLimitEnabled: true,
					rateLimitTimeWindow: keyRateLimitWindowMs,
					rateLimitMax: keyRateLimitMax,
				},
			});
			const summary = toAgentKeySummary({
				...created,
				permissions: permissionsForScope(parsed.data.scope),
			});
			if (!summary) {
				return json({ error: "Could not issue agent key" }, 500);
			}
			auditAction("ui", "agent_keys.create", "ok", created.id);
			return json({ key: summary, secret: created.key }, 201);
		}

		const parsed = revokeKeySchema.safeParse(
			await readJson(request, 16 * 1024),
		);
		if (!parsed.success) {
			return json({ error: "Invalid key identifier" }, 400);
		}
		if (!(await revokeMcpKey(parsed.data.id))) {
			return json({ error: "Agent key not found" }, 404);
		}
		auditAction("ui", "agent_keys.revoke", "ok", parsed.data.id);
		return json({ ok: true, id: parsed.data.id });
	} catch (error) {
		if (error instanceof Response) return error;
		if (error instanceof APIError) {
			if (error.statusCode === 404 || error.body?.code === "KEY_NOT_FOUND") {
				return json({ error: "Agent key not found" }, 404);
			}
			if (error.statusCode === 400) {
				return json({ error: "Invalid agent key request" }, 400);
			}
		}
		return json({ error: "Agent key management unavailable" }, 500);
	}
}

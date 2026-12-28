import type { Actor } from "@cleocode/akb-core";
import type { ActionActor } from "#/lib/actions/journal.server";
import type { VerifyAgentKeyResult } from "#/lib/agent-keys.server";
import { auditUserId, signedInUserId } from "#/lib/audit-context.server";
import { canManageHub } from "#/lib/organization.server";

// Every actor is built from a verified server session or key, never from tool input.
// Members and read-only keys carry the reader role, for which primary.schema.yaml denies writes.
function actor(id: string, kind: Actor["kind"], roles?: string[]): Actor {
	return { id, kind, audience: "internal", spaces: ["main"], roles };
}

function principalId(id?: string | null): string {
	if (!id?.trim()) throw new Error("Missing knowledge principal");
	return id;
}

/** Whoever manages the current organization reviews and approves; any other member only reads. */
export function sessionActor({
	user,
}: {
	user: { id: string; role?: string | null; banned?: boolean | null };
}): Actor {
	if (user.banned) throw new Error("Account disabled");
	return actor(`user:${principalId(user.id)}`, "human", [
		canManageHub(user) ? "owner" : "reader",
	]);
}

/** An MCP machine key: an agent that proposes with the propose scope, and only reads otherwise. */
export function agentKeyActor(
	key: Omit<Extract<VerifyAgentKeyResult, { ok: true }>, "organizationId">,
): Actor {
	if (!key.ok || (key.scope !== "read" && key.scope !== "propose"))
		throw new Error("Missing key scope");
	return actor(
		`agent-key:${principalId(key.keyId)}`,
		"agent",
		key.scope === "propose" ? [] : ["reader"],
	);
}

/** Hub AI proposes; a person approves. */
export function hubAiActor(userId?: string): Actor {
	return actor(
		userId === undefined ? "hub-ai" : `hub-ai:${principalId(userId)}`,
		"agent",
		[],
	);
}

export const agentNames = ["setup", "curator", "chat"] as const;
export type AgentName = (typeof agentNames)[number];

/**
 * Ancharr's own agent, the only caller that publishes without a review. It is its own
 * principal: never the owner who started it, a chat or a machine key. Only the agent write lane
 * may build it, after deciding on the server what the run is allowed to record.
 */
export function publishingAgent(name: AgentName, spaces = ["main"]): Actor {
	return {
		...actor(`ancharr-agent:${name}`, "agent", ["publisher"]),
		spaces,
	};
}

/** Use only the authenticated key or the server's signed-in identity for a shared read. */
export function knowledgeReader(source: ActionActor, issuer?: string): Actor {
	if (source === "mcp")
		return actor(`agent-key:${principalId(issuer)}`, "agent", ["reader"]);
	const userId = principalId(
		source === "ui" ? signedInUserId() : auditUserId(),
	);
	if (source === "hub-ai") return { ...hubAiActor(userId), roles: ["reader"] };
	if (source === "ui") return actor(`user:${userId}`, "human", ["reader"]);
	throw new Error("Unknown knowledge principal");
}

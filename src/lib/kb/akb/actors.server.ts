import type { Actor } from "akb-core";
import type { VerifyAgentKeyResult } from "#/lib/agent-keys.server";
import { isAdmin } from "#/lib/auth.server";

// Every actor is built from a verified server session or key, never from tool input.
// Members and read-only keys carry the reader role, for which ancharr.schema.yaml denies writes.
function actor(id: string, kind: Actor["kind"], roles?: string[]): Actor {
	return { id, kind, audience: "internal", spaces: ["main"], roles };
}

/** The owner reviews and approves; any other member only reads. */
export function sessionActor({
	user,
}: {
	user: { id: string; role?: string | null; banned?: boolean | null };
}): Actor {
	if (user.banned) throw new Error("Account disabled");
	return actor(`user:${user.id}`, "human", [
		isAdmin(user) ? "owner" : "reader",
	]);
}

/** An MCP machine key: an agent that proposes with the propose scope, and only reads otherwise. */
export function agentKeyActor(
	key: Extract<VerifyAgentKeyResult, { ok: true }>,
): Actor {
	return actor(
		`agent-key:${key.keyId}`,
		"agent",
		key.scope === "propose" ? [] : ["reader"],
	);
}

/** Hub AI proposes; a person approves. */
export function hubAiActor(): Actor {
	return actor("hub-ai", "agent", []);
}

/** Ancharr itself, mirroring the owner-imported archive into akb. */
export function kbSyncActor(): Actor {
	return actor("ancharr-kb-sync", "system");
}

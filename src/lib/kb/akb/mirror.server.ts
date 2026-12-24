import { createHash } from "node:crypto";
import { AkbError } from "akb-core";
import { db } from "#/db";
import { auditLog } from "#/db/schema";
import type { KnowledgeArchive } from "../archive";
import { knowledgeRevision } from "../engine.server";
import { MAPPING_VERSION } from "./mapping";
import { akbStoreState, migrateArchive, openedStore } from "./migrate.server";

// This slice akb is STRICTLY a mirror of the archive. Nothing may write, submit or approve in
// akb except this module, and no akb write path is exposed to agents, MCP or the UI, until the
// slice 2 switch-over makes akb the source of truth.

export type MirrorStatus = "ok" | "failed";

/** History only: whether akb is current is decided by the revision stored in akb.db. */
function audit(outcome: "ok" | "failed", detail: string) {
	try {
		db.insert(auditLog)
			.values({
				actor: "kb-sync",
				action: "kb.akb_mirror",
				target: "akb",
				outcome,
				detail,
			})
			.run();
	} catch {
		console.error("akb mirror audit failed");
	}
}

/** What akb.db must hold: this archive, mapped by this mapping onto this schema. */
export function mirrorRevision(
	archive: KnowledgeArchive,
	schemaDigest: string,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				knowledgeRevision(archive),
				schemaDigest,
				MAPPING_VERSION,
			]),
		)
		.digest("hex");
}

/**
 * Copies the committed archive into akb when akb's stored revision differs from the archive's,
 * so a restore of either file heals on the next boot or write. A failure never fails the write:
 * it is logged and audited, and the stale revision makes the next mirror retry.
 */
export async function mirrorArchive(
	read: () => KnowledgeArchive,
): Promise<MirrorStatus> {
	try {
		const archive = read();
		const store = await akbStoreState();
		const revision = mirrorRevision(archive, store.kb.schema.digest);
		if ((await store.revision()) === revision) return "ok";
		const { skipped } = await migrateArchive(archive, { kb: store.kb });
		await store.setRevision(revision, skipped);
		if (skipped.length) {
			console.error("akb mirror skipped entries:", skipped.length);
			audit("ok", JSON.stringify({ skipped }));
		}
		return "ok";
	} catch (error) {
		// Only the code: messages can quote entry content.
		const code = error instanceof AkbError ? error.code : "error";
		console.error("akb mirror failed:", code);
		audit("failed", code);
		return "failed";
	}
}

/**
 * For the owner: whether akb holds the current archive, and what the last mirror left out. It
 * reads only a store the background mirror already opened, so a request never waits on akb.db.
 */
export async function mirrorStatus(archive: KnowledgeArchive) {
	const store = openedStore();
	if (!store) return { open: false as const };
	const skipped = await store.skipped();
	return {
		open: true as const,
		current:
			(await store.revision()) ===
			mirrorRevision(archive, store.kb.schema.digest),
		skippedCount: skipped.length,
		skipped: skipped.slice(0, 5),
	};
}

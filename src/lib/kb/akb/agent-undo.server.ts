import { ActionFailure, auditAction } from "#/lib/actions/journal.server";
import {
	type ActingOwner,
	type OwnerProof,
	takeProof,
} from "#/lib/owner-proof.server";
import {
	type ArchiveOp,
	replaceData,
	requireChange,
	retirement,
	sha,
	submitOnce,
} from "./changes.server";
import { readPrimary, readStore } from "./generation.server";
import { entryKey, INDEX, primaryBundle } from "./primary-mapping.server";
import { owner } from "./review.server";
import { type PrimaryRuntime, withPrimary } from "./runtime.server";

type Data = Record<string, unknown>;

export interface UndoTarget {
	runId: string;
	/** Only what this one step wrote. Leave out for the whole run. */
	step?: string;
	/** Revert everything or nothing, for a change that is only right as a whole, such as a merge. */
	whole?: boolean;
	/** Later runs on the same records to take back before it, newest first. */
	first?: readonly string[];
}

export interface UndoEntry {
	/** The same references writeAgentKnowledge returned. */
	ref: string;
	action: "remove" | "restore";
	/**
	 * ready: undo will revert it. undone: it was already reverted or removed. changed: someone wrote
	 * it since. needed: another record still refers to it, or it refers to one that is gone.
	 */
	status: "ready" | "undone" | "changed" | "needed";
	/** Set on "changed" when the record is gone because of a later removal. */
	removedLater?: true;
}

interface Planned extends UndoEntry {
	key: string;
	kind: string;
	op: ArchiveOp;
	/** The record's data once undone; null when it is gone. */
	after: Data | null;
}

/** What a revision says, whatever order its fields were stored in. */
const content = ({
	title,
	data,
}: Awaited<ReturnType<typeof readStore>>[number]) =>
	JSON.stringify([
		title,
		Object.entries(JSON.parse(data) as Data).sort(([a], [b]) =>
			a < b ? -1 : 1,
		),
	]);

/** The reference of a stored record, from its own fields. */
export function refOf(kind: string, data: Data) {
	if (kind === "network") return "network";
	if (kind === "link")
		return `link:${data.from}->${data.to}:${data.type ?? "network"}`;
	return kind === "article" ? `fact:${data.slug}` : `${kind}:${data.id}`;
}

function needs(kind: string, data: Data) {
	const host = (id: unknown) => entryKey("host", [String(id)]);
	if (kind === "link") return [host(data.from), host(data.to)];
	return [
		...(data.host ? [host(data.host)] : []),
		...(kind === "article" && data.service
			? [entryKey("service", [String(data.service)])]
			: []),
	];
}

/**
 * Compare every record a run wrote or removed with how it stands now, whoever published the run.
 * A record is reverted only while the run was the last to touch it and nothing that stays depends
 * on it. One it removed comes back as its next revision, with what the server noted of its origin.
 */
async function plan(
	{ kb, archive }: PrimaryRuntime,
	{ runId, step }: UndoTarget,
): Promise<Planned[]> {
	const key = step ? `${runId}:${step}` : null;
	const rows = await readStore(
		kb,
		`SELECT e.key, e.kind, r.rev, r.title, r.tags, r.data, c.published_seq AS seq,
			(c.run IS ? AND (? IS NULL OR c.idempotency_key=?)) AS mine,
			c.run=? AS undo,
			EXISTS(SELECT 1 FROM akb_publication p WHERE p.entry_id=e.id AND p.retired_seq=c.published_seq AND p.published_seq<c.published_seq) AS replaced
		FROM akb_entry e JOIN akb_revision r ON r.entry_id=e.id JOIN akb_changeset c ON c.id=r.changeset_id
		WHERE e.space='main' AND e.key<>? AND c.status='published' ORDER BY e.key, r.rev`,
		[runId, key, key, `undo:${runId}`, INDEX],
	);
	// A removal has no revision of its own. It only ends the last one.
	const removals = await readStore(
		kb,
		`SELECT e.key, p.retired_seq AS seq FROM akb_publication p
			JOIN akb_entry e ON e.id=p.entry_id JOIN akb_changeset c ON c.published_seq=p.retired_seq
		WHERE e.space='main' AND c.run=? AND (? IS NULL OR c.idempotency_key=?)
			AND NOT EXISTS(SELECT 1 FROM akb_revision r WHERE r.entry_id=e.id AND r.changeset_id=c.id)`,
		[runId, key, key],
	);
	const removedAt = new Map<string, number>(
		removals.map((row) => [row.key, row.seq]),
	);
	const byKey = new Map<string, typeof rows>();
	for (const row of rows)
		byKey.set(row.key, [...(byKey.get(row.key) ?? []), row]);
	const live = new Map(
		primaryBundle(archive).entries.map((entry) => [entry.key, entry]),
	);
	const planned: Planned[] = [];
	for (const [key, revisions] of byKey) {
		const removed = removedAt.get(key);
		const wrote = revisions.findIndex((row) => row.mine);
		if (wrote < 0 && removed === undefined) continue;
		const newest = revisions[revisions.length - 1];
		const data = JSON.parse(newest.data) as Data;
		// A revision that ended nothing brought the record into being, for the first time or again.
		const before =
			wrote < 0
				? revisions.filter((row) => row.seq < Number(removed)).at(-1)
				: revisions[wrote].replaced
					? revisions[wrote - 1]
					: undefined;
		const start = wrote < 0 ? Number(removed) : revisions[wrote].seq;
		const base = {
			key,
			kind: newest.kind as string,
			ref: refOf(newest.kind, data),
			action: before ? ("restore" as const) : ("remove" as const),
		};
		const left = revisions.filter((row) => row.mine).at(-1);
		// Changed and changed back, origin included, is as the run left it.
		const untouched =
			revisions.every((row) => row.seq < start || row.mine) ||
			(live.has(key) && !!left && content(newest) === content(left));
		// Gone as the run left it, or because somebody removed it since.
		const asLeft = untouched && (removed !== undefined) === !live.has(key);
		// A later removal leaves no revision, so a restored record must still be there to count.
		const undone = live.has(key) ? newest.undo : !before;
		const status = undone ? "undone" : asLeft ? "ready" : "changed";
		const after = before ? (JSON.parse(before.data) as Data) : null;
		planned.push({
			...base,
			status,
			...(status === "changed" &&
				!live.has(key) && { removedLater: true as const }),
			after,
			op:
				before && after
					? {
							op: "update",
							key,
							base: newest.rev,
							set: {
								title: before.title,
								tags: JSON.parse(before.tags),
								data: replaceData(data, after),
							},
						}
					: { op: "retire", key, base: newest.rev },
		});
	}
	// Refusing one record can strand another, so repeat until every reference resolves.
	for (;;) {
		const left = new Map(
			[...live].map(([key, { kind, data }]) => [key, { kind, data }]),
		);
		const ready = new Map(
			planned.filter((p) => p.status === "ready").map((p) => [p.key, p]),
		);
		for (const { key, kind, after } of ready.values())
			if (after) left.set(key, { kind, data: after });
			else left.delete(key);
		const broken = [...left].flatMap(([key, { kind, data }]) =>
			needs(kind, data)
				.filter((need) => !left.has(need))
				.map((need) => ready.get(need) ?? ready.get(key)),
		);
		if (!broken.length) return planned;
		for (const entry of broken) {
			requireChange(entry);
			entry.status = "needed";
		}
	}
}

const shown = ({ ref, action, status, removedLater }: Planned): UndoEntry => ({
	ref,
	action,
	status,
	...(removedLater && { removedLater }),
});

/** Why a change undone as a whole was not, for the owner. Null when all of it is undone. */
export function undoRefusal(entries: readonly UndoEntry[]): string | null {
	if (entries.length && entries.every(({ status }) => status === "undone"))
		return null;
	return entries.some(({ removedLater }) => removedLater)
		? "It was removed again later. Undo that removal instead."
		: "This has changed since, or something depends on it. Nothing was undone.";
}

/** What undoing a run would do now, for a preview or for the agent to describe. Writes nothing. */
export function previewAgentUndo(target: UndoTarget): Promise<UndoEntry[]> {
	return withPrimary(async (ctx) => (await plan(ctx, target)).map(shown));
}

/**
 * Revert a run's records as one new, attributed change; history keeps both. It needs the owner's
 * own request: undo removes records, which an agent may only suggest. Repeating it reverts nothing
 * twice, and records changed since the run are reported and left alone.
 */
export async function undoAgentKnowledge(
	target: UndoTarget,
	proof: OwnerProof | undefined,
	/** Asked right before the write; a throw means this undo may no longer go on. */
	stillAllowed?: () => void,
): Promise<UndoEntry[]> {
	const acting = takeProof(proof, "undo");
	const { first = [] } = target;
	if (
		![target.runId, target.step ?? "all", ...first].every((v) =>
			/^[\w.:-]{1,90}$/.test(v),
		)
	)
		throw new ActionFailure(400, "Invalid run");
	const kept = new Map<string, UndoEntry>();
	for (const runId of first)
		for (const entry of await revert({ runId }, acting, stillAllowed))
			if (entry.status !== "undone") kept.set(entry.ref, entry);
	const entries = await revert(target, acting, stillAllowed);
	for (const { ref } of entries) kept.delete(ref);
	return [...entries, ...kept.values()];
}

function revert(
	target: UndoTarget,
	acting: ActingOwner,
	stillAllowed?: () => void,
): Promise<UndoEntry[]> {
	return withPrimary(async (ctx) => {
		const principal = owner(acting);
		const planned = await plan(ctx, target);
		const ready = planned.filter((p) => p.status === "ready");
		if (
			!ready.length ||
			(target.whole &&
				planned.some(
					({ status }) => status === "changed" || status === "needed",
				))
		)
			return planned.map(shown);
		const removed = ready.flatMap(({ op }) =>
			op.op === "retire" ? [{ key: op.key, base: op.base }] : [],
		);
		const ops = [
			...ready.map((p) => p.op).filter((op) => op.op !== "retire"),
			...(removed.length ? await retirement(ctx.kb, principal, removed) : []),
		];
		stillAllowed?.();
		const result = await submitOnce(ctx.kb, principal, {
			ops,
			reason: `Undo Ancharr run ${target.runId}`,
			run: `undo:${target.runId}`,
			idempotency_key: `undo:${target.runId}:${sha(ops)}`,
		});
		requireChange(result.status === "published");
		const archive = await readPrimary(ctx.kb, principal);
		const after = await plan({ ...ctx, archive }, target);
		requireChange(after.every((p) => p.status !== "ready"));
		auditAction("ui", "kb.agent_undo", "ok", target.runId);
		return planned.map((p) =>
			shown(p.status === "ready" ? { ...p, status: "undone" } : p),
		);
	});
}

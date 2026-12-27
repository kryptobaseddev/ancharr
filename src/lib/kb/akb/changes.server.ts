import { createHash } from "node:crypto";
import {
	type Actor,
	type Akb,
	AkbError,
	type BundleEntry,
	type CoreKinds,
	type Op,
	type Submission,
	type SubmitResult,
} from "@cleocode/akb-core";
import { type KnowledgeArchive, parseKnowledgeArchive } from "../archive";
import { archiveDigest, readPrimary, readStore } from "./generation.server";
import {
	INDEX,
	indexPatch,
	PROVENANCE,
	primaryBundle,
} from "./primary-mapping.server";

export interface PrimaryChange {
	jobId: string;
	/** Digest of the archive this call was planned against, not of the archive first proposed on. */
	expected: string;
	archive: KnowledgeArchive;
}

/** How an agent came to know a record. The server assigns it, never a model or a tool argument. */
export interface Provenance {
	basis: "observed" | "inferred";
	run: string;
	observations?: string[];
}

type ArchiveKinds = CoreKinds & Record<string, BundleEntry["data"]>;
export type ArchiveOp = Op<ArchiveKinds>;

export function requireChange(condition: unknown): asserts condition {
	if (!condition) throw new Error("Invalid or stale AKB change");
}

export function sha(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** AKB replaces lone surrogates. Refuse them before committing a lossy change. */
export function wellFormedArchive(input: unknown) {
	const archive = parseKnowledgeArchive(input);
	JSON.stringify(archive, (key, value) => {
		requireChange(
			!/\p{Surrogate}/u.test(key) &&
				(typeof value !== "string" || !/\p{Surrogate}/u.test(value)),
		);
		return value;
	});
	return archive;
}

/**
 * The entries a change writes. Everything else is outside it, so its approval depends on these
 * entries alone. Omission must never silently delete a record or turn into a partial import.
 */
export function changedEntries(
	before: KnowledgeArchive,
	after: KnowledgeArchive,
) {
	const held = new Map(
		primaryBundle(before).entries.map((entry) => [entry.key, entry]),
	);
	const changed: { entry: BundleEntry; old?: BundleEntry }[] = [];
	for (const entry of primaryBundle(after).entries) {
		const old = held.get(entry.key);
		held.delete(entry.key);
		if (entry.key === INDEX && old) {
			const data = indexPatch(old.data, entry.data);
			if (Object.keys(data).length)
				changed.push({ entry: { ...entry, data }, old });
		} else if (!old || JSON.stringify(old) !== JSON.stringify(entry))
			changed.push({ entry, old });
	}
	requireChange(held.size === 0);
	return changed;
}

/** AKB merges top-level fields. Omitted optional fields must be explicitly unset. */
export function replaceData(
	held: BundleEntry["data"],
	next: BundleEntry["data"],
) {
	const data = { ...next };
	for (const field of Object.keys(held))
		if (!Object.hasOwn(next, field)) data[field] = null;
	return data;
}

/** Bind each change to the revision of its own entry. */
export async function operations(
	kb: Akb,
	actor: Actor,
	current: KnowledgeArchive,
	archive: KnowledgeArchive,
	/** Nothing for a record that stays a person's. */
	provenance?: (key: string) => Provenance | undefined,
) {
	const ops: ArchiveOp[] = [];
	for (const { entry, old } of changedEntries(current, archive)) {
		const { key, kind, title, tags = [] } = entry;
		// Whatever a person writes or approves stops carrying an agent's provenance.
		const origin = provenance?.(key);
		const data = origin ? { ...entry.data, [PROVENANCE]: origin } : entry.data;
		if (old) {
			const live = await kb.get(actor, key, { spaces: ["main"], raw: true });
			requireChange(live?.kind === kind);
			ops.push({
				op: "update",
				key,
				base: live.rev,
				set:
					key === INDEX
						? { data }
						: { title, tags, data: replaceData(live.data, data) },
			});
			continue;
		}
		// A removed entry keeps its key and history, and comes back as its next revision.
		const [last] = await kb.history(actor, key);
		requireChange(!last || last.kind === kind);
		ops.push(
			last
				? {
						op: "update",
						key,
						base: last.rev,
						set: { title, tags, data: replaceData(last.data, data) },
					}
				: { op: "create", key, kind, title, tags, data },
		);
	}
	requireChange(ops.length);
	return ops;
}

const lists: Record<string, string> = {
	host: "hosts",
	service: "services",
	link: "links",
	article: "facts",
};

/**
 * Retire records, each bound to its revision. The index lists every imported record and may never
 * name a missing one, so it stops naming these in the same change.
 */
export async function retirement(
	kb: Akb,
	actor: Actor,
	records: readonly { key: string; base: number }[],
): Promise<ArchiveOp[]> {
	const ops: ArchiveOp[] = records.map(({ key, base }) => ({
		op: "retire",
		key,
		base,
	}));
	const index = await kb.get(actor, INDEX, { spaces: ["main"], raw: true });
	requireChange(index);
	const gone = new Set(records.map(({ key }) => key));
	const data: Record<string, unknown> = {};
	for (const kind of new Set([...gone].map((key) => key.split(".")[0]))) {
		requireChange(lists[kind]);
		const listed = (index.data as Record<string, unknown>)[lists[kind]];
		if (Array.isArray(listed) && listed.some((key) => gone.has(key)))
			data[lists[kind]] = listed.filter((key) => !gone.has(key));
	}
	if (Object.keys(data).length)
		ops.push({ op: "update", key: INDEX, base: index.rev, set: { data } });
	return ops;
}

/** AKB asks an agent to name entries that merely read alike. That note is not part of the change. */
function plain(ops: readonly ArchiveOp[]) {
	return JSON.stringify(ops.map((op) => ({ ...op, distinct_from: undefined })));
}

export interface StoredChange {
	id: string;
	status: SubmitResult["status"] | "rejected" | "stale" | "withdrawn";
	ops: ArchiveOp[];
	reason: string;
	evidence: NonNullable<Submission["evidence"]>;
	seq: number | null;
	reviews_needed: number;
	review_by: string[];
}

/** The change an author already filed under this idempotency key, whatever became of it. */
export async function findChange(
	kb: Akb,
	authorId: string,
	key: string,
): Promise<StoredChange | undefined> {
	const [row] = await readStore(
		kb,
		"SELECT id,status,ops,reason,evidence,published_seq AS seq,reviews_needed,review_by FROM akb_changeset WHERE author_id=? AND idempotency_key=?",
		[authorId, key],
	);
	return row
		? ({
				...row,
				ops: JSON.parse(row.ops),
				evidence: JSON.parse(row.evidence),
				review_by: JSON.parse(row.review_by),
			} as StoredChange)
		: undefined;
}

type Filed = Submission<ArchiveKinds> & { idempotency_key: string };

/** Submit once per idempotency key. A repeat returns the first result; a different change refuses. */
export async function submitOnce(
	kb: Akb,
	actor: Actor,
	submission: Filed,
): Promise<SubmitResult> {
	const earlier = await findChange(kb, actor.id, submission.idempotency_key);
	if (earlier) {
		const { id, status, seq, reviews_needed, review_by } = earlier;
		requireChange(
			(status === "pending" || status === "published") &&
				earlier.reason === submission.reason &&
				plain(earlier.ops) === plain(submission.ops),
		);
		return { id, status, seq, reviews_needed, review_by, citations: [] };
	}
	// The generation's runtime schema validates these additional archive kinds.
	const writer = kb as Akb<ArchiveKinds>;
	const ops = submission.ops.map((op) => ({ ...op }));
	for (let attempt = 0; ; attempt++) {
		try {
			return await writer.submit(actor, { ...submission, ops });
		} catch (error) {
			// Ancharr identifies records by ID, so two disks or switches may share a name.
			const existing =
				error instanceof AkbError && error.code === "COMPETING" && attempt < 5
					? (
							error.detail as {
								existing?: { wrote: string; existing: string }[];
							}
						)?.existing
					: undefined;
			if (!existing?.length) throw new Error("AKB submission failed");
			for (const op of ops)
				if (op.op === "create" || op.op === "update")
					op.distinct_from = [
						...new Set([
							...(op.distinct_from ?? []),
							...existing
								.filter(({ wrote }) => wrote === op.key)
								.map((hit) => hit.existing.replace(/@\d+$/, "")),
						]),
					];
		}
	}
}

function proposal(actor: Actor, change: PrimaryChange) {
	requireChange(
		typeof change.jobId === "string" &&
			typeof change.expected === "string" &&
			actor.spaces?.includes("main") &&
			!actor.roles?.includes("reader") &&
			((actor.kind === "agent" && !actor.roles?.length) ||
				(actor.kind === "human" && actor.roles?.includes("owner"))) &&
			/^[\w.-]{1,128}$/.test(change.jobId) &&
			/^[a-f0-9]{64}$/.test(change.expected),
	);
	return {
		archive: wellFormedArchive(change.archive),
		reason: `Ancharr knowledge job ${change.jobId}`,
	};
}

function evidenceOf(ops: readonly ArchiveOp[]) {
	const digest = createHash("sha256").update(plain(ops)).digest("hex");
	return [{ type: "system" as const, ref: `ancharr:entries:${digest}` }];
}

async function planned(
	kb: Akb,
	actor: Actor,
	expected: string,
	archive: KnowledgeArchive,
) {
	const current = await readPrimary(kb, actor);
	requireChange(archiveDigest(current) === expected);
	return operations(kb, actor, current, archive);
}

/** The caller holds the generation writer lock through submission and read-back. */
export async function submitPrimary(
	kb: Akb,
	actor: Actor,
	change: PrimaryChange,
): Promise<SubmitResult> {
	const { archive, reason } = proposal(actor, change);
	const ops = await planned(kb, actor, change.expected, archive);
	const result = await submitOnce(kb, actor, {
		ops,
		reason,
		evidence: evidenceOf(ops),
		run: change.jobId,
		idempotency_key: change.jobId,
	});
	if (actor.kind === "agent") {
		requireChange(
			result.status === "pending" &&
				result.reviews_needed === 1 &&
				result.review_by.length === 1 &&
				result.review_by[0] === "owner",
		);
	} else {
		requireChange(
			result.status === "published" &&
				archiveDigest(await readPrimary(kb, actor)) === archiveDigest(archive),
		);
	}
	return result;
}

/**
 * The owner's word on these records as the archive has them. Unlike a change it also covers what
 * already reads that way: the record stops being an agent's. Its run can be undone like any other.
 */
export async function confirmPrimary(
	kb: Akb,
	owner: Actor,
	{
		run,
		archive,
		keys,
	}: { run: string; archive: KnowledgeArchive; keys: ReadonlySet<string> },
): Promise<void> {
	requireChange(owner.kind === "human" && owner.roles?.includes("owner"));
	const ops: ArchiveOp[] = [];
	for (const entry of primaryBundle(wellFormedArchive(archive)).entries) {
		const { key, title, tags = [], data } = entry;
		if (!keys.has(key)) continue;
		const live = await kb.get(owner, key, { spaces: ["main"], raw: true });
		requireChange(live);
		const held = live.data as BundleEntry["data"];
		if (held[PROVENANCE] || held.name !== data.name)
			ops.push({
				op: "update",
				key,
				base: live.rev,
				set: { title, tags, data: replaceData(held, data) },
			});
	}
	if (!ops.length) return;
	const { status } = await submitOnce(kb, owner, {
		ops,
		reason: `Ancharr names ${run}`,
		evidence: evidenceOf(ops),
		run,
		idempotency_key: run,
	});
	requireChange(
		status === "published" &&
			archiveDigest(await readPrimary(kb, owner)) === archiveDigest(archive),
	);
}

/** The owner reviews the exact job and its persisted operations under the same writer lock. */
export async function reviewPrimary(
	kb: Akb,
	owner: Actor,
	change: PrimaryChange & {
		changeId: string;
		authorId: string;
		decision: "approve" | "reject";
	},
): Promise<Awaited<ReturnType<Akb["review"]>>> {
	requireChange(
		owner.kind === "human" &&
			(change.decision === "approve" || change.decision === "reject"),
	);
	const { archive, reason } = proposal(owner, change);
	const pending = (await kb.pending(owner)).find(
		(item) => item.id === change.changeId,
	);
	const sealed = pending?.ops as ArchiveOp[] | undefined;
	requireChange(
		pending &&
			sealed &&
			pending.author === change.authorId &&
			pending.author !== owner.id &&
			pending.reason === reason &&
			JSON.stringify(pending.evidence) === JSON.stringify(evidenceOf(sealed)),
	);
	// Stale proposals can still be dismissed. Only approval can write a new revision, and only
	// while every entry it names is still at the revision the proposal was made on.
	if (change.decision === "approve")
		requireChange(
			plain(sealed) ===
				plain(await planned(kb, owner, change.expected, archive)),
		);
	const result = await kb.review(owner, pending.id, change.decision);
	if (change.decision === "approve")
		requireChange(
			result.status === "published" &&
				archiveDigest(await readPrimary(kb, owner)) === archiveDigest(archive),
		);
	else requireChange(result.status === "rejected");
	return result;
}

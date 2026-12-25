import { ActionFailure } from "#/lib/actions/journal.server";
import { recordRows } from "#/lib/kb/akb/agent-lane.server";
import {
	type ArchiveOp,
	operations,
	requireChange,
	retirement,
	sha,
	submitOnce,
} from "#/lib/kb/akb/changes.server";
import { INDEX, primaryBundle } from "#/lib/kb/akb/primary-mapping.server";
import { mergeArchive } from "#/lib/kb/akb/projection.server";
import { owner } from "#/lib/kb/akb/review.server";
import { withPrimary } from "#/lib/kb/akb/runtime.server";
import type { KnowledgeArchive } from "#/lib/kb/archive";
import type { ActingOwner } from "#/lib/owner-proof.server";
import { buildChange, type ChangeSpec, describeChange } from "./change.server";
import type { StoredQuestion } from "./store.server";

function without(
	archive: KnowledgeArchive,
	refs: ReadonlySet<string>,
): KnowledgeArchive {
	const { hosts, services, links, ...network } = archive.inventory;
	const keep = <T>(rows: T[] | undefined, ref: (row: T) => string) =>
		rows?.filter((row) => !refs.has(ref(row)));
	return {
		version: 1,
		inventory: {
			...network,
			hosts: keep(hosts, ({ id }) => `host:${id}`),
			services: keep(services, ({ id }) => `service:${id}`),
			links: keep(
				links,
				({ from, to, type = "network" }) => `link:${from}->${to}:${type}`,
			),
		},
		facts: archive.facts.filter(({ slug }) => !refs.has(`fact:${slug}`)),
	};
}

/**
 * Merge a duplicate as this person: what refers to it moves over and it is retired, in one change
 * under a run of its own, so the shared undo can take back all of it. False when the records are no
 * longer the ones the owner saw.
 */
export function applyMerge(
	question: StoredQuestion,
	acting: ActingOwner,
	run: string,
): Promise<boolean> {
	return withPrimary(async (ctx) => {
		const { archive, kb } = ctx;
		const change = buildChange(question.spec as ChangeSpec, archive);
		if (!change || describeChange(change, archive)?.hash !== question.hash)
			return false;
		const principal = owner(acting);
		const superset = mergeArchive(archive, change.patch);
		const retire = new Set(change.retire);
		// Refuses it when a record that stays would refer to one that goes.
		primaryBundle(without(superset, retire));
		const written =
			sha(superset) === sha(archive)
				? []
				: await operations(kb, principal, archive, superset);
		const gone = recordRows(archive).filter(({ ref }) => retire.has(ref));
		requireChange(gone.length === retire.size);
		const retired = await retirement(
			kb,
			principal,
			gone.map(({ key }) => {
				const base = ctx.revisions.get(key);
				requireChange(base);
				return { key, base };
			}),
		);
		const isIndex = (op: ArchiveOp) => "key" in op && op.key === INDEX;
		const [first] = written.filter(isIndex);
		const [second] = retired.filter(isIndex);
		// Both parts may correct the list of records. One change may touch it only once.
		const index =
			first?.op === "update" && second?.op === "update"
				? [
						{
							...first,
							set: { data: { ...first.set.data, ...second.set.data } },
						} as ArchiveOp,
					]
				: [first, second].filter((op) => op !== undefined);
		const ops = [...written, ...retired].filter((op) => !isIndex(op));
		const { status } = await submitOnce(kb, principal, {
			ops: [...ops, ...index],
			reason: "The owner merged duplicate records",
			run,
			idempotency_key: `${run}:${sha([ops, index])}`,
		});
		if (status !== "published")
			throw new ActionFailure(409, "The change could not be saved");
		await ctx.refresh();
		return true;
	});
}

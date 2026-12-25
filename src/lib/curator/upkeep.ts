import type { KnowledgeArchive } from "#/lib/kb/archive";

/** Upkeep of the knowledge itself. Pure: it reads records and suggests. */

export const overviewSlug = "network-overview";
const maxLines = 200;

/** One page that lists what is recorded. The same records always give the same page. */
export function overviewFact({ inventory }: KnowledgeArchive) {
	const hosts = inventory.hosts ?? [];
	const services = inventory.services ?? [];
	if (!hosts.length) return null;
	const line = ({ name, port, domain }: (typeof services)[number]) =>
		`${name} (port ${port}${domain ? `, ${domain}` : ""})`;
	const lines = hosts
		.map((host) => {
			const own = services
				.filter((s) => s.host === host.id)
				.map(line)
				.sort();
			return `- ${host.name}, ${host.role}, ${host.ip}${host.status && !["online", "unverified"].includes(host.status) ? `, ${host.status}` : ""}${own.length ? `: ${own.join("; ")}` : ""}`;
		})
		.sort();
	const loose = services
		.filter((s) => !s.host)
		.map((s) => `- ${line(s)} at ${s.ip}`)
		.sort();
	const all = [...lines, ...loose];
	return {
		slug: overviewSlug,
		category: "topology" as const,
		title: "Network overview",
		summary: `${hosts.length} devices and ${services.length} services are recorded.`,
		content: [
			"Ancharr writes this page from its own records and updates it when they change.",
			...all.slice(0, maxLines),
			...(all.length > maxLines
				? [`${all.length - maxLines} more are not listed.`]
				: []),
		].join("\n"),
		tags: ["curator"],
	};
}

export interface Duplicate {
	keep: string;
	drop: string;
	title: string;
	why: string;
}

const same = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Records that describe the same thing twice. The one a person confirmed is kept. Two records that
 * a person confirmed are both theirs, so nothing is suggested.
 */
export function findDuplicates(
	{ inventory, facts }: KnowledgeArchive,
	/** References of records only Ancharr wrote. */
	owned: ReadonlySet<string>,
	/** What to call records no person confirmed. */
	plain: ReadonlyMap<string, string> = new Map(),
): Duplicate[] {
	const out: Duplicate[] = [];
	function pairs<T>(
		rows: readonly T[],
		ref: (row: T) => string,
		key: (row: T) => string,
		recorded: (row: T) => string,
		why: (row: T) => string,
	) {
		const name = (row: T) => plain.get(ref(row)) ?? recorded(row);
		const groups = new Map<string, T[]>();
		for (const row of rows)
			groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
		for (const group of groups.values()) {
			if (group.length < 2) continue;
			const keep = group.find((row) => !owned.has(ref(row))) ?? group[0];
			for (const drop of group)
				if (drop !== keep && owned.has(ref(drop)))
					out.push({
						keep: ref(keep),
						drop: ref(drop),
						title:
							name(keep) === name(drop)
								? `Merge two records of ${name(keep)}?`
								: `Merge ${name(drop)} into ${name(keep)}?`,
						why: why(drop),
					});
		}
	}
	pairs(
		inventory.hosts ?? [],
		({ id }) => `host:${id}`,
		({ ip }) => ip,
		({ name }) => name,
		({ ip }) =>
			`Both are recorded at ${ip}. What refers to the second one moves to the first.`,
	);
	pairs(
		// Two names on one address are often two sites behind one proxy.
		(inventory.services ?? []).filter(({ domain }) => !domain),
		({ id }) => `service:${id}`,
		({ ip, port }) => `${ip}:${port}`,
		({ name }) => name,
		({ ip, port }) => `Both are recorded at ${ip}:${port}.`,
	);
	pairs(
		facts.filter(({ category }) => category !== "decision"),
		({ slug }) => `fact:${slug}`,
		(fact) =>
			JSON.stringify([
				fact.category,
				fact.hostId,
				fact.serviceId,
				same(fact.content),
			]),
		({ title }) => title,
		() => "Both notes say the same.",
	);
	return out;
}

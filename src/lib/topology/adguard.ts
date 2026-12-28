export interface AdGuardRewrite {
	name: string;
	type?: string;
	disabled?: boolean;
	exception?: boolean;
	address?: string;
	target?: string;
}

export type AdGuardMatch<T extends AdGuardRewrite> =
	| { kind: "none"; rows: T[] }
	| { kind: "upstream"; rows: T[] }
	| { kind: "empty"; rows: T[] }
	| { kind: "answer"; rows: T[]; addresses: string[] }
	| { kind: "cname"; rows: T[]; target: string };

const canonical = (name: string) =>
	name.trim().replace(/\.$/, "").toLowerCase();

const covers = (pattern: string, name: string) =>
	pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) : pattern === name;

/** Select AdGuard Home's answer to one A question without consulting another provider. */
export function matchAdGuardA<T extends AdGuardRewrite>(
	name: string,
	rewrites: readonly T[],
): AdGuardMatch<T> {
	const current = canonical(name);
	const candidates = rewrites.flatMap((row, order) => {
		const pattern = canonical(row.name);
		const type = row.type?.toUpperCase() ?? "";
		if (
			row.disabled ||
			!["A", "AAAA", "CNAME"].includes(type) ||
			!covers(pattern, current)
		)
			return [];
		return [{ row, type, pattern, order }];
	});
	const select = (rows: typeof candidates) => {
		const exact = rows.filter(({ pattern }) => !pattern.startsWith("*."));
		if (exact.length) return exact;
		return [...rows]
			.sort((a, b) => b.pattern.length - a.pattern.length || a.order - b.order)
			.slice(0, 1);
	};
	const aliases = select(candidates.filter(({ type }) => type === "CNAME"));
	const answers = candidates.filter(
		({ row, type }) => type !== "CNAME" && (type !== "AAAA" || row.exception),
	);
	const selected = aliases.length
		? aliases
		: select(
				answers.length
					? answers
					: candidates.filter(({ type }) => type === "AAAA"),
			);
	const rows = selected.map(({ row }) => row);
	if (!selected.length) return { kind: "none", rows };

	if (
		selected.some(
			({ row, type, pattern }) =>
				type === "CNAME" &&
				(row.exception ||
					canonical(row.target ?? "") === current ||
					canonical(row.target ?? "") === pattern),
		)
	)
		return { kind: "upstream", rows };
	if (aliases.length) {
		const target = canonical(selected[0].row.target ?? "");
		return target ? { kind: "cname", rows, target } : { kind: "empty", rows };
	}
	if (selected.some(({ row, type }) => row.exception && type === "A"))
		return { kind: "upstream", rows };
	const addresses = [
		...new Set(
			selected.flatMap(({ row, type }) =>
				type === "A" && !row.exception && row.address ? [row.address] : [],
			),
		),
	];
	return addresses.length
		? { kind: "answer", rows, addresses }
		: { kind: "empty", rows };
}

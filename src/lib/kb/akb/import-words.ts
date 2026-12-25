import { assertSafeKnowledge } from "../knowledge-safety";

/** A record an import left out, or the details it was imported without. */
export interface Skipped {
	ref: string;
	/** What its owner called it, as it was stored. */
	name?: unknown;
	/** The record it belongs to, when only that one's absence kept it out. */
	because?: string;
	reason: string;
	/** The whole record, or only the fields it was imported without. */
	record: unknown;
	/** The rest of the record was imported. */
	partly?: true;
}

const kinds: Record<string, string> = {
	network: "Network",
	host: "Device",
	service: "Service",
	link: "Link",
	fact: "Note",
	volume: "Volume",
	drive: "Drive",
};

/** The fields as the screens call them. */
const fields: Record<string, string> = {
	ip: "address",
	aliasIps: "other addresses",
	mac: "MAC address",
	os: "system",
	url: "web address",
	ssh: "SSH command",
	probe: "check settings",
	port: "port",
	domain: "domain",
	slug: "short name",
	desc: "description",
	content: "text",
	hostId: "device",
	serviceId: "service",
	portForwards: "port forwards",
	statusNote: "status note",
	bay: "drive bay",
	hardware: "hardware",
	tags: "tags",
	name: "name",
	role: "role",
	category: "category",
	title: "title",
	summary: "summary",
	label: "label",
	type: "type",
	status: "status",
};

const listed = (parts: string[]) =>
	parts.length < 2
		? parts.join("")
		: `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** Words that often stand before a password. Never complete, so only administrators see names. */
const secretWord =
	/(?<![a-z])(?:pw|pwd|pass|passphrase|psk|pin|key|passwor[dt])["']?\s*(?:[:=]|\b(?:is|ist)\b)\s*\S/i;
/** Characters nobody sees, which could split such a word. */
const unseen = /[\p{C}\p{Default_Ignorable_Code_Point}]+/gu;
/** Controls and space, but not what joins one emoji to the next. */
const gaps =
	/(?:(?!(?<=\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]?)\u200D\p{Extended_Pictographic})[\p{C}\s])+/gu;

function secret(name: string, text: string) {
	return [name, text, name.replace(unseen, "")].some((form) => {
		const plain = form.normalize("NFKC");
		try {
			assertSafeKnowledge(plain);
		} catch {
			return true;
		}
		return secretWord.test(plain);
	});
}

/** The name between quotes, on one line and never longer than 128 characters. */
function quoted(name: unknown): string {
	if (typeof name !== "string" || !name.trim()) return "without a name";
	const text = name.replace(gaps, " ").trim();
	if (secret(name, text)) return "with a hidden name";
	return `“${text.length > 128 ? `${text.slice(0, 127).replace(/\p{Surrogate}$/u, "")}…` : text}”`;
}

const kindOf = (ref: string) => ref.split(":", 1)[0];
const called = ({ ref, name }: Pick<Skipped, "ref" | "name">) =>
	`${kinds[kindOf(ref)] ?? "Record"} ${quoted(name)}`;

function inWords({ reason, partly, because }: Skipped): string {
	if (because) return "what it belongs to was not imported";
	if (reason === "repeats another entry")
		return "another record has the same ID";
	const [, names] =
		/^(?:not valid: |imported without )(.*)$/.exec(reason) ?? [];
	if (names === undefined)
		return /^(?:has|holds) /.test(reason) ? `it ${reason}` : reason;
	const words = [
		...new Set(names.split(", ").map((name) => fields[name] ?? "a detail")),
	];
	if (partly) return `imported without its ${listed(words)}`;
	const plural =
		words.length > 1 || /(?:addresses|settings|tags|forwards)$/.test(words[0]);
	const its = words[0] === "a detail" ? "" : "its ";
	return `${its}${listed(words)} ${plural ? "are" : "is"} not valid`;
}

/** The device or service nothing in the old database held, if that alone kept this one out. */
const absent = ({ because, reason }: Skipped) =>
	because ?? /^its device \((host:.*)\) was not/s.exec(reason)?.[1];

/**
 * The same facts for the owner: each cause once, with what was left out only because of it, and
 * the cause that kept most out first. A last line counts the records the others do not cover.
 */
export function describeSkipped(
	skipped: readonly Skipped[],
	shown = 5,
): string[] {
	const byRef = new Map(
		skipped.map((entry) => [entry.ref, entry] as const).reverse(),
	);
	/** The record at the root of it, or the reference of one that never was there. */
	function cause(entry: Skipped): Skipped | string {
		let at = entry;
		for (let steps = 0; steps < 5; steps++) {
			const next = at.because && byRef.get(at.because);
			if (!next) return absent(at)?.slice(0, 140) ?? at;
			at = next;
		}
		return entry;
	}
	const groups = new Map<Skipped | string, Skipped[]>();
	for (const entry of skipped) {
		const root = cause(entry);
		const group = groups.get(root) ?? [];
		groups.set(root, group);
		group.push(entry);
	}
	const all = [...groups].sort(([, a], [, b]) => b.length - a.length);
	const lines = all.slice(0, shown).map(([root, group]) => {
		const others = group.filter((entry) => entry !== root);
		const start =
			typeof root === "string"
				? `The ${(kinds[kindOf(root)] ?? "record").toLowerCase()} ${quoted(root.slice(kindOf(root).length + 1))} was not in the old database.`
				: `${called(root)}: ${inWords(root)}.`;
		if (!others.length) return start;
		const names = others
			.slice(0, 3)
			.map((entry) => called(entry).replace(/^./, (c) => c.toLowerCase()));
		const rest = others.length - names.length;
		const too = typeof root === "string" ? "" : " too";
		return `${start} ${others.length} ${others.length === 1 ? "record that belongs to it was" : "records that belong to it were"} left out${too}: ${listed([...names, ...(rest ? [`${rest} more`] : [])])}.`;
	});
	const rest = all.slice(shown).reduce((n, [, group]) => n + group.length, 0);
	return rest ? [...lines, `and ${rest} more in the file`] : lines;
}

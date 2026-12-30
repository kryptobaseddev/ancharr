import type { UntrustedText } from "./types";

// C0/C1 controls (newlines included) and bidi overrides that could disguise text.
const unsafe =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
	/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g;

/** Network text as data: controls replaced by spaces, whitespace collapsed, cut to max characters. */
export function untrusted(raw: unknown, max: number): UntrustedText {
	const clean = String(raw ?? "")
		.replace(unsafe, " ")
		.replace(/\s+/g, " ")
		.trim();
	const chars = [...clean];
	return {
		untrusted: true,
		text: chars.slice(0, max).join(""),
		truncated: chars.length > max,
	};
}

// Marks that turn the reading direction of the text around them. Nobody sees them, so they are named.
const direction = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;
export const hiddenMark = "[hidden character]";

/** Text from a device, a routine or an agent for a person to read: one line, hidden marks shown, cut to max. */
export function shownText(raw: unknown, max: number): string {
	const { text, truncated } = untrusted(
		String(raw ?? "").replace(direction, hiddenMark),
		max,
	);
	return truncated ? `${text.trimEnd()}…` : text;
}

const entities: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

/** Named and numbered characters as themselves. Nothing a document defines itself is known here. */
export const decodeEntities = (text: string): string =>
	text.replace(
		/&(#\d{1,6}|#x[\da-f]{1,5}|[a-z]+);/gi,
		(whole, code: string) => {
			if (code[0] !== "#")
				return Object.hasOwn(entities, code.toLowerCase())
					? entities[code.toLowerCase()]
					: whole;
			const n =
				code[1] === "x" || code[1] === "X"
					? Number.parseInt(code.slice(2), 16)
					: Number(code.slice(1));
			return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
		},
	);

/** The page title, entity-decoded, or undefined. Only used for matching and as untrusted text. */
export function htmlTitle(body: string): string | undefined {
	const match = /<title[^>]*>([\s\S]{0,400}?)<\/title>/i.exec(body);
	if (!match) return undefined;
	return decodeEntities(match[1])
		.replace(unsafe, " ")
		.replace(/\s+/g, " ")
		.trim();
}

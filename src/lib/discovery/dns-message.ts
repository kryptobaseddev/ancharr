/**
 * Just enough DNS (RFC 1035) to ask one device about itself with mDNS (RFC 6762) and to read what it
 * answers. The answer comes from the network: anything malformed drops the whole message.
 */

export const dnsTypes = { ptr: 12, txt: 16, srv: 33 } as const;

export interface DnsQuestion {
	/** The labels, so that a dot inside a device's name stays part of it. */
	name: readonly string[];
	type: number;
}

export interface DnsRecord {
	name: string[];
	type: number;
	/** PTR and SRV: the name it leads to. */
	target?: string[];
	/** TXT: its strings. */
	text?: string[];
}

/** An mDNS message is at most this long (RFC 6762, section 17). */
export const maxDnsBytes = 9_000;
const maxRecords = 100;
const maxStrings = 50;
const header = 12;

export function dnsQuery(
	id: number,
	questions: readonly DnsQuestion[],
): Uint8Array {
	const encoder = new TextEncoder();
	const bytes = [
		id >> 8,
		id & 255,
		0,
		0,
		0,
		questions.length,
		0,
		0,
		0,
		0,
		0,
		0,
	];
	for (const { name, type } of questions) {
		for (const label of name) {
			const text = encoder.encode(label);
			if (text.length === 0 || text.length > 63)
				throw new Error("Not a DNS label");
			bytes.push(text.length, ...text);
		}
		bytes.push(0, type >> 8, type & 255, 0, 1);
	}
	return Uint8Array.from(bytes);
}

class Malformed extends Error {}

/** The records of the answer to the question with this ID, or null when it is no such answer. */
export function dnsAnswer(bytes: Uint8Array, id: number): DnsRecord[] | null {
	if (bytes.length < header || bytes.length > maxDnsBytes) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const flags = view.getUint16(2);
	// A successful standard response, and to this very question.
	if (view.getUint16(0) !== id || (flags & 0xf80f) !== 0x8000) return null;
	const questions = view.getUint16(4);
	const records = view.getUint16(6) + view.getUint16(8) + view.getUint16(10);
	if (questions > maxRecords || records > maxRecords) return null;
	const decoder = new TextDecoder();
	let at = header;

	const need = (end: number): void => {
		if (end > bytes.length) throw new Malformed();
	};
	/** A pointer may only lead further back than the part it stands in, so no name can loop. */
	function readName(from: number): { labels: string[]; end: number } {
		const labels: string[] = [];
		let end: number | undefined;
		let start = from;
		let pos = from;
		let length = 0;
		for (;;) {
			need(pos + 1);
			const size = bytes[pos];
			if (size >= 0xc0) {
				need(pos + 2);
				end ??= pos + 2;
				pos = view.getUint16(pos) & 0x3fff;
				if (pos >= start || pos < header) throw new Malformed();
				start = pos;
				continue;
			}
			if (size > 63) throw new Malformed();
			if (size === 0) return { labels, end: end ?? pos + 1 };
			length += size + 1;
			need(pos + 1 + size);
			if (length > 255) throw new Malformed();
			labels.push(decoder.decode(bytes.subarray(pos + 1, pos + 1 + size)));
			pos += 1 + size;
		}
	}
	function readStrings(from: number, end: number): string[] {
		const strings: string[] = [];
		for (let pos = from; pos < end && strings.length < maxStrings; ) {
			const next = pos + 1 + bytes[pos];
			if (next > end) throw new Malformed();
			strings.push(decoder.decode(bytes.subarray(pos + 1, next)));
			pos = next;
		}
		return strings;
	}

	try {
		for (let n = 0; n < questions; n++) {
			at = readName(at).end + 4;
			need(at);
		}
		const found: DnsRecord[] = [];
		for (let n = 0; n < records; n++) {
			const { labels: name, end: fixed } = readName(at);
			const data = fixed + 10;
			need(data);
			const type = view.getUint16(fixed);
			at = data + view.getUint16(fixed + 8);
			need(at);
			if (type === dnsTypes.ptr)
				found.push({ name, type, target: readName(data).labels });
			else if (type === dnsTypes.srv)
				found.push({ name, type, target: readName(data + 6).labels });
			else if (type === dnsTypes.txt)
				found.push({ name, type, text: readStrings(data, at) });
		}
		return found;
	} catch (error) {
		if (error instanceof Malformed) return null;
		throw error;
	}
}

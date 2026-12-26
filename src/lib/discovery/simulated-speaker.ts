/**
 * A simulated device that says what it is, for tests and for the measurement in containers: the
 * datagrams a real one would send for mDNS (RFC 6762) and UPnP, as plain bytes.
 */
import { dnsTypes } from "./dns-message";

export interface Speaker {
	/** Its host name, without .local. */
	host?: string;
	services?: { type: string; instance: string; txt?: Record<string, string> }[];
	/** The model of its device-info record, under the name of its first service. */
	model?: string;
	/** Leaves its descriptions out of the first answer, as some do. */
	brief?: boolean;
	upnp?: { location: string };
}

interface Question {
	name: string[];
	type: number;
}

function questionsOf(message: Uint8Array): Question[] {
	const view = new DataView(message.buffer, message.byteOffset, message.length);
	const questions: Question[] = [];
	let at = 12;
	for (let n = view.getUint16(4); n > 0; n--) {
		const name: string[] = [];
		for (let size = message[at++]; size; size = message[at++]) {
			name.push(new TextDecoder().decode(message.subarray(at, at + size)));
			at += size;
		}
		questions.push({ name, type: view.getUint16(at) });
		at += 4;
	}
	return questions;
}

export interface SpokenRecord extends Question {
	target?: string[];
	text?: string[];
}

/** An answer as devices send it: with its question's ID, and with names compressed. */
export function spoken(
	query: Uint8Array,
	records: readonly SpokenRecord[],
	flags = 0x8400,
): Uint8Array {
	const out: number[] = [
		query[0],
		query[1],
		flags >> 8,
		flags & 255,
		0,
		0,
		records.length >> 8,
		records.length & 255,
		0,
		0,
		0,
		0,
	];
	const seen = new Map<string, number>();
	const word = (value: number) => out.push(value >> 8, value & 255);
	const name = (labels: readonly string[]): void => {
		for (let n = 0; n < labels.length; n++) {
			const rest = labels.slice(n).join("\0");
			const known = seen.get(rest);
			if (known !== undefined) return void word(0xc000 | known);
			seen.set(rest, out.length);
			const label = new TextEncoder().encode(labels[n]);
			out.push(label.length, ...label);
		}
		out.push(0);
	};
	for (const record of records) {
		name(record.name);
		word(record.type);
		word(0x8001);
		out.push(0, 0, 0, 10);
		const length = out.length;
		word(0);
		if (record.type === dnsTypes.srv) out.push(0, 0, 0, 0, 0, 80);
		if (record.target) name(record.target);
		for (const text of record.text ?? []) {
			const bytes = new TextEncoder().encode(text);
			out.push(bytes.length, ...bytes);
		}
		const size = out.length - length - 2;
		out[length] = size >> 8;
		out[length + 1] = size & 255;
	}
	return Uint8Array.from(out);
}

/** What the device answers to a datagram on this port. */
export function speak(
	device: Speaker,
	port: number,
	message: Uint8Array,
): Uint8Array[] {
	if (port === 1900)
		return device.upnp &&
			new TextDecoder().decode(message).startsWith("M-SEARCH * HTTP/1.1\r\n")
			? [searchReply(device.upnp.location)]
			: [];
	const services = device.services ?? [];
	const local = (type: string) => [...type.split("."), "local"];
	const strings = (txt: Record<string, string>) =>
		Object.entries(txt).map(([key, value]) => `${key}=${value}`);
	const records: SpokenRecord[] = [];
	for (const { name, type } of questionsOf(message)) {
		const asked = name.join(".");
		if (asked === "_services._dns-sd._udp.local")
			for (const one of services)
				records.push({ name, type, target: local(one.type) });
		if (asked.endsWith(".in-addr.arpa") && device.host)
			records.push({ name, type, target: [device.host, "local"] });
		if (
			device.model &&
			asked === `${services[0]?.instance}._device-info._tcp.local`
		)
			records.push({ name, type, text: [`model=${device.model}`] });
		for (const { type: service, instance, txt = {} } of services) {
			const whole = [instance, ...local(service)];
			const described = {
				name: whole,
				type: dnsTypes.txt,
				text: strings(txt),
			};
			if (asked === whole.join(".") && type === dnsTypes.txt)
				records.push(described);
			if (asked !== local(service).join(".")) continue;
			records.push({ name, type, target: whole });
			if (!device.brief) records.push(described);
			if (device.host)
				records.push({
					name: whole,
					type: dnsTypes.srv,
					target: [device.host, "local"],
				});
		}
	}
	// A device stays silent about what it does not have.
	return records.length ? [spoken(message, records)] : [];
}

export const searchReply = (location: string, st = "upnp:rootdevice") =>
	new TextEncoder().encode(
		`HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nEXT:\r\nLOCATION: ${location}\r\nSERVER: Linux/5 UPnP/1.1 Example/1\r\nST: ${st}\r\nUSN: uuid:0::upnp:rootdevice\r\n\r\n`,
	);

export const description = (
	fields: Record<string, string>,
	before = '<?xml version="1.0"?>',
): string =>
	`${before}<root xmlns="urn:schemas-upnp-org:device-1-0"><device>${Object.entries(
		fields,
	)
		.map(([name, value]) => `<${name}>${value}</${name}>`)
		.join("")}</device></root>`;

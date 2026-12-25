import {
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
} from "node:crypto";

// A minimal X.509 writer for the rotating-certificate device: a fresh self-signed EC P-256
// certificate per TLS connection, so its names never repeat. Test-only; nothing here is
// used for real trust decisions.

function length(n: number): Buffer {
	if (n < 0x80) return Buffer.from([n]);
	const bytes: number[] = [];
	for (let rest = n; rest > 0; rest = Math.floor(rest / 256))
		bytes.unshift(rest % 256);
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, content: Buffer): Buffer {
	return Buffer.concat([Buffer.from([tag]), length(content.length), content]);
}

const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));

function oid(dotted: string): Buffer {
	const [a = 0, b = 0, ...rest] = dotted.split(".").map(Number);
	const bytes = [40 * a + b];
	for (const value of rest) {
		const chunk: number[] = [value % 128];
		for (let v = Math.floor(value / 128); v > 0; v = Math.floor(v / 128))
			chunk.unshift(0x80 | (v % 128));
		bytes.push(...chunk);
	}
	return tlv(0x06, Buffer.from(bytes));
}

function integer(value: Buffer): Buffer {
	return tlv(
		0x02,
		(value[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value,
	);
}

function utcTime(date: Date): Buffer {
	const iso = date.toISOString();
	const text = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
	return tlv(0x17, Buffer.from(text, "ascii"));
}

const ecdsaSha256 = seq(oid("1.2.840.10045.4.3.2"));

let key: { privateKey: KeyObject; spki: Buffer } | undefined;

/** One key for every forged certificate, as a device that only renames itself would have. */
function deviceKey(): { privateKey: KeyObject; spki: Buffer } {
	if (!key) {
		key = freshKey();
	}
	return key;
}

/** A positive, minimally encoded serial number (DER forbids a redundant leading zero). */
function serial(): Buffer {
	const bytes = randomBytes(8);
	bytes[0] = ((bytes[0] ?? 0) % 0x7f) + 1;
	return bytes;
}

/** A PEM certificate and key whose subject and only SAN are dnsName. */
export function forgeCertificate(dnsName: string): {
	cert: string;
	key: string;
} {
	return selfSigned(deviceKey(), [["CN", dnsName]], [dnsName], [], 1);
}

const attributes = {
	C: "2.5.4.6",
	ST: "2.5.4.8",
	L: "2.5.4.7",
	O: "2.5.4.10",
	OU: "2.5.4.11",
	CN: "2.5.4.3",
} as const;
export type SubjectPart = [keyof typeof attributes, string];

/** A distinguished name; the country is a PrintableString, the rest UTF-8. */
function distinguished(parts: readonly SubjectPart[]): Buffer {
	return seq(
		...parts.map(([kind, value]) =>
			tlv(
				0x31,
				seq(
					oid(attributes[kind]),
					tlv(kind === "C" ? 0x13 : 0x0c, Buffer.from(value, "utf8")),
				),
			),
		),
	);
}

/** A fresh EC P-256 key, made in this process and never written anywhere. */
export function freshKey(): { privateKey: KeyObject; spki: Buffer } {
	const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	return {
		privateKey: pair.privateKey,
		spki: pair.publicKey.export({ type: "spki", format: "der" }),
	};
}

/** A self-signed certificate (issuer = subject) with these names, valid for days days. */
export function selfSigned(
	{ privateKey, spki }: { privateKey: KeyObject; spki: Buffer },
	subject: readonly SubjectPart[],
	dnsNames: readonly string[],
	ipAddresses: readonly string[],
	days: number,
): { cert: string; key: string } {
	const now = Date.now();
	const general = [
		...dnsNames.map((dns) => tlv(0x82, Buffer.from(dns, "ascii"))),
		...ipAddresses.map((ip) =>
			tlv(0x87, Buffer.from(ip.split(".").map(Number))),
		),
	];
	const extensions = general.length
		? [tlv(0xa3, seq(seq(oid("2.5.29.17"), tlv(0x04, seq(...general)))))]
		: [];
	const dn = distinguished(subject);
	const tbs = seq(
		tlv(0xa0, integer(Buffer.from([2]))),
		integer(serial()),
		ecdsaSha256,
		dn,
		seq(
			utcTime(new Date(now - 86_400_000)),
			utcTime(new Date(now + days * 86_400_000)),
		),
		dn,
		spki,
		...extensions,
	);
	const signature = sign("sha256", tbs, privateKey);
	const der = seq(
		tbs,
		ecdsaSha256,
		tlv(0x03, Buffer.concat([Buffer.from([0]), signature])),
	);
	const body = der.toString("base64").replace(/.{1,64}/g, "$&\n");
	return {
		cert: `-----BEGIN CERTIFICATE-----\n${body}-----END CERTIFICATE-----\n`,
		key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	};
}

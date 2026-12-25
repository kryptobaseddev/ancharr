import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
} from "node:crypto";

/** Require a random 256-bit key separate from the database. */
export function hasMasterKey(): boolean {
	return /^[a-f\d]{64}$/i.test(process.env.ANCHARR_MASTER_KEY ?? "");
}

function masterKey(): Buffer {
	if (!hasMasterKey()) throw new Error("Invalid master key");
	return Buffer.from(process.env.ANCHARR_MASTER_KEY ?? "", "hex");
}

/** Compare a secret later without keeping it: a digest nobody can test guesses on without the key. */
export function secretDigest(value: string, purpose: string): string {
	return createHmac("sha256", masterKey())
		.update(JSON.stringify([purpose, value]))
		.digest("hex");
}

/** Bind credentials to their intended record so swapping ciphertext fails. */
export function sealSecret(value: string, purpose: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
	cipher.setAAD(Buffer.from(purpose));
	const bytes = Buffer.concat([
		iv,
		cipher.update(value, "utf8"),
		cipher.final(),
		cipher.getAuthTag(),
	]);
	return `v1.${bytes.toString("base64url")}`;
}

/** Only return plaintext after the entire payload has authenticated. */
export function openSecret(envelope: string, purpose: string): string {
	if (!envelope.startsWith("v1.")) throw new Error("Unknown credential format");
	const data = Buffer.from(envelope.slice(3), "base64url");
	if (data.length <= 28 || data.toString("base64url") !== envelope.slice(3))
		throw new Error("Invalid credential");
	const decipher = createDecipheriv(
		"aes-256-gcm",
		masterKey(),
		data.subarray(0, 12),
		{ authTagLength: 16 },
	);
	decipher.setAAD(Buffer.from(purpose));
	decipher.setAuthTag(data.subarray(-16));
	return Buffer.concat([
		decipher.update(data.subarray(12, -16)),
		decipher.final(),
	]).toString("utf8");
}

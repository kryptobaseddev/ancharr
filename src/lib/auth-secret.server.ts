import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dbPath } from "#/db";

function readOrCreateAuthSecret(): string {
	let secret = process.env.BETTER_AUTH_SECRET?.trim();
	if (!secret) {
		const file = path.join(path.dirname(dbPath), ".better-auth-secret");
		try {
			fs.writeFileSync(file, randomBytes(32).toString("base64url"), {
				flag: "wx",
				mode: 0o600,
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		secret = fs.readFileSync(file, "utf8").trim();
	}
	if (secret.length < 32) throw new Error("Better Auth secret is too short");
	return secret;
}

const resolvedSecret = readOrCreateAuthSecret();

/** Return the server's Better Auth secret for sealing/opening encrypted settings and OAuth secrets. */
export function serverAuthSecretForSealing(): string {
	return resolvedSecret;
}

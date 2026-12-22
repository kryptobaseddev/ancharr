import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dbPath } from "#/db";

const file = path.join(path.dirname(dbPath), "wizard.json");

const flags = (enabled: boolean) => `${JSON.stringify({ enabled })}\n`;

/** Compose supplies a default only when the persistent state file does not exist. */
export function initializeWizard(unclaimed: boolean) {
	try {
		fs.writeFileSync(
			file,
			flags(unclaimed && process.env.ANCHARR_FIRST_RUN !== "false"),
			{
				flag: "wx",
				mode: 0o600,
			},
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

export function wizardEnabled(): boolean {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"))?.enabled === true;
	} catch {
		return false;
	}
}

export function setWizardEnabled(enabled: boolean) {
	const tmp = `${file}.${randomUUID()}`;
	try {
		fs.writeFileSync(tmp, flags(enabled), { flag: "wx", mode: 0o600 });
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

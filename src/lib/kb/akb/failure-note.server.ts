import fs from "node:fs";
import path from "node:path";
import { GenerationProblem, isCorrupt } from "./activation.server";
import { importRefusal } from "./import-previous.server";

/**
 * Why this data folder's knowledge could not be imported or opened, for scripts/upgrade-local.sh.
 * One code, and on a second line at most the name of our own file in the knowledge folder. Never
 * a record, a path or an error message. An empty file means the disk had no room even for that.
 */
const noteFile = "ancharr-knowledge-failure";
const ownFile =
	/^(inventory\.json|inventory\.example\.json|facts\.json|\.mirror-journal-[0-9a-f-]{1,64}\.json)$/;

/** The script has one sentence for each of these. */
type Code =
	| "files"
	| "space"
	| "damaged"
	| "missing"
	| "mismatch"
	| "format"
	| "unknown";

/** Nothing for another process that holds the folder: that ends by itself. */
function codeOf(error: unknown): Code | undefined {
	if (error instanceof GenerationProblem)
		return (
			{
				missing: "missing",
				damaged: "damaged",
				mismatched: "mismatch",
				unconverted: "format",
			} as const
		)[error.condition];
	const reason = importRefusal(error)?.reason;
	if (reason === "busy") return undefined;
	if (reason === "empty") return "mismatch";
	if (reason && reason !== "failed") return reason;
	return isCorrupt(error) ? "damaged" : "unknown";
}

/** Only advice for the script, so a note that cannot be written or removed changes nothing. */
export function noteFailure(dbPath: string, error: unknown): void {
	const code = codeOf(error);
	if (!code) return;
	const file = importRefusal(error)?.file;
	try {
		clearFailure(dbPath);
		fs.writeFileSync(
			notePath(dbPath),
			file && ownFile.test(file) ? `${code}\n${file}\n` : `${code}\n`,
			{ flag: "wx", mode: 0o600 },
		);
	} catch {
		// The script then says only that the knowledge could not be imported or opened.
	}
}

export function clearFailure(dbPath: string): void {
	try {
		fs.rmSync(notePath(dbPath), { force: true });
	} catch {
		// The next good start tries again.
	}
}

function notePath(dbPath: string) {
	return path.join(path.dirname(fs.realpathSync(dbPath)), noteFile);
}

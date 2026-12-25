import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	accessFailed,
	DataFolderBusy,
	GenerationProblem,
} from "./activation.server";
import { clearFailure, noteFailure } from "./failure-note.server";
import { ImportFailure } from "./import-previous.server";

afterEach(() => vi.restoreAllMocks());

function folder() {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "ancharr-note-"));
	onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
	const dbPath = path.join(dir, "ancharr.db");
	fs.writeFileSync(dbPath, "");
	return { dir, dbPath, note: path.join(dir, "ancharr-knowledge-failure") };
}

const sqlite = (code: string) => Object.assign(new Error("secret"), { code });

it.each([
	[new ImportFailure("files", "facts.json"), "files\nfacts.json\n"],
	[
		new ImportFailure("files", ".mirror-journal-0a-1b.json"),
		"files\n.mirror-journal-0a-1b.json\n",
	],
	[new ImportFailure("files"), "files\n"],
	// A name that is not one of ours never gets into the note.
	[new ImportFailure("files", "../private\u001b[2J.json"), "files\n"],
	[new ImportFailure("files", "facts.json\nspace"), "files\n"],
	[new ImportFailure("space"), "space\n"],
	[sqlite("SQLITE_FULL"), "space\n"],
	[new ImportFailure("mismatch"), "mismatch\n"],
	[new ImportFailure("empty"), "mismatch\n"],
	[new ImportFailure("failed"), "unknown\n"],
	[
		new ImportFailure("failed", undefined, {
			cause: sqlite("SQLITE_CORRUPT_INDEX"),
		}),
		"damaged\n",
	],
	[new GenerationProblem("missing"), "missing\n"],
	[new GenerationProblem("damaged"), "damaged\n"],
	[new GenerationProblem("mismatched"), "mismatch\n"],
	[new GenerationProblem("unconverted"), "format\n"],
	[new Error("secret"), "unknown\n"],
])("notes %s as one code and nothing else", (error, text) => {
	const { dbPath, note } = folder();
	noteFailure(dbPath, new Error("an earlier failure"));
	noteFailure(dbPath, error);
	expect(fs.readFileSync(note, "utf8")).toBe(text);
	expect(fs.statSync(note).mode & 0o777).toBe(0o600);
	clearFailure(dbPath);
	expect(fs.existsSync(note)).toBe(false);
});

it.each([
	["EACCES", true],
	["EIO", true],
	["SQLITE_IOERR_READ", true],
	["SQLITE_CANTOPEN", true],
	["SQLITE_READONLY_DIRECTORY", true],
	["SQLITE_CORRUPT_INDEX", false],
	["SQLITE_NOTADB", false],
	["SQLITE_IOERR_CORRUPTFS", false],
	// Not there, which is an answer and no refusal.
	["ENOENT", false],
	// A table of ours that is not there.
	["SQLITE_ERROR", false],
	["STORE_FORMAT", false],
	[undefined, false],
])("knows whether %s says nothing about the file itself", (code, failed) => {
	const error = Object.assign(new Error("x"), code && { code });
	expect(accessFailed(new Error("outer", { cause: error }))).toBe(failed);
});

it("notes nothing while another process holds the folder", () => {
	const { dbPath, note } = folder();
	noteFailure(dbPath, new DataFolderBusy());
	expect(fs.existsSync(note)).toBe(false);
});

it("replaces a link instead of writing through it, and never fails itself", () => {
	const { dir, dbPath, note } = folder();
	const other = path.join(dir, "other");
	fs.writeFileSync(other, "mine");
	fs.symlinkSync(other, note);
	noteFailure(dbPath, new ImportFailure("space"));
	expect(fs.lstatSync(note).isSymbolicLink()).toBe(false);
	expect(fs.readFileSync(other, "utf8")).toBe("mine");
	vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
		throw new Error("read-only");
	});
	expect(() => clearFailure(dbPath)).not.toThrow();
	expect(() => noteFailure(path.join(dir, "none", "x.db"), 1)).not.toThrow();
});

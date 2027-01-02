import fs from "node:fs";
import path from "node:path";
import type { PinStore } from "@kryptobaseddev/relay-ui/server";
import Database from "better-sqlite3";
import { dbPath } from "#/db";
import { hasMasterKey, secretDigest } from "#/lib/secrets.server";
import { sqlitePinStore } from "./store.server";

/** PINs of every organization, beside the main database so that the same backup holds both. */
export const pinFile = path.join(path.dirname(dbPath), "pins.db");

const openKey = Symbol.for("ancharr.pins.stores");
const shared = globalThis as typeof globalThis & {
	[openKey]?: Map<string, PinStore>;
};

/** One connection for the whole process, also when the server loads this module twice. */
export function pinStore(): PinStore {
	shared[openKey] ??= new Map();
	const stores = shared[openKey];
	const open = stores.get(pinFile);
	if (open) return open;
	fs.mkdirSync(path.dirname(pinFile), { recursive: true });
	const db = new Database(pinFile);
	try {
		fs.chmodSync(pinFile, 0o600);
		db.pragma("journal_mode = WAL");
		// A wrong try must still be counted after a power cut.
		db.pragma("synchronous = FULL");
		const store = sqlitePinStore(db);
		stores.set(pinFile, store);
		return store;
	} catch (error) {
		db.close();
		throw error;
	}
}

/**
 * The key PINs are hashed with, or null when this server has none. Six digits can be tried in full
 * by whoever holds both the file and the key, so it comes from the master key, which is never in the
 * data folder or its backups.
 */
export function pinSecret(): string | null {
	return hasMasterKey() ? secretDigest("relay-pin", "ancharr.pins.v1") : null;
}

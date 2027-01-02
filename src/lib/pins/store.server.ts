import type {
	PinCommand,
	PinCounter,
	PinEvent,
	PinGrant,
	PinProfile,
	PinSetting,
	PinStore,
} from "@kryptobaseddev/relay-ui/server";
import type Database from "better-sqlite3";

/**
 * Relay's SQLite store for PINs, after `examples/sqlite-store.mjs` in Relay UI. Give it a connection
 * that nothing else uses: on a shared one, a transaction of someone else that rolls back would take
 * the count of a wrong PIN with it.
 */
const columns = {
	relay_pin_profile: [
		"slot",
		"organizationId",
		"userId",
		"memberId",
		"length",
		"hash",
		"state",
		"rev",
	],
	relay_pin_counter: [
		"slot",
		"about",
		"failures",
		"lockouts",
		"lockedUntil",
		"total",
		"changedAt",
		"rev",
	],
	relay_pin_grant: [
		"slot",
		"organizationId",
		"userId",
		"profileRev",
		"binding",
		"createdAt",
		"expiresAt",
	],
	relay_pin_command: [
		"slot",
		"organizationId",
		"entityId",
		"actorId",
		"userId",
		"action",
		"requestId",
		"fingerprint",
		"state",
		"at",
	],
	relay_pin_setting: ["slot", "organizationId", "value"],
	relay_pin_event: [
		"organizationId",
		"at",
		"actorId",
		"userId",
		"entityId",
		"action",
		"result",
		"requestId",
	],
} as const;
type Table = keyof typeof columns;

const numbers = new Set<string>([
	"length",
	"rev",
	"failures",
	"lockouts",
	"lockedUntil",
	"total",
	"changedAt",
	"profileRev",
	"createdAt",
	"expiresAt",
	"at",
]);

function createTables(db: Database.Database): void {
	for (const [table, names] of Object.entries(columns)) {
		const defined = names.map(
			(name) =>
				`${name} ${numbers.has(name) ? "INTEGER" : "TEXT"} NOT NULL${name === "slot" ? " PRIMARY KEY" : ""}`,
		);
		db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${defined.join(", ")})`);
	}
	db.exec(`
		CREATE INDEX IF NOT EXISTS relay_pin_profile_by ON relay_pin_profile (organizationId);
		CREATE INDEX IF NOT EXISTS relay_pin_counter_by ON relay_pin_counter (about);
		CREATE INDEX IF NOT EXISTS relay_pin_counter_quiet ON relay_pin_counter (changedAt);
		CREATE INDEX IF NOT EXISTS relay_pin_grant_by ON relay_pin_grant (expiresAt);
		CREATE INDEX IF NOT EXISTS relay_pin_event_by ON relay_pin_event (organizationId, at);
	`);
}

export function sqlitePinStore(db: Database.Database): PinStore {
	createTables(db);

	const run = (sql: string, ...values: unknown[]): number =>
		db.prepare(sql).run(...values).changes;
	const find = <T>(table: Table, slot: string): T | null =>
		(db.prepare(`SELECT * FROM ${table} WHERE slot = ?`).get(slot) as
			| T
			| undefined) ?? null;
	const values = (table: Table, row: object): unknown[] =>
		columns[table].map((name) => (row as Record<string, unknown>)[name]);
	const insert = (table: Table, row: object, rule = ""): number =>
		run(
			`INSERT INTO ${table} (${columns[table].join(", ")}) VALUES (${columns[table].map(() => "?").join(", ")}) ${rule}`,
			...values(table, row),
		);
	/** Saved only when nobody else saved first, in one statement. */
	const swap = (table: Table, row: PinProfile | PinCounter): boolean =>
		row.rev === 1
			? insert(table, row, "ON CONFLICT (slot) DO NOTHING") === 1
			: run(
					`UPDATE ${table} SET ${columns[table].map((name) => `${name} = ?`).join(", ")} WHERE slot = ? AND rev = ?`,
					...values(table, row),
					row.slot,
					row.rev - 1,
				) === 1;
	const addCommand = (row: PinCommand): boolean =>
		insert("relay_pin_command", row, "ON CONFLICT (slot) DO NOTHING") === 1;

	const undo = new Error("undo");
	const take = db.transaction((slot: string, command?: PinCommand) => {
		if (!run("DELETE FROM relay_pin_grant WHERE slot = ?", slot)) return false;
		// Thrown, so that the grant comes back.
		if (command && !addCommand(command)) throw undo;
		return true;
	});

	return {
		profile: async (slot) => find<PinProfile>("relay_pin_profile", slot),
		profiles: async (organizationId) =>
			db
				.prepare("SELECT * FROM relay_pin_profile WHERE organizationId = ?")
				.all(organizationId) as PinProfile[],
		saveProfile: async (row) => swap("relay_pin_profile", row),
		counter: async (slot) => find<PinCounter>("relay_pin_counter", slot),
		saveCounter: async (row) => swap("relay_pin_counter", row),
		grant: async (slot) => find<PinGrant>("relay_pin_grant", slot),
		addGrant: async (row) => {
			insert("relay_pin_grant", row);
		},
		takeGrant: async (slot, command) => {
			try {
				return take.immediate(slot, command);
			} catch (error) {
				if (error === undo) return false;
				throw error;
			}
		},
		dropGrants: async (organizationId, userId) => {
			run(
				"DELETE FROM relay_pin_grant WHERE organizationId = ? AND userId = ?",
				organizationId,
				userId,
			);
		},
		command: async (slot) => find<PinCommand>("relay_pin_command", slot),
		addCommand: async (row) => addCommand(row),
		finishCommand: async (slot, state, at) => {
			run(
				"UPDATE relay_pin_command SET state = ?, at = ? WHERE slot = ? AND state = 'started'",
				state,
				at,
				slot,
			);
		},
		dropCounters: async (about) => {
			run("DELETE FROM relay_pin_counter WHERE about = ?", about);
		},
		setting: async (slot) =>
			find<PinSetting>("relay_pin_setting", slot)?.value ?? null,
		saveSetting: async (row) => {
			insert(
				"relay_pin_setting",
				row,
				"ON CONFLICT (slot) DO UPDATE SET value = excluded.value",
			);
		},
		addEvent: async (event) => {
			insert("relay_pin_event", event);
		},
		events: async (organizationId, before, limit) =>
			db
				.prepare(
					"SELECT * FROM relay_pin_event WHERE organizationId = ? AND at < ? ORDER BY at DESC, rowid DESC LIMIT ?",
				)
				.all(organizationId, before, limit) as PinEvent[],
		purge: async (grantsBefore, countersBefore) => {
			run("DELETE FROM relay_pin_grant WHERE expiresAt <= ?", grantsBefore);
			run(
				"DELETE FROM relay_pin_counter WHERE total = 0 AND changedAt < ? AND lockedUntil < ?",
				countersBefore,
				countersBefore,
			);
		},
	};
}

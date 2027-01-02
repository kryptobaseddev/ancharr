import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPins, type PinActor } from "@kryptobaseddev/relay-ui/server";
import { checkPinStore } from "@kryptobaseddev/relay-ui/server/testing";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqlitePinStore } from "./store.server";

let dir: string;
const masterKey = "0123456789abcdef".repeat(4);

beforeEach(() => {
	dir = mkdtempSync(path.join(os.tmpdir(), "ancharr-pins-"));
	vi.resetModules();
	vi.stubEnv("DATABASE_URL", path.join(dir, "ancharr.db"));
	vi.stubEnv("ANCHARR_MASTER_KEY", masterKey);
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const owner: PinActor = {
	organizationId: "home",
	userId: "owner",
	role: "owner",
	memberId: "m1",
	sessionId: "s1",
	signedInAt: 0,
	person: true,
};
const command = {
	requestId: "request-1",
	expectedRevision: 1,
	action: "turn_on",
	args: {},
};

function pinsOn(db: Database.Database, secret: string) {
	return createPins({
		store: sqlitePinStore(db),
		secret,
		member: async (_organization, userId) =>
			userId === "owner"
				? { memberId: "m1", role: "owner", name: "Owner" }
				: null,
		entity: async (_organization, id) => ({ id, secure: false, view: false }),
	});
}

it("keeps every rule Relay has for a PIN store", async () => {
	const db = new Database(path.join(dir, "contract.db"));
	try {
		await checkPinStore(sqlitePinStore(db));
	} finally {
		db.close();
	}
});

it("keeps PINs in a private file of its own, on one connection", async () => {
	const { pinFile, pinStore } = await import("./file.server");
	const { controlSqlite } = await import("#/db");
	expect(pinFile).toBe(path.join(dir, "pins.db"));
	expect(pinStore()).toBe(pinStore());
	expect(statSync(pinFile).mode & 0o777).toBe(0o600);
	expect(
		controlSqlite
			.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'relay_pin%'")
			.all(),
	).toEqual([]);
	controlSqlite.close();
});

it("has no key for PINs without a master key, and never the master key itself", async () => {
	const { pinSecret } = await import("./file.server");
	expect(pinSecret()).toMatch(/^[a-f0-9]{64}$/);
	expect(pinSecret()).not.toBe(masterKey);
	expect(pinSecret()).not.toBe(
		createHash("sha256").update(masterKey).digest("hex"),
	);
	vi.stubEnv("ANCHARR_MASTER_KEY", "");
	expect(pinSecret()).toBeNull();
});

it("keeps the PIN, its lockout and the protection in a restored copy", async () => {
	const secret = "s".repeat(64);
	const file = path.join(dir, "pins.db");
	const db = new Database(file);
	db.pragma("journal_mode = WAL");
	const actor = { ...owner, signedInAt: Date.now() };
	const pins = pinsOn(db, secret);
	await pins.enroll(actor, { userId: "owner", pin: "482915" });
	await pins.setProtection(actor, { entityId: "scene-1", secure: true });
	const ask = (on: typeof pins, pin: string) =>
		on.verify(actor, { entityId: "scene-1", userId: "owner", pin, command });
	expect(await ask(pins, "482915")).toHaveProperty("grant");
	for (const wrong of ["000001", "000002", "000003"])
		expect(await ask(pins, wrong)).not.toHaveProperty("grant");
	// What the upgrade script does before it archives the folder.
	expect(db.pragma("wal_checkpoint(TRUNCATE)", { simple: true })).toBe(0);
	db.close();

	const restored = path.join(dir, "restored.db");
	copyFileSync(file, restored);
	const copy = new Database(restored);
	try {
		const again = pinsOn(copy, secret);
		expect(await again.protection("home", "scene-1")).toMatchObject({
			write: true,
		});
		const locked = await ask(again, "482915");
		expect(locked).not.toHaveProperty("grant");
		expect((locked as { lockedUntil: number }).lockedUntil).toBeGreaterThan(
			Date.now(),
		);
		await again.resetLockout(actor, { userId: "owner" });
		expect(await ask(again, "482915")).toHaveProperty("grant");
	} finally {
		copy.close();
	}
}, 60_000);

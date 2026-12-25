import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

// /proc/net/route with a default route through 172.18.0.1, as in a Compose network.
const routes =
	"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n";

async function openFresh() {
	tempDir();
	return open();
}

async function open() {
	vi.resetModules();
	const { sqlite } = await import("#/db");
	onTestFinished(() => {
		sqlite.close();
	});
	return { sqlite, ...(await import("./notices.server")) };
}

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "ancharr-notices-"));
	vi.stubEnv("DATABASE_URL", join(dir, "test.db"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

it("tells administrators once which proxy to trust, even after a restart", async () => {
	tempDir();
	const first = await open();
	first.noteUntrustedProxy(first.sqlite, "172.18.0.1", routes);
	first.noteUntrustedProxy(first.sqlite, "172.18.0.1", routes);
	const again = await open();
	again.noteUntrustedProxy(again.sqlite, "127.0.0.1", routes);
	expect(again.listNotices(again.sqlite)).toMatchObject([
		{ kind: "untrusted-proxy", count: 0, detail: ["172.18.0.1"], file: false },
	]);
	expect(
		again.sqlite
			.prepare(
				"SELECT count(*) AS n FROM audit_log WHERE action = 'auth.untrusted_proxy'",
			)
			.get(),
	).toEqual({ n: 1 });
});

it("never recommends a stranger who sends X-Forwarded-For itself", async () => {
	const { sqlite, noteUntrustedProxy, listNotices } = await openFresh();
	for (const stranger of ["192.168.1.66", "172.18.0.7", "10.0.0.1"])
		noteUntrustedProxy(sqlite, stranger, routes);
	expect(listNotices(sqlite)).toEqual([]);
});

it("lets no stranger use up the notice: the real proxy after one still gets it", async () => {
	const { sqlite, noteUntrustedProxy, listNotices } = await openFresh();
	noteUntrustedProxy(sqlite, "192.168.1.66", routes);
	noteUntrustedProxy(sqlite, "172.18.0.1", routes);
	expect(listNotices(sqlite).map((n) => n.detail)).toEqual([["172.18.0.1"]]);
});

it("recommends loopback, the default gateway or a saved proxy connection", async () => {
	for (const [peer, saved] of [
		["127.0.0.1", ""],
		["::1", ""],
		["172.18.0.1", ""],
		["192.168.1.3", "http://192.168.1.3:81"],
		["192.168.1.4", "https://npm.home.example"],
	] as const) {
		const { sqlite, noteUntrustedProxy, listNotices } = await openFresh();
		if (saved)
			sqlite
				.prepare(
					"INSERT INTO providers (id, kind, driver, name, base_url, config_json) VALUES ('p1', 'proxy', 'npm', 'NPM', ?, ?)",
				)
				.run(
					saved,
					JSON.stringify(
						saved.startsWith("https")
							? { pin: { address: "192.168.1.4" } }
							: {},
					),
				);
		noteUntrustedProxy(sqlite, peer, routes);
		expect(listNotices(sqlite).map((n) => n.detail)).toEqual([[peer]]);
	}
});

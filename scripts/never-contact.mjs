import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertProofSession } from "./t173-built-proofs.mjs";

if (import.meta.main || process.argv[1] === fileURLToPath(import.meta.url)) {
	console.error("Refused. Run t173-built-proofs.mjs with its documented isolated Docker command.");
	process.exitCode = 2;
}

/** Compare a control with an in-flight exclusion. Saved host rows do not measure contact attempts. */
export async function checkNeverContact(session) {
	assertProofSession(session);
	const { origin, dbFile, db, cookie, initial, plugin, progress } = session;
	assert(initial && plugin && initial !== plugin);
	const sqlite = createRequire("/app/.output/server/package.json")("better-sqlite3");
	const range = "192.168.250.0/29";
	const fixtures = [1, 2, 3, 4, 5, 6].map((n) => "192.168.250." + n);
	const excluded = fixtures[4];
	const rule = excluded + "/32";
	const post = async (path, body) => {
		const response = await fetch(origin + path, {
			method: "POST",
			headers: {
				Origin: origin,
				Cookie: cookie,
				"Content-Type": "application/json",
				"X-Ancharr-Expected-Organization": "home",
			},
			body: JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(12_000),
		});
		assert(response.ok);
		return response.json();
	};
	const setup = (body) => post("/api/ai/settings?agent", body);
	const change = (action, cidr) => post("/api/providers", { action, cidr });
	const wait = async (observe, timeout = 32_000) => {
		const until = performance.now() + timeout;
		while (performance.now() < until) {
			const value = observe();
			if (value) return value;
			await sleep(50);
		}
		throw new Error();
	};
	const scalar = (sql, ...args) =>
		db
			.prepare(sql)
			.pluck()
			.get(...args);
	const approvals = () => scalar("SELECT count(*) FROM approved_ranges WHERE withdrawn_at IS NULL");
	const exceptions = () => scalar("SELECT count(*) FROM contact_exceptions WHERE lifted_at IS NULL");
	const version = () => scalar("SELECT version FROM contact_rules WHERE id=1");
	const rows = (id) =>
		db.prepare("SELECT ip FROM discovery_hosts WHERE run_id=? ORDER BY ip").pluck().all(id);
	const active = db.prepare(
		"SELECT d.id,d.scope_json,r.lease_owner FROM setup_runs r JOIN setup_discoveries s ON s.run_id=r.id JOIN discovery_runs d ON d.id=s.discovery_run WHERE r.id=? AND r.status='running' AND r.model=0 AND d.status='running'",
	);
	const state = db.prepare("SELECT status,lease_owner,model FROM setup_runs WHERE id=?");
	const result = db.prepare("SELECT status,error FROM discovery_runs WHERE id=?");
	const observes = (id) =>
		scalar("SELECT count(*) FROM discovery_observations WHERE run_id=? AND ip=?", id, excluded);
	const candidates = (id) =>
		scalar("SELECT count(*) FROM discovery_candidates WHERE run_id=? AND ip=?", id, excluded);

	async function pass(withException) {
		const phase = (name) => progress((withException ? "exception-" : "control-") + name);
		phase("start");
		assert(approvals() === 0 && exceptions() === 0);
		const started = await setup({ op: "start", ranges: [range], pace: "slow" });
		const runId = started.view.run.id;
		assert(runId && approvals() === 1);
		phase("route");
		const first = await wait(() => active.get(runId));
		assert.equal(first.lease_owner, initial);
		phase("pause");
		assert.equal((await setup({ op: "pause", runId })).view.run.status, "paused");
		await wait(() => state.get(runId).lease_owner === null, 8_000);
		assert.equal(result.get(first.id).status, "cancelled");
		assert.deepEqual(rows(first.id), []);

		// Same persisted interrupted state as T173. This is the only fixture write.
		phase("resume");
		const writer = new sqlite(dbFile, { fileMustExist: true, timeout: 5000 });
		try {
			assert.equal(
				writer
					.prepare(
						"UPDATE setup_runs SET status='running', pause_reason=NULL, active_since=? WHERE id=? AND status='paused' AND pause_reason='owner' AND lease_owner IS NULL",
					)
					.run(Date.now(), runId).changes,
				1,
			);
		} finally {
			writer.close();
		}
		phase("plugin");
		const scan = await wait(() => active.get(runId));
		assert(scan.id !== first.id && scan.lease_owner === plugin);
		const scope = JSON.parse(scan.scope_json);
		assert.deepEqual(
			scope.ranges.map((r) => r.cidr),
			[range],
		);
		assert.deepEqual(scope.excluded, []);
		const pluginWorking = () => {
			const current = active.all(runId);
			assert(current.length === 1 && current[0].id === scan.id && current[0].lease_owner === plugin);
		};
		const beforeTarget = () => {
			pluginWorking();
			const seen = rows(scan.id);
			assert(
				seen.length >= 1 && seen.length <= 2 && seen.every((ip) => fixtures.slice(0, 2).includes(ip)),
			);
			assert(!observes(scan.id) && !candidates(scan.id));
			return seen;
		};
		phase("progress");
		await wait(() => rows(scan.id).length > 0);
		const before = version();
		beforeTarget();
		if (withException) {
			phase("owner");
			const response = await change("never-contact", excluded);
			phase("record");
			assert(response.cidr === rule && response.exceptionAdded);
			assert.deepEqual(
				response.exceptions.map((e) => e.cidr),
				[rule],
			);
			assert.equal(version(), before + 1);
			assert.equal(
				scalar(
					"SELECT count(*) FROM contact_exceptions WHERE cidr=? AND lifted_at IS NULL AND added_by=(SELECT user_id FROM setup_runs WHERE id=?)",
					rule,
					runId,
				),
				1,
			);
			assert.equal(
				scalar(
					"SELECT count(*) FROM audit_log WHERE action='range.never-contact' AND target=? AND outcome='ok'",
					rule,
				),
				1,
			);
		}
		const early = beforeTarget();

		phase("continue");
		await wait(() => {
			const done = result.get(scan.id);
			if (done.status === "running") {
				if (rows(scan.id).length > early.length) return true;
				return false;
			}
			return done.status === "completed";
		});
		assert(rows(scan.id).length > early.length);
		await wait(() => result.get(scan.id).status !== "running", 45_000);
		phase("count");
		assert.deepEqual(result.get(scan.id), { status: "completed", error: null });
		assert.equal(approvals(), 1);
		assert.equal(exceptions(), withException ? 1 : 0);
		const actual = rows(scan.id);
		assert.deepEqual(
			actual,
			fixtures.filter((ip) => !withException || ip !== excluded),
		);
		assert(actual.includes(fixtures[5]) && !early.includes(fixtures[5]));
		if (withException) assert(!observes(scan.id) && !candidates(scan.id));
		await wait(() => state.get(runId).lease_owner === null, 20_000);
		assert.deepEqual(state.get(runId), { status: "completed", lease_owner: null, model: 0 });
		phase("undo");
		assert.equal((await setup({ op: "undo", runId })).view.run.status, "undone");
		phase("clean");
		assert.equal((await change("withdraw-range", range)).cidr, range);
		if (withException) assert.deepEqual((await change("lift-exception", rule)).exceptions, []);
		assert(approvals() === 0 && exceptions() === 0);
		return { runId, scanId: scan.id, actual };
	}
	const control = await pass(false);
	const treatment = await pass(true);
	progress("exception-count");
	assert(control.runId !== treatment.runId && control.scanId !== treatment.scanId);
	assert.deepEqual(
		control.actual.filter((ip) => !treatment.actual.includes(ip)),
		[excluded],
	);
}

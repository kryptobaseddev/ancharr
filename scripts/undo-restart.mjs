import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setImmediate as yieldTurn, setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertProofSession } from "./t173-built-proofs.mjs";

if (import.meta.main || process.argv[1] === fileURLToPath(import.meta.url)) {
	console.error("Refused. Run t173-built-proofs.mjs with its documented isolated Docker command.");
	process.exitCode = 2;
}

/** Interrupt a partial Undo, wait for the real claim to expire, then check recovery, retry and replay. */
export async function checkUndoRestart(session) {
	assertProofSession(session);
	const { origin, dbFile, db, cookie, restart, progress } = session;
	const owner = db
		.prepare("SELECT user_id FROM setup_runs WHERE status='undone' AND model=0 LIMIT 1")
		.pluck()
		.get();
	assert(owner && !db.prepare("SELECT 1 FROM setup_runs WHERE status<>'undone'").get());

	const runId = randomUUID();
	const path = "/api/ai/settings?agent";
	const undo = { op: "undo", runId };
	const call = (url, body) =>
		fetch(origin + url, {
			redirect: "error",
			signal: AbortSignal.timeout(15_000),
			headers: {
				Cookie: cookie,
				Origin: origin,
				"X-Ancharr-Expected-Organization": "home",
				"Content-Type": "application/json",
				Connection: "close",
			},
			...(body && { method: "POST", body: JSON.stringify(body) }),
		});

	progress("undo-checks");
	// Real inert checks through the owner API. Distinct definitions, below the 50-check cap.
	const checks = [];
	const total = 40;
	for (let i = 0; i < total; i++) {
		const input = {
			title: "Undo fixture " + i,
			enabled: false,
			match: { name: "fixture-" + i },
			when: { field: "status", op: "equals", value: "paused" },
		};
		const response = await call("/api/routines", { action: "save-check", check: input });
		assert(response.status === 200);
		const { check } = await response.json();
		assert(check.id && check.title === input.title && check.enabled === false);
		checks.push(check);
	}

	progress("undo-seed");
	// Seed only a completed run and its change history. Use the same saved-check
	// fingerprint as applyCheck, so production Undo must verify every deletion.
	const Database = createRequire("/app/.output/server/package.json")("better-sqlite3");
	const writer = new Database(dbFile, { fileMustExist: true, timeout: 1000 });
	try {
		writer
			.transaction(() => {
				const now = Date.now();
				writer
					.prepare(`INSERT INTO setup_runs
        (id,user_id,status,phase,scope_json,budget_json,usage_json,model,created_at,updated_at,finished_at)
        VALUES (?,?,'completed','report',?,?,?,0,?,?,?)`)
					.run(
						runId,
						owner,
						JSON.stringify({ ranges: [], ownerConfirmedWide: false, confirmedAt: {} }),
						JSON.stringify({ maxSteps: 100, maxTokens: 0, maxDurationMs: 60000 }),
						JSON.stringify({ steps: total, tokens: 0, activeMs: 0 }),
						now,
						now,
						now,
					);
				const insert = writer.prepare(`INSERT INTO setup_changes
        (id,run_id,seq,kind,target,before_json,after_json,status,at)
        VALUES (?,?,?,'check',?,'null',?,'applied',?)`);
				checks.forEach((check, seq) => {
					const print = createHash("sha256").update(JSON.stringify(check)).digest("hex");
					insert.run(randomUUID(), runId, seq, check.id, JSON.stringify({ id: check.id, print }), now);
				});
			})
			.immediate();
	} finally {
		writer.close();
	}

	const run = () =>
		db
			.prepare(`SELECT status,undo_owner,undo_until,undo_from,lease_owner,lease_until
    FROM setup_runs WHERE id=?`)
			.get(runId);
	const audits = () =>
		db
			.prepare("SELECT outcome FROM audit_log WHERE action='setup.undo' AND target=?")
			.pluck()
			.all(runId);
	const events = () =>
		db
			.prepare("SELECT data_json FROM setup_events WHERE type='undo' AND run_id=? ORDER BY seq")
			.pluck()
			.all(runId)
			.map((data) => JSON.parse(data));
	// Check every physical target and the matching reverse-order ledger boundary.
	const countReversed = () => {
		const rows = db
			.prepare(`SELECT c.target,c.status,r.id,r.created_by,r.enabled
      FROM setup_changes c LEFT JOIN routine_checks r ON r.id=c.target
      WHERE c.run_id=? ORDER BY c.seq`)
			.all(runId);
		assert(rows.length === total);
		const undone = rows.filter((row) => row.status === "undone").length;
		rows.forEach((row, i) => {
			assert(row.target === checks[i].id);
			if (i < total - undone) {
				assert(
					row.status === "applied" &&
						row.id === row.target &&
						row.created_by === owner &&
						row.enabled === 0,
				);
			} else assert(row.status === "undone" && row.id === null);
		});
		return undone;
	};
	const released = (status) => {
		const row = run();
		return (
			row.status === status &&
			row.undo_owner === null &&
			row.undo_until === null &&
			row.lease_owner === null &&
			row.lease_until === null
		);
	};
	assert(released("completed") && countReversed() === 0);

	progress("undo-request");
	const boundary = db
		.prepare(`SELECT a.status AS first,b.status AS last FROM setup_changes a
    JOIN setup_changes b ON b.run_id=a.run_id AND b.seq=? WHERE a.run_id=? AND a.seq=0`)
		.bind(total - 1, runId);
	let settled = false;
	const first = call(path, undo)
		.then(
			() => false,
			(error) => error.name === "TypeError",
		)
		.finally(() => {
			settled = true;
		});

	progress("undo-observe");
	// Poll commits, never kill on a timer. Yield for the HTTP client between samples.
	const deadline = performance.now() + 10000;
	for (;;) {
		const row = boundary.get();
		assert(!settled && row.first === "applied" && performance.now() < deadline);
		if (row.last === "undone") break;
		await yieldTurn();
	}
	let partial = 0;
	await restart(async () => {
		progress("undo-interrupted");
		const stopped = run();
		assert(stopped.status === "undoing" && stopped.undo_from === "completed" && stopped.undo_owner);
		partial = countReversed();
		assert(partial > 0 && partial < total && events().length === 0 && audits().length === 0);
		assert(await first);
		// Let the actual undo claim expire with the child dead. No lease or status edits.
		const remaining = stopped.undo_until - Date.now();
		assert(remaining > 0 && remaining <= 30000);
		await sleep(remaining + 25);
		assert(Date.now() > stopped.undo_until && run().status === "undoing");
		progress("undo-restart");
	});

	progress("undo-recovery");
	const until = performance.now() + 20000;
	while (run().status === "undoing" && performance.now() < until) await sleep(50);
	assert(partial > 0 && released("completed") && countReversed() === partial && audits().length === 0);
	const recovered = events();
	assert(recovered.length === 1 && recovered[0].undone === partial && recovered[0].total === total);

	progress("undo-visible");
	const status = await call(path + "&run=" + runId);
	assert(status.status === 200);
	const { view } = await status.json();
	assert(view.run.id === runId && view.run.status === "completed" && view.changes.length === total);
	assert(
		view.events.some(
			(e) =>
				e.type === "undo" &&
				e.data.undone === partial &&
				e.data.total === total &&
				e.text.includes("Press Undo again"),
		),
	);
	assert(view.changes.filter((c) => c.status === "applied").length === total - partial);

	progress("undo-retry");
	const retry = await call(path, undo);
	assert(retry.status === 200);
	const result = await retry.json();
	assert(result.view.run.id === runId && result.view.run.status === "undone");
	assert(
		result.report.undone === total - partial &&
			result.report.conflicts === 0 &&
			result.report.manual === 0,
	);

	progress("undo-final");
	const verifyFinished = () => {
		assert(released("undone") && countReversed() === total);
		const logs = audits();
		const markers = events();
		assert(logs.length === 1 && logs[0] === "ok" && markers.length === 2);
		assert(
			markers[0].undone === partial &&
				markers[1].undone === total - partial &&
				markers[1].conflicts === 0 &&
				markers[1].manual === 0,
		);
	};
	verifyFinished();

	progress("undo-replay");
	const replay = await call(path, undo);
	assert(replay.status === 409);
	await replay.arrayBuffer();
	verifyFinished();
}

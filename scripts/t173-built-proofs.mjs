/*
From the checkout root, set APP_IMAGE to a trusted, locally built Ancharr image tag.
Only the QA tools layer needs package downloads. Copy the scripts into the image.

qa=$(docker build --pull=false -q --build-arg APP_IMAGE="${APP_IMAGE:?local image tag required}" -f - scripts <<'DOCKERFILE'
ARG APP_IMAGE
FROM ${APP_IMAGE}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends curl sqlite3 && rm -rf /var/lib/apt/lists/
RUN mkdir -m 0755 /proof
COPY --chmod=0555 t173-built-proof.sh t173-built-proofs.mjs never-contact.mjs undo-restart.mjs /proof/
USER node
RUN test -x /proof && test -r /proof/t173-built-proof.sh && node --check /proof/t173-built-proofs.mjs \
    && node --check /proof/never-contact.mjs && node --check /proof/undo-restart.mjs
DOCKERFILE
) &&
docker run --rm --pull never --network none --read-only --no-healthcheck --init=false \
  --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true --log-driver none \
  --tmpfs /data:noexec,nodev,nosuid,uid=1000,gid=1000,mode=0700,size=128m \
  --tmpfs /kb:noexec,nodev,nosuid,uid=1000,gid=1000,mode=0700,size=64m \
  --tmpfs /tmp:noexec,nodev,nosuid,mode=1777,size=64m \
  --entrypoint node "$qa" /proof/t173-built-proofs.mjs

No runtime keys, credentials, owner data, mounts from the host or published ports.
The evidence covers database observations. It does not measure contact attempts.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setDefaultResultOrder } from "node:dns";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const origin = "http://localhost:3077";
const dbFile = "/data/ancharr.db";
const base = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", NO_PROXY: "*", no_proxy: "*" };
const script = fileURLToPath(new URL("./t173-built-proof.sh", import.meta.url));
const scratch = ["/data", "/kb", "/tmp"];
let stage = "isolation";
let activeSession;

function isolation(fresh) {
	const previous = stage;
	stage = "container identity";
	assert(process.platform === "linux" && process.pid === 1 && process.ppid === 0);
	assert(existsSync("/.dockerenv") && process.getuid() === 1000 && process.getgid() === 1000);
	assert(process.argv.length === 2 && process.execArgv.length === 0);
	const status = readFileSync("/proc/self/status", "utf8");
	assert(/^CapEff:\s+0+$/m.test(status) && /^NoNewPrivs:\s+1$/m.test(status));
	stage = "loopback only";
	// Include interfaces without addresses. Node's networkInterfaces() omits them.
	assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
	const devices = readFileSync("/proc/net/dev", "utf8").trim().split("\n").slice(2);
	assert.deepEqual(
		devices.map((line) => line.split(":")[0].trim()),
		["lo"],
	);

	stage = "image environment";
	const env = new Set([
		"PATH",
		"HOME",
		"HOSTNAME",
		"NODE_VERSION",
		"YARN_VERSION",
		"NODE_ENV",
		"NITRO_HOST",
		"NITRO_PORT",
		"PORT",
		"DATABASE_URL",
		"ANCHARR_KB_DIR",
	]);
	assert(Object.keys(process.env).every((key) => env.has(key)));
	assert(process.env.DATABASE_URL === dbFile && process.env.ANCHARR_KB_DIR === "/kb");

	stage = "unexpected mount";
	const mounts = readFileSync("/proc/self/mountinfo", "utf8")
		.trim()
		.split("\n")
		.map((line) => {
			const fields = line.split(" ");
			const separator = fields.indexOf("-");
			assert(separator >= 6);
			return {
				root: fields[3],
				path: fields[4],
				flags: fields[5].split(","),
				fs: fields[separator + 1],
				source: fields[separator + 2],
			};
		});
	// Reject extra mounts, including anything nested inside a scratch directory.
	for (const { path, fs } of mounts) {
		if (path === "/" || scratch.includes(path)) continue;
		if (["/etc/hosts", "/etc/hostname", "/etc/resolv.conf"].includes(path)) continue;
		if (/^\/proc(\/|$)/.test(path) && ["proc", "tmpfs"].includes(fs)) continue;
		if (/^\/sys(\/|$)/.test(path) && ["sysfs", "tmpfs", "cgroup", "cgroup2"].includes(fs)) continue;
		if (["/dev", "/dev/shm"].includes(path) && fs === "tmpfs") continue;
		if (path === "/dev/pts" && fs === "devpts") continue;
		if (path === "/dev/mqueue" && fs === "mqueue") continue;
		throw new Error();
	}
	stage = "read-only root";
	const root = mounts.filter((row) => row.path === "/");
	assert(root.length === 1 && root[0].flags.includes("ro"));
	for (const dir of scratch) {
		stage = "empty tmpfs " + dir;
		const rows = mounts.filter((row) => row.path === dir);
		assert(rows.length === 1 && realpathSync(dir) === dir);
		const [row] = rows;
		// Docker engines name the source of a tmpfs mount "tmpfs" or "none".
		assert(row.fs === "tmpfs" && ["tmpfs", "none"].includes(row.source) && row.root === "/");
		assert(["rw", "nosuid", "nodev", "noexec"].every((flag) => row.flags.includes(flag)));
		if (fresh) assert.equal(readdirSync(dir).length, 0);
	}
	stage = previous;
}

/** Helpers accept only the session created by this process after an empty-volume check. */
export function assertProofSession(session) {
	if (!session || session !== activeSession)
		throw new Error("Run t173-built-proofs.mjs in an isolated proof container.");
	isolation(false);
	assert(realpathSync(dbFile) === dbFile && session.db.readonly && session.db.name === dbFile);
}

let finished = false;
function finish(outcome) {
	if (finished) return;
	finished = true;
	const success = outcome === "PASS";
	const line = success
		? "PASS withdrawal, whole-range exclusion and lease release, 6/6 control and 5/6 after single-address exclusion, interrupted Undo recovered and retried. Counts are saved host rows."
		: "FAIL " + outcome;
	process.stdout.write(line + "\n", () => process.exit(success ? 0 : 1));
}

async function checkWithdrawal(db, cookie) {
	stage = "script-start";
	const processProof = spawn("/bin/bash", [script], {
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...base, BASE_URL: origin, DB: dbFile, COOKIE: cookie },
	});
	// Consume proof errors privately. A response body or an identity must never leave this process.
	const errors = [
		["FAIL: start refused:", "start-refused"],
		["FAIL: more than one runner", "script-lease"],
		["FAIL: pause:", "script-pause"],
		["FAIL: no scan ran", "script-plugin"],
		["FAIL: the routes", "script-reclaimed"],
		["FAIL: withdraw:", "script-withdraw"],
		["FAIL: the scan went on", "script-range"],
		["FAIL: the second scan", "script-second-scan"],
		["FAIL: never contact:", "script-whole-range"],
		["FAIL: hosts were contacted", "script-hosts"],
		["FAIL: undo:", "script-undo"],
		["FAIL: run is not undone", "script-undo"],
		["FAIL: lease still held", "script-lease"],
		["FAIL: an undone run resumed", "script-resume"],
	];
	let failure;
	processProof.stderr.setEncoding("utf8");
	processProof.stderr.on("data", (chunk) => {
		const match = errors.find(([prefix]) => chunk.startsWith(prefix));
		if (match) failure = match[1];
		else if (/^FAIL: \d+ events written after/.test(chunk)) failure = "script-events";
		else if (/^Error: .*database is locked/.test(chunk)) failure = "script-lock";
	});
	let output = "";
	processProof.stdout.setEncoding("utf8");
	processProof.stdout.on("data", (fragment) => {
		output += fragment;
	});
	const initial = new Set();
	const resumed = new Set();
	const cidr = "192.168.250.0/24";
	const approvals = db.prepare("SELECT cidr, approved_by, withdrawn_at FROM approved_ranges");
	let rangePaused = false;
	const hasLine = (expected) => output.split("\n").includes(expected);
	const monitor = setInterval(() => {
		if (!output.startsWith("run ")) return;
		stage = "lease-sample";
		const snapshot = db
			.prepare(
				"SELECT r.status,r.pause_reason,r.lease_owner,EXISTS(SELECT 1 FROM setup_discoveries s JOIN discovery_runs d ON d.id=s.discovery_run WHERE s.run_id=r.id AND d.status='running') AS scanning FROM setup_runs r",
			)
			.get();
		if (!snapshot) return;
		if (snapshot.status === "running" && snapshot.lease_owner) {
			if (!hasLine("paused")) initial.add(snapshot.lease_owner);
			else if (snapshot.scanning) resumed.add(snapshot.lease_owner);
		}
		// The shell restores this approval for its second pass. Check withdrawal while paused.
		if (!rangePaused && snapshot.status === "paused" && snapshot.pause_reason === "range") {
			const rows = approvals.all();
			rangePaused = rows.length === 1 && rows[0].cidr === cidr && rows[0].withdrawn_at !== null;
		}
	}, 30);
	const [code] = await once(processProof, "close");
	clearInterval(monitor);
	if (code !== 0 && failure) {
		stage = failure;
		throw new Error();
	}
	stage = "script-start";
	assert(output.startsWith("run "));
	stage = "lease";
	assert(hasLine("distinct lease owners while running: 1"));
	stage = "lease-sample";
	assert(initial.size === 1);
	stage = "pause";
	assert(hasLine("paused"));
	stage = "plugin";
	assert(resumed.size === 1);
	stage = "plugin-distinct";
	assert(!initial.has([...resumed][0]));
	stage = "range-pause";
	assert(rangePaused);
	stage = "withdraw";
	assert(hasLine("withdrawn during a scan in the plugins' copy: stopped, nothing contacted after"));
	stage = "whole-range";
	assert(hasLine("never contact during a scan in the plugins' copy: nothing contacted after"));
	stage = "undo";
	assert(
		code === 0 &&
			hasLine("PASS: one runner, paused, undone, lease released, nothing written after undo"),
	);
	stage = "undo-state";
	const runs = db
		.prepare("SELECT id,user_id,status,model,lease_owner,lease_until,undo_owner,undo_until FROM setup_runs")
		.all();
	const [run] = runs;
	assert(runs.length === 1 && hasLine("run " + run.id) && run.status === "undone" && run.model === 0);
	stage = "lease-release";
	assert(
		run.lease_owner === null &&
			run.lease_until === null &&
			run.undo_owner === null &&
			run.undo_until === null,
	);
	stage = "marker";
	const markers = db.prepare("SELECT seq FROM setup_events WHERE run_id=? AND type='undo'").all(run.id);
	assert(markers.length === 1);
	stage = "late-events";
	assert(
		db
			.prepare("SELECT count(*) FROM setup_events WHERE run_id=? AND seq>? AND type<>'status'")
			.pluck()
			.get(run.id, markers[0].seq) === 0,
	);
	stage = "audit";
	assert(
		db
			.prepare("SELECT count(*) FROM audit_log WHERE action='setup.undo' AND outcome='ok' AND target=?")
			.pluck()
			.get(run.id) === 1,
	);

	stage = "whole-range-state";
	assert.deepEqual(approvals.all(), [{ cidr, approved_by: run.user_id, withdrawn_at: null }]);
	const exceptions = db.prepare("SELECT cidr, added_by FROM contact_exceptions WHERE lifted_at IS NULL");
	assert.deepEqual(exceptions.all(), [{ cidr, added_by: run.user_id }]);
	assert.deepEqual(
		db
			.prepare(
				"SELECT action FROM audit_log WHERE actor='ui' AND user_id=? AND target=? AND outcome='ok' AND action IN ('range.withdraw','range.never-contact') ORDER BY id",
			)
			.pluck()
			.all(run.user_id, cidr),
		["range.withdraw", "range.never-contact"],
	);

	// Remove the overlap through the synthetic owner API, keeping the exception until withdrawal.
	stage = "whole-range-cleanup";
	for (const action of ["withdraw-range", "lift-exception"]) {
		const response = await fetch(origin + "/api/providers", {
			method: "POST",
			headers: {
				Origin: origin,
				Cookie: cookie,
				"Content-Type": "application/json",
				"X-Ancharr-Expected-Organization": "home",
			},
			body: JSON.stringify({ action, cidr }),
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		});
		assert(response.ok);
		const rules = await response.json();
		assert.deepEqual(rules.approvedRanges, []);
		assert.deepEqual(rules.exceptions.map((e) => e.cidr), action === "withdraw-range" ? [cidr] : []);
	}
	assert(approvals.all()[0].withdrawn_at !== null);
	assert.deepEqual(exceptions.all(), []);
	return { initial: [...initial][0], plugin: [...resumed][0] };
}

async function run() {
	try {
		isolation(true);
	} catch {
		console.error(
			"Refused. Check " +
				stage +
				". Use the documented Docker command with no network, a read-only root and three empty tmpfs mounts.",
		);
		process.exitCode = 2;
		return;
	}
	process.on("uncaughtException", () => finish(stage));
	process.on("unhandledRejection", () => finish(stage));
	setTimeout(() => finish("timeout"), 300_000).unref();

	const { checkNeverContact } = await import("./never-contact.mjs");
	const { checkUndoRestart } = await import("./undo-restart.mjs");
	setDefaultResultOrder("ipv4first");
	stage = "startup";
	const onExit = () => finish("server-exit");
	function launch() {
		const child = spawn(process.execPath, ["/app/.output/server/index.mjs"], {
			stdio: "ignore",
			cwd: "/app",
			env: {
				...base,
				NODE_ENV: "production",
				PORT: "3077",
				NITRO_PORT: "3077",
				NITRO_HOST: "127.0.0.1",
				DATABASE_URL: dbFile,
				ANCHARR_KB_DIR: "/kb",
				BETTER_AUTH_URL: origin,
				ANCHARR_FIRST_RUN: "true",
			},
		});
		child.once("exit", onExit);
		return child;
	}
	let server = launch();
	const request = (path, body) =>
		fetch(origin + path, {
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
			...(body && {
				method: "POST",
				headers: { Origin: origin, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
		});
	async function waitHealthy() {
		for (let attempt = 0; attempt < 80; attempt++) {
			const health = await request("/api/health")
				.then((r) => r.json())
				.catch(() => null);
			if (health?.status === "ok" && health.knowledge === "ready") return;
			await sleep(250);
		}
		throw new Error();
	}
	async function restart(beforeStart) {
		// Terminate only this proof's child, synchronously as soon as a partial Undo is observed.
		const child = server;
		child.off("exit", onExit);
		const stopped = once(child, "exit");
		assert(child.kill("SIGKILL"));
		const [, signal] = await stopped;
		assert(signal === "SIGKILL");
		await beforeStart?.();
		isolation(false);
		server = launch();
		await waitHealthy();
	}
	stage = "health";
	await waitHealthy();

	stage = "setup";
	assert((await (await request("/api/setup")).json()).needsSetup === true);
	const credentials = {
		email: "isolated-owner@example.test",
		password: randomBytes(32).toString("hex"),
	};
	stage = "setup-code";
	const owner = await request("/api/setup", {
		...credentials,
		name: "Isolated test owner",
		setupCode: readFileSync("/data/.setup-code", "utf8").trim(),
	});
	stage = "setup-response";
	assert(owner.status === 201 && (await owner.json()).user.role === "admin");
	stage = "signin";
	const signedIn = await request("/api/auth/sign-in/email", credentials);
	stage = "session";
	const cookie = signedIn.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	assert(signedIn.ok && cookie.length > 0);
	await signedIn.arrayBuffer();

	stage = "sqlite";
	const sqlite = createRequire("/app/.output/server/package.json")("better-sqlite3");
	assert(realpathSync(dbFile) === dbFile);
	const db = new sqlite(dbFile, { readonly: true, fileMustExist: true, timeout: 1000 });
	try {
		const owners = await checkWithdrawal(db, cookie);
		activeSession = Object.freeze({
			origin,
			dbFile,
			db,
			cookie,
			restart,
			...owners,
			progress(label) {
				stage = label;
			},
		});
		stage = "exception-guard";
		await checkNeverContact(activeSession);
		stage = "undo-guard";
		await checkUndoRestart(activeSession);
	} finally {
		activeSession = undefined;
		db.close();
	}
	finish("PASS");
}

// Importing the guard must never start an application or a test.
if (import.meta.main || process.argv[1] === fileURLToPath(import.meta.url)) {
	run().catch(() => finish(stage));
}

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

const root = process.cwd();
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
const tempDirs: string[] = [];

function createMockEnv(opts: {
	contextHost?: string;
	failOn?: string;
	hasContainer?: boolean;
	healthMode?: "ok" | "fail-live" | "fail-smoke";
	healthPort?: string;
	smokeId?: string;
}) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ancharr-upgrade-test-"));
	tempDirs.push(dir);
	const binDir = path.join(dir, "bin");
	mkdirSync(binDir, { recursive: true });
	const logFile = path.join(dir, "docker.log");
	const stateFile = path.join(dir, "running.state");
	const backupRoot = path.join(dir, "backups");
	const composeFile = path.join(dir, "compose.yaml");
	writeFileSync(composeFile, "services:\n  ancharr: {}\n");
	writeFileSync(
		stateFile,
		opts.hasContainer === false ? "stopped\n" : "running\n",
	);

	const dockerBin = path.join(binDir, "docker");
	const curlBin = path.join(binDir, "curl");
	const smokeId = opts.smokeId ?? "smoke_id_run_exact_1234";
	const contextHost = opts.contextHost ?? "unix:///var/run/docker.sock";
	const failOn = opts.failOn ?? "";
	const hasContainer = opts.hasContainer !== false ? "1" : "0";

	writeFileSync(
		dockerBin,
		`#!/usr/bin/env bash
set -euo pipefail
echo "IMG=\${ANCHARR_IMAGE:-} DATA=\${ANCHARR_DATA_VOLUME:-} KB=\${ANCHARR_KB_VOLUME:-} PORT=\${ANCHARR_PORT:-} URL=\${BETTER_AUTH_URL:-} | $*" >> "${logFile}"
fail_on="${failOn}"
case "$*" in
	*"context inspect"*)
		echo "${contextHost}"
		exit 0
		;;
	*"compose"*"ps -q --status running"*)
		if [[ "$fail_on" == "ps-running" ]]; then exit 1; fi
		if [[ "$(cat "${stateFile}")" == "running" ]]; then echo "cid_prev_1"; fi
		exit 0
		;;
	*"compose"*"ps -q"*)
		if [[ "$fail_on" == "ps" ]]; then exit 1; fi
		if [[ "${hasContainer}" == "1" ]]; then echo "cid_prev_1"; fi
		exit 0
		;;
	*"inspect --format {{.Image}}"*)
		echo "sha256:previmage111"
		exit 0
		;;
	*"image inspect --format {{.Id}}"*)
		echo "sha256:prevlocal222"
		exit 0
		;;
	*"inspect --format"*'Destination "/data"'*)
		echo "volume:ancharr_data"
		exit 0
		;;
	*"inspect --format"*'Destination "/kb"'*)
		echo "volume:ancharr_kb"
		exit 0
		;;
	*"compose"*"stop"*)
		if [[ "$fail_on" == "stop" ]]; then exit 1; fi
		if [[ "$fail_on" == "rb-stop" ]] && grep -q "volume create" "${logFile}"; then exit 1; fi
		echo "stopped" > "${stateFile}"
		exit 0
		;;
	*"compose"*"run"*"--entrypoint node"*)
		if [[ "$fail_on" == "backup" ]]; then exit 1; fi
		# With MOCK_DATA_DIR the real checkpoint script runs against that folder as /data.
		if [[ -n "\${MOCK_DATA_DIR:-}" ]]; then
			node -e "$(printf '%s' "\${@: -1}" | sed -e "s#/app/.output/server/package.json#${root}/package.json#g" -e "s#/data/#\${MOCK_DATA_DIR}/#g")"
		fi
		exit 0
		;;
	*"compose"*"run"*"tar -czf -"*)
		if [[ -n "\${MOCK_DATA_DIR:-}" && "$*" == *"-C /data ."* ]]; then
			tar -czf - -C "\${MOCK_DATA_DIR}" .
			exit 0
		fi
		printf 'mock-tar'
		exit 0
		;;
	*"compose"*"run"*"tar --no-overwrite-dir"*)
		if [[ "$fail_on" == "seed" ]]; then exit 1; fi
		cat >/dev/null
		exit 0
		;;
	*"volume create"*)
		if [[ "$fail_on" == "volume-create" ]]; then exit 1; fi
		echo "$3"
		exit 0
		;;
	*"compose"*"up -d"*)
		if [[ "$fail_on" == "up-candidate" && "\${ANCHARR_DATA_VOLUME:-}" == *"_v"* ]]; then
			exit 1
		fi
		echo "running" > "${stateFile}"
		exit 0
		;;
	"run -d "*)
		echo "${smokeId}"
		exit 0
		;;
	"image inspect "*)
		if [[ "$fail_on" == "rb-image" ]]; then exit 1; fi
		exit 0
		;;
	"volume inspect "*)
		if [[ "$fail_on" == "rb-data-vol" && "$*" == *"ancharr_data"* ]]; then exit 1; fi
		if [[ "$fail_on" == "rb-kb-vol" && "$*" == *"ancharr_kb"* ]]; then exit 1; fi
		exit 0
		;;
	"tag "*)
		if [[ "$fail_on" == "rb-tag" && "$2" == "sha256:previmage111" && "$3" == "ancharr:local" ]]; then exit 1; fi
		exit 0
		;;
	"build "*|"rm -f "*)
		exit 0
		;;
esac
exit 0
`,
	);
	chmodSync(dockerBin, 0o755);

	const healthMode = opts.healthMode ?? "ok";
	const livePort = opts.healthPort ?? "3077";
	writeFileSync(
		curlBin,
		`#!/usr/bin/env bash
set -euo pipefail
url="\${@: -1}"
if [[ "${healthMode}" == "fail-smoke" && "$url" == *":13077/"* ]]; then
	exit 22
fi
if [[ "${healthMode}" == "fail-live" && "$url" == *":${livePort}/"* ]]; then
	if ! grep -q "DATA=ancharr_data KB=ancharr_kb .* | compose -f ${composeFile} up -d" "${logFile}"; then
		exit 22
	fi
fi
printf '{"status":"ok"}'
`,
	);
	chmodSync(curlBin, 0o755);

	return { dir, binDir, logFile, backupRoot, composeFile, smokeId };
}

function runUpgrade(
	envInfo: ReturnType<typeof createMockEnv>,
	extraEnv: Record<string, string | undefined> = {},
	args: string[] = [],
) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${envInfo.binDir}:${process.env.PATH ?? ""}`,
		COMPOSE_FILE: envInfo.composeFile,
		BACKUP_ROOT: envInfo.backupRoot,
		HEALTH_TIMEOUT: "1",
		DOCKER_HOST: "",
	};
	for (const [k, v] of Object.entries(extraEnv)) {
		if (v === undefined) delete env[k];
		else env[k] = v;
	}
	return spawnSync(
		"bash",
		[path.join(root, "scripts/upgrade-local.sh"), ...args],
		{ encoding: "utf8", env },
	);
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("T011 Docker packaging contract", () => {
	it("builds a multi-stage Nitro Node 22 image with official pnpm 12 binary, frozen lockfile, non-root user, and /api/health", () => {
		const dockerfile = read("Dockerfile");
		expect(dockerfile).toMatch(
			/FROM ghcr\.io\/pnpm\/pnpm:\$\{PNPM_VERSION\} AS pnpm-bin/,
		);
		expect(dockerfile).not.toContain("corepack");
		expect(dockerfile).toMatch(/FROM node:\$\{NODE_VERSION\} AS base/);
		expect(dockerfile).toMatch(/FROM base AS deps/);
		expect(dockerfile).toMatch(/FROM deps AS builder/);
		expect(dockerfile).toMatch(/FROM node:\$\{NODE_VERSION\} AS runner/);
		expect(dockerfile).toContain("pnpm install --frozen-lockfile");
		expect(dockerfile).toContain("pnpm-workspace.yaml");
		expect(dockerfile).toContain(".npmrc");
		expect(dockerfile).toContain(
			"COPY --from=builder --chown=node:node /app/.output /app/.output",
		);
		expect(dockerfile).toContain(
			"COPY --chown=node:node LICENSE THIRD_PARTY_NOTICES.md /app/",
		);
		expect(dockerfile).toContain("USER node");
		expect(dockerfile).toContain("HEALTHCHECK");
		expect(dockerfile).toContain("/api/health");
		expect(dockerfile).toContain('CMD ["node", ".output/server/index.mjs"]');

		const healthMatch = dockerfile.match(/HEALTHCHECK[\s\S]*?CMD (\[[^\n]+\])/);
		expect(healthMatch).not.toBeNull();
		const healthCmd = JSON.parse(healthMatch?.[1] ?? "[]") as string[];
		expect(healthCmd[0]).toBe("node");
		expect(healthCmd[1]).toBe("-e");
		expect(healthCmd[2]).toContain("/api/health");

		const cmdMatch = dockerfile.match(/^CMD (\[[^\n]+\])$/m);
		expect(cmdMatch).not.toBeNull();
		expect(JSON.parse(cmdMatch?.[1] ?? "[]")).toEqual([
			"node",
			".output/server/index.mjs",
		]);

		const runnerStage =
			dockerfile.split(/FROM node:\$\{NODE_VERSION\} AS runner/)[1] ?? "";
		expect(runnerStage).not.toMatch(/\b(python3|g\+\+|make)\b/);
	});

	it("vendors the akb-core tarball package.json names, matching vendor/SHA256SUMS", () => {
		const [sum, name] = read("vendor/SHA256SUMS").trim().split(/\s+/);
		const tarball = readFileSync(path.join(root, "vendor", name));
		expect(createHash("sha256").update(tarball).digest("hex")).toBe(sum);
		expect(JSON.parse(read("package.json")).dependencies["akb-core"]).toBe(
			`file:vendor/${name}`,
		);
	});

	it("uses a strict allowlist .dockerignore that blocks secrets, local state, and tests", () => {
		const lines = read(".dockerignore")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && !line.startsWith("#"));

		expect(lines[0]).toBe("*");
		expect(lines).toContain("!package.json");
		expect(lines).toContain("!pnpm-lock.yaml");
		expect(lines).toContain("!pnpm-workspace.yaml");
		expect(lines).toContain("!.npmrc");
		expect(lines).toContain("!LICENSE");
		expect(lines).toContain("!THIRD_PARTY_NOTICES.md");
		expect(lines).toContain("!src/**");
		expect(lines).toContain("!public/**");
		expect(lines).toContain("public/drizzle.svg");
		expect(lines).toContain("src/**/*.test.ts");
		expect(lines).toContain("src/lib/test-auth.ts");

		const allowed = lines.filter((line) => line.startsWith("!"));
		for (const forbidden of [
			".env",
			".env.local",
			"data",
			"kb/local",
			".git",
			".cleo",
			"mockups",
			"node_modules",
			".output",
		]) {
			expect(allowed.some((entry) => entry.includes(forbidden))).toBe(false);
		}
	});

	it("publishes loopback-only ports, synced BETTER_AUTH_URL default, and versionable named volumes in compose.yaml", () => {
		const compose = read("compose.yaml");
		expect(compose).toMatch(/"127\.0\.0\.1:\$\{ANCHARR_PORT:-3077\}:3077"/);
		expect(compose).toMatch(
			/BETTER_AUTH_URL: \$\{BETTER_AUTH_URL:-http:\/\/localhost:\$\{ANCHARR_PORT:-3077\}\}/,
		);
		expect(compose).not.toMatch(/["']0\.0\.0\.0:/);
		expect(compose).toContain("read_only: true");
		expect(compose).toContain("- ALL");
		expect(compose).toContain("no-new-privileges:true");
		expect(compose).toMatch(/name: \$\{ANCHARR_DATA_VOLUME:-ancharr_data\}/);
		expect(compose).toMatch(/name: \$\{ANCHARR_KB_VOLUME:-ancharr_kb\}/);
		expect(compose).toMatch(/VAPID_PUBLIC_KEY: \$\{VAPID_PUBLIC_KEY:-\}/);
		expect(compose).toMatch(/VAPID_PRIVATE_KEY: \$\{VAPID_PRIVATE_KEY:-\}/);
		expect(compose).toMatch(/VAPID_SUBJECT: \$\{VAPID_SUBJECT:-\}/);
		// No model is preselected: an unset provider is not an owner choice.
		expect(compose).toMatch(/ANCHARR_AI_PROVIDER: \$\{ANCHARR_AI_PROVIDER:-\}/);
		expect(compose).toMatch(/ANCHARR_AI_MODEL: \$\{ANCHARR_AI_MODEL:-\}/);
		expect(read(".env.example")).not.toMatch(
			/^ANCHARR_AI_(PROVIDER|MODEL)=\S/m,
		);
		expect(compose).toContain("/api/health");
		expect(compose).not.toContain("network_mode: host");
		expect(compose).not.toContain("privileged: true");
	});

	it("avoids destructive rm on volumes, never prints container logs or .setup-code, and isolates smoke checks in scripts/upgrade-local.sh", () => {
		const script = read("scripts/upgrade-local.sh");
		expect(script).toContain("./data/backups/ancharr");
		expect(script).not.toMatch(/\bdocker\s+logs\b/);
		expect(script).not.toMatch(/\bcompose\s+logs\b/);
		expect(script).not.toContain(".setup-code");
		expect(script).toContain("--tmpfs /data:");
		expect(script).toContain("--tmpfs /kb:");
		expect(script).not.toMatch(/find \/data|find \/kb|rm -rf.*\/data/);
	});
});

describe("T011 upgrade-local.sh mock-Docker safety and rollback paths", () => {
	it("fails closed on non-local DOCKER_HOST or non-local Docker context", () => {
		const env1 = createMockEnv({});
		const res1 = runUpgrade(env1, { DOCKER_HOST: "ssh://nas.example" });
		expect(res1.status).not.toBe(0);
		expect(res1.stderr).toContain("Refusing non-local DOCKER_HOST");

		const env2 = createMockEnv({ contextHost: "tcp://10.7.64.20:2375" });
		const res2 = runUpgrade(env2);
		expect(res2.status).not.toBe(0);
		expect(res2.stderr).toContain("Refusing non-local Docker context");
	});

	it("fails closed when ANCHARR_PORT and localhost BETTER_AUTH_URL disagree or use an IP", () => {
		const env = createMockEnv({});
		const mismatch = runUpgrade(env, {
			ANCHARR_PORT: "4077",
			BETTER_AUTH_URL: "http://localhost:3077",
		});
		expect(mismatch.status).not.toBe(0);
		expect(mismatch.stderr).toContain("must match ANCHARR_PORT");

		const ipUrl = runUpgrade(env, {
			BETTER_AUTH_URL: "http://127.0.0.1:3077",
		});
		expect(ipUrl.status).not.toBe(0);
		expect(ipUrl.stderr).toContain("never an IP address");
	});

	it("fails closed if compose stop fails without entering backup or cutover", () => {
		const env = createMockEnv({ failOn: "stop" });
		const res = runUpgrade(env);
		expect(res.status).not.toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).not.toContain("volume create");
		expect(log).not.toContain("up -d");
	});

	it("captures previous image ID before build/tag changes and loads active-volumes.env on a second run", () => {
		const env = createMockEnv({ hasContainer: false, healthPort: "4077" });
		mkdirSync(env.backupRoot, { recursive: true });
		writeFileSync(
			path.join(env.backupRoot, "active-volumes.env"),
			"ANCHARR_DATA_VOLUME=ancharr_data_v20260101T000000Z\nANCHARR_KB_VOLUME=ancharr_kb_v20260101T000000Z\nANCHARR_PORT=4077\nBETTER_AUTH_URL=http://localhost:4077\n",
		);
		const res = runUpgrade(env, {
			ANCHARR_PORT: undefined,
			BETTER_AUTH_URL: undefined,
			ANCHARR_DATA_VOLUME: undefined,
			ANCHARR_KB_VOLUME: undefined,
		});
		expect(res.status).toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		const inspectIdx = log.indexOf(
			"| image inspect --format {{.Id}} ancharr:local",
		);
		const pinTagIdx = log.indexOf(
			"| tag sha256:prevlocal222 ancharr:rollback-",
		);
		const buildIdx = log.indexOf("| build -t ancharr:candidate-");
		const promoteIdx = log.indexOf("| tag ancharr:candidate-");
		expect(inspectIdx).toBeGreaterThan(-1);
		expect(pinTagIdx).toBeGreaterThan(inspectIdx);
		expect(buildIdx).toBeGreaterThan(pinTagIdx);
		expect(promoteIdx).toBeGreaterThan(buildIdx);
		// Second run reads promoted volumes and effective port/URL from active-volumes.env
		expect(log).toContain(
			"DATA=ancharr_data_v20260101T000000Z KB=ancharr_kb_v20260101T000000Z PORT=4077 URL=http://localhost:4077",
		);
		const activeEnv = readFileSync(
			path.join(env.backupRoot, "active-volumes.env"),
			"utf8",
		);
		expect(activeEnv).toContain("ANCHARR_PORT=4077");
		expect(activeEnv).toContain("BETTER_AUTH_URL=http://localhost:4077");
	});

	it("preserves effective config and valid backup files on manual rollback using --pull never", () => {
		const env = createMockEnv({ healthPort: "4077" });
		const first = runUpgrade(env, {
			ANCHARR_PORT: "4077",
			BETTER_AUTH_URL: "http://localhost:4077",
		});
		expect(first.status).toBe(0);
		const backupName = readdirSync(env.backupRoot).find(
			(name) => !name.endsWith(".env"),
		);
		expect(backupName).toBeDefined();
		const backupDir = path.join(env.backupRoot, backupName ?? "");

		const rb = runUpgrade(
			env,
			{ ANCHARR_PORT: undefined, BETTER_AUTH_URL: undefined },
			["rollback", backupDir],
		);
		expect(rb.status).toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain(
			`DATA=ancharr_data KB=ancharr_kb PORT=4077 URL=http://localhost:4077 | compose -f ${env.composeFile} up -d --no-build --pull never ancharr`,
		);
		expect(existsSync(path.join(backupDir, "data.tar.gz"))).toBe(true);
		expect(existsSync(path.join(backupDir, "kb.tar.gz"))).toBe(true);
		expect(existsSync(path.join(backupDir, "rollback.env"))).toBe(true);
		const activeEnv = readFileSync(
			path.join(env.backupRoot, "active-volumes.env"),
			"utf8",
		);
		expect(activeEnv).toContain("ANCHARR_DATA_VOLUME=ancharr_data");
		expect(activeEnv).toContain("ANCHARR_PORT=4077");
		expect(activeEnv).toContain("BETTER_AUTH_URL=http://localhost:4077");
	});

	it("backs up akb.db with ancharr.db, checkpointing writes still in its WAL", () => {
		const env = createMockEnv({});
		const data = path.join(env.dir, "data");
		mkdirSync(data);
		const main = new Database(path.join(data, "ancharr.db"));
		main.exec("CREATE TABLE t (v TEXT)");
		main.close();
		// A live connection with autocheckpoint off leaves the row only in akb.db-wal.
		const akb = new Database(path.join(data, "akb.db"));
		akb.pragma("journal_mode = WAL");
		akb.pragma("wal_autocheckpoint = 0");
		akb.exec(
			"CREATE TABLE akb_entry (key TEXT); INSERT INTO akb_entry VALUES ('host.nas')",
		);
		try {
			expect(runUpgrade(env, { MOCK_DATA_DIR: data }).status).toBe(0);
		} finally {
			akb.close();
		}
		const backupName = readdirSync(env.backupRoot).find(
			(name) => !name.endsWith(".env"),
		);
		const archive = path.join(env.backupRoot, backupName ?? "", "data.tar.gz");
		const listing = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
		expect(listing.stdout.split("\n")).toEqual(
			expect.arrayContaining(["./ancharr.db", "./akb.db"]),
		);
		const restored = path.join(env.dir, "restored");
		mkdirSync(restored);
		spawnSync("tar", ["-xzf", archive, "-C", restored, "./akb.db"]);
		const copy = new Database(path.join(restored, "akb.db"), {
			readonly: true,
		});
		expect(copy.prepare("SELECT key FROM akb_entry").all()).toEqual([
			{ key: "host.nas" },
		]);
		copy.close();
	});

	it("warns about an unreadable akb.db and still upgrades, since Ancharr rebuilds it", () => {
		const env = createMockEnv({});
		const data = path.join(env.dir, "data");
		mkdirSync(data);
		new Database(path.join(data, "ancharr.db")).close();
		writeFileSync(path.join(data, "akb.db"), "not a database");
		const res = runUpgrade(env, { MOCK_DATA_DIR: data });
		expect(res.status).toBe(0);
		expect(res.stderr).toContain(
			"akb.db failed its check; Ancharr rebuilds it on start",
		);
	});

	it("restores prior service on intact original volumes with --pull never if stopped-state backup or candidate up fails", () => {
		for (const failOn of ["backup", "up-candidate"]) {
			const env = createMockEnv({ failOn });
			const res = runUpgrade(env);
			expect(res.status).not.toBe(0);
			const log = readFileSync(env.logFile, "utf8");
			expect(log).toContain(
				`DATA=ancharr_data KB=ancharr_kb PORT=3077 URL=http://localhost:3077 | compose -f ${env.composeFile} up -d --no-build --pull never ancharr`,
			);
			expect(log).not.toContain("logs");
		}
	});

	it("aborts before stopping live service and removes only the captured smoke ID if smoke health fails", () => {
		const env = createMockEnv({
			healthMode: "fail-smoke",
			smokeId: "cid_smoke_abort_4444",
		});
		const res = runUpgrade(env);
		expect(res.status).not.toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain("| rm -f cid_smoke_abort_4444");
		expect(log).not.toContain(" stop ");
		expect(log).not.toContain("volume create");
	});

	it("rolls back to intact original volumes on candidate health failure and cleans only captured smoke ID", () => {
		const env = createMockEnv({
			healthMode: "fail-live",
			smokeId: "cid_owned_smoke_9876",
		});
		const res = runUpgrade(env);
		expect(res.status).not.toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain("| rm -f cid_owned_smoke_9876");
		expect(log).toContain("volume create ancharr_data_v");
		expect(log).toContain("volume create ancharr_kb_v");
		expect(log).toContain(
			`DATA=ancharr_data KB=ancharr_kb PORT=3077 URL=http://localhost:3077 | compose -f ${env.composeFile} up -d --no-build --pull never ancharr`,
		);
		expect(log).not.toContain("logs");
	});

	it("preflights image and both original volumes before stopping on manual rollback and keeps active-volumes.env intact", () => {
		for (const failOn of ["rb-image", "rb-data-vol", "rb-kb-vol"]) {
			const env = createMockEnv({ failOn });
			const backupDir = path.join(env.backupRoot, "20260101T000000Z");
			mkdirSync(backupDir, { recursive: true });
			writeFileSync(
				path.join(backupDir, "rollback.env"),
				"PREV_IMAGE=ancharr:rollback-20260101T000000Z\nPREV_IMAGE_ID=sha256:previmage111\nPREV_DATA_VOLUME=ancharr_data\nPREV_KB_VOLUME=ancharr_kb\nANCHARR_PORT=3077\nBETTER_AUTH_URL=http://localhost:3077\n",
			);
			const initialActive =
				"ANCHARR_DATA_VOLUME=ancharr_data_v20260102T000000Z\nANCHARR_KB_VOLUME=ancharr_kb_v20260102T000000Z\nANCHARR_PORT=3077\nBETTER_AUTH_URL=http://localhost:3077\n";
			writeFileSync(
				path.join(env.backupRoot, "active-volumes.env"),
				initialActive,
			);

			const res = runUpgrade(env, {}, ["rollback", backupDir]);
			expect(res.status).not.toBe(0);
			const log = readFileSync(env.logFile, "utf8");
			expect(log).not.toContain(" stop ");
			expect(log).not.toContain("| tag ");
			expect(log).not.toContain("up -d");
			expect(
				readFileSync(path.join(env.backupRoot, "active-volumes.env"), "utf8"),
			).toBe(initialActive);
		}
	});

	it.each([
		"rb-image",
		"rb-data-vol",
		"rb-kb-vol",
		"rb-stop",
		"rb-tag",
	])("aborts automatic rollback immediately without running up or overwriting active-volumes.env when %s fails", (failOn) => {
		const env = createMockEnv({ failOn, healthMode: "fail-live" });
		mkdirSync(env.backupRoot, { recursive: true });
		const initialActive =
			"ANCHARR_DATA_VOLUME=ancharr_data_prev\nANCHARR_KB_VOLUME=ancharr_kb_prev\nANCHARR_PORT=3077\nBETTER_AUTH_URL=http://localhost:3077\n";
		writeFileSync(
			path.join(env.backupRoot, "active-volumes.env"),
			initialActive,
		);

		const res = runUpgrade(env);
		expect(res.status).not.toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).not.toContain(
			`DATA=ancharr_data KB=ancharr_kb PORT=3077 URL=http://localhost:3077 | compose -f ${env.composeFile} up -d`,
		);
		expect(
			readFileSync(path.join(env.backupRoot, "active-volumes.env"), "utf8"),
		).toBe(initialActive);
	});

	it("scopes candidate and rollback tags to custom registry:port repo and persists ANCHARR_IMAGE", () => {
		const tagged = "registry.example.test:5000/team/ancharr:qa";
		const repo = "registry.example.test:5000/team/ancharr";
		const env = createMockEnv({});

		const res = runUpgrade(env, { ANCHARR_IMAGE: tagged });
		expect(res.status).toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain(`-t ${repo}:candidate-`);
		expect(log).toContain(`tag sha256:previmage111 ${repo}:rollback-`);
		expect(log).not.toMatch(/(?:^|\s)ancharr:(?:candidate|rollback)-/);

		const activeEnv = readFileSync(
			path.join(env.backupRoot, "active-volumes.env"),
			"utf8",
		);
		expect(activeEnv).toContain(`ANCHARR_IMAGE=${tagged}`);
		const backupName = readdirSync(env.backupRoot).find(
			(name) => !name.endsWith(".env"),
		);
		expect(backupName).toBeDefined();
		const rollbackEnv = readFileSync(
			path.join(env.backupRoot, backupName ?? "", "rollback.env"),
			"utf8",
		);
		expect(rollbackEnv).toContain(`ANCHARR_IMAGE=${tagged}`);
	});

	it("reloads saved custom ANCHARR_IMAGE from active-volumes.env when unset", () => {
		const tagged = "registry.example.test:5000/team/ancharr:qa";
		const repo = "registry.example.test:5000/team/ancharr";
		const env = createMockEnv({ hasContainer: false });
		mkdirSync(env.backupRoot, { recursive: true });
		writeFileSync(
			path.join(env.backupRoot, "active-volumes.env"),
			`ANCHARR_IMAGE=${tagged}\nANCHARR_DATA_VOLUME=ancharr_data_v20260101T000000Z\nANCHARR_KB_VOLUME=ancharr_kb_v20260101T000000Z\nANCHARR_PORT=3077\nBETTER_AUTH_URL=http://localhost:3077\n`,
		);

		const res = runUpgrade(env, { ANCHARR_IMAGE: undefined });
		expect(res.status).toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain(`-t ${repo}:candidate-`);
		expect(log).toContain(`tag ${repo}:candidate-`);
		expect(log).toContain(` ${tagged}`);
		expect(log).not.toMatch(/(?:^|\s)ancharr:(?:candidate|rollback)-/);
	});

	it("preserves registry port for untagged custom ANCHARR_IMAGE references", () => {
		const untagged = "registry.example.test:5000/team/ancharr";
		const env = createMockEnv({});

		const res = runUpgrade(env, { ANCHARR_IMAGE: untagged });
		expect(res.status).toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain(`-t ${untagged}:candidate-`);
		expect(log).toContain(`tag sha256:previmage111 ${untagged}:rollback-`);
		expect(log).not.toMatch(/(?:^|\s)ancharr:(?:candidate|rollback)-/);
	});

	it("restores saved ANCHARR_IMAGE on manual rollback when unset", () => {
		const tagged = "registry.example.test:5000/team/ancharr:qa";
		const env = createMockEnv({});
		const backupDir = path.join(env.backupRoot, "20260101T000000Z");
		mkdirSync(backupDir, { recursive: true });
		writeFileSync(
			path.join(backupDir, "rollback.env"),
			`ANCHARR_IMAGE=${tagged}\nPREV_IMAGE=registry.example.test:5000/team/ancharr:rollback-20260101T000000Z\nPREV_IMAGE_ID=sha256:previmage111\nPREV_DATA_VOLUME=ancharr_data\nPREV_KB_VOLUME=ancharr_kb\nANCHARR_PORT=3077\nBETTER_AUTH_URL=http://localhost:3077\n`,
		);

		const res = runUpgrade(env, { ANCHARR_IMAGE: undefined }, [
			"rollback",
			backupDir,
		]);
		expect(res.status).toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain(`| tag sha256:previmage111 ${tagged}`);
		expect(log).toContain(`IMG=${tagged} `);
		expect(
			readFileSync(path.join(env.backupRoot, "active-volumes.env"), "utf8"),
		).toContain(`ANCHARR_IMAGE=${tagged}`);
	});

	it("honors and persists explicit ANCHARR_IMAGE override on manual rollback", () => {
		const overrideImg = "override.example.test:5000/team/ancharr:pinned";
		const env = createMockEnv({});
		const backupDir = path.join(env.backupRoot, "20260101T000000Z");
		mkdirSync(backupDir, { recursive: true });
		writeFileSync(
			path.join(backupDir, "rollback.env"),
			"ANCHARR_IMAGE=registry.example.test:5000/team/ancharr:qa\nPREV_IMAGE=registry.example.test:5000/team/ancharr:rollback-20260101T000000Z\nPREV_IMAGE_ID=sha256:previmage111\nPREV_DATA_VOLUME=ancharr_data\nPREV_KB_VOLUME=ancharr_kb\nANCHARR_PORT=3077\nBETTER_AUTH_URL=http://localhost:3077\n",
		);

		const res = runUpgrade(env, { ANCHARR_IMAGE: overrideImg }, [
			"rollback",
			backupDir,
		]);
		expect(res.status).toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain(`| tag sha256:previmage111 ${overrideImg}`);
		expect(log).toContain(`IMG=${overrideImg} `);
		expect(
			readFileSync(path.join(env.backupRoot, "active-volumes.env"), "utf8"),
		).toContain(`ANCHARR_IMAGE=${overrideImg}`);
	});

	it.each([
		["empty string", ""],
		["whitespace", "registry.example.test:5000/team/ancharr :qa"],
		[
			"digest ref",
			`registry.example.test:5000/team/ancharr@sha256:${"a".repeat(64)}`,
		],
	])("rejects invalid ANCHARR_IMAGE (%s) on upgrade before touching Docker without echoing input", (_label, badImage) => {
		const env = createMockEnv({});
		const res = runUpgrade(env, { ANCHARR_IMAGE: badImage });
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("Unsupported ANCHARR_IMAGE");
		if (badImage.length > 0) {
			expect(res.stderr).not.toContain(badImage);
		}
		expect(existsSync(env.logFile)).toBe(false);
	});

	it.each([
		["empty string", ""],
		["whitespace", "registry.example.test:5000/team/ancharr :qa"],
		[
			"digest ref",
			`registry.example.test:5000/team/ancharr@sha256:${"a".repeat(64)}`,
		],
	])("rejects invalid ANCHARR_IMAGE (%s) on manual rollback before stop/tag/up without echoing input", (_label, badImage) => {
		const env = createMockEnv({});
		const backupDir = path.join(env.backupRoot, "20260101T000000Z");
		mkdirSync(backupDir, { recursive: true });
		writeFileSync(
			path.join(backupDir, "rollback.env"),
			"ANCHARR_IMAGE=registry.example.test:5000/team/ancharr:qa\nPREV_IMAGE=registry.example.test:5000/team/ancharr:rollback-20260101T000000Z\nPREV_IMAGE_ID=sha256:previmage111\nPREV_DATA_VOLUME=ancharr_data\nPREV_KB_VOLUME=ancharr_kb\nANCHARR_PORT=3077\nBETTER_AUTH_URL=http://localhost:3077\n",
		);

		const res = runUpgrade(env, { ANCHARR_IMAGE: badImage }, [
			"rollback",
			backupDir,
		]);
		expect(res.status).not.toBe(0);
		expect(res.stderr).toContain("Unsupported ANCHARR_IMAGE");
		if (badImage.length > 0) {
			expect(res.stderr).not.toContain(badImage);
		}
		const log = existsSync(env.logFile)
			? readFileSync(env.logFile, "utf8")
			: "";
		expect(log).not.toContain(" stop ");
		expect(log).not.toContain("| tag ");
		expect(log).not.toContain("up -d");
	});

	it("does not abort under set -e when explicit BETTER_AUTH_URL matches the final line of active-volumes.env", () => {
		const tagged = "registry.example.test:5000/team/ancharr:qa";
		const env = createMockEnv({ healthPort: "4677" });
		mkdirSync(env.backupRoot, { recursive: true });
		writeFileSync(
			path.join(env.backupRoot, "active-volumes.env"),
			`ANCHARR_IMAGE=${tagged}\nANCHARR_DATA_VOLUME=ancharr_data_v20260101T000000Z\nANCHARR_KB_VOLUME=ancharr_kb_v20260101T000000Z\nANCHARR_PORT=4677\nBETTER_AUTH_URL=http://localhost:4677\n`,
		);

		const res = runUpgrade(env, {
			ANCHARR_IMAGE: tagged,
			ANCHARR_PORT: "4677",
			BETTER_AUTH_URL: "http://localhost:4677",
		});
		expect(res.status).toBe(0);
	});

	it("does not abort under set -e when explicit BETTER_AUTH_URL is passed on manual rollback", () => {
		const tagged = "registry.example.test:5000/team/ancharr:qa";
		const env = createMockEnv({ healthPort: "4677" });
		const backupDir = path.join(env.backupRoot, "20260101T000000Z");
		mkdirSync(backupDir, { recursive: true });
		writeFileSync(
			path.join(backupDir, "rollback.env"),
			`ANCHARR_IMAGE=${tagged}\nPREV_IMAGE=registry.example.test:5000/team/ancharr:rollback-20260101T000000Z\nPREV_IMAGE_ID=sha256:previmage111\nPREV_DATA_VOLUME=ancharr_data\nPREV_KB_VOLUME=ancharr_kb\nANCHARR_PORT=4677\nBETTER_AUTH_URL=http://localhost:4677\n`,
		);

		const res = runUpgrade(
			env,
			{
				ANCHARR_IMAGE: tagged,
				ANCHARR_PORT: "4677",
				BETTER_AUTH_URL: "http://localhost:4677",
			},
			["rollback", backupDir],
		);
		expect(res.status).toBe(0);
		expect(readFileSync(env.logFile, "utf8")).toContain(
			`PORT=4677 URL=http://localhost:4677 | compose -f ${env.composeFile} up -d --no-build --pull never ancharr`,
		);
	});
});

it("T011 start.mjs resolves .env.local and data paths from the app root, not the launch folder", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ancharr-start-test-"));
	tempDirs.push(dir);
	const app = path.join(dir, "app");
	const away = path.join(dir, "elsewhere");
	mkdirSync(path.join(app, "scripts"), { recursive: true });
	mkdirSync(path.join(app, ".output/server"), { recursive: true });
	mkdirSync(away);
	writeFileSync(path.join(app, "scripts/start.mjs"), read("scripts/start.mjs"));
	// Stands in for the built server: reports where the real one would open its files.
	writeFileSync(
		path.join(app, ".output/server/index.mjs"),
		'import path from "node:path"; console.log(JSON.stringify({ cwd: process.cwd(), db: path.resolve(process.env.DATABASE_URL || "./data/ancharr.db"), kb: path.resolve(process.env.ANCHARR_KB_DIR || "./kb/local"), from: process.env.SMOKE_FROM }));\n',
	);
	writeFileSync(
		path.join(app, ".env.local"),
		"SMOKE_FROM=app\nANCHARR_KB_DIR=./kb/from-env\n",
	);
	writeFileSync(
		path.join(away, ".env.local"),
		"SMOKE_FROM=decoy\nDATABASE_URL=./decoy.db\n",
	);
	const start = (env: Record<string, string> = {}) => {
		const res = spawnSync(
			process.execPath,
			[path.join(app, "scripts/start.mjs")],
			{
				cwd: away,
				encoding: "utf8",
				env: { PATH: process.env.PATH ?? "", HOME: dir, ...env },
			},
		);
		expect(res.status).toBe(0);
		return JSON.parse(res.stdout);
	};
	const real = (p: string) => path.join(realpathSync(app), p);

	expect(start()).toEqual({
		cwd: realpathSync(app),
		db: real("data/ancharr.db"),
		kb: real("kb/from-env"),
		from: "app",
	});
	const shellDb = path.join(dir, "shell", "hub.db");
	expect(
		start({ DATABASE_URL: shellDb, ANCHARR_KB_DIR: "./mine-kb" }),
	).toMatchObject({
		db: shellDb,
		kb: path.join(realpathSync(away), "mine-kb"),
	});
});

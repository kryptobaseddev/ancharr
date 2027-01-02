import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
	activeGeneration,
	createGeneration,
	GenerationProblem,
} from "../kb/akb/activation.server";
import { noteFailure } from "../kb/akb/failure-note.server";
import { ImportFailure } from "../kb/akb/import-previous.server";
import type { KnowledgeArchive } from "../kb/archive";

const root = process.cwd();
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
const tempDirs: string[] = [];

it("promises approval in the README only where Ancharr always waits for it", () => {
	const readme = read("README.md");
	const line = (start: string) =>
		readme.split("\n").find((text) => text.startsWith(start)) ?? "";
	for (const start of ["- **Hub AI** uses", "- **Hub AI only"]) {
		expect(line(start), start).toMatch(/setup run/i);
		expect(line(start), start).toMatch(/saves what it finds/);
	}
	expect(line("- **Hub AI** uses")).toMatch(/background.*unconfirmed records/);
	expect(readme).not.toContain("Hub AI changes nothing by itself");
	expect(line("**Whole-home checkup**")).toContain("under **Review**");
	expect(line("In **Hub AI**, refresh activity")).toContain("30 minutes");
});

function createMockEnv(opts: {
	contextHost?: string;
	failOn?: string;
	hasContainer?: boolean;
	healthMode?: "ok" | "fail-live" | "fail-smoke" | "no-knowledge";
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
	"run --rm "*":/data:ro --entrypoint sh "*)
		if [[ "$fail_on" == "read-hangs" ]]; then exec sleep 60; fi
		# With a folder the real command reads it as the candidate volume.
		data="\${MOCK_CANDIDATE_DIR:-\${MOCK_DATA_DIR:-}}"
		if [[ -z "$data" ]]; then exit 1; fi
		sh -c "$(printf '%s' "\${@: -1}" | sed -e "s#/data/#$data/#g")"
		exit $?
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
		if [[ -n "\${MOCK_CANDIDATE_DIR:-}" && "$*" == *"-C /data"* ]]; then
			sh -c "$(printf '%s' "\${@: -1}" | sed -e "s#/data#\${MOCK_CANDIDATE_DIR}#g" -e "s#--no-overwrite-dir##")"
			exit $?
		fi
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
echo "curl $url" >> "${logFile}"
if [[ "${healthMode}" == "fail-smoke" && "$url" == *":13077/"* ]]; then
	exit 22
fi
if [[ "${healthMode}" == "fail-live" && "$url" == *":${livePort}/"* ]]; then
	if ! grep -q "DATA=ancharr_data KB=ancharr_kb .* | compose -f ${composeFile} up -d" "${logFile}"; then
		exit 22
	fi
fi
# The version before 0.4 is back on its original volumes and does not report knowledge.
if grep -q "DATA=ancharr_data KB=ancharr_kb .* | compose -f ${composeFile} up -d" "${logFile}"; then
	printf '{"status":"ok"}'
elif [[ "${healthMode}" == "no-knowledge" && "$url" == *":${livePort}/"* ]]; then
	printf '{"status":"ok","knowledge":"unavailable"}'
else
	printf '{"status":"ok","knowledge":"ready"}'
fi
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
		{ cwd: envInfo.dir, encoding: "utf8", env },
	);
}

async function activeVolume() {
	const env = createMockEnv({});
	const data = path.join(env.dir, "data");
	mkdirSync(data);
	const dbPath = path.join(data, "ancharr.db");
	const main = new Database(dbPath);
	main.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY)");
	const source: KnowledgeArchive = {
		version: 1,
		inventory: { owner: "Private fixture" },
		facts: [],
	};
	await createGeneration(dbPath, main, source);
	main.close();
	return { env, data, dbPath, primary: path.join(data, "akb-primary.db") };
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		// A reader that was cut off may still be writing its last file.
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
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

	it("T037 the HTTP discovery shortcut only forwards to the configured HTTPS sign-in address", () => {
		const script = read("scripts/enable-lan-discovery.sh");
		expect(script).toContain("new URL(process.env.BETTER_AUTH_URL).origin");
		expect(script).toContain("[[ $origin =~ ^https://");
		const server = script.match(/<<NGINX\n([\s\S]*?)\nNGINX\n/)?.[1] ?? "";
		expect(server).toContain("listen 80;");
		expect(server).toContain("return 302 $origin/;");
		expect(server).toContain("{ return 403; }");
		expect(server).not.toMatch(/proxy_pass|listen 443|ssl_/);
	});

	it("vendors every tarball package.json names, matching vendor/SHA256SUMS", () => {
		const names = read("vendor/SHA256SUMS")
			.trim()
			.split("\n")
			.map((line) => {
				const [sum, name] = line.split(/\s+/);
				const tarball = readFileSync(path.join(root, "vendor", name));
				expect(createHash("sha256").update(tarball).digest("hex")).toBe(sum);
				return `file:vendor/${name}`;
			});
		const { dependencies } = JSON.parse(read("package.json"));
		expect(names.sort()).toEqual(
			[
				dependencies["@cleocode/akb-core"],
				dependencies["@kryptobaseddev/relay-ui"],
			].sort(),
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

	it("publishes a configured local port and synced BETTER_AUTH_URL with versionable volumes in compose.yaml", () => {
		const compose = read("compose.yaml");
		expect(compose).toMatch(
			/"\$\{ANCHARR_BIND_ADDRESS:-127\.0\.0\.1\}:\$\{ANCHARR_PORT:-3077\}:3077"/,
		);
		expect(compose).toMatch(
			/ANCHARR_BIND_ADDRESS: \$\{ANCHARR_BIND_ADDRESS:-127\.0\.0\.1\}/,
		);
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

	it.each([
		['BETTER_AUTH_URL="https://hub.example.test"', "no final newline"],
		["BETTER_AUTH_URL='https://hub.example.test' \r\n", "Windows line end"],
	])("reads the address from .env with %s (%s)", (line) => {
		const env = createMockEnv({ hasContainer: false });
		writeFileSync(path.join(env.dir, ".env"), `ANCHARR_PORT=3077\n${line}`);
		const res = runUpgrade(
			env,
			{ ANCHARR_PORT: undefined, BETTER_AUTH_URL: undefined },
			["--dry-run"],
		);
		expect(res.status, res.stderr).toBe(0);
		expect(res.stdout + res.stderr).toContain("https://hub.example.test");
	});

	it("loads a first-install LAN bind from .env and checks health on that address", () => {
		const env = createMockEnv({});
		writeFileSync(
			path.join(env.dir, ".env"),
			"ANCHARR_BIND_ADDRESS=10.20.30.5\nANCHARR_PORT=3077\nBETTER_AUTH_URL=http://localhost:3077\n",
		);
		const result = runUpgrade(env, { ANCHARR_BIND_ADDRESS: undefined });
		expect(result.status, result.stderr).toBe(0);
		const log = readFileSync(env.logFile, "utf8");
		expect(log).toContain("curl http://10.20.30.5:3077/api/health");
		const activeEnv = readFileSync(
			path.join(env.backupRoot, "active-volumes.env"),
			"utf8",
		);
		expect(activeEnv).toContain("ANCHARR_BIND_ADDRESS=10.20.30.5");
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

	it("checkpoints an active generation so restoring the two main files preserves committed WAL data", async () => {
		const { env, data, dbPath, primary } = await activeVolume();
		const kb = new Database(primary, { fileMustExist: true });
		kb.pragma("journal_mode=WAL");
		kb.pragma("wal_autocheckpoint=0");
		kb.exec("CREATE TABLE restore_proof (id INTEGER PRIMARY KEY)");
		kb.pragma("wal_checkpoint(TRUNCATE)");
		const before = readFileSync(primary);
		try {
			kb.exec("INSERT INTO restore_proof VALUES (42)");
			expect(readFileSync(primary)).toEqual(before);
			expect(lstatSync(`${primary}-wal`).size).toBeGreaterThan(0);
			const result = runUpgrade(env, { MOCK_DATA_DIR: data });
			expect(result.status, result.stderr).toBe(0);
			expect(lstatSync(`${primary}-wal`).size).toBe(0);
		} finally {
			kb.close();
		}
		const name = readdirSync(env.backupRoot).find(
			(entry) => !entry.endsWith(".env"),
		);
		const tar = path.join(env.backupRoot, name ?? "", "data.tar.gz");
		const restored = path.join(env.dir, "restored");
		mkdirSync(restored);
		expect(
			spawnSync("tar", [
				"-xzf",
				tar,
				"-C",
				restored,
				"./ancharr.db",
				"./akb-primary.db",
			]).status,
		).toBe(0);
		const digest = (file: string) => {
			const main = new Database(file, { fileMustExist: true });
			try {
				return activeGeneration(file, main)?.digest;
			} finally {
				main.close();
			}
		};
		expect(digest(path.join(restored, "ancharr.db"))).toBe(digest(dbPath));
		expect(digest(dbPath)).toMatch(/^[a-f0-9]{64}$/);
		const copy = new Database(path.join(restored, "akb-primary.db"), {
			readonly: true,
			fileMustExist: true,
		});
		try {
			expect(copy.prepare("SELECT id FROM restore_proof").all()).toEqual([
				{ id: 42 },
			]);
		} finally {
			copy.close();
		}
	});

	it.each([
		"missing primary",
		"missing main",
		"orphan primary",
		"wrong file",
		"wrong seal",
		"corrupt primary",
		"symlink",
		"hardlink",
		"sidecar link",
		"busy WAL",
	])("aborts before archiving or seeding on %s", async (fault) => {
		const { env, data, dbPath, primary } = await activeVolume();
		const alias = path.join(env.dir, "other.db");
		let lock: Database.Database | undefined;
		if (fault === "missing primary") rmSync(primary);
		if (fault === "missing main") rmSync(dbPath);
		if (
			fault === "orphan primary" ||
			fault === "wrong file" ||
			fault === "wrong seal"
		) {
			const main = new Database(dbPath, { fileMustExist: true });
			if (fault === "orphan primary")
				main.exec("DROP TABLE ancharr_akb_activation");
			if (fault === "wrong file")
				main.exec("UPDATE ancharr_akb_activation SET file='../other.db'");
			if (fault === "wrong seal")
				main
					.prepare("UPDATE ancharr_akb_activation SET eventHash=?")
					.run("a".repeat(64));
			main.close();
		}
		if (fault === "corrupt primary") writeFileSync(primary, "Private fixture");
		if (fault === "symlink") {
			renameSync(primary, alias);
			symlinkSync(alias, primary);
		}
		if (fault === "hardlink") linkSync(primary, alias);
		if (fault === "sidecar link") symlinkSync(alias, `${primary}-journal`);
		if (fault === "busy WAL") {
			lock = new Database(primary, { fileMustExist: true });
			lock.pragma("journal_mode=WAL");
			lock.pragma("wal_autocheckpoint=0");
			lock.exec("CREATE TABLE busy_proof (id INTEGER); BEGIN IMMEDIATE");
		}
		try {
			const original = [dbPath, primary].map(
				(file) => lstatSync(file, { throwIfNoEntry: false })?.ino,
			);
			const result = runUpgrade(env, { MOCK_DATA_DIR: data });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("failed verification");
			expect(result.stderr).not.toContain("Private fixture");
			const log = readFileSync(env.logFile, "utf8");
			expect(log).not.toContain("volume create");
			expect(log).not.toContain("tar -czf");
			expect(log).toContain(
				`DATA=ancharr_data KB=ancharr_kb PORT=3077 URL=http://localhost:3077 | compose -f ${env.composeFile} up -d`,
			);
			expect(
				[dbPath, primary].map(
					(file) => lstatSync(file, { throwIfNoEntry: false })?.ino,
				),
			).toEqual(original);
			expect(existsSync(alias)).toBe(
				fault === "hardlink" || fault === "symlink",
			);
		} finally {
			lock?.close();
		}
	});

	it("archives PINs with their latest changes, and refuses a damaged PIN file", async () => {
		for (const damaged of [false, true]) {
			const { env, data } = await activeVolume();
			const file = path.join(data, "pins.db");
			const pins = damaged ? undefined : new Database(file);
			if (damaged) writeFileSync(file, "Private fixture");
			pins?.pragma("journal_mode=WAL");
			pins?.pragma("wal_autocheckpoint=0");
			pins?.exec("CREATE TABLE p (id INTEGER); INSERT INTO p VALUES (7)");
			try {
				const result = runUpgrade(env, { MOCK_DATA_DIR: data });
				expect(result.status, result.stderr).toBe(damaged ? 1 : 0);
				expect(result.stderr).not.toContain("Private fixture");
				if (damaged) {
					expect(result.stderr).toContain("failed verification");
					expect(readFileSync(env.logFile, "utf8")).not.toContain("tar -czf");
					continue;
				}
			} finally {
				pins?.close();
			}
			const name = readdirSync(env.backupRoot).find(
				(entry) => !entry.endsWith(".env"),
			);
			const restored = path.join(env.dir, "restored-pins");
			mkdirSync(restored);
			const tar = path.join(env.backupRoot, name ?? "", "data.tar.gz");
			expect(
				spawnSync("tar", ["-xzf", tar, "-C", restored, "./pins.db"]).status,
			).toBe(0);
			const copy = new Database(path.join(restored, "pins.db"), {
				fileMustExist: true,
			});
			expect(copy.prepare("SELECT id FROM p").all()).toEqual([{ id: 7 }]);
			copy.close();
		}
	});

	it("leaves a fresh volume empty and refuses an orphaned primary sidecar", () => {
		for (const orphan of [false, true]) {
			const env = createMockEnv({ hasContainer: false });
			const data = path.join(env.dir, "data");
			mkdirSync(data);
			if (orphan) writeFileSync(path.join(data, "akb-primary.db-wal"), "keep");
			expect(runUpgrade(env, { MOCK_DATA_DIR: data }).status).toBe(
				orphan ? 1 : 0,
			);
			expect(readdirSync(data)).toEqual(orphan ? ["akb-primary.db-wal"] : []);
		}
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

	it("restores the previous version when real knowledge cannot be imported, though the service is healthy", () => {
		const env = createMockEnv({ healthMode: "no-knowledge" });
		const res = runUpgrade(env);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("knowledge could not be imported");
		expect(res.stderr).toContain("Prior service restored");
		expect(res.stderr).not.toContain("Upgrade succeeded");
		expect(res.stderr).not.toContain("CRITICAL");
		expect(readFileSync(env.logFile, "utf8")).toContain(
			`DATA=ancharr_data KB=ancharr_kb PORT=3077 URL=http://localhost:3077 | compose -f ${env.composeFile} up -d --no-build --pull never ancharr`,
		);
		expect(
			readFileSync(path.join(env.backupRoot, "active-volumes.env"), "utf8"),
		).toContain("ANCHARR_DATA_VOLUME=ancharr_data\n");
		const ready = runUpgrade(createMockEnv({}));
		expect(ready.status, ready.stderr).toBe(0);
		expect(ready.stderr).toContain("Upgrade succeeded");
	});

	it.each([
		[
			new ImportFailure("files", "facts.json"),
			"Why: facts.json in /kb could not be read. Correct it",
		],
		[
			new ImportFailure("files", ".mirror-journal-0a-1b.json"),
			"Why: .mirror-journal-0a-1b.json in /kb could not be read. Correct it",
		],
		[new ImportFailure("files"), "Why: a file in /kb could not be read."],
		[new ImportFailure("space"), "Why: there is not enough free disk space."],
		[new GenerationProblem("damaged"), "Why: a knowledge file or the database"],
		[new GenerationProblem("missing"), "akb-primary.db is missing."],
		[new GenerationProblem("mismatched"), "do not belong together."],
		[new GenerationProblem("unconverted"), "cannot read the format of your"],
		[new Error("private text"), "Why: Ancharr does not know the cause."],
	])("brings the previous version back, then says why the knowledge could not be imported: %s", (error, why) => {
		const env = createMockEnv({ healthMode: "no-knowledge" });
		const data = path.join(env.dir, "data");
		mkdirSync(data);
		new Database(path.join(data, "ancharr.db")).exec("CREATE TABLE x(id)");
		noteFailure(path.join(data, "ancharr.db"), error);
		const res = runUpgrade(env, { MOCK_DATA_DIR: data });
		expect(res.status).toBe(1);
		const said = res.stderr;
		const order = [
			"knowledge could not be imported or opened.",
			"Prior service restored",
			"Your previous version is running again with all its data. Nothing was lost.",
			why,
		].map((text) => said.indexOf(text));
		expect(order, said).not.toContain(-1);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		expect(said).not.toContain("private text");
		expect(said.match(/Why:/g)).toHaveLength(1);
		// Read from the candidate volume, never from the one the previous version uses.
		const calls = readFileSync(env.logFile, "utf8");
		expect(calls).toMatch(/run --rm .* -v ancharr_data_v\w+:\/data:ro /);
		expect(calls.indexOf("| run --rm ")).toBeGreaterThan(
			calls.lastIndexOf(" up -d "),
		);
	});

	it("brings the previous version back and ends when reading the reason never returns", () => {
		const env = createMockEnv({
			healthMode: "no-knowledge",
			failOn: "read-hangs",
		});
		const begun = Date.now();
		const res = runUpgrade(env);
		expect(Date.now() - begun).toBeLessThan(25_000);
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("Nothing was lost.");
		expect(res.stderr).not.toMatch(/Why:|Killed/);
	}, 40_000);

	it("does not take the reason of an earlier failure along into the new volume", () => {
		const env = createMockEnv({ healthMode: "no-knowledge" });
		const [data, candidate] = ["data", "candidate"].map((name) => {
			const dir = path.join(env.dir, name);
			mkdirSync(dir);
			return dir;
		});
		writeFileSync(path.join(data, "ancharr-knowledge-failure"), "space\n");
		writeFileSync(path.join(data, "kept"), "");
		const res = runUpgrade(env, {
			MOCK_DATA_DIR: data,
			MOCK_CANDIDATE_DIR: candidate,
		});
		expect(readdirSync(candidate)).toEqual(["kept"]);
		expect(res.stderr).toContain("Nothing was lost.");
		expect(res.stderr).not.toContain("Why:");
	});

	it("says no reason when the new version never started", () => {
		const env = createMockEnv({ failOn: "up-candidate" });
		expect(runUpgrade(env).stderr).toContain("Nothing was lost.");
		expect(readFileSync(env.logFile, "utf8")).not.toContain("| run --rm ");
	});

	it.each([
		["nothing", undefined],
		["an unknown code", "everything\n"],
		["terminal control characters", "\u001b[2J\u001b]0;owned\u0007space\n"],
		["a control character after a code", "space\u001b[31m\n"],
		["a long line", `space${"x".repeat(100_000)}\n`],
		["a long file name", `files\n${"x".repeat(100_000)}.json\n`],
		["a file that is not ours", "files\n../ancharr.db\n"],
		["a control character in the name", "files\nfacts.json\u001b[2J\n"],
		["a shell command", "files\n$(touch hacked).json\n"],
		["a second line after another code", "space\nfacts.json\n"],
		["a third line", "files\nfacts.json\nmore\n"],
		["only line ends", "\n\n\n"],
	])("says only what it says today when the failure note holds %s", (_, text) => {
		const env = createMockEnv({ healthMode: "no-knowledge" });
		const data = path.join(env.dir, "data");
		mkdirSync(data);
		if (text !== undefined)
			writeFileSync(path.join(data, "ancharr-knowledge-failure"), text);
		const res = runUpgrade(env, { MOCK_DATA_DIR: data });
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("could not be imported or opened.");
		expect(res.stderr).toContain("Nothing was lost.");
		expect(res.stderr).not.toMatch(/Why:|xxx|owned|hacked|everything/);
		expect(res.stderr).not.toContain("\u001b");
	});

	it("says why when a full disk keeps the new version from answering at all", () => {
		const env = createMockEnv({ healthMode: "fail-live" });
		const data = path.join(env.dir, "data");
		mkdirSync(data);
		writeFileSync(path.join(data, "ancharr-knowledge-failure"), "space\n");
		const res = runUpgrade(env, { MOCK_DATA_DIR: data });
		expect(res.status).toBe(1);
		expect(res.stderr).toContain("Why: there is not enough free disk space.");
		expect(res.stderr).toContain("Nothing was lost.");
	});

	it("reads an empty failure note as a full disk, and follows no link", () => {
		for (const [make, why] of [
			[(note: string) => writeFileSync(note, ""), true],
			[
				(note: string) => {
					writeFileSync(`${note}.other`, "space\n");
					symlinkSync(`${note}.other`, note);
				},
				false,
			],
		] as const) {
			const env = createMockEnv({ healthMode: "no-knowledge" });
			const data = path.join(env.dir, "data");
			mkdirSync(data);
			make(path.join(data, "ancharr-knowledge-failure"));
			const res = runUpgrade(env, { MOCK_DATA_DIR: data });
			expect(res.stderr.includes("not enough free disk space")).toBe(why);
			expect(res.stderr).toContain("Prior service restored");
		}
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

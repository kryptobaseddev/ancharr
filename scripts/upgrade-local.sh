#!/usr/bin/env bash
set -euo pipefail

# Local staged upgrade, consistent backup, versioned-volume cutover, and non-destructive
# rollback for single-host Ancharr Docker Compose deployments.
#
# Single-writer SQLite constraint:
# Ancharr stores application data in /data/ancharr.db and knowledge in /data/akb-primary.db.
# Two containers must never write to the same SQLite volume simultaneously. Builds and disposable smoke
# checks run zero-downtime first; cutover stops the single writer, snapshots into gitignored
# ./data/backups/ancharr, seeds fresh versioned candidate volumes while keeping original
# volumes intact, and restores the prior service on the untouched original volumes if any
# post-stop step fails.

EXPLICIT_IMAGE="${ANCHARR_IMAGE+1}"
EXPLICIT_BIND_ADDRESS="${ANCHARR_BIND_ADDRESS+1}"
EXPLICIT_PORT="${ANCHARR_PORT+1}"
EXPLICIT_AUTH_URL="${BETTER_AUTH_URL+1}"
EXPLICIT_DATA_VOL="${ANCHARR_DATA_VOLUME+1}"
EXPLICIT_KB_VOL="${ANCHARR_KB_VOLUME+1}"

COMPOSE_FILE="${COMPOSE_FILE:-compose.yaml}"
SERVICE="${SERVICE:-ancharr}"
ANCHARR_IMAGE="${ANCHARR_IMAGE-ancharr:local}"
ANCHARR_BIND_ADDRESS="${ANCHARR_BIND_ADDRESS:-127.0.0.1}"
ANCHARR_PORT="${ANCHARR_PORT:-3077}"
SMOKE_PORT="${SMOKE_PORT:-13077}"
BACKUP_ROOT="${BACKUP_ROOT:-./data/backups/ancharr}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-45}"
SKIP_BUILD="${SKIP_BUILD:-0}"
DRY_RUN=0

SMOKE_CONTAINER_ID=""

cleanup() {
	if [[ -n "$SMOKE_CONTAINER_ID" ]]; then
		docker rm -f "$SMOKE_CONTAINER_ID" >/dev/null 2>&1 || true
		SMOKE_CONTAINER_ID=""
	fi
}
trap cleanup EXIT

usage() {
	cat <<'EOF'
Usage:
  scripts/upgrade-local.sh [--dry-run]
  scripts/upgrade-local.sh rollback <backup-dir>

Environment overrides:
  COMPOSE_FILE         Compose file path (default: compose.yaml)
  SERVICE              Compose service name (default: ancharr)
  ANCHARR_IMAGE        Target local image tag (default: ancharr:local)
  ANCHARR_BIND_ADDRESS Docker host bind address (loopback or private LAN IP; default: 127.0.0.1)
  ANCHARR_PORT         Host loopback port mapped to 3077 (default: 3077)
  BETTER_AUTH_URL      Canonical origin (default: http://localhost:${ANCHARR_PORT})
  ANCHARR_DATA_VOLUME  Data volume override (otherwise loaded from live container or active-volumes.env)
  ANCHARR_KB_VOLUME    KB volume override (otherwise loaded from live container or active-volumes.env)
  SMOKE_PORT           Disposable loopback port for smoke test (default: 13077)
  BACKUP_ROOT          Gitignored private 0700 backup dir (default: ./data/backups/ancharr)
  HEALTH_TIMEOUT       Seconds to wait for /api/health readiness (default: 45)
  SKIP_BUILD           Set to 1 to upgrade to an already-built local ANCHARR_IMAGE
EOF
}

log() {
	printf '[ancharr-upgrade] %s\n' "$*" >&2
}

require_cmd() {
	command -v "$1" >/dev/null 2>&1 || {
		log "Missing required command: $1"
		exit 1
	}
}

compose() {
	docker compose -f "$COMPOSE_FILE" "$@"
}

read_env_defaults() {
	local file="$1"
	[[ -f "$file" ]] || return 0
	local k v quoted='^"(.*)"$|^'"'(.*)'"'$'
	# The last line may lack a newline, and Compose allows quotes around a value.
	while IFS='=' read -r k v || [[ -n "$k" ]]; do
		v="${v%"${v##*[![:space:]]}"}"
		if [[ "$v" =~ $quoted ]]; then v="${BASH_REMATCH[1]}${BASH_REMATCH[2]}"; fi
		case "$k" in
			ANCHARR_BIND_ADDRESS)
				if [[ -z "$EXPLICIT_BIND_ADDRESS" && -n "$v" ]]; then ANCHARR_BIND_ADDRESS="$v"; fi
				;;
			ANCHARR_DATA_VOLUME)
				if [[ -z "$EXPLICIT_DATA_VOL" && -n "$v" ]]; then ANCHARR_DATA_VOLUME="$v"; fi
				;;
			ANCHARR_KB_VOLUME)
				if [[ -z "$EXPLICIT_KB_VOL" && -n "$v" ]]; then ANCHARR_KB_VOLUME="$v"; fi
				;;
			ANCHARR_PORT)
				if [[ -z "$EXPLICIT_PORT" && -n "$v" ]]; then ANCHARR_PORT="$v"; fi
				;;
			BETTER_AUTH_URL)
				if [[ -z "$EXPLICIT_AUTH_URL" && -n "$v" ]]; then BETTER_AUTH_URL="$v"; fi
				;;
			ANCHARR_IMAGE)
				if [[ -z "$EXPLICIT_IMAGE" && -n "$v" ]]; then ANCHARR_IMAGE="$v"; fi
				;;
		esac
	done < "$file"
}

assert_local_docker_context() {
	if [[ -n "${DOCKER_HOST:-}" && ! "${DOCKER_HOST}" =~ ^unix:// ]]; then
		log "Refusing non-local DOCKER_HOST: ${DOCKER_HOST}"
		exit 1
	fi
	local endpoint
	endpoint="$(docker context inspect --format '{{.Endpoints.docker.Host}}')"
	if [[ -n "$endpoint" && ! "$endpoint" =~ ^unix:// ]]; then
		log "Refusing non-local Docker context endpoint: ${endpoint}"
		exit 1
	fi
}

validate_image_ref() {
	if [[ -z "$ANCHARR_IMAGE" || "$ANCHARR_IMAGE" == *"@"* || "$ANCHARR_IMAGE" =~ [[:space:]] ]]; then
		log "Unsupported ANCHARR_IMAGE (must be a non-empty tag/repo reference without '@' or whitespace)."
		exit 1
	fi
}

image_repo_of() {
	local ref="$1"
	if [[ "${ref##*/}" == *:* ]]; then
		printf '%s' "${ref%:*}"
	else
		printf '%s' "$ref"
	fi
}

validate_port_and_url() {
	if ! node -e '
		const { BlockList, isIP } = require("node:net");
		const address = process.argv[1].replace(/^\[|\]$/g, "");
		const family = isIP(address);
		if (!family) process.exit(1);
		if (family === 4 && address.startsWith("127.")) process.exit(0);
		if (family === 6 && address === "::1") process.exit(0);
		const ranges = new BlockList();
		for (const [ip, bits, version] of [["10.0.0.0", 8, "ipv4"], ["172.16.0.0", 12, "ipv4"], ["192.168.0.0", 16, "ipv4"], ["169.254.0.0", 16, "ipv4"], ["fc00::", 7, "ipv6"], ["fe80::", 10, "ipv6"]]) ranges.addSubnet(ip, bits, version);
		process.exit(ranges.check(address, family === 4 ? "ipv4" : "ipv6") ? 0 : 1);
	' "$ANCHARR_BIND_ADDRESS"; then
		log "Set ANCHARR_BIND_ADDRESS to 127.0.0.1, ::1, or a private LAN IP; 0.0.0.0 and public addresses are refused."
		exit 1
	fi
	[[ "$ANCHARR_PORT" =~ ^[0-9]+$ ]] && (( ANCHARR_PORT >= 1 && ANCHARR_PORT <= 65535 )) || {
		log "Invalid ANCHARR_PORT: ${ANCHARR_PORT}"
		exit 1
	}
	[[ "$SMOKE_PORT" =~ ^[0-9]+$ ]] && (( SMOKE_PORT >= 1 && SMOKE_PORT <= 65535 && SMOKE_PORT != ANCHARR_PORT )) || {
		log "Invalid SMOKE_PORT: ${SMOKE_PORT} (must differ from ANCHARR_PORT=${ANCHARR_PORT})"
		exit 1
	}

	BETTER_AUTH_URL="${BETTER_AUTH_URL:-http://localhost:${ANCHARR_PORT}}"
	local parsed
	parsed="$(node -e '
		const raw = process.argv[1];
		const port = process.argv[2];
		let u;
		try { u = new URL(raw); } catch { process.exit(2); }
		if (u.protocol !== "http:" && u.protocol !== "https:") process.exit(3);
		const host = u.hostname.replace(/^\[|\]$/g, "");
		if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":")) process.exit(4);
		if (u.protocol === "http:" && host === "localhost") {
			const effectivePort = u.port || "80";
			if (effectivePort !== port) process.exit(5);
		}
		process.stdout.write(u.origin);
	' "$BETTER_AUTH_URL" "$ANCHARR_PORT")" || {
		local code=$?
		case "$code" in
			4) log "BETTER_AUTH_URL must use a hostname, never an IP address: ${BETTER_AUTH_URL}" ;;
			5) log "BETTER_AUTH_URL (${BETTER_AUTH_URL}) port must match ANCHARR_PORT (${ANCHARR_PORT})" ;;
			*) log "Invalid BETTER_AUTH_URL: ${BETTER_AUTH_URL}" ;;
		esac
		exit 1
	}
	BETTER_AUTH_URL="$parsed"
	export BETTER_AUTH_URL ANCHARR_BIND_ADDRESS ANCHARR_PORT
}

# The new version leaves one reason code in its data volume, with at most the name of one of our own
# files in /kb (src/lib/kb/akb/failure-note.server.ts). Read it only after the previous version is
# back, and give up after 10 seconds, so a Docker that does not answer delays nothing.
# Nothing from the file is printed: a known code selects a sentence, and anything else says nothing.
explain_knowledge_failure() {
	local image="$1" data_vol="$2"
	local out reader deadline note code file="" name="ancharr-reason-$$" LC_ALL=C
	out="$(mktemp)" || return 0
	# An empty file gets a second look: the disk had no room even for the code.
	docker run --rm --name "$name" --pull never --network none --read-only --cap-drop ALL \
		--security-opt no-new-privileges:true -v "${data_vol}:/data:ro" --entrypoint sh "$image" -c \
		'f=/data/ancharr-knowledge-failure; test -f "$f" && test ! -L "$f" || exit 1
		test -s "$f" || sleep 1
		if test -s "$f"; then head -c 200 "$f"; else echo empty; fi' \
		</dev/null >"$out" 2>/dev/null &
	reader=$!
	deadline=$((SECONDS + 10))
	while kill -0 "$reader" 2>/dev/null; do
		if (( SECONDS >= deadline )); then
			{ kill -9 "$reader"; wait "$reader"; } 2>/dev/null || true
			# Not waited for: the same Docker may not answer this either.
			docker rm -f "$name" </dev/null >/dev/null 2>&1 &
			rm -f "$out"
			return 0
		fi
		sleep 0.2 2>/dev/null || sleep 1
	done
	wait "$reader" 2>/dev/null || { rm -f "$out"; return 0; }
	{ note="$(cat "$out")"; } 2>/dev/null || note=""
	rm -f "$out"
	code="${note%%$'\n'*}"
	if [[ "$note" == files$'\n'* ]]; then
		file="${note#*$'\n'}"
		[[ "$file" =~ ^(inventory\.json|inventory\.example\.json|facts\.json|\.mirror-journal-[0-9a-f-]{1,64}\.json)$ ]] || return 0
	elif [[ "$note" != "$code" ]]; then
		return 0
	fi
	case "$code" in
		files)
			log "Why: ${file:-a file} in /kb could not be read. Correct it, or move it out of /kb and keep it. Then run this script again."
			;;
		space | empty)
			log "Why: there is not enough free disk space. Free some space where Docker keeps its volumes, then run this script again."
			;;
		damaged)
			log "Why: a knowledge file or the database is damaged. Restore the data volume from one backup, then run this script again."
			;;
		missing)
			log "Why: the knowledge base file akb-primary.db is missing. Restore the data volume from one backup, then run this script again."
			;;
		mismatch)
			log "Why: ancharr.db and akb-primary.db do not belong together. Restore both from the same backup, then run this script again."
			;;
		format)
			log "Why: the new version cannot read the format of your knowledge base. Stay on your previous version and read the release notes before you try again."
			;;
		unknown)
			log "Why: Ancharr does not know the cause. Run this script again. If it fails again, stay on your previous version and report the problem."
			;;
	esac
}

# With require-knowledge the service must also have opened its knowledge base, which includes
# importing an earlier release's records. Never ask that of a restored older version: only
# releases from 0.4 report it.
wait_for_health() {
	local port="$1"
	local timeout="$2"
	local requirement="${3:-}"
	local address="${4:-127.0.0.1}"
	local deadline=$((SECONDS + timeout))
	[[ "$address" == *:* && "$address" != \[*\] ]] && address="[$address]"
	local url="http://${address}:${port}/api/health"

	while (( SECONDS < deadline )); do
		if body="$(curl -fsS --max-time 3 "$url" 2>/dev/null)" \
			&& printf '%s' "$body" | grep -q '"status":"ok"'; then
			if [[ "$requirement" == "require-knowledge" ]] \
				&& ! printf '%s' "$body" | grep -q '"knowledge":"ready"'; then
				log "The new version started, but your knowledge could not be imported or opened."
				return 1
			fi
			return 0
		fi
		sleep 1
	done
	return 1
}

assert_no_running_writer() {
	local running
	running="$(compose ps -q --status running "$SERVICE")" || return 1
	if [[ -n "$running" ]]; then
		log "Refusing cutover/backup: service '${SERVICE}' still has a running container (${running})."
		return 1
	fi
}

inspect_mount_volume() {
	local container_id="$1"
	local dest="$2"
	local info
	info="$(docker inspect --format "{{range .Mounts}}{{if eq .Destination \"${dest}\"}}{{.Type}}:{{.Name}}{{end}}{{end}}" "$container_id")"
	case "$info" in
		volume:*)
			printf '%s' "${info#volume:}"
			;;
		"")
			log "Container ${container_id} has no mount at ${dest}."
			return 1
			;;
		*)
			log "Unsupported non-volume mount at ${dest} (${info}); named volumes are required for intact rollback."
			return 1
			;;
	esac
}

strip_version_suffix() {
	printf '%s' "${1%_v[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z}"
}

backup_original_volumes() {
	local backup_dir="$1"
	local helper_image="$2"
	local src_data_vol="$3"
	local src_kb_vol="$4"

	mkdir -p -m 0700 "$BACKUP_ROOT"
	mkdir -m 0700 "$backup_dir"
	chmod 0700 "$backup_dir"

	log "Running SQLite WAL checkpoint and quick_check on stopped original volume (${src_data_vol})..."
	# The helper image can predate activation. Check the on-disk marker and seed directly
	# with its SQLite driver, without loading the app or creating missing databases.
	ANCHARR_IMAGE="$helper_image" \
	ANCHARR_DATA_VOLUME="$src_data_vol" \
	ANCHARR_KB_VOLUME="$src_kb_vol" \
	compose run --rm -T --no-deps --pull never --entrypoint node "$SERVICE" -e '
		const fs = require("node:fs");
		const { createRequire } = require("node:module");
		const req = createRequire("/app/.output/server/package.json");
		const Database = req("better-sqlite3");
		const main = "/data/ancharr.db";
		const primary = "/data/akb-primary.db";
		const pins = "/data/pins.db";
		function requireValid(ok) {
			if (!ok) throw new Error();
		}
		function present(file) {
			const stat = fs.lstatSync(file, { throwIfNoEntry: false });
			if (stat) requireValid(stat.isFile() && stat.nlink === 1);
			for (const suffix of ["-wal", "-shm", "-journal"]) {
				const side = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
				if (side) requireValid(stat && side.isFile() && side.nlink === 1);
			}
			return !!stat;
		}
		function check(file, inspect) {
			const db = new Database(file, { fileMustExist: true, timeout: 0 });
			try {
				const value = inspect?.(db);
				// A busy checkpoint reports a nonzero first column without throwing.
				requireValid(db.pragma("wal_checkpoint(TRUNCATE)", { simple: true }) === 0);
				requireValid(db.pragma("quick_check", { simple: true }) === "ok");
				return value;
			} finally {
				db.close();
			}
		}
		function activation(db) {
			const entry = db.prepare("SELECT type FROM main.sqlite_schema WHERE name=? COLLATE NOCASE")
				.get("ancharr_akb_activation");
			if (!entry) return null;
			requireValid(entry.type === "table");
			const rows = db.prepare("SELECT * FROM main.ancharr_akb_activation LIMIT 2").all();
			const row = rows[0];
			requireValid(rows.length === 1 && row.id === 1 && row.file === "akb-primary.db" &&
				/^sha256:[a-f0-9]{64}$/.test(row.schemaDigest) &&
				[row.digest, row.eventHash].every(
					v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)));
			return row;
		}
		try {
			const active = present(main) ? check(main, activation) : null;
			requireValid(present(primary) === !!active);
			if (active) check(primary, db => {
				const seal = db.prepare("SELECT g.digest,g.schemaDigest,e.hash AS eventHash FROM main.ancharr_generation g JOIN main.akb_event e ON e.seq=g.head WHERE g.id=1").get();
				requireValid(seal && seal.digest === active.digest &&
					seal.schemaDigest === active.schemaDigest && seal.eventHash === active.eventHash);
			});
			if (present(pins)) check(pins);
		} catch {
			console.error("Required Ancharr database or AKB activation failed verification");
			process.exit(1);
		}
	'

	log "Archiving intact original volumes privately into ${backup_dir}..."
	(
		umask 077
		ANCHARR_IMAGE="$helper_image" \
		ANCHARR_DATA_VOLUME="$src_data_vol" \
		ANCHARR_KB_VOLUME="$src_kb_vol" \
		compose run --rm -T --no-deps --pull never --entrypoint sh "$SERVICE" \
			-c 'tar -czf - -C /data .' > "${backup_dir}/data.tar.gz"
		ANCHARR_IMAGE="$helper_image" \
		ANCHARR_DATA_VOLUME="$src_data_vol" \
		ANCHARR_KB_VOLUME="$src_kb_vol" \
		compose run --rm -T --no-deps --pull never --entrypoint sh "$SERVICE" \
			-c 'tar -czf - -C /kb .' > "${backup_dir}/kb.tar.gz"
	)
	chmod 0600 "${backup_dir}/data.tar.gz" "${backup_dir}/kb.tar.gz"
}

seed_candidate_volumes() {
	local backup_dir="$1"
	local helper_image="$2"
	local cand_data_vol="$3"
	local cand_kb_vol="$4"

	log "Creating fresh versioned candidate volumes (${cand_data_vol}, ${cand_kb_vol})..."
	docker volume create "$cand_data_vol" >/dev/null
	docker volume create "$cand_kb_vol" >/dev/null

	ANCHARR_IMAGE="$helper_image" \
	ANCHARR_DATA_VOLUME="$cand_data_vol" \
	ANCHARR_KB_VOLUME="$cand_kb_vol" \
	compose run --rm -T --no-deps --pull never --entrypoint sh "$SERVICE" \
		-c 'tar --no-overwrite-dir -xzf - -C /data && rm -f /data/ancharr-knowledge-failure' < "${backup_dir}/data.tar.gz"

	ANCHARR_IMAGE="$helper_image" \
	ANCHARR_DATA_VOLUME="$cand_data_vol" \
	ANCHARR_KB_VOLUME="$cand_kb_vol" \
	compose run --rm -T --no-deps --pull never --entrypoint sh "$SERVICE" \
		-c 'tar --no-overwrite-dir -xzf - -C /kb' < "${backup_dir}/kb.tar.gz"
}

write_active_env() {
	local data_vol="$1"
	local kb_vol="$2"
	mkdir -p -m 0700 "$BACKUP_ROOT"
	local tmp="${BACKUP_ROOT}/.active-volumes.env.tmp.$$"
	(
		umask 077
		printf 'ANCHARR_IMAGE=%s\nANCHARR_BIND_ADDRESS=%s\nANCHARR_DATA_VOLUME=%s\nANCHARR_KB_VOLUME=%s\nANCHARR_PORT=%s\nBETTER_AUTH_URL=%s\n' \
			"$ANCHARR_IMAGE" "$ANCHARR_BIND_ADDRESS" "$data_vol" "$kb_vol" "$ANCHARR_PORT" "$BETTER_AUTH_URL" > "$tmp"
	)
	chmod 0600 "$tmp"
	mv -f "$tmp" "${BACKUP_ROOT}/active-volumes.env"
}

start_service_local() {
	local image_ref="$1"
	local data_vol="$2"
	local kb_vol="$3"
	ANCHARR_IMAGE="$image_ref" \
	ANCHARR_BIND_ADDRESS="$ANCHARR_BIND_ADDRESS" \
	ANCHARR_DATA_VOLUME="$data_vol" \
	ANCHARR_KB_VOLUME="$kb_vol" \
	ANCHARR_PORT="$ANCHARR_PORT" \
	BETTER_AUTH_URL="$BETTER_AUTH_URL" \
	compose up -d --no-build --pull never "$SERVICE"
}

run_smoke_check() {
	local candidate_image="$1"
	log "Starting disposable smoke container on 127.0.0.1:${SMOKE_PORT} (isolated from live volumes)..."
	SMOKE_CONTAINER_ID="$(docker run -d \
		--pull never \
		--read-only \
		--cap-drop ALL \
		--security-opt no-new-privileges:true \
		--tmpfs /tmp:noexec,nosuid,size=64m \
		--tmpfs /data:uid=1000,gid=1000,mode=0700,size=64m \
		--tmpfs /kb:uid=1000,gid=1000,mode=0700,size=64m \
		-p "127.0.0.1:${SMOKE_PORT}:3077" \
		-e "BETTER_AUTH_URL=http://localhost:${SMOKE_PORT}" \
		-e ANCHARR_BIND_ADDRESS=127.0.0.1 \
		"$candidate_image")"

	if [[ -z "$SMOKE_CONTAINER_ID" ]]; then
		log "Smoke container failed to start."
		return 1
	fi
	if ! wait_for_health "$SMOKE_PORT" "$HEALTH_TIMEOUT"; then
		log "Smoke health check failed on 127.0.0.1:${SMOKE_PORT}/api/health."
		cleanup
		return 1
	fi
	cleanup
	log "Disposable smoke check passed."
}

restore_prior_service() {
	local rollback_ref="$1"
	local orig_data_vol="$2"
	local orig_kb_vol="$3"
	local backup_dir="$4"

	# Preflight immutable local image and both intact original volumes BEFORE stopping anything.
	docker image inspect "$rollback_ref" >/dev/null || {
		log "Refusing rollback: required local image not found (${rollback_ref})."
		return 1
	}
	docker volume inspect "$orig_data_vol" >/dev/null || {
		log "Refusing rollback: intact original data volume not found (${orig_data_vol})."
		return 1
	}
	docker volume inspect "$orig_kb_vol" >/dev/null || {
		log "Refusing rollback: intact original KB volume not found (${orig_kb_vol})."
		return 1
	}

	log "Restoring prior service on intact original volumes (${orig_data_vol}, ${orig_kb_vol})..."
	compose stop "$SERVICE" || return 1
	assert_no_running_writer || return 1
	docker tag "$rollback_ref" "$ANCHARR_IMAGE" || return 1
	start_service_local "$ANCHARR_IMAGE" "$orig_data_vol" "$orig_kb_vol" || return 1

	if ! wait_for_health "$ANCHARR_PORT" "$HEALTH_TIMEOUT" "" "$ANCHARR_BIND_ADDRESS"; then
		log "CRITICAL: restored prior service failed /api/health on ${ANCHARR_BIND_ADDRESS}:${ANCHARR_PORT}. Intact original volumes: ${orig_data_vol}, ${orig_kb_vol}; backup: ${backup_dir}."
		return 1
	fi
	write_active_env "$orig_data_vol" "$orig_kb_vol" || return 1
	log "Prior service restored and /api/health verified on intact original volumes."
}

cmd_rollback() {
	local backup_dir="${1:-}"
	[[ -n "$backup_dir" && -f "${backup_dir}/rollback.env" ]] || {
		log "Missing backup directory or rollback.env"
		usage
		exit 1
	}

	require_cmd docker
	require_cmd curl
	require_cmd node
	assert_local_docker_context

	local PREV_IMAGE="" PREV_IMAGE_ID="" PREV_DATA_VOLUME="" PREV_KB_VOLUME=""
	local k v
	while IFS='=' read -r k v; do
		case "$k" in
			ANCHARR_BIND_ADDRESS) if [[ -z "$EXPLICIT_BIND_ADDRESS" && -n "$v" ]]; then ANCHARR_BIND_ADDRESS="$v"; fi ;;
			PREV_IMAGE) PREV_IMAGE="$v" ;;
			PREV_IMAGE_ID) PREV_IMAGE_ID="$v" ;;
			PREV_DATA_VOLUME) PREV_DATA_VOLUME="$v" ;;
			PREV_KB_VOLUME) PREV_KB_VOLUME="$v" ;;
			ANCHARR_IMAGE) if [[ -z "$EXPLICIT_IMAGE" && -n "$v" ]]; then ANCHARR_IMAGE="$v"; fi ;;
			ANCHARR_PORT) if [[ -z "$EXPLICIT_PORT" && -n "$v" ]]; then ANCHARR_PORT="$v"; fi ;;
			BETTER_AUTH_URL) if [[ -z "$EXPLICIT_AUTH_URL" && -n "$v" ]]; then BETTER_AUTH_URL="$v"; fi ;;
		esac
	done < "${backup_dir}/rollback.env"

	validate_image_ref
	validate_port_and_url

	local rollback_ref="${PREV_IMAGE_ID:-$PREV_IMAGE}"
	[[ -n "$rollback_ref" && -n "$PREV_DATA_VOLUME" && -n "$PREV_KB_VOLUME" ]] || {
		log "Incomplete rollback metadata in ${backup_dir}/rollback.env"
		exit 1
	}

	restore_prior_service "$rollback_ref" "$PREV_DATA_VOLUME" "$PREV_KB_VOLUME" "$backup_dir"
}

cmd_upgrade() {
	require_cmd node
	read_env_defaults ".env"
	read_env_defaults "${BACKUP_ROOT}/active-volumes.env"
	validate_image_ref
	validate_port_and_url

	local timestamp
	timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
	local backup_dir="${BACKUP_ROOT}/${timestamp}"
	local image_repo
	image_repo="$(image_repo_of "$ANCHARR_IMAGE")"
	local candidate_tag="${image_repo}:candidate-${timestamp}"
	local rollback_tag="${image_repo}:rollback-${timestamp}"

	if (( DRY_RUN )); then
		log "DRY RUN — planned local single-writer staged upgrade (BETTER_AUTH_URL=${BETTER_AUTH_URL}):"
		log "  1. Verify local-only Docker context and capture previous image ID + active /data & /kb volumes"
		log "  2. Build or tag candidate ${candidate_tag} and smoke-test on 127.0.0.1:${SMOKE_PORT}/api/health"
		log "  3. Stop ${SERVICE} cleanly (fail closed on stop/ps errors)"
		log "  4. Checkpoint SQLite, archive 0600 backup into ${backup_dir}, and seed fresh versioned candidate volumes"
		log "  5. Start ${SERVICE} on versioned candidate volumes with --no-build --pull never; verify ${ANCHARR_BIND_ADDRESS}:${ANCHARR_PORT}/api/health"
		log "  6. On any post-stop error, automatically restore prior service on intact original volumes with --pull never"
		return 0
	fi

	require_cmd docker
	require_cmd curl
	assert_local_docker_context
	[[ -f "$COMPOSE_FILE" ]] || {
		log "Compose file not found: ${COMPOSE_FILE}"
		exit 1
	}

	local prev_container prev_image_id="" orig_data_vol orig_kb_vol
	prev_container="$(compose ps -q "$SERVICE")"
	if [[ -n "$prev_container" ]]; then
		prev_image_id="$(docker inspect --format '{{.Image}}' "$prev_container")"
		orig_data_vol="$(inspect_mount_volume "$prev_container" "/data")"
		orig_kb_vol="$(inspect_mount_volume "$prev_container" "/kb")"
		docker tag "$prev_image_id" "$rollback_tag"
		log "Pinned previous image ID (${prev_image_id} as ${rollback_tag}) and intact volumes (${orig_data_vol}, ${orig_kb_vol})."
	else
		orig_data_vol="${ANCHARR_DATA_VOLUME:-ancharr_data}"
		orig_kb_vol="${ANCHARR_KB_VOLUME:-ancharr_kb}"
		if [[ "$SKIP_BUILD" != "1" ]]; then
			prev_image_id="$(docker image inspect --format '{{.Id}}' "$ANCHARR_IMAGE" 2>/dev/null || true)"
			if [[ -n "$prev_image_id" ]]; then
				docker tag "$prev_image_id" "$rollback_tag"
				log "Pinned prior local image ID (${prev_image_id} as ${rollback_tag}) before build/tag changes."
			fi
		fi
	fi

	if [[ "$SKIP_BUILD" == "1" ]]; then
		docker image inspect "$ANCHARR_IMAGE" >/dev/null
		docker tag "$ANCHARR_IMAGE" "$candidate_tag"
	else
		log "Building candidate image ${candidate_tag} (active service unaffected)..."
		docker build -t "$candidate_tag" .
	fi

	run_smoke_check "$candidate_tag"

	log "Entering brief single-writer cutover: stopping ${SERVICE}..."
	if [[ -n "$prev_container" ]]; then
		compose stop "$SERVICE"
	fi
	assert_no_running_writer

	local cand_data_vol cand_kb_vol backup_helper
	cand_data_vol="$(strip_version_suffix "$orig_data_vol")_v${timestamp}"
	cand_kb_vol="$(strip_version_suffix "$orig_kb_vol")_v${timestamp}"
	backup_helper="${prev_image_id:+$rollback_tag}"
	backup_helper="${backup_helper:-$candidate_tag}"

	local cutover_ok=0
	set +e
	(
		set -euo pipefail
		backup_original_volumes "$backup_dir" "$backup_helper" "$orig_data_vol" "$orig_kb_vol"
		if [[ -n "$prev_image_id" ]]; then
			(
				umask 077
				printf 'ANCHARR_IMAGE=%s\nANCHARR_BIND_ADDRESS=%s\nPREV_IMAGE=%s\nPREV_IMAGE_ID=%s\nPREV_DATA_VOLUME=%s\nPREV_KB_VOLUME=%s\nCANDIDATE_DATA_VOLUME=%s\nCANDIDATE_KB_VOLUME=%s\nANCHARR_PORT=%s\nBETTER_AUTH_URL=%s\n' \
					"$ANCHARR_IMAGE" "$ANCHARR_BIND_ADDRESS" "$rollback_tag" "$prev_image_id" "$orig_data_vol" "$orig_kb_vol" "$cand_data_vol" "$cand_kb_vol" "$ANCHARR_PORT" "$BETTER_AUTH_URL" \
					> "${backup_dir}/rollback.env"
			)
			chmod 0600 "${backup_dir}/rollback.env"
		fi
		seed_candidate_volumes "$backup_dir" "$candidate_tag" "$cand_data_vol" "$cand_kb_vol"
		docker tag "$candidate_tag" "$ANCHARR_IMAGE"
		start_service_local "$ANCHARR_IMAGE" "$cand_data_vol" "$cand_kb_vol"
		wait_for_health "$ANCHARR_PORT" "$HEALTH_TIMEOUT" require-knowledge "$ANCHARR_BIND_ADDRESS" || exit 3
	)
	local cutover_rc=$?
	set -e
	if (( cutover_rc == 0 )); then
		cutover_ok=1
	fi

	if (( cutover_ok )); then
		write_active_env "$cand_data_vol" "$cand_kb_vol"
		log "Upgrade succeeded. /api/health verified on ${ANCHARR_BIND_ADDRESS}:${ANCHARR_PORT}."
		log "Active volumes: ${cand_data_vol}, ${cand_kb_vol}"
		if [[ -n "$prev_image_id" ]]; then
			log "Intact rollback volumes retained: ${orig_data_vol}, ${orig_kb_vol} (rollback via: scripts/upgrade-local.sh rollback ${backup_dir})"
		fi
		return 0
	fi

	log "Post-stop upgrade step failed."
	if [[ -n "$prev_image_id" ]]; then
		set +e
		restore_prior_service "$prev_image_id" "$orig_data_vol" "$orig_kb_vol" "$backup_dir"
		local rb_rc=$?
		set -e
		if (( rb_rc == 0 )); then
			log "Your previous version is running again with all its data. Nothing was lost."
		else
			log "CRITICAL: automatic rollback failed. Intact original volumes remain untouched: ${orig_data_vol}, ${orig_kb_vol}."
			log "If a file in /kb is named below, correct it first: your previous version may not start with it either."
		fi
	else
		set +e
		compose stop "$SERVICE"
		local stop_rc=$?
		set -e
		if (( stop_rc != 0 )); then
			log "Warning: could not confirm failed fresh candidate stopped."
		fi
		log "No prior image existed to roll back to."
	fi
	# Only the new version itself leaves a reason, also when a full disk keeps it from answering.
	if (( cutover_rc == 3 )); then
		explain_knowledge_failure "$candidate_tag" "$cand_data_vol"
	fi
	exit 1
}

case "${1:-}" in
	-h|--help)
		usage
		exit 0
		;;
	--dry-run)
		DRY_RUN=1
		cmd_upgrade
		;;
	rollback)
		shift
		cmd_rollback "$@"
		;;
	"")
		cmd_upgrade
		;;
	*)
		log "Unknown argument: $1"
		usage
		exit 1
		;;
esac

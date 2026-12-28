#!/usr/bin/env bash
# T173 built-server proof: one setup runner per server process.
# Starts a run through the HTTP API, samples the lease owner in SQLite while it runs, pauses it,
# undoes it, and fails if more than one runner ever held the run or if any step misbehaved.
# Run it in a container with networking off: the scan then finds nothing and contacts nothing.
#
# Needs: curl, sqlite3, node (for JSON). Environment:
#   BASE_URL  the built server, such as http://127.0.0.1:3000
#   COOKIE    an admin session cookie header value for that server (test account only)
#   DB        path to the server's SQLite file (DATABASE_URL)
#   RANGE     private range to consent to (default 192.168.250.0/24)
set -euo pipefail
: "${BASE_URL:?}" "${COOKIE:?}" "${DB:?}"
RANGE="${RANGE:-192.168.250.0/24}"
API="$BASE_URL/api/ai/settings?agent"
post() { curl -sS -X POST "$API" -H "Content-Type: application/json" -H "Cookie: $COOKIE" -H "Origin: $BASE_URL" -H "X-Ancharr-Expected-Organization: home" --data "$1"; }
get() { curl -sS "$API&run=$1" -H "Cookie: $COOKIE"; }
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o?.[k],JSON.parse(s));process.stdout.write(v==null?"":String(v))})' "$1"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

started=$(post "{\"op\":\"start\",\"ranges\":[\"$RANGE\"],\"pace\":\"slow\"}")
run=$(printf '%s' "$started" | field view.run.id)
[ -n "$run" ] || fail "start refused: $started"
echo "run $run"

# Sample the lease owner while the run is running: two runners would show two owners.
owners=$(mktemp)
for _ in $(seq 1 40); do
  sqlite3 "$DB" "SELECT lease_owner FROM setup_runs WHERE id = '$run' AND lease_owner IS NOT NULL" >> "$owners" || true
  status=$(sqlite3 "$DB" "SELECT status FROM setup_runs WHERE id = '$run'")
  [ "$status" = running ] || break
  sleep 0.25
done
distinct=$(sort -u "$owners" | grep -c . || true)
echo "distinct lease owners while running: $distinct"
[ "$distinct" -le 1 ] || fail "more than one runner held the run: $(sort -u "$owners" | tr '\n' ' ')"

status=$(sqlite3 "$DB" "SELECT status FROM setup_runs WHERE id = '$run'")
if [ "$status" = running ]; then
  paused=$(post "{\"op\":\"pause\",\"runId\":\"$run\"}")
  [ "$(printf '%s' "$paused" | field view.run.status)" = paused ] || fail "pause: $paused"
  echo "paused"
fi

# The owner withdraws the range while the plugins' copy of the code scans it: the server build loads
# the code twice, so the route's change must reach a scan it never saw. Setting the row to running
# is what a restart leaves behind; the plugin's timer then takes the run (within 15 seconds).
first_owner=$(sort -u "$owners" | head -1)
ranges() { curl -sS -X POST "$BASE_URL/api/providers" -H "Content-Type: application/json" -H "Cookie: $COOKIE" -H "Origin: $BASE_URL" -H "X-Ancharr-Expected-Organization: home" --data "{\"action\":\"$1\",\"cidr\":\"$RANGE\"}"; }
hosts() { sqlite3 "$DB" "SELECT COUNT(*) FROM discovery_hosts WHERE run_id = '$scan'"; }
run_status() { sqlite3 "$DB" "SELECT status || ':' || COALESCE(pause_reason, '') FROM setup_runs WHERE id = '$run'"; }
# Leave the run as a restart does, and wait until the plugins' copy scans it. $1: the last scan.
plugin_scan() {
  sqlite3 "$DB" ".timeout 5000" "UPDATE setup_runs SET status = 'running', pause_reason = NULL, active_since = $(date +%s)000 WHERE id = '$run'"
  scan=""; owner=""
  for _ in $(seq 1 120); do
    owner=$(sqlite3 "$DB" "SELECT COALESCE(lease_owner, '') FROM setup_runs WHERE id = '$run'")
    scan=$(sqlite3 "$DB" "SELECT d.id FROM discovery_runs d JOIN setup_discoveries s ON s.discovery_run = d.id WHERE s.run_id = '$run' AND d.status = 'running' AND d.id <> '$1' ORDER BY s.rowid DESC LIMIT 1")
    [ -n "$owner" ] && [ "$owner" != "$first_owner" ] && [ -n "$scan" ] && break
    sleep 0.25
  done
  [ -n "$scan" ] || fail "no scan ran in the plugins' copy"
  [ "$owner" != "$first_owner" ] || fail "the routes' copy took the run again, so this proves nothing"
}
if [ "$(sqlite3 "$DB" "SELECT status FROM setup_runs WHERE id = '$run'")" = paused ]; then
  plugin_scan none
  withdrawn=$(ranges withdraw-range)
  [ "$(printf '%s' "$withdrawn" | field cidr)" = "$RANGE" ] || fail "withdraw: $withdrawn"
  for _ in $(seq 1 40); do
    [ "$(run_status)" = paused:range ] && break
    sleep 0.25
  done
  [ "$(run_status)" = paused:range ] || fail "the scan went on after the range was withdrawn: $(run_status)"
  before=$(hosts)
  sleep 5
  [ "$(hosts)" = "$before" ] || fail "hosts were contacted after the range was withdrawn"
  echo "withdrawn during a scan in the plugins' copy: stopped, nothing contacted after"

  # The same for "never contact", which wins over an approval. The approval is put back directly,
  # because a resume through the API would give the run to the routes' copy.
  sqlite3 "$DB" ".timeout 5000" "UPDATE approved_ranges SET withdrawn_at = NULL WHERE cidr = '$RANGE'; UPDATE contact_rules SET version = version + 1"
  plugin_scan "$scan"
  for _ in $(seq 1 80); do
    [ "$(hosts)" -gt 0 ] && break
    sleep 0.25
  done
  [ "$(hosts)" -gt 0 ] || fail "the second scan reached no host, so this proves nothing"
  excepted=$(ranges never-contact)
  [ "$(printf '%s' "$excepted" | field exceptionAdded)" = true ] || fail "never contact: $excepted"
  # Hosts already asked may still finish; after that none is added.
  sleep 3
  before=$(hosts)
  sleep 5
  [ "$(hosts)" = "$before" ] || fail "hosts were contacted after they were excepted"
  echo "never contact during a scan in the plugins' copy: nothing contacted after"
fi

undone=$(post "{\"op\":\"undo\",\"runId\":\"$run\"}")
[ -n "$(printf '%s' "$undone" | field report.undone)" ] || fail "undo: $undone"
echo "undo report: $(printf '%s' "$undone" | field report)"

final=$(get "$run")
[ "$(printf '%s' "$final" | field view.run.status)" = undone ] || fail "run is not undone: $final"
lease=$(sqlite3 "$DB" "SELECT COALESCE(lease_owner, '') FROM setup_runs WHERE id = '$run'")
[ -z "$lease" ] || fail "lease still held by $lease"
# Nothing may be written after the undo by a runner nobody stopped.
sleep 3
after=$(sqlite3 "$DB" "SELECT COUNT(*) FROM setup_events WHERE run_id = '$run' AND type <> 'undo' AND type <> 'status' AND seq > (SELECT MAX(seq) FROM setup_events WHERE run_id = '$run' AND type = 'undo')")
[ "$after" = 0 ] || fail "$after events written after the undo"
again=$(post "{\"op\":\"resume\",\"runId\":\"$run\"}")
[ -n "$(printf '%s' "$again" | field error)" ] || fail "an undone run resumed: $again"
echo "PASS: one runner, paused, undone, lease released, nothing written after undo"
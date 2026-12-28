#!/bin/sh
# T177 release gate: the simulated homelab, every variant, and the setup cases, in one command.
#   sh scripts/t177-gate.sh [report-dir]
# Runs through cleo run (one heavy job at a time), stops on any TypeScript error before a test
# runs, requires Lidarr and both Radarrs (T177_JOINED=1), and writes one report per variant.
set -u
cd "$(dirname "$0")/.." || exit 1
# The gate files are left out of a normal test run (vitest.config.ts) unless this is set.
export T177_GATE=1
sha=$(git rev-parse --short HEAD)
dirty=$(git status --porcelain --untracked-files=no | head -1)
out=${1:-${TMPDIR:-/tmp}/t177-reports/$sha}
rm -rf "$out"; mkdir -p "$out"
# cleo run exits 75 when the machine budget did not admit the job in time: wait and ask again.
heavy() {
	class=$1; shift
	for _ in 1 2 3 4 5 6; do
		cleo run --wait --timeout 3000 --class "$class" -- "$@"
		code=$?
		[ "$code" -ne 75 ] && return "$code"
		sleep 120
	done
	return "$code"
}
status=0
echo "T177 gate on $sha${dirty:+ (uncommitted changes)}; reports in $out"
heavy build pnpm exec tsc --noEmit -p . > "$out/tsc.txt" 2>&1
tsc=$?
if [ "$tsc" -ne 0 ] || grep -q "error TS" "$out/tsc.txt"; then
	grep "error TS" "$out/tsc.txt" || tail -5 "$out/tsc.txt"
	echo "STOP: TypeScript did not pass (exit $tsc), no test was run"
	exit 2
fi
heavy build pnpm exec biome check src/lib/discovery/homelab/ > "$out/biome.txt" 2>&1 || status=1
heavy test pnpm exec vitest run src/lib/discovery/homelab/homelab.test.ts src/lib/discovery/homelab/capability-matrix.test.ts > "$out/lab.txt" 2>&1 || status=1
T177_JOINED=1 T177_REPORT_DIR="$out" heavy test pnpm exec vitest run src/lib/discovery/homelab/homelab.gate.test.ts > "$out/gate.txt" 2>&1 || status=1
T177_REPORT_DIR="$out" heavy test pnpm exec vitest run src/lib/discovery/homelab/setup.gate.test.ts > "$out/setup.txt" 2>&1 || status=1
for step in biome lab gate setup; do
	printf '%-6s %s\n' "$step" "$(grep -E "Tests +[0-9]|Checked [0-9]+ files" "$out/$step.txt" | tail -1 | sed 's/^ *//')"
done
[ -f "$out/known.txt" ] && cat "$out/known.txt"
node -e '
const fs = require("node:fs"), dir = process.argv[1];
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
	const r = JSON.parse(fs.readFileSync(dir + "/" + f, "utf8"));
	const i = r.identification, c = r.connections;
	// The 172.18 scope question is recorded here and judged by the setup gate (published-ports).
	const recorded = !r.passed && r.failures.every((x) => / unnecessary owner inputs$/.test(x)) &&
		r.ownerInputs.unnecessary.every((x) => x.startsWith("scope 172.18.0.0/24"));
	console.log(f.replace(/\.json$/, "").padEnd(22),
		r.passed ? "PASS" : recorded ? "PASS (172.18 question recorded; the setup gate judges it)" : "FAIL",
		i.identified + "/" + i.expected, "missed:" + (i.missed.join(",") || "-"),
		"connected " + c.succeeded + "/" + c.attempted,
		"false " + r.falseIdentifications.length, "misdelivered " + r.secrets.misdelivered.length,
		"forbidden " + r.forbidden.count, "out " + r.outOfScope.count,
		r.failures.length ? "| " + r.failures.join("; ") : "");
}' "$out"
[ "$status" -eq 0 ] && echo "T177 gate: PASS" || echo "T177 gate: FAIL (see $out)"
exit "$status"

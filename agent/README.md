# Ancharr Agent (slice 1)

> **Status: slice 1.** The core and the generic Linux sysfs and ZFS collectors are checked and tested
> with synthetic fixtures only. None of it has been run on DSM, UGOS, TrueNAS, Unraid or OMV.

## Compatibility with the Ancharr hub
- **The Ancharr hub reads v1 and v2 exports** (`src/lib/adapters/nas.server.ts`) on its Synology and
  UGREEN connections. A v2 export must report `agent.platform` `synology-dsm` or `ugreen-ugos` to
  match the connection; other platforms are refused. Collector failures show as "Not collected".
- **This binary collects generic Linux sysfs and ZFS data only, on loopback.** It does not read
  Synology MIB or UGOS volume data. A real NAS needs a collector that exports that data
  explicitly, plus a separate HTTPS bridge for the hub to reach it. Neither is included.
- **Separate work, not available until verified:**
  - TLS and LAN binding (the agent stays loopback-only until then)
  - the per-NAS packages (DSM SPK, UGOS app, TrueNAS app, Unraid plugin, OMV package and generic OCI/systemd)

The Ancharr Agent is a single, **read-only, GET-only** NAS telemetry exporter, shared by every NAS
platform (design: CLEO task T017). It reads drive, RAID/pool and volume state locally and
serves it as one JSON document that Ancharr polls. It has no write endpoints, takes no commands
from the network, performs no drive operations, never logs in anywhere and makes no outbound
connections.

## Layout
- `crates/ancharr-agent-core`: HTTP server, auth, cache, config, export contract v2, collectors,
  Synology MIB mapping.
- `crates/ancharr-agent`: the binary (`ancharr-agent [--config <path>]`).
- This workspace lives at `<repo>/agent` in the Ancharr monorepo. The Synology parity test reads
  the tracked `src/lib/adapters/nas.server.ts` through a relative path and fails if it is missing.

## Security model
- **Loopback only, until TLS.** The agent speaks plain HTTP, so a bearer token must not cross a
  network in clear text. The bind is restricted to loopback (`127.0.0.0/8`, `::1`; default
  `127.0.0.1:9180`), and every other address is refused at startup, including private LAN ranges,
  wildcard, public and CGNAT/overlay addresses. LAN access waits for a TLS slice. Until then, only
  a local consumer on the same host (or a platform bridge's own authenticated proxy) can reach it.
  It is never exposed for WAN or remote routing.
- **Bearer token, stored only as an Argon2id hash.** On first run the agent generates a 256-bit
  token from the OS CSPRNG and writes it once to `<data_dir>/token.once` (0600, never
  overwritten) for the platform bridge to show the admin and delete. It is never printed or logged. Only its
  Argon2id PHC hash is stored, in `<data_dir>/token.argon2` (file 0600, dir 0700). Every request
  to the export, including a missing or malformed header, runs the same Argon2id derivation and a
  constant-time comparison (`subtle`). At most two derivations run at once.
- **HTTP surface.** `GET /ancharr-nas-export.json` (token required) and `GET /healthz`
  (no token, returns `ok`, exposes no data and never triggers collection). Any other method,
  HEAD included, is 405 (`Allow: GET`); any other path is 404; any request body is 413; every
  request has a 30 s limit. No CORS headers are ever sent.
- **No outbound network code, no telemetry.** Logs (`tracing`, to stderr) never include request
  headers or tokens.
- **Least privilege.** Collectors only open sysfs files for reading, call `statvfs`, or run the
  fixed `zpool` allowlist. There is no general command bridge. A source that is missing,
  unreadable or unparseable is reported as unavailable in `collectors[].error`, never as health.

## Config (TOML)
Default path `/etc/ancharr-agent/config.toml`; when it is absent the defaults below apply.
Unknown keys are rejected.

```toml
bind = "127.0.0.1"              # loopback only until TLS; any other address is refused
port = 9180
data_dir = "/var/lib/ancharr-agent"
# platform = "generic-linux"    # override detection: generic-linux | synology-dsm | ugreen-ugos | truenas | unraid | omv

[linux_sysfs]
enabled = true
root = "/sys"                   # tests point this at a synthetic temp tree
mounts = ["/volume1"]           # absolute mount points reported via statvfs

[zfs]
enabled = false                 # runs only the allowlisted zpool commands
```

## Export contract v2
`format: "ancharr.nas-export.v2"`, `agent {version, platform}`, `generatedAt` (RFC 3339 UTC,
the real collection time), `disks[]`, `pools[]`, `volumes[]`, `collectors[] {name, ok, error?}`.
Field names are camelCase; objects reject unknown fields.

- Every item has a normalized `state`: `healthy | warning | degraded | critical | failed | unknown`,
  and `raw: {source, field, code}` with the vendor code exactly as read where one exists, e.g.
  `{"source": "linux-md", "field": "array_state", "code": "clean"}` or
  `{"source": "synology-mib", "field": "raidStatus", "code": 11}`.
- Fields a platform cannot report are **omitted** (never `null`, never estimated). An unknown code
  keeps its raw value and gets `state: "unknown"`.
- Each array is capped at 200 items (the v1 reader's limit); a cap is reported as an
  `export` entry in `collectors[]`.
- The JSON Schema is generated from the Rust types with `schemars` into
  `schema/nas-export.v2.schema.json`. The test `committed_schema_matches_the_types` writes it when it
  is missing or when `ANCHARR_UPDATE_SCHEMA=1` is set, and otherwise fails if it is stale. Tests
  validate the agent's output against that file with `jsonschema`.
- The v1 format (`synology-snmp` / `ugreen-openapi`) is not produced by this agent; Ancharr's
  v1 reader stays as it is.

## Collectors and their limits
- **linux-sysfs**
  - `<root>/block/*`: `size` (512-byte sectors), `device/model`, `queue/rotational`. Virtual
    devices (`loop`, `ram`, `zram`, `dm-`, `nbd`, `sr`) are skipped.
  - md RAID from `<root>/block/md*/md/{array_state,degraded,sync_action,level,raid_disks}`:
    `broken` → failed; missing members → degraded; resync/recover/reshape → warning;
    unrecognised or not-running states → unknown with the raw string kept.
  - Temperatures only where `device/hwmon/hwmon*/temp1_input` exists (e.g. `drivetemp`).
  - `statvfs` for configured mount points. Paths are trusted to be mount points.
  - sysfs has no drive health, so disks and volumes are `unknown`. No SMART in this slice.
- **zfs**: only `zpool list -Hp` and `zpool status -x`, from the absolute paths
  `/usr/sbin/zpool`, `/sbin/zpool`, `/usr/local/sbin/zpool`. Fixed argv, no shell, cleared
  environment, no stdin, 5 s timeout (the child is killed), 1 MiB output cap. The runner is a trait;
  tests use canned output and never execute zpool. HEALTH: ONLINE → healthy, DEGRADED → degraded,
  FAULTED/UNAVAIL/REMOVED → failed, SUSPENDED → critical, other → unknown. An ONLINE pool listed
  by `status -x` becomes warning with zpool's own `status:` line. Output with an unexpected
  column count is an error.
- **synology_mib** (mapping only, no SNMP networking): diskStatus, diskHealthStatus and raidStatus
  tables ported from Ancharr's `src/lib/adapters/nas.server.ts` with the same labels and the same
  `Unknown (code N)` fallback, plus a v2 state per code. A parity test parses the TS tables.
- **Platform detection** (read-only, no probes or commands): an explicit `platform` in the config
  always wins. Otherwise only vendor-documented app-runtime environment variables are used:
  `SYNOPKG_PKGNAME` plus a numeric `SYNOPKG_DSM_VERSION_MAJOR` (DSM package scripts) gives
  `synology-dsm`, and absolute `UGAPP_INSTALL_DIR` plus `UGAPP_DATA_DIR` (UGOS Pro native apps)
  gives `ugreen-ugos`. Missing, incomplete or conflicting markers give `generic-linux`. TrueNAS,
  Unraid and OMV are set through config only until their markers are verified.

## Platforms and bridges
**Every platform bridge is pending** (Synology DSM SPK, UGREEN UGOS app, TrueNAS app, Unraid
plugin, OMV package, generic OCI/systemd/.deb). Nothing is claimed for DSM, UGOS, TrueNAS, Unraid
or OMV: the agent has not been run or tested on any of them, and whether their sysfs, md and
hwmon nodes are readable by a package user is unverified.

## Building and checking
Run from `<repo>/agent`, one command at a time through `cleo run`, and name each test target:
```sh
cleo run --wait --class build -- cargo check --workspace --all-targets
cleo run --wait --class build -- cargo fmt --all --check
cleo run --wait --class test  -- cargo test -p ancharr-agent-core --test schema   # also: synology_mib, config_auth, http, cache, collectors
cleo run --wait --class build -- cargo clippy -p ancharr-agent-core -p ancharr-agent --all-targets -- -D warnings
```
After an intended contract change, regenerate the schema with `ANCHARR_UPDATE_SCHEMA=1` on the
`schema` target, then review and commit the diff.
Static musl builds (not done in this slice) need the `x86_64-unknown-linux-musl` and
`aarch64-unknown-linux-musl` targets via `rustup target add` plus a linker, e.g.
`cargo-zigbuild` or `cross`. The dependency tree is pure Rust (no OpenSSL).

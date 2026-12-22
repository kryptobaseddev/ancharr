//! Shared synthetic fixtures. Nothing here touches real /sys, /dev, /proc, disks or hosts.
#![allow(dead_code)]

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use ancharr_agent_core::auth::{TokenVerifier, hash_token};
use ancharr_agent_core::collector::{BoxFuture, Collected, Collector};
use ancharr_agent_core::collectors::zfs::{CommandRunner, ZpoolCommand};
use ancharr_agent_core::export::{Agent, Disk, Platform, State};
use argon2::Params;

/// Synthetic test token (not a secret); production tokens are 64 random hex characters.
pub const TOKEN: &str = "synthetic-test-token-0000000000000000000000000000000000000000000";

pub const SCHEMA_PATH: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../schema/nas-export.v2.schema.json"
);

/// Minimal Argon2id cost so tests stay fast; production uses `Params::default()`.
pub fn cheap_params() -> Params {
    Params::new(8, 1, 1, None).expect("valid argon2 params")
}

pub fn verifier() -> TokenVerifier {
    TokenVerifier::from_phc(&hash_token(TOKEN, cheap_params()).expect("hash")).expect("phc")
}

pub fn agent() -> Agent {
    Agent {
        version: "0.0.0-test".to_owned(),
        platform: Platform::GenericLinux,
    }
}

#[derive(Default)]
pub struct FakeCollector {
    pub calls: AtomicUsize,
}

impl FakeCollector {
    pub fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl Collector for FakeCollector {
    fn name(&self) -> &'static str {
        "fake"
    }
    fn collect(&self) -> BoxFuture<'_, Collected> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {
            Collected {
                disks: vec![Disk {
                    name: "sda".to_owned(),
                    model: Some("Synthetic HDD".to_owned()),
                    size_bytes: Some(4_000_000_000_000),
                    rotational: Some(true),
                    temperature_celsius: None,
                    state: State::Unknown,
                    raw: None,
                }],
                ..Collected::default()
            }
        })
    }
}

/// Canned `zpool` output; records which allowlisted commands were requested.
pub struct CannedRunner {
    pub list: Result<String, String>,
    pub status: Result<String, String>,
    pub seen: Mutex<Vec<ZpoolCommand>>,
}

impl CannedRunner {
    pub fn new(list: Result<&str, &str>, status: Result<&str, &str>) -> Arc<Self> {
        Arc::new(Self {
            list: list.map(str::to_owned).map_err(str::to_owned),
            status: status.map(str::to_owned).map_err(str::to_owned),
            seen: Mutex::new(Vec::new()),
        })
    }
    pub fn seen(&self) -> Vec<ZpoolCommand> {
        self.seen.lock().expect("lock").clone()
    }
}

impl CommandRunner for CannedRunner {
    fn run(&self, command: ZpoolCommand) -> BoxFuture<'_, Result<String, String>> {
        self.seen.lock().expect("lock").push(command);
        let out = match command {
            ZpoolCommand::List => self.list.clone(),
            ZpoolCommand::StatusX => self.status.clone(),
        };
        Box::pin(async move { out })
    }
}

/// OpenZFS 2.x `zpool list -Hp` shape (11 tab-separated columns).
pub const ZPOOL_LIST: &str = "tank\t3985729650688\t1229782938624\t2755946712064\t-\t-\t3\t30\t1.00\tONLINE\t-\n\
backup\t1992864825344\t996432412672\t996432412672\t-\t-\t12\t50\t1.00\tDEGRADED\t-\n\
odd\t-\t-\t-\t-\t-\t-\t-\t1.00\tNEWSTATE\t-\n";

pub const ZPOOL_STATUS_X: &str = "  pool: backup
 state: DEGRADED
status: One or more devices could not be used because the label is missing or invalid.
action: Replace the device using 'zpool replace'.
config:

        NAME        STATE     READ WRITE CKSUM
        backup      DEGRADED     0     0     0
          mirror-0  DEGRADED     0     0     0
            sdb     ONLINE       0     0     0
            sdc     UNAVAIL      0     0     0

errors: No known data errors
";

pub fn put(root: &Path, rel: &str, contents: &str) {
    let path = root.join(rel);
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, contents).expect("write");
}

/// A synthetic sysfs tree in a temp dir.
pub fn sysfs_fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("tempdir");
    let r = dir.path();
    // A rotational drive with model and drivetemp hwmon.
    put(r, "block/sda/size", "1953525168\n");
    put(r, "block/sda/device/model", "Synthetic HDD   \n");
    put(r, "block/sda/queue/rotational", "1\n");
    put(r, "block/sda/device/hwmon/hwmon3/temp1_input", "34000\n");
    // An SSD exposing neither model nor hwmon: those fields must be omitted.
    put(r, "block/nvme0n1/size", "1000215216\n");
    put(r, "block/nvme0n1/queue/rotational", "0\n");
    // Virtual devices are skipped.
    put(r, "block/loop0/size", "0\n");
    // md0: RAID1 with one member missing, recovering.
    put(r, "block/md0/size", "1953260544\n");
    put(r, "block/md0/md/array_state", "clean\n");
    put(r, "block/md0/md/degraded", "1\n");
    put(r, "block/md0/md/sync_action", "recover\n");
    put(r, "block/md0/md/level", "raid1\n");
    put(r, "block/md0/md/raid_disks", "2\n");
    // md1: healthy RAID5.
    put(r, "block/md1/md/array_state", "active\n");
    put(r, "block/md1/md/degraded", "0\n");
    put(r, "block/md1/md/sync_action", "idle\n");
    put(r, "block/md1/md/level", "raid5\n");
    put(r, "block/md1/md/raid_disks", "4\n");
    // md2: a state string we do not know.
    put(r, "block/md2/md/array_state", "mystery-state\n");
    put(r, "block/md2/md/level", "raid6\n");
    // md3: RAID0 has no degraded or sync_action files.
    put(r, "block/md3/md/array_state", "clean\n");
    put(r, "block/md3/md/level", "raid0\n");
    put(r, "block/md3/md/raid_disks", "2\n");
    dir
}

/// The committed v2 schema (or the generated one before it is first written).
pub fn validator() -> jsonschema::Validator {
    let text = fs::read_to_string(SCHEMA_PATH)
        .expect("committed schema/nas-export.v2.schema.json is required");
    let schema: serde_json::Value = serde_json::from_str(&text).expect("schema is JSON");
    jsonschema::options()
        .should_validate_formats(true)
        .build(&schema)
        .expect("schema compiles")
}

pub fn assert_valid(instance: &serde_json::Value) {
    let validator = validator();
    let errors: Vec<String> = validator
        .iter_errors(instance)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "export violates the v2 schema: {errors:?}"
    );
}

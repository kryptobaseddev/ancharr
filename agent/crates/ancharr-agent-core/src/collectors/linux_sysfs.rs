//! `linux-sysfs`: block devices, md RAID and drive hwmon temperatures from a sysfs root, plus
//! statvfs for configured mount points. It only opens files for reading (each capped at 4 KiB).
//!
//! Limits: sysfs gives no drive health, so disks and volumes carry `state: unknown`; only md
//! arrays get a derived state. Temperatures are read only where the drive exposes
//! `device/hwmon/hwmon*/temp1_input` (e.g. the `drivetemp` driver). Configured mount points
//! are trusted to be mount points; statvfs of a plain directory reports its parent filesystem.
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use crate::collector::{BoxFuture, Collected, Collector};
use crate::export::{Disk, Pool, PoolKind, RawCode, State, Volume};

pub const NAME: &str = "linux-sysfs";
/// Virtual block devices that are not drives. `md*` is reported as a pool instead.
const SKIP_PREFIXES: &[&str] = &["loop", "ram", "zram", "dm-", "nbd", "sr"];
const MAX_ATTR_BYTES: u64 = 4096;

pub struct LinuxSysfs {
    root: PathBuf,
    mounts: Vec<PathBuf>,
}

impl LinuxSysfs {
    pub fn new(root: impl Into<PathBuf>, mounts: Vec<PathBuf>) -> Self {
        Self {
            root: root.into(),
            mounts,
        }
    }
}

impl Collector for LinuxSysfs {
    fn name(&self) -> &'static str {
        NAME
    }

    fn collect(&self) -> BoxFuture<'_, Collected> {
        let root = self.root.clone();
        let mounts = self.mounts.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || collect_blocking(&root, &mounts))
                .await
                .unwrap_or_else(|_| Collected::failed("collector task failed"))
        })
    }
}

fn read_attr(path: &Path) -> Option<String> {
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_ATTR_BYTES)
        .read_to_string(&mut text)
        .ok()?;
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn read_num<T: FromStr>(path: &Path) -> Option<T> {
    read_attr(path)?.parse().ok()
}

/// Synchronous collection over `root` (normally `/sys`).
pub fn collect_blocking(root: &Path, mounts: &[PathBuf]) -> Collected {
    let mut out = Collected::default();
    let block = root.join("block");
    match fs::read_dir(&block) {
        Ok(entries) => {
            let mut names: Vec<String> = entries
                .filter_map(Result::ok)
                .filter_map(|e| e.file_name().into_string().ok())
                .collect();
            names.sort();
            for name in names {
                let dev = block.join(&name);
                if name.starts_with("md") {
                    if dev.join("md").is_dir() {
                        out.pools.push(md_pool(&name, &dev));
                    }
                } else if !SKIP_PREFIXES.iter().any(|p| name.starts_with(p)) {
                    out.disks.push(disk(&name, &dev));
                }
            }
        }
        Err(error) => out
            .errors
            .push(format!("cannot read {}: {error}", block.display())),
    }
    for mount in mounts {
        match volume(mount) {
            Ok(v) => out.volumes.push(v),
            Err(error) => out
                .errors
                .push(format!("statvfs {}: {error}", mount.display())),
        }
    }
    out
}

fn sectors_to_bytes(path: &Path) -> Option<u64> {
    read_num::<u64>(path)?.checked_mul(512)
}

fn disk(name: &str, dev: &Path) -> Disk {
    let rotational = match read_attr(&dev.join("queue/rotational")).as_deref() {
        Some("1") => Some(true),
        Some("0") => Some(false),
        _ => None,
    };
    Disk {
        name: name.to_owned(),
        model: read_attr(&dev.join("device/model")),
        size_bytes: sectors_to_bytes(&dev.join("size")),
        rotational,
        temperature_celsius: hwmon_temp(&dev.join("device/hwmon")),
        state: State::Unknown,
        raw: None,
    }
}

/// First `temp1_input` (millidegrees Celsius) under the drive's own hwmon directory.
fn hwmon_temp(dir: &Path) -> Option<f64> {
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .collect();
    entries.sort();
    entries
        .iter()
        .find_map(|hwmon| read_num::<i64>(&hwmon.join("temp1_input")))
        .map(|m| m as f64 / 1000.0)
}

fn md_pool(name: &str, dev: &Path) -> Pool {
    let md = dev.join("md");
    let array_state = read_attr(&md.join("array_state"));
    let degraded = read_num::<u32>(&md.join("degraded"));
    let sync_action = read_attr(&md.join("sync_action"));
    let state = match array_state.as_deref() {
        Some(a) => md_state(a, degraded, sync_action.as_deref()),
        None => State::Unknown,
    };
    Pool {
        name: name.to_owned(),
        kind: PoolKind::Md,
        level: read_attr(&md.join("level")),
        size_bytes: sectors_to_bytes(&dev.join("size")),
        allocated_bytes: None,
        free_bytes: None,
        raid_devices: read_num(&md.join("raid_disks")),
        degraded_devices: degraded,
        sync_action,
        status_message: None,
        state,
        raw: array_state.map(|a| RawCode::text("linux-md", "array_state", &a)),
    }
}

/// md state mapping (kernel Documentation/admin-guide/md.rst):
/// - `broken` → failed; running states (`clean`, `active`, `active-idle`, `write-pending`,
///   `readonly`, `read-auto`) are the base; anything else (`inactive`, `clear`, `suspended`,
///   unknown strings) → unknown with the raw string kept.
/// - Missing members (`degraded` > 0) → degraded.
/// - `resync`, `recover` or `reshape` in progress → warning; `idle`, `check`, `repair` keep the base.
pub fn md_state(array_state: &str, degraded: Option<u32>, sync_action: Option<&str>) -> State {
    match array_state {
        "clean" | "active" | "active-idle" | "write-pending" | "readonly" | "read-auto" => {}
        "broken" => return State::Failed,
        _ => return State::Unknown,
    }
    if degraded.unwrap_or(0) > 0 {
        return State::Degraded;
    }
    match sync_action {
        Some("resync" | "recover" | "reshape") => State::Warning,
        _ => State::Healthy,
    }
}

fn volume(mount: &Path) -> Result<Volume, String> {
    let s = rustix::fs::statvfs(mount).map_err(|e| e.to_string())?;
    let frsize = s.f_frsize;
    Ok(Volume {
        mount_point: mount.to_string_lossy().into_owned(),
        total_bytes: s.f_blocks.checked_mul(frsize),
        used_bytes: s
            .f_blocks
            .checked_sub(s.f_bfree)
            .and_then(|b| b.checked_mul(frsize)),
        available_bytes: s.f_bavail.checked_mul(frsize),
        state: State::Unknown,
        raw: None,
    })
}

//! `zfs`: runs ONLY `zpool list -Hp` and `zpool status -x`, from a compile-time allowlist of
//! absolute paths, with a fixed argv, no shell, a cleared environment, no stdin and a timeout.
//! The runner is a trait so tests feed canned output and never execute zpool.
//!
//! Health mapping (`zpool list` HEALTH column): ONLINE → healthy, DEGRADED → degraded,
//! FAULTED/UNAVAIL/REMOVED → failed, SUSPENDED → critical, anything else → unknown (raw kept).
//! A pool that `zpool status -x` lists while ONLINE becomes warning, with zpool's own
//! `status:` line as `statusMessage`.
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use crate::collector::{BoxFuture, Collected, Collector};
use crate::export::{Pool, PoolKind, RawCode, State};

pub const NAME: &str = "zfs";
/// The only binaries the agent may execute, checked in this order.
pub const ZPOOL_PATHS: &[&str] = &["/usr/sbin/zpool", "/sbin/zpool", "/usr/local/sbin/zpool"];
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_OUTPUT_BYTES: usize = 1 << 20;

/// The complete set of commands. There is no way to pass any other argument.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZpoolCommand {
    List,
    StatusX,
}

impl ZpoolCommand {
    pub fn args(self) -> &'static [&'static str] {
        match self {
            Self::List => &["list", "-Hp"],
            Self::StatusX => &["status", "-x"],
        }
    }
}

pub trait CommandRunner: Send + Sync {
    fn run(&self, command: ZpoolCommand) -> BoxFuture<'_, Result<String, String>>;
}

/// Executes the real allowlisted binary. Never used by tests.
pub struct SystemRunner {
    pub timeout: Duration,
}

impl CommandRunner for SystemRunner {
    fn run(&self, command: ZpoolCommand) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(run_zpool(command, self.timeout))
    }
}

async fn run_zpool(command: ZpoolCommand, timeout: Duration) -> Result<String, String> {
    let path = ZPOOL_PATHS
        .iter()
        .find(|p| Path::new(p).is_file())
        .ok_or("zpool not found in the allowlist")?;
    let child = tokio::process::Command::new(path)
        .args(command.args())
        .env_clear()
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("spawn failed: {e}"))?;
    // On timeout the future is dropped, and kill_on_drop kills the child.
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("timed out after {} s", timeout.as_secs()))?
        .map_err(|e| format!("wait failed: {e}"))?;
    if !output.status.success() {
        return Err(format!("exited with {}", output.status));
    }
    if output.stdout.len() > MAX_OUTPUT_BYTES {
        return Err("output too large".into());
    }
    String::from_utf8(output.stdout).map_err(|_| "output is not UTF-8".to_owned())
}

pub struct ZfsCollector {
    runner: Arc<dyn CommandRunner>,
}

impl ZfsCollector {
    pub fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }

    pub fn system() -> Self {
        Self::new(Arc::new(SystemRunner {
            timeout: COMMAND_TIMEOUT,
        }))
    }
}

impl Collector for ZfsCollector {
    fn name(&self) -> &'static str {
        NAME
    }

    fn collect(&self) -> BoxFuture<'_, Collected> {
        Box::pin(async move {
            let mut out = Collected::default();
            let list = match self.runner.run(ZpoolCommand::List).await {
                Ok(text) => text,
                Err(error) => return Collected::failed(format!("zpool list unavailable: {error}")),
            };
            let mut pools = match parse_list(&list) {
                Ok(pools) => pools,
                Err(error) => return Collected::failed(error),
            };
            match self.runner.run(ZpoolCommand::StatusX).await {
                Ok(text) => apply_status_x(&mut pools, &parse_status_x(&text)),
                Err(error) => out
                    .errors
                    .push(format!("zpool status -x unavailable: {error}")),
            }
            out.pools = pools;
            out
        })
    }
}

pub fn health_state(health: &str) -> State {
    match health {
        "ONLINE" => State::Healthy,
        "DEGRADED" => State::Degraded,
        "FAULTED" | "UNAVAIL" | "REMOVED" => State::Failed,
        "SUSPENDED" => State::Critical,
        _ => State::Unknown,
    }
}

/// Parse `zpool list -Hp` (tab-separated default columns). OpenZFS 2.x prints 11 columns
/// (NAME SIZE ALLOC FREE CKPOINT EXPANDSZ FRAG CAP DEDUP HEALTH ALTROOT), 0.7 prints 10 (no
/// CKPOINT); HEALTH is second to last in both. Any other shape is an error, never a guess.
pub fn parse_list(text: &str) -> Result<Vec<Pool>, String> {
    let mut pools = Vec::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let fields: Vec<&str> = line.split('\t').collect();
        let n = fields.len();
        if n != 10 && n != 11 {
            return Err(format!("unexpected zpool list output: {n} columns"));
        }
        let health = fields[n - 2].trim();
        pools.push(Pool {
            name: fields[0].trim().to_owned(),
            kind: PoolKind::Zfs,
            level: None,
            size_bytes: fields[1].trim().parse().ok(),
            allocated_bytes: fields[2].trim().parse().ok(),
            free_bytes: fields[3].trim().parse().ok(),
            raid_devices: None,
            degraded_devices: None,
            sync_action: None,
            status_message: None,
            state: health_state(health),
            raw: Some(RawCode::text("zfs", "health", health)),
        });
    }
    Ok(pools)
}

/// Pools named by `zpool status -x`, each with its first `status:` line when present.
pub fn parse_status_x(text: &str) -> Vec<(String, Option<String>)> {
    let mut flagged: Vec<(String, Option<String>)> = Vec::new();
    for line in text.lines().map(str::trim) {
        if let Some(name) = line.strip_prefix("pool:") {
            flagged.push((name.trim().to_owned(), None));
        } else if let Some(status) = line.strip_prefix("status:")
            && let Some(last) = flagged.last_mut()
            && last.1.is_none()
        {
            last.1 = Some(status.trim().to_owned());
        }
    }
    flagged
}

fn apply_status_x(pools: &mut [Pool], flagged: &[(String, Option<String>)]) {
    for pool in pools.iter_mut() {
        if let Some((_, message)) = flagged.iter().find(|(name, _)| *name == pool.name) {
            pool.status_message.clone_from(message);
            if pool.state == State::Healthy {
                pool.state = State::Warning;
            }
        }
    }
}

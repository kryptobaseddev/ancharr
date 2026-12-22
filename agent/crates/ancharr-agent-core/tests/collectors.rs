//! Collector tests over synthetic sysfs trees and canned zpool output only.
mod common;

use std::path::PathBuf;
use std::sync::Arc;

use ancharr_agent_core::collector::{Collector, collect_all};
use ancharr_agent_core::collectors::linux_sysfs::{LinuxSysfs, collect_blocking, md_state};
use ancharr_agent_core::collectors::zfs::{ZfsCollector, ZpoolCommand, parse_list, parse_status_x};
use ancharr_agent_core::export::{Format, Pool, RawCode, State};
use common::{CannedRunner, ZPOOL_LIST, ZPOOL_STATUS_X};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

fn pool<'a>(pools: &'a [Pool], name: &str) -> &'a Pool {
    pools
        .iter()
        .find(|p| p.name == name)
        .unwrap_or_else(|| panic!("pool {name} missing"))
}

#[test]
fn sysfs_reads_block_devices_and_hwmon_only_where_present() {
    let tree = common::sysfs_fixture();
    let got = collect_blocking(tree.path(), &[]);
    assert!(got.errors.is_empty(), "{:?}", got.errors);
    let names: Vec<&str> = got.disks.iter().map(|d| d.name.as_str()).collect();
    assert_eq!(
        names,
        ["nvme0n1", "sda"],
        "loop and md devices are not disks"
    );

    let sda = &got.disks[1];
    assert_eq!(sda.model.as_deref(), Some("Synthetic HDD"));
    assert_eq!(sda.size_bytes, Some(1_953_525_168 * 512));
    assert_eq!(sda.rotational, Some(true));
    assert_eq!(sda.temperature_celsius, Some(34.0));
    assert_eq!(sda.state, State::Unknown, "sysfs reports no drive health");

    let nvme = &got.disks[0];
    assert_eq!(nvme.rotational, Some(false));
    assert_eq!(nvme.model, None);
    assert_eq!(nvme.temperature_celsius, None);
}

#[test]
fn fields_a_source_cannot_report_are_omitted_not_null() {
    let tree = common::sysfs_fixture();
    let got = collect_blocking(tree.path(), &[]);
    let nvme = serde_json::to_value(&got.disks[0]).expect("json");
    let keys: Vec<&String> = nvme.as_object().expect("object").keys().collect();
    for absent in ["model", "temperatureCelsius", "raw"] {
        assert!(
            !keys.iter().any(|k| *k == absent),
            "{absent} must be omitted: {nvme}"
        );
    }
    let md3 = serde_json::to_value(pool(&got.pools, "md3")).expect("json");
    for absent in [
        "degradedDevices",
        "syncAction",
        "sizeBytes",
        "allocatedBytes",
        "freeBytes",
        "statusMessage",
    ] {
        assert!(md3.get(absent).is_none(), "{absent} must be omitted: {md3}");
    }
    assert!(!nvme.to_string().contains("null") && !md3.to_string().contains("null"));
}

#[test]
fn md_degraded_maps_to_degraded_with_raw_state_kept() {
    let tree = common::sysfs_fixture();
    let got = collect_blocking(tree.path(), &[]);
    let md0 = pool(&got.pools, "md0");
    assert_eq!(md0.state, State::Degraded);
    assert_eq!(
        md0.raw,
        Some(RawCode::text("linux-md", "array_state", "clean"))
    );
    assert_eq!(md0.degraded_devices, Some(1));
    assert_eq!(md0.raid_devices, Some(2));
    assert_eq!(md0.level.as_deref(), Some("raid1"));
    assert_eq!(md0.sync_action.as_deref(), Some("recover"));
    assert_eq!(md0.size_bytes, Some(1_953_260_544 * 512));
    assert_eq!(pool(&got.pools, "md1").state, State::Healthy);
    assert_eq!(pool(&got.pools, "md3").state, State::Healthy);
}

#[test]
fn unknown_md_state_keeps_the_raw_code() {
    let tree = common::sysfs_fixture();
    let got = collect_blocking(tree.path(), &[]);
    let md2 = pool(&got.pools, "md2");
    assert_eq!(md2.state, State::Unknown);
    assert_eq!(
        md2.raw,
        Some(RawCode::text("linux-md", "array_state", "mystery-state"))
    );
}

#[test]
fn md_state_table() {
    assert_eq!(md_state("clean", Some(0), Some("idle")), State::Healthy);
    assert_eq!(md_state("active", Some(0), Some("check")), State::Healthy);
    assert_eq!(md_state("clean", Some(0), Some("resync")), State::Warning);
    assert_eq!(
        md_state("active", Some(2), Some("recover")),
        State::Degraded
    );
    assert_eq!(md_state("broken", None, None), State::Failed);
    assert_eq!(md_state("inactive", None, None), State::Unknown);
    assert_eq!(md_state("", None, None), State::Unknown);
}

#[test]
fn statvfs_reports_configured_mounts_and_errors_for_missing_ones() {
    let tree = common::sysfs_fixture();
    let mount = tempfile::tempdir().expect("tempdir");
    let missing: PathBuf = mount.path().join("not-mounted");
    let got = collect_blocking(tree.path(), &[mount.path().to_path_buf(), missing]);
    assert_eq!(got.volumes.len(), 1);
    let volume = &got.volumes[0];
    assert_eq!(volume.mount_point, mount.path().to_string_lossy());
    assert!(volume.total_bytes.is_some_and(|t| t > 0));
    assert!(volume.available_bytes.is_some() && volume.used_bytes.is_some());
    assert_eq!(volume.state, State::Unknown);
    assert_eq!(got.errors.len(), 1);
    assert!(got.errors[0].contains("statvfs"), "{:?}", got.errors);
}

#[tokio::test]
async fn missing_sysfs_root_is_a_collector_error_not_fake_health() {
    let empty = tempfile::tempdir().expect("tempdir");
    let collectors: Vec<Arc<dyn Collector>> = vec![Arc::new(LinuxSysfs::new(empty.path(), vec![]))];
    let export = collect_all(&collectors, &common::agent()).await;
    assert!(export.disks.is_empty() && export.pools.is_empty());
    assert_eq!(export.collectors[0].name, "linux-sysfs");
    assert!(!export.collectors[0].ok);
    assert!(
        export.collectors[0]
            .error
            .as_deref()
            .is_some_and(|e| e.contains("cannot read"))
    );
}

#[tokio::test]
async fn zfs_runs_only_the_allowlisted_commands_and_maps_health() {
    let runner = CannedRunner::new(Ok(ZPOOL_LIST), Ok(ZPOOL_STATUS_X));
    let got = ZfsCollector::new(runner.clone()).collect().await;
    assert!(got.errors.is_empty(), "{:?}", got.errors);
    assert_eq!(runner.seen(), [ZpoolCommand::List, ZpoolCommand::StatusX]);
    assert_eq!(ZpoolCommand::List.args(), ["list", "-Hp"]);
    assert_eq!(ZpoolCommand::StatusX.args(), ["status", "-x"]);

    let tank = pool(&got.pools, "tank");
    assert_eq!(tank.state, State::Healthy);
    assert_eq!(tank.size_bytes, Some(3_985_729_650_688));
    assert_eq!(tank.allocated_bytes, Some(1_229_782_938_624));
    assert_eq!(tank.free_bytes, Some(2_755_946_712_064));
    assert_eq!(tank.status_message, None);

    let backup = pool(&got.pools, "backup");
    assert_eq!(backup.state, State::Degraded);
    assert_eq!(backup.raw, Some(RawCode::text("zfs", "health", "DEGRADED")));
    assert!(
        backup
            .status_message
            .as_deref()
            .is_some_and(|m| m.starts_with("One or more devices"))
    );

    let odd = pool(&got.pools, "odd");
    assert_eq!(
        odd.state,
        State::Unknown,
        "unknown health keeps its raw code"
    );
    assert_eq!(odd.raw, Some(RawCode::text("zfs", "health", "NEWSTATE")));
    assert_eq!(odd.size_bytes, None, "'-' is omitted, not estimated");
}

#[tokio::test]
async fn zfs_online_pool_flagged_by_status_x_becomes_warning() {
    let status = "  pool: tank\n state: ONLINE\nstatus: One or more devices has experienced an unrecoverable error.\n";
    let got = ZfsCollector::new(CannedRunner::new(Ok(ZPOOL_LIST), Ok(status)))
        .collect()
        .await;
    let tank = pool(&got.pools, "tank");
    assert_eq!(tank.state, State::Warning);
    assert!(tank.status_message.is_some());
}

#[tokio::test]
async fn zfs_all_healthy_status_leaves_states_alone() {
    let got = ZfsCollector::new(CannedRunner::new(
        Ok(ZPOOL_LIST),
        Ok("all pools are healthy\n"),
    ))
    .collect()
    .await;
    assert_eq!(pool(&got.pools, "tank").state, State::Healthy);
    assert_eq!(pool(&got.pools, "backup").state, State::Degraded);
    assert!(parse_status_x("all pools are healthy\n").is_empty());
}

#[tokio::test]
async fn zfs_unavailable_is_reported_as_collector_error() {
    let runner = CannedRunner::new(Err("zpool not found in the allowlist"), Ok(""));
    let collectors: Vec<Arc<dyn Collector>> = vec![Arc::new(ZfsCollector::new(runner.clone()))];
    let export = collect_all(&collectors, &common::agent()).await;
    assert!(export.pools.is_empty(), "no pools are invented");
    assert_eq!(export.collectors[0].name, "zfs");
    assert!(!export.collectors[0].ok);
    assert!(
        export.collectors[0]
            .error
            .as_deref()
            .is_some_and(|e| e.contains("unavailable"))
    );
    assert_eq!(
        runner.seen(),
        [ZpoolCommand::List],
        "status is not run when list fails"
    );
}

#[tokio::test]
async fn zfs_status_failure_keeps_list_data_and_reports_error() {
    let got = ZfsCollector::new(CannedRunner::new(
        Ok(ZPOOL_LIST),
        Err("timed out after 5 s"),
    ))
    .collect()
    .await;
    assert_eq!(got.pools.len(), 3);
    assert_eq!(got.errors.len(), 1);
}

#[test]
fn zpool_list_parsing_is_strict() {
    let legacy = "tank\t100\t40\t60\t-\t3\t40\t1.00\tONLINE\t-\n";
    assert_eq!(
        parse_list(legacy).expect("10-column output")[0].state,
        State::Healthy
    );
    assert!(
        parse_list("tank\tONLINE\n").is_err(),
        "unknown shapes are errors, not guesses"
    );
    assert!(parse_list("").expect("no pools").is_empty());
}

#[tokio::test]
async fn collect_all_builds_a_v2_export() {
    let tree = common::sysfs_fixture();
    let collectors: Vec<Arc<dyn Collector>> = vec![
        Arc::new(LinuxSysfs::new(tree.path(), vec![])),
        Arc::new(ZfsCollector::new(CannedRunner::new(
            Ok(ZPOOL_LIST),
            Ok(ZPOOL_STATUS_X),
        ))),
    ];
    let export = collect_all(&collectors, &common::agent()).await;
    assert_eq!(export.format, Format::V2);
    OffsetDateTime::parse(&export.generated_at, &Rfc3339).expect("generatedAt is RFC 3339");
    assert_eq!(export.disks.len(), 2);
    assert_eq!(export.pools.len(), 7);
    let names: Vec<&str> = export.collectors.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["linux-sysfs", "zfs"]);
    assert!(export.collectors.iter().all(|c| c.ok && c.error.is_none()));
}

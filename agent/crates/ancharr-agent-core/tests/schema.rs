//! The committed JSON Schema is the contract: it must match the types, and real output must
//! validate against it. The file is committed; only ANCHARR_UPDATE_SCHEMA=1 rewrites it, and a
//! missing or stale file fails the test instead of being regenerated silently.
mod common;

use std::fs;
use std::path::Path;
use std::sync::Arc;

use ancharr_agent_core::collector::{Collector, collect_all};
use ancharr_agent_core::collectors::linux_sysfs::LinuxSysfs;
use ancharr_agent_core::collectors::zfs::ZfsCollector;
use ancharr_agent_core::export::schema_json;
use common::{CannedRunner, SCHEMA_PATH, ZPOOL_LIST, ZPOOL_STATUS_X};
use serde_json::{Value, json};

#[test]
fn committed_schema_matches_the_types() {
    let generated = schema_json();
    let path = Path::new(SCHEMA_PATH);
    if std::env::var_os("ANCHARR_UPDATE_SCHEMA").is_some() {
        fs::create_dir_all(path.parent().expect("schema dir")).expect("mkdir");
        fs::write(path, &generated).expect("write schema");
    }
    let committed = fs::read_to_string(path)
        .expect("schema/nas-export.v2.schema.json is missing: generate it with ANCHARR_UPDATE_SCHEMA=1 and commit it");
    assert_eq!(
        committed, generated,
        "schema is stale: rerun with ANCHARR_UPDATE_SCHEMA=1 and review the diff"
    );
}

async fn sample() -> Value {
    let tree = common::sysfs_fixture();
    let mount = tempfile::tempdir().expect("tempdir");
    let collectors: Vec<Arc<dyn Collector>> = vec![
        Arc::new(LinuxSysfs::new(
            tree.path(),
            vec![mount.path().to_path_buf(), mount.path().join("missing")],
        )),
        Arc::new(ZfsCollector::new(CannedRunner::new(
            Ok(ZPOOL_LIST),
            Ok(ZPOOL_STATUS_X),
        ))),
    ];
    serde_json::to_value(collect_all(&collectors, &common::agent()).await).expect("json")
}

#[tokio::test]
async fn collector_output_validates() {
    let export = sample().await;
    assert!(!export["volumes"].as_array().expect("volumes").is_empty());
    assert_eq!(
        export["collectors"][0]["ok"], false,
        "the missing mount is reported"
    );
    common::assert_valid(&export);
}

#[tokio::test]
async fn schema_rejects_contract_violations() {
    let validator = common::validator();
    let base = sample().await;
    let mut cases: Vec<(&str, Value)> = Vec::new();

    let mut v = base.clone();
    v["format"] = json!("ancharr.nas-export.v1");
    cases.push(("v1 format", v));
    let mut v = base.clone();
    v["disks"][0]["state"] = json!("fine");
    cases.push(("unknown state", v));
    let mut v = base.clone();
    v["disks"][0]["estimatedHealth"] = json!(99);
    cases.push(("extra field", v));
    let mut v = base.clone();
    v["agent"]["platform"] = json!("windows");
    cases.push(("unknown platform", v));
    let mut v = base.clone();
    v.as_object_mut().expect("object").remove("collectors");
    cases.push(("missing collectors", v));

    for (what, instance) in cases {
        assert!(!validator.is_valid(&instance), "{what} must be rejected");
    }
}

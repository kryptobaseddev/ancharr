//! Parity of the Rust Synology MIB port with Ancharr's TypeScript reader
//! (src/lib/adapters/nas.server.ts and the cases in nas.test.ts, tracked in the Ancharr monorepo;
//! this workspace lives at <repo>/agent). The TS tables are parsed from the tracked file at test
//! time, so any drift fails here, and a missing file is a failure, never a skip.
use std::fs;

use ancharr_agent_core::export::{RawCode, State};
use ancharr_agent_core::synology_mib::{
    DISK_HEALTH_STATUS, DISK_STATUS, RAID_STATUS, disk, disk_health_status, disk_status,
    raid_status,
};

const TS_READER: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../src/lib/adapters/nas.server.ts"
);

fn ts_table(src: &str, name: &str) -> Vec<(i64, String)> {
    let start = src
        .find(&format!("const {name}: Record<number, string> = {{"))
        .unwrap_or_else(|| panic!("{name} not in TS"));
    let block = &src[start..];
    let block = &block[..block.find("};").expect("table end")];
    block
        .lines()
        .filter_map(|line| {
            let (key, value) = line.trim().split_once(':')?;
            let code = key.trim().parse::<i64>().ok()?;
            Some((
                code,
                value
                    .trim()
                    .trim_end_matches(',')
                    .trim()
                    .trim_matches('"')
                    .to_owned(),
            ))
        })
        .collect()
}

fn rust_table(table: &[(i64, &str, State)]) -> Vec<(i64, String)> {
    table
        .iter()
        .map(|(code, label, _)| (*code, (*label).to_owned()))
        .collect()
}

#[test]
fn tables_match_the_typescript_reader_exactly() {
    let src = fs::read_to_string(TS_READER).expect(
        "src/lib/adapters/nas.server.ts must exist at <repo>/src: run inside the Ancharr monorepo",
    );
    assert_eq!(rust_table(DISK_STATUS), ts_table(&src, "diskStatus"));
    assert_eq!(rust_table(DISK_HEALTH_STATUS), ts_table(&src, "diskHealth"));
    assert_eq!(rust_table(RAID_STATUS), ts_table(&src, "raidStatus"));
    assert_eq!(ts_table(&src, "raidStatus").len(), 21);
    assert!(
        src.contains("`Unknown (code ${value})`"),
        "TS unknown-code label changed"
    );
}

#[test]
fn every_known_code_maps_through_its_table() {
    for (code, label, state) in DISK_STATUS {
        let m = disk_status(*code);
        assert_eq!((m.label.as_str(), m.state), (*label, *state));
        assert_eq!(m.raw, RawCode::int("synology-mib", "diskStatus", *code));
    }
    for (code, label, state) in DISK_HEALTH_STATUS {
        let m = disk_health_status(*code);
        assert_eq!((m.label.as_str(), m.state), (*label, *state));
    }
    for (code, label, state) in RAID_STATUS {
        let m = raid_status(*code);
        assert_eq!((m.label.as_str(), m.state), (*label, *state));
        assert_eq!(m.raw, RawCode::int("synology-mib", "raidStatus", *code));
    }
}

#[test]
fn unknown_codes_keep_the_raw_code_and_state_unknown() {
    for code in [0, 7, 99, -1] {
        let m = disk_status(code);
        if DISK_STATUS.iter().any(|(c, _, _)| *c == code) {
            continue;
        }
        assert_eq!(m.label, format!("Unknown (code {code})"));
        assert_eq!(m.state, State::Unknown);
        assert_eq!(m.raw, RawCode::int("synology-mib", "diskStatus", code));
    }
    assert_eq!(raid_status(22).state, State::Unknown);
    assert_eq!(raid_status(22).label, "Unknown (code 22)");
    assert_eq!(disk_health_status(5).label, "Unknown (code 5)");
}

/// The cases asserted in src/lib/adapters/nas.test.ts.
#[test]
fn typescript_test_cases_have_the_same_outcome() {
    // Drive 1: diskStatus 1, health 1 -> status "Healthy", detail starts "Normal".
    let d1 = disk(1, Some(1));
    assert_eq!(d1.primary.label, "Healthy");
    assert_eq!(d1.primary.state, State::Healthy);
    assert_eq!(d1.secondary.expect("detail").label, "Normal");
    // Drive 2: diskStatus 5, no health -> "Crashed", no detail from codes.
    let d2 = disk(5, None);
    assert_eq!(d2.primary.label, "Crashed");
    assert_eq!(d2.primary.state, State::Failed);
    assert!(d2.secondary.is_none());
    // Drive 3: health 9 decides even though unknown -> "Unknown (code 9)", detail "Normal".
    let d3 = disk(1, Some(9));
    assert_eq!(d3.primary.label, "Unknown (code 9)");
    assert_eq!(d3.primary.state, State::Unknown);
    assert_eq!(
        d3.primary.raw,
        RawCode::int("synology-mib", "diskHealthStatus", 9)
    );
    assert_eq!(d3.secondary.expect("detail").label, "Normal");
    // Storage Pool 1: raidStatus 11 -> "Degraded"; Volume 1: raidStatus 1 -> "Normal".
    assert_eq!(raid_status(11).label, "Degraded");
    assert_eq!(raid_status(11).state, State::Degraded);
    assert_eq!(raid_status(1).label, "Normal");
    assert_eq!(raid_status(1).state, State::Healthy);
}

//! Synology DiskStation MIB code tables, ported from Ancharr's v1 reader
//! (Ancharr's src/lib/adapters/nas.server.ts, "Synology DiskStation MIB Guide" Tables 3-4, 3-6, 3-8), with a v2
//! normalized state per code. No SNMP networking in this slice: this is the mapping only.
//!
//! Semantics kept from the TS reader:
//! - a code outside the table is labelled `Unknown (code N)` and is never translated by guessing
//!   (v2: `state: unknown`, raw code kept);
//! - for a disk, `diskHealthStatus` (DSM 7.1+) decides the status when it is exported, and
//!   `diskStatus` becomes secondary detail; otherwise `diskStatus` decides.
use crate::export::{RawCode, State};

pub const SOURCE: &str = "synology-mib";

/// Table 3-4 diskStatus.
pub const DISK_STATUS: &[(i64, &str, State)] = &[
    (1, "Normal", State::Healthy),
    (2, "Initialized", State::Healthy),
    (3, "Not initialized", State::Warning),
    (4, "System partition failed", State::Critical),
    (5, "Crashed", State::Failed),
    (6, "Disconnected", State::Critical),
];

/// Table 3-6 diskHealthStatus (DSM 7.1 and later).
pub const DISK_HEALTH_STATUS: &[(i64, &str, State)] = &[
    (1, "Healthy", State::Healthy),
    (2, "Warning", State::Warning),
    (3, "Critical", State::Critical),
    (4, "Failing", State::Failed),
];

/// Table 3-8 raidStatus. In-progress maintenance is warning; data-safe checks stay healthy.
pub const RAID_STATUS: &[(i64, &str, State)] = &[
    (1, "Normal", State::Healthy),
    (2, "Repairing", State::Degraded),
    (3, "Migrating", State::Warning),
    (4, "Expanding", State::Warning),
    (5, "Deleting", State::Warning),
    (6, "Creating", State::Warning),
    (7, "RAID syncing", State::Warning),
    (8, "Parity checking", State::Healthy),
    (9, "Assembling", State::Warning),
    (10, "Canceling", State::Warning),
    (11, "Degraded", State::Degraded),
    (12, "Crashed", State::Failed),
    (13, "Data scrubbing", State::Healthy),
    (14, "Deploying volume", State::Warning),
    (15, "Removing volume", State::Warning),
    (16, "Mounting SSD cache", State::Warning),
    (17, "Removing SSD cache", State::Warning),
    (18, "Expansion unfinished", State::Warning),
    (19, "Converting to multi-volume pool", State::Warning),
    (20, "Migrating SHR-1 to SHR-2", State::Warning),
    (21, "Unknown", State::Unknown),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mapped {
    /// The v1 label, identical to the TS reader's `code()` output.
    pub label: String,
    pub state: State,
    pub raw: RawCode,
}

fn lookup(table: &[(i64, &str, State)], field: &str, code: i64) -> Mapped {
    let (label, state) = match table.iter().find(|(c, _, _)| *c == code) {
        Some((_, label, state)) => ((*label).to_owned(), *state),
        None => (format!("Unknown (code {code})"), State::Unknown),
    };
    Mapped {
        label,
        state,
        raw: RawCode::int(SOURCE, field, code),
    }
}

pub fn disk_status(code: i64) -> Mapped {
    lookup(DISK_STATUS, "diskStatus", code)
}

pub fn disk_health_status(code: i64) -> Mapped {
    lookup(DISK_HEALTH_STATUS, "diskHealthStatus", code)
}

pub fn raid_status(code: i64) -> Mapped {
    lookup(RAID_STATUS, "raidStatus", code)
}

/// A disk's deciding code plus the secondary one (TS: `status` and the first `detail` part).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiskMapping {
    pub primary: Mapped,
    pub secondary: Option<Mapped>,
}

pub fn disk(disk_status_code: i64, health_code: Option<i64>) -> DiskMapping {
    match health_code {
        Some(h) => DiskMapping {
            primary: disk_health_status(h),
            secondary: Some(disk_status(disk_status_code)),
        },
        None => DiskMapping {
            primary: disk_status(disk_status_code),
            secondary: None,
        },
    }
}

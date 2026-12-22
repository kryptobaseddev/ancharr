//! Export contract v2 (`ancharr.nas-export.v2`). The JSON Schema in
//! `schema/nas-export.v2.schema.json` is generated from these types.
//!
//! Truthfulness rules: a field a platform cannot report is omitted (never `null`, never
//! estimated); an unknown vendor code keeps its raw value and gets [`State::Unknown`].
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// The only data path; the existing Ancharr reader already GETs it.
pub const EXPORT_PATH: &str = "/ancharr-nas-export.json";
/// Matches the v1 reader's per-array limit (`MAX_ITEMS` in nas.server.ts).
pub const MAX_ITEMS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum Format {
    #[serde(rename = "ancharr.nas-export.v2")]
    V2,
}

/// Normalized state. `unknown` means the source gave no health, or a code we do not know.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Healthy,
    Warning,
    Degraded,
    Critical,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum Platform {
    GenericLinux,
    SynologyDsm,
    UgreenUgos,
    Truenas,
    Unraid,
    Omv,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum RawValue {
    Int(i64),
    Text(String),
}

/// A vendor-native code exactly as read, e.g. `{source: "synology-mib", field: "raidStatus", code: 11}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RawCode {
    pub source: String,
    pub field: String,
    pub code: RawValue,
}

impl RawCode {
    pub fn text(source: &str, field: &str, code: &str) -> Self {
        Self {
            source: source.to_owned(),
            field: field.to_owned(),
            code: RawValue::Text(code.to_owned()),
        }
    }
    pub fn int(source: &str, field: &str, code: i64) -> Self {
        Self {
            source: source.to_owned(),
            field: field.to_owned(),
            code: RawValue::Int(code),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Agent {
    pub version: String,
    pub platform: Platform,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Disk {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotational: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature_celsius: Option<f64>,
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<RawCode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum PoolKind {
    Md,
    Zfs,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pool {
    pub name: String,
    pub kind: PoolKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allocated_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub free_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raid_devices: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degraded_devices: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_action: Option<String>,
    /// The tool's own message for a pool that needs attention (e.g. `zpool status -x`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_message: Option<String>,
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<RawCode>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Volume {
    pub mount_point: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_bytes: Option<u64>,
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<RawCode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectorStatus {
    pub name: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NasExport {
    pub format: Format,
    pub agent: Agent,
    /// RFC 3339 UTC time at which this collection started.
    pub generated_at: String,
    pub disks: Vec<Disk>,
    pub pools: Vec<Pool>,
    pub volumes: Vec<Volume>,
    pub collectors: Vec<CollectorStatus>,
}

/// The v2 JSON Schema, pretty-printed with a trailing newline (the committed file's exact bytes).
pub fn schema_json() -> String {
    let schema = schemars::schema_for!(NasExport);
    let mut out = serde_json::to_string_pretty(&schema).expect("a JSON Schema always serializes");
    out.push('\n');
    out
}

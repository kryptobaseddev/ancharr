//! Ancharr Agent core: a read-only, GET-only NAS telemetry exporter.
//!
//! Nothing here writes to disks, logs in anywhere or opens outbound connections. Collectors only
//! read sysfs files, call statvfs, or run the fixed `zpool` allowlist in [`collectors::zfs`].
#![forbid(unsafe_code)]

pub mod auth;
pub mod cache;
pub mod collector;
pub mod collectors;
pub mod config;
pub mod export;
pub mod platform;
pub mod server;
pub mod synology_mib;

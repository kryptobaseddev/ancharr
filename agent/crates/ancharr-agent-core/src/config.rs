//! TOML configuration. Every field has a safe default; unknown keys are rejected.
//!
//! The bind address is restricted to loopback (127.0.0.0/8, ::1). The agent speaks plain HTTP
//! and has no transport security yet, so a bearer token must never cross the LAN in clear text.
//! LAN binds stay refused until TLS lands. Wildcard, private, public and CGNAT/overlay addresses
//! are all refused, so configuration can never expose the agent to the LAN, WAN or remote routing.
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::export::Platform;

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("cannot read config: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid config: {0}")]
    Parse(#[from] toml::de::Error),
    #[error("invalid config: {0}")]
    Invalid(String),
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub bind: IpAddr,
    pub port: u16,
    /// Holds `token.argon2` (the token's Argon2id hash) and nothing else.
    pub data_dir: PathBuf,
    /// Overrides platform detection (see `platform::detect_from`); always wins over markers.
    pub platform: Option<Platform>,
    pub linux_sysfs: SysfsConfig,
    pub zfs: ZfsConfig,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SysfsConfig {
    pub enabled: bool,
    /// The sysfs root; tests point this at a synthetic temp tree.
    pub root: PathBuf,
    /// Absolute mount points reported through statvfs.
    pub mounts: Vec<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ZfsConfig {
    pub enabled: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 9180,
            data_dir: PathBuf::from("/var/lib/ancharr-agent"),
            platform: None,
            linux_sysfs: SysfsConfig::default(),
            zfs: ZfsConfig::default(),
        }
    }
}

impl Default for SysfsConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            root: PathBuf::from("/sys"),
            mounts: Vec::new(),
        }
    }
}

impl Config {
    pub fn from_toml(text: &str) -> Result<Self, ConfigError> {
        let config: Config = toml::from_str(text)?;
        config.validate()?;
        Ok(config)
    }

    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        Self::from_toml(&std::fs::read_to_string(path)?)
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        check_bind(self.bind).map_err(ConfigError::Invalid)?;
        if !self.data_dir.is_absolute() {
            return Err(ConfigError::Invalid(
                "data_dir must be an absolute path".into(),
            ));
        }
        if let Some(m) = self.linux_sysfs.mounts.iter().find(|m| !m.is_absolute()) {
            return Err(ConfigError::Invalid(format!(
                "mount point {} must be absolute",
                m.display()
            )));
        }
        Ok(())
    }
}

/// Loopback only until the agent has transport security (plain HTTP must not carry the token
/// over a network). Every other address, including private LAN ranges, is refused.
pub fn check_bind(ip: IpAddr) -> Result<(), String> {
    if ip.is_loopback() {
        Ok(())
    } else {
        Err(format!(
            "bind {ip} refused: only loopback is allowed until TLS is supported"
        ))
    }
}

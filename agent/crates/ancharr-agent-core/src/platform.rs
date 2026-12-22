//! Platform detection: explicit config wins, then conservative read-only markers, else generic.
//!
//! Only markers the vendors document for their own app runtimes are used. Each is an environment
//! variable the platform sets for the agent's process, so nothing is probed, executed or read from
//! the appliance:
//! - Synology DSM: `SYNOPKG_PKGNAME` and `SYNOPKG_DSM_VERSION_MAJOR`, set for package scripts
//!   (DSM Developer Guide, "Script Environment Variables"). No Ancharr SPK ships yet: detection
//!   relies on a future SPK starting the agent from its start-stop-status script with that script
//!   environment preserved (not scrubbed). Otherwise the agent reports `generic-linux` unless the
//!   config sets the platform.
//! - UGREEN UGOS Pro: `UGAPP_INSTALL_DIR` and `UGAPP_DATA_DIR`, set for every native app
//!   process (UGOS Pro developer docs, "Runtime Environment"; the `UGAPP_` prefix is reserved).
//!
//! Files such as `/var/packages/<name>` are deliberately not used: both vendors use that layout,
//! and UGOS apps see a restricted filesystem view. Missing, incomplete or conflicting markers
//! (both platforms at once) fall back to `generic-linux`. TrueNAS, Unraid and OMV are detected
//! only through explicit config until their markers are verified.
use std::ffi::OsString;
use std::path::Path;

use crate::export::Platform;

/// Detect from this process's environment.
pub fn detect(configured: Option<Platform>) -> Platform {
    detect_from(configured, |name| std::env::var_os(name))
}

/// Detection over an injected environment lookup (synthetic in tests).
pub fn detect_from(
    configured: Option<Platform>,
    env: impl Fn(&str) -> Option<OsString>,
) -> Platform {
    if let Some(platform) = configured {
        return platform;
    }
    let set = |name: &str| env(name).filter(|value| !value.is_empty());
    let dsm = set("SYNOPKG_PKGNAME").is_some()
        && set("SYNOPKG_DSM_VERSION_MAJOR")
            .and_then(|v| v.into_string().ok())
            .is_some_and(|v| v.bytes().all(|b| b.is_ascii_digit()));
    let absolute = |name: &str| set(name).is_some_and(|v| Path::new(&v).is_absolute());
    let ugos = absolute("UGAPP_INSTALL_DIR") && absolute("UGAPP_DATA_DIR");
    match (dsm, ugos) {
        (true, false) => Platform::SynologyDsm,
        (false, true) => Platform::UgreenUgos,
        _ => Platform::GenericLinux,
    }
}

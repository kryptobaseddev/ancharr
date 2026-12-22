//! Config validation and token storage, with temp dirs only.
mod common;

use std::net::IpAddr;
use std::os::unix::fs::PermissionsExt;

use ancharr_agent_core::auth::{
    TOKEN_FILE, TOKEN_HANDOFF_FILE, TokenVerifier, generate_token, hash_token, load_or_init_with,
    write_token_handoff,
};
use ancharr_agent_core::config::{Config, check_bind};
use ancharr_agent_core::export::Platform;
use ancharr_agent_core::platform::{detect, detect_from};

#[test]
fn defaults_bind_loopback() {
    let config = Config::from_toml("").expect("empty config is valid");
    assert_eq!(config.bind, "127.0.0.1".parse::<IpAddr>().expect("ip"));
    assert_eq!(config.port, 9180);
    assert!(config.linux_sysfs.enabled && !config.zfs.enabled);
    // Empty synthetic environment: vendor markers inherited by the test process must not leak in.
    assert_eq!(
        detect_from(config.platform, |_| None),
        Platform::GenericLinux
    );
}

#[test]
fn bind_is_loopback_only_until_tls() {
    for ok in ["127.0.0.1", "127.0.0.2", "::1"] {
        assert!(check_bind(ok.parse().expect("ip")).is_ok(), "{ok}");
        assert!(
            Config::from_toml(&format!("bind = \"{ok}\"")).is_ok(),
            "{ok}"
        );
    }
    for refused in [
        "0.0.0.0",
        "::",
        "10.0.0.5",
        "172.16.3.4",
        "192.168.1.20",
        "169.254.1.1",
        "fd00::1",
        "fe80::1",
        "8.8.8.8",
        "100.64.1.1",
        "2001:db8::1",
        "224.0.0.1",
    ] {
        assert!(
            check_bind(refused.parse().expect("ip")).is_err(),
            "{refused}"
        );
        assert!(
            Config::from_toml(&format!("bind = \"{refused}\"")).is_err(),
            "{refused}"
        );
    }
}

#[test]
fn config_is_strict() {
    assert!(
        Config::from_toml("listen_wan = true").is_err(),
        "unknown keys are rejected"
    );
    assert!(
        Config::from_toml("[linux_sysfs]\nmounts = [\"volume1\"]").is_err(),
        "relative mount"
    );
    assert!(Config::from_toml("data_dir = \"relative\"").is_err());
    let c = Config::from_toml("platform = \"truenas\"\n[linux_sysfs]\nroot = \"/synthetic/sys\"\nmounts = [\"/volume1\"]\n[zfs]\nenabled = true\n")
        .expect("full config");
    assert_eq!(detect(c.platform), Platform::Truenas);
    assert!(c.zfs.enabled);
    assert!(Config::from_toml("platform = \"windows\"").is_err());
}

#[test]
fn first_run_stores_only_the_argon2id_hash() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = dir.path().join("data");
    let (verifier, token) = load_or_init_with(&data, common::cheap_params()).expect("init");
    let token = token.expect("token is returned once on first run");
    assert_eq!(token.len(), 64);
    assert!(token.bytes().all(|b| b.is_ascii_hexdigit()));
    assert!(verifier.verify(token.as_bytes()));

    let path = data.join(TOKEN_FILE);
    let stored = std::fs::read_to_string(&path).expect("hash file");
    assert!(stored.starts_with("$argon2id$v=19$"), "{stored}");
    assert!(!stored.contains(&token), "the plain token is never stored");
    assert_eq!(
        std::fs::metadata(&path).expect("meta").permissions().mode() & 0o777,
        0o600
    );

    let (again, none) = load_or_init_with(&data, common::cheap_params()).expect("reload");
    assert!(none.is_none(), "the token is shown only once");
    assert!(again.verify(token.as_bytes()));
    assert!(!again.verify(b"not-the-token"));
}

#[test]
fn corrupt_or_foreign_hashes_are_refused() {
    assert!(TokenVerifier::from_phc("not a hash").is_err());
    assert!(
        TokenVerifier::from_phc(
            "$argon2i$v=19$m=8,t=1,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaA"
        )
        .is_err()
    );
}

#[test]
fn production_hash_uses_argon2id_defaults() {
    let phc = hash_token("synthetic", argon2::Params::default()).expect("hash");
    assert!(phc.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"), "{phc}");
}

#[test]
fn tokens_are_random() {
    assert_ne!(generate_token().expect("a"), generate_token().expect("b"));
}

#[test]
fn token_handoff_is_private_and_never_overwritten() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().expect("tempdir");
    let path = write_token_handoff(dir.path(), "synthetic-handoff-token").expect("handoff");
    assert_eq!(path, dir.path().join(TOKEN_HANDOFF_FILE));
    let mode = std::fs::metadata(&path).expect("meta").permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    assert!(
        write_token_handoff(dir.path(), "other").is_err(),
        "an existing handoff is never replaced"
    );
    assert_eq!(
        std::fs::read_to_string(&path).expect("read"),
        "synthetic-handoff-token\n"
    );
}

fn env<'a>(vars: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<std::ffi::OsString> + 'a {
    move |name| {
        vars.iter()
            .find(|(k, _)| *k == name)
            .map(|(_, v)| (*v).into())
    }
}

const DSM: [(&str, &str); 2] = [
    ("SYNOPKG_PKGNAME", "ancharr-agent"),
    ("SYNOPKG_DSM_VERSION_MAJOR", "7"),
];
const UGOS: [(&str, &str); 2] = [
    ("UGAPP_INSTALL_DIR", "/var/packages/com.example.agent"),
    ("UGAPP_DATA_DIR", "/var/packages/com.example.agent/data"),
];

#[test]
fn documented_markers_detect_dsm_and_ugos() {
    assert_eq!(detect_from(None, env(&DSM)), Platform::SynologyDsm);
    assert_eq!(detect_from(None, env(&UGOS)), Platform::UgreenUgos);
}

#[test]
fn explicit_config_always_wins() {
    assert_eq!(detect_from(Some(Platform::Omv), env(&DSM)), Platform::Omv);
    assert_eq!(
        detect_from(Some(Platform::GenericLinux), env(&UGOS)),
        Platform::GenericLinux
    );
}

#[test]
fn uncertain_or_conflicting_markers_stay_generic() {
    let both: Vec<(&str, &str)> = DSM.iter().chain(UGOS.iter()).copied().collect();
    for vars in [
        &[][..],
        &both[..],
        &DSM[..1],
        &UGOS[..1],
        &[("SYNOPKG_PKGNAME", "x"), ("SYNOPKG_DSM_VERSION_MAJOR", "")][..],
        &[
            ("SYNOPKG_PKGNAME", "x"),
            ("SYNOPKG_DSM_VERSION_MAJOR", "seven"),
        ][..],
        &[("SYNOPKG_PKGNAME", ""), ("SYNOPKG_DSM_VERSION_MAJOR", "7")][..],
        &[
            ("UGAPP_INSTALL_DIR", "relative/dir"),
            ("UGAPP_DATA_DIR", "/data"),
        ][..],
        &[("UGAPP_INSTALL_DIR", "/app"), ("UGAPP_DATA_DIR", "")][..],
    ] {
        assert_eq!(
            detect_from(None, env(vars)),
            Platform::GenericLinux,
            "{vars:?}"
        );
    }
}

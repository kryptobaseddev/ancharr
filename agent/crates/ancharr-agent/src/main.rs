//! `ancharr-agent [--config <path>]`: serve the read-only NAS export.
#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::process::ExitCode;

use ancharr_agent_core::auth;
use ancharr_agent_core::config::Config;
use ancharr_agent_core::server;
use tracing_subscriber::EnvFilter;

const DEFAULT_CONFIG: &str = "/etc/ancharr-agent/config.toml";
const USAGE: &str = "usage: ancharr-agent [--config <path>] [--version]";

fn parse_args() -> Result<Option<PathBuf>, String> {
    let mut args = std::env::args().skip(1);
    let mut config = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--config" => config = Some(PathBuf::from(args.next().ok_or("--config needs a path")?)),
            "--version" => {
                println!("ancharr-agent {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            "--help" | "-h" => {
                println!("{USAGE}");
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument {other:?}\n{USAGE}")),
        }
    }
    Ok(config)
}

fn load_config(explicit: Option<PathBuf>) -> Result<Config, String> {
    match explicit {
        Some(path) => Config::load(&path).map_err(|e| e.to_string()),
        None if std::path::Path::new(DEFAULT_CONFIG).exists() => {
            Config::load(std::path::Path::new(DEFAULT_CONFIG)).map_err(|e| e.to_string())
        }
        None => {
            tracing::info!("no config file at {DEFAULT_CONFIG}; using defaults (bind 127.0.0.1)");
            Ok(Config::default())
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .init();

    let config = match parse_args().and_then(load_config) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("ancharr-agent: {error}");
            return ExitCode::from(2);
        }
    };
    let (verifier, new_token) = match auth::load_or_init(&config.data_dir) {
        Ok(loaded) => loaded,
        Err(error) => {
            tracing::error!(%error, "cannot load or create the access token");
            return ExitCode::FAILURE;
        }
    };
    if let Some(token) = new_token {
        // Never printed or logged: handed off once through a 0600 file the platform bridge reads
        // and deletes. Only its Argon2id hash stays in the data dir.
        match auth::write_token_handoff(&config.data_dir, &token) {
            Ok(path) => {
                tracing::info!(path = %path.display(), "new access token stored for one-time pickup")
            }
            Err(error) => {
                tracing::error!(%error, "cannot store the one-time token handoff");
                return ExitCode::FAILURE;
            }
        }
    }
    let listener = match server::bind(&config).await {
        Ok(listener) => listener,
        Err(error) => {
            tracing::error!(%error, "cannot bind {}:{}", config.bind, config.port);
            return ExitCode::FAILURE;
        }
    };
    if let Ok(addr) = listener.local_addr() {
        tracing::info!(%addr, "serving GET-only NAS export");
    }
    match server::serve(
        listener,
        server::router(server::build_state(&config, verifier)),
    )
    .await
    {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            tracing::error!(%error, "server stopped");
            ExitCode::FAILURE
        }
    }
}

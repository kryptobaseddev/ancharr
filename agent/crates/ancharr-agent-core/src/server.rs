//! The HTTP surface: `GET /ancharr-nas-export.json` (bearer token) and `GET /healthz`.
//! Any other method is 405, any other path 404, any request body 413. No CORS headers are ever
//! sent, there are no write endpoints, and the request headers (including the token) are never
//! logged.
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use tokio::net::TcpListener;
use tower_http::timeout::TimeoutLayer;

use crate::auth::TokenVerifier;
use crate::cache::{CACHE_TTL, ExportCache};
use crate::collector::Collector;
use crate::collectors::linux_sysfs::LinuxSysfs;
use crate::collectors::zfs::ZfsCollector;
use crate::config::Config;
use crate::export::{Agent, EXPORT_PATH};
use crate::platform;

/// Whole-request time limit (collection itself is bounded per collector).
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const HEALTH_PATH: &str = "/healthz";

#[derive(Clone)]
pub struct AppState {
    pub cache: Arc<ExportCache>,
    pub verifier: Arc<TokenVerifier>,
}

/// The collectors and cache a config selects.
pub fn build_state(config: &Config, verifier: TokenVerifier) -> AppState {
    let mut collectors: Vec<Arc<dyn Collector>> = Vec::new();
    if config.linux_sysfs.enabled {
        collectors.push(Arc::new(LinuxSysfs::new(
            config.linux_sysfs.root.clone(),
            config.linux_sysfs.mounts.clone(),
        )));
    }
    if config.zfs.enabled {
        collectors.push(Arc::new(ZfsCollector::system()));
    }
    let agent = Agent {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        platform: platform::detect(config.platform),
    };
    AppState {
        cache: Arc::new(ExportCache::new(collectors, agent, CACHE_TTL)),
        verifier: Arc::new(verifier),
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route(EXPORT_PATH, get(export))
        .route(HEALTH_PATH, get(healthz))
        .fallback(not_found)
        .layer(middleware::from_fn(guard))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            REQUEST_TIMEOUT,
        ))
        .with_state(state)
}

/// GET only (HEAD included in the refusal) and no request body at all.
async fn guard(req: Request, next: Next) -> Response {
    if req.method() != Method::GET {
        return (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "GET")]).into_response();
    }
    let headers = req.headers();
    let has_body = headers.contains_key(header::TRANSFER_ENCODING)
        || headers
            .get(header::CONTENT_LENGTH)
            .is_some_and(|v| v.as_bytes() != b"0");
    if has_body {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    next.run(req).await
}

fn bearer(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    value.strip_prefix("Bearer ").map(|t| t.trim().to_owned())
}

async fn export(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !state.verifier.check(bearer(&headers)).await {
        tracing::warn!(
            path = EXPORT_PATH,
            "export request rejected: missing or invalid bearer token"
        );
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
        )
            .into_response();
    }
    let export = state.cache.get().await;
    match serde_json::to_vec(export.as_ref()) {
        Ok(body) => (
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::CACHE_CONTROL, "no-store"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            body,
        )
            .into_response(),
        Err(error) => {
            tracing::error!(%error, "export serialization failed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

async fn healthz() -> Response {
    ([(header::CACHE_CONTROL, "no-store")], "ok").into_response()
}

async fn not_found() -> StatusCode {
    StatusCode::NOT_FOUND
}

/// Bind the configured address (already validated by [`crate::config::check_bind`]).
pub async fn bind(config: &Config) -> std::io::Result<TcpListener> {
    TcpListener::bind(SocketAddr::new(config.bind, config.port)).await
}

pub async fn serve(listener: TcpListener, app: Router) -> std::io::Result<()> {
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
}

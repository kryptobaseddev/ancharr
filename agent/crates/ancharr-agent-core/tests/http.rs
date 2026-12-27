//! In-process HTTP tests via tower::ServiceExt::oneshot (no sockets).
mod common;

use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ancharr_agent_core::auth::TokenVerifier;
use ancharr_agent_core::cache::ExportCache;
use ancharr_agent_core::collector::Collector;
use ancharr_agent_core::export::EXPORT_PATH;
use ancharr_agent_core::server::{AppState, HEALTH_PATH, router};
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use common::{FakeCollector, TOKEN};
use tower::ServiceExt;

fn app() -> (axum::Router, Arc<TokenVerifier>, Arc<FakeCollector>) {
    let collector = Arc::new(FakeCollector::default());
    let verifier = Arc::new(common::verifier());
    let collectors: Vec<Arc<dyn Collector>> = vec![collector.clone()];
    let cache = Arc::new(ExportCache::new(
        collectors,
        common::agent(),
        Duration::from_secs(60),
    ));
    (
        router(AppState {
            cache,
            verifier: verifier.clone(),
        }),
        verifier,
        collector,
    )
}

async fn send(app: &axum::Router, request: Request<Body>) -> (StatusCode, HeaderMap, Vec<u8>) {
    let response = app.clone().oneshot(request).await.expect("infallible");
    let status = response.status();
    let headers = response.headers().clone();
    let body = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .expect("body")
        .to_vec();
    (status, headers, body)
}

fn get(uri: &str, auth: Option<&str>) -> Request<Body> {
    let mut builder = Request::builder().method(Method::GET).uri(uri);
    if let Some(auth) = auth {
        builder = builder.header(header::AUTHORIZATION, auth);
    }
    builder.body(Body::empty()).expect("request")
}

fn bearer() -> String {
    format!("Bearer {TOKEN}")
}

#[tokio::test]
async fn healthz_needs_no_token_and_exposes_no_data() {
    let (app, verifier, collector) = app();
    let (status, _, body) = send(&app, get(HEALTH_PATH, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"ok");
    assert_eq!(verifier.attempts(), 0);
    assert_eq!(collector.calls(), 0, "healthz must not trigger collection");
}

#[tokio::test]
async fn missing_wrong_and_right_token() {
    let (app, verifier, collector) = app();

    let (status, headers, body) = send(&app, get(EXPORT_PATH, None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        headers.get(header::WWW_AUTHENTICATE).expect("challenge"),
        "Bearer"
    );
    assert!(body.is_empty());

    for wrong in ["Bearer nope", "Bearer ", "Basic c3ludGhldGlj", TOKEN] {
        let (status, _, _) = send(&app, get(EXPORT_PATH, Some(wrong))).await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "{wrong:?} must be refused"
        );
    }
    assert_eq!(
        collector.calls(),
        0,
        "no data is collected for refused requests"
    );

    let (status, headers, body) = send(&app, get(EXPORT_PATH, Some(bearer().as_str()))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get(header::CONTENT_TYPE).expect("type"),
        "application/json"
    );
    assert_eq!(
        headers.get(header::CACHE_CONTROL).expect("cache"),
        "no-store"
    );
    let json: serde_json::Value = serde_json::from_slice(&body).expect("json");
    assert_eq!(json["format"], "ancharr.nas-export.v2");

    // Constant-time path: every request, refused or not, ran exactly one Argon2id derivation.
    assert_eq!(verifier.attempts(), 6);
}

#[test]
fn verifier_runs_the_same_derivation_for_every_input() {
    let verifier = common::verifier();
    let same_length_wrong = "x".repeat(TOKEN.len());
    assert!(!verifier.verify(b""));
    assert!(!verifier.verify(same_length_wrong.as_bytes()));
    assert!(!verifier.verify(&TOKEN.as_bytes()[..TOKEN.len() - 1]));
    assert!(verifier.verify(TOKEN.as_bytes()));
    assert_eq!(verifier.attempts(), 4);
    assert_eq!(
        format!("{verifier:?}"),
        "TokenVerifier { .. }",
        "Debug must not expose hash material"
    );
}

#[tokio::test]
async fn other_methods_are_405_and_other_paths_404() {
    let (app, _, _) = app();
    for (method, path) in [
        (Method::POST, EXPORT_PATH),
        (Method::PUT, EXPORT_PATH),
        (Method::DELETE, EXPORT_PATH),
        (Method::HEAD, EXPORT_PATH),
        (Method::OPTIONS, EXPORT_PATH),
        (Method::PATCH, HEALTH_PATH),
        (Method::POST, "/nope"),
    ] {
        let request = Request::builder()
            .method(method.clone())
            .uri(path)
            .header(header::AUTHORIZATION, bearer())
            .body(Body::empty())
            .expect("request");
        let (status, headers, _) = send(&app, request).await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{method} {path}");
        assert_eq!(headers.get(header::ALLOW).expect("allow"), "GET");
    }
    for path in [
        "/",
        "/nope",
        "/ancharr-nas-export.json/x",
        "/healthz/",
        "/metrics",
    ] {
        let (status, _, _) = send(&app, get(path, Some(bearer().as_str()))).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn request_bodies_are_refused() {
    let (app, verifier, _) = app();
    let request = Request::builder()
        .method(Method::GET)
        .uri(EXPORT_PATH)
        .header(header::AUTHORIZATION, bearer())
        .header(header::CONTENT_LENGTH, "5")
        .body(Body::from("hello"))
        .expect("request");
    let (status, _, _) = send(&app, request).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(verifier.attempts(), 0, "refused before auth");
}

#[tokio::test]
async fn no_cors_headers_are_sent() {
    let (app, _, _) = app();
    let request = Request::builder()
        .method(Method::GET)
        .uri(EXPORT_PATH)
        .header(header::AUTHORIZATION, bearer())
        .header(header::ORIGIN, "http://example.invalid")
        .body(Body::empty())
        .expect("request");
    let (status, headers, _) = send(&app, request).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        headers
            .keys()
            .all(|k| !k.as_str().starts_with("access-control-")),
        "{headers:?}"
    );
}

#[tokio::test]
async fn served_export_validates_against_the_schema() {
    let (app, _, _) = app();
    let (_, _, body) = send(&app, get(EXPORT_PATH, Some(bearer().as_str()))).await;
    let json: serde_json::Value = serde_json::from_slice(&body).expect("json");
    common::assert_valid(&json);
}

#[tokio::test]
async fn repeated_requests_within_ttl_use_the_cache() {
    let (app, _, collector) = app();
    let (_, _, first) = send(&app, get(EXPORT_PATH, Some(bearer().as_str()))).await;
    let (_, _, second) = send(&app, get(EXPORT_PATH, Some(bearer().as_str()))).await;
    assert_eq!(collector.calls(), 1);
    assert_eq!(first, second, "same cached document, same generatedAt");
}

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("lock").extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn logs_never_contain_the_token() {
    let captured = Captured::default();
    let writer = captured.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    // For the whole process: with a subscriber on this thread only, a test on another thread that logs
    // first can switch the same log line off for everyone.
    tracing::subscriber::set_global_default(subscriber).expect("the only global subscriber");
    tracing::callsite::rebuild_interest_cache();

    let (app, _, _) = app();
    let wrong = format!("Bearer {TOKEN}-wrong");
    send(&app, get(EXPORT_PATH, Some(wrong.as_str()))).await;
    send(&app, get(EXPORT_PATH, Some(bearer().as_str()))).await;

    let logs = String::from_utf8(captured.0.lock().expect("lock").clone()).expect("utf8");
    assert!(
        logs.contains("export request rejected"),
        "the refusal is logged: {logs}"
    );
    assert!(!logs.contains(TOKEN), "a token leaked into the logs");
    assert!(
        !logs.contains("Bearer"),
        "an Authorization header leaked into the logs"
    );
}

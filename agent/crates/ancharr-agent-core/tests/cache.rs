//! Cache behaviour under tokio's paused clock (deterministic, no sleeping).
mod common;

use std::sync::Arc;
use std::time::Duration;

use ancharr_agent_core::cache::{CACHE_TTL, ExportCache};
use ancharr_agent_core::collector::Collector;
use common::FakeCollector;

fn cache() -> (ExportCache, Arc<FakeCollector>) {
    let fake = Arc::new(FakeCollector::default());
    let collectors: Vec<Arc<dyn Collector>> = vec![fake.clone()];
    (
        ExportCache::new(collectors, common::agent(), CACHE_TTL),
        fake,
    )
}

#[test]
fn ttl_is_sixty_seconds() {
    assert_eq!(CACHE_TTL, Duration::from_secs(60));
}

#[tokio::test(start_paused = true)]
async fn collects_at_most_once_per_ttl() {
    let (cache, fake) = cache();
    let first = cache.get().await;
    let again = cache.get().await;
    assert_eq!(fake.calls(), 1);
    assert!(Arc::ptr_eq(&first, &again));

    tokio::time::advance(Duration::from_secs(59)).await;
    cache.get().await;
    assert_eq!(fake.calls(), 1, "still fresh at 59 s");

    tokio::time::advance(Duration::from_secs(2)).await;
    let refreshed = cache.get().await;
    assert_eq!(fake.calls(), 2, "stale after 60 s");
    assert!(!Arc::ptr_eq(&first, &refreshed));
}

#[tokio::test(start_paused = true)]
async fn concurrent_requests_share_one_collection() {
    let (cache, fake) = cache();
    let (a, b, c) = tokio::join!(cache.get(), cache.get(), cache.get());
    assert_eq!(fake.calls(), 1);
    assert!(Arc::ptr_eq(&a, &b) && Arc::ptr_eq(&b, &c));
}

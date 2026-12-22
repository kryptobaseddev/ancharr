//! 60-second export cache. Collection is single-flight: concurrent requests wait for one run, so
//! polling can never make collectors run more often than once per TTL (keeps disks asleep).
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Mutex;
use tokio::time::Instant;

use crate::collector::{Collector, collect_all};
use crate::export::{Agent, NasExport};

pub const CACHE_TTL: Duration = Duration::from_secs(60);

pub struct ExportCache {
    collectors: Vec<Arc<dyn Collector>>,
    agent: Agent,
    ttl: Duration,
    slot: Mutex<Option<(Instant, Arc<NasExport>)>>,
}

impl ExportCache {
    pub fn new(collectors: Vec<Arc<dyn Collector>>, agent: Agent, ttl: Duration) -> Self {
        Self {
            collectors,
            agent,
            ttl,
            slot: Mutex::new(None),
        }
    }

    /// The cached export, collecting afresh only when it is older than the TTL.
    pub async fn get(&self) -> Arc<NasExport> {
        let mut slot = self.slot.lock().await;
        if let Some((at, export)) = slot.as_ref()
            && at.elapsed() < self.ttl
        {
            return Arc::clone(export);
        }
        let export = Arc::new(collect_all(&self.collectors, &self.agent).await);
        *slot = Some((Instant::now(), Arc::clone(&export)));
        export
    }
}

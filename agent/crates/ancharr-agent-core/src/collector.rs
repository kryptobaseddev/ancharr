//! The collector trait and the code that merges collector results into one export.
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

use crate::export::{Agent, CollectorStatus, Disk, Format, MAX_ITEMS, NasExport, Pool, Volume};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Upper bound for one collector run; a slow source becomes `collectors[].error`.
pub const COLLECTOR_TIMEOUT: Duration = Duration::from_secs(10);

/// What one collector found. Any error makes the collector `ok: false`; items it did read stay.
#[derive(Debug, Default)]
pub struct Collected {
    pub disks: Vec<Disk>,
    pub pools: Vec<Pool>,
    pub volumes: Vec<Volume>,
    pub errors: Vec<String>,
}

impl Collected {
    pub fn failed(error: impl Into<String>) -> Self {
        Self {
            errors: vec![error.into()],
            ..Self::default()
        }
    }
}

/// A read-only data source. Implementations must never write, log in or reach the network.
pub trait Collector: Send + Sync {
    fn name(&self) -> &'static str;
    fn collect(&self) -> BoxFuture<'_, Collected>;
}

fn now_rfc3339() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("the current UTC time formats as RFC 3339")
}

fn cap<T>(items: &mut Vec<T>, what: &str, notes: &mut Vec<String>) {
    if items.len() > MAX_ITEMS {
        notes.push(format!(
            "{what} truncated from {} to {MAX_ITEMS} items",
            items.len()
        ));
        items.truncate(MAX_ITEMS);
    }
}

/// Run every collector once (sequentially, each with [`COLLECTOR_TIMEOUT`]) and build the export.
pub async fn collect_all(collectors: &[Arc<dyn Collector>], agent: &Agent) -> NasExport {
    let mut export = NasExport {
        format: Format::V2,
        agent: agent.clone(),
        generated_at: now_rfc3339(),
        disks: Vec::new(),
        pools: Vec::new(),
        volumes: Vec::new(),
        collectors: Vec::new(),
    };
    for collector in collectors {
        let mut errors = Vec::new();
        match tokio::time::timeout(COLLECTOR_TIMEOUT, collector.collect()).await {
            Ok(mut got) => {
                errors.append(&mut got.errors);
                export.disks.append(&mut got.disks);
                export.pools.append(&mut got.pools);
                export.volumes.append(&mut got.volumes);
            }
            Err(_) => errors.push(format!("timed out after {} s", COLLECTOR_TIMEOUT.as_secs())),
        }
        let error = (!errors.is_empty()).then(|| errors.join("; "));
        export.collectors.push(CollectorStatus {
            name: collector.name().to_owned(),
            ok: error.is_none(),
            error,
        });
    }
    let mut notes = Vec::new();
    cap(&mut export.disks, "disks", &mut notes);
    cap(&mut export.pools, "pools", &mut notes);
    cap(&mut export.volumes, "volumes", &mut notes);
    if !notes.is_empty() {
        export.collectors.push(CollectorStatus {
            name: "export".to_owned(),
            ok: false,
            error: Some(notes.join("; ")),
        });
    }
    export
}

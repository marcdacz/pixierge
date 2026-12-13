//! Durable local catalog: schema lifecycle, identity, repository and the six
//! read/write command contracts approved in PX-02-S01.
//!
//! The module is macOS-only today because registration reuses
//! [`crate::scoped_source::ScopedSource`] for root validation. It holds no UI,
//! no scanner and no thumbnails: indexing (T02), import recovery (T03) and the
//! frontend wiring (T04) are separate tasks.

pub mod error;
pub mod fold;
pub mod pattern;
pub mod payload;
pub mod probe;
pub mod repo;
pub mod scan;
pub mod schema;
pub mod service;
pub mod store;
pub mod timefmt;

#[cfg(test)]
mod search_perf;

pub use error::{CatalogError, Conflict, ErrorEnvelope, OverlapRelation};
pub use payload::StoreStatus;
pub use scan::{ScanControl, StopReason};
pub use service::{CatalogService, ScanSession};
pub use store::{CatalogStore, StoreState};

/// A public identifier. UUIDv7 is time-ordered, so equal names sort stably
/// without exposing the internal row id.
pub fn new_id() -> String {
    uuid::Uuid::now_v7().to_string()
}

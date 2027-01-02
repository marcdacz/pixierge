//! Host-side bridge logic for the approved PX-02-T04 production contract.
//!
//! Everything that can be decided without Tauri lives here so it is exercised
//! by ordinary tests: the typed rejection envelope, the one-picker guard, the
//! single-use replacement candidate cache, the per-job delivery gate and the
//! two-read preview limit. The Tauri commands in `main.rs` are thin wrappers.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use pixierge_core::catalog::payload::{ScanEvent, ScanOutcome};
use pixierge_core::catalog::{CatalogError, ErrorEnvelope};
use serde_json::{json, Value};

pub const SCAN_EVENT_CHANNEL: &str = "scan:event";
pub const SCAN_FINISHED_CHANNEL: &str = "scan:finished";
pub const SCAN_ERROR_CHANNEL: &str = "scan:error";

/// How long an unconfirmed replacement candidate stays usable.
pub const REPLACEMENT_TTL: Duration = Duration::from_secs(600);
const MAX_PENDING_REPLACEMENTS: usize = 8;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The engine's approved envelope, unchanged. Commands return this as their
/// rejection value so the renderer can branch on `code` without parsing text.
pub fn catalog_envelope(error: CatalogError) -> ErrorEnvelope {
    error.envelope()
}

/// The one host-raised code: `add_library` while a panel is already open.
pub fn picker_busy() -> ErrorEnvelope {
    ErrorEnvelope {
        code: "PICKER_BUSY",
        message: "A folder chooser is already open.".to_owned(),
        retryable: true,
        conflict: None,
        replacement_token: None,
    }
}

pub fn source_expired() -> ErrorEnvelope {
    CatalogError::SourceExpired.envelope()
}

pub fn invalid_request() -> ErrorEnvelope {
    CatalogError::InvalidRequest.envelope()
}

/// A scan job's identity, copied verbatim from its started frame. Every later
/// frame repeats these values; nothing is regenerated host-side.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobIds {
    pub job_id: String,
    pub source_id: String,
    pub run_id: String,
}

impl JobIds {
    pub fn from_started(event: &ScanEvent) -> Self {
        Self {
            job_id: event.job_id.clone(),
            source_id: event.source_id.clone(),
            run_id: event.run_id.clone(),
        }
    }
}

/// One message waiting for (or already past) the delivery gate: a channel, the
/// job identity it repeats and the payload under its contract key.
#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub channel: &'static str,
    ids: JobIds,
    body_key: &'static str,
    body: Value,
}

impl Message {
    fn new(channel: &'static str, ids: JobIds, body_key: &'static str, body: Value) -> Self {
        Self {
            channel,
            ids,
            body_key,
            body,
        }
    }

    pub fn event(event: &ScanEvent) -> Self {
        Self::new(
            SCAN_EVENT_CHANNEL,
            JobIds::from_started(event),
            "frame",
            serde_json::to_value(event).unwrap_or(Value::Null),
        )
    }

    pub fn outcome(outcome: &ScanOutcome) -> Self {
        Self::new(
            SCAN_FINISHED_CHANNEL,
            JobIds {
                job_id: outcome.job_id.clone(),
                source_id: outcome.source_id.clone(),
                run_id: outcome.run_id.clone(),
            },
            "outcome",
            serde_json::to_value(outcome).unwrap_or(Value::Null),
        )
    }

    pub fn error(ids: JobIds, error: ErrorEnvelope) -> Self {
        Self::new(
            SCAN_ERROR_CHANNEL,
            ids,
            "error",
            serde_json::to_value(error).unwrap_or(Value::Null),
        )
    }

    /// The wire envelope: `{jobId, sourceId, runId, seq, <frame|outcome|error>}`.
    pub fn to_value(&self, seq: u64) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("jobId".to_owned(), json!(self.ids.job_id));
        map.insert("sourceId".to_owned(), json!(self.ids.source_id));
        map.insert("runId".to_owned(), json!(self.ids.run_id));
        map.insert("seq".to_owned(), json!(seq));
        map.insert(self.body_key.to_owned(), self.body.clone());
        Value::Object(map)
    }
}

struct GateInner {
    open: bool,
    next_seq: u64,
    buffered: VecDeque<(u64, Message)>,
    terminal: bool,
}

/// Buffers every message that follows the started frame until the invoke
/// returns, then flushes in `seq` order. Emissions happen under the same lock
/// as the buffering decision, so a flush and a live push cannot interleave or
/// reorder. All emissions for one job come from its single worker thread.
pub struct DeliveryGate {
    inner: Mutex<GateInner>,
}

impl Default for DeliveryGate {
    fn default() -> Self {
        Self::new()
    }
}

impl DeliveryGate {
    /// `seq` 1 belongs to the started frame the invoke returns, so the stream
    /// of delivered messages starts at 2.
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(GateInner {
                open: false,
                next_seq: 2,
                buffered: VecDeque::new(),
                terminal: false,
            }),
        }
    }

    /// Push one non-terminal message. Returns its `seq` so a caller can
    /// observe the stream; the message is emitted immediately once open.
    pub fn push(&self, message: Message, emit: &mut dyn FnMut(u64, Message)) -> u64 {
        let mut inner = lock(&self.inner);
        let seq = inner.next_seq;
        inner.next_seq += 1;
        if inner.open {
            emit(seq, message);
        } else {
            inner.buffered.push_back((seq, message));
        }
        seq
    }

    /// Push the job's single last message. Returns `false` when a terminal was
    /// already delivered, so a late duplicate can never follow it.
    pub fn push_terminal(&self, message: Message, emit: &mut dyn FnMut(u64, Message)) -> bool {
        let mut inner = lock(&self.inner);
        if inner.terminal {
            return false;
        }
        inner.terminal = true;
        let seq = inner.next_seq;
        inner.next_seq += 1;
        if inner.open {
            emit(seq, message);
        } else {
            inner.buffered.push_back((seq, message));
        }
        true
    }

    /// Release the gate after the started frame has been returned, flushing
    /// everything the worker produced while the invoke was still pending.
    pub fn open(&self, emit: &mut dyn FnMut(u64, Message)) {
        let mut inner = lock(&self.inner);
        if inner.open {
            return;
        }
        inner.open = true;
        while let Some((seq, message)) = inner.buffered.pop_front() {
            emit(seq, message);
        }
    }
}

/// One folder panel at a time, per process. The guard clears on every exit
/// path, including a cancelled panel and an early return.
pub struct PickerGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> PickerGuard<'a> {
    pub fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self { flag })
    }
}

impl Drop for PickerGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

/// One unconfirmed replacement, bound to the document that asked for it and
/// to the exact pick the engine already probed.
#[derive(Debug, Clone)]
pub struct PendingReplacement {
    pub token: String,
    pub document_token: String,
    pub path: PathBuf,
    pub created: Instant,
}

/// In-memory, single-use, document-scoped candidate cache. It dies with the
/// process; nothing is persisted and no path is ever sent to the renderer.
#[derive(Default)]
pub struct ReplacementCache {
    inner: Mutex<Vec<PendingReplacement>>,
}

impl ReplacementCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn store(&self, token: impl Into<String>, document_token: &str, path: PathBuf) {
        self.store_at(token.into(), document_token, path, Instant::now());
    }

    fn store_at(&self, token: String, document_token: &str, path: PathBuf, now: Instant) {
        let mut pending = lock(&self.inner);
        pending.retain(|entry| now.duration_since(entry.created) < REPLACEMENT_TTL);
        if pending.len() >= MAX_PENDING_REPLACEMENTS {
            pending.remove(0);
        }
        pending.push(PendingReplacement {
            token,
            document_token: document_token.to_owned(),
            path,
            created: now,
        });
    }

    /// Consume the candidate. A token from another document, an expired one or
    /// a replayed one finds nothing and the caller answers `SOURCE_EXPIRED`.
    pub fn take(&self, token: &str, document_token: &str) -> Option<PathBuf> {
        self.take_at(token, document_token, Instant::now())
    }

    fn take_at(&self, token: &str, document_token: &str, now: Instant) -> Option<PathBuf> {
        let mut pending = lock(&self.inner);
        pending.retain(|entry| now.duration_since(entry.created) < REPLACEMENT_TTL);
        let index = pending
            .iter()
            .position(|entry| entry.token == token && entry.document_token == document_token)?;
        Some(pending.remove(index).path)
    }

    pub fn clear(&self) {
        lock(&self.inner).clear();
    }
}

struct LimitState {
    in_flight: usize,
}

/// At most two preview reads at a time, as the contract's read budget states.
pub struct PreviewLimiter {
    state: Mutex<LimitState>,
    released: Condvar,
}

impl Default for PreviewLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl PreviewLimiter {
    pub const MAX_IN_FLIGHT: usize = 2;

    pub fn new() -> Self {
        Self {
            state: Mutex::new(LimitState { in_flight: 0 }),
            released: Condvar::new(),
        }
    }

    pub fn acquire(&self) -> PreviewPermit<'_> {
        let mut state = lock(&self.state);
        while state.in_flight >= Self::MAX_IN_FLIGHT {
            state = self
                .released
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        state.in_flight += 1;
        PreviewPermit { limiter: self }
    }
}

pub struct PreviewPermit<'a> {
    limiter: &'a PreviewLimiter,
}

impl Drop for PreviewPermit<'_> {
    fn drop(&mut self) {
        let mut state = lock(&self.limiter.state);
        state.in_flight -= 1;
        self.limiter.released.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pixierge_core::catalog::payload::{ScanDiagnostics, ScanWatermarks};

    fn event() -> ScanEvent {
        ScanEvent {
            event: "scan.progress",
            job_id: "job-1".to_owned(),
            source_id: "source-1".to_owned(),
            run_id: "run-1".to_owned(),
            batch_size: 100,
            phase: "commit",
            batch: 1,
            folders_seen: 1,
            items_seen: 1,
            items_added: 1,
            batch_folders: 0,
            batch_items: 1,
            diagnostics: ScanDiagnostics::default(),
            watermarks: ScanWatermarks::default(),
        }
    }

    fn outcome() -> ScanOutcome {
        ScanOutcome {
            state: "completed",
            job_id: "job-1".to_owned(),
            source_id: "source-1".to_owned(),
            run_id: "run-1".to_owned(),
            reason: None,
            error_code: None,
            folders_seen: 1,
            items_seen: 1,
            items_added: 1,
            skipped: 0,
            batches_committed: 1,
            partial_reasons: Vec::new(),
            revision: 1,
            started_at: "2026-12-12T00:00:00Z".to_owned(),
            finished_at: "2026-12-12T00:00:01Z".to_owned(),
            diagnostics: ScanDiagnostics::default(),
            watermarks: ScanWatermarks::default(),
        }
    }

    #[test]
    fn delivery_gate_push_before_open_is_buffered_then_flushed_in_order() {
        let gate = DeliveryGate::new();
        let mut delivered: Vec<(u64, &'static str)> = Vec::new();
        {
            let mut emit = |seq: u64, message: Message| delivered.push((seq, message.channel));
            gate.push(Message::event(&event()), &mut emit);
            gate.push(Message::event(&event()), &mut emit);
            gate.push_terminal(Message::outcome(&outcome()), &mut emit);
        }
        assert!(
            delivered.is_empty(),
            "nothing is delivered before the started frame is returned"
        );

        {
            let mut emit = |seq: u64, message: Message| delivered.push((seq, message.channel));
            gate.open(&mut emit);
        }
        assert_eq!(
            delivered,
            vec![
                (2, SCAN_EVENT_CHANNEL),
                (3, SCAN_EVENT_CHANNEL),
                (4, SCAN_FINISHED_CHANNEL)
            ]
        );

        // After opening, a later frame is emitted live with the next seq.
        {
            let mut emit = |seq: u64, message: Message| delivered.push((seq, message.channel));
            gate.push(Message::event(&event()), &mut emit);
        }
        assert_eq!(delivered.last(), Some(&(5, SCAN_EVENT_CHANNEL)));
    }

    #[test]
    fn delivery_gate_push_terminal_called_twice_delivers_only_first() {
        let gate = DeliveryGate::new();
        let mut delivered = Vec::new();
        let mut emit = |seq: u64, message: Message| delivered.push((seq, message.channel));
        gate.open(&mut emit);
        assert!(gate.push_terminal(Message::outcome(&outcome()), &mut emit));
        assert!(!gate.push_terminal(Message::outcome(&outcome()), &mut emit));
        assert_eq!(delivered, vec![(2, SCAN_FINISHED_CHANNEL)]);
    }

    #[test]
    fn message_to_value_event_envelope_names_job_and_position() {
        let gate = DeliveryGate::new();
        let mut values = Vec::new();
        {
            let mut emit = |seq: u64, message: Message| values.push(message.to_value(seq));
            gate.open(&mut emit);
            gate.push(Message::event(&event()), &mut emit);
        }
        let value = &values[0];
        let mut keys = value
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        keys.sort();
        assert_eq!(keys, vec!["frame", "jobId", "runId", "seq", "sourceId"]);
        assert_eq!(value["jobId"], "job-1");
        assert_eq!(value["seq"], 2);
        assert_eq!(value["frame"]["event"], "scan.progress");
    }

    #[test]
    fn picker_guard_acquire_while_held_refuses_then_recovers_after_drop() {
        let flag = AtomicBool::new(false);
        let first = PickerGuard::acquire(&flag).expect("the first picker wins");
        assert!(
            PickerGuard::acquire(&flag).is_none(),
            "a second panel is refused while one is open"
        );
        drop(first);
        assert!(
            PickerGuard::acquire(&flag).is_some(),
            "every exit path clears the guard"
        );
    }

    #[test]
    fn replacement_cache_take_at_is_document_scoped_single_use_and_expires() {
        let cache = ReplacementCache::new();
        let now = Instant::now();
        cache.store_at("token".to_owned(), "doc-a", PathBuf::from("/p"), now);
        assert_eq!(cache.take_at("token", "doc-b", now), None, "wrong document");
        assert_eq!(
            cache.take_at("token", "doc-a", now),
            Some(PathBuf::from("/p"))
        );
        assert_eq!(cache.take_at("token", "doc-a", now), None, "single use");

        cache.store_at("stale".to_owned(), "doc-a", PathBuf::from("/e"), now);
        assert_eq!(
            cache.take_at("stale", "doc-a", now + REPLACEMENT_TTL),
            None,
            "expired"
        );

        cache.store_at("second".to_owned(), "doc-a", PathBuf::from("/q"), now);
        assert_eq!(
            cache.take_at("second", "doc-a", now),
            Some(PathBuf::from("/q"))
        );
    }

    #[test]
    fn preview_limiter_acquire_with_two_in_flight_blocks_third_until_released() {
        use std::sync::Arc;
        let limiter = Arc::new(PreviewLimiter::new());
        let first = limiter.acquire();
        let second = limiter.acquire();
        let (acquired_tx, acquired_rx) = std::sync::mpsc::channel();
        let third_limiter = Arc::clone(&limiter);
        let third = std::thread::spawn(move || {
            let _permit = third_limiter.acquire();
            let _ = acquired_tx.send(());
        });
        assert!(
            acquired_rx
                .recv_timeout(Duration::from_millis(100))
                .is_err(),
            "a third read waits while two are in flight"
        );
        drop(first);
        acquired_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("the waiting read proceeds once a slot is free");
        third.join().unwrap();
        drop(second);
    }

    #[test]
    fn picker_busy_serialized_matches_the_approved_envelope() {
        let envelope = picker_busy();
        let value = serde_json::to_value(envelope).unwrap();
        assert_eq!(value["code"], "PICKER_BUSY");
        assert_eq!(value["message"], "A folder chooser is already open.");
        assert_eq!(value["retryable"], true);
        assert_eq!(
            value.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["code", "message", "retryable"]
        );
    }

    #[test]
    fn invalid_request_serialized_matches_the_approved_envelope() {
        let envelope = invalid_request();
        let value = serde_json::to_value(envelope).unwrap();
        assert_eq!(value["code"], "INVALID_REQUEST");
        assert_eq!(value["message"], "The request is invalid.");
        assert_eq!(value["retryable"], false);
        assert_eq!(
            value.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["code", "message", "retryable"]
        );
    }

    #[test]
    fn message_error_with_source_expired_carries_envelope_on_error_channel() {
        let ids = JobIds {
            job_id: "job-9".to_owned(),
            source_id: "source-9".to_owned(),
            run_id: "run-9".to_owned(),
        };
        let message = Message::error(ids, source_expired());
        assert_eq!(message.channel, SCAN_ERROR_CHANNEL);
        let value = message.to_value(7);
        let mut keys = value
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        keys.sort();
        assert_eq!(keys, vec!["error", "jobId", "runId", "seq", "sourceId"]);
        assert_eq!(value["jobId"], "job-9");
        assert_eq!(value["sourceId"], "source-9");
        assert_eq!(value["runId"], "run-9");
        assert_eq!(value["seq"], 7);
        assert_eq!(value["error"]["code"], "SOURCE_EXPIRED");
        assert_eq!(value["error"]["retryable"], true);
    }

    #[test]
    fn delivery_gate_default_starts_closed_and_never_replays() {
        let gate = DeliveryGate::default();
        let mut delivered = Vec::new();
        {
            let mut emit = |seq: u64, message: Message| delivered.push((seq, message.channel));
            gate.push(Message::event(&event()), &mut emit);
        }
        assert!(delivered.is_empty(), "a default gate starts closed");
        {
            let mut emit = |seq: u64, message: Message| delivered.push((seq, message.channel));
            gate.open(&mut emit);
        }
        assert_eq!(delivered, vec![(2, SCAN_EVENT_CHANNEL)]);
        // A second open is a no-op: nothing is re-emitted.
        {
            let mut emit = |seq: u64, message: Message| delivered.push((seq, message.channel));
            gate.open(&mut emit);
        }
        assert_eq!(delivered.len(), 1, "reopening never replays");
    }

    #[test]
    fn replacement_cache_store_at_over_capacity_evicts_oldest() {
        let cache = ReplacementCache::new();
        let now = Instant::now();
        // Fill to capacity (8 entries).
        for index in 0..MAX_PENDING_REPLACEMENTS {
            cache.store_at(
                format!("token-{index}"),
                "doc-a",
                PathBuf::from(format!("/p{index}")),
                now,
            );
        }
        // Verify the cache is at capacity.
        for index in 0..MAX_PENDING_REPLACEMENTS {
            assert!(
                cache
                    .take_at(&format!("token-{index}"), "doc-a", now)
                    .is_some(),
                "token-{index} is present at capacity"
            );
        }
        // Re-add them all so the next store will trigger eviction.
        for index in 0..MAX_PENDING_REPLACEMENTS {
            cache.store_at(
                format!("token-{index}"),
                "doc-a",
                PathBuf::from(format!("/p{index}")),
                now,
            );
        }
        // Now the cache is full again; adding one more evicts the oldest (token-0).
        cache.store_at(
            "overflow".to_owned(),
            "doc-a",
            PathBuf::from("/overflow"),
            now,
        );
        assert_eq!(
            cache.take_at("token-0", "doc-a", now),
            None,
            "the oldest is evicted"
        );
        assert_eq!(
            cache.take_at("token-1", "doc-a", now),
            Some(PathBuf::from("/p1")),
            "the second-oldest survives"
        );
        assert_eq!(
            cache.take_at("overflow", "doc-a", now),
            Some(PathBuf::from("/overflow")),
            "the newest is present"
        );
    }

    #[test]
    fn replacement_cache_clear_after_store_drops_every_candidate() {
        let cache = ReplacementCache::new();
        let now = Instant::now();
        cache.store_at("a".to_owned(), "doc-a", PathBuf::from("/a"), now);
        cache.store_at("b".to_owned(), "doc-b", PathBuf::from("/b"), now);
        cache.clear();
        assert_eq!(cache.take_at("a", "doc-a", now), None);
        assert_eq!(cache.take_at("b", "doc-b", now), None);
    }

    #[test]
    fn preview_limiter_default_caps_concurrent_reads_at_two() {
        use std::sync::Arc;
        let limiter = Arc::new(PreviewLimiter::default());
        let _first = limiter.acquire();
        let _second = limiter.acquire();
        let (acquired_tx, acquired_rx) = std::sync::mpsc::channel();
        let third_limiter = Arc::clone(&limiter);
        let third = std::thread::spawn(move || {
            let _permit = third_limiter.acquire();
            let _ = acquired_tx.send(());
        });
        assert!(
            acquired_rx
                .recv_timeout(Duration::from_millis(100))
                .is_err(),
            "the default limiter also caps at two in flight"
        );
        drop(_first);
        acquired_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("the waiting read proceeds once a slot is free");
        third.join().unwrap();
        drop(_second);
    }
}

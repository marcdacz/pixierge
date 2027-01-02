//! The catalog command handlers, matching the approved PX-02 contracts plus the
//! approved PX-03-T01 engine search contract.
//!
//! This module is engine-side on purpose: the private diagnostic harness and
//! the future host both call these functions. It knows nothing about Tauri and
//! is exercised directly by the contract tests.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::params;
use serde_json::Value;

use crate::scoped_source::{ScopedSource, MAX_FILE_READ_BYTES};

use super::error::{store_error_from_sql, CatalogError};
use super::fold;
use super::pattern;
use super::payload::{
    CancelScan, Capabilities, CatalogStatus, EnsureSource, ListFolders, ListItems,
    LocateCatalogItem, PreviewBytes, RebuildOutcome, ScanDiagnostics, ScanEvent, ScanOutcome,
    ScanWatermarks, SearchItems, SourceState,
};
use super::probe::{self, Probe};
use super::repo::{
    self, LocateMode, DEFAULT_FOLDER_LIMIT, DEFAULT_ITEM_LIMIT, MAX_CURSOR_LEN, MAX_LIMIT,
    MAX_LOCATE_CURSOR_LEN, MAX_SEARCH_CURSOR_LEN,
};
use super::scan::{self, Committed, ScanControl, Step, StopReason, Walker};
use super::store::{CatalogStore, StoreState};
use super::timefmt;

/// How many unconfirmed replacement candidates the process remembers. Tokens
/// live only in memory, so they die with the process; the cap keeps a client
/// that repeatedly re-probes a replaced folder from growing the list without
/// bound.
const MAX_PENDING_REPLACEMENTS: usize = 64;

/// One unconfirmed replacement, bound to the document that asked, the existing
/// source at the path, the path itself and the exact probed directory identity.
/// A mismatch on any part is treated as no confirmation at all.
struct PendingReplacement {
    token: String,
    document_token: String,
    source_uuid: String,
    path_fold: String,
    volume_id: i64,
    dir_ino: i64,
}

/// One accepted scan job. Only the jobId names it, so cancelling or
/// superseding one job can never touch another source's job.
struct JobEntry {
    source_id: i64,
    /// Row id of the `scan_runs` row this job owns. Cancel consults it so a job
    /// string left behind by a finished run cannot be acknowledged.
    run_rowid: i64,
    job_id: String,
    control: Arc<ScanControl>,
}

struct Inner {
    document_token: String,
    store: CatalogStore,
    jobs: Vec<JobEntry>,
    replacements: Vec<PendingReplacement>,
}

/// A scan that has been accepted, validated and given a running `scan_runs`
/// row, but has not walked anything yet. `run_scan` consumes it.
pub struct ScanSession {
    job_id: String,
    run_id: String,
    run_rowid: i64,
    source_uuid: String,
    source_id: i64,
    batch_size: u32,
    started_at: String,
    control: Arc<ScanControl>,
    root: ScopedSource,
    components: Vec<String>,
    relative_path: String,
    depth: i64,
}

impl ScanSession {
    /// The job identity every event and the terminal result carry.
    pub fn job_id(&self) -> &str {
        &self.job_id
    }

    /// The `scan_runs.uuid` this session owns.
    pub fn run_id(&self) -> &str {
        &self.run_id
    }
}

/// One catalog service per process. Commands serialize on the mutex; reads
/// never wait on the native picker.
pub struct CatalogService {
    inner: Mutex<Inner>,
}

impl CatalogService {
    pub fn open(store_path: impl Into<PathBuf>) -> Self {
        Self::open_with_token(store_path, super::new_id())
    }

    /// Open with a host-issued document token. The token is the credential the
    /// host hands the current document; every request must present it.
    pub fn open_with_token(
        store_path: impl Into<PathBuf>,
        document_token: impl Into<String>,
    ) -> Self {
        Self {
            inner: Mutex::new(Inner {
                document_token: document_token.into(),
                store: CatalogStore::open(store_path),
                jobs: Vec::new(),
                replacements: Vec::new(),
            }),
        }
    }

    /// A service that answers store health with an explicit startup failure
    /// instead of exiting before the window exists.
    pub fn unavailable(detail: impl Into<String>, document_token: impl Into<String>) -> Self {
        Self {
            inner: Mutex::new(Inner {
                document_token: document_token.into(),
                store: CatalogStore::unavailable(PathBuf::new(), detail),
                jobs: Vec::new(),
                replacements: Vec::new(),
            }),
        }
    }

    /// The token the host hands to the current document.
    pub fn document_token(&self) -> String {
        self.lock().document_token.clone()
    }

    /// Rotate on navigation; a stale page then rejects with `SOURCE_EXPIRED`.
    /// Pending replacement confirmations belong to the document that asked for
    /// them, so they die with it.
    pub fn rotate_document_token(&self) -> String {
        let mut inner = self.lock();
        inner.document_token = super::new_id();
        inner.replacements.clear();
        inner.document_token.clone()
    }

    pub fn store_path(&self) -> PathBuf {
        self.lock().store.path().to_owned()
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn check_token(&self, inner: &Inner, request: &Value) -> Result<(), CatalogError> {
        match request.get("documentToken") {
            // A missing token cannot belong to the current document.
            None | Some(Value::Null) => Err(CatalogError::SourceExpired),
            Some(Value::String(token)) => {
                if !is_document_token(token) {
                    return Err(CatalogError::InvalidRequest);
                }
                if token != &inner.document_token {
                    return Err(CatalogError::SourceExpired);
                }
                Ok(())
            }
            Some(_) => Err(CatalogError::InvalidRequest),
        }
    }

    /// Reports store health and every registered root. Succeeds for every
    /// store state, including corrupt and unavailable.
    pub fn catalog_status(&self, request: &Value) -> Result<CatalogStatus, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;
        // An unavailable store is retried here: the command is the approved
        // "Try again" path and must not reread a stale in-memory verdict.
        if matches!(inner.store.state(), StoreState::Unavailable { .. }) {
            inner.store.reopen();
        }
        let status = match inner.store.state() {
            StoreState::Ready { .. } => "ok",
            StoreState::Corrupt { .. } | StoreState::VersionUnsupported { .. } => {
                "recoveryRequired"
            }
            StoreState::Unavailable { .. } => "unavailable",
        };
        let rebuild_allowed = match inner.store.state() {
            StoreState::Ready { .. } => None,
            _ => Some(inner.store.rebuild_allowed()),
        };
        let store = inner.store.status();
        let roots = if matches!(inner.store.state(), StoreState::Ready { .. }) {
            repo::list_roots(inner.store.connection_mut()?)?
        } else {
            Vec::new()
        };
        Ok(CatalogStatus {
            status,
            store,
            capabilities: Capabilities::catalog(rebuild_allowed),
            roots,
        })
    }

    /// Register one top-level folder. Harness-only path in PX-02.
    ///
    /// A directory that now occupies a registered path with a different
    /// identity is never adopted silently: the first attempt reports
    /// `SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION` with a one-use token and
    /// leaves the stored identity and every catalog row untouched. Presenting
    /// that token for the same document, path and freshly probed directory
    /// adopts exactly that candidate, keeps the source UUID and its rows and
    /// records the rows as an interrupted import.
    pub fn ensure_source(&self, request: &Value) -> Result<EnsureSource, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;

        let root_path = parse_root_path(request.get("rootPath"))?;
        let display_name = parse_display_name(request.get("displayName"))?;
        let replacement_token = parse_replacement_token(request.get("replacementToken"))?;

        let probe = match probe::probe(&root_path) {
            Probe::Opened(probe) => probe,
            Probe::Denied | Probe::Missing | Probe::Symlinked => {
                return Err(CatalogError::AccessDenied)
            }
        };
        let display_name = display_name.unwrap_or_else(|| probe::folder_name(&root_path));

        let Inner {
            document_token,
            store,
            replacements,
            ..
        } = &mut *inner;
        let connection = store.connection_mut()?;

        match repo::register_source(connection, &probe, &display_name)? {
            repo::Registration::Registered(registered) => {
                // Seeing the recorded directory at its path ends any
                // replacement episode: a candidate observed before this return
                // must be confirmed afresh, so its tokens die here.
                replacements.retain(|pending| pending.source_uuid != registered.source.id);
                Ok(registered)
            }
            repo::Registration::ReplacementRefused { source_uuid } => {
                let path_fold = fold::fold(probe.path());
                // The token is only valid for this document, this registered
                // source, this path and this exact probed directory.
                let confirmed = replacement_token.filter(|token| {
                    replacements.iter().any(|pending| {
                        pending.token == *token
                            && pending.document_token == *document_token
                            && pending.source_uuid == source_uuid
                            && pending.path_fold == path_fold
                            && pending.volume_id == probe.volume_id()
                            && pending.dir_ino == probe.dir_ino()
                    })
                });
                match confirmed {
                    Some(_) => {
                        // One use only, and every other outstanding candidate
                        // for this source dies with it. The adopted source has
                        // no live run any more: the transaction retired it, so
                        // the resumed scan cannot commit or finalise on top of
                        // this state.
                        replacements.retain(|pending| pending.source_uuid != source_uuid);
                        repo::adopt_replacement(connection, &source_uuid, &probe)
                    }
                    None => {
                        let token = super::new_id();
                        // A probe that observes a different candidate than the
                        // one a pending token names invalidates that token: a
                        // directory that comes back later must be confirmed
                        // again, never adopted by a token issued before the
                        // substitution. Tokens from a previous document can
                        // never match either, and the oldest candidate is
                        // dropped at the cap so the list stays bounded.
                        replacements.retain(|pending| {
                            pending.document_token == *document_token
                                && (pending.source_uuid != source_uuid
                                    || (pending.volume_id == probe.volume_id()
                                        && pending.dir_ino == probe.dir_ino()))
                        });
                        if replacements.len() >= MAX_PENDING_REPLACEMENTS {
                            replacements.remove(0);
                        }
                        replacements.push(PendingReplacement {
                            token: token.clone(),
                            document_token: document_token.clone(),
                            source_uuid,
                            path_fold,
                            volume_id: probe.volume_id(),
                            dir_ino: probe.dir_ino(),
                        });
                        Err(CatalogError::SourceReplacementRequiresConfirmation {
                            replacement_token: token,
                        })
                    }
                }
            }
        }
    }

    /// Bounded direct children of one folder; `parentId: null` lists the
    /// source's top-level folders.
    pub fn list_folders(&self, request: &Value) -> Result<ListFolders, CatalogError> {
        let inner = self.lock();
        self.check_token(&inner, request)?;

        let source_id = parse_id(request.get("sourceId"))?;
        let parent_id = match request.get("parentId") {
            None | Some(Value::Null) => None,
            value => Some(parse_id(value)?),
        };
        let limit = parse_limit(request.get("limit"), DEFAULT_FOLDER_LIMIT)?;
        let cursor = parse_cursor(request.get("cursor"))?;

        let connection = inner.store.connection()?;
        repo::list_folders(
            connection,
            &source_id,
            parent_id.as_deref(),
            limit,
            cursor.as_deref(),
        )
    }

    /// One bounded page of items in a folder.
    pub fn list_items(&self, request: &Value) -> Result<ListItems, CatalogError> {
        let inner = self.lock();
        self.check_token(&inner, request)?;

        let folder_id = parse_id(request.get("folderId"))?;
        let limit = parse_limit(request.get("limit"), DEFAULT_ITEM_LIMIT)?;
        let cursor = parse_cursor(request.get("cursor"))?;

        let connection = inner.store.connection()?;
        repo::list_items(connection, &folder_id, limit, cursor.as_deref())
    }

    /// One bounded page of filename search results inside a subtree, with one
    /// breadcrumb trail per distinct result folder and, on the first page, the
    /// exact match count. Read-only: it never reads the filesystem, so a moved
    /// or denied source still answers from its last committed rows.
    pub fn search_items(&self, request: &Value) -> Result<SearchItems, CatalogError> {
        let inner = self.lock();
        self.check_token(&inner, request)?;

        let folder_id = parse_id(request.get("folderId"))?;
        let filename_text = parse_search_text(request.get("filenameText"))?;
        let folder_pattern = parse_folder_pattern(request.get("folderPattern"))?;
        // An empty query is not a search; the renderer keeps direct browse.
        if filename_text.is_none() && folder_pattern.is_none() {
            return Err(CatalogError::InvalidRequest);
        }
        let limit = parse_limit(request.get("limit"), DEFAULT_ITEM_LIMIT)?;
        let cursor = parse_search_cursor(request.get("cursor"))?;

        let connection = inner.store.connection()?;
        repo::search_items(
            connection,
            &folder_id,
            filename_text.as_deref(),
            folder_pattern.as_deref(),
            limit,
            cursor.as_deref(),
        )
    }

    /// Read-only item-anchored locate for exact-ID focus. It shares the same
    /// token gate, active catalog, scope/filter semantics and sort order as
    /// browse/search, never reads the filesystem and adds no schema or changes
    /// to the existing list/search commands.
    pub fn locate_catalog_item(&self, request: &Value) -> Result<LocateCatalogItem, CatalogError> {
        let inner = self.lock();
        self.check_token(&inner, request)?;

        let folder_id = parse_id(request.get("folderId"))?;
        let mode = parse_locate_mode(request.get("mode"))?;
        let item_value = match request.get("itemId") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value),
        };
        let cursor_value = match request.get("cursor") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value),
        };
        let (item_id, cursor) = match (item_value, cursor_value) {
            (Some(_), Some(_)) | (None, None) => {
                return Err(CatalogError::InvalidRequest);
            }
            (Some(value), None) => (Some(parse_id(Some(value))?), None),
            (None, Some(value)) => (None, parse_locate_cursor(Some(value))?),
        };
        let (filename_text, folder_pattern) = match mode {
            LocateMode::Browse => {
                if !matches!(request.get("filenameText"), None | Some(Value::Null))
                    || !matches!(request.get("folderPattern"), None | Some(Value::Null))
                {
                    return Err(CatalogError::InvalidRequest);
                }
                (None, None)
            }
            LocateMode::Search => {
                let filename_text = parse_search_text(request.get("filenameText"))?;
                let folder_pattern = parse_folder_pattern(request.get("folderPattern"))?;
                if filename_text.is_none() && folder_pattern.is_none() {
                    return Err(CatalogError::InvalidRequest);
                }
                (filename_text, folder_pattern)
            }
        };
        let limit = parse_limit(request.get("limit"), DEFAULT_ITEM_LIMIT)?;

        let connection = inner.store.connection()?;
        repo::locate_catalog_item(
            connection,
            &folder_id,
            mode,
            filename_text.as_deref(),
            folder_pattern.as_deref(),
            limit,
            item_id.as_deref(),
            cursor.as_deref(),
        )
    }

    /// One item's encoded bytes: the only filesystem read the renderer can
    /// cause, addressed by item id alone. RAW is refused before the file is
    /// opened, an oversized file is refused before allocation, and the
    /// recorded root is reopened descriptor-relatively so a moved or replaced
    /// source expires instead of serving another directory's file.
    pub fn read_preview(&self, request: &Value) -> Result<PreviewBytes, CatalogError> {
        let inner = self.lock();
        self.check_token(&inner, request)?;
        let item_id = parse_id(request.get("itemId"))?;

        let connection = inner.store.connection()?;
        let target = repo::preview_target(connection, &item_id)?;

        // Format gate first: a RAW item is refused without touching the disk.
        let extension = target.extension.to_ascii_lowercase();
        if !scan::PREVIEW_EXTENSIONS.contains(&extension.as_str()) {
            return Err(CatalogError::PreviewUnsupported);
        }
        if target.byte_size < 0 || target.byte_size as u64 > MAX_FILE_READ_BYTES as u64 {
            return Err(CatalogError::PreviewTooLarge);
        }

        let root = ScopedSource::open(Path::new(&target.root_path)).map_err(preview_fs_error)?;
        // The path must still hold the directory registration recorded.
        if u64::try_from(target.volume_id).ok() != Some(root.device())
            || u64::try_from(target.dir_ino).ok() != Some(root.inode())
        {
            return Err(CatalogError::SourceUnavailable);
        }

        let mut components = components_from_relative_path(&target.folder_relative_path)?;
        components.push(target.item_name);
        root.read_file(&components, MAX_FILE_READ_BYTES)
            .map(PreviewBytes)
            .map_err(preview_fs_error)
    }

    /// Probe one root and report availability, scan state and counts.
    pub fn source_state(&self, request: &Value) -> Result<SourceState, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;

        let source_id = parse_id(request.get("sourceId"))?;
        let connection = inner.store.connection_mut()?;
        repo::source_state(connection, &source_id)
    }

    /// Accept one scan job for one source (or an explicit subtree) and create
    /// its `running` run row. Validation happens here; nothing is walked yet.
    pub fn begin_scan(&self, request: &Value) -> Result<ScanSession, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;

        let source_uuid = parse_id(request.get("sourceId"))?;
        let subtree_id = match request.get("subtreeId") {
            None | Some(Value::Null) => None,
            value => Some(parse_id(value)?),
        };
        let batch_size = parse_batch_size(request.get("batchSize"))?;

        let prepared = {
            let connection = inner.store.connection_mut()?;
            let target = repo::scan_target(connection, &source_uuid)?;
            let root = ScopedSource::open(Path::new(&target.root_path)).map_err(scan_open_error)?;
            // The path must still be the directory registration recorded. A
            // replaced root needs `ensure_source` before it can be scanned.
            if u64::try_from(target.volume_id).ok() != Some(root.device())
                || u64::try_from(target.dir_ino).ok() != Some(root.inode())
            {
                return Err(CatalogError::SourceUnavailable);
            }
            let (folder, components) =
                resolve_scan_target(connection, target.source_id, subtree_id.as_deref())?;
            let job_id = super::new_id();
            let run_id = super::new_id();
            let started_at = timefmt::now();
            let transaction = connection.transaction().map_err(sql_error)?;
            transaction
                .execute(
                    "INSERT INTO scan_runs (uuid, source_id, state, started_at) \
                     VALUES (?1, ?2, 'running', ?3)",
                    params![run_id, target.source_id, started_at],
                )
                .map_err(sql_error)?;
            let run_rowid = transaction.last_insert_rowid();
            // Starting a run is not a catalog write batch, so the revision is
            // not bumped; only content commits move it.
            transaction
                .execute(
                    "UPDATE sources SET scan_state = 'running' WHERE id = ?1",
                    [target.source_id],
                )
                .map_err(sql_error)?;
            transaction.commit().map_err(sql_error)?;
            PreparedScan {
                target,
                root,
                folder,
                components,
                job_id,
                run_id,
                run_rowid,
                started_at,
            }
        };

        let control = Arc::new(ScanControl::new());
        // Only one live job per source: a new run supersedes the previous one.
        // Finished jobs are dropped so the registry stays bounded.
        inner.jobs.retain(|job| job.control.reason().is_none());
        for job in &inner.jobs {
            if job.source_id == prepared.target.source_id {
                job.control.request_supersede();
            }
        }
        inner.jobs.push(JobEntry {
            source_id: prepared.target.source_id,
            run_rowid: prepared.run_rowid,
            job_id: prepared.job_id.clone(),
            control: control.clone(),
        });

        Ok(ScanSession {
            job_id: prepared.job_id,
            run_id: prepared.run_id,
            run_rowid: prepared.run_rowid,
            source_uuid,
            source_id: prepared.target.source_id,
            batch_size,
            started_at: prepared.started_at,
            control,
            root: prepared.root,
            components: prepared.components,
            relative_path: prepared.folder.relative_path,
            depth: prepared.folder.depth,
        })
    }

    /// Walk a session's source and commit bounded batches. Every event carries
    /// this job's identity; a superseded or cancelled run stops scheduling and
    /// finalises as `cancelled` without publishing success.
    pub fn run_scan(
        &self,
        session: ScanSession,
        observer: &mut dyn FnMut(&ScanEvent),
    ) -> Result<ScanOutcome, CatalogError> {
        let mut committed = Committed::default();
        let mut batches: u32 = 0;
        observer(&scan_started_event(&session, committed));

        let mut walker = match Walker::new(
            &session.root,
            &session.components,
            &session.relative_path,
            session.depth,
            session.control.clone(),
            session.batch_size as usize,
        ) {
            Ok(walker) => walker,
            Err(error) => {
                return self.finalize(
                    &session,
                    "failed",
                    Some(io_error_code(&error)),
                    ScanDiagnostics::default(),
                    ScanWatermarks::default(),
                    committed,
                    committed,
                    batches,
                    None,
                )
            }
        };
        // The start directory itself is one folder seen.
        committed.folders_seen = 1;

        let mut stopped: Option<StopReason> = None;
        loop {
            match walker.next_batch(&session.root) {
                Ok(Step::Done) => break,
                Ok(Step::Stopped(reason)) => {
                    stopped = Some(reason);
                    break;
                }
                Ok(Step::Batch(batch)) => {
                    let preview = Committed {
                        folders_seen: committed.folders_seen + batch.folders.len() as i64,
                        items_seen: committed.items_seen + batch.files_seen,
                        items_added: committed.items_added + batch.items.len() as i64,
                    };
                    // Discovery is reported before the batch is proven writable:
                    // the phase means "assembled", not "committed".
                    observer(&scan_progress_event(
                        &session,
                        "discovery",
                        batches + 1,
                        preview,
                        batch.folders.len() as i64,
                        batch.items.len() as i64,
                        walker.diagnostics(),
                        walker.watermarks(),
                    ));
                    // Every directory these rows came from must still resolve
                    // under the root with the same identity; a move that lands
                    // between buffering and writing aborts the batch.
                    if let Err(error) = scan::verify_origins(&session.root, &batch.origins) {
                        return self.finalize(
                            &session,
                            "failed",
                            Some(io_error_code(&error)),
                            walker.diagnostics(),
                            walker.watermarks(),
                            committed,
                            committed,
                            batches,
                            None,
                        );
                    }
                    // The authoritative check is inside `commit_if_running`,
                    // under the same lock as the write: a newer run or a cancel
                    // that lands between this point and the lock wins.
                    match self.commit_if_running(&session, &batch, preview) {
                        Ok(CommitAttempt::Committed) => {
                            committed = preview;
                            batches += 1;
                            observer(&scan_progress_event(
                                &session,
                                "commit",
                                batches,
                                committed,
                                batch.folders.len() as i64,
                                batch.items.len() as i64,
                                walker.diagnostics(),
                                walker.watermarks(),
                            ));
                        }
                        Ok(CommitAttempt::NotRunning) => {
                            stopped = session.control.reason();
                            break;
                        }
                        Err(error) => {
                            return self.finalize(
                                &session,
                                "failed",
                                Some(error.code()),
                                walker.diagnostics(),
                                walker.watermarks(),
                                committed,
                                committed,
                                batches,
                                None,
                            );
                        }
                    }
                }
                Err(error) => {
                    return self.finalize(
                        &session,
                        "failed",
                        Some(io_error_code(&error)),
                        walker.diagnostics(),
                        walker.watermarks(),
                        committed,
                        committed,
                        batches,
                        None,
                    )
                }
            }
        }

        let diagnostics = walker.diagnostics();
        let watermarks = walker.watermarks();
        if let Some(reason) = stopped.or_else(|| session.control.reason()) {
            // Discard the pending tail: a stopped run only reports committed
            // work, never rows or counts it did not write.
            return self.finalize(
                &session,
                "cancelled",
                Some(reason.error_code()),
                diagnostics,
                watermarks,
                committed,
                committed,
                batches,
                Some(reason.as_str()),
            );
        }
        // Moving or revoking the root after the final commit must not produce a
        // successful import of the old directory.
        if let Err(error) = session.root.revalidate() {
            return self.finalize(
                &session,
                "failed",
                Some(io_error_code(&error)),
                diagnostics,
                watermarks,
                committed,
                committed,
                batches,
                None,
            );
        }
        // Tail accounting: every regular file that reached classification counts
        // as seen, including skips after the last full batch or in a source with
        // no rows at all. Persisted with the terminal row, so no extra revision
        // step is spent.
        let totals = Committed {
            items_seen: walker.items_seen(),
            ..committed
        };
        let state = scan::terminal_state(diagnostics);
        let error_code = if state == "partial" {
            Some("SCAN_PARTIAL")
        } else {
            None
        };
        self.finalize(
            &session,
            state,
            error_code,
            diagnostics,
            watermarks,
            committed,
            totals,
            batches,
            None,
        )
    }

    /// Commit one batch if and only if this job still owns the run and no stop
    /// was requested, all under the catalog lock. The run-row guard inside the
    /// transaction is a second, independent check.
    fn commit_if_running(
        &self,
        session: &ScanSession,
        batch: &scan::ScanBatch,
        totals: Committed,
    ) -> Result<CommitAttempt, CatalogError> {
        let mut inner = self.lock();
        if session.control.reason().is_some() {
            return Ok(CommitAttempt::NotRunning);
        }
        let owns = inner
            .jobs
            .iter()
            .any(|job| job.job_id == session.job_id && job.source_id == session.source_id);
        if !owns {
            return Ok(CommitAttempt::NotRunning);
        }
        let connection = inner.store.connection_mut()?;
        let committed = scan::commit_batch(
            connection,
            session.source_id,
            session.run_rowid,
            batch,
            totals,
        )?;
        Ok(if committed {
            CommitAttempt::Committed
        } else {
            CommitAttempt::NotRunning
        })
    }

    /// Begin and run one scan with no interleaving; the convenience path the
    /// private harness and the tests use.
    pub fn scan_source(
        &self,
        request: &Value,
        observer: &mut dyn FnMut(&ScanEvent),
    ) -> Result<ScanOutcome, CatalogError> {
        let session = self.begin_scan(request)?;
        self.run_scan(session, observer)
    }

    /// Ask one named job to stop. A job that has already stopped, finished, or
    /// was never known is reported as `notRunning`: a cancel must never
    /// acknowledge a job that can no longer honour it.
    pub fn cancel_scan(&self, request: &Value) -> Result<CancelScan, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;
        let job_id = parse_id(request.get("jobId"))?;
        let status = match inner.jobs.iter().position(|job| job.job_id == job_id) {
            Some(index) => {
                // A registry entry alone is not proof that the job is live: the
                // run row is the authority, and a stale entry is dropped.
                let run_rowid = inner.jobs[index].run_rowid;
                let live_row: bool = inner
                    .store
                    .connection()
                    .ok()
                    .and_then(|conn| {
                        conn.query_row(
                            "SELECT state = 'running' FROM scan_runs WHERE id = ?1",
                            [run_rowid],
                            |row| row.get(0),
                        )
                        .ok()
                    })
                    .unwrap_or(false);
                if live_row && inner.jobs[index].control.reason().is_none() {
                    inner.jobs[index].control.request_cancel();
                    "cancelling"
                } else {
                    inner.jobs.remove(index);
                    "notRunning"
                }
            }
            None => "notRunning",
        };
        Ok(CancelScan { status, job_id })
    }

    #[allow(clippy::too_many_arguments)]
    fn finalize(
        &self,
        session: &ScanSession,
        requested_state: &'static str,
        requested_code: Option<&str>,
        diagnostics: ScanDiagnostics,
        watermarks: ScanWatermarks,
        committed: Committed,
        totals: Committed,
        batches: u32,
        reason: Option<&'static str>,
    ) -> Result<ScanOutcome, CatalogError> {
        let mut inner = self.lock();
        inner.jobs.retain(|job| job.job_id != session.job_id);
        // A stop that landed before this lock (or while waiting for it) wins
        // over a success/partial decision: the run is finalised cancelled and
        // can never publish success.
        let stop = session.control.reason();
        let stopped_now = matches!((stop, requested_state), (Some(_), "completed" | "partial"));
        let (state, error_code, reason) = match (stop, requested_state) {
            (Some(stop), "completed" | "partial") => {
                ("cancelled", Some(stop.error_code()), Some(stop.as_str()))
            }
            _ => (requested_state, requested_code, reason),
        };
        // A cancelled run reports committed work only: tail skips discovered but
        // never written are not part of its totals, and the persisted row and
        // the terminal frame carry the same numbers because they use this value.
        let totals = if stopped_now { committed } else { totals };
        let connection = inner.store.connection_mut()?;
        match scan::finish_run(
            connection,
            session.source_id,
            session.run_rowid,
            state,
            error_code,
            totals,
        )? {
            Some((revision, finished_at)) => Ok(ScanOutcome {
                state,
                job_id: session.job_id.clone(),
                source_id: session.source_uuid.clone(),
                run_id: session.run_id.clone(),
                reason,
                error_code: error_code.map(str::to_owned),
                folders_seen: totals.folders_seen,
                items_seen: totals.items_seen,
                items_added: totals.items_added,
                skipped: totals.items_seen - totals.items_added,
                batches_committed: batches,
                partial_reasons: if state == "partial" {
                    diagnostics.partial_reasons()
                } else {
                    Vec::new()
                },
                revision,
                started_at: session.started_at.clone(),
                finished_at,
                diagnostics,
                watermarks,
            }),
            None => {
                // The run was already moved to a terminal state under the lock
                // (for example by the startup sweep). Adopt what is persisted
                // and never claim success on top of it.
                let snapshot = scan::read_run(connection, session.run_rowid)?.ok_or_else(|| {
                    CatalogError::StoreCorrupt {
                        detail: "a scan run disappeared while finalising".to_owned(),
                    }
                })?;
                let revision: i64 = connection
                    .query_row(
                        "SELECT revision FROM sources WHERE id = ?1",
                        [session.source_id],
                        |row| row.get(0),
                    )
                    .map_err(sql_error)?;
                let finished_at: Option<String> = connection
                    .query_row(
                        "SELECT finished_at FROM scan_runs WHERE id = ?1",
                        [session.run_rowid],
                        |row| row.get(0),
                    )
                    .map_err(sql_error)?;
                let state = match snapshot.state.as_str() {
                    "completed" => "completed",
                    "partial" => "partial",
                    "cancelled" => "cancelled",
                    "failed" => "failed",
                    "interrupted" => "interrupted",
                    _ => "failed",
                };
                Ok(ScanOutcome {
                    state,
                    job_id: session.job_id.clone(),
                    source_id: session.source_uuid.clone(),
                    run_id: session.run_id.clone(),
                    reason,
                    error_code: snapshot.error_code.clone(),
                    folders_seen: snapshot.folders_seen,
                    items_seen: snapshot.items_seen,
                    items_added: snapshot.items_added,
                    skipped: snapshot.items_seen - snapshot.items_added,
                    batches_committed: batches,
                    partial_reasons: if state == "partial" {
                        diagnostics.partial_reasons()
                    } else {
                        Vec::new()
                    },
                    revision,
                    started_at: session.started_at.clone(),
                    finished_at: finished_at.unwrap_or_default(),
                    diagnostics,
                    watermarks,
                })
            }
        }
    }

    /// Preserve a corrupt store and start a new empty one. Refused for a newer
    /// schema, and only valid with the explicit `confirm: "REBUILD"` string.
    pub fn rebuild_catalog(&self, request: &Value) -> Result<RebuildOutcome, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;

        match request.get("confirm") {
            Some(Value::String(confirm)) if confirm == "REBUILD" => {}
            _ => return Err(CatalogError::InvalidRequest),
        }

        let backup_file_name = inner.store.rebuild()?;
        Ok(RebuildOutcome {
            status: "rebuilt",
            backup_file_name,
            store: inner.store.status(),
            roots: Vec::new(),
        })
    }
}

fn is_document_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 128
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn parse_root_path(value: Option<&Value>) -> Result<String, CatalogError> {
    let Some(Value::String(raw)) = value else {
        return Err(CatalogError::InvalidRequest);
    };
    if raw.is_empty()
        || raw.len() > 1024
        || raw.contains('\0')
        || !raw.starts_with('/')
        || super::probe::canonical_root(raw).is_none()
    {
        return Err(CatalogError::InvalidRequest);
    }
    Ok(raw.clone())
}

fn parse_display_name(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            let scalars = trimmed.chars().count();
            if scalars == 0 || scalars > 255 || trimmed.chars().any(char::is_control) {
                return Err(CatalogError::InvalidRequest);
            }
            Ok(Some(trimmed.to_owned()))
        }
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

/// The opaque confirmation token is validated like every other identifier: a
/// single bounded string. A malformed token is a bad request; a well-formed one
/// that does not match a pending candidate simply re-asks for confirmation.
fn parse_replacement_token(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if !is_document_token(raw) {
                return Err(CatalogError::InvalidRequest);
            }
            let parsed = uuid::Uuid::parse_str(raw).map_err(|_| CatalogError::InvalidRequest)?;
            if parsed.hyphenated().to_string() != raw.to_ascii_lowercase() {
                return Err(CatalogError::InvalidRequest);
            }
            Ok(Some(parsed.to_string()))
        }
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

fn sql_error(error: rusqlite::Error) -> CatalogError {
    store_error_from_sql(&error)
}

fn parse_id(value: Option<&Value>) -> Result<String, CatalogError> {
    let Some(Value::String(raw)) = value else {
        return Err(CatalogError::InvalidRequest);
    };
    let parsed = uuid::Uuid::parse_str(raw).map_err(|_| CatalogError::InvalidRequest)?;
    if parsed.hyphenated().to_string() != raw.to_ascii_lowercase() {
        return Err(CatalogError::InvalidRequest);
    }
    Ok(parsed.to_string())
}

fn parse_limit(value: Option<&Value>, default: u32) -> Result<u32, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(number)) => match number.as_u64() {
            Some(limit) if (1..=u64::from(MAX_LIMIT)).contains(&limit) => Ok(limit as u32),
            _ => Err(CatalogError::InvalidRequest),
        },
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

fn parse_cursor(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if raw.is_empty() || raw.len() > MAX_CURSOR_LEN || !raw.is_ascii() {
                return Err(CatalogError::InvalidRequest);
            }
            Ok(Some(raw.clone()))
        }
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

/// Filename text is trimmed to Unicode whitespace boundaries, then folded with
/// the same rule as `items.name_fold`. Controls are rejected on the raw value
/// first: trimming must not turn a control-edged or control-only filter into a
/// valid one, or into an absent one next to a folder pattern. A blank field
/// means "no filename filter", so `""` beside a valid pattern stays valid.
fn parse_search_text(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if raw.chars().any(char::is_control) {
                return Err(CatalogError::InvalidRequest);
            }
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.chars().count() > 128 {
                return Err(CatalogError::InvalidRequest);
            }
            Ok(Some(fold::fold(trimmed)))
        }
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

/// A folder pattern is validated and folded as supplied. Spaces are literal, so
/// nothing is trimmed here; only `*` carries meaning.
fn parse_folder_pattern(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => pattern::validate(raw).map(Some),
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

fn parse_locate_mode(value: Option<&Value>) -> Result<LocateMode, CatalogError> {
    match value {
        Some(Value::String(raw)) if raw == "browse" => Ok(LocateMode::Browse),
        Some(Value::String(raw)) if raw == "search" => Ok(LocateMode::Search),
        _ => Err(CatalogError::InvalidRequest),
    }
}

fn parse_locate_cursor(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if raw.is_empty() || raw.len() > MAX_LOCATE_CURSOR_LEN || !raw.is_ascii() {
                return Err(CatalogError::InvalidRequest);
            }
            Ok(Some(raw.clone()))
        }
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

/// Search cursors have their own, larger bound; the v1 list bound is unchanged.
fn parse_search_cursor(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if raw.is_empty() || raw.len() > MAX_SEARCH_CURSOR_LEN || !raw.is_ascii() {
                return Err(CatalogError::InvalidRequest);
            }
            Ok(Some(raw.clone()))
        }
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

/// Result of asking the catalog to write one batch while proving the run is
/// still current.
enum CommitAttempt {
    Committed,
    NotRunning,
}

/// Validated inputs for one scan job, resolved under the catalog lock before
/// the first run row is written.
struct PreparedScan {
    target: repo::ScanTarget,
    root: ScopedSource,
    folder: repo::FolderTarget,
    components: Vec<String>,
    job_id: String,
    run_id: String,
    run_rowid: i64,
    started_at: String,
}

/// Resolve the folder a scan starts from and its `/`-separated components.
/// `subtreeId` must name a folder of this source; omitting it selects the root.
fn resolve_scan_target(
    conn: &rusqlite::Connection,
    source_id: i64,
    subtree_id: Option<&str>,
) -> Result<(repo::FolderTarget, Vec<String>), CatalogError> {
    let folder = match subtree_id {
        Some(uuid) => repo::folder_target(conn, source_id, uuid)?,
        None => repo::root_folder_target(conn, source_id)?,
    };
    let components = components_from_relative_path(&folder.relative_path)?;
    Ok((folder, components))
}

/// Split a stored folder path into descriptor-relative components. An unusable
/// stored path is a catalog defect, not a caller error, so it never becomes
/// `INVALID_REQUEST`.
fn components_from_relative_path(relative_path: &str) -> Result<Vec<String>, CatalogError> {
    if relative_path.is_empty() {
        return Ok(Vec::new());
    }
    let parts: Vec<String> = relative_path.split('/').map(str::to_owned).collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(CatalogError::StoreCorrupt {
            detail: "a folder row has an unusable relative path".to_owned(),
        });
    }
    Ok(parts)
}

fn parse_batch_size(value: Option<&Value>) -> Result<u32, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(scan::DEFAULT_BATCH_SIZE as u32),
        Some(Value::Number(number)) => match number.as_u64() {
            Some(size) if (1..=scan::MAX_BATCH_SIZE as u64).contains(&size) => Ok(size as u32),
            _ => Err(CatalogError::InvalidRequest),
        },
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

/// A root that cannot be opened for a scan is either a permission problem or a
/// directory that is no longer there; both are distinct from a damaged store.
fn scan_open_error(error: std::io::Error) -> CatalogError {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => CatalogError::AccessDenied,
        std::io::ErrorKind::NotFound => CatalogError::SourceUnavailable,
        _ => match error.raw_os_error() {
            Some(libc::ELOOP) | Some(libc::EXDEV) | Some(libc::ENOTDIR) => {
                CatalogError::SourceUnavailable
            }
            _ => CatalogError::AccessDenied,
        },
    }
}

/// A preview read failure reuses the approved codes: a permission denial is
/// `ACCESS_DENIED`, a file that grew past the cap is `PREVIEW_TOO_LARGE`, and
/// everything else (moved or replaced root, vanished or changed file, a
/// symlink or hard link where a regular file was indexed) is a source that is
/// no longer available.
fn preview_fs_error(error: std::io::Error) -> CatalogError {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => CatalogError::AccessDenied,
        std::io::ErrorKind::FileTooLarge => CatalogError::PreviewTooLarge,
        _ => CatalogError::SourceUnavailable,
    }
}

fn io_error_code(error: &std::io::Error) -> &'static str {
    // A retained directory replaced by a symlink (ELOOP), by something that is
    // not a directory (ENOTDIR), or by a mount on another device (EXDEV) means
    // the registered source is no longer there, not that the scan failed.
    match error.raw_os_error() {
        Some(libc::ELOOP) | Some(libc::EXDEV) | Some(libc::ENOTDIR) => "SOURCE_UNAVAILABLE",
        _ => match error.kind() {
            // A root or descendant that disappears or becomes unreadable
            // mid-run is no longer available; the caller did not supply a bad
            // permission.
            std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::NotFound => {
                "SOURCE_UNAVAILABLE"
            }
            _ => "SCAN_IO_ERROR",
        },
    }
}

fn scan_started_event(session: &ScanSession, committed: Committed) -> ScanEvent {
    ScanEvent {
        event: "scan.started",
        job_id: session.job_id.clone(),
        source_id: session.source_uuid.clone(),
        run_id: session.run_id.clone(),
        batch_size: session.batch_size,
        phase: "discovery",
        batch: 0,
        folders_seen: committed.folders_seen,
        items_seen: committed.items_seen,
        items_added: committed.items_added,
        batch_folders: 0,
        batch_items: 0,
        diagnostics: ScanDiagnostics::default(),
        watermarks: ScanWatermarks::default(),
    }
}

#[allow(clippy::too_many_arguments)]
fn scan_progress_event(
    session: &ScanSession,
    phase: &'static str,
    batch: u32,
    totals: Committed,
    batch_folders: i64,
    batch_items: i64,
    diagnostics: ScanDiagnostics,
    watermarks: ScanWatermarks,
) -> ScanEvent {
    ScanEvent {
        event: "scan.progress",
        job_id: session.job_id.clone(),
        source_id: session.source_uuid.clone(),
        run_id: session.run_id.clone(),
        batch_size: session.batch_size,
        phase,
        batch,
        folders_seen: totals.folders_seen,
        items_seen: totals.items_seen,
        items_added: totals.items_added,
        batch_folders,
        batch_items,
        diagnostics,
        watermarks,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_document_token_and_parse_limit_valid_inputs_pass_and_invalid_fail() {
        assert!(is_document_token("d-7f3a9c"));
        assert!(!is_document_token(""));
        assert!(!is_document_token("with space"));
        assert!(parse_limit(Some(&Value::from(1)), 10).is_ok());
        assert!(parse_limit(Some(&Value::from(0)), 10).is_err());
        assert!(parse_limit(Some(&Value::from(501)), 10).is_err());
        assert!(parse_limit(Some(&Value::from(1.5)), 10).is_err());
        assert_eq!(parse_limit(None, 10).unwrap(), 10);
    }

    #[test]
    fn parse_root_path_plain_absolute_paths_are_accepted() {
        assert!(parse_root_path(Some(&Value::from("/Users/marc/Pictures"))).is_ok());
        assert!(parse_root_path(Some(&Value::from("/"))).is_ok());
        // Repeated separators, dot segments and a trailing separator are
        // canonicalised before folding (owner amendment A-1).
        assert!(parse_root_path(Some(&Value::from("/a//b/./c"))).is_ok());
        assert!(parse_root_path(Some(&Value::from("/trailing/"))).is_ok());
        assert!(parse_root_path(Some(&Value::from("relative"))).is_err());
    }

    fn scratch(label: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "pixierge-scan-service-{}-{nanos}-{label}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn prepared_service(base: &std::path::Path) -> (CatalogService, String) {
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("one.jpg"), b"x").unwrap();
        let service = CatalogService::open(base.join("catalog.sqlite3"));
        let registration = service
            .ensure_source(&serde_json::json!({
                "documentToken": service.document_token(),
                "rootPath": root.to_str().unwrap(),
                "displayName": "Root",
            }))
            .unwrap();
        let source = registration.source.id;
        (service, source)
    }

    fn one_item_batch() -> scan::ScanBatch {
        scan::ScanBatch {
            folders: Vec::new(),
            origins: Vec::new(),
            items: vec![scan::NewItem {
                folder_path: String::new(),
                name: "one.jpg".to_owned(),
                extension: "jpg".to_owned(),
                byte_size: 1,
                modified_ns: 0,
            }],
            files_seen: 1,
        }
    }

    #[test]
    fn service_commit_if_running_newer_run_started_refuses_batch() {
        let base = scratch("superseded-before-lock");
        let (service, source) = prepared_service(&base);
        let request = serde_json::json!({
            "documentToken": service.document_token(),
            "sourceId": source,
            "batchSize": 100,
        });
        let older = service.begin_scan(&request).unwrap();
        // The newer run takes over while the older worker is on its way to the
        // lock: the batch must be refused, not written.
        let _newer = service.begin_scan(&request).unwrap();
        let outcome = service
            .commit_if_running(
                &older,
                &one_item_batch(),
                Committed {
                    folders_seen: 1,
                    items_seen: 1,
                    items_added: 1,
                },
            )
            .unwrap();
        assert!(matches!(outcome, CommitAttempt::NotRunning));
        let connection = rusqlite::Connection::open(base.join("catalog.sqlite3")).unwrap();
        let items: i64 = connection
            .query_row("SELECT count(*) FROM items", [], |row| row.get(0))
            .unwrap();
        assert_eq!(items, 0, "no item row from the refused batch");
        let revision: i64 = connection
            .query_row(
                "SELECT revision FROM sources WHERE uuid = ?1",
                [&source],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(revision, 1, "no revision step from the refused batch");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn service_commit_if_running_run_no_longer_running_refuses_batch() {
        let base = scratch("not-running");
        let (service, source) = prepared_service(&base);
        let request = serde_json::json!({
            "documentToken": service.document_token(),
            "sourceId": source,
            "batchSize": 100,
        });
        let session = service.begin_scan(&request).unwrap();
        // The startup sweep or another finaliser moved the run on; the guarded
        // update inside the transaction must find zero rows.
        let connection = rusqlite::Connection::open(base.join("catalog.sqlite3")).unwrap();
        connection
            .execute(
                "UPDATE scan_runs SET state = 'interrupted' WHERE state = 'running'",
                [],
            )
            .unwrap();
        drop(connection);
        let outcome = service
            .commit_if_running(
                &session,
                &one_item_batch(),
                Committed {
                    folders_seen: 1,
                    items_seen: 1,
                    items_added: 1,
                },
            )
            .unwrap();
        assert!(matches!(outcome, CommitAttempt::NotRunning));
        let connection = rusqlite::Connection::open(base.join("catalog.sqlite3")).unwrap();
        let items: i64 = connection
            .query_row("SELECT count(*) FROM items", [], |row| row.get(0))
            .unwrap();
        assert_eq!(items, 0);
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn io_error_code_replacement_errnos_map_to_source_unavailable() {
        for code in [libc::ELOOP, libc::EXDEV, libc::ENOTDIR, libc::ENOENT] {
            let error = std::io::Error::from_raw_os_error(code);
            assert_eq!(
                io_error_code(&error),
                "SOURCE_UNAVAILABLE",
                "errno {code} means the source is gone, not a scan failure"
            );
        }
        let other = std::io::Error::from_raw_os_error(libc::EIO);
        assert_eq!(io_error_code(&other), "SCAN_IO_ERROR");
    }

    #[test]
    fn service_ensure_source_replacement_confirmation_consumes_all_pending_tokens() {
        let base = scratch("consume-token");
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("one.jpg"), b"x").unwrap();
        let service = CatalogService::open(base.join("catalog.sqlite3"));
        service
            .ensure_source(&serde_json::json!({
                "documentToken": service.document_token(),
                "rootPath": root.to_str().unwrap(),
            }))
            .unwrap();

        // A different directory at the registered path, asked twice: two
        // pending tokens for the same candidate.
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        let first = service
            .ensure_source(&serde_json::json!({
                "documentToken": service.document_token(),
                "rootPath": root.to_str().unwrap(),
            }))
            .unwrap_err();
        let first_token = first.replacement_token().expect("a confirmation token");
        let second = service
            .ensure_source(&serde_json::json!({
                "documentToken": service.document_token(),
                "rootPath": root.to_str().unwrap(),
            }))
            .unwrap_err();
        let second_token = second.replacement_token().expect("a confirmation token");
        assert_ne!(first_token, second_token);
        assert_eq!(service.lock().replacements.len(), 2);

        let confirmed = service
            .ensure_source(&serde_json::json!({
                "documentToken": service.document_token(),
                "rootPath": root.to_str().unwrap(),
                "replacementToken": second_token,
            }))
            .unwrap();
        assert_eq!(confirmed.root_identity, "replaced");
        assert!(
            service.lock().replacements.is_empty(),
            "confirmation consumes its token and every sibling candidate"
        );

        // Replaying the consumed token is a plain same-directory answer now.
        let replay = service
            .ensure_source(&serde_json::json!({
                "documentToken": service.document_token(),
                "rootPath": root.to_str().unwrap(),
                "replacementToken": second_token,
            }))
            .unwrap();
        assert_eq!(replay.root_identity, "same");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn service_finalize_after_stop_never_publishes_success() {
        let base = scratch("finalise-stop");
        let (service, source) = prepared_service(&base);
        let request = serde_json::json!({
            "documentToken": service.document_token(),
            "sourceId": source,
            "batchSize": 100,
        });
        let session = service.begin_scan(&request).unwrap();
        let cancel = serde_json::json!({
            "documentToken": service.document_token(),
            "jobId": session.job_id(),
        });
        assert_eq!(service.cancel_scan(&cancel).unwrap().status, "cancelling");
        // The walk had already chosen success, including a tail of two skips
        // that were never written; the stop must win under the finalisation
        // lock and the reported and persisted totals must drop that tail.
        let outcome = service
            .finalize(
                &session,
                "completed",
                None,
                ScanDiagnostics::default(),
                ScanWatermarks::default(),
                Committed {
                    folders_seen: 1,
                    items_seen: 1,
                    items_added: 1,
                },
                Committed {
                    folders_seen: 1,
                    items_seen: 3,
                    items_added: 1,
                },
                1,
                None,
            )
            .unwrap();
        assert_eq!(outcome.state, "cancelled");
        assert_eq!(outcome.reason, Some("cancelled"));
        assert_eq!(
            outcome.items_seen, 1,
            "a cancelled run reports committed work only"
        );
        let connection = rusqlite::Connection::open(base.join("catalog.sqlite3")).unwrap();
        let (state, seen): (String, i64) = connection
            .query_row(
                "SELECT state, items_seen FROM scan_runs WHERE uuid = ?1",
                [&outcome.run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(state, "cancelled");
        assert_eq!(
            seen, 1,
            "the persisted row must agree with the terminal frame"
        );
        assert!(
            service.lock().jobs.is_empty(),
            "finalising drops the job from the registry"
        );
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn service_catalog_status_retries_unavailable_store_but_keeps_startup_failure() {
        let base = scratch("status-retry");
        let blocker = base.join("later");
        std::fs::write(&blocker, b"not a directory").unwrap();
        let missing = blocker.join("catalog.sqlite3");
        let service = CatalogService::open(&missing);
        let token = service.document_token();
        let request = serde_json::json!({ "documentToken": token });
        let unavailable = service.catalog_status(&request).unwrap();
        assert_eq!(unavailable.status, "unavailable");

        std::fs::remove_file(&blocker).unwrap();
        std::fs::create_dir_all(&blocker).unwrap();
        let ready = service.catalog_status(&request).unwrap();
        assert_eq!(ready.status, "ok");

        let startup = CatalogService::unavailable("no app data", "d-test");
        let status = startup
            .catalog_status(&serde_json::json!({ "documentToken": "d-test" }))
            .unwrap();
        assert_eq!(status.status, "unavailable");
        assert_eq!(status.store.detail.as_deref(), Some("no app data"));
    }

    #[test]
    fn parse_display_name_values_are_trimmed_and_bounded() {
        assert_eq!(parse_display_name(None).unwrap(), None);
        assert_eq!(parse_display_name(Some(&Value::Null)).unwrap(), None);
        assert_eq!(
            parse_display_name(Some(&Value::from("  Root  "))).unwrap(),
            Some("Root".to_owned())
        );
        // Exactly 255 scalars is the bound, one more is refused.
        let exactly = "x".repeat(255);
        assert_eq!(
            parse_display_name(Some(&Value::from(exactly.clone()))).unwrap(),
            Some(exactly)
        );
        assert_eq!(
            parse_display_name(Some(&Value::from("x".repeat(256)))),
            Err(CatalogError::InvalidRequest)
        );
        // Whitespace-only trims to zero scalars; control characters anywhere
        // in the trimmed value are refused.
        assert_eq!(
            parse_display_name(Some(&Value::from("   "))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_display_name(Some(&Value::from("bad\u{7}name"))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_display_name(Some(&Value::from(7))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn parse_replacement_token_non_canonical_values_are_refused() {
        assert_eq!(parse_replacement_token(None).unwrap(), None);
        assert_eq!(parse_replacement_token(Some(&Value::Null)).unwrap(), None);
        let canonical = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60";
        assert_eq!(
            parse_replacement_token(Some(&Value::from(canonical))).unwrap(),
            Some(canonical.to_owned())
        );
        // The check compares the hyphenated form against the lowercased
        // input, so any case of the hyphenated spelling normalises to the
        // same canonical token.
        assert_eq!(
            parse_replacement_token(Some(&Value::from("0193B1A0-7C2E-7A11-9D3F-6A1C2B4D5E60")))
                .unwrap(),
            Some(canonical.to_owned())
        );
        // Unhyphenated, short, empty and malformed tokens are refused.
        for raw in ["0193b1a07c2e7a119d3f6a1c2b4d5e60", "not-a-uuid", ""] {
            assert_eq!(
                parse_replacement_token(Some(&Value::from(raw))),
                Err(CatalogError::InvalidRequest),
                "{raw:?} must be refused"
            );
        }
        assert_eq!(
            parse_replacement_token(Some(&Value::from(1))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn parse_id_non_canonical_ids_are_refused() {
        let canonical = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60";
        assert_eq!(parse_id(Some(&Value::from(canonical))).unwrap(), canonical);
        // Case normalises to the canonical lowercase form.
        assert_eq!(
            parse_id(Some(&Value::from("0193B1A0-7C2E-7A11-9D3F-6A1C2B4D5E60"))).unwrap(),
            canonical
        );
        assert_eq!(
            parse_id(Some(&Value::from("nope"))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(parse_id(None), Err(CatalogError::InvalidRequest));
        assert_eq!(
            parse_id(Some(&Value::from(3))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn parse_cursor_list_locate_and_search_cursors_are_bounded_ascii() {
        // The v1 list cursor bound is 512 bytes.
        assert_eq!(parse_cursor(None).unwrap(), None);
        assert_eq!(parse_cursor(Some(&Value::Null)).unwrap(), None);
        assert_eq!(
            parse_cursor(Some(&Value::from("abc"))).unwrap(),
            Some("abc".to_owned())
        );
        assert_eq!(
            parse_cursor(Some(&Value::from(""))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_cursor(Some(&Value::from("x".repeat(MAX_CURSOR_LEN)))),
            Ok(Some("x".repeat(MAX_CURSOR_LEN)))
        );
        assert_eq!(
            parse_cursor(Some(&Value::from("x".repeat(MAX_CURSOR_LEN + 1)))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_cursor(Some(&Value::from("h\u{e9}llo"))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_cursor(Some(&Value::from(1))),
            Err(CatalogError::InvalidRequest)
        );

        // Locate and search cursors share the same rules with a larger bound.
        assert_eq!(
            parse_locate_cursor(Some(&Value::from("x".repeat(MAX_LOCATE_CURSOR_LEN)))),
            Ok(Some("x".repeat(MAX_LOCATE_CURSOR_LEN)))
        );
        assert_eq!(
            parse_locate_cursor(Some(&Value::from("x".repeat(MAX_LOCATE_CURSOR_LEN + 1)))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_locate_cursor(Some(&Value::from(""))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_locate_cursor(Some(&Value::from(1))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_search_cursor(Some(&Value::from("x".repeat(MAX_SEARCH_CURSOR_LEN)))),
            Ok(Some("x".repeat(MAX_SEARCH_CURSOR_LEN)))
        );
        assert_eq!(
            parse_search_cursor(Some(&Value::from("x".repeat(MAX_SEARCH_CURSOR_LEN + 1)))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_search_cursor(Some(&Value::from(""))),
            Err(CatalogError::InvalidRequest)
        );
        // The bound is ASCII-only, so NUL (an ASCII byte) is allowed through
        // while any non-ASCII byte is refused.
        assert_eq!(
            parse_search_cursor(Some(&Value::from("x\0"))).unwrap(),
            Some("x\0".to_owned())
        );
        assert_eq!(
            parse_search_cursor(Some(&Value::from("x\u{e9}"))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_search_cursor(Some(&Value::from(true))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn parse_search_text_terms_are_trimmed_folded_and_control_free() {
        assert_eq!(parse_search_text(None).unwrap(), None);
        assert_eq!(parse_search_text(Some(&Value::Null)).unwrap(), None);
        // A blank field means no filter, even beside a folder pattern.
        assert_eq!(parse_search_text(Some(&Value::from("   "))).unwrap(), None);
        // Trimming happens before the bound check, and the result is folded.
        assert_eq!(
            parse_search_text(Some(&Value::from("  Alpine  "))).unwrap(),
            Some(fold::fold("Alpine"))
        );
        // Controls are refused on the raw value: trimming must not turn a
        // control-edged filter into a valid one.
        assert_eq!(
            parse_search_text(Some(&Value::from("al\u{0}pine"))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_search_text(Some(&Value::from("\t"))),
            Err(CatalogError::InvalidRequest)
        );
        // Exactly 128 scalars after trimming is the bound.
        let exactly = "a".repeat(128);
        assert!(parse_search_text(Some(&Value::from(exactly.clone()))).is_ok());
        assert_eq!(
            parse_search_text(Some(&Value::from(format!("  {exactly}  ")))),
            Ok(Some(fold::fold(&exactly)))
        );
        assert_eq!(
            parse_search_text(Some(&Value::from("a".repeat(129)))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_search_text(Some(&Value::from(2))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn parse_folder_pattern_valid_patterns_fold_and_invalid_are_refused() {
        assert_eq!(parse_folder_pattern(None).unwrap(), None);
        assert_eq!(parse_folder_pattern(Some(&Value::Null)).unwrap(), None);
        assert_eq!(
            parse_folder_pattern(Some(&Value::from("Alp*"))).unwrap(),
            Some(fold::fold("alp*"))
        );
        // Leading slash, trailing slash and empty segments are refused.
        assert_eq!(
            parse_folder_pattern(Some(&Value::from("/Alpine"))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_folder_pattern(Some(&Value::from("Alpine/"))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_folder_pattern(Some(&Value::from(""))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_folder_pattern(Some(&Value::from(1))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn parse_locate_mode_canonical_modes_pass_and_others_are_refused() {
        assert_eq!(
            parse_locate_mode(Some(&Value::from("browse"))).unwrap(),
            LocateMode::Browse
        );
        assert_eq!(
            parse_locate_mode(Some(&Value::from("search"))).unwrap(),
            LocateMode::Search
        );
        for bad in [
            None,
            Some(&Value::Null),
            Some(&Value::from("BROWSE")),
            Some(&Value::from("")),
        ] {
            assert_eq!(
                parse_locate_mode(bad),
                Err(CatalogError::InvalidRequest),
                "{bad:?} must be refused"
            );
        }
        assert_eq!(
            parse_locate_mode(Some(&Value::from(1))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn parse_batch_size_sizes_default_and_are_bounded() {
        assert_eq!(
            parse_batch_size(None).unwrap(),
            scan::DEFAULT_BATCH_SIZE as u32
        );
        assert_eq!(
            parse_batch_size(Some(&Value::Null)).unwrap(),
            scan::DEFAULT_BATCH_SIZE as u32
        );
        assert_eq!(parse_batch_size(Some(&Value::from(1))).unwrap(), 1);
        assert_eq!(
            parse_batch_size(Some(&Value::from(scan::MAX_BATCH_SIZE))).unwrap(),
            scan::MAX_BATCH_SIZE as u32
        );
        assert_eq!(
            parse_batch_size(Some(&Value::from(0))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_batch_size(Some(&Value::from(scan::MAX_BATCH_SIZE + 1))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_batch_size(Some(&Value::from(-1))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_batch_size(Some(&Value::from("10"))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn parse_root_path_empty_nul_overlong_and_non_string_values_are_rejected() {
        assert_eq!(parse_root_path(None), Err(CatalogError::InvalidRequest));
        assert_eq!(
            parse_root_path(Some(&Value::Null)),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_root_path(Some(&Value::from(""))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_root_path(Some(&Value::from("/with\u{0}nul"))),
            Err(CatalogError::InvalidRequest)
        );
        assert_eq!(
            parse_root_path(Some(&Value::from(format!("/{}", "x".repeat(1024))))),
            Err(CatalogError::InvalidRequest)
        );
        // Exactly 1024 bytes is allowed.
        assert!(parse_root_path(Some(&Value::from(format!("/{}", "x".repeat(1023))))).is_ok());
        assert_eq!(
            parse_root_path(Some(&Value::from(1))),
            Err(CatalogError::InvalidRequest)
        );
    }

    #[test]
    fn components_from_relative_path_stored_paths_split_or_report_catalog_defects() {
        assert_eq!(
            components_from_relative_path("").unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            components_from_relative_path("a/b/c").unwrap(),
            vec!["a".to_owned(), "b".to_owned(), "c".to_owned()]
        );
        // An unusable stored path is a catalog defect, never INVALID_REQUEST.
        for broken in ["a//b", "./a", "a/.", "..", "a/..", "/a"] {
            assert_eq!(
                components_from_relative_path(broken),
                Err(CatalogError::StoreCorrupt {
                    detail: "a folder row has an unusable relative path".to_owned()
                }),
                "{broken:?} must be a catalog defect"
            );
        }
    }

    #[test]
    fn scan_open_error_failures_map_to_permission_or_availability_codes() {
        assert_eq!(
            scan_open_error(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            CatalogError::AccessDenied
        );
        assert_eq!(
            scan_open_error(std::io::Error::from(std::io::ErrorKind::NotFound)),
            CatalogError::SourceUnavailable
        );
        for os_error in [libc::ELOOP, libc::EXDEV, libc::ENOTDIR] {
            assert_eq!(
                scan_open_error(std::io::Error::from_raw_os_error(os_error)),
                CatalogError::SourceUnavailable,
                "raw os error {os_error}"
            );
        }
        // Anything else about the open is a permission problem.
        assert_eq!(
            scan_open_error(std::io::Error::from(std::io::ErrorKind::Other)),
            CatalogError::AccessDenied
        );
    }

    #[test]
    fn preview_fs_error_read_failures_map_to_the_approved_preview_codes() {
        assert_eq!(
            preview_fs_error(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            CatalogError::AccessDenied
        );
        assert_eq!(
            preview_fs_error(std::io::Error::from(std::io::ErrorKind::FileTooLarge)),
            CatalogError::PreviewTooLarge
        );
        for kind in [
            std::io::ErrorKind::NotFound,
            std::io::ErrorKind::InvalidData,
        ] {
            assert_eq!(
                preview_fs_error(std::io::Error::from(kind)),
                CatalogError::SourceUnavailable,
                "{kind:?}"
            );
        }
    }

    #[test]
    fn io_error_code_mid_run_failures_map_to_source_availability_or_scan_errors() {
        for os_error in [libc::ELOOP, libc::EXDEV, libc::ENOTDIR] {
            assert_eq!(
                io_error_code(&std::io::Error::from_raw_os_error(os_error)),
                "SOURCE_UNAVAILABLE",
                "raw os error {os_error}"
            );
        }
        assert_eq!(
            io_error_code(&std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            "SOURCE_UNAVAILABLE"
        );
        assert_eq!(
            io_error_code(&std::io::Error::from(std::io::ErrorKind::NotFound)),
            "SOURCE_UNAVAILABLE"
        );
        assert_eq!(
            io_error_code(&std::io::Error::from(std::io::ErrorKind::Other)),
            "SCAN_IO_ERROR"
        );
    }

    #[test]
    fn sql_error_sqlite_failures_map_through_the_shared_store_mapping() {
        let corrupt = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(26), // SQLITE_NOTADB
            Some("file is not a database".to_owned()),
        );
        assert_eq!(
            sql_error(corrupt),
            CatalogError::StoreCorrupt {
                detail: "file is not a database".to_owned()
            }
        );
        let no_rows = rusqlite::Error::QueryReturnedNoRows;
        let expected = CatalogError::StoreUnavailable {
            detail: no_rows.to_string(),
        };
        assert_eq!(sql_error(no_rows), expected);
    }
}

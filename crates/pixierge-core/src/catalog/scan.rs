//! Scanning one source into the catalog.
//!
//! The walk is descriptor-relative ([`crate::scoped_source`]): it starts at the
//! root descriptor, opens each child relative to its parent, never follows a
//! symlink and never leaves the root's device. Every retained directory is
//! re-resolved through the root before its next page is accepted, so a
//! descendant moved outside the root cannot keep feeding the scan.
//!
//! Traversal state is one open descriptor and one buffered page per level of the
//! current ancestry; children are opened lazily and one at a time, so a flat
//! directory of siblings does not accumulate descriptors. The high-water marks
//! are measured and reported.
//!
//! Entries are buffered into batches of at most the requested size; one batch is
//! one transaction that first proves the run is still `running`, then bumps
//! `sources.revision` and the run counters. Nothing here reads file contents:
//! classification is the lowercased final extension (O-6) and item metadata
//! comes from `fstatat`. A corrupt image is indexed like any other.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsStr;
use std::io;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

use rusqlite::{params, Connection, OptionalExtension};

use crate::scoped_source::{DirEntry, DirHandle, EntryKind, ScopedSource};

use super::error::CatalogError;
use super::fold;
use super::new_id;
use super::payload::{ScanDiagnostics, ScanWatermarks};
use super::timefmt;

/// The 22 extensions PX-02 indexes, matched case-insensitively on the final
/// dot segment only.
pub const INDEXED_EXTENSIONS: [&str; 22] = [
    "jpg", "jpeg", "png", "gif", "webp", "avif", "heic", "heif", "tif", "tiff", "bmp", "dng",
    "cr2", "cr3", "nef", "arw", "orf", "raf", "rw2", "rwl", "srw", "pef",
];

/// The indexed formats the renderer can display from their own bytes. The
/// remaining 11 indexed extensions are RAW: they are metadata-only until
/// PX-04 supplies a derivative, so a preview request for one is refused before
/// any byte is read.
pub const PREVIEW_EXTENSIONS: [&str; 11] = [
    "jpg", "jpeg", "png", "gif", "webp", "avif", "heic", "heif", "tif", "tiff", "bmp",
];

/// Default batch bound; the plan's worked scenario uses 100.
pub const DEFAULT_BATCH_SIZE: usize = 100;
/// Largest accepted batch bound.
pub const MAX_BATCH_SIZE: usize = 1000;
/// Byte budget for a directory's source-relative path. macOS `PATH_MAX` is
/// 1024 bytes; 900 leaves headroom for the root and a file name, so a folder we
/// index can always be turned back into a usable path. A directory whose
/// relative path would exceed it is not entered and is counted as
/// `pathLimitedFolders`.
pub const PATH_BUDGET_BYTES: usize = 900;

/// Pure loop guard on the number of nested levels. With the byte budget above
/// it is reachable only by a chain of very short names; reaching it counts as
/// `pathLimitedFolders` too (same user-facing cause: too deep to index).
pub const LOOP_GUARD_DEPTH: i64 = 256;
/// Entries requested per directory read. With `NAME_MAX` at 255 bytes this
/// bounds one directory buffer to roughly 128 KiB; one such buffer is held per
/// level of the current ancestry.
const DIR_PAGE: usize = 256;

const RUNNING: u8 = 0;
const CANCELLED: u8 = 1;
const SUPERSEDED: u8 = 2;

/// Why a run stopped before finishing its walk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    Cancelled,
    Superseded,
}

impl StopReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Superseded => "superseded",
        }
    }

    pub fn error_code(self) -> &'static str {
        match self {
            Self::Cancelled => "SCAN_CANCELLED",
            Self::Superseded => "SCAN_SUPERSEDED",
        }
    }
}

/// One job's stop flag. A cancel and a supersession are distinct states so a
/// superseded run can never report itself as a user cancel, and one job's flag
/// never affects another job.
#[derive(Debug)]
pub struct ScanControl {
    state: AtomicU8,
}

impl ScanControl {
    pub fn new() -> Self {
        Self {
            state: AtomicU8::new(RUNNING),
        }
    }

    fn set(&self, value: u8) -> bool {
        self.state
            .compare_exchange(RUNNING, value, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// Ask a run to stop as a user cancel. A superseded run keeps its reason.
    pub fn request_cancel(&self) -> bool {
        self.set(CANCELLED)
    }

    /// Ask a run to stop because a newer run took over its source.
    pub fn request_supersede(&self) -> bool {
        self.set(SUPERSEDED)
    }

    pub fn reason(&self) -> Option<StopReason> {
        match self.state.load(Ordering::SeqCst) {
            CANCELLED => Some(StopReason::Cancelled),
            SUPERSEDED => Some(StopReason::Superseded),
            _ => None,
        }
    }
}

impl Default for ScanControl {
    fn default() -> Self {
        Self::new()
    }
}

/// The lowercased final dot segment, or `None` when the name has no usable
/// extension. A leading dot is not an extension, and a trailing dot is empty.
pub fn extension_of(name: &str) -> Option<String> {
    let dot = name.rfind('.')?;
    if dot == 0 || dot + 1 == name.len() {
        return None;
    }
    Some(name[dot + 1..].to_ascii_lowercase())
}

pub(crate) fn is_indexed_extension(extension: &str) -> bool {
    INDEXED_EXTENSIONS.contains(&extension)
}

fn sql_error(error: rusqlite::Error) -> CatalogError {
    super::error::store_error_from_sql(&error)
}

/// A folder row to be created or refreshed by the next commit. `parent_path`
/// is the parent's source-relative path, so a batch never depends on an
/// internal id it has not written yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NewFolder {
    pub parent_path: String,
    pub name: String,
    pub relative_path: String,
    pub depth: i64,
}

/// An item row to be inserted or refreshed by the next commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NewItem {
    pub folder_path: String,
    pub name: String,
    pub extension: String,
    pub byte_size: i64,
    pub modified_ns: i64,
}

/// A directory whose identity this batch depends on. The service re-resolves
/// every origin through the root before the batch is written, so a directory
/// moved or replaced after its entries were buffered cannot produce rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Origin {
    pub components: Vec<String>,
    pub identity: (u64, u64),
}

/// A full batch: every folder is inserted before any item, so an item's folder
/// always exists by the time the item references it.
#[derive(Debug, Default)]
pub(crate) struct ScanBatch {
    pub folders: Vec<NewFolder>,
    pub items: Vec<NewItem>,
    /// Directories the rows in this batch came from, with the identity they had
    /// when their entries were read.
    pub origins: Vec<Origin>,
    /// Regular files in this batch that reached classification, supported or
    /// not. Carried so committed counters include skips.
    pub files_seen: i64,
}

impl ScanBatch {
    fn len(&self) -> usize {
        self.folders.len() + self.items.len()
    }
}

/// One step produced by the walker.
pub(crate) enum Step {
    Batch(ScanBatch),
    Done,
    Stopped(StopReason),
}

/// One level of the current ancestry: its descriptor, the path components that
/// resolve it from the root, and the page of entries being drained.
struct Frame {
    dir: DirHandle,
    components: Vec<String>,
    relative_path: String,
    depth: i64,
    identity: (u64, u64),
    page: VecDeque<DirEntry>,
    exhausted: bool,
    /// Whether the current page has been re-resolved through the root since it
    /// was filled (or since the last batch was taken). Entries are never
    /// consumed without that check.
    verified: bool,
}

/// The scan walker. It holds one descriptor and at most one buffered page per
/// level of the current path; siblings are opened only when descended into.
pub(crate) struct Walker {
    control: Arc<ScanControl>,
    batch_size: usize,
    batch: ScanBatch,
    stack: Vec<Frame>,
    folders_seen: i64,
    items_seen: i64,
    diagnostics: ScanDiagnostics,
    watermarks: ScanWatermarks,
}

impl Walker {
    pub(crate) fn new(
        root: &ScopedSource,
        components: &[String],
        relative_path: &str,
        depth: i64,
        control: Arc<ScanControl>,
        batch_size: usize,
    ) -> io::Result<Self> {
        let dir = root.open_dir(components)?;
        let identity = dir.identity();
        Ok(Self {
            control,
            batch_size: batch_size.max(1),
            batch: ScanBatch::default(),
            stack: vec![Frame {
                dir,
                components: components.to_vec(),
                relative_path: relative_path.to_owned(),
                depth,
                identity,
                page: VecDeque::new(),
                exhausted: false,
                verified: true,
            }],
            folders_seen: 1,
            items_seen: 0,
            diagnostics: ScanDiagnostics::default(),
            watermarks: ScanWatermarks {
                max_open_dirs: 1,
                max_depth: depth,
                ..ScanWatermarks::default()
            },
        })
    }

    pub(crate) fn diagnostics(&self) -> ScanDiagnostics {
        self.diagnostics
    }

    pub(crate) fn watermarks(&self) -> ScanWatermarks {
        self.watermarks
    }

    /// Every regular file that reached classification, including skips that
    /// never formed a row. Used to persist tail accounting on success.
    pub(crate) fn items_seen(&self) -> i64 {
        self.items_seen
    }

    /// Produce the next batch, or report that the walk finished or stopped.
    /// `root` is the registered source: every retained directory is re-resolved
    /// through it before its next page is accepted, and a descendant that no
    /// longer belongs to the root is a fatal error.
    pub(crate) fn next_batch(&mut self, root: &ScopedSource) -> io::Result<Step> {
        loop {
            if let Some(reason) = self.control.reason() {
                return Ok(Step::Stopped(reason));
            }
            // Flush before a visit, so a batch never exceeds its bound.
            if self.batch.len() >= self.batch_size {
                return Ok(Step::Batch(self.take_batch()));
            }
            self.pop_finished();
            let Some(index) = self.stack.len().checked_sub(1) else {
                return Ok(if self.batch.len() > 0 {
                    Step::Batch(self.take_batch())
                } else {
                    Step::Done
                });
            };
            if !self.stack[index].page.is_empty() && !self.stack[index].verified {
                // Entries already buffered must not be consumed after the
                // directory was relocated, replaced or moved to another device.
                self.verify_ancestry(root, index)?;
                self.stack[index].verified = true;
            }
            if let Some(entry) = self.stack[index].page.pop_front() {
                let parent_path = self.stack[index].relative_path.clone();
                let parent_depth = self.stack[index].depth;
                self.visit(entry, &parent_path, parent_depth, index);
                self.refresh_watermarks();
                continue;
            }
            if self.stack[index].exhausted {
                self.stack.pop();
                continue;
            }
            let page = {
                let frame = &mut self.stack[index];
                frame.dir.next_batch(DIR_PAGE)?
            };
            let frame = &mut self.stack[index];
            if page.finished {
                frame.exhausted = true;
            }
            frame.page = page.entries.into();
            frame.verified = false;
            self.watermarks.max_dir_page =
                self.watermarks.max_dir_page.max(frame.page.len() as i64);
            self.refresh_watermarks();
        }
    }

    /// Pop frames whose page is drained and whose directory is exhausted.
    fn pop_finished(&mut self) {
        while self
            .stack
            .last()
            .is_some_and(|frame| frame.page.is_empty() && frame.exhausted)
        {
            self.stack.pop();
        }
    }

    /// Re-resolve the frame's path from the root descriptor and require the
    /// same `(device, inode)`. `open_dir` also revalidates the root itself.
    fn verify_ancestry(&self, root: &ScopedSource, index: usize) -> io::Result<()> {
        let frame = &self.stack[index];
        let fresh = root.open_dir(&frame.components)?;
        if fresh.identity() != frame.identity {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
        Ok(())
    }

    fn visit(&mut self, entry: DirEntry, parent_path: &str, parent_depth: i64, frame: usize) {
        if entry.unstable {
            // `readdir` reported DT_UNKNOWN and the entry vanished before the
            // fallback stat. Recoverable: report it and keep scanning.
            self.diagnostics.unreadable_entries += 1;
            return;
        }
        let Some(name) = entry.name.to_str() else {
            // SQLite TEXT cannot hold a name that is not valid UTF-8. Report
            // it instead of inventing a replacement spelling.
            self.diagnostics.unrepresentable_entries += 1;
            return;
        };
        if name.starts_with('.') {
            // Dot-entries, `._*` AppleDouble files and `.DS_Store` are
            // directory metadata, not library candidates.
            self.diagnostics.hidden_entries += 1;
            return;
        }
        match entry.kind {
            EntryKind::Symlink => {
                self.diagnostics.symlinks += 1;
            }
            EntryKind::Other => {
                self.diagnostics.special_entries += 1;
            }
            EntryKind::Directory => self.visit_directory(name, parent_path, parent_depth, frame),
            EntryKind::File => self.visit_file(name, parent_path, frame),
        }
    }

    fn visit_directory(&mut self, name: &str, parent_path: &str, parent_depth: i64, frame: usize) {
        let depth = parent_depth + 1;
        // The path we would have to store for this directory. Measured in
        // bytes of the source-relative path, which is what the catalog and the
        // UI have to reconstruct.
        let path_bytes = if parent_path.is_empty() {
            name.len()
        } else {
            parent_path.len() + 1 + name.len()
        };
        if depth > LOOP_GUARD_DEPTH || path_bytes > PATH_BUDGET_BYTES {
            self.diagnostics.path_limited_folders += 1;
            return;
        }
        let Some(parent) = self.stack.get(frame) else {
            return;
        };
        let opened = parent.dir.open_subdir(OsStr::new(name));
        let components = {
            let mut components = parent.components.clone();
            components.push(name.to_owned());
            components
        };
        let handle = match opened {
            Ok(handle) => handle,
            Err(error) => {
                match error.raw_os_error() {
                    // A directory on another device (a mount point) is not
                    // entered: the source's device bound is part of the read
                    // contract.
                    Some(libc::EXDEV) => self.diagnostics.other_device_folders += 1,
                    // The entry changed into a symlink between the read and the
                    // open; the link is never followed.
                    Some(libc::ELOOP) => self.diagnostics.symlinks += 1,
                    _ => self.diagnostics.unreadable_folders += 1,
                }
                return;
            }
        };
        let identity = handle.identity();
        // Only the current ancestry is tracked: a cycle must repeat an ancestor,
        // and the state stays bounded by the depth guard.
        if self.stack.iter().any(|open| open.identity == identity) {
            self.diagnostics.cycle_folders += 1;
            return;
        }
        let relative_path = if parent_path.is_empty() {
            name.to_owned()
        } else {
            format!("{parent_path}/{name}")
        };
        self.batch.folders.push(NewFolder {
            parent_path: parent_path.to_owned(),
            name: name.to_owned(),
            relative_path: relative_path.clone(),
            depth,
        });
        // The folder row itself depends on this child still existing under the
        // root when the batch is written.
        self.record_origin(Origin {
            components: components.clone(),
            identity,
        });
        self.folders_seen += 1;
        self.stack.push(Frame {
            dir: handle,
            components,
            relative_path,
            depth,
            identity,
            page: VecDeque::new(),
            exhausted: false,
            verified: false,
        });
        self.watermarks.max_depth = self.watermarks.max_depth.max(depth);
        self.touch();
    }

    fn visit_file(&mut self, name: &str, parent_path: &str, frame: usize) {
        // Every regular file that reaches classification is counted, whether
        // or not its extension is indexed.
        self.items_seen += 1;
        self.batch.files_seen += 1;
        let Some(extension) = extension_of(name) else {
            self.diagnostics.unsupported_files += 1;
            return;
        };
        if !is_indexed_extension(&extension) {
            self.diagnostics.unsupported_files += 1;
            return;
        }
        let Some(parent) = self.stack.get(frame) else {
            return;
        };
        let stat = parent.dir.stat(OsStr::new(name));
        let stat = match stat {
            Ok(stat) if stat.kind == EntryKind::File => stat,
            Ok(_) => {
                // The entry changed type between the read and the stat.
                self.diagnostics.unreadable_entries += 1;
                return;
            }
            Err(_) => {
                self.diagnostics.unreadable_entries += 1;
                return;
            }
        };
        if stat.link_count > 1 {
            // `read_count` refuses a file with `nlink != 1`, so indexing one
            // would create an item that can never be opened. Skip it and name
            // the class rather than hiding it in the generic skipped count.
            self.diagnostics.hard_links += 1;
            return;
        }
        let Ok(byte_size) = i64::try_from(stat.byte_size) else {
            self.diagnostics.unreadable_entries += 1;
            return;
        };
        self.batch.items.push(NewItem {
            folder_path: parent_path.to_owned(),
            name: name.to_owned(),
            extension,
            byte_size,
            modified_ns: stat.modified_ns,
        });
        if let Some(parent) = self.stack.get(frame) {
            self.record_origin(Origin {
                components: parent.components.clone(),
                identity: parent.identity,
            });
        }
        self.touch();
    }

    fn record_origin(&mut self, origin: Origin) {
        if !self.batch.origins.contains(&origin) {
            self.batch.origins.push(origin);
        }
    }

    fn touch(&mut self) {
        self.watermarks.max_batch_entries = self
            .watermarks
            .max_batch_entries
            .max(self.batch.len() as i64);
        self.refresh_watermarks();
    }

    /// Measure every retained piece of traversal state: open descriptors, the
    /// pages buffered on the ancestry, and the pending batch.
    fn refresh_watermarks(&mut self) {
        self.watermarks.max_open_dirs = self.watermarks.max_open_dirs.max(self.stack.len() as i64);
        let buffered: usize = self
            .stack
            .iter()
            .map(|frame| frame.page.len())
            .sum::<usize>()
            + self.batch.len();
        self.watermarks.max_traversal_entries =
            self.watermarks.max_traversal_entries.max(buffered as i64);
        // Identities tracked for cycle detection are exactly the current
        // ancestry. A global visited set would have to be reported here, and the
        // sibling-directory bounds test then catches it.
        self.watermarks.max_tracked_identities = self
            .watermarks
            .max_tracked_identities
            .max(self.stack.len() as i64);
    }

    fn take_batch(&mut self) -> ScanBatch {
        for frame in &mut self.stack {
            // The caller may commit before the next call, so every buffered page
            // must be re-proved before its remaining entries are consumed.
            frame.verified = false;
        }
        ScanBatch {
            folders: std::mem::take(&mut self.batch.folders),
            items: std::mem::take(&mut self.batch.items),
            origins: std::mem::take(&mut self.batch.origins),
            files_seen: std::mem::replace(&mut self.batch.files_seen, 0),
        }
    }
}

/// Re-resolve every directory a batch depends on through the root. Any missing,
/// replaced or relocated directory makes the batch unwritable.
pub(crate) fn verify_origins(root: &ScopedSource, origins: &[Origin]) -> io::Result<()> {
    for origin in origins {
        let fresh = root.open_dir(&origin.components)?;
        if fresh.identity() != origin.identity {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
    }
    Ok(())
}

/// Committed counters carried across batches. Only whole batches are counted,
/// so a discarded pending batch never inflates the run.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Committed {
    pub folders_seen: i64,
    pub items_seen: i64,
    pub items_added: i64,
}

/// Write one batch and its counters in a single transaction, then bump the
/// source revision. The transaction first proves this run is still `running`;
/// if that guard does not affect exactly one row, nothing is written and
/// `Ok(false)` is returned, so a cancelled, superseded or already-finalised run
/// can never commit a late batch.
pub(crate) fn commit_batch(
    conn: &mut Connection,
    source_id: i64,
    run_id: i64,
    batch: &ScanBatch,
    totals: Committed,
) -> Result<bool, CatalogError> {
    let now = timefmt::now();
    let transaction = conn.transaction().map_err(sql_error)?;
    let guard = transaction
        .execute(
            "UPDATE scan_runs SET folders_seen = ?1, items_seen = ?2, items_added = ?3 \
             WHERE id = ?4 AND state = 'running'",
            params![
                totals.folders_seen,
                totals.items_seen,
                totals.items_added,
                run_id
            ],
        )
        .map_err(sql_error)?;
    if guard != 1 {
        // Dropping the transaction rolls the guard (and everything else) back.
        return Ok(false);
    }
    let root_id = root_folder_id(&transaction, source_id)?;
    let mut ids: HashMap<String, i64> = HashMap::new();
    let mut folders: Vec<&NewFolder> = batch.folders.iter().collect();
    folders.sort_by_key(|folder| folder.depth);
    for folder in folders {
        let parent_id = if folder.parent_path.is_empty() {
            root_id
        } else if let Some(id) = ids.get(&folder.parent_path) {
            *id
        } else {
            folder_id_by_path(&transaction, source_id, &folder.parent_path)?
        };
        let id: i64 = transaction
            .query_row(
                "INSERT INTO folders \
                 (uuid, source_id, parent_id, name, name_fold, relative_path, depth, created_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                 ON CONFLICT(source_id, parent_id, name) DO UPDATE SET \
                   name_fold = excluded.name_fold, \
                   relative_path = excluded.relative_path, \
                   depth = excluded.depth \
                 RETURNING id",
                params![
                    new_id(),
                    source_id,
                    parent_id,
                    folder.name,
                    fold::fold(&folder.name),
                    folder.relative_path,
                    folder.depth,
                    now
                ],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        ids.insert(folder.relative_path.clone(), id);
    }

    for item in &batch.items {
        let folder_id = match ids.get(&item.folder_path) {
            Some(id) => *id,
            None => folder_id_by_path(&transaction, source_id, &item.folder_path)?,
        };
        transaction
            .execute(
                "INSERT INTO items \
                 (uuid, source_id, folder_id, name, name_fold, extension, byte_size, modified_ns, \
                  created_at, updated_at, last_scan_id) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?10) \
                 ON CONFLICT(folder_id, name) DO UPDATE SET \
                   name_fold = excluded.name_fold, \
                   extension = excluded.extension, \
                   byte_size = excluded.byte_size, \
                   modified_ns = excluded.modified_ns, \
                   updated_at = excluded.updated_at, \
                   last_scan_id = excluded.last_scan_id",
                params![
                    new_id(),
                    source_id,
                    folder_id,
                    item.name,
                    fold::fold(&item.name),
                    item.extension,
                    item.byte_size,
                    item.modified_ns,
                    now,
                    run_id
                ],
            )
            .map_err(sql_error)?;
    }

    // One committed write batch, one revision step.
    transaction
        .execute(
            "UPDATE sources SET revision = revision + 1 WHERE id = ?1",
            [source_id],
        )
        .map_err(sql_error)?;
    transaction.commit().map_err(sql_error)?;
    Ok(true)
}

/// The persisted shape of one run, used when a finaliser finds the run was
/// already moved to a terminal state.
#[derive(Debug, Clone)]
pub(crate) struct RunSnapshot {
    pub state: String,
    pub error_code: Option<String>,
    pub folders_seen: i64,
    pub items_seen: i64,
    pub items_added: i64,
}

pub(crate) fn read_run(
    conn: &Connection,
    run_id: i64,
) -> Result<Option<RunSnapshot>, CatalogError> {
    conn.query_row(
        "SELECT state, error_code, folders_seen, items_seen, items_added \
         FROM scan_runs WHERE id = ?1",
        [run_id],
        |row| {
            Ok(RunSnapshot {
                state: row.get(0)?,
                error_code: row.get(1)?,
                folders_seen: row.get(2)?,
                items_seen: row.get(3)?,
                items_added: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(sql_error)
}

/// Move a run to its terminal state exactly once, and mirror the state onto the
/// source only when this run is still the source's latest, ordered by the
/// monotonic run id rather than by wall-clock time. Returns `None` when the run
/// was already terminal (nothing rewritten).
pub(crate) fn finish_run(
    conn: &mut Connection,
    source_id: i64,
    run_id: i64,
    state: &'static str,
    error_code: Option<&str>,
    totals: Committed,
) -> Result<Option<(i64, String)>, CatalogError> {
    let finished_at = timefmt::now();
    let transaction = conn.transaction().map_err(sql_error)?;
    let changed = transaction
        .execute(
            "UPDATE scan_runs SET state = ?1, finished_at = ?2, error_code = ?3, \
             folders_seen = ?4, items_seen = ?5, items_added = ?6 \
             WHERE id = ?7 AND state = 'running'",
            params![
                state,
                finished_at,
                error_code,
                totals.folders_seen,
                totals.items_seen,
                totals.items_added,
                run_id
            ],
        )
        .map_err(sql_error)?;
    if changed != 1 {
        // Dropping the transaction leaves the existing terminal row untouched.
        return Ok(None);
    }
    // Latest run by id: insertion order is monotonic even if the clock moves.
    transaction
        .execute(
            "UPDATE sources SET scan_state = ?1 \
             WHERE id = ?2 AND (SELECT id FROM scan_runs WHERE source_id = ?2 \
                                ORDER BY id DESC LIMIT 1) = ?3",
            params![state, source_id, run_id],
        )
        .map_err(sql_error)?;
    let revision: i64 = transaction
        .query_row(
            "SELECT revision FROM sources WHERE id = ?1",
            [source_id],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    transaction.commit().map_err(sql_error)?;
    Ok(Some((revision, finished_at)))
}

fn root_folder_id(conn: &Connection, source_id: i64) -> Result<i64, CatalogError> {
    conn.query_row(
        "SELECT id FROM folders WHERE source_id = ?1 AND parent_id IS NULL",
        [source_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql_error)?
    .ok_or_else(|| CatalogError::StoreCorrupt {
        detail: "a registered source has no root folder".to_owned(),
    })
}

fn folder_id_by_path(
    conn: &Connection,
    source_id: i64,
    relative_path: &str,
) -> Result<i64, CatalogError> {
    conn.query_row(
        "SELECT id FROM folders WHERE source_id = ?1 AND relative_path = ?2",
        params![source_id, relative_path],
        |row| row.get(0),
    )
    .optional()
    .map_err(sql_error)?
    .ok_or_else(|| CatalogError::StoreCorrupt {
        detail: "a scanned item refers to a folder that does not exist".to_owned(),
    })
}

/// `completed` unless the walk knowingly left something out.
pub(crate) fn terminal_state(diagnostics: ScanDiagnostics) -> &'static str {
    if diagnostics.incomplete() {
        "partial"
    } else {
        "completed"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_classify_mixed_case_and_edge_case_names_return_the_lowercased_final_extension() {
        for name in [
            "one.jpg",
            "PHOTO.JPG",
            "scan.TiFf",
            "capture.dng",
            "a.b.png",
        ] {
            let extension = extension_of(name).unwrap();
            assert!(is_indexed_extension(&extension), "{name}");
        }
        for name in [
            "README",
            "icon.svg",
            "clip.mp4",
            "notes.txt",
            ".jpg",
            "trailing.",
        ] {
            assert!(
                extension_of(name)
                    .map(|extension| is_indexed_extension(&extension))
                    .unwrap_or(false)
                    != true,
                "{name}"
            );
        }
        assert_eq!(extension_of("PHOTO.JPG").as_deref(), Some("jpg"));
        assert_eq!(extension_of("README"), None);
        assert_eq!(
            extension_of(".jpg"),
            None,
            "a leading dot is not an extension"
        );
        assert_eq!(extension_of("trailing."), None);
    }

    #[test]
    fn scan_classify_extension_list_is_the_approved_twenty_two() {
        assert_eq!(INDEXED_EXTENSIONS.len(), 22);
        for extension in INDEXED_EXTENSIONS {
            assert!(is_indexed_extension(extension));
        }
        for excluded in ["svg", "psd", "jp2", "jxl", "mpo", "insv", "mp4", "mov"] {
            assert!(!is_indexed_extension(excluded), "{excluded}");
        }
    }

    #[test]
    fn scan_walk_repeated_directory_identity_is_skipped_and_makes_the_run_partial() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-cycle-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(root.join("child")).unwrap();
        std::fs::write(root.join("child").join("inside.jpg"), b"x").unwrap();

        let source = ScopedSource::open(&root).unwrap();
        let mut walker = Walker::new(
            &source,
            &Vec::<String>::new(),
            "",
            0,
            Arc::new(ScanControl::new()),
            10,
        )
        .unwrap();
        // Simulate an ancestor whose identity equals `child`: a real fixture
        // cannot create a directory cycle on APFS. The synthetic frame has the
        // child's own handle, so descending into `child` must be refused.
        let child = source.open_dir(&["child".to_owned()]).unwrap();
        let identity = child.identity();
        walker.stack.push(Frame {
            dir: child,
            components: vec!["child".to_owned()],
            relative_path: "child".to_owned(),
            depth: 1,
            identity,
            page: VecDeque::new(),
            exhausted: true,
            verified: true,
        });
        walker.visit(
            DirEntry {
                name: "child".into(),
                kind: EntryKind::Directory,
                unstable: false,
            },
            "",
            0,
            0,
        );
        let diagnostics = walker.diagnostics();
        assert_eq!(diagnostics.cycle_folders, 1);
        assert_eq!(diagnostics.path_limited_folders, 0);
        assert_eq!(walker.stack.len(), 2, "the cycle is not entered");
        assert_eq!(diagnostics.partial_reasons(), vec!["cycleFolders"]);
        assert_eq!(terminal_state(diagnostics), "partial");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scan_walk_buffered_entries_are_not_consumed_after_the_directory_moves() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-move-{}-{nanos}", std::process::id()));
        let sub = root.join("Sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("one.jpg"), b"x").unwrap();

        let source = ScopedSource::open(&root).unwrap();
        let mut walker = Walker::new(
            &source,
            &Vec::<String>::new(),
            "",
            0,
            Arc::new(ScanControl::new()),
            10,
        )
        .unwrap();
        // Descend into Sub so its frame buffers a page, then move the directory
        // outside the root before any of those entries are consumed.
        walker.visit(
            DirEntry {
                name: "Sub".into(),
                kind: EntryKind::Directory,
                unstable: false,
            },
            "",
            0,
            0,
        );
        assert_eq!(walker.stack.len(), 2);
        walker.stack[1].page = VecDeque::from(vec![DirEntry {
            name: "one.jpg".into(),
            kind: EntryKind::File,
            unstable: false,
        }]);
        walker.stack[1].exhausted = true;
        walker.stack[1].verified = false;

        let moved = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-moved-{}-{nanos}", std::process::id()));
        std::fs::rename(&sub, &moved).unwrap();

        let result = walker.next_batch(&source);
        assert!(
            result.is_err(),
            "entries buffered before a move must not be consumed"
        );
        std::fs::remove_dir_all(&moved).unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scan_walk_mixed_tail_is_counted_after_the_last_full_batch() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-tail-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let mut page = VecDeque::new();
        for index in 0..100 {
            let name = format!("img-{index:03}.jpg");
            std::fs::write(root.join(&name), b"x").unwrap();
            page.push_back(DirEntry {
                name: name.into(),
                kind: EntryKind::File,
                unstable: false,
            });
        }
        for index in 0..5 {
            let name = format!("note-{index}.txt");
            std::fs::write(root.join(&name), b"x").unwrap();
            page.push_back(DirEntry {
                name: name.into(),
                kind: EntryKind::File,
                unstable: false,
            });
        }

        let source = ScopedSource::open(&root).unwrap();
        let mut walker = Walker::new(
            &source,
            &Vec::<String>::new(),
            "",
            0,
            Arc::new(ScanControl::new()),
            100,
        )
        .unwrap();
        walker.stack[0].page = page;
        walker.stack[0].exhausted = true;

        match walker.next_batch(&source).unwrap() {
            Step::Batch(batch) => assert_eq!(batch.items.len(), 100, "the batch is full"),
            _ => panic!("expected the full batch first"),
        }
        assert_eq!(walker.items_seen(), 100);
        assert!(matches!(walker.next_batch(&source).unwrap(), Step::Done));
        assert_eq!(
            walker.items_seen(),
            105,
            "supported files plus the trailing skips are counted, but none are written"
        );
        assert_eq!(walker.batch.items.len(), 0);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scan_walk_unstable_entry_is_reported_and_does_not_stop_the_walk() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-unstable-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("real.jpg"), b"x").unwrap();
        std::fs::write(root.join("good.jpg"), b"y").unwrap();

        let source = ScopedSource::open(&root).unwrap();
        let mut walker = Walker::new(
            &source,
            &Vec::<String>::new(),
            "",
            0,
            Arc::new(ScanControl::new()),
            10,
        )
        .unwrap();
        // Assemble the page by hand so the test exercises the same drain path a
        // real `readdir` page takes: the vanished name is reported, the entry
        // after it is still consumed, and the walk continues.
        walker.stack[0].page = VecDeque::from(vec![
            DirEntry {
                name: "real.jpg".into(),
                kind: EntryKind::File,
                unstable: true,
            },
            DirEntry {
                name: "good.jpg".into(),
                kind: EntryKind::File,
                unstable: false,
            },
        ]);
        walker.stack[0].exhausted = true;

        match walker.next_batch(&source).unwrap() {
            Step::Batch(batch) => {
                assert_eq!(batch.items.len(), 1, "the page continues past the gap");
                assert_eq!(batch.items[0].name, "good.jpg");
            }
            _ => panic!("expected a batch"),
        }
        assert_eq!(walker.diagnostics().unreadable_entries, 1);
        assert_eq!(walker.items_seen(), 1);
        assert!(matches!(walker.next_batch(&source).unwrap(), Step::Done));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scan_control_cancel_and_supersede_are_distinct_and_sticky() {
        let control = ScanControl::new();
        assert_eq!(control.reason(), None);
        assert!(control.request_cancel());
        assert_eq!(control.reason(), Some(StopReason::Cancelled));
        assert!(!control.request_supersede());
        assert_eq!(
            control.reason(),
            Some(StopReason::Cancelled),
            "the first stop reason wins"
        );

        let superseded = ScanControl::new();
        assert!(superseded.request_supersede());
        assert!(!superseded.request_cancel());
        assert_eq!(superseded.reason(), Some(StopReason::Superseded));
    }
}

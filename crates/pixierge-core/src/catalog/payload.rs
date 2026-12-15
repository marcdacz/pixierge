//! Success payloads for the six commands. Every identifier is a UUIDv7 string;
//! no integer row id, `File`, blob URL or on-disk item path crosses this layer.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreStatus {
    pub state: &'static str,
    pub schema_version: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl StoreStatus {
    pub fn ready(schema_version: i64) -> Self {
        Self {
            state: "ready",
            schema_version: Some(schema_version),
            detail: None,
        }
    }

    pub fn corrupt(detail: impl Into<String>) -> Self {
        Self {
            state: "corrupt",
            schema_version: None,
            detail: Some(detail.into()),
        }
    }

    pub fn unavailable(detail: impl Into<String>) -> Self {
        Self {
            state: "unavailable",
            schema_version: None,
            detail: Some(detail.into()),
        }
    }

    pub fn version_unsupported() -> Self {
        Self {
            state: "versionUnsupported",
            schema_version: None,
            detail: Some(crate::catalog::error::STORE_VERSION_UNSUPPORTED_MESSAGE.to_owned()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub file_actions: bool,
    pub multiple_roots: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rebuild_allowed: Option<bool>,
}

impl Capabilities {
    pub fn catalog(rebuild_allowed: Option<bool>) -> Self {
        Self {
            file_actions: false,
            multiple_roots: true,
            rebuild_allowed,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastScanSummary {
    pub id: String,
    pub state: String,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastScanRef {
    pub id: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootSummary {
    pub source_id: String,
    pub display_name: String,
    pub root_folder_id: String,
    pub availability: String,
    pub scan_state: String,
    pub revision: i64,
    pub folder_count: i64,
    pub item_count: i64,
    pub last_scan: Option<LastScanSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogStatus {
    pub status: &'static str,
    pub store: StoreStatus,
    pub capabilities: Capabilities,
    pub roots: Vec<RootSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceView {
    pub id: String,
    pub display_name: String,
    pub root_folder_id: String,
    pub availability: String,
    pub scan_state: String,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureSource {
    pub status: &'static str,
    pub created: bool,
    pub root_identity: &'static str,
    pub source: SourceView,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSummary {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub relative_path: String,
    pub depth: i64,
    pub child_folder_count: i64,
    pub item_count: i64,
    pub descendant_item_count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListFolders {
    pub folders: Vec<FolderSummary>,
    pub next_cursor: Option<String>,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemSummary {
    pub id: String,
    pub folder_id: String,
    pub name: String,
    pub extension: String,
    pub byte_size: i64,
    pub modified_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListItems {
    pub items: Vec<ItemSummary>,
    pub next_cursor: Option<String>,
    pub total_items: i64,
    pub revision: i64,
}

/// One breadcrumb segment: the folder's durable id and display name. Segments
/// run from the source root through the result folder, inclusive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderTrailSegment {
    pub id: String,
    pub name: String,
}

/// One page of filename search results inside a selected subtree.
///
/// `folder_trails` holds exactly one complete trail for each distinct result
/// folder on this page, keyed by that folder's id; an empty page carries an
/// empty map. `total_matches` is the exact count at the page's revision and is
/// present on the first page only — cursor pages omit the field rather than
/// repeat or approximate it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchItems {
    pub items: Vec<ItemSummary>,
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_matches: Option<i64>,
    pub folder_trails: std::collections::BTreeMap<String, Vec<FolderTrailSegment>>,
    pub revision: i64,
}

/// Item-anchored bounded window for exact-ID reveal and Back-to-search.
/// `found` false carries the current revision (and count) when the item no
/// longer belongs to the requested scope/filter. Cursor requests return an
/// adjacent window and are bound to the same anchor, filters, limit and
/// revision by their opaque cursor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocateCatalogItem {
    pub found: bool,
    pub items: Vec<ItemSummary>,
    pub total_items: i64,
    pub start_index: i64,
    pub revision: i64,
    pub previous_cursor: Option<String>,
    pub next_cursor: Option<String>,
    pub folder_trails: std::collections::BTreeMap<String, Vec<FolderTrailSegment>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceState {
    pub source_id: String,
    pub availability: String,
    pub scan_state: String,
    pub checked_at: String,
    pub item_count: i64,
    pub last_scan: Option<LastScanRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildOutcome {
    pub status: &'static str,
    pub backup_file_name: String,
    pub store: StoreStatus,
    pub roots: Vec<RootSummary>,
}

/// Per-class skip and problem counters. Counts only: no name, path or byte of
/// any entry crosses this layer, so a payload cannot grow with the source.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanDiagnostics {
    /// Dot-entries, including `._*` AppleDouble files and `.DS_Store`.
    pub hidden_entries: i64,
    /// Regular files whose extension is outside the 22-value list.
    pub unsupported_files: i64,
    /// Symlinks: never followed, never indexed.
    pub symlinks: i64,
    /// FIFOs, sockets and device nodes inside the source.
    pub special_entries: i64,
    /// Names that are not valid UTF-8 and therefore cannot be stored.
    pub unrepresentable_entries: i64,
    /// Regular files whose metadata could not be read.
    pub unreadable_entries: i64,
    /// Directories that could not be opened.
    pub unreadable_folders: i64,
    /// Directories on another device (mount points) that were not entered.
    pub other_device_folders: i64,
    /// Directories already visited in this run (an ancestor loop).
    pub cycle_folders: i64,
    /// Directories left out because their relative path would exceed
    /// [`super::scan::PATH_BUDGET_BYTES`] or the loop guard was reached.
    pub path_limited_folders: i64,
    /// Regular files with more than one hard link. `read_count` refuses them,
    /// so indexing one would show an item that can never be opened.
    pub hard_links: i64,
}

impl ScanDiagnostics {
    /// Problems that mean the run did not cover everything it could see. A
    /// policy skip (hidden, unsupported, symlink, hard link, other device) is
    /// not an error; a cycle, unreadable item or directory, unrepresentable
    /// name or path cut-off means content was knowingly left out.
    pub fn incomplete(&self) -> bool {
        !self.partial_reasons().is_empty()
    }

    /// One entry per distinct reason a run is `partial`, so the UI can name
    /// each cause instead of showing a single opaque "skipped" number.
    pub fn partial_reasons(&self) -> Vec<&'static str> {
        let mut reasons = Vec::new();
        if self.unreadable_folders > 0 {
            reasons.push("unreadableFolders");
        }
        if self.unreadable_entries > 0 {
            reasons.push("unreadableEntries");
        }
        if self.path_limited_folders > 0 {
            reasons.push("pathLimitedFolders");
        }
        if self.cycle_folders > 0 {
            reasons.push("cycleFolders");
        }
        if self.unrepresentable_entries > 0 {
            reasons.push("unrepresentableEntries");
        }
        reasons
    }
}

/// High-water marks observed by the walker. These are the measured bounds, not
/// an estimate: tests assert them against the configured batch size.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanWatermarks {
    /// Largest number of folders + items buffered for one batch.
    pub max_batch_entries: i64,
    /// Largest number of directory descriptors open at once: one per level of
    /// the current ancestry.
    pub max_open_dirs: i64,
    /// Largest total of buffered directory entries across the ancestry plus the
    /// pending batch. This is the bounded traversal state.
    pub max_traversal_entries: i64,
    /// Largest number of directory identities retained for cycle detection. It
    /// is the current ancestry, so a global visited set would show up here.
    pub max_tracked_identities: i64,
    /// Deepest directory entered, relative to the source root.
    pub max_depth: i64,
    /// Largest number of entries returned by one directory read.
    pub max_dir_page: i64,
}

/// One progress frame. `phase` is `discovery` while a batch is being filled
/// and `commit` while a filled batch is being written, so the two stages are
/// never conflated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanEvent {
    pub event: &'static str,
    pub job_id: String,
    pub source_id: String,
    pub run_id: String,
    pub batch_size: u32,
    pub phase: &'static str,
    pub batch: u32,
    pub folders_seen: i64,
    pub items_seen: i64,
    pub items_added: i64,
    pub batch_folders: i64,
    pub batch_items: i64,
    pub diagnostics: ScanDiagnostics,
    pub watermarks: ScanWatermarks,
}

/// The terminal result of one job. `state` is one of the four terminal states
/// the schema allows for a finished run; `reason` distinguishes a user cancel
/// from a supersession.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanOutcome {
    pub state: &'static str,
    pub job_id: String,
    pub source_id: String,
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub folders_seen: i64,
    pub items_seen: i64,
    pub items_added: i64,
    pub skipped: i64,
    pub batches_committed: u32,
    /// Empty unless `state` is `partial`; each value names one cause above.
    pub partial_reasons: Vec<&'static str>,
    pub revision: i64,
    pub started_at: String,
    pub finished_at: String,
    pub diagnostics: ScanDiagnostics,
    pub watermarks: ScanWatermarks,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelScan {
    pub status: &'static str,
    pub job_id: String,
}

/// The success payload of `read_preview`: encoded bytes and nothing else. No
/// path, name, MIME type or dimension may be added here; the renderer already
/// has the item's metadata from `list_items`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewBytes(pub Vec<u8>);

impl PreviewBytes {
    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.0
    }
}

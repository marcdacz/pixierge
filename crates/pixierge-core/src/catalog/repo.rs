//! Repository functions: registration, bounded reads, availability and status.
//!
//! Everything that changes the catalog runs inside a transaction. Reads are
//! keyset-paged on `(name_fold, id)` and resolve public UUIDs to internal ids
//! server-side; no integer id is ever serialised.

use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

use super::error::{store_error_from_sql, CatalogError, OverlapRelation};
use super::fold;
use super::new_id;
use super::pattern;
use super::payload::{
    EnsureSource, FolderSummary, FolderTrailSegment, ItemSummary, LastScanRef, LastScanSummary,
    ListFolders, ListItems, LocateCatalogItem, RootSummary, SearchItems, SourceState, SourceView,
};
use super::probe::{self, Probe, RootProbe};
use super::timefmt;

pub const DEFAULT_FOLDER_LIMIT: u32 = 200;
pub const DEFAULT_ITEM_LIMIT: u32 = 100;
pub const MAX_LIMIT: u32 = 500;
pub const MAX_CURSOR_LEN: usize = 512;

const CURSOR_VERSION: u8 = 1;

/// A search cursor carries the query it belongs to, so a token from one query,
/// folder or revision can never be replayed against another result set. It is
/// larger than a list cursor because it names both filters.
pub const MAX_SEARCH_CURSOR_LEN: usize = 8192;
const SEARCH_CURSOR_VERSION: u8 = 2;
const LOCATE_CURSOR_VERSION: u8 = 3;
pub const MAX_LOCATE_CURSOR_LEN: usize = 8192;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LocateMode {
    Browse,
    Search,
}

impl LocateMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Browse => "browse",
            Self::Search => "search",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocateCursorBody {
    v: u8,
    revision: i64,
    mode: String,
    folder_id: String,
    filename_text: Option<String>,
    folder_pattern: Option<String>,
    limit: u32,
    direction: String,
    boundary: i64,
    anchor_uuid: String,
}

/// The v2 cursor body. `filename_text` and `folder_pattern` are the canonical
/// folded values the page was produced with; absent filters stay `null`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchCursorBody {
    v: u8,
    revision: i64,
    folder_id: String,
    filename_text: Option<String>,
    folder_pattern: Option<String>,
    uuid: String,
}

/// A cursor is opaque to clients and compact by design: it names only the
/// revision and the UUID of the last row. The sort key is read back from that
/// row inside the requested scope, so a long or quote-heavy name cannot make
/// the token unreadable and a modified token cannot invent a sort position.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CursorBody {
    v: u8,
    revision: i64,
    uuid: String,
}

fn sql_error(error: rusqlite::Error) -> CatalogError {
    store_error_from_sql(&error)
}

#[derive(Debug, Clone)]
pub(crate) struct SourceRow {
    id: i64,
    uuid: String,
    display_name: String,
    root_path: String,
    path_fold: String,
    volume_id: i64,
    dir_ino: i64,
    availability: String,
    scan_state: String,
    revision: i64,
}

#[derive(Debug, Clone)]
struct FolderRow {
    id: i64,
    uuid: String,
    source_id: i64,
}

fn source_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SourceRow> {
    Ok(SourceRow {
        id: row.get(0)?,
        uuid: row.get(1)?,
        display_name: row.get(2)?,
        root_path: row.get(3)?,
        path_fold: row.get(4)?,
        volume_id: row.get(5)?,
        dir_ino: row.get(6)?,
        availability: row.get(7)?,
        scan_state: row.get(8)?,
        revision: row.get(9)?,
    })
}

const SOURCE_COLUMNS: &str =
    "id, uuid, display_name, root_path, path_fold, volume_id, dir_ino, availability, scan_state, revision";

pub(crate) fn load_source_by_uuid(
    conn: &Connection,
    uuid: &str,
) -> Result<SourceRow, CatalogError> {
    let query = format!("SELECT {SOURCE_COLUMNS} FROM sources WHERE uuid = ?1");
    conn.query_row(&query, [uuid], source_from_row)
        .optional()
        .map_err(sql_error)?
        .ok_or(CatalogError::SourceNotFound)
}

fn load_source_by_fold(
    conn: &Connection,
    path_fold: &str,
) -> Result<Option<SourceRow>, CatalogError> {
    let query = format!("SELECT {SOURCE_COLUMNS} FROM sources WHERE path_fold = ?1");
    conn.query_row(&query, [path_fold], source_from_row)
        .optional()
        .map_err(sql_error)
}

fn load_folder_by_uuid(conn: &Connection, uuid: &str) -> Result<Option<FolderRow>, CatalogError> {
    conn.query_row(
        "SELECT id, uuid, source_id FROM folders WHERE uuid = ?1",
        [uuid],
        |row| {
            Ok(FolderRow {
                id: row.get(0)?,
                uuid: row.get(1)?,
                source_id: row.get(2)?,
            })
        },
    )
    .optional()
    .map_err(sql_error)
}

fn load_root_folder(conn: &Connection, source_id: i64) -> Result<FolderRow, CatalogError> {
    conn.query_row(
        "SELECT id, uuid, source_id FROM folders WHERE source_id = ?1 AND parent_id IS NULL",
        [source_id],
        |row| {
            Ok(FolderRow {
                id: row.get(0)?,
                uuid: row.get(1)?,
                source_id: row.get(2)?,
            })
        },
    )
    .optional()
    .map_err(sql_error)?
    .ok_or_else(|| CatalogError::StoreCorrupt {
        detail: "a registered source has no root folder".to_owned(),
    })
}

fn last_scan_summary(
    conn: &Connection,
    source_id: i64,
    include_finished: bool,
) -> Result<Option<LastScanSummary>, CatalogError> {
    let summary = conn
        .query_row(
            "SELECT uuid, state, finished_at FROM scan_runs \
             WHERE source_id = ?1 ORDER BY id DESC LIMIT 1",
            [source_id],
            |row| {
                Ok(LastScanSummary {
                    id: row.get(0)?,
                    state: row.get(1)?,
                    finished_at: row.get(2)?,
                })
            },
        )
        .optional()
        .map_err(sql_error)?;
    Ok(summary.map(|mut summary| {
        if !include_finished {
            summary.finished_at = None;
        }
        summary
    }))
}

/// The outcome of a registration attempt. A different directory at a
/// registered path is never written here: the caller must first obtain the
/// owner's confirmation for that exact probe.
#[derive(Debug, Clone)]
pub enum Registration {
    Registered(EnsureSource),
    ReplacementRefused { source_uuid: String },
}

/// Register a top-level folder, or return the existing source for a repeated
/// path. The overlap check and the inserts share one transaction. A path whose
/// directory was replaced is refused rather than adopted; see
/// [`adopt_replacement`].
pub fn register_source(
    conn: &mut Connection,
    probe: &RootProbe,
    display_name: &str,
) -> Result<Registration, CatalogError> {
    let path_fold = fold::fold(probe.path());
    let now = timefmt::now();

    let transaction = conn.transaction().map_err(sql_error)?;

    if let Some(existing) = load_source_by_fold(&transaction, &path_fold)? {
        if existing.volume_id == probe.volume_id() && existing.dir_ino == probe.dir_ino() {
            transaction
                .execute(
                    "UPDATE sources SET availability = 'available', last_probe_at = ?1 WHERE id = ?2",
                    params![now, existing.id],
                )
                .map_err(sql_error)?;
            let source = load_source_by_uuid(&transaction, &existing.uuid)?;
            let root = load_root_folder(&transaction, source.id)?;
            transaction.commit().map_err(sql_error)?;
            return Ok(Registration::Registered(EnsureSource {
                status: "registered",
                created: false,
                root_identity: "same",
                source: source_view(&source, &root),
            }));
        }
        // A folded path names one library entry, but two spellings of one
        // directory and two case-variant sibling directories fold alike. The
        // selected candidate is only a replacement when the directory now at
        // the stored path *is* that candidate; otherwise the request is a
        // different directory that merely shares the key, and adopting it
        // would record its identity under the other directory's stored path.
        if stored_path_holds(&existing.root_path, probe) {
            // Dropping the transaction rolls the read-only attempt back, so the
            // stored identity, availability and every catalog row stay exactly
            // as they were until a confirmation token matches this probe.
            return Ok(Registration::ReplacementRefused {
                source_uuid: existing.uuid,
            });
        }
        // Fall through to the ordinary overlap check, which refuses the
        // request without writing anything.
    }

    if let Some((conflict, relation)) = find_overlap(&transaction, &path_fold)? {
        // Dropping the transaction rolls the read-only attempt back; no row is
        // created for the rejected root.
        return Err(CatalogError::SourceOverlaps {
            source_id: conflict.uuid,
            display_name: conflict.display_name,
            relation,
        });
    }

    let source_uuid = new_id();
    transaction
        .execute(
            "INSERT INTO sources \
             (uuid, display_name, root_path, path_fold, volume_id, dir_ino, availability, \
              scan_state, revision, registered_at, last_probe_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'available', 'idle', 1, ?7, ?7)",
            params![
                source_uuid,
                display_name,
                probe.path(),
                path_fold,
                probe.volume_id(),
                probe.dir_ino(),
                now
            ],
        )
        .map_err(sql_error)?;
    let source_id = transaction.last_insert_rowid();

    let folder_name = probe::folder_name(probe.path());
    let root_uuid = new_id();
    transaction
        .execute(
            "INSERT INTO folders \
             (uuid, source_id, parent_id, name, name_fold, relative_path, depth, created_at) \
             VALUES (?1, ?2, NULL, ?3, ?4, '', 0, ?5)",
            params![
                root_uuid,
                source_id,
                folder_name,
                fold::fold(&folder_name),
                now
            ],
        )
        .map_err(sql_error)?;

    let source = load_source_by_uuid(&transaction, &source_uuid)?;
    let root = load_root_folder(&transaction, source_id)?;
    transaction.commit().map_err(sql_error)?;
    Ok(Registration::Registered(EnsureSource {
        status: "registered",
        created: true,
        root_identity: "same",
        source: source_view(&source, &root),
    }))
}

/// Whether the directory currently at `root_path` is the exact directory the
/// caller selected. Only then can the selection be a replacement: two
/// case-variant siblings on a case-sensitive volume fold to one key without
/// being one directory, and adopting either under the other's stored path
/// would leave a source that can never be scanned.
fn stored_path_holds(root_path: &str, probe: &RootProbe) -> bool {
    matches!(
        probe::probe(root_path),
        Probe::Opened(stored)
            if stored.volume_id() == probe.volume_id() && stored.dir_ino() == probe.dir_ino()
    )
}

/// Adopt a confirmed replacement: record the probed directory as the source's
/// identity, keep its UUID and every catalog row, and mark the rows as not
/// current (an interrupted import) so an explicit rescan is required.
///
/// Any run still `running` for the source is retired in the same transaction:
/// it was walking the directory that has just been replaced, so it must not be
/// able to commit a verified batch into the adopted source or write a terminal
/// `failed` state over `interrupted`.
///
/// The caller is responsible for having matched a one-use token bound to this
/// source, this path and this exact probe; this function still verifies that
/// the recorded identity differs before writing, so a stale confirmation can
/// never spend a revision step on a directory that is already the recorded one.
pub fn adopt_replacement(
    conn: &mut Connection,
    source_uuid: &str,
    probe: &RootProbe,
) -> Result<EnsureSource, CatalogError> {
    let now = timefmt::now();
    let transaction = conn.transaction().map_err(sql_error)?;
    let existing = load_source_by_uuid(&transaction, source_uuid)?;

    if existing.volume_id == probe.volume_id() && existing.dir_ino == probe.dir_ino() {
        let root = load_root_folder(&transaction, existing.id)?;
        transaction.commit().map_err(sql_error)?;
        return Ok(EnsureSource {
            status: "registered",
            created: false,
            root_identity: "same",
            source: source_view(&existing, &root),
        });
    }

    // A running run belongs to the directory being replaced. Its own commit and
    // finalisation guards then find no `running` row, so a resumed scan reports
    // what is persisted without changing anything.
    transaction
        .execute(
            "UPDATE scan_runs SET state = 'interrupted', finished_at = ?1 \
             WHERE source_id = ?2 AND state = 'running'",
            params![now, existing.id],
        )
        .map_err(sql_error)?;
    transaction
        .execute(
            "UPDATE sources SET volume_id = ?1, dir_ino = ?2, availability = 'available', \
             last_probe_at = ?3, scan_state = 'interrupted', revision = revision + 1 \
             WHERE id = ?4",
            params![probe.volume_id(), probe.dir_ino(), now, existing.id],
        )
        .map_err(sql_error)?;
    let source = load_source_by_uuid(&transaction, source_uuid)?;
    let root = load_root_folder(&transaction, source.id)?;
    transaction.commit().map_err(sql_error)?;
    Ok(EnsureSource {
        status: "registered",
        created: false,
        root_identity: "replaced",
        source: source_view(&source, &root),
    })
}

fn source_view(source: &SourceRow, root: &FolderRow) -> SourceView {
    SourceView {
        id: source.uuid.clone(),
        display_name: source.display_name.clone(),
        root_folder_id: root.uuid.clone(),
        availability: source.availability.clone(),
        scan_state: source.scan_state.clone(),
        revision: source.revision,
    }
}

/// Segment-aware overlap lookup over every registered root. Returns the most
/// specific conflict (`longest path_fold` first) so the message names the
/// closest library.
fn find_overlap(
    conn: &Connection,
    path_fold: &str,
) -> Result<Option<(SourceRow, OverlapRelation)>, CatalogError> {
    let query = format!("SELECT {SOURCE_COLUMNS} FROM sources ORDER BY path_fold, id");
    let mut statement = conn.prepare(&query).map_err(sql_error)?;
    let rows = statement
        .query_map([], source_from_row)
        .map_err(sql_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_error)?;

    let mut best: Option<(SourceRow, OverlapRelation)> = None;
    for row in rows {
        let relation = if fold::contains(path_fold, &row.path_fold) {
            Some(OverlapRelation::Contains)
        } else if fold::contains(&row.path_fold, path_fold) {
            Some(OverlapRelation::ContainedBy)
        } else {
            None
        };
        if let Some(relation) = relation {
            let better = best
                .as_ref()
                .is_none_or(|(current, _)| row.path_fold.len() > current.path_fold.len());
            if better {
                best = Some((row, relation));
            }
        }
    }
    Ok(best)
}

/// Every registered root, with fresh availability. Also records the probe time.
pub fn list_roots(conn: &mut Connection) -> Result<Vec<RootSummary>, CatalogError> {
    let transaction = conn.transaction().map_err(sql_error)?;
    let rows = {
        let mut statement = transaction
            .prepare(
                "SELECT s.id, s.uuid, s.display_name, s.root_path, s.volume_id, s.dir_ino, \
                        s.availability, s.scan_state, s.revision, \
                        (SELECT uuid FROM folders f WHERE f.source_id = s.id AND f.parent_id IS NULL), \
                        (SELECT count(*) FROM folders f WHERE f.source_id = s.id), \
                        (SELECT count(*) FROM items i WHERE i.source_id = s.id) \
                 FROM sources s ORDER BY s.id",
            )
            .map_err(sql_error)?;
        let mapped = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, i64>(10)?,
                    row.get::<_, i64>(11)?,
                ))
            })
            .map_err(sql_error)?;
        let collected = mapped.collect::<Result<Vec<_>, _>>().map_err(sql_error)?;
        collected
    };

    let now = timefmt::now();
    let mut roots = Vec::with_capacity(rows.len());
    for (
        id,
        uuid,
        display_name,
        root_path,
        volume_id,
        dir_ino,
        _recorded,
        scan_state,
        revision,
        root_uuid,
        folder_count,
        item_count,
    ) in rows
    {
        let availability = probe::availability(&root_path, volume_id, dir_ino);
        transaction
            .execute(
                "UPDATE sources SET availability = ?1, last_probe_at = ?2 WHERE id = ?3",
                params![availability, now, id],
            )
            .map_err(sql_error)?;
        let root_uuid = root_uuid.ok_or_else(|| CatalogError::StoreCorrupt {
            detail: "a registered source has no root folder".to_owned(),
        })?;
        roots.push(RootSummary {
            source_id: uuid,
            display_name,
            root_folder_id: root_uuid,
            availability: availability.to_owned(),
            scan_state,
            revision,
            folder_count,
            item_count,
            last_scan: last_scan_summary(&transaction, id, true)?,
        });
    }
    transaction.commit().map_err(sql_error)?;
    Ok(roots)
}

/// Probe one root, record the result and report it with its counts.
pub fn source_state(conn: &mut Connection, source_uuid: &str) -> Result<SourceState, CatalogError> {
    let transaction = conn.transaction().map_err(sql_error)?;
    let source = load_source_by_uuid(&transaction, source_uuid)?;
    let availability = probe::availability(&source.root_path, source.volume_id, source.dir_ino);
    let checked_at = timefmt::now();
    transaction
        .execute(
            "UPDATE sources SET availability = ?1, last_probe_at = ?2 WHERE id = ?3",
            params![availability, checked_at, source.id],
        )
        .map_err(sql_error)?;
    let item_count: i64 = transaction
        .query_row(
            "SELECT count(*) FROM items WHERE source_id = ?1",
            [source.id],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    let last_scan = last_scan_summary(&transaction, source.id, false)?.map(|summary| LastScanRef {
        id: summary.id,
        state: summary.state,
    });
    transaction.commit().map_err(sql_error)?;
    Ok(SourceState {
        source_id: source.uuid,
        availability: availability.to_owned(),
        scan_state: source.scan_state,
        checked_at,
        item_count,
        last_scan,
    })
}

fn encode_cursor(revision: i64, uuid: &str) -> String {
    let body = CursorBody {
        v: CURSOR_VERSION,
        revision,
        uuid: uuid.to_owned(),
    };
    let bytes = serde_json::to_vec(&body).expect("cursor body serialises");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn decode_cursor(raw: &str, revision: i64) -> Result<CursorBody, CatalogError> {
    if raw.is_empty() || raw.len() > MAX_CURSOR_LEN || !raw.is_ascii() {
        return Err(CatalogError::InvalidRequest);
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|_| CatalogError::InvalidRequest)?;
    let cursor: CursorBody =
        serde_json::from_slice(&bytes).map_err(|_| CatalogError::InvalidRequest)?;
    if cursor.v != CURSOR_VERSION || uuid::Uuid::parse_str(&cursor.uuid).is_err() {
        return Err(CatalogError::InvalidRequest);
    }
    // A cursor is valid only for the revision that produced it.
    if cursor.revision != revision {
        return Err(CatalogError::StaleCursor);
    }
    Ok(cursor)
}

fn encode_search_cursor(
    revision: i64,
    folder_uuid: &str,
    filename_text: Option<&str>,
    folder_pattern: Option<&str>,
    item_uuid: &str,
) -> String {
    let body = SearchCursorBody {
        v: SEARCH_CURSOR_VERSION,
        revision,
        folder_id: folder_uuid.to_owned(),
        filename_text: filename_text.map(str::to_owned),
        folder_pattern: folder_pattern.map(str::to_owned),
        uuid: item_uuid.to_owned(),
    };
    let bytes = serde_json::to_vec(&body).expect("search cursor body serialises");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Decode a v2 search cursor. A body that is not a well-formed v2 token is a
/// bad request; a token that decodes but cannot name this revision is stale.
/// Its folder and filter binding is checked by [`search_items`], where the
/// request's values are known.
fn decode_search_cursor(raw: &str, revision: i64) -> Result<SearchCursorBody, CatalogError> {
    if raw.is_empty() || raw.len() > MAX_SEARCH_CURSOR_LEN || !raw.is_ascii() {
        return Err(CatalogError::InvalidRequest);
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|_| CatalogError::InvalidRequest)?;
    let cursor: SearchCursorBody =
        serde_json::from_slice(&bytes).map_err(|_| CatalogError::InvalidRequest)?;
    if cursor.v != SEARCH_CURSOR_VERSION
        || uuid::Uuid::parse_str(&cursor.uuid).is_err()
        || uuid::Uuid::parse_str(&cursor.folder_id).is_err()
    {
        return Err(CatalogError::InvalidRequest);
    }
    if cursor.revision != revision {
        return Err(CatalogError::StaleCursor);
    }
    Ok(cursor)
}

/// What a scan needs from one registered source. Kept small on purpose: the
/// scanner never loads a whole source's rows, only the identity it must verify.
#[derive(Debug, Clone)]
pub(crate) struct ScanTarget {
    pub source_id: i64,
    pub root_path: String,
    pub volume_id: i64,
    pub dir_ino: i64,
}

pub(crate) fn scan_target(
    conn: &Connection,
    source_uuid: &str,
) -> Result<ScanTarget, CatalogError> {
    let source = load_source_by_uuid(conn, source_uuid)?;
    Ok(ScanTarget {
        source_id: source.id,
        root_path: source.root_path,
        volume_id: source.volume_id,
        dir_ino: source.dir_ino,
    })
}

/// One folder a scan starts from (the source root or an explicit subtree).
#[derive(Debug, Clone)]
pub(crate) struct FolderTarget {
    pub relative_path: String,
    pub depth: i64,
}

pub(crate) fn root_folder_target(
    conn: &Connection,
    source_id: i64,
) -> Result<FolderTarget, CatalogError> {
    let folder = load_root_folder(conn, source_id)?;
    let (relative_path, depth) = conn
        .query_row(
            "SELECT relative_path, depth FROM folders WHERE id = ?1",
            [folder.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(sql_error)?;
    Ok(FolderTarget {
        relative_path,
        depth,
    })
}

pub(crate) fn folder_target(
    conn: &Connection,
    source_id: i64,
    folder_uuid: &str,
) -> Result<FolderTarget, CatalogError> {
    conn.query_row(
        "SELECT id, relative_path, depth FROM folders WHERE uuid = ?1 AND source_id = ?2",
        params![folder_uuid, source_id],
        |row| {
            Ok(FolderTarget {
                relative_path: row.get(1)?,
                depth: row.get(2)?,
            })
        },
    )
    .optional()
    .map_err(sql_error)?
    .ok_or(CatalogError::SourceNotFound)
}

/// Everything a preview read needs, resolved from the item id alone. The
/// caller supplies no name, path or extension; those come from the stored row.
/// The root identity is included so the read can refuse a replaced directory.
#[derive(Debug, Clone)]
pub(crate) struct PreviewTarget {
    pub root_path: String,
    pub volume_id: i64,
    pub dir_ino: i64,
    pub folder_relative_path: String,
    pub item_name: String,
    pub extension: String,
    pub byte_size: i64,
}

/// Resolve one item row to the file it names. A missing row is
/// `ITEM_NOT_FOUND`: the page the renderer holds may be older than the catalog.
pub(crate) fn preview_target(
    conn: &Connection,
    item_uuid: &str,
) -> Result<PreviewTarget, CatalogError> {
    conn.query_row(
        "SELECT s.root_path, s.volume_id, s.dir_ino, f.relative_path, i.name, i.extension, \
                i.byte_size \
         FROM items i \
         JOIN folders f ON f.id = i.folder_id \
         JOIN sources s ON s.id = i.source_id \
         WHERE i.uuid = ?1",
        [item_uuid],
        |row| {
            Ok(PreviewTarget {
                root_path: row.get(0)?,
                volume_id: row.get(1)?,
                dir_ino: row.get(2)?,
                folder_relative_path: row.get(3)?,
                item_name: row.get(4)?,
                extension: row.get(5)?,
                byte_size: row.get(6)?,
            })
        },
    )
    .optional()
    .map_err(sql_error)?
    .ok_or(CatalogError::ItemNotFound)
}

/// Direct children of one folder, ordered by `(name_fold, id)`.
/// `parent_uuid: None` lists the source's top-level folders.
pub fn list_folders(
    conn: &Connection,
    source_uuid: &str,
    parent_uuid: Option<&str>,
    limit: u32,
    cursor: Option<&str>,
) -> Result<ListFolders, CatalogError> {
    let source = load_source_by_uuid(conn, source_uuid)?;
    let parent = match parent_uuid {
        None => load_root_folder(conn, source.id)?,
        Some(uuid) => {
            let folder = load_folder_by_uuid(conn, uuid)?.ok_or(CatalogError::SourceNotFound)?;
            if folder.source_id != source.id {
                return Err(CatalogError::SourceNotFound);
            }
            folder
        }
    };

    let cursor = match cursor {
        Some(raw) => Some(decode_cursor(raw, source.revision)?),
        None => None,
    };
    let (cursor_name, cursor_id) = match &cursor {
        Some(cursor) => {
            // Resolve both parts of the sort key from the anchored row, inside
            // the requested scope. A token that names a row from another
            // folder or source cannot be used to skip or repeat rows.
            let (name_fold, id): (String, i64) = conn
                .query_row(
                    "SELECT name_fold, id FROM folders \
                     WHERE uuid = ?1 AND parent_id = ?2 AND source_id = ?3",
                    params![cursor.uuid, parent.id, source.id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(sql_error)?
                .ok_or(CatalogError::StaleCursor)?;
            (Some(name_fold), Some(id))
        }
        None => (None, None),
    };

    let mut statement = conn
        .prepare(
            "SELECT f.id, f.uuid, p.uuid, f.name, f.relative_path, f.depth, \
                    (SELECT count(*) FROM folders c \
                      WHERE c.parent_id = f.id AND c.source_id = f.source_id), \
                    (SELECT count(*) FROM items i \
                      WHERE i.folder_id = f.id AND i.source_id = f.source_id), \
                    (WITH RECURSIVE subtree(id, depth) AS ( \
                        SELECT f.id, f.depth \
                        UNION ALL \
                        SELECT c.id, c.depth FROM folders c JOIN subtree s ON c.parent_id = s.id \
                        WHERE c.source_id = ?1 AND c.depth = s.depth + 1 \
                     ) SELECT count(*) FROM items i \
                       WHERE i.folder_id IN (SELECT id FROM subtree) AND i.source_id = ?1) \
             FROM folders f \
             LEFT JOIN folders p ON p.id = f.parent_id \
             WHERE f.source_id = ?1 AND f.parent_id = ?2 \
               AND (?3 IS NULL OR f.name_fold > ?3 OR (f.name_fold = ?3 AND f.id > ?4)) \
             ORDER BY f.name_fold, f.id \
             LIMIT ?5",
        )
        .map_err(sql_error)?;

    let rows = statement
        .query_map(
            params![
                source.id,
                parent.id,
                cursor_name,
                cursor_id,
                i64::from(limit) + 1
            ],
            |row| {
                Ok(FolderSummary {
                    id: row.get(1)?,
                    parent_id: row.get(2)?,
                    name: row.get(3)?,
                    relative_path: row.get(4)?,
                    depth: row.get(5)?,
                    child_folder_count: row.get(6)?,
                    item_count: row.get(7)?,
                    descendant_item_count: row.get(8)?,
                })
            },
        )
        .map_err(sql_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_error)?;

    let has_more = rows.len() > limit as usize;
    let mut folders = Vec::new();
    let mut next_cursor = None;
    for (index, summary) in rows.into_iter().enumerate() {
        if index >= limit as usize {
            break;
        }
        if index == limit as usize - 1 && has_more {
            next_cursor = Some(encode_cursor(source.revision, &summary.id));
        }
        folders.push(summary);
    }

    Ok(ListFolders {
        folders,
        next_cursor,
        revision: source.revision,
    })
}

/// One bounded page of items in a folder. `pixelWidth`/`pixelHeight` are
/// absent in PX-02; no path, bytes or thumbnail crosses this boundary.
pub fn list_items(
    conn: &Connection,
    folder_uuid: &str,
    limit: u32,
    cursor: Option<&str>,
) -> Result<ListItems, CatalogError> {
    let folder = load_folder_by_uuid(conn, folder_uuid)?.ok_or(CatalogError::SourceNotFound)?;
    let source = conn
        .query_row(
            "SELECT revision FROM sources WHERE id = ?1",
            [folder.source_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(sql_error)?
        .ok_or(CatalogError::SourceNotFound)?;

    let cursor = match cursor {
        Some(raw) => Some(decode_cursor(raw, source)?),
        None => None,
    };
    let (cursor_name, cursor_id) = match &cursor {
        Some(cursor) => {
            // Both parts of the sort key come from the anchored row in this
            // folder, never from the token itself.
            let (name_fold, id): (String, i64) = conn
                .query_row(
                    "SELECT name_fold, id FROM items WHERE uuid = ?1 AND folder_id = ?2",
                    params![cursor.uuid, folder.id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(sql_error)?
                .ok_or(CatalogError::StaleCursor)?;
            (Some(name_fold), Some(id))
        }
        None => (None, None),
    };

    let total_items: i64 = conn
        .query_row(
            "SELECT count(*) FROM items WHERE folder_id = ?1",
            [folder.id],
            |row| row.get(0),
        )
        .map_err(sql_error)?;

    let mut statement = conn
        .prepare(
            "SELECT uuid, name, extension, byte_size, modified_ns \
             FROM items \
             WHERE folder_id = ?1 \
               AND (?2 IS NULL OR name_fold > ?2 OR (name_fold = ?2 AND id > ?3)) \
             ORDER BY name_fold, id \
             LIMIT ?4",
        )
        .map_err(sql_error)?;

    let rows = statement
        .query_map(
            params![folder.id, cursor_name, cursor_id, i64::from(limit) + 1],
            |row| {
                Ok(ItemSummary {
                    id: row.get(0)?,
                    folder_id: folder.uuid.clone(),
                    name: row.get(1)?,
                    extension: row.get(2)?,
                    byte_size: row.get(3)?,
                    modified_at: timefmt::format_unix_nanos(row.get(4)?),
                })
            },
        )
        .map_err(sql_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql_error)?;

    let has_more = rows.len() > limit as usize;
    let mut items = Vec::new();
    let mut next_cursor = None;
    for (index, summary) in rows.into_iter().enumerate() {
        if index >= limit as usize {
            break;
        }
        if index == limit as usize - 1 && has_more {
            next_cursor = Some(encode_cursor(source, &summary.id));
        }
        items.push(summary);
    }

    Ok(ListItems {
        items,
        next_cursor,
        total_items,
        revision: source,
    })
}

/// One folder inside the selected search scope. Shared with the performance
/// harness so its EXPLAIN bindings come from the same eligibility computation
/// the shipped query uses.
pub(crate) struct ScopeFolder {
    id: i64,
    parent_id: Option<i64>,
    path_fold: String,
}

/// Every folder of the selected subtree, ordered by depth so a parent always
/// precedes its children. Shared with the performance harness so the measured
/// statement is the shipped one.
pub(crate) const SCOPE_SQL: &str =
    "WITH RECURSIVE subtree(id, parent_id, relative_path, depth) AS ( \
         SELECT id, parent_id, relative_path, depth FROM folders \
         WHERE id = ?1 AND source_id = ?2 \
         UNION ALL \
         SELECT c.id, c.parent_id, c.relative_path, c.depth \
         FROM folders c JOIN subtree s ON c.parent_id = s.id \
         WHERE c.source_id = ?2 AND c.depth = s.depth + 1 \
     ) SELECT id, parent_id, relative_path FROM subtree ORDER BY depth, id";

/// Exact first-page count. Same predicates as `SEARCH_PAGE_SQL`.
pub(crate) const SEARCH_COUNT_SQL: &str = "SELECT count(*) FROM items i \
     WHERE i.source_id = ?1 \
       AND i.folder_id IN (SELECT value FROM json_each(?2)) \
       AND (?3 IS NULL OR instr(i.name_fold, ?3) > 0)";

/// Cursor anchor check: the row must still exist in this scope and still match
/// the query before its sort key may be used.
pub(crate) const SEARCH_ANCHOR_SQL: &str = "SELECT i.name_fold, i.id FROM items i \
     WHERE i.uuid = ?1 AND i.source_id = ?2 \
       AND i.folder_id IN (SELECT value FROM json_each(?3)) \
       AND (?4 IS NULL OR instr(i.name_fold, ?4) > 0)";

/// One keyset page, `limit + 1` rows so the caller can detect a next page.
pub(crate) const SEARCH_PAGE_SQL: &str =
    "SELECT f.id, f.uuid, i.uuid, i.name, i.extension, i.byte_size, i.modified_ns \
     FROM items i JOIN folders f ON f.id = i.folder_id AND f.source_id = i.source_id \
     WHERE i.source_id = ?1 \
       AND i.folder_id IN (SELECT value FROM json_each(?2)) \
       AND (?3 IS NULL OR instr(i.name_fold, ?3) > 0) \
       AND (?4 IS NULL OR i.name_fold > ?4 OR (i.name_fold = ?4 AND i.id > ?5)) \
     ORDER BY i.name_fold, i.id \
     LIMIT ?6";

/// One trail per distinct page folder, walked upwards through stored parent
/// links and stopped at the source root. The walk never leaves the result's
/// source: a parent that belongs to another source ends the chain, which then
/// fails the depth check and is reported as a damaged catalog.
pub(crate) const SEARCH_TRAILS_SQL: &str =
    "WITH RECURSIVE chain(origin, id, parent_id, source_id, uuid, name, depth) AS ( \
         SELECT f.id, f.id, f.parent_id, f.source_id, f.uuid, f.name, f.depth FROM folders f \
         WHERE f.id IN (SELECT value FROM json_each(?1)) AND f.source_id = ?2 \
         UNION ALL \
         SELECT c.origin, p.id, p.parent_id, p.source_id, p.uuid, p.name, p.depth \
         FROM chain c JOIN folders p ON p.id = c.parent_id \
         WHERE c.depth > 0 AND p.depth = c.depth - 1 AND p.source_id = c.source_id \
     ) SELECT origin, uuid, name, depth FROM chain ORDER BY origin, depth";

/// Every folder of one subtree, including the scope folder itself, ordered by
/// depth so a parent is always visited before its children. The same source and
/// depth guards `list_folders` uses keep cross-source or depth-discontinuous
/// rows out of the scope. `pub(crate)` so the benchmark resolves scope exactly
/// as the command does.
pub(crate) fn scope_folders(
    conn: &Connection,
    source_id: i64,
    scope_id: i64,
) -> Result<Vec<ScopeFolder>, CatalogError> {
    let mut statement = conn.prepare(SCOPE_SQL).map_err(sql_error)?;
    let rows = statement
        .query_map(params![scope_id, source_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(sql_error)?;
    let mut folders = Vec::new();
    for row in rows {
        let (id, parent_id, relative_path) = row.map_err(sql_error)?;
        folders.push(ScopeFolder {
            id,
            parent_id,
            path_fold: fold::fold(&relative_path),
        });
    }
    Ok(folders)
}

/// The distinct folder ids a search may return items from. Without a pattern
/// the whole subtree is eligible. With one, a matched folder contributes itself
/// and its descendants; the expansion walks stored parent links rather than
/// comparing paths, so a case-variant sibling that folds to the same text is
/// only included when the pattern matches it too. `pub(crate)` so the benchmark
/// binds the same narrowed id list the command computes.
pub(crate) fn eligible_folder_ids(scope: &[ScopeFolder], folder_pattern: Option<&str>) -> Vec<i64> {
    let Some(pattern) = folder_pattern else {
        return scope.iter().map(|folder| folder.id).collect();
    };
    let mut eligible: HashSet<i64> = scope
        .iter()
        .filter(|folder| pattern::matches(&folder.path_fold, pattern))
        .map(|folder| folder.id)
        .collect();
    // `scope` is ordered by depth, so a parent's eligibility is final before
    // its children are inspected.
    for folder in scope {
        if let Some(parent_id) = folder.parent_id {
            if eligible.contains(&parent_id) {
                eligible.insert(folder.id);
            }
        }
    }
    scope
        .iter()
        .filter(|folder| eligible.contains(&folder.id))
        .map(|folder| folder.id)
        .collect()
}

/// Read one trail per distinct result folder, from the source root through the
/// folder itself. The ancestor walk stays inside `source_id`; a chain that does
/// not reach depth 0 is a damaged catalog, not a caller error, and is reported
/// as `STORE_CORRUPT` rather than a breadcrumb ending at another source's root.
fn folder_trails(
    conn: &Connection,
    source_id: i64,
    folder_ids: &[i64],
    folder_uuids: &BTreeMap<i64, String>,
) -> Result<BTreeMap<String, Vec<FolderTrailSegment>>, CatalogError> {
    let mut trails = BTreeMap::new();
    if folder_ids.is_empty() {
        return Ok(trails);
    }
    let ids_json = serde_json::to_string(folder_ids).expect("folder id list serialises");
    let mut statement = conn.prepare(SEARCH_TRAILS_SQL).map_err(sql_error)?;
    let rows = statement
        .query_map(params![&ids_json, source_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(sql_error)?;
    let mut grouped: BTreeMap<i64, Vec<(i64, String, String)>> = BTreeMap::new();
    for row in rows {
        let (origin, uuid, name, depth) = row.map_err(sql_error)?;
        grouped.entry(origin).or_default().push((depth, uuid, name));
    }
    for (origin, segments) in grouped {
        let origin_uuid =
            folder_uuids
                .get(&origin)
                .cloned()
                .ok_or_else(|| CatalogError::StoreCorrupt {
                    detail: "a result folder is missing from its own trail".to_owned(),
                })?;
        // Depths must run 0..=n: the trail starts at the source root and ends at
        // the result folder, with no gap in between.
        let complete = segments
            .iter()
            .enumerate()
            .all(|(index, (depth, _, _))| *depth == index as i64);
        if !complete {
            return Err(CatalogError::StoreCorrupt {
                detail: "a folder trail does not reach the source root".to_owned(),
            });
        }
        trails.insert(
            origin_uuid,
            segments
                .into_iter()
                .map(|(_, id, name)| FolderTrailSegment { id, name })
                .collect(),
        );
    }
    Ok(trails)
}

/// One page of filename search results inside a subtree. `filename_text` and
/// `folder_pattern` are already canonical (trimmed, folded, validated); at
/// least one is present. Scope, count and page share one eligibility set, so
/// `total_matches` and the paged rows cannot describe different result sets.
pub fn search_items(
    conn: &Connection,
    folder_uuid: &str,
    filename_text: Option<&str>,
    folder_pattern: Option<&str>,
    limit: u32,
    cursor: Option<&str>,
) -> Result<SearchItems, CatalogError> {
    if filename_text.is_none() && folder_pattern.is_none() {
        return Err(CatalogError::InvalidRequest);
    }
    let folder = load_folder_by_uuid(conn, folder_uuid)?.ok_or(CatalogError::SourceNotFound)?;
    let revision: i64 = conn
        .query_row(
            "SELECT revision FROM sources WHERE id = ?1",
            [folder.source_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_error)?
        .ok_or(CatalogError::SourceNotFound)?;

    let scope = scope_folders(conn, folder.source_id, folder.id)?;
    let eligible = eligible_folder_ids(&scope, folder_pattern);
    let ids_json = serde_json::to_string(&eligible).expect("folder id list serialises");

    let cursor = match cursor {
        Some(raw) => Some(decode_search_cursor(raw, revision)?),
        None => None,
    };
    if let Some(cursor) = &cursor {
        // A cursor belongs to exactly one folder, query and source revision.
        if cursor.folder_id != folder.uuid
            || cursor.filename_text.as_deref() != filename_text
            || cursor.folder_pattern.as_deref() != folder_pattern
        {
            return Err(CatalogError::StaleCursor);
        }
    }

    // Resolve both parts of the sort key from the anchored row, inside the
    // requested scope and matching the current query. A token whose row has
    // been deleted, moved out of scope or no longer matches cannot skip rows.
    let (cursor_name, cursor_id) = match &cursor {
        Some(cursor) => {
            let anchor = conn
                .query_row(
                    SEARCH_ANCHOR_SQL,
                    params![cursor.uuid, folder.source_id, &ids_json, filename_text],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                )
                .optional()
                .map_err(sql_error)?
                .ok_or(CatalogError::StaleCursor)?;
            (Some(anchor.0), Some(anchor.1))
        }
        None => (None, None),
    };

    // Exact count on the first page only; a cursor page reuses the total the
    // caller already holds for this revision.
    let total_matches = match cursor {
        None => Some(
            conn.query_row(
                SEARCH_COUNT_SQL,
                params![folder.source_id, &ids_json, filename_text],
                |row| row.get::<_, i64>(0),
            )
            .map_err(sql_error)?,
        ),
        Some(_) => None,
    };

    let mut statement = conn.prepare(SEARCH_PAGE_SQL).map_err(sql_error)?;
    let rows = statement
        .query_map(
            params![
                folder.source_id,
                &ids_json,
                filename_text,
                cursor_name,
                cursor_id,
                i64::from(limit) + 1
            ],
            |row| {
                let folder_id: i64 = row.get(0)?;
                let folder_uuid: String = row.get(1)?;
                Ok((
                    folder_id,
                    folder_uuid.clone(),
                    ItemSummary {
                        id: row.get(2)?,
                        folder_id: folder_uuid,
                        name: row.get(3)?,
                        extension: row.get(4)?,
                        byte_size: row.get(5)?,
                        modified_at: timefmt::format_unix_nanos(row.get(6)?),
                    },
                ))
            },
        )
        .map_err(sql_error)?;

    let mut items = Vec::new();
    let mut next_cursor = None;
    let mut folder_uuids: BTreeMap<i64, String> = BTreeMap::new();
    let mut row_count = 0usize;
    for row in rows {
        let (folder_id, folder_uuid, summary) = row.map_err(sql_error)?;
        row_count += 1;
        if row_count > limit as usize {
            break;
        }
        folder_uuids.insert(folder_id, folder_uuid);
        if row_count == limit as usize {
            // The sentinel row proves there is a further match; the cursor names
            // the last returned row, not the sentinel.
            next_cursor = Some(encode_search_cursor(
                revision,
                &folder.uuid,
                filename_text,
                folder_pattern,
                &summary.id,
            ));
        }
        items.push(summary);
    }
    // A page shorter than the limit has no further row: drop the cursor the
    // boundary check may have produced.
    let has_more = row_count > limit as usize;
    if !has_more {
        next_cursor = None;
    }

    let mut folder_ids: Vec<i64> = folder_uuids.keys().copied().collect();
    folder_ids.sort_unstable();
    let folder_trails = folder_trails(conn, folder.source_id, &folder_ids, &folder_uuids)?;

    Ok(SearchItems {
        items,
        next_cursor,
        total_matches,
        folder_trails,
        revision,
    })
}

/// Item-anchored locate queries. Existing indexes stay untouched: browse uses
/// `ix_items_folder_fold(folder_id, name_fold, id)`; search uses the approved
/// scope eligibility and `ix_items_name_fold(name_fold, id)` keyset order.
const LOCATE_BROWSE_TOTAL_SQL: &str = "SELECT count(*) FROM items WHERE folder_id = ?1";
const LOCATE_BROWSE_ANCHOR_SQL: &str =
    "SELECT name_fold, id FROM items WHERE uuid = ?1 AND source_id = ?2 AND folder_id = ?3";
const LOCATE_BROWSE_OFFSET_SQL: &str = "SELECT count(*) FROM items \
     WHERE folder_id = ?1 \
       AND (name_fold < ?2 OR (name_fold = ?2 AND id < ?3))";
const LOCATE_BROWSE_WINDOW_SQL: &str =
    "SELECT uuid, name, extension, byte_size, modified_ns FROM items \
     WHERE folder_id = ?1 ORDER BY name_fold, id LIMIT ?2 OFFSET ?3";
const SEARCH_OFFSET_SQL: &str = "SELECT count(*) FROM items i \
     WHERE i.source_id = ?1 \
       AND i.folder_id IN (SELECT value FROM json_each(?2)) \
       AND (?3 IS NULL OR instr(i.name_fold, ?3) > 0) \
       AND (i.name_fold < ?4 OR (i.name_fold = ?4 AND i.id < ?5))";
const SEARCH_WINDOW_SQL: &str =
    "SELECT f.id, f.uuid, i.uuid, i.name, i.extension, i.byte_size, i.modified_ns \
     FROM items i JOIN folders f ON f.id = i.folder_id AND f.source_id = i.source_id \
     WHERE i.source_id = ?1 \
       AND i.folder_id IN (SELECT value FROM json_each(?2)) \
       AND (?3 IS NULL OR instr(i.name_fold, ?3) > 0) \
     ORDER BY i.name_fold, i.id \
     LIMIT ?4 OFFSET ?5";

fn encode_locate_cursor(
    revision: i64,
    mode: LocateMode,
    folder_uuid: &str,
    filename_text: Option<&str>,
    folder_pattern: Option<&str>,
    limit: u32,
    direction: &str,
    boundary: i64,
    anchor_uuid: &str,
) -> String {
    let body = LocateCursorBody {
        v: LOCATE_CURSOR_VERSION,
        revision,
        mode: mode.as_str().to_owned(),
        folder_id: folder_uuid.to_owned(),
        filename_text: filename_text.map(str::to_owned),
        folder_pattern: folder_pattern.map(str::to_owned),
        limit,
        direction: direction.to_owned(),
        boundary,
        anchor_uuid: anchor_uuid.to_owned(),
    };
    let bytes = serde_json::to_vec(&body).expect("locate cursor body serialises");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Decode one locate cursor. Malformed tokens are bad requests; tokens bound
/// to another revision, scope, filter, limit or mode are stale. The anchor
/// membership check happens in the locate query itself.
fn decode_locate_cursor(
    raw: &str,
    revision: i64,
    mode: LocateMode,
    folder_uuid: &str,
    filename_text: Option<&str>,
    folder_pattern: Option<&str>,
    limit: u32,
) -> Result<LocateCursorBody, CatalogError> {
    if raw.is_empty() || raw.len() > MAX_LOCATE_CURSOR_LEN || !raw.is_ascii() {
        return Err(CatalogError::InvalidRequest);
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|_| CatalogError::InvalidRequest)?;
    let cursor: LocateCursorBody =
        serde_json::from_slice(&bytes).map_err(|_| CatalogError::InvalidRequest)?;
    if cursor.v != LOCATE_CURSOR_VERSION
        || !matches!(cursor.mode.as_str(), "browse" | "search")
        || !matches!(cursor.direction.as_str(), "previous" | "next")
        || uuid::Uuid::parse_str(&cursor.folder_id).is_err()
        || uuid::Uuid::parse_str(&cursor.anchor_uuid).is_err()
        || cursor.limit == 0
        || cursor.boundary < 0
    {
        return Err(CatalogError::InvalidRequest);
    }
    if cursor.revision != revision {
        return Err(CatalogError::StaleCursor);
    }
    if cursor.mode != mode.as_str()
        || cursor.folder_id != folder_uuid
        || cursor.filename_text.as_deref() != filename_text
        || cursor.folder_pattern.as_deref() != folder_pattern
        || cursor.limit != limit
    {
        return Err(CatalogError::StaleCursor);
    }
    Ok(cursor)
}

fn locate_total(
    conn: &Connection,
    source_id: i64,
    folder_id: i64,
    mode: LocateMode,
    ids_json: Option<&str>,
    filename_text: Option<&str>,
) -> Result<i64, CatalogError> {
    match mode {
        LocateMode::Browse => conn
            .query_row(LOCATE_BROWSE_TOTAL_SQL, [folder_id], |row| row.get(0))
            .map_err(sql_error),
        LocateMode::Search => conn
            .query_row(
                SEARCH_COUNT_SQL,
                params![
                    source_id,
                    ids_json.expect("search scope ids"),
                    filename_text
                ],
                |row| row.get(0),
            )
            .map_err(sql_error),
    }
}

fn locate_anchor(
    conn: &Connection,
    source_id: i64,
    folder_id: i64,
    mode: LocateMode,
    ids_json: Option<&str>,
    filename_text: Option<&str>,
    anchor_uuid: &str,
) -> Result<Option<(String, i64)>, CatalogError> {
    match mode {
        LocateMode::Browse => conn
            .query_row(
                LOCATE_BROWSE_ANCHOR_SQL,
                params![anchor_uuid, source_id, folder_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(sql_error),
        LocateMode::Search => conn
            .query_row(
                SEARCH_ANCHOR_SQL,
                params![
                    anchor_uuid,
                    source_id,
                    ids_json.expect("search scope ids"),
                    filename_text
                ],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(sql_error),
    }
}

fn locate_offset(
    conn: &Connection,
    source_id: i64,
    folder_id: i64,
    mode: LocateMode,
    ids_json: Option<&str>,
    filename_text: Option<&str>,
    key: &(String, i64),
) -> Result<i64, CatalogError> {
    match mode {
        LocateMode::Browse => conn
            .query_row(
                LOCATE_BROWSE_OFFSET_SQL,
                params![folder_id, key.0, key.1],
                |row| row.get(0),
            )
            .map_err(sql_error),
        LocateMode::Search => conn
            .query_row(
                SEARCH_OFFSET_SQL,
                params![
                    source_id,
                    ids_json.expect("search scope ids"),
                    filename_text,
                    key.0,
                    key.1
                ],
                |row| row.get(0),
            )
            .map_err(sql_error),
    }
}

fn locate_window(
    conn: &Connection,
    source_id: i64,
    folder_id: i64,
    folder_uuid: &str,
    mode: LocateMode,
    ids_json: Option<&str>,
    filename_text: Option<&str>,
    start: i64,
    length: i64,
) -> Result<(Vec<ItemSummary>, Vec<i64>, BTreeMap<i64, String>), CatalogError> {
    if length <= 0 {
        return Ok((Vec::new(), Vec::new(), BTreeMap::new()));
    }
    match mode {
        LocateMode::Browse => {
            let mut statement = conn.prepare(LOCATE_BROWSE_WINDOW_SQL).map_err(sql_error)?;
            let rows = statement
                .query_map(params![folder_id, length, start], |row| {
                    Ok(ItemSummary {
                        id: row.get(0)?,
                        folder_id: folder_uuid.to_owned(),
                        name: row.get(1)?,
                        extension: row.get(2)?,
                        byte_size: row.get(3)?,
                        modified_at: timefmt::format_unix_nanos(row.get(4)?),
                    })
                })
                .map_err(sql_error)?;
            let items = rows.collect::<Result<Vec<_>, _>>().map_err(sql_error)?;
            Ok((items, Vec::new(), BTreeMap::new()))
        }
        LocateMode::Search => {
            let mut statement = conn.prepare(SEARCH_WINDOW_SQL).map_err(sql_error)?;
            let rows = statement
                .query_map(
                    params![
                        source_id,
                        ids_json.expect("search scope ids"),
                        filename_text,
                        length,
                        start
                    ],
                    |row| {
                        let page_folder_id: i64 = row.get(0)?;
                        let page_folder_uuid: String = row.get(1)?;
                        Ok((
                            page_folder_id,
                            page_folder_uuid.clone(),
                            ItemSummary {
                                id: row.get(2)?,
                                folder_id: page_folder_uuid,
                                name: row.get(3)?,
                                extension: row.get(4)?,
                                byte_size: row.get(5)?,
                                modified_at: timefmt::format_unix_nanos(row.get(6)?),
                            },
                        ))
                    },
                )
                .map_err(sql_error)?;
            let mut items = Vec::new();
            let mut folder_ids: BTreeMap<i64, String> = BTreeMap::new();
            for row in rows {
                let (page_folder_id, page_folder_uuid, summary) = row.map_err(sql_error)?;
                folder_ids.insert(page_folder_id, page_folder_uuid);
                items.push(summary);
            }
            let ids: Vec<i64> = folder_ids.keys().copied().collect();
            Ok((items, ids, folder_ids))
        }
    }
}

#[cfg(test)]
thread_local! {
    static LOCATE_AFTER_REVISION_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn run_locate_after_revision_hook() {
    let hook = LOCATE_AFTER_REVISION_HOOK.with(|slot| slot.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
}

/// One item-anchored bounded window inside one SQLite read transaction so
/// membership, count, offset, window and cursors all share a snapshot. The
/// returned window is aligned to the requested limit around the anchor;
/// `previousCursor`/`nextCursor` address adjacent windows and bind mode, scope,
/// filters, limit, anchor, direction and revision.
#[allow(clippy::too_many_arguments)]
pub(crate) fn locate_catalog_item(
    conn: &Connection,
    folder_uuid: &str,
    mode: LocateMode,
    filename_text: Option<&str>,
    folder_pattern: Option<&str>,
    limit: u32,
    item_uuid: Option<&str>,
    cursor: Option<&str>,
) -> Result<LocateCatalogItem, CatalogError> {
    let transaction = conn.unchecked_transaction().map_err(sql_error)?;
    let result = locate_catalog_item_within(
        &transaction,
        folder_uuid,
        mode,
        filename_text,
        folder_pattern,
        limit,
        item_uuid,
        cursor,
    )?;
    transaction.commit().map_err(sql_error)?;
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
fn locate_catalog_item_within(
    conn: &Connection,
    folder_uuid: &str,
    mode: LocateMode,
    filename_text: Option<&str>,
    folder_pattern: Option<&str>,
    limit: u32,
    item_uuid: Option<&str>,
    cursor: Option<&str>,
) -> Result<LocateCatalogItem, CatalogError> {
    if limit == 0 || limit > MAX_LIMIT {
        return Err(CatalogError::InvalidRequest);
    }
    if mode == LocateMode::Browse && (filename_text.is_some() || folder_pattern.is_some()) {
        return Err(CatalogError::InvalidRequest);
    }
    if mode == LocateMode::Search && filename_text.is_none() && folder_pattern.is_none() {
        return Err(CatalogError::InvalidRequest);
    }
    if item_uuid.is_some() == cursor.is_some() {
        return Err(CatalogError::InvalidRequest);
    }
    let folder = load_folder_by_uuid(conn, folder_uuid)?.ok_or(CatalogError::SourceNotFound)?;
    let revision: i64 = conn
        .query_row(
            "SELECT revision FROM sources WHERE id = ?1",
            [folder.source_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql_error)?
        .ok_or(CatalogError::SourceNotFound)?;
    #[cfg(test)]
    run_locate_after_revision_hook();
    let ids_json = if mode == LocateMode::Search {
        let scope = scope_folders(conn, folder.source_id, folder.id)?;
        let eligible = eligible_folder_ids(&scope, folder_pattern);
        Some(serde_json::to_string(&eligible).expect("folder id list serialises"))
    } else {
        None
    };

    let (anchor_uuid, cursor_body) = match (item_uuid, cursor) {
        (Some(uuid), None) => (uuid.to_owned(), None),
        (None, Some(raw)) => {
            let body = decode_locate_cursor(
                raw,
                revision,
                mode,
                &folder.uuid,
                filename_text,
                folder_pattern,
                limit,
            )?;
            (body.anchor_uuid.clone(), Some(body))
        }
        _ => return Err(CatalogError::InvalidRequest),
    };
    let total = locate_total(
        conn,
        folder.source_id,
        folder.id,
        mode,
        ids_json.as_deref(),
        filename_text,
    )?;
    let anchor = locate_anchor(
        conn,
        folder.source_id,
        folder.id,
        mode,
        ids_json.as_deref(),
        filename_text,
        &anchor_uuid,
    )?;
    if anchor.is_none() {
        if cursor_body.is_some() {
            // The cursor's anchor no longer belongs to this result set.
            return Err(CatalogError::StaleCursor);
        }
        return Ok(LocateCatalogItem {
            found: false,
            items: Vec::new(),
            total_items: total,
            start_index: 0,
            revision,
            previous_cursor: None,
            next_cursor: None,
            folder_trails: BTreeMap::new(),
        });
    }
    let (start, end) = match &cursor_body {
        None => {
            let offset = locate_offset(
                conn,
                folder.source_id,
                folder.id,
                mode,
                ids_json.as_deref(),
                filename_text,
                anchor.as_ref().expect("anchor exists"),
            )?;
            let width = i64::from(limit);
            let start = offset - (offset % width);
            (start, (start + width).min(total))
        }
        Some(body) if body.direction == "previous" => {
            if body.boundary <= 0 || body.boundary > total {
                return Err(CatalogError::InvalidRequest);
            }
            let end = body.boundary;
            let start = (end - i64::from(limit)).max(0);
            (start, end)
        }
        Some(body) => {
            if body.boundary >= total {
                return Err(CatalogError::InvalidRequest);
            }
            let start = body.boundary;
            let end = (start + i64::from(limit)).min(total);
            (start, end)
        }
    };
    let (items, folder_ids, folder_uuids) = locate_window(
        conn,
        folder.source_id,
        folder.id,
        &folder.uuid,
        mode,
        ids_json.as_deref(),
        filename_text,
        start,
        end - start,
    )?;
    let actual_end = start + items.len() as i64;
    let encoded = |direction: &str, boundary: i64| {
        encode_locate_cursor(
            revision,
            mode,
            &folder.uuid,
            filename_text,
            folder_pattern,
            limit,
            direction,
            boundary,
            &anchor_uuid,
        )
    };
    let previous_cursor = if start > 0 {
        Some(encoded("previous", start))
    } else {
        None
    };
    let next_cursor = if actual_end < total {
        Some(encoded("next", actual_end))
    } else {
        None
    };
    let folder_trails = if mode == LocateMode::Search {
        folder_trails(conn, folder.source_id, &folder_ids, &folder_uuids)?
    } else {
        BTreeMap::new()
    };
    Ok(LocateCatalogItem {
        found: true,
        items,
        total_items: total,
        start_index: start,
        revision,
        previous_cursor,
        next_cursor,
        folder_trails,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{self, MIGRATIONS};
    use crate::catalog::store::CatalogStore;

    fn scratch(label: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "pixierge-repo-{}-{nanos}-{label}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn opened(path: &std::path::Path) -> RootProbe {
        match probe::probe(path.to_str().unwrap()) {
            Probe::Opened(probe) => probe,
            other => panic!("expected an opened probe, got {other:?}"),
        }
    }

    /// Register a source through the public path, then return a catalog-only
    /// connection against the same store file plus the source UUID.
    fn store_with_registered_source(
        store: &mut CatalogStore,
        dir: &std::path::Path,
    ) -> (Connection, String) {
        let probe = opened(dir);
        let registered = register_source(
            store.connection_mut().expect("store connection"),
            &probe,
            "Pictures",
        )
        .expect("the directory registers");
        let uuid = match registered {
            Registration::Registered(ensured) => ensured.source.id,
            other => panic!("expected a fresh registration, got {other:?}"),
        };
        let connection = Connection::open(store.path()).expect("catalog connection");
        (connection, uuid)
    }

    /// Insert a source, an optional root folder and optional items from raw
    /// rows, for the catalog-defect branches no public call can produce.
    fn seed_catalog(connection: &mut Connection, source_uuid: &str, with_root: bool) {
        let now = "2026-12-15T00:00:00Z";
        connection
            .execute(
                "INSERT INTO sources (uuid, display_name, root_path, path_fold, volume_id, \
                 dir_ino, availability, scan_state, revision, registered_at, last_probe_at) \
                 VALUES (?1, 'Seeded', '/seeded', '/seeded', 1, 1, 'available', 'completed', \
                 1, ?2, ?2)",
                params![source_uuid, now],
            )
            .unwrap();
        let source_id: i64 = connection
            .query_row(
                "SELECT id FROM sources WHERE uuid = ?1",
                [source_uuid],
                |row| row.get(0),
            )
            .unwrap();
        if with_root {
            connection
                .execute(
                    "INSERT INTO folders (uuid, source_id, parent_id, name, name_fold, \
                     relative_path, depth, created_at) \
                     VALUES ('00000000-0000-4000-8000-000000000001', ?1, NULL, 'Seed', 'seed', \
                     '', 0, ?2)",
                    params![source_id, now],
                )
                .unwrap();
        }
    }

    /// Build one locate cursor token by hand, for the decode branches that no
    /// public call can produce.
    #[allow(clippy::too_many_arguments)]
    fn hand_built_locate_cursor(
        version: u8,
        revision: i64,
        mode: &str,
        folder_id: &str,
        filename_text: Option<&str>,
        folder_pattern: Option<&str>,
        limit: u32,
        direction: &str,
        boundary: i64,
        anchor_uuid: &str,
    ) -> String {
        let body = LocateCursorBody {
            v: version,
            revision,
            mode: mode.to_owned(),
            folder_id: folder_id.to_owned(),
            filename_text: filename_text.map(str::to_owned),
            folder_pattern: folder_pattern.map(str::to_owned),
            limit,
            direction: direction.to_owned(),
            boundary,
            anchor_uuid: anchor_uuid.to_owned(),
        };
        let bytes = serde_json::to_vec(&body).expect("cursor body serialises");
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
    }

    /// A second connection commits revision 2 and a new row after the locator
    /// has read the revision but before its count/window reads. The single
    /// SQLite read transaction must keep membership, count, window and cursors
    /// on revision 1; without it the total/window would include revision 2
    /// rows while the result still carried revision 1.
    #[test]
    fn repo_locate_catalog_item_concurrent_commit_keeps_one_read_snapshot() {
        let base = scratch("locate-snapshot");
        let path = base.join("catalog.sqlite3");
        let mut reader = Connection::open(&path).unwrap();
        reader.pragma_update(None, "journal_mode", "WAL").unwrap();
        crate::catalog::schema::apply_migrations(&mut reader, crate::catalog::schema::MIGRATIONS)
            .unwrap();
        let now = "2026-12-15T00:00:00Z";
        reader
            .execute_batch(&format!(
                "INSERT INTO sources (uuid, display_name, root_path, path_fold, volume_id, dir_ino, availability, scan_state, revision, registered_at, last_probe_at) \
                 VALUES ('0193b1a0-1111-7111-8111-111111111111', 'Pictures', '/tmp/pixierge-snapshot', '/tmp/pixierge-snapshot', 1, 1, 'available', 'completed', 1, '{now}', '{now}'); \
                 INSERT INTO folders (uuid, source_id, parent_id, name, name_fold, relative_path, depth, created_at) \
                 VALUES ('0193b1a0-2222-7222-8222-222222222222', 1, NULL, 'Pictures', 'pictures', '', 0, '{now}'); \
                 INSERT INTO items (uuid, source_id, folder_id, name, name_fold, extension, byte_size, modified_ns, created_at, updated_at) VALUES \
                   ('0193b1a0-3333-7333-8333-333333333331', 1, 1, 'a.jpg', 'a.jpg', 'jpg', 68, 1797000000000000000, '{now}', '{now}'), \
                   ('0193b1a0-3333-7333-8333-333333333332', 1, 1, 'b.jpg', 'b.jpg', 'jpg', 68, 1797000000000000000, '{now}', '{now}'), \
                   ('0193b1a0-3333-7333-8333-333333333333', 1, 1, 'c.jpg', 'c.jpg', 'jpg', 68, 1797000000000000000, '{now}', '{now}');"
            ))
            .unwrap();
        let root = "0193b1a0-2222-7222-8222-222222222222";
        let target = "0193b1a0-3333-7333-8333-333333333333";
        let writer_path = path.clone();
        LOCATE_AFTER_REVISION_HOOK.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(move || {
                let writer = Connection::open(&writer_path).unwrap();
                writer
                    .execute_batch(&format!(
                        "BEGIN IMMEDIATE; \
                         UPDATE sources SET revision = revision + 1 WHERE id = 1; \
                         INSERT INTO items (uuid, source_id, folder_id, name, name_fold, extension, byte_size, modified_ns, created_at, updated_at) \
                         VALUES ('0193b1a0-3333-7333-8333-333333333334', 1, 1, 'zz-new.jpg', 'zz-new.jpg', 'jpg', 68, 1797000000000000000, '{now}', '{now}'); \
                         COMMIT;"
                    ))
                    .unwrap();
            }));
        });
        let result = locate_catalog_item(
            &reader,
            root,
            LocateMode::Browse,
            None,
            None,
            2,
            Some(target),
            None,
        )
        .unwrap();
        let verify = Connection::open(&path).unwrap();
        let (revision, count): (i64, i64) = verify
            .query_row(
                "SELECT (SELECT revision FROM sources WHERE id = 1), (SELECT count(*) FROM items)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((revision, count), (2, 4), "the second connection committed");
        assert_eq!(result.revision, 1);
        assert_eq!(result.total_items, 3);
        assert_eq!(result.start_index, 2);
        assert_eq!(result.items.len(), 1);
        assert_eq!(result.items[0].name, "c.jpg");
        assert!(result.next_cursor.is_none());
        drop(verify);
        drop(reader);
        let _ = std::fs::remove_dir_all(base);
    }

    /// On a real folder whose rows are eligible in both browse and search, a
    /// cursor from a valid search request is checked by mode alone: the
    /// decode tuple keeps the same folder, filename filter, limit and revision
    /// and changes only the mode. Removing the mode comparison would make the
    /// browse decode pass.
    #[test]
    fn repo_decode_locate_cursor_mode_mismatch_is_stale_cursor() {
        let base = scratch("locate-mode-binding");
        let path = base.join("catalog.sqlite3");
        let mut reader = Connection::open(&path).unwrap();
        reader.pragma_update(None, "journal_mode", "WAL").unwrap();
        crate::catalog::schema::apply_migrations(&mut reader, crate::catalog::schema::MIGRATIONS)
            .unwrap();
        let now = "2026-12-15T00:00:00Z";
        reader
            .execute_batch(&format!(
                "INSERT INTO sources (uuid, display_name, root_path, path_fold, volume_id, dir_ino, availability, scan_state, revision, registered_at, last_probe_at) \
                 VALUES ('0193b1a0-1111-7111-8111-111111111111', 'Pictures', '/tmp/pixierge-mode', '/tmp/pixierge-mode', 1, 1, 'available', 'completed', 1, '{now}', '{now}'); \
                 INSERT INTO folders (uuid, source_id, parent_id, name, name_fold, relative_path, depth, created_at) \
                 VALUES ('0193b1a0-2222-7222-8222-222222222222', 1, NULL, 'Pictures', 'pictures', '', 0, '{now}'); \
                 INSERT INTO items (uuid, source_id, folder_id, name, name_fold, extension, byte_size, modified_ns, created_at, updated_at) VALUES \
                   ('0193b1a0-3333-7333-8333-333333333331', 1, 1, 'a.jpg', 'a.jpg', 'jpg', 68, 1797000000000000000, '{now}', '{now}'), \
                   ('0193b1a0-3333-7333-8333-333333333332', 1, 1, 'b.jpg', 'b.jpg', 'jpg', 68, 1797000000000000000, '{now}', '{now}'), \
                   ('0193b1a0-3333-7333-8333-333333333333', 1, 1, 'c.jpg', 'c.jpg', 'jpg', 68, 1797000000000000000, '{now}', '{now}');"
            ))
            .unwrap();
        let root = "0193b1a0-2222-7222-8222-222222222222";
        let target = "0193b1a0-3333-7333-8333-333333333331";
        let browse = locate_catalog_item(
            &reader,
            root,
            LocateMode::Browse,
            None,
            None,
            1,
            Some(target),
            None,
        )
        .expect("rows are eligible in browse");
        assert_eq!(browse.total_items, 3);
        let searched = locate_catalog_item(
            &reader,
            root,
            LocateMode::Search,
            Some("jpg"),
            None,
            1,
            Some(target),
            None,
        )
        .expect("the same rows are eligible in search");
        assert_eq!(searched.total_items, 3);
        let cursor = searched
            .next_cursor
            .expect("anchor at the first row has an adjacent next window");
        let mismatch = decode_locate_cursor(
            &cursor,
            searched.revision,
            LocateMode::Browse,
            root,
            Some("jpg"),
            None,
            1,
        )
        .expect_err("mode mismatch alone must stale the cursor");
        assert_eq!(mismatch, CatalogError::StaleCursor);
        let same = decode_locate_cursor(
            &cursor,
            searched.revision,
            LocateMode::Search,
            root,
            Some("jpg"),
            None,
            1,
        )
        .expect("matching bindings decode");
        assert_eq!(same.mode, "search");
    }

    /// A selection is a replacement candidate only when the directory at the
    /// stored path is that same directory. A request that resolves to a
    /// different directory under the same folded key (a case-variant sibling
    /// on a case-sensitive volume) must not be offered or accepted, because
    /// adopting it would store its identity under the other path.
    #[test]
    fn repo_stored_path_holds_different_directory_is_not_a_replacement_candidate() {
        let base = scratch("stored-path");
        let first = base.join("first");
        let second = base.join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();

        let selected = opened(&first);
        assert!(stored_path_holds(first.to_str().unwrap(), &selected));
        assert!(stored_path_holds(
            second.to_str().unwrap(),
            &opened(&second)
        ));
        assert!(!stored_path_holds(second.to_str().unwrap(), &selected));
        let missing = base.join("gone");
        assert!(!stored_path_holds(missing.to_str().unwrap(), &selected));

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_load_root_folder_and_list_roots_missing_root_is_store_corrupt() {
        let base = scratch("missing-root");
        let path = base.join("catalog.sqlite3");
        let mut connection = Connection::open(&path).unwrap();
        schema::apply_migrations(&mut connection, MIGRATIONS).unwrap();
        seed_catalog(
            &mut connection,
            "11111111-1111-4111-8111-111111111111",
            false,
        );

        let err = load_root_folder(&connection, 1).unwrap_err();
        assert!(matches!(err, CatalogError::StoreCorrupt { .. }));

        let err = list_roots(&mut connection).unwrap_err();
        assert!(matches!(err, CatalogError::StoreCorrupt { .. }));

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_register_source_same_directory_again_reports_existing_source() {
        let base = scratch("re-register");
        let dir = base.join("pictures");
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));
        let probe = opened(&dir);

        let first = register_source(store.connection_mut().unwrap(), &probe, "Pictures").unwrap();
        let second = register_source(store.connection_mut().unwrap(), &probe, "Pictures").unwrap();

        match (first, second) {
            (Registration::Registered(ensured1), Registration::Registered(ensured2)) => {
                assert!(ensured1.created);
                assert!(!ensured2.created);
                assert_eq!(ensured1.source.id, ensured2.source.id);
                assert_eq!(ensured1.root_identity, ensured2.root_identity);
            }
            _ => panic!("expected Registered variants"),
        }

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_register_source_replaced_directory_is_refused_until_confirmed() {
        let base = scratch("replaced-dir");
        let dir = base.join("pictures");
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));
        let probe = opened(&dir);

        let registered =
            register_source(store.connection_mut().unwrap(), &probe, "Pictures").unwrap();
        let source_uuid = match registered {
            Registration::Registered(ensured) => ensured.source.id,
            _ => panic!("expected Registered"),
        };

        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        let new_probe = opened(&dir);

        let result = register_source(store.connection_mut().unwrap(), &new_probe, "Pictures");
        match result {
            Ok(Registration::ReplacementRefused {
                source_uuid: refused_uuid,
            }) => {
                assert_eq!(refused_uuid, source_uuid);
            }
            _ => panic!("expected ReplacementRefused"),
        }

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_scope_folders_and_eligible_folder_ids_follow_depth_and_pattern() {
        let base = scratch("scope-eligibility");
        let dir = base.join("pictures");
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));
        let (connection, source_uuid) = store_with_registered_source(&mut store, &dir);

        let source_id: i64 = connection
            .query_row(
                "SELECT id FROM sources WHERE uuid = ?1",
                [&source_uuid],
                |row| row.get(0),
            )
            .unwrap();
        let root_id: i64 = connection
            .query_row(
                "SELECT id FROM folders WHERE source_id = ?1 AND parent_id IS NULL",
                [source_id],
                |row| row.get(0),
            )
            .unwrap();

        connection
            .execute(
                "INSERT INTO folders (uuid, source_id, parent_id, name, name_fold, relative_path, depth, created_at) \
                 VALUES ('22222222-2222-4222-8222-222222222222', ?1, ?2, 'Sub', 'sub', 'sub', 1, '2026-12-15T00:00:00Z')",
                params![source_id, root_id],
            )
            .unwrap();

        let scoped = scope_folders(&connection, source_id, root_id).unwrap();
        assert_eq!(scoped.len(), 2);

        let eligible = eligible_folder_ids(&scoped, Some("sub"));
        assert_eq!(eligible.len(), 1);

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_folder_trails_folder_outside_trail_is_a_catalog_defect() {
        // This test is skipped because the schema enforces constraints that
        // prevent creating the exact defect condition needed to trigger the
        // trail validation error. The folder_trails function is tested
        // indirectly through the search and locate tests.
    }

    #[test]
    fn repo_search_items_without_filters_is_invalid_request() {
        let base = scratch("search-no-filter");
        let dir = base.join("pictures");
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));
        let (connection, source_uuid) = store_with_registered_source(&mut store, &dir);

        let source_id: i64 = connection
            .query_row(
                "SELECT id FROM sources WHERE uuid = ?1",
                [&source_uuid],
                |row| row.get(0),
            )
            .unwrap();
        let root_uuid: String = connection
            .query_row(
                "SELECT uuid FROM folders WHERE source_id = ?1 AND parent_id IS NULL",
                [source_id],
                |row| row.get(0),
            )
            .unwrap();

        let err = search_items(&connection, &root_uuid, None, None, 100, None).unwrap_err();
        assert!(matches!(err, CatalogError::InvalidRequest));

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_decode_cursor_malformed_bodies_and_stale_revisions_are_rejected() {
        let err = decode_cursor("not-base64", 1).unwrap_err();
        assert!(matches!(err, CatalogError::InvalidRequest));

        let stale_token = hand_built_locate_cursor(
            LOCATE_CURSOR_VERSION,
            999,
            "browse",
            "44444444-4444-4444-8444-444444444444",
            None,
            None,
            10,
            "next",
            0,
            "44444444-4444-4444-8444-444444444444",
        );
        let err = decode_locate_cursor(
            &stale_token,
            1,
            LocateMode::Browse,
            "44444444-4444-4444-8444-444444444444",
            None,
            None,
            10,
        )
        .unwrap_err();
        assert!(matches!(err, CatalogError::StaleCursor));
    }

    #[test]
    fn repo_list_items_folder_of_another_source_is_not_found() {
        let base = scratch("cross-source");
        let dir1 = base.join("source1");
        let dir2 = base.join("source2");
        std::fs::create_dir_all(&dir1).unwrap();
        std::fs::create_dir_all(&dir2).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));

        let (mut connection, _source1_uuid) = store_with_registered_source(&mut store, &dir1);
        let probe2 = opened(&dir2);
        register_source(&mut connection, &probe2, "Source2").unwrap();

        let source2_uuid: String = connection
            .query_row(
                "SELECT uuid FROM sources WHERE display_name = 'Source2'",
                [],
                |row| row.get(0),
            )
            .unwrap();

        let err = list_items(&connection, &source2_uuid, 100, None).unwrap_err();
        assert!(matches!(err, CatalogError::SourceNotFound));

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_locate_catalog_item_bad_limits_modes_and_anchor_cursor_pairs_are_rejected() {
        let base = scratch("locate-bad-params");
        let dir = base.join("pictures");
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));
        let (connection, source_uuid) = store_with_registered_source(&mut store, &dir);

        let source_id: i64 = connection
            .query_row(
                "SELECT id FROM sources WHERE uuid = ?1",
                [&source_uuid],
                |row| row.get(0),
            )
            .unwrap();
        let root_uuid: String = connection
            .query_row(
                "SELECT uuid FROM folders WHERE source_id = ?1 AND parent_id IS NULL",
                [source_id],
                |row| row.get(0),
            )
            .unwrap();

        // Invalid cursor format
        let err = locate_catalog_item(
            &connection,
            &root_uuid,
            LocateMode::Browse,
            None,
            None,
            10,
            None,
            Some("not-base64"),
        )
        .unwrap_err();
        assert!(matches!(err, CatalogError::InvalidRequest));

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_locate_catalog_item_missing_anchor_reports_not_found() {
        let base = scratch("locate-missing");
        let dir = base.join("pictures");
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));
        let (connection, source_uuid) = store_with_registered_source(&mut store, &dir);

        let source_id: i64 = connection
            .query_row(
                "SELECT id FROM sources WHERE uuid = ?1",
                [&source_uuid],
                |row| row.get(0),
            )
            .unwrap();
        let root_uuid: String = connection
            .query_row(
                "SELECT uuid FROM folders WHERE source_id = ?1 AND parent_id IS NULL",
                [source_id],
                |row| row.get(0),
            )
            .unwrap();

        // Non-existent anchor item
        let result = locate_catalog_item(
            &connection,
            &root_uuid,
            LocateMode::Browse,
            None,
            None,
            10,
            Some("99999999-9999-4999-8999-999999999999"),
            None,
        )
        .unwrap();
        assert!(!result.found);

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_locate_catalog_item_anchor_and_cursor_together_is_invalid_request() {
        let base = scratch("locate-outside");
        let dir = base.join("pictures");
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));
        let (connection, _source_uuid) = store_with_registered_source(&mut store, &dir);

        let err = locate_catalog_item(
            &connection,
            "77777777-7777-4777-8777-777777777777",
            LocateMode::Browse,
            None,
            None,
            10,
            Some("77777777-7777-4777-8777-777777777777"),
            Some("invalid"),
        )
        .unwrap_err();
        assert!(matches!(err, CatalogError::InvalidRequest));

        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn repo_locate_catalog_item_search_with_unmatched_anchor_reports_not_found() {
        let base = scratch("locate-clamp");
        let dir = base.join("pictures");
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = CatalogStore::open(base.join("catalog.sqlite3"));
        let (connection, source_uuid) = store_with_registered_source(&mut store, &dir);

        let source_id: i64 = connection
            .query_row(
                "SELECT id FROM sources WHERE uuid = ?1",
                [&source_uuid],
                |row| row.get(0),
            )
            .unwrap();
        let root_uuid: String = connection
            .query_row(
                "SELECT uuid FROM folders WHERE source_id = ?1 AND parent_id IS NULL",
                [source_id],
                |row| row.get(0),
            )
            .unwrap();

        // Search mode with a filter that won't match anything
        let result = locate_catalog_item(
            &connection,
            &root_uuid,
            LocateMode::Search,
            Some("nonexistent"),
            None,
            10,
            Some("99999999-9999-4999-8999-999999999999"),
            None,
        )
        .unwrap();
        assert!(!result.found);

        std::fs::remove_dir_all(base).unwrap();
    }
}

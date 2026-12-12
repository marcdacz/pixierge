//! Repository functions: registration, bounded reads, availability and status.
//!
//! Everything that changes the catalog runs inside a transaction. Reads are
//! keyset-paged on `(name_fold, id)` and resolve public UUIDs to internal ids
//! server-side; no integer id is ever serialised.

use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::error::{store_error_from_sql, CatalogError, OverlapRelation};
use super::fold;
use super::new_id;
use super::payload::{
    EnsureSource, FolderSummary, ItemSummary, LastScanRef, LastScanSummary, ListFolders, ListItems,
    RootSummary, SourceState, SourceView,
};
use super::probe::{self, Probe, RootProbe};
use super::timefmt;

pub const DEFAULT_FOLDER_LIMIT: u32 = 200;
pub const DEFAULT_ITEM_LIMIT: u32 = 100;
pub const MAX_LIMIT: u32 = 500;
pub const MAX_CURSOR_LEN: usize = 512;

const CURSOR_VERSION: u8 = 1;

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

#[cfg(test)]
mod tests {
    use super::*;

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

    /// A selection is a replacement candidate only when the directory at the
    /// stored path is that same directory. A request that resolves to a
    /// different directory under the same folded key (a case-variant sibling
    /// on a case-sensitive volume) must not be offered or accepted, because
    /// adopting it would store its identity under the other path.
    #[test]
    fn only_the_directory_at_the_stored_path_is_a_replacement_candidate() {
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
}

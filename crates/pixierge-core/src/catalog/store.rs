//! Opening, versioning, integrity checking and explicit rebuild of the store.
//!
//! The store is deliberately conservative: a damaged file is never deleted,
//! truncated or rewritten. `rebuild` renames it to a timestamped copy (and
//! verifies the rename) before a fresh v1 store is created.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags};

use super::error::store_error_from_sql;
use super::payload::StoreStatus;
use super::schema::{self, MIGRATIONS};
use super::timefmt;
use super::CatalogError;

const BUSY_TIMEOUT: Duration = Duration::from_millis(5_000);

/// The observable state of the store, decided once at open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreState {
    Ready { schema_version: i64 },
    Corrupt { detail: String },
    VersionUnsupported { found: i64 },
    Unavailable { detail: String },
}

pub struct CatalogStore {
    path: PathBuf,
    state: StoreState,
    connection: Option<Connection>,
    reopenable: bool,
}

impl CatalogStore {
    /// Open or create a store. Never panics and never fails: an unusable store
    /// is represented by its state so `catalog_status` can still answer.
    pub fn open(path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        match Self::connect(&path) {
            Ok(connection) => Self {
                path,
                state: StoreState::Ready {
                    schema_version: schema::CURRENT_SCHEMA_VERSION,
                },
                connection: Some(connection),
                reopenable: true,
            },
            Err(state) => Self {
                path,
                state,
                connection: None,
                reopenable: true,
            },
        }
    }

    /// A store that cannot be reopened from this process, such as one whose
    /// application data directory could not be prepared at startup.
    pub fn unavailable(path: impl Into<PathBuf>, detail: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            state: StoreState::Unavailable {
                detail: detail.into(),
            },
            connection: None,
            reopenable: false,
        }
    }

    /// Retry the open once. A newer schema, a damaged file and an unprepared
    /// startup directory are not silently reclassified by this call.
    pub fn reopen(&mut self) {
        if !self.reopenable || matches!(self.state, StoreState::Ready { .. }) {
            return;
        }
        match Self::connect(&self.path) {
            Ok(connection) => {
                self.state = StoreState::Ready {
                    schema_version: schema::CURRENT_SCHEMA_VERSION,
                };
                self.connection = Some(connection);
            }
            Err(state) => {
                self.state = state;
                self.connection = None;
            }
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn state(&self) -> &StoreState {
        &self.state
    }

    /// Health for `catalog_status`; total, because it describes a state.
    pub fn status(&self) -> StoreStatus {
        match &self.state {
            StoreState::Ready { schema_version } => StoreStatus::ready(*schema_version),
            StoreState::Corrupt { detail } => StoreStatus::corrupt(detail.clone()),
            StoreState::VersionUnsupported { .. } => StoreStatus::version_unsupported(),
            StoreState::Unavailable { detail } => StoreStatus::unavailable(detail.clone()),
        }
    }

    /// Rebuild eligibility: only a corrupt store may be rebuilt, and a newer
    /// schema is always refused.
    pub fn rebuild_allowed(&self) -> bool {
        matches!(self.state, StoreState::Corrupt { .. })
    }

    pub fn connection(&self) -> Result<&Connection, CatalogError> {
        match (&self.state, &self.connection) {
            (StoreState::Ready { .. }, Some(connection)) => Ok(connection),
            _ => Err(self.state_error()),
        }
    }

    pub fn connection_mut(&mut self) -> Result<&mut Connection, CatalogError> {
        if !matches!(self.state, StoreState::Ready { .. }) {
            return Err(self.state_error());
        }
        match self.connection.as_mut() {
            Some(connection) => Ok(connection),
            None => Err(CatalogError::StoreUnavailable {
                detail: "the catalog connection is unavailable".to_owned(),
            }),
        }
    }

    fn state_error(&self) -> CatalogError {
        match &self.state {
            StoreState::Corrupt { detail } => CatalogError::StoreCorrupt {
                detail: detail.clone(),
            },
            StoreState::VersionUnsupported { found } => {
                CatalogError::StoreVersionUnsupported { found: *found }
            }
            StoreState::Unavailable { detail } => CatalogError::StoreUnavailable {
                detail: detail.clone(),
            },
            StoreState::Ready { .. } => CatalogError::StoreUnavailable {
                detail: "the catalog connection is unavailable".to_owned(),
            },
        }
    }

    /// Preserve the damaged file and create a fresh v1 store in its place.
    /// Returns the backup file name. Files on disk outside the store are
    /// never touched.
    pub fn rebuild(&mut self) -> Result<String, CatalogError> {
        match &self.state {
            StoreState::Corrupt { .. } => {}
            StoreState::VersionUnsupported { found } => {
                return Err(CatalogError::StoreVersionUnsupported { found: *found })
            }
            StoreState::Ready { .. } => return Err(CatalogError::InvalidRequest),
            StoreState::Unavailable { detail } => {
                return Err(CatalogError::StoreUnavailable {
                    detail: detail.clone(),
                })
            }
        }

        // A missing main file with surviving sidecars is the orphan case: it is
        // classified corrupt, and rebuild must be able to preserve those files
        // without metadata for the database that no longer exists.
        let main_exists = self.path.exists();
        let original_size = if main_exists {
            Some(
                fs::metadata(&self.path)
                    .map_err(|error| unavailable(&error))?
                    .len(),
            )
        } else {
            None
        };
        // Allocate the preserved name atomically: an exclusive create claims the
        // next free stem, so two rebuilds in one second can never overwrite each
        // other. The claim is replaced by the renamed database, or removed when
        // only orphaned sidecars survived.
        let backup = match allocate_backup_path(&self.path) {
            Ok(path) => path,
            Err(error) => {
                self.fail_preservation(error.to_string());
                return Err(unavailable(&error));
            }
        };
        let backup_name = backup
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
            .to_owned();

        // Close the handle before touching the directory entries.
        self.connection = None;

        // Move the sidecars first so a failure to move the database itself can
        // be undone, and so no stale WAL can attach to the new file.
        let mut sidecars: Vec<(PathBuf, PathBuf, u64)> = Vec::new();
        for suffix in ["-wal", "-shm"] {
            let from = sidecar_path(&self.path, suffix);
            if !from.exists() {
                continue;
            }
            let size = match fs::metadata(&from) {
                Ok(metadata) => metadata.len(),
                Err(error) => {
                    restore_sidecars(&sidecars);
                    discard_claim(&backup);
                    self.fail_preservation(error.to_string());
                    return Err(unavailable(&error));
                }
            };
            let to = sidecar_path(&backup, suffix);
            if let Err(error) = fs::rename(&from, &to) {
                restore_sidecars(&sidecars);
                discard_claim(&backup);
                self.fail_preservation(error.to_string());
                return Err(unavailable(&error));
            }
            if fs::metadata(&to).ok().map(|metadata| metadata.len()) != Some(size) {
                let _ = fs::rename(&to, &from);
                restore_sidecars(&sidecars);
                discard_claim(&backup);
                self.fail_preservation("the damaged sidecar could not be preserved".to_owned());
                return Err(CatalogError::StoreUnavailable {
                    detail: "the damaged sidecar could not be preserved".to_owned(),
                });
            }
            sidecars.push((from, to, size));
        }

        if main_exists {
            // Replaces the claim atomically with the damaged database.
            if let Err(error) = fs::rename(&self.path, &backup) {
                restore_sidecars(&sidecars);
                discard_claim(&backup);
                self.fail_preservation(error.to_string());
                return Err(unavailable(&error));
            }
            // Verify the rename before anything is created.
            let preserved = fs::metadata(&backup).ok();
            if preserved.as_ref().map(fs::Metadata::len) != original_size || self.path.exists() {
                let _ = fs::rename(&backup, &self.path);
                restore_sidecars(&sidecars);
                self.fail_preservation("the damaged store could not be preserved".to_owned());
                return Err(CatalogError::StoreUnavailable {
                    detail: "the damaged store could not be preserved".to_owned(),
                });
            }
        } else {
            if sidecars.is_empty() {
                // No file and no sidecar: nothing was preserved, so do not
                // pretend the store was rebuilt.
                discard_claim(&backup);
                self.fail_preservation("the store has no file or sidecar to preserve".to_owned());
                return Err(CatalogError::StoreUnavailable {
                    detail: "the store has no file or sidecar to preserve".to_owned(),
                });
            }
            // Only sidecars were preserved; the stem itself must not be left as
            // an empty database that looks like data.
            if let Err(error) = fs::remove_file(&backup) {
                restore_sidecars(&sidecars);
                discard_claim(&backup);
                self.fail_preservation(error.to_string());
                return Err(unavailable(&error));
            }
        }

        match Self::connect(&self.path) {
            Ok(connection) => {
                self.state = StoreState::Ready {
                    schema_version: schema::CURRENT_SCHEMA_VERSION,
                };
                self.connection = Some(connection);
                Ok(backup_name)
            }
            Err(state) => {
                self.state = state;
                Err(self.state_error())
            }
        }
    }

    fn fail_preservation(&mut self, detail: String) {
        self.state = StoreState::Unavailable { detail };
    }

    fn connect(path: &Path) -> Result<Connection, StoreState> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|error| StoreState::Unavailable {
                    detail: error.to_string(),
                })?;
            }
        }

        if !path.exists() {
            // Deleting the database while a sidecar remains leaves an
            // inconsistent store; treat it as corrupt rather than guessing.
            for suffix in ["-wal", "-shm"] {
                if sidecar_path(path, suffix).exists() {
                    return Err(StoreState::Corrupt {
                        detail: "The library store is incomplete: a sidecar file exists without the catalog file."
                            .to_owned(),
                    });
                }
            }
        }

        let mut connection = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|error| classify(&error))?;

        connection
            .busy_timeout(BUSY_TIMEOUT)
            .map_err(|error| classify(&error))?;
        // Connection-local; must be set before any transaction.
        connection
            .execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|error| classify(&error))?;

        let version = schema::user_version(&connection).map_err(|error| classify(&error))?;
        if version > schema::CURRENT_SCHEMA_VERSION {
            // No write has happened yet; the handle is dropped on return.
            return Err(StoreState::VersionUnsupported { found: version });
        }

        if version == 0 {
            let tables = schema::table_count(&connection).map_err(|error| classify(&error))?;
            if tables > 0 {
                return Err(StoreState::Corrupt {
                    detail: "The library store has tables but no schema version.".to_owned(),
                });
            }
            schema::apply_migrations(&mut connection, MIGRATIONS)
                .map_err(|error| classify(&error))?;
        } else {
            let check: String = connection
                .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
                .map_err(|error| classify(&error))?;
            if check != "ok" {
                return Err(StoreState::Corrupt {
                    detail: "The library store failed its integrity check at startup.".to_owned(),
                });
            }
            let missing = schema::missing_tables(&connection).map_err(|error| classify(&error))?;
            if !missing.is_empty() {
                return Err(StoreState::Corrupt {
                    detail: format!(
                        "The library store is missing required tables: {}.",
                        missing.join(", ")
                    ),
                });
            }
        }

        let journal_mode: String = connection
            .pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))
            .map_err(|error| classify(&error))?;
        if !journal_mode.eq_ignore_ascii_case("wal") {
            return Err(StoreState::Unavailable {
                detail: format!(
                    "Could not enable write-ahead logging (journal_mode={journal_mode})."
                ),
            });
        }
        connection
            .pragma_update(None, "synchronous", "NORMAL")
            .map_err(|error| classify(&error))?;

        mark_interrupted_runs(&mut connection).map_err(|error| classify(&error))?;
        Ok(connection)
    }
}

/// Every `running` scan becomes `interrupted` on the next open. The owning
/// source is moved to `interrupted` only when that run is still the source's
/// latest by id, so a newer completed run's state is never overwritten by the
/// sweep. Rows whose own `scan_state` says `running` without a running run are
/// left alone: the run history is the authority. The app is single-instance, so
/// a surviving `running` row cannot have a live writer.
fn mark_interrupted_runs(connection: &mut Connection) -> rusqlite::Result<()> {
    let runs: Vec<(i64, i64)> = {
        let mut statement =
            connection.prepare("SELECT id, source_id FROM scan_runs WHERE state = 'running'")?;
        let mapped = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    if runs.is_empty() {
        return Ok(());
    }
    let now = timefmt::now();
    let transaction = connection.transaction()?;
    for (run_id, source_id) in runs {
        transaction.execute(
            "UPDATE scan_runs SET state = 'interrupted', finished_at = ?1 \
             WHERE id = ?2 AND state = 'running'",
            params![now, run_id],
        )?;
        // Ordering by the monotonic run id: a clock change cannot make an older
        // run look newer than the one that completed.
        transaction.execute(
            "UPDATE sources SET scan_state = 'interrupted' \
             WHERE id = ?1 AND (SELECT id FROM scan_runs WHERE source_id = ?1 \
                                ORDER BY id DESC LIMIT 1) = ?2",
            params![source_id, run_id],
        )?;
    }
    transaction.commit()
}

fn classify(error: &rusqlite::Error) -> StoreState {
    match store_error_from_sql(error) {
        CatalogError::StoreCorrupt { detail } => StoreState::Corrupt {
            detail: format!("The library store is not a readable SQLite database. ({detail})"),
        },
        CatalogError::StoreUnavailable { detail } => StoreState::Unavailable { detail },
        other => StoreState::Unavailable {
            detail: other.to_string(),
        },
    }
}

fn unavailable(error: &std::io::Error) -> CatalogError {
    CatalogError::StoreUnavailable {
        detail: error.to_string(),
    }
}

fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Allocate the next corrupt-backup name atomically. The exclusive create is
/// the claim, so a name is never handed out twice and never checked-then-used.
fn allocate_backup_path(path: &Path) -> std::io::Result<PathBuf> {
    allocate_backup_path_with_stamp(path, &timefmt::file_stamp())
}

/// Deterministic core of [`allocate_backup_path`], with the timestamp injected
/// so tests can force same-second collisions.
fn allocate_backup_path_with_stamp(path: &Path, stamp: &str) -> std::io::Result<PathBuf> {
    for attempt in 0..1000 {
        let candidate = backup_candidate(path, stamp, attempt);
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(_) => {
                // An orphan preservation leaves sidecars without a database
                // under the same stem. We hold the claim, so release it and
                // move to the next name.
                if sidecar_path(&candidate, "-wal").exists()
                    || sidecar_path(&candidate, "-shm").exists()
                {
                    let _ = fs::remove_file(&candidate);
                    continue;
                }
                return Ok(candidate);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "no unused backup name within 1000 attempts",
    ))
}

fn backup_candidate(path: &Path, stamp: &str, attempt: u32) -> PathBuf {
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| "catalog".to_owned());
    let name = if attempt == 0 {
        format!("{stem}.corrupt-{stamp}.sqlite3")
    } else {
        format!("{stem}.corrupt-{stamp}-{attempt}.sqlite3")
    };
    path.with_file_name(name)
}

fn discard_claim(backup: &Path) {
    let _ = fs::remove_file(backup);
}

fn restore_sidecars(sidecars: &[(PathBuf, PathBuf, u64)]) {
    for (from, to, _) in sidecars.iter().rev() {
        let _ = fs::rename(to, from);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let base = std::env::temp_dir().canonicalize().expect("temp dir");
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or_default();
            let path = base.join(format!(
                "pixierge-store-{label}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Fixed timestamp: the same-second case is forced, so this fails if the
    /// allocator ever goes back to returning an unclaimed, non-existent name.
    #[test]
    fn backup_allocation_claims_a_distinct_name_per_call() {
        let scratch = Scratch::new("allocate");
        let store = scratch.path().join("catalog.sqlite3");
        let stamp = "2026-12-11T09-40-02Z";

        let first = allocate_backup_path_with_stamp(&store, stamp).unwrap();
        assert!(
            first.exists(),
            "the exclusive create must claim the allocated name"
        );
        fs::write(&first, b"preserved").unwrap();

        let second = allocate_backup_path_with_stamp(&store, stamp).unwrap();
        assert_ne!(first, second);
        assert!(second.exists());
        assert_eq!(
            fs::read(&first).unwrap(),
            b"preserved",
            "an earlier claim is never overwritten"
        );

        let third = allocate_backup_path_with_stamp(&store, stamp).unwrap();
        assert_ne!(third, first);
        assert_ne!(third, second);
        assert!(third.exists());
    }

    #[test]
    fn backup_allocation_never_reuses_a_stem_of_preserved_sidecars() {
        let scratch = Scratch::new("sidecars");
        let store = scratch.path().join("catalog.sqlite3");
        let stamp = "2026-12-11T09-40-02Z";
        let base = backup_candidate(&store, stamp, 0);
        fs::write(sidecar_path(&base, "-wal"), b"orphan-wal").unwrap();

        let allocated = allocate_backup_path_with_stamp(&store, stamp).unwrap();
        assert_ne!(allocated, base);
        assert!(allocated.exists());
        assert_eq!(
            fs::read(sidecar_path(&base, "-wal")).unwrap(),
            b"orphan-wal",
            "the preserved sidecar stem is left alone"
        );
    }

    #[test]
    fn reopen_recovers_a_file_failure_but_not_an_unprepared_startup() {
        let scratch = Scratch::new("reopen");
        let blocker = scratch.path().join("later");
        fs::write(&blocker, b"not a directory").unwrap();
        let missing = blocker.join("catalog.sqlite3");
        let mut store = CatalogStore::open(&missing);
        assert!(matches!(store.state(), StoreState::Unavailable { .. }));
        fs::remove_file(&blocker).unwrap();
        fs::create_dir_all(&blocker).unwrap();
        store.reopen();
        assert!(matches!(store.state(), StoreState::Ready { .. }));

        let mut blocked =
            CatalogStore::unavailable(scratch.path().join("catalog.sqlite3"), "no app data");
        blocked.reopen();
        match blocked.state() {
            StoreState::Unavailable { detail } => assert_eq!(detail, "no app data"),
            other => panic!("unexpected state {other:?}"),
        }
    }
}

//! Schema v1 as approved in PX-02-S01, and the ordered migration machinery.
//!
//! A migration step is one transaction: its SQL and the `user_version` bump
//! commit together or not at all. Absent → v1 uses the same path, so a failed
//! create leaves the file as it was.

use rusqlite::Connection;

pub const CURRENT_SCHEMA_VERSION: i64 = 1;

pub struct Migration {
    pub version: i64,
    pub sql: &'static str,
}

pub const SCHEMA_V1: &str = r#"
CREATE TABLE sources (
    id INTEGER PRIMARY KEY,
    uuid TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 255),
    root_path TEXT NOT NULL,
    path_fold TEXT NOT NULL UNIQUE,
    volume_id INTEGER NOT NULL,
    dir_ino INTEGER NOT NULL,
    availability TEXT NOT NULL DEFAULT 'unknown'
        CHECK (availability IN ('available', 'missing', 'denied', 'unknown')),
    scan_state TEXT NOT NULL DEFAULT 'idle'
        CHECK (scan_state IN ('idle', 'running', 'completed', 'partial', 'cancelled', 'interrupted', 'failed')),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    registered_at TEXT NOT NULL,
    last_probe_at TEXT
);

CREATE TABLE folders (
    id INTEGER PRIMARY KEY,
    uuid TEXT NOT NULL UNIQUE,
    source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    name_fold TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    depth INTEGER NOT NULL CHECK (depth >= 0),
    created_at TEXT NOT NULL
);

CREATE TABLE scan_runs (
    id INTEGER PRIMARY KEY,
    uuid TEXT NOT NULL UNIQUE,
    source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    state TEXT NOT NULL
        CHECK (state IN ('running', 'completed', 'partial', 'cancelled', 'interrupted', 'failed')),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    folders_seen INTEGER NOT NULL DEFAULT 0 CHECK (folders_seen >= 0),
    items_seen INTEGER NOT NULL DEFAULT 0 CHECK (items_seen >= 0),
    items_added INTEGER NOT NULL DEFAULT 0 CHECK (items_added >= 0),
    error_code TEXT
);

CREATE TABLE items (
    id INTEGER PRIMARY KEY,
    uuid TEXT NOT NULL UNIQUE,
    source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    name_fold TEXT NOT NULL,
    extension TEXT NOT NULL CHECK (extension IN (
        'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic', 'heif', 'tif', 'tiff', 'bmp',
        'dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'raf', 'rw2', 'rwl', 'srw', 'pef'
    )),
    byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
    modified_ns INTEGER NOT NULL,
    pixel_width INTEGER CHECK (pixel_width > 0),
    pixel_height INTEGER CHECK (pixel_height > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_scan_id INTEGER REFERENCES scan_runs(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX ux_sources_path_fold ON sources (path_fold);
CREATE UNIQUE INDEX ux_folders_parent_name ON folders (source_id, parent_id, name);
CREATE UNIQUE INDEX ux_folders_root ON folders (source_id) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX ux_folders_relative_path ON folders (source_id, relative_path);
CREATE INDEX ix_folders_parent_fold ON folders (source_id, parent_id, name_fold, id);
CREATE UNIQUE INDEX ux_items_folder_name ON items (folder_id, name);
CREATE INDEX ix_items_folder_fold ON items (folder_id, name_fold, id);
CREATE INDEX ix_items_source_folder ON items (source_id, folder_id);
CREATE INDEX ix_items_name_fold ON items (name_fold, id);
CREATE INDEX ix_scan_runs_source_started ON scan_runs (source_id, started_at DESC);
"#;

/// Ordered steps. Index 0 migrates an empty store to v1.
pub const MIGRATIONS: &[Migration] = &[Migration {
    version: 1,
    sql: SCHEMA_V1,
}];

pub const TABLES: &[&str] = &["sources", "folders", "scan_runs", "items"];

pub fn user_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
}

pub fn table_count(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        [],
        |row| row.get(0),
    )
}

pub fn missing_tables(conn: &Connection) -> rusqlite::Result<Vec<&'static str>> {
    let mut missing = Vec::new();
    for table in TABLES {
        let exists: i64 = conn.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )?;
        if exists == 0 {
            missing.push(*table);
        }
    }
    Ok(missing)
}

/// Apply every step newer than the current `user_version`, one transaction per
/// step. A failing step rolls back and leaves the store at its previous
/// version. Returns the resulting version.
pub fn apply_migrations(conn: &mut Connection, steps: &[Migration]) -> rusqlite::Result<i64> {
    let mut version = user_version(conn)?;
    let mut previous = i64::MIN;
    for step in steps {
        assert!(
            step.version > previous,
            "migration steps must be strictly ordered"
        );
        previous = step.version;
        if step.version <= version {
            continue;
        }
        let transaction = conn.transaction()?;
        transaction.execute_batch(step.sql)?;
        transaction.pragma_update(None, "user_version", step.version)?;
        transaction.commit()?;
        version = step.version;
    }
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_migrations_are_ordered_and_start_at_one() {
        assert_eq!(MIGRATIONS.first().map(|step| step.version), Some(1));
        assert_eq!(
            MIGRATIONS.last().map(|step| step.version),
            Some(CURRENT_SCHEMA_VERSION)
        );
    }
}

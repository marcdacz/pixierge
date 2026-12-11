#![allow(dead_code)]

//! Shared helpers for the catalog integration tests. Every store and fixture
//! lives under a fresh temporary directory and is removed on drop.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use pixierge_core::catalog::fold;
use rusqlite::{params, Connection};

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub const FIXED_MODIFIED_NS: i64 = 1_797_021_287_000_000_000;
pub const FIXED_MODIFIED_AT: &str = "2026-12-11T20:34:47Z";

pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(label: &str) -> Self {
        let base = std::env::temp_dir()
            .canonicalize()
            .expect("temporary directory resolves");
        let sequence = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = base.join(format!(
            "pixierge-catalog-{label}-{}-{sequence}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create temporary directory");
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn store_path(&self) -> PathBuf {
        self.path.join("catalog.sqlite3")
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

pub fn new_uuid() -> String {
    uuid::Uuid::now_v7().to_string()
}

/// Fixture 01 from the approved plan: nesting, an empty folder, an accented
/// name and an unsupported file. No bytes are decoded by T01; the files exist
/// so registration and probes run against a realistic tree.
pub fn create_pictures(root: &Path) -> PathBuf {
    let pictures = root.join("Pictures");
    std::fs::create_dir_all(pictures.join("Sub")).unwrap();
    std::fs::create_dir_all(pictures.join("Empty")).unwrap();
    std::fs::create_dir_all(pictures.join("Café")).unwrap();
    std::fs::write(pictures.join("one.jpg"), vec![0u8; 20480]).unwrap();
    std::fs::write(pictures.join("broken.jpg"), vec![0u8; 17]).unwrap();
    std::fs::write(pictures.join("notes.txt"), b"text").unwrap();
    std::fs::write(pictures.join("capture.dng"), vec![0u8; 40000]).unwrap();
    std::fs::write(pictures.join("photo.heic"), vec![0u8; 18000]).unwrap();
    std::fs::write(pictures.join("scan.tiff"), vec![0u8; 22000]).unwrap();
    std::fs::write(pictures.join("icon.svg"), b"<svg/>").unwrap();
    std::fs::write(pictures.join("clip.mp4"), b"video").unwrap();
    std::fs::write(pictures.join("README"), b"no extension").unwrap();
    std::fs::write(pictures.join("._one.jpg"), b"appledouble").unwrap();
    std::fs::write(pictures.join("Sub").join("one.jpg"), vec![0u8; 20480]).unwrap();
    std::fs::write(pictures.join("Sub").join("two.png"), vec![0u8; 8192]).unwrap();
    std::fs::write(pictures.join("Café").join("café.jpg"), vec![0u8; 4096]).unwrap();
    pictures
}

pub fn create_books(root: &Path) -> PathBuf {
    let books = root.join("Books");
    std::fs::create_dir_all(&books).unwrap();
    std::fs::write(books.join("cover.jpg"), vec![0u8; 12288]).unwrap();
    std::fs::write(books.join("map.png"), vec![0u8; 30000]).unwrap();
    books
}

pub fn insert_folder(
    conn: &Connection,
    source_uuid: &str,
    parent_uuid: Option<&str>,
    name: &str,
    relative_path: &str,
    depth: i64,
) -> String {
    let source_id: i64 = conn
        .query_row(
            "SELECT id FROM sources WHERE uuid = ?1",
            [source_uuid],
            |row| row.get(0),
        )
        .expect("source exists");
    let parent_id: Option<i64> = match parent_uuid {
        Some(uuid) => Some(
            conn.query_row("SELECT id FROM folders WHERE uuid = ?1", [uuid], |row| {
                row.get(0)
            })
            .expect("parent folder exists"),
        ),
        // A top-level folder hangs off the source root, which registration
        // always creates.
        None => Some(
            conn.query_row(
                "SELECT id FROM folders WHERE source_id = ?1 AND parent_id IS NULL",
                [source_id],
                |row| row.get(0),
            )
            .expect("root folder exists"),
        ),
    };
    let uuid = new_uuid();
    conn.execute(
        "INSERT INTO folders \
         (uuid, source_id, parent_id, name, name_fold, relative_path, depth, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '2026-12-11T00:00:00Z')",
        params![
            uuid,
            source_id,
            parent_id,
            name,
            fold::fold(name),
            relative_path,
            depth
        ],
    )
    .expect("insert folder");
    uuid
}

pub fn insert_item(
    conn: &Connection,
    source_uuid: &str,
    folder_uuid: &str,
    name: &str,
    extension: &str,
    byte_size: i64,
) -> String {
    let (source_id, folder_id): (i64, i64) = conn
        .query_row(
            "SELECT s.id, f.id FROM sources s, folders f WHERE s.uuid = ?1 AND f.uuid = ?2",
            params![source_uuid, folder_uuid],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("source and folder exist");
    let uuid = new_uuid();
    conn.execute(
        "INSERT INTO items \
         (uuid, source_id, folder_id, name, name_fold, extension, byte_size, modified_ns, \
          created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')",
        params![
            uuid,
            source_id,
            folder_id,
            name,
            fold::fold(name),
            extension,
            byte_size,
            FIXED_MODIFIED_NS
        ],
    )
    .expect("insert item");
    uuid
}

/// Simulate a committed write batch, which is what makes a page cursor stale.
pub fn bump_revision(conn: &Connection, source_uuid: &str) {
    conn.execute(
        "UPDATE sources SET revision = revision + 1 WHERE uuid = ?1",
        [source_uuid],
    )
    .expect("bump revision");
}

pub fn remove_sidecars(store_path: &Path) {
    for suffix in ["-wal", "-shm"] {
        let path = sidecar(store_path, suffix);
        if path.exists() {
            std::fs::remove_file(path).unwrap();
        }
    }
}

pub fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Overwrite the SQLite header and return the damaged bytes. Callers close the
/// store and remove sidecars first so the file is a self-contained fixture.
pub fn corrupt_database(path: &Path) -> Vec<u8> {
    let mut bytes = std::fs::read(path).unwrap();
    bytes[..32].fill(0xff);
    std::fs::write(path, &bytes).unwrap();
    bytes
}

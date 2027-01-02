//! PX-02-T02 integration tests: a real scan over synthetic fixtures.
//!
//! Every fixture is created under a fresh temporary directory and removed on
//! drop. No real user data and no application data directory is touched.

mod support;

use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use pixierge_core::catalog::payload::{ScanEvent, ScanOutcome};
use pixierge_core::catalog::CatalogService;
use rusqlite::Connection;
use serde_json::json;
use support::{create_books, create_pictures, TempDir};

/// The 256-level loop guard holds one directory descriptor per level. Raise
/// this test process's soft limit when the host starts conservatively, so the
/// guard is what stops the chain rather than `EMFILE`.
fn ensure_descriptor_headroom() {
    // SAFETY: getrlimit/setrlimit only adjust this process's own limits.
    unsafe {
        let mut limit: libc::rlimit = std::mem::zeroed();
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 {
            let want = 1024_u64.min(limit.rlim_max);
            if limit.rlim_cur < want {
                limit.rlim_cur = want;
                libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
            }
        }
    }
}

/// A short-rooted scratch directory under `/private/tmp`. Deep fixtures must
/// not be created through absolute paths longer than `PATH_MAX`; using a short
/// root keeps creation, inspection and cleanup inside the OS limit while the
/// scan itself stays descriptor-relative.
struct ShortScratch {
    path: PathBuf,
}

static SHORT_COUNTER: AtomicU64 = AtomicU64::new(0);

impl ShortScratch {
    fn new(label: &str) -> Self {
        let sequence = SHORT_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = PathBuf::from("/private/tmp")
            .join(format!("px-t02-{}-{sequence}-{label}", std::process::id()));
        std::fs::create_dir_all(&path).expect("create short scratch directory");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ShortScratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

// ---------------------------------------------------------------- harness ---

fn register(service: &CatalogService, root: &Path, display_name: &str) -> String {
    let request = json!({
        "documentToken": service.document_token(),
        "rootPath": root.to_str().unwrap(),
        "displayName": display_name,
    });
    service
        .ensure_source(&request)
        .expect("registration succeeds")
        .source
        .id
}

fn scan(
    service: &CatalogService,
    source_id: &str,
    batch_size: Option<u32>,
) -> (ScanOutcome, Vec<ScanEvent>) {
    let mut events = Vec::new();
    let mut request = json!({
        "documentToken": service.document_token(),
        "sourceId": source_id,
    });
    if let Some(size) = batch_size {
        request["batchSize"] = json!(size);
    }
    let outcome = service
        .scan_source(&request, &mut |event| events.push(event.clone()))
        .expect("scan returns a terminal result");
    (outcome, events)
}

fn open_db(temp: &TempDir) -> Connection {
    let connection = Connection::open(temp.store_path()).expect("open catalog read-only handle");
    connection
        .busy_timeout(Duration::from_secs(5))
        .expect("busy timeout");
    connection
}

struct RunRow {
    uuid: String,
    state: String,
    folders_seen: i64,
    items_seen: i64,
    items_added: i64,
    error_code: Option<String>,
    finished_at: Option<String>,
}

fn latest_run(connection: &Connection, source_id: &str) -> RunRow {
    connection
        .query_row(
            "SELECT r.uuid, r.state, r.folders_seen, r.items_seen, r.items_added, r.error_code, \
                    r.finished_at \
             FROM scan_runs r JOIN sources s ON s.id = r.source_id \
             WHERE s.uuid = ?1 ORDER BY r.id DESC LIMIT 1",
            [source_id],
            |row| {
                Ok(RunRow {
                    uuid: row.get(0)?,
                    state: row.get(1)?,
                    folders_seen: row.get(2)?,
                    items_seen: row.get(3)?,
                    items_added: row.get(4)?,
                    error_code: row.get(5)?,
                    finished_at: row.get(6)?,
                })
            },
        )
        .expect("a run row exists")
}

fn run_by_uuid(connection: &Connection, run_uuid: &str) -> RunRow {
    connection
        .query_row(
            "SELECT uuid, state, folders_seen, items_seen, items_added, error_code, finished_at \
             FROM scan_runs WHERE uuid = ?1",
            [run_uuid],
            |row| {
                Ok(RunRow {
                    uuid: row.get(0)?,
                    state: row.get(1)?,
                    folders_seen: row.get(2)?,
                    items_seen: row.get(3)?,
                    items_added: row.get(4)?,
                    error_code: row.get(5)?,
                    finished_at: row.get(6)?,
                })
            },
        )
        .expect("run row exists")
}

fn source_scan_state(connection: &Connection, source_id: &str) -> (String, i64) {
    connection
        .query_row(
            "SELECT scan_state, revision FROM sources WHERE uuid = ?1",
            [source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("source row exists")
}

/// `(name, relative_path of the containing folder, item uuid, extension)`
fn items(connection: &Connection, source_id: &str) -> Vec<(String, String, String, String)> {
    let mut statement = connection
        .prepare(
            "SELECT i.name, f.relative_path, i.uuid, i.extension \
             FROM items i JOIN folders f ON f.id = i.folder_id \
             JOIN sources s ON s.id = i.source_id \
             WHERE s.uuid = ?1 ORDER BY f.relative_path, i.name",
        )
        .expect("prepare items query");
    let rows = statement
        .query_map([source_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .expect("query items");
    rows.collect::<Result<Vec<_>, _>>().expect("collect items")
}

/// `(name, relative_path, depth, own uuid, parent uuid)`
fn folders(
    connection: &Connection,
    source_id: &str,
) -> Vec<(String, String, i64, String, Option<String>)> {
    let mut statement = connection
        .prepare(
            "SELECT f.name, f.relative_path, f.depth, f.uuid, p.uuid \
             FROM folders f JOIN sources s ON s.id = f.source_id \
             LEFT JOIN folders p ON p.id = f.parent_id \
             WHERE s.uuid = ?1 ORDER BY f.relative_path",
        )
        .expect("prepare folders query");
    let rows = statement
        .query_map([source_id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })
        .expect("query folders");
    rows.collect::<Result<Vec<_>, _>>()
        .expect("collect folders")
}

fn item_count(connection: &Connection, source_id: &str) -> i64 {
    connection
        .query_row(
            "SELECT count(*) FROM items i JOIN sources s ON s.id = i.source_id WHERE s.uuid = ?1",
            [source_id],
            |row| row.get(0),
        )
        .expect("count items")
}

/// One folder with `per_folder` PNG files under a single subdirectory.
fn create_bulk(root: &Path, per_folder: usize) -> PathBuf {
    let bulk = root.join("Bulk");
    let folder = bulk.join("Set-000");
    std::fs::create_dir_all(&folder).unwrap();
    for index in 0..per_folder {
        std::fs::write(folder.join(format!("img-{index:04}.png")), b"x").unwrap();
    }
    bulk
}

fn create_layout(root: &Path, folders: usize, per_folder: usize) -> PathBuf {
    let bulk = root.join("Layout");
    for folder_index in 0..folders {
        let folder = bulk.join(format!("Set-{folder_index:03}"));
        std::fs::create_dir_all(&folder).unwrap();
        for index in 0..per_folder {
            std::fs::write(folder.join(format!("img-{index:04}.png")), b"x").unwrap();
        }
    }
    bulk
}

/// A single nested chain whose directory names are produced by `name`.
fn create_chain(root: &Path, depth: usize, name: impl Fn(usize) -> String) -> PathBuf {
    let mut path = root.join("Chain");
    std::fs::create_dir_all(&path).unwrap();
    for level in 0..depth {
        path = path.join(name(level));
        std::fs::create_dir_all(&path).unwrap();
    }
    std::fs::write(path.join("bottom.jpg"), b"x").unwrap();
    root.join("Chain")
}

/// The directory at `depth` levels below a chain root.
fn chain_path(chain: &Path, depth: usize, name: impl Fn(usize) -> String) -> PathBuf {
    let mut path = chain.to_path_buf();
    for level in 0..depth {
        path = path.join(name(level));
    }
    path
}

/// `root/Deep/level-00/.../level-{(depth-1)}/bottom.jpg`; the returned depth is
/// the depth of `bottom.jpg` relative to the source root.
fn create_deep(root: &Path, depth: usize) -> PathBuf {
    let mut path = root.join("Deep");
    std::fs::create_dir_all(&path).unwrap();
    for level in 0..depth {
        path = path.join(format!("level-{level:02}"));
        std::fs::create_dir_all(&path).unwrap();
    }
    std::fs::write(path.join("bottom.jpg"), b"x").unwrap();
    root.join("Deep")
}

// ------------------------------------------------------------------ AC01 ---

#[test]
fn scan_source_nested_tree_with_duplicate_names_preserves_parentage() {
    let temp = TempDir::new("scan-nested");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");

    let (outcome, events) = scan(&service, &source, None);
    assert_eq!(outcome.state, "completed");
    assert_eq!(outcome.folders_seen, 4, "root, Sub, Empty and Café");
    assert_eq!(
        outcome.items_seen, 12,
        "regular files that reached classification"
    );
    assert_eq!(outcome.items_added, 8, "indexed images");
    assert_eq!(outcome.skipped, 4, "notes.txt, icon.svg, clip.mp4, README");
    assert_eq!(outcome.revision, 2, "one committed batch");
    assert!(!events.is_empty());

    let connection = open_db(&temp);
    let folders = folders(&connection, &source);
    assert_eq!(folders.len(), 4, "no folder row for the skipped metadata");
    let root = folders
        .iter()
        .find(|(_, path, _, _, _)| path.is_empty())
        .expect("root folder has an empty relative path");
    assert_eq!(root.0, "Pictures", "root folder keeps the display name");
    assert_eq!(root.2, 0, "root is depth 0");
    assert!(root.4.is_none(), "root has no parent");
    for (name, path, depth, _, parent) in &folders {
        if path.is_empty() {
            continue;
        }
        assert_eq!(*depth, 1, "{name} is one level below the root");
        assert_eq!(
            parent.as_deref(),
            Some(root.3.as_str()),
            "{name} must point at the root folder, not be orphaned"
        );
        assert_eq!(path, name, "a top-level folder's relative path is its name");
    }
    let mut names: Vec<&str> = folders
        .iter()
        .map(|(name, _, _, _, _)| name.as_str())
        .collect();
    names.sort();
    assert_eq!(names, vec!["Café", "Empty", "Pictures", "Sub"]);

    let items = items(&connection, &source);
    assert_eq!(items.len(), 8);
    // Full mapping, not a spot check: every image must sit under its real
    // parent, so moving any one of them to the wrong folder fails.
    let mut mapping: Vec<(String, String)> = items
        .iter()
        .map(|(name, path, _, _)| (name.clone(), path.clone()))
        .collect();
    mapping.sort();
    let mut expected: Vec<(String, String)> = vec![
        ("broken.jpg".into(), "".into()),
        ("capture.dng".into(), "".into()),
        ("one.jpg".into(), "".into()),
        ("photo.heic".into(), "".into()),
        ("scan.tiff".into(), "".into()),
        ("one.jpg".into(), "Sub".into()),
        ("two.png".into(), "Sub".into()),
        ("café.jpg".into(), "Café".into()),
    ];
    expected.sort();
    assert_eq!(mapping, expected, "item-to-parent mapping");
    // The repeated filename is preserved under its real parent in each branch.
    let one_jpgs: Vec<_> = items
        .iter()
        .filter(|(name, _, _, _)| name == "one.jpg")
        .collect();
    assert_eq!(one_jpgs.len(), 2, "one.jpg exists in the root and in Sub/");
    assert_ne!(
        one_jpgs[0].2, one_jpgs[1].2,
        "the two rows have different ids"
    );
    let root_one = one_jpgs
        .iter()
        .find(|(_, path, _, _)| path.is_empty())
        .unwrap();
    let sub_one = one_jpgs
        .iter()
        .find(|(_, path, _, _)| path == "Sub")
        .unwrap();
    assert_ne!(root_one.2, sub_one.2);
    assert!(items
        .iter()
        .any(|(name, path, _, extension)| name == "two.png"
            && path == "Sub"
            && extension == "png"));
    assert!(items
        .iter()
        .any(|(name, path, _, _)| name == "café.jpg" && path == "Café"));
    // A corrupt JPEG is indexed: classification is extension-only (A-3).
    assert!(items
        .iter()
        .any(|(name, _, _, extension)| name == "broken.jpg" && extension == "jpg"));
    // Unsupported files leave no row anywhere.
    for absent in [
        "notes.txt",
        "icon.svg",
        "clip.mp4",
        "README",
        "._one.jpg",
        ".DS_Store",
    ] {
        assert!(
            !items.iter().any(|(name, _, _, _)| name == absent),
            "{absent} must not have an item row"
        );
    }
    assert!(items.iter().all(|(_, _, _, extension)| {
        [
            "jpg", "png", "gif", "webp", "avif", "heic", "heif", "tif", "tiff", "bmp", "dng",
        ]
        .contains(&extension.as_str())
    }));
}

#[test]
fn scan_source_rescan_after_changes_keeps_item_identities() {
    let temp = TempDir::new("scan-rescan");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");

    let (first, _) = scan(&service, &source, None);
    let connection = open_db(&temp);
    let before = items(&connection, &source);
    drop(connection);

    // Add one image and remove one: rows are upserted by (folder, name) and
    // nothing is duplicated, while missing rows are never deleted (PX-05).
    std::fs::write(pictures.join("extra.png"), b"x").unwrap();
    std::fs::remove_file(pictures.join("Café").join("café.jpg")).unwrap();
    let (second, _) = scan(&service, &source, None);
    assert_eq!(second.state, "completed");
    assert_eq!(
        second.items_added, 8,
        "7 existing rows updated plus 1 new row"
    );
    assert_eq!(
        second.items_seen, 12,
        "one fewer file on disk, one more added"
    );
    assert!(second.revision > first.revision);

    let connection = open_db(&temp);
    let after = items(&connection, &source);
    assert_eq!(
        after.len(),
        9,
        "7 survivors + extra.png + the retained café.jpg row"
    );
    for (name, path, uuid, _) in &before {
        if name == "café.jpg" && path == "Café" {
            continue;
        }
        let matching = after
            .iter()
            .find(|(other_name, other_path, _, _)| other_name == name && other_path == path)
            .unwrap_or_else(|| panic!("{path}/{name} still exists"));
        assert_eq!(
            matching.2, *uuid,
            "a re-scan keeps the public id of {path}/{name}"
        );
    }
}

#[test]
fn scan_source_uppercase_and_raw_extensions_index_under_lowercased_extension() {
    let temp = TempDir::new("scan-extensions");
    let root = temp.path().join("Extensions");
    std::fs::create_dir_all(root.join("raw")).unwrap();
    std::fs::write(root.join("PHOTO.JPG"), b"x").unwrap();
    std::fs::write(root.join("scan.HeIc"), b"x").unwrap();
    std::fs::write(root.join("raw").join("CAPTURE.CR3"), b"x").unwrap();
    std::fs::write(root.join("raw").join("film.NEF"), b"x").unwrap();
    std::fs::write(root.join("icon.svg"), b"<svg/>").unwrap();
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Extensions");

    let (outcome, _) = scan(&service, &source, None);
    assert_eq!(outcome.state, "completed");
    assert_eq!(outcome.items_seen, 5);
    assert_eq!(outcome.items_added, 4);

    let connection = open_db(&temp);
    let mut extensions: Vec<String> = items(&connection, &source)
        .into_iter()
        .map(|(_, _, _, extension)| extension)
        .collect();
    extensions.sort();
    assert_eq!(extensions, vec!["cr3", "heic", "jpg", "nef"]);
}

// ------------------------------------------------------------------ AC02 ---

#[test]
fn scan_source_unsupported_extensions_counted_but_never_stored() {
    let temp = TempDir::new("scan-unsupported");
    let root = temp.path().join("Mixed");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("keep.png"), b"x").unwrap();
    for (name, bytes) in [
        ("README", &b"none"[..]),
        ("icon.svg", b"<svg/>"),
        ("clip.mp4", b"video"),
        ("note.txt", b"text"),
        ("vector.psd", b"psd"),
        ("layer.jp2", b"jp2"),
        ("next.jxl", b"jxl"),
        ("photo.mpo", b"mpo"),
        ("trailing.", b"dot"),
    ] {
        std::fs::write(root.join(name), bytes).unwrap();
    }
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Mixed");

    let (outcome, _) = scan(&service, &source, None);
    assert_eq!(
        outcome.state, "completed",
        "unsupported extensions are a policy skip, not a failure"
    );
    assert_eq!(outcome.items_seen, 10);
    assert_eq!(outcome.items_added, 1);
    assert_eq!(outcome.skipped, 9);
    assert_eq!(outcome.diagnostics.unsupported_files, 9);

    let connection = open_db(&temp);
    assert_eq!(item_count(&connection, &source), 1);
}

#[test]
fn scan_source_unreadable_directory_reports_scan_partial() {
    let temp = TempDir::new("scan-unreadable");
    let root = temp.path().join("Guarded");
    std::fs::create_dir_all(root.join("Private")).unwrap();
    std::fs::write(root.join("visible.jpg"), b"x").unwrap();
    std::fs::write(root.join("Private").join("hidden.jpg"), b"x").unwrap();
    let private = root.join("Private");
    std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o000)).unwrap();

    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Guarded");
    let (outcome, _) = scan(&service, &source, None);
    std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o700)).unwrap();

    assert_eq!(
        outcome.state, "partial",
        "an unreadable directory must not masquerade as total success"
    );
    assert_eq!(outcome.diagnostics.unreadable_folders, 1);
    assert_eq!(
        outcome.items_added, 1,
        "the readable root still indexed its image"
    );
    assert_eq!(outcome.error_code.as_deref(), Some("SCAN_PARTIAL"));
    assert_eq!(outcome.partial_reasons, vec!["unreadableFolders"]);

    let connection = open_db(&temp);
    let run = latest_run(&connection, &source);
    assert_eq!(run.state, "partial");
    assert_eq!(run.error_code.as_deref(), Some("SCAN_PARTIAL"));
    assert_eq!(run.items_added, 1);
    assert_eq!(
        source_scan_state(&connection, &source).0,
        "partial",
        "the source mirrors its latest run"
    );
    let folders = folders(&connection, &source);
    assert!(
        !folders.iter().any(|(name, ..)| name == "Private"),
        "an unreadable directory leaves no row"
    );
}

#[test]
fn scan_source_symlinks_and_cycles_are_never_followed() {
    let temp = TempDir::new("scan-symlinks");
    let outside = temp.path().join("outside");
    let root = temp.path().join("Links");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(outside.join("secret.jpg"), b"secret").unwrap();
    std::fs::write(root.join("real.jpg"), b"real").unwrap();
    symlink(outside.join("secret.jpg"), root.join("link.jpg")).unwrap();
    symlink(&outside, root.join("linkdir")).unwrap();
    symlink(&root, root.join("loop")).unwrap();

    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Links");
    let (outcome, _) = scan(&service, &source, None);

    assert_eq!(outcome.state, "completed", "symlinks are a policy skip");
    assert_eq!(outcome.diagnostics.symlinks, 3);
    assert_eq!(
        outcome.items_seen, 1,
        "only the real regular file is classified"
    );
    assert_eq!(outcome.items_added, 1);

    let connection = open_db(&temp);
    let items = items(&connection, &source);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].0, "real.jpg");
    assert_eq!(
        folders(&connection, &source).len(),
        1,
        "neither the symlinked directory nor the loop became a folder row"
    );
    assert_eq!(
        item_count(&connection, &source),
        1,
        "the file outside the source is never reachable through a link"
    );
}

#[test]
fn scan_source_root_revoked_mid_scan_fails_source_unavailable() {
    let temp = TempDir::new("scan-revoked");
    // 300 files span more than one directory page, so the move lands before a
    // page that must re-resolve the root.
    let bulk = create_bulk(temp.path(), 300);
    let moved = temp.path().join("Bulk-moved");
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &bulk, "Bulk");

    let mut fired = false;
    let request = json!({
        "documentToken": service.document_token(),
        "sourceId": source,
        "batchSize": 2,
    });
    let bulk_path = bulk.clone();
    let moved_path = moved.clone();
    let outcome = service
        .scan_source(&request, &mut |event: &ScanEvent| {
            if !fired && event.event == "scan.progress" && event.phase == "commit" {
                fired = true;
                // The root is replaced while the walk is still running.
                std::fs::rename(&bulk_path, &moved_path).unwrap();
                std::fs::create_dir(&bulk_path).unwrap();
            }
        })
        .expect("a failed run still returns a terminal result");

    assert_eq!(outcome.state, "failed");
    assert_eq!(outcome.error_code.as_deref(), Some("SOURCE_UNAVAILABLE"));
    assert!(
        outcome.items_added < 300,
        "the walk did not finish: {} of 300",
        outcome.items_added
    );
    let connection = open_db(&temp);
    let run = latest_run(&connection, &source);
    assert_eq!(run.state, "failed");
    assert_eq!(run.error_code.as_deref(), Some("SOURCE_UNAVAILABLE"));
    assert_eq!(run.finished_at.is_some(), true);
    assert_eq!(
        source_scan_state(&connection, &source).0,
        "failed",
        "the source never reports success after a mid-run revocation"
    );
}

#[test]
fn scan_source_root_moved_after_last_commit_fails_source_unavailable() {
    let temp = TempDir::new("scan-terminal-revoke");
    let root = temp.path().join("Last");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("a.jpg"), b"x").unwrap();
    std::fs::write(root.join("b.jpg"), b"x").unwrap();
    let moved = temp.path().join("Last-moved");
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Last");

    let mut fired = false;
    let request = json!({
        "documentToken": service.document_token(),
        "sourceId": source,
        "batchSize": 100,
    });
    let root_path = root.clone();
    let moved_path = moved.clone();
    let outcome = service
        .scan_source(&request, &mut |event: &ScanEvent| {
            if !fired && event.event == "scan.progress" && event.phase == "commit" {
                fired = true;
                // Everything has been committed; only the terminal revalidation
                // can catch this move.
                std::fs::rename(&root_path, &moved_path).unwrap();
                std::fs::create_dir(&root_path).unwrap();
            }
        })
        .expect("a failed run still returns a terminal result");

    assert_eq!(outcome.state, "failed");
    assert_eq!(outcome.error_code.as_deref(), Some("SOURCE_UNAVAILABLE"));
    assert_eq!(outcome.batches_committed, 1);
    assert_eq!(outcome.items_added, 2, "the batch before the move is kept");
    let connection = open_db(&temp);
    assert_eq!(latest_run(&connection, &source).state, "failed");
}

#[test]
fn scan_source_permission_loss_mid_scan_fails_source_unavailable() {
    let temp = TempDir::new("scan-permission-loss");
    let root = temp.path().join("Guarded");
    std::fs::create_dir_all(&root).unwrap();
    for index in 0..300 {
        std::fs::write(root.join(format!("img-{index:04}.jpg")), b"x").unwrap();
    }
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Guarded");

    let mut fired = false;
    let request = json!({
        "documentToken": service.document_token(),
        "sourceId": source,
        "batchSize": 2,
    });
    let root_path = root.clone();
    let outcome = service
        .scan_source(&request, &mut |event: &ScanEvent| {
            if !fired && event.event == "scan.progress" && event.phase == "commit" {
                fired = true;
                std::fs::set_permissions(&root_path, std::fs::Permissions::from_mode(0o000))
                    .unwrap();
            }
        })
        .expect("a failed run still returns a terminal result");
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();

    assert_eq!(outcome.state, "failed");
    assert_eq!(
        outcome.error_code.as_deref(),
        Some("SOURCE_UNAVAILABLE"),
        "mid-run permission loss is availability, not a caller permission mistake"
    );
    let connection = open_db(&temp);
    assert_eq!(latest_run(&connection, &source).state, "failed");
}

#[test]
fn scan_source_descendant_moved_outside_root_fails_source_unavailable() {
    let temp = TempDir::new("scan-descendant-move");
    let root = temp.path().join("Root");
    let sub = root.join("Sub");
    std::fs::create_dir_all(&sub).unwrap();
    for index in 0..300 {
        std::fs::write(sub.join(format!("img-{index:04}.jpg")), b"x").unwrap();
    }
    let moved = temp.path().join("Sub-moved");
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Root");

    let mut fired = false;
    let request = json!({
        "documentToken": service.document_token(),
        "sourceId": source,
        "batchSize": 2,
    });
    let sub_path = sub.clone();
    let moved_path = moved.clone();
    let outcome = service
        .scan_source(&request, &mut |event: &ScanEvent| {
            if !fired && event.event == "scan.progress" && event.phase == "commit" {
                fired = true;
                // Same volume, outside the registered root: the open descriptor
                // still works, but the path no longer resolves under the root.
                std::fs::rename(&sub_path, &moved_path).unwrap();
            }
        })
        .expect("a failed run still returns a terminal result");

    assert_eq!(outcome.state, "failed");
    assert_eq!(outcome.error_code.as_deref(), Some("SOURCE_UNAVAILABLE"));
    assert!(outcome.items_added < 300);
    let connection = open_db(&temp);
    assert_eq!(latest_run(&connection, &source).state, "failed");
    assert_eq!(
        item_count(&connection, &source),
        outcome.items_added,
        "committed rows and the reported total agree"
    );
}

// ------------------------------------------------------------------ AC03 ---

#[test]
fn scan_source_batched_scan_reports_distinct_progress_phases() {
    let temp = TempDir::new("scan-phases");
    let bulk = create_bulk(temp.path(), 250);
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &bulk, "Bulk");

    let (outcome, events) = scan(&service, &source, Some(100));
    assert_eq!(outcome.state, "completed");
    assert_eq!(outcome.items_added, 250);
    assert_eq!(outcome.batches_committed, 3, "100 + 100 + 51 entries");
    assert_eq!(outcome.revision, 4, "registration plus one step per commit");

    assert_eq!(
        events.first().map(|event| event.event),
        Some("scan.started")
    );
    assert!(events.iter().all(|event| event.job_id == outcome.job_id));
    assert!(events
        .iter()
        .all(|event| event.source_id == outcome.source_id));
    assert_eq!(outcome.source_id, source);

    let progress: Vec<&ScanEvent> = events
        .iter()
        .filter(|event| event.event == "scan.progress")
        .collect();
    let phases: Vec<&str> = progress.iter().map(|event| event.phase).collect();
    assert_eq!(
        phases,
        vec![
            "discovery",
            "commit",
            "discovery",
            "commit",
            "discovery",
            "commit"
        ],
        "each batch is discovered and then committed, never conflated"
    );
    let batches: Vec<u32> = progress.iter().map(|event| event.batch).collect();
    assert_eq!(batches, vec![1, 1, 2, 2, 3, 3]);

    // Commit frames report the catalog totals; discovery frames report what the
    // batch will add. Both are copyable numbers, never a list of entries.
    let commits: Vec<&&ScanEvent> = progress
        .iter()
        .filter(|event| event.phase == "commit")
        .collect();
    // The batch bound counts row writes, so the first batch is 99 items plus
    // the one folder row it discovered: exactly 100 entries.
    assert_eq!(commits[0].items_added, 99);
    assert_eq!(commits[1].items_added, 199);
    assert_eq!(commits[2].items_added, 250);
    assert_eq!(commits[2].folders_seen, 2);
    assert!(progress
        .iter()
        .all(|event| event.batch_items <= 100 && event.batch_folders <= 100));

    let connection = open_db(&temp);
    let run = latest_run(&connection, &source);
    assert_eq!(run.uuid, outcome.run_id);
    assert_eq!(run.state, "completed");
    assert_eq!(run.items_added, 250);
    assert_eq!(run.items_seen, 250);
    assert_eq!(run.folders_seen, 2);
    assert!(run.finished_at.is_some());
    assert_eq!(source_scan_state(&connection, &source).0, "completed");
}

#[test]
fn scan_source_payloads_never_carry_names_paths_or_file_bytes() {
    let temp = TempDir::new("scan-payload");
    let bulk = create_layout(temp.path(), 10, 10);
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &bulk, "Layout");
    let (outcome, events) = scan(&service, &source, Some(7));

    let mut payloads = Vec::new();
    for event in &events {
        payloads.push(serde_json::to_string(event).unwrap());
    }
    payloads.push(serde_json::to_string(&outcome).unwrap());

    let root_text = bulk.to_str().unwrap();
    for payload in &payloads {
        assert!(
            payload.len() < 2048,
            "a scan payload must not grow with the source: {} bytes",
            payload.len()
        );
        assert!(
            !payload.contains(root_text),
            "no source path crosses the boundary"
        );
        assert!(
            !payload.contains("img-0000.png"),
            "no item name crosses the boundary"
        );
        assert!(
            !payload.contains("Set-000"),
            "no folder name crosses the boundary"
        );
    }
}

// ------------------------------------------------------------------ AC04 ---

#[test]
fn cancel_scan_before_commit_leaves_no_rows() {
    let temp = TempDir::new("scan-cancel-early");
    let bulk = create_bulk(temp.path(), 250);
    let service = Arc::new(CatalogService::open(temp.store_path()));
    let source = register(&service, &bulk, "Bulk");
    let token = service.document_token();

    let cancel_service = Arc::clone(&service);
    let cancel_token = token.clone();
    let mut fired = false;
    let mut observer = |event: &ScanEvent| {
        if !fired && event.event == "scan.progress" && event.phase == "discovery" {
            fired = true;
            let request = json!({ "documentToken": cancel_token, "jobId": event.job_id });
            let result = cancel_service.cancel_scan(&request).unwrap();
            assert_eq!(result.status, "cancelling");
        }
    };
    let request = json!({ "documentToken": token, "sourceId": source, "batchSize": 100 });
    let outcome = service.scan_source(&request, &mut observer).unwrap();

    assert_eq!(outcome.state, "cancelled");
    assert_eq!(outcome.reason, Some("cancelled"));
    assert_eq!(
        outcome.batches_committed, 0,
        "the discovered batch is discarded"
    );
    assert_eq!(outcome.items_added, 0);

    let connection = open_db(&temp);
    let run = run_by_uuid(&connection, &outcome.run_id);
    assert_eq!(run.state, "cancelled");
    assert_eq!(run.error_code.as_deref(), Some("SCAN_CANCELLED"));
    assert_eq!(run.items_added, 0);
    assert_eq!(
        source_scan_state(&connection, &source),
        ("cancelled".to_owned(), 1)
    );
    assert_eq!(item_count(&connection, &source), 0);

    // A new scan after a cancel completes normally and does not inherit state.
    let (restarted, _) = scan(&service, &source, Some(100));
    assert_eq!(restarted.state, "completed");
    assert_eq!(restarted.items_added, 250);
    let connection = open_db(&temp);
    assert_eq!(item_count(&connection, &source), 250);
}

#[test]
fn cancel_scan_after_commit_keeps_only_committed_batch() {
    let temp = TempDir::new("scan-cancel-late");
    let bulk = create_bulk(temp.path(), 250);
    let service = Arc::new(CatalogService::open(temp.store_path()));
    let source = register(&service, &bulk, "Bulk");
    let token = service.document_token();

    let cancel_service = Arc::clone(&service);
    let cancel_token = token.clone();
    let mut fired = false;
    let mut observer = |event: &ScanEvent| {
        if !fired && event.event == "scan.progress" && event.phase == "commit" {
            fired = true;
            let request = json!({ "documentToken": cancel_token, "jobId": event.job_id });
            cancel_service.cancel_scan(&request).unwrap();
        }
    };
    let request = json!({ "documentToken": token, "sourceId": source, "batchSize": 100 });
    let outcome = service.scan_source(&request, &mut observer).unwrap();

    assert_eq!(outcome.state, "cancelled");
    assert_eq!(outcome.batches_committed, 1);
    assert_eq!(
        outcome.items_added, 99,
        "99 items plus the folder row fill the batch"
    );
    assert_eq!(outcome.items_seen, 99);

    let connection = open_db(&temp);
    let run = run_by_uuid(&connection, &outcome.run_id);
    assert_eq!(run.state, "cancelled");
    assert_eq!(run.items_added, 99);
    assert_eq!(
        item_count(&connection, &source),
        99,
        "only the committed batch exists"
    );
    assert_eq!(
        source_scan_state(&connection, &source).1,
        2,
        "one committed batch moved the revision once"
    );

    // No duplicates when the source is scanned again.
    let (restarted, _) = scan(&service, &source, Some(100));
    assert_eq!(restarted.state, "completed");
    assert_eq!(restarted.items_added, 250);
    let connection = open_db(&temp);
    assert_eq!(item_count(&connection, &source), 250);
}

#[test]
fn begin_scan_concurrent_run_cancels_paused_run_as_superseded() {
    let temp = TempDir::new("scan-supersede");
    let bulk = create_bulk(temp.path(), 250);
    let service = Arc::new(CatalogService::open(temp.store_path()));
    let source = register(&service, &bulk, "Bulk");
    let token = service.document_token();

    let (first_tx, first_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let slow_service = Arc::clone(&service);
    let slow_request = json!({ "documentToken": token, "sourceId": source, "batchSize": 50 });
    let slow = std::thread::spawn(move || {
        let session = slow_service.begin_scan(&slow_request).unwrap();
        let job = session.job_id().to_owned();
        let mut fired = false;
        let mut observer = |event: &ScanEvent| {
            if !fired && event.event == "scan.progress" {
                fired = true;
                first_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(20)).unwrap();
            }
        };
        let outcome = slow_service.run_scan(session, &mut observer).unwrap();
        (job, outcome)
    });

    first_rx.recv_timeout(Duration::from_secs(20)).unwrap();
    // A second run for the same source supersedes the paused one.
    let (newer, newer_events) = scan(&service, &source, Some(50));
    release_tx.send(()).unwrap();
    let (slow_job, slower) = slow.join().unwrap();

    assert_eq!(newer.state, "completed");
    assert_eq!(newer.items_added, 250);
    assert_eq!(slower.state, "cancelled");
    assert_eq!(slower.reason, Some("superseded"), "not a user cancel");
    assert_eq!(slower.job_id, slow_job);
    assert_ne!(slower.job_id, newer.job_id);
    assert_eq!(slower.batches_committed, 0);
    assert!(newer_events
        .iter()
        .all(|event| event.job_id == newer.job_id && event.source_id == source));

    let connection = open_db(&temp);
    let slow_run = run_by_uuid(&connection, &slower.run_id);
    assert_eq!(slow_run.state, "cancelled");
    assert_eq!(slow_run.error_code.as_deref(), Some("SCAN_SUPERSEDED"));
    let latest = latest_run(&connection, &source);
    assert_eq!(latest.uuid, newer.run_id);
    assert_eq!(latest.state, "completed");
    assert_eq!(latest.items_added, 250);
    assert_eq!(source_scan_state(&connection, &source).0, "completed");
    assert_eq!(
        item_count(&connection, &source),
        250,
        "the superseded run never published a partial success"
    );
}

#[test]
fn cancel_scan_concurrent_source_jobs_stay_isolated() {
    let temp = TempDir::new("scan-isolation");
    let pictures = create_pictures(temp.path());
    let books = create_books(temp.path());
    let service = CatalogService::open(temp.store_path());
    let pictures_source = register(&service, &pictures, "Pictures");
    let books_source = register(&service, &books, "Books");
    let token = service.document_token();

    let pictures_session = service
        .begin_scan(&json!({ "documentToken": token, "sourceId": pictures_source }))
        .unwrap();
    // Beginning another source must not supersede the first job.
    let books_session = service
        .begin_scan(&json!({ "documentToken": token, "sourceId": books_source }))
        .unwrap();
    let cancel = service
        .cancel_scan(&json!({
            "documentToken": token,
            "jobId": pictures_session.job_id(),
        }))
        .unwrap();
    assert_eq!(cancel.status, "cancelling");

    let pictures_outcome = service
        .run_scan(pictures_session, &mut |_event| {})
        .unwrap();
    assert_eq!(pictures_outcome.state, "cancelled");
    assert_eq!(pictures_outcome.reason, Some("cancelled"));
    assert_eq!(pictures_outcome.source_id, pictures_source);

    let books_outcome = service.run_scan(books_session, &mut |_event| {}).unwrap();
    assert_eq!(books_outcome.state, "completed");
    assert_eq!(books_outcome.source_id, books_source);
    assert_eq!(books_outcome.items_added, 2);

    let connection = open_db(&temp);
    assert_eq!(
        run_by_uuid(&connection, &pictures_outcome.run_id).state,
        "cancelled"
    );
    assert_eq!(
        run_by_uuid(&connection, &books_outcome.run_id).state,
        "completed"
    );
    assert_eq!(
        source_scan_state(&connection, &pictures_source).0,
        "cancelled"
    );
    assert_eq!(source_scan_state(&connection, &books_source).0, "completed");
    assert_eq!(item_count(&connection, &pictures_source), 0);
    assert_eq!(item_count(&connection, &books_source), 2);
}

#[test]
fn scan_source_invalid_token_source_and_batch_size_rejected() {
    let temp = TempDir::new("scan-validation");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    let token = service.document_token();

    let wrong_token = json!({ "documentToken": "not-the-token", "sourceId": source });
    let error = service
        .scan_source(&wrong_token, &mut |_| {})
        .expect_err("a wrong document token is refused");
    assert_eq!(error.code(), "SOURCE_EXPIRED");

    let cancel = json!({ "documentToken": "not-the-token", "jobId": source });
    let error = service
        .cancel_scan(&cancel)
        .expect_err("cancel needs the token");
    assert_eq!(error.code(), "SOURCE_EXPIRED");

    let unknown = json!({
        "documentToken": token,
        "sourceId": uuid::Uuid::now_v7().to_string(),
    });
    let error = service
        .scan_source(&unknown, &mut |_| {})
        .expect_err("an unknown source is refused");
    assert_eq!(error.code(), "SOURCE_NOT_FOUND");

    for size in [0, 1001] {
        let request = json!({ "documentToken": token, "sourceId": source, "batchSize": size });
        let error = service
            .scan_source(&request, &mut |_| {})
            .expect_err("a batch bound outside 1..=1000 is refused");
        assert_eq!(error.code(), "INVALID_REQUEST", "batchSize {size}");
    }

    // A directory replaced at the registered path is not scanned under the old
    // identity until it is registered again.
    std::fs::rename(&pictures, temp.path().join("Pictures-moved")).unwrap();
    std::fs::create_dir(&pictures).unwrap();
    let request = json!({ "documentToken": token, "sourceId": source });
    let error = service
        .scan_source(&request, &mut |_| {})
        .expect_err("a replaced root is not scanned");
    assert_eq!(error.code(), "SOURCE_UNAVAILABLE");
    assert!(error.retryable());
}

#[test]
fn scan_source_subtree_id_limits_walk_to_one_branch() {
    let temp = TempDir::new("scan-subtree");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    let (first, _) = scan(&service, &source, None);
    assert_eq!(first.state, "completed");

    let connection = open_db(&temp);
    let sub = folders(&connection, &source)
        .into_iter()
        .find(|(name, _, _, _, _)| name == "Sub")
        .expect("Sub was indexed")
        .3;
    drop(connection);

    std::fs::write(pictures.join("Sub").join("extra.gif"), b"x").unwrap();
    let request = json!({
        "documentToken": service.document_token(),
        "sourceId": source,
        "subtreeId": sub,
        "batchSize": 10,
    });
    let mut events = Vec::new();
    let outcome = service
        .scan_source(&request, &mut |event| events.push(event.clone()))
        .unwrap();

    assert_eq!(outcome.state, "completed");
    assert_eq!(
        outcome.folders_seen, 1,
        "the subtree root is the only folder walked"
    );
    assert_eq!(outcome.items_seen, 3);
    assert_eq!(outcome.items_added, 3);

    let connection = open_db(&temp);
    assert_eq!(
        item_count(&connection, &source),
        9,
        "a subtree scan never touches the rest of the catalog"
    );
    let items = items(&connection, &source);
    assert!(items
        .iter()
        .any(|(name, path, _, _)| name == "extra.gif" && path == "Sub"));
    assert!(items
        .iter()
        .any(|(name, path, _, _)| name == "one.jpg" && path.is_empty()));
}

// ------------------------------------------------------------------ AC05 ---

#[test]
fn scan_source_bulk_and_deep_sources_stay_within_configured_bounds() {
    let temp = TempDir::new("scan-bounds");
    let bulk = create_layout(temp.path(), 40, 25);
    let deep = create_deep(temp.path(), 30);
    let service = CatalogService::open(temp.store_path());
    let bulk_source = register(&service, &bulk, "Layout");
    let deep_source = register(&service, &deep, "Deep");

    let (bulk_outcome, bulk_events) = scan(&service, &bulk_source, Some(100));
    assert_eq!(bulk_outcome.state, "completed");
    assert_eq!(bulk_outcome.items_added, 1000);
    assert_eq!(bulk_outcome.folders_seen, 41);
    assert_eq!(
        bulk_outcome.batches_committed, 11,
        "1040 entries in batches of 100"
    );
    assert_eq!(
        bulk_outcome.watermarks.max_batch_entries, 100,
        "a batch fills to its bound but never exceeds it"
    );
    assert!(
        bulk_outcome.watermarks.max_dir_page <= 256,
        "one directory read is bounded"
    );
    assert!(
        bulk_outcome.watermarks.max_open_dirs <= 3,
        "40 sibling directories are opened lazily, not all at once: {}",
        bulk_outcome.watermarks.max_open_dirs
    );
    assert!(
        bulk_outcome.watermarks.max_traversal_entries <= 256 + 100,
        "buffered traversal state is bounded: {}",
        bulk_outcome.watermarks.max_traversal_entries
    );
    assert!(bulk_events.iter().all(|event| event.items_added <= 1000));

    let (deep_outcome, _) = scan(&service, &deep_source, Some(100));
    assert_eq!(deep_outcome.state, "completed");
    assert_eq!(deep_outcome.items_added, 1);
    assert_eq!(deep_outcome.watermarks.max_depth, 30);
    assert!(
        deep_outcome.watermarks.max_open_dirs >= 30,
        "the walk is descriptor-relative at every level"
    );
    assert!(
        deep_outcome.watermarks.max_open_dirs <= 31,
        "one descriptor per level: 30 levels plus the root"
    );
    assert!(
        deep_outcome.watermarks.max_traversal_entries <= 31 + 100,
        "one page per level plus the batch: {}",
        deep_outcome.watermarks.max_traversal_entries
    );

    let connection = open_db(&temp);
    assert_eq!(item_count(&connection, &bulk_source), 1000);
    assert_eq!(item_count(&connection, &deep_source), 1);
    assert_eq!(
        source_scan_state(&connection, &bulk_source).1,
        12,
        "one revision per committed batch"
    );
}

#[test]
fn scan_source_all_files_skipped_persists_tail_accounting() {
    // Nothing is indexable, so no batch ever forms; the seen count must still be
    // persisted, without spending a revision step.
    let temp = TempDir::new("scan-skip-only");
    let root = temp.path().join("Skipped");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("notes.txt"), b"x").unwrap();
    std::fs::write(root.join("icon.svg"), b"x").unwrap();
    std::fs::write(root.join("README"), b"x").unwrap();
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Skipped");

    let (outcome, _) = scan(&service, &source, Some(100));
    assert_eq!(outcome.state, "completed");
    assert_eq!(outcome.items_seen, 3, "skips count as seen");
    assert_eq!(outcome.items_added, 0);
    assert_eq!(outcome.skipped, 3);
    assert_eq!(outcome.batches_committed, 0);
    assert_eq!(outcome.revision, 1, "no content commit, no revision step");

    let connection = open_db(&temp);
    let run = latest_run(&connection, &source);
    assert_eq!(run.items_seen, 3, "tail accounting is persisted");
    assert_eq!(run.items_added, 0);
    assert_eq!(
        source_scan_state(&connection, &source),
        ("completed".to_owned(), 1)
    );

    // The same holds when the only files are hard-linked and skipped.
    let hard = temp.path().join("HardOnly");
    std::fs::create_dir_all(&hard).unwrap();
    std::fs::write(hard.join("one.jpg"), b"x").unwrap();
    std::fs::hard_link(hard.join("one.jpg"), hard.join("alias.jpg")).unwrap();
    let hard_source = register(&service, &hard, "HardOnly");
    let (hard_outcome, _) = scan(&service, &hard_source, Some(100));
    assert_eq!(hard_outcome.state, "completed");
    assert_eq!(hard_outcome.items_seen, 2);
    assert_eq!(hard_outcome.items_added, 0);
    assert_eq!(hard_outcome.diagnostics.hard_links, 2);
    let connection = open_db(&temp);
    assert_eq!(latest_run(&connection, &hard_source).items_seen, 2);
}

#[test]
fn scan_source_failed_write_rolls_back_batch_store_unavailable() {
    let temp = TempDir::new("scan-rollback");
    let root = temp.path().join("Rollback");
    std::fs::create_dir_all(&root).unwrap();
    for name in ["a.jpg", "b.jpg", "c.jpg"] {
        std::fs::write(root.join(name), b"x").unwrap();
    }
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Rollback");

    // Fail the second item insert: the first insert in the same transaction must
    // be rolled back with it.
    let connection = open_db(&temp);
    connection
        .execute_batch(
            "CREATE TRIGGER fail_second_item BEFORE INSERT ON items \
             WHEN (SELECT count(*) FROM items) >= 1 \
             BEGIN SELECT RAISE(ABORT, 'forced write failure'); END;",
        )
        .unwrap();
    drop(connection);

    let (outcome, _) = scan(&service, &source, Some(100));
    assert_eq!(outcome.state, "failed");
    assert_eq!(outcome.error_code.as_deref(), Some("STORE_UNAVAILABLE"));
    assert_eq!(outcome.items_added, 0);

    let connection = open_db(&temp);
    assert_eq!(
        item_count(&connection, &source),
        0,
        "the partially written batch is rolled back"
    );
    assert_eq!(
        latest_run(&connection, &source).state,
        "failed",
        "the run reports the failure instead of success"
    );
}

#[test]
fn cancel_scan_live_repeat_unknown_and_finished_jobs_report_status() {
    let temp = TempDir::new("scan-cancel-command");
    let pictures = create_pictures(temp.path());
    let books = create_books(temp.path());
    let service = CatalogService::open(temp.store_path());
    let pictures_source = register(&service, &pictures, "Pictures");
    let books_source = register(&service, &books, "Books");
    let token = service.document_token();
    let cancel = |job: &str| {
        service
            .cancel_scan(&json!({ "documentToken": token, "jobId": job }))
            .unwrap()
            .status
    };

    let session = service
        .begin_scan(&json!({ "documentToken": token, "sourceId": pictures_source }))
        .unwrap();
    let job = session.job_id().to_owned();
    assert_eq!(cancel(&job), "cancelling", "a live job accepts one cancel");
    assert_eq!(
        cancel(&job),
        "notRunning",
        "a stopped job accepts no second"
    );
    let outcome = service.run_scan(session, &mut |_| {}).unwrap();
    assert_eq!(outcome.state, "cancelled");
    assert_eq!(cancel(&job), "notRunning", "a finished job is not live");
    assert_eq!(
        cancel(&uuid::Uuid::now_v7().to_string()),
        "notRunning",
        "an unknown job is not an error"
    );

    // A stopped job's registry entry is also dropped by an unrelated begin_scan.
    let second = service
        .begin_scan(&json!({ "documentToken": token, "sourceId": pictures_source }))
        .unwrap();
    let second_job = second.job_id().to_owned();
    assert_eq!(cancel(&second_job), "cancelling");
    let _unrelated = service
        .begin_scan(&json!({ "documentToken": token, "sourceId": books_source }))
        .unwrap();
    assert_eq!(
        cancel(&second_job),
        "notRunning",
        "the stopped entry was purged by an unrelated begin_scan"
    );
    let outcome = service.run_scan(second, &mut |_| {}).unwrap();
    assert_eq!(outcome.state, "cancelled");
}

#[test]
fn begin_scan_backward_clock_change_keeps_newer_run_latest() {
    let temp = TempDir::new("scan-clock");
    let bulk = create_bulk(temp.path(), 10);
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &bulk, "Bulk");
    let token = service.document_token();
    let request = json!({ "documentToken": token, "sourceId": source, "batchSize": 100 });

    let older = service.begin_scan(&request).unwrap();
    let newer = service.begin_scan(&request).unwrap();
    let newer_outcome = service.run_scan(newer, &mut |_| {}).unwrap();
    assert_eq!(newer_outcome.state, "completed");
    // Simulate a backward clock adjustment: the still-running older run now
    // sorts first by started_at.
    let connection = open_db(&temp);
    connection
        .execute(
            "UPDATE scan_runs SET started_at = '2099-01-01T00:00:00Z' WHERE state = 'running'",
            [],
        )
        .unwrap();
    drop(connection);

    let older_outcome = service.run_scan(older, &mut |_| {}).unwrap();
    assert_eq!(older_outcome.state, "cancelled");

    let connection = open_db(&temp);
    assert_eq!(
        source_scan_state(&connection, &source).0,
        "completed",
        "the newer completed run owns the source state"
    );
    assert_eq!(latest_run(&connection, &source).uuid, newer_outcome.run_id);
    assert_eq!(
        run_by_uuid(&connection, &older_outcome.run_id).state,
        "cancelled"
    );
}

#[test]
fn scan_source_deep_tree_below_path_budget_indexes_in_full() {
    // 70 levels of `level-XX` is 629 bytes of relative path: the old 64-level
    // cap would have stopped at 64, so this is the regression for that cap.
    let temp = TempDir::new("scan-deep-ok");
    let scratch = ShortScratch::new("deep-ok");
    let deep = create_deep(scratch.path(), 70);
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &deep, "Deep");

    let (outcome, _) = scan(&service, &source, Some(100));
    assert_eq!(outcome.state, "completed");
    assert_eq!(outcome.items_added, 1);
    assert_eq!(outcome.diagnostics.path_limited_folders, 0);
    assert_eq!(outcome.watermarks.max_depth, 70);
    assert!(outcome.partial_reasons.is_empty());

    let connection = open_db(&temp);
    let folders = folders(&connection, &source);
    assert_eq!(folders.len(), 71, "root plus 70 levels");
    assert_eq!(
        folders.iter().map(|(_, _, depth, _, _)| *depth).max(),
        Some(70)
    );
    assert_eq!(item_count(&connection, &source), 1);
}

#[test]
fn scan_source_path_budget_stops_at_boundary_and_is_reported() {
    // "segment-NNNN" is 12 bytes; each level adds 13. Depth 69 is 896 bytes, so
    // its children are exactly at the boundary: "abc" gives 900 (allowed) and
    // "abcd" gives 901 (refused). The chain's own depth-70 directory (909) is
    // refused too, so the test proves the exact byte, not a round number.
    let temp = TempDir::new("scan-path-budget");
    let scratch = ShortScratch::new("budget");
    let chain = create_chain(scratch.path(), 72, |level| format!("segment-{level:04}"));
    let depth69 = chain_path(&chain, 69, |level| format!("segment-{level:04}"));
    std::fs::create_dir(depth69.join("abc")).unwrap();
    std::fs::create_dir(depth69.join("abcd")).unwrap();
    std::fs::write(chain.join("keep.jpg"), b"x").unwrap();
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &chain, "Chain");

    let (outcome, _) = scan(&service, &source, Some(100));
    assert_eq!(outcome.state, "partial");
    assert_eq!(
        outcome.diagnostics.path_limited_folders, 2,
        "the 901-byte folder and the chain's own 909-byte folder"
    );
    assert_eq!(outcome.partial_reasons, vec!["pathLimitedFolders"]);
    assert_eq!(outcome.items_added, 1, "the root image is still indexed");
    assert_eq!(outcome.watermarks.max_depth, 70);

    let connection = open_db(&temp);
    let folders = folders(&connection, &source);
    assert_eq!(folders.len(), 71, "root, 69 chain levels and abc");
    assert!(
        folders
            .iter()
            .any(|(name, path, depth, _, _)| name == "abc" && *depth == 70 && path.len() == 900),
        "a path of exactly 900 bytes is allowed"
    );
    assert!(
        !folders.iter().any(|(name, _, _, _, _)| name == "abcd"),
        "a path of 901 bytes is refused"
    );
    assert!(
        !folders
            .iter()
            .any(|(name, _, _, _, _)| name == "segment-0069"),
        "the chain's depth-70 directory is refused"
    );
    assert_eq!(
        folders.iter().map(|(_, _, depth, _, _)| *depth).max(),
        Some(70)
    );
    assert!(folders.iter().all(|(_, path, _, _, _)| path.len() <= 900));
    assert!(!items(&connection, &source)
        .iter()
        .any(|(name, _, _, _)| name == "bottom.jpg"));
    assert_eq!(latest_run(&connection, &source).state, "partial");
}

#[test]
fn scan_source_single_character_chain_is_stopped_by_loop_guard() {
    // A 300-level chain of one-character names stays inside the 900-byte
    // budget, so the pure loop guard at 256 levels is what stops it.
    ensure_descriptor_headroom();
    let temp = TempDir::new("scan-loop-guard");
    let scratch = ShortScratch::new("loop");
    let chain = create_chain(scratch.path(), 300, |_| "a".to_owned());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &chain, "Chain");

    let (outcome, _) = scan(&service, &source, Some(100));
    assert_eq!(outcome.state, "partial");
    assert_eq!(outcome.diagnostics.path_limited_folders, 1);
    assert_eq!(outcome.partial_reasons, vec!["pathLimitedFolders"]);
    assert_eq!(outcome.watermarks.max_depth, 256);
    assert_eq!(outcome.items_added, 0);
    assert_eq!(outcome.folders_seen, 257, "root plus 256 levels");
}

#[test]
fn scan_source_unreadable_and_path_limited_reasons_named_separately() {
    // One unreadable directory and one path over budget in the same source:
    // both must be named, so neither bucket hides the other.
    let temp = TempDir::new("scan-partial-causes");
    let scratch = ShortScratch::new("causes");
    let root = scratch.path().join("Causes");
    std::fs::create_dir_all(&root).unwrap();
    let chain = create_chain(&root, 72, |level| format!("segment-{level:04}"));
    std::fs::create_dir_all(root.join("Private")).unwrap();
    std::fs::write(root.join("Private").join("hidden.jpg"), b"x").unwrap();
    std::fs::write(root.join("visible.jpg"), b"x").unwrap();
    let private = root.join("Private");
    std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o000)).unwrap();

    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Causes");
    let (outcome, _) = scan(&service, &source, Some(100));
    std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o700)).unwrap();

    assert_eq!(outcome.state, "partial");
    assert_eq!(outcome.diagnostics.unreadable_folders, 1);
    assert_eq!(outcome.diagnostics.path_limited_folders, 1);
    assert_eq!(
        outcome.partial_reasons,
        vec!["unreadableFolders", "pathLimitedFolders"]
    );
    let connection = open_db(&temp);
    assert_eq!(latest_run(&connection, &source).state, "partial");
    let _ = chain;
}

#[test]
fn scan_source_hard_linked_images_are_skipped_and_counted() {
    let temp = TempDir::new("scan-hardlinks");
    let root = temp.path().join("Links");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("one.jpg"), b"x").unwrap();
    std::fs::hard_link(root.join("one.jpg"), root.join("alias.jpg")).unwrap();
    std::fs::write(root.join("free.png"), b"x").unwrap();
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Links");

    let (outcome, _) = scan(&service, &source, None);
    assert_eq!(outcome.state, "completed");
    assert_eq!(
        outcome.diagnostics.hard_links, 2,
        "both names of a multi-link file are skipped"
    );
    assert_eq!(outcome.items_seen, 3);
    assert_eq!(
        outcome.items_added, 1,
        "only the single-link image is indexed"
    );
    let connection = open_db(&temp);
    let items = items(&connection, &source);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].0, "free.png");

    // Removing the extra link makes the file openable again, so it is indexed
    // on the next scan.
    std::fs::remove_file(root.join("alias.jpg")).unwrap();
    let (again, _) = scan(&service, &source, None);
    assert_eq!(again.state, "completed");
    assert_eq!(again.items_added, 2);
    assert_eq!(again.diagnostics.hard_links, 0);
}

// ------------------------------------------------------- round three ---

#[test]
fn cancel_scan_after_completed_run_reports_not_running() {
    let temp = TempDir::new("scan-cancel-completed");
    let books = create_books(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &books, "Books");
    let (outcome, _) = scan(&service, &source, Some(100));
    assert_eq!(outcome.state, "completed");
    let status = service
        .cancel_scan(&json!({
            "documentToken": service.document_token(),
            "jobId": outcome.job_id,
        }))
        .unwrap()
        .status;
    assert_eq!(
        status, "notRunning",
        "a completed job must not accept a cancel even if its registry string lingers"
    );
}

#[test]
fn cancel_scan_finalized_run_row_reports_not_running() {
    let temp = TempDir::new("scan-cancel-row");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    let session = service
        .begin_scan(&json!({
            "documentToken": service.document_token(),
            "sourceId": source,
        }))
        .unwrap();
    // Simulate a run that another process (or the startup sweep) already
    // finalised while this process still holds a live-looking registry entry.
    let connection = open_db(&temp);
    connection
        .execute(
            "UPDATE scan_runs SET state = 'interrupted', finished_at = ?1 WHERE uuid = ?2",
            rusqlite::params!["2026-12-11T00:00:00Z", session.run_id()],
        )
        .unwrap();
    let status = service
        .cancel_scan(&json!({
            "documentToken": service.document_token(),
            "jobId": session.job_id(),
        }))
        .unwrap()
        .status;
    assert_eq!(
        status, "notRunning",
        "the run row is the authority, not the registry entry"
    );
    assert_eq!(
        run_by_uuid(&connection, session.run_id()).state,
        "interrupted",
        "cancel must not change an already terminal run"
    );
}

#[test]
fn scan_source_directory_replaced_by_symlink_fails_source_unavailable() {
    let temp = TempDir::new("scan-replace-symlink");
    let root = temp.path().join("Root");
    let sub = root.join("Sub");
    std::fs::create_dir_all(&sub).unwrap();
    for index in 0..300 {
        std::fs::write(sub.join(format!("img-{index:04}.jpg")), b"x").unwrap();
    }
    let moved = temp.path().join("Sub-moved");
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Root");

    let mut fired = false;
    let request = json!({
        "documentToken": service.document_token(),
        "sourceId": source,
        "batchSize": 2,
    });
    let sub_path = sub.clone();
    let moved_path = moved.clone();
    let outcome = service
        .scan_source(&request, &mut |event: &ScanEvent| {
            if !fired && event.event == "scan.progress" && event.phase == "commit" {
                fired = true;
                // Keep the opened descriptor valid, but make the path resolve
                // to a symlink: re-opening it must refuse, not look like an IO
                // failure of the catalog.
                std::fs::rename(&sub_path, &moved_path).unwrap();
                symlink(&moved_path, &sub_path).unwrap();
            }
        })
        .expect("a failed run still returns a terminal result");

    assert_eq!(outcome.state, "failed");
    assert_eq!(
        outcome.error_code.as_deref(),
        Some("SOURCE_UNAVAILABLE"),
        "a symlink replacement means the registered source is gone"
    );
    let connection = open_db(&temp);
    assert_eq!(latest_run(&connection, &source).state, "failed");
}

#[test]
fn scan_source_many_sibling_directories_keep_identities_bounded() {
    let temp = TempDir::new("scan-siblings");
    let root = temp.path().join("Root");
    std::fs::create_dir_all(&root).unwrap();
    for index in 0..400 {
        let dir = root.join(format!("dir-{index:04}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("one.jpg"), b"x").unwrap();
    }
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Root");
    let (outcome, _) = scan(&service, &source, Some(100));
    assert_eq!(outcome.state, "completed");
    assert_eq!(outcome.folders_seen, 401);
    assert_eq!(outcome.items_added, 400);
    // Siblings are opened lazily, so the ancestry is shallow even though the
    // source has 400 directories. A global visited set would make
    // `maxTrackedIdentities` grow with the source and fail this bound.
    assert!(
        outcome.watermarks.max_open_dirs <= 3,
        "siblings must not be held open, saw {}",
        outcome.watermarks.max_open_dirs
    );
    assert!(
        outcome.watermarks.max_tracked_identities == outcome.watermarks.max_open_dirs,
        "identity tracking must be the ancestry, saw {} vs {}",
        outcome.watermarks.max_tracked_identities,
        outcome.watermarks.max_open_dirs
    );
    assert!(
        outcome.watermarks.max_traversal_entries <= 257 + 100,
        "buffered state must stay bounded, saw {}",
        outcome.watermarks.max_traversal_entries
    );
}

#[test]
fn scan_source_move_between_discovery_and_commit_fails_source_unavailable() {
    let temp = TempDir::new("scan-discovery-move");
    let root = temp.path().join("Root");
    let sub = root.join("Sub");
    std::fs::create_dir_all(&sub).unwrap();
    for index in 0..300 {
        std::fs::write(sub.join(format!("img-{index:04}.jpg")), b"x").unwrap();
    }
    let moved = temp.path().join("Sub-moved");
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Root");

    let mut fired = false;
    let request = json!({
        "documentToken": service.document_token(),
        "sourceId": source,
        "batchSize": 100,
    });
    let sub_path = sub.clone();
    let moved_path = moved.clone();
    let outcome = service
        .scan_source(&request, &mut |event: &ScanEvent| {
            if !fired && event.event == "scan.progress" && event.phase == "discovery" {
                fired = true;
                // The batch is assembled but not yet written; the origin
                // re-resolution before commit must refuse it.
                std::fs::rename(&sub_path, &moved_path).unwrap();
            }
        })
        .expect("a failed run still returns a terminal result");

    assert_eq!(outcome.state, "failed");
    assert_eq!(outcome.error_code.as_deref(), Some("SOURCE_UNAVAILABLE"));
    assert_eq!(
        outcome.items_added, 0,
        "nothing may be written from a relocated directory"
    );
    let connection = open_db(&temp);
    assert_eq!(item_count(&connection, &source), 0);
}

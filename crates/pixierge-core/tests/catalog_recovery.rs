//! PX-02-T03 integration tests: interrupted-import recovery, unavailable
//! sources, and explicit confirmation before a replaced root is adopted.
//!
//! The crash case runs a real scan in a child process and kills it with
//! `SIGKILL`, so the store is left exactly as an interrupted import leaves it:
//! one committed batch inside a still-`running` run. Every store and fixture
//! lives under a fresh temporary directory and is removed on drop.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use pixierge_core::catalog::{CatalogError, CatalogService};
use rusqlite::Connection;
use serde_json::{json, Value};
use support::{create_books, create_pictures, TempDir};

// ---------------------------------------------------------------- helpers ---

fn registration_request(service: &CatalogService, root: &Path) -> Value {
    json!({
        "documentToken": service.document_token(),
        "rootPath": root.to_str().unwrap(),
    })
}

fn register(service: &CatalogService, root: &Path, display_name: &str) -> String {
    let mut request = registration_request(service, root);
    request["displayName"] = json!(display_name);
    service
        .ensure_source(&request)
        .expect("registration succeeds")
        .source
        .id
}

fn replace_directory_at(path: &Path) {
    std::fs::remove_dir_all(path).expect("remove the registered directory");
    std::fs::create_dir_all(path).expect("create a different directory at the same path");
}

fn create_bulk(root: &Path, name: &str, count: usize) -> PathBuf {
    let directory = root.join(name);
    std::fs::create_dir_all(&directory).expect("create bulk fixture");
    for index in 0..count {
        std::fs::write(directory.join(format!("img-{index:03}.png")), b"x")
            .expect("write bulk image");
    }
    directory
}

fn scan(service: &CatalogService, source_id: &str, batch_size: Option<u32>) -> Value {
    let mut request = json!({
        "documentToken": service.document_token(),
        "sourceId": source_id,
    });
    if let Some(size) = batch_size {
        request["batchSize"] = json!(size);
    }
    let outcome = service
        .scan_source(&request, &mut |_| {})
        .expect("scan returns a terminal result");
    serde_json::to_value(outcome).expect("terminal result serialises")
}

fn open_db(temp: &TempDir) -> Connection {
    let connection = Connection::open(temp.store_path()).expect("open catalog handle");
    connection
        .busy_timeout(Duration::from_secs(5))
        .expect("busy timeout");
    connection
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SourceRecord {
    volume_id: i64,
    dir_ino: i64,
    revision: i64,
    scan_state: String,
    availability: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RunRow {
    state: String,
    folders_seen: i64,
    items_seen: i64,
    items_added: i64,
    error_code: Option<String>,
}

/// Identity, state and every catalog row of one source. Comparing two of these
/// proves "rows untouched" without looking at incidental columns.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CatalogSnapshot {
    source: SourceRecord,
    folders: Vec<(String, String)>,
    items: Vec<(String, String, String)>,
    runs: Vec<RunRow>,
}

fn source_record(connection: &Connection, source_uuid: &str) -> SourceRecord {
    connection
        .query_row(
            "SELECT volume_id, dir_ino, revision, scan_state, availability \
             FROM sources WHERE uuid = ?1",
            [source_uuid],
            |row| {
                Ok(SourceRecord {
                    volume_id: row.get(0)?,
                    dir_ino: row.get(1)?,
                    revision: row.get(2)?,
                    scan_state: row.get(3)?,
                    availability: row.get(4)?,
                })
            },
        )
        .expect("source exists")
}

fn folder_rows(connection: &Connection, source_uuid: &str) -> Vec<(String, String)> {
    let mut statement = connection
        .prepare(
            "SELECT relative_path, uuid FROM folders \
             WHERE source_id = (SELECT id FROM sources WHERE uuid = ?1) \
             ORDER BY relative_path",
        )
        .expect("prepare folder snapshot");
    statement
        .query_map([source_uuid], |row| Ok((row.get(0)?, row.get(1)?)))
        .expect("query folder snapshot")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect folder snapshot")
}

fn item_rows(connection: &Connection, source_uuid: &str) -> Vec<(String, String, String)> {
    let mut statement = connection
        .prepare(
            "SELECT f.relative_path, i.name, i.uuid FROM items i \
             JOIN folders f ON f.id = i.folder_id \
             WHERE i.source_id = (SELECT id FROM sources WHERE uuid = ?1) \
             ORDER BY f.relative_path, i.name",
        )
        .expect("prepare item snapshot");
    statement
        .query_map([source_uuid], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .expect("query item snapshot")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect item snapshot")
}

fn run_rows(connection: &Connection, source_uuid: &str) -> Vec<RunRow> {
    let mut statement = connection
        .prepare(
            "SELECT state, folders_seen, items_seen, items_added, error_code FROM scan_runs \
             WHERE source_id = (SELECT id FROM sources WHERE uuid = ?1) ORDER BY id",
        )
        .expect("prepare run snapshot");
    statement
        .query_map([source_uuid], |row| {
            Ok(RunRow {
                state: row.get(0)?,
                folders_seen: row.get(1)?,
                items_seen: row.get(2)?,
                items_added: row.get(3)?,
                error_code: row.get(4)?,
            })
        })
        .expect("query run snapshot")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect run snapshot")
}

fn snapshot(connection: &Connection, source_uuid: &str) -> CatalogSnapshot {
    CatalogSnapshot {
        source: source_record(connection, source_uuid),
        folders: folder_rows(connection, source_uuid),
        items: item_rows(connection, source_uuid),
        runs: run_rows(connection, source_uuid),
    }
}

fn snapshot_of(temp: &TempDir, source_uuid: &str) -> CatalogSnapshot {
    let connection = open_db(temp);
    snapshot(&connection, source_uuid)
}

/// The replacement token an unconfirmed registration must offer.
fn replacement_token(error: &CatalogError) -> String {
    error
        .envelope()
        .replacement_token
        .clone()
        .unwrap_or_else(|| panic!("{} carries a replacementToken", error.code()))
}

fn assert_replacement_required(error: &CatalogError) -> String {
    assert_eq!(
        error.code(),
        "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION",
        "unexpected error: {error}"
    );
    assert_eq!(error.message(), "A different folder is at this location.");
    assert!(
        !error.retryable(),
        "a confirmation is not a retryable failure"
    );
    let token = replacement_token(error);
    assert!(
        uuid::Uuid::parse_str(&token).is_ok(),
        "the replacement token is opaque but well formed"
    );
    token
}

fn confirmed_request(service: &CatalogService, root: &Path, token: &str) -> Value {
    let mut request = registration_request(service, root);
    request["replacementToken"] = json!(token);
    request
}

// ------------------------------------------------- same original directory ---

#[test]
fn ensure_source_same_directory_needs_no_confirmation() {
    let temp = TempDir::new("recovery-same");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    let first = service
        .ensure_source(&registration_request(&service, &pictures))
        .expect("registration succeeds");
    let before = snapshot_of(&temp, &source);

    let again = service
        .ensure_source(&registration_request(&service, &pictures))
        .expect("the same directory still registers");
    assert!(!again.created);
    assert_eq!(again.root_identity, "same");
    assert_eq!(again.source.id, source);
    assert_eq!(again.source.revision, first.source.revision);

    let after = snapshot_of(&temp, &source);
    assert_eq!(
        after, before,
        "registering the same directory writes no identity or row change"
    );
}

// --------------------------------------- explicit confirmation (AC03) -------

#[test]
fn ensure_source_replaced_root_requires_confirmation_and_changes_nothing() {
    let temp = TempDir::new("recovery-unconfirmed");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    let outcome = scan(&service, &source, None);
    assert_eq!(outcome["state"], "completed");
    let before = snapshot_of(&temp, &source);
    assert_eq!(before.items.len(), 8, "the fixture's committed rows");

    replace_directory_at(&pictures);

    let error = service
        .ensure_source(&registration_request(&service, &pictures))
        .expect_err("a different directory at the same path must not be adopted silently");
    assert_replacement_required(&error);

    let after = snapshot_of(&temp, &source);
    assert_eq!(
        after, before,
        "an unconfirmed replacement leaves identity, rows and runs untouched"
    );
}

#[test]
fn ensure_source_confirmed_replacement_adopts_candidate_and_preserves_rows() {
    let temp = TempDir::new("recovery-confirmed");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);

    replace_directory_at(&pictures);
    let token = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("confirmation is required first"),
    );
    assert_eq!(snapshot_of(&temp, &source), before);

    let confirmed = service
        .ensure_source(&confirmed_request(&service, &pictures, &token))
        .expect("the exact candidate is adopted on confirmation");
    assert_eq!(confirmed.status, "registered");
    assert!(!confirmed.created);
    assert_eq!(confirmed.root_identity, "replaced");
    assert_eq!(confirmed.source.id, source, "the source UUID is retained");
    assert_eq!(confirmed.source.availability, "available");
    assert_eq!(confirmed.source.scan_state, "interrupted");

    let after = snapshot_of(&temp, &source);
    assert_eq!(after.source.revision, before.source.revision + 1);
    assert_ne!(
        (after.source.volume_id, after.source.dir_ino),
        (before.source.volume_id, before.source.dir_ino),
        "the recorded identity is the probed replacement"
    );
    assert_eq!(after.folders, before.folders, "folder rows are preserved");
    assert_eq!(after.items, before.items, "item rows and IDs are preserved");
    assert_eq!(
        after.runs, before.runs,
        "confirming starts no scan and adds no run row"
    );

    // The consumed token cannot change anything now: the directory at the path
    // is the recorded one, so this is the same-directory answer.
    let replay = service
        .ensure_source(&confirmed_request(&service, &pictures, &token))
        .expect("replaying the token reports the same directory");
    assert_eq!(replay.root_identity, "same");
    assert!(!replay.created);
    assert_eq!(replay.source.revision, after.source.revision);
}

#[test]
fn ensure_source_changed_candidate_requires_fresh_confirmation() {
    let temp = TempDir::new("recovery-changed");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);

    // Candidate A gets a confirmation token; candidate B then appears at the
    // same path before the user confirms.
    replace_directory_at(&pictures);
    let token_a = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("confirmation is required for candidate A"),
    );
    replace_directory_at(&pictures);

    let error = service
        .ensure_source(&confirmed_request(&service, &pictures, &token_a))
        .expect_err("a token for candidate A must not adopt candidate B");
    let token_b = assert_replacement_required(&error);
    assert_ne!(token_a, token_b, "a changed candidate gets a fresh token");
    assert_eq!(
        snapshot_of(&temp, &source),
        before,
        "the refused confirmation leaves the stored identity untouched"
    );

    let confirmed = service
        .ensure_source(&confirmed_request(&service, &pictures, &token_b))
        .expect("the freshly confirmed candidate is adopted");
    assert_eq!(confirmed.root_identity, "replaced");
    let connection = open_db(&temp);
    let identity = source_record(&connection, &source);
    assert_ne!(
        (identity.volume_id, identity.dir_ino),
        (before.source.volume_id, before.source.dir_ino)
    );
}

#[test]
fn ensure_source_token_from_another_source_cannot_confirm_replacement() {
    let temp = TempDir::new("recovery-foreign-token");
    let pictures = create_pictures(temp.path());
    let books = create_books(temp.path());
    let service = CatalogService::open(temp.store_path());
    let pictures_id = register(&service, &pictures, "Pictures");
    let books_id = register(&service, &books, "Books");
    let books_before = snapshot_of(&temp, &books_id);

    replace_directory_at(&pictures);
    let pictures_token = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("Pictures needs confirmation"),
    );
    replace_directory_at(&books);
    let books_token = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &books))
            .expect_err("Books needs confirmation"),
    );
    assert_ne!(pictures_token, books_token);

    let error = service
        .ensure_source(&confirmed_request(&service, &books, &pictures_token))
        .expect_err("another source's token must not confirm Books");
    assert_replacement_required(&error);
    assert_eq!(
        snapshot_of(&temp, &books_id),
        books_before,
        "the books source keeps its recorded identity and rows"
    );

    let confirmed = service
        .ensure_source(&confirmed_request(&service, &books, &books_token))
        .expect("Books' own token confirms its replacement");
    assert_eq!(confirmed.source.id, books_id);
    assert_eq!(confirmed.root_identity, "replaced");
    assert_ne!(confirmed.source.id, pictures_id);
}

#[test]
fn ensure_source_rotated_document_invalidates_pending_confirmation() {
    let temp = TempDir::new("recovery-rotated-token");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    let before = snapshot_of(&temp, &source);

    replace_directory_at(&pictures);
    let stale_token = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("confirmation is required"),
    );

    let document_token = service.rotate_document_token();
    let mut request = json!({
        "documentToken": document_token,
        "rootPath": pictures.to_str().unwrap(),
        "replacementToken": stale_token,
    });
    let error = service
        .ensure_source(&request)
        .expect_err("a token from the previous document cannot confirm");
    let fresh_token = assert_replacement_required(&error);
    assert_ne!(stale_token, fresh_token);
    assert_eq!(
        snapshot_of(&temp, &source),
        before,
        "the rotation leaves the stored identity untouched"
    );

    request["replacementToken"] = json!(fresh_token);
    let confirmed = service
        .ensure_source(&request)
        .expect("the fresh token works under the current document");
    assert_eq!(confirmed.root_identity, "replaced");
}

#[test]
fn ensure_source_different_paths_never_relink() {
    let temp = TempDir::new("recovery-other-path");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);

    replace_directory_at(&pictures);
    let token = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("confirmation is required"),
    );

    let books = create_books(temp.path());
    let created = service
        .ensure_source(&confirmed_request(&service, &books, &token))
        .expect("a different path registers as its own source");
    assert!(created.created, "a different path is a new source");
    assert_eq!(created.root_identity, "same");
    assert_ne!(created.source.id, source);
    assert_eq!(
        snapshot_of(&temp, &source),
        before,
        "registering another path never relinks the first source"
    );
}

#[test]
fn ensure_source_malformed_replacement_token_returns_invalid_request() {
    let temp = TempDir::new("recovery-bad-token");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    register(&service, &pictures, "Pictures");
    replace_directory_at(&pictures);

    for bad in [json!(7), json!("with space"), json!("x".repeat(129))] {
        let mut request = registration_request(&service, &pictures);
        request["replacementToken"] = bad;
        let error = service
            .ensure_source(&request)
            .expect_err("a malformed token is invalid");
        assert_eq!(error.code(), "INVALID_REQUEST", "{error}");
    }
}

// --------------------------------------- unavailable source (AC02) ----------

#[test]
fn scan_source_unavailable_source_returns_source_unavailable_and_keeps_rows() {
    let temp = TempDir::new("recovery-unavailable");
    let pictures = create_pictures(temp.path());
    let away = temp.path().join("Pictures-away");
    let store = temp.store_path();
    let service = CatalogService::open(&store);
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);
    drop(service);

    std::fs::rename(&pictures, &away).expect("move the source away");
    let service = CatalogService::open(&store);

    let status = service
        .catalog_status(&json!({ "documentToken": service.document_token() }))
        .expect("catalog status succeeds for an unavailable source");
    let root = &status.roots[0];
    assert_eq!(root.availability, "missing");
    assert_eq!(
        root.scan_state, "completed",
        "the last scan still completed"
    );
    assert_eq!(root.item_count, 8, "last-known records are counted");
    let root_folder = root.root_folder_id.clone();

    let state = service
        .source_state(&json!({
            "documentToken": service.document_token(),
            "sourceId": source,
        }))
        .expect("source state succeeds");
    assert_eq!(state.availability, "missing");
    assert_eq!(state.item_count, 8);

    let items = service
        .list_items(&json!({
            "documentToken": service.document_token(),
            "folderId": root_folder,
        }))
        .expect("an unavailable source still lists its last-known items");
    assert_eq!(
        items.items.len(),
        5,
        "the root folder's five indexed items are still listed"
    );

    let before_scan = snapshot_of(&temp, &source);
    let error = service
        .scan_source(
            &json!({ "documentToken": service.document_token(), "sourceId": source }),
            &mut |_| {},
        )
        .expect_err("an unavailable source is not scanned");
    assert_eq!(error.code(), "SOURCE_UNAVAILABLE");
    assert!(error.retryable());
    assert_eq!(
        snapshot_of(&temp, &source),
        before_scan,
        "a failed scan writes no run row and no catalog change"
    );

    // Regranting the same directory needs no confirmation and no re-registration.
    std::fs::rename(&away, &pictures).expect("restore the source");
    let status = service
        .catalog_status(&json!({ "documentToken": service.document_token() }))
        .expect("catalog status after regrant");
    assert_eq!(status.roots[0].availability, "available");
    assert_eq!(status.roots[0].revision, before.source.revision);

    let regranted = service
        .ensure_source(&registration_request(&service, &pictures))
        .expect("the same directory registers again");
    assert_eq!(regranted.root_identity, "same");
    assert!(!regranted.created);
    assert_eq!(regranted.source.id, source);
    assert_eq!(
        snapshot_of(&temp, &source).items,
        before.items,
        "regranting keeps every item ID"
    );

    let outcome = scan(&service, &source, None);
    assert_eq!(outcome["state"], "completed");
    let after = snapshot_of(&temp, &source);
    assert_eq!(
        after.items, before.items,
        "a rescan keeps the same item IDs"
    );
}

// --------------------------- adoption versus a live scan (AC04) -------------

/// The old run is paused with its first batch assembled and not yet written,
/// and the owner confirms the replacement before that batch is committed. The
/// resumed run must report what is persisted and change neither the rows nor
/// the adopted source state.
#[test]
fn begin_scan_replacement_adopted_mid_scan_retires_the_paused_run() {
    let temp = TempDir::new("recovery-paused-scan");
    let root = temp.path().join("Paused");
    std::fs::create_dir_all(&root).expect("create the flat fixture");
    for index in 0..120 {
        std::fs::write(root.join(format!("img-{index:03}.png")), b"x").expect("write fixture file");
    }
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &root, "Paused");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);
    assert_eq!(before.items.len(), 120);
    assert_eq!(before.source.scan_state, "completed");

    let session = service
        .begin_scan(&json!({
            "documentToken": service.document_token(),
            "sourceId": source,
            "batchSize": 100,
        }))
        .expect("the scan is accepted before the replacement");
    let away = temp.path().join("Paused-away");
    let mut adopted = false;
    let outcome = service
        .run_scan(session, &mut |event| {
            // The first assembled batch: discovery has been reported and the
            // batch has not been written yet.
            if adopted || event.phase != "discovery" || event.batch != 1 {
                return;
            }
            adopted = true;
            std::fs::rename(&root, &away).expect("move the registered directory aside");
            std::fs::create_dir_all(&root).expect("create the replacement");
            std::fs::write(root.join("img-000.png"), b"x").expect("write the replacement file");
            let token = assert_replacement_required(
                &service
                    .ensure_source(&registration_request(&service, &root))
                    .expect_err("the replacement needs confirmation"),
            );
            let confirmed = service
                .ensure_source(&confirmed_request(&service, &root, &token))
                .expect("the replacement is adopted");
            assert_eq!(confirmed.root_identity, "replaced");
            assert_eq!(confirmed.source.scan_state, "interrupted");
        })
        .expect("the resumed run reports a terminal result");
    assert!(adopted, "the scan reached its commit boundary");
    assert_eq!(outcome.state, "interrupted");
    assert_eq!(
        outcome.items_added, 0,
        "the adopted source accepts no late batch"
    );

    let after = snapshot_of(&temp, &source);
    assert_eq!(after.items, before.items, "committed rows are untouched");
    assert_eq!(
        after.source.revision,
        before.source.revision + 1,
        "only the adoption moved the revision"
    );
    assert_eq!(
        after.source.scan_state, "interrupted",
        "the retired run cannot write a failed state over the confirmation"
    );
    assert_eq!(after.runs.len(), 2);
    assert_eq!(after.runs[0].state, "completed");
    assert_eq!(after.runs[1].state, "interrupted");
    assert_eq!(
        (
            after.runs[1].folders_seen,
            after.runs[1].items_seen,
            after.runs[1].items_added
        ),
        (0, 0, 0),
        "the retired run never committed its assembled batch"
    );
}

// ------------------------- candidate substitution (AC03) --------------------

/// A → B → A: a token issued for candidate A must die when a probe observes
/// candidate B, even when A is moved back with its identity preserved.
#[test]
fn ensure_source_candidate_change_invalidates_previous_token() {
    let temp = TempDir::new("recovery-candidate-change");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);

    // The registered directory moves aside and candidate A takes its path.
    let original = temp.path().join("Pictures-original");
    std::fs::rename(&pictures, &original).expect("move the registered directory aside");
    std::fs::create_dir_all(&pictures).expect("create candidate A");
    std::fs::write(pictures.join("a.jpg"), b"a").expect("write candidate A");
    let token_a = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("candidate A needs confirmation"),
    );

    // Candidate B replaces A and is named by a fresh token.
    let candidate_a = temp.path().join("Candidate-A");
    std::fs::rename(&pictures, &candidate_a).expect("move candidate A aside");
    std::fs::create_dir_all(&pictures).expect("create candidate B");
    std::fs::write(pictures.join("b.jpg"), b"b").expect("write candidate B");
    let token_b = assert_replacement_required(
        &service
            .ensure_source(&confirmed_request(&service, &pictures, &token_a))
            .expect_err("candidate A's token must not adopt candidate B"),
    );
    assert_ne!(token_a, token_b, "a changed candidate gets a fresh token");

    // Candidate A returns with its identity preserved; the superseded token
    // must ask again instead of adopting it.
    let candidate_b = temp.path().join("Candidate-B");
    std::fs::rename(&pictures, &candidate_b).expect("move candidate B aside");
    std::fs::rename(&candidate_a, &pictures).expect("move candidate A back");
    let fresh = assert_replacement_required(
        &service
            .ensure_source(&confirmed_request(&service, &pictures, &token_a))
            .expect_err("a token superseded by a candidate change cannot confirm"),
    );
    assert_ne!(fresh, token_a);
    assert_eq!(
        snapshot_of(&temp, &source),
        before,
        "the invalidated token adopts nothing"
    );

    // The fresh token still confirms the directory that is actually there.
    let confirmed = service
        .ensure_source(&confirmed_request(&service, &pictures, &fresh))
        .expect("the current candidate is adopted by its fresh token");
    assert_eq!(confirmed.root_identity, "replaced");
    assert_eq!(confirmed.source.id, source);
}

/// Observing the recorded directory at its path ends the replacement episode:
/// a token issued for a candidate seen earlier must be confirmed again, even
/// though that candidate is the one that returns.
#[test]
fn ensure_source_observed_return_to_original_invalidates_earlier_token() {
    let temp = TempDir::new("recovery-original-returns");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);

    // Candidate A takes the path while the registered directory is away, and
    // receives a confirmation token.
    let original = temp.path().join("Pictures-original");
    std::fs::rename(&pictures, &original).expect("move the registered directory aside");
    std::fs::create_dir_all(&pictures).expect("create candidate A");
    std::fs::write(pictures.join("a.jpg"), b"a").expect("write candidate A");
    let token_a = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("candidate A needs confirmation"),
    );

    // The original directory returns and is observed as the same directory.
    let candidate_a = temp.path().join("Candidate-A");
    std::fs::rename(&pictures, &candidate_a).expect("move candidate A aside");
    std::fs::rename(&original, &pictures).expect("move the registered directory back");
    let same = service
        .ensure_source(&registration_request(&service, &pictures))
        .expect("the original directory is the same source");
    assert_eq!(same.root_identity, "same");
    assert_eq!(same.source.id, source);
    assert_eq!(snapshot_of(&temp, &source), before);

    // Candidate A returns with its identity preserved; the token issued before
    // the original was observed must not adopt it.
    let original_again = temp.path().join("Pictures-again");
    std::fs::rename(&pictures, &original_again).expect("move the registered directory aside again");
    std::fs::rename(&candidate_a, &pictures).expect("move candidate A back");
    let fresh = assert_replacement_required(
        &service
            .ensure_source(&confirmed_request(&service, &pictures, &token_a))
            .expect_err("a token from before the original returned cannot confirm"),
    );
    assert_ne!(fresh, token_a);
    assert_eq!(
        snapshot_of(&temp, &source),
        before,
        "the stale token adopts nothing"
    );

    let confirmed = service
        .ensure_source(&confirmed_request(&service, &pictures, &fresh))
        .expect("the fresh token adopts the current candidate");
    assert_eq!(confirmed.root_identity, "replaced");
    assert_eq!(confirmed.source.id, source);
}

/// Deleting a confirmation token is observable: after an intervening adoption,
/// replaying the consumed token asks for confirmation again rather than
/// adopting the directory it once named.
#[test]
fn ensure_source_consumed_token_cannot_adopt_after_intervening_confirmation() {
    let temp = TempDir::new("recovery-consumed-token");
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");

    let original = temp.path().join("Pictures-original");
    std::fs::rename(&pictures, &original).expect("move the registered directory aside");
    std::fs::create_dir_all(&pictures).expect("create the first candidate");
    std::fs::write(pictures.join("first.jpg"), b"1").expect("write the first candidate");
    let first_token = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("the first candidate needs confirmation"),
    );
    let adopted = service
        .ensure_source(&confirmed_request(&service, &pictures, &first_token))
        .expect("the first candidate is adopted");
    assert_eq!(adopted.root_identity, "replaced");

    // The original directory returns and is confirmed by its own fresh token.
    let first_candidate = temp.path().join("First-candidate");
    std::fs::rename(&pictures, &first_candidate).expect("move the first candidate aside");
    std::fs::rename(&original, &pictures).expect("move the original directory back");
    let second_token = assert_replacement_required(
        &service
            .ensure_source(&registration_request(&service, &pictures))
            .expect_err("the returned directory needs confirmation"),
    );
    assert_eq!(
        service
            .ensure_source(&confirmed_request(&service, &pictures, &second_token))
            .expect("the returned directory is adopted")
            .root_identity,
        "replaced"
    );

    // The first candidate returns with the identity the consumed token names.
    let once_more = temp.path().join("Pictures-once-more");
    std::fs::rename(&pictures, &once_more).expect("move the recorded directory aside");
    std::fs::rename(&first_candidate, &pictures).expect("move the first candidate back");
    let before_replay = snapshot_of(&temp, &source);
    let fresh = assert_replacement_required(
        &service
            .ensure_source(&confirmed_request(&service, &pictures, &first_token))
            .expect_err("a consumed token cannot confirm"),
    );
    assert_ne!(fresh, first_token, "a consumed token is never reissued");
    assert_eq!(
        snapshot_of(&temp, &source),
        before_replay,
        "the replay changes nothing"
    );

    let confirmed = service
        .ensure_source(&confirmed_request(&service, &pictures, &fresh))
        .expect("the fresh token adopts the current candidate");
    assert_eq!(confirmed.root_identity, "replaced");
}

// ------------------------- denied access (AC02) -----------------------------

struct RestorePermissions(PathBuf);

impl Drop for RestorePermissions {
    fn drop(&mut self) {
        let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
    }
}

#[test]
fn scan_source_revoked_directory_returns_access_denied_and_keeps_rows() {
    // Root ignores the directory mode, so the denial cannot be produced there.
    if unsafe { libc::geteuid() } == 0 {
        eprintln!("skipped: permission denial cannot be produced as root");
        return;
    }
    let temp = TempDir::new("recovery-denied");
    let pictures = create_pictures(temp.path());
    let store = temp.store_path();
    let service = CatalogService::open(&store);
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);
    assert_eq!(before.items.len(), 8);
    drop(service);

    let guard = RestorePermissions(pictures.clone());
    std::fs::set_permissions(&pictures, std::fs::Permissions::from_mode(0o000))
        .expect("revoke the directory");

    // Restart while the directory is denied: the store reopens and reports the
    // denial from the last-known catalogue.
    let service = CatalogService::open(&store);
    let status = service
        .catalog_status(&json!({ "documentToken": service.document_token() }))
        .expect("catalog status succeeds for a denied source");
    assert_eq!(status.roots[0].availability, "denied");
    assert_eq!(status.roots[0].item_count, 8, "last-known records remain");
    let root_folder = status.roots[0].root_folder_id.clone();
    let state = service
        .source_state(&json!({
            "documentToken": service.document_token(),
            "sourceId": source,
        }))
        .expect("source state succeeds for a denied source");
    assert_eq!(state.availability, "denied");
    assert_eq!(state.item_count, 8);
    let items = service
        .list_items(&json!({
            "documentToken": service.document_token(),
            "folderId": root_folder,
        }))
        .expect("a denied source still lists its last-known items");
    assert_eq!(
        items.items.len(),
        5,
        "the root folder's five indexed items are still listed"
    );

    let before_scan = snapshot_of(&temp, &source);
    let error = service
        .scan_source(
            &json!({ "documentToken": service.document_token(), "sourceId": source }),
            &mut |_| {},
        )
        .expect_err("a denied source is not scanned");
    assert_eq!(error.code(), "ACCESS_DENIED");
    assert!(error.retryable());
    assert_eq!(
        snapshot_of(&temp, &source),
        before_scan,
        "a denied scan writes no run row and no catalog change"
    );
    drop(service);

    drop(guard);
    let service = CatalogService::open(&store);
    let state = service
        .source_state(&json!({
            "documentToken": service.document_token(),
            "sourceId": source,
        }))
        .expect("source state after regrant");
    assert_eq!(state.availability, "available");
    assert_eq!(state.item_count, 8);
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    assert_eq!(snapshot_of(&temp, &source).items, before.items);
}

// ------------------------- fold collisions (AC03) ---------------------------

#[test]
fn ensure_source_case_variant_siblings_are_not_replacement_candidates() {
    let temp = TempDir::new("recovery-case-variant");
    let pictures = create_pictures(temp.path());
    let lower = temp.path().join("pictures");
    std::fs::create_dir_all(&lower).expect("create the lowercase sibling");
    std::fs::write(lower.join("lower.jpg"), b"x").expect("write the lowercase sibling");
    // A differently-cased spelling resolving to `Pictures` means the volume is
    // case-insensitive, so the two spellings name one directory.
    let case_sensitive = std::fs::metadata(temp.path().join("PICTURES")).is_err();

    let service = CatalogService::open(temp.store_path());
    let source = register(&service, &pictures, "Pictures");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    let before = snapshot_of(&temp, &source);

    if !case_sensitive {
        let again = service
            .ensure_source(&registration_request(&service, &lower))
            .expect("the other spelling is the same directory");
        assert_eq!(again.root_identity, "same");
        assert!(!again.created);
        assert_eq!(again.source.id, source);
        assert_eq!(snapshot_of(&temp, &source), before);
        eprintln!(
            "skipped the case-variant sibling check: the temporary volume is case-insensitive"
        );
        return;
    }

    let error = service
        .ensure_source(&registration_request(&service, &lower))
        .expect_err("a case-variant sibling is a different directory");
    assert_eq!(
        error.code(),
        "SOURCE_OVERLAPS",
        "the folded key already names this library entry: {error}"
    );
    assert!(!error.retryable());
    let envelope = serde_json::to_value(error.envelope()).unwrap();
    assert_eq!(envelope["conflict"]["sourceId"], source);
    assert_eq!(envelope["conflict"]["displayName"], "Pictures");
    assert_eq!(
        envelope["conflict"]["relation"], "contains",
        "an equal folded key is the approved overlap relation"
    );
    assert_eq!(
        snapshot_of(&temp, &source),
        before,
        "the sibling adopts nothing"
    );

    // Valid aliases of the registered spelling are still the same root.
    let canonical = pictures.to_str().unwrap().to_owned();
    for alias in [format!("{canonical}/"), format!("{canonical}//")] {
        let again = service
            .ensure_source(&json!({ "documentToken": service.document_token(), "rootPath": alias }))
            .expect("the alias registers");
        assert_eq!(again.root_identity, "same");
        assert_eq!(again.source.id, source);
        assert_eq!(again.source.revision, before.source.revision);
    }
    let state = service
        .source_state(&json!({
            "documentToken": service.document_token(),
            "sourceId": source,
        }))
        .expect("the unaffected source still probes");
    assert_eq!(state.availability, "available");
    assert_eq!(scan(&service, &source, None)["state"], "completed");
    assert_eq!(snapshot_of(&temp, &source).items, before.items);
}

// ---------------------------------- real interrupted import (AC01/AC04) -----

const CHILD_ENV: &str = "PX_T03_CHILD_SCAN";

/// Runs a real scan in a child process for the crash test. Without the marker
/// environment variable it does nothing, so normal test runs ignore it.
#[test]
fn scan_source_child_worker_for_recovery_fixture_runs_helper() {
    let Ok(store) = std::env::var("PX_T03_CHILD_STORE") else {
        return;
    };
    let token = std::env::var("PX_T03_CHILD_TOKEN").expect("child token");
    let source = std::env::var("PX_T03_CHILD_SOURCE").expect("child source");
    let marker = PathBuf::from(std::env::var("PX_T03_CHILD_MARKER").expect("child marker"));

    let service = CatalogService::open_with_token(store, token);
    let mut announced = false;
    let request = json!({
        "documentToken": service.document_token(),
        "sourceId": source,
        "batchSize": 100,
    });
    let _ = service.scan_source(&request, &mut |event| {
        if !announced && event.phase == "commit" {
            announced = true;
            std::fs::write(&marker, b"committed").expect("publish the commit marker");
            // Hold the process here so the parent can kill it between batches.
            std::thread::sleep(Duration::from_secs(10));
        }
    });
    panic!("the child scan was expected to be killed after its first committed batch");
}

#[test]
fn scan_source_interrupted_import_swept_and_explicit_retry_keeps_identities() {
    let temp = TempDir::new("recovery-interrupted");
    let bulk = create_bulk(temp.path(), "Bulk", 250);
    let store = temp.store_path();
    let service = CatalogService::open(&store);
    let source = register(&service, &bulk, "Bulk");
    let token = service.document_token();
    drop(service);

    let marker = temp.path().join("commit.marker");
    let executable = std::env::current_exe().expect("the test binary path");
    let mut child = Command::new(executable)
        .arg("--exact")
        .arg("scan_source_child_worker_for_recovery_fixture_runs_helper")
        .arg("--nocapture")
        .arg("--test-threads=1")
        .env(CHILD_ENV, "1")
        .env("PX_T03_CHILD_STORE", &store)
        .env("PX_T03_CHILD_TOKEN", &token)
        .env("PX_T03_CHILD_SOURCE", &source)
        .env("PX_T03_CHILD_MARKER", &marker)
        .spawn()
        .expect("spawn the scanning child");

    let deadline = Instant::now() + Duration::from_secs(60);
    while !marker.exists() {
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("the child never committed its first batch");
        }
        if let Some(status) = child.try_wait().expect("poll the child") {
            panic!("the child exited before committing a batch: {status:?}");
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    // A real crash: no destructors, no finalisation, no clean shutdown.
    unsafe {
        libc::kill(child.id() as i32, libc::SIGKILL);
    }
    let status = child.wait().expect("reap the killed child");
    assert!(!status.success(), "the child was killed, not completed");

    // Before any reopen, the crashed process left exactly one committed batch
    // inside a run that is still marked running.
    let connection = open_db(&temp);
    let crashed_runs = run_rows(&connection, &source);
    assert_eq!(crashed_runs.len(), 1, "one run started");
    assert_eq!(crashed_runs[0].state, "running");
    assert_eq!(
        (
            crashed_runs[0].folders_seen,
            crashed_runs[0].items_seen,
            crashed_runs[0].items_added
        ),
        (1, 100, 100),
        "only the committed batch is accounted for"
    );
    let committed = item_rows(&connection, &source);
    assert_eq!(
        committed.len(),
        100,
        "the committed batch survived the crash"
    );
    let committed_revision = source_record(&connection, &source).revision;
    drop(connection);

    // Reopening recognises the interruption and keeps the committed rows.
    let service = CatalogService::open(&store);
    let interrupted = snapshot_of(&temp, &source);
    assert_eq!(interrupted.source.scan_state, "interrupted");
    assert_eq!(interrupted.source.revision, committed_revision);
    assert_eq!(interrupted.items, committed, "committed rows are retained");
    assert_eq!(interrupted.runs.len(), 1);
    assert_eq!(interrupted.runs[0].state, "interrupted");
    assert_eq!(
        (
            interrupted.runs[0].folders_seen,
            interrupted.runs[0].items_seen,
            interrupted.runs[0].items_added
        ),
        (1, 100, 100)
    );

    let status = service
        .catalog_status(&json!({ "documentToken": service.document_token() }))
        .expect("catalog status after the interrupted import");
    assert_eq!(status.roots[0].scan_state, "interrupted");
    assert_eq!(status.roots[0].item_count, 100);
    let last_scan = status.roots[0].last_scan.as_ref().expect("last scan");
    assert_eq!(last_scan.state, "interrupted");

    // The worktree's directory is replaced: confirmation is required, and the
    // 100 committed images keep their identity through it.
    std::fs::remove_dir_all(&bulk).expect("remove the registered directory");
    let bulk = create_bulk(temp.path(), "Bulk", 250);
    let error = service
        .ensure_source(&registration_request(&service, &bulk))
        .expect_err("a replaced root needs confirmation");
    let token = assert_replacement_required(&error);
    let unconfirmed = snapshot_of(&temp, &source);
    assert_eq!(
        unconfirmed.items, committed,
        "rows survive an unconfirmed replacement"
    );

    let confirmed = service
        .ensure_source(&confirmed_request(&service, &bulk, &token))
        .expect("the replacement is adopted on confirmation");
    assert_eq!(confirmed.root_identity, "replaced");
    assert_eq!(confirmed.source.scan_state, "interrupted");
    assert_eq!(
        snapshot_of(&temp, &source).items,
        committed,
        "confirmation preserves every committed row"
    );

    // An explicit retry from the beginning completes the import without
    // duplicating a row or changing an ID.
    let outcome = scan(&service, &source, Some(100));
    assert_eq!(outcome["state"], "completed");
    assert_eq!(outcome["itemsAdded"], 250);
    assert_eq!(outcome["foldersSeen"], 1);
    let after = snapshot_of(&temp, &source);
    assert_eq!(after.items.len(), 250, "250 rows, no duplicates");
    assert_eq!(
        after.runs.len(),
        2,
        "the interrupted run stays in the history"
    );
    assert_eq!(after.runs[0].state, "interrupted");
    assert_eq!(after.runs[1].state, "completed");
    assert_eq!(after.source.scan_state, "completed");

    let mut by_name = std::collections::HashMap::new();
    for (path, name, uuid) in &after.items {
        by_name.insert(format!("{path}/{name}"), uuid.clone());
    }
    for (path, name, uuid) in &committed {
        assert_eq!(
            by_name.get(&format!("{path}/{name}")),
            Some(uuid),
            "{path}/{name} keeps its public id across the retry"
        );
    }
}

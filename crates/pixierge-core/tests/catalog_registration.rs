mod support;

// PX-02-T01-AC03: repeated registration is idempotent, overlapping roots are
// rejected in both directions with a typed conflict, and transactions are
// enforceable and atomic.

use pixierge_core::catalog::{CatalogService, CatalogStore};
use rusqlite::Connection;
use serde_json::json;
use support::*;

fn count(connection: &Connection, table: &str) -> i64 {
    connection
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
}

#[test]
fn ensure_source_same_folder_readded_is_idempotent() {
    let temp = TempDir::new("idempotent");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let path = pictures.to_str().unwrap().to_owned();
    let service = CatalogService::open(&db);
    let token = service.document_token();

    let first = service
        .ensure_source(
            &json!({"documentToken": token, "rootPath": path, "displayName": "Pictures"}),
        )
        .unwrap();
    assert!(first.created);
    assert_eq!(first.root_identity, "same");

    for _ in 0..3 {
        let again = service
            .ensure_source(
                &json!({"documentToken": token, "rootPath": path, "displayName": "Pictures"}),
            )
            .unwrap();
        assert!(!again.created);
        assert_eq!(again.root_identity, "same");
        assert_eq!(again.source.id, first.source.id);
        assert_eq!(again.source.root_folder_id, first.source.root_folder_id);
        assert_eq!(again.source.revision, first.source.revision);
        assert_eq!(again.source.scan_state, "idle");
    }

    let connection = Connection::open(&db).unwrap();
    assert_eq!(count(&connection, "sources"), 1);
    assert_eq!(count(&connection, "folders"), 1);
}

#[test]
fn ensure_source_overlapping_roots_rejected_in_both_directions() {
    let temp = TempDir::new("overlap");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();

    let pictures_path = pictures.to_str().unwrap().to_owned();
    let registered = service
        .ensure_source(
            &json!({"documentToken": token, "rootPath": pictures_path, "displayName": "Pictures"}),
        )
        .unwrap();
    let pictures_id = registered.source.id.clone();

    // New root is contained by Pictures.
    let child = pictures.join("Sub");
    let error = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": child.to_str().unwrap(),
        }))
        .unwrap_err();
    assert_eq!(error.code(), "SOURCE_OVERLAPS");
    let envelope = serde_json::to_value(error.envelope()).unwrap();
    assert_eq!(envelope["retryable"], false);
    assert_eq!(
        envelope["message"],
        "This folder overlaps \"Pictures\". Choose a different folder."
    );
    assert_eq!(envelope["conflict"]["sourceId"], pictures_id);
    assert_eq!(envelope["conflict"]["displayName"], "Pictures");
    assert_eq!(envelope["conflict"]["relation"], "contained_by");

    // New root contains Pictures.
    let parent_path = temp.path().to_str().unwrap().to_owned();
    let error = service
        .ensure_source(&json!({"documentToken": token, "rootPath": parent_path}))
        .unwrap_err();
    assert_eq!(error.code(), "SOURCE_OVERLAPS");
    let envelope = serde_json::to_value(error.envelope()).unwrap();
    assert_eq!(envelope["conflict"]["sourceId"], pictures_id);
    assert_eq!(envelope["conflict"]["relation"], "contains");

    // Nothing was created by either rejected call.
    let connection = Connection::open(&db).unwrap();
    assert_eq!(count(&connection, "sources"), 1);
    assert_eq!(count(&connection, "folders"), 1);
}

#[test]
fn ensure_source_similarly_prefixed_siblings_are_not_overlaps() {
    let temp = TempDir::new("siblings");
    let pictures = create_pictures(temp.path());
    std::fs::create_dir_all(temp.path().join("Pictures2")).unwrap();
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();

    service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let sibling = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": temp.path().join("Pictures2").to_str().unwrap(),
            "displayName": "Pictures2",
        }))
        .unwrap();
    assert!(sibling.created);

    let connection = Connection::open(&db).unwrap();
    assert_eq!(count(&connection, "sources"), 2);
}

#[test]
fn store_open_duplicate_item_name_in_one_folder_is_rejected() {
    let temp = TempDir::new("item-unique");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let source_id = registered.source.id.clone();
    let root_folder = registered.source.root_folder_id.clone();
    drop(service);

    let mut store = CatalogStore::open(&db);
    let connection = store.connection_mut().unwrap();
    insert_item(
        connection,
        &source_id,
        &root_folder,
        "one.jpg",
        "jpg",
        20480,
    );

    let transaction = connection.transaction().unwrap();
    let duplicate = insert_raw(&transaction, &source_id, &root_folder, "one.jpg");
    assert!(duplicate.is_err(), "duplicate item name must be rejected");
    transaction.rollback().unwrap();
    assert_eq!(count(connection, "items"), 1);
}

#[test]
fn store_open_duplicate_child_name_rejected_independently_of_relative_path() {
    let temp = TempDir::new("folder-name-unique");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let source_id = registered.source.id.clone();
    let root_folder = registered.source.root_folder_id.clone();
    drop(service);

    let mut store = CatalogStore::open(&db);
    let connection = store.connection_mut().unwrap();
    let one =
        insert_folder_with_path(connection, &source_id, &root_folder, "One", "One", 1).unwrap();
    let two =
        insert_folder_with_path(connection, &source_id, &root_folder, "Two", "Two", 1).unwrap();
    insert_folder_with_path(connection, &source_id, &one, "Child", "One/Child", 2).unwrap();

    // Same parent and name, different relative path: only the parent/name key
    // can reject this.
    let duplicate = insert_folder_with_path(connection, &source_id, &one, "Child", "One/Other", 2);
    assert!(
        duplicate.is_err(),
        "duplicate folder name under one parent must be rejected"
    );

    // The same name under another parent is allowed.
    insert_folder_with_path(connection, &source_id, &two, "Child", "Two/Child", 2).unwrap();
    let children: i64 = connection
        .query_row(
            "SELECT count(*) FROM folders WHERE name = 'Child'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(children, 2);
}

#[test]
fn store_open_duplicate_relative_path_rejected_across_parents() {
    let temp = TempDir::new("relative-unique");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let source_id = registered.source.id.clone();
    let root_folder = registered.source.root_folder_id.clone();
    drop(service);

    let mut store = CatalogStore::open(&db);
    let connection = store.connection_mut().unwrap();
    let one =
        insert_folder_with_path(connection, &source_id, &root_folder, "One", "One", 1).unwrap();
    let two =
        insert_folder_with_path(connection, &source_id, &root_folder, "Two", "Two", 1).unwrap();
    insert_folder_with_path(connection, &source_id, &one, "X", "Shared", 2).unwrap();

    // Different name and different parent, identical relative path: only the
    // per-source relative-path key can reject this.
    let duplicate = insert_folder_with_path(connection, &source_id, &two, "Y", "Shared", 2);
    assert!(
        duplicate.is_err(),
        "duplicate relative path must be rejected"
    );
}

#[test]
fn ensure_source_root_folder_insert_failure_rolls_back() {
    let temp = TempDir::new("rollback");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();
    let request = json!({
        "documentToken": token,
        "rootPath": pictures.to_str().unwrap(),
        "displayName": "Pictures",
    });

    // Inject a failure into the root-folder insert, after the source insert in
    // the same registration transaction, and drive it through the real entry
    // point.
    {
        let connection = Connection::open(&db).unwrap();
        connection
            .execute_batch(
                "CREATE TRIGGER harness_fail_root BEFORE INSERT ON folders \
                 WHEN NEW.relative_path = '' \
                 BEGIN SELECT RAISE(ABORT, 'injected root folder failure'); END;",
            )
            .unwrap();
    }

    let error = service.ensure_source(&request).unwrap_err();
    assert_eq!(error.code(), "STORE_UNAVAILABLE");

    let connection = Connection::open(&db).unwrap();
    assert_eq!(count(&connection, "sources"), 0);
    assert_eq!(count(&connection, "folders"), 0);
    connection
        .execute_batch("DROP TRIGGER harness_fail_root;")
        .unwrap();
    drop(connection);

    // With the injected failure gone the same registration succeeds, proving
    // the rollback did not leave a partial source behind.
    let registered = service.ensure_source(&request).unwrap();
    assert!(registered.created);
}

#[test]
fn ensure_source_path_aliases_resolve_to_one_source() {
    let temp = TempDir::new("aliases");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();
    let canonical = pictures.to_str().unwrap().to_owned();
    let base = temp.path().to_str().unwrap().to_owned();

    let first = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": canonical,
            "displayName": "Pictures",
        }))
        .unwrap();
    assert!(first.created);

    for alias in [
        format!("{base}//Pictures"),
        format!("{base}/./Pictures"),
        format!("{base}/Pictures/Sub/.."),
        // Owner amendment A-1: one or more trailing separators are the same root.
        format!("{base}/Pictures/"),
        format!("{base}/Pictures///"),
    ] {
        let again = service
            .ensure_source(&json!({
                "documentToken": token,
                "rootPath": alias,
                "displayName": "Pictures",
            }))
            .unwrap();
        assert!(!again.created, "{alias} must not create a source");
        assert_eq!(again.source.id, first.source.id);
        assert_eq!(again.source.root_folder_id, first.source.root_folder_id);
    }

    let connection = Connection::open(&db).unwrap();
    assert_eq!(count(&connection, "sources"), 1);
    let (root_path, path_fold): (String, String) = connection
        .query_row("SELECT root_path, path_fold FROM sources", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(root_path, canonical, "the canonical spelling is stored");
    assert_eq!(path_fold, pixierge_core::catalog::fold::fold(&canonical));
}

#[test]
fn ensure_source_symlinked_roots_rejected_with_access_denied() {
    let temp = TempDir::new("symlink");
    let pictures = create_pictures(temp.path());
    let link = temp.path().join("PicturesLink");
    std::os::unix::fs::symlink(&pictures, &link).unwrap();
    let db = temp.store_path();
    let service = CatalogService::open(&db);

    let error = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": link.to_str().unwrap(),
        }))
        .unwrap_err();
    assert_eq!(error.code(), "ACCESS_DENIED");
    let connection = Connection::open(&db).unwrap();
    assert_eq!(count(&connection, "sources"), 0);
}

#[test]
fn ensure_source_symlink_bearing_roots_rejected_even_through_dotdot() {
    let temp = TempDir::new("symlink-dotdot");
    let _pictures = create_pictures(temp.path());
    let outside = std::env::temp_dir()
        .canonicalize()
        .expect("temporary directory resolves");

    // `Link` points outside the root, so `Link/..` is not the lexical parent.
    let link = temp.path().join("Link");
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    // `ParentLink` points at the root's parent, so a child through it is not
    // the lexical child.
    let parent_link = temp.path().join("ParentLink");
    std::os::unix::fs::symlink(temp.path(), &parent_link).unwrap();

    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();

    let dotdot = format!("{}/Link/..", temp.path().to_str().unwrap());
    let error = service
        .ensure_source(&json!({"documentToken": token, "rootPath": dotdot}))
        .unwrap_err();
    assert_eq!(error.code(), "ACCESS_DENIED");

    let via_parent = parent_link.join("Pictures");
    let error = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": via_parent.to_str().unwrap(),
        }))
        .unwrap_err();
    assert_eq!(error.code(), "ACCESS_DENIED");

    // The direct symlink itself is rejected as before.
    let error = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": link.to_str().unwrap(),
        }))
        .unwrap_err();
    assert_eq!(error.code(), "ACCESS_DENIED");

    let connection = Connection::open(&db).unwrap();
    assert_eq!(count(&connection, "sources"), 0);
}

#[test]
fn source_state_root_that_becomes_symlink_bearing_reports_missing() {
    let temp = TempDir::new("symlink-after");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();
    let registered = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let source_id = registered.source.id.clone();

    // The recorded root is replaced by a symlink to another directory.
    std::fs::rename(&pictures, temp.path().join("Pictures-real")).unwrap();
    let elsewhere = temp.path().join("Elsewhere");
    std::fs::create_dir_all(&elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &pictures).unwrap();

    let state = serde_json::to_value(
        service
            .source_state(&json!({"documentToken": token, "sourceId": source_id}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        state["availability"], "missing",
        "a symlink-bearing root is not the recorded directory"
    );

    let error = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": pictures.to_str().unwrap(),
        }))
        .unwrap_err();
    assert_eq!(error.code(), "ACCESS_DENIED");
}

fn insert_raw(
    connection: &Connection,
    source_uuid: &str,
    folder_uuid: &str,
    name: &str,
) -> rusqlite::Result<usize> {
    let (source_id, folder_id): (i64, i64) = connection.query_row(
        "SELECT s.id, f.id FROM sources s, folders f WHERE s.uuid = ?1 AND f.uuid = ?2",
        [source_uuid, folder_uuid],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    connection.execute(
        "INSERT INTO items \
         (uuid, source_id, folder_id, name, name_fold, extension, byte_size, modified_ns, \
          created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, 'jpg', 10, 1, \
                 '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')",
        rusqlite::params![new_uuid(), source_id, folder_id, name, name.to_lowercase()],
    )
}

fn insert_folder_with_path(
    connection: &Connection,
    source_uuid: &str,
    parent_uuid: &str,
    name: &str,
    relative_path: &str,
    depth: i64,
) -> rusqlite::Result<String> {
    let (source_id, parent_id): (i64, i64) = connection.query_row(
        "SELECT s.id, f.id FROM sources s, folders f WHERE s.uuid = ?1 AND f.uuid = ?2",
        [source_uuid, parent_uuid],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let uuid = new_uuid();
    connection.execute(
        "INSERT INTO folders \
         (uuid, source_id, parent_id, name, name_fold, relative_path, depth, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '2026-12-11T00:00:00Z')",
        rusqlite::params![
            uuid,
            source_id,
            parent_id,
            name,
            name.to_lowercase(),
            relative_path,
            depth
        ],
    )?;
    Ok(uuid)
}

#[test]
fn ensure_source_missing_display_name_defaults_to_folder_name() {
    let temp = TempDir::new("default-name");
    let books = create_books(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": books.to_str().unwrap(),
        }))
        .unwrap();
    assert_eq!(registered.source.display_name, "Books");
}

#[test]
fn ensure_source_replaced_directory_requires_confirmation_then_keeps_identity() {
    let temp = TempDir::new("replaced");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let path = pictures.to_str().unwrap().to_owned();
    let service = CatalogService::open(&db);
    let token = service.document_token();

    let first = service
        .ensure_source(
            &json!({"documentToken": token, "rootPath": path, "displayName": "Pictures"}),
        )
        .unwrap();
    drop(service);

    // Replace the directory at the same path: new inode, same name.
    std::fs::remove_dir_all(&pictures).unwrap();
    std::fs::create_dir_all(&pictures).unwrap();

    let service = CatalogService::open(&db);
    let token = service.document_token();
    let request = json!({"documentToken": token, "rootPath": path, "displayName": "Pictures"});

    // Nothing is adopted before the owner confirms the replacement.
    let error = service.ensure_source(&request).unwrap_err();
    assert_eq!(error.code(), "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION");
    let envelope = serde_json::to_value(error.envelope()).unwrap();
    assert_eq!(
        envelope["message"],
        "A different folder is at this location."
    );
    assert_eq!(envelope["retryable"], false);
    let replacement_token = envelope["replacementToken"]
        .as_str()
        .expect("the refusal carries a confirmation token")
        .to_owned();
    assert!(uuid::Uuid::parse_str(&replacement_token).is_ok());

    {
        let connection = Connection::open(&db).unwrap();
        let (revision, scan_state): (i64, String) = connection
            .query_row(
                "SELECT revision, scan_state FROM sources WHERE uuid = ?1",
                [&first.source.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(revision, first.source.revision, "no revision step");
        assert_eq!(scan_state, "idle", "no state change before confirmation");
    }

    // The original candidate still confirms normally.
    let mut confirmed = request.clone();
    confirmed["replacementToken"] = json!(replacement_token);
    let again = service.ensure_source(&confirmed).unwrap();
    assert!(!again.created);
    assert_eq!(again.root_identity, "replaced");
    assert_eq!(again.source.id, first.source.id);
    assert_eq!(again.source.root_folder_id, first.source.root_folder_id);
    assert_eq!(again.source.revision, first.source.revision + 1);
    assert_eq!(again.source.scan_state, "interrupted");
    assert_eq!(again.source.availability, "available");

    let connection = Connection::open(&db).unwrap();
    assert_eq!(count(&connection, "sources"), 1);
}

mod support;

// PX-02-T01-AC04: payloads carry durable UUIDs rather than rowids or persisted
// `File`/blob data, reads are bounded, and an unavailable source is
// distinguishable from an empty one.

use base64::Engine;
use pixierge_core::catalog::CatalogService;
use rusqlite::Connection;
use serde_json::{json, Value};
use support::*;

fn inspect(path: &std::path::Path) -> Connection {
    let connection = Connection::open(path).expect("inspect catalog");
    connection
        .busy_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    connection
}

fn assert_uuid_v7(value: &Value, context: &str) {
    let text = value
        .as_str()
        .unwrap_or_else(|| panic!("{context} is not a string"));
    let parsed = uuid::Uuid::parse_str(text).unwrap_or_else(|_| panic!("{context} is not a uuid"));
    assert_eq!(parsed.get_version_num(), 7, "{context} is not UUIDv7");
}

fn walk(value: &Value, visit: &mut impl FnMut(&str, &Value)) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                visit(key, child);
                walk(child, visit);
            }
        }
        Value::Array(items) => {
            for item in items {
                walk(item, visit);
            }
        }
        _ => {}
    }
}

fn assert_ids_are_uuid_v7(payload: &Value, identifier_keys: &[&str]) {
    walk(payload, &mut |key, child| {
        if identifier_keys.contains(&key) && !child.is_null() {
            assert_uuid_v7(child, key);
        }
    });
}

fn decode_cursor(raw: &str) -> Value {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw)
        .expect("cursor is base64url");
    serde_json::from_slice(&bytes).expect("cursor is json")
}

fn encode_cursor(value: &Value) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(value).unwrap())
}

#[test]
fn list_items_payloads_expose_uuid_v7_instead_of_rowids() {
    let temp = TempDir::new("payloads");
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

    let connection = inspect(&db);
    let sub = insert_folder(&connection, &source_id, None, "Sub", "Sub", 1);
    insert_item(
        &connection,
        &source_id,
        &root_folder,
        "one.jpg",
        "jpg",
        20480,
    );
    insert_item(&connection, &source_id, &sub, "two.png", "png", 8192);
    drop(connection);

    let token = service.document_token();
    let status = serde_json::to_value(
        service
            .catalog_status(&json!({"documentToken": token}))
            .unwrap(),
    )
    .unwrap();
    let folders = serde_json::to_value(
        service
            .list_folders(&json!({"documentToken": token, "sourceId": source_id}))
            .unwrap(),
    )
    .unwrap();
    let items = serde_json::to_value(
        service
            .list_items(&json!({"documentToken": token, "folderId": sub}))
            .unwrap(),
    )
    .unwrap();
    let state = serde_json::to_value(
        service
            .source_state(&json!({"documentToken": token, "sourceId": source_id}))
            .unwrap(),
    )
    .unwrap();

    assert_ids_are_uuid_v7(&status, &["sourceId", "rootFolderId", "id"]);
    assert_ids_are_uuid_v7(&folders, &["id", "parentId"]);
    assert_ids_are_uuid_v7(&items, &["id", "folderId"]);
    assert_ids_are_uuid_v7(&state, &["sourceId", "id"]);

    // Item payloads name the six approved fields and no path or content.
    let item = &items["items"][0];
    let mut keys: Vec<&str> = item
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        vec![
            "byteSize",
            "extension",
            "folderId",
            "id",
            "modifiedAt",
            "name"
        ]
    );
    assert_eq!(item["modifiedAt"], FIXED_MODIFIED_AT);
    assert_eq!(item["byteSize"], 8192);
    assert_eq!(item["extension"], "png");
    assert!(item.get("path").is_none());
    assert!(item.get("data").is_none());
    assert!(item.get("url").is_none());

    // Folder payloads carry UUIDs too.
    for folder in folders["folders"].as_array().unwrap() {
        assert_uuid_v7(&folder["id"], "folder id");
        assert_uuid_v7(&folder["parentId"], "folder parent");
    }
    assert_eq!(folders["revision"], 1);
    assert_eq!(items["totalItems"], 1);

    // The internal row ids exist only inside the database.
    let connection = inspect(&db);
    let internal: Vec<i64> = connection
        .prepare("SELECT id FROM items ORDER BY id")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let mut serialised = serde_json::to_string(&items).unwrap();
    serialised.push_str(&serde_json::to_string(&folders).unwrap());
    for id in internal {
        assert!(
            !serialised.contains(&format!("\"id\":{id}")),
            "payload exposed internal row id {id}"
        );
    }
}

#[test]
fn list_folders_keyset_paging_is_ordered_and_stable() {
    let temp = TempDir::new("paging");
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

    let connection = inspect(&db);
    let mut folder_ids = Vec::new();
    for name in ["Alpha", "beta", "Gamma", "delta", "Epsilon"] {
        folder_ids.push(insert_folder(&connection, &source_id, None, name, name, 1));
    }
    let mut item_ids = Vec::new();
    for (name, extension) in [
        ("a.png", "png"),
        ("B.png", "png"),
        ("c.png", "png"),
        ("D.png", "png"),
        ("e.png", "png"),
    ] {
        item_ids.push(insert_item(
            &connection,
            &source_id,
            &root_folder,
            name,
            extension,
            10,
        ));
    }
    drop(connection);

    let token = service.document_token();
    let mut seen_folders = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut request = json!({"documentToken": token, "sourceId": source_id, "limit": 2});
        if let Some(cursor) = &cursor {
            request["cursor"] = json!(cursor);
        }
        let page = serde_json::to_value(service.list_folders(&request).unwrap()).unwrap();
        for folder in page["folders"].as_array().unwrap() {
            seen_folders.push(folder["name"].as_str().unwrap().to_owned());
        }
        assert_eq!(page["revision"], 1);
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(
        seen_folders,
        vec!["Alpha", "beta", "delta", "Epsilon", "Gamma"],
        "binary order over folded names, deterministic across pages"
    );

    let mut seen_items = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    loop {
        let mut request = json!({"documentToken": token, "folderId": root_folder, "limit": 2});
        if let Some(cursor) = &cursor {
            request["cursor"] = json!(cursor);
        }
        let page = serde_json::to_value(service.list_items(&request).unwrap()).unwrap();
        assert_eq!(page["totalItems"], 5);
        for item in page["items"].as_array().unwrap() {
            seen_items.push(item["name"].as_str().unwrap().to_owned());
        }
        pages += 1;
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        if let Some(raw) = &cursor {
            assert!(raw.is_ascii());
            assert!(raw.len() <= 512);
            assert!(
                raw.len() <= 128,
                "cursors stay compact regardless of name length"
            );
            let decoded = decode_cursor(raw);
            assert!(decoded.get("id").is_none(), "cursor must not carry a rowid");
            assert_eq!(decoded["revision"], 1);
            assert_uuid_v7(&decoded["uuid"], "cursor uuid");
            assert_eq!(
                decoded.as_object().unwrap().len(),
                3,
                "cursor carries only v, revision and uuid"
            );
        } else {
            break;
        }
    }
    assert_eq!(pages, 3);
    assert_eq!(
        seen_items,
        vec!["a.png", "B.png", "c.png", "D.png", "e.png"]
    );
    assert_eq!(seen_items.len(), item_ids.len());
}

#[test]
fn list_items_cursor_after_committed_write_returns_stale_cursor_error() {
    let temp = TempDir::new("stale");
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
    let connection = inspect(&db);
    insert_item(&connection, &source_id, &root_folder, "a.png", "png", 10);
    insert_item(&connection, &source_id, &root_folder, "b.png", "png", 10);
    insert_item(&connection, &source_id, &root_folder, "c.png", "png", 10);
    drop(connection);

    let token = service.document_token();
    let first = service
        .list_items(&json!({"documentToken": token, "folderId": root_folder, "limit": 1}))
        .unwrap();
    let cursor = first.next_cursor.expect("first page has a cursor");

    // A committed batch bumps the source revision.
    let connection = inspect(&db);
    bump_revision(&connection, &source_id);
    drop(connection);

    let error = service
        .list_items(&json!({
            "documentToken": token,
            "folderId": root_folder,
            "limit": 1,
            "cursor": cursor,
        }))
        .unwrap_err();
    assert_eq!(error.code(), "STALE_CURSOR");
    assert!(error.retryable());
}

#[test]
fn source_state_moved_root_reports_missing_not_empty() {
    let temp = TempDir::new("unavailable");
    let pictures = create_pictures(temp.path());
    let books = create_books(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();

    let pictures_registration = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let pictures_id = pictures_registration.source.id.clone();
    let root_folder = pictures_registration.source.root_folder_id.clone();
    let books_registration = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": books.to_str().unwrap(),
            "displayName": "Books",
        }))
        .unwrap();
    let books_id = books_registration.source.id.clone();
    let books_root = books_registration.source.root_folder_id.clone();

    let connection = inspect(&db);
    insert_item(
        &connection,
        &pictures_id,
        &root_folder,
        "one.jpg",
        "jpg",
        20480,
    );
    insert_item(
        &connection,
        &pictures_id,
        &root_folder,
        "two.png",
        "png",
        8192,
    );
    drop(connection);

    // The Pictures folder moves while the app is closed.
    std::fs::rename(&pictures, temp.path().join("Pictures-moved")).unwrap();

    // Relaunch: a new service on the same store must report the same state.
    drop(service);
    let service = CatalogService::open(&db);
    let token = service.document_token();

    let state = serde_json::to_value(
        service
            .source_state(&json!({"documentToken": token, "sourceId": pictures_id}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(state["availability"], "missing");
    assert_eq!(state["itemCount"], 2);
    assert_eq!(state["scanState"], "idle");

    // Reads still return the last-known rows.
    let items = service
        .list_items(&json!({"documentToken": token, "folderId": root_folder}))
        .unwrap();
    assert_eq!(items.total_items, 2);
    assert_eq!(items.items.len(), 2);

    let status = serde_json::to_value(
        service
            .catalog_status(&json!({"documentToken": token}))
            .unwrap(),
    )
    .unwrap();
    let roots = status["roots"].as_array().unwrap();
    assert_eq!(roots.len(), 2);
    let missing = roots
        .iter()
        .find(|root| root["sourceId"] == pictures_id)
        .unwrap();
    assert_eq!(missing["availability"], "missing");
    assert_eq!(missing["itemCount"], 2);

    // An empty but available library is different from a missing one.
    let empty_state = serde_json::to_value(
        service
            .source_state(&json!({"documentToken": token, "sourceId": books_id}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(empty_state["availability"], "available");
    assert_eq!(empty_state["itemCount"], 0);
    let empty_items = service
        .list_items(&json!({"documentToken": token, "folderId": books_root}))
        .unwrap();
    assert_eq!(empty_items.total_items, 0);
    assert!(empty_items.items.is_empty());

    // A missing folder cannot be registered again.
    let error = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": pictures.to_str().unwrap(),
        }))
        .unwrap_err();
    assert_eq!(error.code(), "ACCESS_DENIED");
    assert!(error.retryable());
}

#[test]
fn catalog_status_missing_invalid_or_rotated_document_token_rejected() {
    let temp = TempDir::new("tokens");
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();

    assert_eq!(
        service.catalog_status(&json!({})).unwrap_err().code(),
        "SOURCE_EXPIRED"
    );
    assert_eq!(
        service
            .catalog_status(&json!({"documentToken": "not a token!"}))
            .unwrap_err()
            .code(),
        "INVALID_REQUEST"
    );
    assert_eq!(
        service
            .catalog_status(&json!({"documentToken": "0193b1a0-0000-7000-8000-000000000000"}))
            .unwrap_err()
            .code(),
        "SOURCE_EXPIRED"
    );
    assert!(service
        .catalog_status(&json!({"documentToken": token}))
        .is_ok());

    // Rotation makes the previous token stale.
    let rotated = service.rotate_document_token();
    assert_ne!(rotated, token);
    assert_eq!(
        service
            .catalog_status(&json!({"documentToken": token}))
            .unwrap_err()
            .code(),
        "SOURCE_EXPIRED"
    );
    assert!(service
        .catalog_status(&json!({"documentToken": rotated}))
        .is_ok());
}

#[test]
fn ensure_source_persisted_store_has_no_file_handles_or_blob_urls() {
    let temp = TempDir::new("persistence");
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
    let connection = inspect(&db);
    insert_item(
        &connection,
        &source_id,
        &root_folder,
        "one.jpg",
        "jpg",
        20480,
    );
    drop(connection);
    drop(service);

    let connection = Connection::open(&db).unwrap();
    for table in ["sources", "folders", "items", "scan_runs"] {
        let mut statement = connection
            .prepare(&format!("PRAGMA table_info({table})"))
            .unwrap();
        let columns: Vec<(String, String)> = statement
            .query_map([], |row| Ok((row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(!columns.is_empty());
        for (name, column_type) in columns {
            assert!(
                !column_type.to_ascii_uppercase().contains("BLOB"),
                "{table}.{name} must not be a BLOB column"
            );
            let lowered = name.to_ascii_lowercase();
            assert!(!lowered.contains("url"), "{table}.{name} is a URL column");
            assert!(!lowered.contains("blob"), "{table}.{name} is a blob column");
        }
    }
    drop(connection);

    let bytes = std::fs::read(&db).unwrap();
    let haystack = String::from_utf8_lossy(&bytes);
    assert!(!haystack.contains("blob:"));
    assert!(!haystack.contains("file://"));
}

#[test]
fn rebuild_catalog_unconfirmed_or_healthy_store_returns_invalid_request() {
    let temp = TempDir::new("confirm");
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();

    let error = service
        .rebuild_catalog(&json!({"documentToken": token}))
        .unwrap_err();
    assert_eq!(error.code(), "INVALID_REQUEST");
    let error = service
        .rebuild_catalog(&json!({"documentToken": token, "confirm": "rebuild"}))
        .unwrap_err();
    assert_eq!(error.code(), "INVALID_REQUEST");
    let error = service
        .rebuild_catalog(&json!({"documentToken": token, "confirm": "REBUILD"}))
        .unwrap_err();
    assert_eq!(
        error.code(),
        "INVALID_REQUEST",
        "a healthy store is never rebuilt"
    );
    assert!(db.exists());

    // Page sizes are bounded.
    let error = service
        .list_folders(&json!({
            "documentToken": token,
            "sourceId": "0193b1a0-0000-7000-8000-000000000000",
            "limit": 501,
        }))
        .unwrap_err();
    assert_eq!(error.code(), "INVALID_REQUEST");
    let error = service
        .list_folders(&json!({
            "documentToken": token,
            "sourceId": "0193b1a0-0000-7000-8000-000000000000",
            "limit": 0,
        }))
        .unwrap_err();
    assert_eq!(error.code(), "INVALID_REQUEST");
}

#[test]
fn list_folders_long_names_page_through_compact_cursors() {
    let temp = TempDir::new("long-names");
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

    // 220 quotes escape to 440 characters inside JSON. The old cursor body
    // embedded the folded name and crossed the 512-character decoder cap.
    let long_a = format!("{}A", "\"".repeat(220));
    let long_b = format!("{}B", "\"".repeat(220));
    let item_a = format!("{}a.png", "\"".repeat(220));
    let item_b = format!("{}b.png", "\"".repeat(220));
    let connection = inspect(&db);
    insert_folder(&connection, &source_id, None, &long_a, &long_a, 1);
    insert_folder(&connection, &source_id, None, &long_b, &long_b, 1);
    insert_item(&connection, &source_id, &root_folder, &item_a, "png", 10);
    insert_item(&connection, &source_id, &root_folder, &item_b, "png", 10);
    drop(connection);

    let token = service.document_token();
    let first = service
        .list_folders(&json!({
            "documentToken": token,
            "sourceId": source_id,
            "limit": 1,
        }))
        .unwrap();
    assert_eq!(first.folders[0].name, long_a);
    let cursor = first.next_cursor.expect("first folder page has a cursor");
    assert!(
        cursor.len() <= 128,
        "cursor length must not depend on the name: {}",
        cursor.len()
    );
    let second = service
        .list_folders(&json!({
            "documentToken": token,
            "sourceId": source_id,
            "limit": 1,
            "cursor": cursor,
        }))
        .unwrap();
    assert_eq!(second.folders.len(), 1);
    assert_eq!(second.folders[0].name, long_b);
    assert!(second.next_cursor.is_none());

    let first = service
        .list_items(&json!({
            "documentToken": token,
            "folderId": root_folder,
            "limit": 1,
        }))
        .unwrap();
    assert_eq!(first.items[0].name, item_a);
    let cursor = first.next_cursor.expect("first item page has a cursor");
    assert!(cursor.len() <= 128);
    let second = service
        .list_items(&json!({
            "documentToken": token,
            "folderId": root_folder,
            "limit": 1,
            "cursor": cursor,
        }))
        .unwrap();
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.items[0].name, item_b);
    assert_eq!(second.total_items, 2);
    assert!(second.next_cursor.is_none());
}

#[test]
fn list_items_tampered_cursor_never_skips_rows() {
    let temp = TempDir::new("tamper");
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

    let connection = inspect(&db);
    let a = insert_item(&connection, &source_id, &root_folder, "a.png", "png", 10);
    let b = insert_item(&connection, &source_id, &root_folder, "b.png", "png", 10);
    let c = insert_item(&connection, &source_id, &root_folder, "c.png", "png", 10);
    let other_folder = insert_folder(&connection, &source_id, None, "Other", "Other", 1);
    let foreign = insert_item(&connection, &source_id, &other_folder, "d.png", "png", 10);
    drop(connection);

    let token = service.document_token();
    // A real first page anchors at a.png.
    let first = service
        .list_items(&json!({
            "documentToken": token,
            "folderId": root_folder,
            "limit": 1,
        }))
        .unwrap();
    assert_eq!(first.items[0].id, a);
    assert!(first.next_cursor.is_some());

    // The token cannot carry a sort key: an extra field is ignored and the next
    // page is still the real successor of the anchor.
    let forged = encode_cursor(&json!({
        "v": 1,
        "revision": 1,
        "uuid": a,
        "name_fold": "zzzzzz",
    }));
    let page = service
        .list_items(&json!({
            "documentToken": token,
            "folderId": root_folder,
            "limit": 1,
            "cursor": forged,
        }))
        .unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].id, b, "a forged sort key must not skip rows");

    // Re-anchoring to a later real row is legitimate but still scoped.
    let re_anchored = encode_cursor(&json!({"v": 1, "revision": 1, "uuid": c}));
    let page = service
        .list_items(&json!({
            "documentToken": token,
            "folderId": root_folder,
            "limit": 1,
            "cursor": re_anchored,
        }))
        .unwrap();
    assert!(page.items.is_empty());

    // A token naming a row from another folder cannot anchor here.
    let foreign_token = encode_cursor(&json!({"v": 1, "revision": 1, "uuid": foreign}));
    let error = service
        .list_items(&json!({
            "documentToken": token,
            "folderId": root_folder,
            "limit": 1,
            "cursor": foreign_token,
        }))
        .unwrap_err();
    assert_eq!(error.code(), "STALE_CURSOR");

    // A revision that no longer matches cannot be honoured.
    let stale = encode_cursor(&json!({"v": 1, "revision": 2, "uuid": a}));
    let error = service
        .list_items(&json!({
            "documentToken": token,
            "folderId": root_folder,
            "limit": 1,
            "cursor": stale,
        }))
        .unwrap_err();
    assert_eq!(error.code(), "STALE_CURSOR");

    // Unknown versions and non-UUID anchors are malformed, not stale.
    for malformed in [
        json!({"v": 2, "revision": 1, "uuid": a}),
        json!({"v": 1, "revision": 1, "uuid": "not-a-uuid"}),
        json!({"revision": 1, "uuid": a}),
    ] {
        let token = encode_cursor(&malformed);
        let error = service
            .list_items(&json!({
                "documentToken": service.document_token(),
                "folderId": root_folder,
                "limit": 1,
                "cursor": token,
            }))
            .unwrap_err();
        assert_eq!(error.code(), "INVALID_REQUEST", "{malformed}");
    }
}

#[test]
fn list_folders_descendant_counts_stay_within_source_and_depth() {
    let temp = TempDir::new("descendants");
    let pictures = create_pictures(temp.path());
    let books = create_books(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();
    let pictures_registration = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let books_registration = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": books.to_str().unwrap(),
            "displayName": "Books",
        }))
        .unwrap();
    let pictures_id = pictures_registration.source.id.clone();
    let pictures_root = pictures_registration.source.root_folder_id.clone();
    let books_id = books_registration.source.id.clone();
    let books_root = books_registration.source.root_folder_id.clone();

    let connection = inspect(&db);
    let sub = insert_folder(&connection, &pictures_id, None, "Sub", "Sub", 1);
    let deep = insert_folder(&connection, &pictures_id, Some(&sub), "Deep", "Sub/Deep", 2);
    insert_item(&connection, &pictures_id, &deep, "deep.png", "png", 10);
    insert_item(
        &connection,
        &pictures_id,
        &pictures_root,
        "root.png",
        "png",
        10,
    );
    insert_item(&connection, &books_id, &books_root, "cover.jpg", "jpg", 10);

    let sub_summary = |service: &CatalogService| -> Value {
        let page = service
            .list_folders(&json!({
                "documentToken": service.document_token(),
                "sourceId": pictures_id,
                "parentId": null,
            }))
            .unwrap();
        serde_json::to_value(page).unwrap()["folders"]
            .as_array()
            .unwrap()
            .iter()
            .find(|folder| folder["name"] == "Sub")
            .unwrap()
            .clone()
    };
    let before = sub_summary(&service);
    assert_eq!(before["itemCount"], 0);
    assert_eq!(before["descendantItemCount"], 1);

    // A cross-source parent link is permitted by the single-column foreign key
    // but must not leak into either source's counts.
    let leak = insert_folder(&connection, &books_id, Some(&sub), "Leak", "Sub/Leak", 2);
    insert_item(&connection, &books_id, &leak, "leak.png", "png", 10);
    // A depth discontinuity is an integrity violation the walk must not follow.
    let broken = insert_folder(
        &connection,
        &pictures_id,
        Some(&deep),
        "Broken",
        "Sub/Deep/Broken",
        5,
    );
    insert_item(&connection, &pictures_id, &broken, "hidden.png", "png", 10);
    drop(connection);

    let after = sub_summary(&service);
    assert_eq!(after["itemCount"], 0, "Sub has no direct items of its own");
    assert_eq!(
        after["childFolderCount"], 1,
        "a folder owned by another source is not a child here"
    );
    assert_eq!(
        after["descendantItemCount"], 1,
        "cross-source and depth-broken rows are not counted"
    );

    let books_root_page = serde_json::to_value(
        service
            .list_folders(&json!({
                "documentToken": service.document_token(),
                "sourceId": books_id,
                "parentId": books_root,
            }))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(books_root_page["folders"].as_array().unwrap().len(), 0);
    let books_state = serde_json::to_value(
        service
            .source_state(&json!({"documentToken": service.document_token(), "sourceId": books_id}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        books_state["itemCount"], 2,
        "Books counts its own rows: cover.jpg and the cross-linked leak.png"
    );
    assert_eq!(
        after["descendantItemCount"], 1,
        "Pictures never counts a row owned by another source, so nothing is double counted"
    );
}

mod support;

use std::collections::BTreeMap;
use std::time::Duration;

use pixierge_core::catalog::{CatalogError, CatalogService};
use rusqlite::Connection;
use serde_json::{json, Value};
use support::*;

struct Fixture {
    service: CatalogService,
    source: String,
    root: String,
    folders: BTreeMap<String, String>,
    items: BTreeMap<(String, String), String>,
    temp: TempDir,
}

fn add_folder(
    conn: &Connection,
    source: &str,
    folders: &mut BTreeMap<String, String>,
    path: &str,
) -> String {
    let (parent_path, name) = match path.rsplit_once('/') {
        Some((parent, name)) => (parent.to_owned(), name.to_owned()),
        None => (String::new(), path.to_owned()),
    };
    let depth = path.matches('/').count() as i64 + 1;
    let parent = folders.get(&parent_path).expect("parent exists").clone();
    let uuid = insert_folder(conn, source, Some(&parent), &name, path, depth);
    folders.insert(path.to_owned(), uuid.clone());
    uuid
}

fn add_item(
    conn: &Connection,
    source: &str,
    folders: &BTreeMap<String, String>,
    items: &mut BTreeMap<(String, String), String>,
    folder: &str,
    name: &str,
) -> String {
    let folder_uuid = folders.get(folder).expect("folder exists").clone();
    let uuid = insert_item(conn, source, &folder_uuid, name, "jpg", 1024);
    items.insert((folder.to_owned(), name.to_owned()), uuid.clone());
    uuid
}

fn fixture() -> Fixture {
    let temp = TempDir::new("locate");
    let pictures = temp.path().join("Pictures");
    std::fs::create_dir_all(&pictures).unwrap();
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .expect("register source");
    let source = registered.source.id.clone();
    let root = registered.source.root_folder_id.clone();
    let connection = Connection::open(&db).unwrap();
    connection.busy_timeout(Duration::from_secs(5)).unwrap();
    let mut folders = BTreeMap::from([(String::new(), root.clone())]);
    for path in ["Alpine", "Alpine/2024", "Café", "Linear"] {
        add_folder(&connection, &source, &mut folders, path);
    }
    let mut items = BTreeMap::new();
    for (folder, name) in [
        ("", "cover.jpg"),
        ("Alpine", "a.jpg"),
        ("Alpine", "b.jpg"),
        ("Alpine", "Mountain.jpg"),
        ("Alpine/2024", "Mountain.jpg"),
        ("Café", "Mountain.jpg"),
        ("Café", "c.jpg"),
    ] {
        add_item(&connection, &source, &folders, &mut items, folder, name);
    }
    drop(connection);
    Fixture {
        service,
        source,
        root,
        folders,
        items,
        temp,
    }
}

impl Fixture {
    fn folder(&self, path: &str) -> &str {
        &self.folders[path]
    }

    fn item(&self, folder: &str, name: &str) -> &str {
        &self.items[&(folder.to_owned(), name.to_owned())]
    }
}

fn code(result: Result<impl std::fmt::Debug, CatalogError>) -> &'static str {
    result.expect_err("expected failure").code()
}

fn locate(service: &CatalogService, mut body: Value) -> Value {
    body["documentToken"] = json!(service.document_token());
    serde_json::to_value(service.locate_catalog_item(&body).expect("locate succeeds")).unwrap()
}

#[test]
fn locate_catalog_item_browse_mode_returns_aligned_window_exact_count_and_both_adjacent_windows() {
    let fixture = fixture();
    let linear = fixture.folder("Linear").to_owned();
    let connection = Connection::open(fixture.temp.store_path()).unwrap();
    let mut items = fixture.items.clone();
    for name in [
        "a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg", "f.jpg", "g.jpg", "h.jpg", "i.jpg",
    ] {
        add_item(
            &connection,
            &fixture.source,
            &fixture.folders,
            &mut items,
            "Linear",
            name,
        );
    }
    drop(connection);

    let target = items[&("Linear".to_owned(), "f.jpg".to_owned())].clone();
    let response = locate(
        &fixture.service,
        json!({
            "folderId": linear,
            "mode": "browse",
            "itemId": target,
            "limit": 3,
        }),
    );
    assert_eq!(response["found"], true);
    assert_eq!(response["totalItems"], 9);
    assert_eq!(response["startIndex"], 3);
    let names: Vec<&str> = response["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["d.jpg", "e.jpg", "f.jpg"]);
    assert_eq!(response["items"][2]["id"], target);
    let previous = response["previousCursor"].as_str().unwrap().to_owned();
    let next = response["nextCursor"].as_str().unwrap().to_owned();

    let earlier = locate(
        &fixture.service,
        json!({
            "folderId": linear,
            "mode": "browse",
            "cursor": previous,
            "limit": 3,
        }),
    );
    assert_eq!(earlier["found"], true);
    assert_eq!(earlier["startIndex"], 0);
    let earlier_names: Vec<&str> = earlier["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["name"].as_str().unwrap())
        .collect();
    assert_eq!(earlier_names, vec!["a.jpg", "b.jpg", "c.jpg"]);
    assert!(earlier["previousCursor"].is_null());
    assert!(earlier["nextCursor"].is_string());
    let back = locate(
        &fixture.service,
        json!({
            "folderId": linear,
            "mode": "browse",
            "cursor": earlier["nextCursor"].as_str().unwrap(),
            "limit": 3,
        }),
    );
    assert_eq!(back["startIndex"], 3);
    assert_eq!(
        back["items"][2]["id"], target,
        "next from the previous window returns to the anchor window"
    );

    let later = locate(
        &fixture.service,
        json!({
            "folderId": linear,
            "mode": "browse",
            "cursor": next,
            "limit": 3,
        }),
    );
    assert_eq!(later["startIndex"], 6);
    let later_names: Vec<&str> = later["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["name"].as_str().unwrap())
        .collect();
    assert_eq!(later_names, vec!["g.jpg", "h.jpg", "i.jpg"]);
    assert!(later["nextCursor"].is_null());
    let later_previous = locate(
        &fixture.service,
        json!({
            "folderId": linear,
            "mode": "browse",
            "cursor": later["previousCursor"].as_str().unwrap(),
            "limit": 3,
        }),
    );
    assert_eq!(later_previous["startIndex"], 3);
    assert_eq!(later_previous["items"][2]["id"], target);
}

#[test]
fn locate_catalog_item_search_mode_uses_subtree_filters_trails_and_never_substitutes_by_name() {
    let fixture = fixture();
    let alpine = fixture.folder("Alpine").to_owned();
    let café = fixture.folder("Café").to_owned();
    let target = fixture.item("Alpine/2024", "Mountain.jpg").to_owned();
    let response = locate(
        &fixture.service,
        json!({
            "folderId": alpine,
            "mode": "search",
            "itemId": target,
            "filenameText": "MOUNTAIN",
            "limit": 2,
        }),
    );
    assert_eq!(response["found"], true);
    assert_eq!(response["totalItems"], 2);
    assert_eq!(response["startIndex"], 0);
    let ids: Vec<&str> = response["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        vec![fixture.item("Alpine", "Mountain.jpg"), target.as_str()]
    );
    let trails = response["folderTrails"].as_object().unwrap();
    let trail = &trails[&fixture.folder("Alpine/2024").to_owned()];
    assert_eq!(trail.as_array().unwrap().len(), 3);
    assert_eq!(trail[0]["id"], fixture.root);
    assert_eq!(trail[2]["name"], "2024");

    // The item in Café is outside the Alpine subtree even though an in-scope
    // item has the same name. No name substitution is allowed.
    let outside = locate(
        &fixture.service,
        json!({
            "folderId": alpine,
            "mode": "search",
            "itemId": fixture.item("Café", "Mountain.jpg"),
            "filenameText": "mountain",
            "limit": 10,
        }),
    );
    assert_eq!(outside["found"], false);
    assert_eq!(outside["revision"], response["revision"]);
    assert!(outside["items"].as_array().unwrap().is_empty());
    assert!(outside["previousCursor"].is_null());
    assert!(outside["nextCursor"].is_null());

    // A filter mismatch also returns found:false at the current revision.
    let filtered = locate(
        &fixture.service,
        json!({
            "folderId": alpine,
            "mode": "search",
            "itemId": target,
            "filenameText": "snow",
            "limit": 10,
        }),
    );
    assert_eq!(filtered["found"], false);
    assert_eq!(filtered["revision"], response["revision"]);

    // Pattern traversal matches the existing subtree/folder-pattern rules.
    let scoped = locate(
        &fixture.service,
        json!({
            "folderId": alpine,
            "mode": "search",
            "itemId": target,
            "folderPattern": "Alpine/20*",
            "limit": 10,
        }),
    );
    assert_eq!(scoped["found"], true);
    assert_eq!(scoped["totalItems"], 1);
    assert_eq!(scoped["items"][0]["id"], target);

    // Café scope can locate the same-named Café item distinctly.
    let café_target = fixture.item("Café", "Mountain.jpg").to_owned();
    let café_response = locate(
        &fixture.service,
        json!({
            "folderId": café,
            "mode": "search",
            "itemId": café_target,
            "filenameText": "mountain",
            "limit": 10,
        }),
    );
    assert_eq!(café_response["found"], true);
    assert_eq!(café_response["items"][0]["id"], café_target);
}

#[test]
fn locate_catalog_item_cursors_are_bound_invalidated_by_revision_and_membership_is_exact() {
    let fixture = fixture();
    let alpine = fixture.folder("Alpine").to_owned();
    let root = fixture.root.clone();
    let target = fixture.item("Alpine", "Mountain.jpg").to_owned();
    let located = locate(
        &fixture.service,
        json!({
            "folderId": alpine,
            "mode": "search",
            "itemId": target,
            "filenameText": "mountain",
            "limit": 1,
        }),
    );
    let next = located["nextCursor"].as_str().unwrap().to_owned();

    for body in [
        json!({"folderId": alpine, "mode": "search", "cursor": next, "filenameText": "mountain", "limit": 1}),
        json!({"folderId": alpine, "mode": "search", "cursor": next, "filenameText": "mountain", "limit": 1, "folderPattern": "Alpine/*"}),
        json!({"folderId": root, "mode": "search", "cursor": next, "filenameText": "mountain", "limit": 1}),
        // Mode binding alone is covered by the repo unit test
        // `repo_decode_locate_cursor_mode_mismatch_is_stale_cursor`
        // (browse rejects search filters before cursor validation).
        json!({"folderId": alpine, "mode": "search", "cursor": next, "filenameText": "mountain", "limit": 2}),
    ] {
        // The first is valid; the rest are binding mismatches and must stale.
        if body["folderId"] == alpine
            && body["filenameText"] == "mountain"
            && body["limit"] == 1
            && body.get("folderPattern").is_none()
        {
            let ok = locate(&fixture.service, body);
            assert_eq!(ok["startIndex"], 1);
        } else {
            let mut with_token = body.clone();
            with_token["documentToken"] = json!(fixture.service.document_token());
            assert_eq!(
                code(fixture.service.locate_catalog_item(&with_token)),
                "STALE_CURSOR",
                "{body}"
            );
        }
    }

    // Filename-only mismatch: "mount" still matches the same anchor item and is
    // a valid current query, so only the cursor's filename binding rejects it.
    let mount_valid = locate(
        &fixture.service,
        json!({
            "folderId": alpine,
            "mode": "search",
            "itemId": target,
            "filenameText": "mount",
            "limit": 10,
        }),
    );
    assert_eq!(mount_valid["found"], true);
    assert!(mount_valid["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["id"].as_str() == Some(target.as_str())));
    let mut filename_mismatch = json!({
        "folderId": alpine,
        "mode": "search",
        "cursor": next,
        "filenameText": "mount",
        "limit": 1,
    });
    filename_mismatch["documentToken"] = json!(fixture.service.document_token());
    assert_eq!(
        code(fixture.service.locate_catalog_item(&filename_mismatch)),
        "STALE_CURSOR"
    );

    let connection = Connection::open(fixture.temp.store_path()).unwrap();
    bump_revision(&connection, &fixture.source);
    drop(connection);
    let mut stale_body = json!({
        "folderId": alpine,
        "mode": "search",
        "cursor": next,
        "filenameText": "mountain",
        "limit": 1,
    });
    stale_body["documentToken"] = json!(fixture.service.document_token());
    assert_eq!(
        code(fixture.service.locate_catalog_item(&stale_body)),
        "STALE_CURSOR"
    );
    let current = locate(
        &fixture.service,
        json!({
            "folderId": alpine,
            "mode": "search",
            "itemId": target,
            "filenameText": "mountain",
            "limit": 1,
        }),
    );
    assert_eq!(current["found"], true);
    assert_eq!(
        current["revision"],
        located["revision"].as_i64().unwrap() + 1
    );

    // Remove the target row; locating it reports found:false at current revision.
    let connection = Connection::open(fixture.temp.store_path()).unwrap();
    connection
        .execute("DELETE FROM items WHERE uuid = ?1", [&target])
        .unwrap();
    drop(connection);
    let missing = locate(
        &fixture.service,
        json!({
            "folderId": alpine,
            "mode": "search",
            "itemId": target,
            "filenameText": "mountain",
            "limit": 10,
        }),
    );
    assert_eq!(missing["found"], false);
    assert_eq!(missing["totalItems"], 1);
    assert_eq!(missing["startIndex"], 0);
    assert!(missing["items"].as_array().unwrap().is_empty());
    assert!(missing["folderTrails"].as_object().unwrap().is_empty());

    // A missing scope is SOURCE_NOT_FOUND; malformed inputs are INVALID_REQUEST.
    let missing_scope = json!({
        "documentToken": fixture.service.document_token(),
        "folderId": "0193b1a4-2222-7222-8222-222222222222",
        "mode": "browse",
        "itemId": target,
    });
    assert_eq!(
        code(fixture.service.locate_catalog_item(&missing_scope)),
        "SOURCE_NOT_FOUND"
    );
    for body in [
        json!({"folderId": alpine, "mode": "browse", "itemId": target, "cursor": next}),
        json!({"folderId": alpine, "mode": "browse"}),
        json!({"folderId": alpine, "mode": "browse", "itemId": target, "filenameText": "x"}),
        json!({"folderId": alpine, "mode": "search", "itemId": target}),
        json!({"folderId": alpine, "mode": "weird", "itemId": target}),
        json!({"folderId": alpine, "mode": "browse", "itemId": target, "limit": 0}),
        json!({"folderId": alpine, "mode": "browse", "itemId": target, "limit": 501}),
        json!({"folderId": alpine, "mode": "browse", "itemId": "not-a-uuid"}),
        json!({"folderId": "not-a-uuid", "mode": "browse", "itemId": target}),
    ] {
        let mut with_token = body.clone();
        with_token["documentToken"] = json!(fixture.service.document_token());
        assert_eq!(
            code(fixture.service.locate_catalog_item(&with_token)),
            "INVALID_REQUEST",
            "{body}"
        );
    }
    let mut bad_cursor = json!({"folderId": alpine, "mode": "browse", "cursor": "not-base64!!"});
    bad_cursor["documentToken"] = json!(fixture.service.document_token());
    assert_eq!(
        code(fixture.service.locate_catalog_item(&bad_cursor)),
        "INVALID_REQUEST"
    );
    let mut stale_token = json!({"folderId": alpine, "mode": "browse", "itemId": target});
    stale_token["documentToken"] = json!("d-other");
    assert_eq!(
        code(fixture.service.locate_catalog_item(&stale_token)),
        "SOURCE_EXPIRED"
    );
}

#[test]
fn locate_catalog_item_late_targets_beyond_former_budgets_are_reached_without_preceding_page_requests(
) {
    let fixture = fixture();
    let big = "Big";
    let connection = Connection::open(fixture.temp.store_path()).unwrap();
    let big_uuid = insert_folder(
        &connection,
        &fixture.source,
        Some(&fixture.root),
        big,
        big,
        1,
    );
    let mut last = String::new();
    for index in 0..1205 {
        last = insert_item(
            &connection,
            &fixture.source,
            &big_uuid,
            &format!("photo {index:04}.jpg"),
            "jpg",
            1024,
        );
    }
    drop(connection);

    for (mode, scope) in [
        ("browse", big_uuid.as_str()),
        ("search", fixture.root.as_str()),
    ] {
        let mut body = json!({
            "folderId": scope,
            "mode": mode,
            "itemId": last,
            "limit": 500,
        });
        if mode == "search" {
            body["filenameText"] = json!("photo");
        }
        let response = locate(&fixture.service, body);
        assert_eq!(response["found"], true, "{mode}");
        assert_eq!(response["totalItems"], 1205, "{mode}");
        assert_eq!(response["startIndex"], 1000, "{mode}");
        assert!(
            response["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["id"] == last),
            "{mode} includes the exact late target"
        );
        assert!(response["previousCursor"].is_string(), "{mode}");
        assert!(response["nextCursor"].is_null(), "{mode}");

        // Walk earlier windows without any front-to-anchor page request.
        let mut previous = response["previousCursor"].as_str().unwrap().to_owned();
        let mut windows: Vec<(i64, usize)> = vec![(1000, 205)];
        while !previous.is_empty() {
            let mut cursor_body = json!({
                "folderId": scope,
                "mode": mode,
                "cursor": previous,
                "limit": 500,
            });
            if mode == "search" {
                cursor_body["filenameText"] = json!("photo");
            }
            let page = locate(&fixture.service, cursor_body);
            let start = page["startIndex"].as_i64().unwrap();
            let len = page["items"].as_array().unwrap().len();
            windows.push((start, len));
            previous = page["previousCursor"].as_str().unwrap_or("").to_owned();
        }
        windows.sort_by_key(|(start, _)| *start);
        assert_eq!(windows, vec![(0, 500), (500, 500), (1000, 205)], "{mode}");
        // Every window is bounded and no item in the before area was requested
        // by walking from the start.
        let earlier = locate(&fixture.service, {
            let mut body = json!({
                "folderId": scope,
                "mode": mode,
                "cursor": response["previousCursor"].as_str().unwrap(),
                "limit": 500,
            });
            if mode == "search" {
                body["filenameText"] = json!("photo");
            }
            body
        });
        assert_eq!(earlier["items"].as_array().unwrap().len(), 500);
        assert_eq!(earlier["startIndex"], 500);
        assert!(earlier["nextCursor"].is_string());
    }
}

mod support;

// PX-03-T01 — engine search contract.
//
// AC01: hierarchy and counts over the scan fixture, duplicate folder names kept
//       distinct by id (browse behaviour, no production change).
// AC02: filename text and folder patterns follow the approved subtree, Unicode
//       and matching rules.
// AC03: deterministic ordering with a stable tie-breaker; pages cover every
//       match once; an exact first-page total.
// AC04: typed outcomes for invalid folders, filters, cursors and revisions;
//       bounded responses and working sets.
// AC05: one complete, revision-consistent trail per distinct result folder.

use std::collections::BTreeMap;
use std::time::Duration;

use pixierge_core::catalog::{CatalogError, CatalogService};
use rusqlite::Connection;
use serde_json::{json, Value};
use support::*;

const ROOT_NAME: &str = "Pictures";

/// The synthetic tree of the approved contract draft, plus the name matrix the
/// matching rules need. Rows are inserted through the repository's own schema,
/// so the fixture is deterministic and independent of filesystem case folding.
struct Fixture {
    service: CatalogService,
    source: String,
    root: String,
    folders: BTreeMap<String, String>,
    items: BTreeMap<(String, String), String>,
    temp: TempDir,
}

impl Fixture {
    fn folder(&self, path: &str) -> &str {
        self.folders
            .get(path)
            .unwrap_or_else(|| panic!("fixture folder {path:?} exists"))
    }

    fn item(&self, folder: &str, name: &str) -> &str {
        self.items
            .get(&(folder.to_owned(), name.to_owned()))
            .unwrap_or_else(|| panic!("fixture item {folder:?}/{name:?} exists"))
    }

    /// The trail the contract requires for one folder: source root first, then
    /// every path segment, each with its durable id.
    fn expected_trail(&self, folder_uuid: &str) -> Vec<(String, String)> {
        let path = self
            .folders
            .iter()
            .find(|(_, uuid)| uuid.as_str() == folder_uuid)
            .map(|(path, _)| path.clone())
            .expect("folder belongs to the fixture");
        let mut trail = vec![(self.root.clone(), ROOT_NAME.to_owned())];
        if !path.is_empty() {
            let mut prefix = String::new();
            for segment in path.split('/') {
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(segment);
                trail.push((self.folder(&prefix).to_owned(), segment.to_owned()));
            }
        }
        trail
    }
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
    let parent = folders
        .get(&parent_path)
        .unwrap_or_else(|| panic!("parent of {path:?} exists"))
        .clone();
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
    let folder_uuid = folders
        .get(folder)
        .unwrap_or_else(|| panic!("folder {folder:?} exists"))
        .clone();
    let uuid = insert_item(conn, source, &folder_uuid, name, "jpg", 2048);
    items.insert((folder.to_owned(), name.to_owned()), uuid.clone());
    uuid
}

fn fixture() -> Fixture {
    let temp = TempDir::new("search");
    let pictures = temp.path().join(ROOT_NAME);
    std::fs::create_dir_all(&pictures).unwrap();
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": ROOT_NAME,
        }))
        .expect("register fixture source");
    let source = registered.source.id.clone();
    let root = registered.source.root_folder_id.clone();

    let connection = Connection::open(&db).expect("open fixture connection");
    connection
        .busy_timeout(Duration::from_secs(5))
        .expect("busy timeout");

    let mut folders = BTreeMap::from([(String::new(), root.clone())]);
    for path in [
        "Alpine",
        "Alpine/2024",
        "Café",
        "Café/2024",
        "Name Matrix",
        "Name Matrix/100%_done",
    ] {
        add_folder(&connection, &source, &mut folders, path);
    }

    let long_name = format!("{}.jpg", "long".repeat(30));
    let mut items = BTreeMap::new();
    for (folder, name) in [
        ("", "cover.jpg"),
        ("Alpine", "Mountain.JPG"),
        ("Alpine", "beach.jpg"),
        ("Alpine", "STRASSE.jpg"),
        ("Alpine", "straße.jpg"),
        ("Alpine/2024", "mountain.jpg"),
        ("Alpine/2024", "snow.png"),
        ("Café", "beach.jpg"),
        ("Café", "Café.jpg"),
        ("Café/2024", "beach.jpg"),
        ("Name Matrix", "sun set.jpg"),
        ("Name Matrix", "100%_done.jpg"),
        ("Name Matrix", "quote's\\file.jpg"),
        ("Name Matrix", "star*name.jpg"),
        ("Name Matrix", "cafe\u{301}.jpg"),
        ("Name Matrix/100%_done", "x.jpg"),
    ] {
        add_item(&connection, &source, &folders, &mut items, folder, name);
    }
    add_item(
        &connection,
        &source,
        &folders,
        &mut items,
        "Name Matrix",
        &long_name,
    );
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

fn request(
    service: &CatalogService,
    folder: &str,
    text: Option<&str>,
    pattern: Option<&str>,
) -> Value {
    let mut body = json!({
        "documentToken": service.document_token(),
        "folderId": folder,
    });
    if let Some(text) = text {
        body["filenameText"] = json!(text);
    }
    if let Some(pattern) = pattern {
        body["folderPattern"] = json!(pattern);
    }
    body
}

fn search(
    service: &CatalogService,
    folder: &str,
    text: Option<&str>,
    pattern: Option<&str>,
) -> Result<pixierge_core::catalog::payload::SearchItems, CatalogError> {
    service.search_items(&request(service, folder, text, pattern))
}

fn payload(
    service: &CatalogService,
    folder: &str,
    text: Option<&str>,
    pattern: Option<&str>,
    limit: Option<u32>,
    cursor: Option<&str>,
) -> Value {
    let mut body = request(service, folder, text, pattern);
    if let Some(limit) = limit {
        body["limit"] = json!(limit);
    }
    if let Some(cursor) = cursor {
        body["cursor"] = json!(cursor);
    }
    serde_json::to_value(service.search_items(&body).expect("search succeeds")).unwrap()
}

fn error_code(result: Result<impl std::fmt::Debug, CatalogError>) -> &'static str {
    result.expect_err("expected a typed error").code()
}

/// Names of one page's items, in returned order.
fn names(page: &Value) -> Vec<String> {
    page["items"]
        .as_array()
        .expect("items array")
        .iter()
        .map(|item| item["name"].as_str().unwrap().to_owned())
        .collect()
}

fn collect_ids(
    service: &CatalogService,
    folder: &str,
    text: Option<&str>,
    pattern: Option<&str>,
    limit: u32,
) -> (Vec<String>, Option<i64>, Vec<Value>) {
    let mut ids = Vec::new();
    let mut total = None;
    let mut pages = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = payload(
            service,
            folder,
            text,
            pattern,
            Some(limit),
            cursor.as_deref(),
        );
        if total.is_none() {
            total = page.get("totalMatches").and_then(Value::as_i64);
        }
        for item in page["items"].as_array().expect("items array") {
            ids.push(item["id"].as_str().unwrap().to_owned());
        }
        pages.push(page.clone());
        match page["nextCursor"].as_str() {
            Some(next) => cursor = Some(next.to_owned()),
            None => break,
        }
        assert!(pages.len() < 200, "paging did not terminate");
    }
    (ids, total, pages)
}

// ---------------------------------------------------------------- AC01

fn folders_page(service: &CatalogService, source: &str, parent: Option<&str>) -> Value {
    serde_json::to_value(
        service
            .list_folders(&json!({
                "documentToken": service.document_token(),
                "sourceId": source,
                "parentId": parent,
            }))
            .expect("folder page"),
    )
    .unwrap()
}

fn folder_named(page: &Value, name: &str) -> Value {
    page["folders"]
        .as_array()
        .expect("folders array")
        .iter()
        .find(|folder| folder["name"] == name)
        .unwrap_or_else(|| panic!("folder {name:?} is listed"))
        .clone()
}

#[test]
fn scan_source_deep_tree_with_duplicate_folder_names_keeps_counts_and_distinct_ids() {
    let temp = TempDir::new("search-depth");
    let root = temp.path().join("Deep8");
    let mut deep = root.join("Trips").join("Deep");
    for level in 1..=8 {
        deep.push(format!("L{level}"));
    }
    std::fs::create_dir_all(root.join("Photos").join("2024")).unwrap();
    std::fs::create_dir_all(root.join("Trips").join("2024")).unwrap();
    std::fs::create_dir_all(&deep).unwrap();
    for (dir, name) in [
        (root.clone(), "top.jpg"),
        (root.join("Photos"), "p1.jpg"),
        (root.join("Photos").join("2024"), "p2.jpg"),
        (root.join("Trips").join("2024"), "t1.jpg"),
        (root.join("Trips").join("2024"), "t2.jpg"),
        (deep, "last.jpg"),
    ] {
        std::fs::write(dir.join(name), vec![0u8; 64]).unwrap();
    }
    let books = temp.path().join("Books");
    std::fs::create_dir_all(&books).unwrap();
    std::fs::write(books.join("beach.jpg"), vec![0u8; 64]).unwrap();

    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let token = service.document_token();
    let pictures = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": root.to_str().unwrap(),
            "displayName": "Deep8",
        }))
        .unwrap();
    let books_source = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": books.to_str().unwrap(),
            "displayName": "Books",
        }))
        .unwrap();
    let outcome = service
        .scan_source(
            &json!({
                "documentToken": token,
                "sourceId": pictures.source.id,
                "batchSize": 4,
            }),
            &mut |_| {},
        )
        .unwrap();
    assert_eq!(outcome.state, "completed");
    assert_eq!(outcome.items_added, 6);

    let root_id = pictures.source.root_folder_id.clone();
    let root_page = folders_page(&service, &pictures.source.id, Some(&root_id));
    let photos = folder_named(&root_page, "Photos");
    let trips = folder_named(&root_page, "Trips");

    // Root counts come from the scan, not from a hand-written row set.
    assert_eq!(photos["itemCount"], 1);
    assert_eq!(photos["childFolderCount"], 1);
    assert_eq!(photos["descendantItemCount"], 2);
    assert_eq!(trips["itemCount"], 0);
    assert_eq!(trips["childFolderCount"], 2);
    assert_eq!(trips["descendantItemCount"], 3);

    let photos_id = photos["id"].as_str().unwrap().to_owned();
    let photos_page = folders_page(&service, &pictures.source.id, Some(&photos_id));
    let photos_2024 = folder_named(&photos_page, "2024");
    assert_eq!(photos_2024["itemCount"], 1);
    assert_eq!(photos_2024["descendantItemCount"], 1);

    let trips_id = trips["id"].as_str().unwrap().to_owned();
    let trips_page = folders_page(&service, &pictures.source.id, Some(&trips_id));
    let trips_2024 = folder_named(&trips_page, "2024");
    let trips_deep = folder_named(&trips_page, "Deep");
    assert_eq!(trips_2024["itemCount"], 2);
    assert_eq!(trips_2024["descendantItemCount"], 2);
    assert_eq!(trips_deep["descendantItemCount"], 1);

    // Two folders named "2024" in different parents are distinct rows.
    assert_eq!(trips_2024["name"], "2024");
    assert_eq!(photos_2024["name"], "2024");
    assert_ne!(trips_2024["id"], photos_2024["id"]);
    assert_eq!(trips_2024["parentId"], trips_id);
    assert_eq!(photos_2024["parentId"], photos_id);

    // The scan reached level 8: the deepest folder's trail is nine segments.
    let mut deepest = trips_deep["id"].as_str().unwrap().to_owned();
    for level in 1..=8 {
        let page = folders_page(&service, &pictures.source.id, Some(&deepest));
        let folder = folder_named(&page, &format!("L{level}"));
        deepest = folder["id"].as_str().unwrap().to_owned();
    }
    let found = payload(
        &service,
        &root_id,
        Some("last"),
        Some("Trips/Deep/L1/L2/L3/L4/L5/L6/L7/L8"),
        Some(10),
        None,
    );
    assert_eq!(found["totalMatches"], 1);
    let trail = found["folderTrails"][&deepest]
        .as_array()
        .expect("trail for the deepest folder");
    assert_eq!(trail.len(), 11, "root, Trips, Deep and eight levels");
    assert_eq!(trail[0]["name"], "Deep8");
    assert_eq!(trail[1]["name"], "Trips");
    assert_eq!(trail[2]["name"], "Deep");
    assert_eq!(trail[10]["name"], "L8");

    // Browse is unchanged: direct listings still return only direct children.
    let direct = serde_json::to_value(
        service
            .list_items(&json!({
                "documentToken": service.document_token(),
                "folderId": photos_id,
            }))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(names(&direct), vec!["p1.jpg"]);
    assert_eq!(direct["totalItems"], 1);

    // Another source never leaks into this scope, even with a matching name.
    let books_found = payload(&service, &root_id, Some("beach"), None, Some(10), None);
    assert_eq!(books_found["totalMatches"], 0);
    assert!(books_source.source.id != pictures.source.id);

    // An empty query is not a search, while browse still answers.
    assert_eq!(
        error_code(search(&service, &root_id, None, None)),
        "INVALID_REQUEST"
    );
}

// ---------------------------------------------------------------- AC02

#[test]
fn search_items_filename_text_is_a_folded_literal_substring() {
    let fixture = fixture();
    let root = fixture.root.clone();

    let count = |text: &str| -> i64 {
        payload(&fixture.service, &root, Some(text), None, Some(500), None)["totalMatches"]
            .as_i64()
            .unwrap()
    };

    // Literal substring of the folded basename, anywhere in the name.
    assert_eq!(count("mountain"), 2);
    assert_eq!(count("MOUNTAIN"), 2);
    assert_eq!(count("moun"), 2);
    assert_eq!(count("tain.jpg"), 2);
    assert_eq!(count("beach"), 3);
    assert_eq!(count("jpg"), 16);
    // Trimming is Unicode-aware around the query.
    assert_eq!(count("  mountain  "), 2);
    assert_eq!(count("\u{2003}mountain\u{2003}"), 2);

    // Spaces are literal characters, not token separators.
    assert_eq!(count("sun set"), 1);
    assert_eq!(count("sun"), 1);
    assert_eq!(count("sun  set"), 0);

    // Diacritics are not removed; NFC and NFD spellings of the query agree.
    assert_eq!(count("cafe"), 0);
    assert_eq!(count("café"), 2);
    assert_eq!(count("cafe\u{301}"), 2);
    assert_eq!(count("Café.jpg"), 2);

    // Unicode lowercase is not full case folding.
    assert_eq!(count("straße"), 1);
    assert_eq!(count("STRASSE"), 1);

    // SQL pattern characters and quoting have no special meaning.
    assert_eq!(count("100%"), 1);
    assert_eq!(count("%_"), 1);
    assert_eq!(count("100%_done"), 1);
    assert_eq!(count("quote's\\file"), 1);
    assert_eq!(count("x\\file"), 0);
    // A star inside filename text stays literal.
    assert_eq!(count("*"), 1);
    assert_eq!(count("star*"), 1);

    // Extensions are part of the searched string.
    assert_eq!(count("snow.png"), 1);
    assert_eq!(count(".png"), 1);

    // Scope is the selected subtree only: siblings and other branches excluded.
    let alpine = fixture.folder("Alpine").to_owned();
    let cafe = fixture.folder("Café").to_owned();
    let alpine_mountain = search(&fixture.service, &alpine, Some("mountain"), None).unwrap();
    assert_eq!(alpine_mountain.total_matches, Some(2));
    let alpine_cafe = search(&fixture.service, &alpine, Some("café"), None).unwrap();
    assert_eq!(alpine_cafe.total_matches, Some(0));
    // Duplicate filenames are separate items and each contributes once.
    let cafe_beach = search(&fixture.service, &cafe, Some("beach"), None).unwrap();
    assert_eq!(cafe_beach.total_matches, Some(2));
    let ids: Vec<&str> = cafe_beach
        .items
        .iter()
        .map(|item| item.id.as_str())
        .collect();
    assert!(ids.contains(&fixture.item("Café", "beach.jpg")));
    assert!(ids.contains(&fixture.item("Café/2024", "beach.jpg")));
    assert_eq!(ids.len(), 2, "overlapping matches must not duplicate a row");

    // Overlapping pattern and text never count an item twice.
    let overlapping = search(&fixture.service, &fixture.root, Some("beach"), Some("Caf*")).unwrap();
    assert_eq!(overlapping.total_matches, Some(2));
    let unique: std::collections::BTreeSet<&str> = overlapping
        .items
        .iter()
        .map(|item| item.id.as_str())
        .collect();
    assert_eq!(unique.len(), overlapping.items.len());

    // No matches is a successful empty page, not an error.
    let none = payload(
        &fixture.service,
        &root,
        Some("nothing-here"),
        None,
        None,
        None,
    );
    assert_eq!(none["items"].as_array().unwrap().len(), 0);
    assert_eq!(none["totalMatches"], 0);
    assert_eq!(none["nextCursor"], Value::Null);
    assert!(none["folderTrails"].as_object().unwrap().is_empty());

    // Another registered source with the same filename never appears.
    let books = tempdir_books(&fixture);
    let books_search = search(&fixture.service, &books.1, Some("beach"), None).unwrap();
    assert_eq!(books_search.total_matches, Some(1));
    let pictures_search = search(&fixture.service, &root, Some("beach"), None).unwrap();
    assert_eq!(pictures_search.total_matches, Some(3));
}

/// Register a second source holding one `beach.jpg`; returns `(source, root)`.
fn tempdir_books(fixture: &Fixture) -> (String, String) {
    let books = fixture.temp.path().join("Books");
    std::fs::create_dir_all(&books).unwrap();
    std::fs::write(books.join("beach.jpg"), vec![0u8; 64]).unwrap();
    let registered = fixture
        .service
        .ensure_source(&json!({
            "documentToken": fixture.service.document_token(),
            "rootPath": books.to_str().unwrap(),
            "displayName": "Books",
        }))
        .unwrap();
    let root = registered.source.root_folder_id.clone();
    assert_ne!(
        registered.source.id, fixture.source,
        "the second source is a different registered library"
    );
    // One indexed row, inserted through the catalog schema: this test is about
    // scope isolation, not about scanning.
    let connection = Connection::open(fixture.temp.store_path()).unwrap();
    connection.busy_timeout(Duration::from_secs(5)).unwrap();
    insert_item(
        &connection,
        &registered.source.id,
        &root,
        "beach.jpg",
        "jpg",
        64,
    );
    drop(connection);
    assert_eq!(
        search(&fixture.service, &root, Some("beach"), None)
            .unwrap()
            .total_matches,
        Some(1)
    );
    (registered.source.id, root)
}

#[test]
fn search_items_folder_patterns_match_whole_source_relative_paths() {
    let fixture = fixture();
    let root = fixture.root.clone();
    let alpine = fixture.folder("Alpine").to_owned();

    let total = |scope: &str, text: Option<&str>, pattern: &str| -> i64 {
        search(&fixture.service, scope, text, Some(pattern))
            .unwrap()
            .total_matches
            .unwrap()
    };
    let ids = |scope: &str, text: Option<&str>, pattern: &str| -> Vec<String> {
        search(&fixture.service, scope, text, Some(pattern))
            .unwrap()
            .items
            .into_iter()
            .map(|item| item.id)
            .collect()
    };

    // A matched folder contributes itself and every descendant.
    assert_eq!(total(&root, None, "Alp*"), 6);
    assert_eq!(total(&root, None, "Alpine"), 6);
    assert_eq!(total(&root, None, "Alpine/2024"), 2);
    assert_eq!(total(&root, None, "*"), 6 + 3 + 7);
    assert_eq!(total(&root, None, "*/*"), 2 + 1 + 1);
    assert_eq!(total(&root, None, "Alpine/*"), 2);

    // Only the selected nested folder's own items qualify when its own path
    // matches; nothing outside the scope appears.
    assert_eq!(total(&alpine, None, "Alpine"), 6);
    assert_eq!(total(&alpine, None, "Alpine/2024"), 2);
    assert_eq!(total(&alpine, Some("mountain"), "Alpine"), 2);
    assert_eq!(total(&alpine, Some("mountain"), "Alpine/20*"), 1);

    // Pattern matching is anchored: a bare tail segment matches nothing.
    assert_eq!(total(&root, None, "2024"), 0);
    assert_eq!(total(&root, None, "Alp"), 0);

    // Case is folded on both sides of the comparison.
    assert_eq!(total(&root, None, "alp*"), 6);
    assert_eq!(total(&root, None, "NAME MATRIX"), 7);

    // `%`, `_`, spaces and quotes are literal in a pattern.
    assert_eq!(total(&root, None, "Name Matrix/100%_done"), 1);
    assert_eq!(total(&root, None, "Name Matrix/100*"), 1);
    assert_eq!(total(&root, None, "Name Matrix/100x"), 0);
    assert_eq!(total(&root, None, "Name Matrix "), 0);
    assert_eq!(total(&root, None, "Name Matrix"), 7);

    // The source root has no segments and never matches, so the root's own item
    // is excluded whenever a pattern is present.
    let star = ids(&root, None, "*");
    assert!(!star.contains(&fixture.item("", "cover.jpg").to_owned()));
    assert_eq!(
        star.len(),
        total(&root, None, "*") as usize,
        "each match is contributed once"
    );

    // A pattern that matches no folder is an empty success, not an error.
    let empty = payload(&fixture.service, &root, None, Some("Nope/*"), None, None);
    assert_eq!(empty["totalMatches"], 0);
    assert_eq!(empty["items"].as_array().unwrap().len(), 0);
    assert_eq!(empty["nextCursor"], Value::Null);
}

// ---------------------------------------------------------------- AC03

#[test]
fn search_items_pages_cover_every_match_once_in_a_stable_order() {
    let temp = TempDir::new("search-paging");
    let pictures = temp.path().join(ROOT_NAME);
    std::fs::create_dir_all(&pictures).unwrap();
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": ROOT_NAME,
        }))
        .unwrap();
    let source = registered.source.id.clone();

    let connection = Connection::open(&db).unwrap();
    connection.busy_timeout(Duration::from_secs(5)).unwrap();
    // Six folders: the first holds three case variants of one folded name, so
    // the tie-breaker is exercised inside a single folder as well as across
    // folders.
    let mut folder_ids = Vec::new();
    for index in 1..=6 {
        folder_ids.push(insert_folder(
            &connection,
            &source,
            None,
            &format!("F{index}"),
            &format!("F{index}"),
            1,
        ));
    }
    let mut expected_rows = 0;
    for name in ["same.jpg", "Same.JPG", "SAME.JPG"] {
        insert_item(&connection, &source, &folder_ids[0], name, "jpg", 100);
        expected_rows += 1;
    }
    for folder in &folder_ids[1..] {
        insert_item(&connection, &source, folder, "same.jpg", "jpg", 100);
        expected_rows += 1;
    }
    insert_item(
        &connection,
        &source,
        &folder_ids[0],
        "alpha.jpg",
        "jpg",
        100,
    );
    insert_item(&connection, &source, &folder_ids[5], "zeta.jpg", "jpg", 100);
    insert_item(
        &connection,
        &source,
        &folder_ids[2],
        "Mountain.jpg",
        "jpg",
        100,
    );
    expected_rows += 3;
    drop(connection);
    assert_eq!(expected_rows, 11);

    let full = collect_ids(
        &service,
        &registered.source.root_folder_id,
        Some("jpg"),
        None,
        500,
    );
    assert_eq!(full.0.len(), expected_rows);
    assert_eq!(full.1, Some(expected_rows as i64));
    let distinct: std::collections::BTreeSet<&String> = full.0.iter().collect();
    assert_eq!(
        distinct.len(),
        expected_rows,
        "no duplicate rows across pages"
    );
    // The folded-name order is deterministic: alpha, mountain, same…, zeta.
    let order = {
        let page = payload(
            &service,
            &registered.source.root_folder_id,
            Some("jpg"),
            None,
            Some(500),
            None,
        );
        names(&page)
    };
    assert_eq!(order[0], "alpha.jpg");
    assert_eq!(order[1], "Mountain.jpg");
    assert_eq!(order[10], "zeta.jpg");
    // Ties on the folded name keep their stored spelling and are ordered by the
    // internal row id, never by original case.
    let mut tie_names: Vec<String> = order[2..10]
        .iter()
        .map(|name| name.to_lowercase())
        .collect();
    tie_names.sort();
    assert_eq!(tie_names, vec!["same.jpg".to_owned(); 8]);
    assert_eq!(
        order[2..10]
            .iter()
            .filter(|name| name.as_str() == "same.jpg")
            .count(),
        6,
        "the three case variants are returned with their stored spelling"
    );
    assert!(order[2..10].iter().any(|name| name == "Same.JPG"));
    assert!(order[2..10].iter().any(|name| name == "SAME.JPG"));

    // Every page size yields the same sequence, with no duplicates or gaps.
    for limit in [1u32, 2, 3, 4, 5, 10] {
        let paged = collect_ids(
            &service,
            &registered.source.root_folder_id,
            Some("jpg"),
            None,
            limit,
        );
        assert_eq!(paged.0, full.0, "limit {limit} changes the sequence");
        assert_eq!(paged.1, Some(expected_rows as i64));
        assert!(paged
            .2
            .iter()
            .all(|page| page["items"].as_array().unwrap().len() <= limit as usize));
    }

    // Exact boundary: one page of exactly the total has no next cursor.
    let boundary = payload(
        &service,
        &registered.source.root_folder_id,
        Some("jpg"),
        None,
        Some(expected_rows as u32),
        None,
    );
    assert_eq!(boundary["items"].as_array().unwrap().len(), expected_rows);
    assert_eq!(boundary["nextCursor"], Value::Null);
    assert_eq!(boundary["totalMatches"], expected_rows);

    // limit + 1 is still one page; limit - 1 pages and reports the total once.
    let over = payload(
        &service,
        &registered.source.root_folder_id,
        Some("jpg"),
        None,
        Some(expected_rows as u32 + 1),
        None,
    );
    assert_eq!(over["nextCursor"], Value::Null);
    let under = payload(
        &service,
        &registered.source.root_folder_id,
        Some("jpg"),
        None,
        Some(expected_rows as u32 - 1),
        None,
    );
    assert!(under["nextCursor"].is_string());

    // Default limit is 100: fewer than that many matches, so one page.
    let defaulted = payload(
        &service,
        &registered.source.root_folder_id,
        Some("jpg"),
        None,
        None,
        None,
    );
    assert_eq!(defaulted["items"].as_array().unwrap().len(), expected_rows);
    assert_eq!(defaulted["nextCursor"], Value::Null);
}

// ---------------------------------------------------------------- AC04

#[test]
fn search_items_invalid_folder_filter_limit_and_cursor_are_typed() {
    let fixture = fixture();
    let root = fixture.root.clone();
    let service = &fixture.service;

    let cases: Vec<(&str, Result<_, CatalogError>)> = vec![
        (
            "malformed folder",
            service.search_items(&json!({"documentToken": service.document_token(), "folderId": "not-a-uuid", "filenameText": "x"})),
        ),
        (
            "absent folder",
            service.search_items(&json!({"documentToken": service.document_token(), "filenameText": "x"})),
        ),
        ("no filters", search(service, &root, None, None)),
        ("blank text", search(service, &root, Some("   "), None)),
        ("empty text", search(service, &root, Some(""), None)),
        ("129 scalars", search(service, &root, Some(&"é".repeat(129)), None)),
        (
            "control character",
            search(service, &root, Some("a\u{7}b"), None),
        ),
        // Controls are rejected on the raw value, not after trimming: a leading
        // tab or trailing newline must not disappear into a valid query.
        (
            "leading tab",
            search(service, &root, Some("\tmountain"), None),
        ),
        (
            "trailing newline",
            search(service, &root, Some("mountain\n"), None),
        ),
        (
            "control-only text with a valid pattern",
            search(service, &root, Some("\u{0}"), Some("Alpine")),
        ),
        (
            "tab-only text with a valid pattern",
            search(service, &root, Some("\t"), Some("Alpine")),
        ),
        ("empty pattern", search(service, &root, None, Some(""))),
        ("leading slash", search(service, &root, None, Some("/Alpine"))),
        ("trailing slash", search(service, &root, None, Some("Alpine/"))),
        (
            "empty segment",
            search(service, &root, None, Some("Alpine//2024")),
        ),
        ("dot segment", search(service, &root, None, Some("Alpine/./2024"))),
        (
            "dot-dot segment",
            search(service, &root, None, Some("Alpine/../2024")),
        ),
        (
            "overlong pattern",
            search(service, &root, None, Some(&"a".repeat(513))),
        ),
        (
            "control in pattern",
            search(service, &root, None, Some("Alp\u{1}ine")),
        ),
    ];
    for (label, result) in cases {
        assert_eq!(error_code(result), "INVALID_REQUEST", "{label}");
    }

    // A well-formed folder id that is not in the catalog is the existing
    // "library entry no longer exists" outcome, not a bad request.
    let unknown = service.search_items(&json!({
        "documentToken": service.document_token(),
        "folderId": new_uuid(),
        "filenameText": "x",
    }));
    assert_eq!(error_code(unknown), "SOURCE_NOT_FOUND");

    // A blank filename filter beside a valid pattern is a folder-only query:
    // blank is absent, while a control character is an error.
    let folder_only = search(service, &root, Some("   "), Some("Alpine")).unwrap();
    assert_eq!(folder_only.total_matches, Some(6));

    // limit bounds are the existing item-page contract.
    for limit in [0u32, 501] {
        let result = service.search_items(&json!({
            "documentToken": service.document_token(),
            "folderId": root,
            "filenameText": "jpg",
            "limit": limit,
        }));
        assert_eq!(error_code(result), "INVALID_REQUEST", "limit {limit}");
    }
    let fractional = service.search_items(&json!({
        "documentToken": service.document_token(),
        "folderId": root,
        "filenameText": "jpg",
        "limit": 1.5,
    }));
    assert_eq!(error_code(fractional), "INVALID_REQUEST");
    let string_limit = service.search_items(&json!({
        "documentToken": service.document_token(),
        "folderId": root,
        "filenameText": "jpg",
        "limit": "10",
    }));
    assert_eq!(error_code(string_limit), "INVALID_REQUEST");

    // A malformed cursor is a bad request; the bound is the search bound.
    for cursor in ["not-base64!!".to_owned(), "é".to_owned(), "A".repeat(8193)] {
        let result = service.search_items(&json!({
            "documentToken": service.document_token(),
            "folderId": root,
            "filenameText": "jpg",
            "cursor": cursor.as_str(),
        }));
        assert_eq!(error_code(result), "INVALID_REQUEST", "{cursor:.16}");
    }

    // A v1 list cursor is not a v2 search cursor.
    let v1 = {
        let body = json!({
            "v": 1,
            "revision": 1,
            "uuid": new_uuid(),
        });
        base64_encode(&serde_json::to_vec(&body).unwrap())
    };
    let rejected = service.search_items(&json!({
        "documentToken": service.document_token(),
        "folderId": root,
        "filenameText": "jpg",
        "cursor": v1,
    }));
    assert_eq!(error_code(rejected), "INVALID_REQUEST");

    // The document token gate is unchanged.
    let missing = service.search_items(&json!({"folderId": root, "filenameText": "jpg"}));
    assert_eq!(error_code(missing), "SOURCE_EXPIRED");
    let stale = service.search_items(&json!({
        "documentToken": new_uuid(),
        "folderId": root,
        "filenameText": "jpg",
    }));
    assert_eq!(error_code(stale), "SOURCE_EXPIRED");
}

fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn base64_decode(raw: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw)
        .expect("cursor is base64url")
}

#[test]
fn search_items_cursors_are_bound_to_folder_query_and_revision() {
    let fixture = fixture();
    let root = fixture.root.clone();
    let alpine = fixture.folder("Alpine").to_owned();
    let service = &fixture.service;

    let first = payload(service, &alpine, Some("mountain"), None, Some(1), None);
    let cursor = first["nextCursor"]
        .as_str()
        .expect("two matches, so a second page exists")
        .to_owned();

    // The body is a v2 token naming the folder, both filters and the revision.
    let decoded: Value = serde_json::from_slice(&base64_decode(&cursor)).unwrap();
    assert_eq!(decoded["v"], 2);
    assert_eq!(decoded["folderId"], alpine);
    assert_eq!(decoded["filenameText"], "mountain");
    assert_eq!(decoded["folderPattern"], Value::Null);
    assert_eq!(decoded["revision"], first["revision"]);
    assert!(uuid::Uuid::parse_str(decoded["uuid"].as_str().unwrap()).is_ok());
    assert!(cursor.len() <= 8192);

    // Correct replay continues the same result set and omits the total.
    let second = payload(
        service,
        &alpine,
        Some("mountain"),
        None,
        Some(1),
        Some(&cursor),
    );
    assert_eq!(second["items"].as_array().unwrap().len(), 1);
    assert_eq!(second["nextCursor"], Value::Null);
    assert!(
        second.get("totalMatches").is_none(),
        "cursor pages omit the field instead of repeating or approximating it"
    );
    assert_eq!(second["revision"], first["revision"]);

    // Case-only differences are canonical, not stale.
    let case_variant = payload(
        service,
        &alpine,
        Some("MOUNTAIN"),
        None,
        Some(1),
        Some(&cursor),
    );
    assert_eq!(case_variant["items"].as_array().unwrap().len(), 1);
    let trimmed = payload(
        service,
        &alpine,
        Some("  mountain "),
        None,
        Some(1),
        Some(&cursor),
    );
    assert_eq!(trimmed["items"].as_array().unwrap().len(), 1);

    // A folder pattern is folded the same way, so a case-only difference in the
    // replayed pattern is canonical rather than stale.
    let pattern_first = payload(service, &alpine, None, Some("Alpine/20*"), Some(1), None);
    let pattern_cursor = pattern_first["nextCursor"]
        .as_str()
        .expect("two matches under Alpine/2024");
    let pattern_case = payload(
        service,
        &alpine,
        None,
        Some("ALPINE/20*"),
        Some(1),
        Some(pattern_cursor),
    );
    assert_eq!(pattern_case["items"].as_array().unwrap().len(), 1);
    let pattern_other = service.search_items(&{
        let mut body = request(service, &alpine, None, Some("Alpine/2025*"));
        body["limit"] = json!(1);
        body["cursor"] = json!(pattern_cursor);
        body
    });
    assert_eq!(error_code(pattern_other), "STALE_CURSOR");

    // Another folder, another query, another *source's* folder: stale. The
    // second folder belongs to a separate registered source, not a sibling in
    // the same tree.
    let (_books_source, books_root) = tempdir_books(&fixture);
    for (label, scope, text, pattern) in [
        ("other folder", root.clone(), Some("mountain"), None),
        ("other query", alpine.clone(), Some("beach"), None),
        (
            "other pattern",
            alpine.clone(),
            Some("mountain"),
            Some("Alpine"),
        ),
        ("other source folder", books_root, Some("mountain"), None),
    ] {
        let result = service.search_items(&{
            let mut body = request(service, &scope, text, pattern);
            body["limit"] = json!(1);
            body["cursor"] = json!(cursor.as_str());
            body
        });
        assert_eq!(error_code(result), "STALE_CURSOR", "{label}");
    }

    // A deleted anchor row cannot be used to skip rows, even when the revision
    // has not moved. The first page's cursor names its last returned row.
    let anchor: String = {
        let decoded: Value = serde_json::from_slice(&base64_decode(&cursor)).unwrap();
        decoded["uuid"].as_str().unwrap().to_owned()
    };
    let connection = Connection::open(fixture.temp.store_path()).unwrap();
    connection.busy_timeout(Duration::from_secs(5)).unwrap();
    connection
        .execute("DELETE FROM items WHERE uuid = ?1", [&anchor])
        .unwrap();
    drop(connection);
    let anchor_gone = service.search_items(&{
        let mut body = request(service, &alpine, Some("mountain"), None);
        body["limit"] = json!(1);
        body["cursor"] = json!(cursor.as_str());
        body
    });
    assert_eq!(error_code(anchor_gone), "STALE_CURSOR");

    // The v1 list cursor still has its own, smaller bound.
    let long_v1 = "A".repeat(513);
    let list = service.list_items(&json!({
        "documentToken": service.document_token(),
        "folderId": alpine,
        "cursor": long_v1,
    }));
    assert_eq!(error_code(list), "INVALID_REQUEST");
}

/// The stale-cursor contract depends on the scanner actually bumping the source
/// revision on a content commit. This drives a real scan instead of writing a
/// revision by hand, so the test fails if import stops invalidating pages.
#[test]
fn scan_source_real_commit_invalidates_outstanding_pages() {
    let temp = TempDir::new("search-scan-stale");
    let root = temp.path().join("Scan");
    std::fs::create_dir_all(root.join("Alpine")).unwrap();
    for name in ["mountain.jpg", "mountain.png", "beach.jpg"] {
        std::fs::write(root.join("Alpine").join(name), vec![0u8; 64]).unwrap();
    }

    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": root.to_str().unwrap(),
            "displayName": "Scan",
        }))
        .unwrap();
    let source = registered.source.id.clone();
    let root_id = registered.source.root_folder_id.clone();

    let first_scan = service
        .scan_source(
            &json!({
                "documentToken": service.document_token(),
                "sourceId": source,
                "batchSize": 10,
            }),
            &mut |_| {},
        )
        .unwrap();
    assert_eq!(first_scan.state, "completed");
    assert_eq!(first_scan.items_added, 3);

    let first = payload(&service, &root_id, Some("mountain"), None, Some(1), None);
    assert_eq!(first["totalMatches"], 2);
    assert_eq!(first["revision"], first_scan.revision);
    let cursor = first["nextCursor"]
        .as_str()
        .expect("two matches, so a second page exists")
        .to_owned();

    // A real import commits the new file and must move the revision.
    std::fs::write(root.join("Alpine").join("mountain2.jpg"), vec![0u8; 64]).unwrap();
    let second_scan = service
        .scan_source(
            &json!({
                "documentToken": service.document_token(),
                "sourceId": source,
                "batchSize": 10,
            }),
            &mut |_| {},
        )
        .unwrap();
    assert_eq!(second_scan.state, "completed");
    assert!(
        second_scan.revision > first_scan.revision,
        "a committed scan must bump the source revision"
    );

    // The outstanding page is stale, and the refreshed first page reports the
    // new exact total at the new revision rather than appending to the old one.
    let stale = service.search_items(&json!({
        "documentToken": service.document_token(),
        "folderId": root_id,
        "filenameText": "mountain",
        "limit": 1,
        "cursor": cursor.as_str(),
    }));
    assert_eq!(error_code(stale), "STALE_CURSOR");

    let refreshed = payload(&service, &root_id, Some("mountain"), None, Some(10), None);
    assert_eq!(refreshed["totalMatches"], 3);
    assert_eq!(refreshed["revision"], second_scan.revision);
    assert_eq!(refreshed["items"].as_array().unwrap().len(), 3);
    let names: std::collections::BTreeSet<&str> = refreshed["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        std::collections::BTreeSet::from(["mountain.jpg", "mountain.png", "mountain2.jpg"])
    );
}

#[test]
fn search_items_responses_are_bounded_and_trails_cover_only_page_folders() {
    let temp = TempDir::new("search-bounds");
    let pictures = temp.path().join(ROOT_NAME);
    std::fs::create_dir_all(&pictures).unwrap();
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": ROOT_NAME,
        }))
        .unwrap();
    let source = registered.source.id.clone();
    let root_id = registered.source.root_folder_id.clone();

    let connection = Connection::open(&db).unwrap();
    connection.busy_timeout(Duration::from_secs(5)).unwrap();
    // 520 matches across 52 folders: one full page plus a remainder.
    for folder_index in 0..52 {
        let folder = insert_folder(
            &connection,
            &source,
            None,
            &format!("Group {folder_index:02}"),
            &format!("Group {folder_index:02}"),
            1,
        );
        for item_index in 0..10 {
            insert_item(
                &connection,
                &source,
                &folder,
                &format!("photo_{folder_index:02}_{item_index:02}.jpg"),
                "jpg",
                64,
            );
        }
    }
    drop(connection);

    let first = payload(&service, &root_id, Some("photo"), None, Some(500), None);
    assert_eq!(first["items"].as_array().unwrap().len(), 500);
    assert_eq!(first["totalMatches"], 520);
    assert!(first["nextCursor"].is_string());
    let trails = first["folderTrails"].as_object().unwrap();
    let page_folders: std::collections::BTreeSet<&str> = first["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["folderId"].as_str().unwrap())
        .collect();
    assert_eq!(
        trails
            .keys()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>(),
        page_folders,
        "exactly one trail per distinct result folder on the page"
    );
    assert!(trails.len() <= 500);
    for trail in trails.values() {
        let segments = trail.as_array().unwrap();
        assert_eq!(segments.len(), 2, "root plus one folder");
        for segment in segments {
            let keys: Vec<&String> = segment.as_object().unwrap().keys().collect();
            assert_eq!(
                keys,
                vec!["id", "name"],
                "trail segments carry id and name only"
            );
            assert!(uuid::Uuid::parse_str(segment["id"].as_str().unwrap()).is_ok());
        }
    }

    // The remainder is one short page with no cursor and no repeated total.
    let rest = payload(
        &service,
        &root_id,
        Some("photo"),
        None,
        Some(500),
        first["nextCursor"].as_str(),
    );
    assert_eq!(rest["items"].as_array().unwrap().len(), 20);
    assert_eq!(rest["nextCursor"], Value::Null);
    assert!(rest.get("totalMatches").is_none());
    let rest_folders: std::collections::BTreeSet<&str> = rest["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["folderId"].as_str().unwrap())
        .collect();
    assert_eq!(
        rest["folderTrails"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>(),
        rest_folders
    );

    // A folder-only query with a broad pattern is bounded the same way.
    let pattern_page = payload(&service, &root_id, None, Some("Group *"), Some(7), None);
    assert_eq!(pattern_page["items"].as_array().unwrap().len(), 7);
    assert_eq!(pattern_page["totalMatches"], 520);
    assert!(pattern_page["nextCursor"].is_string());
}

// ---------------------------------------------------------------- AC05

#[test]
fn search_items_each_page_supplies_one_complete_trail_per_result_folder() {
    let fixture = fixture();
    let root = fixture.root.clone();
    let service = &fixture.service;

    // Multi-page result where three distinct folders appear.
    let (ids, total, pages) = collect_ids(service, &root, Some("jpg"), Some("*"), 3);
    assert_eq!(total, Some(ids.len() as i64));

    let mut seen_folders = std::collections::BTreeSet::new();
    for page in &pages {
        let trails = page["folderTrails"].as_object().expect("trails object");
        let page_folders: std::collections::BTreeSet<String> = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["folderId"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(
            trails
                .keys()
                .cloned()
                .collect::<std::collections::BTreeSet<_>>(),
            page_folders,
            "trails cover exactly this page's folders"
        );
        for item in page["items"].as_array().unwrap() {
            let folder_id = item["folderId"].as_str().unwrap();
            let expected = fixture.expected_trail(folder_id);
            let actual: Vec<(String, String)> = trails[folder_id]
                .as_array()
                .unwrap()
                .iter()
                .map(|segment| {
                    (
                        segment["id"].as_str().unwrap().to_owned(),
                        segment["name"].as_str().unwrap().to_owned(),
                    )
                })
                .collect();
            assert_eq!(actual, expected, "trail for folder {folder_id}");
            seen_folders.insert(folder_id.to_owned());
        }
    }
    assert!(seen_folders.len() > 1, "the fixture spans several folders");

    // Exact nested trail for the worked example: root, Alpine, 2024.
    let alpine = fixture.folder("Alpine").to_owned();
    let page = payload(service, &alpine, Some("mountain"), None, Some(10), None);
    let trails = page["folderTrails"].as_object().unwrap();
    let deep_id = fixture.folder("Alpine/2024").to_owned();
    let deep = trails[&deep_id].as_array().unwrap();
    assert_eq!(deep.len(), 3);
    assert_eq!(deep[0]["id"], fixture.root);
    assert_eq!(deep[0]["name"], ROOT_NAME);
    assert_eq!(deep[1]["id"], alpine);
    assert_eq!(deep[1]["name"], "Alpine");
    assert_eq!(deep[2]["id"], deep_id);
    assert_eq!(deep[2]["name"], "2024");
    // Alpine's own item carries Alpine's shorter trail.
    let alpine_trail = trails[&alpine].as_array().unwrap();
    assert_eq!(alpine_trail.len(), 2);
    assert_eq!(alpine_trail[1]["name"], "Alpine");

    // A single-folder result carries one trail and no others.
    let cafe = fixture.folder("Café").to_owned();
    let cafe_page = payload(service, &cafe, Some("snow"), None, Some(10), None);
    assert_eq!(cafe_page["totalMatches"], 0);
    assert!(cafe_page["folderTrails"].as_object().unwrap().is_empty());
}

// ---------------------------------------------------------------- D-10 / store

/// The schema's `folders.parent_id` foreign key is single-column, so it permits
/// a parent in another source. The trail walk must not follow that link and
/// present a complete-looking breadcrumb ending in the wrong library.
#[test]
fn search_items_cross_source_parent_is_reported_as_damaged() {
    let temp = TempDir::new("search-damaged-trail");
    let pictures = temp.path().join("Pictures");
    let books = temp.path().join("Books");
    std::fs::create_dir_all(&pictures).unwrap();
    std::fs::create_dir_all(&books).unwrap();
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
            "documentToken": service.document_token(),
            "rootPath": books.to_str().unwrap(),
            "displayName": "Books",
        }))
        .unwrap();

    let connection = Connection::open(&db).unwrap();
    connection.busy_timeout(Duration::from_secs(5)).unwrap();
    let stray = insert_folder(
        &connection,
        &pictures_registration.source.id,
        Some(books_registration.source.root_folder_id.as_str()),
        "Stray",
        "Stray",
        1,
    );
    insert_item(
        &connection,
        &pictures_registration.source.id,
        &stray,
        "mountain.jpg",
        "jpg",
        64,
    );
    drop(connection);

    // Not part of the Pictures subtree, because its parent row is not in it.
    let root_scope = search(
        &service,
        &pictures_registration.source.root_folder_id,
        Some("mountain"),
        None,
    )
    .unwrap();
    assert_eq!(root_scope.total_matches, Some(0));

    // Addressed directly, the row is found but no trail can reach a source root,
    // so the catalog is reported as damaged instead of inventing a breadcrumb.
    let result = search(&service, &stray, Some("mountain"), None);
    assert_eq!(error_code(result), "STORE_CORRUPT");
}

#[test]
fn search_items_availability_and_store_failures_are_distinct_from_empty_results() {
    let temp = TempDir::new("search-availability");
    let pictures = temp.path().join(ROOT_NAME);
    std::fs::create_dir_all(&pictures).unwrap();
    std::fs::write(pictures.join("one.jpg"), vec![0u8; 64]).unwrap();
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registered = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": ROOT_NAME,
        }))
        .unwrap();
    let root_id = registered.source.root_folder_id.clone();
    service
        .scan_source(
            &json!({
                "documentToken": service.document_token(),
                "sourceId": registered.source.id,
            }),
            &mut |_| {},
        )
        .unwrap();

    // Move the source away: the catalog rows stay searchable and the status
    // reports the source as missing, never as an empty library.
    let moved = temp.path().join("Moved");
    std::fs::rename(&pictures, &moved).unwrap();
    let found = search(&service, &root_id, Some("one"), None).unwrap();
    assert_eq!(found.total_matches, Some(1));
    assert_eq!(found.items.len(), 1);
    let status = serde_json::to_value(
        service
            .catalog_status(&json!({"documentToken": service.document_token()}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(status["roots"][0]["availability"], "missing");

    // An unavailable store is its own failure, not an empty result.
    let unavailable = CatalogService::unavailable("store is not open", "d-token");
    let result = unavailable.search_items(&json!({
        "documentToken": "d-token",
        "folderId": root_id,
        "filenameText": "one",
    }));
    assert_eq!(error_code(result), "STORE_UNAVAILABLE");

    // A corrupt store reports its recovery code; search never claims no matches.
    let corrupt_dir = TempDir::new("search-corrupt");
    let corrupt_path = corrupt_dir.store_path();
    std::fs::write(&corrupt_path, vec![0xffu8; 4096]).unwrap();
    let corrupt = CatalogService::open(&corrupt_path);
    let result = corrupt.search_items(&json!({
        "documentToken": corrupt.document_token(),
        "folderId": root_id,
        "filenameText": "one",
    }));
    assert_eq!(error_code(result), "STORE_CORRUPT");
}

#[test]
fn list_items_v1_paging_is_unchanged_by_the_new_cursor() {
    let fixture = fixture();
    let alpine = fixture.folder("Alpine").to_owned();
    let service = &fixture.service;

    let first = serde_json::to_value(
        service
            .list_items(&json!({
                "documentToken": service.document_token(),
                "folderId": alpine,
                "limit": 1,
            }))
            .unwrap(),
    )
    .unwrap();
    let cursor = first["nextCursor"].as_str().expect("more direct items");
    let decoded: Value = serde_json::from_slice(&base64_decode(cursor)).unwrap();
    assert_eq!(decoded["v"], 1);
    assert!(decoded.get("folderId").is_none());

    let second = serde_json::to_value(
        service
            .list_items(&json!({
                "documentToken": service.document_token(),
                "folderId": alpine,
                "limit": 1,
                "cursor": cursor,
            }))
            .unwrap(),
    )
    .unwrap();
    assert!(second["totalItems"].as_i64().unwrap() >= 1);

    // A v2 search cursor is not a v1 list cursor.
    let search_page = payload(service, &alpine, Some("jpg"), None, Some(1), None);
    let search_cursor = search_page["nextCursor"].as_str().unwrap();
    let rejected = service.list_items(&json!({
        "documentToken": service.document_token(),
        "folderId": alpine,
        "cursor": search_cursor,
    }));
    assert_eq!(error_code(rejected), "INVALID_REQUEST");
}

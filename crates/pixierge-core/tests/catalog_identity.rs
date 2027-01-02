mod support;

// PX-02-T01-AC01: identities and relationships survive close/reopen; equal
// filenames in different folders stay distinct; two roots stay independent.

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

fn call(service: &CatalogService, command: &str, body: Value) -> Result<Value, String> {
    let mut body = body;
    body["documentToken"] = json!(service.document_token());
    let result = match command {
        "catalog_status" => service
            .catalog_status(&body)
            .map(|payload| serde_json::to_value(payload).unwrap()),
        "ensure_source" => service
            .ensure_source(&body)
            .map(|payload| serde_json::to_value(payload).unwrap()),
        "list_folders" => service
            .list_folders(&body)
            .map(|payload| serde_json::to_value(payload).unwrap()),
        "list_items" => service
            .list_items(&body)
            .map(|payload| serde_json::to_value(payload).unwrap()),
        "source_state" => service
            .source_state(&body)
            .map(|payload| serde_json::to_value(payload).unwrap()),
        "rebuild_catalog" => service
            .rebuild_catalog(&body)
            .map(|payload| serde_json::to_value(payload).unwrap()),
        _ => unreachable!(),
    };
    result.map_err(|error| error.code().to_owned())
}

#[test]
fn list_items_identities_and_relationships_survive_close_and_reopen() {
    let temp = TempDir::new("identity");
    let pictures = create_pictures(temp.path());
    let books = create_books(temp.path());
    let db = temp.store_path();
    let pictures_path = pictures.to_str().unwrap().to_owned();
    let books_path = books.to_str().unwrap().to_owned();

    let service = CatalogService::open(&db);

    let registered = call(
        &service,
        "ensure_source",
        json!({"rootPath": pictures_path, "displayName": "Pictures"}),
    )
    .expect("register Pictures");
    assert_eq!(registered["created"], true);
    assert_eq!(registered["rootIdentity"], "same");
    let pictures_id = registered["source"]["id"].as_str().unwrap().to_owned();
    let root_folder = registered["source"]["rootFolderId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(registered["source"]["revision"], 1);

    let books_registered = call(
        &service,
        "ensure_source",
        json!({"rootPath": books_path, "displayName": "Books"}),
    )
    .expect("register Books");
    assert_eq!(books_registered["created"], true);
    let books_id = books_registered["source"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let books_root = books_registered["source"]["rootFolderId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(pictures_id, books_id);
    assert_ne!(root_folder, books_root);

    // T02 owns the walk; T01 tests insert rows directly.
    let connection = inspect(&db);
    let sub = insert_folder(&connection, &pictures_id, None, "Sub", "Sub", 1);
    let empty = insert_folder(&connection, &pictures_id, None, "Empty", "Empty", 1);
    let cafe = insert_folder(&connection, &pictures_id, None, "Café", "Café", 1);
    let deep = insert_folder(&connection, &pictures_id, Some(&sub), "Deep", "Sub/Deep", 2);

    insert_item(
        &connection,
        &pictures_id,
        &root_folder,
        "one.jpg",
        "jpg",
        20480,
    );
    let sub_one = insert_item(&connection, &pictures_id, &sub, "one.jpg", "jpg", 20480);
    insert_item(&connection, &pictures_id, &sub, "two.png", "png", 8192);
    insert_item(&connection, &pictures_id, &deep, "three.png", "png", 4096);
    insert_item(&connection, &pictures_id, &cafe, "café.jpg", "jpg", 4096);
    // The same filename exists in both roots; identity is per source.
    let pictures_cover = insert_item(
        &connection,
        &pictures_id,
        &root_folder,
        "cover.jpg",
        "jpg",
        12288,
    );
    insert_item(
        &connection,
        &books_id,
        &books_root,
        "cover.jpg",
        "jpg",
        12288,
    );
    insert_item(&connection, &books_id, &books_root, "map.png", "png", 30000);
    drop(connection);

    // Snapshot before closing.
    let folders_before = call(
        &service,
        "list_folders",
        json!({"sourceId": pictures_id, "parentId": null}),
    )
    .unwrap();
    let root_items_before = call(&service, "list_items", json!({"folderId": root_folder})).unwrap();
    let sub_items_before = call(&service, "list_items", json!({"folderId": sub})).unwrap();
    drop(service);

    // Reopen: same store file, new process-equivalent service.
    let service = CatalogService::open(&db);
    let status = call(&service, "catalog_status", json!({})).unwrap();
    assert_eq!(status["status"], "ok");
    assert_eq!(status["store"]["state"], "ready");
    assert_eq!(status["store"]["schemaVersion"], 1);
    assert_eq!(status["capabilities"]["fileActions"], false);
    assert_eq!(status["capabilities"]["multipleRoots"], true);
    let roots = status["roots"].as_array().unwrap();
    assert_eq!(roots.len(), 2);
    assert_eq!(roots[0]["sourceId"], pictures_id);
    assert_eq!(roots[0]["rootFolderId"], root_folder);
    assert_eq!(roots[0]["availability"], "available");
    assert_eq!(roots[0]["folderCount"], 5);
    assert_eq!(roots[0]["itemCount"], 6);
    assert_eq!(roots[1]["sourceId"], books_id);
    assert_eq!(roots[1]["folderCount"], 1);
    assert_eq!(roots[1]["itemCount"], 2);

    let folders_after = call(
        &service,
        "list_folders",
        json!({"sourceId": pictures_id, "parentId": null}),
    )
    .unwrap();
    assert_eq!(folders_before, folders_after);
    let names: Vec<&str> = folders_after["folders"]
        .as_array()
        .unwrap()
        .iter()
        .map(|folder| folder["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["Café", "Empty", "Sub"]);
    let folders = folders_after["folders"].as_array().unwrap();
    assert_eq!(folders[0]["id"], cafe);
    assert_eq!(folders[1]["id"], empty);
    assert_eq!(folders[2]["id"], sub);
    assert_eq!(folders[1]["itemCount"], 0);
    assert_eq!(folders[2]["itemCount"], 2);
    assert_eq!(folders[2]["descendantItemCount"], 3);
    assert_eq!(folders[2]["childFolderCount"], 1);

    let root_items_after = call(&service, "list_items", json!({"folderId": root_folder})).unwrap();
    let sub_items_after = call(&service, "list_items", json!({"folderId": sub})).unwrap();
    assert_eq!(root_items_before, root_items_after);
    assert_eq!(sub_items_before, sub_items_after);

    // Equal filenames in different folders are different items.
    let root_items = root_items_after["items"].as_array().unwrap();
    assert_eq!(root_items.len(), 2);
    assert_eq!(root_items[0]["name"], "cover.jpg");
    assert_eq!(root_items[0]["id"], pictures_cover);
    let root_one = root_items
        .iter()
        .find(|item| item["name"] == "one.jpg")
        .expect("one.jpg in the root");
    let root_cover = &root_items[0];
    let sub_items = sub_items_after["items"].as_array().unwrap();
    assert_eq!(sub_items.len(), 2);
    assert_eq!(sub_items[0]["name"], "one.jpg");
    assert_eq!(sub_items[0]["id"], sub_one);
    assert_ne!(root_one["id"], sub_items[0]["id"]);
    assert_ne!(root_one["folderId"], sub_items[0]["folderId"]);
    assert_eq!(root_items_after["totalItems"], 2);
    assert_eq!(sub_items_after["totalItems"], 2);

    // Two roots keep independent identities for identically named files.
    let books_items = call(&service, "list_items", json!({"folderId": books_root})).unwrap();
    let covers: Vec<&Value> = books_items["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["name"] == "cover.jpg")
        .collect();
    assert_eq!(covers.len(), 1);
    assert_eq!(covers[0]["name"], "cover.jpg");
    assert_ne!(covers[0]["id"], root_cover["id"]);
    assert_ne!(covers[0]["folderId"], root_cover["folderId"]);
    assert_eq!(books_items["totalItems"], 2);

    // Relationships survive: the nested folder still names Sub as its parent.
    let nested = call(
        &service,
        "list_folders",
        json!({"sourceId": pictures_id, "parentId": sub}),
    )
    .unwrap();
    let nested = nested["folders"].as_array().unwrap();
    assert_eq!(nested.len(), 1);
    assert_eq!(nested[0]["id"], deep);
    assert_eq!(nested[0]["name"], "Deep");
    assert_eq!(nested[0]["parentId"], sub);
    assert_eq!(nested[0]["relativePath"], "Sub/Deep");
    assert_eq!(nested[0]["depth"], 2);
    assert_eq!(nested[0]["itemCount"], 1);
    assert_eq!(nested[0]["descendantItemCount"], 1);

    // The store holds exactly the rows that were registered and inserted.
    let connection = inspect(&db);
    let count = |table: &str| -> i64 {
        connection
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    };
    assert_eq!(count("sources"), 2);
    assert_eq!(count("folders"), 6);
    assert_eq!(count("items"), 8);
}

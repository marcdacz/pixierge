mod support;

// PX-02-T04-AC03 and decision D-7: the renderer's only filesystem read names
// one indexed item, refuses RAW and oversized files before touching the disk,
// and returns bytes with no path, name or metadata.

use pixierge_core::catalog::CatalogService;
use serde_json::json;
use support::*;

fn registered_and_scanned(temp: &TempDir) -> (CatalogService, String, String) {
    let pictures = create_pictures(temp.path());
    let service = CatalogService::open(temp.store_path());
    let token = service.document_token();
    let registration = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let source = registration.source.id.clone();
    let root_folder = registration.source.root_folder_id.clone();
    service
        .scan_source(
            &json!({
                "documentToken": service.document_token(),
                "sourceId": source,
                "batchSize": 100,
            }),
            &mut |_| {},
        )
        .unwrap();
    (service, source, root_folder)
}

fn item_id(service: &CatalogService, folder_id: &str, name: &str) -> String {
    let page = service
        .list_items(&json!({
            "documentToken": service.document_token(),
            "folderId": folder_id,
            "limit": 500,
        }))
        .unwrap();
    page.items
        .into_iter()
        .find(|item| item.name == name)
        .unwrap_or_else(|| panic!("{name} is indexed"))
        .id
}

fn preview(service: &CatalogService, item_id: &str) -> Result<Vec<u8>, String> {
    service
        .read_preview(&json!({
            "documentToken": service.document_token(),
            "itemId": item_id,
        }))
        .map(|bytes| bytes.into_bytes())
        .map_err(|error| error.code().to_owned())
}

#[test]
fn read_preview_every_display_format_returns_the_indexed_bytes() {
    let temp = TempDir::new("preview-bytes");
    let (service, _source, root) = registered_and_scanned(&temp);
    let pictures = temp.path().join("Pictures");

    for (name, folder) in [
        ("one.jpg", &root),
        ("photo.heic", &root),
        ("scan.tiff", &root),
        ("broken.jpg", &root),
    ] {
        let id = item_id(&service, folder, name);
        let bytes = preview(&service, &id).expect("a display format is readable");
        assert_eq!(
            bytes,
            std::fs::read(pictures.join(name)).unwrap(),
            "{name} is returned unchanged"
        );
    }

    // Nested and accented relative paths are rebuilt from the catalog, not
    // from anything the caller supplied.
    let sub = service
        .list_folders(&json!({
            "documentToken": service.document_token(),
            "sourceId": _source,
            "parentId": null,
            "limit": 200,
        }))
        .unwrap()
        .folders
        .into_iter()
        .find(|folder| folder.name == "Sub")
        .expect("Sub is indexed");
    let nested = item_id(&service, &sub.id, "two.png");
    assert_eq!(
        preview(&service, &nested).unwrap(),
        std::fs::read(pictures.join("Sub").join("two.png")).unwrap()
    );
}

#[test]
fn read_preview_raw_item_is_refused_with_preview_unsupported_before_any_read() {
    let temp = TempDir::new("preview-raw");
    let (service, _source, root) = registered_and_scanned(&temp);
    let pictures = temp.path().join("Pictures");

    let raw = item_id(&service, &root, "capture.dng");
    // Even an unreadable RAW file is refused as unsupported: the format gate
    // runs before the file is opened.
    let raw_path = pictures.join("capture.dng");
    let mut permissions = std::fs::metadata(&raw_path).unwrap().permissions();
    std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, 0o000);
    std::fs::set_permissions(&raw_path, permissions).unwrap();
    let error = service
        .read_preview(&json!({
            "documentToken": service.document_token(),
            "itemId": raw,
        }))
        .unwrap_err();
    assert_eq!(error.code(), "PREVIEW_UNSUPPORTED");
    let envelope = serde_json::to_value(error.envelope()).unwrap();
    assert_eq!(envelope["message"], "This format has no preview yet.");
    assert_eq!(envelope["retryable"], false);
    assert_eq!(
        envelope.as_object().unwrap().keys().collect::<Vec<_>>(),
        vec!["code", "message", "retryable"],
        "the preview errors add no fields"
    );

    let mut permissions = std::fs::metadata(&raw_path).unwrap().permissions();
    std::os::unix::fs::PermissionsExt::set_mode(&mut permissions, 0o600);
    std::fs::set_permissions(&raw_path, permissions).unwrap();
}

#[test]
fn read_preview_invalid_item_ids_return_item_not_found_invalid_request_or_source_expired() {
    let temp = TempDir::new("preview-address");
    let (service, _source, _root) = registered_and_scanned(&temp);

    let error = service
        .read_preview(&json!({
            "documentToken": service.document_token(),
            "itemId": new_uuid(),
        }))
        .unwrap_err();
    assert_eq!(error.code(), "ITEM_NOT_FOUND");

    let error = service
        .read_preview(&json!({
            "documentToken": service.document_token(),
            "itemId": "not-a-uuid",
        }))
        .unwrap_err();
    assert_eq!(error.code(), "INVALID_REQUEST");

    let error = service
        .read_preview(&json!({ "itemId": new_uuid() }))
        .unwrap_err();
    assert_eq!(error.code(), "SOURCE_EXPIRED");

    let error = service
        .read_preview(&json!({
            "documentToken": service.document_token(),
            "itemId": new_uuid(),
            "path": "/Users/someone/Pictures/one.jpg",
        }))
        .unwrap_err();
    assert_eq!(
        error.code(),
        "ITEM_NOT_FOUND",
        "extra fields are ignored; only the item id selects bytes"
    );
}

#[test]
fn read_preview_oversized_files_are_refused_with_preview_too_large_rather_than_truncated() {
    let temp = TempDir::new("preview-oversize");
    let (service, source, root) = registered_and_scanned(&temp);
    let pictures = temp.path().join("Pictures");

    // The row already records a file above the cap.
    let huge = pictures.join("huge.png");
    let oversized = (32 * 1024 * 1024 + 1) as u64;
    let file = std::fs::File::create(&huge).unwrap();
    file.set_len(oversized).unwrap();
    drop(file);
    let connection = rusqlite::Connection::open(temp.store_path()).unwrap();
    let huge_id = insert_item(
        &connection,
        &source,
        &root,
        "huge.png",
        "png",
        oversized as i64,
    );
    assert_eq!(
        preview(&service, &huge_id).unwrap_err(),
        "PREVIEW_TOO_LARGE",
        "the recorded size is refused before the file is opened"
    );

    // A row that still claims the old size must not let the read exceed the
    // cap either: the scoped read checks the real file length.
    let lying = pictures.join("lying.png");
    let file = std::fs::File::create(&lying).unwrap();
    file.set_len(oversized).unwrap();
    drop(file);
    let lying_id = insert_item(&connection, &source, &root, "lying.png", "png", 10);
    assert_eq!(
        preview(&service, &lying_id).unwrap_err(),
        "PREVIEW_TOO_LARGE",
        "the file's real length is the authority"
    );
}

#[test]
fn read_preview_replaced_file_or_moved_root_returns_source_unavailable_without_reading() {
    let temp = TempDir::new("preview-replaced");
    let (service, _source, root) = registered_and_scanned(&temp);
    let pictures = temp.path().join("Pictures");

    // A symlink where a regular file was indexed is refused at the descriptor.
    let target = item_id(&service, &root, "one.jpg");
    std::fs::remove_file(pictures.join("one.jpg")).unwrap();
    std::os::unix::fs::symlink("/etc/hosts", pictures.join("one.jpg")).unwrap();
    assert_eq!(
        preview(&service, &target).unwrap_err(),
        "SOURCE_UNAVAILABLE"
    );

    // The same is true when the whole root is renamed away.
    let heic = item_id(&service, &root, "photo.heic");
    std::fs::rename(&pictures, temp.path().join("Pictures-moved")).unwrap();
    assert_eq!(preview(&service, &heic).unwrap_err(), "SOURCE_UNAVAILABLE");
}

#[test]
fn read_preview_reads_write_no_files_or_catalog_changes() {
    let temp = TempDir::new("preview-readonly");
    let (service, _source, root) = registered_and_scanned(&temp);
    let pictures = temp.path().join("Pictures");
    let before = std::fs::read_dir(&pictures)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    let store_before = std::fs::metadata(temp.store_path())
        .unwrap()
        .modified()
        .unwrap();

    for name in ["one.jpg", "photo.heic", "scan.tiff"] {
        let id = item_id(&service, &root, name);
        preview(&service, &id).unwrap();
    }

    let after = std::fs::read_dir(&pictures)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    assert_eq!(
        before.len(),
        after.len(),
        "no file appears beside the originals"
    );
    assert_eq!(
        store_before,
        std::fs::metadata(temp.store_path())
            .unwrap()
            .modified()
            .unwrap(),
        "a preview read does not touch the catalog"
    );
}

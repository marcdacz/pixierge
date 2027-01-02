mod support;

// PX-02-T01-AC02: a fresh store, the approved schema, corruption and
// unsupported-version handling, and a v1 → v2 migration-step harness on a
// copy. Nothing is ever reset silently.

use pixierge_core::catalog::schema::{self, Migration};
use pixierge_core::catalog::{CatalogService, CatalogStore, StoreState};
use rusqlite::Connection;
use serde_json::json;
use support::*;

const MARKER_STEP: Migration = Migration {
    version: 2,
    sql: "ALTER TABLE sources ADD COLUMN harness_marker TEXT",
};

#[test]
fn store_open_fresh_store_creates_the_approved_schema_v1() {
    let temp = TempDir::new("fresh");
    let db = temp.store_path();
    let mut store = CatalogStore::open(&db);
    assert_eq!(store.state(), &StoreState::Ready { schema_version: 1 });
    let status = store.status();
    assert_eq!(status.state, "ready");
    assert_eq!(status.schema_version, Some(1));

    let connection = store.connection_mut().unwrap();
    assert_eq!(schema::user_version(connection).unwrap(), 1);

    let check: String = connection
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .unwrap();
    assert_eq!(check, "ok");
    let journal: String = connection
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(journal.to_ascii_lowercase(), "wal");
    let synchronous: i64 = connection
        .query_row("PRAGMA synchronous", [], |row| row.get(0))
        .unwrap();
    assert_eq!(synchronous, 1, "synchronous=NORMAL");
    let foreign_keys: i64 = connection
        .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
        .unwrap();
    assert_eq!(foreign_keys, 1);

    let mut tables: Vec<String> = connection
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    tables.sort();
    assert_eq!(tables, vec!["folders", "items", "scan_runs", "sources"]);

    let mut indexes: Vec<String> = connection
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    indexes.sort();
    assert_eq!(
        indexes,
        vec![
            "ix_folders_parent_fold",
            "ix_items_folder_fold",
            "ix_items_name_fold",
            "ix_items_source_folder",
            "ix_scan_runs_source_started",
            "ux_folders_parent_name",
            "ux_folders_relative_path",
            "ux_folders_root",
            "ux_items_folder_name",
            "ux_sources_path_fold",
        ]
    );
}

#[test]
fn store_open_unsupported_extensions_rejected_by_schema() {
    let temp = TempDir::new("extension");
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
    let folder_id = registered.source.root_folder_id.clone();
    drop(service);

    let mut store = CatalogStore::open(&db);
    let connection = store.connection_mut().unwrap();
    let (source, folder): (i64, i64) = connection
        .query_row(
            "SELECT s.id, f.id FROM sources s, folders f \
             WHERE s.uuid = ?1 AND f.uuid = ?2",
            rusqlite::params![source_id, folder_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();

    // The same real ids accept a supported extension, so the only reason the
    // next insert fails is the extension constraint.
    connection
        .execute(
            "INSERT INTO items \
             (uuid, source_id, folder_id, name, name_fold, extension, byte_size, modified_ns, \
              created_at, updated_at) \
             VALUES ('0193b1a3-0000-7000-8000-000000000011', ?1, ?2, 'ok.jpg', 'ok.jpg', 'jpg', 4, 1, \
                     '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')",
            rusqlite::params![source, folder],
        )
        .unwrap();
    let rejected = connection.execute(
        "INSERT INTO items \
         (uuid, source_id, folder_id, name, name_fold, extension, byte_size, modified_ns, \
          created_at, updated_at) \
         VALUES ('0193b1a3-0000-7000-8000-000000000010', ?1, ?2, 'icon.svg', 'icon.svg', 'svg', 4, 1, \
                 '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')",
        rusqlite::params![source, folder],
    );
    assert!(
        rejected.is_err(),
        "unsupported extensions cannot be stored even with valid parents"
    );
    let count: i64 = connection
        .query_row("SELECT count(*) FROM items", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn rebuild_catalog_corrupt_store_preserves_damaged_bytes_in_backup() {
    let temp = TempDir::new("corrupt");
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
    let folder_id = registered.source.root_folder_id.clone();
    drop(service);

    remove_sidecars(&db);
    let original = std::fs::read(&db).unwrap();
    let mut corrupted = original.clone();
    for byte in &mut corrupted[0..32] {
        *byte = 0xff;
    }
    std::fs::write(&db, &corrupted).unwrap();

    let service = CatalogService::open(&db);
    let token = service.document_token();
    let status = service
        .catalog_status(&json!({"documentToken": token}))
        .unwrap();
    let status = serde_json::to_value(status).unwrap();
    assert_eq!(status["status"], "recoveryRequired");
    assert_eq!(status["store"]["state"], "corrupt");
    assert_eq!(status["store"]["schemaVersion"], serde_json::Value::Null);
    assert!(status["store"]["detail"].as_str().unwrap().len() > 10);
    assert_eq!(status["capabilities"]["rebuildAllowed"], true);
    assert_eq!(status["roots"], json!([]));

    // Every other command rejects the store code.
    let error = service
        .list_items(&json!({"documentToken": token, "folderId": folder_id}))
        .unwrap_err();
    assert_eq!(error.code(), "STORE_CORRUPT");
    assert_eq!(error.retryable(), false);
    let error = service
        .list_folders(&json!({
            "documentToken": token,
            "sourceId": "0193b1a0-0000-7000-8000-000000000000",
        }))
        .unwrap_err();
    assert_eq!(error.code(), "STORE_CORRUPT");
    let error = service
        .source_state(&json!({
            "documentToken": token,
            "sourceId": "0193b1a0-0000-7000-8000-000000000000",
        }))
        .unwrap_err();
    assert_eq!(error.code(), "STORE_CORRUPT");
    let error = service
        .ensure_source(&json!({
            "documentToken": token,
            "rootPath": pictures.to_str().unwrap(),
        }))
        .unwrap_err();
    assert_eq!(error.code(), "STORE_CORRUPT");

    // Nothing was reset before the explicit rebuild.
    assert_eq!(std::fs::read(&db).unwrap(), corrupted);

    let rebuilt = service
        .rebuild_catalog(&json!({"documentToken": token, "confirm": "REBUILD"}))
        .unwrap();
    let rebuilt = serde_json::to_value(rebuilt).unwrap();
    assert_eq!(rebuilt["status"], "rebuilt");
    assert_eq!(rebuilt["store"]["state"], "ready");
    assert_eq!(rebuilt["store"]["schemaVersion"], 1);
    assert_eq!(rebuilt["roots"], json!([]));
    let backup_name = rebuilt["backupFileName"].as_str().unwrap().to_owned();
    assert!(backup_name.starts_with("catalog.corrupt-"));
    assert!(backup_name.ends_with(".sqlite3"));

    // The damaged bytes are preserved byte for byte.
    let backup_path = db.parent().unwrap().join(&backup_name);
    assert_eq!(std::fs::read(&backup_path).unwrap(), corrupted);

    // The replacement is a fresh, empty v1 store.
    let after = service
        .catalog_status(&json!({"documentToken": service.document_token()}))
        .unwrap();
    let after = serde_json::to_value(after).unwrap();
    assert_eq!(after["status"], "ok");
    assert_eq!(after["store"]["state"], "ready");
    assert_eq!(after["roots"], json!([]));

    let connection = Connection::open(&db).unwrap();
    assert_eq!(schema::user_version(&connection).unwrap(), 1);
    let sources: i64 = connection
        .query_row("SELECT count(*) FROM sources", [], |row| row.get(0))
        .unwrap();
    assert_eq!(sources, 0);
}

#[test]
fn rebuild_catalog_newer_schema_version_returns_store_version_unsupported() {
    let temp = TempDir::new("newer");
    let db = temp.store_path();
    drop(CatalogStore::open(&db));

    let connection = Connection::open(&db).unwrap();
    connection
        .pragma_update(None, "user_version", 99i64)
        .unwrap();
    drop(connection);
    let untouched = std::fs::read(&db).unwrap();

    let store = CatalogStore::open(&db);
    assert_eq!(store.state(), &StoreState::VersionUnsupported { found: 99 });

    let service = CatalogService::open(&db);
    let token = service.document_token();
    let status = serde_json::to_value(
        service
            .catalog_status(&json!({"documentToken": token}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(status["status"], "recoveryRequired");
    assert_eq!(status["store"]["state"], "versionUnsupported");
    assert_eq!(status["capabilities"]["rebuildAllowed"], false);
    assert_eq!(status["roots"], json!([]));

    let error = service
        .rebuild_catalog(&json!({"documentToken": token, "confirm": "REBUILD"}))
        .unwrap_err();
    assert_eq!(error.code(), "STORE_VERSION_UNSUPPORTED");
    assert_eq!(error.retryable(), false);
    assert_eq!(
        error.message(),
        "This library was created by a newer Pixierge. Update Pixierge."
    );
    assert_eq!(std::fs::read(&db).unwrap(), untouched);
}

#[test]
fn apply_migrations_steps_commit_one_at_a_time_and_roll_back_on_failure() {
    let temp = TempDir::new("migrate");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    drop(service);

    // Work on copies: the live store is never migrated by this harness.
    let step_copy = temp.path().join("step.sqlite3");
    std::fs::copy(&db, &step_copy).unwrap();
    let mut connection = Connection::open(&step_copy).unwrap();
    assert_eq!(schema::user_version(&connection).unwrap(), 1);
    let version = schema::apply_migrations(&mut connection, &[MARKER_STEP]).unwrap();
    assert_eq!(version, 2);
    assert_eq!(schema::user_version(&connection).unwrap(), 2);
    assert_eq!(
        connection
            .query_row(
                "SELECT count(*) FROM pragma_table_info('sources') WHERE name = 'harness_marker'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        1
    );
    let sources: i64 = connection
        .query_row("SELECT count(*) FROM sources", [], |row| row.get(0))
        .unwrap();
    assert_eq!(sources, 1, "migration preserves data");
    drop(connection);

    // A later failing step rolls back only itself.
    let failing_copy = temp.path().join("failing.sqlite3");
    std::fs::copy(&db, &failing_copy).unwrap();
    let mut connection = Connection::open(&failing_copy).unwrap();
    let result = schema::apply_migrations(
        &mut connection,
        &[
            MARKER_STEP,
            Migration {
                version: 3,
                sql: "ALTER TABLE sources ADD COLUMN second_marker TEXT; THIS IS NOT SQL",
            },
        ],
    );
    assert!(result.is_err());
    assert_eq!(schema::user_version(&connection).unwrap(), 2);
    assert_eq!(
        connection
            .query_row(
                "SELECT count(*) FROM pragma_table_info('sources') WHERE name = 'harness_marker'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        1
    );
    assert_eq!(
        connection
            .query_row(
                "SELECT count(*) FROM pragma_table_info('sources') WHERE name = 'second_marker'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        0
    );
    drop(connection);

    // A failure in the first step leaves the store at v1 with no changes.
    let rollback_copy = temp.path().join("rollback.sqlite3");
    std::fs::copy(&db, &rollback_copy).unwrap();
    let mut connection = Connection::open(&rollback_copy).unwrap();
    let result = schema::apply_migrations(
        &mut connection,
        &[Migration {
            version: 2,
            sql: "ALTER TABLE sources ADD COLUMN half_marker TEXT; THIS IS NOT SQL",
        }],
    );
    assert!(result.is_err());
    assert_eq!(schema::user_version(&connection).unwrap(), 1);
    assert_eq!(
        connection
            .query_row(
                "SELECT count(*) FROM pragma_table_info('sources') WHERE name = 'half_marker'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        0
    );

    // The live store was never touched.
    let live = Connection::open(&db).unwrap();
    assert_eq!(schema::user_version(&live).unwrap(), 1);
}

#[test]
fn store_open_interrupted_sweep_marks_only_the_owners_of_running_runs() {
    let temp = TempDir::new("interrupted");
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
    let books_id = books_registration.source.id.clone();
    drop(service);

    let connection = Connection::open(&db).unwrap();
    connection
        .execute(
            "INSERT INTO scan_runs (uuid, source_id, state, started_at, folders_seen, items_seen, items_added) \
             SELECT '0193b1a4-0c99-74c9-a6aa-b4c5d6e7f809', id, 'running', '2026-12-11T09:00:00Z', 1, 100, 100 \
             FROM sources WHERE uuid = ?1",
            [&pictures_id],
        )
        .unwrap();
    // Disagreement: the owner of the running run says it finished.
    connection
        .execute(
            "UPDATE sources SET scan_state = 'completed' WHERE uuid = ?1",
            [&pictures_id],
        )
        .unwrap();
    // Disagreement in the other direction: a stale flag without a running run.
    connection
        .execute(
            "UPDATE sources SET scan_state = 'running' WHERE uuid = ?1",
            [&books_id],
        )
        .unwrap();
    drop(connection);

    let store = CatalogStore::open(&db);
    let connection = store.connection().unwrap();
    let state_for = |uuid: &str| -> String {
        connection
            .query_row(
                "SELECT scan_state FROM sources WHERE uuid = ?1",
                [uuid],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(state_for(&pictures_id), "interrupted");
    assert_eq!(
        state_for(&books_id),
        "running",
        "the sweep follows run ownership, not a stale source flag"
    );

    let (state, finished): (String, Option<String>) = connection
        .query_row(
            "SELECT state, finished_at FROM scan_runs LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(state, "interrupted");
    assert!(finished.is_some());
    let preserved: i64 = connection
        .query_row("SELECT items_seen FROM scan_runs LIMIT 1", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(preserved, 100);
}

#[test]
fn store_open_startup_sweep_keeps_a_newer_completed_run_state() {
    let temp = TempDir::new("sweep-latest");
    let pictures = create_pictures(temp.path());
    let db = temp.store_path();
    let service = CatalogService::open(&db);
    let registration = service
        .ensure_source(&json!({
            "documentToken": service.document_token(),
            "rootPath": pictures.to_str().unwrap(),
            "displayName": "Pictures",
        }))
        .unwrap();
    let source_id = registration.source.id.clone();
    drop(service);

    let connection = Connection::open(&db).unwrap();
    // Older run (lower id) is still running and, due to a clock change, claims
    // a later started_at. The newer run (higher id) completed.
    connection
        .execute(
            "INSERT INTO scan_runs (uuid, source_id, state, started_at, finished_at) \
             SELECT '0193b1a4-0c99-74c9-a6aa-b4c5d6e7f809', id, 'running', '2099-01-01T00:00:00Z', NULL \
             FROM sources WHERE uuid = ?1",
            [&source_id],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO scan_runs (uuid, source_id, state, started_at, finished_at) \
             SELECT '0193b1a4-0c99-74c9-a6aa-b4c5d6e7f80a', id, 'completed', '2026-12-11T09:00:00Z', '2026-12-11T09:01:00Z' \
             FROM sources WHERE uuid = ?1",
            [&source_id],
        )
        .unwrap();
    connection
        .execute(
            "UPDATE sources SET scan_state = 'completed' WHERE uuid = ?1",
            [&source_id],
        )
        .unwrap();
    drop(connection);

    let store = CatalogStore::open(&db);
    let connection = store.connection().unwrap();
    let (state, revision): (String, i64) = connection
        .query_row(
            "SELECT scan_state, revision FROM sources WHERE uuid = ?1",
            [&source_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        state, "completed",
        "an older running row cannot overwrite the newer run's state"
    );
    assert_eq!(revision, 1);
    let (running_state, completed_state): (String, String) = connection
        .query_row(
            "SELECT (SELECT state FROM scan_runs WHERE uuid = '0193b1a4-0c99-74c9-a6aa-b4c5d6e7f809'), \
                    (SELECT state FROM scan_runs WHERE uuid = '0193b1a4-0c99-74c9-a6aa-b4c5d6e7f80a')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(running_state, "interrupted");
    assert_eq!(completed_state, "completed");
}

#[test]
fn rebuild_catalog_orphaned_sidecars_are_preserved() {
    let temp = TempDir::new("orphan");
    let db = temp.store_path();
    drop(CatalogStore::open(&db));

    // A missing database with surviving WAL/SHM files is the orphan case.
    remove_sidecars(&db);
    std::fs::remove_file(&db).unwrap();
    std::fs::write(sidecar(&db, "-wal"), b"orphan-wal").unwrap();
    std::fs::write(sidecar(&db, "-shm"), b"orphan-shm").unwrap();

    let service = CatalogService::open(&db);
    let token = service.document_token();
    let status = serde_json::to_value(
        service
            .catalog_status(&json!({"documentToken": token}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(status["status"], "recoveryRequired");
    assert_eq!(status["store"]["state"], "corrupt");
    assert_eq!(status["capabilities"]["rebuildAllowed"], true);

    let rebuilt = serde_json::to_value(
        service
            .rebuild_catalog(&json!({"documentToken": token, "confirm": "REBUILD"}))
            .unwrap(),
    )
    .unwrap();
    let backup_name = rebuilt["backupFileName"].as_str().unwrap();
    let backup = db.parent().unwrap().join(backup_name);
    assert!(
        !backup.exists(),
        "no main database existed, so only the sidecars are preserved"
    );
    assert_eq!(
        std::fs::read(sidecar(&backup, "-wal")).unwrap(),
        b"orphan-wal"
    );
    assert_eq!(
        std::fs::read(sidecar(&backup, "-shm")).unwrap(),
        b"orphan-shm"
    );
    // The new store opens its own WAL; the orphan bytes must not be reused.
    for (suffix, orphan) in [
        ("-wal", b"orphan-wal".as_slice()),
        ("-shm", b"orphan-shm".as_slice()),
    ] {
        let live = sidecar(&db, suffix);
        if live.exists() {
            assert_ne!(
                std::fs::read(&live).unwrap().as_slice(),
                orphan,
                "the orphan sidecar must not attach to the new store"
            );
        }
    }

    let after = serde_json::to_value(
        service
            .catalog_status(&json!({"documentToken": service.document_token()}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(after["status"], "ok");
    assert_eq!(after["store"]["state"], "ready");
    assert_eq!(after["roots"], json!([]));
}

#[test]
fn rebuild_catalog_same_second_rebuilds_keep_separate_backups() {
    let temp = TempDir::new("collision");
    let db = temp.store_path();
    drop(CatalogStore::open(&db));

    remove_sidecars(&db);
    let first_bytes = corrupt_database(&db);
    let service = CatalogService::open(&db);
    let first_name = serde_json::to_value(
        service
            .rebuild_catalog(&json!({
                "documentToken": service.document_token(),
                "confirm": "REBUILD",
            }))
            .unwrap(),
    )
    .unwrap()["backupFileName"]
        .as_str()
        .unwrap()
        .to_owned();
    let first_backup = db.parent().unwrap().join(&first_name);
    assert_eq!(std::fs::read(&first_backup).unwrap(), first_bytes);
    drop(service);

    remove_sidecars(&db);
    let second_bytes = corrupt_database(&db);
    let service = CatalogService::open(&db);
    let second_name = serde_json::to_value(
        service
            .rebuild_catalog(&json!({
                "documentToken": service.document_token(),
                "confirm": "REBUILD",
            }))
            .unwrap(),
    )
    .unwrap()["backupFileName"]
        .as_str()
        .unwrap()
        .to_owned();

    assert_ne!(
        first_name, second_name,
        "a second rebuild must not reuse the earlier backup name"
    );
    let second_backup = db.parent().unwrap().join(&second_name);
    assert_eq!(std::fs::read(&second_backup).unwrap(), second_bytes);
    assert_eq!(
        std::fs::read(&first_backup).unwrap(),
        first_bytes,
        "the earlier preserved copy is untouched"
    );
}

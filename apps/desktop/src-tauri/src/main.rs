#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

use bridge::{
    catalog_envelope, invalid_request, picker_busy, source_expired, DeliveryGate, JobIds, Message,
    PickerGuard, PreviewLimiter, ReplacementCache,
};
use pixierge_core::catalog::payload::{
    CancelScan, CatalogStatus, ListFolders, ListItems, LocateCatalogItem, RebuildOutcome,
    ScanEvent, SearchItems,
};
use pixierge_core::catalog::{CatalogError, CatalogService, ErrorEnvelope};

/// Host state shared by every command: one service per process, one picker at
/// a time, one in-memory replacement candidate cache and the preview read cap.
struct HostState {
    service: Arc<CatalogService>,
    picker: AtomicBool,
    replacements: ReplacementCache,
    previews: PreviewLimiter,
}

fn is_allowed_navigation(url: &tauri::Url, dev_mode: bool) -> bool {
    let bundled = url.scheme() == "tauri" && url.host_str() == Some("localhost");
    let dev = dev_mode
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(5173);
    bundled || dev
}

fn restore_main(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(mtm) = objc2::MainThreadMarker::new() {
                let application = objc2_app_kit::NSApplication::sharedApplication(mtm);
                if let Some(modal) = application.modalWindow() {
                    modal.makeKeyAndOrderFront(None);
                    // Match Tao's existing focus behavior when another app is active.
                    #[allow(deprecated)]
                    application.activateIgnoringOtherApps(true);
                    return;
                }
            }
            restore_window(&handle);
        });
    }
    #[cfg(not(target_os = "macos"))]
    restore_window(app);
}

fn restore_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn try_instance_lock(file: &std::fs::File) -> std::io::Result<bool> {
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(std::fs::TryLockError::WouldBlock) => Ok(false),
        Err(std::fs::TryLockError::Error(error)) => Err(error),
    }
}

fn token_is_current(token: &str, current: &str) -> bool {
    token == current
}

/// Validate a fresh pick before it can touch the picker or candidate cache.
/// A stale document keeps every candidate and never reaches the panel.
fn prepare_fresh_pick(
    token: String,
    current: &str,
    replacements: &ReplacementCache,
) -> Result<String, ErrorEnvelope> {
    if token.trim().is_empty() || !token_is_current(&token, current) {
        return Err(source_expired());
    }
    replacements.clear();
    Ok(token)
}

/// A missing or blank token is rejected before any side effect, with the same
/// typed envelope the engine uses for a stale document.
fn require_token(token: Option<String>) -> Result<String, ErrorEnvelope> {
    match token {
        Some(value) if !value.trim().is_empty() => Ok(value),
        _ => Err(source_expired()),
    }
}

/// A command that could not be handed to a worker thread reports the approved
/// store-unavailable envelope rather than an untyped panic message.
fn worker_error(detail: &str) -> ErrorEnvelope {
    CatalogError::StoreUnavailable {
        detail: detail.to_owned(),
    }
    .envelope()
}

/// Run the engine call on a blocking thread: the command handlers never hold
/// the catalog lock across an await.
async fn blocking<T, F>(work: F) -> Result<T, ErrorEnvelope>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| worker_error("the command worker stopped"))
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Store health and every registered root. The only call that must answer for
/// a damaged store.
#[tauri::command(async)]
fn catalog_status(
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
) -> Result<CatalogStatus, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    state
        .service
        .catalog_status(&json!({ "documentToken": document_token }))
        .map_err(catalog_envelope)
}

#[tauri::command(async)]
fn list_folders(
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    source_id: String,
    parent_id: Option<String>,
    limit: Option<u32>,
    cursor: Option<String>,
) -> Result<ListFolders, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    state
        .service
        .list_folders(&json!({
            "documentToken": document_token,
            "sourceId": source_id,
            "parentId": parent_id,
            "limit": limit,
            "cursor": cursor,
        }))
        .map_err(catalog_envelope)
}

/// The wire request shared by the `search_items` command and its contract test.
fn search_items_request(
    document_token: String,
    folder_id: String,
    filename_text: Option<String>,
    folder_pattern: Option<String>,
    limit: Option<Value>,
    cursor: Option<String>,
) -> Value {
    json!({
        "documentToken": document_token,
        "folderId": folder_id,
        "filenameText": filename_text,
        "folderPattern": folder_pattern,
        "limit": limit,
        "cursor": cursor,
    })
}

#[tauri::command(async)]
fn list_items(
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    folder_id: String,
    limit: Option<u32>,
    cursor: Option<String>,
) -> Result<ListItems, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    state
        .service
        .list_items(&json!({
            "documentToken": document_token,
            "folderId": folder_id,
            "limit": limit,
            "cursor": cursor,
        }))
        .map_err(catalog_envelope)
}

/// One read-only page of filename search inside the selected subtree. The
/// renderer names ids and filters only; the approved browse commands, schema
/// and events are untouched.
#[tauri::command(async)]
fn search_items(
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    folder_id: String,
    filename_text: Option<String>,
    folder_pattern: Option<String>,
    // Decode as JSON so a malformed limit (negative, fractional, wrong type)
    // reaches the engine's approved INVALID_REQUEST envelope instead of a
    // Tauri deserialization error.
    limit: Option<Value>,
    cursor: Option<String>,
) -> Result<SearchItems, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    let request = search_items_request(
        document_token,
        folder_id,
        filename_text,
        folder_pattern,
        limit,
        cursor,
    );
    state
        .service
        .search_items(&request)
        .map_err(catalog_envelope)
}

/// The wire request shared by the `locate_catalog_item` command and its
/// contract tests. Values stay JSON so malformed fields reach the engine's
/// approved INVALID_REQUEST envelope rather than a Tauri deserialisation error.
#[allow(clippy::too_many_arguments)]
fn locate_catalog_item_request(
    document_token: String,
    folder_id: Option<Value>,
    mode: Option<Value>,
    filename_text: Option<Value>,
    folder_pattern: Option<Value>,
    item_id: Option<Value>,
    limit: Option<Value>,
    cursor: Option<Value>,
) -> Value {
    json!({
        "documentToken": document_token,
        "folderId": folder_id,
        "mode": mode,
        "filenameText": filename_text,
        "folderPattern": folder_pattern,
        "itemId": item_id,
        "limit": limit,
        "cursor": cursor,
    })
}

/// Read-only item-anchored window for exact-ID reveal and Back to search. No
/// existing browse/search IPC, cursor, event, schema or index changes.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn locate_catalog_item(
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    folder_id: Option<Value>,
    mode: Option<Value>,
    filename_text: Option<Value>,
    folder_pattern: Option<Value>,
    item_id: Option<Value>,
    limit: Option<Value>,
    cursor: Option<Value>,
) -> Result<LocateCatalogItem, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    let request = locate_catalog_item_request(
        document_token,
        folder_id,
        mode,
        filename_text,
        folder_pattern,
        item_id,
        limit,
        cursor,
    );
    state
        .service
        .locate_catalog_item(&request)
        .map_err(catalog_envelope)
}

/// Accept one scan and return its `scan.started` frame (seq 1). Every later
/// message arrives on the scan channels, wrapped in a per-job envelope and
/// released behind the delivery gate when this invoke returns.
#[tauri::command]
async fn scan_source(
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    source_id: String,
    batch_size: Option<u32>,
) -> Result<ScanEvent, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    let service = Arc::clone(&state.service);
    let request = json!({
        "documentToken": document_token,
        "sourceId": source_id,
        "batchSize": batch_size,
    });
    let session = blocking(move || service.begin_scan(&request))
        .await?
        .map_err(catalog_envelope)?;
    let fallback_job = session.job_id().to_owned();
    let fallback_run = session.run_id().to_owned();

    let (started_tx, started_rx) = std::sync::mpsc::channel::<ScanEvent>();
    let gate = Arc::new(DeliveryGate::new());
    let worker_gate = Arc::clone(&gate);
    let worker_service = Arc::clone(&state.service);
    let worker_app = app.clone();
    std::thread::spawn(move || {
        let mut sent_started = false;
        let mut ids: Option<JobIds> = None;
        let mut deliver = |seq: u64, message: Message| {
            let _ = worker_app.emit(message.channel, message.to_value(seq));
        };
        let result = worker_service.run_scan(session, &mut |event| {
            if sent_started {
                worker_gate.push(Message::event(event), &mut deliver);
            } else {
                sent_started = true;
                ids = Some(JobIds::from_started(event));
                let _ = started_tx.send(event.clone());
            }
        });
        let ids = ids.unwrap_or(JobIds {
            job_id: fallback_job,
            source_id: String::new(),
            run_id: fallback_run,
        });
        match result {
            Ok(outcome) => {
                worker_gate.push_terminal(Message::outcome(&outcome), &mut deliver);
            }
            Err(error) => {
                worker_gate
                    .push_terminal(Message::error(ids, catalog_envelope(error)), &mut deliver);
            }
        }
    });

    // The started frame is produced before the walk, so this wait only covers
    // thread scheduling; a timeout means the job never became observable.
    let started = blocking(move || started_rx.recv_timeout(Duration::from_secs(30)))
        .await?
        .map_err(|_| worker_error("the scan did not start"))?;

    // Release the gate as the invoke returns. A frame that reaches the
    // renderer before its scan_source promise resolves is buffered by the
    // renderer's job registry, not dropped.
    gate.open(&mut |seq, message| {
        let _ = app.emit(message.channel, message.to_value(seq));
    });
    Ok(started)
}

/// Ask the job the user is looking at to stop. `notRunning` is a normal answer,
/// never an error.
#[tauri::command(async)]
fn cancel_scan(
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    job_id: String,
) -> Result<CancelScan, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    state
        .service
        .cancel_scan(&json!({
            "documentToken": document_token,
            "jobId": job_id,
        }))
        .map_err(catalog_envelope)
}

/// The single explicit corrupt-store recovery.
#[tauri::command(async)]
fn rebuild_catalog(
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    confirm: String,
) -> Result<RebuildOutcome, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    state
        .service
        .rebuild_catalog(&json!({
            "documentToken": document_token,
            "confirm": confirm,
        }))
        .map_err(catalog_envelope)
}

/// Open one indexed item's bytes. The request names an item id only; the path,
/// name and extension are resolved from the catalog and never returned.
#[tauri::command(async)]
fn read_preview(
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    item_id: String,
) -> Result<tauri::ipc::Response, ErrorEnvelope> {
    let document_token = require_token(document_token)?;
    // The read budget is part of the contract: at most two in flight.
    let _permit = state.previews.acquire();
    match state.service.read_preview(&json!({
        "documentToken": document_token,
        "itemId": item_id,
    })) {
        Ok(bytes) => Ok(tauri::ipc::Response::new(bytes.into_bytes())),
        Err(error) => Err(catalog_envelope(error)),
    }
}

/// The only way a folder enters the catalog. The picker is host code; the
/// renderer supplies no path and receives none.
#[tauri::command]
async fn add_library(
    app: tauri::AppHandle,
    state: tauri::State<'_, HostState>,
    document_token: Option<String>,
    replacement_token: Option<String>,
) -> Result<Value, ErrorEnvelope> {
    let picker = &state.picker;
    add_library_with(
        &state,
        document_token,
        replacement_token,
        |_document_token| async move {
            #[cfg(feature = "desktop-e2e")]
            if let Some(path) = std::env::var_os("PIXIERGE_E2E_FIXTURE") {
                return Ok(Some(PathBuf::from(path)));
            }
            // One panel per process. The guard clears on cancellation, error
            // and the normal path alike.
            let Some(_guard) = PickerGuard::acquire(picker) else {
                return Err(picker_busy());
            };
            let (picked_tx, picked_rx) = std::sync::mpsc::channel();
            app.dialog()
                .file()
                .set_title("Add a folder")
                .pick_folder(move |chosen| {
                    let _ = picked_tx.send(chosen);
                });
            // No engine lock is held while the panel is open: the callback
            // fires when the user dismisses it.
            let chosen = blocking(move || picked_rx.recv()).await?;
            match chosen.ok().flatten() {
                Some(file_path) => Ok(file_path.as_path().map(Path::to_path_buf)),
                None => Ok(None),
            }
        },
    )
    .await
}

/// The command body with the panel supplied by the caller, so the real
/// validation/cache/adopt path can be exercised without a native dialog.
async fn add_library_with<F, Fut>(
    state: &HostState,
    document_token: Option<String>,
    replacement_token: Option<String>,
    pick: F,
) -> Result<Value, ErrorEnvelope>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<Option<PathBuf>, ErrorEnvelope>>,
{
    // No side effect, including the picker, happens for a stale document.
    let document_token = require_token(document_token)?;
    if !token_is_current(&document_token, &state.service.document_token()) {
        return Err(source_expired());
    }
    if let Some(token) = replacement_token {
        // Confirmation path: no panel, and only a live candidate this document
        // actually asked for can be adopted.
        let Some(path) = state.replacements.take(&token, &document_token) else {
            return Err(source_expired());
        };
        return adopt(state, document_token, path, Some(token)).await;
    }

    // A new pick starts from no candidates: an earlier confirmation from this
    // document must not outlive the picker session. Stale tokens never get this
    // far, so they leave the cache untouched.
    let document_token = prepare_fresh_pick(
        document_token,
        &state.service.document_token(),
        &state.replacements,
    )?;
    let Some(path) = pick(document_token.clone()).await? else {
        return Ok(json!({ "status": "cancelled" }));
    };
    adopt(state, document_token, path, None).await
}

/// Probe and register one picked directory. A replacement refusal caches the
/// candidate's path host-side, single use, so the confirmation never needs a
/// path from the renderer.
async fn adopt(
    state: &HostState,
    document_token: String,
    path: PathBuf,
    replacement_token: Option<String>,
) -> Result<Value, ErrorEnvelope> {
    let Some(root_path) = path.to_str().map(str::to_owned) else {
        return Err(invalid_request());
    };
    let display_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_owned();
    let request = json!({
        "documentToken": document_token,
        "rootPath": root_path,
        "displayName": display_name,
        "replacementToken": replacement_token,
    });
    let service = Arc::clone(&state.service);
    match blocking(move || service.ensure_source(&request)).await? {
        Ok(registered) => {
            // Seeing the recorded directory ends any replacement episode.
            state.replacements.clear();
            Ok(serde_json::to_value(registered).unwrap_or(Value::Null))
        }
        Err(error) => {
            if let Some(token) = error.replacement_token() {
                state.replacements.store(token, &document_token, path);
            }
            Err(catalog_envelope(error))
        }
    }
}

fn main() {
    // Serialize initialization until the main window is ready to receive a relaunch.
    // Retain the lock file across launches; the OS releases the lock on exit or crash.
    #[cfg(not(feature = "desktop-e2e"))]
    let lock_dir = std::env::temp_dir();
    #[cfg(feature = "desktop-e2e")]
    let lock_dir = {
        let profile = std::env::var_os("PIXIERGE_E2E_PROFILE")
            .map(PathBuf::from)
            .expect("desktop E2E requires an isolated profile");
        assert!(profile.is_absolute() && profile.is_dir());
        profile
    };
    let lock_path = lock_dir.join("com.pixierge.desktop.startup.lock");
    let lock = match std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(lock_path)
        .and_then(|file| {
            file.lock()?;
            Ok(file)
        }) {
        Ok(lock) => lock,
        Err(error) => {
            eprintln!("Pixierge could not start: could not lock its startup guard: {error}. Check temporary directory permissions and restart Pixierge.");
            std::process::exit(1);
        }
    };
    // The plugin can continue after a socket failure. Keep a second lock for the
    // process lifetime so that failure cannot create another product window.
    let instance_path = lock_dir.join("com.pixierge.desktop.instance.lock");
    let instance_lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(instance_path)
        .unwrap_or_else(|error| {
            eprintln!("Pixierge could not start: could not open its instance guard: {error}. Check temporary directory permissions and restart Pixierge.");
            std::process::exit(1);
        });
    let owns_instance = match try_instance_lock(&instance_lock) {
        Ok(owns_instance) => owns_instance,
        Err(error) => {
            eprintln!("Pixierge could not start: could not lock its instance guard: {error}. Check temporary directory permissions and restart Pixierge.");
            std::process::exit(1);
        }
    };
    let builder = tauri::Builder::default();
    #[cfg(not(feature = "desktop-e2e"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        restore_main(app);
    }));
    #[cfg(feature = "desktop-e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    let application = builder
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            catalog_status,
            list_folders,
            list_items,
            search_items,
            locate_catalog_item,
            scan_source,
            cancel_scan,
            rebuild_catalog,
            read_preview,
            add_library
        ])
        .setup(move |app| {
            if !owns_instance {
                eprintln!("Pixierge is already running but could not be reached. Return to the open window or restart Pixierge.");
                std::process::exit(1);
            }
            let mut app_data = None;
            let mut startup_failure: Option<String> = None;
            #[cfg(not(feature = "desktop-e2e"))]
            let directories = [
                ("application data", app.path().app_data_dir()),
                ("cache", app.path().app_cache_dir()),
            ];
            #[cfg(feature = "desktop-e2e")]
            let directories = [
                ("application data", Ok::<_, tauri::Error>(lock_dir.join("data"))),
                ("cache", Ok(lock_dir.join("cache"))),
            ];
            for (label, path) in directories {
                let path = match path {
                    Ok(path) => path,
                    Err(_) => {
                        if label == "application data" {
                            startup_failure = Some(format!(
                                "Pixierge could not locate its {label} directory. Check your account settings and reopen Pixierge."
                            ));
                        }
                        continue;
                    }
                };
                if let Err(error) = std::fs::create_dir_all(&path) {
                    // The cache is optional; an unusable application data
                    // directory becomes a visible store health state instead
                    // of an exit before the window exists.
                    if label == "application data" {
                        startup_failure = Some(format!(
                            "Pixierge could not create its {label} directory: {error}. Check its permissions and reopen Pixierge."
                        ));
                    }
                    continue;
                }
                if label == "application data" {
                    app_data = Some(path);
                }
            }
            // One service, one store, one document token for this window. The
            // token is injected before the page loads; no command returns it.
            let document_token = pixierge_core::catalog::new_id();
            let service = Arc::new(match app_data {
                Some(path) => CatalogService::open_with_token(
                    path.join("catalog.sqlite3"),
                    document_token.clone(),
                ),
                None => CatalogService::unavailable(
                    startup_failure.unwrap_or_else(|| {
                        "Pixierge could not prepare its application data directory. Check permissions and reopen Pixierge."
                            .to_owned()
                    }),
                    document_token.clone(),
                ),
            });
            app.manage(HostState {
                service,
                picker: AtomicBool::new(false),
                replacements: ReplacementCache::new(),
                previews: PreviewLimiter::new(),
            });

            let script = format!(
                "window.__PIXIERGE_DOCUMENT_TOKEN__ = {};",
                serde_json::to_string(&document_token).expect("a UUID is valid JSON")
            );
            let window = &app.config().app.windows[0];
            let window = tauri::WebviewWindowBuilder::from_config(app, window)?;
            #[cfg(feature = "desktop-e2e")]
            let window = window.incognito(true);
            window
                .initialization_script(&script)
                .on_navigation(|url| is_allowed_navigation(url, tauri::is_dev()))
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            drop(lock);
            Ok(())
        })
        .build(tauri::generate_context!());
    match application {
        Ok(app) => app.run(|_handle, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                restore_main(_handle);
            }
        }),
        Err(error) => {
            eprintln!("Pixierge could not start: {error}");
            std::process::exit(1);
        }
    }
    drop(instance_lock);
}

#[cfg(test)]
mod tests {
    use super::{
        add_library_with, blocking, cancel_scan, catalog_status, is_allowed_navigation,
        list_folders, list_items, locate_catalog_item, locate_catalog_item_request,
        prepare_fresh_pick, read_preview, rebuild_catalog, require_token, search_items,
        search_items_request, token_is_current, try_instance_lock, worker_error, HostState,
        ReplacementCache,
    };
    use crate::bridge::PreviewLimiter;
    use pixierge_core::catalog::CatalogService;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    fn invoke_command(
        state: HostState,
        command: &'static str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value> {
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                catalog_status,
                list_folders,
                list_items,
                search_items,
                locate_catalog_item,
                cancel_scan,
                rebuild_catalog,
                read_preview
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        match tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: command.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        ) {
            Ok(response) => Ok(response.deserialize::<serde_json::Value>().unwrap()),
            Err(error) => Err(error),
        }
    }

    fn invoke_search(
        state: HostState,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value> {
        invoke_command(state, "search_items", body)
    }

    fn block_on<F: std::future::Future>(mut future: F) -> F::Output {
        use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
        fn clone(_: *const ()) -> RawWaker {
            RawWaker::new(std::ptr::null(), &VTABLE)
        }
        fn noop(_: *const ()) {}
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut context = Context::from_waker(&waker);
        // The fake picker resolves immediately; a pending future is a bug.
        let mut future = unsafe { std::pin::Pin::new_unchecked(&mut future) };
        match future.as_mut().poll(&mut context) {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("test future must not park"),
        }
    }

    fn no_choice() -> std::future::Ready<Result<Option<std::path::PathBuf>, super::ErrorEnvelope>> {
        std::future::ready(Ok(None))
    }

    fn test_state(document_token: &str) -> HostState {
        HostState {
            service: Arc::new(CatalogService::unavailable("test", document_token)),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        }
    }

    #[test]
    fn search_items_request_builds_approved_camel_case_wire_shape() {
        let request = search_items_request(
            "d-7f3a9c".to_owned(),
            "0193b1a2-3b22-7d42-9f33-4d5e6f708192".to_owned(),
            Some("mountain".to_owned()),
            Some("Alp*".to_owned()),
            Some(serde_json::json!(1)),
            None,
        );
        assert_eq!(
            request,
            serde_json::json!({
                "documentToken": "d-7f3a9c",
                "folderId": "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
                "filenameText": "mountain",
                "folderPattern": "Alp*",
                "limit": 1,
                "cursor": null,
            })
        );
        let folder_only = search_items_request(
            "d-7f3a9c".to_owned(),
            "0193b1a2-3b22-7d42-9f33-4d5e6f708192".to_owned(),
            None,
            Some("Alp*".to_owned()),
            None,
            Some("cursor".to_owned()),
        );
        assert_eq!(folder_only["filenameText"], serde_json::Value::Null);
        assert_eq!(folder_only["folderPattern"], "Alp*");
        assert_eq!(folder_only["limit"], serde_json::Value::Null);
        assert_eq!(folder_only["cursor"], "cursor");
    }

    #[test]
    fn search_items_success_payload_serializes_to_approved_shape() {
        use pixierge_core::catalog::payload::{FolderTrailSegment, SearchItems};
        let payload = SearchItems {
            items: Vec::new(),
            next_cursor: None,
            total_matches: Some(0),
            folder_trails: std::collections::BTreeMap::<String, Vec<FolderTrailSegment>>::new(),
            revision: 7,
        };
        let value = serde_json::to_value(payload).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "items": [],
                "nextCursor": null,
                "totalMatches": 0,
                "folderTrails": {},
                "revision": 7,
            })
        );
    }

    #[test]
    fn search_items_invoke_with_invalid_limits_returns_invalid_request_envelope() {
        let valid = "0193b1a2-3b22-7d42-9f33-4d5e6f708192";
        for limit in [
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!(501),
        ] {
            let error = invoke_search(
                test_state("d-doc"),
                serde_json::json!({
                    "documentToken": "d-doc",
                    "folderId": valid,
                    "filenameText": "mountain",
                    "folderPattern": null,
                    "limit": limit,
                    "cursor": null,
                }),
            )
            .expect_err("invalid limit must be an error envelope");
            assert_eq!(error["code"], "INVALID_REQUEST", "limit={limit}");
            assert_eq!(error["retryable"], false, "limit={limit}");
            assert!(error["message"].is_string(), "limit={limit}");
        }
    }

    #[test]
    fn search_items_invoke_with_missing_or_stale_token_refuses_before_store() {
        let valid = "0193b1a2-3b22-7d42-9f33-4d5e6f708192";
        for token in [serde_json::json!(""), serde_json::json!("d-wrong")] {
            let error = invoke_search(
                test_state("d-doc"),
                serde_json::json!({
                    "documentToken": token,
                    "folderId": valid,
                    "filenameText": "mountain",
                    "folderPattern": null,
                    "limit": 10,
                    "cursor": null,
                }),
            )
            .expect_err("stale token must be refused");
            assert_eq!(error["code"], "SOURCE_EXPIRED");
            assert_eq!(error["retryable"], true);
        }
        let missing = invoke_search(
            test_state("d-doc"),
            serde_json::json!({
                "folderId": valid,
                "filenameText": "mountain",
            }),
        )
        .expect_err("missing token must be refused");
        assert_eq!(missing["code"], "SOURCE_EXPIRED");
    }

    #[test]
    fn search_items_invoke_with_malformed_filters_returns_invalid_request() {
        let valid = "0193b1a2-3b22-7d42-9f33-4d5e6f708192";
        let error = invoke_search(
            test_state("d-doc"),
            serde_json::json!({
                "documentToken": "d-doc",
                "folderId": valid,
                "filenameText": null,
                "folderPattern": "/bad",
                "limit": 10,
                "cursor": null,
            }),
        )
        .expect_err("malformed folder pattern must be an error envelope");
        assert_eq!(error["code"], "INVALID_REQUEST");
    }

    #[test]
    fn search_items_invoke_with_old_page_cursor_returns_stale_cursor_envelope() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("pixierge-ipc-search-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("Pictures");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("alpha.jpg"), b"one").unwrap();
        std::fs::write(root.join("beta.jpg"), b"two").unwrap();
        let service = Arc::new(CatalogService::open_with_token(
            base.join("catalog.sqlite3"),
            "d-doc",
        ));
        let registered = service
            .ensure_source(&serde_json::json!({
                "documentToken": "d-doc",
                "rootPath": root.to_str().unwrap(),
                "displayName": "Pictures",
            }))
            .unwrap();
        let source_id = registered.source.id.clone();
        let root_id = registered.source.root_folder_id.clone();
        service
            .scan_source(
                &serde_json::json!({
                    "documentToken": "d-doc",
                    "sourceId": source_id,
                }),
                &mut |_| {},
            )
            .unwrap();
        let state = || HostState {
            service: Arc::clone(&service),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        };
        let first = invoke_search(
            state(),
            serde_json::json!({
                "documentToken": "d-doc",
                "folderId": root_id,
                "filenameText": ".jpg",
                "folderPattern": null,
                "limit": 1,
                "cursor": null,
            }),
        )
        .expect("first search page");
        let cursor = first["nextCursor"]
            .as_str()
            .expect("two matches produce a cursor")
            .to_owned();
        assert_eq!(first["totalMatches"], 2);

        std::fs::write(root.join("gamma.jpg"), b"three").unwrap();
        service
            .scan_source(
                &serde_json::json!({
                    "documentToken": "d-doc",
                    "sourceId": source_id,
                }),
                &mut |_| {},
            )
            .unwrap();
        let error = invoke_search(
            state(),
            serde_json::json!({
                "documentToken": "d-doc",
                "folderId": root_id,
                "filenameText": ".jpg",
                "folderPattern": null,
                "limit": 1,
                "cursor": cursor,
            }),
        )
        .expect_err("old revision cursor must be stale");
        assert_eq!(error["code"], "STALE_CURSOR");
        assert_eq!(error["retryable"], true);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn locate_catalog_item_request_builds_approved_contract_shapes() {
        let request = locate_catalog_item_request(
            "d-7f3a9c".to_owned(),
            Some(serde_json::json!("0193b1a2-3b22-7d42-9f33-4d5e6f708192")),
            Some(serde_json::json!("search")),
            Some(serde_json::json!("mountain")),
            Some(serde_json::json!("Alp*")),
            Some(serde_json::json!("0193b1a2-3b22-7d42-9f33-4d5e6f708193")),
            Some(serde_json::json!(100)),
            None,
        );
        assert_eq!(
            request,
            serde_json::json!({
                "documentToken": "d-7f3a9c",
                "folderId": "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
                "mode": "search",
                "filenameText": "mountain",
                "folderPattern": "Alp*",
                "itemId": "0193b1a2-3b22-7d42-9f33-4d5e6f708193",
                "limit": 100,
                "cursor": null,
            })
        );
        let payload = pixierge_core::catalog::payload::LocateCatalogItem {
            found: true,
            items: Vec::new(),
            total_items: 12_004,
            start_index: 11_000,
            revision: 8,
            previous_cursor: Some("prev".to_owned()),
            next_cursor: Some("next".to_owned()),
            folder_trails: std::collections::BTreeMap::new(),
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            serde_json::json!({
                "found": true,
                "items": [],
                "totalItems": 12004,
                "startIndex": 11000,
                "revision": 8,
                "previousCursor": "prev",
                "nextCursor": "next",
                "folderTrails": {},
            })
        );
    }

    #[test]
    fn locate_catalog_item_invoke_with_malformed_requests_or_stale_token_returns_error_envelope() {
        let valid = "0193b1a2-3b22-7d42-9f33-4d5e6f708192";
        let item = "0193b1a2-3b22-7d42-9f33-4d5e6f708193";
        for (body, expected) in [
            (
                serde_json::json!({"folderId": valid, "mode": "browse", "itemId": item, "limit": 0}),
                "INVALID_REQUEST",
            ),
            (
                serde_json::json!({"folderId": valid, "mode": "browse", "itemId": item, "cursor": "x"}),
                "INVALID_REQUEST",
            ),
            (
                serde_json::json!({"folderId": valid, "mode": "browse"}),
                "INVALID_REQUEST",
            ),
            (
                serde_json::json!({"folderId": valid, "mode": "browse", "itemId": item, "filenameText": "x"}),
                "INVALID_REQUEST",
            ),
            (
                serde_json::json!({"folderId": valid, "mode": "lookup", "itemId": item}),
                "INVALID_REQUEST",
            ),
        ] {
            let mut request = body.clone();
            request["documentToken"] = serde_json::json!("d-doc");
            let error = invoke_command(test_state("d-doc"), "locate_catalog_item", request)
                .expect_err("malformed locate must be an error envelope");
            assert_eq!(error["code"], expected, "{body}");
            assert!(error["message"].is_string());
        }
        let stale = invoke_command(
            test_state("d-doc"),
            "locate_catalog_item",
            serde_json::json!({
                "documentToken": "d-wrong",
                "folderId": valid,
                "mode": "browse",
                "itemId": item,
                "limit": 100,
                "cursor": null,
            }),
        )
        .expect_err("wrong token must be refused");
        assert_eq!(stale["code"], "SOURCE_EXPIRED");
    }

    #[test]
    fn locate_catalog_item_invoke_with_old_window_cursor_returns_stale_cursor_envelope() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("pixierge-ipc-locate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("Pictures");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("alpha.jpg"), b"one").unwrap();
        std::fs::write(root.join("beta.jpg"), b"two").unwrap();
        let service = Arc::new(CatalogService::open_with_token(
            base.join("catalog.sqlite3"),
            "d-doc",
        ));
        let registered = service
            .ensure_source(&serde_json::json!({
                "documentToken": "d-doc",
                "rootPath": root.to_str().unwrap(),
                "displayName": "Pictures",
            }))
            .unwrap();
        let source_id = registered.source.id.clone();
        let root_id = registered.source.root_folder_id.clone();
        service
            .scan_source(
                &serde_json::json!({
                    "documentToken": "d-doc",
                    "sourceId": source_id,
                }),
                &mut |_| {},
            )
            .unwrap();
        let state = || HostState {
            service: Arc::clone(&service),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        };
        let first = invoke_command(
            state(),
            "locate_catalog_item",
            serde_json::json!({
                "documentToken": "d-doc",
                "folderId": root_id,
                "mode": "browse",
                "filenameText": null,
                "folderPattern": null,
                "itemId": null,
                "limit": 1,
                "cursor": null,
            }),
        );
        assert_eq!(
            first.expect_err("neither item nor cursor")["code"],
            "INVALID_REQUEST"
        );
        let list = service
            .list_items(&serde_json::json!({
                "documentToken": "d-doc",
                "folderId": root_id,
                "limit": 10,
                "cursor": null,
            }))
            .unwrap();
        let first_item = list.items[1].id.clone();
        let located = invoke_command(
            state(),
            "locate_catalog_item",
            serde_json::json!({
                "documentToken": "d-doc",
                "folderId": root_id,
                "mode": "browse",
                "itemId": first_item,
                "limit": 1,
            }),
        )
        .expect("locate succeeds");
        assert_eq!(located["found"], true);
        assert_eq!(located["startIndex"], 1);
        let previous = located["previousCursor"]
            .as_str()
            .or_else(|| located["nextCursor"].as_str())
            .expect("a window boundary cursor")
            .to_owned();
        let direction_previous = located["previousCursor"].is_string();
        std::fs::write(root.join("gamma.jpg"), b"three").unwrap();
        service
            .scan_source(
                &serde_json::json!({
                    "documentToken": "d-doc",
                    "sourceId": source_id,
                }),
                &mut |_| {},
            )
            .unwrap();
        let mut body = serde_json::json!({
            "documentToken": "d-doc",
            "folderId": root_id,
            "mode": "browse",
            "itemId": null,
            "cursor": previous,
            "limit": 1,
        });
        if !direction_previous {
            body["itemId"] = serde_json::json!(first_item);
            body["cursor"] = serde_json::Value::Null;
        }
        // A next cursor from the old item window is stale as well; build it
        // explicitly from the pre-change response if needed.
        let stale = if direction_previous {
            invoke_command(state(), "locate_catalog_item", body)
                .expect_err("old revision cursor must be stale")
        } else {
            let error = invoke_command(
                state(),
                "locate_catalog_item",
                serde_json::json!({
                    "documentToken": "d-doc",
                    "folderId": root_id,
                    "mode": "browse",
                    "itemId": first_item,
                    "limit": 1,
                }),
            )
            .expect("locate after rescan");
            assert_eq!(error["found"], true);
            let cursor = error["nextCursor"].as_str().expect("next window");
            invoke_command(
                state(),
                "locate_catalog_item",
                serde_json::json!({
                    "documentToken": "d-doc",
                    "folderId": root_id,
                    "mode": "browse",
                    "cursor": cursor,
                    "limit": 1,
                }),
            )
            .expect_err("old revision cursor must be stale")
        };
        let _ = stale;
        // The target still exists after a rescan: locate at the current
        // revision succeeds and reports found:true.
        let refreshed = invoke_command(
            state(),
            "locate_catalog_item",
            serde_json::json!({
                "documentToken": "d-doc",
                "folderId": root_id,
                "mode": "browse",
                "itemId": first_item,
                "limit": 1,
            }),
        )
        .expect("locate refreshed item");
        assert_eq!(refreshed["found"], true);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn try_instance_lock_excludes_second_owner_and_recovers_after_exit() {
        let path = std::env::temp_dir().join(format!("pixierge-lock-test-{}", std::process::id()));
        let open = || {
            std::fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(&path)
                .unwrap()
        };
        let first = open();
        let second = open();
        assert!(try_instance_lock(&first).unwrap());
        assert!(!try_instance_lock(&second).unwrap());
        drop(first);
        assert!(try_instance_lock(&second).unwrap());
        drop(second);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn is_allowed_navigation_permits_bundled_and_development_origins_only() {
        let allowed = |url: &str, dev| is_allowed_navigation(&url.parse().unwrap(), dev);
        assert!(allowed("tauri://localhost/", false));
        assert!(allowed("http://127.0.0.1:5173/", true));
        assert!(!allowed("http://127.0.0.1:5173/", false));
        assert!(!allowed("http://127.0.0.1:5174/", true));
        assert!(!allowed("https://example.com/", true));
        assert!(!allowed("tauri://example.com/", false));
    }

    #[test]
    fn require_token_rejects_invalid_tokens_before_side_effects() {
        assert_eq!(
            require_token(Some("d-7f3a9c".to_owned())).unwrap(),
            "d-7f3a9c"
        );
        for token in [None, Some(String::new()), Some("   ".to_owned())] {
            assert_eq!(require_token(token).unwrap_err().code, "SOURCE_EXPIRED");
        }
        // A well-formed but stale token fails the same check before the panel.
        assert!(!token_is_current("d-old", "d-new"));
        assert!(token_is_current("d-new", "d-new"));
    }

    #[test]
    fn replacement_cache_new_pick_invalidates_old_confirmation() {
        let cache = ReplacementCache::new();
        cache.store(
            "candidate".to_owned(),
            "d-doc",
            std::path::PathBuf::from("/tmp/pixierge-candidate"),
        );
        cache.clear();
        assert!(cache.take("candidate", "d-doc").is_none());
    }

    #[test]
    fn prepare_fresh_pick_with_stale_token_refuses_picker_and_keeps_candidates() {
        let cache = ReplacementCache::new();
        cache.store(
            "candidate".to_owned(),
            "d-doc",
            std::path::PathBuf::from("/tmp/pixierge-candidate"),
        );
        let mut picker_calls = 0;
        let result =
            prepare_fresh_pick("d-old".to_owned(), "d-new", &cache).map(|_| picker_calls += 1);
        assert_eq!(result.unwrap_err().code, "SOURCE_EXPIRED");
        assert_eq!(picker_calls, 0, "the panel must not open for a stale token");
        assert!(
            cache.take("candidate", "d-doc").is_some(),
            "a stale token must not clear a valid candidate"
        );
    }

    #[test]
    fn add_library_with_stale_token_rejects_pick_without_opening_panel() {
        let state = test_state("d-new");
        state.replacements.store(
            "candidate".to_owned(),
            "d-doc",
            std::path::PathBuf::from("/tmp/pixierge-candidate"),
        );
        let picker_calls = std::cell::Cell::new(0);
        let result = block_on(add_library_with(
            &state,
            Some("d-old".to_owned()),
            None,
            |_| {
                picker_calls.set(picker_calls.get() + 1);
                no_choice()
            },
        ));
        assert_eq!(result.unwrap_err().code, "SOURCE_EXPIRED");
        assert_eq!(
            picker_calls.get(),
            0,
            "the panel must not open for a stale token"
        );
        assert!(
            state.replacements.take("candidate", "d-doc").is_some(),
            "the stale token must leave the candidate cache untouched"
        );
    }

    #[test]
    fn add_library_with_cancelled_fresh_pick_invalidates_old_confirmation() {
        let state = test_state("d-doc");
        state.replacements.store(
            "candidate".to_owned(),
            "d-doc",
            std::path::PathBuf::from("/tmp/pixierge-candidate"),
        );
        let picker_calls = std::cell::Cell::new(0);
        let fresh = block_on(add_library_with(
            &state,
            Some("d-doc".to_owned()),
            None,
            |_| {
                picker_calls.set(picker_calls.get() + 1);
                no_choice()
            },
        ));
        assert_eq!(fresh.unwrap(), serde_json::json!({ "status": "cancelled" }));
        assert_eq!(picker_calls.get(), 1);
        let confirmation = block_on(add_library_with(
            &state,
            Some("d-doc".to_owned()),
            Some("candidate".to_owned()),
            |_| {
                picker_calls.set(picker_calls.get() + 1);
                no_choice()
            },
        ));
        assert_eq!(confirmation.unwrap_err().code, "SOURCE_EXPIRED");
        assert_eq!(
            picker_calls.get(),
            1,
            "a confirmation never opens the panel"
        );
    }

    #[test]
    fn catalog_status_invoke_with_missing_or_blank_token_rejects_before_store() {
        for token in [
            serde_json::json!(null),
            serde_json::json!(""),
            serde_json::json!("  "),
        ] {
            let error = invoke_command(
                test_state("d-doc"),
                "catalog_status",
                serde_json::json!({ "documentToken": token }),
            )
            .expect_err("missing/blank token must be rejected");
            assert_eq!(error["code"], "SOURCE_EXPIRED");
            assert_eq!(error["retryable"], true);
        }
    }

    #[test]
    fn list_folders_invoke_with_missing_or_stale_token_rejects_before_store() {
        for token in [serde_json::json!(""), serde_json::json!("d-wrong")] {
            let error = invoke_command(
                test_state("d-doc"),
                "list_folders",
                serde_json::json!({
                    "documentToken": token,
                    "sourceId": "src-1",
                    "parentId": null,
                    "limit": 10,
                    "cursor": null
                }),
            )
            .expect_err("blank/stale token must be rejected");
            assert_eq!(error["code"], "SOURCE_EXPIRED");
        }
        let missing = invoke_command(
            test_state("d-doc"),
            "list_folders",
            serde_json::json!({
                "sourceId": "src-1",
                "parentId": null,
                "limit": 10
            }),
        )
        .expect_err("missing token must be rejected");
        assert_eq!(missing["code"], "SOURCE_EXPIRED");
    }

    #[test]
    fn list_items_invoke_with_missing_or_stale_token_rejects_before_store() {
        for token in [serde_json::json!(""), serde_json::json!("d-wrong")] {
            let error = invoke_command(
                test_state("d-doc"),
                "list_items",
                serde_json::json!({
                    "documentToken": token,
                    "folderId": "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
                    "limit": 10,
                    "cursor": null
                }),
            )
            .expect_err("blank/stale token must be rejected");
            assert_eq!(error["code"], "SOURCE_EXPIRED");
        }
    }

    #[test]
    fn cancel_scan_invoke_with_missing_or_stale_token_rejects_before_store() {
        for token in [serde_json::json!(""), serde_json::json!("d-wrong")] {
            let error = invoke_command(
                test_state("d-doc"),
                "cancel_scan",
                serde_json::json!({
                    "documentToken": token,
                    "jobId": "job-123"
                }),
            )
            .expect_err("blank/stale token must be rejected");
            assert_eq!(error["code"], "SOURCE_EXPIRED");
        }
    }

    #[test]
    fn rebuild_catalog_invoke_with_missing_or_stale_token_rejects_before_store() {
        for token in [serde_json::json!(""), serde_json::json!("d-wrong")] {
            let error = invoke_command(
                test_state("d-doc"),
                "rebuild_catalog",
                serde_json::json!({
                    "documentToken": token,
                    "confirm": "REBUILD"
                }),
            )
            .expect_err("blank/stale token must be rejected");
            assert_eq!(error["code"], "SOURCE_EXPIRED");
        }
    }

    #[test]
    fn read_preview_invoke_with_missing_or_stale_token_rejects_before_store() {
        for token in [serde_json::json!(""), serde_json::json!("d-wrong")] {
            let error = invoke_command(
                test_state("d-doc"),
                "read_preview",
                serde_json::json!({
                    "documentToken": token,
                    "itemId": "item-1"
                }),
            )
            .expect_err("blank/stale token must be rejected");
            assert_eq!(error["code"], "SOURCE_EXPIRED");
        }
    }

    #[test]
    fn catalog_status_invoke_with_unavailable_service_returns_store_shape() {
        let value = invoke_command(
            test_state("d-doc"),
            "catalog_status",
            serde_json::json!({ "documentToken": "d-doc" }),
        )
        .expect("catalog_status with unavailable service");
        // Exact shape for CatalogService::unavailable("test", "d-doc")
        assert!(value.is_object());
        assert_eq!(value["status"], "unavailable");
        assert!(value["store"].is_object());
        assert_eq!(value["store"]["state"], "unavailable");
        assert_eq!(value["store"]["detail"], "test");
        assert!(value["roots"].is_array());
        assert_eq!(value["roots"].as_array().unwrap().len(), 0);
        assert!(value["capabilities"].is_object());
        assert!(value.get("code").is_none(), "no error envelope");
    }

    #[test]
    fn list_folders_invoke_with_valid_source_returns_approved_payload_shape() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("pixierge-ipc-listfolders-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("Documents");
        std::fs::create_dir_all(root.join("subfolder")).unwrap();
        let service = Arc::new(CatalogService::open_with_token(
            base.join("catalog.sqlite3"),
            "d-doc",
        ));
        let registered = service
            .ensure_source(&serde_json::json!({
                "documentToken": "d-doc",
                "rootPath": root.to_str().unwrap(),
                "displayName": "Documents",
            }))
            .unwrap();
        service
            .scan_source(
                &serde_json::json!({
                    "documentToken": "d-doc",
                    "sourceId": registered.source.id,
                }),
                &mut |_| {},
            )
            .unwrap();
        let state = HostState {
            service: Arc::clone(&service),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        };
        let value = invoke_command(
            state,
            "list_folders",
            serde_json::json!({
                "documentToken": "d-doc",
                "sourceId": registered.source.id,
                "parentId": null,
                "limit": 10,
                "cursor": null
            }),
        )
        .expect("list_folders succeeds");
        // Exact approved shape: folders carry name/relativePath/parentId, the
        // page reports a numeric revision and no next cursor for one short page.
        assert!(value["folders"].is_array());
        assert!(value["nextCursor"].is_null());
        assert!(value["revision"].is_number(), "revision is numeric");
        let folders = value["folders"].as_array().unwrap();
        let subfolder = folders
            .iter()
            .find(|folder| folder["name"] == "subfolder")
            .expect("the created subfolder is listed");
        assert_eq!(subfolder["name"], "subfolder");
        assert!(subfolder["relativePath"].is_string());
        assert!(
            subfolder["parentId"].is_null() || subfolder["parentId"].is_string(),
            "parentId is null or an id string"
        );
        assert!(subfolder["id"].is_string());
        assert!(subfolder["depth"].is_number());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn list_items_invoke_with_valid_folder_returns_approved_payload_shape() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("pixierge-ipc-listitems-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("Pictures");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("alpha.jpg"), b"one").unwrap();
        std::fs::write(root.join("beta.jpg"), b"two").unwrap();
        let service = Arc::new(CatalogService::open_with_token(
            base.join("catalog.sqlite3"),
            "d-doc",
        ));
        let registered = service
            .ensure_source(&serde_json::json!({
                "documentToken": "d-doc",
                "rootPath": root.to_str().unwrap(),
                "displayName": "Pictures",
            }))
            .unwrap();
        service
            .scan_source(
                &serde_json::json!({
                    "documentToken": "d-doc",
                    "sourceId": registered.source.id,
                }),
                &mut |_| {},
            )
            .unwrap();
        let state = HostState {
            service: Arc::clone(&service),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        };
        let value = invoke_command(
            state,
            "list_items",
            serde_json::json!({
                "documentToken": "d-doc",
                "folderId": registered.source.root_folder_id,
                "limit": 10,
                "cursor": null
            }),
        )
        .expect("list_items succeeds");
        // Exact approved shape: two indexed items, exact names, no cursor,
        // numeric revision and total count.
        assert!(value["items"].is_array());
        assert!(value["nextCursor"].is_null());
        assert!(value["revision"].is_number(), "revision is numeric");
        assert_eq!(value["totalItems"], 2);
        let mut names: Vec<&str> = value["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["name"].as_str().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, vec!["alpha.jpg", "beta.jpg"]);
        for item in value["items"].as_array().unwrap() {
            assert!(item["id"].is_string());
            assert!(item["extension"].is_string());
            assert!(item["byteSize"].is_number());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn cancel_scan_invoke_with_unknown_job_returns_not_running_shape() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("pixierge-ipc-cancelscan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("Test");
        std::fs::create_dir_all(&root).unwrap();
        let service = Arc::new(CatalogService::open_with_token(
            base.join("catalog.sqlite3"),
            "d-doc",
        ));
        service
            .ensure_source(&serde_json::json!({
                "documentToken": "d-doc",
                "rootPath": root.to_str().unwrap(),
                "displayName": "Test",
            }))
            .unwrap();
        let state = HostState {
            service: Arc::clone(&service),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        };
        // The engine validates the job id format; use a valid UUID.
        let value = invoke_command(
            state,
            "cancel_scan",
            serde_json::json!({
                "documentToken": "d-doc",
                "jobId": "0193b1a2-3b22-7d42-9f33-4d5e6f708192"
            }),
        )
        .expect("cancel_scan on an unknown job is a normal answer, not an error");
        // Exact notRunning shape from service.cancel_scan.
        assert_eq!(value["status"], "notRunning");
        assert_eq!(value["jobId"], "0193b1a2-3b22-7d42-9f33-4d5e6f708192");
        let keys = value.as_object().unwrap().keys().collect::<Vec<_>>();
        assert_eq!(keys, vec!["jobId", "status"]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn rebuild_catalog_invoke_with_invalid_confirmation_returns_invalid_request() {
        let value = invoke_command(
            test_state("d-doc"),
            "rebuild_catalog",
            serde_json::json!({
                "documentToken": "d-doc",
                "confirm": "wrong-confirmation"
            }),
        )
        .expect_err("wrong confirmation must be INVALID_REQUEST");
        assert_eq!(value["code"], "INVALID_REQUEST");
        assert_eq!(value["retryable"], false);
    }

    #[test]
    fn read_preview_invoke_with_missing_item_returns_typed_envelope() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("pixierge-ipc-readpreview-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("Docs");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("note.txt"), b"content").unwrap();
        let service = Arc::new(CatalogService::open_with_token(
            base.join("catalog.sqlite3"),
            "d-doc",
        ));
        let registered = service
            .ensure_source(&serde_json::json!({
                "documentToken": "d-doc",
                "rootPath": root.to_str().unwrap(),
                "displayName": "Docs",
            }))
            .unwrap();
        service
            .scan_source(
                &serde_json::json!({
                    "documentToken": "d-doc",
                    "sourceId": registered.source.id,
                }),
                &mut |_| {},
            )
            .unwrap();
        let state = HostState {
            service: Arc::clone(&service),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        };
        let error = invoke_command(
            state,
            "read_preview",
            serde_json::json!({
                "documentToken": "d-doc",
                "itemId": "0193b1a2-3b22-7d42-9f33-4d5e6f708192"
            }),
        )
        .expect_err("nonexistent item must be an error");
        // Exact typed envelope for a missing item.
        assert_eq!(error["code"], "ITEM_NOT_FOUND");
        assert_eq!(error["retryable"], false);
        assert_eq!(error["message"], "This image is no longer in the library.");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn worker_error_with_detail_returns_store_unavailable_envelope() {
        let envelope = worker_error("test detail");
        assert_eq!(envelope.code, "STORE_UNAVAILABLE");
        assert_eq!(
            envelope.message,
            "The library store cannot be opened. Try again."
        );
        assert!(envelope.retryable);
        // detail is diagnostic, never in the envelope
        assert!(envelope.conflict.is_none());
        assert!(envelope.replacement_token.is_none());
    }

    #[test]
    fn blocking_dispatches_to_tokio_and_returns_value() {
        let result = tauri::async_runtime::block_on(blocking(|| 42));
        assert_eq!(result.unwrap(), 42);
    }

    #[test]
    fn add_library_with_fresh_pick_returns_registered_source() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("pixierge-addlib-fresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let service = Arc::new(CatalogService::open_with_token(
            base.join("catalog.sqlite3"),
            "d-doc",
        ));
        let state = HostState {
            service: Arc::clone(&service),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        };
        let picked = std::path::PathBuf::from(&base).join("Library");
        std::fs::create_dir_all(&picked).unwrap();
        let registered = tauri::async_runtime::block_on(add_library_with(
            &state,
            Some("d-doc".to_owned()),
            None,
            |_| {
                let path = picked.clone();
                std::future::ready(Ok(Some(path)))
            },
        ))
        .expect("registration succeeds");
        assert_eq!(registered["status"], "registered");
        assert_eq!(registered["created"], true);
        assert!(registered["source"]["id"].is_string());
        assert!(registered["source"]["displayName"].is_string());
        assert!(registered["source"]["rootFolderId"].is_string());
        // The registered source is visible in catalog_status and list_folders.
        let status = service
            .catalog_status(&serde_json::json!({ "documentToken": "d-doc" }))
            .unwrap();
        assert_eq!(status.roots.len(), 1);
        let folders = service
            .list_folders(&serde_json::json!({
                "documentToken": "d-doc",
                "sourceId": registered["source"]["id"].as_str().unwrap(),
                "parentId": null,
                "limit": 10,
                "cursor": null,
            }))
            .unwrap();
        assert_eq!(folders.folders.len(), 0); // root only, no subfolders
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn add_library_with_no_choice_returns_cancelled_status() {
        let state = test_state("d-doc");
        let result = tauri::async_runtime::block_on(add_library_with(
            &state,
            Some("d-doc".to_owned()),
            None,
            |_| std::future::ready(Ok(None)),
        ))
        .expect("cancelled is a success");
        assert_eq!(result, serde_json::json!({ "status": "cancelled" }));
    }

    #[test]
    fn add_library_with_replacement_token_adopts_cached_candidate() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("pixierge-addlib-replace-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let folder_a = base.join("A");
        let folder_b = base.join("B");
        std::fs::create_dir_all(&folder_a).unwrap();
        std::fs::create_dir_all(&folder_b).unwrap();
        let service = Arc::new(CatalogService::open_with_token(
            base.join("catalog.sqlite3"),
            "d-doc",
        ));
        // Register folder A at the same path folder B will occupy.
        let first = service
            .ensure_source(&serde_json::json!({
                "documentToken": "d-doc",
                "rootPath": folder_a.to_str().unwrap(),
                "displayName": "A",
            }))
            .unwrap();
        let source_a = first.source.id.clone();
        // Remove A and put B at the same path to trigger replacement.
        std::fs::remove_dir_all(&folder_a).unwrap();
        std::fs::rename(&folder_b, &folder_a).unwrap();
        let state = HostState {
            service: Arc::clone(&service),
            picker: AtomicBool::new(false),
            replacements: ReplacementCache::new(),
            previews: PreviewLimiter::new(),
        };
        // Attempt to register the new folder at the same path; it requires confirmation.
        let error = tauri::async_runtime::block_on(add_library_with(
            &state,
            Some("d-doc".to_owned()),
            None,
            |_| {
                let path = folder_a.clone();
                std::future::ready(Ok(Some(path)))
            },
        ))
        .expect_err("replacement requires confirmation");
        assert_eq!(error.code, "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION");
        let token = error.replacement_token.expect("a token is present");
        // Confirm the cached candidate with the token.
        let confirmed = tauri::async_runtime::block_on(add_library_with(
            &state,
            Some("d-doc".to_owned()),
            Some(token.clone()),
            |_| std::future::ready(Err(super::source_expired())),
        ))
        .expect("confirmation succeeds");
        assert_eq!(confirmed["status"], "registered");
        assert_eq!(confirmed["created"], false); // adoption, not a new creation
        assert!(confirmed["source"]["id"].is_string());
        // The source UUID is preserved through replacement adoption.
        let status = service
            .catalog_status(&serde_json::json!({ "documentToken": "d-doc" }))
            .unwrap();
        assert_eq!(status.roots.len(), 1);
        assert_eq!(status.roots[0].source_id, source_a); // UUID preserved
                                                         // Reusing the token fails.
        let reuse = tauri::async_runtime::block_on(add_library_with(
            &state,
            Some("d-doc".to_owned()),
            Some(token),
            |_| std::future::ready(Err(super::source_expired())),
        ))
        .expect_err("reused token is expired");
        assert_eq!(reuse.code, "SOURCE_EXPIRED");
        let _ = std::fs::remove_dir_all(&base);
    }
}

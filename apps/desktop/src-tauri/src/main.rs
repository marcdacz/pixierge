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
    CancelScan, CatalogStatus, ListFolders, ListItems, RebuildOutcome, ScanEvent,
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
        add_library_with, is_allowed_navigation, prepare_fresh_pick, require_token,
        token_is_current, try_instance_lock, HostState, ReplacementCache,
    };
    use crate::bridge::PreviewLimiter;
    use pixierge_core::catalog::CatalogService;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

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
        loop {
            match future.as_mut().poll(&mut context) {
                Poll::Ready(value) => return value,
                Poll::Pending => panic!("test future must not park"),
            }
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
    fn instance_guard_excludes_second_owner_and_recovers_after_exit() {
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
    fn navigation_stays_with_bundled_or_development_origin() {
        let allowed = |url: &str, dev| is_allowed_navigation(&url.parse().unwrap(), dev);
        assert!(allowed("tauri://localhost/", false));
        assert!(allowed("http://127.0.0.1:5173/", true));
        assert!(!allowed("http://127.0.0.1:5173/", false));
        assert!(!allowed("http://127.0.0.1:5174/", true));
        assert!(!allowed("https://example.com/", true));
        assert!(!allowed("tauri://example.com/", false));
    }

    #[test]
    fn document_tokens_are_validated_before_any_side_effect() {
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
    fn a_new_pick_invalidates_an_old_confirmation() {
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
    fn stale_token_never_reaches_the_picker_and_keeps_candidates() {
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
    fn command_path_rejects_a_stale_pick_without_opening_the_panel() {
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
    fn command_path_cancels_a_fresh_pick_and_invalidates_the_old_confirmation() {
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
}

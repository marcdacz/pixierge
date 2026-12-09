#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::Manager;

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

fn main() {
    // Serialize initialization until the main window is ready to receive a relaunch.
    // Retain the lock file across launches; the OS releases the lock on exit or crash.
    let lock_path = std::env::temp_dir().join("com.pixierge.desktop.startup.lock");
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
    let instance_path = std::env::temp_dir().join("com.pixierge.desktop.instance.lock");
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
    let application = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main(app);
        }))
        .setup(move |app| {
            if !owns_instance {
                eprintln!("Pixierge is already running but could not be reached. Return to the open window or restart Pixierge.");
                std::process::exit(1);
            }
            for (label, path) in [
                ("application data", app.path().app_data_dir()),
                ("cache", app.path().app_cache_dir()),
            ] {
                let path = path.unwrap_or_else(|_| {
                    eprintln!("Pixierge could not locate its {label} directory. Check your account settings and restart Pixierge.");
                    std::process::exit(1);
                });
                if std::fs::create_dir_all(&path).is_err() {
                    eprintln!("Pixierge could not create its {label} directory. Check its permissions and restart Pixierge.");
                    std::process::exit(1);
                }
            }
            let window = &app.config().app.windows[0];
            tauri::WebviewWindowBuilder::from_config(app, window)?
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
    use super::{is_allowed_navigation, try_instance_lock};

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
}

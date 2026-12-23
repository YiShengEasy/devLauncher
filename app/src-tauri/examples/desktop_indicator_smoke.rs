//! macOS UI lifecycle only. No desktop capture, input, windows or listeners.
#[cfg(target_os = "macos")]
mod indicator {
    include!("../src/builtins/remotedesk/server/indicator.rs");

    pub async fn exercise(app: tauri::AppHandle) {
        for cancel in [false, true, false, true] {
            let guard = DesktopIndicator::show(&app).await.unwrap();
            let id = guard.id.clone();
            if cancel {
                let task = tokio::spawn(async move {
                    let _guard = guard;
                    std::future::pending::<()>().await;
                });
                tokio::task::yield_now().await;
                task.abort();
                assert!(task.await.unwrap_err().is_cancelled());
            } else {
                drop(guard);
            }
            let handle = app.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            app.run_on_main_thread(move || {
                let _ = tx.send(handle.tray_by_id(&id).is_none());
            })
            .unwrap();
            assert!(rx.await.unwrap());
        }
    }
}

#[cfg(target_os = "macos")]
fn main() {
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let result = tauri::async_runtime::spawn(indicator::exercise(handle.clone())).await;
                if result.is_ok() {
                    println!("PASS desktop indicator teardown on disconnect and cancellation");
                    handle.exit(0);
                } else {
                    handle.exit(1);
                }
            });
            Ok(())
        })
        .run(context)
        .unwrap();
}

#[cfg(not(target_os = "macos"))]
fn main() {}

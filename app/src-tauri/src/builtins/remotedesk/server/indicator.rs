// Create and destroy the system tray indicator on the main thread. A socket
// task can finish or be aborted on any Tokio worker, so keep only the ID here.
pub(super) struct DesktopIndicator {
    app: tauri::AppHandle,
    id: tauri::tray::TrayIconId,
}

impl DesktopIndicator {
    pub(super) async fn show(app: &tauri::AppHandle) -> Option<Self> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            if tx.is_closed() {
                return;
            }
            let tray =
                tauri::tray::TrayIconBuilder::new().tooltip("远程控制中 · Remote control active");
            #[cfg(target_os = "macos")]
            let tray = tray.title("🔴 远控 / Remote");
            #[cfg(windows)]
            let tray = {
                // The Windows notification area only renders image icons.
                let dot = image::RgbaImage::from_fn(32, 32, |x, y| {
                    let radius = (x as i32 - 16).pow(2) + (y as i32 - 16).pow(2);
                    image::Rgba(match radius {
                        ..=144 => [230, 42, 52, 255],
                        ..=196 => [255, 255, 255, 255],
                        _ => [0; 4],
                    })
                });
                tray.icon(tauri::image::Image::new_owned(dot.into_raw(), 32, 32))
            };
            let Ok(icon) = tray.build(&handle) else {
                return;
            };
            // Tauri retains the registered icon. Release our reference here
            // before the guard can be dropped by a disconnected client.
            let id = icon.id().clone();
            drop(icon);
            let _ = tx.send(Self { app: handle, id });
        })
        .ok()?;
        rx.await.ok()
    }
}

impl Drop for DesktopIndicator {
    fn drop(&mut self) {
        let app = self.app.clone();
        let id = self.id.clone();
        let _ = self.app.run_on_main_thread(move || {
            drop(app.remove_tray_by_id(&id));
        });
    }
}

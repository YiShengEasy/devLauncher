use super::{windows_layout::Frame, AppHandle, HoverZone, WebviewWindow, COMPACT, LABEL};
use std::{
    sync::atomic::{AtomicU16, AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use windows_sys::Win32::{
    Foundation::{POINT, RECT},
    UI::WindowsAndMessaging::{
        GetCursorPos, GetWindowRect, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE,
    },
};

// There is one island per app. Reloading its webview replaces the hover channel.
static WATCH: AtomicU64 = AtomicU64::new(0);
static HEIGHT: AtomicU16 = AtomicU16::new(0);

fn desktop(window: &WebviewWindow) -> Result<(Frame, f64), String> {
    let monitor = window
        .primary_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("No primary display")?;
    let work = monitor.work_area();
    Ok((
        Frame {
            x: work.position.x,
            y: work.position.y,
            width: work.size.width as i32,
            height: work.size.height as i32,
        },
        monitor.scale_factor(),
    ))
}

pub(super) fn resize(window: &WebviewWindow, size: (f64, f64)) -> Result<(), String> {
    let (work, scale) = desktop(window)?;
    let rect = work.centered(size, scale);
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0;
    // Move and resize together, without taking focus from the foreground app.
    let ok = unsafe {
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            rect.x,
            rect.y,
            rect.width,
            rect.height,
            SWP_NOACTIVATE,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    HEIGHT.store(
        if size == COMPACT { 0 } else { size.1 as u16 },
        Ordering::Release,
    );
    Ok(())
}

pub(crate) fn set_visible(app: &AppHandle, visible: bool) -> Result<(), String> {
    let existing = app.get_webview_window(LABEL);
    if !visible {
        if let Some(window) = existing {
            window.destroy().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    if let Some(window) = existing {
        return window.show().map_err(|e| e.to_string());
    }
    let window = WebviewWindowBuilder::new(
        app,
        LABEL,
        WebviewUrl::App("index.html?entry=island".into()),
    )
    .title("DevLauncher")
    .inner_size(COMPACT.0, COMPACT.1)
    .visible(false)
    .focused(false)
    .focusable(false)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .build()
    .map_err(|e| e.to_string())?;
    window.on_window_event(|event| {
        if matches!(event, WindowEvent::Destroyed) {
            WATCH.fetch_add(1, Ordering::Release);
        }
    });
    resize(&window, COMPACT)
        .and_then(|()| window.show().map_err(|e| e.to_string()))
        .inspect_err(|_| {
            let _ = window.destroy();
        })
}

pub(super) fn watch_hover(
    window: WebviewWindow,
    on_hover: Channel<HoverZone>,
    on_proximity: Option<Channel<[f64; 3]>>,
) -> Result<(), String> {
    resize(&window, COMPACT)?;
    let mut display = desktop(&window)?;
    let handle = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    let generation = WATCH.fetch_add(1, Ordering::AcqRel) + 1;
    std::thread::Builder::new()
        .name("island-hover".into())
        .spawn(move || {
            let mut last = None;
            let mut beat = None;
            let mut checked = Instant::now();
            while WATCH.load(Ordering::Acquire) == generation {
                // Work area changes (taskbar, primary display, DPI) need not resize the window.
                if checked.elapsed() >= Duration::from_secs(1) {
                    checked = Instant::now();
                    if let Ok(next) = desktop(&window) {
                        if next != display {
                            display = next;
                            let owner = window.clone();
                            let _ = window.run_on_main_thread(move || {
                                if WATCH.load(Ordering::Acquire) == generation {
                                    let height = HEIGHT.load(Ordering::Acquire);
                                    let _ = resize(
                                        &owner,
                                        super::panel_size(height != 0, Some(height)),
                                    );
                                }
                            });
                        }
                    }
                }
                let mut rect = RECT::default();
                let mut cursor = POINT::default();
                // Read the actual physical bounds, including during a DPI change.
                if unsafe { GetWindowRect(handle as _, &mut rect) } == 0 {
                    break;
                }
                let frame = Frame {
                    x: rect.left,
                    y: rect.top,
                    width: rect.right - rect.left,
                    height: rect.bottom - rect.top,
                };
                let zone = if unsafe { GetCursorPos(&mut cursor) } == 0 {
                    HoverZone::Outside
                } else {
                    frame.hover(cursor.x, cursor.y, display.1)
                };
                if last.replace(zone) != Some(zone) && on_hover.send(zone).is_err() {
                    break;
                }
                if HEIGHT.load(Ordering::Acquire) != 0 {
                    beat = None;
                } else if let Some(channel) = &on_proximity {
                    if beat.is_none_or(|time: Instant| time.elapsed() >= Duration::from_secs(4)) {
                        if channel.send([0., 0.5, 0.]).is_err() {
                            break;
                        }
                        beat = Some(Instant::now());
                    }
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

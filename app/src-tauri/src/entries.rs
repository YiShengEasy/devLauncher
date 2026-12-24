#[cfg(target_os = "macos")]
use crate::main_window_control::{ns_window, run_on_main_thread_sync};
use crate::{types::KeyboardSkin, window_pinning};
use std::fs;
use std::sync::Mutex;
use tauri::Manager;

#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct EntryWindowPosition {
    pub x: i32,
    pub y: i32,
}

// Watch the directory so atomic config replacements also trigger a reload.
pub(crate) fn watch_app_data(
    config_path: &std::path::Path,
    changed: std::sync::Arc<tokio::sync::Notify>,
) -> Option<notify::RecommendedWatcher> {
    use notify::{EventKind, RecursiveMode, Watcher};
    let parent = config_path.parent()?;
    fs::create_dir_all(parent).ok()?;
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else {
            changed.notify_one();
            return;
        };
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        let touches = |name: &str| {
            event
                .paths
                .iter()
                .any(|path| path.file_name().is_some_and(|file| file == name))
        };
        if event.need_rescan() || touches("keyboard.yaml") || touches("keyboard.yaml.restore") {
            changed.notify_one();
        }
    })
    .ok()?;
    watcher.watch(parent, RecursiveMode::NonRecursive).ok()?;
    Some(watcher)
}

#[cfg(target_os = "macos")]
fn show_entry_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    run_on_main_thread_sync(win, |win| {
        ns_window(win)?.orderFrontRegardless();
        Ok(())
    })
}

#[cfg(not(target_os = "macos"))]
fn show_entry_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    win.show().map_err(|e| e.to_string())
}

fn show_window(app: &tauri::AppHandle, label: &str) -> Result<(), String> {
    let win = crate::builtins::configured_window(app, label)?;
    let _ = window_pinning::apply_window_pin_state(app, label);
    window_pinning::prepare_window_for_current_space(&win)?;
    show_entry_window(&win)?;
    win.unminimize().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())
}

// Use points on macOS and monitor-scaled physical pixels elsewhere. Keep the
// user's chosen center where possible, even after switching to a smaller screen.
fn keyboard_axis(
    origin: f64,
    span: f64,
    current_origin: f64,
    current_span: f64,
    preferred: f64,
    scale: f64,
) -> (f64, f64) {
    let margin = (12.0 * scale).round().min((span / 4.0).floor());
    let size = (preferred * scale).round().min(span - 2.0 * margin);
    let center = current_origin + current_span / 2.0;
    let offset = if center < origin || center > origin + span {
        (span - size) / 2.0
    } else {
        center - origin - size / 2.0
    };
    (
        origin + offset.round().clamp(margin, span - margin - size),
        size,
    )
}

// The preferred scale is independent of the current display's available size.
// Keep it in memory so repeatedly opening the keyboard never reads the YAML file.
static KEYBOARD_SIZE: Mutex<(u16, KeyboardSkin)> = Mutex::new((100, KeyboardSkin::Original));

pub(crate) fn remember_keyboard_size(scale: u16, skin: KeyboardSkin) {
    *KEYBOARD_SIZE.lock().unwrap() = (scale.clamp(80, 130), skin);
}

fn scaled_size(width: f64, height: f64, percent: u16) -> (f64, f64) {
    let factor = f64::from(percent) / 100.0;
    ((width * factor).round(), (height * factor).round())
}

fn keyboard_size(width: f64, height: f64, scale: u16, skin: KeyboardSkin) -> (f64, f64) {
    if skin == KeyboardSkin::Original {
        return scaled_size(width, height, scale);
    }
    // The shell leaves 12 logical pixels for the shadow on each side at every scale.
    let (w, h) = scaled_size(960., 466., scale);
    (w + 24., h + 24.)
}

fn apply_keyboard_size(win: &tauri::WebviewWindow) -> Result<(), String> {
    let main = win
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .ok_or("Missing keyboard window configuration")?;
    let (scale, skin) = *KEYBOARD_SIZE.lock().unwrap();
    let (width, height) = keyboard_size(main.width, main.height, scale, skin);
    place_keyboard(win, width, height)
}

#[tauri::command]
pub fn set_keyboard_scale(
    window: tauri::WebviewWindow,
    scale: u16,
    keyboard_skin: KeyboardSkin,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main window can resize the keyboard".into());
    }
    remember_keyboard_size(scale, keyboard_skin);
    apply_keyboard_size(&window)
}

pub(crate) fn fit_keyboard_window(win: &tauri::WebviewWindow) {
    // A temporary display query failure should never prevent opening the launcher.
    if let Err(error) = apply_keyboard_size(win) {
        eprintln!("Could not fit keyboard to display: {error}");
    }
}

#[cfg(target_os = "macos")]
fn place_keyboard(win: &tauri::WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    use objc2_app_kit::NSScreen;
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    let mtm = objc2::MainThreadMarker::new().ok_or("Keyboard placement requires main thread")?;
    let window = ns_window(win)?;
    // Avoid converting origins between screens with different Retina scales.
    let area = window
        .screen()
        .or_else(|| NSScreen::mainScreen(mtm))
        .ok_or("No display available")?
        .visibleFrame();
    let frame = window.frame();
    let (x, w) = keyboard_axis(
        area.origin.x,
        area.size.width,
        frame.origin.x,
        frame.size.width,
        width,
        1.0,
    );
    let (y, h) = keyboard_axis(
        area.origin.y,
        area.size.height,
        frame.origin.y,
        frame.size.height,
        height,
        1.0,
    );
    let target = NSRect::new(NSPoint::new(x, y), NSSize::new(w, h));
    if target != frame {
        window.setFrame_display(target, true);
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn place_keyboard(win: &tauri::WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    let monitor = win
        .current_monitor()
        .map_err(|e| e.to_string())?
        .or_else(|| win.primary_monitor().ok().flatten())
        .ok_or("No display available")?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let (x, w) = keyboard_axis(
        area.position.x.into(),
        area.size.width.into(),
        pos.x.into(),
        size.width.into(),
        width,
        scale,
    );
    let (y, h) = keyboard_axis(
        area.position.y.into(),
        area.size.height.into(),
        pos.y.into(),
        size.height.into(),
        height,
        scale,
    );
    let target_size = tauri::PhysicalSize::new(w as u32, h as u32);
    let target_pos = tauri::PhysicalPosition::new(x as i32, y as i32);
    if target_size != size {
        win.set_size(target_size).map_err(|e| e.to_string())?;
    }
    if target_pos != pos {
        win.set_position(target_pos).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn restore_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "window not found: main".to_string())?;

    let _ = window_pinning::apply_window_pin_state(app, "main");
    window_pinning::prepare_window_for_current_space(&win)?;
    fit_keyboard_window(&win);
    #[cfg(target_os = "macos")]
    return run_on_main_thread_sync(&win, |win| {
        let window = ns_window(win)?;
        // Complete the transition in one AppKit turn. An animated order-out
        // must not finish after the next shortcut has already reopened us.
        window.setAnimationBehavior(objc2_app_kit::NSWindowAnimationBehavior::None);
        let mtm =
            objc2::MainThreadMarker::new().ok_or("Keyboard activation requires main thread")?;
        let application = objc2_app_kit::NSApplication::sharedApplication(mtm);
        if application.isHidden() {
            application.unhideWithoutActivation();
        }
        if window.isMiniaturized() {
            window.deminiaturize(None);
        }
        window.makeKeyAndOrderFront(None);
        win.set_focus().map_err(|e| e.to_string())?;
        // Window activation alone does not restore WKWebView as first responder.
        let webview: &tauri::Webview = win.as_ref();
        webview.set_focus().map_err(|e| e.to_string())
    });
    #[cfg(not(target_os = "macos"))]
    {
        show_entry_window(&win)?;
        win.unminimize().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())
    }
}

fn set_position_if_present(
    app: &tauri::AppHandle,
    label: &str,
    position: Option<EntryWindowPosition>,
) -> Result<(), String> {
    let Some(position) = position else {
        return Ok(());
    };
    let win = app
        .get_webview_window(label)
        .ok_or_else(|| format!("window not found: {}", label))?;
    win.set_position(tauri::PhysicalPosition::new(position.x, position.y))
        .map_err(|e| e.to_string())
}

fn hide_window_if_present(app: &tauri::AppHandle, label: &str) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(label) {
        win.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(crate) fn hide_primary_entry_windows(app: &tauri::AppHandle) -> Result<(), String> {
    hide_window_if_present(app, "main")?;
    hide_window_if_present(app, "search")
}

#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn toggle_search_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("search") {
        if win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false) {
            return win.hide().map_err(|e| e.to_string());
        }
    }
    show_search_window(app)
}

#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn show_search_window(app: tauri::AppHandle) -> Result<(), String> {
    show_window(&app, "search")
}

#[tauri::command]
pub fn show_keyboard_window(
    app: tauri::AppHandle,
    position: Option<EntryWindowPosition>,
) -> Result<(), String> {
    set_position_if_present(&app, "main", position)?;
    restore_main_window(&app)
}

pub fn toggle_keyboard_window(app: tauri::AppHandle) -> Result<(), String> {
    crate::main_window_control::dispatch(&app, crate::main_window_control::MainWindowAction::Toggle)
}

#[cfg(test)]
mod tests {
    use super::{keyboard_axis, keyboard_size, scaled_size, KeyboardSkin};
    use crate::types::{IconSkin, ThemeConfig};

    #[test]
    fn icon_skin_defaults_to_minimal_and_preserves_explicit_choices() {
        for yaml in ["{}", "iconSkin: unknown"] {
            let theme: ThemeConfig = serde_yaml::from_str(yaml).unwrap();
            assert_eq!(theme.icon_skin, IconSkin::Minimal);
        }
        for (name, icon_skin) in [
            ("minimal", IconSkin::Minimal),
            ("classic", IconSkin::Classic),
        ] {
            let theme = ThemeConfig {
                icon_skin,
                ..ThemeConfig::default()
            };
            let yaml = serde_yaml::to_string(&theme).unwrap();
            assert!(yaml.contains(&format!("iconSkin: {name}")));
            let restored: ThemeConfig = serde_yaml::from_str(&yaml).unwrap();
            assert_eq!(restored.icon_skin, icon_skin);
        }
    }

    #[test]
    fn legacy_keyboard_theme_defaults_to_standard_and_custom_scale_survives_roundtrip() {
        let mut theme: ThemeConfig = serde_yaml::from_str("showKeyLabels: false").unwrap();
        assert_eq!(theme.keyboard_scale, 100);
        theme.keyboard_scale = 107;
        let yaml = serde_yaml::to_string(&theme).unwrap();
        assert!(yaml.contains("keyboardScale: 107"));
        let restored: ThemeConfig = serde_yaml::from_str(&yaml).unwrap();
        assert_eq!(restored.keyboard_scale, 107);
        assert!(!restored.show_key_labels);
    }

    #[test]
    fn keycap_size_keeps_the_shadow_margin_and_original_window_size() {
        for skin in [KeyboardSkin::Silver, KeyboardSkin::Graphite] {
            assert_eq!(keyboard_size(1160., 648., 100, skin), (984., 490.));
            assert_eq!(keyboard_size(1160., 648., 85, skin), (840., 420.));
            assert_eq!(keyboard_size(1160., 648., 130, skin), (1272., 630.));
        }
        assert_eq!(
            keyboard_size(1160., 648., 85, KeyboardSkin::Original),
            (986., 551.)
        );
    }

    #[test]
    fn keyboard_scale_changes_preserve_the_center_and_fit_small_work_areas() {
        assert_eq!(scaled_size(1160., 648., 100), (1160., 648.));
        assert_eq!(scaled_size(1160., 648., 85), (986., 551.));
        let (width, height) = scaled_size(1160., 648., 115);
        assert_eq!((width, height), (1334., 745.));
        assert_eq!(
            keyboard_axis(0., 1800., 320., 1160., width, 1.),
            (233., 1334.)
        );
        assert_eq!(keyboard_axis(0., 720., 36., 648., height, 1.), (12., 696.));
        assert_eq!(scaled_size(1160., 648., 107), (1241., 693.));
    }

    #[test]
    fn keyboard_preserves_dragged_position_and_fits_a_short_work_area() {
        assert_eq!(
            keyboard_axis(0., 1800., 70., 1160., 1160., 1.),
            (70., 1160.)
        );
        assert_eq!(keyboard_axis(32., 620., 0., 648., 648., 1.), (44., 596.));
        assert_eq!(keyboard_axis(0., 1024., 0., 1160., 1160., 1.), (12., 1000.));
    }

    #[test]
    fn keyboard_clamps_edges_and_recovers_after_monitor_changes() {
        assert_eq!(
            keyboard_axis(-1440., 1440., -1080., 1160., 1160., 1.),
            (-1172., 1160.)
        );
        assert_eq!(
            keyboard_axis(0., 1800., -1400., 1160., 1160., 1.),
            (320., 1160.)
        );
        assert_eq!(
            keyboard_axis(0., 1800., 400., 1000., 1160., 1.),
            (320., 1160.)
        );
    }

    #[test]
    fn keyboard_scales_margin_and_size_once_per_display() {
        for scale in [1., 1.25, 1.5, 2.] {
            let span = 1280. * scale;
            let (x, width) = keyboard_axis(0., span, 0., 1160., 1160., scale);
            assert_eq!((x, width), (12. * scale, 1160. * scale));
            assert_eq!(keyboard_axis(0., span, x, width, 1160., scale), (x, width));
        }
    }
}

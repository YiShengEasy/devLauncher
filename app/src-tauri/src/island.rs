use tauri::{AppHandle, WebviewWindow};

const LABEL: &str = "island";

#[cfg(target_os = "macos")]
pub(crate) use macos::set_visible;

#[cfg(not(target_os = "macos"))]
pub(crate) fn set_visible(_app: &AppHandle, visible: bool) -> Result<(), String> {
    if visible {
        return Err("The island requires macOS".into());
    }
    Ok(())
}

#[tauri::command]
pub fn watch_island_hover(
    window: WebviewWindow,
    on_hover: tauri::ipc::Channel<bool>,
) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("Only the island can watch hover".into());
    }
    #[cfg(target_os = "macos")]
    return macos::watch_hover(window, on_hover);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = on_hover;
        Err("The island requires macOS".into())
    }
}

#[tauri::command]
pub fn set_island_expanded(window: WebviewWindow, expanded: bool) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("Only the island can change its size".into());
    }
    #[cfg(target_os = "macos")]
    return macos::place(&window, Some(expanded)).map(|_| ());
    #[cfg(not(target_os = "macos"))]
    {
        let _ = expanded;
        Err("The island requires macOS".into())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{AppHandle, WebviewWindow, LABEL};
    use block2::RcBlock;
    use objc2::{rc::Retained, MainThreadMarker};
    use objc2_app_kit::{NSEvent, NSScreen, NSWindow, NSWindowCollectionBehavior as Behavior};
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSTimer};
    use std::{
        cell::RefCell,
        ptr::NonNull,
        sync::atomic::{AtomicBool, Ordering},
    };
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

    const COMPACT: (f64, f64) = (92.0, 24.0);
    const EXPANDED: (f64, f64) = (490.0, 88.0);

    thread_local! {
        static HOVER_TIMER: RefCell<Option<Retained<NSTimer>>> = const { RefCell::new(None) };
    }

    fn stop_hover() {
        if let Some(timer) = HOVER_TIMER.take() {
            timer.invalidate();
        }
    }

    fn contains_pointer(panel: NSRect, screen_top: f64, point: NSPoint) -> bool {
        let top = panel.origin.y + panel.size.height;
        let dx = (point.x - panel.origin.x - panel.size.width / 2.).abs();
        // Only extend the compact button through the menu bar. Don't place a
        // transparent window there, which would intercept menu clicks.
        (point.y >= panel.origin.y && point.y <= top && dx <= panel.size.width / 2.)
            || (point.y > top && point.y <= screen_top && dx <= COMPACT.0 / 2.)
    }

    fn pointer_inside(win: &NSWindow) -> bool {
        win.isVisible()
            && win.screen().is_some_and(|screen| {
                let full = screen.frame();
                contains_pointer(
                    win.frame(),
                    full.origin.y + full.size.height,
                    NSEvent::mouseLocation(),
                )
            })
    }

    pub(super) fn watch_hover(
        window: WebviewWindow,
        on_hover: tauri::ipc::Channel<bool>,
    ) -> Result<(), String> {
        let win = place(&window, Some(false))?;
        win.setAcceptsMouseMovedEvents(true);
        stop_hover(); // A webview reload replaces the previous subscription.
        let initial = pointer_inside(win);
        on_hover.send(initial).map_err(|err| err.to_string())?;
        let inside = AtomicBool::new(initial);
        let tick = RcBlock::new(move |_: NonNull<NSTimer>| {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let Ok(win) = native(&window, mtm) else {
                return stop_hover();
            };
            let hit = pointer_inside(win);
            if inside.swap(hit, Ordering::Relaxed) != hit && on_hover.send(hit).is_err() {
                stop_hover();
            }
        });
        // A non-activating WKWebView can miss enter/leave. Sample on the main
        // run loop and only send transitions. Both captured handles are Send.
        let timer =
            unsafe { NSTimer::scheduledTimerWithTimeInterval_repeats_block(0.06, true, &tick) };
        timer.setTolerance(0.01);
        HOVER_TIMER.set(Some(timer));
        Ok(())
    }

    fn frame(area: NSRect, expanded: bool) -> NSRect {
        let (width, height) = if expanded { EXPANDED } else { COMPACT };
        let x = area.origin.x + ((area.size.width - width) / 2.0).floor();
        let y = area.origin.y + area.size.height - height;
        NSRect::new(NSPoint::new(x, y), NSSize::new(width, height))
    }

    fn native(window: &WebviewWindow, _mtm: MainThreadMarker) -> Result<&NSWindow, String> {
        let ptr = window.ns_window().map_err(|e| e.to_string())?;
        // Tauri owns this NSWindow. Only borrow it while handling the main-thread event.
        unsafe { ptr.cast::<NSWindow>().as_ref() }.ok_or_else(|| "Missing island window".into())
    }

    pub(super) fn place(
        window: &WebviewWindow,
        expanded: Option<bool>,
    ) -> Result<&NSWindow, String> {
        let mtm = MainThreadMarker::new().ok_or("Island placement requires the main thread")?;
        // The first screen is the primary display. Work in points throughout so
        // switching between Retina and external displays never scales the controls.
        let screen = NSScreen::screens(mtm)
            .firstObject()
            .ok_or("No primary display")?;
        let mut area = screen.visibleFrame();
        if objc2::available!(macos = 12.0) {
            // A hidden menu bar can leave the camera inside the visible frame.
            let full = screen.frame();
            let safe_top = full.origin.y + full.size.height - screen.safeAreaInsets().top;
            area.size.height = area.size.height.min(safe_top - area.origin.y);
        }
        let win = native(window, mtm)?;
        let current = win.frame();
        let target = frame(area, expanded.unwrap_or(current.size.width == EXPANDED.0));
        if current != target {
            // Move and resize together so the pointer stays on the keyboard button.
            win.setFrame_display(target, true);
        }
        Ok(win)
    }

    pub(crate) fn set_visible(app: &AppHandle, visible: bool) -> Result<(), String> {
        MainThreadMarker::new().ok_or("Island visibility requires the main thread")?;
        let existing = app.get_webview_window(LABEL);
        if !visible {
            if let Some(window) = existing {
                window.destroy().map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        let created = existing.is_none();
        let window = if let Some(window) = existing {
            window
        } else {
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
            .accept_first_mouse(true)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .visible_on_all_workspaces(true)
            .build()
            .map_err(|e| e.to_string())?;
            let handle = app.clone();
            window.on_window_event(move |event| {
                if matches!(event, WindowEvent::Destroyed) {
                    stop_hover();
                }
                if matches!(
                    event,
                    WindowEvent::ScaleFactorChanged { .. } | WindowEvent::Moved(_)
                ) {
                    if let Some(window) = handle.get_webview_window(LABEL) {
                        if let Err(error) = place(&window, None) {
                            eprintln!("Failed to reposition island: {error}");
                        }
                    }
                }
            });
            window
        };
        let win = place(&window, None).inspect_err(|_| {
            if created {
                let _ = window.destroy();
            }
        })?;
        win.setCollectionBehavior(
            Behavior::CanJoinAllSpaces
                | Behavior::Stationary
                | Behavior::FullScreenAuxiliary
                | Behavior::IgnoresCycle,
        );
        win.orderFrontRegardless();
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn hover_includes_the_top_edge_and_stays_inside_the_expanded_actions() {
            let area = NSRect::new(NSPoint::new(0., 0.), NSSize::new(1800., 1130.));
            for expanded in [false, true] {
                let panel = frame(area, expanded);
                let hit = |x, y| contains_pointer(panel, 1169., NSPoint::new(x, y));
                assert!(hit(900., 1169.));
                assert!(hit(900., 1140.));
                assert!(hit(900., 1110.));
                assert!(!hit(1000., 1150.));
                assert!(!hit(900., 1170.));
                assert_eq!(hit(690., 1050.), expanded);
                assert_eq!(hit(1110., 1050.), expanded);
                assert!(!hit(1146., 1050.));
                assert!(!hit(900., 1041.));
            }
        }

        #[test]
        fn expanding_keeps_the_same_top_center_and_limits_the_hit_area() {
            let area = NSRect::new(NSPoint::new(0., 66.), NSSize::new(1512., 884.));
            let compact = frame(area, false);
            let expanded = frame(area, true);
            assert_eq!(
                compact,
                NSRect::new(NSPoint::new(710., 926.), NSSize::new(92., 24.))
            );
            assert_eq!(
                expanded,
                NSRect::new(NSPoint::new(511., 862.), NSSize::new(490., 88.))
            );
        }

        #[test]
        fn respects_a_side_dock_and_odd_work_area_width() {
            let area = NSRect::new(NSPoint::new(65., 0.), NSSize::new(1375., 875.));
            assert_eq!(frame(area, false).origin, NSPoint::new(706., 851.));
            assert_eq!(frame(area, true).origin, NSPoint::new(507., 787.));
        }
    }
}

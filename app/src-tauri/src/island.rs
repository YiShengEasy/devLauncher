use tauri::{AppHandle, WebviewWindow};

#[derive(Clone, Copy, PartialEq, Debug, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HoverZone {
    Outside,
    Panel,
    Edge,
}

const LABEL: &str = "island";
pub(crate) const SHELF_HEIGHT: u16 = 303;

const COMPACT: (f64, f64) = (112.0, 28.0);
const EXPANDED_WIDTH: f64 = 640.0;
fn panel_size(expanded: bool, height: Option<u16>) -> (f64, f64) {
    if !expanded {
        return COMPACT;
    }
    let height = match height {
        Some(h @ (168 | 220 | 272 | SHELF_HEIGHT | 334)) => h,
        _ => 116,
    };
    (EXPANDED_WIDTH, height.into())
}

#[cfg(target_os = "windows")]
mod windows;
#[cfg(any(target_os = "windows", test))]
mod windows_layout;
#[cfg(target_os = "windows")]
pub(crate) use windows::set_visible;

#[cfg(target_os = "macos")]
pub(crate) use macos::{set_visible, take_drag_event};

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(crate) fn set_visible(_app: &AppHandle, visible: bool) -> Result<(), String> {
    if visible {
        return Err("The island requires macOS or Windows".into());
    }
    Ok(())
}

#[tauri::command]
pub fn watch_island_hover(
    window: WebviewWindow,
    webview: tauri::Webview,
    on_hover: tauri::ipc::Channel<HoverZone>,
    on_proximity: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("Only the island can watch hover".into());
    }
    #[cfg(target_os = "macos")]
    use macos as platform;
    #[cfg(target_os = "windows")]
    use windows as platform;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    return platform::watch_hover(
        window,
        on_hover,
        on_proximity.map(|id| id.channel_on(webview)),
    );
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (webview, on_hover, on_proximity);
        Err("The island requires macOS or Windows".into())
    }
}

#[tauri::command]
pub fn set_island_expanded(
    window: WebviewWindow,
    expanded: bool,
    height: Option<u16>,
) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("Only the island can change its size".into());
    }
    #[cfg(target_os = "windows")]
    return windows::resize(&window, panel_size(expanded, height));
    #[cfg(target_os = "macos")]
    {
        macos::place(&window, Some(panel_size(expanded, height)))?;
        macos::track_pointer(expanded.then_some(window));
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (expanded, height);
        Err("The island requires macOS or Windows".into())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{panel_size, AppHandle, HoverZone, WebviewWindow, COMPACT, EXPANDED_WIDTH, LABEL};
    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::AnyObject, MainThreadMarker};
    use objc2_app_kit::{
        NSEvent, NSEventMask, NSEventType, NSScreen, NSWindow,
        NSWindowCollectionBehavior as Behavior,
    };
    use objc2_foundation::{NSPoint, NSRect, NSSize, NSTimer};
    use std::{
        cell::{Cell, RefCell},
        ptr::NonNull,
    };
    use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

    const STATUS_WIDTH: f64 = 26.0;

    fn status_frame(mut camera: NSRect) -> NSRect {
        camera.size.width += STATUS_WIDTH;
        camera
    }

    thread_local! {
        static NOTCH: Cell<Option<NSRect>> = const { Cell::new(None) };
        static HOVER_TIMER: RefCell<Option<Retained<NSTimer>>> = const { RefCell::new(None) };
        static POINTER_TIMER: RefCell<Option<Retained<NSTimer>>> = const { RefCell::new(None) };
        static DRAG_MONITOR: Cell<Option<Retained<AnyObject>>> = const { Cell::new(None) };
        static DRAG_EVENT: Cell<Option<Retained<NSEvent>>> = const { Cell::new(None) };
    }

    // The island deliberately never becomes key. Keep the actual in-window
    // gesture across the database lookup, which can replace NSApp.currentEvent.
    fn watch_drag(win: &NSWindow) {
        let number = win.windowNumber();
        let mask =
            NSEventMask::LeftMouseDown | NSEventMask::LeftMouseDragged | NSEventMask::LeftMouseUp;
        let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
            // AppKit keeps the event alive for this callback. Pass it through unchanged.
            let input = unsafe { event.as_ref() };
            let keep = input.windowNumber() == number && input.r#type() != NSEventType::LeftMouseUp;
            DRAG_EVENT.set(if keep {
                unsafe { Retained::retain(event.as_ptr()) }
            } else {
                None
            });
            event.as_ptr()
        });
        DRAG_MONITOR
            .set(unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &handler) });
    }

    pub(crate) fn take_drag_event(win: &NSWindow) -> Option<Retained<NSEvent>> {
        DRAG_EVENT
            .take()
            .filter(|event| event.windowNumber() == win.windowNumber())
    }

    // WKWebView can omit mouseMoved while another application is active.
    // Only report changed, panel-local positions to the expanded island.
    pub(super) fn track_pointer(window: Option<WebviewWindow>) {
        if let Some(monitor) = DRAG_MONITOR.take() {
            // The handle was returned by addLocalMonitor and is removed exactly once.
            unsafe { NSEvent::removeMonitor(&monitor) };
        }
        DRAG_EVENT.take();
        if let Some(timer) = POINTER_TIMER.take() {
            timer.invalidate();
        }
        let Some(window) = window else { return };
        if let Some(mtm) = MainThreadMarker::new() {
            if let Ok(win) = native(&window, mtm) {
                if win.frame().size.height >= f64::from(super::SHELF_HEIGHT) {
                    watch_drag(win);
                }
            }
        }
        let last = Cell::new(None);
        let tick = RcBlock::new(move |_: NonNull<NSTimer>| {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let Ok(win) = native(&window, mtm) else {
                return;
            };
            let panel = win.frame();
            let point = NSEvent::mouseLocation();
            let x = point.x - panel.origin.x;
            let y = panel.origin.y + panel.size.height - point.y;
            let position = (win.isVisible()
                && (0.0..panel.size.width).contains(&x)
                && (0.0..panel.size.height).contains(&y))
            .then_some([x, y]);
            if last.replace(position) != position {
                let _ = window.emit_to(LABEL, "island-pointer", position);
            }
        });
        let timer =
            unsafe { NSTimer::scheduledTimerWithTimeInterval_repeats_block(1. / 60., true, &tick) };
        POINTER_TIMER.set(Some(timer));
    }

    fn stop_hover() {
        track_pointer(None);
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

    // Percent steps avoid IPC for subpixel movement. The visual response never
    // resizes the window or modifies the actual hover/drag hit region.
    const IDLE: [u8; 2] = [0, 50];

    fn proximity(panel: NSRect, screen_top: f64, point: NSPoint) -> [u8; 2] {
        if panel.size.width != COMPACT.0 || point.y > screen_top {
            return IDLE;
        }
        let x = point.x - panel.origin.x;
        let dx = (-x).max(x - COMPACT.0).max(0.);
        let dy = (panel.origin.y - point.y).max(0.);
        let strength = (100. - dx.hypot(dy)).round() as u8;
        if strength == 0 {
            return IDLE;
        }
        [
            strength,
            (x / COMPACT.0 * 100.).round().clamp(0., 100.) as u8,
        ]
    }

    fn hover_zone(panel: NSRect, screen: NSRect, point: NSPoint) -> HoverZone {
        let top = screen.origin.y + screen.size.height;
        if point.x < screen.origin.x
            || point.x >= screen.origin.x + screen.size.width
            || point.y > top
            || point.y < screen.origin.y
        {
            return HoverZone::Outside;
        }
        if top - point.y <= 2. {
            HoverZone::Edge
        } else if contains_pointer(panel, top, point) {
            HoverZone::Panel
        } else {
            HoverZone::Outside
        }
    }

    fn pointer_state(win: &NSWindow) -> (HoverZone, [u8; 2]) {
        if !win.isVisible() {
            return (HoverZone::Outside, IDLE);
        }
        let Some(screen) = win.screen() else {
            return (HoverZone::Outside, IDLE);
        };
        let full = screen.frame();
        let top = full.origin.y + full.size.height;
        let panel = win.frame();
        let point = NSEvent::mouseLocation();
        let mut hit = hover_zone(panel, full, point);
        // Keep the camera area active after the panel moves below the camera.
        if hit == HoverZone::Outside
            && NOTCH
                .get()
                .is_some_and(|rect| hover_zone(status_frame(rect), full, point) == HoverZone::Panel)
        {
            hit = HoverZone::Panel;
        }
        (hit, proximity(panel, top, point))
    }

    pub(super) fn watch_hover(
        window: WebviewWindow,
        on_hover: tauri::ipc::Channel<HoverZone>,
        on_proximity: Option<tauri::ipc::Channel<[f64; 3]>>,
    ) -> Result<(), String> {
        let win = place(&window, Some(COMPACT))?;
        win.setAcceptsMouseMovedEvents(true);
        stop_hover(); // A webview reload replaces the previous subscription.
        let (initial, _) = pointer_state(win);
        on_hover.send(initial).map_err(|err| err.to_string())?;
        let zone = Cell::new(initial);
        let last_beat = Cell::new(std::time::Instant::now());
        let last = Cell::new(None);
        let tick = RcBlock::new(move |_: NonNull<NSTimer>| {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let Ok(win) = native(&window, mtm) else {
                return stop_hover();
            };
            let (hit, response) = pointer_state(win);
            if zone.replace(hit) != hit && on_hover.send(hit).is_err() {
                return stop_hover();
            }
            if let Some(channel) = &on_proximity {
                let width = NOTCH.get().map_or(0., |rect| rect.size.width);
                let compact = width > 0. && win.frame().size.width != EXPANDED_WIDTH;
                let key = Some((response, width, compact));
                // Reuse the main run loop to drive the app mark only while visible.
                let beat = compact && last_beat.get().elapsed().as_secs() >= 4;
                if last.replace(key) != key || beat {
                    last_beat.set(std::time::Instant::now());
                    let [near, x] = response.map(|value| f64::from(value) / 100.);
                    let _ = channel.send([near, x, width]);
                }
            }
        });
        // A non-activating WKWebView can miss enter/leave. Sample on the main
        // run loop and only send changes.
        let timer =
            unsafe { NSTimer::scheduledTimerWithTimeInterval_repeats_block(0.06, true, &tick) };
        timer.setTolerance(0.01);
        HOVER_TIMER.set(Some(timer));
        Ok(())
    }

    // Use only the gap between the two usable menu bar regions.
    fn notch_frame(full: NSRect, inset: f64, left: NSRect, right: NSRect) -> Option<NSRect> {
        let start = left.origin.x + left.size.width;
        let end = right.origin.x;
        let gap = end - start;
        if !(20.0..=80.0).contains(&inset)
            || !(60.0..=360.0).contains(&gap)
            || left.size.width <= 0.
            || right.size.width < STATUS_WIDTH
            || start < full.origin.x
            || end + STATUS_WIDTH > full.origin.x + full.size.width
        {
            return None;
        }
        Some(NSRect::new(
            NSPoint::new(start, full.origin.y + full.size.height - inset),
            NSSize::new(gap, inset),
        ))
    }

    fn safe_area(mut area: NSRect, full: NSRect, camera_inset: f64) -> NSRect {
        if camera_inset > 0. {
            // Leave a visible gap below the camera even with an auto-hidden menu bar.
            let safe_top = full.origin.y + full.size.height - camera_inset - 4.;
            area.size.height = area.size.height.min(safe_top - area.origin.y);
        }
        area
    }

    fn frame(area: NSRect, (width, height): (f64, f64)) -> NSRect {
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
        size: Option<(f64, f64)>,
    ) -> Result<&NSWindow, String> {
        let mtm = MainThreadMarker::new().ok_or("Island placement requires the main thread")?;
        // The first screen is the primary display. Work in points throughout so
        // switching between Retina and external displays never scales the controls.
        let screen = NSScreen::screens(mtm)
            .firstObject()
            .ok_or("No primary display")?;
        let mut area = screen.visibleFrame();
        let mut notch = None;
        if objc2::available!(macos = 12.0) {
            let inset = screen.safeAreaInsets().top;
            let full = screen.frame();
            if inset > 0. {
                notch = notch_frame(
                    full,
                    inset,
                    screen.auxiliaryTopLeftArea(),
                    screen.auxiliaryTopRightArea(),
                );
            }
            if notch.is_none() {
                area = safe_area(area, full, inset);
            }
        }
        NOTCH.set(notch);
        let win = native(window, mtm)?;
        let current = win.frame();
        // Reposition events preserve the shelf height instead of resetting
        // it to the dock size and causing a second resize while hovering.
        let requested = size.unwrap_or_else(|| {
            panel_size(
                current.size.width == EXPANDED_WIDTH,
                Some(current.size.height as u16),
            )
        });
        let camera = notch.filter(|_| requested == COMPACT);
        let target = if let Some(rect) = camera {
            status_frame(rect)
        } else if let Some(rect) = notch {
            // Attach the panel to the camera, independent of menu bar and Dock insets.
            NSRect::new(
                NSPoint::new(
                    rect.origin.x + (rect.size.width - requested.0) / 2.,
                    rect.origin.y - requested.1,
                ),
                NSSize::new(requested.0, requested.1),
            )
        } else {
            frame(area, requested)
        };
        // Hover is sampled globally, so the compact window can pass clicks through.
        win.setIgnoresMouseEvents(camera.is_some());
        win.setLevel(if camera.is_some() {
            objc2_app_kit::NSStatusWindowLevel + 1
        } else {
            objc2_app_kit::NSFloatingWindowLevel
        });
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
        fn camera_hit_area_excludes_adjacent_menu_items() {
            let full = NSRect::new(NSPoint::new(0., 0.), NSSize::new(1800., 1169.));
            let left = NSRect::new(NSPoint::new(0., 1131.), NSSize::new(790., 38.));
            let right = NSRect::new(NSPoint::new(1010., 1131.), NSSize::new(790., 38.));
            let rect = notch_frame(full, 38., left, right).unwrap();
            assert_eq!(
                rect,
                NSRect::new(NSPoint::new(790., 1131.), NSSize::new(220., 38.))
            );
            let status = status_frame(rect);
            assert_eq!(status.origin, rect.origin);
            assert_eq!(status.size.width, 246.);
            assert_eq!(
                hover_zone(status, full, NSPoint::new(1023., 1140.)),
                HoverZone::Panel
            );
            assert_eq!(
                hover_zone(status, full, NSPoint::new(1037., 1140.)),
                HoverZone::Outside
            );
            assert_eq!(
                hover_zone(rect, full, NSPoint::new(900., 1140.)),
                HoverZone::Panel
            );
            assert_eq!(
                hover_zone(rect, full, NSPoint::new(789., 1140.)),
                HoverZone::Outside
            );
            assert_eq!(
                hover_zone(rect, full, NSPoint::new(1011., 1140.)),
                HoverZone::Outside
            );
        }

        #[test]
        fn camera_frame_on_an_offset_display() {
            let full = NSRect::new(NSPoint::new(-1512., 60.), NSSize::new(1512., 982.));
            let left = NSRect::new(NSPoint::new(-1512., 1004.), NSSize::new(660., 38.));
            let right = NSRect::new(NSPoint::new(-652., 1004.), NSSize::new(652., 38.));
            let rect = notch_frame(full, 38., left, right).unwrap();
            assert_eq!(
                rect,
                NSRect::new(NSPoint::new(-852., 1004.), NSSize::new(200., 38.))
            );
            assert!(notch_frame(full, 0., left, right).is_none());
            assert!(notch_frame(full, 38., left, left).is_none());
            assert!(notch_frame(full, 38., right, left).is_none());
        }

        #[test]
        fn camera_clearance_is_preserved_with_or_without_the_menu_bar() {
            let full = NSRect::new(NSPoint::new(-1512., 60.), NSSize::new(1512., 982.));
            assert_eq!(safe_area(full, full, 0.), full);
            for menu_height in [0., 38., 50.] {
                let mut visible = full;
                visible.size.height -= menu_height;
                let area = safe_area(visible, full, 38.);
                for size in [COMPACT, (640., 116.), (640., 303.), (640., 334.)] {
                    let panel = frame(area, size);
                    assert_eq!(
                        panel.origin.y + panel.size.height,
                        1042. - menu_height.max(42.)
                    );
                    assert_eq!(
                        hover_zone(panel, full, NSPoint::new(-10., 1042.)),
                        HoverZone::Edge
                    );
                }
            }
        }

        #[test]
        fn edge_spans_only_the_island_display() {
            let screen = NSRect::new(NSPoint::new(-1440., 80.), NSSize::new(1440., 900.));
            let panel = frame(screen, COMPACT);
            let zone = |x, y| hover_zone(panel, screen, NSPoint::new(x, y));
            assert_eq!(zone(-1440., 980.), HoverZone::Edge);
            assert_eq!(zone(-1., 978.), HoverZone::Edge);
            assert_eq!(zone(-720., 980.), HoverZone::Edge);
            assert_eq!(zone(-720., 970.), HoverZone::Panel);
            assert_eq!(zone(-1., 977.), HoverZone::Outside);
            assert_eq!(zone(0., 980.), HoverZone::Outside);
            assert_eq!(zone(-720., 981.), HoverZone::Outside);
        }

        #[test]
        fn hover_includes_the_top_edge_and_stays_inside_the_expanded_actions() {
            let area = NSRect::new(NSPoint::new(0., 0.), NSSize::new(1800., 1130.));
            for expanded in [false, true] {
                let panel = frame(area, panel_size(expanded, None));
                let hit = |x, y| contains_pointer(panel, 1169., NSPoint::new(x, y));
                assert!(hit(900., 1169.));
                assert!(hit(900., 1140.));
                assert!(hit(900., 1110.));
                assert!(!hit(1000., 1150.));
                assert!(!hit(900., 1170.));
                assert_eq!(hit(690., 1050.), expanded);
                assert_eq!(hit(1110., 1050.), expanded);
                assert!(!hit(1221., 1050.));
                assert!(!hit(900., 1013.));
            }
        }

        #[test]
        fn expanding_keeps_the_same_top_center_and_limits_the_hit_area() {
            let area = NSRect::new(NSPoint::new(0., 66.), NSSize::new(1512., 884.));
            let compact = frame(area, COMPACT);
            let expanded = frame(area, panel_size(true, None));
            assert_eq!(
                compact,
                NSRect::new(NSPoint::new(700., 922.), NSSize::new(112., 28.))
            );
            assert_eq!(
                expanded,
                NSRect::new(NSPoint::new(436., 834.), NSSize::new(640., 116.))
            );
        }

        #[test]
        fn shelves_keep_the_same_anchor_and_only_accept_supported_heights() {
            let area = NSRect::new(NSPoint::new(0., 66.), NSSize::new(1512., 884.));
            for height in [116, 168, 220, 272, 303, 334] {
                let panel = frame(area, panel_size(true, Some(height)));
                assert_eq!(panel.origin.x, 436.);
                assert_eq!(panel.origin.y, 950. - f64::from(height));
                assert_eq!(panel.size, NSSize::new(640., height.into()));
            }
            assert_eq!(panel_size(false, Some(334)), COMPACT);
            assert_eq!(panel_size(true, Some(900)), (640., 116.));
        }

        #[test]
        fn proximity_only_tracks_the_compact_panel_without_expanding_hit_area() {
            let panel = NSRect::new(NSPoint::new(300., 800.), NSSize::new(112., 28.));
            let sample = |x, y| proximity(panel, 860., NSPoint::new(x, y));
            assert_eq!(sample(356., 860.), [100, 50]);
            assert_eq!(sample(356., 750.), [50, 50]);
            assert!(!contains_pointer(panel, 860., NSPoint::new(356., 750.)));
            assert_eq!(sample(250., 825.), [50, 0]);
            assert_eq!(sample(462., 825.), [50, 100]);
            assert_eq!(sample(190., 825.), IDLE);
            assert_eq!(sample(356., 861.), IDLE);
            let dock = NSRect::new(panel.origin, NSSize::new(640., 116.));
            assert_eq!(proximity(dock, 960., panel.origin), IDLE);
        }

        #[test]
        fn respects_a_side_dock_and_odd_work_area_width() {
            let area = NSRect::new(NSPoint::new(65., 0.), NSSize::new(1375., 875.));
            assert_eq!(frame(area, COMPACT).origin, NSPoint::new(696., 847.));
            assert_eq!(
                frame(area, panel_size(true, None)).origin,
                NSPoint::new(432., 759.)
            );
        }
    }
}

#[tauri::command(async)]
pub fn island_folder(
    window: WebviewWindow,
    path: String,
    action: Option<String>,
) -> Result<bool, String> {
    if window.label() != LABEL {
        return Err("Only the island can handle dropped folders".into());
    }
    let dir = std::path::Path::new(&path);
    if !dir.is_absolute() || !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return if action.is_some() {
            Err("Folder unavailable".into())
        } else {
            Ok(false)
        };
    }
    // A dropped bundle is never executed. Use explicit application identifiers.
    let Some(action) = action else {
        return Ok(true);
    };
    if matches!(action.as_str(), "project" | "config") {
        use tauri::Manager;
        crate::operations::open_file_target(window.app_handle().clone(), &action, path)?;
        return Ok(true);
    }
    #[cfg(target_os = "windows")]
    if action == "explorer" {
        open::that(dir).map_err(|e| e.to_string())?;
        return Ok(true);
    }
    let bundle = match action.as_str() {
        "cursor" => "com.todesktop.230313mzl4w4u92",
        "terminal" => "com.apple.Terminal",
        "finder" => "com.apple.finder",
        "code" => "com.microsoft.VSCode",
        _ => return Err("Unsupported folder action".into()),
    };
    if !cfg!(target_os = "macos") {
        return Err("The island requires macOS".into());
    }
    let status = std::process::Command::new("/usr/bin/open")
        .args(["-b", bundle, "--", &path])
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("Cannot open folder in this application".into());
    }
    Ok(true)
}

#[tauri::command]
pub async fn copy_image_text(window: WebviewWindow, file_id: i64) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::Read;
    use tauri::Manager;
    let path = crate::filehub::action_file(&window, file_id).await?;
    let text = tauri::async_runtime::spawn_blocking(move || {
        const LIMIT: u64 = 16 * 1024 * 1024;
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "png" | "jpg" | "jpeg") {
            return Err("Unsupported image type".to_owned());
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .and_then(|f| f.take(LIMIT + 1).read_to_end(&mut bytes))
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > LIMIT {
            return Err("Image exceeds 16 MiB".into());
        }
        let (w, h) = image::ImageReader::new(std::io::Cursor::new(&bytes))
            .with_guessed_format()
            .map_err(|e| e.to_string())?
            .into_dimensions()
            .map_err(|e| e.to_string())?;
        if w.saturating_mul(h) > 32_000_000 {
            return Err("Image exceeds 32 megapixels".into());
        }
        crate::ocr::ocr_recognize_image(STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| e.to_string())??;
    crate::builtins::clipboard::set_clipboard_text(window.state(), text, Some(true))
}

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
#[cfg(not(target_os = "macos"))]
use image::RgbaImage;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::oneshot;

#[cfg(target_os = "macos")]
use crate::main_window_control::ns_window;
use crate::main_window_control::run_on_main_thread_sync;
#[cfg(not(target_os = "macos"))]
use crate::utils::image::encode_image_jpeg;
#[cfg(target_os = "macos")]
use crate::window_pinning::prepare_window_for_current_space as prepare_capture_window_for_current_space;

#[derive(Default)]
pub struct ScreenshotCaptureState {
    pending_frame: Mutex<Option<PendingScreenshot>>,
    pub pinned_images: Arc<Mutex<HashMap<String, PinnedScreenshotPayload>>>,
    workflow_request: Arc<Mutex<Option<PendingWorkflowScreenshot>>>,
    capturing: Arc<AtomicBool>,
}

#[derive(Serialize)]
pub struct PendingScreenshot {
    payload: String,
    failed: bool,
}

/// Held from target selection through publication, not while the user edits.
struct CapturePermit(Arc<AtomicBool>);

impl ScreenshotCaptureState {
    fn try_capture(&self) -> Option<CapturePermit> {
        self.capturing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| CapturePermit(self.capturing.clone()))
    }

    fn workflow_id(&self) -> Option<String> {
        self.workflow_request
            .lock()
            .unwrap()
            .as_ref()
            .map(|pending| pending.request.request_id.clone())
    }

    fn publish_frame(
        &self,
        request_id: Option<&str>,
        image: Result<String, String>,
        notify: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<(), String> {
        // Called on the UI thread. Serialize with request removal so a late
        // worker can neither reopen the overlay nor publish into another step.
        let slot = self.workflow_request.lock().unwrap();
        if slot.as_ref().map(|p| p.request.request_id.as_str()) != request_id
            || slot.as_ref().is_some_and(|p| p.sender.is_closed())
        {
            return Ok(());
        }
        // The hidden webview may still be mounting. Queue the frame before
        // focusing it so either focus, subscription or the event can drain it.
        let (event, payload) = match image {
            Ok(data) => ("screenshot-ready", data),
            Err(error) => ("screenshot-error", error),
        };
        *self.pending_frame.lock().unwrap() = Some(PendingScreenshot {
            payload,
            failed: event == "screenshot-error",
        });
        notify(event)
    }

    fn take_frame(&self) -> Option<PendingScreenshot> {
        self.pending_frame.lock().unwrap().take()
    }
}

impl Drop for CapturePermit {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

const MAX_WORKFLOW_SCREENSHOT_BYTES: usize = 50 * 1024 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotWorkflowRequest {
    pub request_id: String,
    pub copy_to_clipboard: bool,
}

#[derive(Clone, Debug)]
pub struct ScreenshotWorkflowCompletion {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub copied_to_clipboard: bool,
}

struct PendingWorkflowScreenshot {
    request: ScreenshotWorkflowRequest,
    run_id: String,
    step_id: String,
    sender: oneshot::Sender<Result<ScreenshotWorkflowCompletion, String>>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct CaptureDisplayBounds {
    id: u32,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    is_primary: bool,
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq)]
struct MacCaptureTarget {
    display: CaptureDisplayBounds,
    window_y: i32,
}

fn select_capture_display_id(
    displays: &[CaptureDisplayBounds],
    cursor: Option<(f64, f64)>,
) -> Option<u32> {
    cursor
        .and_then(|(cursor_x, cursor_y)| {
            displays.iter().find(|display| {
                let right = display.x as f64 + display.width as f64;
                let bottom = display.y as f64 + display.height as f64;
                cursor_x >= display.x as f64
                    && cursor_x < right
                    && cursor_y >= display.y as f64
                    && cursor_y < bottom
            })
        })
        .or_else(|| displays.iter().find(|display| display.is_primary))
        .or_else(|| displays.first())
        .map(|display| display.id)
}

#[cfg(target_os = "macos")]
fn macos_window_y(display: CaptureDisplayBounds, primary: CaptureDisplayBounds) -> i32 {
    let primary_top = primary.y.saturating_add(primary.height as i32);
    let display_top = display.y.saturating_add(display.height as i32);
    primary_top.saturating_sub(display_top)
}

#[cfg(target_os = "macos")]
fn macos_capture_target() -> Result<MacCaptureTarget, String> {
    use core_graphics::display::CGDisplay;
    use core_graphics::event::CGEvent;
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};

    let displays = CGDisplay::active_displays()
        .map_err(|error| format!("failed to list active displays: {error:?}"))?
        .into_iter()
        .map(CGDisplay::new)
        .map(|display| {
            let bounds = display.bounds();
            CaptureDisplayBounds {
                id: display.id,
                x: bounds.origin.x.round() as i32,
                y: bounds.origin.y.round() as i32,
                width: bounds.size.width.round().max(1.0) as u32,
                height: bounds.size.height.round().max(1.0) as u32,
                is_primary: display.is_main(),
            }
        })
        .collect::<Vec<_>>();

    let cursor = CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
        .and_then(CGEvent::new)
        .ok()
        .map(|event| {
            let point = event.location();
            (point.x, point.y)
        });
    let selected_id = select_capture_display_id(&displays, cursor).ok_or("no screen found")?;
    let display = displays
        .iter()
        .find(|display| display.id == selected_id)
        .copied()
        .ok_or("selected screen disappeared")?;
    let primary = displays
        .iter()
        .find(|display| display.is_primary)
        .copied()
        .or_else(|| displays.first().copied())
        .ok_or("no primary screen found")?;

    Ok(MacCaptureTarget {
        display,
        window_y: macos_window_y(display, primary),
    })
}

#[cfg(target_os = "macos")]
fn macos_capture_region(display: CaptureDisplayBounds) -> String {
    format!(
        "{},{},{},{}",
        display.x, display.y, display.width, display.height
    )
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedScreenshotPayload {
    pub data: String,
    pub width: u32,
    pub height: u32,
}

#[cfg(target_os = "macos")]
fn set_capture_window_bounds(
    win: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    run_on_main_thread_sync(win, move |win| {
        use objc2_foundation::{NSPoint, NSRect, NSSize};

        let frame = NSRect::new(
            NSPoint::new(x as f64, y as f64),
            NSSize::new(width as f64, height as f64),
        );
        ns_window(win)?.setFrame_display(frame, true);
        Ok(())
    })
}

#[cfg(not(target_os = "macos"))]
fn set_capture_window_bounds(
    win: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    win.set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    win.set_size(tauri::PhysicalSize::new(width, height))
        .map_err(|e| e.to_string())
}

/// Input images are physical pixels. Work area and returned size are points.
fn editor_size(image: (u32, u32), work: (f64, f64), scale: f64) -> Result<(f64, f64), String> {
    if image.0 == 0 || image.1 == 0 {
        return Err("截图尺寸无效".into());
    }
    if !scale.is_finite() || scale <= 0.0 || work.0 < 1.0 || work.1 < 1.0 {
        return Err("无法获取屏幕可用区域".into());
    }
    // Match fitImageInViewport's 24-point margins and 96-point toolbar.
    // On small screens use the whole work area before shrinking the toolbar.
    let max_w = (work.0 - 40.0).max(940.0).min(work.0).floor();
    let max_h = (work.1 - 40.0).max(460.0).min(work.1).floor();
    let w = f64::from(image.0) / scale;
    let h = f64::from(image.1) / scale;
    let fit = ((max_w - 48.0) / w)
        .min((max_h - 144.0) / h)
        .clamp(0.0, 1.0);
    Ok((
        (w * fit + 48.0).ceil().max(940.0).min(max_w),
        (h * fit + 144.0).ceil().max(460.0).min(max_h),
    ))
}

#[cfg(target_os = "macos")]
fn position_editor(win: &tauri::WebviewWindow, image: (u32, u32)) -> Result<(), String> {
    run_on_main_thread_sync(win, move |win| {
        use objc2_app_kit::NSScreen;
        use objc2_foundation::{NSPoint, NSRect, NSSize};

        let mtm = objc2::MainThreadMarker::new().ok_or("请在主线程放置编辑窗口")?;
        // The hidden overlay may still be on a display with a different scale.
        // Use AppKit coordinates throughout, including secondary screen origins.
        let screen = win
            .get_webview_window("screenshotai")
            .and_then(|report| ns_window(&report).ok()?.screen())
            .or_else(|| NSScreen::mainScreen(mtm))
            .ok_or("未找到可用显示器")?;
        let area = screen.visibleFrame();
        let (w, h) = editor_size(
            image,
            (area.size.width, area.size.height),
            screen.backingScaleFactor(),
        )?;
        let x = area.origin.x + ((area.size.width - w) / 2.0).floor();
        let y = area.origin.y + ((area.size.height - h) / 2.0).floor();
        let frame = NSRect::new(NSPoint::new(x, y), NSSize::new(w, h));
        ns_window(win)?.setFrame_display(frame, true);
        Ok(())
    })
}

#[cfg(not(target_os = "macos"))]
fn position_editor(win: &tauri::WebviewWindow, image: (u32, u32)) -> Result<(), String> {
    let report = win.get_webview_window("screenshotai");
    let screen = report
        .as_ref()
        .unwrap_or(win)
        .current_monitor()
        .map_err(|e| e.to_string())?
        .or_else(|| win.primary_monitor().ok().flatten())
        .ok_or("未找到可用显示器")?;
    let area = screen.work_area();
    let scale = screen.scale_factor();
    let work = area.size.to_logical::<f64>(scale);
    let (w, h) = editor_size(image, (work.width, work.height), scale)?;
    let size = tauri::LogicalSize::new(w, h).to_physical::<u32>(scale);
    let x = area.position.x + (area.size.width.saturating_sub(size.width) / 2) as i32;
    let y = area.position.y + (area.size.height.saturating_sub(size.height) / 2) as i32;
    set_capture_window_bounds(win, x, y, size.width, size.height)
}

#[cfg(not(target_os = "macos"))]
fn prepare_capture_window_for_current_space(win: &tauri::WebviewWindow) -> Result<(), String> {
    win.set_visible_on_all_workspaces(true)
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn focus_capture_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    win.set_focus().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
fn focus_capture_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    win.set_focus().map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn show_capture_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    run_on_main_thread_sync(win, |win| {
        ns_window(win)?.orderFrontRegardless();
        Ok(())
    })
}

#[cfg(not(target_os = "macos"))]
fn show_capture_window(win: &tauri::WebviewWindow) -> Result<(), String> {
    win.show().map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn wait_for_capture(
    child: &mut std::process::Child,
    limit: std::time::Duration,
    cancelled: impl Fn() -> bool,
) -> Result<std::process::ExitStatus, String> {
    let start = std::time::Instant::now();
    let error = loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {}
            Err(error) => break format!("读取系统截图状态失败：{error}"),
        }
        if cancelled() {
            break "截图已取消".into();
        }
        if start.elapsed() >= limit {
            break "系统截图超时，请重试或检查屏幕录制权限".into();
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    };
    let _ = child.kill();
    let _ = child.wait();
    Err(error)
}

#[cfg(target_os = "macos")]
fn capture_screen_b64(
    display: CaptureDisplayBounds,
    cancelled: impl Fn() -> bool,
) -> Result<String, String> {
    if cancelled() {
        return Err("截图已取消".into());
    }
    // The private directory is also removed on timeout, read failure or cancellation.
    let dir = tempfile::tempdir().map_err(|e| format!("创建截图临时目录失败：{e}"))?;
    let path = dir.path().join("capture.png");
    let mut child = Command::new("/usr/sbin/screencapture")
        .arg("-x")
        .arg("-t")
        .arg("png")
        .arg("-R")
        .arg(macos_capture_region(display))
        .arg(&path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动系统截图：{e}"))?;
    let status = wait_for_capture(&mut child, std::time::Duration::from_secs(10), cancelled)?;
    // Some macOS releases return a non-zero status even for a valid PNG.
    let bytes = fs::read(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            format!("系统截图未生成图片（{status}），请检查 macOS 屏幕录制权限后重试")
        } else {
            format!("读取截图失败：{error}")
        }
    })?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("系统截图返回的图片无效，请重试".into());
    }

    Ok(BASE64.encode(bytes))
}

#[cfg(all(target_os = "macos", feature = "capture-smoke"))]
pub(crate) fn check_test_pattern(display: core_graphics::display::CGDisplay) {
    let frame = display.bounds();
    let result = capture_screen_b64(
        CaptureDisplayBounds {
            id: display.id,
            x: (frame.origin.x + frame.size.width / 2.).floor() as i32 - 80,
            y: (frame.origin.y + frame.size.height / 2.).floor() as i32 - 60,
            width: 160,
            height: 120,
            is_primary: display.is_main(),
        },
        || false,
    )
    .unwrap();
    let image = image::load_from_memory(&BASE64.decode(result).unwrap())
        .unwrap()
        .to_rgb8();
    // Display P3 encodes saturated sRGB cyan with a nonzero red channel.
    let matched = image.pixels()
        .filter(|p| p[2] >= 180 && p[2].saturating_sub(p[0]) > 100 && (p[1] < 80 || p[1] >= 160))
        .count();
    let total = image.width() as usize * image.height() as usize;
    assert!(matched * 10 > total * 9, "expected cyan or blue pixels, matched {matched}/{total}");
    println!("PNG test pattern validated {} x {}", image.width(), image.height());
}

pub fn setup(app: &mut tauri::App) {
    app.manage(ScreenshotCaptureState::default());
}

fn safe_artifact_component(value: &str) -> String {
    let value = value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    if value.is_empty() {
        "unknown".into()
    } else {
        value
    }
}

fn workflow_artifact_path(
    app: &tauri::AppHandle,
    run_id: &str,
    step_id: &str,
    request_id: &str,
) -> Result<std::path::PathBuf, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("SCREENSHOT_ARTIFACT_WRITE_FAILED: {error}"))?
        .join("workflow-artifacts")
        .join(safe_artifact_component(run_id));
    fs::create_dir_all(&directory)
        .map_err(|error| format!("SCREENSHOT_ARTIFACT_WRITE_FAILED: {error}"))?;
    Ok(directory.join(format!(
        "{}-{}.png",
        safe_artifact_component(step_id),
        safe_artifact_component(request_id)
    )))
}

fn hide_screenshot_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("screenshot") {
        let _ = window.hide();
    }
}

fn end_workflow_request(
    app: &tauri::AppHandle,
    matches: impl FnOnce(&PendingWorkflowScreenshot) -> bool,
    error: String,
) -> bool {
    let state = app.state::<ScreenshotCaptureState>();
    let Some(pending) = state
        .workflow_request
        .lock()
        .unwrap()
        .take_if(|p| matches(p))
    else {
        return false;
    };
    state.take_frame();
    hide_screenshot_window(app);
    let _ = app.emit_to(
        "screenshot",
        "screenshot-workflow-ended",
        pending.request.request_id,
    );
    let _ = pending.sender.send(Err(error));
    true
}

pub async fn capture_for_workflow(
    app: &tauri::AppHandle,
    run_id: &str,
    step_id: &str,
    copy_to_clipboard: bool,
    timeout_seconds: u64,
) -> Result<ScreenshotWorkflowCompletion, String> {
    let state = app.state::<ScreenshotCaptureState>();
    let permit = state
        .try_capture()
        .ok_or("SCREENSHOT_BUSY: capture in progress")?;
    let window = app
        .get_webview_window("screenshot")
        .ok_or_else(|| "SCREENSHOT_CAPTURE_FAILED: screenshot window not found".to_string())?;
    if window
        .is_visible()
        .map_err(|e| format!("SCREENSHOT_CAPTURE_FAILED: {e}"))?
    {
        return Err("SCREENSHOT_BUSY: screenshot overlay is already open".into());
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("SCREENSHOT_CAPTURE_FAILED: {error}"))?
        .as_nanos();
    let request_id = format!("workflow-screenshot-{stamp}");
    let (sender, receiver) = oneshot::channel();
    {
        let mut slot = state.workflow_request.lock().unwrap();
        if slot.is_some() {
            return Err("SCREENSHOT_BUSY: another workflow capture is active".into());
        }
        *slot = Some(PendingWorkflowScreenshot {
            request: ScreenshotWorkflowRequest {
                request_id: request_id.clone(),
                copy_to_clipboard,
            },
            run_id: run_id.into(),
            step_id: step_id.into(),
            sender,
        });
    }

    // The interaction deadline also covers the first capture and all retries.
    start_capture(app.clone(), window, permit, Some(request_id.clone()));
    let timeout_seconds = timeout_seconds.clamp(1, 3_600);
    match tokio::time::timeout(std::time::Duration::from_secs(timeout_seconds), receiver).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("SCREENSHOT_CANCELLED: screenshot request was released".into()),
        Err(_) => {
            end_workflow_request(
                app,
                |p| p.request.request_id == request_id,
                "SCREENSHOT_TIMEOUT: screenshot interaction timed out".into(),
            );
            Err("SCREENSHOT_TIMEOUT: screenshot interaction timed out".into())
        }
    }
}

pub fn cancel_workflow_capture(app: &tauri::AppHandle, run_id: &str, step_id: &str) -> bool {
    end_workflow_request(
        app,
        |p| p.run_id == run_id && p.step_id == step_id,
        "SCREENSHOT_CANCELLED: workflow was cancelled".into(),
    )
}

// Capture and encoding must not block the global shortcut callback, the UI
// thread, or the workflow cancellation loop.
fn start_capture(
    app: tauri::AppHandle,
    win: tauri::WebviewWindow,
    permit: CapturePermit,
    request_id: Option<String>,
) {
    let worker_id = request_id.clone();
    tauri::async_runtime::spawn(async move {
        let capture_window = win.clone();
        let outcome = tauri::async_runtime::spawn_blocking(move || {
            capture_and_show_screenshot(&capture_window, worker_id)
        })
        .await
        .map_err(|e| format!("截图任务异常退出：{e}"))
        .and_then(|outcome| outcome);
        if let Err(error) = outcome {
            if let Some(id) = request_id {
                end_workflow_request(
                    &app,
                    |p| p.request.request_id == id,
                    format!("SCREENSHOT_CAPTURE_FAILED: {error}"),
                );
            } else {
                eprintln!("[screenshot] {error}");
                let _ = run_on_main_thread_sync(&win, move |win| {
                    let state = win.state::<ScreenshotCaptureState>();
                    state.publish_frame(None, Err(error), |event| {
                        let _ = show_capture_window(win);
                        let _ = focus_capture_window(win);
                        win.emit_to("screenshot", event, ())
                            .map_err(|e| e.to_string())
                    })
                });
            }
        }
        drop(permit);
    });
}

fn capture_and_show_screenshot(
    win: &tauri::WebviewWindow,
    request_id: Option<String>,
) -> Result<(), String> {
    let app = win.app_handle();
    let state = app.state::<ScreenshotCaptureState>();
    if state.workflow_id() != request_id {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    let (capture_bounds, sx, sy, sw, sh) = {
        let target = macos_capture_target()?;
        (
            target.display,
            target.display.x,
            target.window_y,
            target.display.width,
            target.display.height,
        )
    };

    #[cfg(not(target_os = "macos"))]
    use screenshots::Screen;
    #[cfg(not(target_os = "macos"))]
    let screens = Screen::all().map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let displays = screens
        .iter()
        .map(|screen| CaptureDisplayBounds {
            id: screen.display_info.id,
            x: screen.display_info.x,
            y: screen.display_info.y,
            width: screen.display_info.width,
            height: screen.display_info.height,
            is_primary: screen.display_info.is_primary,
        })
        .collect::<Vec<_>>();
    #[cfg(not(target_os = "macos"))]
    let cursor = app
        .cursor_position()
        .ok()
        .map(|position| (position.x, position.y));
    #[cfg(not(target_os = "macos"))]
    let selected_id = select_capture_display_id(&displays, cursor).ok_or("no screen found")?;
    #[cfg(not(target_os = "macos"))]
    let screen = screens
        .iter()
        .find(|screen| screen.display_info.id == selected_id)
        .ok_or("no screen found")?;

    #[cfg(not(target_os = "macos"))]
    let sx = screen.display_info.x;
    #[cfg(not(target_os = "macos"))]
    let sy = screen.display_info.y;
    #[cfg(not(target_os = "macos"))]
    let sw = screen.display_info.width;
    #[cfg(not(target_os = "macos"))]
    let sh = screen.display_info.height;

    // Step 1: prepare geometry before capture so both success and error
    // paths can reuse the same overlay location.
    set_capture_window_bounds(win, sx, sy, sw, sh)?;
    prepare_capture_window_for_current_space(win)?;

    // A failed frame can be retried in the same workflow. Only a failure
    // to present the result (window, focus, dispatch) terminates the step.
    #[cfg(target_os = "macos")]
    let image = {
        let island = app
            .get_webview_window("island")
            .filter(|w| w.is_visible().unwrap_or(false));
        if let Some(window) = &island {
            run_on_main_thread_sync(window, |w| w.hide().map_err(|e| e.to_string()))?;
        }
        let result = capture_screen_b64(capture_bounds, || state.workflow_id() != request_id);
        // Restore only this instance, before presenting the selection overlay. The user
        // may have disabled the island during capture, including on the error path.
        if let Some(window) = island {
            let _ = run_on_main_thread_sync(&window, |w| {
                ns_window(w)?.orderFrontRegardless();
                Ok(())
            });
        }
        result
    };
    #[cfg(not(target_os = "macos"))]
    let image = (|| -> Result<String, String> {
        let frame = screen.capture().map_err(|e| e.to_string())?;
        let (w, h) = frame.dimensions();
        let rgba = RgbaImage::from_raw(w, h, frame.into_raw()).ok_or("截图像素数据无效")?;
        encode_image_jpeg(&rgba, w, 92).map(|(data, _, _)| data)
    })();

    run_on_main_thread_sync(win, move |win| {
        let state = win.state::<ScreenshotCaptureState>();
        state.publish_frame(request_id.as_deref(), image, |event| {
            show_capture_window(win)?;
            focus_capture_window(win)?;
            win.emit_to("screenshot", event, ())
                .map_err(|e| e.to_string())
        })
    })
}

#[cfg(test)]
mod tests {
    use super::{safe_artifact_component, select_capture_display_id, CaptureDisplayBounds};

    #[test]
    fn editor_converts_pixels_using_the_report_screen_scale() {
        let image = (2280, 1200);
        let work = (2560.0, 1440.0);
        assert_eq!(
            super::editor_size(image, work, 2.0).unwrap(),
            (1188.0, 744.0)
        );
        assert_eq!(
            super::editor_size(image, work, 1.0).unwrap(),
            (2328.0, 1344.0)
        );
    }

    #[test]
    fn editor_keeps_room_for_tools_without_exceeding_the_work_area() {
        let large = super::editor_size((7680, 4320), (1280.0, 700.0), 2.0).unwrap();
        assert!(large.0 >= 940.0 && large.0 <= 1240.0);
        assert_eq!(large.1, 660.0);
        let small = (800.0, 420.0);
        assert_eq!(super::editor_size((80, 50), small, 1.5).unwrap(), small);
        assert!(super::editor_size((0, 50), small, 1.0).is_err());
    }

    #[test]
    fn overlapping_captures_are_ignored_until_publication_finishes() {
        let state = super::ScreenshotCaptureState::default();
        let first = state.try_capture().unwrap();
        assert!(state.try_capture().is_none());
        drop(first);
        assert!(state.try_capture().is_some());
    }

    #[test]
    fn a_frame_published_before_subscription_can_be_claimed_only_once() {
        let state = super::ScreenshotCaptureState::default();
        state.publish_frame(None, Ok("early".into()), |_| Ok(())).unwrap();
        let frame = state.take_frame().unwrap();
        assert_eq!(frame.payload, "early");
        assert!(!frame.failed);
        assert!(state.take_frame().is_none());
        state.publish_frame(None, Err("retry".into()), |_| Ok(())).unwrap();
        assert!(state.take_frame().unwrap().failed);
        assert!(state.take_frame().is_none());
    }

    #[test]
    fn retry_preserves_workflow_and_discards_frames_after_cancellation() {
        let state = super::ScreenshotCaptureState::default();
        let (sender, mut receiver) = tokio::sync::oneshot::channel();
        *state.workflow_request.lock().unwrap() = Some(super::PendingWorkflowScreenshot {
            request: super::ScreenshotWorkflowRequest {
                request_id: "first".into(),
                copy_to_clipboard: false,
            },
            run_id: "run".into(),
            step_id: "step".into(),
            sender,
        });
        let mut events = Vec::new();
        for frame in [Err("retry".into()), Ok("captured".into())] {
            state
                .publish_frame(Some("first"), frame, |event| {
                    events.push(event.to_owned());
                    Ok(())
                })
                .unwrap();
            assert_eq!(state.workflow_id().as_deref(), Some("first"));
            assert_eq!(
                receiver.try_recv().unwrap_err(),
                tokio::sync::oneshot::error::TryRecvError::Empty
            );
        }
        assert_eq!(events, ["screenshot-error", "screenshot-ready"]);
        assert_eq!(state.take_frame().unwrap().payload, "captured");
        state
            .publish_frame(Some("other"), Ok("stale".into()), |_| {
                panic!("wrong workflow")
            })
            .unwrap();
        drop(receiver);
        state
            .publish_frame(Some("first"), Ok("late".into()), |_| panic!("cancelled"))
            .unwrap();
        state.workflow_request.lock().unwrap().take();
        state
            .publish_frame(Some("first"), Err("late".into()), |_| {
                panic!("timed out")
            })
            .unwrap();
        assert!(state.take_frame().is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn timeout_and_cancellation_reap_the_capture_process() {
        use std::time::Duration;
        for (cancelled, reason) in [(false, "超时"), (true, "取消")] {
            let mut child = std::process::Command::new("/bin/sleep")
                .arg("3")
                .spawn()
                .unwrap();
            let error =
                super::wait_for_capture(&mut child, Duration::from_millis(20), || cancelled)
                    .unwrap_err();
            assert!(error.contains(reason));
            assert!(!child.try_wait().unwrap().unwrap().success());
        }
    }

    fn displays() -> Vec<CaptureDisplayBounds> {
        vec![
            CaptureDisplayBounds {
                id: 1,
                x: 0,
                y: 0,
                width: 1728,
                height: 1117,
                is_primary: true,
            },
            CaptureDisplayBounds {
                id: 2,
                x: -1920,
                y: -140,
                width: 1920,
                height: 1080,
                is_primary: false,
            },
            CaptureDisplayBounds {
                id: 3,
                x: 1728,
                y: 120,
                width: 2560,
                height: 1440,
                is_primary: false,
            },
        ]
    }

    #[test]
    fn selects_display_containing_cursor_with_negative_coordinates() {
        assert_eq!(
            select_capture_display_id(&displays(), Some((-600.0, 400.0))),
            Some(2)
        );
        assert_eq!(
            select_capture_display_id(&displays(), Some((2200.0, 800.0))),
            Some(3)
        );
    }

    #[test]
    fn falls_back_to_primary_when_cursor_is_unavailable_or_outside() {
        assert_eq!(select_capture_display_id(&displays(), None), Some(1));
        assert_eq!(
            select_capture_display_id(&displays(), Some((9000.0, 9000.0))),
            Some(1)
        );
    }

    #[test]
    fn sanitizes_workflow_artifact_path_components() {
        assert_eq!(safe_artifact_component("run-1"), "run-1");
        assert_eq!(safe_artifact_component("../../private"), "______private");
        assert_eq!(safe_artifact_component(""), "unknown");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn formats_full_display_regions_for_screencapture() {
        assert_eq!(super::macos_capture_region(displays()[0]), "0,0,1728,1117");
        assert_eq!(
            super::macos_capture_region(displays()[1]),
            "-1920,-140,1920,1080"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn converts_core_graphics_display_y_to_appkit_window_y() {
        let test_displays = displays();
        assert_eq!(super::macos_window_y(test_displays[0], test_displays[0]), 0);
        assert_eq!(
            super::macos_window_y(test_displays[1], test_displays[0]),
            177
        );
        assert_eq!(
            super::macos_window_y(test_displays[2], test_displays[0]),
            -443
        );
    }
}

fn open_capture(app: tauri::AppHandle, toggle: bool) -> Result<(), String> {
    let state = app.state::<ScreenshotCaptureState>();
    let Some(permit) = state.try_capture() else {
        return Ok(()); // Ignore key repeat while the first frame is in flight.
    };
    let win = app
        .get_webview_window("screenshot")
        .ok_or("找不到截图窗口")?;
    if win.is_visible().map_err(|e| e.to_string())? {
        if toggle {
            if !end_workflow_request(
                &app,
                |_| true,
                "SCREENSHOT_CANCELLED: overlay closed".into(),
            ) {
                win.hide().map_err(|e| e.to_string())?;
                state.take_frame();
            }
            return Ok(());
        }
        // Keep the frozen frame and any edits on the original display. Only an
        // explicit recapture hides this overlay and chooses a fresh target.
        return focus_capture_window(&win);
    }
    let request_id = state.workflow_id();
    start_capture(app, win, permit, request_id);
    Ok(())
}

#[tauri::command]
pub fn toggle_screenshot_window(app: tauri::AppHandle) -> Result<(), String> {
    open_capture(app, true)
}

#[tauri::command]
pub fn show_screenshot_window(app: tauri::AppHandle) -> Result<(), String> {
    open_capture(app, false)
}

#[tauri::command]
pub fn show_screenshot_editor_window(
    app: tauri::AppHandle,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let state = app.state::<ScreenshotCaptureState>();
    let _permit = state.try_capture().ok_or("截图正在进行，请稍后再编辑")?;
    if state.workflow_id().is_some() {
        return Err("请先完成当前工作流截图".into());
    }
    let win = app
        .get_webview_window("screenshot")
        .ok_or("找不到截图编辑窗口")?;
    if win.is_visible().map_err(|e| e.to_string())? {
        return Err("请先完成或关闭当前截图，再编辑报告中的图片".into());
    }
    position_editor(&win, (width, height))?;
    win.show().map_err(|e| e.to_string())?;
    if let Err(error) = win.set_focus() {
        let _ = win.hide();
        return Err(error.to_string());
    }
    Ok(())
}

/// Only the screenshot overlay can claim a frame. Duplicate notifications are harmless.
#[tauri::command]
pub fn get_pending_screenshot(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, ScreenshotCaptureState>,
) -> Result<Option<PendingScreenshot>, String> {
    if window.label() != "screenshot" {
        return Err("此窗口无权读取截图".into());
    }
    Ok(state.take_frame())
}

/// Write base64-encoded image bytes to the given file path.
#[tauri::command]
pub fn screenshot_write_file(app: tauri::AppHandle, path: String, data: String) -> Result<(), String> {
    let bytes = BASE64.decode(&data).map_err(|e| e.to_string())?;
    fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    crate::filehub::generated(&app, &path, "截图");
    Ok(())
}

#[tauri::command]
pub fn get_active_screenshot_workflow_request(
    state: tauri::State<'_, ScreenshotCaptureState>,
) -> Option<ScreenshotWorkflowRequest> {
    state
        .workflow_request
        .lock()
        .unwrap()
        .as_ref()
        .map(|pending| pending.request.clone())
}

#[tauri::command]
pub fn complete_screenshot_workflow_capture(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenshotCaptureState>,
    request_id: String,
    data: String,
    width: u32,
    height: u32,
    copied_to_clipboard: bool,
    destination_path: Option<String>,
) -> Result<String, String> {
    if width == 0 || height == 0 {
        return Err("SCREENSHOT_CAPTURE_FAILED: image dimensions are empty".into());
    }
    let bytes = BASE64
        .decode(&data)
        .map_err(|error| format!("SCREENSHOT_CAPTURE_FAILED: {error}"))?;
    if bytes.is_empty() || bytes.len() > MAX_WORKFLOW_SCREENSHOT_BYTES {
        return Err(format!(
            "SCREENSHOT_CAPTURE_FAILED: image size must be between 1 and {MAX_WORKFLOW_SCREENSHOT_BYTES} bytes"
        ));
    }
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("SCREENSHOT_CAPTURE_FAILED: result is not a PNG image".into());
    }

    let (run_id, step_id) = {
        let slot = state.workflow_request.lock().unwrap();
        let pending = slot
            .as_ref()
            .ok_or_else(|| "SCREENSHOT_CANCELLED: no active workflow capture".to_string())?;
        if pending.request.request_id != request_id {
            return Err("SCREENSHOT_CANCELLED: screenshot request no longer matches".into());
        }
        (pending.run_id.clone(), pending.step_id.clone())
    };

    let user_selected_path = destination_path
        .filter(|path| !path.trim().is_empty())
        .map(std::path::PathBuf::from);
    let uses_managed_path = user_selected_path.is_none();
    let path = match user_selected_path {
        Some(path) => {
            fs::write(&path, &bytes)
                .map_err(|error| format!("SCREENSHOT_ARTIFACT_WRITE_FAILED: {error}"))?;
            path
        }
        None => {
            let path = workflow_artifact_path(&app, &run_id, &step_id, &request_id)?;
            let temporary_path = path.with_extension("png.tmp");
            fs::write(&temporary_path, &bytes)
                .map_err(|error| format!("SCREENSHOT_ARTIFACT_WRITE_FAILED: {error}"))?;
            fs::rename(&temporary_path, &path)
                .map_err(|error| format!("SCREENSHOT_ARTIFACT_WRITE_FAILED: {error}"))?;
            path
        }
    };

    let pending = {
        let mut slot = state.workflow_request.lock().unwrap();
        if slot
            .as_ref()
            .map(|pending| pending.request.request_id.as_str())
            != Some(request_id.as_str())
        {
            if uses_managed_path {
                let _ = fs::remove_file(&path);
            }
            return Err("SCREENSHOT_CANCELLED: screenshot request no longer matches".into());
        }
        slot.take()
    };
    let completion = ScreenshotWorkflowCompletion {
        path: path.to_string_lossy().into_owned(),
        width,
        height,
        copied_to_clipboard,
    };
    if let Some(pending) = pending {
        let _ = pending.sender.send(Ok(completion.clone()));
    }
    crate::filehub::generated(&app, &completion.path, "截图");
    Ok(completion.path)
}

#[tauri::command]
pub fn cancel_screenshot_workflow_capture(
    app: tauri::AppHandle,
    request_id: String,
) -> Result<(), String> {
    end_workflow_request(
        &app,
        |p| p.request.request_id == request_id,
        "SCREENSHOT_CANCELLED: cancelled by user".into(),
    );
    Ok(())
}

#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn create_pinned_screenshot_window(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenshotCaptureState>,
    data: String,
    width: u32,
    height: u32,
) -> Result<String, String> {
    if data.trim().is_empty() {
        return Err("pinned screenshot data is empty".to_string());
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis();
    let label = format!("screenshot-pin-{stamp}");
    state.pinned_images.lock().unwrap().insert(
        label.clone(),
        PinnedScreenshotPayload {
            data,
            width,
            height,
        },
    );

    let max_w = 920.0_f64;
    let max_h = 680.0_f64;
    let scale = (max_w / width.max(1) as f64)
        .min(max_h / height.max(1) as f64)
        .min(1.0);
    let win_w = (width as f64 * scale).round().max(160.0);
    let win_h = (height as f64 * scale).round().max(120.0);

    let win = WebviewWindowBuilder::new(
        &app,
        label.clone(),
        WebviewUrl::App("index.html?entry=screenshot-pin".into()),
    )
    .title("DevLauncher Pinned Screenshot")
    .inner_size(win_w, win_h)
    .min_inner_size(120.0, 80.0)
    .resizable(true)
    .decorations(false)
    .transparent(true)
    .shadow(true)
    .always_on_top(true)
    .visible_on_all_workspaces(true)
    .skip_taskbar(true)
    .visible(true)
    .build()
    .map_err(|e| e.to_string())?;

    let _ = win.set_focus();
    Ok(label)
}

#[tauri::command]
pub fn get_pinned_screenshot(
    state: tauri::State<'_, ScreenshotCaptureState>,
    label: String,
) -> Result<PinnedScreenshotPayload, String> {
    state
        .pinned_images
        .lock()
        .unwrap()
        .get(&label)
        .cloned()
        .ok_or_else(|| format!("pinned screenshot not found: {label}"))
}

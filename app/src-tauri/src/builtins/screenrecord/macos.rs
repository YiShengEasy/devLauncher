//! AVFoundation binds the screen input to a CGDirectDisplayID, not a screen
//! ordinal or a crop of the primary screen. No external encoder is required.
use super::{Display, Phase, ScreenRecordState, Session};
use core_foundation::{
    base::{kCFAllocatorDefault, TCFType},
    runloop::{kCFRunLoopDefaultMode, CFRunLoop},
    string::CFString,
    uuid::{CFUUIDCreateString, CFUUIDRef, CFUUID},
};
use core_graphics::display::CGDisplay;
use objc2::{
    class, define_class, extern_protocol, msg_send,
    rc::{autoreleasepool, Allocated, Retained},
    runtime::AnyObject,
    AnyThread, DefinedClass, MainThreadMarker,
};
use objc2_foundation::{NSArray, NSDictionary, NSError, NSObject, NSObjectProtocol, NSString};
use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::mpsc::{self, Receiver, RecvTimeoutError, Sender},
    time::{Duration, Instant},
};

#[link(name = "ColorSync", kind = "framework")]
extern "C" {
    fn CGDisplayCreateUUIDFromDisplayID(id: u32) -> CFUUIDRef;
}
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}
#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVMediaTypeVideo: &'static NSString;
}

// A replacement monitor can receive the old display's numeric ID. Include its
// ColorSync UUID and mirror state so stale selections cannot silently retarget.
fn key(display: CGDisplay) -> Option<String> {
    if !display.is_active() || !display.is_online() {
        return None;
    }
    unsafe {
        let raw = CGDisplayCreateUUIDFromDisplayID(display.id);
        if raw.is_null() {
            return None;
        }
        let uuid = CFUUID::wrap_under_create_rule(raw);
        let string = CFUUIDCreateString(kCFAllocatorDefault, uuid.as_concrete_TypeRef());
        if string.is_null() {
            return None;
        }
        let uuid = CFString::wrap_under_create_rule(string);
        Some(format!(
            "{}:{uuid}:{}",
            display.id,
            display.is_in_mirror_set()
        ))
    }
}

fn names() -> HashMap<u32, String> {
    let mut names = HashMap::new();
    // AppKit is main-thread only. Names are cosmetic, never used for routing.
    if MainThreadMarker::new().is_some() {
        unsafe {
            let screens: Retained<NSArray<AnyObject>> = msg_send![class!(NSScreen), screens];
            let number = NSString::from_str("NSScreenNumber");
            for i in 0..screens.count() {
                let screen = screens.objectAtIndex(i);
                let details: Retained<NSDictionary<NSString, AnyObject>> =
                    msg_send![&*screen, deviceDescription];
                if let Some(value) = details.objectForKey(&number) {
                    let id: u32 = msg_send![&*value, unsignedIntValue];
                    let name: Retained<NSString> = msg_send![&*screen, localizedName];
                    names.insert(id, name.to_string());
                }
            }
        }
    }
    names
}

fn active() -> Result<Vec<u32>, String> {
    CGDisplay::active_displays().map_err(|_| "无法读取系统显示器列表".into())
}

pub(super) fn displays() -> Result<Vec<Display>, String> {
    let mut names = names();
    let mut displays = vec![];
    for id in active()? {
        let display = CGDisplay::new(id);
        let Some(token) = key(display) else { continue };
        let bounds = display.bounds();
        let (width, height) = display
            .display_mode()
            .map(|mode| (mode.pixel_width(), mode.pixel_height()))
            .unwrap_or_else(|| (display.pixels_wide(), display.pixels_high()));
        let name = names.remove(&id).unwrap_or_else(|| {
            if display.is_builtin() {
                "内建显示器".into()
            } else {
                format!("外接显示器 {id}")
            }
        });
        displays.push(Display {
            id: token,
            name,
            primary: display.is_main(),
            x: bounds.origin.x.round() as i32,
            y: bounds.origin.y.round() as i32,
            layout_width: bounds.size.width.round() as u32,
            layout_height: bounds.size.height.round() as u32,
            width: width as u32,
            height: height as u32,
        });
    }
    displays.sort_by_key(|d| (!d.primary, d.x, d.y));
    Ok(displays)
}

fn selected(token: &str) -> Result<CGDisplay, String> {
    active()?
        .into_iter()
        .map(CGDisplay::new)
        .find(|&d| key(d).as_deref() == Some(token))
        .ok_or_else(|| "所选显示器已断开或发生变化，请重新选择".into())
}

#[derive(Debug)]
enum Event {
    Started,
    Finished(Option<String>),
}

extern_protocol!(
    unsafe trait AVCaptureFileOutputRecordingDelegate: NSObjectProtocol {}
);

// AVFoundation delivers file callbacks on arbitrary threads. Only send the
// result to the owner thread, never touch a window or a capture object here.
define_class!(
    #[unsafe(super = NSObject)]
    #[name = "DevLauncherScreenRecordingDelegate"]
    #[ivars = Sender<Event>]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl AVCaptureFileOutputRecordingDelegate for Delegate {
        #[unsafe(method(captureOutput:didStartRecordingToOutputFileAtURL:fromConnections:))]
        fn started(&self, _output: &AnyObject, _url: &AnyObject, _connections: &AnyObject) {
            let _ = self.ivars().send(Event::Started);
        }

        #[unsafe(method(captureOutput:didFinishRecordingToOutputFileAtURL:fromConnections:error:))]
        fn finished(&self, _output: &AnyObject, _url: &AnyObject, _connections: &AnyObject,
                    error: Option<&NSError>) {
            let error = error.map(|e| format!("录制中断：{}", e.localizedDescription()));
            let _ = self.ivars().send(Event::Finished(error));
        }
    }
);

fn delegate() -> (Retained<Delegate>, Receiver<Event>) {
    let (tx, rx) = mpsc::channel();
    let allocated = Delegate::alloc().set_ivars(tx);
    (unsafe { msg_send![super(allocated), init] }, rx)
}

fn file_url(path: &Path) -> Result<Retained<AnyObject>, String> {
    let path = NSString::from_str(path.to_str().ok_or("影片目录不是有效的 UTF-8 路径")?);
    Ok(unsafe { msg_send![class!(NSURL), fileURLWithPath: &*path] })
}

fn verify_movie(path: &Path) -> Result<(), String> {
    if !fs::metadata(path).is_ok_and(|file| file.is_file() && file.len() > 0) {
        return Err("录屏文件未写入，请检查影片目录权限和可用空间".into());
    }
    let url = file_url(path)?;
    // Read the finalized local asset on the worker, never on the UI thread.
    unsafe {
        let asset: Retained<AnyObject> = msg_send![class!(AVAsset), assetWithURL: &*url];
        let tracks: Retained<NSArray<AnyObject>> =
            msg_send![&*asset, tracksWithMediaType: AVMediaTypeVideo];
        let playable: bool = msg_send![&*asset, isPlayable];
        if !playable || tracks.count() == 0 {
            return Err("未能生成可播放的视频，请重试".into());
        }
    }
    Ok(())
}

struct Capture {
    session: Retained<AnyObject>,
    output: Retained<AnyObject>,
}

impl Capture {
    fn new(display: CGDisplay) -> Result<Self, String> {
        Self::with_input(display, |_| {})
    }

    fn with_input(display: CGDisplay, configure: impl FnOnce(&AnyObject)) -> Result<Self, String> {
        // All selectors below follow AVCaptureInput.h / AVCaptureSession.h.
        // Never fall back to the default initializer: it captures the main display.
        unsafe {
            let allocated: Allocated<AnyObject> = msg_send![class!(AVCaptureScreenInput), alloc];
            let input: Option<Retained<AnyObject>> =
                msg_send![allocated, initWithDisplayID: display.id];
            let input = input.ok_or("无法录制所选显示器，请检查连接和录屏权限")?;
            configure(&input);
            let session: Retained<AnyObject> = msg_send![class!(AVCaptureSession), new];
            let output: Retained<AnyObject> = msg_send![class!(AVCaptureMovieFileOutput), new];
            let can_add: bool = msg_send![&*session, canAddInput: &*input];
            if !can_add {
                return Err("系统无法采集所选显示器".into());
            }
            let _: () = msg_send![&*session, addInput: &*input];
            let can_add: bool = msg_send![&*session, canAddOutput: &*output];
            if !can_add {
                return Err("系统无法创建视频输出".into());
            }
            let _: () = msg_send![&*session, addOutput: &*output];
            let video: Option<Retained<AnyObject>> =
                msg_send![&*output, connectionWithMediaType: AVMediaTypeVideo];
            if video.is_none() {
                return Err("系统未能连接所选屏幕与视频输出".into());
            }
            let _: () = msg_send![&*session, startRunning];
            let running: bool = msg_send![&*session, isRunning];
            if !running {
                return Err("无法启动录屏，请检查所选屏幕和系统录屏权限".into());
            }
            Ok(Self { session, output })
        }
    }

    fn write(&self, url: &AnyObject, delegate: &Delegate) {
        unsafe {
            let _: () = msg_send![&*self.output, startRecordingToOutputFileURL: url,
                                                    recordingDelegate: delegate];
        }
    }

    fn stop(&self) {
        unsafe {
            let _: () = msg_send![&*self.output, stopRecording];
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        unsafe {
            let _: () = msg_send![&*self.session, stopRunning];
        }
    }
}

fn monitor(
    app: &tauri::AppHandle,
    state: &ScreenRecordState,
    capture: &Capture,
    events: &Receiver<Event>,
    display: CGDisplay,
    token: &str,
) -> Result<Option<String>, String> {
    let requested = Instant::now();
    let mut stopping = None::<Instant>;
    let mut warning = None;
    loop {
        match events.recv_timeout(Duration::from_millis(150)) {
            Ok(Event::Started) => {
                state.update(app, Session::recording);
            }
            Ok(Event::Finished(error)) => return Ok(error.or(warning)),
            Err(RecvTimeoutError::Disconnected) => return Err("录屏组件连接已中断".into()),
            Err(RecvTimeoutError::Timeout) => {}
        }
        if let Some(stop) = stopping {
            if stop.elapsed() > Duration::from_secs(10) {
                return Err("等待系统保存视频超时，请检查影片目录和可用空间".into());
            }
            continue;
        }
        let phase = state.lock().status.phase;
        if key(display).as_deref() != Some(token) {
            warning = Some("所选显示器已断开或发生变化，录屏已停止".into());
        } else if phase == Phase::Starting && requested.elapsed() > Duration::from_secs(12) {
            warning = Some("等待录屏首帧超时，请检查权限和显示器".into());
        }
        if warning.is_some() || phase == Phase::Stopping {
            state.update(app, Session::stop);
            capture.stop();
            stopping = Some(Instant::now());
        }
    }
}

pub(super) fn record(
    app: &tauri::AppHandle,
    state: &ScreenRecordState,
    token: &str,
    directory: &Path,
) -> Result<(String, Option<String>), String> {
    let display = selected(token)?;
    if !unsafe { CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() } {
        return Err("请在系统设置「隐私与安全性 → 屏幕与系统音频录制」允许 DevLauncher 录屏，必要时重新打开应用".into());
    }
    fs::create_dir_all(directory).map_err(|e| format!("无法创建录屏目录：{e}"))?;
    let stamp = chrono::Local::now().format("%Y-%m-%d %H.%M.%S");
    let path = directory.join(format!(
        "DevLauncher {stamp}-{:08x}.mov",
        rand::random::<u32>()
    ));
    autoreleasepool(|_| {
        if state.lock().status.phase == Phase::Stopping {
            return Err("已取消录屏".into());
        }
        let url = file_url(&path)?;
        let (delegate, events) = delegate();
        // Revalidate after the user returns from any system permission prompt.
        let capture = Capture::new(selected(token)?)?;
        if state.lock().status.phase == Phase::Stopping {
            return Err("已取消录屏".into());
        }
        capture.write(&url, &delegate);
        let warning = monitor(app, state, &capture, &events, display, token)?;
        drop(capture);
        if let Err(error) = verify_movie(&path) {
            return Err(warning.unwrap_or(error));
        }
        Ok((path.to_string_lossy().into_owned(), warning))
    })
}

pub(super) fn wait_for_shutdown(state: &ScreenRecordState) {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(12) && state.lock().active() {
        // Allow queued system completion handlers to flush the MOV before exit.
        if MainThreadMarker::new().is_some() {
            CFRunLoop::run_in_mode(
                unsafe { kCFRunLoopDefaultMode },
                Duration::from_millis(25),
                true,
            );
        } else {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

#[cfg(feature = "capture-smoke")]
mod smoke;
#[cfg(feature = "capture-smoke")]
pub use smoke::record_test_pattern;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recording_selectors_exist_without_starting_capture() {
        use objc2::sel;
        assert!(class!(AVCaptureScreenInput)
            .instance_method(sel!(initWithDisplayID:))
            .is_some());
        assert!(class!(AVCaptureMovieFileOutput)
            .instance_method(sel!(startRecordingToOutputFileURL:recordingDelegate:))
            .is_some());
        assert!(class!(AVCaptureMovieFileOutput)
            .instance_method(sel!(stopRecording))
            .is_some());
    }

    #[test]
    #[ignore = "Requires an active macOS desktop. Queries display metadata only."]
    fn current_display_tokens_round_trip_without_reading_pixels() {
        let available = displays().unwrap();
        assert!(!available.is_empty());
        let mut ids = std::collections::HashSet::new();
        for item in &available {
            let display = selected(&item.id).unwrap();
            assert!(ids.insert(display.id));
            assert_eq!(display.is_main(), item.primary);
            assert!(item.width > 0 && item.height > 0);
            assert_eq!(
                item.layout_width,
                display.bounds().size.width.round() as u32
            );
            assert_eq!(
                item.layout_height,
                display.bounds().size.height.round() as u32
            );
            assert!(selected(&format!("{}-stale", item.id)).is_err());
        }
        assert_eq!(ids.len(), active().unwrap().len());
    }

    #[test]
    fn delegate_reports_start_and_finish_without_capturing_a_screen() {
        autoreleasepool(|_| {
            let (delegate, events) = delegate();
            let dummy = NSObject::new();
            unsafe {
                let _: () = msg_send![&*delegate, captureOutput: &*dummy,
                    didStartRecordingToOutputFileAtURL: &*dummy, fromConnections: &*dummy];
                let _: () = msg_send![&*delegate, captureOutput: &*dummy,
                    didFinishRecordingToOutputFileAtURL: &*dummy, fromConnections: &*dummy,
                    error: None::<&NSError>];
            }
            assert!(matches!(events.try_recv(), Ok(Event::Started)));
            assert!(matches!(events.try_recv(), Ok(Event::Finished(None))));
        });
    }

    #[test]
    fn rejects_empty_and_broken_movies() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("broken.mov");
        fs::write(&path, []).unwrap();
        assert!(verify_movie(&path).is_err());
        fs::write(&path, b"invalid").unwrap();
        autoreleasepool(|_| assert!(verify_movie(&path).is_err()));
    }

    #[test]
    #[ignore = "Uses test-only ffmpeg to generate a synthetic movie without desktop capture"]
    fn synthetic_movie_is_playable() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("合成画面.mov");
        let result = std::process::Command::new("ffmpeg")
            .args([
                "-nostdin",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x240:rate=15:duration=1",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&path)
            .status()
            .unwrap();
        assert!(result.success());
        autoreleasepool(|_| verify_movie(&path)).unwrap();
    }
}

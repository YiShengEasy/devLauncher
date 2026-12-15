//! One foreground-independent screen recording per app. Only the worker owns
//! native capture objects. Closing or reopening the panel never starts a capture.
use serde::Serialize;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;
use tauri::{Emitter, Manager};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(all(target_os = "macos", feature = "capture-smoke"))]
pub use macos::record_test_pattern;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    id: String,
    name: String,
    primary: bool,
    x: i32,
    y: i32,
    layout_width: u32,
    layout_height: u32,
    width: u32,
    height: u32,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Idle,
    Starting,
    Recording,
    Stopping,
    Saved,
    Error,
    Unsupported,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordStatus {
    phase: Phase,
    display_id: Option<String>,
    elapsed_ms: u64,
    path: Option<String>,
    error: Option<String>,
}

struct Session {
    status: RecordStatus,
    started: Option<Instant>,
    exiting: bool,
}

impl Default for Session {
    fn default() -> Self {
        let supported = cfg!(target_os = "macos");
        Self {
            status: RecordStatus {
                phase: if supported {
                    Phase::Idle
                } else {
                    Phase::Unsupported
                },
                display_id: None,
                elapsed_ms: 0,
                path: None,
                error: (!supported).then(|| "当前平台暂不支持录屏".into()),
            },
            started: None,
            exiting: false,
        }
    }
}

impl Session {
    fn active(&self) -> bool {
        matches!(
            self.status.phase,
            Phase::Starting | Phase::Recording | Phase::Stopping
        )
    }

    fn snapshot(&self) -> RecordStatus {
        let mut status = self.status.clone();
        if let Some(started) = self.started {
            status.elapsed_ms = started.elapsed().as_millis() as u64;
        }
        status
    }

    #[cfg(any(target_os = "macos", test))]
    fn begin(&mut self, display_id: String) -> Result<RecordStatus, String> {
        if self.exiting {
            return Err("应用正在退出".into());
        }
        if self.active() {
            return Err("已有录屏正在进行或保存中".into());
        }
        self.status = RecordStatus {
            phase: Phase::Starting,
            display_id: Some(display_id),
            elapsed_ms: 0,
            path: None,
            error: None,
        };
        Ok(self.snapshot())
    }

    #[cfg(any(target_os = "macos", test))]
    fn recording(&mut self) {
        // A late native callback must not undo a stop during initialization.
        if self.status.phase == Phase::Starting {
            self.started = Some(Instant::now());
            self.status.phase = Phase::Recording;
        }
    }

    fn stop(&mut self) {
        if self.active() {
            self.status.elapsed_ms = self.snapshot().elapsed_ms;
            self.started = None;
            self.status.phase = Phase::Stopping;
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn finish(&mut self, path: Option<String>, error: Option<String>) {
        self.stop();
        self.status.phase = if error.is_some() {
            Phase::Error
        } else {
            Phase::Saved
        };
        self.status.path = path;
        self.status.error = error;
    }
}

#[derive(Clone, Default)]
pub struct ScreenRecordState(Arc<Mutex<Session>>);

impl ScreenRecordState {
    fn lock(&self) -> MutexGuard<'_, Session> {
        self.0.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    fn update(&self, app: &tauri::AppHandle, change: impl FnOnce(&mut Session)) -> RecordStatus {
        let mut session = self.lock();
        let previous = session.status.phase;
        change(&mut session);
        let status = session.snapshot();
        let emit = previous != status.phase && !session.exiting;
        drop(session);
        if emit {
            let _ = app.emit("screenrecord-status", &status);
        }
        status
    }
}

#[tauri::command]
pub fn screenrecord_displays() -> Result<Vec<Display>, String> {
    #[cfg(target_os = "macos")]
    return macos::displays();
    #[cfg(not(target_os = "macos"))]
    Ok(vec![])
}

#[tauri::command]
pub fn screenrecord_status(state: tauri::State<'_, ScreenRecordState>) -> RecordStatus {
    state.lock().snapshot()
}

#[tauri::command]
pub fn screenrecord_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenRecordState>,
    display_id: String,
) -> Result<RecordStatus, String> {
    #[cfg(target_os = "macos")]
    {
        let directory = app
            .path()
            .video_dir()
            .map_err(|e| format!("无法定位影片目录：{e}"))?
            .join("DevLauncher");
        let worker = state.inner().clone();
        let initial = state.lock().begin(display_id.clone())?;
        let _ = app.emit("screenrecord-status", &initial);
        let handle = app.clone();
        let spawn = std::thread::Builder::new()
            .name("screen-record".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    macos::record(&handle, &worker, &display_id, &directory)
                }));
                if let Ok(Ok((path, _))) = &result {
                    crate::filehub::generated(&handle, path, "录屏");
                }
                worker.update(&handle, |session| match result {
                    Ok(Ok((path, warning))) => session.finish(Some(path), warning),
                    Ok(Err(error)) => session.finish(None, Some(error)),
                    Err(_) => session.finish(None, Some("系统录屏组件异常，请重试".into())),
                });
            });
        if let Err(error) = spawn {
            let message = format!("无法创建录屏任务：{error}");
            state.update(&app, |session| session.finish(None, Some(message.clone())));
            return Err(message);
        }
        Ok(initial)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, state, display_id);
        Err("当前平台暂不支持录屏".into())
    }
}

#[tauri::command]
pub fn screenrecord_stop(
    app: tauri::AppHandle,
    state: tauri::State<'_, ScreenRecordState>,
) -> RecordStatus {
    state.update(&app, Session::stop)
}

pub fn stop_from_tray(app: &tauri::AppHandle) {
    app.state::<ScreenRecordState>().update(app, Session::stop);
}

pub fn shutdown(state: &ScreenRecordState) {
    {
        let mut session = state.lock();
        session.exiting = true;
        session.stop();
    }
    #[cfg(target_os = "macos")]
    macos::wait_for_shutdown(state);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_while_starting_cannot_be_reversed_by_a_late_callback() {
        let mut session = Session::default();
        session.begin("secondary".into()).unwrap();
        assert!(session.begin("main".into()).is_err());
        session.stop();
        session.recording();
        assert_eq!(session.snapshot().phase, Phase::Stopping);
        assert!(session.begin("main".into()).is_err());
        session.finish(None, Some("已取消".into()));
        assert_eq!(session.snapshot().phase, Phase::Error);
        let fresh = session.begin("main".into()).unwrap();
        assert!(fresh.error.is_none() && fresh.path.is_none());
        assert_eq!(fresh.display_id.as_deref(), Some("main"));
    }

    #[test]
    fn stop_freezes_elapsed_and_save_is_only_reported_after_finalization() {
        let mut session = Session::default();
        session.begin("screen".into()).unwrap();
        session.recording();
        session.started = Some(Instant::now() - std::time::Duration::from_secs(5));
        session.stop();
        let stopped = session.snapshot();
        assert_eq!(stopped.phase, Phase::Stopping);
        assert!(stopped.elapsed_ms >= 5000 && stopped.path.is_none());
        session.finish(Some("movie.mov".into()), None);
        session.stop();
        let json = serde_json::to_value(session.snapshot()).unwrap();
        assert_eq!(json["phase"], "saved");
        assert_eq!(json["displayId"], "screen");
        assert_eq!(json["elapsedMs"], stopped.elapsed_ms);
        assert_eq!(json["path"], "movie.mov");
        assert!(json["error"].is_null());
    }
}

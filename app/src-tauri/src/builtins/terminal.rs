use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use portable_pty::{native_pty_system, Child, CommandBuilder, PtySize};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

use crate::platform::{current_platform, default_shell_spec, shell_run_spec};

/// Safety: portable-pty's concrete MasterPty implementations
/// (ConPtyMaster on Windows, UnixMasterPty on Unix) use thread-safe
/// OS handles (HANDLE / fd) and are safe to move across threads.
struct SendableMaster(Box<dyn portable_pty::MasterPty>);
unsafe impl Send for SendableMaster {}
unsafe impl Sync for SendableMaster {}

pub struct PtySession {
    writer: Box<dyn Write + Send>,
    master: SendableMaster,
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
}

pub struct TerminalState {
    pub sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    outputs: Arc<Mutex<HashMap<String, Arc<Mutex<Vec<u8>>>>>>,
    // Only the standalone terminal consumes this queue. Workflow and task PTYs
    // are independent, even while the terminal webview is still loading.
    pending: Mutex<VecDeque<PendingCommand>>,
}

#[derive(Clone)]
struct PendingCommand {
    text: Arc<str>,
    cwd: Option<PathBuf>,
}

impl From<&str> for PendingCommand {
    fn from(text: &str) -> Self {
        Self { text: text.into(), cwd: None }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalDataChunk {
    offset: usize,
    data: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshot {
    data: String,
    offset: usize,
    active: bool,
}

const MAX_OUTPUT_SNAPSHOTS: usize = 64;

pub fn setup(app: &mut tauri::App) {
    app.manage(TerminalState {
        sessions: Arc::new(Mutex::new(HashMap::new())),
        outputs: Arc::new(Mutex::new(HashMap::new())),
        pending: Mutex::new(VecDeque::new()),
    });
}

/// Spawn a PTY process and begin streaming its output as Tauri events.
#[tauri::command]
pub fn terminal_spawn(
    app: tauri::AppHandle,
    session_id: String,
    cmd: String,
    args: Vec<String>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    state: tauri::State<'_, TerminalState>,
) -> Result<(), String> {
    let cwd = resolve_terminal_cwd(cwd)?;
    spawn_pty_process_in_dir(
        app,
        &state,
        session_id,
        cmd,
        args,
        cols,
        rows,
        cwd.as_deref(),
    )
    .map(|_| ())
}

pub fn spawn_pty_process(
    app: tauri::AppHandle,
    state: &TerminalState,
    session_id: String,
    cmd: String,
    args: Vec<String>,
    cols: u16,
    rows: u16,
) -> Result<
    (
        Box<dyn Child + Send + Sync>,
        Arc<Mutex<Vec<u8>>>,
        Receiver<()>,
    ),
    String,
> {
    spawn_pty_process_in_dir(app, state, session_id, cmd, args, cols, rows, None)
}

fn resolve_terminal_cwd(cwd: Option<String>) -> Result<Option<PathBuf>, String> {
    let Some(cwd) = cwd.filter(|value| !value.trim().is_empty()) else {
        return Ok(None);
    };
    let path = PathBuf::from(cwd)
        .canonicalize()
        .map_err(|error| format!("终端工作目录不存在：{error}"))?;
    if !path.is_dir() {
        return Err("终端工作路径不是目录".to_string());
    }
    Ok(Some(path))
}

fn spawn_pty_process_in_dir(
    app: tauri::AppHandle,
    state: &TerminalState,
    session_id: String,
    cmd: String,
    args: Vec<String>,
    cols: u16,
    rows: u16,
    cwd: Option<&Path>,
) -> Result<
    (
        Box<dyn Child + Send + Sync>,
        Arc<Mutex<Vec<u8>>>,
        Receiver<()>,
    ),
    String,
> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    let mut cb = CommandBuilder::new(&cmd);
    for arg in &args {
        cb.arg(arg);
    }
    if let Some(cwd) = cwd {
        cb.cwd(cwd);
    }

    let child = pair.slave.spawn_command(cb).map_err(|e| e.to_string())?;
    let killer = child.clone_killer();
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let output = Arc::new(Mutex::new(Vec::new()));
    let (reader_done_tx, reader_done_rx) = mpsc::channel();

    {
        let mut sessions = state.sessions.lock().unwrap();
        sessions.insert(
            session_id.clone(),
            PtySession {
                writer,
                master: SendableMaster(pair.master),
                killer,
            },
        );
    }
    {
        let mut outputs = state.outputs.lock().unwrap();
        if outputs.len() >= MAX_OUTPUT_SNAPSHOTS {
            if let Some(oldest) = outputs.keys().next().cloned() {
                outputs.remove(&oldest);
            }
        }
        outputs.insert(session_id.clone(), output.clone());
    }

    let sid = session_id.clone();
    let captured = output.clone();
    let sessions = state.sessions.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => {
                    let _ = sessions.lock().map(|mut sessions| sessions.remove(&sid));
                    let _ = app.emit(&format!("terminal-exit-{}", sid), ());
                    break;
                }
                Ok(n) => {
                    let b64 = BASE64.encode(&buf[..n]);
                    if let Ok(mut output) = captured.lock() {
                        let offset = output.len();
                        output.extend_from_slice(&buf[..n]);
                        let _ = app.emit(&format!("terminal-data-{}", sid), b64.clone());
                        let _ = app.emit(
                            &format!("terminal-data-v2-{}", sid),
                            TerminalDataChunk { offset, data: b64 },
                        );
                    }
                }
            }
        }
        let _ = reader_done_tx.send(());
    });

    Ok((child, output, reader_done_rx))
}

pub fn remove_pty_session(state: &TerminalState, session_id: &str) {
    let _ = state.sessions.lock().map(|mut sessions| {
        sessions.remove(session_id);
    });
}

#[tauri::command]
pub fn terminal_snapshot(
    session_id: String,
    state: tauri::State<'_, TerminalState>,
) -> Result<TerminalSnapshot, String> {
    let output = state
        .outputs
        .lock()
        .map_err(|_| "terminal output lock poisoned".to_string())?
        .get(&session_id)
        .cloned()
        .ok_or_else(|| "terminal session output not found".to_string())?;
    let bytes = output
        .lock()
        .map_err(|_| "terminal session output lock poisoned".to_string())?;
    let active = state
        .sessions
        .lock()
        .map_err(|_| "terminal session lock poisoned".to_string())?
        .contains_key(&session_id);
    Ok(TerminalSnapshot {
        data: BASE64.encode(bytes.as_slice()),
        offset: bytes.len(),
        active,
    })
}

fn find_terminal_output(
    state: &TerminalState,
    session_id: &str,
) -> Result<Arc<Mutex<Vec<u8>>>, String> {
    state
        .outputs
        .lock()
        .map_err(|_| "terminal output lock poisoned".to_string())?
        .get(session_id)
        .cloned()
        .ok_or_else(|| "terminal session output not found".to_string())
}

fn with_cleared_terminal_output<T>(
    state: &TerminalState,
    session_id: &str,
    after_clear: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let output = find_terminal_output(state, session_id)?;
    let mut bytes = output
        .lock()
        .map_err(|_| "terminal session output lock poisoned".to_string())?;
    bytes.clear();
    let result = after_clear();
    drop(bytes);
    result
}

/// Clear one terminal's retained output without stopping its PTY process.
#[tauri::command]
pub fn terminal_clear(
    app: tauri::AppHandle,
    session_id: String,
    state: tauri::State<'_, TerminalState>,
) -> Result<(), String> {
    with_cleared_terminal_output(&state, &session_id, || {
        app.emit(&format!("terminal-clear-{session_id}"), ())
            .map_err(|error| error.to_string())
    })
}

/// Send raw bytes (base64-encoded) to the PTY's stdin.
#[tauri::command]
pub fn terminal_write(
    session_id: String,
    data: String,
    state: tauri::State<'_, TerminalState>,
) -> Result<(), String> {
    let bytes = BASE64.decode(&data).map_err(|e| e.to_string())?;
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| "terminal session lock poisoned".to_string())?;
    let session = sessions
        .get_mut(&session_id)
        .ok_or_else(|| "terminal session not found".to_string())?;
    session
        .writer
        .write_all(&bytes)
        .map_err(|e| e.to_string())?;
    session.writer.flush().map_err(|e| e.to_string())?;
    Ok(())
}

/// Notify the PTY of a terminal resize.
#[tauri::command]
pub fn terminal_resize(
    session_id: String,
    cols: u16,
    rows: u16,
    state: tauri::State<'_, TerminalState>,
) -> Result<(), String> {
    let sessions = state.sessions.lock().unwrap();
    if let Some(s) = sessions.get(&session_id) {
        s.master
            .0
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Kill a PTY session and release its resources.
pub fn kill_workflow_sessions(state: &TerminalState, run_id: &str) -> Result<(), String> {
    let prefix = format!("workflow-{run_id}-");
    let mut sessions = state.sessions.lock().map_err(|_| "terminal session lock poisoned".to_string())?;
    let ids: Vec<String> = sessions.keys().filter(|id| id.starts_with(&prefix)).cloned().collect();
    let mut errors = Vec::new();
    for id in ids {
        if let Some(session) = sessions.get_mut(&id) {
            match session.killer.kill() {
                Ok(()) => { sessions.remove(&id); }
                Err(error) => errors.push(format!("{id}: {error}")),
            }
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("\n")) }
}

#[tauri::command]
pub fn terminal_kill(
    session_id: String,
    state: tauri::State<'_, TerminalState>,
) -> Result<(), String> {
    let session = state
        .sessions
        .lock()
        .map_err(|_| "terminal session lock poisoned".to_string())?
        .remove(&session_id);
    if let Some(mut session) = session {
        session.killer.kill().map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) fn stage_terminal_command(
    app: &tauri::AppHandle,
    state: &TerminalState,
    command: String,
) -> Result<(), String> {
    stage_terminal_command_in_dir(app, state, command, None)
}

pub(crate) fn stage_terminal_command_in_dir(
    app: &tauri::AppHandle,
    state: &TerminalState,
    command: String,
    cwd: Option<PathBuf>,
) -> Result<(), String> {
    // Stage BEFORE creating the view: the initial handshake can finish before
    // show/focus returns. Do not hold a mutex across any native window call.
    let item = PendingCommand { text: command.into(), cwd };
    state.pending.lock().map_err(|e| e.to_string())?.push_back(item.clone());
    let result = super::open_tool(app, "terminal", false).and_then(|()| {
        // Only send a wake-up. The script itself stays in the native FIFO.
        app.emit_to("terminal", "terminal-commands-ready", ())
            .map_err(|e| e.to_string())
    });
    if let Err(error) = result {
        let mut queue = state.pending.lock().map_err(|e| e.to_string())?;
        // A concurrent mount may already have accepted this command. If it
        // hasn't, withdraw this exact submission (even for duplicate text).
        if withdraw(&mut queue, &item) {
            return Err(error);
        }
    }
    Ok(())
}

fn withdraw(queue: &mut VecDeque<PendingCommand>, item: &PendingCommand) -> bool {
    queue.iter().position(|other| Arc::ptr_eq(&other.text, &item.text))
        .and_then(|i| queue.remove(i)).is_some()
}

#[tauri::command(async)]
pub fn terminal_run(
    app: tauri::AppHandle,
    cmd: String,
    state: tauri::State<'_, TerminalState>,
) -> Result<(), String> {
    stage_terminal_command(&app, &state, cmd)
}

#[tauri::command]
pub fn terminal_take_pending_cmd(state: tauri::State<'_, TerminalState>) -> Option<String> {
    state.pending.lock().ok()?.pop_front().map(|item| item.text.to_string())
}

fn deliver_pending(
    queue: &mut VecDeque<PendingCommand>,
    active: bool,
    spawn: impl FnOnce(Option<&str>, Option<&Path>) -> Result<(), String>,
    mut write: impl FnMut(&str) -> Result<(), String>,
) -> Result<(), String> {
    // Keep the cold command until the PTY accepts the spawn. Repeated wakeups
    // see the existing session and cannot send that first command a second time.
    if !active {
        let first = queue.front();
        spawn(first.map(|item| &*item.text), first.and_then(|item| item.cwd.as_deref()))?;
        queue.pop_front();
    }
    while let Some(command) = queue.front() {
        write(&command.text)?;
        queue.pop_front();
    }
    Ok(())
}

#[tauri::command]
pub async fn terminal_ready(
    window: tauri::WebviewWindow,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if window.label() != "terminal" || !session_id.starts_with("console-") {
        return Err("终端会话不匹配".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<TerminalState>();
        let mut queue = state.pending.lock().map_err(|e| e.to_string())?;
        let active = state.sessions.lock().map_err(|e| e.to_string())?.contains_key(&session_id);
        deliver_pending(
            &mut queue,
            active,
            |first, cwd| {
                let platform = current_platform();
                let spec = match first {
                    Some(command) => shell_run_spec(platform, command),
                    None => default_shell_spec(platform),
                };
                spawn_pty_process_in_dir(
                    app.clone(), &state, session_id.clone(), spec.program, spec.args, cols, rows, cwd,
                ).map(|_| ())
            },
            |command| {
                let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
                let session = sessions.get_mut(&session_id).ok_or("终端已退出")?;
                session.writer.write_all(format!("{command}\r").as_bytes()).map_err(|e| e.to_string())?;
                session.writer.flush().map_err(|e| e.to_string())
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(async)]
pub fn toggle_terminal_window(app: tauri::AppHandle) -> Result<(), String> {
    super::open_tool(&app, "terminal", true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_window_open_withdraws_only_its_own_pending_submission() {
        let first: PendingCommand = "same".into();
        let second: PendingCommand = "same".into();
        let mut pending = VecDeque::from([first.clone(), second.clone()]);
        assert!(withdraw(&mut pending, &second));
        assert!(Arc::ptr_eq(&pending.pop_front().unwrap().text, &first.text));
        assert!(!withdraw(&mut pending, &first));
    }

    #[test]
    fn console_delivers_cold_and_warm_commands_once_in_order() {
        let first = PendingCommand { text: "first".into(), cwd: Some("scripts".into()) };
        let mut pending = VecDeque::from([first, "second".into(), "second".into()]);
        let mut sends = Vec::new();
        deliver_pending(
            &mut pending,
            false,
            |first, cwd| {
                assert_eq!(first, Some("first"));
                assert_eq!(cwd, Some(Path::new("scripts")));
                Ok(())
            },
            |next| {
                sends.push(next.to_owned());
                Ok(())
            },
        ).unwrap();
        assert_eq!(sends, ["second", "second"]);
        assert!(pending.is_empty());
        deliver_pending(&mut pending, true, |_, _| panic!(), |_| panic!()).unwrap();
        pending.push_back("third".into());
        deliver_pending(&mut pending, true, |_, _| panic!(), |next| {
            assert_eq!(next, "third");
            Ok(())
        }).unwrap();
        assert!(pending.is_empty());
    }

    #[test]
    fn console_manual_open_has_no_command_and_failed_spawn_can_retry() {
        let mut pending = VecDeque::new();
        deliver_pending(&mut pending, false, |first, cwd| {
            assert!(first.is_none());
            assert!(cwd.is_none());
            Ok(())
        }, |_| panic!()).unwrap();
        pending.push_back("one".into());
        pending.push_back("two".into());
        let failed = deliver_pending(&mut pending, false, |_, _| Err("spawn".into()), |_| panic!());
        assert!(failed.is_err());
        assert_eq!(pending.len(), 2);
        let failed = deliver_pending(&mut pending, false, |_, _| Ok(()), |_| Err("closed".into()));
        assert!(failed.is_err());
        assert_eq!(pending.len(), 1);
        assert_eq!(&*pending[0].text, "two");
    }

    #[test]
    fn workflow_stop_closes_all_its_sessions_and_keeps_other_runs() {
        let state = test_state();
        let mut children = Vec::new();
        for id in ["workflow-one-api-attempt-1", "workflow-one-web-attempt-1", "workflow-two-api-attempt-1"] {
            let pair = native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
            let mut command = CommandBuilder::new(if cfg!(windows) { "cmd.exe" } else { "/bin/sh" });
            if cfg!(windows) { command.args(["/C", "ping -n 30 127.0.0.1 > nul"]); }
            else { command.args(["-c", "sleep 30"]); }
            let child = pair.slave.spawn_command(command).unwrap();
            state.sessions.lock().unwrap().insert(id.into(), PtySession {
                writer: pair.master.take_writer().unwrap(),
                master: SendableMaster(pair.master),
                killer: child.clone_killer(),
            });
            children.push(child);
        }
        let result = kill_workflow_sessions(&state, "one");
        let remaining: Vec<_> = state.sessions.lock().unwrap().keys().cloned().collect();
        let other_running = children[2].try_wait().unwrap().is_none();
        // Always clean up before asserting, including when the behavior regresses.
        for child in &mut children { let _ = child.kill(); let _ = child.wait(); }
        result.unwrap();
        assert_eq!(remaining, vec!["workflow-two-api-attempt-1"]);
        assert!(other_running);
    }

    fn test_state() -> TerminalState {
        TerminalState {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            outputs: Arc::new(Mutex::new(HashMap::new())),
            pending: Mutex::new(VecDeque::new()),
        }
    }

    #[test]
    fn clearing_terminal_output_only_changes_selected_session() {
        let state = test_state();
        let selected = Arc::new(Mutex::new(b"selected output".to_vec()));
        let other = Arc::new(Mutex::new(b"other output".to_vec()));
        {
            let mut outputs = state.outputs.lock().unwrap();
            outputs.insert("selected".to_string(), selected.clone());
            outputs.insert("other".to_string(), other.clone());
        }

        with_cleared_terminal_output(&state, "selected", || Ok(())).unwrap();

        assert!(selected.lock().unwrap().is_empty());
        assert_eq!(other.lock().unwrap().as_slice(), b"other output");
    }

    #[test]
    fn clearing_unknown_terminal_reports_an_error() {
        let error = with_cleared_terminal_output(&test_state(), "missing", || Ok(())).unwrap_err();

        assert_eq!(error, "terminal session output not found");
    }
}

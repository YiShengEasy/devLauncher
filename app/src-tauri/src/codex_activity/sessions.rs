//! Read-only fallback for desktop versions without a shared App Server.
//! Session files are an optional, version-dependent source. Never relay text.
use super::Task;
use notify::{RecursiveMode, Watcher};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::mpsc,
    time::{Duration, Instant},
};

const MAX_FILES: usize = 32;
const TAIL: u64 = 2 << 20;
const STALE: Duration = Duration::from_secs(15 * 60);
const FLASH: Duration = Duration::from_secs(3);

struct Session {
    task: Task,
    offset: u64,
    last: Instant,
    ended: Option<Instant>,
    input: Option<String>,
    operation: Option<String>,
}

fn metadata(file: &mut File) -> Option<Task> {
    let mut line = Vec::new();
    BufReader::new(file.take(TAIL))
        .read_until(b'\n', &mut line)
        .ok()?;
    let v: Value = serde_json::from_slice(&line).ok()?;
    let p = &v["payload"];
    if v["type"] != "session_meta"
        || p["source"].get("subagent").is_some()
        || !p["parent_thread_id"].is_null()
        || p["thread_source"] == "subagent"
    {
        return None;
    }
    let id = p["id"].as_str()?;
    if !crate::codex_remote::native::ai::uuid(id) {
        return None;
    }
    let project = p["cwd"]
        .as_str()
        .and_then(|cwd| Path::new(cwd).file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("Codex");
    Some(Task {
        id: id.to_owned(),
        project: project
            .chars()
            .filter(|c| !c.is_control())
            .take(80)
            .collect(),
        title: String::new(),
        action: "",
        state: String::new(),
        done: 0,
        total: 0,
    })
}

impl Session {
    fn apply(&mut self, v: &Value, now: Instant) {
        let p = &v["payload"];
        if v["type"] == "response_item" && self.ended.is_none() {
            match p["type"].as_str() {
                Some("function_call" | "custom_tool_call") => {
                    self.operation = p["call_id"].as_str().map(str::to_owned);
                    self.task.action = match p["name"].as_str() {
                        Some("exec_command" | "shell_command" | "shell") => "command",
                        Some("apply_patch") => "edit",
                        Some("write_stdin") => "wait",
                        Some("update_plan" | "request_user_input") => "",
                        _ => "tool",
                    };
                }
                Some("function_call_output" | "custom_tool_call_output")
                    if self.operation.as_deref() == p["call_id"].as_str() =>
                {
                    self.operation = None;
                    self.task.action = "";
                }
                _ => {}
            }
        }
        match (
            v["type"].as_str().unwrap_or_default(),
            p["type"].as_str().unwrap_or_default(),
        ) {
            ("event_msg", "task_started" | "turn_started") => {
                self.task.action = "";
                self.operation = None;
                self.task.state = "running".into();
                self.task.total = 0;
                self.task.done = 0;
                self.input = None;
                self.ended = None;
            }
            (
                "event_msg",
                kind @ ("task_complete" | "turn_complete" | "turn_aborted" | "task_failed"),
            ) => {
                self.task.action = "";
                self.task.state = match kind {
                    "turn_aborted" => "interrupted",
                    "task_failed" => "failed",
                    _ => "completed",
                }
                .into();
                let age = v["timestamp"]
                    .as_str()
                    .and_then(|stamp| chrono::DateTime::parse_from_rfc3339(stamp).ok())
                    .and_then(|then| (chrono::Utc::now() - then.to_utc()).to_std().ok())
                    .unwrap_or_default();
                self.ended = Some(now.min(Instant::now() - age.min(FLASH)));
            }
            ("response_item", "function_call") if self.ended.is_none() => {
                if p["name"] == "update_plan" {
                    if let Some(args) = p["arguments"]
                        .as_str()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    {
                        (self.task.done, self.task.total) =
                            super::plan_counts(&args["plan"]).unwrap_or_default();
                    }
                } else if p["name"] == "request_user_input" {
                    if let Some(id) = p["call_id"].as_str() {
                        self.input = Some(id.to_owned());
                        self.task.state = "input".into();
                    }
                }
            }
            ("response_item", "function_call_output")
                if self.input.is_some()
                    && self.input.as_deref() == p["call_id"].as_str()
                    && self.ended.is_none() =>
            {
                self.input = None;
                self.task.state = "running".into();
            }
            _ => {}
        }
    }

    fn read(path: &Path, previous: Option<Self>, now: Instant) -> Option<Self> {
        let stat = path.symlink_metadata().ok()?;
        if !stat.is_file() {
            return None;
        }
        let age = stat.modified().ok()?.elapsed().unwrap_or_default();
        if age >= STALE {
            return None;
        }
        let mut file = File::open(path).ok()?;
        let mut row = match previous.filter(|s| s.offset <= stat.len()) {
            Some(s) => s,
            None => Self {
                task: metadata(&mut file)?,
                offset: 0,
                last: now,
                ended: None,
                input: None,
                operation: None,
            },
        };
        row.last = now.checked_sub(age).unwrap_or(now);
        let start = row.offset.max(stat.len().saturating_sub(TAIL));
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut reader = BufReader::new(file.take(stat.len() - start));
        if start > row.offset {
            row.offset = start + reader.skip_until(b'\n').ok()? as u64;
        }
        let mut buf = Vec::new();
        loop {
            buf.clear();
            let n = reader.read_until(b'\n', &mut buf).ok()?;
            if !buf.ends_with(b"\n") {
                break;
            }
            row.offset += n as u64;
            if n > 256 * 1024 {
                continue;
            }
            if let Ok(v) = serde_json::from_slice(&buf) {
                row.apply(&v, row.last);
            }
        }
        Some(row)
    }
}

fn rollout(path: &Path) -> bool {
    path.file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.starts_with("rollout-") && s.ends_with(".jsonl"))
}

// Seed only recent rollouts. Appends to older sessions are picked up by notify.
fn recent(root: &Path) -> BTreeMap<PathBuf, std::time::SystemTime> {
    let today = chrono::Local::now().date_naive();
    let mut files = BTreeSet::new();
    // The directory records creation date, not the last activity date.
    let mut budget = 4096usize;
    for days_ago in 0..14 {
        let day = today - chrono::Days::new(days_ago);
        let dir = root.join(day.format("%Y/%m/%d").to_string());
        for entry in fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .take(budget)
        {
            budget -= 1;
            let path = entry.path();
            if !rollout(&path) {
                continue;
            }
            if let Some(t) = entry.metadata().ok().and_then(|s| s.modified().ok()) {
                if t.elapsed().unwrap_or_default() < STALE {
                    files.insert((t, path));
                    if files.len() > MAX_FILES {
                        files.pop_first();
                    }
                }
            }
        }
    }
    files.into_iter().map(|(time, path)| (path, time)).collect()
}

pub(super) fn observe(root: &Path, mut publish: impl FnMut(Vec<Task>), stop: impl Fn() -> bool) {
    let Ok(root) = root.join("sessions").canonicalize() else {
        return;
    };
    let (tx, rx) = mpsc::sync_channel(128);
    // Keep an idle sender for the timeout path if FSEvents is unavailable.
    let _keepalive = tx.clone();
    let watcher = notify::RecommendedWatcher::new(
        move |event: notify::Result<notify::Event>| {
            if let Ok(event) = event {
                if !event.kind.is_access() && event.paths.iter().any(|p| rollout(p)) {
                    let _ = tx.try_send(event.paths);
                }
            }
        },
        notify::Config::default().with_follow_symlinks(false),
    )
    .and_then(|mut w| {
        w.watch(&root, RecursiveMode::Recursive)?;
        Ok(w)
    })
    .ok();
    let mut seen = recent(&root);
    let mut paths: BTreeSet<_> = seen.keys().cloned().collect();
    let mut scan = Instant::now();
    let mut sessions = BTreeMap::<PathBuf, Session>::new();
    let mut last = None;
    while !stop() {
        let now = Instant::now();
        // Only scan metadata if native events could not be registered.
        if watcher.is_none() && scan.elapsed() >= Duration::from_secs(5) {
            let current = recent(&root);
            for (path, t) in &current {
                if seen.get(path) != Some(t) {
                    paths.insert(path.clone());
                }
            }
            sessions.retain(|path, _| current.contains_key(path));
            seen = current;
            scan = now;
        }
        for path in std::mem::take(&mut paths) {
            let prior = sessions.remove(&path);
            if let Some(session) = Session::read(&path, prior, now) {
                sessions.insert(path, session);
            }
        }
        sessions.retain(|_, s| {
            s.last.elapsed() < STALE && s.ended.is_none_or(|at| at.elapsed() < FLASH)
        });
        while sessions.len() > MAX_FILES {
            if let Some(path) = sessions
                .iter()
                .min_by_key(|(_, s)| s.last)
                .map(|(p, _)| p.clone())
            {
                sessions.remove(&path);
            }
        }
        let rows: Vec<_> = sessions
            .values()
            .filter(|s| !s.task.state.is_empty())
            .map(|s| s.task.clone())
            .collect();
        if last.as_ref() != Some(&rows) {
            publish(rows.clone());
            last = Some(rows);
        }
        let wait = sessions
            .values()
            .filter_map(|s| s.ended)
            .map(|t| FLASH.saturating_sub(t.elapsed()))
            .min()
            .unwrap_or(Duration::from_secs(1))
            .min(Duration::from_secs(1));
        match rx.recv_timeout(wait) {
            Ok(batch) => {
                for path in batch.into_iter().chain(rx.try_iter().take(128).flatten()) {
                    if path.starts_with(&root) && rollout(&path) {
                        paths.insert(path);
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn fixture(source: Value) -> tempfile::NamedTempFile {
        let mut f = tempfile::NamedTempFile::new().unwrap();
        writeln!(
            f,
            "{}",
            json!({"type":"session_meta","payload":{"id":"01234567-89ab-cdef-0123-456789abcdef",
            "cwd":"/private/path/example","source":source}})
        )
        .unwrap();
        f
    }

    #[test]
    fn ignore_child_and_partial_data() {
        let child = fixture(json!({"subagent":{}}));
        assert!(Session::read(child.path(), None, Instant::now()).is_none());
        let mut f = fixture(json!("vscode"));
        write!(
            f,
            "{}",
            r#"{"type":"event_msg","payload":{"type":"task_started"}}"#
        )
        .unwrap();
        let row = Session::read(f.path(), None, Instant::now()).unwrap();
        assert_eq!(row.task.project, "example");
        assert!(row.task.state.is_empty());
        writeln!(f).unwrap();
        let row = Session::read(f.path(), Some(row), Instant::now()).unwrap();
        assert_eq!(row.task.state, "running");
    }

    #[test]
    fn tracks_steps_input_and_turn_boundaries() {
        let f = fixture(json!("cli"));
        let now = Instant::now();
        let mut row = Session::read(f.path(), None, now).unwrap();
        let event = |kind: &str| json!({"type":"event_msg","payload":{"type":kind}});
        let item = |p: Value| json!({"type":"response_item","payload":p});
        row.apply(&event("task_started"), now);
        row.apply(&item(json!({"type":"function_call","name":"exec_command","call_id":"cmd","arguments":"private"})), now);
        assert_eq!(row.task.action, "command");
        assert!(!serde_json::to_string(&row.task)
            .unwrap()
            .contains("private"));
        row.apply(
            &item(json!({"type":"function_call_output","call_id":"cmd"})),
            now,
        );
        assert_eq!(row.task.action, "");
        row.apply(&item(json!({"type":"function_call","name":"update_plan",
            "arguments":json!({"plan":[{"status":"completed"},{"status":"pending"}]}).to_string()})),now);
        assert_eq!((row.task.done, row.task.total), (1, 2));
        row.apply(
            &item(json!({"type":"function_call","name":"request_user_input","call_id":"a"})),
            now,
        );
        row.apply(
            &item(json!({"type":"function_call_output","call_id":"b"})),
            now,
        );
        assert_eq!(row.task.state, "input");
        row.apply(
            &item(json!({"type":"function_call_output","call_id":"a"})),
            now,
        );
        assert_eq!(row.task.state, "running");
        row.apply(&event("task_complete"), now);
        assert_eq!(row.task.state, "completed");
        assert!(row.ended.is_some());
        row.apply(&event("task_started"), now);
        assert_eq!(row.task.total, 0);
        assert!(row.ended.is_none());
        row.apply(&event("turn_aborted"), now);
        assert_eq!(row.task.state, "interrupted");
    }
}

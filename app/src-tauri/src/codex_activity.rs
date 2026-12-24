//! Passive island observer. Never resume a thread, answer a request or launch a CLI.
#[cfg(target_os = "macos")]
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::WebviewWindow;

#[cfg(target_os = "macos")]
mod sessions;
#[cfg(target_os = "macos")]
mod shared;

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub(crate) struct Task {
    id: String,
    project: String,
    title: String,
    action: &'static str,
    state: String,
    done: usize,
    total: usize,
}

#[cfg(target_os = "macos")]
static GENERATION: AtomicU64 = AtomicU64::new(0);

#[cfg(target_os = "macos")]
#[derive(Default)]
struct Snapshot {
    local: Vec<Task>,
    server: Vec<Task>,
    sent: Vec<Task>,
}

#[cfg(target_os = "macos")]
impl Snapshot {
    fn merge(&mut self) -> Option<Vec<Task>> {
        let mut rows = self.server.clone();
        for local in &self.local {
            if let Some(row) = rows.iter_mut().find(|t| t.id == local.id) {
                if row.total == 0
                    && matches!(row.state.as_str(), "running" | "waiting" | "input")
                    && matches!(local.state.as_str(), "running" | "waiting" | "input")
                {
                    row.done = local.done;
                    row.total = local.total;
                }
                if row.title.is_empty() {
                    row.title.clone_from(&local.title);
                }
                if row.state == "running" && local.state == "running" {
                    row.action = local.action;
                }
                if row.project.is_empty() {
                    row.project.clone_from(&local.project);
                }
            } else {
                rows.push(local.clone());
            }
        }
        rows.sort_by_key(|row| match row.state.as_str() {
            "waiting" | "input" => 0,
            "failed" => 1,
            "running" => 2,
            _ => 3,
        });
        if rows == self.sent {
            return None;
        }
        self.sent.clone_from(&rows);
        Some(rows)
    }
}

#[cfg(target_os = "macos")]
fn short_title(value: &str) -> String {
    value
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(100)
        .collect()
}

// Query only titles and project names for visible tasks, never messages or plan text.
#[cfg(target_os = "macos")]
fn enrich(index: &std::path::Path, rows: &mut [Task]) {
    if rows.is_empty() {
        return;
    }
    use rusqlite::{Connection, OpenFlags};
    let Ok(db) = Connection::open_with_flags(index, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return;
    };
    if db
        .execute_batch("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=50")
        .is_err()
    {
        return;
    }
    let Ok(mut stmt) = db.prepare("SELECT substr(title,1,160),cwd FROM threads WHERE id=?1") else {
        return;
    };
    for task in rows {
        if let Ok((title, cwd)) = stmt.query_row([&task.id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }) {
            let title = short_title(&title);
            if !title.is_empty() {
                task.title = title;
            }
            if let Some(name) = std::path::Path::new(&cwd)
                .file_name()
                .and_then(|n| n.to_str())
            {
                task.project = short_title(name);
            }
        }
    }
}

fn island_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "island" {
        Ok(())
    } else {
        Err("Only available in the island".into())
    }
}

#[tauri::command]
pub fn watch_codex_activity(
    window: WebviewWindow,
    on_tasks: tauri::ipc::Channel<Vec<Task>>,
) -> Result<(), String> {
    island_only(&window)?;
    #[cfg(target_os = "macos")]
    {
        let root = std::env::var_os("CODEX_HOME")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".codex")))
            .ok_or("Missing Codex home")?;
        let id = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
        let stopped = move || GENERATION.load(Ordering::SeqCst) != id;
        let cancel = move || {
            let _ = GENERATION.compare_exchange(id, id + 1, Ordering::SeqCst, Ordering::SeqCst);
        };
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                cancel()
            }
        });
        let snapshot = Arc::new(Mutex::new(Snapshot::default()));
        let index = root.join("state_5.sqlite");
        let publish = move |server: bool, mut rows: Vec<Task>| {
            enrich(&index, &mut rows);
            let Ok(mut data) = snapshot.lock() else {
                return;
            };
            if stopped() {
                return;
            }
            if server {
                data.server = rows;
            } else {
                data.local = rows;
            }
            if let Some(next) = data.merge() {
                if on_tasks.send(next).is_err() {
                    cancel();
                }
            }
        };
        let local = publish.clone();
        let home = root.clone();
        std::thread::spawn(move || {
            while !stopped() {
                sessions::observe(&home, |rows| local(false, rows), stopped);
                if !stopped() {
                    local(false, vec![]);
                    std::thread::sleep(Duration::from_secs(5));
                }
            }
        });
        std::thread::spawn(move || {
            while !stopped() {
                let _ = shared::observe(&root, |rows| publish(true, rows), stopped);
                if !stopped() {
                    publish(true, vec![]);
                    std::thread::sleep(Duration::from_secs(5));
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = on_tasks;
    Ok(())
}

#[tauri::command]
pub fn stop_codex_activity(window: WebviewWindow) -> Result<(), String> {
    island_only(&window)?;
    #[cfg(target_os = "macos")]
    GENERATION.fetch_add(1, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub async fn open_codex_thread(window: WebviewWindow, id: String) -> Result<(), String> {
    island_only(&window)?;
    #[cfg(target_os = "macos")]
    if crate::codex_remote::native::ai::uuid(&id) {
        return open::that(format!("codex://threads/{id}")).map_err(|e| e.to_string());
    }
    Err(format!("Invalid Codex thread ID (length {})", id.len()))
}

#[cfg(target_os = "macos")]
pub(crate) fn plan_counts(plan: &serde_json::Value) -> Option<(usize, usize)> {
    let steps = plan.as_array().filter(|steps| !steps.is_empty())?;
    Some((
        steps
            .iter()
            .filter(|step| step["status"] == "completed")
            .count(),
        steps.len(),
    ))
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn merge_prefers_server_flags_and_falls_back_after_disconnect() {
    let local = Task {
        id: "1".into(),
        project: "project".into(),
        title: "Demo".into(),
        action: "",
        state: "running".into(),
        done: 1,
        total: 3,
    };
    let server = Task {
        state: "waiting".into(),
        project: String::new(),
        done: 0,
        total: 0,
        ..local.clone()
    };
    let mut data = Snapshot {
        local: vec![local.clone()],
        server: vec![server],
        ..Default::default()
    };
    assert_eq!(
        data.merge(),
        Some(vec![Task {
            state: "waiting".into(),
            ..local.clone()
        }])
    );
    assert!(data.merge().is_none());
    data.server.clear();
    assert_eq!(data.merge(), Some(vec![local]));
    data.local.clear();
    assert_eq!(data.merge(), Some(vec![]));
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn island_metadata_only_exposes_short_titles_and_project_names() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let db = rusqlite::Connection::open(file.path()).unwrap();
    db.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, cwd TEXT)")
        .unwrap();
    db.execute(
        "INSERT INTO threads VALUES ('one',?1,'/private/work/demo')",
        ["  First title\nprivate details"],
    )
    .unwrap();
    let mut rows = [Task {
        id: "one".into(),
        state: "running".into(),
        title: String::new(),
        project: String::new(),
        action: "",
        done: 0,
        total: 0,
    }];
    enrich(file.path(), &mut rows);
    assert_eq!(rows[0].title, "First title");
    assert_eq!(rows[0].project, "demo");
    assert!(!serde_json::to_string(&rows).unwrap().contains("private"));
}

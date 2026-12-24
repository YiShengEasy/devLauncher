use super::*;
use rusqlite::{Connection, OpenFlags};

fn open(path: PathBuf) -> Option<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()
}
fn settings(home: &Path) -> Value {
    let mut map = json!({});
    if let Some(db) = open(home.join(".codex-global-state.sqlite")) {
        if let Ok(mut stmt) = db.prepare("SELECT key,value FROM settings WHERE scope='global' AND key IN ('local-projects','pinned-project-ids','project-order','thread-project-assignments','projectless-thread-ids')") {
            if let Ok(rows)=stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))) {
                for (k,v) in rows.flatten() { if let Ok(v)=serde_json::from_str(&v){map[k]=v;} }
            }
        }
    }
    map
}

pub(super) fn allowed(device: &Value, cwd: &Value) -> bool {
    arr(&device["projects"]).is_empty() || arr(&device["projects"]).contains(cwd)
}

// Reconcile desktop ordering and legacy ids with the app-server's project ids.
pub(super) fn read(home: &Path, device: &Value, focus: Option<&str>) -> (Vec<Value>, Vec<Value>) {
    let Some(db) = open(home.join("state_5.sqlite")) else {
        return Default::default();
    };
    let cfg = settings(home);
    let mut server: Vec<Value> = vec![];
    if let Ok(mut q)=db.prepare("SELECT p.id,p.name,r.path FROM projects p JOIN project_roots r ON p.id=r.project_id ORDER BY p.position,r.position") {
        if let Ok(rows)=q.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))) {
            for (id,name,path) in rows.flatten() {
                if let Some(p)=server.iter_mut().find(|p|p["id"]==id){p["rootPaths"].as_array_mut().unwrap().push(json!(path));}
                else {server.push(json!({"id":id,"name":name,"rootPaths":[path]}));}
            }
        }
    }
    let entries: Vec<&Value> = if let Some(local) = cfg["local-projects"].as_object() {
        arr(&cfg["pinned-project-ids"])
            .iter()
            .chain(arr(&cfg["project-order"]))
            .filter_map(|k| local.get(s(k)))
            .chain(local.values())
            .collect()
    } else {
        server.iter().collect()
    };
    let mut projects = vec![];
    let mut by_id = HashMap::new();
    let mut roots = HashMap::new();
    for p in entries {
        let paths: Vec<_> = arr(&p["rootPaths"])
            .iter()
            .map(s)
            .filter(|r| Path::new(r).is_absolute())
            .collect();
        let Some(first) = paths.first().copied() else {
            continue;
        };
        let cwd = paths
            .iter()
            .copied()
            .find(|r| Path::new(r).is_dir())
            .unwrap_or(first);
        let mut project = json!({"name":p["name"],"cwd":cwd});
        if s(&p["name"]).is_empty() {
            project["name"] = json!(Path::new(cwd)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy());
        }
        by_id.insert(s(&p["id"]), cwd);
        if let Some(record) = server
            .iter()
            .find(|r| r["id"] == p["id"] || r["rootPaths"][0] == first)
        {
            project["projectId"] = record["id"].clone();
            by_id.insert(s(&record["id"]), cwd);
        }
        for r in paths {
            roots.entry(r).or_insert(cwd);
        }
        roots.insert(cwd, cwd);
        if allowed(device, &project["cwd"]) && !projects.iter().any(|r: &Value| r["cwd"] == cwd) {
            projects.push(project);
        }
    }
    let mut threads = vec![];
    if focus == Some("") {
        return (projects, threads);
    }
    let fields: Vec<String> = db
        .prepare("PRAGMA table_info(threads)")
        .and_then(|mut q| q.query_map([], |r| r.get(1))?.collect())
        .unwrap_or_default();
    let has = |k: &str| fields.iter().any(|v| v == k);
    let col = |k: &str| if has(k) { k.to_owned() } else { "NULL".into() };
    let mut sql = format!(
        r#"SELECT id,cwd,substr(COALESCE(NULLIF(trim({}),''),title),1,120),COALESCE({},updated_at*1000),{},{} FROM threads WHERE archived=0 AND source IN ('cli','vscode','{{"custom":"atlas"}}','{{"custom":"chatgpt"}}') AND (?1 IS NULL OR id=?1)"#,
        col("name"),
        col("updated_at_ms"),
        col("git_branch"),
        col("project_id")
    );
    if has("preview") {
        sql.push_str(" AND preview<>''");
    }
    if has("attached_thread_parent_id") {
        sql.push_str(" AND attached_thread_parent_id IS NULL");
    }
    let Ok(mut stmt) = db.prepare(&sql) else {
        return (projects, threads);
    };
    let Ok(rows) = stmt.query_map([focus], |row| {
        let string = |i| row.get::<_, String>(i).unwrap_or_default();
        Ok((
            string(0),
            string(1),
            string(2),
            row.get::<_, i64>(3)?,
            string(4),
            string(5),
        ))
    }) else {
        return (projects, threads);
    };
    let history = open(home.join("thread_history_1.sqlite"));
    let mut latest=history.as_ref().and_then(|db|db.prepare("SELECT turn_id,status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1").ok());
    let mut source=db.prepare("SELECT json_extract(payload,'$.sourceCwd') FROM thread_attachments WHERE thread_id=? AND attachment_type='worktree' LIMIT 1").ok();
    let locks: std::collections::HashSet<_> = fs::read_dir(home.join("thread-writer-locks"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            e.file_name()
                .to_str()?
                .strip_suffix(".lock")
                .map(str::to_string)
        })
        .collect();
    for (id, cwd, title, updated, branch, project) in rows.flatten() {
        let assignment = &cfg["thread-project-assignments"][&id];
        if arr(&cfg["projectless-thread-ids"]).contains(&json!(id))
            || (!assignment.is_null() && assignment["projectKind"] != "local")
        {
            continue;
        }
        let Some(root) = by_id
            .get(project.as_str())
            .or_else(|| by_id.get(s(&assignment["projectId"])))
            .or_else(|| roots.get(cwd.as_str()))
            .or_else(|| {
                let path: String = source.as_mut()?.query_row([&id], |r| r.get(0)).ok()?;
                roots.get(path.as_str())
            })
        else {
            continue;
        };
        if !allowed(device, &json!(root)) {
            continue;
        }
        let locked = locks.contains(&id);
        let mut row = json!({"id":id,"title":if title.trim().is_empty(){"未命名会话"}else{title.trim()},"cwd":cwd,"projectCwd":root,"branch":branch,"updatedAt":updated,"status":"unknown","locked":locked});
        if let Some((turn, status)) = latest.as_mut().and_then(|q| {
            q.query_row([&id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .ok()
        }) {
            match status.as_str() {
                "inProgress" if locked || updated > now() - 86400000 => {
                    row["status"] = json!("active");
                    row["turnId"] = json!(turn);
                }
                "completed" | "interrupted" | "failed" | "idle" => row["status"] = json!(status),
                _ => {}
            }
        }
        threads.push(row);
    }
    (projects, threads)
}

pub(super) fn paginate(mut state: Value, q: &HashMap<String, String>) -> Api<Value> {
    let Some(limit) = q.get("limit") else {
        return Ok(state);
    };
    let invalid = || error(400, "无效的会话分页参数");
    let limit: usize = limit
        .parse()
        .ok()
        .filter(|n| (1..=100).contains(n))
        .ok_or_else(invalid)?;
    let offset: usize = q
        .get("offset")
        .map_or("0", String::as_str)
        .parse()
        .map_err(|_| invalid())?;
    let filter = q.get("filter").map_or("all", String::as_str);
    if !matches!(filter, "all" | "waiting" | "active" | "failed" | "inbox") {
        return Err(invalid());
    }
    let query = q.get("q").map_or("", String::as_str).trim().to_lowercase();
    let mut counts = json!({"all":0,"active":0,"waiting":0,"failed":0});
    let mut busy = vec![];
    let mut projects = json!({});
    let mut rows = vec![];
    for t in arr(&state["threads"]) {
        let status = s(&t["status"]);
        let cwd = s(&t["projectCwd"]);
        if matches!(status, "active" | "waiting") {
            busy.push(json!({"id":t["id"],"status":status}));
            if !cwd.is_empty() {
                projects[cwd] = json!(projects[cwd].as_u64().unwrap_or(0) + 1);
            }
        }
        if q.get("cwd")
            .is_some_and(|c| !c.is_empty() && c != cwd && t["cwd"] != *c)
        {
            continue;
        }
        counts["all"] = json!(counts["all"].as_u64().unwrap() + 1);
        if matches!(status, "active" | "waiting" | "failed") {
            counts[status] = json!(counts[status].as_u64().unwrap() + 1);
        }
        if filter == "inbox" {
            if !matches!(status, "waiting" | "completed" | "interrupted" | "failed") {
                continue;
            }
        } else if filter != "all" && status != filter {
            continue;
        }
        if !query.is_empty() {
            let name = arr(&state["projects"])
                .iter()
                .find(|p| p["cwd"] == cwd)
                .map_or("", |p| s(&p["name"]));
            if ![s(&t["title"]), s(&t["cwd"]), s(&t["branch"]), name]
                .join(" ")
                .to_lowercase()
                .contains(&query)
            {
                continue;
            }
        }
        rows.push(t.clone());
    }
    rows.sort_by_key(|t| match s(&t["status"]) {
        "waiting" => 0,
        "active" => 1,
        _ => 2,
    });
    state["threadPage"] =
        json!({"total":rows.len(),"counts":counts,"projects":projects,"busy":busy});
    state["threads"] = Value::Array(rows.into_iter().skip(offset).take(limit).collect());
    Ok(state)
}

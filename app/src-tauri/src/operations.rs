use crate::{
    builtins::terminal::TerminalState,
    workflow::{
        self, PreparedWorkflow, RunFailure, WorkflowRun, WorkflowRunStatus, WorkflowRunTrigger,
    },
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
pub mod files;
mod health;
pub mod hosts;
mod launch;
pub mod local;
use launch::{LaunchPlan, LaunchTarget, ORIGINAL};
pub mod docker;
pub mod mysql;
pub mod podman;
pub mod ports;
pub mod postgres;
mod process;
pub mod rabbitmq;
pub mod sftp;
pub mod ssh;
use health::{HttpHealth, ServiceProbe};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    #[serde(default)]
    pub local_directory: String,
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub workflow_id: String,
    #[serde(default)]
    pub launch_plans: Vec<LaunchPlan>,
    #[serde(default)]
    pub default_plan_id: Option<String>,
    pub group: String,
    pub favorite: bool,
    pub color: String,
    pub ports: Vec<u16>,
    #[serde(default = "local_environment")]
    pub environment: String,
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub services: Vec<Service>,
    #[serde(default)]
    pub related_workflow_ids: Vec<String>,
}

fn local_environment() -> String {
    "local".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Service {
    #[serde(rename = "checkOnly", default)]
    pub check_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch: Option<ServiceLaunch>,
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub port: u16,
    pub url: String,
    #[serde(default)]
    pub health: Option<HttpHealth>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceLaunch {
    pub plan_id: String,
    pub step_id: String,
    pub worktree: String,
}

impl Project {
    fn for_plan(&self, plan_id: &str) -> Project {
        let mut project = self.clone();
        let local = self
            .launch_plans
            .iter()
            .any(|p| p.id == plan_id && matches!(p.target, LaunchTarget::Local { .. }));
        if local {
            // A local catalog defines its complete service set. Legacy probes
            // belong to the old workflow, except for explicit dependencies.
            project.ports.clear();
            project.services.retain(|s| {
                s.check_only || s.launch.as_ref().is_some_and(|l| l.plan_id == plan_id)
            });
            return project;
        }
        project
            .services
            .retain(|s| s.launch.as_ref().is_none_or(|l| l.plan_id == plan_id));
        // Older profiles duplicate service ports in the flat list. Keep
        // independent checks, but don't probe an unrelated plan's port.
        project.ports.retain(|port| {
            project.services.iter().any(|s| s.port == *port)
                || !self.services.iter().any(|s| s.port == *port)
        });
        project
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Desktop {
    #[serde(default)]
    pub schema_version: u32,
    pub revision: u64,
    pub projects: Vec<Project>,
}

// Keep opaque top-level data from older versions on disk. Project edits
// round-trip only the fields that the desktop UI owns.
#[derive(Default, Serialize, Deserialize)]
struct StoredDesktop {
    #[serde(flatten)]
    desktop: Desktop,
    #[serde(flatten)]
    extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Default)]
pub struct OperationsState {
    // The receiving webview may still be loading when its window is shown.
    navigation: Mutex<Option<ProjectNavigation>>,
    mysql_gate: tokio::sync::Mutex<()>,
    pg_gate: tokio::sync::Mutex<()>,
    pg_sessions: Mutex<HashMap<String, Arc<postgres::Handle>>>,
    sftp_gate: tokio::sync::Mutex<()>,
    sftp_sessions: Mutex<HashMap<String, Arc<sftp::Handle>>>,
    host_gate: tokio::sync::Mutex<()>,
    container_gate: tokio::sync::Mutex<()>,
    // Serializes start/save/stop requests across windows, including double clicks.
    gate: tokio::sync::Mutex<()>,
    // One-shot overrides, shared by all windows and Automation MCP.
    next_plans: Mutex<HashMap<String, String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortStatus {
    port: u16,
    reachable: bool,
    latency_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStatus {
    project_id: String,
    next_plan_id: String,
    checked_plan_id: String,
    run: Option<WorkflowRun>,
    latest_attempt: Option<WorkflowRun>,
    active_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    config_verified: Option<bool>,
    active_sessions: usize,
    #[serde(flatten)]
    checks: ProjectChecks,
}

fn read(path: &Path) -> Result<Desktop, String> {
    Ok(read_stored(path)?.desktop)
}

fn read_stored(path: &Path) -> Result<StoredDesktop, String> {
    let mut stored: StoredDesktop = match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => StoredDesktop::default(),
        Err(e) => return Err(e.to_string()),
    };
    stored.desktop = migrate(stored.desktop)?;
    Ok(stored)
}

fn migrate(mut desktop: Desktop) -> Result<Desktop, String> {
    if desktop.schema_version > 4 {
        return Err("运维配置来自更新版本，请升级应用后再编辑".into());
    }
    for project in &mut desktop.projects {
        let mut used: HashSet<String> = project
            .services
            .iter()
            .filter(|s| !s.id.is_empty())
            .map(|s| s.id.clone())
            .collect();
        for (index, service) in project.services.iter_mut().enumerate() {
            if service.id.is_empty() {
                let base = format!("service-{}", index + 1);
                let mut id = base.clone();
                let mut suffix = 1;
                while used.contains(&id) {
                    id = format!("{base}-{suffix}");
                    suffix += 1;
                }
                used.insert(id.clone());
                service.id = id;
            }
        }
    }
    desktop.schema_version = 4;
    validate(&desktop)?;
    Ok(desktop)
}

fn validate(desktop: &Desktop) -> Result<(), String> {
    if desktop.projects.len() > 128 {
        return Err("项目数量不能超过 128".into());
    }
    let mut ids = HashSet::new();
    let mut workflows = HashSet::new();
    for p in &desktop.projects {
        p.validate_plans()?;
        let mut service_ids = HashSet::new();
        for service in &p.services {
            if service.id.is_empty() || !service_ids.insert(&service.id) {
                return Err("服务 ID 缺失或重复".into());
            }
            if service.check_only
                && p.services
                    .iter()
                    .any(|s| s.port == service.port && s.launch.is_some())
            {
                return Err("外部依赖端口不能同时绑定到启动步骤".into());
            }
            if let Some(binding) = &service.launch {
                p.launch_plan(&binding.plan_id)?;
                if binding.step_id.trim().is_empty() || !Path::new(&binding.worktree).is_absolute()
                {
                    return Err("请为服务选择启动步骤和本机工作树目录".into());
                }
            }
            if let Some(health) = &service.health {
                health.validate()?;
            }
        }
        if p.id.is_empty()
            || !ids.insert(&p.id)
            || p.name.trim().is_empty()
            || p.name.len() > 200
            || p.group.len() > 200
            || (!p.workflow_id.is_empty() && !workflows.insert(&p.workflow_id))
            || p.ports.len() > 8
            || p.ports.contains(&0)
            || !["local", "test", "production"].contains(&p.environment.as_str())
            || p.services.len() > 8
            || p.services
                .iter()
                .any(|s| s.port == 0 || s.name.trim().is_empty() || !valid_url(&s.url))
            || !valid_url(&p.url)
            || p.related_workflow_ids.len() > 16
            || ![
                "teal", "blue", "amber", "rose", "green", "violet", "orange", "cyan", "yellow",
            ]
            .contains(&p.color.as_str())
        {
            return Err("项目配置无效：检查名称、重复工作流、颜色及端口".into());
        }
    }
    Ok(())
}

fn valid_url(value: &str) -> bool {
    value.is_empty()
        || tauri::Url::parse(value).is_ok_and(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.host_str().is_some()
                && u.username().is_empty()
                && u.password().is_none()
        })
}

fn store(path: &Path, desktop: Desktop) -> Result<Desktop, String> {
    let mut desktop = migrate(desktop)?;
    let mut stored = read_stored(path)?;
    if stored.desktop.revision != desktop.revision {
        return Err("项目配置已更新，请刷新后重试".into());
    }
    desktop.revision += 1;
    stored.desktop = desktop;
    let parent = path.parent().ok_or("无效配置目录")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    file.write_all(&serde_json::to_vec_pretty(&stored).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    file.as_file().sync_all().map_err(|e| e.to_string())?;
    file.persist(path).map_err(|e| e.to_string())?;
    Ok(stored.desktop)
}

fn data_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("operations.json"))
}

fn active(run: &WorkflowRun) -> bool {
    matches!(
        run.status,
        WorkflowRunStatus::Pending | WorkflowRunStatus::Running | WorkflowRunStatus::Waiting
    )
}

fn session_count(app: &tauri::AppHandle, run: &WorkflowRun) -> Result<usize, String> {
    let terminals = app.state::<TerminalState>();
    let sessions = terminals.sessions.lock().map_err(|e| e.to_string())?;
    let prefix = format!("workflow-{}-", run.id);
    Ok(sessions
        .keys()
        .filter(|key| key.starts_with(&prefix))
        .count())
}

fn project_run(app: &tauri::AppHandle, project: &Project) -> Result<Option<WorkflowRun>, String> {
    // Also recognize runs launched from the existing workflow editor or keyboard.
    let runs = workflow::list_workflow_runs(app.clone(), app.state())?;
    Ok(choose_runs(project, &runs, |run| session_count(app, run))?.current)
}

fn belongs_to(run: &WorkflowRun, project: &Project) -> bool {
    match &run.operations_launch {
        Some(launch) => launch.project_id == project.id,
        // A standalone step keeps the definition's ID but has its own lifetime.
        None => {
            run.trigger != WorkflowRunTrigger::Step
                && !project.workflow_id.is_empty()
                && run.workflow_id == project.workflow_id
        }
    }
}

struct ProjectRuns {
    current: Option<WorkflowRun>,
    latest: Option<WorkflowRun>,
    active_id: Option<String>,
    sessions: usize,
}

impl ProjectRuns {
    fn check_active(&self, expected_run_id: Option<&str>) -> Result<(), String> {
        // Older clients omit the guard. An empty ID explicitly expects an idle project.
        if expected_run_id.is_some_and(|id| id != self.active_id.as_deref().unwrap_or_default()) {
            return Err("项目运行实例已变更，请刷新后重试".into());
        }
        Ok(())
    }
}

fn choose_runs(
    project: &Project,
    history: &[WorkflowRun],
    count_sessions: impl Fn(&WorkflowRun) -> Result<usize, String>,
) -> Result<ProjectRuns, String> {
    let mut runs: Vec<_> = history
        .iter()
        .filter(|run| belongs_to(run, &project))
        .collect();
    runs.sort_by_key(|run| std::cmp::Reverse(run.started_at));
    let latest = runs.first().copied().cloned();
    let mut current = None;
    let mut sessions = 0;
    for run in runs {
        let count = count_sessions(run)?;
        sessions += count;
        if current.is_none() && (active(run) || count > 0) {
            current = Some(run.clone());
        }
    }
    Ok(ProjectRuns {
        active_id: current.as_ref().map(|r| r.id.clone()),
        current: current.or_else(|| latest.clone()),
        latest,
        sessions,
    })
}

#[tauri::command]
pub async fn operations_load(app: tauri::AppHandle) -> Result<Desktop, String> {
    read(&data_path(&app)?)
}

#[tauri::command]
pub async fn operations_project_history(
    app: tauri::AppHandle,
    project_id: String,
) -> Result<Vec<WorkflowRun>, String> {
    let desktop = read(&data_path(&app)?)?;
    let project = desktop
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    Ok(workflow::list_workflow_runs(app.clone(), app.state())?
        .into_iter()
        .rev()
        .filter(|run| belongs_to(run, project))
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    project_id: String,
    started_at: u64,
}

fn recent_projects(projects: &[Project], history: &[WorkflowRun]) -> Vec<RecentProject> {
    projects
        .iter()
        .filter_map(|project| {
            let started_at = history
                .iter()
                .filter(|run| belongs_to(run, project))
                .map(|run| run.started_at)
                .max()?;
            Some(RecentProject {
                project_id: project.id.clone(),
                started_at,
            })
        })
        .collect()
}

// One read for the entire catalog. Opening a project must not target a stale run.
#[tauri::command]
pub async fn operations_recent_projects(
    app: tauri::AppHandle,
) -> Result<Vec<RecentProject>, String> {
    let desktop = read(&data_path(&app)?)?;
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    Ok(recent_projects(&desktop.projects, &history))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandActivity {
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<IslandProgress>,
    name: String,
    running: bool,
    failed_run_id: Option<String>,
    started_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IslandProgress {
    run_id: String,
    step: usize,
    total: usize,
    waiting: bool,
    started_at: u64,
}

// Expose the actual position in the recipe, never task arguments, paths or output.
// A healthy service can keep a terminal after its launch workflow has finished.
fn island_progress(run: &WorkflowRun) -> Option<IslandProgress> {
    if !active(run) {
        return None;
    }
    let step = run
        .steps
        .iter()
        .position(|s| Some(&s.step_id) == run.current_step_id.as_ref())
        .or_else(|| {
            run.steps.iter().position(|s| {
                matches!(
                    s.status,
                    workflow::WorkflowStepRunStatus::Running
                        | workflow::WorkflowStepRunStatus::Waiting
                )
            })
        })
        .map_or(0, |i| i + 1);
    Some(IslandProgress {
        run_id: run.id.clone(),
        step,
        total: run.steps.len(),
        waiting: run.status == WorkflowRunStatus::Waiting,
        started_at: run.started_at,
    })
}

fn standalone_activity(run: &WorkflowRun, projects: &[Project]) -> Option<IslandActivity> {
    if !active(run) || projects.iter().any(|project| belongs_to(run, project)) {
        return None;
    }
    Some(IslandActivity {
        project_id: None,
        name: run.workflow_name.clone(),
        running: true,
        progress: island_progress(run),
        failed_run_id: None,
        started_at: run.started_at,
    })
}

fn island_activity(project: &Project, runs: ProjectRuns) -> Option<IslandActivity> {
    let running = runs.active_id.is_some();
    let failure = runs
        .latest
        .as_ref()
        .filter(|run| run.status == WorkflowRunStatus::Failed);
    let relevant = failure.or_else(|| runs.current.as_ref().filter(|_| running))?;
    Some(IslandActivity {
        project_id: Some(project.id.clone()),
        progress: runs.current.as_ref().and_then(island_progress),
        name: project.name.clone(),
        running,
        failed_run_id: failure.map(|run| run.id.clone()),
        started_at: relevant.started_at,
    })
}

// The island only needs session ownership and the latest outcome. Never launch
// health probes, inspect ports or send terminal data to the overlay.
fn island_session_counter(
    app: &tauri::AppHandle,
) -> Result<impl Fn(&WorkflowRun) -> Result<usize, String>, String> {
    let terminals = app.state::<TerminalState>();
    let session_ids: Vec<_> = terminals
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .keys()
        .filter(|id| id.starts_with("workflow-"))
        .cloned()
        .collect();
    Ok(move |run: &WorkflowRun| {
        let prefix = format!("workflow-{}-", run.id);
        Ok(session_ids
            .iter()
            .filter(|id| id.starts_with(&prefix))
            .count())
    })
}

#[tauri::command]
pub async fn operations_island_activity(
    app: tauri::AppHandle,
) -> Result<Vec<IslandActivity>, String> {
    let desktop = read(&data_path(&app)?)?;
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    let sessions = island_session_counter(&app)?;
    let mut result = Vec::new();
    for project in &desktop.projects {
        let runs = choose_runs(project, &history, &sessions)?;
        if let Some(activity) = island_activity(project, runs) {
            result.push(activity);
        }
    }
    result.extend(
        history
            .iter()
            .filter_map(|run| standalone_activity(run, &desktop.projects)),
    );
    result.sort_by_key(|item| std::cmp::Reverse(item.started_at));
    Ok(result)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandFavorite {
    project_id: String,
    name: String,
    icon: String,
    color: String,
    environment: String,
    revision: u64,
    active_run_id: Option<String>,
    plan_id: Option<String>,
    plan_name: Option<String>,
    state: &'static str,
}

fn island_favorites(
    desktop: &Desktop,
    state: &OperationsState,
    workflows: &[crate::types::WorkflowDefinition],
    history: &[WorkflowRun],
    sessions: impl Fn(&WorkflowRun) -> Result<usize, String>,
) -> Result<Vec<IslandFavorite>, String> {
    let mut favorites = Vec::new();
    for project in desktop.projects.iter().filter(|p| p.favorite) {
        let runs = choose_runs(project, history, &sessions)?;
        let current = runs.current.as_ref().filter(|_| runs.active_id.is_some());
        // A queued next plan must never replace the plan displayed for Stop.
        let (plan_id, plan_name) = if let Some(run) = current {
            let name = run
                .operations_launch
                .as_ref()
                .map_or(&run.workflow_name, |p| &p.name);
            (Some(running_plan(run).to_owned()), Some(name.clone()))
        } else {
            let plan = project.launch_plan(&next_plan(state, project)?).ok();
            let available = plan.as_ref().filter(|plan| match &plan.target {
                LaunchTarget::Workflow {
                    workflow_id,
                    config_id,
                } => workflows.iter().any(|w| {
                    w.id == *workflow_id
                        && w.enabled
                        && config_id
                            .as_ref()
                            .is_none_or(|id| w.config_files.iter().any(|file| file.id == *id))
                }),
                _ => true,
            });
            (available.map(|p| p.id.clone()), plan.map(|p| p.name))
        };
        let status = match current.map(|run| &run.status) {
            Some(WorkflowRunStatus::Waiting) => "waiting",
            Some(WorkflowRunStatus::Pending | WorkflowRunStatus::Running) => "starting",
            Some(_) => "running",
            None if runs
                .latest
                .is_some_and(|r| r.status == WorkflowRunStatus::Failed) =>
            {
                "failed"
            }
            None => "stopped",
        };
        favorites.push(IslandFavorite {
            project_id: project.id.clone(),
            name: project.name.clone(),
            icon: project.icon.clone(),
            color: project.color.clone(),
            environment: project.environment.clone(),
            revision: desktop.revision,
            active_run_id: runs.active_id,
            plan_id,
            plan_name,
            state: status,
        });
    }
    Ok(favorites)
}

#[tauri::command]
pub async fn operations_island_favorites(
    app: tauri::AppHandle,
) -> Result<Vec<IslandFavorite>, String> {
    let desktop = read(&data_path(&app)?)?;
    if !desktop.projects.iter().any(|p| p.favorite) {
        return Ok(Vec::new());
    }
    let config = crate::config::read_config_from_path(&crate::config::config_path(&app))?;
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    island_favorites(
        &desktop,
        &app.state::<OperationsState>(),
        &config.workflows,
        &history,
        island_session_counter(&app)?,
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentFailure {
    project_id: String,
    run_id: String,
    started_at: u64,
}

fn recent_failures(projects: &[Project], history: &[WorkflowRun]) -> Vec<RecentFailure> {
    let mut failures: Vec<_> = projects
        .iter()
        .filter_map(|project| {
            let run = history
                .iter()
                .filter(|run| run.status == WorkflowRunStatus::Failed && belongs_to(run, project))
                .max_by_key(|run| run.started_at)?;
            Some(RecentFailure {
                project_id: project.id.clone(),
                run_id: run.id.clone(),
                started_at: run.started_at,
            })
        })
        .collect();
    failures.sort_by_key(|item| std::cmp::Reverse(item.started_at));
    failures
}

// Global search needs correlation IDs, never the log or command contents.
#[tauri::command]
pub async fn operations_recent_failures(
    app: tauri::AppHandle,
) -> Result<Vec<RecentFailure>, String> {
    let desktop = read(&data_path(&app)?)?;
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    Ok(recent_failures(&desktop.projects, &history))
}

#[tauri::command]
pub async fn operations_save(app: tauri::AppHandle, desktop: Desktop) -> Result<Desktop, String> {
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let previous = read(&data_path(&app)?)?;
    for project in &previous.projects {
        let next = desktop.projects.iter().find(|p| p.id == project.id);
        if let Some(run) = project_run(&app, project)? {
            if active(&run) || session_count(&app, &run)? > 0 {
                let next = next
                    .filter(|p| p.workflow_id == project.workflow_id)
                    .ok_or("请先停止项目，再移除或更换工作流")?;
                if let Ok(bound) = project.launch_plan(running_plan(&run)) {
                    let updated = next
                        .launch_plan(&bound.id)
                        .map_err(|_| "请先停止项目，再移除运行中的启动方案")?;
                    if bound.revision()? != updated.revision()?
                        || bound.worktree_id(project) != updated.worktree_id(next)
                    {
                        return Err("请先停止项目，再更换运行中的启动方案或工作树".into());
                    }
                }
            }
        }
    }
    let saved = store(&data_path(&app)?, desktop)?;
    state
        .next_plans
        .lock()
        .map_err(|e| e.to_string())?
        .retain(|id, plan| {
            saved
                .projects
                .iter()
                .any(|p| &p.id == id && p.launch_plan(plan).is_ok())
        });
    Ok(saved)
}

pub(crate) fn next_plan(state: &OperationsState, project: &Project) -> Result<String, String> {
    Ok(pending_plan(state, project)?.unwrap_or_else(|| project.default_plan().to_owned()))
}

fn pending_plan(state: &OperationsState, project: &Project) -> Result<Option<String>, String> {
    Ok(state
        .next_plans
        .lock()
        .map_err(|e| e.to_string())?
        .get(&project.id)
        .cloned())
}

/// While a project is running, keep the selector anchored to that run unless
/// the user has explicitly chosen a different plan for the next launch. A
/// one-shot selection is still consumed after launch, and the saved default
/// remains the fallback once the project is stopped.
fn status_next_plan(
    state: &OperationsState,
    project: &Project,
    run: Option<&WorkflowRun>,
    active: bool,
) -> Result<String, String> {
    if let Some(plan) = pending_plan(state, project)? {
        return Ok(plan);
    }
    if active {
        return Ok(run
            .map(running_plan)
            .unwrap_or_else(|| project.default_plan())
            .to_owned());
    }
    Ok(project.default_plan().to_owned())
}

fn consume_plan(state: &OperationsState, project: &Project, plan_id: &str) -> Result<(), String> {
    let mut pending = state.next_plans.lock().map_err(|e| e.to_string())?;
    if pending.get(&project.id).is_some_and(|id| id == plan_id) {
        pending.remove(&project.id);
    }
    Ok(())
}

enum PlanChoice {
    Next,
    Displayed(String),
    Named(String),
}

impl PlanChoice {
    fn resolve(
        &self,
        state: &OperationsState,
        project: &Project,
    ) -> Result<(LaunchPlan, bool), String> {
        let pending = state
            .next_plans
            .lock()
            .map_err(|e| e.to_string())?
            .get(&project.id)
            .cloned();
        let next = pending.as_deref().unwrap_or_else(|| project.default_plan());
        let id = match self {
            Self::Displayed(id) if id != next => {
                return Err("下次启动环境已变更，请核对后重试".into())
            }
            Self::Named(id) => id,
            _ => next,
        };
        Ok((
            project.launch_plan(id)?,
            pending.is_some() || !matches!(self, Self::Next),
        ))
    }
}

fn select_plan(
    desktop: &Desktop,
    state: &OperationsState,
    project_id: &str,
    plan_id: &str,
) -> Result<LaunchPlan, String> {
    let project = desktop
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    let plan = project.launch_plan(plan_id)?;
    state
        .next_plans
        .lock()
        .map_err(|e| e.to_string())?
        .insert(project.id.clone(), plan.id.clone());
    Ok(plan)
}

#[tauri::command]
pub async fn operations_select_plan(
    app: tauri::AppHandle,
    project_id: String,
    plan_id: String,
    expected_revision: u64,
) -> Result<LaunchPlan, String> {
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let desktop = read(&data_path(&app)?)?;
    check_revision(&desktop, Some(expected_revision))?;
    let plan = select_plan(&desktop, &state, &project_id, &plan_id)?;
    let _ = app.emit(
        "operations-plan-selected",
        serde_json::json!({ "projectId": project_id, "planId": plan.id }),
    );
    Ok(plan)
}

/// Only return the typed failure to remote callers. Native UI retains the
/// local detail and the same run number used for diagnosing a failed preflight.
pub(crate) struct LaunchError {
    pub message: String,
    pub attempt: Option<(String, RunFailure)>,
}

impl From<String> for LaunchError {
    fn from(message: String) -> Self {
        Self {
            message,
            attempt: None,
        }
    }
}

impl From<&str> for LaunchError {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl LaunchError {
    fn display(self) -> String {
        match self.attempt {
            Some((id, _)) => format!("{} · 运行编号 {id}", self.message),
            None => self.message,
        }
    }
}

struct Attempt<'a> {
    app: &'a tauri::AppHandle,
    project: &'a Project,
    plan: &'a LaunchPlan,
    revision: Option<String>,
}

impl<'a> Attempt<'a> {
    fn new(app: &'a tauri::AppHandle, project: &'a Project, plan: &'a LaunchPlan) -> Self {
        Self {
            app,
            project,
            plan,
            revision: None,
        }
    }

    fn reject(&self, failure: RunFailure) -> LaunchError {
        let id = workflow::record_preflight_failure(
            self.app,
            self.plan.snapshot(self.project),
            self.plan.worktree_id(self.project),
            self.revision.clone(),
            failure.clone(),
        );
        LaunchError {
            message: failure.summary(),
            attempt: Some((id, failure)),
        }
    }

    fn prepare(&mut self) -> Result<PreparedWorkflow, LaunchError> {
        let prepared = self
            .plan
            .prepare(self.app, self.project)
            .map_err(|detail| {
                let mut error = self.reject(RunFailure::PlanUnavailable);
                error.message = format!("无法使用启动方案「{}」：{detail}", self.plan.name);
                error
            })?;
        self.revision = Some(prepared.recipe_revision());
        Ok(prepared)
    }

    fn start(&self, prepared: PreparedWorkflow) -> Result<WorkflowRun, LaunchError> {
        prepared
            .start(self.app, self.plan.snapshot(self.project))
            .map_err(|detail| {
                let mut error = self.reject(RunFailure::PreparationFailed);
                error.message = detail;
                error
            })
    }
}

#[tauri::command]
pub async fn operations_start(
    app: tauri::AppHandle,
    project_id: String,
    expected_plan_id: Option<String>,
    expected_revision: Option<u64>,
) -> Result<WorkflowRun, String> {
    start_project(
        app,
        project_id,
        expected_plan_id.map_or(PlanChoice::Next, PlanChoice::Displayed),
        expected_revision,
    )
    .await
    .map_err(LaunchError::display)
}

async fn start_project(
    app: tauri::AppHandle,
    project_id: String,
    choice: PlanChoice,
    expected_revision: Option<u64>,
) -> Result<WorkflowRun, LaunchError> {
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let desktop = read(&data_path(&app)?)?;
    check_revision(&desktop, expected_revision)?;
    let project = desktop
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    let (plan, specific) = choice.resolve(&state, project)?;
    let run = launch_locked(&app, project, plan, specific, None).await?;
    consume_plan(&state, project, running_plan(&run))?;
    Ok(run)
}

fn check_dependencies(project: &Project, checks: &ProjectChecks) -> Result<(), RunFailure> {
    for service in project.services.iter().filter(|s| s.check_only) {
        let probe = checks.services.iter().find(|r| r.service_id == service.id);
        if !probe.is_some_and(|r| r.healthy) {
            return Err(RunFailure::DependencyUnhealthy {
                port: service.port,
                status_code: probe.and_then(|r| r.status_code),
            });
        }
    }
    Ok(())
}

fn reuse_live_run(
    project: &Project,
    checks: &ProjectChecks,
    plan: &LaunchPlan,
) -> Result<bool, RunFailure> {
    if !matches!(plan.target, LaunchTarget::Local { .. })
        && (checks.readiness == ProbeReadiness::Ready || restart_ports(project).is_empty())
    {
        return Ok(true);
    }
    if project.services.iter().all(|s| s.launch.is_none()) {
        return Err(RunFailure::ManagedProcessConflict);
    }
    Ok(false)
}

fn plan_service_steps(
    project: &Project,
    checks: &ProjectChecks,
) -> Result<HashMap<String, bool>, RunFailure> {
    let mut steps = HashMap::new();
    for port in checks.ports.iter().filter(|p| p.reachable) {
        if !project
            .services
            .iter()
            .any(|s| s.port == port.port && (s.launch.is_some() || s.check_only))
        {
            return Err(RunFailure::ServiceConflict { port: port.port });
        }
    }
    for service in &project.services {
        let Some(binding) = &service.launch else {
            continue;
        };
        if !Path::new(&binding.worktree).is_dir() {
            return Err(RunFailure::WorktreeMissing);
        }
        let check = checks
            .services
            .iter()
            .find(|r| r.service_id == service.id)
            .ok_or(RunFailure::PreparationFailed)?;
        let occupied = checks
            .ports
            .iter()
            .any(|p| p.port == service.port && p.reachable);
        if occupied {
            if check.owner != Some("worktree") {
                return Err(RunFailure::ServiceConflict { port: service.port });
            }
            if !check.healthy {
                return Err(RunFailure::ServiceUnhealthy {
                    port: service.port,
                    status_code: check.status_code,
                });
            }
        }
        if steps
            .insert(binding.step_id.clone(), occupied)
            .is_some_and(|previous| previous != occupied)
        {
            return Err(RunFailure::PartialServiceGroup);
        }
    }
    Ok(steps)
}

fn verify_reuse(
    project: &Project,
    plan: &LaunchPlan,
    steps: &HashMap<String, bool>,
    managed_steps: &HashSet<String>,
) -> Result<(), RunFailure> {
    if !matches!(plan.target, LaunchTarget::Local { .. }) {
        return Ok(());
    }
    for service in &project.services {
        let Some(binding) = &service.launch else {
            continue;
        };
        if steps.get(&binding.step_id) == Some(&true)
            && !managed_steps.contains(&binding.step_id)
            && !local::allows_reuse(plan, &binding.step_id)
        {
            return Err(RunFailure::UnverifiedEnvironment { port: service.port });
        }
    }
    Ok(())
}

fn managed_steps(
    app: &tauri::AppHandle,
    project: &Project,
    plan: &LaunchPlan,
    attempt: &Attempt<'_>,
    prepared: &PreparedWorkflow,
) -> Result<HashSet<String>, String> {
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    let terminals = app.state::<TerminalState>();
    let sessions = terminals.sessions.lock().map_err(|e| e.to_string())?;
    // A surviving frontend does not prove that a newly observed backend on
    // the same worktree was started with this plan's configuration.
    Ok(history
        .iter()
        .filter(|run| {
            belongs_to(run, project)
                && running_plan(run) == plan.id
                && run.recipe_revision == attempt.revision
                && run.worktree_id == prepared.worktree_id
        })
        .flat_map(|run| &run.steps)
        .filter(|step| {
            step.terminal_session_id
                .as_ref()
                .is_some_and(|id| sessions.contains_key(id))
        })
        .map(|step| step.step_id.clone())
        .collect())
}

fn running_plan(run: &WorkflowRun) -> &str {
    run.operations_launch
        .as_ref()
        .map_or(ORIGINAL, |l| &l.plan_id)
}

fn inputs_changed(
    run: &WorkflowRun,
    recipe: &Option<String>,
    worktree: &Option<String>,
    require_identity: bool,
) -> bool {
    // Legacy full workflow runs can lack a worktree. A recorded recipe
    // still distinguishes custom workflow configurations from the default.
    ((require_identity || run.recipe_revision.is_some()) && &run.recipe_revision != recipe)
        || ((require_identity || run.worktree_id.is_some()) && &run.worktree_id != worktree)
}

/// The caller holds the operation gate between resolving the plan, checking
/// the running instance and starting a new workflow.
async fn launch_locked(
    app: &tauri::AppHandle,
    project: &Project,
    mut plan: LaunchPlan,
    specific: bool,
    baseline: Option<&WorkflowRun>,
) -> Result<WorkflowRun, LaunchError> {
    let current = project_run(app, project)?;
    let live = match current {
        Some(r) if active(&r) || session_count(app, &r)? > 0 => Some(r),
        _ => None,
    };
    if let Some(run) = &live {
        if running_plan(run) != plan.id {
            if specific {
                return Err(
                    Attempt::new(app, project, &plan).reject(RunFailure::DifferentPlanRunning)
                );
            }
            plan = project.launch_plan(running_plan(run))?;
        }
    }
    let local = matches!(plan.target, LaunchTarget::Local { .. });
    let scoped = project.for_plan(&plan.id);
    let mut attempt = Attempt::new(app, project, &plan);
    let mut prepared = attempt.prepare()?;
    if baseline.is_some_and(|r| inputs_changed(r, &attempt.revision, &prepared.worktree_id, true)) {
        return Err("启动步骤、配置绑定或工作树已变更，请核对后使用「准备环境」".into());
    }
    if let Some(run) = &live {
        if inputs_changed(run, &attempt.revision, &prepared.worktree_id, local) {
            return Err(attempt.reject(RunFailure::LaunchChanged));
        }
    }

    let checks = check_services(&scoped, &ListenerSnapshot::new())
        .await
        .map_err(|_| attempt.reject(RunFailure::PreparationFailed))?;
    check_dependencies(&scoped, &checks).map_err(|f| attempt.reject(f))?;
    if let Some(run) = &live {
        if active(run) || reuse_live_run(&scoped, &checks, &plan).map_err(|f| attempt.reject(f))? {
            return Ok(run.clone());
        }
    }
    let steps = plan_service_steps(&scoped, &checks).map_err(|f| attempt.reject(f))?;
    let managed = if live.is_some() {
        managed_steps(app, project, &plan, &attempt, &prepared)?
    } else {
        HashSet::new()
    };
    verify_reuse(&scoped, &plan, &steps, &managed).map_err(|f| attempt.reject(f))?;
    if checks.readiness == ProbeReadiness::Ready && steps.keys().all(|id| managed.contains(id)) {
        if let Some(run) = live {
            return Ok(run);
        }
    }
    local::check_start(&plan, |step| steps.get(step) == Some(&true)).map_err(|detail| {
        let mut error = attempt.reject(RunFailure::PreparationFailed);
        error.message = detail;
        error
    })?;
    for (id, reuse) in steps {
        prepared
            .bind_service_step(&id, reuse, managed.contains(&id))
            .map_err(|detail| {
                let mut error = attempt.reject(RunFailure::PreparationFailed);
                error.message = detail;
                error
            })?;
    }
    attempt.start(prepared)
}

#[tauri::command]
pub async fn operations_prepare_environment(
    app: tauri::AppHandle,
    project_id: String,
    expected_plan_id: String,
    expected_revision: u64,
) -> Result<WorkflowRun, String> {
    operations_start(
        app,
        project_id,
        Some(expected_plan_id),
        Some(expected_revision),
    )
    .await
}

/// Recheck the exact failed plan without consuming a different pending selection.
#[tauri::command]
pub async fn operations_reverify(
    app: tauri::AppHandle,
    project_id: String,
    run_id: String,
    expected_revision: u64,
) -> Result<WorkflowRun, String> {
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let desktop = read(&data_path(&app)?)?;
    check_revision(&desktop, Some(expected_revision))?;
    let project = desktop
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    let latest = choose_runs(project, &history, |run| session_count(&app, run))?
        .latest
        .filter(|r| r.id == run_id && r.status == WorkflowRunStatus::Failed)
        .ok_or("最近一次运行已变更，请刷新后再试")?;
    let plan = project.launch_plan(running_plan(&latest))?;
    if !matches!(plan.target, LaunchTarget::Local { .. }) {
        return Err("只支持复验本机启动方案".into());
    }
    launch_locked(&app, project, plan, true, Some(&latest))
        .await
        .map_err(LaunchError::display)
}

#[tauri::command]
pub async fn operations_stop(
    app: tauri::AppHandle,
    project_id: String,
    expected_run_id: Option<String>,
    expected_revision: Option<u64>,
) -> Result<(), String> {
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let desktop = read(&data_path(&app)?)?;
    check_revision(&desktop, expected_revision)?;
    let project = desktop
        .projects
        .into_iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    choose_runs(&project, &history, |run| session_count(&app, run))?
        .check_active(expected_run_id.as_deref())?;
    let stopped = cancel_project_runs(&app, &project, &history)?;
    // The native supervisor allows its children two seconds to shut down.
    // A closed terminal alone doesn't mean the child process group has exited.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while workflow::has_live_processes(&app.state(), &stopped)? {
        if tokio::time::Instant::now() >= deadline {
            return Err("已发送停止信号，仍有托管进程正在退出，请稍后检查".into());
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    Ok(())
}

fn cancel_project_runs(
    app: &tauri::AppHandle,
    project: &Project,
    history: &[WorkflowRun],
) -> Result<HashSet<String>, String> {
    let mut stopped = HashSet::new();
    for run in history.iter().filter(|r| belongs_to(r, project)) {
        if active(run) || session_count(app, run)? > 0 {
            workflow::cancel_workflow_run(run.id.clone(), app.state(), app.state())?;
            stopped.insert(run.id.clone());
        }
    }
    Ok(stopped)
}

#[tauri::command]
pub async fn operations_restart(
    app: tauri::AppHandle,
    project_id: String,
    expected_plan_id: Option<String>,
    expected_run_id: Option<String>,
    expected_revision: Option<u64>,
) -> Result<WorkflowRun, String> {
    restart_project(
        app,
        project_id,
        expected_plan_id.map_or(PlanChoice::Next, PlanChoice::Displayed),
        expected_run_id,
        expected_revision,
    )
    .await
    .map_err(LaunchError::display)
}

fn restart_plan(
    choice: &PlanChoice,
    state: &OperationsState,
    project: &Project,
    current: Option<&WorkflowRun>,
) -> Result<LaunchPlan, String> {
    if let (PlanChoice::Next, Some(run)) = (choice, current) {
        // The previous one-shot selection may have been consumed. Never
        // replace a live non-default environment with the saved default.
        return project.launch_plan(running_plan(run));
    }
    choice.resolve(state, project).map(|(plan, _)| plan)
}

fn restart_ports(project: &Project) -> HashSet<u16> {
    let external = project
        .services
        .iter()
        .filter(|s| s.check_only)
        .map(|s| s.port)
        .collect::<HashSet<_>>();
    project
        .ports
        .iter()
        .copied()
        .chain(project.services.iter().map(|s| s.port))
        .filter(|p| !external.contains(p))
        .collect()
}

fn managed_ports(
    app: &tauri::AppHandle,
    project: &Project,
    history: &[WorkflowRun],
) -> Result<HashSet<u16>, String> {
    let terminals = app.state::<TerminalState>();
    let sessions = terminals.sessions.lock().map_err(|e| e.to_string())?;
    Ok(project
        .services
        .iter()
        .filter_map(|service| {
            let binding = service.launch.as_ref()?;
            history
                .iter()
                .any(|run| {
                    belongs_to(run, project)
                        && running_plan(run) == binding.plan_id
                        && run.steps.iter().any(|step| {
                            step.step_id == binding.step_id
                                && step
                                    .terminal_session_id
                                    .as_ref()
                                    .is_some_and(|id| sessions.contains_key(id))
                        })
                })
                .then_some(service.port)
        })
        .collect())
}

async fn restart_project(
    app: tauri::AppHandle,
    project_id: String,
    choice: PlanChoice,
    expected_run_id: Option<String>,
    expected_revision: Option<u64>,
) -> Result<WorkflowRun, LaunchError> {
    let state = app.state::<OperationsState>();
    let _guard = state.gate.lock().await;
    let desktop = read(&data_path(&app)?)?;
    check_revision(&desktop, expected_revision)?;
    let project = desktop
        .projects
        .into_iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    let runs = choose_runs(&project, &history, |run| session_count(&app, run))?;
    runs.check_active(expected_run_id.as_deref())?;
    let current = runs.current.as_ref().filter(|_| runs.active_id.is_some());
    let plan = restart_plan(&choice, &state, &project, current)?;
    let mut attempt = Attempt::new(&app, &project, &plan);
    let mut prepared = attempt.prepare()?;
    let implicit = matches!(choice, PlanChoice::Next) && current.is_some();
    if implicit
        && current
            .is_some_and(|r| inputs_changed(r, &attempt.revision, &prepared.worktree_id, false))
    {
        return Err(attempt.reject(RunFailure::LaunchChanged));
    }
    let scoped = project.for_plan(&plan.id);
    let mut reused_steps = HashSet::new();
    let mut ports = restart_ports(&scoped);
    if scoped
        .services
        .iter()
        .any(|s| s.check_only || s.launch.is_some())
    {
        let checks = check_services(&scoped, &ListenerSnapshot::new())
            .await
            .map_err(|_| attempt.reject(RunFailure::PreparationFailed))?;
        check_dependencies(&scoped, &checks).map_err(|f| attempt.reject(f))?;
        for probe in &checks.services {
            if matches!(probe.owner, Some("foreign" | "unknown")) {
                return Err(attempt.reject(RunFailure::ServiceConflict { port: probe.port }));
            }
        }
        // Keep verified external instances outside the shutdown barrier.
        // Refuse ambiguous conflicts before stopping any working service.
        if matches!(plan.target, LaunchTarget::Local { .. }) {
            let owned = managed_ports(&app, &project, &history)?;
            for service in &scoped.services {
                let Some(binding) = &service.launch else {
                    continue;
                };
                if owned.contains(&service.port) {
                    continue;
                }
                let Some(probe) = checks
                    .services
                    .iter()
                    .find(|s| s.service_id == service.id && s.owner == Some("worktree"))
                else {
                    continue;
                };
                if !probe.healthy || !local::allows_reuse(&plan, &binding.step_id) {
                    return Err(
                        attempt.reject(RunFailure::UnverifiedEnvironment { port: service.port })
                    );
                }
                prepared
                    .bind_service_step(&binding.step_id, true, false)
                    .map_err(|_| attempt.reject(RunFailure::PreparationFailed))?;
                reused_steps.insert(binding.step_id.as_str());
                ports.remove(&service.port);
            }
        }
    }
    // Check build tools before stopping a healthy managed instance.
    local::check_start(&plan, |step| reused_steps.contains(step)).map_err(|detail| {
        let mut error = attempt.reject(RunFailure::PreparationFailed);
        error.message = detail;
        error
    })?;
    let stopped = cancel_project_runs(&app, &project, &history)?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let busy = workflow::has_live_processes(&app.state(), &stopped)?
            || project_run(&app, &project)?
                .is_some_and(|r| active(&r) || session_count(&app, &r).unwrap_or(1) > 0);
        let occupied = futures_util::future::join_all(ports.iter().copied().map(port_reachable))
            .await
            .into_iter()
            .any(|v| v);
        if !busy && !occupied {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(attempt.reject(RunFailure::RestartBlocked));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    let run = attempt.start(prepared)?;
    if !implicit {
        consume_plan(&state, &project, &plan.id)?;
    }
    Ok(run)
}

fn check_revision(desktop: &Desktop, expected: Option<u64>) -> Result<(), String> {
    if expected.is_some_and(|revision| revision != desktop.revision) {
        return Err("运维项目配置已更新，请重新列出项目后重试".into());
    }
    Ok(())
}

pub(crate) async fn control_action(
    app: tauri::AppHandle,
    action: &str,
    project_id: String,
    plan_id: Option<String>,
    expected_revision: u64,
) -> Result<serde_json::Value, LaunchError> {
    let response_project_id = project_id.clone();
    let run = match action {
        "select" => {
            let plan = operations_select_plan(
                app,
                project_id,
                plan_id.ok_or("请选择启动方案")?,
                expected_revision,
            )
            .await?;
            return Ok(
                serde_json::json!({ "projectId": response_project_id, "nextPlanId": plan.id, "name": plan.name }),
            );
        }
        "prepare" | "start" => {
            let choice = if action == "prepare" {
                PlanChoice::Displayed(plan_id.ok_or("请选择启动方案")?)
            } else {
                plan_id.map_or(PlanChoice::Next, PlanChoice::Named)
            };
            Some(start_project(app, project_id, choice, Some(expected_revision)).await?)
        }
        "stop" => {
            operations_stop(app, project_id, None, Some(expected_revision)).await?;
            None
        }
        "restart" => Some(
            restart_project(
                app,
                project_id,
                plan_id.map_or(PlanChoice::Next, PlanChoice::Named),
                None,
                Some(expected_revision),
            )
            .await?,
        ),
        _ => return Err("不支持的运维操作".into()),
    };
    Ok(match run {
        Some(run) => serde_json::json!({
            "projectId": response_project_id, "runId": run.id, "status": run.status, "launch": run.operations_launch,
        }),
        None => serde_json::json!({ "projectId": response_project_id, "stopped": true }),
    })
}

pub async fn control_status(
    app: tauri::AppHandle,
    project_id: String,
) -> Result<serde_json::Value, String> {
    let desktop = read(&data_path(&app)?)?;
    let project = desktop
        .projects
        .iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    let runs = choose_runs(project, &history, |run| session_count(&app, run))?;
    let run = &runs.current;
    let active_sessions = runs.sessions;
    let next_plan_id = status_next_plan(
        &app.state(),
        project,
        run.as_ref(),
        runs.active_id.is_some(),
    )?;
    let checked_plan = run
        .as_ref()
        .filter(|_| runs.active_id.is_some())
        .map_or(next_plan_id.as_str(), running_plan);
    let checks = status_checks(
        project,
        checked_plan,
        run.as_ref(),
        &ListenerSnapshot::new(),
    )
    .await?;
    // MCP evidence omits the configured HTTP path, which can contain a private query.
    let services: Vec<_> = checks.services.iter().map(|p| serde_json::json!({
        "serviceId": p.service_id, "port": p.port, "mode": p.mode, "healthy": p.healthy,
        "checkedAt": p.checked_at, "latencyMs": p.latency_ms, "statusCode": p.status_code, "message": p.message, "owner": p.owner,
    })).collect();
    Ok(serde_json::json!({
        "revision": desktop.revision,
        "projectId": project.id,
        "name": project.name,
        "runId": run.as_ref().map(|r| &r.id),
        "activeRunId": runs.active_id,
        "configVerified": run.as_ref().filter(|r| r.reused_external_service()).map(|_| false),
        "latestAttempt": runs.latest.as_ref().map(|r| serde_json::json!({
            "runId": r.id, "status": r.status, "launch": r.operations_launch,
            "startedAt": r.started_at, "finishedAt": r.finished_at,
            "failure": r.steps.iter().find_map(|s| s.failure.as_ref()),
        })),
        "nextPlanId": next_plan_id,
        "checkedPlanId": checked_plan,
        "launch": run.as_ref().and_then(|r| r.operations_launch.as_ref()),
        "runStatus": run.as_ref().map(|r| &r.status),
        "activeSessions": active_sessions,
        "ports": checks.ports,
        "services": services,
        "readiness": checks.readiness,
        "checkedAt": checks.checked_at,
        "environment": project.environment,
    }))
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum ProbeReadiness {
    Unknown,
    Ready,
    Failed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectChecks {
    readiness: ProbeReadiness,
    checked_at: i64,
    ports: Vec<PortStatus>,
    services: Vec<ServiceProbe>,
}

type ListenerSnapshot =
    tokio::sync::OnceCell<Result<std::collections::BTreeMap<u16, Vec<Option<String>>>, String>>;

async fn check_services(
    project: &Project,
    listeners: &ListenerSnapshot,
) -> Result<ProjectChecks, String> {
    let mut numbers = project.ports.clone();
    numbers.extend(project.services.iter().map(|s| s.port));
    numbers.sort_unstable();
    numbers.dedup();
    let ports = futures_util::future::join_all(numbers.into_iter().map(|port| async move {
        let start = std::time::Instant::now();
        let reachable = port_reachable(port).await;
        PortStatus {
            port,
            reachable,
            latency_ms: start.elapsed().as_millis() as u64,
        }
    }))
    .await;
    let mut services = Vec::with_capacity(project.services.len());
    for service in &project.services {
        let mut probe = if let Some(health) = service.health.clone() {
            let id = service.id.clone();
            let port = service.port;
            tokio::task::spawn_blocking(move || health::probe_http(id, port, health))
                .await
                .map_err(|e| e.to_string())?
        } else {
            let tcp = ports
                .iter()
                .find(|p| p.port == service.port)
                .ok_or("服务缺少端口检查")?;
            ServiceProbe {
                service_id: service.id.clone(),
                owner: None,
                port: service.port,
                mode: "tcp",
                healthy: tcp.reachable,
                checked_at: chrono::Utc::now().timestamp_millis(),
                latency_ms: tcp.latency_ms,
                status_code: None,
                message: if tcp.reachable {
                    "TCP 可达"
                } else {
                    "TCP 连接失败"
                }
                .into(),
                configuration: None,
            }
        };
        if let Some(binding) = &service.launch {
            if ports.iter().any(|p| p.port == service.port && p.reachable) {
                let inventory = listeners.get_or_init(ports::listener_directories).await;
                let directories = inventory.as_ref().ok().and_then(|m| m.get(&service.port));
                probe.owner = Some(
                    match (Path::new(&binding.worktree).canonicalize(), directories) {
                        (Ok(root), Some(dirs))
                            if !dirs.is_empty()
                                && dirs.iter().all(|d| {
                                    d.as_deref()
                                        .is_some_and(|cwd| ports::matches_worktree(cwd, &root))
                                }) =>
                        {
                            "worktree"
                        }
                        (Ok(root), Some(dirs))
                            if dirs
                                .iter()
                                .flatten()
                                .any(|d| !ports::matches_worktree(d, &root)) =>
                        {
                            "foreign"
                        }
                        _ => "unknown",
                    },
                );
            }
        }
        services.push(probe);
    }
    let readiness = if ports.is_empty() {
        ProbeReadiness::Unknown
    } else if ports.iter().any(|p| !p.reachable)
        || services
            .iter()
            .any(|s| !s.healthy || s.owner == Some("foreign"))
    {
        ProbeReadiness::Failed
    } else if services.iter().any(|s| s.owner == Some("unknown"))
        || restart_ports(project).is_empty()
    {
        ProbeReadiness::Unknown
    } else {
        ProbeReadiness::Ready
    };
    Ok(ProjectChecks {
        readiness,
        checked_at: chrono::Utc::now().timestamp_millis(),
        ports,
        services,
    })
}

/// All interfaces use the same live probes. A matching directory alone cannot
/// establish which configuration a local launch process is serving.
async fn status_checks(
    project: &Project,
    plan_id: &str,
    run: Option<&WorkflowRun>,
    listeners: &ListenerSnapshot,
) -> Result<ProjectChecks, String> {
    let scoped = project.for_plan(plan_id);
    let mut checks = check_services(&scoped, listeners).await?;
    if checks.readiness == ProbeReadiness::Ready {
        if let Ok(plan) = project.launch_plan(plan_id) {
            if matches!(plan.target, LaunchTarget::Local { .. }) {
                let revision = plan.revision()?;
                let verified = run.is_some_and(|r| {
                    running_plan(r) == plan_id
                        && r.status == WorkflowRunStatus::Succeeded
                        // A previous app session's history has no terminal
                        // references and can't vouch for today's listeners.
                        && r.steps.iter().any(|s| s.terminal_session_id.is_some())
                        && r.launch_revision.as_deref() == Some(revision.as_str())
                        && r.worktree_id == plan.worktree_id(project)
                });
                if !verified {
                    checks.readiness = ProbeReadiness::Unknown;
                }
            }
        } else {
            checks.readiness = ProbeReadiness::Unknown;
        }
    }
    Ok(checks)
}

#[tauri::command]
pub async fn operations_status(app: tauri::AppHandle) -> Result<Vec<ProjectStatus>, String> {
    let projects = read(&data_path(&app)?)?.projects;
    project_statuses(app, projects).await
}

fn search_app(window: &tauri::WebviewWindow) -> Result<tauri::AppHandle, String> {
    if window.label() != "search" {
        return Err("仅搜索窗口可以使用项目快捷操作".into());
    }
    Ok(window.app_handle().clone())
}

/// Only probe the project whose action menu is open.
#[tauri::command]
pub async fn operations_search_project(
    window: tauri::WebviewWindow,
    project_id: String,
) -> Result<(Project, ProjectStatus, u64), String> {
    let app = search_app(&window)?;
    let desktop = read(&data_path(&app)?)?;
    let project = desktop
        .projects
        .into_iter()
        .find(|p| p.id == project_id)
        .ok_or("项目不存在")?;
    let status = project_statuses(app, vec![project.clone()])
        .await?
        .pop()
        .ok_or("缺少项目状态")?;
    Ok((project, status, desktop.revision))
}

/// Resolve IDs against the saved project under the workbench launch lock.
/// No temporary plan selection is written when browsing search results.
#[tauri::command]
pub async fn operations_search_launch(
    window: tauri::WebviewWindow,
    project_id: String,
    plan_id: String,
    expected_revision: u64,
) -> Result<(), String> {
    start_project(
        search_app(&window)?,
        project_id,
        PlanChoice::Named(plan_id),
        Some(expected_revision),
    )
    .await
    .map(|_| ())
    .map_err(LaunchError::display)
}

async fn project_statuses(
    app: tauri::AppHandle,
    projects: Vec<Project>,
) -> Result<Vec<ProjectStatus>, String> {
    let history = workflow::list_workflow_runs(app.clone(), app.state())?;
    let listeners = ListenerSnapshot::new();
    let results = futures_util::stream::iter(projects.into_iter().map(|project| {
        let app = app.clone();
        let history = &history;
        let listeners = &listeners;
        async move {
            let runs = choose_runs(&project, history, |run| session_count(&app, run))?;
            let run = runs.current;
            let active_sessions = runs.sessions;
            let next_plan_id = status_next_plan(
                &app.state(),
                &project,
                run.as_ref(),
                runs.active_id.is_some(),
            )?;
            let checked_plan_id = run
                .as_ref()
                .filter(|_| runs.active_id.is_some())
                .map_or_else(|| next_plan_id.clone(), |r| running_plan(r).to_owned());
            let checks = status_checks(&project, &checked_plan_id, run.as_ref(), listeners).await?;
            Ok::<_, String>(ProjectStatus {
                next_plan_id,
                checked_plan_id,
                project_id: project.id,
                config_verified: run
                    .as_ref()
                    .filter(|r| r.reused_external_service())
                    .map(|_| false),
                run,
                latest_attempt: runs.latest,
                active_run_id: runs.active_id,
                active_sessions,
                checks,
            })
        }
    }))
    .buffer_unordered(8)
    .collect::<Vec<_>>()
    .await;
    results.into_iter().collect()
}

async fn port_reachable(port: u16) -> bool {
    tokio::time::timeout(
        Duration::from_millis(350),
        tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)),
    )
    .await
    .is_ok_and(|result| result.is_ok())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNavigation {
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    section: Option<String>,
    // Supplied only by validated, local file actions. Never sent in a broadcast event.
    #[serde(skip_serializing_if = "Option::is_none")]
    prefill: Option<String>,
}

impl ProjectNavigation {
    fn resolve(
        project_id: Option<String>,
        run_id: Option<String>,
        section: Option<String>,
        plan_id: Option<String>,
    ) -> Result<Option<Self>, String> {
        if plan_id.is_some() && (project_id.is_none() || run_id.is_some() || section.is_some()) {
            return Err("请单独选择项目和启动方案".into());
        }
        if !matches!(section.as_deref(), None | Some("tasks" | "workflows")) {
            return Err("无法打开指定页面".into());
        }
        if project_id.is_none() && section.is_none() {
            return Ok(None);
        }
        Ok(Some(Self {
            project_id,
            plan_id,
            run_id,
            section,
            prefill: None,
        }))
    }

    fn folder(projects: &[Project], directory: &Path, config: bool) -> Result<Self, String> {
        let root = directory.canonicalize().map_err(|e| e.to_string())?;
        if !root.is_dir() {
            return Err("请选择项目目录".into());
        }
        let matched = projects
            .iter()
            .filter(|project| !project.local_directory.is_empty())
            .filter_map(|project| {
                let path = Path::new(&project.local_directory).canonicalize().ok()?;
                (path == root || (config && root.starts_with(&path)))
                    .then_some((project, path.components().count()))
            })
            .max_by_key(|(_, depth)| *depth);
        if config && matched.is_none() {
            return Err("请先在项目工作台添加该目录，再打开文件与配置".into());
        }
        Ok(Self {
            project_id: matched.map(|(project, _)| project.id.clone()),
            section: config.then(|| "files".into()),
            prefill: matched
                .is_none()
                .then(|| directory.to_string_lossy().into_owned()),
            plan_id: None,
            run_id: None,
        })
    }
}

pub(crate) fn open_file_target(
    app: tauri::AppHandle,
    action: &str,
    value: String,
) -> Result<(), String> {
    let target = match action {
        "mysql" | "postgres" => ProjectNavigation {
            project_id: None,
            plan_id: None,
            run_id: None,
            section: Some(action.to_owned()),
            prefill: Some(value),
        },
        "project" | "config" => {
            let desktop = read(&data_path(&app)?)?;
            ProjectNavigation::folder(&desktop.projects, Path::new(&value), action == "config")?
        }
        _ => return Err("无法打开指定页面".into()),
    };
    show_navigation(app, Some(target))
}

#[tauri::command]
pub fn take_operations_navigation(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, OperationsState>,
) -> Result<Option<ProjectNavigation>, String> {
    if window.label() != "operations" {
        return Err("仅项目工作台可以读取导航目标".into());
    }
    Ok(state.navigation.lock().map_err(|e| e.to_string())?.take())
}

// First use creates a WebView2 window. Its event loop must remain free.
#[cfg_attr(target_os = "windows", tauri::command(async))]
#[cfg_attr(not(target_os = "windows"), tauri::command)]
pub fn show_operations_window(
    app: tauri::AppHandle,
    project_id: Option<String>,
    run_id: Option<String>,
    section: Option<String>,
    plan_id: Option<String>,
) -> Result<(), String> {
    let navigation = ProjectNavigation::resolve(project_id, run_id, section, plan_id)?;
    if let Some(ProjectNavigation {
        project_id: Some(id),
        plan_id,
        ..
    }) = &navigation
    {
        let desktop = read(&data_path(&app)?)?;
        let project = desktop
            .projects
            .iter()
            .find(|p| &p.id == id)
            .ok_or("项目已移除，请重新搜索")?;
        if let Some(plan_id) = plan_id {
            project.launch_plan(plan_id)?;
        }
    }
    show_navigation(app, navigation)
}

fn show_navigation(
    app: tauri::AppHandle,
    navigation: Option<ProjectNavigation>,
) -> Result<(), String> {
    let window = if let Some(window) = app.get_webview_window("operations") {
        window
    } else {
        let window = WebviewWindowBuilder::new(
            &app,
            "operations",
            WebviewUrl::App("index.html?entry=operations".into()),
        )
        .title("DevLauncher 项目工作台")
        .inner_size(1240.0, 800.0)
        .min_inner_size(850.0, 560.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(true)
        .build()
        .map_err(|e| e.to_string())?;
        window.center().map_err(|e| e.to_string())?;
        window
    };
    window.show().map_err(|e| e.to_string())?;
    window.unminimize().map_err(|e| e.to_string())?;
    if let Some(navigation) = navigation {
        *app.state::<OperationsState>()
            .navigation
            .lock()
            .map_err(|e| e.to_string())? = Some(navigation);
        app.emit_to("operations", "operations-navigate", ())
            .map_err(|e| e.to_string())?;
    }
    // The keyboard is pinned by default and would cover the project controls.
    if let Some(launcher) = app.get_webview_window("main") {
        launcher.hide().map_err(|e| e.to_string())?;
    }
    window.set_focus().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn navigation_preserves_project_links_and_supports_sections_without_a_project() {
        assert!(ProjectNavigation::resolve(None, None, None, None)
            .unwrap()
            .is_none());
        let project =
            ProjectNavigation::resolve(Some("p".into()), Some("run".into()), None, None).unwrap();
        assert_eq!(
            serde_json::to_value(project).unwrap(),
            serde_json::json!({"projectId":"p", "runId":"run"})
        );
        for section in ["tasks", "workflows"] {
            let navigation =
                ProjectNavigation::resolve(None, None, Some(section.into()), None).unwrap();
            assert_eq!(
                serde_json::to_value(navigation).unwrap(),
                serde_json::json!({"section":section})
            );
        }
        assert!(ProjectNavigation::resolve(None, None, Some("invalid".into()), None).is_err());
    }

    #[test]
    fn folder_navigation_only_imports_unknown_folders_and_prefers_closest_config_root() {
        let base = tempfile::tempdir().unwrap();
        let child = base.path().join("frontend");
        let config = child.join("settings");
        std::fs::create_dir_all(&config).unwrap();
        let mut parent = project();
        parent.local_directory = base.path().to_string_lossy().into_owned();
        let mut nested = project();
        nested.local_directory = child.to_string_lossy().into_owned();
        nested.id = "nested".into();
        let projects = [parent, nested];
        let nav = ProjectNavigation::folder(&projects, &child, false).unwrap();
        assert_eq!(nav.project_id.as_deref(), Some("nested"));
        assert!(nav.prefill.is_none());
        let nav = ProjectNavigation::folder(&projects, &config, true).unwrap();
        assert_eq!(nav.project_id.as_deref(), Some("nested"));
        assert_eq!(nav.section.as_deref(), Some("files"));
        let draft = ProjectNavigation::folder(&projects, &config, false).unwrap();
        assert_eq!(draft.prefill.as_deref(), config.to_str());
        assert!(draft.project_id.is_none());
        assert!(ProjectNavigation::folder(&[], &config, true).is_err());
    }

    #[test]
    fn plan_preview_needs_one_unambiguous_project_target() {
        let target = || Some("sl".into());
        let project = || Some("demo".into());
        let nav = ProjectNavigation::resolve(project(), None, None, target()).unwrap();
        assert_eq!(
            serde_json::to_value(nav).unwrap(),
            serde_json::json!({"projectId":"demo","planId":"sl"})
        );
        assert!(ProjectNavigation::resolve(None, None, None, target()).is_err());
        assert!(ProjectNavigation::resolve(project(), Some("run".into()), None, target()).is_err());
        assert!(
            ProjectNavigation::resolve(project(), None, Some("tasks".into()), target()).is_err()
        );
    }

    #[test]
    fn control_actions_reject_stale_revision() {
        let desktop = Desktop {
            revision: 7,
            ..Desktop::default()
        };
        assert!(check_revision(&desktop, Some(7)).is_ok());
        assert!(check_revision(&desktop, None).is_ok());
        assert!(check_revision(&desktop, Some(6)).is_err());
    }

    fn project() -> Project {
        Project {
            local_directory: String::new(),
            id: "p".into(),
            name: "API".into(),
            workflow_id: "wf".into(),
            launch_plans: vec![],
            default_plan_id: None,
            group: "开发".into(),
            favorite: false,
            color: "teal".into(),
            ports: vec![8080],
            environment: local_environment(),
            icon: String::new(),
            url: String::new(),
            services: vec![],
            related_workflow_ids: vec![],
        }
    }
    fn sample_run(id: &str, started_at: u64, status: &str, plan_id: &str) -> WorkflowRun {
        serde_json::from_value(serde_json::json!({
            "id":id, "startedAt":started_at, "status":status,
            "workflowId":"wf", "workflowName":"API", "trigger":"manual", "steps":[],
            "operationsLaunch":{"projectId":"p", "planId":plan_id, "name":"测试"}
        }))
        .unwrap()
    }

    #[test]
    fn standalone_steps_and_other_projects_never_become_project_runs() {
        let mut p = project();
        p.related_workflow_ids.push("extra".into());
        let mut step = sample_run("step", 50, "running", ORIGINAL);
        step.operations_launch = None;
        step.trigger = WorkflowRunTrigger::Step;
        let mut related = sample_run("related", 40, "running", ORIGINAL);
        related.operations_launch = None;
        related.workflow_id = "extra".into();
        let mut other = sample_run("other", 30, "running", ORIGINAL);
        other.operations_launch.as_mut().unwrap().project_id = "not-p".into();
        let mut keyboard = sample_run("keyboard", 10, "running", ORIGINAL);
        keyboard.operations_launch = None;
        let runs = choose_runs(&p, &[step, related, other, keyboard], |_| Ok(1)).unwrap();
        assert_eq!(runs.active_id.as_deref(), Some("keyboard"));
        assert_eq!(runs.latest.unwrap().id, "keyboard");
        assert_eq!(runs.sessions, 1);
        let mut failed_step = sample_run("failed-step", 60, "failed", ORIGINAL);
        failed_step.operations_launch = None;
        failed_step.trigger = WorkflowRunTrigger::Step;
        assert!(recent_failures(&[p], &[failed_step]).is_empty());
    }

    #[test]
    fn stop_and_restart_guard_the_live_instance_instead_of_the_latest_attempt() {
        let history = [
            sample_run("latest", 20, "failed", ORIGINAL),
            sample_run("live", 10, "succeeded", ORIGINAL),
        ];
        let runs = choose_runs(&project(), &history, |r| Ok(usize::from(r.id == "live"))).unwrap();
        assert!(runs.check_active(Some("live")).is_ok());
        assert!(runs.check_active(None).is_ok());
        assert!(runs.check_active(Some("latest")).is_err());
        assert!(runs.check_active(Some("")).is_err());
        let idle = choose_runs(&project(), &history, |_| Ok(0)).unwrap();
        assert!(idle.check_active(Some("live")).is_err());
        assert!(idle.check_active(Some("")).is_ok());
    }

    #[test]
    fn custom_workflow_inputs_must_match_before_reuse() {
        let mut run = sample_run("manual", 10, "running", ORIGINAL);
        run.operations_launch = None;
        run.recipe_revision = Some("selected-config".into());
        let recipe = Some("selected-config".into());
        let tree = Some("tree".into());
        assert!(inputs_changed(
            &run,
            &Some("default-config".into()),
            &tree,
            false
        ));
        assert!(!inputs_changed(&run, &recipe, &tree, false));
        assert!(inputs_changed(&run, &recipe, &tree, true));
        run.worktree_id = Some("elsewhere".into());
        assert!(inputs_changed(&run, &recipe, &tree, false));
    }

    #[test]
    fn workflow_ports_cannot_be_claimed_by_a_new_launch() {
        let mut p = project();
        let plan = p.launch_plan(ORIGINAL).unwrap();
        let mut checks = ProjectChecks {
            readiness: ProbeReadiness::Ready,
            checked_at: 1,
            ports: vec![PortStatus {
                port: 8080,
                reachable: true,
                latency_ms: 1,
            }],
            services: vec![],
        };
        assert_eq!(
            plan_service_steps(&p, &checks).unwrap_err(),
            RunFailure::ServiceConflict { port: 8080 }
        );
        assert!(reuse_live_run(&p, &checks, &plan).unwrap());
        checks.readiness = ProbeReadiness::Failed;
        checks.ports[0].reachable = false;
        assert_eq!(
            reuse_live_run(&p, &checks, &plan).unwrap_err(),
            RunFailure::ManagedProcessConflict
        );
        assert!(plan_service_steps(&p, &checks).unwrap().is_empty());
        p.ports.clear();
        checks.ports.clear();
        checks.readiness = ProbeReadiness::Unknown;
        assert!(reuse_live_run(&p, &checks, &plan).unwrap());
    }

    #[test]
    fn workflow_step_reuse_requires_a_healthy_listener_in_its_own_worktree() {
        let mut p = project();
        let tree = tempfile::tempdir().unwrap();
        p.services = serde_json::from_value(serde_json::json!([{
            "id":"api", "name":"API", "port":8080, "url":"",
            "launch":{"planId":ORIGINAL, "stepId":"start-api", "worktree":tree.path()}
        }]))
        .unwrap();
        let mut checks = ProjectChecks {
            readiness: ProbeReadiness::Failed,
            checked_at: 1,
            ports: vec![PortStatus {
                port: 8080,
                reachable: true,
                latency_ms: 1,
            }],
            services: vec![ServiceProbe {
                service_id: "api".into(),
                owner: Some("foreign"),
                port: 8080,
                mode: "tcp",
                healthy: true,
                checked_at: 1,
                latency_ms: 1,
                status_code: None,
                message: String::new(),
                configuration: None,
            }],
        };
        assert_eq!(
            plan_service_steps(&p, &checks).unwrap_err(),
            RunFailure::ServiceConflict { port: 8080 }
        );
        checks.services[0].owner = Some("worktree");
        checks.services[0].healthy = false;
        assert_eq!(
            plan_service_steps(&p, &checks).unwrap_err(),
            RunFailure::ServiceUnhealthy {
                port: 8080,
                status_code: None
            }
        );
        checks.services[0].healthy = true;
        checks.readiness = ProbeReadiness::Ready;
        assert!(plan_service_steps(&p, &checks).unwrap()["start-api"]);
        checks.ports[0].reachable = false;
        checks.services[0].healthy = false;
        checks.services[0].owner = None;
        checks.readiness = ProbeReadiness::Failed;
        assert!(!plan_service_steps(&p, &checks).unwrap()["start-api"]);
    }

    #[test]
    fn island_favorites_filter_and_bind_the_next_runnable_plan() {
        let mut p = project();
        p.favorite = true;
        p.launch_plans.push(LaunchPlan {
            id: "dev".into(),
            name: "Dev".into(),
            target: LaunchTarget::Workflow {
                workflow_id: "other".into(),
                config_id: None,
            },
        });
        let mut second = p.clone();
        second.id = "z".into();
        let mut hidden = project();
        hidden.id = "hidden".into();
        let desktop = Desktop {
            revision: 17,
            projects: vec![second, hidden, p],
            ..Desktop::default()
        };
        let state = OperationsState::default();
        let mut workflow: crate::types::WorkflowDefinition =
            serde_json::from_value(serde_json::json!({"id":"other","name":"Build"})).unwrap();
        state
            .next_plans
            .lock()
            .unwrap()
            .insert("p".into(), "dev".into());
        let list = |workflows: &[crate::types::WorkflowDefinition]| {
            island_favorites(&desktop, &state, workflows, &[], |_| Ok(0)).unwrap()
        };
        let rows = list(std::slice::from_ref(&workflow));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].project_id, "z");
        assert!(rows[0].plan_id.is_none());
        assert_eq!(rows[1].project_id, "p");
        assert_eq!(rows[1].revision, 17);
        assert_eq!(rows[1].plan_id.as_deref(), Some("dev"));
        assert_eq!(rows[1].state, "stopped");
        workflow.enabled = false;
        assert!(list(&[workflow])[1].plan_id.is_none());
    }

    #[test]
    fn island_favorites_guard_the_active_run_even_after_a_failed_attempt() {
        let mut p = project();
        p.favorite = true;
        p.local_directory = "/private/path".into();
        let desktop = Desktop {
            projects: vec![p],
            ..Desktop::default()
        };
        let state = OperationsState::default();
        let list = |history: &[WorkflowRun]| {
            island_favorites(&desktop, &state, &[], history, |run| {
                Ok(usize::from(run.id == "live"))
            })
            .unwrap()
            .remove(0)
        };
        let failed = sample_run("failed", 30, "failed", ORIGINAL);
        assert_eq!(list(std::slice::from_ref(&failed)).state, "failed");
        let row = list(&[sample_run("live", 10, "succeeded", "local"), failed]);
        assert_eq!(row.state, "running");
        assert_eq!(row.active_run_id.as_deref(), Some("live"));
        assert_eq!(row.plan_id.as_deref(), Some("local"));
        let json = serde_json::to_value(row).unwrap();
        assert_eq!(json["planName"], "测试");
        assert!(!json.to_string().contains("/private/path"));
        assert!(json.get("ports").is_none());
        assert_eq!(
            list(&[sample_run("wait", 40, "waiting", ORIGINAL)]).state,
            "waiting"
        );
        assert_eq!(
            list(&[sample_run("run", 50, "running", ORIGINAL)]).state,
            "starting"
        );
    }

    #[test]
    fn island_progress_tracks_waiting_steps_without_duplicating_linked_runs() {
        let project = project();
        let mut run = sample_run("progress", 40, "waiting", "sl");
        run.current_step_id = Some("second".into());
        run.steps = serde_json::from_value(serde_json::json!([
            {"stepId":"first","status":"skipped","name":"secret task"},
            {"stepId":"second","status":"waiting","name":"hidden","output":"private"}
        ]))
        .unwrap();
        assert!(standalone_activity(&run, std::slice::from_ref(&project)).is_none());
        let summary = island_activity(
            &project,
            choose_runs(&project, std::slice::from_ref(&run), |_| Ok(0)).unwrap(),
        )
        .unwrap();
        let json = serde_json::to_value(summary).unwrap();
        assert_eq!(
            json["progress"],
            serde_json::json!({
                "runId":"progress","step":2,"total":2,"waiting":true,"startedAt":40
            })
        );
        assert!(!json.to_string().contains("secret"));
        assert!(!json.to_string().contains("private"));
        run.operations_launch = None;
        run.trigger = WorkflowRunTrigger::Step;
        let row = standalone_activity(&run, std::slice::from_ref(&project)).unwrap();
        assert!(row.project_id.is_none());
        assert_eq!(row.progress.unwrap().step, 2);
        run.status = WorkflowRunStatus::Succeeded;
        assert!(standalone_activity(&run, &[]).is_none());
        assert!(island_progress(&run).is_none());
    }

    #[test]
    fn island_reports_live_sessions_and_only_unresolved_failures() {
        let p = project();
        let live = sample_run("service", 10, "succeeded", "dev");
        let failure = sample_run("failure", 20, "failed", "dev");
        let recovered = sample_run("recovered", 30, "succeeded", "dev");
        let view = |history: &[WorkflowRun]| {
            island_activity(
                &p,
                choose_runs(&p, history, |run| Ok(usize::from(run.id == "service"))).unwrap(),
            )
        };
        let state = view(&[live.clone(), failure.clone()]).unwrap();
        assert!(state.running);
        assert_eq!(state.failed_run_id.as_deref(), Some("failure"));
        assert_eq!(state.started_at, 20);
        assert_eq!(
            serde_json::to_value(&state).unwrap(),
            serde_json::json!({
                "projectId":"p", "name":"API", "running":true, "failedRunId":"failure", "startedAt":20
            })
        );
        assert!(!view(std::slice::from_ref(&failure)).unwrap().running);
        assert!(view(&[failure.clone(), recovered.clone()]).is_none());
        let state = view(&[live, failure, recovered]).unwrap();
        assert!(state.running && state.failed_run_id.is_none());
        assert!(
            view(&[sample_run("pending", 40, "running", "sl")])
                .unwrap()
                .running
        );
    }

    #[test]
    fn recent_projects_include_legacy_and_successful_runs_but_not_unrelated_steps() {
        let unstarted = Project {
            id: "empty".into(),
            workflow_id: String::new(),
            ..project()
        };
        let mut step = sample_run("step", 60, "failed", ORIGINAL);
        step.operations_launch = None;
        step.trigger = WorkflowRunTrigger::Step;
        let mut keyboard = sample_run("keyboard", 20, "succeeded", ORIGINAL);
        keyboard.operations_launch = None;
        let mut other = sample_run("other", 40, "running", ORIGINAL);
        other.operations_launch.as_mut().unwrap().project_id = "deleted".into();
        let items = recent_projects(
            &[project(), unstarted],
            &[
                step,
                keyboard,
                other,
                sample_run("failed", 10, "failed", ORIGINAL),
            ],
        );
        assert_eq!(
            serde_json::to_value(items).unwrap(),
            serde_json::json!([{"projectId":"p","startedAt":20}])
        );
    }

    #[test]
    fn failure_search_preserves_project_ids_and_legacy_keyboard_runs() {
        let first = project();
        let other = Project {
            id: "other".into(),
            workflow_id: String::new(),
            ..project()
        };
        let mut legacy = sample_run("keyboard", 15, "failed", ORIGINAL);
        legacy.operations_launch = None;
        let mut explicit = sample_run("explicit", 20, "failed", ORIGINAL);
        explicit.operations_launch.as_mut().unwrap().project_id = other.id.clone();
        let results = recent_failures(
            &[first, other],
            &[
                legacy,
                explicit,
                sample_run("recovered", 25, "succeeded", ORIGINAL),
                sample_run("older", 10, "failed", ORIGINAL),
            ],
        );
        let ids: Vec<_> = results
            .iter()
            .map(|r| (r.project_id.as_str(), r.run_id.as_str()))
            .collect();
        assert_eq!(ids, [("other", "explicit"), ("p", "keyboard")]);
        let payload = serde_json::to_value(&results[0]).unwrap();
        assert_eq!(
            payload,
            serde_json::json!({"projectId":"other","runId":"explicit","startedAt":20})
        );
    }

    #[test]
    fn implicit_restart_preserves_live_environment_even_after_a_failed_attempt() {
        let mut p = project();
        p.launch_plans = serde_json::from_value(serde_json::json!([{
            "id":"qa", "name":"测试", "target":{"type":"workflow","workflowId":"wf-qa"}
        }]))
        .unwrap();
        let history = [
            sample_run("failure", 30, "failed", ORIGINAL),
            sample_run("live", 20, "succeeded", "qa"),
            sample_run("older", 15, "succeeded", "qa"),
        ];
        let runs = choose_runs(&p, &history, |r| Ok(usize::from(r.id != "failure"))).unwrap();
        assert_eq!(runs.latest.unwrap().id, "failure");
        assert_eq!(runs.active_id.as_deref(), Some("live"));
        assert_eq!(runs.sessions, 2);
        let state = OperationsState::default();
        let resolve = |choice| {
            restart_plan(&choice, &state, &p, runs.current.as_ref())
                .unwrap()
                .id
        };
        assert_eq!(resolve(PlanChoice::Next), "qa");
        assert_eq!(resolve(PlanChoice::Named(ORIGINAL.into())), ORIGINAL);
        assert_eq!(
            restart_plan(&PlanChoice::Next, &state, &p, None)
                .unwrap()
                .id,
            ORIGINAL
        );
        p.launch_plans.clear();
        assert!(restart_plan(&PlanChoice::Next, &state, &p, runs.current.as_ref()).is_err());
    }

    #[test]
    fn external_dependencies_are_required_but_never_started_or_awaited_on_restart() {
        let mut p = project();
        p.ports = vec![9000, 3306, 9001];
        p.services = serde_json::from_value(serde_json::json!([
            {"id":"db","name":"DB","port":3306,"url":"","checkOnly":true},
            {"id":"other","name":"QA","port":9001,"url":"","launch":{"planId":"qa","stepId":"launch","worktree":"/unused"}}
        ])).unwrap();
        let scoped = p.for_plan(ORIGINAL);
        assert_eq!(restart_ports(&scoped), HashSet::from([9000]));
        let mut checks = ProjectChecks {
            readiness: ProbeReadiness::Failed,
            checked_at: 1,
            ports: vec![PortStatus {
                port: 3306,
                reachable: true,
                latency_ms: 1,
            }],
            services: vec![ServiceProbe {
                service_id: "db".into(),
                owner: None,
                port: 3306,
                mode: "tcp",
                healthy: true,
                checked_at: 1,
                latency_ms: 1,
                status_code: None,
                message: "".into(),
                configuration: None,
            }],
        };
        assert!(check_dependencies(&scoped, &checks).is_ok());
        assert!(plan_service_steps(&scoped, &checks).unwrap().is_empty());
        checks.services[0].healthy = false;
        assert_eq!(
            check_dependencies(&scoped, &checks).unwrap_err(),
            RunFailure::DependencyUnhealthy {
                port: 3306,
                status_code: None
            }
        );
    }

    #[test]
    fn local_reuse_is_per_service_and_never_assumes_a_selected_configuration() {
        let mut p = project();
        p.launch_plans = serde_json::from_value(serde_json::json!([{
            "id":"qa", "name":"测试", "target":{"type":"local","profile":"app","plan":"dev","catalog":"v1","digest":"d1","config":"qa"}
        }])).unwrap();
        let root = tempfile::tempdir().unwrap();
        p.services = serde_json::from_value(serde_json::json!([
            {"id":"db","name":"API","port":9000,"url":"","launch":{"planId":"qa","stepId":"local-1","worktree":root.path()}},
            {"id":"ui","name":"UI","port":9001,"url":"","launch":{"planId":"qa","stepId":"local-2","worktree":root.path()}}
        ])).unwrap();
        let plan = &p.launch_plans[0];
        let mut steps = HashMap::from([("local-1".into(), true), ("local-2".into(), true)]);
        let managed = HashSet::from(["local-2".into()]);
        assert_eq!(
            verify_reuse(&p, plan, &steps, &managed),
            Err(RunFailure::UnverifiedEnvironment { port: 9000 })
        );
        steps.insert("local-1".into(), false);
        assert!(verify_reuse(&p, plan, &steps, &managed).is_ok());
    }

    #[test]
    fn local_binding_requires_a_catalog_and_resolves_distinct_worktrees() {
        let mut p = project();
        p.launch_plans = serde_json::from_value(serde_json::json!([{
            "id":"qa", "name":"测试", "target":{"type":"local","profile":"app","plan":"dev","catalog":"v1","digest":"d1","config":"qa"}
        }])).unwrap();
        p.validate_plans().unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        p.local_directory = first.path().to_string_lossy().into_owned();
        let id = p.launch_plans[0].worktree_id(&p).unwrap();
        assert!(!id.contains('/'));
        p.local_directory = second.path().to_string_lossy().into_owned();
        assert_ne!(id, p.launch_plans[0].worktree_id(&p).unwrap());
        if let LaunchTarget::Local { catalog, .. } = &mut p.launch_plans[0].target {
            catalog.clear();
        }
        assert!(p.validate_plans().is_err());
    }

    #[test]
    fn environment_selection_is_project_scoped_and_keeps_the_registered_default() {
        let mut api = project();
        api.launch_plans = serde_json::from_value(serde_json::json!([{
            "id": "api-test", "name": "测试", "target": { "type": "workflow", "workflowId": "api-workflow", "configId": "toml-test" }
        }])).unwrap();
        let mut web = project();
        web.id = "web".into();
        web.workflow_id.clear();
        web.launch_plans = serde_json::from_value(serde_json::json!([{
            "id": "web-test", "name": "测试", "target": { "type": "task", "projectId": "web-profile",
            "provider": "package", "taskName": "dev:test", "sourceKey": "dev:test", "file": "package.json", "arguments": ["--port", "8123"] }
        }])).unwrap();
        web.default_plan_id = Some("web-test".into());
        let desktop = Desktop {
            projects: vec![api.clone(), web.clone()],
            ..Desktop::default()
        };
        validate(&desktop).unwrap();
        let state = OperationsState::default();
        let chosen = select_plan(&desktop, &state, &api.id, "api-test").unwrap();
        assert_eq!(next_plan(&state, &api).unwrap(), "api-test");
        assert_eq!(api.default_plan(), ORIGINAL);
        assert!(PlanChoice::Displayed(ORIGINAL.into())
            .resolve(&state, &api)
            .is_err());
        assert_eq!(
            PlanChoice::Next.resolve(&state, &api).unwrap().0.id,
            "api-test"
        );
        assert_eq!(next_plan(&state, &web).unwrap(), "web-test");
        assert!(select_plan(&desktop, &state, &web.id, "api-test").is_err());
        assert!(web.launch_plan(ORIGINAL).is_err());
        consume_plan(&state, &api, ORIGINAL).unwrap();
        assert_eq!(next_plan(&state, &api).unwrap(), "api-test");
        consume_plan(&state, &api, "api-test").unwrap();
        assert_eq!(next_plan(&state, &api).unwrap(), ORIGINAL);
        let snapshot = chosen.snapshot(&api);
        api.launch_plans[0].name = "已重命名".into();
        assert_eq!(snapshot.name, "测试");
        assert_eq!(snapshot.project_id, api.id);
        api.default_plan_id = Some("deleted".into());
        assert!(api.validate_plans().is_err());
    }

    #[test]
    fn active_run_stays_visible_until_a_different_next_plan_is_selected() {
        let mut p = project();
        p.launch_plans = serde_json::from_value(serde_json::json!([
            {"id":"local", "name":"本地 app.ini", "target":{"type":"workflow","workflowId":"local-workflow"}},
            {"id":"sl", "name":"SL · 共享服务", "target":{"type":"workflow","workflowId":"sl-workflow"}}
        ])).unwrap();
        p.default_plan_id = Some("local".into());
        let state = OperationsState::default();
        let run = sample_run("live", 1, "succeeded", "sl");

        assert_eq!(
            status_next_plan(&state, &p, Some(&run), true).unwrap(),
            "sl"
        );
        state
            .next_plans
            .lock()
            .unwrap()
            .insert(p.id.clone(), "local".into());
        assert_eq!(
            status_next_plan(&state, &p, Some(&run), true).unwrap(),
            "local"
        );
        state.next_plans.lock().unwrap().clear();
        assert_eq!(status_next_plan(&state, &p, None, false).unwrap(), "local");
    }

    #[test]
    fn migration_is_stable_and_preserves_disk_until_save() {
        let json = r#"{"revision":3,"projects":[{"id":"p","name":"web","workflowId":"wf","group":"dev","favorite":true,"color":"blue","ports":[],"services":[{"name":"front","port":5173,"url":""},{"name":"api","port":8888,"url":""}]}]}"#;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ops.json");
        std::fs::write(&path, json).unwrap();
        let mut data = read(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), json);
        assert_eq!(data.schema_version, 4);
        assert_eq!(data.revision, 3);
        let first_id = data.projects[0].services[0].id.clone();
        assert_eq!(first_id, read(&path).unwrap().projects[0].services[0].id);
        data.projects[0].services.swap(0, 1);
        store(&path, data).unwrap();
        assert_eq!(read(&path).unwrap().projects[0].services[1].id, first_id);
    }

    #[test]
    fn project_edits_preserve_opaque_legacy_data_only_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("operations.json");
        let groups = serde_json::json!([{
            "id":"g", "name":"开发", "projectIds":["p","missing"],
            "dependencies":{"p":["missing"]}, "custom":{"key":true}
        }]);
        let stored = serde_json::json!({
            "revision":3, "projects":[project()], "launchGroups":groups
        });
        std::fs::write(&path, serde_json::to_vec(&stored).unwrap()).unwrap();
        let mut desktop = read(&path).unwrap();
        assert!(serde_json::to_value(&desktop)
            .unwrap()
            .get("launchGroups")
            .is_none());
        desktop.projects.clear();
        let saved = store(&path, desktop).unwrap();
        assert_eq!(saved.revision, 4);
        let disk: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(disk["launchGroups"], groups);
        assert!(read(&path).unwrap().projects.is_empty());
    }

    #[test]
    fn migration_rejects_future_schema_and_duplicate_service_ids() {
        let future = Desktop {
            schema_version: 99,
            ..Desktop::default()
        };
        assert!(migrate(future).is_err());
        let mut p = project();
        let service = Service {
            check_only: false,
            launch: None,
            id: "same".into(),
            name: "web".into(),
            port: 3000,
            url: String::new(),
            health: None,
        };
        p.services = vec![service.clone(), service];
        assert!(migrate(Desktop {
            projects: vec![p],
            ..Desktop::default()
        })
        .is_err());
    }

    #[test]
    fn legacy_desktop_gets_optional_defaults() {
        let data: Desktop = serde_json::from_str(r#"{"revision":2,"projects":[{"id":"p","name":"API","workflowId":"w","group":"dev","favorite":false,"color":"blue","ports":[]}] }"#).unwrap();
        assert_eq!(data.projects[0].environment, "local");
        assert!(data.projects[0].services.is_empty());
        assert!(validate(&data).is_ok());
    }

    #[test]
    fn validates_named_services() {
        let mut data = Desktop {
            schema_version: 1,
            revision: 0,
            projects: vec![project()],
        };
        data.projects[0].color = "cyan".into();
        data.projects[0].services.push(Service {
            check_only: false,
            launch: None,
            id: "web".into(),
            health: None,
            name: "web".into(),
            port: 5173,
            url: "http://localhost:5173".into(),
        });
        assert!(validate(&data).is_ok());
        data.projects[0].services[0].url = "javascript:alert(1)".into();
        assert!(validate(&data).is_err());
        assert!(!valid_url("https://user:secret@example.com"));
        assert!(valid_url("https://example.com"));
    }

    #[test]
    fn saves_atomically_and_rejects_stale_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("operations.json");
        let data = Desktop {
            schema_version: 1,
            revision: 0,
            projects: vec![project()],
        };
        assert_eq!(store(&path, data.clone()).unwrap().revision, 1);
        assert!(store(&path, data).is_err());
        assert_eq!(read(&path).unwrap().projects[0].name, "API");
    }
    #[test]
    fn rejects_duplicate_workflow_and_invalid_ports() {
        let mut data = Desktop {
            schema_version: 1,
            revision: 0,
            projects: vec![project(), project()],
        };
        data.projects[1].id = "p2".into();
        assert!(validate(&data).is_err());
        data.projects.pop();
        data.projects[0].ports = vec![0];
        assert!(validate(&data).is_err());
    }

    #[tokio::test]
    async fn project_readiness_excludes_ports_owned_by_other_plans() {
        let mut p = project();
        p.services = serde_json::from_value(serde_json::json!([{
            "id":"qa", "name":"QA", "port":8080, "url":"",
            "launch":{"planId":"qa", "stepId":"api", "worktree":"/unused"}
        }]))
        .unwrap();
        let checks = status_checks(&p, ORIGINAL, None, &ListenerSnapshot::new())
            .await
            .unwrap();
        assert_eq!(checks.readiness, ProbeReadiness::Unknown);
        assert!(checks.services.is_empty());
        assert!(checks.ports.is_empty());
    }

    #[tokio::test]
    async fn port_probe_tracks_real_listener_lifecycle() {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(port_reachable(port).await);
        let second = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let mut p = project();
        p.ports = vec![port, second.local_addr().unwrap().port()];
        let checks = status_checks(&p, ORIGINAL, None, &ListenerSnapshot::new())
            .await
            .unwrap();
        assert_eq!(checks.readiness, ProbeReadiness::Ready);
        drop(listener);
        assert!(!port_reachable(port).await);
        let checks = status_checks(&p, ORIGINAL, None, &ListenerSnapshot::new())
            .await
            .unwrap();
        assert_eq!(checks.readiness, ProbeReadiness::Failed);
    }
}

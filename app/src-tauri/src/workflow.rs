use crate::actions;
use crate::builtins::terminal::TerminalState;
use crate::config;
use crate::platform::{current_platform, Platform};
use crate::types::{
    generate_id, Action, CompletionRule, StepCondition, WorkflowConfigFile, WorkflowDefinition,
    WorkflowStep,
};
use crate::workflow_capabilities::{
    self, CapabilityExecutionResult, CapabilityReferenceContext, WorkflowCapabilityArtifact,
};
use chrono::{Days, Local, LocalResult, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::TcpStream;

const MAX_STEPS: usize = 64;
const MAX_CONFIG_FILES: usize = 32;
const MAX_CONFIG_DISCOVERY_FILES: usize = 512;
const MAX_CONFIG_DISCOVERY_DEPTH: usize = 32;
const MAX_SCRIPT_BYTES: usize = 32 * 1024;
const MAX_TIMEOUT_MS: u64 = 24 * 60 * 60 * 1000;
const DEFAULT_SCRIPT_TIMEOUT_MS: u64 = 120_000;
const MAX_RETRY_ATTEMPTS: u32 = 5;
const MAX_RETRY_DELAY_MS: u64 = 5 * 60 * 1000;
const MIN_SCHEDULE_INTERVAL_MINUTES: u64 = 1;
const MAX_SCHEDULE_INTERVAL_MINUTES: u64 = 7 * 24 * 60;
const MAX_RUN_HISTORY: usize = 500;
const RUN_HISTORY_SCHEMA_VERSION: u32 = 1;
// Different project workers can publish at the same time. Serialize the whole
// read/modify/replace, not just the final rename of the shared history file.
static RUN_HISTORY_WRITE: Mutex<()> = Mutex::new(());
const CANCELLED: &str = "__workflow_cancelled__";
const INTERACTION_CANCELLED: &str = "__workflow_interaction_cancelled__";

fn is_interaction_cancelled_error(error: &str) -> bool {
    error.starts_with("SCREENSHOT_CANCELLED:")
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowRunTrigger {
    Manual,
    Step,
    Schedule,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowRunStatus {
    Pending,
    Running,
    Waiting,
    Succeeded,
    Failed,
    Cancelled,
    Interrupted,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowStepRunStatus {
    Pending,
    Running,
    Waiting,
    Succeeded,
    Failed,
    Skipped,
    Cancelled,
}

/// Only typed, non-secret evidence may cross the history/MCP boundary. Never
/// store a terminal excerpt, arbitrary error string, URL or command here.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(
    tag = "code",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
pub enum RunFailure {
    ProcessExit { exit_code: i32 },
    ProcessTimeout,
    PortTimeout { port: u16 },
    ConfirmationTimeout,
    ExecutionFailed,
    PlanUnavailable,
    DifferentPlanRunning,
    LaunchChanged,
    UnverifiedEnvironment { port: u16 },
    ServiceConflict { port: u16 },
    ServiceUnhealthy { port: u16, status_code: Option<u16> },
    DependencyUnhealthy { port: u16, status_code: Option<u16> },
    WorktreeMissing,
    PartialServiceGroup,
    ManagedProcessConflict,
    RestartBlocked,
    PreparationFailed,
}

impl RunFailure {
    fn execution(message: &str) -> Self {
        let message = message
            .strip_prefix("attempt ")
            .and_then(|m| m.split_once(" failed · "))
            .map_or(message, |(_, error)| error);
        if let Some(code) = message
            .strip_prefix("script exited with code ")
            .and_then(|s| s.split(':').next())
            .and_then(|s| s.parse().ok())
        {
            Self::ProcessExit { exit_code: code }
        } else if let Some(port) = message
            .strip_prefix("port ")
            .and_then(|s| s.split_once(" was not ready after "))
            .and_then(|(address, _)| address.rsplit_once(':'))
            .and_then(|(_, port)| port.parse().ok())
        {
            Self::PortTimeout { port }
        } else if message.starts_with("script timed out after ") {
            Self::ProcessTimeout
        } else if message == "manual confirmation timed out" {
            Self::ConfirmationTimeout
        } else {
            Self::ExecutionFailed
        }
    }

    pub fn summary(&self) -> String {
        match self {
            Self::ProcessExit { exit_code } => format!("进程退出，退出码 {exit_code}"),
            Self::ProcessTimeout => "进程执行超时".into(),
            Self::PortTimeout { port } => format!("等待端口 {port} 就绪超时"),
            Self::ConfirmationTimeout => "等待人工确认超时".into(),
            Self::ExecutionFailed => "步骤执行失败，请在本机查看终端".into(),
            Self::PlanUnavailable => "启动目标不可用，请检查工作流、任务或配置绑定".into(),
            Self::DifferentPlanRunning => "项目正在运行其他方案，请核对实际环境".into(),
            Self::LaunchChanged => "运行中的启动配置已变化，请核对后明确指定重启方案".into(),
            Self::UnverifiedEnvironment { port } => {
                format!("端口 {port} 的环境身份未确认，无法安全复用")
            }
            Self::ServiceConflict { port } => format!("端口 {port} 已占用，无法确认属于当前工作树"),
            Self::ServiceUnhealthy { port, status_code }
            | Self::DependencyUnhealthy { port, status_code } => {
                let kind = if matches!(self, Self::DependencyUnhealthy { .. }) {
                    "外部依赖"
                } else {
                    "已运行服务"
                };
                let http = status_code
                    .map(|v| format!("，HTTP {v}"))
                    .unwrap_or_default();
                format!("{kind}端口 {port} 检查失败{http}")
            }
            Self::WorktreeMissing => "找不到服务的工作树，请重新定位".into(),
            Self::PartialServiceGroup => {
                "同一步骤关联的多个服务只有部分就绪，请拆分启动步骤".into()
            }
            Self::ManagedProcessConflict => "已有托管进程，请先关联服务与启动步骤".into(),
            Self::RestartBlocked => "旧进程或端口仍在运行，已取消重启".into(),
            Self::PreparationFailed => "环境准备失败，请检查服务和启动步骤".into(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStepRun {
    pub step_id: String,
    pub name: String,
    pub status: WorkflowStepRunStatus,
    #[serde(default)]
    pub attempt: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<RunFailure>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub external_reuse: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outputs: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifacts: Option<Vec<WorkflowCapabilityArtifact>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_session_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OperationsLaunch {
    pub project_id: String,
    pub plan_id: String,
    pub name: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRun {
    pub id: String,
    pub workflow_id: String,
    pub workflow_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipe_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_revision: Option<String>,
    pub started_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operations_launch: Option<OperationsLaunch>,
    pub trigger: WorkflowRunTrigger,
    pub status: WorkflowRunStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_step_id: Option<String>,
    pub steps: Vec<WorkflowStepRun>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRunHistory {
    #[serde(default = "default_run_history_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub records: Vec<WorkflowRun>,
}

impl WorkflowRun {
    pub fn reused_external_service(&self) -> bool {
        self.steps
            .iter()
            .any(|s| s.external_reuse && s.status == WorkflowStepRunStatus::Succeeded)
    }
}

impl Default for WorkflowRunHistory {
    fn default() -> Self {
        Self {
            schema_version: RUN_HISTORY_SCHEMA_VERSION,
            records: Vec::new(),
        }
    }
}

fn default_run_history_schema_version() -> u32 {
    RUN_HISTORY_SCHEMA_VERSION
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowValidationReport {
    pub valid: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowConfigCandidate {
    pub path: String,
    pub relative_path: String,
    pub name: String,
    pub extension: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowConfigDiscovery {
    pub root: String,
    pub files: Vec<WorkflowConfigCandidate>,
    pub truncated: bool,
}

#[derive(Default)]
struct WorkflowEngineInner {
    runs: Mutex<HashMap<String, WorkflowRun>>,
    // A PTY can close as soon as SIGHUP is delivered. Keep the process
    // registered until wait() confirms the supervisor has reaped its children.
    processes: Arc<Mutex<HashSet<String>>>,
    cancelled: Mutex<HashSet<String>>,
    manual_confirmations: Mutex<HashSet<(String, String)>>,
    schedules: Mutex<HashMap<String, WorkflowScheduleRuntime>>,
}

#[derive(Debug, Clone)]
struct WorkflowScheduleRuntime {
    signature: String,
    next_run_at: u64,
}

#[derive(Clone, Default)]
pub struct WorkflowEngineState {
    inner: Arc<WorkflowEngineInner>,
}

struct ProcessLifetime {
    sessions: Arc<Mutex<HashSet<String>>>,
    session: String,
}

impl ProcessLifetime {
    fn register(inner: &WorkflowEngineInner, session: &str) -> Result<Self, String> {
        inner
            .processes
            .lock()
            .map_err(|e| e.to_string())?
            .insert(session.to_owned());
        Ok(Self {
            sessions: inner.processes.clone(),
            session: session.to_owned(),
        })
    }
}

impl Drop for ProcessLifetime {
    fn drop(&mut self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.remove(&self.session);
        }
    }
}

pub(crate) fn has_live_processes(
    state: &WorkflowEngineState,
    run_ids: &HashSet<String>,
) -> Result<bool, String> {
    let sessions = state.inner.processes.lock().map_err(|e| e.to_string())?;
    Ok(run_ids.iter().any(|id| {
        let prefix = format!("workflow-{id}-");
        sessions.iter().any(|s| s.starts_with(&prefix))
    }))
}

fn validate_timeout(value: u64, label: &str, errors: &mut Vec<String>) {
    if value == 0 || value > MAX_TIMEOUT_MS {
        errors.push(format!("{label} must be between 1 and {MAX_TIMEOUT_MS} ms"));
    }
}

fn validate_completion(step: &WorkflowStep, errors: &mut Vec<String>, warnings: &mut Vec<String>) {
    let is_capability = matches!(step.action, Action::Capability { .. });
    let capability_completion = matches!(step.completion, CompletionRule::CapabilityCompleted);
    if is_capability != capability_completion {
        errors.push(
            "capability actions must use capability_completed, and other actions cannot use it"
                .into(),
        );
    }
    match &step.completion {
        CompletionRule::ActionResolved => {}
        CompletionRule::CapabilityCompleted => {}
        CompletionRule::ProcessStarted {
            stabilization_ms,
            timeout_ms,
        } => {
            validate_timeout(*timeout_ms, "process_started timeout", errors);
            if *stabilization_ms > *timeout_ms {
                errors.push("process_started stabilization cannot exceed timeout".into());
            }
        }
        CompletionRule::ProcessExit {
            success_codes,
            timeout_ms,
        } => {
            validate_timeout(*timeout_ms, "process_exit timeout", errors);
            if success_codes.is_empty() {
                errors.push("process_exit requires at least one success code".into());
            }
            if !matches!(
                step.action,
                Action::Script { .. } | Action::ProjectTask { .. }
            ) {
                errors.push(
                    "process_exit is only supported for script or project task actions".into(),
                );
            }
        }
        CompletionRule::PortReady {
            host,
            interval_ms,
            timeout_ms,
            ..
        } => {
            if host.trim().is_empty() {
                errors.push("port_ready host is required".into());
            }
            validate_timeout(*timeout_ms, "port_ready timeout", errors);
            if *interval_ms < 100 || *interval_ms > *timeout_ms {
                errors.push(
                    "port_ready interval must be at least 100 ms and not exceed timeout".into(),
                );
            }
            if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1") {
                warnings.push("port_ready reaches a non-loopback host".into());
            }
        }
        CompletionRule::Timer { duration_ms } => {
            validate_timeout(*duration_ms, "timer duration", errors);
        }
        CompletionRule::Manual { timeout_ms } => {
            if let Some(timeout_ms) = timeout_ms {
                validate_timeout(*timeout_ms, "manual timeout", errors);
            }
        }
        CompletionRule::WindowReady { .. } => {
            errors.push("window_ready adapter is not available in this release".into());
        }
        CompletionRule::UrlReady { .. } => {
            errors.push("url_ready adapter is not available in this release".into());
        }
        CompletionRule::ConnectionReady { .. } => {
            errors.push("connection_ready adapter is not available in this release".into());
        }
    }
}

fn validate_action(action: &Action, errors: &mut Vec<String>) {
    match action {
        Action::Script { content, file, .. } => {
            let size = content.as_ref().map(|value| value.len()).unwrap_or(0);
            if size > MAX_SCRIPT_BYTES {
                errors.push(format!("script exceeds {MAX_SCRIPT_BYTES} bytes"));
            }
            if content.as_deref().unwrap_or("").trim().is_empty()
                && file.as_deref().unwrap_or("").trim().is_empty()
            {
                errors.push("script content or file is required".into());
            }
        }
        Action::Workflow { .. } => {
            errors.push("nested workflow actions are not supported".into());
        }
        Action::Capability {
            capability_id,
            inputs,
            ..
        } => {
            workflow_capabilities::validate_action(capability_id, inputs, errors);
        }
        Action::ProjectTask {
            project_id,
            provider,
            source_key,
            file,
            task_name,
            ..
        } => {
            if project_id.trim().is_empty()
                || provider.trim().is_empty()
                || source_key.trim().is_empty()
                || file.trim().is_empty()
                || task_name.trim().is_empty()
            {
                errors.push("project task reference is incomplete".into());
            }
        }
        _ => {}
    }
}

pub fn validate_workflow_definition(workflow: &WorkflowDefinition) -> WorkflowValidationReport {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let name = workflow.name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        errors.push("workflow name must contain 1 to 80 characters".into());
    }
    if workflow.steps.len() > MAX_STEPS {
        errors.push(format!("workflow cannot exceed {MAX_STEPS} steps"));
    }
    if workflow.config_files.len() > MAX_CONFIG_FILES {
        errors.push(format!(
            "workflow cannot exceed {MAX_CONFIG_FILES} config files"
        ));
    }
    let mut config_ids = HashSet::new();
    let mut config_paths = HashSet::new();
    for config_file in &workflow.config_files {
        if config_file.id.trim().is_empty() || !config_ids.insert(config_file.id.clone()) {
            errors.push(format!(
                "config file IDs must be non-empty and unique: {}",
                config_file.id
            ));
        }
        if config_file.name.trim().is_empty() || config_file.name.chars().count() > 80 {
            errors.push(format!(
                "config file name must contain 1 to 80 characters: {}",
                config_file.id
            ));
        }
        if config_file.path.trim().is_empty() || !config_paths.insert(config_file.path.clone()) {
            errors.push(format!(
                "config file paths must be non-empty and unique: {}",
                config_file.id
            ));
        }
    }
    if let Some(default_config_id) = workflow.default_config_id.as_deref() {
        if !config_ids.contains(default_config_id) {
            errors.push("default config file does not exist in this workflow".into());
        }
    } else if !workflow.config_files.is_empty() {
        errors.push("workflow config files require a default selection".into());
    }
    if let Some(schedule) = workflow
        .schedule
        .as_ref()
        .filter(|schedule| schedule.enabled)
    {
        match schedule.mode.as_str() {
            "interval" => {
                if !(MIN_SCHEDULE_INTERVAL_MINUTES..=MAX_SCHEDULE_INTERVAL_MINUTES)
                    .contains(&schedule.interval_minutes)
                {
                    errors.push(format!(
                        "schedule interval must be between {MIN_SCHEDULE_INTERVAL_MINUTES} and {MAX_SCHEDULE_INTERVAL_MINUTES} minutes"
                    ));
                }
            }
            "daily" => {
                if parse_daily_time(&schedule.daily_time).is_none() {
                    errors.push("daily schedule time must use HH:MM (00:00 to 23:59)".into());
                }
            }
            _ => errors.push("schedule mode must be interval or daily".into()),
        }
    }

    let mut ids = HashSet::new();
    for step in &workflow.steps {
        if step.id.trim().is_empty() || !ids.insert(step.id.clone()) {
            errors.push(format!(
                "step IDs must be non-empty and unique: {}",
                step.id
            ));
        }
        if step.name.trim().is_empty() || step.name.chars().count() > 80 {
            errors.push(format!(
                "step name must contain 1 to 80 characters: {}",
                step.id
            ));
        }
        if step.delay_ms > MAX_TIMEOUT_MS {
            errors.push(format!("step delay exceeds maximum: {}", step.id));
        }
        if let Some(retry) = &step.retry {
            if !(1..=MAX_RETRY_ATTEMPTS).contains(&retry.max_attempts) {
                errors.push(format!(
                    "step retry maxAttempts must be between 1 and {MAX_RETRY_ATTEMPTS}: {}",
                    step.id
                ));
            }
            if retry.delay_ms > MAX_RETRY_DELAY_MS {
                errors.push(format!(
                    "step retry delay exceeds {MAX_RETRY_DELAY_MS} ms: {}",
                    step.id
                ));
            }
        }
        validate_action(&step.action, &mut errors);
        validate_completion(step, &mut errors, &mut warnings);
    }
    let uses_config_reference = workflow.steps.iter().any(|step| {
        serde_json::to_string(step)
            .map(|value| value.contains("${config."))
            .unwrap_or(false)
    });
    if uses_config_reference && workflow.config_files.is_empty() {
        errors.push("config references require at least one workflow config file".into());
    }

    WorkflowValidationReport {
        valid: errors.is_empty(),
        errors,
        warnings,
    }
}

#[tauri::command]
pub fn validate_workflow(workflow: WorkflowDefinition) -> WorkflowValidationReport {
    validate_workflow_definition(&workflow)
}

fn is_workflow_config_candidate(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if name == ".env" || name.starts_with(".env.") {
        return true;
    }
    matches!(
        path.extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "yaml"
            | "yml"
            | "json"
            | "toml"
            | "ini"
            | "conf"
            | "config"
            | "properties"
            | "env"
            | "xml"
            | "plist"
    )
}

fn is_workflow_config_ignored_directory(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | ".venv"
            | "venv"
            | "vendor"
            | "coverage"
            | ".next"
            | ".nuxt"
            | ".cache"
    )
}

fn collect_workflow_config_candidates(
    root: &Path,
    directory: &Path,
    depth: usize,
    files: &mut Vec<WorkflowConfigCandidate>,
    truncated: &mut bool,
) -> Result<(), String> {
    if depth > MAX_CONFIG_DISCOVERY_DEPTH {
        *truncated = true;
        return Ok(());
    }
    let mut entries = fs::read_dir(directory)
        .map_err(|error| format!("无法扫描配置目录 {}：{error}", directory.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("无法读取配置目录：{error}"))?;
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        if files.len() >= MAX_CONFIG_DISCOVERY_FILES {
            *truncated = true;
            break;
        }
        let file_type = entry
            .file_type()
            .map_err(|error| format!("无法读取文件类型：{error}"))?;
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if !is_workflow_config_ignored_directory(&name) {
                collect_workflow_config_candidates(root, &path, depth + 1, files, truncated)?;
            }
            continue;
        }
        if !file_type.is_file() || !is_workflow_config_candidate(&path) {
            continue;
        }
        let relative_path = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("配置文件")
            .to_string();
        let extension = if name == ".env" || name.starts_with(".env.") {
            "env".to_string()
        } else {
            path.extension()
                .and_then(|value| value.to_str())
                .unwrap_or("config")
                .to_ascii_lowercase()
        };
        files.push(WorkflowConfigCandidate {
            path: path.to_string_lossy().into_owned(),
            relative_path,
            name,
            extension,
        });
    }
    Ok(())
}

fn discover_workflow_config_files_blocking(root: &str) -> Result<WorkflowConfigDiscovery, String> {
    let root = PathBuf::from(root)
        .canonicalize()
        .map_err(|error| format!("配置目录不存在：{error}"))?;
    if !root.is_dir() {
        return Err("选择的路径不是目录".into());
    }
    let mut files = Vec::new();
    let mut truncated = false;
    collect_workflow_config_candidates(&root, &root, 0, &mut files, &mut truncated)?;
    files.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    Ok(WorkflowConfigDiscovery {
        root: root.to_string_lossy().into_owned(),
        files,
        truncated,
    })
}

#[tauri::command]
pub async fn discover_workflow_config_files(
    root: String,
) -> Result<WorkflowConfigDiscovery, String> {
    tauri::async_runtime::spawn_blocking(move || discover_workflow_config_files_blocking(&root))
        .await
        .map_err(|error| format!("配置扫描线程失败：{error}"))?
}

pub fn workflow_run_history_path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("workflow_run_history.json")
}

pub fn read_workflow_run_history_from_path(path: &Path) -> Result<WorkflowRunHistory, String> {
    if !path.exists() {
        return Ok(WorkflowRunHistory::default());
    }
    let content = fs::read_to_string(path).map_err(|error| error.to_string())?;
    serde_json::from_str(&content).map_err(|error| error.to_string())
}

pub fn persisted_run(run: &WorkflowRun) -> WorkflowRun {
    let mut safe = run.clone();
    safe.current_step_id = None;
    safe.message = Some(
        match safe.status {
            WorkflowRunStatus::Pending => "workflow queued",
            WorkflowRunStatus::Running => "workflow running",
            WorkflowRunStatus::Waiting => "workflow waiting",
            WorkflowRunStatus::Succeeded => "workflow completed",
            WorkflowRunStatus::Failed => "workflow failed",
            WorkflowRunStatus::Cancelled => "workflow cancelled",
            WorkflowRunStatus::Interrupted => "workflow interrupted by application restart",
        }
        .into(),
    );
    for step in &mut safe.steps {
        step.output = None;
        step.outputs = None;
        step.artifacts = None;
        step.terminal_session_id = None;
        if let Some(failure) = &step.failure {
            step.message = Some(failure.summary());
            continue;
        }
        step.message = Some(
            match step.status {
                WorkflowStepRunStatus::Pending => "not started",
                WorkflowStepRunStatus::Running => "running",
                WorkflowStepRunStatus::Waiting => "waiting",
                WorkflowStepRunStatus::Succeeded
                    if step.message.as_deref() == Some("已复用健康服务") =>
                {
                    "已复用健康服务"
                }
                WorkflowStepRunStatus::Succeeded => "completed",
                WorkflowStepRunStatus::Failed => "failed",
                WorkflowStepRunStatus::Skipped => "skipped",
                WorkflowStepRunStatus::Cancelled => "cancelled",
            }
            .into(),
        );
    }
    safe
}

pub fn write_workflow_run_history_to_path(
    path: &Path,
    history: &WorkflowRunHistory,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let content = serde_json::to_vec_pretty(history).map_err(|error| error.to_string())?;
    let temp_path = path.with_extension("json.tmp");
    fs::write(&temp_path, content).map_err(|error| error.to_string())?;
    if fs::rename(&temp_path, path).is_ok() {
        return Ok(());
    }
    let backup_path = path.with_extension("json.bak");
    if path.exists() {
        fs::rename(path, &backup_path).map_err(|error| {
            let _ = fs::remove_file(&temp_path);
            error.to_string()
        })?;
    }
    match fs::rename(&temp_path, path) {
        Ok(()) => {
            let _ = fs::remove_file(&backup_path);
            Ok(())
        }
        Err(error) => {
            let _ = fs::rename(&backup_path, path);
            let _ = fs::remove_file(&temp_path);
            Err(error.to_string())
        }
    }
}

fn persist_run(app: &AppHandle, run: &WorkflowRun) -> Result<(), String> {
    let _write = RUN_HISTORY_WRITE.lock().map_err(|e| e.to_string())?;
    let path = workflow_run_history_path(app);
    let mut history = read_workflow_run_history_from_path(&path)?;
    let safe = persisted_run(run);
    history.records.retain(|record| record.id != safe.id);
    history.records.push(safe);
    history
        .records
        .sort_by(|left, right| left.started_at.cmp(&right.started_at));
    while history.records.len() > MAX_RUN_HISTORY {
        let removable = history.records.iter().position(|record| {
            matches!(
                record.status,
                WorkflowRunStatus::Succeeded
                    | WorkflowRunStatus::Failed
                    | WorkflowRunStatus::Cancelled
                    | WorkflowRunStatus::Interrupted
            )
        });
        let Some(index) = removable else {
            break;
        };
        history.records.remove(index);
    }
    history.schema_version = RUN_HISTORY_SCHEMA_VERSION;
    write_workflow_run_history_to_path(&path, &history)
}

pub fn setup_run_history(app: &AppHandle) {
    let path = workflow_run_history_path(app);
    let Ok(mut history) = read_workflow_run_history_from_path(&path) else {
        return;
    };
    let now = unix_time_millis();
    let mut changed = false;
    for run in &mut history.records {
        if matches!(
            run.status,
            WorkflowRunStatus::Pending | WorkflowRunStatus::Running | WorkflowRunStatus::Waiting
        ) {
            run.status = WorkflowRunStatus::Interrupted;
            run.finished_at = Some(now);
            run.message = Some("workflow interrupted by application restart".into());
            for step in &mut run.steps {
                if matches!(
                    step.status,
                    WorkflowStepRunStatus::Running | WorkflowStepRunStatus::Waiting
                ) {
                    step.status = WorkflowStepRunStatus::Cancelled;
                    step.message = Some("interrupted by application restart".into());
                }
            }
            changed = true;
        }
    }
    if changed {
        let _ = write_workflow_run_history_to_path(&path, &history);
    }
}

fn emit_run(app: &AppHandle, inner: &WorkflowEngineInner, run_id: &str) {
    let snapshot = inner
        .runs
        .lock()
        .ok()
        .and_then(|runs| runs.get(run_id).cloned());
    if let Some(snapshot) = snapshot {
        publish_run(app, &snapshot);
    }
}

fn publish_run(app: &AppHandle, snapshot: &WorkflowRun) {
    if let Err(error) = persist_run(app, snapshot) {
        eprintln!("failed to persist workflow run: {error}");
        let _ = app.emit(
            "workflow-run-history-error",
            "运行状态已更新，但本地历史写入失败",
        );
    }
    let _ = app.emit(
            "project-run-summary",
            serde_json::json!({
                "runId": snapshot.id,
                "projectId": snapshot.operations_launch.as_ref().map(|l| &l.project_id).or(snapshot.project_id.as_ref()),
                "name": snapshot.workflow_name,
                "status": snapshot.status,
            }),
        );
    let _ = app.emit("workflow-run-status", snapshot);
}

pub(crate) fn record_preflight_failure(
    app: &AppHandle,
    launch: OperationsLaunch,
    worktree_id: Option<String>,
    recipe_revision: Option<String>,
    failure: RunFailure,
) -> String {
    let now = unix_time_millis();
    let summary = failure.summary();
    let run = WorkflowRun {
        id: generate_id(),
        workflow_id: format!("preflight/{}/{}", launch.project_id, launch.plan_id),
        workflow_name: "启动预检".into(),
        launch_revision: None,
        worktree_id,
        recipe_revision,
        started_at: now,
        finished_at: Some(now),
        project_id: None,
        config_id: None,
        config_name: None,
        operations_launch: Some(launch),
        trigger: WorkflowRunTrigger::Manual,
        status: WorkflowRunStatus::Failed,
        current_step_id: None,
        steps: vec![WorkflowStepRun {
            step_id: "preflight".into(),
            name: "启动预检".into(),
            status: WorkflowStepRunStatus::Failed,
            attempt: 1,
            failure: Some(failure),
            external_reuse: false,
            message: Some(summary.clone()),
            output: None,
            outputs: None,
            artifacts: None,
            terminal_session_id: None,
        }],
        message: Some(summary),
    };
    publish_run(app, &run);
    run.id
}

fn unix_time_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn schedule_stamp(path: &Path) -> Option<(std::time::SystemTime, u64)> {
    let meta = fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

fn scheduler_delay(next: Option<u64>, now: u64, watching: bool) -> Duration {
    // Bound the delay on platforms whose monotonic clock pauses during sleep.
    // With no watcher, keep the original one-second responsiveness via stat only.
    let limit = if !watching {
        1_000
    } else if next.is_some() {
        5_000
    } else {
        30_000
    };
    Duration::from_millis(next.map_or(limit, |at| at.saturating_sub(now).min(limit)))
}

pub fn setup_scheduler(app: AppHandle) {
    let inner = app.state::<WorkflowEngineState>().inner.clone();
    tauri::async_runtime::spawn(async move {
        let path = config::config_path(&app);
        let changed = Arc::new(tokio::sync::Notify::new());
        let watcher = crate::entries::watch_app_data(&app, &path, changed.clone());
        let mut stamp = schedule_stamp(&path);
        let mut next = None;
        let mut reload = true;
        loop {
            let now = unix_time_millis();
            let current = schedule_stamp(&path);
            if reload || current != stamp || next.is_some_and(|at| at <= now) {
                stamp = current;
                // Re-read before dispatch so an externally removed or disabled workflow
                // cannot run from an old snapshot, even if the OS lost its notification.
                next = scheduler_tick(&app, inner.clone());
            }
            let delay = scheduler_delay(next, unix_time_millis(), watcher.is_some());
            reload = tokio::time::timeout(delay, changed.notified())
                .await
                .is_ok();
            if watcher.is_none() {
                crate::entries::notify_pending_pet_events(&app);
            }
        }
    });
}

fn schedule_due(
    schedules: &mut HashMap<String, WorkflowScheduleRuntime>,
    workflow_id: &str,
    interval_minutes: u64,
    now: u64,
) -> bool {
    let interval_ms = interval_minutes.saturating_mul(60_000);
    schedule_due_at(
        schedules,
        workflow_id,
        format!("interval:{interval_minutes}"),
        now.saturating_add(interval_ms),
        now,
    )
}

fn parse_daily_time(value: &str) -> Option<(u32, u32)> {
    if value.len() != 5 || value.as_bytes().get(2) != Some(&b':') {
        return None;
    }
    let hour = value.get(0..2)?.parse::<u32>().ok()?;
    let minute = value.get(3..5)?.parse::<u32>().ok()?;
    (hour < 24 && minute < 60).then_some((hour, minute))
}

fn next_daily_run_at(now: u64, daily_time: &str) -> Option<u64> {
    let (hour, minute) = parse_daily_time(daily_time)?;
    let now_i64 = i64::try_from(now).ok()?;
    let now_local = Local.timestamp_millis_opt(now_i64).single()?;

    for offset in 0..=2 {
        let date = now_local.date_naive().checked_add_days(Days::new(offset))?;
        let naive = date.and_hms_opt(hour, minute, 0)?;
        let candidates = match Local.from_local_datetime(&naive) {
            LocalResult::Single(value) => vec![value],
            LocalResult::Ambiguous(first, second) => vec![first, second],
            LocalResult::None => continue,
        };
        if let Some(next) = candidates
            .into_iter()
            .map(|value| value.timestamp_millis())
            .filter(|value| *value > now_i64)
            .min()
        {
            return u64::try_from(next).ok();
        }
    }
    None
}

fn schedule_due_at(
    schedules: &mut HashMap<String, WorkflowScheduleRuntime>,
    workflow_id: &str,
    signature: String,
    next_run_at: u64,
    now: u64,
) -> bool {
    let runtime =
        schedules
            .entry(workflow_id.to_string())
            .or_insert_with(|| WorkflowScheduleRuntime {
                signature: signature.clone(),
                next_run_at,
            });
    if runtime.signature != signature {
        runtime.signature = signature;
        runtime.next_run_at = next_run_at;
        return false;
    }
    if now < runtime.next_run_at {
        return false;
    }
    runtime.next_run_at = next_run_at;
    true
}

fn daily_schedule_due(
    schedules: &mut HashMap<String, WorkflowScheduleRuntime>,
    workflow_id: &str,
    daily_time: &str,
    now: u64,
) -> bool {
    let Some(next_run_at) = next_daily_run_at(now, daily_time) else {
        return false;
    };
    schedule_due_at(
        schedules,
        workflow_id,
        format!("daily:{daily_time}"),
        next_run_at,
        now,
    )
}

fn scheduler_tick(app: &AppHandle, inner: Arc<WorkflowEngineInner>) -> Option<u64> {
    let Ok(config) = config::load_config(app.clone()) else {
        // A non-atomic external edit may be temporarily unreadable.
        return Some(unix_time_millis().saturating_add(5_000));
    };
    let now = unix_time_millis();
    let mut due = Vec::new();
    let mut configured = HashSet::new();

    if let Ok(mut schedules) = inner.schedules.lock() {
        for workflow in config.workflows {
            let Some(schedule) = workflow
                .schedule
                .as_ref()
                .filter(|schedule| schedule.enabled)
            else {
                continue;
            };
            if !workflow.enabled {
                continue;
            }

            let is_due = match schedule.mode.as_str() {
                "interval"
                    if (MIN_SCHEDULE_INTERVAL_MINUTES..=MAX_SCHEDULE_INTERVAL_MINUTES)
                        .contains(&schedule.interval_minutes) =>
                {
                    schedule_due(&mut schedules, &workflow.id, schedule.interval_minutes, now)
                }
                "daily" if parse_daily_time(&schedule.daily_time).is_some() => {
                    daily_schedule_due(&mut schedules, &workflow.id, &schedule.daily_time, now)
                }
                _ => continue,
            };
            configured.insert(workflow.id.clone());
            if is_due {
                due.push(workflow);
            }
        }
        schedules.retain(|workflow_id, _| configured.contains(workflow_id));
    }

    for workflow in due {
        let _ = start_workflow_definition(
            app.clone(),
            inner.clone(),
            workflow,
            WorkflowRunTrigger::Schedule,
            None,
        );
    }
    let schedules = inner.schedules.lock().ok()?;
    schedules.values().map(|schedule| schedule.next_run_at).min()
}

fn update_run<F>(app: &AppHandle, inner: &WorkflowEngineInner, run_id: &str, update: F)
where
    F: FnOnce(&mut WorkflowRun),
{
    if let Ok(mut runs) = inner.runs.lock() {
        if let Some(run) = runs.get_mut(run_id) {
            update(run);
            if matches!(
                run.status,
                WorkflowRunStatus::Succeeded
                    | WorkflowRunStatus::Failed
                    | WorkflowRunStatus::Cancelled
                    | WorkflowRunStatus::Interrupted
            ) && run.finished_at.is_none()
            {
                run.finished_at = Some(unix_time_millis());
            }
        }
    }
    emit_run(app, inner, run_id);
}

fn update_step(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step_id: &str,
    status: WorkflowStepRunStatus,
    message: Option<String>,
) {
    update_run(app, inner, run_id, |run| {
        run.current_step_id = Some(step_id.to_string());
        if let Some(step) = run.steps.iter_mut().find(|step| step.step_id == step_id) {
            step.failure = (status == WorkflowStepRunStatus::Failed)
                .then(|| RunFailure::execution(message.as_deref().unwrap_or_default()));
            step.status = status;
            step.message = message;
        }
    });
}

fn attach_step_terminal(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step_id: &str,
    session_id: String,
) {
    update_run(app, inner, run_id, |run| {
        if let Some(step) = run.steps.iter_mut().find(|step| step.step_id == step_id) {
            step.terminal_session_id = Some(session_id);
        }
    });
}

fn set_step_attempt(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step_id: &str,
    attempt: u32,
) {
    update_run(app, inner, run_id, |run| {
        if let Some(step) = run.steps.iter_mut().find(|step| step.step_id == step_id) {
            step.attempt = attempt;
        }
    });
}

fn is_cancelled(inner: &WorkflowEngineInner, run_id: &str) -> bool {
    inner
        .cancelled
        .lock()
        .map(|cancelled| cancelled.contains(run_id))
        .unwrap_or(true)
}

fn retry_policy(step: &WorkflowStep) -> (u32, u64) {
    step.retry
        .as_ref()
        .map(|retry| {
            (
                retry.max_attempts.clamp(1, MAX_RETRY_ATTEMPTS),
                retry.delay_ms,
            )
        })
        .unwrap_or((1, 0))
}

fn should_retry(error: &str, attempt: u32, max_attempts: u32) -> bool {
    attempt < max_attempts && error != CANCELLED && error != INTERACTION_CANCELLED
}

fn workflow_terminal_session_id(run_id: &str, step_id: &str, attempt: u32) -> String {
    format!("workflow-{run_id}-{step_id}-attempt-{attempt}")
}

async fn cancellable_sleep(
    inner: &WorkflowEngineInner,
    run_id: &str,
    duration: Duration,
) -> Result<(), String> {
    let started = Instant::now();
    while started.elapsed() < duration {
        if is_cancelled(inner, run_id) {
            return Err(CANCELLED.into());
        }
        let remaining = duration.saturating_sub(started.elapsed());
        tokio::time::sleep(remaining.min(Duration::from_millis(100))).await;
    }
    Ok(())
}

fn evaluate_condition(
    condition: &StepCondition,
    previous: Option<&WorkflowStepRunStatus>,
) -> Result<bool, String> {
    match condition {
        StepCondition::Always => Ok(true),
        StepCondition::PreviousSuccess => {
            Ok(matches!(previous, Some(WorkflowStepRunStatus::Succeeded)))
        }
        StepCondition::PreviousFailed => {
            Ok(matches!(previous, Some(WorkflowStepRunStatus::Failed)))
        }
        StepCondition::Platform { platform } => {
            let current = match current_platform() {
                Platform::Macos => "macos",
                Platform::Windows => "windows",
                Platform::Other => "linux",
            };
            Ok(platform == current)
        }
        StepCondition::PathExists { path } => Ok(Path::new(path).exists()),
        StepCondition::EnvEquals { name, value } => {
            if name.is_empty()
                || !name
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '_')
            {
                return Err("invalid environment variable name".into());
            }
            Ok(std::env::var(name)
                .map(|actual| actual == *value)
                .unwrap_or(false))
        }
    }
}

fn execute_action(app: &AppHandle, action: &Action) -> Result<(), String> {
    if matches!(action, Action::Capability { .. }) {
        return Err("capability actions can only run inside a workflow".into());
    }
    if let Action::Builtin { feature, .. } = action {
        return match feature.as_str() {
            "clipboard" => crate::builtins::clipboard::show_clipboard_window(app.clone()),
            "json" => crate::builtins::json::toggle_json_helper_window(app.clone()),
            "totp" => crate::builtins::totp::toggle_totp_window(app.clone()),
            "remotedesk" => crate::builtins::remotedesk::toggle_remotedesk_window(app.clone()),
            "terminal" => crate::builtins::terminal::toggle_terminal_window(app.clone()),
            "screenshotai" => crate::builtins::screenshotai::show_screenshotai_window(app.clone()),
            "screenshot" => crate::builtins::screenshot::toggle_screenshot_window(app.clone()),
            "screenrecord" => crate::screenrecord_window::toggle_screenrecord_window(app.clone()),
            "webaccounts" => crate::builtins::webaccounts::toggle_webaccounts_window(app.clone()),
            "filehub" => crate::filehub::show(app, None),
            "quickmemory" => crate::builtins::quickmemory::toggle_quickmemory_window(app.clone()),
            "operations" => crate::operations::show_operations_window(app.clone(), None, None, None, None),
            crate::builtins::codexremote::LABEL => {
                crate::builtins::codexremote::toggle_codexremote_window(app.clone())
            }
            "projecttasks" => {
                crate::builtins::projecttasks::toggle_projecttasks_window(app.clone())
            }
            _ => Err(format!("unknown builtin feature: {feature}")),
        };
    }
    if let Action::Plugin {
        plugin_id,
        action_id,
        ..
    } = action
    {
        return crate::plugin_manager::open_plugin_window(
            app.clone(),
            plugin_id.clone(),
            action_id.clone(),
        );
    }
    let terminal_state = app.state::<TerminalState>();
    let value = serde_json::to_value(action).map_err(|error| error.to_string())?;
    actions::execute_action_value(app, value, terminal_state.inner())
}

pub(crate) fn execute_bound_action(app: &AppHandle, action: &Action) -> Result<(), String> {
    if let Action::File { target, .. } = action {
        return actions::execute_keyboard_file(app.clone(), target.clone());
    }
    if let Action::Workflow { workflow_id, .. } = action {
        let config = config::load_config(app.clone())?;
        let workflow = config
            .workflows
            .into_iter()
            .find(|workflow| workflow.id == *workflow_id)
            .ok_or_else(|| "workflow not found".to_string())?;
        let state = app.state::<WorkflowEngineState>();
        start_workflow_definition(
            app.clone(),
            state.inner.clone(),
            workflow,
            WorkflowRunTrigger::Manual,
            None,
        )?;
        return Ok(());
    }

    execute_action(app, action)
}

fn script_command_spec(action: &Action) -> Result<(String, Vec<String>), String> {
    let Action::Script {
        shell,
        content,
        file,
        ..
    } = action
    else {
        return Err("managed process execution requires a script action".into());
    };
    let source = content
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .or(file.as_deref())
        .ok_or_else(|| "script content or file is required".to_string())?;

    let spec = match shell.as_str() {
        "git_bash" if cfg!(windows) => (
            crate::builtins::projecttasks::git_bash_program()?,
            vec!["-lc".into(), source.into()],
        ),
        "powershell" => {
            let program = if cfg!(target_os = "windows") {
                "powershell.exe"
            } else {
                "pwsh"
            };
            (
                program.to_string(),
                vec!["-NoProfile".into(), "-Command".into(), source.into()],
            )
        }
        "cmd" | "bat" => ("cmd".into(), vec!["/C".into(), source.into()]),
        "wsl" => (
            "wsl".into(),
            vec!["-e".into(), "sh".into(), "-lc".into(), source.into()],
        ),
        _ => {
            let program = if cfg!(target_os = "macos") {
                "/bin/zsh"
            } else {
                "/bin/sh"
            };
            (program.to_string(), vec!["-lc".into(), source.into()])
        }
    };
    Ok(spec)
}

fn uses_managed_script_process(action: &Action) -> bool {
    matches!(action, Action::Script { .. })
}

async fn run_script_to_exit(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step_id: &str,
    action: &Action,
    success_codes: &[i32],
    timeout_ms: u64,
    attempt: u32,
) -> Result<Option<String>, String> {
    let (cmd, args) = script_command_spec(action)?;
    let terminal_state = app.state::<TerminalState>();
    let session_id = workflow_terminal_session_id(run_id, step_id, attempt);
    let process = ProcessLifetime::register(inner, &session_id)?;
    attach_step_terminal(app, inner, run_id, step_id, session_id.clone());
    let session_id_for_cleanup = session_id.clone();
    let (mut child, captured_output, reader_done) = crate::builtins::terminal::spawn_pty_process(
        app.clone(),
        &terminal_state,
        session_id,
        cmd,
        args,
        96,
        20,
    )?;
    let mut killer = child.clone_killer();
    let wait = tokio::task::spawn_blocking(move || {
        let _process = process;
        child.wait().map_err(|error| error.to_string())
    });
    tokio::pin!(wait);

    tokio::select! {
        result = &mut wait => {
            let status = result
                .map_err(|error| error.to_string())?
                .map_err(|error| error.to_string())?;
            let code = status.exit_code() as i32;
            wait_for_terminal_reader(reader_done).await;
            let output = captured_output
                .lock()
                .ok()
                .and_then(|output| process_output_tail(&output));
            crate::builtins::terminal::remove_pty_session(&terminal_state, &session_id_for_cleanup);
            if success_codes.contains(&code) {
                Ok(output)
            } else {
                Err(script_exit_error(code, output))
            }
        }
        _ = cancellable_sleep(inner, run_id, Duration::from_millis(timeout_ms)) => {
            if is_cancelled(inner, run_id) {
                let _ = killer.kill();
                crate::builtins::terminal::remove_pty_session(&terminal_state, &session_id_for_cleanup);
                Err(CANCELLED.into())
            } else {
                let _ = killer.kill();
                crate::builtins::terminal::remove_pty_session(&terminal_state, &session_id_for_cleanup);
                Err(format!("script timed out after {timeout_ms} ms"))
            }
        }
    }
}

async fn wait_for_terminal_reader(reader_done: Receiver<()>) {
    let _ =
        tokio::task::spawn_blocking(move || reader_done.recv_timeout(Duration::from_secs(2))).await;
}

fn captured_script_output(output: &Arc<Mutex<Vec<u8>>>) -> Option<String> {
    output
        .lock()
        .ok()
        .and_then(|output| process_output_tail(&output))
}

fn script_exit_error(code: i32, output: Option<String>) -> String {
    match output {
        Some(detail) => format!("script exited with code {code}: {detail}"),
        None => format!("script exited with code {code}"),
    }
}

fn detach_script_process(
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    reader_done: Receiver<()>,
    process: ProcessLifetime,
) {
    std::thread::spawn(move || {
        let _ = child.wait();
        drop(process);
        let _ = reader_done.recv_timeout(Duration::from_secs(2));
    });
}

async fn run_script_until_started(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step_id: &str,
    action: &Action,
    stabilization_ms: u64,
    attempt: u32,
) -> Result<Option<String>, String> {
    let (cmd, args) = script_command_spec(action)?;
    let terminal_state = app.state::<TerminalState>();
    let session_id = workflow_terminal_session_id(run_id, step_id, attempt);
    let process = ProcessLifetime::register(inner, &session_id)?;
    attach_step_terminal(app, inner, run_id, step_id, session_id.clone());
    let (mut child, output, reader_done) = crate::builtins::terminal::spawn_pty_process(
        app.clone(),
        &terminal_state,
        session_id,
        cmd,
        args,
        96,
        20,
    )?;
    let mut killer = child.clone_killer();
    let started = Instant::now();
    let stabilization = Duration::from_millis(stabilization_ms);

    while started.elapsed() < stabilization {
        if is_cancelled(inner, run_id) {
            let _ = killer.kill();
            detach_script_process(child, reader_done, process);
            return Err(CANCELLED.into());
        }
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            let code = status.exit_code() as i32;
            wait_for_terminal_reader(reader_done).await;
            let captured = captured_script_output(&output);
            return if code == 0 {
                Ok(captured)
            } else {
                Err(script_exit_error(code, captured))
            };
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let captured = captured_script_output(&output);
    detach_script_process(child, reader_done, process);
    Ok(captured)
}

async fn run_script_until_port_ready(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step_id: &str,
    action: &Action,
    host: &str,
    port: u16,
    interval_ms: u64,
    timeout_ms: u64,
    attempt: u32,
) -> Result<Option<String>, String> {
    let (cmd, args) = script_command_spec(action)?;
    let terminal_state = app.state::<TerminalState>();
    let session_id = workflow_terminal_session_id(run_id, step_id, attempt);
    let process = ProcessLifetime::register(inner, &session_id)?;
    attach_step_terminal(app, inner, run_id, step_id, session_id.clone());
    let (child, output, reader_done) = crate::builtins::terminal::spawn_pty_process(
        app.clone(),
        &terminal_state,
        session_id,
        cmd,
        args,
        96,
        20,
    )?;
    let mut child = Some(child);
    let mut reader_done = Some(reader_done);
    let mut killer = child.as_mut().expect("script child").clone_killer();
    let started = Instant::now();
    let timeout = Duration::from_millis(timeout_ms);

    while started.elapsed() < timeout {
        if is_cancelled(inner, run_id) {
            if let (Some(child), Some(done)) = (child, reader_done) {
                let _ = killer.kill();
                detach_script_process(child, done, process);
            }
            return Err(CANCELLED.into());
        }
        if TcpStream::connect((host, port)).await.is_ok() {
            let captured = captured_script_output(&output);
            if let (Some(child), Some(reader_done)) = (child.take(), reader_done.take()) {
                detach_script_process(child, reader_done, process);
            }
            return Ok(captured);
        }
        if let Some(active_child) = child.as_mut() {
            if let Some(status) = active_child.try_wait().map_err(|error| error.to_string())? {
                let code = status.exit_code() as i32;
                child = None;
                if let Some(done) = reader_done.take() {
                    wait_for_terminal_reader(done).await;
                }
                if code != 0 {
                    return Err(script_exit_error(code, captured_script_output(&output)));
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(interval_ms)).await;
    }

    if let (Some(child), Some(done)) = (child, reader_done) {
        let _ = killer.kill();
        detach_script_process(child, done, process);
    }
    Err(format!(
        "port {host}:{port} was not ready after {timeout_ms} ms"
    ))
}

async fn run_script_for_duration(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step_id: &str,
    action: &Action,
    duration_ms: u64,
    attempt: u32,
) -> Result<Option<String>, String> {
    let (cmd, args) = script_command_spec(action)?;
    let terminal_state = app.state::<TerminalState>();
    let session_id = workflow_terminal_session_id(run_id, step_id, attempt);
    let process = ProcessLifetime::register(inner, &session_id)?;
    attach_step_terminal(app, inner, run_id, step_id, session_id.clone());
    let (child, output, reader_done) = crate::builtins::terminal::spawn_pty_process(
        app.clone(),
        &terminal_state,
        session_id,
        cmd,
        args,
        96,
        20,
    )?;
    let mut child = Some(child);
    let mut reader_done = Some(reader_done);
    let mut killer = child.as_mut().expect("script child").clone_killer();
    let started = Instant::now();
    let duration = Duration::from_millis(duration_ms);

    while started.elapsed() < duration {
        if is_cancelled(inner, run_id) {
            if let (Some(child), Some(done)) = (child, reader_done) {
                let _ = killer.kill();
                detach_script_process(child, done, process);
            }
            return Err(CANCELLED.into());
        }
        if let Some(active_child) = child.as_mut() {
            if let Some(status) = active_child.try_wait().map_err(|error| error.to_string())? {
                let code = status.exit_code() as i32;
                child = None;
                if let Some(done) = reader_done.take() {
                    wait_for_terminal_reader(done).await;
                }
                if code != 0 {
                    return Err(script_exit_error(code, captured_script_output(&output)));
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let captured = captured_script_output(&output);
    if let (Some(child), Some(reader_done)) = (child.take(), reader_done.take()) {
        detach_script_process(child, reader_done, process);
    }
    Ok(captured)
}

const MAX_PROCESS_OUTPUT_CHARS: usize = 16 * 1024;
const PROCESS_OUTPUT_HEAD_CHARS: usize = 4 * 1024;
const PROCESS_OUTPUT_OMISSION: &str = "\n... 输出过长，已省略中间内容 ...\n";

fn normalize_terminal_output(text: &str) -> String {
    let mut lines = String::with_capacity(text.len());
    let mut current_line = String::new();
    let mut characters = text.chars().peekable();

    while let Some(character) = characters.next() {
        match character {
            '\u{1b}' => match characters.next() {
                Some('[') => {
                    for control in characters.by_ref() {
                        if ('@'..='~').contains(&control) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    while let Some(control) = characters.next() {
                        if control == '\u{7}' {
                            break;
                        }
                        if control == '\u{1b}' && characters.peek() == Some(&'\\') {
                            characters.next();
                            break;
                        }
                    }
                }
                Some(_) | None => {}
            },
            '\r' => {
                if characters.peek() == Some(&'\n') {
                    characters.next();
                    lines.push_str(&current_line);
                    lines.push('\n');
                    current_line.clear();
                } else {
                    current_line.clear();
                }
            }
            '\n' => {
                lines.push_str(&current_line);
                lines.push('\n');
                current_line.clear();
            }
            '\u{8}' => {
                current_line.pop();
            }
            '\t' => current_line.push('\t'),
            value if value.is_control() => {}
            value => current_line.push(value),
        }
    }
    lines.push_str(&current_line);
    lines
}

fn process_output_tail(output: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(output);
    let normalized = normalize_terminal_output(&text);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return None;
    }

    let chars = trimmed.chars().collect::<Vec<_>>();
    if chars.len() <= MAX_PROCESS_OUTPUT_CHARS {
        return Some(trimmed.into());
    }

    let tail_chars = MAX_PROCESS_OUTPUT_CHARS - PROCESS_OUTPUT_HEAD_CHARS;
    let mut summarized =
        String::with_capacity(MAX_PROCESS_OUTPUT_CHARS + PROCESS_OUTPUT_OMISSION.len());
    summarized.extend(chars.iter().take(PROCESS_OUTPUT_HEAD_CHARS));
    summarized.push_str(PROCESS_OUTPUT_OMISSION);
    let mut tail = chars.iter().rev().take(tail_chars).collect::<Vec<_>>();
    tail.reverse();
    summarized.extend(tail);
    Some(summarized)
}

async fn wait_for_port(
    inner: &WorkflowEngineInner,
    run_id: &str,
    host: &str,
    port: u16,
    interval_ms: u64,
    timeout_ms: u64,
) -> Result<(), String> {
    let started = Instant::now();
    let timeout = Duration::from_millis(timeout_ms);
    while started.elapsed() < timeout {
        if is_cancelled(inner, run_id) {
            return Err(CANCELLED.into());
        }
        if TcpStream::connect((host, port)).await.is_ok() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(interval_ms)).await;
    }
    Err(format!(
        "port {host}:{port} was not ready after {timeout_ms} ms"
    ))
}

async fn wait_for_manual(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step: &WorkflowStep,
    timeout_ms: Option<u64>,
) -> Result<(), String> {
    let _ = app.emit(
        "workflow-manual-confirmation-required",
        serde_json::json!({ "runId": run_id, "stepId": step.id, "stepName": step.name }),
    );
    let started = Instant::now();
    loop {
        if is_cancelled(inner, run_id) {
            return Err(CANCELLED.into());
        }
        let key = (run_id.to_string(), step.id.clone());
        if inner
            .manual_confirmations
            .lock()
            .map(|mut confirmations| confirmations.remove(&key))
            .unwrap_or(false)
        {
            return Ok(());
        }
        if timeout_ms
            .map(|timeout| started.elapsed() >= Duration::from_millis(timeout))
            .unwrap_or(false)
        {
            return Err("manual confirmation timed out".into());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

struct StepExecutionResult {
    output: Option<String>,
    outputs: Option<Map<String, Value>>,
    artifacts: Option<Vec<WorkflowCapabilityArtifact>>,
    message: Option<String>,
}

impl StepExecutionResult {
    fn legacy(output: Option<String>) -> Self {
        Self {
            output,
            outputs: None,
            artifacts: None,
            message: None,
        }
    }
}

async fn execute_step(
    app: &AppHandle,
    inner: &WorkflowEngineInner,
    run_id: &str,
    step: &WorkflowStep,
    context: &CapabilityReferenceContext,
    attempt: u32,
) -> Result<StepExecutionResult, String> {
    if let Action::Capability {
        capability_id,
        inputs,
        ..
    } = &step.action
    {
        if !matches!(step.completion, CompletionRule::CapabilityCompleted) {
            return Err("capability action requires capability_completed".into());
        }
        let resolved_inputs = workflow_capabilities::resolve_inputs(inputs, context)?;
        let execution =
            workflow_capabilities::execute(app, capability_id, &resolved_inputs, run_id, &step.id);
        tokio::pin!(execution);
        let execution_result = loop {
            tokio::select! {
                result = &mut execution => break result,
                _ = tokio::time::sleep(Duration::from_millis(100)) => {
                    if is_cancelled(inner, run_id) {
                        crate::builtins::screenshot::cancel_workflow_capture(
                            app,
                            run_id,
                            &step.id,
                        );
                        return Err(CANCELLED.into());
                    }
                }
            }
        };
        let execution_result = match execution_result {
            Err(error) if is_interaction_cancelled_error(&error) => {
                return Err(INTERACTION_CANCELLED.into())
            }
            result => result?,
        };
        let CapabilityExecutionResult {
            message,
            outputs,
            artifacts,
        } = execution_result;
        return Ok(StepExecutionResult {
            output: None,
            outputs: Some(outputs),
            artifacts: (!artifacts.is_empty()).then_some(artifacts),
            message: Some(message),
        });
    }

    if uses_managed_script_process(&step.action) {
        let output = match &step.completion {
            CompletionRule::ActionResolved => {
                run_script_to_exit(
                    app,
                    inner,
                    run_id,
                    &step.id,
                    &step.action,
                    &[0],
                    DEFAULT_SCRIPT_TIMEOUT_MS,
                    attempt,
                )
                .await
            }
            CompletionRule::ProcessStarted {
                stabilization_ms, ..
            } => {
                run_script_until_started(
                    app,
                    inner,
                    run_id,
                    &step.id,
                    &step.action,
                    *stabilization_ms,
                    attempt,
                )
                .await
            }
            CompletionRule::ProcessExit {
                success_codes,
                timeout_ms,
            } => {
                run_script_to_exit(
                    app,
                    inner,
                    run_id,
                    &step.id,
                    &step.action,
                    success_codes,
                    *timeout_ms,
                    attempt,
                )
                .await
            }
            CompletionRule::PortReady {
                host,
                port,
                interval_ms,
                timeout_ms,
            } => {
                run_script_until_port_ready(
                    app,
                    inner,
                    run_id,
                    &step.id,
                    &step.action,
                    host,
                    *port,
                    *interval_ms,
                    *timeout_ms,
                    attempt,
                )
                .await
            }
            CompletionRule::Timer { duration_ms } => {
                run_script_for_duration(
                    app,
                    inner,
                    run_id,
                    &step.id,
                    &step.action,
                    *duration_ms,
                    attempt,
                )
                .await
            }
            CompletionRule::Manual { timeout_ms } => {
                let output = run_script_to_exit(
                    app,
                    inner,
                    run_id,
                    &step.id,
                    &step.action,
                    &[0],
                    timeout_ms.unwrap_or(DEFAULT_SCRIPT_TIMEOUT_MS),
                    attempt,
                )
                .await?;
                wait_for_manual(app, inner, run_id, step, *timeout_ms).await?;
                Ok(output)
            }
            CompletionRule::CapabilityCompleted => {
                Err("capability_completed requires a capability action".into())
            }
            CompletionRule::WindowReady { .. } => {
                Err("window_ready adapter is not available".into())
            }
            CompletionRule::UrlReady { .. } => Err("url_ready adapter is not available".into()),
            CompletionRule::ConnectionReady { .. } => {
                Err("connection_ready adapter is not available".into())
            }
        }?;
        return Ok(StepExecutionResult::legacy(output));
    }

    let output = match &step.completion {
        CompletionRule::ActionResolved => execute_action(app, &step.action).map(|_| None),
        CompletionRule::CapabilityCompleted => {
            Err("capability_completed requires a capability action".into())
        }
        CompletionRule::ProcessStarted {
            stabilization_ms, ..
        } => {
            execute_action(app, &step.action)?;
            cancellable_sleep(inner, run_id, Duration::from_millis(*stabilization_ms))
                .await
                .map(|_| None)
        }
        CompletionRule::ProcessExit {
            success_codes,
            timeout_ms,
        } => {
            run_script_to_exit(
                app,
                inner,
                run_id,
                &step.id,
                &step.action,
                success_codes,
                *timeout_ms,
                attempt,
            )
            .await
        }
        CompletionRule::PortReady {
            host,
            port,
            interval_ms,
            timeout_ms,
        } => {
            execute_action(app, &step.action)?;
            wait_for_port(inner, run_id, host, *port, *interval_ms, *timeout_ms)
                .await
                .map(|_| None)
        }
        CompletionRule::Timer { duration_ms } => {
            execute_action(app, &step.action)?;
            cancellable_sleep(inner, run_id, Duration::from_millis(*duration_ms))
                .await
                .map(|_| None)
        }
        CompletionRule::Manual { timeout_ms } => {
            execute_action(app, &step.action)?;
            wait_for_manual(app, inner, run_id, step, *timeout_ms)
                .await
                .map(|_| None)
        }
        CompletionRule::WindowReady { .. } => Err("window_ready adapter is not available".into()),
        CompletionRule::UrlReady { .. } => Err("url_ready adapter is not available".into()),
        CompletionRule::ConnectionReady { .. } => {
            Err("connection_ready adapter is not available".into())
        }
    }?;
    Ok(StepExecutionResult::legacy(output))
}

async fn execute_workflow(
    app: AppHandle,
    inner: Arc<WorkflowEngineInner>,
    workflow: WorkflowDefinition,
    run_id: String,
    selected_config: Option<WorkflowConfigFile>,
    reused_steps: HashSet<String>,
) {
    update_run(&app, &inner, &run_id, |run| {
        run.status = WorkflowRunStatus::Running;
        run.message = Some("workflow started".into());
    });

    let mut previous_status: Option<WorkflowStepRunStatus> = None;
    let mut capability_context = CapabilityReferenceContext {
        run_id: run_id.clone(),
        workflow_id: workflow.id.clone(),
        workflow_name: workflow.name.clone(),
        config_id: selected_config.as_ref().map(|config| config.id.clone()),
        config_name: selected_config.as_ref().map(|config| config.name.clone()),
        config_path: selected_config.as_ref().map(|config| config.path.clone()),
        step_outputs: HashMap::new(),
    };
    for step in &workflow.steps {
        if is_cancelled(&inner, &run_id) {
            break;
        }
        if !step.enabled {
            update_step(
                &app,
                &inner,
                &run_id,
                &step.id,
                WorkflowStepRunStatus::Skipped,
                Some("step disabled".into()),
            );
            previous_status = Some(WorkflowStepRunStatus::Skipped);
            continue;
        }

        match evaluate_condition(&step.condition, previous_status.as_ref()) {
            Ok(false) => {
                update_step(
                    &app,
                    &inner,
                    &run_id,
                    &step.id,
                    WorkflowStepRunStatus::Skipped,
                    Some("condition not met".into()),
                );
                previous_status = Some(WorkflowStepRunStatus::Skipped);
                continue;
            }
            Err(error) => {
                update_step(
                    &app,
                    &inner,
                    &run_id,
                    &step.id,
                    WorkflowStepRunStatus::Failed,
                    Some(error),
                );
                break;
            }
            Ok(true) => {}
        }

        if reused_steps.contains(&step.id) {
            update_step(
                &app,
                &inner,
                &run_id,
                &step.id,
                WorkflowStepRunStatus::Succeeded,
                Some("已复用健康服务".into()),
            );
            previous_status = Some(WorkflowStepRunStatus::Succeeded);
            continue;
        }

        if step.delay_ms > 0
            && cancellable_sleep(&inner, &run_id, Duration::from_millis(step.delay_ms))
                .await
                .is_err()
        {
            break;
        }

        let waiting = matches!(
            step.completion,
            CompletionRule::PortReady { .. }
                | CompletionRule::Timer { .. }
                | CompletionRule::Manual { .. }
                | CompletionRule::ProcessExit { .. }
        ) || matches!(
            &step.action,
            Action::Capability { capability_id, .. }
                if workflow_capabilities::is_interactive(capability_id)
        );
        let (max_attempts, retry_delay_ms) = retry_policy(step);
        let mut attempt = 1;
        let mut retry_notes = Vec::new();
        let execution_result = loop {
            set_step_attempt(&app, &inner, &run_id, &step.id, attempt);
            update_step(
                &app,
                &inner,
                &run_id,
                &step.id,
                if waiting {
                    WorkflowStepRunStatus::Waiting
                } else {
                    WorkflowStepRunStatus::Running
                },
                Some(if max_attempts > 1 {
                    format!("executing step · attempt {attempt}/{max_attempts}")
                } else {
                    "executing step".into()
                }),
            );
            update_run(&app, &inner, &run_id, |run| {
                run.status = if waiting {
                    WorkflowRunStatus::Waiting
                } else {
                    WorkflowRunStatus::Running
                };
                run.message = Some(if max_attempts > 1 {
                    format!("{} · attempt {attempt}/{max_attempts}", step.name)
                } else {
                    format!("{} · executing", step.name)
                });
            });

            let result =
                execute_step(&app, &inner, &run_id, step, &capability_context, attempt).await;
            match result {
                Err(error) if should_retry(&error, attempt, max_attempts) => {
                    retry_notes.push(format!("第 {attempt}/{max_attempts} 次尝试失败：{error}"));
                    update_step(
                        &app,
                        &inner,
                        &run_id,
                        &step.id,
                        WorkflowStepRunStatus::Waiting,
                        Some(format!(
                            "attempt {attempt}/{max_attempts} failed · retrying in {retry_delay_ms} ms"
                        )),
                    );
                    update_run(&app, &inner, &run_id, |run| {
                        run.status = WorkflowRunStatus::Waiting;
                        run.message = Some(format!(
                            "{} · waiting to retry {}/{}",
                            step.name,
                            attempt + 1,
                            max_attempts
                        ));
                    });
                    if cancellable_sleep(&inner, &run_id, Duration::from_millis(retry_delay_ms))
                        .await
                        .is_err()
                    {
                        break Err(CANCELLED.into());
                    }
                    attempt += 1;
                }
                result => break result,
            }
        };

        match execution_result {
            Ok(mut result) => {
                if !retry_notes.is_empty() {
                    let retry_output = retry_notes.join("\n");
                    let combined_output = match result.output {
                        Some(output) => format!("{retry_output}\n{output}"),
                        None => retry_output,
                    };
                    result.output = process_output_tail(combined_output.as_bytes());
                }
                let completed_message = result
                    .message
                    .clone()
                    .unwrap_or_else(|| "step completed".into());
                update_step(
                    &app,
                    &inner,
                    &run_id,
                    &step.id,
                    WorkflowStepRunStatus::Succeeded,
                    Some(if max_attempts > 1 {
                        format!("attempt {attempt}/{max_attempts} succeeded · {completed_message}")
                    } else {
                        completed_message
                    }),
                );
                if let Some(outputs) = result.outputs {
                    capability_context
                        .step_outputs
                        .insert(step.id.clone(), outputs.clone());
                    update_run(&app, &inner, &run_id, |run| {
                        if let Some(step_run) =
                            run.steps.iter_mut().find(|entry| entry.step_id == step.id)
                        {
                            step_run.outputs = Some(outputs);
                        }
                    });
                }
                if let Some(artifacts) = result.artifacts {
                    update_run(&app, &inner, &run_id, |run| {
                        if let Some(step_run) =
                            run.steps.iter_mut().find(|entry| entry.step_id == step.id)
                        {
                            step_run.artifacts = Some(artifacts);
                        }
                    });
                }
                if let Some(output) = result.output {
                    update_run(&app, &inner, &run_id, |run| {
                        if let Some(step_run) =
                            run.steps.iter_mut().find(|entry| entry.step_id == step.id)
                        {
                            step_run.output = Some(output);
                        }
                    });
                }
                update_run(&app, &inner, &run_id, |run| {
                    run.status = WorkflowRunStatus::Running;
                });
                previous_status = Some(WorkflowStepRunStatus::Succeeded);
            }
            Err(error) if error == CANCELLED => {
                update_step(
                    &app,
                    &inner,
                    &run_id,
                    &step.id,
                    WorkflowStepRunStatus::Cancelled,
                    Some("step cancelled".into()),
                );
                break;
            }
            Err(error) if error == INTERACTION_CANCELLED => {
                update_step(
                    &app,
                    &inner,
                    &run_id,
                    &step.id,
                    WorkflowStepRunStatus::Cancelled,
                    Some("用户取消了交互".into()),
                );
                update_run(&app, &inner, &run_id, |run| {
                    run.status = WorkflowRunStatus::Cancelled;
                    run.message = Some(format!("{} · 用户取消", step.name));
                });
                return;
            }
            Err(error) => {
                if !retry_notes.is_empty() {
                    let retry_output = retry_notes.join("\n");
                    let output = process_output_tail(retry_output.as_bytes());
                    update_run(&app, &inner, &run_id, |run| {
                        if let Some(step_run) =
                            run.steps.iter_mut().find(|entry| entry.step_id == step.id)
                        {
                            step_run.output = output;
                        }
                    });
                }
                let error = if max_attempts > 1 {
                    format!("attempt {attempt}/{max_attempts} failed · {error}")
                } else {
                    error
                };
                update_step(
                    &app,
                    &inner,
                    &run_id,
                    &step.id,
                    WorkflowStepRunStatus::Failed,
                    Some(error.clone()),
                );
                previous_status = Some(WorkflowStepRunStatus::Failed);
                let policy = step
                    .on_failure
                    .as_deref()
                    .unwrap_or(workflow.failure_policy.as_str());
                if policy != "continue" {
                    update_run(&app, &inner, &run_id, |run| {
                        run.status = WorkflowRunStatus::Failed;
                        run.message = Some(format!("{} · {}", step.name, error));
                    });
                    return;
                }
            }
        }
    }

    if is_cancelled(&inner, &run_id) {
        update_run(&app, &inner, &run_id, |run| {
            run.status = WorkflowRunStatus::Cancelled;
            run.message = Some("workflow cancelled".into());
        });
    } else {
        let failed = inner
            .runs
            .lock()
            .ok()
            .and_then(|runs| runs.get(&run_id).cloned())
            .map(|run| {
                run.steps
                    .iter()
                    .any(|step| step.status == WorkflowStepRunStatus::Failed)
            })
            .unwrap_or(true);
        update_run(&app, &inner, &run_id, |run| {
            run.status = if failed {
                WorkflowRunStatus::Failed
            } else {
                WorkflowRunStatus::Succeeded
            };
            run.message = Some(if failed {
                "workflow completed with failures".into()
            } else {
                "workflow completed".into()
            });
            run.current_step_id = None;
        });
    }
}

fn selected_workflow_config(
    workflow: &WorkflowDefinition,
    requested_config_id: Option<&str>,
) -> Result<Option<WorkflowConfigFile>, String> {
    if workflow.config_files.is_empty() {
        return if requested_config_id.is_some() {
            Err("workflow does not define config files".into())
        } else {
            Ok(None)
        };
    }

    let selected_id = requested_config_id
        .or(workflow.default_config_id.as_deref())
        .ok_or_else(|| "workflow config files require a default selection".to_string())?;
    let selected = workflow
        .config_files
        .iter()
        .find(|config| config.id == selected_id)
        .cloned()
        .ok_or_else(|| "selected workflow config file was not found".to_string())?;
    if !Path::new(&selected.path).is_file() {
        return Err(format!("配置文件不存在：{}", selected.path));
    }
    Ok(Some(selected))
}

pub(crate) fn shell_quote(value: &str, shell: &str) -> String {
    match shell {
        "powershell" => format!("'{}'", value.replace('\'', "''")),
        "cmd" | "bat" => format!("\"{}\"", value.replace('"', "\"\"")),
        _ => format!("'{}'", value.replace('\'', "'\"'\"'")),
    }
}

fn replace_config_tokens(
    value: &str,
    config: &WorkflowConfigFile,
    quote_for: Option<&str>,
) -> String {
    let transform = |entry: &str| match quote_for {
        Some(shell) => shell_quote(entry, shell),
        None => entry.to_string(),
    };
    value
        .replace("${config.id}", &transform(&config.id))
        .replace("${config.name}", &transform(&config.name))
        .replace("${config.path}", &transform(&config.path))
}

fn apply_workflow_config(workflow: &mut WorkflowDefinition, config: &WorkflowConfigFile) {
    for step in &mut workflow.steps {
        match &mut step.action {
            Action::App { target, args, .. } => {
                *target = replace_config_tokens(target, config, None);
                if let Some(args) = args {
                    for arg in args {
                        *arg = replace_config_tokens(arg, config, None);
                    }
                }
            }
            Action::Folder {
                target,
                custom_opener,
                custom_opener_args,
                ..
            } => {
                *target = replace_config_tokens(target, config, None);
                if let Some(opener) = custom_opener {
                    *opener = replace_config_tokens(opener, config, None);
                }
                if let Some(args) = custom_opener_args {
                    *args = replace_config_tokens(args, config, None);
                }
            }
            Action::File { target, .. } | Action::Url { target, .. } => {
                *target = replace_config_tokens(target, config, None);
            }
            Action::Ssh { identity, .. } => {
                if let Some(identity) = identity {
                    *identity = replace_config_tokens(identity, config, None);
                }
            }
            Action::Script {
                shell,
                content,
                file,
                ..
            } => {
                if let Some(content) = content {
                    *content = replace_config_tokens(content, config, Some(shell));
                }
                if let Some(file) = file {
                    *file = replace_config_tokens(file, config, Some(shell));
                }
            }
            _ => {}
        }

        match &mut step.condition {
            StepCondition::PathExists { path } => {
                *path = replace_config_tokens(path, config, None);
            }
            StepCondition::EnvEquals { value, .. } => {
                *value = replace_config_tokens(value, config, None);
            }
            _ => {}
        }
    }
}

fn resolve_project_task_actions(
    app: &AppHandle,
    workflow: &mut WorkflowDefinition,
) -> Result<Option<String>, String> {
    let data_path = crate::builtins::projecttasks::projecttasks_data_path(app);
    let project_ids = workflow
        .steps
        .iter()
        .filter_map(|step| match &step.action {
            Action::ProjectTask { project_id, .. } => Some(project_id.clone()),
            _ => None,
        })
        .collect::<HashSet<_>>();

    for step in &mut workflow.steps {
        let Action::ProjectTask {
            name,
            icon,
            project_id,
            provider,
            source_key,
            file,
            task_name,
        } = step.action.clone()
        else {
            continue;
        };
        let command = crate::builtins::projecttasks::resolve_project_task_command(
            &data_path,
            &project_id,
            &provider,
            &source_key,
            &file,
            &task_name,
        )?;
        step.action = Action::Script {
            name,
            icon,
            shell: "terminal".into(),
            content: Some(command),
            file: None,
        };
    }

    Ok((project_ids.len() == 1)
        .then(|| project_ids.into_iter().next())
        .flatten())
}

pub(crate) struct PreparedWorkflow {
    reused_steps: HashSet<String>,
    external_reuse: HashSet<String>,
    pub(crate) worktree_id: Option<String>,
    pub(crate) launch_revision: Option<String>,
    workflow: WorkflowDefinition,
    pub(crate) project_id: Option<String>,
    selected_config: Option<WorkflowConfigFile>,
}

pub(crate) fn prepare_workflow(
    app: &AppHandle,
    mut workflow: WorkflowDefinition,
    requested_config_id: Option<&str>,
) -> Result<PreparedWorkflow, String> {
    if !workflow.enabled {
        return Err("workflow is disabled".into());
    }
    let report = validate_workflow_definition(&workflow);
    if !report.valid {
        return Err(report.errors.join("; "));
    }
    let selected_config = selected_workflow_config(&workflow, requested_config_id)?;
    if let Some(config) = &selected_config {
        apply_workflow_config(&mut workflow, config);
    }
    let project_id = resolve_project_task_actions(app, &mut workflow)?;

    Ok(PreparedWorkflow {
        reused_steps: HashSet::new(),
        external_reuse: HashSet::new(),
        worktree_id: None,
        launch_revision: None,
        workflow,
        project_id,
        selected_config,
    })
}

fn start_workflow_definition(
    app: AppHandle,
    inner: Arc<WorkflowEngineInner>,
    workflow: WorkflowDefinition,
    trigger: WorkflowRunTrigger,
    requested_config_id: Option<String>,
) -> Result<WorkflowRun, String> {
    let prepared = prepare_workflow(&app, workflow, requested_config_id.as_deref())?;
    start_prepared(app, inner, prepared, trigger, None)
}

impl PreparedWorkflow {
    pub(crate) fn recipe_revision(&self) -> String {
        // Hash only execution inputs. Renaming a workflow or editing its
        // description must not invalidate a diagnostic comparison.
        let material = serde_json::to_vec(&(
            &self.workflow.steps,
            &self.workflow.failure_policy,
            &self.selected_config,
            &self.launch_revision,
        ))
        .expect("serializable workflow inputs");
        format!("{:x}", Sha256::digest(material))
    }

    pub(crate) fn bind_service_step(
        &mut self,
        id: &str,
        reuse: bool,
        managed: bool,
    ) -> Result<(), String> {
        let step = self
            .workflow
            .steps
            .iter()
            .find(|s| s.id == id && s.enabled)
            .ok_or("服务绑定的启动步骤已变更或禁用，请重新选择")?;
        if !matches!(step.action, Action::Script { .. }) {
            return Err("服务必须绑定到可独立启动的脚本或项目任务步骤".into());
        }
        if reuse {
            self.reused_steps.insert(id.to_owned());
            if !managed {
                self.external_reuse.insert(id.to_owned());
            }
        }
        Ok(())
    }

    pub(crate) fn start(
        self,
        app: &AppHandle,
        launch: OperationsLaunch,
    ) -> Result<WorkflowRun, String> {
        let inner = app.state::<WorkflowEngineState>().inner.clone();
        start_prepared(
            app.clone(),
            inner,
            self,
            WorkflowRunTrigger::Manual,
            Some(launch),
        )
    }
}

fn start_prepared(
    app: AppHandle,
    inner: Arc<WorkflowEngineInner>,
    prepared: PreparedWorkflow,
    trigger: WorkflowRunTrigger,
    operations_launch: Option<OperationsLaunch>,
) -> Result<WorkflowRun, String> {
    let recipe_revision = Some(prepared.recipe_revision());
    let PreparedWorkflow {
        reused_steps,
        external_reuse,
        worktree_id,
        workflow,
        launch_revision,
        project_id,
        selected_config,
    } = prepared;
    let mut runs = inner
        .runs
        .lock()
        .map_err(|_| "workflow state lock poisoned".to_string())?;
    let already_running = runs.values().any(|run| {
        run.workflow_id == workflow.id
            && matches!(
                run.status,
                WorkflowRunStatus::Pending
                    | WorkflowRunStatus::Running
                    | WorkflowRunStatus::Waiting
            )
    });
    if already_running {
        return Err("workflow is already running".into());
    }

    let run = WorkflowRun {
        id: generate_id(),
        workflow_id: workflow.id.clone(),
        workflow_name: workflow.name.clone(),
        launch_revision,
        recipe_revision,
        worktree_id,
        started_at: unix_time_millis(),
        finished_at: None,
        project_id,
        operations_launch,
        config_id: selected_config.as_ref().map(|config| config.id.clone()),
        config_name: selected_config.as_ref().map(|config| config.name.clone()),
        trigger,
        status: WorkflowRunStatus::Pending,
        current_step_id: None,
        steps: workflow
            .steps
            .iter()
            .map(|step| WorkflowStepRun {
                step_id: step.id.clone(),
                name: step.name.clone(),
                status: WorkflowStepRunStatus::Pending,
                attempt: 0,
                failure: None,
                external_reuse: external_reuse.contains(&step.id),
                message: None,
                output: None,
                outputs: None,
                artifacts: None,
                terminal_session_id: None,
            })
            .collect(),
        message: Some("workflow queued".into()),
    };
    runs.insert(run.id.clone(), run.clone());
    drop(runs);
    emit_run(&app, &inner, &run.id);

    let run_id = run.id.clone();
    tauri::async_runtime::spawn(execute_workflow(
        app,
        inner,
        workflow,
        run_id,
        selected_config,
        reused_steps,
    ));
    Ok(run)
}

#[tauri::command]
pub async fn run_workflow(
    app: AppHandle,
    workflow_id: String,
    config_id: Option<String>,
    state: tauri::State<'_, WorkflowEngineState>,
) -> Result<WorkflowRun, String> {
    let config = config::load_config(app.clone())?;
    let workflow = config
        .workflows
        .into_iter()
        .find(|workflow| workflow.id == workflow_id)
        .ok_or_else(|| "workflow not found".to_string())?;
    start_workflow_definition(
        app,
        state.inner.clone(),
        workflow,
        WorkflowRunTrigger::Manual,
        config_id,
    )
}

fn standalone_step_workflow(
    mut workflow: WorkflowDefinition,
    step_id: &str,
) -> Result<WorkflowDefinition, String> {
    if !workflow.enabled {
        return Err("workflow is disabled".into());
    }
    let mut step = workflow
        .steps
        .iter()
        .find(|step| step.id == step_id)
        .cloned()
        .ok_or_else(|| "workflow step not found".to_string())?;
    if !step.enabled {
        return Err("workflow step is disabled".into());
    }
    if let Action::Capability { inputs, .. } = &step.action {
        let depends_on_previous_output = inputs.values().any(|value| match value {
            Value::String(value) => value.contains("${steps."),
            Value::Array(values) => values
                .iter()
                .filter_map(Value::as_str)
                .any(|value| value.contains("${steps.")),
            _ => false,
        });
        if depends_on_previous_output {
            return Err(
                "capability step depends on previous outputs; run the complete workflow".into(),
            );
        }
    }

    step.enabled = true;
    step.condition = StepCondition::Always;
    step.delay_ms = 0;
    workflow.name = format!("{} · {}", workflow.name, step.name);
    workflow.failure_policy = "stop".into();
    workflow.schedule = None;
    workflow.steps = vec![step];
    Ok(workflow)
}

#[tauri::command]
pub async fn run_workflow_step(
    app: AppHandle,
    workflow_id: String,
    step_id: String,
    config_id: Option<String>,
    state: tauri::State<'_, WorkflowEngineState>,
) -> Result<WorkflowRun, String> {
    let config = config::load_config(app.clone())?;
    let workflow = config
        .workflows
        .into_iter()
        .find(|workflow| workflow.id == workflow_id)
        .ok_or_else(|| "workflow not found".to_string())?;
    let workflow = standalone_step_workflow(workflow, &step_id)?;

    start_workflow_definition(
        app,
        state.inner.clone(),
        workflow,
        WorkflowRunTrigger::Step,
        config_id,
    )
}

#[tauri::command]
pub fn get_workflow_run(
    app: AppHandle,
    run_id: String,
    state: tauri::State<'_, WorkflowEngineState>,
) -> Result<WorkflowRun, String> {
    if let Some(run) = state
        .inner
        .runs
        .lock()
        .map_err(|_| "workflow state lock poisoned".to_string())?
        .get(&run_id)
        .cloned()
    {
        return Ok(run);
    }
    read_workflow_run_history_from_path(&workflow_run_history_path(&app))?
        .records
        .into_iter()
        .find(|run| run.id == run_id)
        .ok_or_else(|| "workflow run not found".to_string())
}

#[tauri::command]
pub fn list_workflow_runs(
    app: AppHandle,
    state: tauri::State<'_, WorkflowEngineState>,
) -> Result<Vec<WorkflowRun>, String> {
    let mut by_id = read_workflow_run_history_from_path(&workflow_run_history_path(&app))?
        .records
        .into_iter()
        .map(|run| (run.id.clone(), run))
        .collect::<HashMap<_, _>>();
    for run in state
        .inner
        .runs
        .lock()
        .map_err(|_| "workflow state lock poisoned".to_string())?
        .values()
        .cloned()
    {
        by_id.insert(run.id.clone(), run);
    }
    let mut runs = by_id.into_values().collect::<Vec<_>>();
    runs.sort_by(|left, right| left.started_at.cmp(&right.started_at));
    Ok(runs)
}

#[tauri::command]
pub fn clear_workflow_run_history(
    app: AppHandle,
    state: tauri::State<'_, WorkflowEngineState>,
) -> Result<(), String> {
    let _write = RUN_HISTORY_WRITE.lock().map_err(|e| e.to_string())?;
    let active = state
        .inner
        .runs
        .lock()
        .map_err(|_| "workflow state lock poisoned".to_string())?
        .values()
        .filter(|run| {
            matches!(
                run.status,
                WorkflowRunStatus::Pending
                    | WorkflowRunStatus::Running
                    | WorkflowRunStatus::Waiting
            )
        })
        .map(persisted_run)
        .collect::<Vec<_>>();
    write_workflow_run_history_to_path(
        &workflow_run_history_path(&app),
        &WorkflowRunHistory {
            schema_version: RUN_HISTORY_SCHEMA_VERSION,
            records: active,
        },
    )
}

#[tauri::command]
pub fn cancel_workflow_run(
    run_id: String,
    state: tauri::State<'_, WorkflowEngineState>,
    terminals: tauri::State<'_, crate::builtins::terminal::TerminalState>,
) -> Result<(), String> {
    if !state
        .inner
        .runs
        .lock()
        .map_err(|_| "workflow state lock poisoned".to_string())?
        .contains_key(&run_id)
    {
        return Err("workflow run not found".into());
    }
    state
        .inner
        .cancelled
        .lock()
        .map_err(|_| "workflow state lock poisoned".to_string())?
        .insert(run_id.clone());
    crate::builtins::terminal::kill_workflow_sessions(&terminals, &run_id)?;
    Ok(())
}

#[tauri::command]
pub fn confirm_workflow_step(
    run_id: String,
    step_id: String,
    state: tauri::State<'_, WorkflowEngineState>,
) -> Result<(), String> {
    state
        .inner
        .manual_confirmations
        .lock()
        .map_err(|_| "workflow state lock poisoned".to_string())?
        .insert((run_id, step_id));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        apply_workflow_config, cancellable_sleep, daily_schedule_due,
        discover_workflow_config_files_blocking, evaluate_condition,
        is_interaction_cancelled_error, next_daily_run_at, parse_daily_time, persisted_run,
        process_output_tail, read_workflow_run_history_from_path, schedule_due,
        script_command_spec, selected_workflow_config, should_retry, standalone_step_workflow,
        unix_time_millis, uses_managed_script_process, validate_workflow_definition,
        workflow_terminal_session_id, write_workflow_run_history_to_path,
        RunFailure, WorkflowCapabilityArtifact, WorkflowEngineInner, WorkflowRun,
        WorkflowRunHistory, WorkflowRunStatus, WorkflowRunTrigger, WorkflowScheduleRuntime,
        WorkflowStepRun, WorkflowStepRunStatus, CANCELLED, INTERACTION_CANCELLED,
        MAX_PROCESS_OUTPUT_CHARS, MAX_RETRY_DELAY_MS, PROCESS_OUTPUT_OMISSION,
    };
    use crate::types::{
        Action, CompletionRule, StepCondition, WorkflowConfigFile, WorkflowDefinition,
        WorkflowRetryPolicy, WorkflowSchedule, WorkflowStep,
    };
    use serde_json::{Map, Value};
    use std::collections::HashMap;
    use std::time::Duration;

    fn script_workflow(completion: CompletionRule) -> WorkflowDefinition {
        WorkflowDefinition {
            id: "workflow-1".into(),
            name: "Test workflow".into(),
            description: String::new(),
            enabled: true,
            failure_policy: "stop".into(),
            schedule: None,
            config_files: Vec::new(),
            default_config_id: None,
            steps: vec![WorkflowStep {
                id: "step-1".into(),
                name: "Echo".into(),
                enabled: true,
                action: Action::Script {
                    name: "Echo".into(),
                    icon: None,
                    shell: "terminal".into(),
                    content: Some("echo hello".into()),
                    file: None,
                },
                condition: StepCondition::Always,
                completion,
                delay_ms: 0,
                retry: None,
                on_failure: None,
            }],
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn distinguishes_interaction_cancellation_from_capture_failures() {
        assert!(is_interaction_cancelled_error(
            "SCREENSHOT_CANCELLED: cancelled by user"
        ));
        assert!(!is_interaction_cancelled_error(
            "SCREENSHOT_CAPTURE_FAILED: permission denied"
        ));
    }

    #[test]
    fn validates_script_process_exit() {
        let workflow = script_workflow(CompletionRule::ProcessExit {
            success_codes: vec![0],
            timeout_ms: 5_000,
        });
        assert!(validate_workflow_definition(&workflow).valid);
    }

    #[test]
    fn validates_project_task_process_exit() {
        let mut workflow = script_workflow(CompletionRule::ProcessExit {
            success_codes: vec![0],
            timeout_ms: 5_000,
        });
        workflow.steps[0].action = Action::ProjectTask {
            name: "Test".into(),
            icon: None,
            project_id: "project-1".into(),
            provider: "package".into(),
            source_key: "test".into(),
            file: "package.json".into(),
            task_name: "test".into(),
        };
        assert!(validate_workflow_definition(&workflow).valid);
    }

    #[test]
    fn requires_a_default_for_workflow_config_files() {
        let mut workflow = script_workflow(CompletionRule::ProcessExit {
            success_codes: vec![0],
            timeout_ms: 5_000,
        });
        workflow.config_files = vec![WorkflowConfigFile {
            id: "config-dev".into(),
            name: "dev.yaml".into(),
            path: "/tmp/dev.yaml".into(),
        }];

        let report = validate_workflow_definition(&workflow);
        assert!(!report.valid);
        assert!(report
            .errors
            .contains(&"workflow config files require a default selection".to_string()));
    }

    #[test]
    fn selects_default_config_and_quotes_script_references() {
        let directory = tempfile::tempdir().expect("temp dir");
        let config_path = directory.path().join("development config.yaml");
        std::fs::write(&config_path, "port: 3000\n").expect("config file");
        let mut workflow = script_workflow(CompletionRule::ProcessExit {
            success_codes: vec![0],
            timeout_ms: 5_000,
        });
        workflow.config_files = vec![WorkflowConfigFile {
            id: "config-dev".into(),
            name: "development".into(),
            path: config_path.to_string_lossy().into_owned(),
        }];
        workflow.default_config_id = Some("config-dev".into());
        if let Action::Script { content, .. } = &mut workflow.steps[0].action {
            *content = Some("server --config ${config.path}".into());
        }

        let selected = selected_workflow_config(&workflow, None)
            .expect("select config")
            .expect("selected config");
        apply_workflow_config(&mut workflow, &selected);

        let Action::Script { content, .. } = &workflow.steps[0].action else {
            panic!("expected script action");
        };
        assert_eq!(
            content.as_deref(),
            Some(format!("server --config '{}'", config_path.to_string_lossy()).as_str())
        );
    }

    #[test]
    fn explicit_config_overrides_default_for_application_arguments() {
        let directory = tempfile::tempdir().expect("temp dir");
        let default_path = directory.path().join("default.yaml");
        let selected_path = directory.path().join("selected config.yaml");
        std::fs::write(&default_path, "mode: default\n").expect("default config");
        std::fs::write(&selected_path, "mode: selected\n").expect("selected config");
        let mut workflow = script_workflow(CompletionRule::ProcessStarted {
            stabilization_ms: 100,
            timeout_ms: 1_000,
        });
        workflow.config_files = vec![
            WorkflowConfigFile {
                id: "config-default".into(),
                name: "default".into(),
                path: default_path.to_string_lossy().into_owned(),
            },
            WorkflowConfigFile {
                id: "config-selected".into(),
                name: "selected".into(),
                path: selected_path.to_string_lossy().into_owned(),
            },
        ];
        workflow.default_config_id = Some("config-default".into());
        workflow.steps[0].action = Action::App {
            name: "Server".into(),
            icon: None,
            target: "/Applications/Server.app".into(),
            args: Some(vec!["--config".into(), "${config.path}".into()]),
        };

        let selected = selected_workflow_config(&workflow, Some("config-selected"))
            .expect("select config")
            .expect("selected config");
        apply_workflow_config(&mut workflow, &selected);

        let Action::App { args, .. } = &workflow.steps[0].action else {
            panic!("expected app action");
        };
        assert_eq!(
            args.as_ref().expect("app args"),
            &vec![
                "--config".to_string(),
                selected_path.to_string_lossy().into_owned(),
            ]
        );
    }

    #[test]
    fn discovers_nested_config_files_and_ignores_unrelated_files() {
        let directory = tempfile::tempdir().expect("temp dir");
        let nested = directory.path().join("regions/east/services/api");
        std::fs::create_dir_all(&nested).expect("nested directories");
        std::fs::write(nested.join("application.yaml"), "port: 3000\n").expect("yaml config");
        std::fs::write(nested.join("notes.txt"), "not a config\n").expect("text file");
        let ignored = directory.path().join("node_modules/package");
        std::fs::create_dir_all(&ignored).expect("ignored directory");
        std::fs::write(ignored.join("hidden.yaml"), "hidden: true\n").expect("ignored config");

        let discovery =
            discover_workflow_config_files_blocking(directory.path().to_string_lossy().as_ref())
                .expect("config discovery");

        assert_eq!(discovery.files.len(), 1);
        assert_eq!(
            discovery.files[0].relative_path,
            "regions/east/services/api/application.yaml"
        );
        assert_eq!(discovery.files[0].extension, "yaml");
        assert!(!discovery.truncated);
    }

    #[test]
    fn process_lifetime_is_scoped_to_the_requested_run_and_ends_on_wait() {
        let state = super::WorkflowEngineState::default();
        let session = workflow_terminal_session_id("abc", "server", 1);
        let lifetime = super::ProcessLifetime::register(&state.inner, &session).unwrap();
        let runs = std::collections::HashSet::from(["abc".to_owned()]);
        assert!(super::has_live_processes(&state, &runs).unwrap());
        assert!(!super::has_live_processes(
            &state,
            &std::collections::HashSet::from(["ab".to_owned()])
        )
        .unwrap());
        drop(lifetime);
        assert!(!super::has_live_processes(&state, &runs).unwrap());
    }

    #[test]
    fn diagnostics_keep_structured_evidence_without_output_or_host_names() {
        let failure = RunFailure::execution(
            "attempt 2/2 failed · script exited with code 19: /private/path?token=secret",
        );
        assert_eq!(
            serde_json::to_value(&failure).unwrap(),
            serde_json::json!({
                "code": "PROCESS_EXIT", "exitCode": 19
            })
        );
        assert!(!failure.summary().contains("secret"));
        let port = RunFailure::execution("port private.hostname:1234 was not ready after 200 ms");
        assert_eq!(port, RunFailure::PortTimeout { port: 1234 });
        assert!(!port.summary().contains("private"));
        assert_eq!(
            RunFailure::execution("unexpected secret"),
            RunFailure::ExecutionFailed
        );
    }

    #[test]
    fn run_history_persistence_removes_output_and_terminal_details() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("history.json");
        let run = WorkflowRun {
            id: "run-1".into(),
            workflow_id: "workflow-1".into(),
            workflow_name: "Test".into(),
            launch_revision: None,
            worktree_id: None,
            recipe_revision: None,
            started_at: 100,
            finished_at: Some(200),
            project_id: Some("project-1".into()),
            config_id: None,
            config_name: None,
            operations_launch: None,
            trigger: WorkflowRunTrigger::Manual,
            status: WorkflowRunStatus::Failed,
            current_step_id: Some("step-1".into()),
            steps: vec![WorkflowStepRun {
                step_id: "step-1".into(),
                name: "Test".into(),
                status: WorkflowStepRunStatus::Failed,
                attempt: 3,
                failure: None,
                external_reuse: false,
                message: Some("/private/project failed".into()),
                output: Some("secret output".into()),
                outputs: Some(Map::from_iter([(
                    "text".into(),
                    Value::String("secret structured output".into()),
                )])),
                artifacts: Some(vec![WorkflowCapabilityArtifact {
                    id: "artifact-1".into(),
                    name: "secret artifact".into(),
                    artifact_type: "file".into(),
                    media_type: Some("text/plain".into()),
                    path: Some("/private/result.txt".into()),
                }]),
                terminal_session_id: Some("terminal-1".into()),
            }],
            message: Some("/private/project failed".into()),
        };
        write_workflow_run_history_to_path(
            &path,
            &WorkflowRunHistory {
                schema_version: 1,
                records: vec![persisted_run(&run)],
            },
        )
        .expect("write history");
        let saved = read_workflow_run_history_from_path(&path)
            .expect("read history")
            .records
            .pop()
            .expect("saved run");
        assert_eq!(saved.message.as_deref(), Some("workflow failed"));
        assert!(saved.current_step_id.is_none());
        assert!(saved.steps[0].output.is_none());
        assert!(saved.steps[0].outputs.is_none());
        assert!(saved.steps[0].artifacts.is_none());
        assert!(saved.steps[0].terminal_session_id.is_none());
        assert_eq!(saved.steps[0].attempt, 3);
        assert_eq!(saved.steps[0].message.as_deref(), Some("failed"));
        let mut diagnosed = run;
        diagnosed.steps[0].failure = Some(RunFailure::ProcessExit { exit_code: 2 });
        let summary = serde_json::to_string(&persisted_run(&diagnosed)).unwrap();
        assert!(summary.contains("PROCESS_EXIT"));
        assert!(!summary.contains("secret"));
        assert!(!summary.contains("/private"));
    }

    #[test]
    fn validates_enabled_schedule_interval() {
        let mut workflow = script_workflow(CompletionRule::ActionResolved);
        workflow.schedule = Some(WorkflowSchedule {
            enabled: true,
            mode: "interval".into(),
            interval_minutes: 0,
            daily_time: "09:00".into(),
        });
        assert!(!validate_workflow_definition(&workflow).valid);

        workflow.schedule = Some(WorkflowSchedule {
            enabled: true,
            mode: "interval".into(),
            interval_minutes: 30,
            daily_time: "09:00".into(),
        });
        assert!(validate_workflow_definition(&workflow).valid);
    }

    #[test]
    fn validates_daily_schedule_time() {
        let mut workflow = script_workflow(CompletionRule::ActionResolved);
        workflow.schedule = Some(WorkflowSchedule {
            enabled: true,
            mode: "daily".into(),
            interval_minutes: 60,
            daily_time: "24:00".into(),
        });
        assert!(!validate_workflow_definition(&workflow).valid);

        workflow.schedule = Some(WorkflowSchedule {
            enabled: true,
            mode: "daily".into(),
            interval_minutes: 60,
            daily_time: "08:30".into(),
        });
        assert!(validate_workflow_definition(&workflow).valid);
        assert_eq!(parse_daily_time("08:30"), Some((8, 30)));
        assert_eq!(parse_daily_time("8:30"), None);
    }

    #[test]
    fn daily_schedule_calculates_a_future_local_start() {
        let now = unix_time_millis();
        let next = next_daily_run_at(now, "09:00").expect("next daily start");
        assert!(next > now);
        assert!(next - now <= 25 * 60 * 60 * 1_000);
    }

    #[test]
    fn daily_schedule_advances_after_it_becomes_due() {
        let now = unix_time_millis();
        let mut schedules = HashMap::from([(
            "workflow-1".into(),
            WorkflowScheduleRuntime {
                signature: "daily:09:00".into(),
                next_run_at: now,
            },
        )]);
        assert!(daily_schedule_due(
            &mut schedules,
            "workflow-1",
            "09:00",
            now
        ));
        assert!(schedules["workflow-1"].next_run_at > now);
        assert!(!daily_schedule_due(
            &mut schedules,
            "workflow-1",
            "09:00",
            now
        ));
    }

    #[test]
    fn scheduler_waits_for_deadline_and_bounds_sleep_and_watcher_fallback() {
        let delay = super::scheduler_delay;
        assert_eq!(delay(None, 10, true), Duration::from_secs(30));
        assert_eq!(delay(None, 10, false), Duration::from_secs(1));
        assert_eq!(delay(Some(220), 10, true), Duration::from_millis(210));
        assert_eq!(delay(Some(90000), 10, true), Duration::from_secs(5));
        assert_eq!(delay(Some(10), 220, true), Duration::ZERO);
    }

    #[test]
    fn interval_schedule_starts_after_the_configured_delay() {
        let mut schedules = HashMap::new();
        assert!(!schedule_due(&mut schedules, "workflow-1", 1, 1_000));
        assert!(!schedule_due(&mut schedules, "workflow-1", 1, 60_999));
        assert!(schedule_due(&mut schedules, "workflow-1", 1, 61_000));
        assert!(!schedule_due(&mut schedules, "workflow-1", 2, 62_000));
        assert!(schedule_due(&mut schedules, "workflow-1", 2, 182_000));
    }

    #[test]
    fn standalone_step_ignores_sequence_condition_and_delay() {
        let mut workflow = script_workflow(CompletionRule::ActionResolved);
        workflow.schedule = Some(WorkflowSchedule {
            enabled: true,
            mode: "interval".into(),
            interval_minutes: 30,
            daily_time: "09:00".into(),
        });
        workflow.steps[0].condition = StepCondition::PreviousSuccess;
        workflow.steps[0].delay_ms = 5_000;

        let standalone = standalone_step_workflow(workflow, "step-1").expect("standalone step");
        assert_eq!(standalone.steps.len(), 1);
        assert!(matches!(
            standalone.steps[0].condition,
            StepCondition::Always
        ));
        assert_eq!(standalone.steps[0].delay_ms, 0);
        assert!(standalone.schedule.is_none());
    }

    #[test]
    fn routes_terminal_scripts_to_the_managed_process_runner() {
        let workflow = script_workflow(CompletionRule::ActionResolved);
        let action = &workflow.steps[0].action;
        assert!(uses_managed_script_process(action));

        let (program, args) = script_command_spec(action).expect("script command");
        assert!(program.ends_with("zsh") || program.ends_with("sh"));
        assert_eq!(args, vec!["-lc", "echo hello"]);
    }

    #[test]
    fn rejects_unavailable_completion_adapter() {
        let workflow = script_workflow(CompletionRule::UrlReady {
            url_pattern: "https://example.com".into(),
            timeout_ms: 5_000,
        });
        assert!(!validate_workflow_definition(&workflow).valid);
    }

    #[test]
    fn evaluates_previous_status_conditions() {
        assert!(evaluate_condition(
            &StepCondition::PreviousSuccess,
            Some(&WorkflowStepRunStatus::Succeeded)
        )
        .unwrap());
        assert!(!evaluate_condition(
            &StepCondition::PreviousFailed,
            Some(&WorkflowStepRunStatus::Succeeded)
        )
        .unwrap());
    }

    #[test]
    fn accepts_builtin_and_plugin_actions() {
        let mut workflow = script_workflow(CompletionRule::ActionResolved);
        workflow.steps[0].action = Action::Builtin {
            name: "JSON".into(),
            feature: "json".into(),
        };
        workflow.steps.push(WorkflowStep {
            id: "step-2".into(),
            name: "Plugin".into(),
            enabled: true,
            action: Action::Plugin {
                name: "Plugin".into(),
                icon: None,
                plugin_id: "devlauncher.test".into(),
                action_id: "open".into(),
            },
            condition: StepCondition::PreviousSuccess,
            completion: CompletionRule::ActionResolved,
            delay_ms: 0,
            retry: None,
            on_failure: None,
        });

        assert!(validate_workflow_definition(&workflow).valid);
    }

    #[test]
    fn validates_bounded_retry_policy() {
        let mut workflow = script_workflow(CompletionRule::ActionResolved);
        workflow.steps[0].retry = Some(WorkflowRetryPolicy {
            max_attempts: 3,
            delay_ms: 1_500,
        });
        assert!(validate_workflow_definition(&workflow).valid);

        workflow.steps[0].retry = Some(WorkflowRetryPolicy {
            max_attempts: 0,
            delay_ms: MAX_RETRY_DELAY_MS + 1,
        });
        let report = validate_workflow_definition(&workflow);
        assert!(!report.valid);
        assert!(report
            .errors
            .iter()
            .any(|error| error.contains("maxAttempts")));
        assert!(report
            .errors
            .iter()
            .any(|error| error.contains("retry delay")));
    }

    #[test]
    fn retry_decision_excludes_cancellation_and_stops_at_limit() {
        assert!(should_retry("temporary failure", 1, 3));
        assert!(!should_retry("temporary failure", 3, 3));
        assert!(!should_retry(CANCELLED, 1, 3));
        assert!(!should_retry(INTERACTION_CANCELLED, 1, 3));
    }

    #[test]
    fn retry_terminal_sessions_are_distinct() {
        assert_ne!(
            workflow_terminal_session_id("run", "step", 1),
            workflow_terminal_session_id("run", "step", 2)
        );
    }

    #[tokio::test]
    async fn retry_delay_observes_workflow_cancellation() {
        let inner = WorkflowEngineInner::default();
        inner
            .cancelled
            .lock()
            .expect("cancelled lock")
            .insert("run-cancelled".into());
        assert_eq!(
            cancellable_sleep(&inner, "run-cancelled", Duration::from_secs(5)).await,
            Err(CANCELLED.into())
        );
    }

    #[test]
    fn process_output_tail_preserves_failure_detail() {
        assert_eq!(
            process_output_tail("工作区有未提交修改\n".as_bytes()),
            Some("工作区有未提交修改".into())
        );
        assert_eq!(process_output_tail(b" \n\t"), None);
    }

    #[test]
    fn process_output_tail_normalizes_terminal_control_sequences() {
        let output = "准备中\r处理中\u{1b}[2K\r完成\n\u{1b}[31m中文错误\u{1b}[0m\n";

        assert_eq!(
            process_output_tail(output.as_bytes()),
            Some("完成\n中文错误".into())
        );
    }

    #[test]
    fn process_output_tail_preserves_both_ends_when_output_is_long() {
        let output = format!("BEGIN:{}:END", "x".repeat(MAX_PROCESS_OUTPUT_CHARS + 1));
        let summarized = process_output_tail(output.as_bytes()).expect("output");

        assert!(summarized.starts_with("BEGIN:"));
        assert!(summarized.contains(PROCESS_OUTPUT_OMISSION));
        assert!(summarized.ends_with(":END"));
    }
}

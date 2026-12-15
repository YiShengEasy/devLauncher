use super::Project;
use crate::{
    builtins::projecttasks,
    config,
    types::{Action, CompletionRule, StepCondition, WorkflowDefinition, WorkflowStep},
    workflow::{self, OperationsLaunch, PreparedWorkflow},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub const ORIGINAL: &str = "original";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchPlan {
    pub id: String,
    pub name: String,
    pub target: LaunchTarget,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LaunchTarget {
    Local {
        profile: String,
        plan: String,
        catalog: String,
        digest: String,
        #[serde(default)]
        config: Option<String>,
    },
    Workflow {
        workflow_id: String,
        config_id: Option<String>,
    },
    Task {
        project_id: String,
        provider: String,
        source_key: String,
        file: String,
        task_name: String,
        #[serde(default)]
        arguments: Vec<String>,
    },
}

impl Project {
    pub fn default_plan(&self) -> &str {
        self.default_plan_id.as_deref().unwrap_or(ORIGINAL)
    }

    pub fn launch_plan(&self, id: &str) -> Result<LaunchPlan, String> {
        if id == ORIGINAL && !self.workflow_id.is_empty() {
            return Ok(LaunchPlan {
                id: ORIGINAL.into(),
                name: "原启动工作流".into(),
                target: LaunchTarget::Workflow {
                    workflow_id: self.workflow_id.clone(),
                    config_id: None,
                },
            });
        }
        self.launch_plans
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or_else(|| "启动方案不存在，请重新选择环境".into())
    }

    pub fn validate_plans(&self) -> Result<(), String> {
        if self.launch_plans.len() > 32 {
            return Err("每个项目最多绑定 32 个启动方案".into());
        }
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        if !self.workflow_id.is_empty() {
            names.insert("原启动工作流".to_owned());
        }
        for plan in &self.launch_plans {
            if plan.id.trim().is_empty()
                || plan.id == ORIGINAL
                || plan.id.len() > 100
                || !ids.insert(&plan.id)
                || plan.name.trim().is_empty()
                || plan.name.len() > 160
                || !names.insert(plan.name.trim().to_lowercase())
            {
                return Err("环境名称和方案 ID 必须填写且在项目内唯一".into());
            }
            match &plan.target {
                LaunchTarget::Local {
                    profile,
                    plan,
                    catalog,
                    digest,
                    config,
                } => {
                    if [profile, plan, catalog, digest]
                        .iter()
                        .any(|v| v.trim().is_empty())
                        || config.as_deref().is_some_and(|v| v.trim().is_empty())
                    {
                        return Err("请重新选择本机项目和有效的启动方案".into());
                    }
                }
                LaunchTarget::Workflow {
                    workflow_id,
                    config_id,
                } if workflow_id.is_empty() || config_id.as_deref() == Some("") => {
                    return Err("请选择工作流和有效的启动配置".into())
                }
                LaunchTarget::Task {
                    project_id,
                    provider,
                    source_key,
                    file,
                    task_name,
                    arguments,
                } => {
                    if project_id.is_empty()
                        || !matches!(provider.as_str(), "package" | "runme")
                        || source_key.is_empty()
                        || file.is_empty()
                        || task_name.is_empty()
                    {
                        return Err("请选择有效的项目任务".into());
                    }
                    projecttasks::validate_task_arguments(arguments)?;
                }
                _ => {}
            }
        }
        self.launch_plan(self.default_plan()).map(|_| ())
    }
}

impl LaunchPlan {
    pub(super) fn revision(&self) -> Result<String, String> {
        Ok(format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&self.target).map_err(|e| e.to_string())?)
        ))
    }

    pub(super) fn worktree_id(&self, project: &Project) -> Option<String> {
        let mut roots = project
            .services
            .iter()
            .filter_map(|s| s.launch.as_ref())
            .filter(|l| l.plan_id == self.id)
            .map(|l| &l.worktree)
            .chain(std::iter::once(&project.local_directory))
            .filter(|p| !p.is_empty())
            .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| std::path::PathBuf::from(p)))
            .collect::<Vec<_>>();
        roots.sort();
        roots.dedup();
        if roots.is_empty() {
            return None;
        }
        let mut hash = Sha256::new();
        for path in roots {
            hash.update(path.as_os_str().as_encoded_bytes());
            hash.update([0]);
        }
        Some(format!("{:x}", hash.finalize()))
    }

    pub fn snapshot(&self, project: &Project) -> OperationsLaunch {
        OperationsLaunch {
            project_id: project.id.clone(),
            plan_id: self.id.clone(),
            name: self.name.clone(),
        }
    }

    pub fn prepare(
        &self,
        app: &tauri::AppHandle,
        project: &Project,
    ) -> Result<PreparedWorkflow, String> {
        let mut prepared = match &self.target {
            LaunchTarget::Local {
                profile,
                plan,
                catalog,
                digest,
                config,
            } => super::local::prepare(
                app,
                project,
                self,
                profile,
                plan,
                catalog,
                digest,
                config.as_deref(),
            ),
            LaunchTarget::Workflow {
                workflow_id,
                config_id,
            } => {
                let definition = config::load_config(app.clone())?
                    .workflows
                    .into_iter()
                    .find(|w| &w.id == workflow_id)
                    .ok_or("绑定的工作流已不存在，请编辑启动方案")?;
                workflow::prepare_workflow(app, definition, config_id.as_deref())
            }
            LaunchTarget::Task {
                project_id,
                provider,
                source_key,
                file,
                task_name,
                arguments,
            } => {
                let data = projecttasks::projecttasks_data_path(app);
                let (shell, command) = projecttasks::managed_task_command(
                    &data, project_id, provider, source_key, file, task_name, arguments,
                )?;
                let definition = WorkflowDefinition {
                    id: format!("operations/{}/{}", project.id, self.id),
                    name: task_name.clone(),
                    enabled: true,
                    description: String::new(),
                    failure_policy: "stop".into(),
                    schedule: None,
                    config_files: vec![],
                    default_config_id: None,
                    created_at: String::new(),
                    updated_at: String::new(),
                    steps: vec![WorkflowStep {
                        id: "launch".into(),
                        name: task_name.clone(),
                        enabled: true,
                        delay_ms: 0,
                        condition: StepCondition::Always,
                        retry: None,
                        on_failure: None,
                        completion: CompletionRule::ProcessStarted {
                            stabilization_ms: 800,
                            timeout_ms: 15000,
                        },
                        action: Action::Script {
                            name: task_name.clone(),
                            icon: None,
                            shell: shell.into(),
                            content: Some(command),
                            file: None,
                        },
                    }],
                };
                let mut prepared = workflow::prepare_workflow(app, definition, None)?;
                prepared.project_id = Some(project_id.clone());
                Ok(prepared)
            }
        }?;
        prepared.worktree_id = self.worktree_id(project);
        if !matches!(self.target, LaunchTarget::Workflow { .. }) {
            prepared.launch_revision = Some(self.revision()?);
        }
        Ok(prepared)
    }
}

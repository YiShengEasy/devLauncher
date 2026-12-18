//! Bridge the user's local profiles to regular managed workflow steps.
//! A catalog is a trusted executable recipe. Import only reads it.
use super::{
    launch::{LaunchPlan, LaunchTarget},
    Project,
};
use crate::{
    types::{Action, CompletionRule, StepCondition, WorkflowDefinition, WorkflowStep},
    workflow,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

#[cfg(target_os = "macos")]
mod probe;
#[cfg(target_os = "macos")]
mod runner;
#[cfg(target_os = "macos")]
mod supervisor;
#[cfg(target_os = "macos")]
pub(crate) use runner::dispatch;

const FILENAME: &str = "profiles.local.json";

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Binding {
    file: Option<String>,
    env: Option<String>,
    selectable: bool,
    pass_default: bool,
    extensions: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recipe {
    #[serde(default)]
    note: String,
    #[serde(default)]
    config: Binding,
    services: Vec<Entry>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    name: String,
    cwd: Option<String>,
    identity: Option<[u64; 2]>,
    #[serde(default)]
    pass_config: bool,
    command: Vec<String>,
    #[serde(default)]
    before: Vec<Vec<String>>,
    #[serde(default)]
    requires: Vec<String>,
    port: Option<u16>,
    ports: Option<Vec<u16>>,
    health: Option<Value>,
    #[serde(default)]
    reuse: bool,
    timeout: Option<u64>,
    build_timeout: Option<u64>,
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LocalPlan {
    profile: String,
    plan: String,
    catalog: String,
    digest: String,
    root: String,
    note: String,
    config_file: Option<String>,
    config_env: Option<String>,
    #[serde(skip)]
    pass_default: bool,
    selectable: bool,
    extensions: Vec<String>,
    services: Vec<LocalService>,
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct LocalService {
    name: String,
    step_id: String,
    worktree: String,
    ports: Vec<u16>,
    health_path: Option<String>,
    command: String,
    native_ini: bool,
    #[serde(skip)]
    commands: Vec<Vec<String>>,
    #[serde(skip)]
    identity: Option<[u64; 2]>,
    #[serde(skip)]
    health: Option<Value>,
    #[serde(skip)]
    pass_config: bool,
    #[serde(skip)]
    timeout: u64,
    #[serde(skip)]
    build_timeout: u64,
    reuse: bool,
    #[serde(skip)]
    timeout_ms: u64,
    #[serde(skip)]
    requires: Vec<String>,
    #[serde(skip)]
    tools: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    issues: Option<Vec<String>>,
}

fn expand(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    path.into()
}

fn display_path(path: PathBuf) -> String {
    path.canonicalize().unwrap_or(path).display().to_string()
}

fn quoted(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn describe(args: &[String]) -> String {
    args.iter()
        .map(|v| {
            if v.contains(char::is_whitespace) {
                quoted(v)
            } else {
                v.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_plan(
    catalog: &Path,
    profile: &str,
    root: &str,
    name: &str,
    value: &Value,
) -> Result<LocalPlan, String> {
    // Preserve the digest used by existing desktop bindings and CLI catalogs.
    let mut material = serde_json::json!([root, name, value]);
    material.sort_all_objects();
    let digest = format!("{:x}", Sha256::digest(material.to_string()));
    let recipe: Recipe = serde_json::from_value(value.clone())
        .map_err(|_| format!("{profile} 的 {name} 方案格式无效"))?;
    let root = expand(root);
    if !root.is_absolute()
        || recipe.services.is_empty()
        || name.is_empty()
        || profile.starts_with('-')
    {
        return Err(format!("{profile} 需要绝对路径、方案名称和服务"));
    }
    let mut services = vec![];
    let mut used_ports = HashSet::new();
    for (i, s) in recipe.services.into_iter().enumerate() {
        let cwd = root.join(expand(s.cwd.as_deref().unwrap_or(".")));
        let ports = s.ports.unwrap_or_else(|| s.port.into_iter().collect());
        if ports.is_empty()
            || ports.iter().any(|&p| p == 0 || !used_ports.insert(p))
            || s.command.first().is_none_or(|tool| tool.is_empty())
            || s.before
                .iter()
                .any(|args| args.first().is_none_or(|tool| tool.is_empty()))
            || s.name.trim().is_empty()
        {
            return Err(format!("{profile} 的服务、命令或端口无效"));
        }
        let health_path = s
            .health
            .as_ref()
            .and_then(|h| h["path"].as_str())
            .map(str::to_owned);
        let reuse = s.reuse
            && ports.len() == 1
            && health_path.is_some()
            && s.health
                .as_ref()
                .and_then(|h| h["expect"].as_object())
                .is_some_and(|e| !e.is_empty());
        let command = s
            .before
            .iter()
            .chain(std::iter::once(&s.command))
            .map(|args| describe(args))
            .collect::<Vec<_>>()
            .join(" && ");
        let timeout = s.timeout.unwrap_or(120).clamp(1, 600);
        let build_timeout = s.build_timeout.unwrap_or(180).clamp(1, 600);

        #[cfg(target_os = "macos")]
        let native_ini = s.before.is_empty() && runner::known_ini_helper(&cwd, &s.command);
        #[cfg(not(target_os = "macos"))]
        let native_ini = false;
        // A prior build can produce a later executable in the working tree.
        let seconds =
            timeout + build_timeout * (s.before.len().min(12) as u64 + u64::from(native_ini)) + 10;
        let tools = if native_ini {
            vec!["go".into()]
        } else {
            s.before
                .iter()
                .chain(std::iter::once(&s.command))
                .enumerate()
                .filter(|(index, args)| *index == 0 || !args[0].contains('/'))
                .map(|(_, args)| args[0].clone())
                .collect()
        };
        let mut commands = s.before;
        commands.push(s.command);
        services.push(LocalService {
            name: s.name,
            step_id: format!("local-{}", i + 1),
            worktree: display_path(cwd),
            ports,
            health_path,
            command,
            native_ini,
            commands,
            identity: s.identity,
            health: s.health,
            pass_config: s.pass_config,
            timeout,
            build_timeout,
            reuse,
            timeout_ms: seconds * 1000,
            requires: s.requires,
            tools,
            issues: None,
        });
    }
    Ok(LocalPlan {
        profile: profile.into(),
        plan: name.into(),
        catalog: catalog.display().to_string(),
        digest,
        root: display_path(root),
        note: recipe.note,
        config_file: recipe.config.file,
        config_env: recipe.config.env,
        pass_default: recipe.config.pass_default,
        selectable: recipe.config.selectable,
        extensions: recipe.config.extensions,
        services,
    })
}

#[tauri::command]
pub fn local_launch_catalog(catalog: Option<String>) -> Result<Vec<LocalPlan>, String> {
    let (path, data) = read_catalog(catalog)?;
    let mut result = vec![];
    for (profile, project) in data["projects"].as_object().ok_or("清单缺少 projects")? {
        let root = project["root"].as_str().ok_or("本机项目缺少根目录")?;
        for (name, plan) in project["plans"].as_object().ok_or("本机项目缺少 plans")? {
            result.push(parse_plan(&path, profile, root, name, plan)?);
        }
    }
    Ok(result)
}

fn read_catalog(catalog: Option<String>) -> Result<(PathBuf, Value), String> {
    if !cfg!(target_os = "macos") {
        return Err("本机清单启动器目前支持 macOS".into());
    }
    let path = catalog.map(PathBuf::from).unwrap_or_else(|| {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../scripts/project-launch")
            .join(FILENAME)
    });
    let path = path
        .canonicalize()
        .map_err(|_| "请选择本机的 profiles.local.json 文件")?;
    if path.file_name().and_then(|s| s.to_str()) != Some(FILENAME)
        || !fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= 1024 * 1024)
    {
        return Err("需要 1 MB 以内的 profiles.local.json".into());
    }
    let data: Value = serde_json::from_slice(&fs::read(&path).map_err(|e| e.to_string())?)
        .map_err(|e| format!("清单第 {} 行的 JSON 格式有误", e.line()))?;
    Ok((path, data))
}

fn lookup(catalog: &str, profile: &str, plan: &str, digest: &str) -> Result<LocalPlan, String> {
    let (path, data) = read_catalog(Some(catalog.into()))?;
    let changed = "本机方案已变更，请重新导入并核对启动命令";
    let project = &data["projects"][profile];
    let root = project["root"].as_str().ok_or(changed)?;
    let value = project["plans"].get(plan).ok_or(changed)?;
    let source = parse_plan(&path, profile, root, plan, value)?;
    if source.digest != digest {
        return Err(changed.into());
    }
    Ok(source)
}

fn executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        path.is_file() && rustix::fs::access(path, rustix::fs::Access::EXEC_OK).is_ok()
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

fn missing(service: &LocalService) -> Vec<String> {
    let cwd = Path::new(&service.worktree);
    if !cwd.is_dir() {
        return vec!["工作目录不存在或不可访问".into()];
    }
    let mut issues = Vec::new();
    for file in &service.requires {
        if !cwd.join(file).exists() {
            issues.push(format!("缺少依赖 {file}"));
        }
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut seen = HashSet::new();
    for tool in &service.tools {
        if !seen.insert(tool) {
            continue;
        }
        let found = if tool.contains('/') {
            executable(&cwd.join(tool))
        } else {
            [
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
            ]
            .into_iter()
            .chain(std::env::split_paths(&path))
            .any(|dir| executable(&cwd.join(dir).join(tool)))
        };
        if !found {
            issues.push(format!("找不到可执行工具 {tool}"));
        }
    }
    issues
}

#[tauri::command]
pub async fn local_launch_inspect(
    catalog: String,
    profile: String,
    plan: String,
    digest: String,
) -> Result<LocalPlan, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut source = lookup(&catalog, &profile, &plan, &digest)?;
        for service in &mut source.services {
            service.issues = Some(missing(service));
        }
        Ok(source)
    })
    .await
    .map_err(|_| "无法读取本机依赖".to_string())?
}

// Called once the workbench has established which services really need
// starting. A healthy service can stay running without its build tools.
pub(super) fn check_start(
    launch: &LaunchPlan,
    reused: impl Fn(&str) -> bool,
) -> Result<(), String> {
    let LaunchTarget::Local {
        catalog,
        profile,
        plan,
        digest,
        ..
    } = &launch.target
    else {
        return Ok(());
    };
    let source = lookup(catalog, profile, plan, digest)?;
    for service in &source.services {
        if reused(&service.step_id) {
            continue;
        }
        let issues = missing(service);
        if !issues.is_empty() {
            return Err(format!("{} · {}", service.name, issues.join("、")));
        }
    }
    Ok(())
}

pub(super) fn allows_reuse(launch: &LaunchPlan, step: &str) -> bool {
    let LaunchTarget::Local {
        profile,
        plan,
        catalog,
        digest,
        config: None,
    } = &launch.target
    else {
        return false;
    };
    lookup(catalog, profile, plan, digest)
        .is_ok_and(|p| p.services.iter().any(|s| s.step_id == step && s.reuse))
}

fn resolve_config(source: &LocalPlan, config: Option<&str>) -> Result<Option<PathBuf>, String> {
    let root = Path::new(&source.root)
        .canonicalize()
        .map_err(|_| "本机项目目录不存在")?;
    if let Some(file) = config.or(source.config_file.as_deref()) {
        let path = root
            .join(expand(file))
            .canonicalize()
            .map_err(|_| "配置文件不存在，请重新选择")?;
        let ext = path
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_lowercase();
        if (config.is_some() && !source.selectable)
            || !path.is_file()
            || !path.starts_with(&root)
            || (!source.extensions.is_empty() && !source.extensions.contains(&format!(".{ext}")))
        {
            return Err("此配置不属于项目目录或文件类型与方案不匹配".into());
        }
        return Ok(Some(path));
    }
    Ok(None)
}

fn definition(
    project: &Project,
    launch: &LaunchPlan,
    source: &LocalPlan,
    config: Option<&str>,
) -> Result<WorkflowDefinition, String> {
    #[cfg(not(target_os = "macos"))]
    resolve_config(source, config)?;
    #[cfg(target_os = "macos")]
    runner::validate(source, config)?;
    let bound = project
        .services
        .iter()
        .filter_map(|s| {
            s.launch
                .as_ref()
                .filter(|l| l.plan_id == launch.id)
                .map(|l| (l.step_id.as_str(), l.worktree.as_str(), s.port))
        })
        .collect::<Vec<_>>();
    if bound.len() != source.services.iter().map(|s| s.ports.len()).sum::<usize>()
        || source.services.iter().any(|s| {
            !Path::new(&s.worktree).is_dir()
                || s.ports
                    .iter()
                    .any(|&p| !bound.contains(&(s.step_id.as_str(), s.worktree.as_str(), p)))
        })
    {
        return Err("服务目录、端口或步骤与本机方案不一致，请核对后重新导入".into());
    }
    // Only the reference crosses the PTY. Commands and environment are resolved
    // from the fingerprinted catalog in the child, never from display text.
    let exe = std::env::current_exe().map_err(|_| "无法定位本机启动器")?;
    let exe = exe.to_str().ok_or("启动器路径不是有效 UTF-8")?;
    let cmd = format!("exec env PATH=\"/opt/homebrew/bin:/usr/local/bin:$PATH\" {} --devlauncher-local-step {} {} {} {}",
        quoted(exe), quoted(&source.catalog), quoted(&source.profile), quoted(&source.plan), source.digest);
    let extra = config
        .map(|file| format!(" {}", quoted(file)))
        .unwrap_or_default();
    let mut steps = vec![];
    for (i, service) in source.services.iter().enumerate() {
        let index = i + 1;
        for verify in [false, true] {
            let (id, name, flag, completion) = if verify {
                (
                    format!("verify-{index}"),
                    format!("检查 {}", service.name),
                    "--verify",
                    CompletionRule::ProcessExit {
                        success_codes: vec![0],
                        timeout_ms: 130_000,
                    },
                )
            } else {
                (
                    service.step_id.clone(),
                    service.name.clone(),
                    "--start",
                    CompletionRule::PortReady {
                        host: "127.0.0.1".into(),
                        port: service.ports[0],
                        interval_ms: 350,
                        timeout_ms: service.timeout_ms,
                    },
                )
            };
            steps.push(WorkflowStep {
                id,
                name: name.clone(),
                enabled: true,
                delay_ms: 0,
                condition: if steps.is_empty() {
                    StepCondition::Always
                } else {
                    StepCondition::PreviousSuccess
                },
                retry: None,
                on_failure: None,
                completion,
                action: Action::Script {
                    name,
                    icon: None,
                    shell: "terminal".into(),
                    content: Some(format!(
                        "{cmd} {index} {flag} {}{extra}",
                        quoted(&service.worktree)
                    )),
                    file: None,
                },
            });
        }
    }
    Ok(WorkflowDefinition {
        id: format!("operations/{}/{}", project.id, launch.id),
        name: launch.name.clone(),
        enabled: true,
        description: String::new(),
        failure_policy: "stop".into(),
        schedule: None,
        config_files: vec![],
        default_config_id: None,
        created_at: String::new(),
        updated_at: String::new(),
        steps,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn prepare(
    app: &tauri::AppHandle,
    project: &Project,
    launch: &LaunchPlan,
    profile: &str,
    plan: &str,
    catalog: &str,
    digest: &str,
    config: Option<&str>,
) -> Result<workflow::PreparedWorkflow, String> {
    let source = lookup(catalog, profile, plan, digest)?;
    workflow::prepare_workflow(app, definition(project, launch, &source, config)?, None)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    #[ignore = "Requires a local desktop installation with bound launch plans"]
    fn audit_desktop_bindings_read_only() -> Result<(), String> {
        let file = std::env::home_dir()
            .unwrap()
            .join("Library/Application Support/com.yisheng.app/operations.json");
        let desktop: super::super::Desktop =
            serde_json::from_slice(&fs::read(file).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        let mut plans = 0;
        let mut services = 0;
        let mut native = 0;
        for project in &desktop.projects {
            for launch in &project.launch_plans {
                if let LaunchTarget::Local {
                    catalog,
                    profile,
                    plan,
                    digest,
                    config,
                } = &launch.target
                {
                    let source = lookup(catalog, profile, plan, digest)?;
                    definition(project, launch, &source, config.as_deref())?;
                    plans += 1;
                    services += source.services.len();
                    native += source.services.iter().filter(|s| s.native_ini).count();
                }
            }
        }
        assert!(plans > 0);
        eprintln!("checked {plans} plans / {services} services / {native} native INI adapters");
        Ok(())
    }

    fn fixture() -> (tempfile::TempDir, PathBuf, Value) {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(FILENAME);
        let plan = json!({"config":{"file":"app.ini"},"services":[{"name":"API","port":3131,
            "command":["./run.sh"],"reuse":true,"health":{"path":"/health","expect":{"ok":true}}}]});
        let catalog =
            json!({"projects":{"demo":{"root":tmp.path(),"plans":{"sl":plan,"test":plan}}}});
        fs::write(tmp.path().join("app.ini"), []).unwrap();
        fs::write(&path, catalog.to_string()).unwrap();
        (tmp, path, catalog)
    }

    fn target(s: &LocalPlan) -> LaunchPlan {
        LaunchPlan {
            id: "local".into(),
            name: "本机".into(),
            target: LaunchTarget::Local {
                profile: s.profile.clone(),
                plan: s.plan.clone(),
                catalog: s.catalog.clone(),
                digest: s.digest.clone(),
                config: None,
            },
        }
    }

    #[test]
    fn only_selected_services_require_tools_and_files_before_start() {
        use std::os::unix::fs::PermissionsExt;
        let (temp, path, mut data) = fixture();
        data["projects"]["demo"]["plans"]["sl"]["services"][0]["requires"] = json!(["deps"]);
        let recipe = &data["projects"]["demo"]["plans"]["sl"];
        let source =
            parse_plan(&path, "demo", temp.path().to_str().unwrap(), "sl", recipe).unwrap();
        data["projects"]["demo"]["plans"]["test"] = json!({});
        fs::write(&path, data.to_string()).unwrap();
        let launch = target(&source);
        assert!(check_start(&launch, |id| id == "local-1").is_ok());
        let error = check_start(&launch, |_| false).unwrap_err();
        assert!(error.contains("API") && error.contains("deps") && error.contains("./run.sh"));
        let root = temp.path();
        fs::create_dir(root.join("deps")).unwrap();
        fs::write(root.join("run.sh"), "exit 1").unwrap();
        assert!(check_start(&launch, |_| false).is_err());
        fs::set_permissions(root.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(check_start(&launch, |_| false).is_ok());
    }

    #[test]
    fn executable_generated_by_build_is_not_required_before_build() {
        let (tmp, path, _) = fixture();
        let recipe = json!({"services":[{"name":"API","port":3131,
            "before":[["/bin/sh","build.sh"]],"command":["./build/result"]}]});
        let mut source =
            parse_plan(&path, "demo", tmp.path().to_str().unwrap(), "sl", &recipe).unwrap();
        let service = &mut source.services[0];
        assert!(missing(service).is_empty());
        service.worktree = tmp.path().join("missing").display().to_string();
        assert_eq!(missing(service), ["工作目录不存在或不可访问"]);
    }

    #[test]
    fn changed_entry_is_rejected_without_invalidating_other_plans() {
        let (_tmp, path, mut data) = fixture();
        let list = local_launch_catalog(Some(path.display().to_string())).unwrap();
        let source = list.iter().find(|s| s.plan == "sl").unwrap();
        let mut launch = target(source);
        assert!(allows_reuse(&launch, "local-1"));
        assert!(!allows_reuse(&launch, "local-2"));
        if let LaunchTarget::Local { config, .. } = &mut launch.target {
            *config = Some("app.ini".into());
        }
        assert!(!allows_reuse(&launch, "local-1"));
        data["projects"]["demo"]["plans"]["test"]["services"][0]["port"] = json!(3232);
        fs::write(&path, data.to_string()).unwrap();
        assert!(lookup(&source.catalog, "demo", "sl", &source.digest).is_ok());
        data["projects"]["demo"]["plans"]["sl"]["services"][0]["port"] = json!(3232);
        fs::write(&path, data.to_string()).unwrap();
        assert!(lookup(&source.catalog, "demo", "sl", &source.digest).is_err());
        fs::write(path.with_file_name("launch.py"), "untrusted").unwrap();
        assert!(local_launch_catalog(Some(source.catalog.clone())).is_ok());
    }

    #[test]
    fn fixed_config_and_bound_ports_must_match_the_catalog() {
        let (_tmp, path, _) = fixture();
        let source = local_launch_catalog(Some(path.display().to_string()))
            .unwrap()
            .remove(0);
        let launch = target(&source);
        let mut project:Project=serde_json::from_value(json!({"id":"demo","name":"demo","group":"dev",
            "favorite":false,"color":"blue","ports":[3131,4444],"launchPlans":[launch],
            "services":[{"id":"legacy","name":"old","port":3131,"url":""},
            {"id":"db","name":"db","port":5432,"url":"","checkOnly":true},
            {"id":"api","name":"API","port":3131,"url":"","launch":{"planId":"local","stepId":"local-1","worktree":source.root}}]
        })).unwrap();
        let scoped = project.for_plan("local");
        assert!(scoped.ports.is_empty());
        assert_eq!(scoped.services.len(), 2);
        assert!(scoped.services[0].check_only);
        let w = definition(&project, &launch, &source, None).unwrap();
        assert!(workflow::validate_workflow_definition(&w).valid);
        assert_eq!(
            w.steps.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
            ["local-1", "verify-1"]
        );
        assert!(definition(&project, &launch, &source, Some("app.ini")).is_err());
        project.services[2].port = 8080;
        assert!(definition(&project, &launch, &source, None).is_err());
    }
}

//! Private child mode of the desktop executable. Each managed PTY owns one
//! service, so cancelling a run cannot terminate a pre-existing listener.
use super::{lookup, probe, resolve_config, supervisor, LocalPlan, LocalService};
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::{symlink, DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub(crate) fn dispatch() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--devlauncher-local-step")) {
        return;
    }
    let values = args
        .map(|arg| {
            arg.into_string()
                .map_err(|_| "启动参数不是有效 UTF-8".to_owned())
        })
        .collect::<Result<Vec<_>, _>>();
    let code = match values.and_then(|args| execute(&args)) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("本机启动器：{error}");
            1
        }
    };
    std::process::exit(code);
}

// Match only the known helper shipped with the old catalog. User-written
// Python commands, including edited copies of that helper, retain their argv.
pub(super) fn known_ini_helper(cwd: &Path, argv: &[String]) -> bool {
    let [python, flag, helper, config] = argv else {
        return false;
    };
    if python != "python3" || flag != "-I" || config != "{config}" {
        return false;
    }
    let path = cwd.join(helper);
    fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= 8192)
        && fs::read(&path).is_ok_and(|data| {
            format!("{:x}", Sha256::digest(data))
                == "bc625c2e0e73ec95b50fc5a8fad6442918ac1b4418c6b692d84ef6e83f76d0df"
        })
}

fn ini_workdir(cwd: &Path, config: &Path) -> Result<tempfile::TempDir, String> {
    if !config.starts_with(cwd)
        || !config.is_file()
        || config.extension().is_none_or(|e| e != "ini")
    {
        return Err("请选择项目内的 INI 文件".into());
    }
    if !cwd.join("iotda.go").is_file() {
        return Err("请在 IoTDA 工作树中启动".into());
    }
    let scratch = cwd.join("tmp");
    if !scratch.exists() {
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&scratch)
            .map_err(|e| e.to_string())?;
    }
    if !scratch.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Err("项目 tmp 目录无效".into());
    }
    let work = tempfile::Builder::new()
        .prefix("devlauncher-")
        .tempdir_in(scratch)
        .map_err(|e| e.to_string())?;
    let dir = work.path();
    fs::create_dir(dir.join("custom")).map_err(|e| e.to_string())?;
    symlink(config, dir.join("custom/app.ini")).map_err(|e| e.to_string())?;
    for name in ["static", "views", "logs", "output"] {
        if cwd.join(name).is_dir() {
            symlink(cwd.join(name), dir.join(name)).map_err(|e| e.to_string())?;
        }
    }
    Ok(work)
}

fn pass_config(plan: &LocalPlan, service: &LocalService, explicit: bool) -> bool {
    plan.config_env.is_some() && service.pass_config && (explicit || plan.pass_default)
}

pub(super) fn validate(plan: &LocalPlan, config: Option<&str>) -> Result<Option<PathBuf>, String> {
    let file = resolve_config(plan, config)?;
    if plan
        .config_env
        .as_ref()
        .is_some_and(|v| v.is_empty() || v.contains(['=', '\0']))
    {
        return Err("配置环境变量名称无效".into());
    }
    let mut used = false;
    for service in &plan.services {
        let meta = fs::metadata(&service.worktree)
            .map_err(|_| format!("{} 工作目录无效", service.name))?;
        if !meta.is_dir()
            || service
                .identity
                .is_some_and(|id| id != [meta.dev(), meta.ino()])
        {
            return Err(format!(
                "{} 工作目录标识已变更，请检查工作树后重新绑定",
                service.name
            ));
        }
        if service
            .commands
            .iter()
            .flatten()
            .any(|arg| arg == "{config}")
        {
            if file.is_none() {
                return Err("启动命令需要明确的配置文件".into());
            }
            used = true;
        }
        used |= pass_config(plan, service, config.is_some());
        if let Some(check) = &service.health {
            probe::validate_health(check)?;
        }
    }
    if config.is_some() && !used {
        return Err("该配置没有传给任何启动步骤".into());
    }
    Ok(file)
}

fn execute(args: &[String]) -> Result<i32, String> {
    let [catalog, profile, plan, digest, index, mode, worktree, extra @ ..] = args else {
        return Err("缺少启动参数".into());
    };
    if extra.len() > 1 || !matches!(mode.as_str(), "--start" | "--verify") {
        return Err("无效的本机启动操作".into());
    }
    let source = lookup(catalog, profile, plan, digest)?;
    let explicit = extra.first().map(String::as_str);
    let file = validate(&source, explicit)?;
    let service = index
        .parse::<usize>()
        .ok()
        .and_then(|i| i.checked_sub(1))
        .and_then(|i| source.services.get(i))
        .ok_or("无效的服务序号")?;
    if &service.worktree != worktree {
        return Err("服务目录已变更，请重新核对".into());
    }
    let cwd = Path::new(worktree);
    let ready = |pid| probe::ready(&service.ports, cwd, service.health.as_ref(), pid);
    if mode == "--verify" {
        let start = Instant::now();
        while !ready(None)? {
            if start.elapsed() >= Duration::from_secs(service.timeout.min(120)) {
                return Err(format!("{} 服务检查未通过", service.name));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        println!("{} 工作目录和服务检查通过", service.name);
        return Ok(0);
    }

    let issues = super::missing(service);
    if !issues.is_empty() {
        return Err(issues.join("、"));
    }
    let name = source.config_env.as_deref();
    let value = file
        .as_deref()
        .map(|p| p.to_str().ok_or("配置路径不是有效 UTF-8"))
        .transpose()?;
    let set_env = name
        .zip(value)
        .filter(|_| pass_config(&source, service, explicit.is_some()));
    let mut commands = service.commands.clone();
    if let Some(value) = value {
        for arg in commands.iter_mut().flatten() {
            if arg == "{config}" {
                *arg = value.to_owned();
            }
        }
    }
    let work = if service.native_ini {
        let work = ini_workdir(cwd, file.as_deref().ok_or("缺少 INI 配置")?)?;
        let binary = work.path().join("iotda").display().to_string();
        commands = vec![
            vec![
                "go".into(),
                "build".into(),
                "-mod=vendor".into(),
                "-o".into(),
                binary.clone(),
                ".".into(),
            ],
            vec![binary],
        ];
        Some(work)
    } else {
        None
    };
    supervisor::supervise(
        &commands,
        cwd,
        work.as_ref().map(|w| w.path()),
        name,
        set_env,
        service.build_timeout,
        service.timeout,
        || {
            if work
                .as_ref()
                .is_some_and(|w| !w.path().join("custom/app.ini").is_file())
            {
                return Err("启动配置已变更，请重新核对".into());
            }
            probe::preflight(&service.ports)
        },
        |pid| ready(Some(pid)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn known_helper_is_isolated_and_custom_scripts_are_preserved() {
        let tmp = tempfile::tempdir().unwrap();
        let cwd = tmp.path();
        let helper = cwd.join("helper.py");
        fs::write(
            &helper,
            include_bytes!("../../../../../scripts/project-launch/iotda_ini.py"),
        )
        .unwrap();
        let args = ["python3", "-I", "helper.py", "{config}"].map(String::from);
        assert!(known_ini_helper(cwd, &args));
        fs::write(helper, "# custom").unwrap();
        assert!(!known_ini_helper(cwd, &args));
        fs::write(cwd.join("iotda.go"), []).unwrap();
        fs::create_dir(cwd.join("custom")).unwrap();
        let original = cwd.join("custom/app.ini");
        fs::write(&original, "original").unwrap();
        let selected = cwd.join("test file.ini");
        fs::write(&selected, "selected").unwrap();
        let work = ini_workdir(cwd, &selected).unwrap();
        let dir = work.path().to_owned();
        assert_eq!(fs::read_link(dir.join("custom/app.ini")).unwrap(), selected);
        assert_eq!(fs::read_to_string(&original).unwrap(), "original");
        drop(work);
        assert!(!dir.exists());
        assert!(selected.is_file());
        assert_eq!(fs::read_to_string(original).unwrap(), "original");
    }

    #[test]
    fn config_is_opt_in_and_worktree_identity_is_checked() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::write(root.join("base.ini"), []).unwrap();
        fs::write(root.join("override file.ini"), []).unwrap();
        let recipe = json!({"config":{"file":"base.ini","env":"APP_CONFIG","selectable":true,"extensions":[".ini"]},
            "services":[{"name":"api","command":["run"],"port":9000,"passConfig":true}]});
        let mut plan = super::super::parse_plan(
            &root.join("profiles.local.json"),
            "demo",
            root.to_str().unwrap(),
            "local",
            &recipe,
        )
        .unwrap();
        assert!(!pass_config(&plan, &plan.services[0], false));
        assert!(pass_config(&plan, &plan.services[0], true));
        let choice = Some("override file.ini");
        assert_eq!(
            validate(&plan, choice).unwrap().unwrap(),
            root.canonicalize().unwrap().join(choice.unwrap())
        );
        plan.pass_default = true;
        assert!(pass_config(&plan, &plan.services[0], false));
        plan.services[0].pass_config = false;
        assert!(validate(&plan, choice).is_err());
        plan.services[0].commands[0].push("{config}".into());
        assert!(validate(&plan, choice).is_ok());
        plan.services[0].identity = Some([0, 0]);
        assert!(validate(&plan, choice).is_err());
    }
}

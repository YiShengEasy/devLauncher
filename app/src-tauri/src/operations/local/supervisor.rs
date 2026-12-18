//! One supervisor per isolated desktop launch step. Never install these
//! process-wide signal handlers in the GUI or an async worker.
use std::{
    os::unix::process::{CommandExt, ExitStatusExt},
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread::sleep,
    time::{Duration, Instant},
};

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn stop(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed);
}

fn stopping() -> bool {
    STOP.load(Ordering::Relaxed)
}

fn install_handlers() -> Result<(), String> {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        // SAFETY: stop only writes a lock-free atomic and has static lifetime.
        if unsafe { libc::signal(signal, stop as *const () as libc::sighandler_t) } == libc::SIG_ERR
        {
            return Err(format!(
                "无法监听退出信号：{}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(())
}

struct Group(Child);

impl Group {
    fn poll(&mut self) -> Result<Option<ExitStatus>, String> {
        self.0
            .try_wait()
            .map_err(|e| format!("无法查询进程状态：{e}"))
    }

    fn signal(&self, signal: libc::c_int) -> bool {
        // SAFETY: setsid succeeds before exec. This group ID is the PID we
        // spawned, never the PID of a process discovered through a port probe.
        let group = self.0.id() as libc::pid_t;
        group > 1 && unsafe { libc::killpg(group, signal) } == 0
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        // A group may still contain workers after the original child exits.
        if self.signal(libc::SIGTERM) {
            let started = Instant::now();
            loop {
                let _ = self.0.try_wait();
                if !self.signal(0) {
                    break;
                }
                if started.elapsed() >= Duration::from_secs(2) {
                    self.signal(libc::SIGKILL);
                    break;
                }
                sleep(Duration::from_millis(50));
            }
        }
        let _ = self.0.wait();
    }
}

fn exit_code(status: ExitStatus) -> i32 {
    let code = status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
    // Workflow completion requires a live service, even after readiness.
    eprintln!("项目进程已退出，{status}");
    if code == 0 {
        1
    } else {
        code
    }
}

fn exists(cwd: &Path, program: &str) -> bool {
    if program.contains('/') {
        return super::executable(&cwd.join(program));
    }
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .any(|dir| super::executable(&cwd.join(dir).join(program)))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn supervise(
    commands: &[Vec<String>],
    cwd: &Path,
    service_dir: Option<&Path>,
    remove_env: Option<&str>,
    set_env: Option<(&str, &str)>,
    build_timeout: u64,
    timeout: u64,
    preflight: impl Fn() -> Result<(), String>,
    ready: impl Fn(u32) -> Result<bool, String>,
) -> Result<i32, String> {
    install_handlers()?;
    let (service, builds) = commands.split_last().ok_or("缺少启动步骤")?;
    preflight()?;
    for (index, args) in commands.iter().enumerate() {
        let program = args.first().filter(|s| !s.is_empty()).ok_or("缺少命令")?;
        let dir = if index == builds.len() {
            service_dir.unwrap_or(cwd)
        } else {
            cwd
        };
        // A build may generate a later executable in the working tree.
        if (index == 0 || !program.contains('/')) && !exists(dir, program) {
            return Err(format!("找不到可执行文件 {program}"));
        }
    }

    let spawn = |args: &[String], override_dir: Option<&Path>| {
        let mut cmd = Command::new(&args[0]);
        cmd.current_dir(cwd).args(&args[1..]).stdin(Stdio::null());
        if let Some(name) = remove_env {
            cmd.env_remove(name);
        }
        if let Some((name, value)) = set_env {
            cmd.env(name, value);
        }
        if let Some(dir) = override_dir {
            use std::os::unix::ffi::OsStrExt;
            cmd.current_dir(dir).env("PWD", dir);
            // The legacy IoTDA launcher isolates the service from inherited
            // configuration. Build steps stay in the original project.
            for (key, _) in std::env::vars_os() {
                if key.as_bytes().starts_with(b"IOTDA_") {
                    cmd.env_remove(key);
                }
            }
            if let Some((name, _)) = set_env {
                if name.starts_with("IOTDA_") {
                    cmd.env_remove(name);
                }
            }
        }
        // SAFETY: only the async-signal-safe setsid syscall and errno access
        // occur between fork and exec. Fail closed if isolation is unavailable.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        cmd.spawn()
            .map(Group)
            .map_err(|e| format!("无法启动 {}：{e}", args[0]))
    };

    for args in builds {
        if stopping() {
            return Ok(130);
        }
        let mut child = spawn(args, None)?;
        let started = Instant::now();
        loop {
            if stopping() {
                return Ok(130);
            }
            if let Some(status) = child.poll()? {
                if !status.success() {
                    return Ok(exit_code(status));
                }
                break;
            }
            if started.elapsed() >= Duration::from_secs(build_timeout) {
                return Err("准备步骤超时".into());
            }
            sleep(Duration::from_millis(100));
        }
    }

    if !builds.is_empty() && !stopping() {
        preflight()?;
    }
    if stopping() {
        return Ok(130);
    }
    let mut child = spawn(service, service_dir)?;
    let started = Instant::now();
    let mut running = false;
    loop {
        if stopping() {
            return Ok(130);
        }
        if let Some(status) = child.poll()? {
            return Ok(exit_code(status));
        }
        if !running {
            let result = ready(child.0.id());
            if stopping() {
                return Ok(130);
            }
            if let Some(status) = child.poll()? {
                return Ok(exit_code(status));
            }
            if result? {
                running = true;
                println!("服务已就绪，保持前台运行，按 Ctrl+C 停止");
            } else if started.elapsed() >= Duration::from_secs(timeout) {
                return Err("就绪检查超时".into());
            }
        }
        sleep(Duration::from_millis(if running { 250 } else { 200 }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn isolated_desktop_supervisor() {
        // Keep process-wide handlers and SIGHUP out of the parent test runner.
        const FLAG: &str = "DEVLAUNCHER_ISOLATED_SUPERVISOR_TEST";
        if std::env::var_os(FLAG).is_none() {
            let status = Command::new(std::env::current_exe().unwrap())
                .arg("isolated_desktop_supervisor")
                .arg("--test-threads=1")
                .env(FLAG, "1")
                .env("IOTDA_DEBUG", "before-only")
                .env("TEST_CONFIG", "inherited")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let work = dir.path().join("work");
        std::fs::create_dir(&work).unwrap();
        let config = "测试 $(exit 99) ' path.yaml";
        let build = vec![
            "/bin/sh".into(),
            "-c".into(),
            r#"test "$TEST_CONFIG" = "$1" && test "$IOTDA_DEBUG" = before-only && test -d work || exit 41"#.into(),
            "build".into(),
            config.into(),
        ];
        let check_count = Cell::new(0);
        let status = supervise(
            &[
                build,
                vec![
                    "/bin/sh".into(),
                    "-c".into(),
                    r#"test -z "$IOTDA_DEBUG" && test "${PWD##*/}" = work && exit 13; exit 42"#
                        .into(),
                ],
            ],
            dir.path(),
            Some(&work),
            Some("TEST_CONFIG"),
            Some(("TEST_CONFIG", config)),
            3,
            3,
            || {
                check_count.set(check_count.get() + 1);
                Ok(())
            },
            |_| Ok(false),
        );
        assert_eq!(status, Ok(13));
        assert_eq!(check_count.get(), 2);
        let status = supervise(
            &[vec!["/usr/bin/true".into()]],
            dir.path(),
            None,
            None,
            None,
            3,
            3,
            || Ok(()),
            |_| Ok(false),
        );
        assert_eq!(status, Ok(1));
        let wait = vec!["/bin/sleep".into(), "8".into()];
        let timeout = supervise(
            &[wait.clone(), wait.clone()],
            dir.path(),
            None,
            None,
            None,
            0,
            3,
            || Ok(()),
            |_| Ok(false),
        );
        assert!(timeout.unwrap_err().contains("准备步骤超时"));
        let pid = Cell::new(0);
        let result = supervise(
            &[wait],
            dir.path(),
            None,
            None,
            None,
            3,
            3,
            || Ok(()),
            |id| {
                pid.set(id as libc::pid_t);
                // SAFETY: the test is in the isolated process above.
                unsafe {
                    assert_eq!(libc::getpgid(pid.get()), pid.get());
                    assert_eq!(libc::raise(libc::SIGHUP), 0);
                }
                Ok(true)
            },
        );
        assert_eq!(result, Ok(130));
        assert!(pid.get() > 1);
        assert_eq!(unsafe { libc::killpg(pid.get(), 0) }, -1);
    }
}

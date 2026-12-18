// The frontend supplies no paths, commands or arguments. Never request permissions here.
#[derive(serde::Serialize)]
pub struct Check {
    id: &'static str,
    state: &'static str,
    detail: String,
}

#[derive(Clone, Copy, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
    All,
    Remote,
    Startup,
    Python,
    Chrome,
}

impl Scope {
    fn allowed(self, label: &str) -> bool {
        match self {
            Self::Python => label == "operations",
            Self::All | Self::Chrome => label == "main",
            Self::Remote | Self::Startup => {
                matches!(label, "main" | crate::builtins::codexremote::LABEL)
            }
        }
    }
}

#[tauri::command]
pub async fn check_environment(
    window: tauri::WebviewWindow,
    scope: Scope,
) -> Result<Vec<Check>, String> {
    if !scope.allowed(window.label()) {
        return Err("请在设置或远程访问窗口中检查环境".into());
    }
    #[cfg(target_os = "macos")]
    {
        mac::checks(scope).await
    }
    #[cfg(not(target_os = "macos"))]
    Err("当前环境检查仅适用于 macOS".into())
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{Check, Scope};
    use std::{
        env,
        os::unix::fs::PermissionsExt,
        path::{Path, PathBuf},
        process::Stdio,
        time::Duration,
    };
    use tokio::{io::AsyncReadExt, process::Command, time::timeout};

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn CGPreflightListenEventAccess() -> bool;
    }

    impl Check {
        fn new(id: &'static str, state: &'static str, detail: impl Into<String>) -> Self {
            Self {
                id,
                state,
                detail: detail.into(),
            }
        }

        fn found(id: &'static str, found: bool, description: &str) -> Self {
            if found {
                Self::new(id, "ready", description)
            } else {
                Self::new(id, "missing", "未在常用位置找到")
            }
        }

        fn permission(id: &'static str, allowed: bool) -> Self {
            if allowed {
                Self::new(id, "ready", "已允许")
            } else {
                Self::new(id, "missing", "未检测到授权")
            }
        }

        fn version(id: &'static str, version: &str, minimum: (u32, u32)) -> Self {
            let version = version
                .trim()
                .trim_start_matches("Python ")
                .trim_start_matches('v');
            let mut parts = version.split('.').map(str::parse::<u32>);
            let (Some(Ok(major)), Some(Ok(minor))) = (parts.next(), parts.next()) else {
                return Self::new(id, "unknown", "未能确认版本");
            };
            if (major, minor) < minimum {
                Self::new(
                    id,
                    "outdated",
                    format!(
                        "当前 {major}.{minor}，需要 {}.{} 或更新版本",
                        minimum.0, minimum.1
                    ),
                )
            } else {
                Self::new(id, "ready", format!("{major}.{minor}"))
            }
        }
    }

    fn executable(path: &Path) -> bool {
        path.is_absolute()
            && path
                .metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }

    // Finder launches may not inherit the interactive shell's Homebrew PATH.
    fn binary(name: &str) -> Option<PathBuf> {
        let path = env::var_os("PATH").unwrap_or_default();
        env::split_paths(&path)
            .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from))
            .map(|dir| dir.join(name))
            .find(|file| executable(file))
    }

    fn python() -> Option<PathBuf> {
        // Keep launch.py's lookup order. /usr/bin/python3 may launch the Xcode installer.
        ["/opt/homebrew/bin/python3", "/usr/local/bin/python3"]
            .map(PathBuf::from)
            .into_iter()
            .find(|file| executable(file))
            .or_else(|| binary("python3"))
    }

    fn codex(home: &Path, applications: &[PathBuf]) -> bool {
        env::var_os("CODEX_APP_RUNTIME_CLI_PATH").is_some_and(|p| executable(Path::new(&p)))
            || executable(
                &home.join("Library/Application Support/DevLauncher/codex-remote/codex-cli"),
            )
            || applications.iter().any(|root| {
                ["Codex.app", "ChatGPT.app"].iter().any(|app| {
                    let resources = root.join(app).join("Contents/Resources");
                    executable(&resources.join("codex-cli/bin/codex"))
                        || executable(&resources.join("codex"))
                })
            })
            || binary("codex").is_some()
    }

    // Do not run arbitrary shell shims discovered on PATH, or macOS developer-tool stubs.
    fn probe_allowed(path: &Path) -> bool {
        [
            "/opt/homebrew/Cellar",
            "/usr/local/Cellar",
            "/usr/local/bin",
            "/opt/homebrew/bin",
            "/Library/Frameworks/Python.framework/Versions",
        ]
        .iter()
        .any(|dir| path.starts_with(dir))
    }

    fn native_binary(path: &Path) -> bool {
        use std::io::Read;
        let mut header = [0; 4];
        // Native 64-bit Mach-O and universal binaries. Skip shell wrappers and shims.
        std::fs::File::open(path)
            .and_then(|mut f| f.read_exact(&mut header))
            .is_ok()
            && matches!(
                u32::from_be_bytes(header),
                0xcffaedfe | 0xcafebabe | 0xcafebabf
            )
    }

    async fn runtime(id: &'static str, path: Option<PathBuf>, minimum: (u32, u32)) -> Check {
        let Some(path) = path else {
            return Check::found(id, false, "");
        };
        let Ok(path) = path.canonicalize() else {
            return Check::new(id, "unknown", "无法访问程序");
        };
        if !probe_allowed(&path) || !native_binary(&path) {
            return Check::new(
                id,
                "unknown",
                if path == Path::new("/usr/bin/python3") {
                    "仅找到系统入口，请确认已安装 Python 3.10+"
                } else {
                    "自定义安装位置，请手动确认版本"
                },
            );
        }
        let read = async {
            let mut child = Command::new(path)
                .arg("--version")
                .env_clear()
                .current_dir("/")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .ok()?;
            let mut text = String::new();
            child
                .stdout
                .take()?
                .take(64)
                .read_to_string(&mut text)
                .await
                .ok()?;
            child.wait().await.ok()?.success().then_some(text)
        };
        match timeout(Duration::from_secs(2), read).await {
            Ok(Some(version)) => Check::version(id, &version, minimum),
            _ => Check::new(id, "unknown", "已找到程序，无法确认版本"),
        }
    }

    fn translation() -> Check {
        let mut buffer = [0u8; 64];
        let mut size = buffer.len();
        // SAFETY: writable buffer with byte capacity supplied in size, read-only sysctl.
        let result = unsafe {
            nix::libc::sysctlbyname(
                c"kern.osproductversion".as_ptr(),
                buffer.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if result != 0 {
            return Check::new("translation", "unknown", "无法读取系统版本");
        }
        let version = std::str::from_utf8(&buffer)
            .unwrap_or_default()
            .trim_end_matches('\0');
        Check::version("translation", version, (15, 0))
    }

    pub(super) async fn checks(scope: Scope) -> Result<Vec<Check>, String> {
        if scope == Scope::Python {
            return Ok(vec![runtime("python", python(), (3, 10)).await]);
        }
        let home = env::home_dir().ok_or("无法定位用户目录")?;
        let applications = [PathBuf::from("/Applications"), home.join("Applications")];
        let app = |name: &str| applications.iter().any(|dir| dir.join(name).is_dir());
        let chrome = || Check::found("chrome", app("Google Chrome.app"), "已安装，扩展需另行配置");
        if scope == Scope::Chrome {
            return Ok(vec![chrome()]);
        }
        let tool = |name: &str| binary(name).is_some();
        let remote = |node| {
            let mut items = vec![
                node,
                Check::found(
                    "codex",
                    codex(&home, &applications),
                    "已找到程序，登录状态需单独确认",
                ),
            ];
            if scope != Scope::Startup {
                items.push(Check::found("npm", tool("npm"), "已找到 npm"));
                items.push(if home.join(".workbuddy/workbuddy.db").is_file() {
                    Check::new("workbuddy", "ready", "已找到本机会话库，续聊需单独授权")
                } else if app("WorkBuddy.app") {
                    Check::new("workbuddy", "unknown", "已安装，请打开应用并登录")
                } else {
                    Check::found("workbuddy", false, "")
                });
            }
            items
        };
        let node_check = runtime("node", binary("node"), (22, 13));
        if matches!(scope, Scope::Remote | Scope::Startup) {
            return Ok(remote(node_check.await));
        }
        let screen = crate::platform::get_macos_permission_status("screenRecording".into())?;
        let (node, python) = tokio::join!(node_check, runtime("python", python(), (3, 10)));
        let docker = if tool("docker") && !Path::new("/var/run/docker.sock").exists() {
            Check::new(
                "docker",
                "unknown",
                "已找到命令，请启动 Docker Desktop 并检查本机套接字",
            )
        } else {
            Check::found("docker", tool("docker"), "已找到命令和本机套接字")
        };
        let mut results = vec![
            Check::permission("screen", screen.granted),
            Check::permission("accessibility", unsafe { AXIsProcessTrusted() }),
            Check::permission("input", unsafe { CGPreflightListenEventAccess() }),
        ];
        results.extend(remote(node));
        results.extend([
            python,
            Check::found("runme", tool("runme"), "已找到 Runme CLI"),
            docker,
            Check::found(
                "podman",
                tool("podman") || executable(Path::new("/opt/podman/bin/podman")),
                "已找到 Podman CLI",
            ),
            Check::found(
                "ffmpeg",
                tool("ffmpeg") && tool("ffprobe"),
                "已找到 FFmpeg 和 FFprobe",
            ),
            Check::found(
                "freerdp",
                ["sdl-freerdp", "xfreerdp3", "xfreerdp"]
                    .into_iter()
                    .any(tool),
                "已找到 FreeRDP 客户端",
            ),
            Check::found("ngrok", tool("ngrok"), "已找到 ngrok"),
            chrome(),
            translation(),
        ]);
        Ok(results)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn runtime_versions_compare_numbers_not_text() {
            for (text, state) in [
                ("v22.12.1", "outdated"),
                ("v22.13.0\n", "ready"),
                ("v23.0.1", "ready"),
                ("error", "unknown"),
            ] {
                assert_eq!(Check::version("node", text, (22, 13)).state, state);
            }
            assert_eq!(
                Check::version("python", "Python 3.9.9", (3, 10)).state,
                "outdated"
            );
            assert_eq!(
                Check::version("translation", "15.0", (15, 0)).state,
                "ready"
            );
        }

        #[test]
        fn skip_developer_tool_stubs_and_local_shell_wrappers() {
            assert!(!native_binary(Path::new(file!())));
            assert!(native_binary(&env::current_exe().unwrap()));
            for path in [
                "/usr/bin/python3",
                "/tmp/node",
                "./node",
                "/usr/local/bin-shadow/node",
            ] {
                assert!(!probe_allowed(Path::new(path)));
            }
            assert!(probe_allowed(Path::new(
                "/opt/homebrew/Cellar/node/22.13/bin/node"
            )));
        }
    }
}

#[test]
fn environment_scopes_are_limited_to_their_windows() {
    assert!(Scope::Python.allowed("operations"));
    assert!(!Scope::All.allowed("operations"));
    assert!(Scope::Startup.allowed("codexremote"));
    assert!(!Scope::All.allowed("codexremote"));
    assert!(Scope::Chrome.allowed("main"));
    assert!(!Scope::Startup.allowed("plugin-host"));
}

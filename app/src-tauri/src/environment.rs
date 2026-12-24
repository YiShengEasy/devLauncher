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
    Chrome,
}

impl Scope {
    fn allowed(self, label: &str) -> bool {
        match self {
            Self::All | Self::Chrome => label == "main",
            Self::Remote => crate::codex_remote::can_manage_remote(label),
        }
    }
}

#[tauri::command]
pub async fn check_environment(
    window: tauri::WebviewWindow,
    scope: Scope,
) -> Result<Vec<Check>, String> {
    if !scope.allowed(window.label()) {
        return Err("请在设置或远程办公窗口中检查环境".into());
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
    };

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
            let version = version.trim();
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

    fn codex(home: &Path, applications: &[PathBuf]) -> bool {
        let native = |path: &Path| executable(path) && native_binary(path);
        env::var_os("CODEX_APP_RUNTIME_CLI_PATH").is_some_and(|p| native(Path::new(&p)))
            || native(&home.join("Library/Application Support/DevLauncher/codex-remote/codex-cli"))
            || applications.iter().any(|root| {
                ["Codex.app", "ChatGPT.app"].iter().any(|app| {
                    let resources = root.join(app).join("Contents/Resources");
                    native(&resources.join("codex-cli/bin/codex"))
                        || native(&resources.join("codex"))
                })
            })
            || native(&home.join(".local/bin/codex"))
            || binary("codex").is_some_and(|p| native(&p))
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
        let home = env::home_dir().ok_or("无法定位用户目录")?;
        let applications = [PathBuf::from("/Applications"), home.join("Applications")];
        let app = |name: &str| applications.iter().any(|dir| dir.join(name).is_dir());
        let chrome = || Check::found("chrome", app("Google Chrome.app"), "已安装，扩展需另行配置");
        if scope == Scope::Chrome {
            return Ok(vec![chrome()]);
        }
        let tool = |name: &str| binary(name).is_some();
        let codex_check = Check::found(
            "codex",
            codex(&home, &applications),
            "已找到程序，登录状态需单独确认",
        );
        if scope == Scope::Remote {
            return Ok(vec![codex_check]);
        }
        let screen = crate::platform::get_macos_permission_status("screenRecording".into())?;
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
        results.push(codex_check);
        results.extend([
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
            chrome(),
            translation(),
        ]);
        Ok(results)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn system_translation_checks_version_numbers() {
            for (text, state) in [
                ("14.9", "outdated"),
                ("15.0", "ready"),
                ("16.1", "ready"),
                ("error", "unknown"),
            ] {
                assert_eq!(Check::version("translation", text, (15, 0)).state, state);
            }
        }
        #[test]
        fn detect_native_executables() {
            assert!(!native_binary(Path::new(file!())));
            assert!(native_binary(&env::current_exe().unwrap()));
        }
    }
}

#[test]
fn environment_scopes_are_limited_to_their_windows() {
    assert!(!Scope::All.allowed("operations"));
    assert!(Scope::Remote.allowed("remotedesk"));
    assert!(!Scope::All.allowed("remotedesk"));
    assert!(!Scope::Remote.allowed("codexremote"));
    assert!(Scope::Chrome.allowed("main"));
    assert!(!Scope::Remote.allowed("plugin-host"));
}

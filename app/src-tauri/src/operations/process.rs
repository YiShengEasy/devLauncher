use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

#[derive(Debug)]
pub struct Output {
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
}

pub fn executable(name: &str) -> Result<PathBuf, String> {
    let name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.into()
    };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|v| std::env::split_paths(&v).collect())
        .unwrap_or_default();
    dirs.extend(
        [
            "/opt/homebrew/bin",
            "/opt/homebrew/opt/postgresql@17/bin",
            "/opt/homebrew/opt/libpq/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/opt/podman/bin",
        ]
        .map(PathBuf::from),
    );
    dirs.into_iter()
        .filter(|p| p.is_absolute())
        .map(|p| p.join(&name))
        .find(|p| p.is_file())
        .ok_or_else(|| format!("未找到 {name}，请安装并加入 PATH 后重启应用"))
}

async fn capture(
    mut input: impl AsyncRead + Unpin,
    limit: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut result = Vec::new();
    let mut buffer = [0u8; 8192];
    let mut truncated = false;
    loop {
        let n = input.read(&mut buffer).await?;
        if n == 0 {
            break;
        }
        let keep = n.min(limit.saturating_sub(result.len()));
        result.extend_from_slice(&buffer[..keep]);
        truncated |= keep != n;
    }
    Ok((result, truncated))
}

// Drain both pipes even after the memory cap, and include pipe closure in the deadline.
pub async fn run(
    executable: &Path,
    args: &[String],
    seconds: u64,
    limit: usize,
) -> Result<Output, String> {
    run_with_env(executable, args, &[], seconds, limit).await
}

pub async fn run_with_env(
    executable: &Path,
    args: &[String],
    env: &[(String, String)],
    seconds: u64,
    limit: usize,
) -> Result<Output, String> {
    let mut command = Command::new(executable);
    command
        .args(args)
        .env_remove("PGPASSWORD")
        .env_remove("PGSERVICE")
        .env_remove("PGOPTIONS")
        .envs(env.iter().cloned())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command.spawn().map_err(|e| format!("无法启动工具：{e}"))?;
    let stdout = child.stdout.take().ok_or("无法获取输出")?;
    let stderr = child.stderr.take().ok_or("无法获取错误输出")?;
    let result = tokio::time::timeout(Duration::from_secs(seconds), async {
        tokio::try_join!(child.wait(), capture(stdout, limit), capture(stderr, limit))
    })
    .await;
    match result {
        Ok(Ok((status, (out, a), (err, b)))) => {
            let stdout = String::from_utf8_lossy(&out).into_owned();
            let stderr = String::from_utf8_lossy(&err).into_owned();
            if !status.success() {
                return Err(format!(
                    "工具退出状态 {}：{}",
                    status
                        .code()
                        .map(|n| n.to_string())
                        .unwrap_or_else(|| "被终止".into()),
                    stderr.trim()
                ));
            }
            Ok(Output {
                stdout,
                stderr,
                truncated: a || b,
            })
        }
        other => {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            match other {
                Err(_) => Err("工具请求超时；远端操作可能已执行，请刷新状态确认".into()),
                Ok(Err(e)) => Err(format!("读取工具输出失败：{e}")),
                _ => unreachable!(),
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[tokio::test]
    async fn drains_both_streams_and_bounds_output() {
        let out = run(
            Path::new("/bin/sh"),
            &["-c".into(), "printf abcdef; printf err >&2".into()],
            2,
            3,
        )
        .await
        .unwrap();
        assert_eq!(out.stdout, "abc");
        assert_eq!(out.stderr, "err");
        assert!(out.truncated);
    }
    #[tokio::test]
    async fn returns_errors_and_times_out_instead_of_hanging() {
        assert!(run(
            Path::new("/bin/sh"),
            &["-c".into(), "echo failure >&2; exit 7".into()],
            2,
            100
        )
        .await
        .unwrap_err()
        .contains("7"));
        let now = std::time::Instant::now();
        assert!(run(Path::new("/bin/sleep"), &["3".into()], 1, 100)
            .await
            .unwrap_err()
            .contains("超时"));
        assert!(now.elapsed() < Duration::from_secs(3));
    }
}

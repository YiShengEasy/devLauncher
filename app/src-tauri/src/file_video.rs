//! Optional FFmpeg exports. Invoked by a blocking worker only after a user action.
use std::{
    io::ErrorKind,
    path::Path,
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;

static EXPORT: Mutex<()> = Mutex::new(());
const MAX_OUTPUT: u64 = 2 * 1024 * 1024 * 1024;

pub fn run(action: &str, path: &Path) -> Result<String, String> {
    let (suffix, options): (&str, &[&str]) = match action {
        "video-compress" => ("compressed.mp4", &[
            "-map", "0:v:0", "-map", "0:a:0?", "-vf",
            "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-f", "mp4",
        ]),
        "video-gif" => ("preview.gif", &[
            "-map", "0:v:0", "-an", "-vf",
            "fps=12,scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease,split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1",
            "-loop", "0", "-f", "gif",
        ]),
        "video-audio" => ("audio.m4a", &[
            "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "160k", "-f", "ipod",
        ]),
        _ => return Err("不支持的视频操作".into()),
    };
    let _lock = EXPORT.try_lock().map_err(|_| "已有视频正在导出")?;
    let dir = path.parent().ok_or("视频路径无效")?;
    if !path.is_absolute() || !path.is_file() {
        return Err("视频路径无效".into());
    }
    let binary =
        crate::video_tools::find_tool("ffmpeg").map_err(|_| "请先在环境设置中检查并安装 FFmpeg")?;
    let temp = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    let mut command = Command::new(binary);
    command.args([
        "-nostdin",
        "-loglevel",
        "error",
        "-max_pixels",
        "33554432",
        "-max_alloc",
        "268435456",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi",
        "-filter_threads",
        "1",
        "-threads",
        "2",
    ]);
    if action == "video-gif" {
        command.args(["-t", "10"]);
    }
    let mut child = command
        .arg("-i")
        .arg(path)
        .args([
            "-map_metadata",
            "-1",
            "-map_chapters",
            "-1",
            "-threads",
            "2",
            "-fs",
        ])
        .arg(MAX_OUTPUT.to_string())
        .args(options)
        // Only FFmpeg's private staging file is writable. Publication never replaces a file.
        .arg("-y")
        .arg(temp.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() < Duration::from_secs(900) => {
                std::thread::sleep(Duration::from_millis(100));
            }
            result => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(result
                    .err()
                    .map_or_else(|| "视频导出超时".into(), |e| e.to_string()));
            }
        }
    };
    let length = temp.as_file().metadata().map_err(|e| e.to_string())?.len();
    if !status.success() || length == 0 {
        return Err(if action == "video-audio" {
            "提取失败，请检查视频是否有音轨"
        } else {
            "视频导出失败，请检查视频格式、编码器和磁盘空间"
        }
        .into());
    }
    // FFmpeg can exit successfully even when -fs stops it mid-export.
    if length >= MAX_OUTPUT {
        return Err("导出文件超过 2 GiB 限制".into());
    }
    if action == "video-compress" && length >= path.metadata().map_err(|e| e.to_string())?.len() {
        return Err("压缩后体积未减小，已保留原视频，未生成副本".into());
    }
    publish(temp, path, suffix)
}

fn publish(mut temp: NamedTempFile, path: &Path, suffix: &str) -> Result<String, String> {
    let stem = path.file_stem().ok_or("视频路径无效")?.to_string_lossy();
    for i in 1..=1000 {
        let name = if i == 1 {
            format!("{stem}-{suffix}")
        } else {
            format!("{stem}-{i}-{suffix}")
        };
        let destination = path.with_file_name(name);
        match temp.persist_noclobber(&destination) {
            Ok(_) => return Ok(destination.to_string_lossy().into_owned()),
            Err(e) if e.error.kind() == ErrorKind::AlreadyExists => temp = e.file,
            Err(e) => return Err(e.error.to_string()),
        }
    }
    Err("同名文件过多".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_does_not_replace_an_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("demo-preview.gif");
        std::fs::write(&existing, "original").unwrap();
        let result = publish(
            NamedTempFile::new_in(dir.path()).unwrap(),
            &dir.path().join("demo.mov"),
            "preview.gif",
        )
        .unwrap();
        assert!(result.ends_with("demo-2-preview.gif"));
        assert_eq!(std::fs::read_to_string(existing).unwrap(), "original");
    }
}

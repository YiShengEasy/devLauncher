#[cfg(not(target_os = "macos"))]
pub fn run(_: &str, _: &[std::path::PathBuf]) -> Result<String, String> {
    Err("This action requires macOS".into())
}

#[cfg(target_os = "macos")]
pub fn run(action: &str, paths: &[std::path::PathBuf]) -> Result<String, String> {
    use std::{
        ffi::CString,
        fs::{self, File},
        io::{Read, Write},
        os::unix::{
            ffi::OsStrExt,
            fs::{OpenOptionsExt, PermissionsExt},
        },
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    const PROGRAM: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/devlauncher_file_media"));
    const FAILED: &str = "Cannot process this file";
    const LIMIT: &str = "Media file exceeds processing limits";
    const WRITE: &str = "Cannot save output beside original";
    let suffix = match action {
        "image-png" => "-converted.png",
        "image-jpeg" => "-converted.jpg",
        "image-compress" => "-compressed.jpg",
        "pdf-merge" => "-merged.pdf",
        "pdf-split" => "-pages",
        "pdf-compress" => "-compressed.pdf",
        "image-qr" | "pdf-text" => "",
        _ => return Err(FAILED.into()),
    };
    let count = if action == "pdf-merge" { 2..=32 } else { 1..=1 };
    if !count.contains(&paths.len()) {
        return Err("Select 2–32 PDFs for merging or one file for other actions".into());
    }
    let mut inputs = Vec::new();
    let mut total = 0;
    for path in paths {
        let file = File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|_| FAILED)?;
        let info = file.metadata().map_err(|_| FAILED)?;
        if !info.is_file() || info.len() == 0 {
            return Err(FAILED.into());
        }
        total += info.len();
        if total > 128 * 1024 * 1024 {
            return Err(LIMIT.into());
        }
        inputs.push((file, info.len()));
    }
    let parent = paths[0].parent().ok_or(FAILED)?;
    let work = if suffix.is_empty() {
        tempfile::tempdir()
    } else {
        tempfile::tempdir_in(parent)
    }
    .map_err(|_| WRITE)?;
    let mut program = tempfile::NamedTempFile::new().map_err(|_| FAILED)?;
    program.write_all(PROGRAM).map_err(|_| FAILED)?;
    program
        .as_file()
        .set_permissions(fs::Permissions::from_mode(0o700))
        .map_err(|_| FAILED)?;
    let program = program.into_temp_path();
    let mut child = Command::new(&program)
        .current_dir(work.path())
        .arg(action)
        .arg(paths.len().to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILED)?;
    let mut pipe = child.stdin.take().unwrap();
    // Stream capped file descriptors without passing user-controlled paths to the helper.
    let writer = thread::spawn(move || -> std::io::Result<()> {
        for (file, size) in inputs {
            pipe.write_all(&size.to_be_bytes())?;
            if std::io::copy(&mut file.take(size), &mut pipe)? != size {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
        }
        Ok(())
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if start.elapsed() < Duration::from_secs(45) => {
                thread::sleep(Duration::from_millis(15))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Media processing timed out".into());
            }
        }
    };
    let streamed = matches!(writer.join(), Ok(Ok(())));
    match status.code() {
        Some(0) if streamed => (),
        Some(3) => return Err(LIMIT.into()),
        Some(4) => return Err("No readable text found".into()),
        Some(5) => return Err("PDF compression requires macOS 13.4 or later".into()),
        _ => return Err(FAILED.into()),
    }
    let output = work.path().join("result");
    if suffix.is_empty() {
        let text = fs::read_to_string(output).map_err(|_| FAILED)?;
        arboard::Clipboard::new()
            .and_then(|mut c| c.set_text(text))
            .map_err(|_| "Cannot copy text")?;
        return Ok(String::new());
    }
    if action.ends_with("-compress") && output.metadata().map_err(|_| FAILED)?.len() >= total {
        return Err("The original is already smaller. No copy saved.".into());
    }
    // A same-volume exclusive rename publishes a complete file or page directory.
    let src = CString::new(output.as_os_str().as_bytes()).map_err(|_| WRITE)?;
    let stem = paths[0].file_stem().ok_or(FAILED)?.to_string_lossy();
    for n in 1..=100 {
        let number = if n == 1 {
            String::new()
        } else {
            format!(" ({n})")
        };
        let target = parent.join(format!("{stem}{number}{suffix}"));
        let dst = CString::new(target.as_os_str().as_bytes()).map_err(|_| WRITE)?;
        if unsafe { libc::renamex_np(src.as_ptr(), dst.as_ptr(), libc::RENAME_EXCL) } == 0 {
            return Ok(target.to_string_lossy().into_owned());
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::AlreadyExists {
            break;
        }
    }
    Err(WRITE.into())
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn exports_preserve_existing_files() {
    let temp = tempfile::tempdir().unwrap();
    let src = temp.path().join("preview.png");
    image::RgbImage::new(12, 12).save(&src).unwrap();
    let occupied = temp.path().join("preview-converted.jpg");
    std::fs::write(&occupied, b"original").unwrap();
    let output = run("image-jpeg", std::slice::from_ref(&src)).unwrap();
    assert_eq!(image::image_dimensions(output).unwrap(), (12, 12));
    assert_eq!(std::fs::read(occupied).unwrap(), b"original");
    assert!(run("pdf-merge", &[src]).is_err());
}

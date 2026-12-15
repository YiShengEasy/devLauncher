//! Local-only file indexing. Nothing in this module opens a URL, runs a macro,
//! follows an Office relationship or requests language assets.
use std::{
    fs::{File, OpenOptions},
    io::{Cursor, Read},
    path::Path,
    sync::LazyLock,
};

use quick_xml::{events::Event, Reader};
use regex::Regex;

mod summary;
#[cfg(test)]
mod tests;
pub(super) use summary::analyze;

const LIMIT: usize = 128 * 1024;
const MAX_INPUT: u64 = 32 * 1024 * 1024;
const UNSAFE: &str = "敏感文件不建立内容索引";
const FAILED: &str = "无法读取文件内容";

fn ext(path: &Path) -> String {
    path.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
}

pub(super) fn sensitive(path: &Path) -> bool {
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
            (?:^|[/\\._-])
            (?:env|ssh|aws|gnupg|kube|netrc|npmrc|pypirc|secrets?|credentials?|passwords?|
               passwd|tokens?|auth|keystore|keychains?|config|settings|appsettings|application|
               id_rsa|id_ed25519|id_ecdsa|id_dsa|private[_-]?key|api[_-]?key)
            (?:[/\\._-]|$)
            |\.docker[/\\]|密码|私钥|密钥|令牌|登录凭证|证书|验证码
        ",
        )
        .unwrap()
    });
    PRIVATE.is_match(&path.to_string_lossy())
        || matches!(
            ext(path).as_str(),
            "pem"
                | "p12"
                | "pfx"
                | "key"
                | "keychain-db"
                | "kdbx"
                | "jks"
                | "crt"
                | "cer"
                | "der"
                | "csr"
                | "gpg"
                | "asc"
                | "ovpn"
                | "conf"
                | "ini"
                | "env"
                | "toml"
                | "yaml"
                | "yml"
                | "properties"
                | "plist"
                | "mobileprovision"
                | "config"
        )
}

fn private_content(text: &str) -> bool {
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?ix)
            -----BEGIN\ [^\r\n]*PRIVATE\ KEY-----
            |(?:authorization|password|passwd|secret|access[_-]?key|api[_-]?key|token|密码|密钥|令牌)
             ["']?\s*[:=]\s*\S
            |\b(?:sk-|ghp_|github_pat_)[a-z0-9_-]{16,}
            |\b[a-z]+://[^\s/:]+:[^\s/]+@
        "#).unwrap()
    });
    SECRET.is_match(text)
}

pub(super) fn extract(path: &Path, ocr: bool) -> Result<String, String> {
    if sensitive(path) {
        return Err(UNSAFE.into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32);
    }
    let file = options.open(path).map_err(|_| FAILED)?;
    let meta = file.metadata().map_err(|_| FAILED)?;
    if !meta.is_file() || meta.len() > MAX_INPUT {
        return Err("只索引不超过 32 MB 的普通文件".into());
    }
    let extension = ext(path);
    let mut text = match extension.as_str() {
        "md" | "mdx" | "markdown" | "txt" | "csv" | "tsv" | "log" | "json" | "jsonl" | "jsonc"
        | "xml" | "sql" | "rst" | "tex" | "js" | "jsx" | "ts" | "tsx" | "css" | "html" | "vue"
        | "svelte" | "py" | "rs" | "go" | "java" | "kt" | "swift" | "cpp" | "c" | "h" | "hpp"
        | "cs" | "rb" | "sh" | "ps1" | "php" | "graphql" | "dart" | "lua" | "m" | "scala"
        | "gradle" => {
            let mut bytes = Vec::new();
            file.take(LIMIT as u64)
                .read_to_end(&mut bytes)
                .map_err(|_| FAILED)?;
            if bytes.contains(&0) {
                return Err(FAILED.into());
            }
            String::from_utf8_lossy(&bytes)
                .trim_start_matches('\u{feff}')
                .to_string()
        }
        "docx" | "pptx" | "xlsx" => office(file, &extension).map_err(|_| FAILED)?,
        #[cfg(target_os = "macos")]
        "pdf" => native_extract(file, if ocr { "pdf-ocr" } else { "pdf" })?,
        #[cfg(target_os = "macos")]
        "doc" | "rtf" => native_extract(file, &extension)?,
        #[cfg(target_os = "macos")]
        "jpg" | "jpeg" | "png" | "heic" | "heif" | "webp" | "bmp" | "tiff" | "tif" if ocr => {
            native_extract(file, "image")?
        }
        #[cfg(target_os = "windows")]
        "jpg" | "jpeg" | "png" if ocr => {
            use base64::{engine::general_purpose::STANDARD, Engine};
            let mut data = Vec::new();
            file.take(MAX_INPUT)
                .read_to_end(&mut data)
                .map_err(|_| FAILED)?;
            crate::ocr::ocr_recognize_image(STANDARD.encode(data))?
        }
        _ => return Ok(String::new()),
    };
    if private_content(&text) {
        return Err(UNSAFE.into());
    }
    text.truncate(text.floor_char_boundary(LIMIT.min(text.len())));
    Ok(text.trim().replace('\0', " "))
}

// Read text runs only; deliberately skip embedded objects, links, macros,
// formulas, styles and deleted text. No archive entry is extracted to disk.
fn office(file: File, extension: &str) -> Result<String, Box<dyn std::error::Error>> {
    use zip::{CompressionMethod, ZipArchive};
    let mut archive = ZipArchive::new(file)?;
    if archive.len() > 8192 {
        return Err(FAILED.into());
    }
    let mut parts: Vec<_> = archive
        .file_names()
        .filter(|p| {
            p.ends_with(".xml")
                && match extension {
                    "docx" => {
                        *p == "word/document.xml"
                            || p.starts_with("word/header")
                            || p.starts_with("word/footer")
                    }
                    "pptx" => {
                        p.starts_with("ppt/slides/slide")
                            || p.starts_with("ppt/notesSlides/notesSlide")
                    }
                    "xlsx" => *p == "xl/sharedStrings.xml" || p.starts_with("xl/worksheets/sheet"),
                    _ => false,
                }
        })
        .map(str::to_owned)
        .collect();
    parts.sort_by_key(|p| (p.starts_with("ppt/notes"), p.len()));
    let mut remaining = 12 * 1024 * 1024;
    let mut output = String::new();
    for name in parts.into_iter().take(256) {
        if output.len() >= LIMIT || remaining == 0 {
            break;
        }
        let entry = archive.by_name(&name)?;
        if !matches!(
            entry.compression(),
            CompressionMethod::Stored | CompressionMethod::Deflated
        ) {
            return Err(FAILED.into());
        }
        let mut bytes = Vec::new();
        entry.take(remaining + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > remaining {
            return Err(FAILED.into());
        }
        remaining -= bytes.len() as u64;
        let mut reader = Reader::from_reader(Cursor::new(bytes));
        let mut buffer = Vec::new();
        let mut in_text = false;
        let mut shared_index = false;
        while output.len() < LIMIT {
            match reader.read_event_into(&mut buffer)? {
                Event::Start(e) => match e.local_name().as_ref() {
                    b"t" => in_text = true,
                    b"c" => {
                        shared_index = e
                            .try_get_attribute("t")?
                            .is_some_and(|a| a.value.as_ref() == b"s")
                    }
                    b"v" => in_text = !shared_index,
                    _ => {}
                },
                Event::End(e) => match e.local_name().as_ref() {
                    b"t" | b"v" => in_text = false,
                    b"p" | b"row" | b"si" => output.push('\n'),
                    b"c" => output.push(' '),
                    _ => {}
                },
                Event::Text(t) if in_text => output.push_str(&t.decode()?),
                Event::CData(t) if in_text => output.push_str(&t.decode()?),
                Event::GeneralRef(r) if in_text => {
                    if let Some(c) = r.resolve_char_ref()? {
                        output.push(c)
                    } else if let Some(s) =
                        quick_xml::escape::resolve_predefined_entity(&r.decode()?)
                    {
                        output.push_str(s)
                    }
                }
                Event::DocType(_) => return Err(FAILED.into()),
                Event::Eof => break,
                _ => {}
            }
            buffer.clear();
        }
        output.push('\n');
    }
    Ok(output)
}

#[cfg(target_os = "macos")]
fn native_extract(file: File, kind: &str) -> Result<String, String> {
    use std::{
        io::Write,
        os::unix::fs::PermissionsExt,
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    // Isolate untrusted PDFKit and Vision decoders from the launcher. The
    // helper gets a read-only descriptor, not a path to reopen after validation.
    const PROGRAM: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/devlauncher_file_extract"));
    let mut helper = tempfile::NamedTempFile::new().map_err(|_| FAILED)?;
    helper.write_all(PROGRAM).map_err(|_| FAILED)?;
    helper
        .as_file()
        .set_permissions(std::fs::Permissions::from_mode(0o700))
        .map_err(|_| FAILED)?;
    let path = helper.into_temp_path();
    let mut child = Command::new(&path)
        .arg(kind)
        .stdin(file)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| FAILED)?;
    let stdout = child.stdout.take().ok_or(FAILED)?;
    let read = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take(LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let start = Instant::now();
    let outcome = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s.success(),
            Ok(None) if start.elapsed() < Duration::from_secs(18) => {
                thread::sleep(Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    let bytes = read.join().map_err(|_| FAILED)?.map_err(|_| FAILED)?;
    if !outcome || bytes.len() > LIMIT {
        return Err(FAILED.into());
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

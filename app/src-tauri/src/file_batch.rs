//! Explicit file-library actions. Inputs are resolved by the host before dispatch.
use std::{
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Write},
    path::{Component, Path, PathBuf},
};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

const MAX_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ITEMS: usize = 4096;
type ResultOf<T> = Result<T, Box<dyn std::error::Error>>;

pub fn run(action: &str, paths: &[PathBuf], argument: &str) -> Result<String, String> {
    execute(action, paths, argument)
        .map(|p| p.display().to_string())
        .map_err(|e| e.to_string())
}

fn execute(action: &str, paths: &[PathBuf], argument: &str) -> ResultOf<PathBuf> {
    let first = paths.first().ok_or("No file selected")?;
    if paths.len() > MAX_ITEMS || (paths.len() != 1 && !matches!(action, "pack" | "rename")) {
        return Err("Invalid file count".into());
    }
    let mut left = MAX_BYTES;
    let mut lengths = Vec::with_capacity(paths.len());
    for path in paths {
        let meta = fs::symlink_metadata(path)?;
        if !meta.is_file() {
            return Err("Expected regular file".into());
        }
        lengths.push(meta.len());
        left = left
            .checked_sub(meta.len())
            .ok_or("Selection exceeds 1 GiB")?;
    }
    let dir = first.parent().ok_or("Missing parent")?;
    let ext = first
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    let suffix = match action {
        "zip-list" | "zip-extract" if ext == "zip" => {
            let mut archive = ZipArchive::new(BufReader::new(File::open(first)?))?;
            if archive.len() > MAX_ITEMS {
                return Err("ZIP exceeds 4096 entries".into());
            }
            let mut remaining = MAX_BYTES;
            let mut entries = Vec::new();
            for i in 0..archive.len() {
                let entry = archive.by_index_raw(i)?;
                let name = entry.name();
                let path = Path::new(name);
                if entry.is_symlink()
                    || entry.encrypted()
                    || !matches!(
                        entry.compression(),
                        zip::CompressionMethod::Stored | zip::CompressionMethod::Deflated
                    )
                    || name.len() > 1024
                    || name.contains(['\\', ':'])
                    || name.chars().any(char::is_control)
                    || path.components().count() > 32
                    || !path.components().all(|c| matches!(c, Component::Normal(_)))
                    || path.file_name().is_none()
                {
                    return Err("Unsupported or unsafe ZIP entry".into());
                }
                remaining = remaining
                    .checked_sub(entry.size())
                    .ok_or("ZIP expands beyond 1 GiB")?;
                if action == "zip-list" {
                    writeln!(file, "{}\t{}", entry.size(), name)?;
                }
                entries.push((path.to_owned(), entry.is_dir(), entry.size()));
            }
            if action == "zip-extract" {
                let folder = tempfile::Builder::new()
                    .prefix("Extracted-")
                    .tempdir_in(dir)?;
                for (i, (path, is_dir, len)) in entries.into_iter().enumerate() {
                    let out = folder.path().join(path);
                    if is_dir {
                        fs::create_dir_all(out)?;
                        continue;
                    }
                    fs::create_dir_all(out.parent().ok_or("Invalid ZIP entry")?)?;
                    let mut output = File::create_new(out)?;
                    copy_exact(archive.by_index(i)?, &mut output, len)?;
                }
                return Ok(folder.keep());
            }
            "contents.txt"
        }
        "pack" => {
            let mut writer = ZipWriter::new(BufWriter::new(file.as_file_mut()));
            let mut names = std::collections::HashSet::new();
            for (i, path) in paths.iter().enumerate() {
                let name = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .ok_or("Invalid filename")?;
                if name.contains(['\\', ':']) || name.chars().any(char::is_control) {
                    return Err("Unsupported filename".into());
                }
                let mut unique = name.to_owned();
                while !names.insert(unique.to_lowercase()) {
                    unique = format!("{}-{unique}", i + 1);
                }
                writer.start_file(
                    unique,
                    SimpleFileOptions::default()
                        .compression_method(zip::CompressionMethod::Deflated)
                        .compression_level(Some(1)),
                )?;
                let input = File::open(path)?;
                let len = lengths[i];
                copy_exact(input, &mut writer, len)?;
            }
            writer.finish()?.flush()?;
            "bundle.zip"
        }
        "rename" => {
            let prefix = argument.trim();
            if prefix.is_empty()
                || prefix.len() > 128
                || prefix.starts_with('.')
                || prefix.contains(['/', '\\', ':'])
                || prefix.chars().any(char::is_control)
            {
                return Err("Invalid filename prefix".into());
            }
            let folder = tempfile::Builder::new()
                .prefix("Numbered-")
                .tempdir_in(dir)?;
            for (i, path) in paths.iter().enumerate() {
                let mut out = folder.path().join(format!("{prefix}-{:03}", i + 1));
                if let Some(ext) = path.extension() {
                    out.as_mut_os_string().push(".");
                    out.as_mut_os_string().push(ext);
                }
                let input = File::open(path)?;
                let len = lengths[i];
                copy_exact(input, &mut File::create_new(out)?, len)?;
            }
            return Ok(folder.keep());
        }
        "json-pretty" | "json-minify" if ext == "json" => {
            let mut data = Vec::new();
            File::open(first)?.take(4194305).read_to_end(&mut data)?;
            if data.len() > 4194304 {
                return Err("JSON exceeds 4 MiB".into());
            }
            format_json(&data, action == "json-pretty", file.as_file_mut())?;
            if action == "json-pretty" {
                "pretty.json"
            } else {
                "min.json"
            }
        }
        #[cfg(target_os = "macos")]
        "markdown-pdf" if matches!(ext.as_str(), "md" | "markdown" | "mdx") => {
            use std::process::Command;
            let input = File::open(first)?;
            if input.metadata()?.len() > 1024 * 1024 {
                return Err("Markdown exceeds 1 MiB".into());
            }
            let status = Command::new("/usr/sbin/cupsfilter")
                .args(["-i", "text/plain", "-m", "application/pdf"])
                .stdin(input)
                .stdout(file.reopen()?)
                .stderr(std::process::Stdio::null())
                .status()?;
            if !status.success() || file.as_file().metadata()?.len() == 0 {
                return Err("Unable to print Markdown source".into());
            }
            "source.pdf"
        }
        _ => return Err("Unsupported file action".into()),
    };
    let stem = first.file_stem().and_then(|s| s.to_str()).unwrap_or("File");
    for n in 1..=1000 {
        let index = if n == 1 {
            String::new()
        } else {
            format!("-{n}")
        };
        let out = dir.join(format!("{stem}{index}.{suffix}"));
        match file.persist_noclobber(&out) {
            Ok(_) => return Ok(out),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => file = e.file,
            Err(e) => return Err(e.error.into()),
        }
    }
    Err("Too many duplicate names".into())
}

fn copy_exact(input: impl Read, out: &mut impl Write, len: u64) -> ResultOf<()> {
    if len > MAX_BYTES || io::copy(&mut input.take(len + 1), out)? != len {
        return Err("File size mismatch".into());
    }
    Ok(())
}

// Rewrite whitespace only. Keep duplicate keys, long numeric identifiers and escapes intact.
fn format_json(data: &[u8], pretty: bool, out: &mut File) -> ResultOf<()> {
    std::str::from_utf8(data)?;
    serde_json::from_slice::<serde::de::IgnoredAny>(data)?;
    let mut writer = BufWriter::new(out);
    let (mut quoted, mut escaped, mut prev, mut depth) = (false, false, 0u8, 0usize);
    let mut budget = 16usize * 1024 * 1024;
    for &b in data {
        if !quoted {
            if b.is_ascii_whitespace() {
                continue;
            }
            let closing = matches!(b, b'}' | b']');
            let opening = matches!(prev, b'{' | b'[');
            if closing {
                depth -= 1
            }
            if pretty && (prev == b',' || closing != opening) {
                budget = budget
                    .checked_sub(1 + depth * 2)
                    .ok_or("Formatted JSON exceeds output limit")?;
                writer.write_all(b"\n")?;
                for _ in 0..depth {
                    writer.write_all(b"  ")?;
                }
            }
            if matches!(b, b'{' | b'[') {
                depth += 1
            }
            quoted = b == b'"';
        } else {
            if !escaped && b == b'"' {
                quoted = false
            }
            escaped = !escaped && b == b'\\';
        }
        writer.write_all(&[b])?;
        if pretty && !quoted && b == b':' {
            writer.write_all(b" ")?;
        }
        prev = b;
    }
    writer.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn zip_and_numbered_copies_preserve_originals() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a.txt");
        fs::write(&a, b"original").unwrap();
        let paths = [a.clone(), a.clone()];
        let packed = execute("pack", &paths, "").unwrap();
        let list = execute("zip-list", std::slice::from_ref(&packed), "").unwrap();
        assert_eq!(fs::read_to_string(list).unwrap().lines().count(), 2);
        let extracted = execute("zip-extract", &[packed], "").unwrap();
        assert_eq!(fs::read(extracted.join("a.txt")).unwrap(), b"original");
        assert!(execute("rename", &paths, "../x").is_err());
        let copies = execute("rename", &paths, "copy").unwrap();
        assert_eq!(
            fs::read(copies.join("copy-002.txt")).unwrap(),
            fs::read(a).unwrap()
        );
    }
    #[test]
    fn reject_zip_parent_components() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("outside.zip");
        let mut zip = ZipWriter::new(File::create(&path).unwrap());
        zip.start_file("../outside", SimpleFileOptions::default())
            .unwrap();
        zip.finish().unwrap();
        assert!(execute("zip-extract", &[path], "").is_err());
        assert!(!tmp.path().join("outside").exists());
    }
    #[test]
    fn json_retains_long_tokens_order_and_whitespace_in_strings() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("x.json");
        let data = r#"{"id":1234567890123456789012,"x":"test  , [ \"","x":[]}"#;
        fs::write(&path, data).unwrap();
        let pretty = execute("json-pretty", std::slice::from_ref(&path), "").unwrap();
        let min = execute("json-minify", &[pretty.clone()], "").unwrap();
        assert_eq!(fs::read_to_string(min).unwrap(), data);
        assert_ne!(execute("json-pretty", &[path], "").unwrap(), pretty);
    }
    #[test]
    #[cfg(target_os = "macos")]
    fn markdown_prints_to_pdf() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("test.md");
        fs::write(&path, "# Test\n\nMarkdown").unwrap();
        let pdf = execute("markdown-pdf", &[path], "").unwrap();
        assert!(fs::read(pdf).unwrap().starts_with(b"%PDF"));
    }
}

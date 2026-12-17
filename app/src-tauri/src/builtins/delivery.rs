use chrono::Local;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Cursor, Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::UNIX_EPOCH,
};
use tauri::Manager;
use tempfile::NamedTempFile;
use unicode_normalization::UnicodeNormalization;
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

const RECEIPT: &str = "交付签收清单.xlsx";
static REVISION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[\s_.（(\-]*(?:v([0-9]+)|修改稿|修订稿|草稿|初稿|定稿|终稿)[）)]?$").unwrap()
});

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn version(name: &str) -> (String, Option<u64>, bool, bool) {
    let p = Path::new(name);
    let mut stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    let mut number = None;
    let mut final_copy = false;
    let mut draft = false;
    while let Some(m) = REVISION.captures(stem) {
        let tag = m.get(0).unwrap();
        let rest = stem[..tag.start()].trim_end();
        if rest.is_empty()
            || (m.get(1).is_some()
                && tag.as_str().starts_with(['v', 'V'])
                && rest.ends_with(|c: char| c.is_ascii_alphabetic()))
        {
            break;
        }
        if let Some(n) = m.get(1) {
            number = n.as_str().parse().ok();
        } else if tag.as_str().contains("定稿") || tag.as_str().contains("终稿") {
            final_copy = true;
        } else {
            draft = true;
        }
        stem = rest;
    }
    let clean = match p.extension().and_then(|s| s.to_str()) {
        Some(ext) => format!("{stem}.{ext}"),
        None => stem.to_owned(),
    };
    (clean, number, final_copy, draft)
}

#[derive(Serialize)]
pub struct Review {
    path: String,
    name: String,
    clean: String,
    size: u64,
    stamp: String,
    suggestion: Option<String>,
    draft: bool,
}

fn stamp(metadata: &fs::Metadata) -> io::Result<String> {
    let modified = match metadata.modified()?.duration_since(UNIX_EPOCH) {
        Ok(time) => time.as_nanos() as i128,
        Err(time) => -(time.duration().as_nanos() as i128),
    };
    Ok(format!("{}:{modified}", metadata.len()))
}

fn review(paths: Vec<String>) -> io::Result<Vec<Review>> {
    let mut siblings = HashMap::<PathBuf, Vec<String>>::new();
    let mut rows = Vec::new();
    for path in paths {
        let p = Path::new(&path);
        if !p.is_absolute() {
            return Err(invalid("需要本地绝对路径"));
        }
        let meta = fs::metadata(p)?;
        if !meta.is_file() {
            return Err(invalid("请选择文件进行交付"));
        }
        let name = p
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or_else(|| invalid("文件名不可读"))?
            .to_owned();
        let (clean, number, final_copy, draft) = version(&name);
        let dir = p.parent().ok_or_else(|| invalid("文件没有所在目录"))?;
        if !siblings.contains_key(dir) {
            let mut names = Vec::new();
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                if entry.file_type()?.is_file() {
                    if let Ok(n) = entry.file_name().into_string() {
                        names.push(n);
                    }
                }
            }
            siblings.insert(dir.into(), names);
        }
        let suggestion = siblings[dir]
            .iter()
            .filter_map(|other| {
                let (base, revision, done, _) = version(other);
                let newer = revision > number && revision.is_some() && (done || !final_copy);
                if base.to_lowercase() == clean.to_lowercase() && ((done && !final_copy) || newer) {
                    Some((done, revision, other))
                } else {
                    None
                }
            })
            .max()
            .map(|(_, _, name)| name.clone());
        rows.push(Review {
            path,
            name,
            clean,
            size: meta.len(),
            stamp: stamp(&meta)?,
            suggestion,
            draft,
        });
    }
    Ok(rows)
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Item {
    path: String,
    name: String,
    stamp: String,
}
#[derive(Serialize, Deserialize)]
pub struct Record {
    package: String,
    recipient: String,
    project: String,
    date: String,
    files: Vec<Snapshot>,
}
#[derive(Serialize, Deserialize)]
pub struct Snapshot {
    path: String,
    name: String,
    sha256: String,
    size: u64,
}
#[derive(Serialize)]
pub struct Exported {
    record: Record,
    warning: Option<String>,
}

fn xml(text: &str) -> String {
    text.chars()
        .filter(|c| *c >= ' ' || matches!(c, '\t' | '\n' | '\r'))
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn receipt(record: &Record) -> io::Result<Vec<u8>> {
    let mut template = ZipArchive::new(Cursor::new(include_bytes!("canvas-templates/blank.xlsx")))?;
    let mut book = ZipWriter::new(Cursor::new(Vec::new()));
    let mut sheet = String::from(
        r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="2" width="42" customWidth="1"/><col min="3" max="5" width="22" customWidth="1"/></cols><sheetData>"#,
    );
    let mut row = 0;
    let mut append = |values: &[&str]| {
        row += 1;
        sheet.push_str(&format!("<row r=\"{row}\">"));
        for (i, value) in values.iter().enumerate() {
            let col = char::from(b'A' + i as u8);
            sheet.push_str(&format!(
                "<c r=\"{col}{row}\" t=\"inlineStr\"><is><t xml:space=\"preserve\">{}</t></is></c>",
                xml(value)
            ));
        }
        sheet.push_str("</row>");
    };
    append(&["项目编号", &record.project, "接收人", &record.recipient]);
    append(&["交付时间", &record.date]);
    append(&["交付文件名", "原文件名", "字节数", "签收人", "签收日期"]);
    for f in &record.files {
        append(&[
            &f.name,
            Path::new(&f.path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(""),
            &f.size.to_string(),
            "",
            "",
        ]);
    }
    sheet.push_str("</sheetData></worksheet>");
    for i in 0..template.len() {
        let entry = template.by_index(i)?;
        if entry.name() == "xl/worksheets/sheet1.xml" {
            book.start_file(entry.name(), SimpleFileOptions::default())?;
            book.write_all(sheet.as_bytes())?;
        } else {
            book.raw_copy_file(entry)?;
        }
    }
    Ok(book.finish()?.into_inner())
}

fn name_key(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

fn validate_name(name: &str) -> io::Result<()> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.ends_with([' ', '.'])
        || name
            .chars()
            .any(|c| c.is_control() || "/\\:*?\"<>|".contains(c))
    {
        return Err(invalid("交付文件名无效，请使用单个文件名"));
    }
    Ok(())
}

fn export(
    items: Vec<Item>,
    target: &Path,
    recipient: String,
    project: String,
    list: bool,
    history: &Path,
) -> io::Result<Exported> {
    if items.is_empty() || recipient.trim().is_empty() {
        return Err(invalid("请选择文件并填写接收人"));
    }
    if !target.is_absolute()
        || !target
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("zip"))
    {
        return Err(invalid("请选择 ZIP 输出路径"));
    }
    let mut names = HashSet::new();
    if list {
        names.insert(name_key(RECEIPT));
    }
    for item in &items {
        validate_name(&item.name)?;
        if !names.insert(name_key(&item.name)) {
            return Err(invalid("交付包内存在重名，请调整输出文件名"));
        }
    }
    fs::create_dir_all(history)?;
    let mut journal = NamedTempFile::new_in(history)?;
    let mut temp = NamedTempFile::new_in(target.parent().ok_or_else(|| invalid("缺少输出目录"))?)?;
    let mut archive = ZipWriter::new(temp.as_file_mut());
    let mut record = Record {
        package: target.to_string_lossy().into_owned(),
        recipient,
        project,
        date: Local::now().to_rfc3339(),
        files: Vec::new(),
    };
    let mut buffer = vec![0u8; 128 * 1024];
    for item in items {
        let path = Path::new(&item.path);
        if !path.is_absolute() || !fs::metadata(path)?.is_file() {
            return Err(invalid("原文件不可访问"));
        }
        let mut file = File::open(path)?;
        let meta = file.metadata()?;
        let changed = || invalid(&format!("{} 已变化，请重新核对文件", path.display()));
        if stamp(&meta)? != item.stamp {
            return Err(changed());
        }
        archive.start_file(
            &item.name,
            SimpleFileOptions::default().large_file(meta.len() >= u32::MAX as u64),
        )?;
        let mut hash = Sha256::new();
        loop {
            let count = file.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            archive.write_all(&buffer[..count])?;
            hash.update(&buffer[..count]);
        }
        if stamp(&file.metadata()?)? != item.stamp || stamp(&fs::metadata(path)?)? != item.stamp {
            return Err(changed());
        }
        record.files.push(Snapshot {
            path: item.path,
            name: item.name,
            size: meta.len(),
            sha256: format!("{:x}", hash.finalize()),
        });
    }
    if list {
        archive.start_file(RECEIPT, SimpleFileOptions::default())?;
        archive.write_all(&receipt(&record)?)?;
    }
    archive.finish()?.sync_all()?;
    serde_json::to_writer(journal.as_file_mut(), &record)?;
    journal.as_file_mut().sync_all()?;
    let journal_path = journal.path().with_extension("json");
    temp.persist_noclobber(target).map_err(|e| {
        if e.error.kind() == io::ErrorKind::AlreadyExists {
            invalid("同名交付包已存在，请另选名称")
        } else {
            e.error
        }
    })?;
    let warning = journal
        .persist_noclobber(journal_path)
        .err()
        .map(|e| format!("交付包已保存，记录保存失败：{}", e.error));
    Ok(Exported { record, warning })
}

fn history_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("canvas-deliveries"))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delivery_review(paths: Vec<String>) -> Result<Vec<Review>, String> {
    tauri::async_runtime::spawn_blocking(move || review(paths))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn delivery_export(
    app: tauri::AppHandle,
    items: Vec<Item>,
    target: String,
    recipient: String,
    project: String,
    list: bool,
) -> Result<Exported, String> {
    let dir = history_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        export(items, Path::new(&target), recipient, project, list, &dir)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn delivery_history(app: tauri::AppHandle) -> Result<Vec<Record>, String> {
    let dir = history_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> io::Result<Vec<Record>> {
        let mut records: Vec<Record> = Vec::new();
        if dir.exists() {
            for entry in fs::read_dir(dir)? {
                let p = entry?.path();
                if p.extension().is_some_and(|s| s == "json") {
                    records.push(serde_json::from_reader(File::open(p)?)?);
                }
            }
        }
        records.sort_by(|a, b| b.date.cmp(&a.date));
        Ok(records)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn items(path: &Path, name: &str) -> Vec<Item> {
        vec![Item {
            path: path.to_str().unwrap().into(),
            name: name.into(),
            stamp: stamp(&fs::metadata(path).unwrap()).unwrap(),
        }]
    }
    #[test]
    fn review_handles_numeric_revisions_without_stripping_product_ids() {
        let tmp = tempfile::tempdir().unwrap();
        for name in [
            "图纸_v2（修改稿）.pdf",
            "图纸_v10.pdf",
            "图纸_v3.pdf",
            "图纸_v12.txt",
        ] {
            fs::write(tmp.path().join(name), b"x").unwrap();
        }
        let rows = review(vec![tmp
            .path()
            .join("图纸_v2（修改稿）.pdf")
            .to_str()
            .unwrap()
            .into()])
        .unwrap();
        assert_eq!(rows[0].clean, "图纸.pdf");
        assert_eq!(rows[0].suggestion.as_deref(), Some("图纸_v10.pdf"));
        assert!(rows[0].draft);
        assert_eq!(version("dev2.txt").0, "dev2.txt");
        assert_eq!(version("合同1129.pdf").0, "合同1129.pdf");
    }

    #[test]
    fn package_history_and_receipt_match_original_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let path = root.join("图纸_v2.txt");
        fs::write(&path, b"approved bytes").unwrap();
        let target = root.join("成果.zip");
        let journal = root.join("records");
        let result = export(
            items(&path, "A-图纸.txt"),
            &target,
            "甲方".into(),
            "A".into(),
            true,
            &journal,
        )
        .unwrap();
        assert!(result.warning.is_none());
        let mut zip = ZipArchive::new(File::open(&target).unwrap()).unwrap();
        let mut data = String::new();
        zip.by_name("A-图纸.txt")
            .unwrap()
            .read_to_string(&mut data)
            .unwrap();
        assert_eq!(data, "approved bytes");
        let mut xlsx = Vec::new();
        zip.by_name(RECEIPT)
            .unwrap()
            .read_to_end(&mut xlsx)
            .unwrap();
        let mut sheet = String::new();
        ZipArchive::new(Cursor::new(xlsx))
            .unwrap()
            .by_name("xl/worksheets/sheet1.xml")
            .unwrap()
            .read_to_string(&mut sheet)
            .unwrap();
        assert!(
            sheet.contains("签收日期") && sheet.contains("A-图纸.txt") && sheet.contains("甲方")
        );
        let saved: Record = serde_json::from_reader(
            File::open(
                fs::read_dir(&journal)
                    .unwrap()
                    .next()
                    .unwrap()
                    .unwrap()
                    .path(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            saved.files[0].sha256,
            format!("{:x}", Sha256::digest(b"approved bytes"))
        );
        assert_eq!(fs::read_to_string(path).unwrap(), "approved bytes");
        assert!(export(
            items(root.join("图纸_v2.txt").as_path(), "A.txt"),
            &target,
            "甲方".into(),
            "".into(),
            false,
            &journal
        )
        .is_err());
        assert_eq!(fs::read_dir(journal).unwrap().count(), 1);
    }
    #[test]
    fn rejects_collisions_and_changed_sources_without_publishing_partial_zips() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let input = root.join("a.txt");
        fs::write(&input, "before").unwrap();
        let stale = items(&input, "报告.txt");
        fs::write(&input, "modified").unwrap();
        let mut duplicate = items(&input, "A.txt");
        duplicate.extend(items(&input, "a.TXT"));
        for batch in [
            stale,
            duplicate,
            items(&input, RECEIPT),
            items(&input, "../escaped.txt"),
        ] {
            assert!(export(
                batch,
                &root.join("out.zip"),
                "甲方".into(),
                "".into(),
                true,
                &root.join("records")
            )
            .is_err());
            assert!(!root.join("out.zip").exists());
        }
    }
}

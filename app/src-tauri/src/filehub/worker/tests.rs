use super::*;
use tempfile::TempDir;

struct Fixture {
    dir: TempDir,
    h: Hub,
    db: Connection,
    rx: mpsc::Receiver<Job>,
}
impl Fixture {
    fn new() -> Res<Self> {
        let dir = tempfile::Builder::new()
            .prefix("filehub-tests-")
            .tempdir()?;
        let (h, rx) = Hub::create(dir.path().join("index"), dir.path().join("资料库"))?;
        let db = h.connect()?;
        Ok(Self { dir, h, db, rx })
    }
    fn write(&self, name: &str, text: &str) -> Res<PathBuf> {
        let path = self.dir.path().join(name);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(&path, text)?;
        Ok(path.canonicalize()?)
    }
    fn watch(&self) -> Res<Folder> {
        let folder = self.dir.path().join("inbox");
        fs::create_dir_all(&folder)?;
        let f = Folder {
            path: store::display(&folder.canonicalize()?)?,
            source: "Codex".into(),
            project: "SL".into(),
        };
        let mut s = self.h.settings(&self.db)?;
        s.folders.push(f.clone());
        s.content = true;
        s.ai = true;
        configure(&self.h, &self.db, s)?;
        Ok(f)
    }
    fn add(&self, path: &Path, mode: &str) -> Res<store::Undo> {
        store::import(&self.db, &self.h.settings(&self.db)?, path, mode, "")
    }
}
#[test]
fn screenshot_staging_keeps_the_png_and_does_not_archive_it() -> Res<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let f = Fixture::new()?;
    let mut image = std::io::Cursor::new(Vec::new());
    image::RgbImage::new(80, 40).write_to(&mut image, image::ImageFormat::Png)?;
    let data = STANDARD.encode(image.get_ref());
    assert!(stage_screenshot(&f.h, &f.db, "bm90IHBuZw==").is_err());
    assert!(search::find(&f.db, "", false)?.is_empty());
    for _ in 0..2 {
        stage_screenshot(&f.h, &f.db, &data)?;
        assert!(matches!(f.rx.try_recv(), Ok(Job::Index)));
    }
    let staged = search::find(&f.db, "来源:截图", true)?;
    assert_eq!(staged.len(), 2);
    for file in staged {
        assert!(file.temporary && !file.archived && !file.favorite);
        let path = store::checked(&file)?;
        assert!(path.starts_with(f.h.root.join("Temporary").canonicalize()?));
        assert_eq!(fs::read(path)?, *image.get_ref());
    }
    Ok(())
}

#[test]
fn phone_screenshot_enters_tray_once_and_respects_later_edits() -> Res<()> {
    let mut f = Fixture::new()?;
    let dir = f.dir.path().canonicalize()?.join("inbox");
    f.h.inbox = Some(Arc::new(Inbox::new(dir)));
    let name = "inbox/手机截图-20261218-083000-012345abcdef.png";
    f.write(name, "image")?;
    f.write("inbox/手机截图.png", "normal upload")?;
    sync_inbox(&f.h, &f.db, true)?;
    let files = search::find(&f.db, "来源:手机上传", false)?;
    assert_eq!(files.len(), 2);
    let mut staged = files.into_iter().filter(|f| f.temporary);
    let mut file = staged.next().unwrap();
    assert!(name.ends_with(&file.name) && staged.next().is_none());
    file.temporary = false;
    store::save(&f.db, &file)?;
    f.write(name, "updated")?;
    sync_inbox(&f.h, &f.db, true)?;
    assert!(!store::get(&f.db, file.id)?.temporary);
    Ok(())
}

#[test]
fn phone_uploads_are_searchable_without_watching_downloads() -> Res<()> {
    let mut f = Fixture::new()?;
    let inbox = f.dir.path().canonicalize()?.join("inbox");
    f.h.inbox = Some(Arc::new(Inbox::new(inbox.clone())));
    assert!(!sync_inbox(&f.h, &f.db, true)?);
    assert!(!inbox.exists());
    f.write("outside.pdf", "outside")?;
    f.write("inbox/手机照片.jpg", "photo")?;
    f.write("inbox/sub/child.jpg", "child")?;
    f.write("inbox/.upload-123", "partial")?;
    f.write("inbox/secrets.json", "secret")?;
    #[cfg(unix)]
    {
        let outside = f.dir.path().join("outside.pdf");
        std::os::unix::fs::symlink(&outside, inbox.join("link.pdf"))?;
        fs::hard_link(&outside, inbox.join("linked.pdf"))?;
    }
    assert!(sync_inbox(&f.h, &f.db, true)?);
    assert!(!sync_inbox(&f.h, &f.db, false)?);
    let files = search::find(&f.db, "", false)?;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].source, "手机上传");
    assert!(!files[0].indexed);
    assert_eq!(search::find(&f.db, "手机照片", true)?.len(), 1);
    assert!(search::recent(&f.db, "")?.is_empty());
    std::thread::sleep(Duration::from_millis(20));
    f.write("inbox/新文件.pdf", "second")?;
    assert!(sync_inbox(&f.h, &f.db, false)?);
    assert_eq!(search::find(&f.db, "手机上传", true)?.len(), 2);
    assert_eq!(search::find(&f.db, "来源:手机上传 新文件", false)?.len(), 1);
    store::forget(&f.db, files[0].id, true)?;
    assert!(!sync_inbox(&f.h, &f.db, true)?);
    assert_eq!(search::find(&f.db, "", false)?.len(), 1);
    Ok(())
}

#[test]
fn archive_deduplicates_without_clobber_and_undo_checks_both_files() -> Res<()> {
    let f = Fixture::new()?;
    let path = f.write("src/需求文档.md", "第一版")?;
    let step = f.add(&path, "archive")?;
    let a = store::get(&f.db, step.id())?;
    assert!(a.archived && a.path.ends_with("需求文档.md") && a.path.contains("Archive"));
    let other = f.write("src/duplicate.md", "第一版")?;
    let same = f.add(&other, "archive")?;
    assert_eq!(same.id(), step.id());
    store::undo(&f.db, &same)?;
    let new = f.write("next/需求文档.md", "第二版")?;
    let next = f.add(&new, "archive")?;
    let b = store::get(&f.db, next.id())?;
    assert!(b.path.ends_with("需求文档 (1).md"));
    let versions = search::find(&f.db, "", false)?;
    assert_eq!(versions.len(), 2);
    assert!(!versions[0].version.is_empty() && versions[0].version == versions[1].version);
    store::undo(&f.db, &next)?;
    assert!(!Path::new(&b.path).exists() && new.exists());
    fs::write(&path, "原件更改")?;
    assert!(store::undo(&f.db, &step).is_err());
    fs::write(&path, "第一版")?;
    fs::write(&a.path, "修改副本")?;
    assert!(store::undo(&f.db, &step).is_err());
    assert_eq!(fs::read_to_string(&a.path)?, "修改副本");
    Ok(())
}

#[test]
fn scoped_search_content_ai_and_revocation() -> Res<()> {
    let f = Fixture::new()?;
    let folder = f.watch()?;
    let path = f.write(
        "inbox/报告.md",
        "请于周五之前完成。\n提交差旅发票和机票。\n财务确认金额后再付款。\n请记得开窗。",
    )?;
    f.write("inbox/node_modules/foo/index.js", "ignored")?;
    f.write("inbox/secrets.json", "ignored")?;
    f.write("inbox/.env", "ignored")?;
    f.write("inbox/notes.txt", "api-key = EXAMPLE")?;
    assert_eq!(discover(&f.h, &f.db, &folder, path.parent().unwrap())?, 0);
    let files = search::find(&f.db, "", false)?;
    assert_eq!(files.len(), 2);
    for file in &files {
        index(&f.h, &f.db, file.id)?;
    }
    for q in [
        "Codex 生成的报告",
        "SL 差旅",
        "周五之前完成",
        "project:SL #财务",
        "今天的文档",
        "发票",
        "发票和",
    ] {
        let results = search::find(&f.db, q, true)?;
        assert_eq!(results.len(), 1, "{q}");
        assert!(results[0].indexed && !results[0].summary.is_empty());
    }
    assert!(search::find(&f.db, "EXAMPLE", false)?.is_empty());
    assert!(search::find(&f.db, "报销", true)?.is_empty());
    assert!(search::find(&f.db, "发票 报销", false)?.is_empty());
    let mut settings = f.h.settings(&f.db)?;
    settings.content = false;
    configure(&f.h, &f.db, settings.clone())?;
    assert!(search::find(&f.db, "周五之前", false)?.is_empty());
    assert!(search::find(&f.db, "#财务", false)?.is_empty());
    assert!(search::find(&f.db, "", false)?
        .iter()
        .all(|f| !f.indexed && f.summary.is_empty()));
    settings.folders.clear();
    configure(&f.h, &f.db, settings)?;
    assert!(search::find(&f.db, "", false)?.is_empty());
    assert!(path.is_file());
    Ok(())
}
#[test]
fn project_paths_and_sensitive_sources_are_guarded() -> Res<()> {
    let f = Fixture::new()?;
    let path = f.write(".aws/profile.json", "test")?;
    let settings = f.h.settings(&f.db)?;
    assert!(store::import(&f.db, &settings, &path, "project", "../escape").is_err());
    let item = store::import(&f.db, &settings, &path, "project", "SL")?;
    let file = store::get(&f.db, item.id())?;
    assert!(file.sensitive && file.path.contains("Projects/SL/Code"));
    assert!(search::find(&f.db, "profile", true)?.is_empty());
    #[cfg(unix)]
    {
        let link = f.dir.path().join("link.txt");
        std::os::unix::fs::symlink(&path, &link)?;
        assert!(f.add(&link, "temporary").is_err());
        std::os::unix::fs::symlink(f.dir.path(), Path::new(&settings.root).join("Archive"))?;
        let input = f.write("report.md", "different")?;
        assert!(f.add(&input, "archive").is_err());
    }
    Ok(())
}
#[test]
fn temporary_and_favorite_preserve_sources_detect_duplicates_and_missing_files() -> Res<()> {
    let f = Fixture::new()?;
    let path = f.write("a.txt", "sample")?;
    let second = f.write("b.txt", "sample")?;
    let a = f.add(&path, "favorite")?;
    let temp = f.add(&path, "temporary")?;
    assert_eq!(a.id(), temp.id());
    assert!(store::get(&f.db, a.id())?.temporary);
    store::undo(&f.db, &temp)?;
    let old = store::get(&f.db, a.id())?;
    assert!(old.favorite && !old.temporary && !old.archived);
    let b = f.add(&second, "temporary")?;
    index(&f.h, &f.db, a.id())?;
    index(&f.h, &f.db, b.id())?;
    assert!(search::find(&f.db, "", false)?.iter().all(|f| f.duplicate));
    fs::rename(&path, path.with_extension("old"))?;
    reconcile(&f.h, &f.db, None)?;
    assert!(store::get(&f.db, a.id())?.missing);
    assert!(!search::find(&f.db, "", true)?[0].duplicate);
    store::forget(&f.db, b.id(), true)?;
    assert!(second.exists());
    Ok(())
}

#[test]
fn watcher_delivers_changes_and_refreshes_existing_text() -> Res<()> {
    let f = Fixture::new()?;
    let folder = f.watch()?;
    let _watcher = observe(&f.h, &f.h.settings(&f.db)?)?;
    let path = f.write("inbox/今天.txt", "旧版说明")?;
    let deadline = std::time::Instant::now() + Duration::from_secs(6);
    let mut delivered = false;
    while let Ok(job) =
        f.rx.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
    {
        if let Job::Changed(paths) = job {
            if paths.iter().any(|p| p == &path || path.starts_with(p)) {
                delivered = true;
                break;
            }
        }
        if std::time::Instant::now() >= deadline {
            break;
        }
    }
    assert!(delivered, "没有收到目录事件");
    discover(&f.h, &f.db, &folder, &path)?;
    let id = search::find(&f.db, "", false)?[0].id;
    index(&f.h, &f.db, id)?;
    assert_eq!(search::find(&f.db, "旧版说明", false)?.len(), 1);
    fs::write(&path, "新的项目文档")?;
    discover(&f.h, &f.db, &folder, &path)?;
    index(&f.h, &f.db, id)?;
    assert!(search::find(&f.db, "旧版说明", false)?.is_empty());
    assert_eq!(search::find(&f.db, "新的项目", false)?.len(), 1);
    store::forget(&f.db, id, true)?;
    discover(&f.h, &f.db, &folder, &path)?;
    assert!(search::find(&f.db, "", false)?.is_empty());
    Ok(())
}

#[test]
fn launcher_limits_results_and_preserves_rare_matches_across_large_catalogs() -> Res<()> {
    let f = Fixture::new()?;
    let tx = f.db.unchecked_transaction()?;
    for id in 1..=5000 {
        tx.execute(
            "INSERT INTO files(id,path,meta) VALUES(?1,?2,'{}')",
            params![id, format!("/demo/{id}")],
        )?;
        let file = File {
            id,
            name: format!("报告-{id}.pdf"),
            project: "中文项目".into(),
            created: id,
            note: if id == 5 {
                "跨端演示".into()
            } else {
                String::new()
            },
            ..File::default()
        };
        store::save(&tx, &file)?;
    }
    tx.commit()?;
    let start = std::time::Instant::now();
    let results = search::find(&f.db, "中文项目 跨端演示", true)?;
    eprintln!("5000 条目录检索 {:?}", start.elapsed());
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].id, 5);
    let newest = search::find(&f.db, "PDF", true)?;
    assert_eq!(newest.len(), 18);
    assert_eq!(newest[0].id, 5000);
    assert!(search::recent(&f.db, "")?.is_empty());
    for id in 1..=24 {
        let mut file = store::get(&f.db, id)?;
        file.used = 5000 - id;
        file.missing = id == 1;
        file.sensitive = id == 2;
        store::save(&f.db, &file)?;
    }
    let recent = search::recent(&f.db, "PDF")?;
    assert_eq!(recent.len(), 18);
    assert_eq!(recent[0].id, 3);
    assert_eq!(recent[17].id, 20);
    let mut file = store::get(&f.db, 24)?;
    file.used = now();
    store::save(&f.db, &file)?;
    assert_eq!(search::recent(&f.db, "今天")?[0].id, 24);
    assert_eq!(search::recent(&f.db, "报告-24")?[0].id, 24);
    assert_eq!(search::find(&f.db, "PDF", true)?[0].id, 5000);
    Ok(())
}

#[test]
fn archive_keeps_metadata_and_mixed_batch_reports_invalid_paths() -> Res<()> {
    let f = Fixture::new()?;
    let path = f.write("文档/交付清单.md", "清单正文")?;
    let step = f.add(&path, "temporary")?;
    store::update(
        &f.db,
        step.id(),
        serde_json::from_str(r#"{"project":"演示","tags":["交付"],"note":"第一期"}"#)?,
    )?;
    let result = import_many(
        &f.h,
        &f.db,
        vec![store::display(&path)?, "missing".into()],
        "archive",
        "",
    )?;
    assert_eq!(result.ids.len(), 1);
    assert_eq!(result.errors.len(), 1);
    let f2 = store::get(&f.db, result.ids[0])?;
    assert!(f2.archived && f2.tags == ["交付"] && f2.project == "演示" && f2.note == "第一期");
    assert!(!result.undo.is_empty());
    Ok(())
}

#[test]
fn shared_project_document_keeps_both_associations_and_undo_restores_the_first() -> Res<()> {
    let f = Fixture::new()?;
    let path = f.write("shared.md", "共享资料")?;
    let settings = f.h.settings(&f.db)?;
    let a = store::import(&f.db, &settings, &path, "project", "SL")?;
    let b = store::import(&f.db, &settings, &path, "project", "Demo")?;
    assert_eq!(a.id(), b.id());
    for name in ["SL", "Demo"] {
        assert_eq!(search::find(&f.db, &format!("项目:{name}"), true)?.len(), 1);
        assert_eq!(search::find(&f.db, name, true)?.len(), 1);
    }
    store::undo(&f.db, &b)?;
    assert_eq!(search::find(&f.db, "SL", true)?.len(), 1);
    assert!(search::find(&f.db, "Demo", true)?.is_empty());
    Ok(())
}

#[test]
fn upgrades_existing_index_without_losing_files_text_or_saved_filters() -> Res<()> {
    let f = Fixture::new()?;
    let file = f.write("计划.txt", "交付材料")?;
    let id = f.add(&file, "favorite")?.id();
    let mut settings = f.h.settings(&f.db)?;
    settings.content = true;
    settings.collections.push(Collection {
        name: "交付".into(),
        filter: r#"{"section":"favorite","query":"交付","semantic":true,"tag":"项目"}"#.into(),
    });
    configure(&f.h, &f.db, settings)?;
    index(&f.h, &f.db, id)?;
    f.db.execute_batch(
        "ALTER TABLE files ADD COLUMN vector BLOB; UPDATE files SET vector=zeroblob(256);
         ALTER TABLE files DROP COLUMN excerpt;",
    )?;
    store::init(&f.db)?;
    store::init(&f.db)?;
    assert!(!f
        .db
        .prepare("SELECT * FROM files")?
        .column_names()
        .contains(&"vector"));
    let results = search::find(&f.db, "交付材料", true)?;
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].id, id);
    assert!(results[0].favorite);
    assert!(!f
        .db
        .query_row("SELECT done FROM files WHERE id=?", [id], |r| r
            .get::<_, bool>(0))?);
    index(&f.h, &f.db, id)?;
    assert_eq!(
        preview::load(&f.h, &f.db, id, preview::Size::Detail)?.text,
        "交付材料"
    );
    assert_eq!(
        f.h.settings(&f.db)?.collections[0].filter,
        r#"{"section":"favorite","query":"交付","tag":"项目"}"#
    );
    assert_eq!(fs::read_to_string(file)?, "交付材料");
    Ok(())
}

#[test]
fn preview_only_shows_current_indexed_original_text() -> Res<()> {
    let f = Fixture::new()?;
    let source = format!("const MyID = 'ＡＢＣ';\n{}", "示例".repeat(1200));
    let path = f.write("report.ts", &source)?;
    let id = f.add(&path, "favorite")?.id();
    let detail = || preview::load(&f.h, &f.db, id, preview::Size::Detail);
    index(&f.h, &f.db, id)?;
    assert!(detail()?.text.is_empty());
    let mut settings = f.h.settings(&f.db)?;
    settings.content = true;
    configure(&f.h, &f.db, settings.clone())?;
    index(&f.h, &f.db, id)?;
    assert_eq!(
        detail()?.text,
        source.chars().take(1200).collect::<String>()
    );
    assert!(preview::load(&f.h, &f.db, id, preview::Size::Grid)?
        .text
        .is_empty());
    settings.content = false;
    configure(&f.h, &f.db, settings.clone())?;
    assert!(detail()?.text.is_empty());
    let stored: String =
        f.db.query_row("SELECT excerpt FROM files WHERE id=?", [id], |r| r.get(0))?;
    assert!(stored.is_empty());
    settings.content = true;
    configure(&f.h, &f.db, settings)?;
    index(&f.h, &f.db, id)?;
    fs::write(&path, "password = example")?;
    assert!(detail()?.text.is_empty());
    reconcile(&f.h, &f.db, None)?;
    index(&f.h, &f.db, id)?;
    assert!(store::get(&f.db, id)?.sensitive);
    assert!(detail()?.text.is_empty());
    Ok(())
}

#[test]
fn preview_bounds_images_and_hides_missing_or_sensitive_files() -> Res<()> {
    use base64::Engine;
    let f = Fixture::new()?;
    let path = f.dir.path().join("example.png");
    image::RgbImage::new(900, 600).save(&path)?;
    let id = f.add(&path.canonicalize()?, "favorite")?.id();
    let load = |size| preview::load(&f.h, &f.db, id, size);
    for (size, expected) in [
        (preview::Size::Detail, (720, 480)),
        (preview::Size::Grid, (240, 160)),
    ] {
        let p = load(size)?;
        assert!(p.text.is_empty());
        let data = p.image.strip_prefix("data:image/png;base64,").unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(data)?;
        let image = image::load_from_memory(&bytes)?;
        assert_eq!((image.width(), image.height()), expected);
    }
    let mut s = f.h.settings(&f.db)?;
    s.content = true;
    s.ocr = true;
    configure(&f.h, &f.db, s)?;
    assert!(load(preview::Size::Detail)?.image.is_empty());
    let mut file = store::get(&f.db, id)?;
    file.indexed = true;
    store::save(&f.db, &file)?;
    f.db.execute(
        "UPDATE files SET done=1,excerpt='OCR Text' WHERE id=?",
        [id],
    )?;
    assert_eq!(load(preview::Size::Detail)?.text, "OCR Text");
    file.sensitive = true;
    store::save(&f.db, &file)?;
    let p = load(preview::Size::Detail)?;
    assert!(p.image.is_empty() && p.text.is_empty());
    file.sensitive = false;
    store::save(&f.db, &file)?;
    let mut s = f.h.settings(&f.db)?;
    s.ocr = false;
    configure(&f.h, &f.db, s)?;
    let p = load(preview::Size::Detail)?;
    assert!(!p.image.is_empty() && p.text.is_empty());
    image::RgbImage::new(16385, 1).save(&path)?;
    reconcile(&f.h, &f.db, None)?;
    assert!(load(preview::Size::Detail)?.image.is_empty());
    fs::remove_file(path)?;
    let p = load(preview::Size::Detail)?;
    assert!(p.image.is_empty() && p.text.is_empty());
    Ok(())
}

#[test]
fn clipboard_archive_keeps_originals_and_reports_partial_failures() -> Res<()> {
    use crate::types::ClipboardEntry;
    let f = Fixture::new()?;
    let path = f.write("source/项目 计划.md", "一份计划")?;
    let paths = vec![
        store::display(&path)?,
        store::display(&path.with_file_name("gone.md"))?,
    ];
    let result = import_clipboard(
        &f.h,
        &f.db,
        ClipboardEntry::Files {
            id: "a".into(),
            paths,
        },
    )?;
    assert_eq!(result.ids.len(), 1);
    assert!(result.errors[0].contains("gone.md"));
    let file = store::get(&f.db, result.ids[0])?;
    assert_eq!(file.source, "剪贴板");
    assert_eq!(file.original, store::display(&path)?);
    assert_ne!(file.path, file.original);
    let same = import_clipboard(
        &f.h,
        &f.db,
        ClipboardEntry::Text {
            id: "b".into(),
            content: file.original,
        },
    )?;
    assert_eq!(result.ids, same.ids);
    assert!(import_clipboard(
        &f.h,
        &f.db,
        ClipboardEntry::Text {
            id: "bad".into(),
            content: "relative/path".into()
        }
    )
    .is_err());
    let mut undo = f.h.undos.lock().unwrap();
    for (_, steps) in undo.drain(..).rev() {
        for step in steps.iter().rev() {
            store::undo(&f.db, step)?;
        }
    }
    assert!(path.exists() && !Path::new(&file.path).exists());
    Ok(())
}

#[test]
fn clipboard_image_archives_jpeg_without_a_stale_temp_path() -> Res<()> {
    use crate::types::ClipboardEntry;
    let f = Fixture::new()?;
    let (data, width, height) =
        crate::utils::image::encode_image_jpeg(&image::RgbaImage::new(40, 40), 1920, 85)?;
    let entry = ClipboardEntry::Image {
        id: "img".into(),
        width,
        height,
        data,
    };
    let result = import_clipboard(&f.h, &f.db, entry.clone())?;
    assert_eq!(result.ids.len(), 1, "{:?}", result.errors);
    assert!(result.undo.is_empty());
    let file = store::get(&f.db, result.ids[0])?;
    assert_eq!(file.path, file.original);
    assert_eq!(file.source, "剪贴板");
    assert!(file.archived && file.name.ends_with(".jpg"));
    assert_eq!(image::image_dimensions(&file.path)?, (40, 40));
    assert_eq!(result.ids, import_clipboard(&f.h, &f.db, entry)?.ids);
    assert!(import_clipboard(
        &f.h,
        &f.db,
        ClipboardEntry::Image {
            id: "bad".into(),
            width,
            height,
            data: "invalid".into()
        }
    )
    .is_err());
    Ok(())
}

#[test]
fn island_matches_each_original_before_archiving() -> Res<()> {
    let f = Fixture::new()?;
    let paths = ["work/sub/a.txt", "work/b.txt", "work-other/c.txt"]
        .into_iter()
        .map(|name| store::display(&f.write(name, name)?))
        .collect::<Res<Vec<_>>>()?;
    let folders = [("work", "Parent"), ("work/sub", "Nested")].map(|(path, name)| Folder {
        path: f.dir.path().join(path).to_string_lossy().into_owned(),
        project: name.into(),
        ..Folder::default()
    });
    let mut roots = projects::roots(&folders);
    let result = import_many_from(
        &f.h,
        &f.db,
        paths.clone(),
        "archive",
        "",
        store::ImportSource::Manual(&roots),
    )?;
    assert!(result.errors.is_empty());
    assert_eq!(result.ids.len(), 3);
    for (id, expected) in result.ids.iter().zip(["Nested", "Parent", ""]) {
        let item = store::get(&f.db, *id)?;
        assert!(item.archived);
        assert_eq!(item.project, expected);
    }
    let manual = store::import_from(
        &f.db,
        &f.h.settings(&f.db)?,
        Path::new(&paths[0]),
        "project",
        "Chosen",
        store::ImportSource::Manual(&roots),
    )?;
    let item = store::get(&f.db, manual.id())?;
    assert_eq!(item.related_projects, ["Chosen"]);
    let names = projects::names(&f.db, &f.h.settings(&f.db)?)?;
    for name in ["Chosen", "Nested", "Parent"] {
        assert!(names.iter().any(|n| n == name));
    }
    roots.push((roots[1].0.clone(), "Ambiguous".into()));
    assert_eq!(projects::infer(Path::new(&paths[0]), &roots), None);
    Ok(())
}

#[test]
fn island_reference_records_only_metadata_and_undo_preserves_original() -> Res<()> {
    let f = Fixture::new()?;
    let path = f.write("work/notes.txt", "original")?;
    let roots = [(path.parent().unwrap().to_owned(), "Project".to_owned())];
    let result = import_many_from(
        &f.h,
        &f.db,
        vec![store::display(&path)?],
        "reference",
        "",
        store::ImportSource::Manual(&roots),
    )?;
    assert!(result.message.contains("已引用"));
    let id = result.ids[0];
    let linked = store::get(&f.db, id)?;
    assert_eq!(linked.project, "Project");
    assert!(linked.referenced && !linked.archived && !linked.temporary && !linked.favorite);
    assert_eq!(store::checked(&linked)?, path);
    let digest: String =
        f.db.query_row("SELECT hash FROM files WHERE id=?", [id], |r| r.get(0))?;
    assert!(digest.is_empty());
    assert!(matches!(f.rx.try_recv(), Ok(Job::Index)));
    let manual = store::import(&f.db, &f.h.settings(&f.db)?, &path, "reference", "Other")?;
    assert_eq!(manual.id(), id);
    assert_eq!(store::get(&f.db, id)?.related_projects, ["Other"]);
    store::undo(&f.db, &manual)?;
    let (_, steps) = f.h.undos.lock().unwrap().pop_back().unwrap();
    store::undo(&f.db, &steps[0])?;
    assert!(store::get(&f.db, id).is_err());
    assert_eq!(fs::read_to_string(&path)?, "original");
    Ok(())
}

#[cfg(target_os = "macos")]
#[test]
fn island_reference_preserves_remote_access_to_build_output() -> Res<()> {
    let f = Fixture::new()?;
    let path = f.write("work/target/release/setup.exe", "build")?;
    let step = f.add(&path, "reference")?;
    let item = store::get(&f.db, step.id())?;
    assert!(item.archived && !item.referenced);
    assert_ne!(Path::new(&item.path), path);
    assert_eq!(fs::read_to_string(&item.path)?, "build");
    assert_eq!(item.original, store::display(&path)?);
    Ok(())
}

use super::*;

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum ShelfFilter {
    All,
    Created,
    Used,
    Temporary,
    Project,
    Saved,
}

// This inexpensive drag preview does not insert a file or grant access.
// Stage and offer still validate the actual file and recipient at drop time.
fn phone_candidate(path: &Path) -> bool {
    if analysis::sensitive(path) {
        return false;
    }
    store::safe_path(path).is_ok_and(|resolved| {
        !analysis::sensitive(&resolved)
            && resolved
                .metadata()
                .is_ok_and(|meta| meta.len() <= 512 * 1024 * 1024)
    })
}

#[tauri::command(async)]
pub fn island_phone_candidate(window: WebviewWindow, path: String) -> bool {
    window.label() == "island" && phone_candidate(Path::new(&path))
}

#[tauri::command]
pub async fn island_files(
    window: WebviewWindow,
    filter: ShelfFilter,
    project: Option<String>,
) -> Result<Vec<File>, String> {
    run(&window, &["island"], move |_, db| {
        list(&db, filter, project.as_deref().unwrap_or(""))
    })
    .await
}

// Rank within the selected collection before limiting the result. The webview
// receives only display metadata; every operation resolves its ID afresh.
fn list(db: &Connection, filter: ShelfFilter, project: &str) -> Res<Vec<File>> {
    let predicate = match filter {
        ShelfFilter::All => "1",
        ShelfFilter::Created => "date(created/1000,'unixepoch','localtime') BETWEEN date('now','localtime','-6 days') AND date('now','localtime')",
        ShelfFilter::Used => "used > 0",
        ShelfFilter::Temporary => "json_extract(meta,'$.temporary')",
        ShelfFilter::Project => "json_extract(meta,'$.project') != '' OR json_array_length(meta,'$.relatedProjects') > 0",
        ShelfFilter::Saved => "json_extract(meta,'$.favorite')",
    };
    let order = match filter {
        ShelfFilter::Created => "created",
        ShelfFilter::Used => "used",
        _ => "MAX(created,used,added)",
    };
    let sql = format!(
        "SELECT meta, json_extract(meta,'$.created') AS created,
         json_extract(meta,'$.used') AS used, json_extract(meta,'$.added') AS added
         FROM files WHERE NOT json_extract(meta,'$.missing')
         AND NOT json_extract(meta,'$.sensitive') AND ({predicate})
         AND (?1='' OR json_extract(meta,'$.project')=?1
              OR EXISTS (SELECT 1 FROM json_each(meta,'$.relatedProjects') WHERE value=?1))
         ORDER BY {order} DESC, id DESC LIMIT 64"
    );
    let mut statement = db.prepare(&sql)?;
    let mut rows = statement.query([project])?;
    let mut cards = Vec::new();
    while let Some(row) = rows.next()? {
        let f: File = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
        cards.push(File {
            id: f.id,
            name: f.name,
            kind: f.kind,
            project: f.project,
            related_projects: f.related_projects,
            created: f.created,
            modified: f.modified,
            added: f.added,
            used: f.used,
            size: f.size,
            favorite: f.favorite,
            temporary: f.temporary,
            archived: f.archived,
            ..File::default()
        });
    }
    Ok(cards)
}

pub(super) fn check(f: &File) -> Res<()> {
    if f.missing || f.sensitive {
        return Err("File unavailable".into());
    }
    Ok(())
}

fn clipboard_drag_paths(paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() {
        return Err("请选择文件记录".into());
    }
    paths
        .iter()
        .map(|value| {
            let path = Path::new(value);
            let file = store::safe_path(path).map_err(|_| "文件已移动或无法访问")?;
            if analysis::sensitive(path) || analysis::sensitive(&file) {
                return Err("灵动岛不支持拖出敏感文件".into());
            }
            store::display(&file).map_err(|_| "文件路径无效".into())
        })
        .collect()
}

pub(crate) fn drag_clipboard_files(
    window: &WebviewWindow,
    paths: Vec<String>,
) -> Result<(), String> {
    drag::start(window, clipboard_drag_paths(&paths)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clipboard_drag_preserves_a_finder_selection_and_checks_every_file() -> Res<()> {
        let dir = tempfile::tempdir()?;
        let mut paths = Vec::new();
        for name in ["项目 #1.pdf", "a b.png", ".env"] {
            let path = dir.path().join(name);
            fs::write(&path, b"demo")?;
            paths.push(store::display(&path.canonicalize()?)?);
        }
        assert_eq!(clipboard_drag_paths(&paths[..2])?, paths[..2]);
        assert!(clipboard_drag_paths(&paths).is_err());
        assert!(clipboard_drag_paths(&[]).is_err());
        assert!(clipboard_drag_paths(&[store::display(dir.path())?]).is_err());
        #[cfg(unix)]
        {
            let link = dir.path().join("alias.pdf");
            std::os::unix::fs::symlink(&paths[0], &link)?;
            assert!(clipboard_drag_paths(&[store::display(&link)?]).is_err());
        }
        fs::remove_file(&paths[1])?;
        assert!(clipboard_drag_paths(&paths[..2]).is_err());
        Ok(())
    }

    #[test]
    fn phone_preview_filters_directories_sensitive_paths_and_links() -> Res<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("notes.txt");
        fs::write(&path, b"sample")?;
        assert!(phone_candidate(&path));
        assert!(!phone_candidate(dir.path()));
        let private = dir.path().join(".env");
        fs::write(&private, b"sample")?;
        assert!(!phone_candidate(&private));
        #[cfg(unix)]
        {
            let link = dir.path().join("alias.txt");
            std::os::unix::fs::symlink(&path, &link)?;
            assert!(!phone_candidate(&link));
        }
        Ok(())
    }

    #[test]
    fn shelf_filters_before_limiting_and_omits_private_metadata() -> Res<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE files(id INTEGER PRIMARY KEY,meta TEXT)")?;
        for id in 1..=70 {
            let f = File {
                id,
                path: "private".into(),
                note: "note".into(),
                sensitive: id == 69,
                missing: id == 70,
                created: if id == 68 { now() } else { id },
                used: if id == 1 { 42 } else { 0 },
                favorite: id == 2,
                temporary: id == 3,
                project: if id == 4 {
                    "Project".into()
                } else {
                    String::new()
                },
                ..File::default()
            };
            db.execute(
                "INSERT INTO files VALUES (?,?)",
                rusqlite::params![id, serde_json::to_string(&f)?],
            )?;
        }
        let cards = list(&db, ShelfFilter::All, "")?;
        assert_eq!(cards.len(), 64);
        assert!(cards
            .iter()
            .all(|f| f.id < 69 && f.path.is_empty() && f.note.is_empty()));
        for (filter, id) in [
            (ShelfFilter::Created, 68),
            (ShelfFilter::Used, 1),
            (ShelfFilter::Saved, 2),
            (ShelfFilter::Temporary, 3),
            (ShelfFilter::Project, 4),
        ] {
            let rows = list(&db, filter, "")?;
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, id);
        }
        db.execute(
            "UPDATE files SET meta=json_set(meta,'$.project','Recent') WHERE id>4",
            [],
        )?;
        db.execute(r#"UPDATE files SET meta=json_set(meta,'$.relatedProjects',json('["Other"]')) WHERE id=4"#, [])?;
        for name in ["Project", "Other"] {
            let rows = list(&db, ShelfFilter::Project, name)?;
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, 4);
        }
        Ok(())
    }
}

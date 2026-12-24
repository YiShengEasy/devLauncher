use super::*;

// Include file-library labels even when they have no workbench entry.
pub(super) fn names(db: &Connection, settings: &Settings) -> Res<Vec<String>> {
    let mut names: Vec<_> = settings.folders.iter().map(|f| f.project.clone()).collect();
    let mut stmt = db.prepare(
        "WITH visible AS (SELECT meta FROM files WHERE NOT json_extract(meta,'$.sensitive'))
         SELECT json_extract(meta,'$.project') AS name FROM visible
         UNION SELECT value FROM visible, json_each(meta,'$.relatedProjects')
         ORDER BY name",
    )?;
    for row in stmt.query_map([], |row| row.get::<_, Option<String>>(0))? {
        if let Some(name) = row? {
            names.push(name);
        }
    }
    Ok(names)
}

pub(super) fn roots(folders: &[Folder]) -> Vec<(PathBuf, String)> {
    folders
        .iter()
        .filter_map(|folder| {
            let path = Path::new(&folder.path);
            let name = folder.project.trim();
            if name.is_empty() || !path.is_absolute() {
                return None;
            }
            let root = path.canonicalize().ok()?;
            root.parent()?;
            Some((root, name.to_owned()))
        })
        .collect()
}

pub(super) fn infer<'a>(input: &Path, roots: &'a [(PathBuf, String)]) -> Option<&'a str> {
    let mut best = None;
    let mut depth = 0;
    for (root, name) in roots {
        if !input.starts_with(root) {
            continue;
        }
        let n = root.components().count();
        if n > depth {
            depth = n;
            best = Some(name.as_str());
        } else if n == depth && best != Some(name.as_str()) {
            best = None;
        }
    }
    best
}

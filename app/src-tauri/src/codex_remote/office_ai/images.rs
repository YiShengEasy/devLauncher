use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::{collections::VecDeque, sync::LazyLock};

pub(super) struct Reference {
    token: String,
    id: String,
    cursor: Option<String>,
    item: String,
    path: PathBuf,
}
pub(super) type Images = HashMap<String, VecDeque<Reference>>;
fn absent() -> (u16, String) {
    error(404, "图片不存在或不可访问")
}

fn safe_path(home: &Path, row: &Value, source: &str) -> Option<PathBuf> {
    let path = source.strip_prefix("file://").unwrap_or(source);
    let path = tauri::Url::parse(&format!(
        "http://localhost/?p={}",
        path.replace('+', "%2B")
            .replace('&', "%26")
            .replace('#', "%23")
    ))
    .ok()?
    .query_pairs()
    .next()?
    .1
    .into_owned();
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    #[cfg(windows)]
    let path = if path.as_bytes().get(2) == Some(&b':') && path.starts_with('/') {
        &path[1..]
    } else {
        path.as_str()
    };
    if path.starts_with("//")
        || (cfg!(unix) && path.contains([':', '\\']))
        || (cfg!(windows)
            && path.contains(':')
            && !(path.as_bytes().get(1) == Some(&b':')
                && Path::new(&path).is_absolute()
                && !path[2..].contains(':')))
        || path.contains(char::is_control)
        || path.split('/').any(|x| x == "..")
    {
        return None;
    }
    let cwd = Path::new(s(&row["cwd"]));
    if !cwd.is_absolute() {
        return None;
    }
    let normalize = |p: &Path| {
        if p.starts_with("/tmp") || p.starts_with("/var") {
            Path::new("/private").join(p.strip_prefix("/").unwrap())
        } else {
            p.to_path_buf()
        }
    };
    let target = normalize(&cwd.join(path));
    if !matches!(
        target.extension()?.to_str()?.to_ascii_lowercase().as_str(),
        "png" | "jpeg" | "jpg" | "gif" | "webp"
    ) {
        return None;
    }
    let mut roots = vec![
        cwd.to_owned(),
        PathBuf::from(s(&row["projectCwd"])),
        env::temp_dir(),
        PathBuf::from("/tmp"),
    ];
    for dir in ["generated_images", "visualizations"] {
        let root = home.join(dir);
        if target
            .strip_prefix(&root)
            .is_ok_and(|r| r.iter().any(|part| part == s(&row["id"])))
        {
            roots.push(root);
        }
    }
    roots
        .iter()
        .map(|p| normalize(p))
        .any(|root| {
            root.is_absolute()
                && root.parent().is_some()
                && root != user_home()
                && target.strip_prefix(root).is_ok_and(|r| {
                    r.iter().all(|part| {
                        !part.to_string_lossy().starts_with('.') || part == ".playwright-mcp"
                    })
                })
        })
        .then_some(target)
}
static LINKS: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"(?i)!?\[([^\]\n]{0,250})\]\(\s*<?([^<>\[\]\n]{1,2048}?\.(?:png|jpe?g|webp|gif))>?(?:\s*"[^"]*")?\s*\)|`([^`]{1,2048})`|^\s*(/[^<>]{1,2048}?)\s*$"#).unwrap()
});
fn candidates(home: &Path, row: &Value, item: &Value) -> Vec<(PathBuf, String)> {
    let mut out = vec![];
    if item["kind"] != "assistant" {
        return out;
    }
    let mut fenced = false;
    for line in s(&item["text"]).lines() {
        if line.trim_start().starts_with("```") || line.trim_start().starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        for cap in LINKS.captures_iter(line) {
            let Some(src) = cap.get(2).or_else(|| cap.get(3)).or_else(|| cap.get(4)) else {
                continue;
            };
            if let Some(path) = safe_path(home, row, src.as_str().trim()) {
                if out.iter().any(|(p, _)| p == &path) {
                    continue;
                }
                let label = cap
                    .get(1)
                    .map(|m| m.as_str())
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| path.file_name().and_then(|n| n.to_str()).unwrap_or("图片"))
                    .chars()
                    .take(120)
                    .collect();
                out.push((path, label));
                if out.len() == 10 {
                    return out;
                }
            }
        }
    }
    out
}
impl OfficeAi {
    pub(super) fn attach(&self, d: &Value, page: &mut Value, cursor: Option<&str>) {
        let Ok(mut images) = self.images.lock() else {
            return;
        };
        let index = images.entry(s(&d["id"]).into()).or_default();
        let row = page["thread"].clone();
        let id = s(&row["id"]);
        for item in page["items"].as_array_mut().into_iter().flatten() {
            let mut refs = vec![];
            for (path, alt) in candidates(&self.home, &row, item) {
                let prior = index
                    .iter()
                    .position(|r| r.id == id && r.item == s(&item["id"]) && r.path == path)
                    .and_then(|i| index.remove(i));
                let token = prior
                    .map(|r| r.token)
                    .unwrap_or_else(|| URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>()));
                refs.push(json!({"ref":token,"alt":alt}));
                index.push_back(Reference {
                    token,
                    id: id.to_string(),
                    cursor: cursor.map(str::to_string),
                    item: s(&item["id"]).to_string(),
                    path,
                });
                if index.len() > 1024 {
                    index.pop_front();
                }
            }
            if !refs.is_empty() {
                item["images"] = Value::Array(refs);
            }
        }
    }
    pub(in crate::codex_remote) fn image(
        &self,
        d: &Value,
        reference: &str,
    ) -> Api<(String, Vec<u8>)> {
        if !full(d) {
            return Err(denied());
        }
        let (id, cursor, item, path) = {
            let cache = self.images.lock().map_err(|_| absent())?;
            let r = cache
                .get(s(&d["id"]))
                .and_then(|refs| refs.iter().find(|r| r.token == reference))
                .ok_or_else(absent)?;
            (
                r.id.clone(),
                r.cursor.clone(),
                r.item.clone(),
                r.path.clone(),
            )
        };
        let page =
            self.inner
                .lock()
                .map_err(|_| absent())?
                .history(self, d, &id, cursor.as_deref())?;
        let current = arr(&page["items"])
            .iter()
            .find(|v| v["id"] == item)
            .ok_or_else(absent)?;
        if !candidates(&self.home, &page["thread"], current)
            .iter()
            .any(|(p, _)| p == &path)
        {
            return Err(absent());
        }
        #[cfg(windows)]
        let file = super::super::windows_files::open_image(&path).ok_or_else(absent)?;
        #[cfg(unix)]
        let file = {
            let canonical = || path.canonicalize().is_ok_and(|v| v == path);
            if !canonical() {
                return Err(absent());
            }
            let file = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&path)
                .map_err(|_| absent())?;
            let m = file.metadata().map_err(|_| absent())?;
            let current = path.metadata().map_err(|_| absent())?;
            if !m.is_file()
                || m.nlink() != 1
                || m.size() > 12 << 20
                || m.uid() != unsafe { libc::geteuid() }
                || m.dev() != current.dev()
                || m.ino() != current.ino()
                || !canonical()
            {
                return Err(absent());
            }
            file
        };
        let mut data = vec![];
        file.take((12 << 20) + 1)
            .read_to_end(&mut data)
            .map_err(|_| absent())?;
        if data.len() > 12 << 20 {
            return Err(absent());
        }
        let mime = if data.starts_with(b"\x89PNG\r\n\x1a\n") {
            "image/png"
        } else if data.starts_with(b"\xff\xd8\xff") {
            "image/jpeg"
        } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
            "image/gif"
        } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
            "image/webp"
        } else {
            return Err(absent());
        };
        Ok((mime.into(), data))
    }
}

//! Mobile file protocol over the same local access checks used by LAN sharing.
//! The office device lock serializes each chunk with permission changes.
#[cfg(target_os = "macos")]
use super::native::files::{self, Access, Offer};
use super::office_store::{uuid, valid_grant};
#[cfg(windows)]
use super::windows_files::{self as files, Access};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::Instant,
};

#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
const CHUNK: usize = 512 * 1024;
const DENIED: &str = "此设备没有文件访问权限，请在目标电脑授权";
const EXPIRED: &str = "传输已过期或文件已改变，请刷新后重试";
const INDEX: &str = "暂时无法读取文件库，请在目标电脑检查文件库";
const STORAGE: &str = "无法写入专用收件夹，请检查目标电脑的目录权限和磁盘空间";
const FILTER: &str = "无效的文件筛选条件";
type Api<T> = Result<T, (u16, String)>;

struct Upload {
    device: String,
    version: Value,
    name: String,
    destination: String,
    temporary: bool,
    size: u64,
    offset: u64,
    directory: (u64, u64),
    updated: Instant,
    data: File,
}

#[derive(Default)]
pub(crate) struct OfficeFiles {
    #[cfg(target_os = "macos")]
    drops: HashMap<String, Offer>,
    uploads: HashMap<String, Upload>,
    #[cfg(test)]
    home: Option<PathBuf>,
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn eligible(device: &Value) -> bool {
    device["id"].is_string()
        && (device["desktopOnly"] != true
            || device["groupFiles"] == true && device["groupBinding"].is_string())
        && device["guest"] != true
        && device["revoked"] != true
        && device["projects"].as_array().is_some_and(Vec::is_empty)
}

fn offset(query: &Value) -> Api<u64> {
    match query.get("offset") {
        None => Ok(0),
        Some(v) => v
            .as_u64()
            .or_else(|| text(v).parse().ok())
            .ok_or((400, FILTER.into())),
    }
}

fn response(body: Value) -> (String, Vec<u8>) {
    (
        "application/json; charset=utf-8".into(),
        body.to_string().into_bytes(),
    )
}

impl OfficeFiles {
    fn home(&self) -> Result<PathBuf, String> {
        #[cfg(test)]
        if let Some(home) = &self.home {
            return Ok(home.clone());
        }
        std::env::home_dir().ok_or_else(|| STORAGE.into())
    }

    pub(crate) fn grant(&self, device: &Value, options: &Value) -> Result<Value, String> {
        if !eligible(device) || !valid_grant(device, options) {
            return Err("文件访问范围无效，请检查设备权限和目录".into());
        }
        let mut folders = Vec::new();
        for folder in options["folders"].as_array().unwrap() {
            let path = Path::new(text(folder));
            if !files::info(path).is_some_and(|m| m.is_dir()) {
                return Err("请选择当前用户拥有的真实目录，不能包含符号链接".into());
            }
            if !folders.contains(&path) {
                folders.push(path);
            }
        }
        if folders.is_empty() && options["library"] != true && options["upload"] != true {
            return Ok(Value::Null);
        }
        let grant = json!({"library":options["library"], "folders":folders,
            "upload":options["upload"], "version":uuid()});
        if grant["upload"] == true {
            Access::new(&grant, self.home()?)?.prepare_inbox()?;
        }
        Ok(grant)
    }

    pub(crate) fn summary(&self, device: &Value) -> Value {
        let grant = &device["files"];
        if !eligible(device) || !valid_grant(device, grant) {
            return Value::Null;
        }
        json!({"version":grant["version"],"upload":grant["upload"],"library":grant["library"],
            "folders":grant["upload"]==true || grant["folders"].as_array().is_some_and(|a|!a.is_empty())})
    }

    pub(crate) fn revoke(&mut self, id: &str) {
        self.uploads.retain(|_, job| job.device != id);
        #[cfg(target_os = "macos")]
        self.drops.remove(id);
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn control(&mut self, device: &Value, cmd: &Value) -> Result<(), String> {
        let id = text(&device["id"]);
        if !eligible(device) || cmd["id"] != id {
            return Err("设备不可用".into());
        }
        match text(&cmd["action"]) {
            "cancelDrop" => self
                .drops
                .get_mut(id)
                .ok_or("投递已失效")?
                .finish(text(&cmd["reference"]), false),
            "dropFile" => {
                self.drops
                    .insert(id.into(), files::offer_in(cmd, self.home()?)?);
                Ok(())
            }
            _ => Err("无效的投递操作".into()),
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn delivery(&self, id: &str) -> Value {
        self.drops
            .get(id)
            .map(Offer::summary)
            .unwrap_or(Value::Null)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn drop_item(&self, id: &str) -> Value {
        let Some(offer) = self.drops.get(id).filter(|o| o.live()) else {
            return Value::Null;
        };
        let name = text(&offer.item["name"]);
        json!({"ref":offer.item["id"],"name":name,"kind":category(Path::new(name)),
            "size":offer.item["size"],"modified":offer.modified,"receipt":true})
    }

    #[cfg(windows)]
    pub(crate) fn drop_item(&self, _: &str) -> Value {
        Value::Null
    }

    pub(crate) fn api(
        &mut self,
        device: &Value,
        method: &str,
        path: &str,
        query: &Value,
        body: &Value,
    ) -> Api<(String, Vec<u8>)> {
        if !eligible(device) {
            return Err((403, DENIED.into()));
        }
        let id = text(&device["id"]);
        #[cfg(target_os = "macos")]
        if (method, path) == ("POST", "/api/drop/received") {
            self.drops
                .get_mut(id)
                .ok_or((409, "投递已失效".into()))?
                .finish(text(&body["ref"]), true)
                .map_err(|e| (409, e))?;
            return Ok(response(json!({"ok":true})));
        }
        let reference = text(&query["ref"]);
        #[cfg(target_os = "macos")]
        if (method, path) == ("GET", "/api/file") {
            if let Some(offer) = self.drops.get_mut(id).filter(|o| o.matches(reference)) {
                let (file, _) = offer.receive(reference).map_err(|e| (404, e))?;
                let start = offset(query)?;
                let data = read_chunk(file, start)?;
                if offer.summary()["sent"] == start {
                    offer
                        .progress(reference, start + data.len() as u64)
                        .map_err(|e| (409, e))?;
                }
                return Ok(("application/octet-stream".into(), data));
            }
        }
        let mut grant = device["files"].clone();
        if !valid_grant(device, &grant) || !grant["version"].is_string() {
            return Err((403, DENIED.into()));
        }
        grant["device"] = json!(id);
        grant["readOnly"] = device["readOnly"].clone();
        let access =
            Access::new(&grant, self.home().map_err(|e| (500, e))?).map_err(|e| (403, e))?;
        match (method, path) {
            ("GET", "/api/files") => Ok(response(list(&access, &grant, query)?)),
            ("GET", "/api/file") => {
                let (file, _) = access.download(reference).map_err(|e| (404, e))?;
                Ok((
                    "application/octet-stream".into(),
                    read_chunk(file, offset(query)?)?,
                ))
            }
            ("POST", "/api/upload") if grant["upload"] == true && device["readOnly"] == false => {
                Ok(response(self.upload(&access, &grant, body)?))
            }
            ("POST", "/api/upload") => Err((403, "未授权上传".into())),
            _ => Err((404, "未找到".into())),
        }
    }

    fn upload(&mut self, access: &Access<'_>, grant: &Value, body: &Value) -> Api<Value> {
        let device = text(&grant["device"]);
        self.uploads
            .retain(|_, job| job.updated.elapsed().as_secs() < 120);
        let temporary = body["temporary"] == true;
        if temporary && grant["library"] != true {
            return Err((403, DENIED.into()));
        }
        let name = text(&body["name"]);
        let token = if let Some(v) = body.get("token") {
            let token = text(v);
            let job = self.uploads.get(token).ok_or((409, EXPIRED.into()))?;
            if job.device != device || job.version != grant["version"] {
                return Err((409, EXPIRED.into()));
            }
            if body["cancel"] == true {
                self.uploads.remove(token);
                return Ok(json!({"cancelled":true}));
            }
            if job.name != name
                || job.size != body["size"]
                || job.offset != body["offset"]
                || job.temporary != temporary
            {
                return Err((409, EXPIRED.into()));
            }
            token.to_owned()
        } else {
            if body["offset"] != 0
                || name.is_empty()
                || name.trim() != name
                || name.len() > 240
                || name.contains(['/', ':'])
                || files::sensitive(name)
                || (!temporary && name.starts_with("手机截图-"))
            {
                return Err((400, "文件名无效或属于敏感文件".into()));
            }
            if self.uploads.len() >= 12
                || self
                    .uploads
                    .values()
                    .filter(|job| job.device == device)
                    .count()
                    >= 2
            {
                return Err((429, "文件传输中，请稍后再试".into()));
            }
            uuid()
        };
        let size = body["size"]
            .as_u64()
            .filter(|n| *n <= 256 * 1024 * 1024)
            .ok_or((413, "单个文件最多上传 256 MB".into()))?;
        let start = body["offset"].as_u64().ok_or((400, FILTER.into()))?;
        let encoded = body["data"]
            .as_str()
            .filter(|s| s.len() <= CHUNK.div_ceil(3) * 4)
            .ok_or((413, "文件分段过大".into()))?;
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|_| (400, "文件分段无效".into()))?;
        if bytes.len() != (size - start).min(CHUNK as u64) as usize {
            return Err((400, "文件分段无效".into()));
        }
        #[cfg(unix)]
        let m = access
            .prepare_inbox()
            .map_err(|e| (409, e))?
            .metadata()
            .map_err(|_| (409, STORAGE.into()))?;
        #[cfg(unix)]
        let directory = (m.dev(), m.ino());
        #[cfg(windows)]
        let directory = access.prepare_inbox().map_err(|e| (409, e))?;
        let mut job = if let Some(job) = self.uploads.remove(&token) {
            if job.directory != directory {
                return Err((409, EXPIRED.into()));
            }
            job
        } else {
            let destination = if temporary {
                let ext = Path::new(name)
                    .extension()
                    .and_then(|v| v.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if size == 0
                    || !matches!(
                        ext.as_str(),
                        "png" | "jpg" | "jpeg" | "webp" | "heic" | "heif"
                    )
                {
                    return Err((400, "请选择 PNG、JPEG、WebP 或 HEIC 图片".into()));
                }
                format!(
                    "手机截图-{}-{}.{}",
                    chrono::Local::now().format("%Y%m%d-%H%M%S"),
                    &token[24..],
                    ext
                )
            } else {
                name.to_owned()
            };
            if fs::symlink_metadata(access.inbox.join(&destination)).is_ok() {
                return Err((409, "收件夹已有同名文件，请重命名后上传".into()));
            }
            Upload {
                device: device.into(),
                version: grant["version"].clone(),
                name: name.into(),
                destination,
                temporary,
                size,
                offset: 0,
                directory,
                updated: Instant::now(),
                data: tempfile::tempfile().map_err(|_| (500, STORAGE.into()))?,
            }
        };
        job.data
            .write_all(&bytes)
            .map_err(|_| (500, STORAGE.into()))?;
        job.offset += bytes.len() as u64;
        if job.offset < size {
            job.updated = Instant::now();
            let reply = json!({"token":token,"done":false,"offset":job.offset});
            self.uploads.insert(token, job);
            return Ok(reply);
        }
        job.data.rewind().map_err(|_| (500, STORAGE.into()))?;
        access
            .receive_named(
                &job.destination,
                &mut job.data,
                size,
                || {
                    #[cfg(unix)]
                    let current = files::info(&access.inbox).map(|m| (m.dev(), m.ino()));
                    #[cfg(windows)]
                    let current = access.prepare_inbox().ok();
                    if current != Some(directory) {
                        return Err(EXPIRED.into());
                    }
                    Ok(())
                },
                temporary,
            )
            .map_err(|e| (409, e))?;
        Ok(json!({"name":job.destination,"done":true,"offset":size}))
    }
}

fn read_chunk(mut file: File, offset: u64) -> Api<Vec<u8>> {
    let changed = |_| (409, EXPIRED.to_owned());
    let before = file.metadata().map_err(changed)?;
    #[cfg(unix)]
    let single = before.nlink() == 1;
    #[cfg(windows)]
    let single = files::single(&file);
    if offset % CHUNK as u64 != 0 || (offset > 0 && offset >= before.len()) || !single {
        return Err((409, EXPIRED.into()));
    }
    let mut bytes = vec![0; (before.len() - offset).min(CHUNK as u64) as usize];
    file.seek(SeekFrom::Start(offset)).map_err(changed)?;
    file.read_exact(&mut bytes).map_err(changed)?;
    let after = file.metadata().map_err(changed)?;
    #[cfg(windows)]
    if before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
        || !files::single(&file)
    {
        return Err((409, EXPIRED.into()));
    }
    #[cfg(unix)]
    if before.len() != after.len()
        || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec()
        || after.nlink() != 1
    {
        return Err((409, EXPIRED.into()));
    }
    Ok(bytes)
}

fn modified(m: &fs::Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64)
}
const KINDS: &[(&str, &str)] = &[
    ("文档", "pdf txt doc docx ppt pptx md rtf pages odt"),
    ("表格", "xls xlsx csv numbers tsv ods"),
    ("图片", "png jpg jpeg webp heic heif avif tif gif bmp svg"),
    ("视频", "mp4 mov mkv avi webm m4v"),
    ("音频", "mp3 wav aac flac m4a"),
    ("压缩包", "zip tar gz rar 7z dmg apk pkg jar"),
    (
        "代码",
        "rs py c js jsx ts tsx java json sql xml html css sh go swift",
    ),
    ("其他", ""),
];

fn category(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    KINDS
        .iter()
        .find(|(_, k)| k.split_whitespace().any(|s| s == ext))
        .map_or("其他", |(kind, _)| *kind)
}

fn label(v: &Value) -> String {
    let s = text(v);
    if s.contains(['/', '\\']) || s.chars().any(|c| c < ' ') {
        return String::new();
    }
    s.trim().chars().take(120).collect()
}

fn list(access: &Access<'_>, grant: &Value, query: &Value) -> Api<Value> {
    let view = query["view"].as_str().unwrap_or("recent");
    let folder = text(&query["folder"]);
    let kind = text(&query["kind"]);
    let q = files::fold(text(&query["query"]));
    let offset = offset(query)?;
    if !matches!(
        view,
        "recent" | "favorite" | "archive" | "temporary" | "folders"
    ) || (!folder.is_empty() && view != "folders")
        || q.encode_utf16().count() > 256
        || (!kind.is_empty() && !KINDS.iter().any(|(name, _)| *name == kind))
    {
        return Err((400, FILTER.into()));
    }
    if view != "folders" && grant["library"] != true {
        return Err((403, "未授权文件库".into()));
    }
    let db = access.index().map_err(|e| (503, e))?;
    let mut items = Vec::new();
    let mut cursor = 0;
    let mut next = None;
    let mut add = |path: PathBuf, dir: bool, indexed: Option<i64>, meta: &Value| -> Api<bool> {
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            return Ok(false);
        };
        if !access.allowed(&path) {
            return Ok(false);
        }
        let category = if dir { "文件夹" } else { category(&path) };
        if !kind.is_empty() && category != kind {
            return Ok(false);
        }
        let project = label(&meta["project"]);
        if !q.is_empty() {
            let mut terms = format!("{name} {category} {project}");
            for p in meta["relatedProjects"].as_array().into_iter().flatten() {
                terms.push(' ');
                terms.push_str(&label(p));
            }
            let terms = files::fold(&terms);
            if !q.split_whitespace().all(|term| terms.contains(term)) {
                return Ok(false);
            }
        }
        let Some(m) = files::info(&path).filter(|m| m.is_dir() == dir) else {
            return Ok(false);
        };
        let index = if dir {
            None
        } else {
            let Some(id) = files::lookup(db.as_ref(), &path).map_err(|e| (503, e))? else {
                return Ok(false);
            };
            if indexed.is_some() && indexed != id {
                return Ok(false);
            }
            id
        };
        if cursor < offset {
            cursor += 1;
            return Ok(false);
        }
        if items.len() >= 60 {
            next = Some(cursor);
            return Ok(true);
        }
        let reference = access.reference(path.clone(), index, &m);
        if reference.is_empty() {
            return Ok(false);
        }
        let mut item = json!({"ref":reference,"name":name,"kind":category,
            "modified":modified(&m),"size":if dir {0}else{m.len()}});
        if dir {
            item["folder"] = json!(true);
        }
        if !project.is_empty() {
            item["project"] = json!(project);
        }
        if path.parent() == Some(access.inbox.as_path()) {
            item["inbox"] = json!(true);
        }
        items.push(item);
        cursor += 1;
        Ok(false)
    };
    if !folder.is_empty() {
        let root = access.folder(folder).map_err(|e| (404, e))?;
        let mut children = fs::read_dir(&root)
            .map_err(|_| (404, EXPIRED.into()))?
            .flatten()
            .filter_map(|entry| {
                let t = entry.file_type().ok()?;
                (t.is_file() || t.is_dir()).then(|| (!t.is_dir(), entry.path()))
            })
            .collect::<Vec<_>>();
        children.sort_unstable();
        for (file, path) in children {
            if add(path, !file, None, &Value::Null)? {
                break;
            }
        }
        access.folder(folder).map_err(|e| (404, e))?;
    } else {
        let upload = grant["upload"] == true;
        if view == "folders" {
            let mut roots = grant["folders"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| PathBuf::from(text(s)))
                .collect::<Vec<_>>();
            if upload && !roots.contains(&access.inbox) {
                roots.push(access.inbox.clone());
            }
            for root in roots {
                add(root, true, None, &Value::Null)?;
            }
        }
        // Pending uploads are visible before the desktop index catches up.
        // Never reintroduce a hidden or ignored FileHub row through this merge.
        let mut pending = Vec::new();
        if upload
            && (matches!(view, "recent" | "temporary")
                || (view == "folders" && (!q.trim().is_empty() || !kind.is_empty())))
            && files::info(&access.inbox).is_some_and(|m| m.is_dir())
        {
            let ignored = if let Some(db) = db.as_ref().filter(|_| view == "temporary") {
                db.table_exists(None, "ignored")
                    .map_err(|_| (503, INDEX.into()))?
            } else {
                false
            };
            for entry in fs::read_dir(&access.inbox).into_iter().flatten().flatten() {
                let path = entry.path();
                let Some(m) = files::info(&path).filter(|m| m.is_file()) else {
                    continue;
                };
                if view == "temporary" && !staged(&entry.file_name().to_string_lossy()) {
                    continue;
                }
                if view != "folders"
                    && files::lookup(db.as_ref(), &path).map_err(|e| (503, e))? != Some(None)
                {
                    continue;
                }
                if ignored
                    && db
                        .as_ref()
                        .unwrap()
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM ignored WHERE path=?1)",
                            [path.to_string_lossy().as_ref()],
                            |r| r.get::<_, bool>(0),
                        )
                        .map_err(|_| (503, INDEX.into()))?
                {
                    continue;
                }
                pending.push((std::cmp::Reverse(modified(&m)), path));
            }
            pending.sort_unstable();
        }
        let mut pending = pending.into_iter().peekable();
        let mut full = false;
        if let Some(db) = db.as_ref().filter(|_| view != "folders") {
            let mut stmt=db.prepare("SELECT id,path,meta,max(coalesce(json_extract(meta,'$.used'),0),
                coalesce(json_extract(meta,'$.modified'),0),coalesce(json_extract(meta,'$.added'),0)) AS stamp
                FROM files WHERE json_valid(meta) AND (?1='recent'
                OR (?1='archive' AND (json_extract(meta,'$.archived')=1 OR json_type(meta,'$.referenced')='true'))
                OR (?1='favorite' AND json_extract(meta,'$.favorite')=1)
                OR (?1='temporary' AND json_extract(meta,'$.temporary')=1))
                ORDER BY stamp DESC,id DESC").map_err(|_|(503,INDEX.into()))?;
            let rows = stmt
                .query_map([view], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, f64>(3).unwrap_or_default() as i64,
                    ))
                })
                .map_err(|_| (503, INDEX.into()))?;
            'rows: for row in rows {
                let (id, path, raw, time) = row.map_err(|_| (503, INDEX.into()))?;
                while pending.peek().is_some_and(|(t, _)| t.0 >= time) {
                    if add(pending.next().unwrap().1, false, None, &Value::Null)? {
                        full = true;
                        break 'rows;
                    }
                }
                let Ok(meta) = serde_json::from_str(&raw) else {
                    continue;
                };
                if add(path.into(), false, Some(id), &meta)? {
                    full = true;
                    break;
                }
            }
        }
        if !full {
            for (_, path) in pending {
                if add(path, false, None, &Value::Null)? {
                    break;
                }
            }
        }
    }
    let mut page = json!({"items":items});
    if let Some(n) = next {
        page["next"] = json!(n);
    }
    Ok(page)
}

fn staged(name: &str) -> bool {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"^手机截图-[0-9]{8}-[0-9]{6}-[a-f0-9]{12}\.(?:png|jpe?g|webp|heic|heif)$",
        )
        .unwrap()
    });
    RE.is_match(name)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn setup() -> (tempfile::TempDir, OfficeFiles, Value) {
        let temp = tempfile::Builder::new()
            .prefix("officefiles")
            .tempdir_in("/private/tmp")
            .unwrap();
        let home = temp.path().to_owned();
        fs::create_dir(home.join("Downloads")).unwrap();
        let files = OfficeFiles {
            home: Some(home),
            ..Default::default()
        };
        let mut device = json!({"id":uuid(),"projects":[],"readOnly":false});
        device["files"] = files
            .grant(&device, &json!({"library":true,"upload":true,"folders":[]}))
            .unwrap();
        (temp, files, device)
    }

    fn request(files: &mut OfficeFiles, d: &Value, path: &str, options: Value) -> Value {
        let method = if matches!(path, "/api/file" | "/api/files") {
            "GET"
        } else {
            "POST"
        };
        let (_, bytes) = files.api(d, method, path, &options, &options).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn mobile_chunks_cannot_cross_permissions() {
        let (temp, mut files, mut device) = setup();
        let input = vec![42; CHUNK];
        let start =
            json!({"name":"sample.txt","offset":0,"data":STANDARD.encode(&input),"size":CHUNK+1});
        let pending = request(&mut files, &device, "/api/upload", start.clone());
        let mut tail = json!({"name":"sample.txt","offset":CHUNK,"token":pending["token"],"size":CHUNK+1,"data":"AQ=="});
        let mut other = device.clone();
        other["id"] = json!(uuid());
        assert!(files
            .api(&other, "POST", "/api/upload", &Value::Null, &tail)
            .is_err());
        files.revoke(text(&device["id"]));
        assert!(files
            .api(&device, "POST", "/api/upload", &Value::Null, &tail)
            .is_err());
        tail["token"] = request(&mut files, &device, "/api/upload", start.clone())["token"].clone();
        assert_eq!(
            request(&mut files, &device, "/api/upload", tail)["done"],
            true
        );
        assert!(files
            .api(&device, "POST", "/api/upload", &Value::Null, &start)
            .is_err());
        let page = request(
            &mut files,
            &device,
            "/api/files",
            json!({"view":"recent","kind":"文档"}),
        );
        assert!(!page.to_string().contains(temp.path().to_str().unwrap()));
        assert_eq!(page["items"][0]["name"], "sample.txt");
        let query = json!({"ref":page["items"][0]["ref"],"offset":CHUNK.to_string()});
        let read = |files: &mut OfficeFiles, d: &Value| {
            files.api(d, "GET", "/api/file", &query, &Value::Null)
        };
        assert_eq!(read(&mut files, &device).unwrap().1, vec![1]);
        assert!(read(&mut files, &other).is_err());
        device["files"]["version"] = json!(uuid());
        assert!(read(&mut files, &device).is_err());
        let staged = request(
            &mut files,
            &device,
            "/api/upload",
            json!({"temporary":true,"size":1,"data":"AQ==","name":"image.PNG","offset":0}),
        );
        assert!(super::staged(text(&staged["name"])));
        let page = request(
            &mut files,
            &device,
            "/api/files",
            json!({"view":"temporary"}),
        );
        assert_eq!(page["items"][0]["name"], staged["name"]);
    }

    #[test]
    fn index_filters_and_drop_receipt() {
        let (temp, mut files, mut device) = setup();
        let db_dir = temp
            .path()
            .join("Library/Application Support/com.yisheng.app/filehub");
        fs::create_dir_all(&db_dir).unwrap();
        let db = Connection::open(db_dir.join("index.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE files(id INTEGER PRIMARY KEY,path TEXT,meta TEXT)")
            .unwrap();
        let path = temp.path().join("report.pdf");
        fs::write(&path, vec![1; CHUNK + 1]).unwrap();
        let meta = json!({"path":path,"id":1,"sensitive":false,"project":"专项","favorite":true,"referenced":true});
        db.execute(
            "INSERT INTO files VALUES(1,?1,?2)",
            [path.to_str().unwrap(), &meta.to_string()],
        )
        .unwrap();
        for view in ["archive", "favorite"] {
            let page = request(
                &mut files,
                &device,
                "/api/files",
                json!({"view":view,"query":"专项"}),
            );
            assert_eq!(page["items"][0]["project"], "专项");
        }
        device.as_object_mut().unwrap().remove("files");
        let id = text(&device["id"]);
        files
            .control(
                &device,
                &json!({"id":id,"action":"dropFile","path":path,"fileId":1}),
            )
            .unwrap();
        let item = files.drop_item(id);
        // Each paired web client has its own pending offer, even if the Mac
        // sends the same indexed document to both browsers.
        let mut other = device.clone();
        other["id"] = json!(uuid());
        let other_id = text(&other["id"]);
        assert!(files.drop_item(other_id).is_null());
        files
            .control(
                &other,
                &json!({"id":other_id,"action":"dropFile","path":path,"fileId":1}),
            )
            .unwrap();
        let other_item = files.drop_item(other_id);
        assert_ne!(other_item["ref"], item["ref"]);
        assert!(files
            .api(&other, "GET", "/api/file", &item, &Value::Null)
            .is_err());
        for start in [CHUNK, 0, CHUNK] {
            let query = json!({"ref":item["ref"],"offset":start});
            files
                .api(&device, "GET", "/api/file", &query, &Value::Null)
                .unwrap();
            if files.delivery(id)["sent"] != CHUNK + 1 {
                assert!(files
                    .api(&device, "POST", "/api/drop/received", &Value::Null, &item)
                    .is_err());
            }
        }
        assert!(files
            .api(&other, "POST", "/api/drop/received", &Value::Null, &item)
            .is_err());
        request(&mut files, &device, "/api/drop/received", item);
        assert_eq!(files.delivery(id)["status"], "received");
        assert!(files.drop_item(id).is_null());
        assert_eq!(files.drop_item(other_id), other_item);
    }
}

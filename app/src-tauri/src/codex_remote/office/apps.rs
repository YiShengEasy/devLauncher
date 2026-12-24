//! One catalog per authenticated Mac desktop transport. The transport enables
//! this handler only after the local desktop host has announced a Mac session.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use unicode_normalization::UnicodeNormalization;

#[derive(Default)]
pub(super) struct Apps {
    entries: HashMap<String, Bundle>,
    cached: Option<(Instant, Value)>,
    last_open: Option<Instant>,
}

struct Bundle {
    path: PathBuf,
    identity: (u64, u64),
}

fn inspect(path: &Path) -> Option<(u64, u64)> {
    if !path.extension()?.eq_ignore_ascii_case("app")
        || fs::canonicalize(path).ok()?.as_os_str() != path.as_os_str()
    {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    let info = path.join("Contents/Info.plist");
    if !meta.is_dir()
        || fs::canonicalize(&info).ok()?.as_os_str() != info.as_os_str()
        || !fs::symlink_metadata(info).ok()?.is_file()
    {
        return None;
    }
    Some((meta.dev(), meta.ino()))
}

fn installed() -> impl Iterator<Item = PathBuf> {
    // Safari is an alias on some versions. Only include this known system
    // bundle, never resolve aliases found inside application directories.
    let system = [
        PathBuf::from("/System/Library/CoreServices/Finder.app"),
        PathBuf::from("/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app"),
    ];
    let mut roots = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::home_dir() {
        roots.push(home.join("Applications"));
    }
    roots.extend([
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
        PathBuf::from("/Applications/Utilities"),
    ]);
    system.into_iter().chain(roots.into_iter().flat_map(|root| {
        fs::read_dir(root)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                if !entry.file_type().ok()?.is_dir() || entry.file_name().to_str()?.starts_with('.')
                {
                    return None;
                }
                Some(entry.path())
            })
    }))
}

fn catalog(paths: impl Iterator<Item = PathBuf>) -> (HashMap<String, Bundle>, Value) {
    let mut entries = HashMap::new();
    let mut items = Vec::new();
    let mut more = false;
    let mut bytes = 0;
    for path in paths {
        let Some(identity) = inspect(&path) else {
            continue;
        };
        let Some(raw) = path.to_str() else { continue };
        let Some(stem) = path.file_stem().and_then(|v| v.to_str()) else {
            continue;
        };
        let name = stem.nfc().collect::<String>();
        if name.trim().is_empty()
            || name.chars().any(|c| {
                c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            })
        {
            continue;
        }
        // Keep the exact path-based ID used by existing phone favorites.
        let id = URL_SAFE_NO_PAD.encode(Sha256::digest(raw.as_bytes()))[..22].to_owned();
        if entries.contains_key(&id) {
            continue;
        }
        let item = json!({"id":id,"name":name});
        bytes += item.to_string().len() + 1;
        if items.len() >= 128 || bytes > 15500 {
            more = true;
            break;
        }
        entries.insert(id, Bundle { path, identity });
        items.push(item);
    }
    (
        entries,
        json!({"type":"apps","ok":true,"items":items,"more":more}),
    )
}

impl Apps {
    pub(super) async fn handle(&mut self, msg: Value) -> Option<Value> {
        match msg["type"].as_str()? {
            "apps" => {
                if let Some((since, cache)) = &self.cached {
                    if since.elapsed() < Duration::from_secs(10) {
                        return Some(cache.clone());
                    }
                }
                let Ok((entries, reply)) =
                    tokio::task::spawn_blocking(|| catalog(installed())).await
                else {
                    return Some(json!({"type":"apps","ok":false,"reason":"unavailable"}));
                };
                self.entries = entries;
                self.cached = Some((Instant::now(), reply.clone()));
                Some(reply)
            }
            "openApp" => {
                let id = msg["id"]
                    .as_str()
                    .filter(|s| {
                        s.len() == 22
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    })
                    .unwrap_or_default();
                let failure = |reason: &str| {
                    Some(json!({"type":"openApp","id":id,"ok":false,"reason":reason}))
                };
                let Some(bundle) = self
                    .entries
                    .get(id)
                    .filter(|_| msg.as_object().is_some_and(|o| o.len() == 2))
                else {
                    return failure("invalid");
                };
                if self
                    .last_open
                    .is_some_and(|at| at.elapsed() < Duration::from_millis(500))
                {
                    return failure("busy");
                }
                if inspect(&bundle.path) != Some(bundle.identity) {
                    self.entries.remove(id);
                    self.cached = None;
                    return failure("unavailable");
                }
                self.last_open = Some(Instant::now());
                let status = tokio::time::timeout(
                    Duration::from_secs(5),
                    tokio::process::Command::new("/usr/bin/open")
                        .arg("-a")
                        .arg(&bundle.path)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .kill_on_drop(true)
                        .status(),
                )
                .await;
                match status {
                    Ok(Ok(s)) if s.success() => Some(json!({"type":"openApp","id":id,"ok":true})),
                    _ => failure("unavailable"),
                }
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_listed_and_unchanged_bundles_can_launch() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let app = root.join("模拟示例.app");
        fs::create_dir_all(app.join("Contents")).unwrap();
        fs::write(app.join("Contents/Info.plist"), "fixture").unwrap();
        let alias = root.join("alias.app");
        std::os::unix::fs::symlink(&app, &alias).unwrap();
        let (entries, reply) = catalog([app.clone(), alias, app.clone()].into_iter());
        assert_eq!(entries.len(), 1);
        assert_eq!(reply["items"][0]["name"], "模拟示例");
        assert!(!reply.to_string().contains(root.to_str().unwrap()));
        let id = &reply["items"][0]["id"];
        let mut apps = Apps {
            entries,
            ..Default::default()
        };
        let extra = json!({"type":"openApp","id":id,"args":[]});
        assert_eq!(apps.handle(extra).await.unwrap()["reason"], "invalid");
        fs::rename(&app, root.join("old.app")).unwrap();
        fs::create_dir_all(app.join("Contents")).unwrap();
        fs::write(app.join("Contents/Info.plist"), "fixture").unwrap();
        let open = json!({"type":"openApp","id":id});
        assert_eq!(
            apps.handle(open.clone()).await.unwrap()["reason"],
            "unavailable"
        );
        assert_eq!(apps.handle(open).await.unwrap()["reason"], "invalid");
    }
}

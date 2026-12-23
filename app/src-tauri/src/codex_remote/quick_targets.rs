// Only the Mac settings window may pin addresses. Nothing supplied by the
// directory is ever passed to the system browser as a URL.
use super::*;
use std::collections::BTreeMap;
use tauri_plugin_opener::OpenerExt;

#[derive(Serialize, Deserialize, Default)]
struct Book {
    owner: String,
    entries: BTreeMap<String, String>,
}

fn marker(owner: &str, id: &str, url: &str) -> String {
    use std::hash::{BuildHasher, RandomState};
    static HASHER: std::sync::OnceLock<RandomState> = std::sync::OnceLock::new();
    HASHER
        .get_or_init(RandomState::new)
        .hash_one((owner, id, url))
        .to_string()
}

fn address(input: &str, current: &str) -> Result<String, String> {
    let url = super::super::origin(input)?;
    if input.trim_end_matches('/') != url || url == current || input.len() > 300 {
        return Err("请填写另一台电脑的 HTTPS 根地址".into());
    }
    Ok(url)
}

pub(super) fn apply(
    app: &AppHandle,
    status: &Value,
    action: Action,
    id: Option<&str>,
    target: Option<&str>,
    mut result: Value,
) -> Result<Value, String> {
    let group = &status["state"]["connect"];
    let required = matches!(
        action,
        Action::SetTarget | Action::Targets | Action::OpenTarget
    );
    if group["online"] != true || group["enabled"] != true || group["pending"] == true {
        return if required {
            Err(RESELECT.into())
        } else {
            Ok(result)
        };
    }
    let owner = group["id"].as_str().ok_or(RESELECT)?;
    let current = status["state"]["url"].as_str().ok_or(RESELECT)?;
    let file = path(app)?.with_file_name(if cfg!(debug_assertions) {
        "connect-targets-dev.json"
    } else {
        "connect-targets.json"
    });
    let mut book: Book = fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if book.owner != owner {
        book = Book {
            owner: owner.into(),
            ..Default::default()
        }
    }
    let members: Vec<_> = group["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["id"].is_string() && d["id"] != owner)
        .collect();
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let eligible = |d: &&Value| {
        d["pending"] == false
            && d["localId"].is_null()
            && d["expiresAt"].as_u64().is_some_and(|ms| ms > now)
    };
    book.entries.retain(|key, url| {
        members
            .iter()
            .any(|d| eligible(d) && d["id"] == key.as_str())
            && address(url, current).is_ok()
    });
    if action == Action::SetTarget {
        let key = id.ok_or(RESELECT)?;
        if !members.iter().any(|d| eligible(d) && d["id"] == key) {
            return Err(RESELECT.into());
        }
        let url = target.ok_or(RESELECT)?;
        if url.is_empty() {
            book.entries.remove(key);
        } else {
            book.entries.insert(key.into(), address(url, current)?);
        }
        crate::config::atomic_write(
            &file,
            &serde_json::to_vec(&book).map_err(|e| e.to_string())?,
        )?;
        notify(app);
    }
    if matches!(action, Action::SetTarget | Action::Targets) {
        return Ok(json!(book.entries));
    }
    for (index, d) in members.iter().enumerate() {
        let key = d["id"].as_str().ok_or(RESELECT)?;
        if d["online"] != true {
            continue;
        }
        if let Some(url) = book.entries.get(key) {
            let tag = marker(owner, key, url);
            if action == Action::OpenTarget && id == Some(tag.as_str()) {
                app.opener()
                    .open_url(url.as_str(), None::<&str>)
                    .map_err(|e| e.to_string())?;
                return Ok(Value::Null);
            }
            if let Some(row) = result["group"]["members"].get_mut(index) {
                row["openMarker"] = json!(tag);
            }
        }
    }
    if action == Action::OpenTarget {
        return Err(RESELECT.into());
    }
    Ok(result)
}

#[test]
fn targets_are_exact_origins() {
    let here = "https://local.example";
    assert!(address("https://other.example/", here).is_ok());
    for input in [
        here,
        "http://other.example",
        "https://other.example/#pair=abc",
        "https://user@other.example",
        "https://other.example/path",
        "https://other.example/?code=x",
    ] {
        assert!(address(input, here).is_err())
    }
    assert_ne!(marker("a", "one", here), marker("a", "two", here));
}

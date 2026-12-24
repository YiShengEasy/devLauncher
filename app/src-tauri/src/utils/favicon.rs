use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use dom_query::Document;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    net::{IpAddr, ToSocketAddrs},
    path::PathBuf,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tauri::{Manager, Url};

const MAX_ICON: usize = 512 * 1024;
const MAX_HEAD: usize = 128 * 1024;
static CACHE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Deserialize)]
pub struct FaviconRequest {
    pub origin: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct CachedFavicon {
    data_url: String,
}

fn cache_path(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("favicons.json")
}

fn normalize_origin(origin: &str) -> Option<String> {
    let url = Url::parse(origin.trim()).ok()?;
    let local = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

fn load_cache(app: &tauri::AppHandle) -> HashMap<String, CachedFavicon> {
    let Ok(content) = fs::read_to_string(cache_path(app)) else {
        return HashMap::new();
    };
    serde_json::from_str(&content).unwrap_or_default()
}

fn save_cache(
    app: &tauri::AppHandle,
    cache: &HashMap<String, CachedFavicon>,
) -> Result<(), String> {
    let path = cache_path(app);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_vec(cache).map_err(|e| e.to_string())?;
    fs::write(path, content).map_err(|e| e.to_string())
}

// Some sites serve their login page with status 200 even for /favicon.ico.
fn icon_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.is_empty() || bytes.len() > MAX_ICON {
        return None;
    }
    if let Ok(format) = image::guess_format(bytes) {
        return match format {
            image::ImageFormat::Png
            | image::ImageFormat::Jpeg
            | image::ImageFormat::WebP
            | image::ImageFormat::Gif
            | image::ImageFormat::Ico => Some(format.to_mime_type()),
            _ => None,
        };
    }
    let mut reader = quick_xml::Reader::from_reader(bytes);
    loop {
        match reader.read_event().ok()? {
            quick_xml::events::Event::Start(tag) | quick_xml::events::Event::Empty(tag) => {
                return (tag.local_name().as_ref() == b"svg").then_some("image/svg+xml")
            }
            quick_xml::events::Event::Eof => return None,
            _ => {}
        }
    }
}

fn valid_cached_icon(cached: &CachedFavicon) -> bool {
    let Some((_, data)) = cached.data_url.split_once(";base64,") else {
        return false;
    };
    data.len() <= MAX_ICON.div_ceil(3) * 4
        && BASE64
            .decode(data)
            .is_ok_and(|bytes| icon_mime(&bytes).is_some())
}

// Only the supplied origin may refer to a local service. Links and redirects to
// other hosts must resolve to public HTTPS endpoints, including on the final hop.
fn public_address(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => {
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_multicast()
                && v.octets()[0] != 0
                && v.octets()[0] < 240
                && !(v.octets()[0] == 100 && (64..128).contains(&v.octets()[1]))
        }
        IpAddr::V6(v) => v.segments()[0] & 0xe000 == 0x2000,
    }
}

static SITE: LazyLock<ureq::Agent> =
    LazyLock::new(|| ureq::AgentBuilder::new().redirects(0).build());
static CDN: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::AgentBuilder::new()
        .redirects(0)
        .resolver(|host: &str| {
            Ok(host
                .to_socket_addrs()?
                .filter(|a| public_address(a.ip()))
                .collect())
        })
        .build()
});

fn request(origin: &Url, mut url: Url, deadline: Instant, limit: usize) -> Option<(Url, Vec<u8>)> {
    for _ in 0..3 {
        if !url.username().is_empty() || url.password().is_some() {
            return None;
        }
        let agent = if url.origin() == origin.origin() {
            &*SITE
        } else if url.scheme() == "https" && url.port().is_none() {
            &*CDN
        } else {
            return None;
        };
        let remaining = deadline.checked_duration_since(Instant::now())?;
        let response = agent
            .get(url.as_str())
            .timeout(remaining.min(Duration::from_secs(3)))
            .call()
            .ok()?;
        if (300..400).contains(&response.status()) {
            url = url.join(response.header("Location")?).ok()?;
            continue;
        }
        let mut bytes = Vec::new();
        response
            .into_reader()
            .take(limit as u64)
            .read_to_end(&mut bytes)
            .ok()?;
        return Some((url, bytes));
    }
    None
}

fn declared_icons(page: &Url, head: &[u8]) -> Vec<Url> {
    let document = Document::from(String::from_utf8_lossy(head).as_ref());
    let base = document
        .select("base[href]")
        .attr("href")
        .and_then(|href| page.join(&href).ok());
    let mut icons = Vec::new();
    for link in document.select("link[rel][href]").iter() {
        let rel = link.attr_or("rel", "").to_ascii_lowercase();
        let touch = rel == "apple-touch-icon" || rel == "apple-touch-icon-precomposed";
        if !touch && !rel.split_ascii_whitespace().any(|word| word == "icon") {
            continue;
        }
        let href = link.attr_or("href", "");
        if href.is_empty() {
            continue;
        }
        let Ok(icon) = base.as_ref().unwrap_or(page).join(&href) else {
            continue;
        };
        if !matches!(icon.scheme(), "https" | "http") {
            continue;
        }
        let sizes = link.attr_or("sizes", "");
        let large = sizes.split_ascii_whitespace().any(|s| {
            s == "any"
                || s.split_once('x')
                    .is_some_and(|(w, _)| w.parse::<usize>().is_ok_and(|w| w >= 32))
        });
        let priority = if large || icon.path().ends_with(".svg") {
            0
        } else if touch {
            1
        } else {
            2
        };
        icons.push((priority, icon));
    }
    icons.sort_by_key(|(priority, _)| *priority);
    icons.into_iter().map(|(_, url)| url).collect()
}

fn fetch_favicon(origin: &str) -> Option<String> {
    let site = Url::parse(origin).ok()?;
    let deadline = Instant::now() + Duration::from_secs(6);
    discover_icon(&site, |url, limit| request(&site, url, deadline, limit))
}

fn discover_icon(
    site: &Url,
    fetch: impl Fn(Url, usize) -> Option<(Url, Vec<u8>)>,
) -> Option<String> {
    let read_icon = |url| {
        let (_, bytes) = fetch(url, MAX_ICON + 1)?;
        let mime = icon_mime(&bytes)?;
        Some(format!("data:{mime};base64,{}", BASE64.encode(bytes)))
    };
    let default = site.join("/favicon.ico").ok()?;
    if let Some(icon) = read_icon(default.clone()) {
        return Some(icon);
    }
    let (page, head) = fetch(site.clone(), MAX_HEAD)?;
    let mut tried = HashSet::from([default]);
    declared_icons(&page, &head)
        .into_iter()
        .filter(|url| tried.insert(url.clone()))
        .take(3)
        .find_map(read_icon)
}

pub(crate) fn cached_favicons(
    app: &tauri::AppHandle,
    requests: Vec<FaviconRequest>,
) -> HashMap<String, String> {
    let _lock = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let cache = load_cache(app);
    requests
        .into_iter()
        .filter_map(|request| {
            let origin = normalize_origin(&request.origin)?;
            let cached = cache.get(&origin).filter(|item| valid_cached_icon(item))?;
            Some((origin, cached.data_url.clone()))
        })
        .collect()
}

fn fetch_missing_favicons(
    app: &tauri::AppHandle,
    requests: Vec<FaviconRequest>,
) -> HashMap<String, String> {
    let origins: HashSet<_> = requests
        .iter()
        .filter_map(|r| normalize_origin(&r.origin))
        .collect();
    let mut result = cached_favicons(app, requests);
    let missing: Vec<_> = origins
        .into_iter()
        .filter(|o| !result.contains_key(o))
        .collect();
    if missing.is_empty() {
        return result;
    }
    // Bound parallel work and keep the file lock out of network I/O.
    let downloaded = std::thread::scope(|scope| {
        let mut workers = Vec::new();
        for chunk in missing.chunks(missing.len().div_ceil(3)) {
            workers.push(scope.spawn(move || {
                chunk
                    .iter()
                    .filter_map(|origin| fetch_favicon(origin).map(|icon| (origin.clone(), icon)))
                    .collect::<Vec<_>>()
            }));
        }
        workers
            .into_iter()
            .flat_map(|worker| worker.join().unwrap_or_default())
            .collect::<Vec<_>>()
    });
    if !downloaded.is_empty() {
        {
            let _lock = CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let mut cache = load_cache(app);
            cache.retain(|_, entry| valid_cached_icon(entry));
            for (origin, data_url) in downloaded {
                cache.insert(
                    origin.clone(),
                    CachedFavicon {
                        data_url: data_url.clone(),
                    },
                );
                result.insert(origin, data_url);
            }
            let _ = save_cache(app, &cache);
        }
        #[cfg(target_os = "macos")]
        crate::widget_sync::refresh_widget_icons(app);
    }
    result
}

#[tauri::command]
pub async fn get_cached_favicons(
    app: tauri::AppHandle,
    requests: Vec<FaviconRequest>,
) -> Result<HashMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(move || cached_favicons(&app, requests))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn refresh_favicons(
    app: tauri::AppHandle,
    requests: Vec<FaviconRequest>,
) -> Result<HashMap<String, String>, String> {
    // Another window may already be populating the same cache. Recheck it after waiting.
    static REFRESH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _refresh = REFRESH.lock().await;
    tauri::async_runtime::spawn_blocking(move || fetch_missing_favicons(&app, requests))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_favicons(
    app: tauri::AppHandle,
    requests: Vec<FaviconRequest>,
) -> Result<HashMap<String, String>, String> {
    refresh_favicons(app, requests).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_linked_icon_when_default_path_returns_html() {
        let origin = Url::parse("https://example.org").unwrap();
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"/>"#;
        let found = discover_icon(&origin, |url, _| {
            let bytes = match url.path() {
                "/favicon.ico" => b"<html><body>Sign in</body></html>".to_vec(),
                "/" => br#"<base href="/static/"><link rel="stylesheet" href="bad">
                    <link href="mini.png" sizes="16x16" rel="icon">
                    <link href='brand.svg' REL='Shortcut ICON'>"#
                    .to_vec(),
                "/static/brand.svg" => svg.to_vec(),
                other => panic!("unexpected request {other}"),
            };
            Some((url, bytes))
        });
        assert_eq!(
            found.unwrap(),
            format!("data:image/svg+xml;base64,{}", BASE64.encode(svg))
        );
    }

    #[test]
    fn apple_icons_resolve_relative_to_the_final_page() {
        let page = Url::parse("https://example.org/app/index.html").unwrap();
        let urls = declared_icons(
            &page,
            br#"<link rel="apple-touch-icon" href="logo.png?v=1&amp;d=2">
            <link rel="icon" href="file:///tmp/logo.png">"#,
        );
        assert_eq!(
            urls,
            [Url::parse("https://example.org/app/logo.png?v=1&d=2").unwrap()]
        );
    }

    #[test]
    fn filters_old_html_cache_and_restricts_redirects() {
        assert!(!valid_cached_icon(&CachedFavicon {
            data_url: format!("data:image/x-icon;base64,{}", BASE64.encode("<html/>")),
        }));
        assert!(icon_mime(&vec![0; MAX_ICON + 1]).is_none());
        assert_eq!(
            normalize_origin("https://example.org/account?private=1").as_deref(),
            Some("https://example.org")
        );
        assert!(normalize_origin("http://localhost.example.org").is_none());
        for ip in [
            "127.0.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
        ] {
            assert!(!public_address(ip.parse().unwrap()));
        }
    }
}

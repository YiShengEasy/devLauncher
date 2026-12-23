use crate::plugin_manifest::{validate_manifest, PluginManifest};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use zip::ZipArchive;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPlugin {
    pub id: String,
    pub version: String,
    pub enabled: bool,
    pub source: String,
    pub installed_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_path: Option<String>,
    pub manifest: PluginManifest,
}

#[derive(Clone, Debug, Deserialize, Serialize, Default)]
struct InstalledPluginsFile {
    plugins: Vec<InstalledPlugin>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplacePluginEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    pub kind: String,
    pub description: Option<String>,
    pub download_url: String,
    pub sha256: String,
    pub icon: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceWorkflowTemplatePackage {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    #[serde(default)]
    pub templates: Vec<serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct MarketplaceIndex {
    pub version: u32,
    pub plugins: Vec<MarketplacePluginEntry>,
    #[serde(default, rename = "workflowTemplatePackages")]
    pub workflow_template_packages: Vec<MarketplaceWorkflowTemplatePackage>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginEntryContent {
    pub html: String,
    pub base_url: String,
}

fn plugins_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("plugins"))
}

fn installed_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(plugins_root(app)?.join("installed.json"))
}

fn read_installed_file(app: &tauri::AppHandle) -> Result<InstalledPluginsFile, String> {
    let path = installed_path(app)?;
    if !path.exists() {
        return Ok(InstalledPluginsFile::default());
    }

    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&content).map_err(|e| e.to_string())
}

fn write_installed_file(app: &tauri::AppHandle, file: &InstalledPluginsFile) -> Result<(), String> {
    let path = installed_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let content = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    fs::write(path, content).map_err(|e| e.to_string())
}

fn safe_join(base: &Path, relative: &str) -> Result<PathBuf, String> {
    let path = Path::new(relative);
    if path.is_absolute() {
        return Err("plugin path must be relative".to_string());
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("plugin path cannot contain parent traversal".to_string());
    }
    Ok(base.join(path))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn url_component(value: &str) -> String {
    value
        .bytes()
        .flat_map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-' | b'_' => {
                vec![byte as char]
            }
            _ => format!("%{byte:02X}").chars().collect(),
        })
        .collect()
}

fn is_remote_icon(value: &str) -> bool {
    value.starts_with("https://") || value.starts_with("http://")
}

fn extract_plugin_zip(
    app: &tauri::AppHandle,
    bytes: &[u8],
    source: &str,
) -> Result<InstalledPlugin, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let mut manifest_content = String::new();
    archive
        .by_name("plugin.json")
        .map_err(|_| "plugin.json is required".to_string())?
        .read_to_string(&mut manifest_content)
        .map_err(|e| e.to_string())?;

    let manifest: PluginManifest =
        serde_json::from_str(&manifest_content).map_err(|e| e.to_string())?;
    validate_manifest(&manifest)?;

    let plugin_dir = plugins_root(app)?
        .join(&manifest.id)
        .join(&manifest.version);
    if plugin_dir.exists() {
        fs::remove_dir_all(&plugin_dir).map_err(|e| e.to_string())?;
    }
    fs::create_dir_all(&plugin_dir).map_err(|e| e.to_string())?;

    for index in 0..archive.len() {
        let mut file = archive.by_index(index).map_err(|e| e.to_string())?;
        if file.is_dir() {
            continue;
        }

        let out_path = safe_join(&plugin_dir, file.name())?;
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out_file = fs::File::create(out_path).map_err(|e| e.to_string())?;
        std::io::copy(&mut file, &mut out_file).map_err(|e| e.to_string())?;
    }

    let entry_path = safe_join(&plugin_dir, &manifest.entry)?;
    if !entry_path.exists() {
        return Err("plugin entry file does not exist".to_string());
    }

    let mut plugin = InstalledPlugin {
        id: manifest.id.clone(),
        version: manifest.version.clone(),
        enabled: true,
        source: source.to_string(),
        installed_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64,
        icon_path: None,
        manifest,
    };
    plugin.icon_path = plugin_icon_path(app, &plugin)?;
    Ok(plugin)
}

fn upsert_installed(
    app: &tauri::AppHandle,
    plugin: InstalledPlugin,
) -> Result<InstalledPlugin, String> {
    let mut file = read_installed_file(app)?;
    file.plugins.retain(|item| item.id != plugin.id);
    file.plugins.push(plugin.clone());
    write_installed_file(app, &file)?;
    Ok(plugin)
}

fn plugin_icon_path(
    app: &tauri::AppHandle,
    plugin: &InstalledPlugin,
) -> Result<Option<String>, String> {
    if let Some(icon) = plugin.manifest.icon.as_deref() {
        let plugin_dir = plugins_root(app)?.join(&plugin.id).join(&plugin.version);
        let icon_path = safe_join(&plugin_dir, icon)?;
        if icon_path.exists() {
            return Ok(Some(icon_path.to_string_lossy().to_string()));
        }
    }

    Ok(plugin
        .icon_path
        .as_deref()
        .filter(|icon| is_remote_icon(icon))
        .map(ToString::to_string))
}

fn hydrate_plugin_icon_paths(
    app: &tauri::AppHandle,
    plugins: Vec<InstalledPlugin>,
) -> Result<Vec<InstalledPlugin>, String> {
    plugins
        .into_iter()
        .map(|mut plugin| {
            plugin.icon_path = plugin_icon_path(app, &plugin)?;
            Ok(plugin)
        })
        .collect()
}

fn backfill_market_icon_paths(
    app: &tauri::AppHandle,
    entries: &[MarketplacePluginEntry],
) -> Result<(), String> {
    let mut file = read_installed_file(app)?;
    let mut changed = false;

    for plugin in &mut file.plugins {
        let Some(entry) = entries
            .iter()
            .find(|entry| entry.id == plugin.id && entry.version == plugin.version)
        else {
            continue;
        };
        let Some(icon) = entry.icon.as_deref().filter(|icon| is_remote_icon(icon)) else {
            continue;
        };

        if plugin.source == "market" && plugin.icon_path.as_deref() != Some(icon) {
            plugin.icon_path = Some(icon.to_string());
            changed = true;
        }
    }

    if changed {
        write_installed_file(app, &file)?;
    }

    Ok(())
}

#[tauri::command]
pub fn list_installed_plugins(app: tauri::AppHandle) -> Result<Vec<InstalledPlugin>, String> {
    hydrate_plugin_icon_paths(&app, read_installed_file(&app)?.plugins)
}

#[tauri::command]
pub fn install_plugin_from_zip(
    app: tauri::AppHandle,
    path: String,
) -> Result<InstalledPlugin, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let plugin = extract_plugin_zip(&app, &bytes, "local")?;
    upsert_installed(&app, plugin)
}

#[tauri::command]
pub fn fetch_marketplace_index(
    app: tauri::AppHandle,
    url: String,
) -> Result<MarketplaceIndex, String> {
    if !url.starts_with("https://") {
        return Err("marketplace url must use https".to_string());
    }

    let content = ureq::get(&url)
        .call()
        .map_err(|e| e.to_string())?
        .into_string()
        .map_err(|e| e.to_string())?;
    let index: MarketplaceIndex = serde_json::from_str(&content).map_err(|e| e.to_string())?;
    if index.version != 1 {
        return Err("unsupported marketplace index version".to_string());
    }
    backfill_market_icon_paths(&app, &index.plugins)?;
    Ok(index)
}

#[tauri::command]
pub fn install_plugin_from_market(
    app: tauri::AppHandle,
    entry: MarketplacePluginEntry,
) -> Result<InstalledPlugin, String> {
    if !entry.download_url.starts_with("https://") {
        return Err("plugin download url must use https".to_string());
    }

    let mut reader = ureq::get(&entry.download_url)
        .call()
        .map_err(|e| e.to_string())?
        .into_reader();
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if sha256_hex(&bytes) != entry.sha256.to_lowercase() {
        return Err("plugin sha256 mismatch".to_string());
    }

    let mut plugin = extract_plugin_zip(&app, &bytes, "market")?;
    if plugin.id != entry.id || plugin.version != entry.version {
        return Err("market entry does not match plugin manifest".to_string());
    }
    plugin.icon_path = entry.icon.filter(|icon| is_remote_icon(icon));
    upsert_installed(&app, plugin)
}

#[tauri::command]
pub fn set_plugin_enabled(
    app: tauri::AppHandle,
    plugin_id: String,
    enabled: bool,
) -> Result<Vec<InstalledPlugin>, String> {
    let mut file = read_installed_file(&app)?;
    let Some(plugin) = file.plugins.iter_mut().find(|item| item.id == plugin_id) else {
        return Err("plugin is not installed".to_string());
    };

    plugin.enabled = enabled;
    write_installed_file(&app, &file)?;
    hydrate_plugin_icon_paths(&app, file.plugins)
}

#[tauri::command]
pub fn uninstall_plugin(
    app: tauri::AppHandle,
    plugin_id: String,
) -> Result<Vec<InstalledPlugin>, String> {
    let mut file = read_installed_file(&app)?;
    let Some(plugin) = file
        .plugins
        .iter()
        .find(|item| item.id == plugin_id)
        .cloned()
    else {
        return Err("plugin is not installed".to_string());
    };

    let dir = plugins_root(&app)?.join(&plugin.id).join(&plugin.version);
    if dir.exists() {
        fs::remove_dir_all(dir).map_err(|e| e.to_string())?;
    }
    file.plugins.retain(|item| item.id != plugin_id);
    write_installed_file(&app, &file)?;
    hydrate_plugin_icon_paths(&app, file.plugins)
}

#[tauri::command]
pub fn get_plugin_entry_url(
    app: tauri::AppHandle,
    plugin_id: String,
    action_id: String,
) -> Result<String, String> {
    let file = read_installed_file(&app)?;
    let Some(plugin) = file.plugins.iter().find(|item| item.id == plugin_id) else {
        return Err("plugin is not installed".to_string());
    };
    if !plugin.enabled {
        return Err("plugin is disabled".to_string());
    }
    if !plugin
        .manifest
        .actions
        .iter()
        .any(|action| action.id == action_id)
    {
        return Err("plugin action is not declared".to_string());
    }

    let plugin_dir = plugins_root(&app)?.join(&plugin.id).join(&plugin.version);
    let entry = safe_join(&plugin_dir, &plugin.manifest.entry)?;
    if !entry.exists() {
        return Err("plugin entry file does not exist".to_string());
    }
    Ok(entry.to_string_lossy().to_string())
}

const VIDEO_PLUGIN: &str = "devlauncher.tools.video-frame-sampler";
const API_PLUGIN: &str = "devlauncher.tools.api-lab";

// A single reusable host window gets one pending input. Never put file paths
// or request bodies in navigation history, scripts or the plugin registry.
struct PendingInput {
    nonce: String,
    plugin: &'static str,
    value: String,
    created: std::time::Instant,
}
static PENDING: std::sync::Mutex<Option<PendingInput>> = std::sync::Mutex::new(None);

fn official_entry(plugin: &str, html: &str) -> bool {
    // Pin released entry bytes so a sideloaded plugin cannot claim an
    // official ID to receive private request data or a local file path.
    let digest = match plugin {
        VIDEO_PLUGIN => "17cd15c7c5d0cd5bbba8ed5ddec84089cb334378618d2858c7b69f8d3903e1b2",
        API_PLUGIN => "e9199d05196ac53f975e479f2bd4326c0cc5548dee890f68109ac1b736cf67c5",
        _ => return false,
    };
    sha256_hex(html.as_bytes()) == digest
}

fn with_input(plugin: &str, html: &str, value: &str) -> Result<String, String> {
    if !official_entry(plugin, html) {
        return Err("Update the official plugin first".into());
    }
    let escaped = value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let html = html.replacen("<html ", &format!(r#"<html data-prefill="{escaped}" "#), 1);
    if plugin == VIDEO_PLUGIN {
        // Adapter for the existing 1.0 sampler. Metadata only, no conversion.
        return Ok(html.replacen(
            "</body>",
            r#"<script>
            window.addEventListener("load", () => {
                const input = document.getElementById("videoPath");
                input.value = document.documentElement.dataset.prefill;
                delete document.documentElement.dataset.prefill;
                probeSelectedVideo().catch(error => setStatus(error.message, true));
            }, {once:true});
        </script></body>"#,
            1,
        ));
    }
    Ok(html)
}

#[tauri::command]
pub fn get_plugin_entry_content(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    plugin_id: String,
    action_id: String,
    prefill: Option<String>,
) -> Result<PluginEntryContent, String> {
    let entry = PathBuf::from(get_plugin_entry_url(
        app,
        plugin_id.clone(),
        action_id.clone(),
    )?);
    let mut html = fs::read_to_string(&entry).map_err(|e| e.to_string())?;
    if let Some(nonce) = prefill {
        if window.label() != "plugin-host" || action_id != "open" {
            return Err("Unsupported prefill source".into());
        }
        let input = {
            let mut slot = PENDING.lock().map_err(|e| e.to_string())?;
            slot.take_if(|i| i.plugin == plugin_id && i.nonce == nonce)
                .filter(|i| i.created.elapsed().as_secs() < 60)
                .ok_or("Plugin input expired")?
        };
        html = with_input(&plugin_id, &html, &input.value)?;
    }
    let base_dir = entry
        .parent()
        .ok_or_else(|| "plugin entry directory does not exist".to_string())?;
    Ok(PluginEntryContent {
        html,
        base_url: base_dir.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub async fn open_video_file(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    file_id: i64,
) -> Result<(), String> {
    let path = crate::filehub::action_file(&window, file_id).await?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "mp4" | "mov" | "avi" | "mkv" | "m4v" | "webm") {
        return Err("Unsupported video type".into());
    }
    open_prefilled_plugin(
        app,
        VIDEO_PLUGIN,
        path.to_str().ok_or("Invalid video path")?.to_owned(),
    )
}

#[tauri::command(async)]
pub fn open_api_draft(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    draft: String,
) -> Result<(), String> {
    if !matches!(window.label(), "search" | "clipboard")
        || draft.len() > 128 * 1024
        || !serde_json::from_str::<serde_json::Value>(&draft).is_ok_and(|v| v.is_object())
    {
        return Err("Invalid request draft".into());
    }
    open_prefilled_plugin(app, API_PLUGIN, draft)
}

fn open_prefilled_plugin(
    app: tauri::AppHandle,
    plugin: &'static str,
    value: String,
) -> Result<(), String> {
    let unavailable = if plugin == API_PLUGIN {
        "api-plugin-unavailable"
    } else {
        "video-plugin-unavailable"
    };
    let path =
        get_plugin_entry_url(app.clone(), plugin.into(), "open".into()).map_err(|_| unavailable)?;
    if !fs::read_to_string(path).is_ok_and(|html| official_entry(plugin, &html)) {
        return Err(unavailable.into());
    }
    let nonce = format!("{:032x}", rand::random::<u128>());
    *PENDING.lock().map_err(|e| e.to_string())? = Some(PendingInput {
        nonce: nonce.clone(),
        plugin,
        value,
        created: std::time::Instant::now(),
    });
    let result = show_plugin(app, plugin, "open", &format!("&prefill={nonce}"));
    if result.is_err() {
        PENDING
            .lock()
            .map_err(|e| e.to_string())?
            .take_if(|i| i.nonce == nonce);
    }
    result
}

#[tauri::command(async)]
pub fn open_plugin_window(
    app: tauri::AppHandle,
    plugin_id: String,
    action_id: String,
) -> Result<(), String> {
    get_plugin_entry_url(app.clone(), plugin_id.clone(), action_id.clone())?;
    show_plugin(app, &plugin_id, &action_id, "")
}

fn show_plugin(
    app: tauri::AppHandle,
    plugin_id: &str,
    action_id: &str,
    suffix: &str,
) -> Result<(), String> {
    let url = format!(
        "index.html?entry=plugin-host&pluginId={}&actionId={}{suffix}",
        url_component(plugin_id),
        url_component(action_id),
    );

    if let Some(win) = app.get_webview_window("plugin-host") {
        win.eval(&format!(
            "window.location.href = '{}'",
            url.replace('\\', "\\\\").replace('\'', "\\'")
        ))
        .map_err(|e| e.to_string())?;
        win.show().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    WebviewWindowBuilder::new(&app, "plugin-host", WebviewUrl::App(url.into()))
        .title("DevLauncher Plugin")
        .center()
        .inner_size(860.0, 620.0)
        .resizable(true)
        .decorations(true)
        .visible(true)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod prefill_tests {
    use super::*;

    #[test]
    fn accepts_only_official_entries_and_escapes_dropped_paths() {
        let video = include_str!("../../../examples/plugins/video-frame-sampler/dist/index.html");
        let api = include_str!("../../../examples/plugins/api-lab/dist/index.html");
        assert!(official_entry(API_PLUGIN, api));
        assert!(with_input(API_PLUGIN, video, "request").is_err());
        assert!(with_input(VIDEO_PLUGIN, &format!("{video} "), "/tmp/a.mp4").is_err());
        let html = with_input(VIDEO_PLUGIN, video, r#"/a"><script>evil()</script>&.mp4"#).unwrap();
        assert!(html.contains("data-prefill="));
        assert!(html.contains("probeSelectedVideo().catch"));
        assert!(html.contains("&quot;&gt;&lt;script&gt;evil()&lt;/script&gt;&amp;.mp4"));
        assert!(!html.contains("<script>evil()"));
    }
}

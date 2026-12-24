use crate::types::{Action, IconSkin, KeyboardConfig};
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::process::Command;
#[cfg(target_os = "macos")]
use std::sync::Mutex;
use tauri::Manager;

const APP_GROUP_ID: &str = "group.com.yisheng.devlauncher";
const MAX_VISIBLE: usize = 16;

#[derive(Clone, PartialEq)]
enum IconSource {
    Site(String),
    App(String),
}

impl IconSource {
    fn for_action(action: &Action) -> Option<Self> {
        match action {
            Action::Url { target, .. } => {
                let url = tauri::Url::parse(target.trim()).ok()?;
                matches!(url.scheme(), "http" | "https")
                    .then(|| Self::Site(url.origin().ascii_serialization()))
            }
            Action::App { target, args, .. } => {
                let key = if matches!(target.trim(), "open" | "/usr/bin/open") {
                    args.as_ref()?
                        .windows(2)
                        .find(|pair| matches!(pair[0].as_str(), "-a" | "-b"))?[1]
                        .as_str()
                } else {
                    target.as_str()
                };
                Some(Self::App(key.into()))
            }
            _ => None,
        }
    }

    fn key(&self) -> String {
        use sha2::{Digest, Sha256};
        let (kind, target) = match self {
            Self::Site(origin) => ("site", origin),
            Self::App(path) => ("app", path),
        };
        // Never put paths or URLs into the widget's shared files.
        format!("{kind}-{:x}", Sha256::digest(target.as_bytes()))
    }
}

type IconSources = BTreeMap<String, IconSource>;

#[cfg(target_os = "macos")]
#[derive(Default)]
struct WidgetIcons {
    sources: IconSources,
    pending: bool,
}

// Coalesce cache arrivals and config writes. Never fetch or extract icons here.
#[cfg(target_os = "macos")]
pub(crate) fn refresh_widget_icons(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<Mutex<WidgetIcons>>() else {
        return;
    };
    {
        let Ok(mut state) = state.lock() else {
            return;
        };
        if state.pending {
            return;
        }
        state.pending = true;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        tauri::async_runtime::spawn_blocking(move || {
            // Serialize only background writers, leaving the config-save path free.
            static WRITER: Mutex<()> = Mutex::new(());
            let Ok(_guard) = WRITER.lock() else {
                return;
            };
            let state = app.state::<Mutex<WidgetIcons>>();
            let sources = {
                let Ok(mut state) = state.lock() else {
                    return;
                };
                state.pending = false;
                state.sources.clone()
            };
            if let Err(error) = sync_icons(&app, &sources) {
                eprintln!("failed to update widget icons: {error}");
            }
        });
    });
}

#[cfg(target_os = "macos")]
fn sync_icons(app: &tauri::AppHandle, sources: &IconSources) -> Result<(), String> {
    use crate::utils::{
        favicon::{cached_favicons, FaviconRequest},
        icon::AppIconCache,
    };
    let requests: Vec<_> = sources
        .values()
        .filter_map(|source| match source {
            IconSource::Site(origin) => Some(FaviconRequest {
                origin: origin.clone(),
            }),
            _ => None,
        })
        .collect();
    let sites = if requests.is_empty() {
        Default::default()
    } else {
        cached_favicons(app, requests)
    };
    let cache = app.state::<AppIconCache>();
    let mut images = BTreeMap::new();
    for (key, source) in sources {
        let value = match source {
            IconSource::App(path) => cache
                .icons
                .lock()
                .ok()
                .and_then(|icons| icons.get(path).cloned()),
            IconSource::Site(origin) => sites
                .get(origin)
                .and_then(|value| value.split_once(";base64,"))
                .map(|(_, data)| data.to_owned()),
        };
        if let Some(data) = value {
            images.insert(key, data);
        }
    }
    let bytes = serde_json::to_vec(&images).map_err(|e| e.to_string())?;
    let mut changed = false;
    for directory in snapshot_directories(app)? {
        let path = directory.join("widget-icons.json");
        if fs::read(&path).unwrap_or_default() != bytes {
            crate::config::atomic_write(&path, &bytes)?;
            changed = true;
        }
    }
    if changed {
        reload_widget();
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WidgetShortcutSnapshot {
    page_index: usize,
    key_id: String,
    name: String,
    symbol: String,
    color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_key: Option<String>,
}

#[derive(Serialize)]
struct WidgetSnapshot {
    shortcuts: Vec<WidgetShortcutSnapshot>,
    #[serde(skip)]
    sources: IconSources,
}

fn write_snapshot(path: &std::path::Path, content: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "widget snapshot path has no parent".to_string())?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    fs::write(path, content).map_err(|error| error.to_string())
}

fn action_name(action: &Action) -> &str {
    match action {
        Action::Builtin { feature, name, .. }
            if matches!(feature.as_str(), crate::builtins::remotedesk::LABEL | crate::builtins::remotedesk::LEGACY_FEATURE) =>
        {
            match name.as_str() {
                "远程桌面" | "Codex 远程访问" | "Codex 远程" => "远程办公",
                "Remote Desktop" | "Codex Remote" => "Remote Office",
                custom => custom,
            }
        }
        Action::App { name, .. }
        | Action::Folder { name, .. }
        | Action::File { name, .. }
        | Action::Url { name, .. }
        | Action::Ssh { name, .. }
        | Action::Script { name, .. }
        | Action::ProjectTask { name, .. }
        | Action::System { name, .. }
        | Action::Builtin { name, .. }
        | Action::Plugin { name, .. }
        | Action::Workflow { name, .. }
        | Action::Capability { name, .. } => name,
    }
}

fn classic_builtin_symbol(feature: &str) -> &'static str {
    match feature {
        "clipboard" => "clipboard.fill",
        "json" => "curlybraces.square.fill",
        "totp" => "key.fill",
        crate::builtins::remotedesk::LABEL | crate::builtins::remotedesk::LEGACY_FEATURE => "qrcode.viewfinder",
        "terminal" => "terminal.fill",
        "screenshot" | "screenshotai" => "camera.viewfinder",
        "screenrecord" => "record.circle",
        "webaccounts" => "person.badge.key.fill",
        "filehub" => "folder.fill",
        "quickmemory" => "brain.head.profile",
        "projecttasks" => "checklist",
        "operations" => "square.grid.2x2.fill",
        _ => "bolt.fill",
    }
}

fn classic_appearance(action: &Action) -> (&'static str, &'static str) {
    match action {
        Action::App { .. } => ("app.fill", "#60A5FA"),
        Action::Folder { .. } => ("folder.fill", "#FBBF24"),
        Action::File { .. } => ("doc.fill", "#FBBF24"),
        Action::Url { .. } => ("globe", "#34D399"),
        Action::Ssh { .. } => ("network", "#C084FC"),
        Action::Script { .. } => ("terminal.fill", "#F87171"),
        Action::ProjectTask { .. } => ("checklist", "#22D3EE"),
        Action::System { .. } => ("gearshape.fill", "#94A3B8"),
        Action::Builtin { feature, .. } => (classic_builtin_symbol(feature), "#38BDF8"),
        Action::Plugin { .. } => ("puzzlepiece.extension.fill", "#6EE7B7"),
        Action::Workflow { .. } => ("point.3.connected.trianglepath.dotted", "#FB7185"),
        Action::Capability { .. } => ("wand.and.stars", "#2DD4BF"),
    }
}

// WidgetKit displays a single tint per SF Symbol. Use each LauncherIcon's accent.
fn minimal_appearance(action: &Action) -> (&'static str, &'static str) {
    const BLUE: &str = "#81BCFF";
    const MINT: &str = "#6CE0C1";
    const AMBER: &str = "#FFCA70";
    match action {
        Action::App { .. } => ("square.grid.2x2.fill", BLUE),
        Action::Folder { .. } => ("folder.fill", AMBER),
        Action::File { .. } => ("doc.text.fill", BLUE),
        Action::Url { .. } => ("link", BLUE),
        Action::Ssh { .. } => ("server.rack", BLUE),
        Action::Script { .. } => ("chevron.left.forwardslash.chevron.right", MINT),
        Action::ProjectTask { .. } => ("flag.fill", AMBER),
        Action::Plugin { .. } => ("puzzlepiece.extension.fill", BLUE),
        Action::Workflow { .. } => ("flowchart.fill", BLUE),
        Action::Capability { .. } => ("sparkle", MINT),
        Action::System { command, .. } => {
            let symbol = match command.as_str() {
                "calculator" => "plus.forwardslash.minus",
                "notepad" => "note.text",
                "explorer" => "folder",
                "taskmanager" => "chart.bar.fill",
                "lock" => "lock.fill",
                "sleep" => "moon.fill",
                "shutdown" => "power",
                "restart" => "arrow.clockwise",
                _ => "gearshape",
            };
            (symbol, "#A8D5FF")
        }
        Action::Builtin { feature, .. } => match feature.as_str() {
            "clipboard" => ("list.bullet.clipboard.fill", BLUE),
            "json" => ("curlybraces", BLUE),
            "totp" => ("lock.shield.fill", MINT),
            crate::builtins::remotedesk::LABEL | crate::builtins::remotedesk::LEGACY_FEATURE => ("desktopcomputer", BLUE),
            "terminal" => ("terminal.fill", MINT),
            "screenshot" => ("viewfinder.rectangular", BLUE),
            "screenshotai" => ("sparkles.rectangle.stack.fill", AMBER),
            "screenrecord" => ("record.circle", "#FF717D"),
            "webaccounts" => ("key.fill", AMBER),
            "filehub" => ("archivebox.fill", AMBER),
            "quickmemory" => ("bolt.fill", AMBER),
            "projecttasks" => ("checkmark.circle.fill", MINT),
            "operations" => ("rectangle.3.group.fill", BLUE),
            _ => ("briefcase.fill", MINT),
        },
    }
}

fn widget_snapshot(config: &KeyboardConfig) -> WidgetSnapshot {
    let appearance = match config.theme.icon_skin {
        IconSkin::Classic => classic_appearance,
        IconSkin::Minimal => minimal_appearance,
    };
    let mut sources = IconSources::new();
    let shortcuts = config
        .widget
        .shortcuts
        .iter()
        .filter_map(|shortcut| {
            let action = config
                .pages
                .get(shortcut.page_index)?
                .keys
                .get(&shortcut.key_id)?;
            Some((shortcut, action))
        })
        .enumerate()
        .map(|(index, (shortcut, action))| {
            let (symbol, color) = appearance(action);
            let icon_key = if index < MAX_VISIBLE {
                IconSource::for_action(action).map(|source| {
                    let key = source.key();
                    sources.insert(key.clone(), source);
                    key
                })
            } else {
                None
            };
            WidgetShortcutSnapshot {
                icon_key,
                page_index: shortcut.page_index,
                key_id: shortcut.key_id.clone(),
                name: action_name(action).to_string(),
                symbol: symbol.to_string(),
                color: color.to_string(),
            }
        })
        .collect();
    WidgetSnapshot { shortcuts, sources }
}

#[cfg(target_os = "macos")]
pub fn sync_widget_snapshot(app: &tauri::AppHandle, config: &KeyboardConfig) -> Result<(), String> {
    // Builds without the WidgetKit extension must not overwrite the installed widget's data.
    if !app
        .config()
        .bundle
        .macos
        .files
        .contains_key(std::path::Path::new("PlugIns/DevLauncherWidget.appex"))
    {
        return Ok(());
    }
    let snapshot = widget_snapshot(config);
    let content = serde_json::to_vec_pretty(&snapshot).map_err(|error| error.to_string())?;
    for directory in snapshot_directories(app)? {
        write_snapshot(&directory.join("widget-shortcuts.json"), &content)?;
    }
    if !snapshot.sources.is_empty() {
        app.manage(Mutex::new(WidgetIcons::default()));
    }
    if let Some(state) = app.try_state::<Mutex<WidgetIcons>>() {
        let mut state = state.lock().map_err(|e| e.to_string())?;
        if state.sources != snapshot.sources {
            state.sources = snapshot.sources;
            drop(state);
            refresh_widget_icons(app);
        }
    }
    reload_widget();
    Ok(())
}

#[cfg(target_os = "macos")]
fn snapshot_directories(app: &tauri::AppHandle) -> Result<[std::path::PathBuf; 2], String> {
    let library = app
        .path()
        .home_dir()
        .map_err(|error| error.to_string())?
        .join("Library");
    Ok([
        library.join("Group Containers").join(APP_GROUP_ID),
        // Ad-hoc signed local builds use the Widget's read-only sandbox fallback.
        library.join("Application Support").join("com.yisheng.app"),
    ])
}

#[cfg(target_os = "macos")]
fn reload_widget() {
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            let reloader = parent.join("DevLauncherWidgetReloader");
            if reloader.is_file() {
                let _ = Command::new(reloader).status();
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn sync_widget_snapshot(
    _app: &tauri::AppHandle,
    _config: &KeyboardConfig,
) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shared_icon_keys_do_not_disclose_targets_or_embed_images() {
        let mut config: KeyboardConfig = serde_json::from_value(json!({
            "pages": [{"name": "Main", "keys": {
                "A": {"type": "app", "name": "Demo", "target": "/Applications/Private.app"},
                "B": {"type": "url", "name": "Docs", "target": "https://example.org/private?q=secret"},
                "C": {"type": "url", "name": "Home", "target": "https://example.org/"},
                "D": {"type": "app", "name": "Demo", "target": "/usr/bin/open", "args": ["-a", "/Applications/Private.app"]}
            }}],
            "widget": {"shortcuts": [
                {"pageIndex": 0, "keyId": "A"}, {"pageIndex": 0, "keyId": "B"},
                {"pageIndex": 0, "keyId": "C"}, {"pageIndex": 0, "keyId": "D"}
            ]}
        })).unwrap();
        let snapshot = widget_snapshot(&config);
        assert_eq!(snapshot.sources.len(), 2);
        let shortcuts = &snapshot.shortcuts;
        assert_eq!(shortcuts[0].icon_key, shortcuts[3].icon_key);
        assert_eq!(shortcuts[1].icon_key, shortcuts[2].icon_key);
        let json = serde_json::to_string(&snapshot).unwrap();
        for sensitive in ["example.org", "Private.app", "secret", "base64"] {
            assert!(!json.contains(sensitive));
        }
        config.theme.icon_skin = IconSkin::Classic;
        let classic = widget_snapshot(&config);
        assert_eq!(classic.shortcuts[0].icon_key, shortcuts[0].icon_key);
    }

    #[test]
    fn switching_skin_updates_widget_icons_and_preserves_deep_links() {
        let mut config: KeyboardConfig = serde_json::from_value(json!({
            "theme": {"iconSkin": "classic"},
            "pages": [{"name": "Main", "keys": {
                "A": {"type": "builtin", "name": "Memory", "feature": "quickmemory"},
                "D": {"type": "builtin", "name": "JSON", "feature": "json"},
                "S": {"type": "system", "name": "Sleep", "command": "sleep"}
            }}],
            "widget": {"shortcuts": [
                {"pageIndex": 0, "keyId": "D"},
                {"pageIndex": 0, "keyId": "X"},
                {"pageIndex": 0, "keyId": "A"},
                {"pageIndex": 0, "keyId": "S"}
            ]}
        }))
        .unwrap();
        let classic = widget_snapshot(&config);
        config.theme.icon_skin = IconSkin::Minimal;
        let minimal = widget_snapshot(&config);
        fn icons(snapshot: &WidgetSnapshot) -> Vec<(usize, &str, &str, &str)> {
            snapshot
                .shortcuts
                .iter()
                .map(|item| {
                    (
                        item.page_index,
                        item.key_id.as_str(),
                        item.symbol.as_str(),
                        item.color.as_str(),
                    )
                })
                .collect()
        }
        assert_eq!(
            icons(&classic),
            [
                (0, "D", "curlybraces.square.fill", "#38BDF8"),
                (0, "A", "brain.head.profile", "#38BDF8"),
                (0, "S", "gearshape.fill", "#94A3B8"),
            ]
        );
        assert_eq!(
            icons(&minimal),
            [
                (0, "D", "curlybraces", "#81BCFF"),
                (0, "A", "bolt.fill", "#FFCA70"),
                (0, "S", "moon.fill", "#A8D5FF"),
            ]
        );
    }
}

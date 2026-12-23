use crate::types::{Action, KeyboardConfig};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[derive(Clone)]
struct Binding {
    action: Action,
    application: Option<String>,
}

impl Binding {
    fn matches(&self, front: Option<&str>) -> bool {
        self.application
            .as_deref()
            .is_none_or(|path| Some(path) == front)
    }
}

type Rules = HashMap<Shortcut, (String, Binding)>;
type Handler = Arc<Mutex<Option<Binding>>>;

#[derive(Default)]
pub struct BindingShortcutState {
    registered: Mutex<HashMap<Shortcut, Handler>>,
    rules: Mutex<Rules>,
}

fn binding_shortcut(key_id: &str, mac_ctrl_shortcuts: bool) -> Option<String> {
    let normalized = key_id.trim().to_ascii_uppercase();
    let key = match normalized.as_str() {
        value if value.len() == 1 && value.as_bytes()[0].is_ascii_digit() => {
            format!("Digit{value}")
        }
        value if value.len() == 1 && value.as_bytes()[0].is_ascii_uppercase() => {
            format!("Key{value}")
        }
        _ => return None,
    };

    let modifier = match (cfg!(target_os = "macos"), mac_ctrl_shortcuts) {
        (true, true) => "Ctrl",
        (true, false) => "CommandOrControl+Option",
        (false, _) => "Alt",
    };
    Some(format!("{modifier}+{key}"))
}

fn is_screenshot(action: &Action) -> bool {
    matches!(action, Action::Builtin { feature, .. } if feature == "screenshot")
}

fn execute_binding(app: &AppHandle, action: &Action) -> Result<(), String> {
    if is_screenshot(action) {
        return crate::builtins::screenshot::show_screenshot_window(app.clone());
    }

    crate::workflow::execute_bound_action(app, action)
}

pub fn setup(app: &AppHandle) {
    app.manage(BindingShortcutState::default());
    #[cfg(target_os = "macos")]
    watch_app_changes(app);
    if let Err(error) = sync_global_binding_shortcuts(app.clone(), 0) {
        eprintln!("failed to register startup binding shortcuts: {error}");
    }
}

fn page_bindings(config: &KeyboardConfig, page_index: usize) -> Result<Rules, String> {
    let mut bindings = HashMap::new();
    if config.pages.is_empty() && page_index == 0 {
        return Ok(bindings);
    }
    let page = config
        .pages
        .get(page_index)
        .ok_or("键盘页面已更改，请重试")?;
    // Keep the capture key available across pages, unless the active page
    // explicitly assigns that key to another action.
    let captures = config.pages.iter().flat_map(|p| {
        p.keys
            .iter()
            .filter(|(id, action)| is_screenshot(action) && !page.keys.contains_key(*id))
            .map(move |(id, action)| (id, action, p.shortcuts.get(id)))
    });
    let current = page
        .keys
        .iter()
        .map(|(id, action)| (id, action, page.shortcuts.get(id)));
    for (key_id, action, settings) in captures.chain(current) {
        use crate::types::{ShortcutModifier, ShortcutScope};
        let mut ctrl = config.mac_ctrl_shortcuts;
        let mut application = None;
        if let Some(rule) = settings {
            match rule.scope {
                ShortcutScope::Keyboard => continue,
                ShortcutScope::App => {
                    let Some(path) = rule.app.as_deref().filter(|p| {
                        cfg!(target_os = "macos")
                            && std::path::Path::new(p).is_absolute()
                            && p.ends_with(".app")
                    }) else {
                        continue;
                    };
                    application = Some(path.to_owned());
                }
                ShortcutScope::Global => {}
            }
            if let Some(modifier) = rule.modifier {
                ctrl = modifier == ShortcutModifier::Ctrl;
            }
        }
        let Some(shortcut) = binding_shortcut(key_id, ctrl) else {
            continue;
        };
        let parsed = shortcut
            .parse::<Shortcut>()
            .map_err(|error| format!("invalid shortcut {shortcut}: {error}"))?;
        let label = shortcut
            .replace("CommandOrControl+Option", "⌘+⌥")
            .replace("Digit", "")
            .replace("Key", "");
        bindings.insert(
            parsed,
            (
                label,
                Binding {
                    action: action.clone(),
                    application,
                },
            ),
        );
    }
    Ok(bindings)
}

fn sync_bindings(
    registered: &mut HashMap<Shortcut, Handler>,
    desired: Rules,
    mut register: impl FnMut(Shortcut, Handler) -> bool,
    mut unregister: impl FnMut(Shortcut) -> bool,
) -> Result<Vec<String>, String> {
    let mut unavailable = Vec::new();
    let mut failed_removals = Vec::new();
    registered.retain(|shortcut, current| {
        if desired.contains_key(shortcut) {
            return true;
        }
        // Disable a stale handler even if macOS rejects the unregister request.
        if let Ok(mut slot) = current.lock() {
            *slot = None;
        }
        if unregister(*shortcut) {
            return false;
        }
        failed_removals.push(shortcut.to_string());
        true
    });
    for (shortcut, (label, action)) in desired {
        if let Some(current) = registered.get(&shortcut) {
            // The OS registration stays live during page changes and saves.
            *current.lock().map_err(|_| "快捷键状态不可用")? = Some(action);
            continue;
        }
        let action = Arc::new(Mutex::new(Some(action)));
        if register(shortcut, action.clone()) {
            registered.insert(shortcut, action);
        } else {
            unavailable.push(label);
        }
    }
    if !failed_removals.is_empty() {
        return Err(format!("无法释放快捷键 {}", failed_removals.join("、")));
    }
    unavailable.sort();
    Ok(unavailable)
}

#[tauri::command]
pub fn sync_global_binding_shortcuts(
    app: AppHandle,
    page_index: usize,
) -> Result<Vec<String>, String> {
    let manager = app.global_shortcut();
    let mut unavailable = Vec::new();
    // A single occupied entry shortcut must not abort plugin setup or
    // prevent unrelated keys from registering, even on a fresh install.
    for entry in [
        crate::KEYBOARD_GLOBAL_SHORTCUT,
        crate::PET_GLOBAL_SHORTCUT,
        crate::CLIPBOARD_GLOBAL_SHORTCUT,
        crate::SEARCH_GLOBAL_SHORTCUT,
    ] {
        if !manager.is_registered(entry) {
            if let Err(error) = manager.register(entry) {
                eprintln!("global shortcut {entry} unavailable: {error}");
                unavailable.push(entry.replace("CommandOrControl+Option", "Ctrl+Alt"));
            }
        }
    }

    let config = crate::config::load_config(app.clone())?;
    let rules = page_bindings(&config, page_index)?;
    let state = app.state::<BindingShortcutState>();
    *state.rules.lock().map_err(|_| "快捷键状态不可用")? = rules;
    unavailable.extend(refresh(&app, false)?);
    Ok(unavailable)
}

#[cfg(target_os = "macos")]
fn front_application() -> Option<String> {
    Some(
        objc2_app_kit::NSWorkspace::sharedWorkspace()
            .frontmostApplication()?
            .bundleURL()?
            .path()?
            .to_string(),
    )
}

#[cfg(not(target_os = "macos"))]
fn front_application() -> Option<String> {
    None
}

#[cfg(target_os = "macos")]
fn watch_app_changes(app: &AppHandle) {
    use block2::RcBlock;
    use objc2_app_kit::{NSWorkspace, NSWorkspaceDidActivateApplicationNotification};
    use objc2_foundation::{NSNotification, NSOperationQueue};
    let handle = app.clone();
    let block = RcBlock::new(move |_: std::ptr::NonNull<NSNotification>| {
        let state = handle.state::<BindingShortcutState>();
        if !state
            .rules
            .lock()
            .is_ok_and(|rules| rules.values().any(|(_, b)| b.application.is_some()))
        {
            return;
        }
        // Activation can occur inside a hotkey handler while the plugin owns
        // its registry lock. Release it before registering the new bindings.
        let app = handle.clone();
        let update = RcBlock::new(move || match refresh(&app, true) {
            Ok(conflicts) if !conflicts.is_empty() => {
                eprintln!("Application shortcuts unavailable: {conflicts:?}")
            }
            Err(error) => eprintln!("Application shortcut refresh failed: {error}"),
            _ => {}
        });
        unsafe {
            NSOperationQueue::mainQueue().addOperationWithBlock(&update);
        }
    });
    // One observer for the lifetime of the application, like the Ctrl monitors.
    let observer = unsafe {
        NSWorkspace::sharedWorkspace()
            .notificationCenter()
            .addObserverForName_object_queue_usingBlock(
                Some(NSWorkspaceDidActivateApplicationNotification),
                None,
                None,
                &block,
            )
    };
    std::mem::forget(observer);
}

fn active_rules(rules: &Rules, front: Option<&str>) -> Rules {
    rules
        .iter()
        .filter(|(_, (_, b))| b.matches(front))
        .map(|(key, rule)| (*key, rule.clone()))
        .collect()
}

fn refresh(app: &AppHandle, changing_app: bool) -> Result<Vec<String>, String> {
    let state = app.state::<BindingShortcutState>();
    let rules = state.rules.lock().map_err(|_| "快捷键状态不可用")?;
    let scoped = rules.values().any(|(_, b)| b.application.is_some());
    if changing_app && !scoped {
        return Ok(vec![]);
    }
    let front = if scoped { front_application() } else { None };
    let desired = active_rules(&rules, front.as_deref());
    drop(rules);
    let manager = app.global_shortcut();
    let mut registered = state.registered.lock().map_err(|_| "快捷键状态不可用")?;
    sync_bindings(
        &mut registered,
        desired,
        |shortcut, action| {
            manager
                .on_shortcut(shortcut, move |app, _, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    #[cfg(target_os = "macos")]
                    crate::keyboard_control_tap::cancel_control_tap();
                    let Ok(Some(current)) = action.lock().map(|a| a.clone()) else {
                        return;
                    };
                    if current.application.is_some()
                        && !current.matches(front_application().as_deref())
                    {
                        return;
                    }
                    if let Err(error) = execute_binding(app, &current.action) {
                        eprintln!("global binding shortcut failed: {error}");
                    }
                })
                .map_err(|error| eprintln!("global shortcut {shortcut} unavailable: {error}"))
                .is_ok()
        },
        |shortcut| manager.unregister(shortcut).is_ok(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Page;

    fn page(feature: Option<&str>) -> Page {
        Page {
            shortcuts: HashMap::new(),
            name: String::new(),
            keys: feature
                .into_iter()
                .map(|feature| {
                    (
                        "5".into(),
                        Action::Builtin {
                            name: feature.into(),
                            feature: feature.into(),
                        },
                    )
                })
                .collect(),
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn app_switch_releases_ctrl_and_preserves_global_shortcuts() {
        use crate::types::{BindingShortcut, ShortcutModifier, ShortcutScope};
        let mut config = crate::config::default_config();
        let mut p = page(Some("clipboard"));
        let path = "/Applications/Editor.app";
        p.keys.insert("A".into(), p.keys["5"].clone());
        p.shortcuts.insert(
            "A".into(),
            BindingShortcut {
                scope: ShortcutScope::App,
                app: Some(path.into()),
                modifier: Some(ShortcutModifier::Ctrl),
            },
        );
        config.pages = vec![p];
        let rules = page_bindings(&config, 0).unwrap();
        let ctrl = "Ctrl+KeyA".parse::<Shortcut>().unwrap();
        let global = "CommandOrControl+Option+Digit5"
            .parse::<Shortcut>()
            .unwrap();
        let mut registered = HashMap::new();
        let mut registered_ids = vec![];
        let mut removed = vec![];
        for (front, enabled) in [
            (None, false),
            (Some(path), true),
            (Some("/Applications/ChatGPT.app"), false),
            (Some(path), true),
            (None, false),
        ] {
            sync_bindings(
                &mut registered,
                active_rules(&rules, front),
                |key, _| {
                    registered_ids.push(key);
                    true
                },
                |key| {
                    removed.push(key);
                    true
                },
            )
            .unwrap();
            assert_eq!(registered.contains_key(&ctrl), enabled);
            assert!(registered.contains_key(&global));
        }
        assert_eq!(removed, vec![ctrl, ctrl]);
        assert_eq!(registered_ids, vec![global, ctrl, ctrl]);
        config.pages[0].shortcuts.get_mut("A").unwrap().app = None;
        assert!(!page_bindings(&config, 0).unwrap().contains_key(&ctrl));
    }

    #[test]
    fn local_binding_suppresses_cross_page_capture_and_disables_stale_handler() {
        use crate::types::{BindingShortcut, ShortcutScope};
        let mut config = crate::config::default_config();
        let mut local = page(Some("clipboard"));
        local.shortcuts.insert(
            "5".into(),
            BindingShortcut {
                scope: ShortcutScope::Keyboard,
                app: None,
                modifier: None,
            },
        );
        config.pages = vec![page(Some("screenshot")), local];
        let mut registered = HashMap::new();
        sync_bindings(
            &mut registered,
            page_bindings(&config, 0).unwrap(),
            |_, _| true,
            |_| true,
        )
        .unwrap();
        let handler = registered.values().next().unwrap().clone();
        let desired = page_bindings(&config, 1).unwrap();
        assert!(desired.is_empty());
        assert!(sync_bindings(&mut registered, desired, |_, _| true, |_| false).is_err());
        assert!(handler.lock().unwrap().is_none());
    }

    #[test]
    fn capture_survives_page_changes_without_reclaiming_an_explicit_binding() {
        let mut config = crate::config::default_config();
        assert!(page_bindings(&config, 0).unwrap().is_empty());
        config.pages = vec![
            page(Some("screenshot")),
            page(None),
            page(Some("clipboard")),
        ];
        let mut registered = HashMap::new();
        let mut registrations = 0;
        for (index, capture) in [(0, true), (1, true), (2, false), (0, true)] {
            let desired = page_bindings(&config, index).unwrap();
            let conflicts = sync_bindings(
                &mut registered,
                desired,
                |_, _| {
                    registrations += 1;
                    true
                },
                |_| panic!("shared shortcut was released"),
            )
            .unwrap();
            assert!(conflicts.is_empty());
            assert_eq!(registered.len(), 1);
            assert_eq!(
                is_screenshot(
                    &registered
                        .values()
                        .next()
                        .unwrap()
                        .lock()
                        .unwrap()
                        .as_ref()
                        .unwrap()
                        .action
                ),
                capture
            );
        }
        assert_eq!(registrations, 1);
        assert!(page_bindings(&config, 3).is_err());
        config.pages[0] = page(None);
        sync_bindings(
            &mut registered,
            page_bindings(&config, 1).unwrap(),
            |_, _| unreachable!(),
            |_| true,
        )
        .unwrap();
        assert!(registered.is_empty());
    }

    #[test]
    fn failed_bindings_are_reported_and_retried_without_disturbing_active_ones() {
        let mut config = crate::config::default_config();
        config.mac_ctrl_shortcuts = true;
        let mut first = page(Some("screenshot"));
        first.keys.insert("Q".into(), first.keys["5"].clone());
        config.pages = vec![first];
        let mut registered = HashMap::new();
        let capture = binding_shortcut("5", true)
            .unwrap()
            .parse::<Shortcut>()
            .unwrap();
        let conflicts = sync_bindings(
            &mut registered,
            page_bindings(&config, 0).unwrap(),
            |key, _| key != capture,
            |_| unreachable!(),
        )
        .unwrap();
        assert_eq!(
            conflicts,
            [if cfg!(target_os = "macos") {
                "Ctrl+5"
            } else {
                "Alt+5"
            }]
        );
        assert_eq!(registered.len(), 1);
        let conflicts = sync_bindings(
            &mut registered,
            page_bindings(&config, 0).unwrap(),
            |key, _| {
                assert_eq!(key, capture);
                true
            },
            |_| unreachable!(),
        )
        .unwrap();
        assert!(conflicts.is_empty());
        assert_eq!(registered.len(), 2);
    }

    #[test]
    fn maps_letters_and_digits_to_global_shortcuts() {
        let letter = binding_shortcut("q", true).unwrap();
        let digit = binding_shortcut("5", true).unwrap();

        if cfg!(target_os = "macos") {
            assert_eq!(letter, "Ctrl+KeyQ");
            assert_eq!(digit, "Ctrl+Digit5");
            assert_eq!(
                binding_shortcut("q", false).unwrap(),
                "CommandOrControl+Option+KeyQ"
            );
        } else {
            assert_eq!(letter, "Alt+KeyQ");
            assert_eq!(digit, "Alt+Digit5");
            assert_eq!(binding_shortcut("5", false).unwrap(), digit);
        }
    }

    #[test]
    fn all_binding_ids_parse_without_overlapping_launcher_shortcuts() {
        use super::Shortcut;
        let mut ids = std::collections::HashSet::new();
        for fixed in [
            crate::KEYBOARD_GLOBAL_SHORTCUT,
            crate::CLIPBOARD_GLOBAL_SHORTCUT,
            crate::SEARCH_GLOBAL_SHORTCUT,
            crate::PET_GLOBAL_SHORTCUT,
        ] {
            assert!(ids.insert(fixed.parse::<Shortcut>().unwrap().id()));
        }
        for key in ('A'..='Z').chain('0'..='9') {
            let shortcut = binding_shortcut(&key.to_string(), true).unwrap();
            let parsed = shortcut.parse::<Shortcut>().unwrap();
            assert!(ids.insert(parsed.id()), "collision for {shortcut}");
            #[cfg(target_os = "macos")]
            {
                assert_eq!(
                    parsed.mods,
                    tauri_plugin_global_shortcut::Modifiers::CONTROL
                );
                let legacy = binding_shortcut(&key.to_string(), false).unwrap();
                assert!(ids.insert(legacy.parse::<Shortcut>().unwrap().id()));
            }
        }
    }

    #[test]
    fn rejects_non_keyboard_binding_ids() {
        assert_eq!(binding_shortcut("F1", true), None);
        assert_eq!(binding_shortcut("", true), None);
        assert_eq!(binding_shortcut("Space", true), None);
    }
}

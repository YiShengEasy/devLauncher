use crate::types::{Action, KeyboardConfig};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

#[derive(Default)]
pub struct BindingShortcutState {
    registered: Mutex<HashMap<Shortcut, Arc<Mutex<Action>>>>,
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
    if let Err(error) = sync_global_binding_shortcuts(app.clone(), 0) {
        eprintln!("failed to register startup binding shortcuts: {error}");
    }
}

fn page_bindings(
    config: &KeyboardConfig,
    page_index: usize,
) -> Result<HashMap<Shortcut, (String, Action)>, String> {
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
    let captures = config
        .pages
        .iter()
        .flat_map(|p| &p.keys)
        .filter(|(_, a)| is_screenshot(a));
    for (key_id, action) in captures.chain(&page.keys) {
        let Some(shortcut) = binding_shortcut(key_id, config.mac_ctrl_shortcuts) else {
            continue;
        };
        let parsed = shortcut
            .parse::<Shortcut>()
            .map_err(|error| format!("invalid shortcut {shortcut}: {error}"))?;
        let label = shortcut
            .replace("CommandOrControl+Option", "⌘+⌥")
            .replace("Digit", "")
            .replace("Key", "");
        bindings.insert(parsed, (label, action.clone()));
    }
    Ok(bindings)
}

fn sync_bindings(
    registered: &mut HashMap<Shortcut, Arc<Mutex<Action>>>,
    desired: HashMap<Shortcut, (String, Action)>,
    mut register: impl FnMut(Shortcut, Arc<Mutex<Action>>) -> bool,
    mut unregister: impl FnMut(Shortcut) -> bool,
) -> Result<Vec<String>, String> {
    let mut unavailable = Vec::new();
    let mut failed_removals = Vec::new();
    registered.retain(|shortcut, _| {
        if desired.contains_key(shortcut) {
            return true;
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
            *current.lock().map_err(|_| "快捷键状态不可用")? = action;
            continue;
        }
        let action = Arc::new(Mutex::new(action));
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
    let desired = page_bindings(&config, page_index)?;
    let state = app.state::<BindingShortcutState>();
    let mut registered = state.registered.lock().map_err(|_| "快捷键状态不可用")?;
    unavailable.extend(sync_bindings(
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
                    let Ok(current) = action.lock().map(|a| a.clone()) else {
                        return;
                    };
                    if let Err(error) = execute_binding(app, &current) {
                        eprintln!("global binding shortcut failed: {error}");
                    }
                })
                .map_err(|error| eprintln!("global shortcut {shortcut} unavailable: {error}"))
                .is_ok()
        },
        |shortcut| manager.unregister(shortcut).is_ok(),
    )?);
    Ok(unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Page;

    fn page(feature: Option<&str>) -> Page {
        Page {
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
                is_screenshot(&registered.values().next().unwrap().lock().unwrap()),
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

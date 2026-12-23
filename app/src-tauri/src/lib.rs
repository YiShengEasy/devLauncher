mod actions;
pub mod builtins;
mod cloud_sync;
mod codex_activity;
mod codex_remote;
pub mod config;
mod desktop_entries;
mod entries;
mod environment;
mod file_actions;
mod file_batch;
mod file_media;
mod file_video;
mod filehub;
mod global_shortcuts;
mod island;
mod keyboard_control_tap;
mod main_window_control;
mod ocr;
mod operations;
mod operations_control;
mod platform;
mod plugin_manager;
mod plugin_manifest;
mod screenrecord_window;
mod translation;
pub mod types;
mod utils;
mod video_tools;
mod widget_sync;
mod window_pinning;
pub mod workflow;
pub mod workflow_capabilities;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Listener, Manager,
};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};

#[cfg(target_os = "macos")]
const KEYBOARD_GLOBAL_SHORTCUT: &str = "Option+J";
#[cfg(not(target_os = "macos"))]
const KEYBOARD_GLOBAL_SHORTCUT: &str = "CommandOrControl+Option+J";
#[cfg(target_os = "macos")]
const PET_GLOBAL_SHORTCUT: &str = "Option+P";
#[cfg(not(target_os = "macos"))]
const PET_GLOBAL_SHORTCUT: &str = "CommandOrControl+Option+P";
#[cfg(target_os = "macos")]
const CLIPBOARD_GLOBAL_SHORTCUT: &str = "Option+V";
#[cfg(not(target_os = "macos"))]
const CLIPBOARD_GLOBAL_SHORTCUT: &str = "CommandOrControl+Option+V";
#[cfg(target_os = "macos")]
const SEARCH_GLOBAL_SHORTCUT: &str = "Option+K";
#[cfg(not(target_os = "macos"))]
const SEARCH_GLOBAL_SHORTCUT: &str = "CommandOrControl+Option+K";

#[derive(Debug, PartialEq, Eq)]
enum WidgetDeepLinkAction {
    Clipboard,
    CodexRemote,
    CodexShared,
    Binding { page: usize, key: String },
}

fn parse_widget_deep_link(value: &str) -> Option<WidgetDeepLinkAction> {
    let url = tauri::Url::parse(value).ok()?;
    if url.scheme() != "devlauncher" {
        return None;
    }

    match url.host_str()? {
        "run" => url.query_pairs().find_map(|(name, value)| {
            if name != "feature" {
                return None;
            }
            match value.as_ref() {
                "clipboard" => Some(WidgetDeepLinkAction::Clipboard),
                builtins::codexremote::LABEL => Some(WidgetDeepLinkAction::CodexRemote),
                builtins::codexremote::SHARED_LABEL => Some(WidgetDeepLinkAction::CodexShared),
                _ => None,
            }
        }),
        "run-binding" => {
            let mut page = None;
            let mut key = None;
            for (name, value) in url.query_pairs() {
                match name.as_ref() {
                    "page" => page = value.parse::<usize>().ok(),
                    "key" => key = Some(value.to_ascii_uppercase()),
                    _ => {}
                }
            }
            Some(WidgetDeepLinkAction::Binding {
                page: page?,
                key: key?.to_string(),
            })
        }
        _ => None,
    }
}

fn handle_widget_deep_link(app: &tauri::AppHandle, value: &str) -> bool {
    let Some(action) = parse_widget_deep_link(value) else {
        return false;
    };

    if !matches!(action, WidgetDeepLinkAction::CodexRemote) {
        let _ = entries::hide_primary_entry_windows(app);
    }
    let result = match action {
        WidgetDeepLinkAction::CodexShared => builtins::codexremote::open_shared(app),
        WidgetDeepLinkAction::CodexRemote => builtins::codexremote::show_codexremote_window(app.clone()),
        WidgetDeepLinkAction::Clipboard => builtins::clipboard::show_clipboard_window(app.clone()),
        WidgetDeepLinkAction::Binding { page, key } => config::load_config(app.clone())
            .and_then(|config| {
                let page = config
                    .pages
                    .get(page)
                    .ok_or_else(|| "widget binding page not found".to_string())?;
                page.keys
                    .get(&key)
                    .ok_or_else(|| "widget binding key not found".to_string())
                    .cloned()
            })
            .and_then(|action| workflow::execute_bound_action(app, &action)),
    };

    if let Err(error) = result {
        eprintln!("failed to execute widget action: {error}");
    }
    true
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "macos")]
    if std::env::args_os().nth(1).is_some_and(|v| v == "--native-phone-agent") {
        codex_remote::native::agent();
        return;
    }
    #[cfg(target_os = "macos")]
    operations::local::dispatch();
    let mut context = tauri::generate_context!();
    // A chat-only client can coexist with a running launcher (and its terminals).
    // It owns neither the backend nor any of the launcher's shortcuts or plugins.
    if std::env::args_os().nth(1).is_some_and(|arg| arg == "--codex-shared") {
        context.config_mut().app.windows.clear();
        tauri::Builder::default()
            .plugin(tauri_plugin_dialog::init())
            .invoke_handler(tauri::generate_handler![codex_remote::codex_shared_request])
            .setup(|app| {
                builtins::codexremote::open_shared(app.handle()).map_err(std::io::Error::other)?;
                Ok(())
            })
            .run(context)
            .expect("failed to open Codex shared chat");
        return;
    }
    tauri::Builder::default()
        .manage(workflow::WorkflowEngineState::default())
        .manage(codex_remote::Remote::default())
        .manage(operations::OperationsState::default())
        .manage(builtins::screenrecord::ScreenRecordState::default())
        .plugin(
            tauri_plugin_single_instance::Builder::new()
                .callback(|app, argv, _cwd| {
                    let widget_action = argv.iter().any(|arg| handle_widget_deep_link(app, arg));

                    if !widget_action {
                        let _ = main_window_control::dispatch(
                            app,
                            main_window_control::MainWindowAction::Show,
                        );
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }

                    let keyboard_shortcut = KEYBOARD_GLOBAL_SHORTCUT.parse::<Shortcut>();
                    let pet_shortcut = PET_GLOBAL_SHORTCUT.parse::<Shortcut>();

                    if keyboard_shortcut
                        .as_ref()
                        .map(|shortcut| shortcut.id() == event.id)
                        .unwrap_or(false)
                    {
                        let _ = entries::toggle_keyboard_window(app.clone());
                        return;
                    }

                    if pet_shortcut
                        .as_ref()
                        .map(|shortcut| shortcut.id() == event.id)
                        .unwrap_or(false)
                    {
                        let handle = app.clone();
                        #[cfg(target_os = "windows")]
                        tauri::async_runtime::spawn_blocking(move || entries::toggle_pet_window(handle));
                        #[cfg(not(target_os = "windows"))]
                        let _ = entries::toggle_pet_window(handle);
                        return;
                    }

                    let clipboard_shortcut = CLIPBOARD_GLOBAL_SHORTCUT.parse::<Shortcut>();
                    if clipboard_shortcut
                        .as_ref()
                        .map(|shortcut| shortcut.id() == event.id)
                        .unwrap_or(false)
                    {
                        let handle = app.clone();
                        #[cfg(target_os = "windows")]
                        tauri::async_runtime::spawn_blocking(move || builtins::clipboard::show_clipboard_window(handle));
                        #[cfg(not(target_os = "windows"))]
                        let _ = builtins::clipboard::show_clipboard_window(handle);
                        return;
                    }

                    let search_shortcut = SEARCH_GLOBAL_SHORTCUT.parse::<Shortcut>();
                    if search_shortcut
                        .as_ref()
                        .map(|shortcut| shortcut.id() == event.id)
                        .unwrap_or(false)
                    {
                        let handle = app.clone();
                        #[cfg(target_os = "windows")]
                        tauri::async_runtime::spawn_blocking(move || entries::show_search_window(handle));
                        #[cfg(not(target_os = "windows"))]
                        let _ = entries::show_search_window(handle);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            codex_remote::codex_remote_control,
            #[cfg(target_os = "macos")]
            codex_remote::quick::desktop_quick_control,
            codex_remote::codex_lan_acceleration,
            codex_remote::codex_shared_request,
            builtins::codexremote::show_codexshared_window,
            builtins::codexremote::show_codexremote_window,
            builtins::codexremote::toggle_codexremote_window,
            config::load_config,
            config::save_config,
            config::get_config_path,
            global_shortcuts::sync_global_binding_shortcuts,
            cloud_sync::sync_get_status,
            cloud_sync::sync_get_local_status,
            cloud_sync::sync_generate_key,
            cloud_sync::sync_save_key,
            cloud_sync::sync_upload_snapshot,
            cloud_sync::sync_restore_latest_snapshot,
            platform::get_platform_capabilities,
            platform::get_default_shell,
            platform::get_macos_permission_status,
            platform::open_macos_permission_settings,
            environment::check_environment,
            plugin_manager::list_installed_plugins,
            plugin_manager::install_plugin_from_zip,
            plugin_manager::fetch_marketplace_index,
            plugin_manager::install_plugin_from_market,
            plugin_manager::set_plugin_enabled,
            plugin_manager::uninstall_plugin,
            plugin_manager::get_plugin_entry_url,
            plugin_manager::get_plugin_entry_content,
            plugin_manager::open_api_draft,
            plugin_manager::open_video_file,
            plugin_manager::open_plugin_window,
            video_tools::probe_video,
            video_tools::sample_video_frames,
            video_tools::cancel_video_frame_sampler,
            video_tools::open_video_tool_path,
            actions::execute_action,
            actions::execute_keyboard_file,
            workflow::validate_workflow,
            workflow::discover_workflow_config_files,
            workflow::run_workflow,
            workflow::run_workflow_step,
            workflow::get_workflow_run,
            workflow::list_workflow_runs,
            workflow::clear_workflow_run_history,
            workflow::cancel_workflow_run,
            workflow::confirm_workflow_step,
            workflow_capabilities::list_workflow_capabilities,
            operations::show_operations_window,
            operations::take_operations_navigation,
            operations::operations_search_project,
            operations::operations_search_launch,
            operations::operations_project_history,
            operations::operations_recent_failures,
            operations::operations_recent_projects,
            operations::operations_island_activity,
            operations::operations_island_favorites,
            operations::operations_load,
            operations::operations_save,
            operations::operations_start,
            operations::operations_prepare_environment,
            operations::operations_reverify,
            operations::operations_select_plan,
            operations::operations_stop,
            operations::operations_restart,
            operations::local::local_launch_catalog,
            operations::local::local_launch_inspect,
            operations::operations_status,
            operations::podman::operations_podman_connections,
            operations::podman::operations_podman_list,
            operations::podman::operations_podman_detail,
            operations::podman::operations_podman_logs,
            operations::podman::operations_podman_action,
            operations::docker::operations_docker_connections,
            operations::docker::operations_docker_list,
            operations::docker::operations_docker_detail,
            operations::docker::operations_docker_logs,
            operations::docker::operations_docker_action,
            operations::mysql::operations_mysql_query,
            operations::mysql::operations_mysql_profiles_load,
            operations::mysql::operations_mysql_profiles_save,
            operations::mysql::operations_mysql_secret_status,
            operations::mysql::operations_mysql_secret_save,
            operations::mysql::operations_mysql_profile_remove,
            operations::ports::operations_ports,
            operations::ports::operations_port_stop,
            operations::ssh::operations_ssh_connect,
            operations::hosts::operations_hosts_load,
            operations::hosts::operations_hosts_save,
            operations::sftp::operations_sftp_connect,
            operations::sftp::operations_sftp_list,
            operations::sftp::operations_sftp_transfer,
            operations::sftp::operations_sftp_disconnect,
            operations::postgres::operations_pg_connect,
            operations::postgres::operations_pg_query,
            operations::postgres::operations_pg_catalog,
            operations::postgres::operations_pg_table,
            operations::postgres::operations_pg_disconnect,
            operations::postgres::backup::operations_pg_backups,
            operations::postgres::backup::operations_pg_backup,
            operations::postgres::backup::operations_pg_restore,
            operations::rabbitmq::operations_rabbit_overview,
            operations::rabbitmq::operations_rabbit_queues,
            operations::rabbitmq::operations_rabbit_consumers,
            operations::rabbitmq::operations_rabbit_queue,
            operations::rabbitmq::operations_rabbit_peek,
            operations::files::operations_files_list,
            operations::files::operations_config_read,
            operations::files::operations_config_save,
            operations::files::operations_config_backups,
            operations::files::operations_env_changes,
            operations::files::operations_config_restore,
            main_window_control::control_main_window,
            actions::save_ssh_password,
            actions::delete_ssh_password,
            actions::save_web_password,
            actions::delete_web_password,
            builtins::clipboard::get_clipboard_history,
            builtins::clipboard::get_clipboard_text,
            builtins::clipboard::set_clipboard_text,
            builtins::clipboard::set_clipboard_image,
            builtins::clipboard::copy_clipboard_files,
            builtins::clipboard::island_drag_clipboard_files,
            builtins::clipboard::search_clipboard_entries,
            builtins::clipboard::clipboard_action_text,
            builtins::clipboard::copy_clipboard_image_text,
            builtins::clipboard::copy_clipboard_entry,
            builtins::clipboard::clear_clipboard_history,
            builtins::clipboard::toggle_clipboard_window,
            builtins::clipboard::show_clipboard_window,
            builtins::clipboard::get_clipboard_favorites,
            builtins::clipboard::set_clipboard_favorite_note,
            builtins::clipboard::preview_clipboard_favorite,
            builtins::clipboard::add_favorite,
            builtins::clipboard::remove_favorite,
            builtins::clipboard::clear_favorites,
            builtins::clipboard::save_clipboard_markdown,
            builtins::json::toggle_json_helper_window,
            builtins::totp::toggle_totp_window,
            builtins::totp::show_totp_window,
            builtins::totp::load_totp_tokens,
            builtins::totp::totp_codes,
            builtins::totp::island_totp_tokens,
            builtins::totp::island_totp_code,
            builtins::totp::change_totp_tokens,
            builtins::screenshotai::toggle_screenshotai_window,
            builtins::screenshotai::show_screenshotai_window,
            builtins::remotedesk::toggle_remotedesk_window,
            builtins::remotedesk::load_remotedesk_profiles,
            builtins::remotedesk::save_remotedesk_profiles,
            builtins::remotedesk::save_remotedesk_password,
            builtins::remotedesk::delete_remotedesk_password,
            builtins::remotedesk::launch_rdp,
            builtins::remotedesk::start_remotedesk_host,
            builtins::remotedesk::stop_remotedesk_host,
            builtins::remotedesk::get_remotedesk_host_status,
            builtins::remotedesk::start_frp,
            builtins::remotedesk::stop_frp,
            builtins::remotedesk::get_frp_status,
            builtins::remotedesk::start_ngrok,
            builtins::remotedesk::stop_ngrok,
            builtins::remotedesk::get_ngrok_status,
            builtins::remotedesk_rdp::get_rdp_capabilities,
            builtins::remotedesk_rdp::start_rdp_host,
            builtins::remotedesk_rdp::stop_rdp_host,
            builtins::remotedesk_rdp::get_rdp_host_status,
            builtins::terminal::terminal_spawn,
            builtins::terminal::terminal_snapshot,
            builtins::terminal::terminal_clear,
            builtins::terminal::terminal_write,
            builtins::terminal::terminal_resize,
            builtins::terminal::terminal_kill,
            builtins::terminal::terminal_run,
            builtins::terminal::terminal_take_pending_cmd,
            builtins::terminal::terminal_ready,
            builtins::terminal::toggle_terminal_window,
            builtins::screenshot::toggle_screenshot_window,
            screenrecord_window::toggle_screenrecord_window,
            builtins::screenrecord::screenrecord_displays,
            builtins::screenrecord::screenrecord_start,
            builtins::screenrecord::screenrecord_stop,
            builtins::screenrecord::screenrecord_status,
            builtins::screenshot::show_screenshot_window,
            builtins::screenshot::show_screenshot_editor_window,
            builtins::screenshot::get_pending_screenshot,
            builtins::screenshot::screenshot_write_file,
            builtins::screenshot::get_active_screenshot_workflow_request,
            builtins::screenshot::complete_screenshot_workflow_capture,
            builtins::screenshot::cancel_screenshot_workflow_capture,
            builtins::screenshot::create_pinned_screenshot_window,
            builtins::screenshot::get_pinned_screenshot,
            builtins::webaccounts::toggle_webaccounts_window,
            filehub::show_filehub_window,
            filehub::toggle_filehub_window,
            filehub::hub_state,
            filehub::hub_import,
            filehub::hub_import_clipboard,
            filehub::hub_stage_screenshot,
            filehub::hub_search,
            filehub::island::island_files,
            filehub::island::island_phone_candidate,
            filehub::hub_action,
            filehub::hub_thumbnail,
            filehub::hub_preview,
            filehub::hub_settings,
            filehub::hub_scan,
            filehub::hub_update,
            filehub::hub_undo,
            builtins::quickmemory::load_quickmemory_data,
            builtins::quickmemory::save_quickmemory_data,
            builtins::quickmemory::toggle_quickmemory_window,
            builtins::quickmemory::show_quickmemory_window,
            builtins::projecttasks::discover_runme_tasks,
            builtins::projecttasks::discover_project_tasks,
            builtins::projecttasks::runme_task_command,
            builtins::projecttasks::project_task_command,
            builtins::projecttasks::toggle_projecttasks_window,
            builtins::projecttasks::load_projecttasks_data,
            builtins::projecttasks::save_projecttasks_data,
            #[cfg(target_os = "macos")]
            builtins::finder_favorites::file_browser_finder_favorites,
            builtins::filebrowser::file_browser_list,
            builtins::filebrowser::file_browser_quicklook,
            builtins::delivery::delivery_review,
            builtins::delivery::delivery_export,
            builtins::delivery::delivery_history,
            builtins::projecttasks::list_project_profiles,
            builtins::projecttasks::relocate_project_profile,
            builtins::projecttasks::remove_project_profile,
            builtins::projectconfigs::discover_project_configs,
            builtins::projectconfigs::read_project_config,
            builtins::projectconfigs::validate_project_config,
            builtins::projectconfigs::save_project_config,
            entries::toggle_search_window,
            entries::show_search_window,
            desktop_entries::get_desktop_entries,
            desktop_entries::set_desktop_entry,
            file_actions::run_file_action,
            island::copy_image_text,
            island::island_folder,
            island::set_island_expanded,
            island::watch_island_hover,
            codex_activity::watch_codex_activity,
            codex_activity::stop_codex_activity,
            codex_activity::open_codex_thread,
            entries::show_pet_window,
            entries::show_keyboard_window,
            entries::set_keyboard_scale,
            entries::switch_to_pet_mode,
            entries::switch_to_keyboard_mode,
            entries::toggle_pet_window,
            entries::set_pet_codex_status,
            entries::take_pet_mcp_events,
            ocr::ocr_recognize_image,
            ocr::ocr_recognize_image_layout,
            translation::translate_text,
            utils::icon::extract_app_icons,
            utils::favicon::get_cached_favicons,
            utils::favicon::refresh_favicons,
            utils::favicon::get_favicons,
            window_pinning::get_window_pin_state,
            window_pinning::set_window_pin_state,
            window_pinning::list_window_pin_states,
        ])
        .setup(|app| {
            utils::icon::setup(app);
            builtins::remotedesk::setup(app);
            #[cfg(target_os = "macos")]
            codex_remote::quick::restore_at_launch(app.handle());
            builtins::remotedesk_rdp::setup(app);
            builtins::terminal::setup(app);
            filehub::setup(app.handle());
            builtins::screenshot::setup(app);
            builtins::clipboard::setup(app);
            video_tools::setup(app);
            keyboard_control_tap::setup(app.handle());
            global_shortcuts::setup(app.handle());
            workflow::setup_run_history(app.handle());
            workflow::setup_scheduler(app.handle().clone());
            if let Err(error) = operations_control::setup(app.handle()) {
                eprintln!("operations MCP control unavailable: {error}");
            }
            window_pinning::apply_all_startup_pin_states(app.handle());
            if let Ok(config) = config::load_config(app.handle().clone()) {
                entries::remember_keyboard_size(
                    config.theme.keyboard_scale,
                    config.theme.keyboard_skin,
                );
                if let Err(error) = widget_sync::sync_widget_snapshot(app.handle(), &config) {
                    eprintln!("failed to sync widget shortcuts at startup: {error}");
                }
            }
            desktop_entries::restore(app.handle());



            if let Some(urls) = app.deep_link().get_current()? {
                urls.iter().for_each(|url| {
                    handle_widget_deep_link(app.handle(), url.as_str());
                });
            }

            let deep_link_app = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                event.urls().iter().for_each(|url| {
                    handle_widget_deep_link(&deep_link_app, url.as_str());
                });
            });

            let show_item = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let record_item = MenuItem::with_id(app, "screenrecord", "屏幕录制…", true, None::<&str>)?;
            let stop_item = MenuItem::with_id(app, "screenrecord-stop", "停止录屏并保存", false, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &record_item, &stop_item, &settings_item, &quit_item])?;
            let tray_state = std::sync::Mutex::new((false, String::new()));
            let update_labels = std::sync::Arc::new(move |language: Option<bool>, phase: Option<&str>| {
                let Ok(mut state) = tray_state.lock() else { return };
                if let Some(english) = language {
                    state.0 = english;
                    let _ = show_item.set_text(if english { "Show window" } else { "显示窗口" });
                    let _ = settings_item.set_text(if english { "Settings" } else { "设置" });
                    let _ = quit_item.set_text(if english { "Quit" } else { "退出" });
                    let _ = stop_item.set_text(if english { "Stop and save recording" } else { "停止录屏并保存" });
                }
                if let Some(phase) = phase {
                    state.1 = phase.to_owned();
                    let _ = stop_item.set_enabled(matches!(phase, "starting" | "recording"));
                }
                let (zh, en) = match state.1.as_str() {
                    "starting" => ("正在准备录屏…", "Preparing recording…"),
                    "recording" => ("● 正在录屏…", "● Recording…"),
                    "stopping" => ("正在保存视频…", "Saving video…"),
                    _ => ("屏幕录制…", "Screen recording…"),
                };
                let _ = record_item.set_text(if state.0 { en } else { zh });
            });
            let update_language = update_labels.clone();
            app.listen("interface-language", move |event| {
                if let Ok(english) = serde_json::from_str::<bool>(event.payload()) {
                    update_language(Some(english), None);
                }
            });
            let handle = app.handle().clone();
            app.listen("screenrecord-status", move |event| {
                if let Ok(status) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                    let phase = status["phase"].as_str().unwrap_or_default();
                    let active = matches!(phase, "starting" | "recording" | "stopping");
                    update_labels(None, Some(phase));
                    if let Some(tray) = handle.tray_by_id("devlauncher") {
                        let _ = tray.set_title(active.then_some(if phase == "recording" { "⏺" } else { "…" }));
                    }
                    if matches!(phase, "saved" | "error") {
                        let _ = screenrecord_window::toggle_screenrecord_window(handle.clone());
                    }
                }
            });

            TrayIconBuilder::with_id("devlauncher")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("DevLauncher")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        let _ = main_window_control::dispatch(
                            app,
                            main_window_control::MainWindowAction::Show,
                        );
                    }
                    "screenrecord" => {
                        let _ = screenrecord_window::toggle_screenrecord_window(app.clone());
                    }
                    "screenrecord-stop" => builtins::screenrecord::stop_from_tray(app),
                    "settings" => {
                        if main_window_control::dispatch(
                            app,
                            main_window_control::MainWindowAction::Show,
                        )
                        .is_ok()
                        {
                            let _ = app.emit("open-settings", ());
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        let _ = main_window_control::dispatch(
                            app,
                            main_window_control::MainWindowAction::Toggle,
                        );
                    }
                })
                .build(app)?;

            Ok(())
        })
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| match event {
            tauri::RunEvent::Exit => {
                codex_remote::shutdown(&app.state::<codex_remote::Remote>());
                builtins::screenrecord::shutdown(&app.state::<builtins::screenrecord::ScreenRecordState>());
                operations_control::cleanup(app);
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                let _ =
                    main_window_control::dispatch(app, main_window_control::MainWindowAction::Show);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::{parse_widget_deep_link, WidgetDeepLinkAction};

    #[test]
    fn parses_widget_deep_links() {
        assert_eq!(
            parse_widget_deep_link("devlauncher://run?feature=clipboard"),
            Some(WidgetDeepLinkAction::Clipboard)
        );
        assert_eq!(
            parse_widget_deep_link("devlauncher://run-binding?page=1&key=q"),
            Some(WidgetDeepLinkAction::Binding {
                page: 1,
                key: "Q".into(),
            })
        );
        assert_eq!(
            parse_widget_deep_link("devlauncher://run?feature=codexremote"),
            Some(WidgetDeepLinkAction::CodexRemote)
        );
        assert_eq!(
            parse_widget_deep_link("devlauncher://run?feature=codexshared"),
            Some(WidgetDeepLinkAction::CodexShared)
        );
        assert_eq!(
            parse_widget_deep_link("devlauncher://run?feature=projectcanvas"),
            None
        );
        assert_eq!(
            parse_widget_deep_link("devlauncher://run?feature=keyboard"),
            None
        );
    }
}

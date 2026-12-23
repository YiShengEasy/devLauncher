use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

// -----------------------------------------------
// ID Generator
// -----------------------------------------------

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

pub fn generate_id() -> String {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let count = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{:x}{:x}", ts, count)
}

// -----------------------------------------------
// Config Data Structures
// -----------------------------------------------

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Action {
    App {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        target: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        args: Option<Vec<String>>,
    },
    Folder {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        target: String,
        #[serde(
            rename = "openWith",
            alias = "open_with",
            skip_serializing_if = "Option::is_none"
        )]
        open_with: Option<String>,
        #[serde(
            rename = "customOpener",
            alias = "custom_opener",
            skip_serializing_if = "Option::is_none"
        )]
        custom_opener: Option<String>,
        #[serde(
            rename = "customOpenerArgs",
            alias = "custom_opener_args",
            skip_serializing_if = "Option::is_none"
        )]
        custom_opener_args: Option<String>,
    },
    File {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        target: String,
    },
    Url {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        target: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        username: Option<String>,
        /// Password is stored in OS keychain, NOT here. This flag just marks that one exists.
        #[serde(
            rename = "hasPassword",
            alias = "has_password",
            skip_serializing_if = "Option::is_none"
        )]
        has_password: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        autofill: Option<bool>,
        #[serde(
            rename = "autoSubmit",
            alias = "auto_submit",
            skip_serializing_if = "Option::is_none"
        )]
        auto_submit: Option<bool>,
        #[serde(
            rename = "usernameSelector",
            alias = "username_selector",
            skip_serializing_if = "Option::is_none"
        )]
        username_selector: Option<String>,
        #[serde(
            rename = "passwordSelector",
            alias = "password_selector",
            skip_serializing_if = "Option::is_none"
        )]
        password_selector: Option<String>,
    },
    Ssh {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        host: String,
        user: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        port: Option<u16>,
        #[serde(skip_serializing_if = "Option::is_none")]
        identity: Option<String>,
        /// Password is stored in OS keychain, NOT here. This flag just marks that one exists.
        #[serde(skip_serializing_if = "Option::is_none")]
        has_password: Option<bool>,
        /// Preferred terminal for launching the SSH session.
        #[serde(skip_serializing_if = "Option::is_none")]
        terminal: Option<String>,
    },
    Script {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        shell: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        content: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        file: Option<String>,
    },
    #[serde(rename = "project_task")]
    ProjectTask {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        #[serde(rename = "projectId", alias = "project_id")]
        project_id: String,
        provider: String,
        #[serde(rename = "sourceKey", alias = "source_key")]
        source_key: String,
        file: String,
        #[serde(rename = "taskName", alias = "task_name")]
        task_name: String,
    },
    System {
        name: String,
        command: String,
    },
    Builtin {
        name: String,
        feature: String,
    },
    Plugin {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        #[serde(rename = "pluginId", alias = "plugin_id")]
        plugin_id: String,
        #[serde(rename = "actionId", alias = "action_id")]
        action_id: String,
    },
    Workflow {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        #[serde(rename = "workflowId", alias = "workflow_id")]
        workflow_id: String,
    },
    Capability {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<String>,
        #[serde(rename = "capabilityId", alias = "capability_id")]
        capability_id: String,
        #[serde(default)]
        inputs: Map<String, Value>,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum StepCondition {
    Always,
    PreviousSuccess,
    PreviousFailed,
    Platform { platform: String },
    PathExists { path: String },
    EnvEquals { name: String, value: String },
}

impl Default for StepCondition {
    fn default() -> Self {
        Self::Always
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum CompletionRule {
    ActionResolved,
    CapabilityCompleted,
    ProcessStarted {
        stabilization_ms: u64,
        timeout_ms: u64,
    },
    ProcessExit {
        success_codes: Vec<i32>,
        timeout_ms: u64,
    },
    PortReady {
        host: String,
        port: u16,
        interval_ms: u64,
        timeout_ms: u64,
    },
    Timer {
        duration_ms: u64,
    },
    Manual {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timeout_ms: Option<u64>,
    },
    WindowReady {
        title_contains: String,
        timeout_ms: u64,
    },
    UrlReady {
        url_pattern: String,
        timeout_ms: u64,
    },
    ConnectionReady {
        timeout_ms: u64,
    },
}

impl Default for CompletionRule {
    fn default() -> Self {
        Self::ActionResolved
    }
}

fn default_true() -> bool {
    true
}

fn default_failure_policy() -> String {
    "stop".to_string()
}

fn default_retry_max_attempts() -> u32 {
    1
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRetryPolicy {
    #[serde(default = "default_retry_max_attempts")]
    pub max_attempts: u32,
    #[serde(default)]
    pub delay_ms: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStep {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub action: Action,
    #[serde(default)]
    pub condition: StepCondition,
    #[serde(default)]
    pub completion: CompletionRule,
    #[serde(default)]
    pub delay_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<WorkflowRetryPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_failure: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSchedule {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_schedule_mode")]
    pub mode: String,
    #[serde(default = "default_schedule_interval_minutes")]
    pub interval_minutes: u64,
    #[serde(default = "default_schedule_daily_time")]
    pub daily_time: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowConfigFile {
    pub id: String,
    pub name: String,
    pub path: String,
}

fn default_schedule_mode() -> String {
    "interval".into()
}

fn default_schedule_interval_minutes() -> u64 {
    60
}

fn default_schedule_daily_time() -> String {
    "09:00".into()
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDefinition {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_failure_policy")]
    pub failure_policy: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<WorkflowSchedule>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config_files: Vec<WorkflowConfigFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_config_id: Option<String>,
    #[serde(default)]
    pub steps: Vec<WorkflowStep>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Page {
    pub name: String,
    pub keys: HashMap<String, Action>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub shortcuts: HashMap<String, BindingShortcut>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct BindingShortcut {
    pub scope: ShortcutScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modifier: Option<ShortcutModifier>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ShortcutScope {
    Keyboard,
    Global,
    App,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ShortcutModifier {
    Ctrl,
    CmdOption,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum IconSkin {
    Classic,
    #[default]
    #[serde(other)]
    Minimal,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum KeyboardSkin {
    Silver,
    Graphite,
    #[default]
    #[serde(other)]
    Original,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum KeyboardScene {
    Auto,
    Ink,
    Town,
    Cat,
    Orbit,
    #[default]
    #[serde(other)]
    Off,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ThemeConfig {
    #[serde(default = "default_bg_color")]
    pub bg_color: String,
    #[serde(default = "default_bg_opacity")]
    pub bg_opacity: f64,
    #[serde(default = "default_blur_radius")]
    pub blur_radius: f64,
    #[serde(default = "default_border_color")]
    pub border_color: String,
    #[serde(default = "default_key_bg_opacity")]
    pub key_bg_opacity: f64,
    #[serde(default = "default_show_key_labels")]
    pub show_key_labels: bool,
    #[serde(default)]
    pub icon_skin: IconSkin,
    #[serde(default)]
    pub keyboard_skin: KeyboardSkin,
    #[serde(default)]
    pub keyboard_scene: KeyboardScene,
    #[serde(default = "default_scene_opacity")]
    pub scene_opacity: u8,
    #[serde(default = "default_scene_speed")]
    pub scene_speed: u8,
    #[serde(default = "default_scene_interaction")]
    pub scene_interaction: bool,
    #[serde(default = "default_keycap_opacity")]
    pub keycap_opacity: u8,
    #[serde(default = "default_keyboard_scale")]
    pub keyboard_scale: u16,
}

fn default_bg_color() -> String {
    "#10121f".to_string()
}
fn default_bg_opacity() -> f64 {
    0.82
}
fn default_blur_radius() -> f64 {
    32.0
}
fn default_border_color() -> String {
    "#ffffff1a".to_string()
}
fn default_key_bg_opacity() -> f64 {
    0.04
}
fn default_keycap_opacity() -> u8 {
    88
}
fn default_scene_opacity() -> u8 {
    65
}
fn default_scene_speed() -> u8 {
    100
}
fn default_scene_interaction() -> bool {
    true
}
fn default_keyboard_scale() -> u16 {
    100
}
fn default_show_key_labels() -> bool {
    true
}

impl Default for ThemeConfig {
    fn default() -> Self {
        Self {
            bg_color: default_bg_color(),
            bg_opacity: default_bg_opacity(),
            blur_radius: default_blur_radius(),
            border_color: default_border_color(),
            key_bg_opacity: default_key_bg_opacity(),
            show_key_labels: default_show_key_labels(),
            icon_skin: IconSkin::default(),
            keyboard_skin: KeyboardSkin::default(),
            keyboard_scene: KeyboardScene::default(),
            scene_opacity: default_scene_opacity(),
            scene_speed: default_scene_speed(),
            scene_interaction: default_scene_interaction(),
            keycap_opacity: default_keycap_opacity(),
            keyboard_scale: default_keyboard_scale(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PetCodexConfig {
    #[serde(default)]
    pub enabled: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct PetMenuConfig {
    #[serde(default, rename = "customActions")]
    pub custom_actions: Vec<Option<Action>>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct PetConfig {
    #[serde(default)]
    pub codex: PetCodexConfig,
    #[serde(default)]
    pub menu: PetMenuConfig,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct WidgetShortcut {
    #[serde(rename = "pageIndex")]
    pub page_index: usize,
    #[serde(rename = "keyId")]
    pub key_id: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct WidgetConfig {
    #[serde(default)]
    pub shortcuts: Vec<WidgetShortcut>,
}

impl Default for PetCodexConfig {
    fn default() -> Self {
        Self { enabled: false }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct KeyboardConfig {
    #[serde(default = "default_true", rename = "macCtrlShortcuts")]
    pub mac_ctrl_shortcuts: bool,
    #[serde(default = "default_schema_version", rename = "schemaVersion")]
    pub schema_version: u32,
    #[serde(default)]
    pub revision: u64,
    pub pages: Vec<Page>,
    #[serde(default)]
    pub workflows: Vec<WorkflowDefinition>,
    #[serde(default)]
    pub theme: ThemeConfig,
    #[serde(default)]
    pub pet: PetConfig,
    #[serde(default)]
    pub widget: WidgetConfig,
}

fn default_schema_version() -> u32 {
    1
}

// -----------------------------------------------
// Clipboard Entry
// -----------------------------------------------

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ClipboardEntry {
    Files {
        id: String,
        paths: Vec<String>,
    },
    Text {
        id: String,
        content: String,
    },
    Image {
        id: String,
        data: String, // base64 JPEG (volatile, for API)
        width: u32,
        height: u32,
    },
}

impl ClipboardEntry {
    pub fn id(&self) -> &str {
        match self {
            ClipboardEntry::Files { id, .. } => id,
            ClipboardEntry::Text { id, .. } => id,
            ClipboardEntry::Image { id, .. } => id,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Action, IconSkin, KeyboardConfig, KeyboardSkin, ThemeConfig};

    #[test]
    fn keyboard_scene_round_trip_and_safe_default() {
        for yaml in ["{}", "keyboardScene: unknown"] {
            let theme: ThemeConfig = serde_yaml::from_str(yaml).unwrap();
            assert_eq!(theme.keyboard_scene, super::KeyboardScene::Off);
            assert_eq!(theme.scene_opacity, 65);
            assert_eq!(theme.scene_speed, 100);
            assert!(theme.scene_interaction);
        }
        for name in ["auto", "ink", "town", "cat", "orbit", "off"] {
            let yaml = format!("keyboardScene: {name}\nsceneOpacity: 50\nsceneSpeed: 75\nsceneInteraction: false");
            let theme: ThemeConfig = serde_yaml::from_str(&yaml).unwrap();
            let saved = serde_json::to_value(theme).unwrap();
            assert_eq!(saved["keyboardScene"], name);
            assert_eq!(saved["sceneOpacity"], 50);
            assert_eq!(saved["sceneSpeed"], 75);
            assert_eq!(saved["sceneInteraction"], false);
        }
    }

    #[test]
    fn keyboard_skin_preserves_legacy_defaults_and_round_trips_keycap_settings() {
        for yaml in ["{}", "keyboardSkin: unknown"] {
            let theme: ThemeConfig = serde_yaml::from_str(yaml).unwrap();
            assert_eq!(theme.keyboard_skin, KeyboardSkin::Original);
            assert_eq!(theme.keycap_opacity, 88);
        }
        for (name, skin) in [
            ("original", KeyboardSkin::Original),
            ("silver", KeyboardSkin::Silver),
            ("graphite", KeyboardSkin::Graphite),
        ] {
            let yaml = format!(
                "keyboardSkin: {name}\nkeycapOpacity: 79\niconSkin: classic\nbgOpacity: 0.7"
            );
            let theme: ThemeConfig = serde_yaml::from_str(&yaml).unwrap();
            let saved = serde_yaml::to_string(&theme).unwrap();
            let restored: ThemeConfig = serde_yaml::from_str(&saved).unwrap();
            assert_eq!(restored.keyboard_skin, skin);
            assert_eq!(restored.keycap_opacity, 79);
            assert_eq!(restored.icon_skin, IconSkin::Classic);
            assert_eq!(restored.bg_opacity, 0.7);
        }
    }

    #[test]
    fn preserves_plugin_actions_in_yaml_config() {
        let yaml = r#"
pages:
  - name: 默认
    keys:
      Q:
        type: plugin
        name: Open Hello WebView
        pluginId: devlauncher.examples.hello
        actionId: open
"#;

        let config: KeyboardConfig = serde_yaml::from_str(yaml).expect("plugin config should load");
        let action = config.pages[0]
            .keys
            .get("Q")
            .expect("Q binding should exist");

        match action {
            Action::Plugin {
                name,
                plugin_id,
                action_id,
                ..
            } => {
                assert_eq!(name, "Open Hello WebView");
                assert_eq!(plugin_id, "devlauncher.examples.hello");
                assert_eq!(action_id, "open");
            }
            other => panic!("expected plugin action, got {other:?}"),
        }

        let saved = serde_yaml::to_string(&config).expect("plugin config should save");
        assert!(saved.contains("type: plugin"));
        assert!(saved.contains("pluginId: devlauncher.examples.hello"));
        assert!(saved.contains("actionId: open"));
    }

    #[test]
    fn loads_legacy_workflows_and_preserves_retry_policy() {
        let yaml = r#"
pages: []
workflows:
  - id: workflow-legacy
    name: Legacy
    steps:
      - id: step-legacy
        name: Legacy step
        action:
          type: script
          name: Legacy step
          shell: terminal
          content: exit 0
  - id: workflow-retry
    name: Retry
    steps:
      - id: step-retry
        name: Retry step
        action:
          type: script
          name: Retry step
          shell: terminal
          content: exit 1
        retry:
          maxAttempts: 3
          delayMs: 1500
"#;

        let config: KeyboardConfig = serde_yaml::from_str(yaml).expect("workflow config");
        assert!(config.workflows[0].steps[0].retry.is_none());
        let retry = config.workflows[1].steps[0]
            .retry
            .as_ref()
            .expect("retry policy");
        assert_eq!(retry.max_attempts, 3);
        assert_eq!(retry.delay_ms, 1500);

        let saved = serde_yaml::to_string(&config).expect("workflow config should save");
        assert!(saved.contains("maxAttempts: 3"));
        assert!(saved.contains("delayMs: 1500"));
    }

    #[test]
    fn preserves_workflow_launch_config_selection() {
        let yaml = r#"
pages: []
workflows:
  - id: workflow-config
    name: Configurable
    defaultConfigId: config-dev
    configFiles:
      - id: config-dev
        name: dev.yaml
        path: /project/dev.yaml
    steps: []
"#;

        let config: KeyboardConfig = serde_yaml::from_str(yaml).expect("workflow config");
        let workflow = &config.workflows[0];
        assert_eq!(workflow.default_config_id.as_deref(), Some("config-dev"));
        assert_eq!(workflow.config_files[0].path, "/project/dev.yaml");

        let saved = serde_yaml::to_string(&config).expect("workflow config should save");
        assert!(saved.contains("defaultConfigId: config-dev"));
        assert!(saved.contains("path: /project/dev.yaml"));
    }
}

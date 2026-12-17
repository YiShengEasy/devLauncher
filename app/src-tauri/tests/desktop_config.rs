use app_lib::config::{lock_config, read_config_from_path, save_edits};
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn cli_workflow_then_stale_desktop_theme_survive_a_reload() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("keyboard.yaml");
    let base = read_config_from_path(&path).unwrap();
    let mut cli = Command::new(env!("CARGO_BIN_EXE_devlauncherctl"))
        .arg("apply")
        .env("DEVLAUNCHER_CONFIG_PATH", &path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let change = json!({"expectedRevision":0,"workflow":{
        "id":"api","name":"API","steps":[{"id":"check","name":"check",
        "action":{"type":"script","name":"check","shell":"terminal","content":"exit 0"}}]
    }});
    cli.stdin
        .take()
        .unwrap()
        .write_all(change.to_string().as_bytes())
        .unwrap();
    let output = cli.wait_with_output().unwrap();
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["revision"], 1);
    let mut desired = base.clone();
    desired.theme.bg_color = "#304050".into();
    let saved = save_edits(&path, &base, &desired).unwrap();
    let read = read_config_from_path(&path).unwrap();
    assert_eq!(read.revision, 2);
    assert_eq!(saved.theme.bg_color, read.theme.bg_color);
    assert_eq!(read.theme.bg_color, "#304050");
    assert_eq!(read.workflows[0].id, "api");
}

#[test]
fn orphaned_modern_marker_is_recovered_and_legacy_owner_is_respected() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("keyboard.yaml");
    let marker = path.with_extension("yaml.lock");
    let guard = lock_config(&path).unwrap();
    let content = std::fs::read(&marker).unwrap();
    drop(guard);
    std::fs::write(&marker, content).unwrap();
    drop(lock_config(&path).unwrap());
    std::fs::write(&marker, []).unwrap();
    assert!(lock_config(&path).is_err());
    assert!(marker.is_file());
}

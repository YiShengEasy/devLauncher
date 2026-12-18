//! macOS native integration check. Build devlauncherctl and this example together:
//! cargo build --offline --bin devlauncherctl --example operations_smoke
//! target/debug/examples/operations_smoke
//!
//! Pass --tool-windows to test first open and reuse with isolated blank webviews.
//! Run without flags for the project smoke test.
//! Use the exact app modules without running the normal desktop setup. In
//! particular, do not install single-instance hooks, shortcuts, widget sync,
//! clipboard observers, webviews or the workflow scheduler.

#[cfg(all(target_os = "macos", not(test)))]
include!("../src/lib.rs");

#[cfg(all(target_os = "macos", not(test)))]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    operations::local::dispatch();
    smoke::run()
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("The local launch smoke test requires macOS.");
}

#[cfg(all(target_os = "macos", not(test)))]
mod smoke {
    use crate::{builtins::terminal, operations, operations_control, workflow};
    use serde_json::{json, Value};
    use std::{
        env, fs,
        net::{Ipv4Addr, TcpListener, TcpStream},
        path::{Path, PathBuf},
        process::Stdio,
        sync::mpsc,
        time::Duration,
    };
    use tauri::{AppHandle, Manager};
    use tokio::{
        io::AsyncWriteExt,
        time::{sleep, timeout},
    };

    type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
    const PROJECT: &str = "smoke";
    const PLAN: &str = "local";

    // lib.rs already embeds the app's Info.plist. A second generate_context!
    // would embed it twice. This host has no windows, assets or IPC grants.
    use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
    struct EmptyAssets;
    impl tauri::Assets<tauri::Wry> for EmptyAssets {
        fn get(&self, _: &AssetKey) -> Option<std::borrow::Cow<'_, [u8]>> {
            None
        }
        fn iter(&self) -> Box<AssetsIter<'_>> {
            Box::new(std::iter::empty())
        }
        fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
            Box::new(std::iter::empty())
        }
    }
    // Each fixture has a hard deadline even if the host itself is interrupted.
    fn fixture_server() -> std::io::Result<()> {
        use std::io::{Read, Write};
        if Path::new("fail").exists() {
            std::process::exit(17);
        }
        let port = env::args().nth(2).unwrap().parse::<u16>().unwrap();
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
        server.set_nonblocking(true)?;
        fs::write("pid", std::process::id().to_string())?;
        let parent = unsafe { libc::getppid() };
        let start = std::time::Instant::now();
        while start.elapsed().as_secs() < 60 && unsafe { libc::getppid() } == parent {
            match server.accept() {
                Ok((mut stream, _)) => {
                    stream.set_read_timeout(Some(Duration::from_secs(1)))?;
                    let mut buf = [0; 1024];
                    if let Ok(1..) = stream.read(&mut buf) {
                        let status = if buf.starts_with(b"GET /health ") {
                            "200 OK"
                        } else {
                            "404 Not Found"
                        };
                        let _ = write!(stream, "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 11\r\n\r\n{{\"ok\":true}}");
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(15))
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    fn check(ok: bool, message: &str) -> Result<()> {
        if ok {
            Ok(())
        } else {
            Err(message.to_owned().into())
        }
    }

    async fn install(app: &AppHandle, home: &Path, ports: [u16; 2]) -> Result<u64> {
        let root = home.join("fixture project");
        let catalog = home.join("profiles.local.json");
        let mut entries = vec![];
        let mut services = vec![];
        for (i, name) in ["ui", "api"].iter().enumerate() {
            let dir = root.join(name);
            fs::create_dir_all(&dir)?;
            entries.push(json!({
                "name": name, "cwd": name, "port": ports[i], "timeout": 5,
                "command": [env::current_exe()?, "--fixture-server", ports[i].to_string()],
                "health": {"path": "/health", "expect": {"ok": true}}
            }));
            services.push(json!({
                "id": name, "name": name, "port": ports[i], "url": "",
                "health": {"protocol": "http", "path": "/health", "expectedStatus": 200, "timeoutMs": 1000},
                "launch": {"planId": PLAN, "stepId": format!("local-{}", i+1), "worktree": dir}
            }));
        }
        fs::write(
            &catalog,
            serde_json::to_vec(&json!({"projects": {
                "smoke": {"root":root, "plans":{"local":{"services":entries}}}
            }}))?,
        )?;
        let parsed = operations::local::local_launch_catalog(Some(catalog.display().to_string()))?;
        let parsed = serde_json::to_value(parsed)?;
        let target = json!({
            "type":"local", "profile":PROJECT, "plan":PLAN, "catalog":catalog,
            "digest":parsed[0]["digest"]
        });
        let desktop = serde_json::from_value(json!({"revision":0,"projects":[{
            "id":PROJECT, "name":"Smoke", "group":"Smoke", "color":"blue", "favorite":false,
            "localDirectory":root, "ports":[], "services":services, "defaultPlanId":PLAN,
            "launchPlans":[{"id":PLAN, "name":"Local", "target":target}]
        }]}))?;
        Ok(operations::operations_save(app.clone(), desktop)
            .await?
            .revision)
    }

    // Exercise the shipped stdio plugin, CLI and loopback control endpoint.
    async fn mcp(app: &AppHandle, tool: &str, args: Value) -> Result<Value> {
        let ctl = env::current_exe()?
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("devlauncherctl");
        check(
            ctl.is_file(),
            "Build devlauncherctl before running this example",
        )?;
        let plugin = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../plugins/devlauncher-automation/mcp/devlauncher-automation-mcp.mjs");
        let mut child = tokio::process::Command::new("node")
            .arg(plugin)
            .env("DEVLAUNCHER_CTL", ctl)
            .env(
                "DEVLAUNCHER_CONFIG_PATH",
                app.path().app_data_dir()?.join("keyboard.yaml"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let req = json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":format!("devlauncher_{tool}"),"arguments":args}});
        child
            .stdin
            .take()
            .unwrap()
            .write_all(format!("{req}\n").as_bytes())
            .await?;
        let output = timeout(Duration::from_secs(14), child.wait_with_output()).await??;
        check(output.status.success(), "MCP child exited with an error")?;
        let reply: Value = serde_json::from_slice(&output.stdout)?;
        let result = &reply["result"]["structuredContent"];
        if result["ok"] != true {
            return Err(format!("{tool} failed: {}", result["code"]).into());
        }
        Ok(result["data"].clone())
    }

    async fn wait_run(app: &AppHandle, id: &str, expected: &str) -> Result<Value> {
        timeout(Duration::from_secs(15), async {
            loop {
                let state = operations::control_status(app.clone(), PROJECT.into()).await?;
                let attempt = &state["latestAttempt"];
                if attempt["runId"] == id
                    && matches!(
                        attempt["status"].as_str(),
                        Some("failed" | "cancelled" | "succeeded")
                    )
                {
                    if attempt["status"] != expected {
                        let run = workflow::get_workflow_run(app.clone(), id.into(), app.state())?;
                        return Err(format!(
                            "unexpected result for fixture {id}: {:?}",
                            run.message
                        )
                        .into());
                    }
                    return Ok(state);
                }
                sleep(Duration::from_millis(150)).await;
            }
        })
        .await?
    }

    async fn healthy(app: &AppHandle, id: &str) -> Result<()> {
        let status = wait_run(app, id, "succeeded").await?;
        let services = status["services"].as_array().ok_or("missing probes")?;
        check(
            status["readiness"] == "ready"
                && services.len() == 2
                && services.iter().all(|s| {
                    s["owner"] == "worktree" && s["statusCode"] == 200 && s["healthy"] == true
                }),
            "expected two healthy, owned HTTP services",
        )
    }

    async fn drained(ports: [u16; 2]) -> Result<()> {
        timeout(Duration::from_secs(4), async {
            while ports
                .iter()
                .any(|&p| TcpStream::connect((Ipv4Addr::LOCALHOST, p)).is_ok())
            {
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await?;
        Ok(())
    }

    async fn fail_second(app: &AppHandle, args: &Value) -> Result<String> {
        let attempt = mcp(app, "prepare_operations_project", args.clone()).await?;
        let failed = attempt["runId"].as_str().ok_or("prepare missing run id")?;
        wait_run(app, failed, "failed").await?;
        let partial = mcp(app, "get_operations_status", json!({"projectId":PROJECT})).await?;
        let checks = partial["services"]
            .as_array()
            .ok_or("missing service results")?;
        check(
            partial["activeRunId"] == failed
                && partial["latestAttempt"]["status"] == "failed"
                && partial["activeSessions"].as_u64().unwrap_or(0) >= 1
                && partial["readiness"] != "ready"
                && checks.iter().any(|s| {
                    s["serviceId"] == "ui" && s["healthy"] == true && s["owner"] == "worktree"
                })
                && checks
                    .iter()
                    .any(|s| s["serviceId"] == "api" && s["healthy"] == false),
            &format!("incorrect surviving service state: {partial}"),
        )?;
        Ok(failed.to_string())
    }

    async fn exercise(app: &AppHandle, home: &Path, ports: [u16; 2], revision: u64) -> Result<()> {
        let args = json!({"projectId":PROJECT, "planId":PLAN, "expectedRevision":revision});
        let first = operations::operations_start(
            app.clone(),
            PROJECT.into(),
            Some(PLAN.into()),
            Some(revision),
        )
        .await?;
        healthy(app, &first.id).await?;
        let reused = mcp(app, "prepare_operations_project", args.clone()).await?;
        check(
            reused["runId"] == first.id,
            "prepare started a duplicate instance",
        )?;
        println!(
            "PASS native start + two HTTP 200 probes + MCP prepare reused {}",
            first.id
        );
        let restarted = mcp(app, "restart_operations_project", args.clone()).await?;
        let next = restarted["runId"]
            .as_str()
            .ok_or("restart missing run id")?;
        check(next != first.id, "restart returned the old run")?;
        healthy(app, next).await?;
        let stale_stop = operations::operations_stop(
            app.clone(),
            PROJECT.into(),
            Some(first.id.clone()),
            Some(revision),
        )
        .await;
        let stale_restart = operations::operations_restart(
            app.clone(),
            PROJECT.into(),
            None,
            Some(first.id.clone()),
            Some(revision),
        )
        .await;
        check(
            stale_stop.is_err() && stale_restart.is_err(),
            "an outdated run was allowed to target its replacement",
        )?;
        healthy(app, next).await?;
        println!("PASS stale stop and restart preserved the replacement instance");
        let stop = json!({"projectId":PROJECT, "expectedRevision":revision});
        mcp(app, "stop_operations_project", stop.clone()).await?;
        drained(ports).await?;
        println!("PASS MCP restart {next} + stop released both ports");

        // Hold the same port in an unrelated worktree. A failed preflight and
        // subsequent project stop must leave the external listener alone.
        let external = TcpListener::bind((Ipv4Addr::LOCALHOST, ports[0]))?;
        let blocked = operations::operations_prepare_environment(
            app.clone(),
            PROJECT.into(),
            PLAN.into(),
            revision,
        )
        .await;
        check(blocked.is_err(), "foreign listener bypassed preflight")?;
        mcp(app, "stop_operations_project", stop.clone()).await?;
        TcpStream::connect((Ipv4Addr::LOCALHOST, ports[0]))?;
        drop(external);
        println!("PASS port conflict rejected and external listener preserved");

        let fail = home.join("fixture project/api/fail");
        fs::write(&fail, b"fixture")?;
        let partial = fail_second(app, &args).await?;
        mcp(app, "stop_operations_project", stop).await?;
        drained(ports).await?;
        println!("PASS partial failure {partial} + MCP showed and stopped the surviving UI");
        let failed = fail_second(app, &args).await?;
        let activity =
            serde_json::to_value(operations::operations_island_activity(app.clone()).await?)?;
        check(
            activity[0]["projectId"] == PROJECT
                && activity[0]["running"] == true
                && activity[0]["failedRunId"] == failed,
            "island lost the active service or the failed run",
        )?;
        let pid_file = home.join("fixture project/ui/pid");
        let survivor = fs::read_to_string(&pid_file)?;
        let diagnostic = mcp(
            app,
            "get_run_diagnostics",
            json!({"projectId":PROJECT,"failedOnly":true}),
        )
        .await?;
        check(
            diagnostic["runId"] == failed
                && diagnostic["steps"][2]["stepId"] == "local-2"
                && diagnostic["steps"][2]["failure"]["code"] == "PROCESS_EXIT"
                && diagnostic["steps"][2]["failure"]["exitCode"] == 17
                && !diagnostic
                    .to_string()
                    .contains(&home.to_string_lossy().to_string()),
            &format!(
                "expected sanitized exit 17 for the second service, got {}",
                diagnostic["steps"][2]["failure"]
            ),
        )?;
        println!(
            "PASS failure {failed} + MCP diagnostics {}",
            diagnostic["steps"][2]["failure"]
        );
        fs::remove_file(fail)?;
        let repaired =
            operations::operations_reverify(app.clone(), PROJECT.into(), failed.clone(), revision)
                .await?;
        healthy(app, &repaired.id).await?;
        let activity =
            serde_json::to_value(operations::operations_island_activity(app.clone()).await?)?;
        check(
            activity[0]["projectId"] == PROJECT
                && activity[0]["running"] == true
                && activity[0]["failedRunId"].is_null(),
            "island retained the failure after successful reverify",
        )?;
        println!("PASS island followed partial failure and recovery without stale alerts");
        let recovered = mcp(app, "get_run_diagnostics", json!({"runId":repaired.id})).await?;
        check(
            recovered["steps"][0]["reused"] == true
                && recovered["steps"][2]["reused"] == false
                && recovered["steps"][2]["status"] == "succeeded"
                && fs::read_to_string(pid_file)? == survivor,
            "reverify did not recover the API in place",
        )?;
        let previous = mcp(
            app,
            "get_run_diagnostics",
            json!({"projectId":PROJECT,"failedOnly":true}),
        )
        .await?;
        check(
            previous == diagnostic,
            "reverify changed previous failure evidence",
        )?;
        let history = operations::operations_project_history(app.clone(), PROJECT.into()).await?;
        check(
            history.first().is_some_and(|r| r.id == repaired.id)
                && history.iter().any(|r| r.id == failed),
            "project history lost the failure or latest recovery",
        )?;
        let status = mcp(app, "get_operations_status", json!({"projectId":PROJECT})).await?;
        check(
            status["readiness"] == "ready" && status["latestAttempt"]["runId"] == repaired.id,
            "latest attempt mismatch after repair",
        )?;
        println!(
            "PASS reverify {} + same UI PID + recovered API + retained failure + MCP ready",
            repaired.id
        );
        Ok(())
    }

    async fn smoke(app: &AppHandle, home: &Path) -> Result<()> {
        let a = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let b = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let ports = [a.local_addr()?.port(), b.local_addr()?.port()];
        let revision = install(app, home, ports).await?;
        drop((a, b));
        let result = timeout(
            Duration::from_secs(48),
            exercise(app, home, ports, revision),
        )
        .await;
        let stop = operations::operations_stop(app.clone(), PROJECT.into(), None, None).await;
        drained(ports).await?;
        stop?;
        println!("PASS final stop released both ports");
        result??;
        check(
            operations::operations_island_activity(app.clone())
                .await?
                .is_empty(),
            "island retained a stopped project",
        )?;
        Ok(())
    }

    fn check_pinned(win: &tauri::WebviewWindow) -> Result<()> {
        use crate::main_window_control::{ns_window, run_on_main_thread_sync};
        use objc2_app_kit::NSWindowCollectionBehavior as Behavior;

        check(win.is_always_on_top()?, "window did not restore pin")?;
        run_on_main_thread_sync(win, |win| {
            let flags =
                Behavior::CanJoinAllSpaces | Behavior::FullScreenAuxiliary | Behavior::Stationary;
            if !ns_window(win)?.collectionBehavior().contains(flags) {
                return Err(format!("{} missing pinned space behavior", win.label()));
            }
            Ok(())
        })?;
        Ok(())
    }

    fn check_windows(app: &AppHandle) -> Result<()> {
        use crate::builtins::*;
        type Toggle = fn(AppHandle) -> std::result::Result<(), String>;
        let tools: [(&str, Toggle); 6] = [
            ("json-helper", json::toggle_json_helper_window),
            ("quickmemory", quickmemory::toggle_quickmemory_window),
            ("screenshotai", screenshotai::toggle_screenshotai_window),
            ("remotedesk", remotedesk::toggle_remotedesk_window),
            ("totp", totp::toggle_totp_window),
            ("terminal", terminal::toggle_terminal_window),
        ];
        // Match async IPC with a previously pinned token window on first creation.
        check(
            objc2::MainThreadMarker::new().is_none(),
            "expected worker thread",
        )?;
        let dir = app.path().app_data_dir()?;
        fs::create_dir_all(&dir)?;
        fs::write(
            dir.join("window-pin-states.json"),
            r#"{"windows":{"totp":true}}"#,
        )?;
        for (label, toggle) in tools {
            check(
                app.get_webview_window(label).is_none(),
                "unexpected startup window",
            )?;
            toggle(app.clone())?;
            let win = app.get_webview_window(label).ok_or("window not created")?;
            check(win.is_visible()?, "first show failed")?;
            if label == "totp" {
                check_pinned(&win)?;
            } else {
                check(!win.is_always_on_top()?, "unexpected default pin")?;
            }
            let id = win.ns_window()? as usize;
            toggle(app.clone())?;
            check(!win.is_visible()?, "hide failed")?;
            toggle(app.clone())?;
            let reopened = app.get_webview_window(label).ok_or("window missing")?;
            check(
                reopened.is_visible()? && reopened.ns_window()? as usize == id,
                "window not reused",
            )?;
            if label == "totp" {
                check_pinned(&reopened)?;
                println!("PASS pinned token window restored on first show and reuse");
            }
            toggle(app.clone())?;
            println!("PASS lazy create, hide, reuse {label}");
        }
        Ok(())
    }

    pub fn run() -> std::result::Result<(), Box<dyn std::error::Error>> {
        if env::args().nth(1).as_deref() == Some("--fixture-server") {
            return Ok(fixture_server()?);
        }
        let temp = tempfile::Builder::new()
            .prefix("devlauncher-native-smoke-")
            .tempdir()?;
        let home = temp.path().canonicalize()?;
        // Configure paths before starting any callbacks or background threads.
        for key in ["HOME", "CFFIXED_USER_HOME", "ZDOTDIR"] {
            env::set_var(key, &home);
        }
        let id = format!("dev.launcher.smoke-{}", std::process::id());
        let expected: PathBuf = home.join("Library/Application Support").join(&id);
        let mut config = tauri::Config::default();
        config.identifier = id;
        config.app.windows.clear();
        let tools = env::args().any(|arg| arg == "--tool-windows");
        if tools {
            let actual: Value = serde_json::from_str(include_str!("../tauri.conf.json"))?;
            config.app.windows = serde_json::from_value(actual["app"]["windows"].clone())?;
            config.app.windows.retain(|window| !window.create);
        }
        let context = tauri::Context::new(
            config,
            Box::new(EmptyAssets),
            None,
            None,
            tauri::PackageInfo {
                name: "operations-smoke".into(),
                version: env!("CARGO_PKG_VERSION").parse()?,
                authors: "DevLauncher",
                description: "Isolated operations smoke test",
                crate_name: "operations_smoke",
            },
            tauri::Pattern::Brownfield,
            tauri::runtime_authority!(Default::default(), Default::default()),
            None,
        );
        let (tx, rx) = mpsc::channel();
        let mut app = tauri::Builder::default()
            .manage(workflow::WorkflowEngineState::default())
            .manage(operations::OperationsState::default())
            .setup(move |app| {
                if app.path().app_data_dir()? != expected || expected.exists() {
                    return Err("refusing to use an existing or non-isolated data directory".into());
                }
                terminal::setup(app);
                operations_control::setup(app.handle())?;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let result = if tools {
                        check_windows(&handle)
                    } else {
                        smoke(&handle, &home).await
                    };
                    let code = i32::from(result.is_err());
                    operations_control::cleanup(&handle);
                    let _ = tx.send(result);
                    handle.exit(code);
                });
                Ok(())
            })
            .build(context)?;
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        let exit = app.run_return(|_, _| {});
        rx.recv_timeout(Duration::from_secs(1))?
            .map_err(|e| e.to_string())?;
        if exit != 0 {
            return Err(format!("unexpected exit code {exit}").into());
        }
        Ok(())
    }
}

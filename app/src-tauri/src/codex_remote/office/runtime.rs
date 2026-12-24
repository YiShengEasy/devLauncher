use super::*;
use std::io::Write;
fn arg(name: &str) -> Option<String> {
    std::env::args().skip_while(|a| a != name).nth(1)
}
pub(crate) fn run() {
    let result = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .map_err(|e| e.to_string())
        .and_then(|runtime| runtime.block_on(start()));
    if let Err(message) = result {
        println!("{}", json!({"type":"error","message":message}));
        std::process::exit(1)
    }
}
pub(in crate::codex_remote) fn directory() -> Result<PathBuf, String> {
    #[cfg(windows)]
    let root = PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("找不到用户目录")?);
    #[cfg(not(windows))]
    let root = PathBuf::from(std::env::var_os("HOME").ok_or("找不到用户目录")?)
        .join("Library/Application Support");
    Ok(root.join("DevLauncher/codex-remote-public"))
}
async fn start() -> Result<(), String> {
    #[cfg(all(target_os = "macos", debug_assertions))]
    if std::env::args().nth(1).as_deref() == Some("--office-migrate") {
        let home = PathBuf::from(std::env::var_os("HOME").ok_or("找不到用户目录")?);
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../codex-remote")
            .canonicalize()
            .map_err(|_| "缺少远程办公资源")?;
        return super::super::background::configure(&home, &base, "migrate").await;
    }
    let agent = std::env::args().nth(1).as_deref() == Some("--office-agent");
    let bg = agent || std::env::args().any(|arg| arg == "--background");
    let computer = std::env::args().any(|arg| arg == "--desktop-only");
    if bg {
        let cfg = super::super::server::current().ok_or(super::super::server::UNCONFIGURED)?;
        if !agent
            && std::env::var("DEVLAUNCHER_SERVER_PROFILE").as_deref() != Ok(cfg.profile.as_str())
        {
            return Err("服务器配置已变更，请重启应用".into());
        }
    }
    if computer && !bg {
        return Err("请开启设备组后台".into());
    }
    let dir = directory()?;
    #[cfg(unix)]
    unsafe {
        libc::umask(0o077);
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let listener = if agent {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        let sock = dir.join("control.sock");
        let meta = dir.symlink_metadata().map_err(|e| e.to_string())?;
        if !meta.is_dir() || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::getuid() } {
            return Err("后台目录权限异常".into());
        }
        if let Ok(m) = sock.symlink_metadata() {
            if !m.file_type().is_socket()
                || m.uid() != meta.uid()
                || tokio::net::UnixStream::connect(&sock).await.is_ok()
            {
                return Err("后台服务已运行或控制路径不可用".into());
            }
            std::fs::remove_file(&sock).map_err(|e| e.to_string())?;
        }
        Some(tokio::net::UnixListener::bind(sock).map_err(|e| e.to_string())?)
    } else {
        None
    };
    let store = if bg {
        Some(OfficeStore::open(&dir)?)
    } else {
        None
    };
    let mut data = Data::default();
    if let Some(st) = &store {
        let all = st.load_devices()?;
        for key in ["devices", "guests"] {
            if let Some(rows) = all[key].as_array() {
                data.rows.extend(rows.iter().filter(|d| valid(d)).cloned())
            }
        }
    }
    let host = arg("--listen").unwrap_or("127.0.0.1".into());
    let port = arg("--port")
        .unwrap_or("47831".into())
        .parse::<u16>()
        .map_err(|_| "端口无效")?;
    let lan = host != "127.0.0.1";
    let url = if bg {
        portal().into()
    } else if lan {
        super::super::lan::address(&host)?;
        format!("https://{host}:{port}")
    } else if let Some(input) = arg("--origin") {
        super::super::forwarded_origin(&input)?
    } else {
        format!("http://{host}:{port}")
    };
    let office = Arc::new(Office {
        #[cfg(target_os = "macos")]
        rtc: Default::default(),
        data: Mutex::new(data),
        store,
        cloud: OnceLock::new(),
        url,
        computer,
        ai: super::super::office_ai::OfficeAi::new(&dir)
            .with_codex(&arg("--codex").unwrap_or_default()),
    });
    #[cfg(target_os = "macos")]
    office.rtc.init(&office);
    if let Some(store) = &office.store {
        let saved = store
            .load_connect()
            .unwrap_or_else(|_| json!({"locked":true}));
        let _ = office.cloud.set(Cloud::start(
            saved,
            Arc::new(Hooks(Arc::downgrade(&office))),
        ));
    } else {
        let tls = if lan {
            let read = |name| {
                std::fs::read(arg(name).ok_or("需要证书和私钥")?).map_err(|_| "证书读取失败")
            };
            let identity = native_tls::Identity::from_pkcs8(&read("--cert")?, &read("--key")?)
                .map_err(|_| "证书或私钥无效")?;
            Some(tokio_native_tls::TlsAcceptor::from(
                native_tls::TlsAcceptor::new(identity).map_err(|_| "无法启动 HTTPS")?,
            ))
        } else {
            None
        };
        let socket = tokio::net::TcpListener::bind((host, port))
            .await
            .map_err(|e| e.to_string())?;
        let owner = office.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = socket.accept().await {
                let o = owner.clone();
                let tls = tls.clone();
                tokio::spawn(async move {
                    if let Some(tls) = tls {
                        if let Ok(Ok(st)) =
                            timeout(Duration::from_secs(8), tls.accept(stream)).await
                        {
                            o.serve(st, false).await
                        }
                    } else {
                        o.serve(stream, false).await
                    }
                });
            }
        });
    }
    #[cfg(target_os = "macos")]
    if let Some(listener) = listener {
        let image = super::super::background::image_id()?;
        loop {
            let (stream, _) = listener.accept().await.map_err(|e| e.to_string())?;
            if stream.peer_cred().map(|c| c.uid()).ok() != Some(unsafe { libc::getuid() }) {
                continue;
            }
            let office = office.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stream.take(12 * 1024 * 1024 + 1));
                let mut line = String::new();
                if let Ok(Ok(1..)) =
                    timeout(Duration::from_secs(10), reader.read_line(&mut line)).await
                {
                    if let Ok(packet) = serde_json::from_str::<Value>(&line) {
                        let result = match s(&packet["action"]) {
                            "desktop"
                                if packet["request"]["action"] != "status"
                                    && packet["serverProfile"]
                                        != super::super::server::current().unwrap().profile =>
                            {
                                json!({"type":"error","message":"服务器配置已变更，请先停用旧后台再启用新后台"})
                            }
                            "desktop" => {
                                let mut result = reply(&office, packet["request"].clone()).await;
                                if result["type"] == "state" {
                                    result["agentImage"] = json!(image);
                                }
                                result
                            }
                            "status" => {
                                json!({"type":"status","running":true,"native":true,"activeTasks":office.active(),"devices":office.devices().len(),"portal":office.online()})
                            }
                            _ => json!({"type":"error","message":"未知操作"}),
                        };
                        let _ = reader
                            .into_inner()
                            .into_inner()
                            .write_all(format!("{result}\n").as_bytes())
                            .await;
                    }
                }
            });
        }
    }
    pipe(office.clone()).await;
    if let Some(c) = office.cloud.get() {
        c.end_temporary().await;
        c.shutdown()
    }
    #[cfg(target_os = "macos")]
    {
        office.rtc.shutdown();
    }
    office.ai.shutdown();
    Ok(())
}
async fn reply(o: &Office, cmd: Value) -> Value {
    match o.command(cmd).await {
        Ok(v) if v["type"] == "workspace" || v["type"] == "desktopApproval" => v,
        Ok(v) => {
            let mut state = o.state();
            if let Some(extra) = v.as_object() {
                state.as_object_mut().unwrap().extend(extra.clone())
            }
            state
        }
        Err(message) => json!({"type":"error","message":message}),
    }
}
fn report(v: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}
async fn pipe(o: Arc<Office>) {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    report(&o.state());
    tick.tick().await;
    loop {
        tokio::select! {
        _=tick.tick()=>report(&o.state()),
        line=lines.next_line()=>{
        let Ok(Some(line))=line else{break};let Ok(cmd)=serde_json::from_str::<Value>(&line)else{continue};
        let id=cmd["controlId"].clone();let action=s(&cmd["action"]);
        if action=="stop"{break}
        if matches!(action,"retire"|"restart"){
        if o.active()>0||cmd["ifUnused"]==true&&!o.devices().is_empty(){report(&json!({"type":"rejected","controlId":id,"message":"请等待任务结束或退出已配对设备"}));continue}
        report(&json!({"type":"retired","controlId":id}));break
        }
        let office=o.clone();let concurrent=matches!(action,"workspace"|"connect");
        let task=async move{
        let mut v=reply(&office,cmd).await;
        if v["type"]=="workspace"{report(&v);return}
        if v["type"]=="error"{report(&json!({"type":"rejected","controlId":id,"message":v["message"]}));return}
        let mut ack=json!({"type":"ack","controlId":id});
        for key in ["routeHandoff","connectInvite"]{if let Some(item)=v.as_object_mut().unwrap().remove(key){ack[key]=item}}
        report(&v);if !id.is_null(){report(&ack)}
        };
        if concurrent{tokio::spawn(task);}else{task.await}
        }
        }
    }
}

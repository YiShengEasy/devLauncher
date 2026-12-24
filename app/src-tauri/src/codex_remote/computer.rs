// Keep the one-use handoff in the native process. Each session gets its own
// unprivileged webview, sharing the app's persistent, origin-scoped cookies.
use super::*;
use tauri::{WebviewUrl, WebviewWindowBuilder, WindowEvent};

pub(super) async fn directory(
    app: &tauri::AppHandle,
    remote: &Remote,
    request: &Request,
) -> Result<Value, String> {
    server::current().ok_or(server::UNCONFIGURED)?;
    #[cfg(target_os = "macos")]
    {
        let _ = remote;
        let home = app.path().home_dir().map_err(|err| err.to_string())?;
        background::dispatch(&home, &service_base(app)?, request)
            .await?
            .ok_or_else(|| "请先启动公网后台服务".into())
    }
    #[cfg(windows)]
    {
        let _ = app;
        windows::send(remote, request).await
    }
}

fn office_address(url: &tauri::Url, path: &str) -> bool {
    url.origin().ascii_serialization() == portal()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == path
        && url.query().is_none()
}

pub(super) fn open(app: &tauri::AppHandle, state: &mut Value, id: &str) -> Result<(), String> {
    let address = take_route_url(state, id).ok_or("请求已失效，请重新选择目标电脑")?;
    let url = tauri::Url::parse(&address).map_err(|_| "远控地址无效")?;
    let pair = address.ends_with(".pair");
    let files = address.ends_with(".files");
    let chat = address.ends_with(".chat");
    let path = if files || chat { "/" } else { "/desktop/" };
    let window = WebviewWindowBuilder::new(
        app,
        format!("office-session-{id}"),
        WebviewUrl::External(url),
    )
    .title(if pair {
        "远程办公 · 配对电脑"
    } else if files {
        "远程办公 · 文件库"
    } else if chat {
        "远程办公 · Codex"
    } else {
        "远程办公 · 远程控制"
    })
    .inner_size(
        if pair { 500. } else { 1180. },
        if pair { 520. } else { 760. },
    )
    .min_inner_size(440., 360.)
    .center()
    .on_navigation(move |url| office_address(url, path))
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .devtools(false)
    .build()
    .map_err(|_| "无法打开远程办公窗口，请从设备列表重试")?;
    let app = app.clone();
    let id = id.to_owned();
    window.on_window_event(move |event| {
        if !matches!(event, WindowEvent::Destroyed) {
            return;
        }
        let app = app.clone();
        let id = id.clone();
        tauri::async_runtime::spawn(async move {
            let request = Request::Connect {
                command: ConnectCommand::RouteClose { id },
            };
            let _ = directory(&app, &app.state::<Remote>(), &request).await;
        });
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_navigation_stays_on_the_viewer() {
        let allowed = |address| office_address(&tauri::Url::parse(address).unwrap(), "/desktop/");
        assert!(allowed(
            "https://remote.example.org/desktop/#route=example"
        ));
        assert!(allowed("https://remote.example.org/desktop/"));
        for address in [
            "https://remote.example.org/",
            "https://remote.example.org/desktop/?redirect=1",
            "https://remote.example.org:444/desktop/",
            "https://remote.example.org.example.com/desktop/",
            "https://example.com@remote.example.org/desktop/",
            "http://remote.example.org/desktop/",
            "tauri://localhost/desktop/",
        ] {
            assert!(!allowed(address));
        }
    }
}

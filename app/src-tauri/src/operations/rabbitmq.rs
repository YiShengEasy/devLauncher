use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{io::Read, net::IpAddr, time::Duration};
use zeroize::Zeroize;
use base64::Engine;

const RESPONSE_LIMIT: u64 = 2 * 1024 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target { origin: String, vhost: String, user: String }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Credentials { password: String }
impl Drop for Credentials { fn drop(&mut self) { self.password.zeroize(); } }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview { rabbitmq_version: String, cluster_name: String, queue_totals: Value }

#[derive(Serialize)]
pub struct Queue { name: String, state: String, messages: u64, messages_ready: u64, messages_unacknowledged: u64, consumers: u64, durable: bool }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Consumer { queue: String, tag: String, channel: String, ack_required: bool }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message { payload: String, payload_bytes: u64, routing_key: String, redelivered: bool, truncated: bool }

fn validate(target: &Target, credentials: &Credentials) -> Result<String, String> {
    let url = tauri::Url::parse(&target.origin).map_err(|_| "RabbitMQ 地址无效")?;
    let host = url.host_str().ok_or("RabbitMQ 地址缺少主机")?;
    if url.scheme() != "https" && !(url.scheme() == "http" && host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())) {
        return Err("远程 RabbitMQ 管理接口需要 HTTPS；本机可使用环回 HTTP".into());
    }
    if url.username() != "" || url.password().is_some() || url.query().is_some() || url.fragment().is_some() || url.path() != "/"
        || target.vhost.is_empty() || target.vhost.len() > 256 || target.vhost.chars().any(char::is_control)
        || target.user.is_empty() || target.user.len() > 256 || target.user.chars().any(char::is_control) || target.user.contains(':')
        || credentials.password.len() > 16384 {
        return Err("连接参数无效，请填写管理接口根地址、虚拟主机和账号".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

fn segment(value: &str) -> String {
    let mut url = tauri::Url::parse("https://example.invalid/").expect("fixed URL");
    url.path_segments_mut().expect("fixed URL is hierarchical").push(value);
    url.path().trim_start_matches('/').to_string()
}

fn response(response: ureq::Response) -> Result<Value, String> {
    let mut bytes = Vec::new();
    response.into_reader().take(RESPONSE_LIMIT + 1).read_to_end(&mut bytes).map_err(|_| "读取管理接口响应失败".to_string())?;
    if bytes.len() as u64 > RESPONSE_LIMIT { return Err("管理接口响应超过 2 MB".into()); }
    serde_json::from_slice(&bytes).map_err(|_| "管理接口返回了无效 JSON".into())
}

fn fetch(target: &Target, credentials: &Credentials, route: &str, body: Option<&str>) -> Result<Value, String> {
    let origin = validate(target, credentials)?;
    let agent = ureq::AgentBuilder::new().try_proxy_from_env(false).redirects(0).timeout(Duration::from_secs(8)).build();
    let url = format!("{origin}/api/{route}");
    let token = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", target.user, credentials.password));
    let request = if body.is_some() { agent.post(&url) } else { agent.get(&url) }
        .set("Authorization", &format!("Basic {token}")).set("Accept", "application/json");
    let result = if let Some(body) = body { request.set("Content-Type", "application/json").send_string(body) } else { request.call() };
    match result {
        Ok(value) => response(value),
        Err(ureq::Error::Status(401 | 403, _)) => Err("管理接口拒绝认证或无访问权限".into()),
        Err(ureq::Error::Status(code, _)) => Err(format!("管理接口返回 HTTP {code}")),
        Err(ureq::Error::Transport(_)) => Err("连接失败、响应超时或 TLS 证书校验失败".into()),
    }
}

fn queue(value: &Value) -> Result<Queue, String> {
    let name = value["name"].as_str().ok_or("队列响应缺少名称")?;
    Ok(Queue {
        name: name.into(), state: value["state"].as_str().unwrap_or("unknown").into(),
        messages: value["messages"].as_u64().unwrap_or(0),
        messages_ready: value["messages_ready"].as_u64().unwrap_or(0),
        messages_unacknowledged: value["messages_unacknowledged"].as_u64().unwrap_or(0),
        consumers: value["consumers"].as_u64().unwrap_or(0),
        durable: value["durable"].as_bool().unwrap_or(false),
    })
}

fn list_queues(value: Value) -> Result<Vec<Queue>, String> {
    let items = value.as_array().or_else(|| value.get("items").and_then(Value::as_array)).ok_or("队列列表格式无效")?;
    items.iter().map(queue).collect()
}

#[tauri::command]
pub async fn operations_rabbit_overview(target: Target, credentials: Credentials) -> Result<Overview, String> {
    tokio::task::spawn_blocking(move || {
        let value = fetch(&target, &credentials, "overview", None)?;
        Ok(Overview {
            rabbitmq_version: value["rabbitmq_version"].as_str().unwrap_or("unknown").into(),
            cluster_name: value["cluster_name"].as_str().unwrap_or("unknown").into(),
            queue_totals: value.get("queue_totals").cloned().unwrap_or(Value::Null),
        })
    }).await.map_err(|_| "读取队列概况失败".to_string())?
}

#[tauri::command]
pub async fn operations_rabbit_queues(target: Target, credentials: Credentials, page: u32) -> Result<Vec<Queue>, String> {
    if !(1..=1000).contains(&page) { return Err("页码超出范围".into()); }
    tokio::task::spawn_blocking(move || {
        let route = format!("queues/{}?page={page}&page_size=100&pagination=true&enable_queue_totals=true&disable_stats=true", segment(&target.vhost));
        list_queues(fetch(&target, &credentials, &route, None)?)
    }).await.map_err(|_| "读取队列列表失败".to_string())?
}

#[tauri::command]
pub async fn operations_rabbit_consumers(target: Target, credentials: Credentials, page: u32) -> Result<Vec<Consumer>, String> {
    if !(1..=1000).contains(&page) { return Err("页码超出范围".into()); }
    tokio::task::spawn_blocking(move || {
        let route = format!("consumers/{}?page={page}&page_size=100&pagination=true", segment(&target.vhost));
        let value = fetch(&target, &credentials, &route, None)?;
        let items = value.as_array().or_else(|| value.get("items").and_then(Value::as_array)).ok_or("消费者列表格式无效")?;
        Ok(items.iter().map(|item| Consumer {
            queue: item["queue"]["name"].as_str().unwrap_or("unknown").into(),
            tag: item["consumer_tag"].as_str().unwrap_or("unknown").into(),
            channel: item["channel_details"]["name"].as_str().unwrap_or("unknown").into(),
            ack_required: item["ack_required"].as_bool().unwrap_or(false),
        }).collect())
    }).await.map_err(|_| "读取消费者失败".to_string())?
}

#[tauri::command]
pub async fn operations_rabbit_queue(target: Target, credentials: Credentials, name: String) -> Result<Queue, String> {
    if name.is_empty() || name.len() > 256 || name.chars().any(char::is_control) { return Err("队列名称无效".into()); }
    tokio::task::spawn_blocking(move || {
        queue(&fetch(&target, &credentials, &format!("queues/{}/{}", segment(&target.vhost), segment(&name)), None)?)
    }).await.map_err(|_| "读取队列详情失败".to_string())?
}

#[tauri::command]
pub async fn operations_rabbit_peek(target: Target, credentials: Credentials, name: String, count: u8) -> Result<Vec<Message>, String> {
    if name.is_empty() || name.len() > 256 || name.chars().any(char::is_control) || !(1..=10).contains(&count) { return Err("队列名称或消息数量无效".into()); }
    tokio::task::spawn_blocking(move || {
        let route = format!("queues/{}/{}/get", segment(&target.vhost), segment(&name));
        let body = format!("{{\"count\":{count},\"ackmode\":\"ack_requeue_true\",\"encoding\":\"auto\",\"truncate\":4096}}");
        let value = fetch(&target, &credentials, &route, Some(&body))?;
        let items = value.as_array().ok_or("消息响应格式无效")?;
        Ok(items.iter().map(|item| Message {
            payload: item["payload"].as_str().unwrap_or("").into(),
            payload_bytes: item["payload_bytes"].as_u64().unwrap_or(0),
            routing_key: item["routing_key"].as_str().unwrap_or("").into(),
            redelivered: item["redelivered"].as_bool().unwrap_or(false),
            truncated: item["payload_bytes"].as_u64().unwrap_or(0) > 4096,
        }).collect())
    }).await.map_err(|_| "查看消息失败".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn target_and_path_validation() {
        let credentials = Credentials { password: "secret".into() };
        let mut target = Target { origin: "http://127.0.0.1:15672".into(), vhost: "/".into(), user: "ops".into() };
        assert!(validate(&target, &credentials).is_ok());
        assert_eq!(segment("a/b c"), "a%2Fb%20c");
        target.origin = "http://example.test:15672".into(); assert!(validate(&target, &credentials).is_err());
        target.origin = "https://example.test:15672/other".into(); assert!(validate(&target, &credentials).is_err());
        target.origin = "https://user:secret@example.test".into(); assert!(validate(&target, &credentials).is_err());
    }
    #[test]
    fn parses_paginated_and_unpaginated_queue_lists() {
        let item = serde_json::json!({"name":"jobs","messages":3,"messages_ready":2,"messages_unacknowledged":1,"consumers":1});
        assert_eq!(list_queues(serde_json::json!({"items":[item.clone()]})).unwrap()[0].messages_ready, 2);
        assert_eq!(list_queues(serde_json::json!([item])).unwrap()[0].name, "jobs");
    }
    #[test]
    fn calls_loopback_management_api_with_bounded_json_and_auth() {
        use std::{io::{Read, Write}, net::TcpListener, thread};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut bytes = [0u8; 4096];
            let count = stream.read(&mut bytes).unwrap();
            let request = String::from_utf8_lossy(&bytes[..count]);
            assert!(request.starts_with("GET /api/queues/%2F?page=1&page_size=100"), "{request}");
            assert!(request.to_ascii_lowercase().contains("authorization: basic b3bzondvcmq="));
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 77\r\nConnection: close\r\n\r\n[{\"name\":\"jobs\",\"messages\":3,\"messages_ready\":2,\"messages_unacknowledged\":1}]").unwrap();
        });
        let target = Target { origin: format!("http://127.0.0.1:{port}"), vhost: "/".into(), user: "ops".into() };
        let credentials = Credentials { password: "word".into() };
        let value = fetch(&target, &credentials, "queues/%2F?page=1&page_size=100", None).unwrap();
        assert_eq!(list_queues(value).unwrap()[0].messages_unacknowledged, 1);
        server.join().unwrap();
    }
}

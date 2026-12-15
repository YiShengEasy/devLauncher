use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHealth {
    pub protocol: String,
    pub path: String,
    pub expected_status: u16,
    pub timeout_ms: u64,
}

impl HttpHealth {
    pub fn validate(&self) -> Result<(), String> {
        if !matches!(self.protocol.as_str(), "http" | "https")
            || !self.path.starts_with('/')
            || self.path.starts_with("//")
            || self.path.len() > 2048
            || self
                .path
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() || c == '\\' || c == '#')
            || !(200..=599).contains(&self.expected_status)
            || !(100..=5000).contains(&self.timeout_ms)
        {
            return Err("HTTP 健康检查无效：检查协议、绝对路径、状态码及超时（100–5000ms）".into());
        }
        Ok(())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceProbe {
    pub service_id: String,
    pub owner: Option<&'static str>,
    pub port: u16,
    pub mode: &'static str,
    pub healthy: bool,
    pub checked_at: i64,
    pub latency_ms: u64,
    pub status_code: Option<u16>,
    pub message: String,
    pub configuration: Option<HttpHealth>,
}

// Read only headers: probes never retain application response bodies or credentials.
pub fn probe_http(service_id: String, port: u16, health: HttpHealth) -> ServiceProbe {
    let started = Instant::now();
    let mut result = ServiceProbe {
        service_id,
        owner: None,
        port,
        mode: "http",
        healthy: false,
        checked_at: chrono::Utc::now().timestamp_millis(),
        latency_ms: 0,
        status_code: None,
        message: String::new(),
        configuration: Some(health.clone()),
    };
    if let Err(error) = health.validate() {
        result.message = error;
        return result;
    }
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false)
        .redirects(0)
        .timeout(Duration::from_millis(health.timeout_ms))
        .build();
    let url = format!("{}://127.0.0.1:{}{}", health.protocol, port, health.path);
    let response = agent.get(&url).call();
    match response {
        Ok(response) | Err(ureq::Error::Status(_, response)) => {
            let code = response.status();
            result.status_code = Some(code);
            result.healthy = code == health.expected_status;
            result.message = if result.healthy {
                format!("HTTP {code}")
            } else {
                format!("HTTP {code}，预期 {}", health.expected_status)
            };
        }
        Err(ureq::Error::Transport(_)) => {
            // Do not expose a configured URL/query or TLS internals in shared logs.
            result.message = "连接失败、响应超时或 TLS 验证失败".into();
        }
    }
    result.latency_ms = started.elapsed().as_millis() as u64;
    result.checked_at = chrono::Utc::now().timestamp_millis();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };

    fn config() -> HttpHealth {
        HttpHealth {
            protocol: "http".into(),
            path: "/health".into(),
            expected_status: 200,
            timeout_ms: 150,
        }
    }
    fn accept(listener: &TcpListener) -> std::net::TcpStream {
        listener.set_nonblocking(true).unwrap();
        let started = Instant::now();
        loop {
            if let Ok((stream, _)) = listener.accept() {
                // macOS can inherit O_NONBLOCK from the listening socket.
                stream.set_nonblocking(false).unwrap();
                return stream;
            }
            assert!(
                started.elapsed() < Duration::from_secs(3),
                "probe did not connect"
            );
            thread::sleep(Duration::from_millis(5));
        }
    }
    fn server(response: &'static str, delay: u64) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let mut stream = accept(&listener);
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut bytes = [0; 4096];
            let n = stream.read(&mut bytes).unwrap();
            thread::sleep(Duration::from_millis(delay));
            let _ = stream.write_all(response.as_bytes());
            String::from_utf8_lossy(&bytes[..n]).to_string()
        });
        (port, handle)
    }

    #[test]
    fn validates_probe_boundaries() {
        let mut h = config();
        for path in [
            "https://elsewhere/",
            "//elsewhere/",
            "/\\elsewhere",
            "/health\r\nHost: evil",
            "/health#secret",
        ] {
            h.path = path.into();
            assert!(h.validate().is_err());
        }
        h = config();
        h.timeout_ms = 10000;
        assert!(h.validate().is_err());
        h = config();
        h.expected_status = 99;
        assert!(h.validate().is_err());
        h = config();
        h.path = "/ready?brief=1".into();
        assert!(h.validate().is_ok());
    }

    #[test]
    fn http_success_and_wrong_status_have_separate_results() {
        let (port, handle) = server(
            "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            0,
        );
        let probe = probe_http("frontend".into(), port, config());
        assert!(probe.healthy);
        assert_eq!(probe.status_code, Some(200));
        let request = handle.join().unwrap();
        assert!(request.starts_with("GET /health HTTP/1.1"));
        assert!(!request.to_lowercase().contains("authorization:"));
        let (port, handle) = server("HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n", 0);
        let probe = probe_http("backend".into(), port, config());
        assert!(!probe.healthy);
        assert_eq!(probe.status_code, Some(503));
        handle.join().unwrap();
    }

    #[test]
    fn redirects_are_not_followed() {
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        target.set_nonblocking(true).unwrap();
        let response = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/\r\nContent-Length: 0\r\n\r\n",
            target.local_addr().unwrap().port()
        );
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let mut stream = accept(&listener);
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut bytes = [0; 4096];
            stream.read(&mut bytes).unwrap();
            stream.write_all(response.as_bytes()).unwrap();
        });
        let probe = probe_http("redirect".into(), port, config());
        assert!(!probe.healthy);
        assert_eq!(probe.status_code, Some(302));
        handle.join().unwrap();
        assert!(target.accept().is_err());
    }

    #[test]
    fn timeout_and_closed_port_are_unhealthy() {
        let (port, handle) = server("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", 350);
        let start = Instant::now();
        assert!(!probe_http("slow".into(), port, config()).healthy);
        assert!(start.elapsed() < Duration::from_secs(2));
        handle.join().unwrap();
        assert!(!probe_http("closed".into(), port, config()).healthy);
    }
}

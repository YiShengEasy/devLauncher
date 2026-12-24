use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

const RETRY: &str = "请重新申请中继";

pub(super) struct Lease {
    host: Value,
    phone_id: String,
    until: u64,
    retry_at: u64,
}

fn ice(value: &Value) -> Result<Value, String> {
    let expires = value["expiresAt"].as_u64().ok_or(INVALID)?;
    let username = field(value, "username");
    let credential = field(value, "credential");
    let (seconds, nonce) = username.split_once(':').ok_or(INVALID)?;
    if expires <= now() + 15000
        || expires > now() + 310000
        || seconds.len() != 10
        || !seconds.bytes().all(|b| b.is_ascii_digit())
        || seconds.parse::<u64>().unwrap_or(0) * 1000 != expires
        || nonce.len() != 32
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        || credential.len() != 28
        || !credential.ends_with('=')
        || !credential
            .bytes()
            .take(27)
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
    {
        return Err("中继凭据不可用".into());
    }
    let cfg = super::super::server::current().ok_or(INVALID)?;
    Ok(
        json!({"expiresAt":expires,"ice":{"username":username,"credential":credential,"urls":[
            format!("turn:{}:3478?transport=udp",cfg.ip),format!("turn:{}:3478?transport=tcp",cfg.ip),
            format!("turns:{}:5349?transport=tcp",cfg.turn)
        ]}}),
    )
}

impl Cloud {
    pub fn can_relay(&self, id: &str) -> bool {
        self.allowed(id) && self.state().turn
    }

    pub async fn issue_relay(
        &self,
        id: &str,
        purpose: &str,
        managed: bool,
    ) -> Result<Value, String> {
        let _serial = self.0.serial.lock().await;
        if !matches!(purpose, "data" | "desktop") || !self.can_relay(id) {
            return Err("中继不可用".into());
        }
        let key = (id.to_owned(), purpose.to_owned());
        let (p, h) = {
            let s = self.state();
            if s.leases.get(&key).is_some_and(|v| v.retry_at > now()) {
                return Err("中继协商中".into());
            }
            (
                s.saved.phones.get(id).cloned().ok_or(DENIED)?,
                s.saved.host.clone().ok_or(DENIED)?,
            )
        };
        call("v1/heartbeat", &p.token, json!({})).await?;
        let result = call(
            "v1/relay",
            &h.token,
            json!({"id":p.id,"purpose":purpose,"peerToken":p.token}),
        )
        .await?;
        if !self.can_relay(id) {
            return Err(DENIED.into());
        }
        let mut phone = ice(&result["phone"])?;
        let mut host = ice(&result["host"])?;
        if managed {
            let lease = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 24]>());
            phone["leaseId"] = json!(lease);
            host["leaseId"] = json!(lease);
        }
        self.state().leases.insert(
            key,
            Lease {
                host,
                phone_id: p.identity.id,
                until: now() + 20000,
                retry_at: now() + 8000,
            },
        );
        Ok(phone)
    }

    pub fn take_relay(
        &self,
        id: &str,
        purpose: &str,
        lease: Option<&str>,
    ) -> Result<Value, String> {
        if !self.can_relay(id) {
            return Err(RETRY.into());
        }
        let key = (id.to_owned(), purpose.to_owned());
        let mut s = self.state();
        let grant = s.leases.get(&key).ok_or(RETRY)?;
        if s.saved
            .phones
            .get(id)
            .is_none_or(|p| p.id != grant.phone_id)
            || grant.host["leaseId"].as_str() != lease
            || grant.until <= now()
            || grant.host["expiresAt"]
                .as_u64()
                .is_none_or(|t| t <= now() + 5000)
        {
            return Err(RETRY.into());
        }
        Ok(s.leases.remove(&key).unwrap().host)
    }

    pub fn release_relay(&self, id: &str, purpose: &str, lease: &str) -> bool {
        let key = (id.to_owned(), purpose.to_owned());
        let mut s = self.state();
        if s.leases
            .get(&key)
            .is_none_or(|v| v.host["leaseId"] != lease)
        {
            return false;
        }
        s.leases.remove(&key);
        true
    }
}

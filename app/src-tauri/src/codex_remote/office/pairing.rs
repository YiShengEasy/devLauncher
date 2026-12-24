use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};
pub(super) fn hash(raw: &str, binding: &str, portal: bool) -> String {
    let input = if !binding.is_empty() {
        format!("{}:v2:{binding}:{raw}", super::portal())
    } else if portal {
        format!("{}:{raw}", super::portal())
    } else {
        raw.into()
    };
    format!("{:x}", Sha256::digest(input))
}
pub(super) fn refresh(p: &mut Value, url: &str, ttl: u64) {
    let code: String = rand::random::<[u8; 12]>()
        .iter()
        .map(|n| b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[(n % 32) as usize] as char)
        .collect();
    p["url"] = json!(format!("{url}/#pair={code}"));
    p["code"] = json!(code);
    p["expiresAt"] = json!(now() + ttl);
}
impl Office {
    pub(super) fn issue(&self, cmd: &Value) -> Result<(), String> {
        let mut action = s(&cmd["action"]);
        let online = self.online();
        let bg = self.store.is_some();
        let routes = self
            .cloud
            .get()
            .is_some_and(|c| c.status(None)["routes"].is_object());
        let known = if action == "pair" {
            self.projects()
        } else {
            Value::Null
        };
        let mut a = self.data.lock().unwrap();
        if action == "cancelPair" {
            if self.computer || (!online && !a.codes.contains_key("pair")) {
                a.codes.remove("groupPair");
            }
            a.codes.remove("pair");
            a.ticket.clear();
            return Ok(());
        }
        if action == "cancelGuestPair" || action == "cancelGroupPair" {
            a.codes.remove(if action == "cancelGuestPair" {
                "guestPair"
            } else {
                "groupPair"
            });
            return Ok(());
        }
        if action == "pair"
            && bg
            && !online
            && routes
            && cmd["readOnly"] != true
            && cmd["autoRenew"] != true
            && cmd["projects"].as_array().is_none_or(Vec::is_empty)
        {
            action = "groupPair"
        }
        if action == "groupPair" && !routes {
            return Err("请先连接设备组".into());
        }
        if action != "groupPair" && bg && !online {
            return Err("请先确认设备组主机已连接云端".into());
        }
        let mut p = json!({});
        let ttl = match action {
            "groupPair" => 120000,
            "guestPair" => 3600000,
            "pairAnytime" => {
                let t = s(&cmd["ticket"]);
                if !bg || t.len() != 32 || !t.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err("无效的配对请求".into());
                }
                a.ticket = t.into();
                a.claim = None;
                p = json!({"anytime":true,"readOnly":false,"projects":[]});
                action = "pair";
                120000
            }
            "pair" => {
                let projects = cmd.get("projects").cloned().unwrap_or(json!([]));
                if !cmd["readOnly"].is_boolean()
                    || !projects.as_array().is_some_and(|rows| {
                        rows.iter().all(|cwd| {
                            cwd.is_string()
                                && known
                                    .as_array()
                                    .is_some_and(|list| list.iter().any(|v| v["cwd"] == *cwd))
                        })
                    })
                {
                    return Err("请重新选择项目".into());
                }
                a.ticket.clear();
                p = json!({"readOnly":cmd["readOnly"],"projects":projects,"autoRenew":cmd["autoRenew"]==true});
                WEEK
            }
            _ => return Err("不支持该操作".into()),
        };
        loop {
            refresh(&mut p, &self.url, ttl);
            if !a.codes.values().any(|c| c["code"] == p["code"]) {
                break;
            }
        }
        if action == "groupPair" {
            p.as_object_mut().unwrap().remove("url");
        }
        a.codes.insert(action.into(), p);
        Ok(())
    }
    pub(super) fn redeem(
        &self,
        body: &Value,
        key: &str,
        binding: &str,
        request: &str,
    ) -> Result<(Value, Option<String>), (u16, String)> {
        let mut a = self.data.lock().unwrap();
        let time = now();
        a.attempts.retain(|t| time.saturating_sub(*t) < 60000);
        if a.attempts.len() >= 10 {
            return Err((429, "请稍后再试".into()));
        }
        let code = s(&body["code"])
            .replace(|c: char| c.is_whitespace() || c == '-', "")
            .to_ascii_uppercase();
        let approval = if !binding.is_empty() && code.len() == 12 {
            self.cloud
                .get()
                .and_then(|c| c.consume_phone_code(binding, &code, request))
        } else {
            None
        };
        let delegated = json!({});
        let ordinary = a.codes.iter().find(|(k, p)| {
            (*k != "groupPair" || !binding.is_empty())
                && p["expiresAt"].as_u64().unwrap_or_default() > time
                && code.len() == 12
                && bool::from(subtle::ConstantTimeEq::ct_eq(
                    code.as_bytes(),
                    s(&p["code"]).as_bytes(),
                ))
        });
        let (kind, p) = if approval.is_some() {
            ("groupPair", &delegated)
        } else if let Some((kind, p)) = ordinary {
            (kind.as_str(), p)
        } else {
            a.attempts.push(time);
            return Err((401, "配对码错误或已过期".into()));
        };
        let group = kind == "groupPair";
        let guest = kind == "guestPair";
        let anytime = p["anytime"] == true;
        let ro = p["readOnly"] == true;
        let projects = p.get("projects").cloned().unwrap_or(json!([]));
        // A personal QR authorizes its own phone profile only. Scoped
        // sessions must use the dedicated, one-time computer pairing flow.
        if (!binding.is_empty() && (!group || guest || anytime || ro || projects != json!([])))
            || (self.computer && !group)
        {
            return Err((403, "请使用电脑配对码".into()));
        }
        let mut rows = a.rows.clone();
        let old = rows.iter().find(|d| valid(d) && d["hash"] == key);
        if old.is_some_and(|d| d["guest"] == true && !guest) {
            return Err((409, "请先退出游客模式".into()));
        }
        let mut token = None;
        let mut d = if let Some(prev) = old.filter(|d| {
            (d["guest"] == true) == guest
                && (d["desktopOnly"] == true) == group
                && d["readOnly"] == ro
                && d["projects"] == projects
        }) {
            prev.clone()
        } else {
            let raw = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
            let hash = hash(&raw, binding, self.store.is_some());
            token = Some(raw);
            let name = match s(&body["name"]) {
                "iOS" => "iOS",
                "Android" => "Android",
                _ => "浏览器",
            };
            json!({"id":super::super::office_store::uuid(),"hash":hash,"name":name,"projects":projects,"readOnly":ro,"createdAt":time})
        };
        if !binding.is_empty() {
            d["groupBinding"] = json!(binding)
        }
        if group {
            d["desktopOnly"] = json!(true)
        }
        if guest {
            d["guest"] = json!(true)
        }
        #[cfg(target_os = "macos")]
        if anytime && d["files"].is_null() {
            if let Ok(f) = a
                .files
                .grant(&d, &json!({"library":false,"folders":[],"upload":true}))
            {
                if !f.is_null() {
                    d["files"] = f
                }
            }
        }
        rows.retain(|row| row["hash"] != key && valid(row));
        rows.push(d.clone());
        self.persist(&rows).map_err(|e| (500, e))?;
        a.rows = rows;
        let mut response = json!({"ok":true,"identity":d["id"]});
        if let Some(approval) = approval {
            response["phoneApproved"] = json!(true);
            if let Some(c) = self.cloud.get() {
                c.complete_phone_pair(&approval, s(&d["id"]));
            }
        } else if group {
            a.codes.remove("groupPair");
        }
        if anytime {
            a.codes.remove("pair");
            a.claim = Some((
                time + 30000,
                json!({"ticket":a.ticket,"id":d["id"],"createdAt":d["createdAt"]}),
            ));
            a.ticket.clear();
        }
        Ok((response, token))
    }
}

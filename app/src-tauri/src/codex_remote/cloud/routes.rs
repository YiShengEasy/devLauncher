use super::*;
use std::collections::HashSet;

const STALE: &str = "请求已变化，请刷新设备列表";

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Row {
    pub(super) id: String,
    pub(super) source: String,
    pub(super) target: String,
    pub(super) purpose: String,
    pub(super) approved: bool,
    pub(super) redeemed: bool,
    pub(super) expires_at: u64,
}

impl Row {
    fn valid(&self, host: &str, inbound: bool) -> bool {
        [&self.id, &self.source, &self.target]
            .iter()
            .all(|s| valid(s, 22))
            && self.target != self.source
            && (if inbound { &self.target } else { &self.source }) == host
            && matches!(self.purpose.as_str(), "pair" | "desktop" | "files" | "chat")
            && (!self.redeemed || self.approved)
    }

    fn can_resume(&self, devices: &[Value]) -> bool {
        if self.approved || self.redeemed || self.expires_at <= now() {
            return false;
        }
        let binding = format!("{}.{}", self.target, self.source);
        devices.iter().any(|d| {
            d["groupBinding"] == binding
                && d["readOnly"] == false
                && d["guest"] != true
                && d["projects"] == json!([])
                && match self.purpose.as_str() {
                    "files" => d["groupFiles"] == true && d["files"].is_object(),
                    "chat" => d["groupCodex"] == true,
                    "desktop" => {
                        d["desktop"] == true
                            && d["desktopUntil"].as_u64().is_some_and(|t| t > now())
                    }
                    _ => false,
                }
        })
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub(super) struct Snapshot {
    #[serde(rename = "officeTargets", default)]
    office_targets: Vec<String>,
    targets: Vec<String>,
    pub(super) incoming: Vec<Row>,
    outgoing: Vec<Row>,
    #[serde(skip)]
    until: u64,
}

impl Snapshot {
    fn parse(value: Value, host: &str) -> Result<Self, String> {
        let mut view: Self = serde_json::from_value(value).map_err(|_| INVALID)?;
        let mut ids = HashSet::new();
        if view.targets.len() > 64
            || view.office_targets.len() > 64
            || view
                .office_targets
                .iter()
                .any(|id| !view.targets.contains(id))
            || view.incoming.len() + view.outgoing.len() > 64
            || view.targets.iter().any(|s| !valid(s, 22) || s == host)
            || view
                .incoming
                .iter()
                .any(|r| !r.valid(host, true) || !ids.insert(r.id.clone()))
            || view
                .outgoing
                .iter()
                .any(|r| !r.valid(host, false) || !ids.insert(r.id.clone()))
        {
            return Err(INVALID.into());
        }
        view.incoming.retain(|r| r.expires_at > now());
        view.outgoing.retain(|r| r.expires_at > now());
        view.until = now() + 10000;
        Ok(view)
    }
}

impl State {
    fn generation(&self) -> Option<&str> {
        self.group
            .as_ref()
            .filter(|g| g.active() && self.active())?
            .generation
            .as_deref()
    }
    pub(super) fn snapshot(&self) -> Option<&Snapshot> {
        self.generation()?;
        self.routes.as_ref().filter(|r| r.until > now())
    }
}

impl Cloud {
    async fn register(
        &self,
        h: &Record,
        generation: Option<String>,
    ) -> Result<(String, u64), Failure> {
        call("v2/heartbeat", &h.token, json!({})).await?;
        let rows = call("v2/devices", &h.token, Value::Null).await?;
        let list: Vec<Identity> = serde_json::from_value(rows).map_err(|_| Failure(502))?;
        if list.len() > 64 || list.iter().any(|d| !valid(&d.id, 22)) {
            return Err(Failure(502));
        }
        let me = list
            .iter()
            .find(|d| d.id == h.id && d.active())
            .ok_or(Failure(403))?;
        let generation = match generation {
            Some(s) => s,
            None => {
                let features = json!({"purpose":"office"});
                let res = call("v2/hosts/start", &h.token, features).await?;
                let key = field(&res, "generation");
                if !valid(key, 22) {
                    return Err(Failure(502));
                }
                key.into()
            }
        };
        Ok((generation, h.expires_at.min(me.expires_at)))
    }

    pub(super) async fn renew_group(&self, h: &Record) {
        let generation = {
            let s = self.state();
            if s.blocked || s.group.as_ref().is_some_and(Pool::rejected) || !s.active() {
                return;
            }
            s.group.as_ref().and_then(|g| g.generation.clone())
        };
        // A rejected generation can only be replaced by a deliberate refresh.
        let response = self.register(h, generation).await;
        let mut s = self.state();
        if !s.active()
            || s.saved.host.as_ref() != Some(h)
            || s.group.as_ref().is_some_and(Pool::rejected)
        {
            return;
        }
        match response {
            Ok((generation, expiry)) => Pool::renew(
                &mut s.group,
                self.0.hooks.clone(),
                h.token.clone(),
                Some(generation),
                expiry,
            ),
            Err(Failure(401 | 403)) => {
                s.blocked = true;
                s.group = None;
                s.routes = None;
            }
            Err(_) => (),
        }
    }

    async fn approve(&self, h: &Record, row: &Row, generation: &str) -> Result<(), String> {
        if self.state().generation() != Some(generation) || row.approved || row.expires_at <= now()
        {
            return Err(STALE.into());
        }
        call(
            "v2/sessions/approve",
            &h.token,
            json!({"id":row.id,"purpose":row.purpose,"generation":generation}),
        )
        .await?;
        Ok(())
    }

    async fn fetch(&self, h: &Record, generation: &str) -> Result<Snapshot, String> {
        let result = call("v2/sessions/list", &h.token, json!({})).await?;
        let mut view = Snapshot::parse(result, &h.id)?;
        for row in &mut view.incoming {
            if row.can_resume(&self.0.hooks.devices()) {
                self.approve(h, row, generation).await?;
                row.approved = true;
            }
        }
        Ok(view)
    }

    pub(super) async fn poll_routes(&self) -> bool {
        let (h, generation) = {
            let s = self.state();
            let Some(generation) = s.generation() else {
                return false;
            };
            let Some(h) = s.saved.host.clone() else {
                return false;
            };
            (h, generation.to_owned())
        };
        let mut view = self.fetch(&h, &generation).await.ok();
        let mut s = self.state();
        if s.generation() != Some(&generation) {
            return false;
        }
        if let (Some(prev), Some(next)) = (&s.routes, &mut view) {
            next.until = prev.until;
            if prev == next && prev.until > now() {
                s.routes.as_mut().unwrap().until = now() + 10000;
                return false;
            }
            next.until = now() + 10000;
        }
        let changed = view != s.routes;
        s.routes = view;
        changed
    }

    pub(super) async fn route(
        &self,
        h: &Record,
        op: &str,
        id: &str,
        purpose: &str,
    ) -> Result<Value, String> {
        let (mut snapshot, generation) = {
            let s = self.state();
            (
                s.snapshot().ok_or(STALE)?.clone(),
                s.generation().ok_or(STALE)?.to_owned(),
            )
        };
        let mut reply = json!({});
        if op == "routeRequest" {
            if !snapshot.targets.iter().any(|v| v == id)
                || matches!(purpose, "files" | "chat")
                    && !snapshot.office_targets.iter().any(|v| v == id)
                || !matches!(purpose, "pair" | "desktop" | "files" | "chat")
            {
                return Err("目标不可用".into());
            }
            if snapshot.outgoing.iter().any(|row| {
                row.target == id
                    && row.purpose == purpose
                    && !row.redeemed
                    && row.expires_at > now()
            }) {
                return Err("已有待处理的连接请求".into());
            }
            let mut res = call("v2/sessions", &h.token, json!({"id":id,"purpose":purpose})).await?;
            if !res.is_object() {
                return Err(INVALID.into());
            }
            res["redeemed"] = json!(false);
            let row: Row = serde_json::from_value(res).map_err(|_| INVALID)?;
            if !row.valid(&h.id, false)
                || row.target != id
                || row.purpose != purpose
                || row.approved
                || row.expires_at <= now()
            {
                return Err(INVALID.into());
            }
            reply = json!({"id":row.id});
            snapshot.outgoing.push(row);
        } else {
            let incoming = snapshot.incoming.iter_mut().find(|row| row.id == id);
            let inbound = incoming.is_some();
            let row = incoming
                .or_else(|| snapshot.outgoing.iter_mut().find(|row| row.id == id))
                .filter(|row| row.expires_at > now())
                .ok_or(STALE)?;
            match op {
                "routeClose" => {
                    call("v2/sessions/close", &h.token, json!({"id":id})).await?;
                    snapshot.incoming.retain(|r| r.id != id);
                    snapshot.outgoing.retain(|r| r.id != id);
                }
                "routeApprove" if inbound => {
                    self.approve(h, row, &generation).await?;
                    row.approved = true;
                }
                "routeOpen" if !inbound && row.approved && !row.redeemed => {
                    let handoff = call("v2/sessions/handoff", &h.token, json!({"id":id})).await?;
                    if handoff["id"] != id
                        || !valid(field(&handoff, "code"), 43)
                        || row.expires_at <= now()
                        || handoff["expiresAt"].as_u64().is_none_or(|t| t <= now())
                    {
                        return Err(INVALID.into());
                    }
                    reply = json!({"routeHandoff":{"id":id,"code":handoff["code"],"target":row.target,"purpose":row.purpose}});
                }
                _ => return Err(STALE.into()),
            }
        }
        let mut s = self.state();
        if s.generation() != Some(&generation) {
            return Err(STALE.into());
        }
        snapshot.until = now() + 10000;
        s.routes = Some(snapshot);
        Ok(reply)
    }
}

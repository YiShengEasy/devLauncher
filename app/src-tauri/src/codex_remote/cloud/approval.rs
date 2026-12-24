// A trusted phone can authorize one incoming desktop request. Neither the
// code nor the approval is persisted or included in desktop status.
use super::*;

pub(super) struct Approval {
    pub(super) local: String,
    request: String,
    binding: String,
    pairing: bool,
    code: Option<String>,
    paired: Option<String>,
    until: u64,
}

impl State {
    fn approver_live(&self, local: &str) -> bool {
        self.allowed(local)
            && self.saved.host.as_ref().is_some_and(|h| h.owner)
            && self
                .saved
                .phones
                .get(local)
                .is_some_and(|p| p.desktop_approver)
    }

    fn approval_live(&self, a: &Approval) -> bool {
        // A pairing window may close immediately after a successful
        // redemption. The queued activation still requires this membership.
        if a.pairing && a.paired.is_some() {
            return a.until > now()
                && self.approver_live(&a.local)
                && self.saved.host.as_ref().is_some_and(|host| {
                    self.list.iter().any(|peer| {
                        peer.identity.active()
                            && a.binding == format!("{}.{}", host.id, peer.identity.id)
                    })
                });
        }
        a.until > now()
            && self.approver_live(&a.local)
            && self.snapshot().is_some_and(|v| {
                v.incoming.iter().any(|row| {
                    row.id == a.request
                        && row.expires_at > now()
                        && format!("{}.{}", row.target, row.source) == a.binding
                        && match row.purpose.as_str() {
                            "pair" => row.approved,
                            "desktop" => !row.approved && !row.redeemed,
                            _ => false,
                        }
                })
            })
    }

    pub(super) fn desktop_requests(&self, local: &str) -> Value {
        let Some(view) = self.snapshot() else {
            return json!([]);
        };
        let mut requests = Vec::new();
        for row in &view.incoming {
            if !matches!(row.purpose.as_str(), "pair" | "desktop") || row.expires_at <= now() {
                continue;
            }
            let Some(peer) = self
                .list
                .iter()
                .find(|d| d.identity.id == row.source && d.identity.active())
            else {
                continue;
            };
            let pending = self
                .approvals
                .iter()
                .find(|a| a.request == row.id && self.approval_live(a));
            if (row.approved || row.redeemed || pending.is_some())
                && !pending.is_some_and(|a| a.local == local && a.code.is_some())
            {
                continue;
            }
            requests.push(json!({"id":row.id,"source":row.source,"target":row.target,"name":peer.identity.name,"purpose":row.purpose,"code":pending.and_then(|a|a.code.as_deref()),"expiresAt":pending.map_or(row.expires_at,|a|a.until)}));
        }
        Value::Array(requests)
    }
}

impl Cloud {
    // Called while the directory command lock is held. Require the full
    // tuple that was shown to the approver, not a device name.
    pub(super) async fn review_desktop(&self, local: &str, q: &Value) -> Result<Value, String> {
        let id = field(q, "id");
        let source = field(q, "source");
        let purpose = field(q, "purpose");
        let host = {
            let s = self.state();
            if !s.approver_live(local)
                || !s.desktop_requests(local).as_array().is_some_and(|rows| {
                    rows.iter().any(|r| {
                        r["id"] == id
                            && r["source"] == source
                            && r["target"] == q["target"]
                            && r["purpose"] == purpose
                            && r["code"].is_null()
                    })
                })
            {
                return Err(DENIED.into());
            }
            s.saved.host.clone().ok_or(DENIED)?
        };
        if self.phone(local).is_none_or(|p| p["readOnly"] != false) {
            return Err(DENIED.into());
        }
        if q["operation"] == "declineDesktop" {
            return self.route(&host, "routeClose", id, purpose).await;
        }
        let binding = format!("{}.{source}", host.id);
        let mut approval = Approval {
            local: local.into(),
            request: id.into(),
            pairing: purpose == "pair",
            binding,
            code: None,
            paired: None,
            until: now() + 30000,
        };
        if purpose == "pair" {
            self.route(&host, "routeApprove", id, purpose).await?;
            approval.code = Some(
                rand::random::<[u8; 12]>()
                    .iter()
                    .map(|v| b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[(v % 32) as usize] as char)
                    .collect(),
            );
            approval.until = now() + 120000;
        } else {
            // Only an unambiguous existing pairing can be reauthorized.
            let devices = self.0.hooks.devices();
            let mut rows = devices
                .iter()
                .filter(|d| d["groupBinding"] == approval.binding && d["desktopOnly"] == true);
            let row = rows.next().ok_or("请先发起电脑配对")?;
            if rows.next().is_some() || row["desktop"] == true || row["desktopTrusted"] == true {
                return Err("请先重新配对或在目标电脑核对现有授权".into());
            }
            approval.paired = Some(field(row, "id").into());
            // The existing can_resume check approves this route only after
            // the desktop app starts its own short-lived capture host.
        }
        let mut s = self.state();
        if !s.approval_live(&approval) {
            return Err(DENIED.into());
        }
        s.approvals
            .retain(|a| a.until > now() && a.binding != approval.binding);
        s.approvals.push(approval);
        Ok(json!({}))
    }

    // These helpers execute under the office data lock. Never call hooks
    // here, since they may re-enter the same lock.
    pub(crate) fn consume_phone_code(
        &self,
        binding: &str,
        code: &str,
        request: &str,
    ) -> Option<String> {
        let mut s = self.state();
        let pos = s.approvals.iter().position(|a| {
            a.binding == binding
                && a.request == request
                && s.approval_live(a)
                && a.code.as_ref().is_some_and(|v| {
                    bool::from(subtle::ConstantTimeEq::ct_eq(code.as_bytes(), v.as_bytes()))
                })
        })?;
        let a = &mut s.approvals[pos];
        a.code = None;
        Some(a.request.clone())
    }
    pub(crate) fn complete_phone_pair(&self, request: &str, id: &str) {
        if let Some(a) = self
            .state()
            .approvals
            .iter_mut()
            .find(|a| a.request == request)
        {
            a.paired = Some(id.into());
            a.until = a.until.min(now() + 30000);
        }
    }
    pub(crate) fn cancel_desktop_claims(&self, id: Option<&str>) {
        self.state()
            .approvals
            .retain(|a| id.is_some_and(|id| a.local != id && a.paired.as_deref() != Some(id)));
    }
    pub(crate) fn desktop_claim(
        &self,
        rows: &[Value],
        take: Option<(&str, &str)>,
    ) -> Option<Value> {
        let mut s = self.state();
        let pos = s.approvals.iter().position(|a| {
            let Some(id) = a.paired.as_deref() else {
                return false;
            };
            take.is_none_or(|(rid, d)| rid == a.request && d == id)
                && s.approval_live(a)
                && rows
                    .iter()
                    .any(|d| d["id"] == a.local && personal(d) && d["readOnly"] == false)
                && rows.iter().any(|d| {
                    d["id"] == id
                        && d["desktopOnly"] == true
                        && d["groupBinding"] == a.binding
                        && d["readOnly"] == false
                        && d["guest"] != true
                        && d["projects"] == json!([])
                        && d["desktopTrusted"] != true
                })
        })?;
        let a = &s.approvals[pos];
        let value = json!({"id":a.paired,"request":a.request});
        if take.is_some() {
            s.approvals.remove(pos);
        }
        Some(value)
    }
}

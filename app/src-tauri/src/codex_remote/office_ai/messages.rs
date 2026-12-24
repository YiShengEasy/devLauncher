use super::*;

fn clip(text: &str) -> String {
    text.chars().take(65536).collect()
}
fn input_text(content: &Value) -> String {
    arr(content)
        .iter()
        .map(|c| match s(&c["type"]) {
            "text" => s(&c["text"]),
            "image" | "localImage" => "[图片]",
            _ => c["name"].as_str().unwrap_or("[附件]"),
        })
        .collect::<Vec<_>>()
        .join("\n")
}
fn changes(item: &Value) -> String {
    arr(&item["changes"])
        .iter()
        .map(|c| format!("{}\n{}", s(&c["path"]), s(&c["diff"])))
        .collect::<Vec<_>>()
        .join("\n\n")
}
// Project only user-facing item types. Raw app-server objects include private context.
pub(super) fn present(i: &Value) -> Option<Value> {
    let mut row = json!({"id":i["id"]});
    if i["status"].is_string() {
        row["status"] = i["status"].clone();
    }
    let (kind, text) = match s(&i["type"]) {
        "userMessage" => {
            if i["clientId"].is_string() {
                row["userMessageId"] = i["clientId"].clone();
            }
            ("user", input_text(&i["content"]))
        }
        "agentMessage" => ("assistant", clip(s(&i["text"]))),
        "plan" => ("info", clip(s(&i["text"]))),
        "commandExecution" => {
            row["detail"] = json!(clip(s(&i["aggregatedOutput"])));
            ("command", clip(s(&i["command"])))
        }
        "fileChange" => {
            row["detail"] = json!(clip(&changes(i)));
            (
                "file",
                arr(&i["changes"])
                    .iter()
                    .map(|c| s(&c["path"]))
                    .collect::<Vec<_>>()
                    .join("\n"),
            )
        }
        "webSearch" => ("tool", "搜索网页".into()),
        "mcpToolCall" | "dynamicToolCall" | "collabAgentToolCall" => (
            "tool",
            [s(&i["server"]), i["tool"].as_str().unwrap_or("工具调用")]
                .into_iter()
                .filter(|x| !x.is_empty())
                .collect::<Vec<_>>()
                .join(" · "),
        ),
        _ => return None,
    };
    row["kind"] = json!(kind);
    row["text"] = json!(clip(&text));
    Some(row)
}
pub(super) fn queued(q: &Value) -> Value {
    json!({"kind":"info","id":q["id"],"text":format!("排队中 · {}",clip(&input_text(&q["input"])))})
}
pub(super) fn prompt(msg: &Value, item: &Value) -> Option<Value> {
    let p = &msg["params"];
    let mut out = json!({"id":uid(),"threadId":p["threadId"],"kind":"approval"});
    let mut detail = vec![p["reason"].clone(), p["cwd"].clone()];
    let title = match s(&msg["method"]) {
        "item/commandExecution/requestApproval" => {
            let cmd = p["command"].as_str().unwrap_or(s(&item["command"]));
            let network = p["networkApprovalContext"].is_object();
            out["blocked"] = json!(
                (cmd.trim().is_empty() && !network)
                    || (!p["availableDecisions"].is_null()
                        && !arr(&p["availableDecisions"]).contains(&json!("accept")))
            );
            detail.extend([
                json!(cmd),
                p["networkApprovalContext"].clone(),
                p["additionalPermissions"].clone(),
            ]);
            if network {
                "允许本次网络访问？"
            } else if p["kind"] == "writeStdin" {
                "允许向正在运行的命令写入内容？"
            } else {
                "允许执行这条命令？"
            }
        }
        "item/fileChange/requestApproval" => {
            let session = !s(&p["grantRoot"]).is_empty();
            out["session"] = json!(session);
            out["blocked"] = json!(!session && arr(&item["changes"]).is_empty());
            detail.extend([p["grantRoot"].clone(), json!(changes(item))]);
            if session {
                "允许在本会话期间写入此目录？"
            } else {
                "允许修改文件？"
            }
        }
        "item/permissions/requestApproval" => {
            detail.push(p["permissions"].clone());
            out["blocked"] = json!(!p["permissions"].is_object());
            "允许本轮使用这些权限？"
        }
        "item/tool/requestUserInput" => {
            out["kind"] = json!("input");
            out["questions"] = p["questions"].clone();
            "需要你的答复"
        }
        _ => return None,
    };
    out["title"] = json!(title);
    out["detail"] = json!(detail
        .into_iter()
        .filter(|x| !x.is_null())
        .map(|x| if let Value::String(t) = x {
            t
        } else {
            format!("{x:#}")
        })
        .collect::<Vec<_>>()
        .join("\n"));
    Some(out)
}
pub(super) fn answer(prompt: &Value, msg: &Value, body: &Value) -> Api<Value> {
    if prompt["kind"] == "input" {
        let mut answers = json!({});
        for q in arr(&prompt["questions"]) {
            let id = s(&q["id"]);
            let values = arr(&body["answers"][id]);
            if values.is_empty()
                || values.len() > 20
                || values
                    .iter()
                    .any(|v| s(v).trim().is_empty() || s(v).chars().count() > 12000)
            {
                return Err(error(400, "请回答全部问题"));
            }
            answers[id] = json!({"answers":values});
        }
        return Ok(json!({"answers":answers}));
    }
    let approve = body["approve"]
        .as_bool()
        .ok_or_else(|| error(400, "请选择允许或拒绝"))?;
    if approve && prompt["blocked"] == true {
        return Err(error(409, "无法核对完整操作，请在电脑处理"));
    }
    let p = &msg["params"];
    if msg["method"] == "item/permissions/requestApproval" {
        return Ok(
            json!({"permissions":if approve{p["permissions"].clone()}else{json!({})},"scope":"turn"}),
        );
    }
    let allowed = |x: &str| {
        p["availableDecisions"].is_null() || arr(&p["availableDecisions"]).contains(&json!(x))
    };
    let decision = if approve {
        "accept"
    } else if allowed("decline") {
        "decline"
    } else {
        "cancel"
    };
    if !allowed(decision) {
        return Err(conflict());
    }
    Ok(json!({"decision":decision}))
}

pub(super) fn quota(data: &Value) -> Value {
    let pool = data["rateLimitsByLimitId"]
        .get("codex")
        .unwrap_or(&data["rateLimits"]);
    let mut rows = vec![];
    if pool["limitId"].is_null() || pool["limitId"] == "codex" {
        for key in ["primary", "secondary"] {
            let w = &pool[key];
            if let (Some(used), Some(minutes)) = (
                w["usedPercent"].as_f64().filter(|v| *v >= 0.),
                w["windowDurationMins"].as_u64().filter(|n| *n > 0),
            ) {
                let mut row = json!({"minutes":minutes,"remaining":100u64.saturating_sub(used.round() as u64)});
                if let Some(reset) = w["resetsAt"]
                    .as_i64()
                    .filter(|v| *v > 0 && *v < 8640000000000)
                {
                    if reset * 1000 <= now() {
                        continue;
                    }
                    row["resetAt"] = json!(reset * 1000);
                }
                rows.push(row);
            }
        }
    }
    json!({"windows":rows})
}

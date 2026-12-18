import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, CheckCircle2, CircleDashed, CircleHelp, RefreshCw, TriangleAlert } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { openPermissionSettings } from "@/permissions/permissionHealth";
import { isMacPlatform } from "@/platform/shortcuts";
import { Button } from "./ui/controls";
import "./environment.css";

import { permissions, remote, development, extra, openssl, type EnvironmentCheck as Check, type Item } from "./dependencies";

const states = {
  ready: [CheckCircle2, "已检测到"],
  missing: [CircleDashed, "未检测到"],
  unknown: [CircleHelp, "待确认"],
  outdated: [TriangleAlert, "需升级"],
} as const;

export function EnvironmentPanel({ remoteOnly = false, onConfigureRemote }: {
  remoteOnly?: boolean;
  onConfigureRemote?: () => void;
}) {
  const [checks, setChecks] = useState<Check[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const checking = useRef(false);
  const refresh = useCallback(async () => {
    if (checking.current) return;
    checking.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await invoke<Check[]>("check_environment", { scope: remoteOnly ? "remote" : "all" });
      if (!Array.isArray(result) || !result.length) throw new Error();
      setChecks(result);
    } catch {
      setChecks([]);
      setError("未能读取本机状态，请重试或重新打开 DevLauncher。");
    } finally {
      setBusy(false);
      checking.current = false;
    }
  }, [remoteOnly]);
  useEffect(() => {
    if (!isMacPlatform()) return;
    void refresh();
    let timer: number;
    const onFocus = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, 350);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  if (!isMacPlatform()) return null;
  function row(item: Item) {
    const check = checks.find(entry => entry.id === item.id);
    const state = check?.state ?? "unknown";
    const [Icon, label] = states[state];
    const detail = check?.detail ?? (busy ? "检查中…" : "待确认");
    const action = item.permission ? "系统设置" : item.action ?? "官网下载";
    const open = async () => {
      try {
        if (item.permission) await openPermissionSettings(item.permission);
        else if (item.url) await openUrl(item.url);
      } catch {
        setError(item.permission ? "请打开「系统设置 → 隐私与安全性 → " + item.name + "」。" : "未能打开浏览器，请访问 " + item.url);
      }
    };
    return <div className="env-row" key={item.id} data-check={item.id} data-state={state}>
      <Icon size={16} aria-label={label} />
      <div>
        <strong>{item.name}</strong>
        <span>{detail}</span>
        <p>{item.usage}</p>
      </div>
      {(item.permission || state !== "ready") && <Button density="compact" aria-label={item.name + " " + action}
        title={item.url} onClick={open}>{action}<ArrowUpRight size={12} /></Button>}
    </div>;
  }
  return <section className="env-panel" aria-label="Mac 环境检查">
    <div className="env-top">
      <div role="status">{busy ? "正在检查本机…" : remoteOnly ? "手机远程需要 Node.js 和已登录的 Codex" : "键盘、搜索和剪贴板可直接使用，其他功能按需配置。"}</div>
      <Button density="compact" disabled={busy} onClick={refresh}><RefreshCw size={13} />重新检测</Button>
    </div>
    {error && <div role="alert">{error}</div>}
    {!remoteOnly && <>
      <h3>系统权限</h3>
      <div className="env-list">{permissions.map(row)}</div>
      <p>在「隐私与安全性」中按需允许 DevLauncher，返回后会自动复查。若系统提示，请退出并重新打开应用。</p>
      <h3>手机远程{onConfigureRemote && <Button density="compact" variant="ghost" onClick={onConfigureRemote}>配置连接 →</Button>}</h3>
    </>}
    <div className="env-list">{remote.map(row)}</div>
    <p>局域网可使用已有的 PEM 证书和私钥。生成证书失败时，可安装
      <Button variant="plain" onClick={() => openUrl(openssl.url).catch(() => setError("请在 Homebrew 中查找 openssl@3"))}>OpenSSL 3</Button> 后重试。</p>
    {!remoteOnly && <>
      <h3>项目开发</h3>
      <div className="env-list">{development.map(row)}</div>
      <h3>其他工具</h3>
      <div className="env-list">{extra.map(row)}</div>
    </>}
    <p>只检查本机常用位置，不验证账号、网络或服务连通性。下载链接在浏览器中打开，安装后可返回复查。</p>
  </section>;
}

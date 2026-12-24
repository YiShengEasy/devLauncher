import { nativeMessage } from "@/nativeMessage";
import { t } from "../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, CheckCircle2, CircleDashed, CircleHelp, RefreshCw, TriangleAlert } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { openPermissionSettings } from "@/permissions/permissionHealth";
import { isMacPlatform } from "@/platform/shortcuts";
import { Button } from "./ui/controls";
import "./environment.css";

import { permissions, remote, development, extra, type EnvironmentCheck as Check, type Item } from "./dependencies";

const states = {
  ready: [CheckCircle2, t("已检测到", "Detected")],
  missing: [CircleDashed, t("未检测到", "Not detected")],
  unknown: [CircleHelp, t("待确认", "Pending")],
  outdated: [TriangleAlert, t("需升级", "Update required")],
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
      setError(t("未能读取本机状态，请重试或重新打开 DevLauncher。", "Unable to check system status. Retry or reopen DevLauncher."));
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
    const detail = check?.detail ? nativeMessage(check.detail) : (busy ? t("检查中…", "Checking…") : t("待确认", "Pending"));
    const action = item.permission ? t("系统设置", "System Settings") : item.action ?? t("官网下载", "Download");
    const open = async () => {
      try {
        if (item.permission) await openPermissionSettings(item.permission);
        else if (item.url) await openUrl(item.url);
      } catch {
        setError(item.permission ? t("请打开「系统设置 → 隐私与安全性 → ", "Open System Settings → Privacy & Security → ") + item.name + "」。" : t("未能打开浏览器，请访问 ", "Could not open browser. Visit ") + item.url);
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
  return <section className="env-panel" aria-label={t("Mac 环境检查", "Mac environment check")}>
    <div className="env-top">
      <div role="status">{busy ? t("正在检查本机…", "Checking this Mac…") : remoteOnly ? t("仅 AI 会话需要在本机登录 Codex。", "Only AI chats require signing in to Codex on this Mac.") : t("键盘、搜索和剪贴板可直接使用，其他功能按需配置。", "Keyboard, search and clipboard are ready. Set up other features as needed.")}</div>
      <Button density="compact" disabled={busy} onClick={refresh}><RefreshCw size={13} />{t("重新检测", "Check again")}</Button>
    </div>
    {error && <div role="alert">{error}</div>}
    {!remoteOnly && <>
      <h3>{t("系统权限", "System permissions")}</h3>
      <div className="env-list">{permissions.map(row)}</div>
      <p>{t("在「隐私与安全性」中按需允许 DevLauncher，返回后会自动复查。若系统提示，请退出并重新打开应用。", "Allow DevLauncher in Privacy & Security as needed. Checks repeat on return. Quit and reopen if prompted.")}</p>
      <h3>{t("手机远程", "Phone access")}{onConfigureRemote && <Button density="compact" variant="ghost" onClick={onConfigureRemote}>{t("配置连接 →", "Configure →")}</Button>}</h3>
    </>}
    {remoteOnly ? <div className="env-list">{remote.map(row)}</div> : <>
      <p>{t("远程桌面和文件互传可直接使用。使用 AI 会话时请先登录 Codex。", "Remote desktop and file transfers are built in. Sign in to Codex for AI chats.")}</p>
      <details>
        <summary>{t("可选 · AI 会话", "Optional · AI chats")}</summary>
        <div className="env-list">{remote.map(row)}</div>
      </details>
    </>}
    {!remoteOnly && <>
      <h3>{t("项目开发", "Development")}</h3>
      <div className="env-list">{development.map(row)}</div>
      <h3>{t("其他工具", "Other app")}</h3>
      <div className="env-list">{extra.map(row)}</div>
    </>}
    <p>{t("只检查本机常用位置，不验证账号、网络或服务连通性。下载链接在浏览器中打开，安装后可返回复查。", "Checks common local paths only. Accounts, networks and services are not verified. Download links open in your browser. Return after installation to check again.")}</p>
  </section>;
}
